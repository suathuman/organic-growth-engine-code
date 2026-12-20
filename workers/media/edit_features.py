#!/usr/bin/env python3
"""OGE editing-engine measurement worker. Runs in the vision venv (daten/venvs/vision: OpenCV, MediaPipe, numpy) — pure
measurement, no creative decisions (those live in engines/editing/planner.ts). JSON on stdout, one object per call.

  features  <video> --bin DIR --work DIR [--models DIR] [--fps 4] [--max-secs 180]
      per-sample (default 4/s) sharpness, motion, luma, saturation, black/frozen flags, face box (MediaPipe BlazeFace),
      saliency centre (spectral residual), 64-bit dHash. Frames are decoded by the pinned ffmpeg (same orientation/timing as the renderer).
  words     <video> --bin DIR --work DIR --whisper-model F --vad-model F
      whisper.cpp word timestamps (-ml 1 -sow), VAD-gated like analyze.py.
  safezone  --ass FILE --w W --h H --frames n1,n2,.. --bin DIR --work DIR --fontsdir REL
      renders the ASS file over black with ffmpeg and returns the pixel bounding box of everything drawn, per frame.
  watermark <video> --bin DIR --work DIR [--fps 2]
      persistent static high-contrast overlay near the frame border (temporal variance vs. rest of frame) + OCR on the corners.
  vision tools are heuristics (screening signals), see docs/research/editing-engine.md for measured behaviour.
"""
import json, os, re, subprocess, sys, glob
import numpy as np
import cv2

def arg(name, default=None):
    a = sys.argv
    return a[a.index(name) + 1] if name in a else default

def sh(cmd, timeout=600):
    p = subprocess.run(cmd, capture_output=True, timeout=timeout, start_new_session=False)
    return p

def frames(ffmpeg, video, work, fps, max_secs, name='f'):
    d = os.path.join(work, name); os.makedirs(d, exist_ok=True)
    vf = f"fps={fps},scale='if(gt(iw,ih),480,-2)':'if(gt(iw,ih),-2,480)':flags=area"
    p = sh([ffmpeg, '-hide_banner', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-t', str(max_secs), '-i', video, '-an', '-vf', vf, '-q:v', '2', os.path.join(d, 'f_%05d.jpg')])
    if p.returncode != 0: raise RuntimeError('frame extract failed: ' + p.stderr.decode('utf-8', 'replace')[-300:])
    return sorted(glob.glob(os.path.join(d, 'f_*.jpg')))

def dhash(gray):
    s = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA)
    bits = (s[:, 1:] > s[:, :-1]).flatten()
    v = 0
    for b in bits: v = (v << 1) | int(b)
    return f'{v:016x}'

def spectral_residual_centre(gray):
    g = cv2.resize(gray, (64, 64), interpolation=cv2.INTER_AREA).astype(np.float32)
    f = np.fft.fft2(g); amp = np.abs(f); phase = np.angle(f)
    la = np.log(amp + 1e-6); res = la - cv2.blur(la, (3, 3))
    sal = np.abs(np.fft.ifft2(np.exp(res + 1j * phase))) ** 2
    sal = cv2.GaussianBlur(sal.astype(np.float32), (0, 0), 3)
    thr = np.percentile(sal, 80); m = sal >= thr
    ys, xs = np.nonzero(m); w = sal[m]
    if w.sum() <= 0: return 0.5, 0.5, 0.0
    cx = float((xs * w).sum() / w.sum() + 0.5) / 64; cy = float((ys * w).sum() / w.sum() + 0.5) / 64
    conc = float(sal[m].sum() / (sal.sum() + 1e-9))   # how much of the saliency mass sits in the top-20% area (1 = very concentrated)
    return min(max(cx, 0.0), 1.0), min(max(cy, 0.0), 1.0), conc

def cmd_features():
    video, work, bindir = sys.argv[2], arg('--work'), arg('--bin')
    fps = float(arg('--fps', '4')); max_secs = float(arg('--max-secs', '180')); models = arg('--models')
    files = frames(os.path.join(bindir, 'ffmpeg'), video, work, fps, max_secs)
    det = None; face_err = None
    if models and os.path.isfile(os.path.join(models, 'blaze_face_short_range.tflite')):
        try:
            import mediapipe as mp
            from mediapipe.tasks import python as mpt
            from mediapipe.tasks.python import vision as mpv
            det = mpv.FaceDetector.create_from_options(mpv.FaceDetectorOptions(
                base_options=mpt.BaseOptions(model_asset_path=os.path.join(models, 'blaze_face_short_range.tflite')), min_detection_confidence=0.5))
        except Exception as e:  # screening only: absence of face data must never crash planning
            face_err = f'{type(e).__name__}: {e}'[:200]
    else:
        face_err = 'model_missing'
    out, prev = [], None
    for i, fpath in enumerate(files):
        img = cv2.imread(fpath, cv2.IMREAD_COLOR)
        if img is None: continue
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY); hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
        small = cv2.resize(gray, (64, 64), interpolation=cv2.INTER_AREA).astype(np.float32)
        motion = float(np.abs(small - prev).mean() / 255.0) if prev is not None else None
        prev = small
        luma = float(gray.mean() / 255.0); lstd = float(gray.std() / 255.0)
        face = None
        if det is not None:
            try:
                r = det.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(img, cv2.COLOR_BGR2RGB)))
                if r.detections:
                    b = max(r.detections, key=lambda d: d.bounding_box.width * d.bounding_box.height).bounding_box
                    H, W = gray.shape
                    face = {'cx': round((b.origin_x + b.width / 2) / W, 4), 'cy': round((b.origin_y + b.height / 2) / H, 4), 'w': round(b.width / W, 4), 'h': round(b.height / H, 4)}
            except Exception as e:
                face_err = f'{type(e).__name__}: {e}'[:200]
        cx, cy, conc = spectral_residual_centre(gray)
        out.append({'t': round(i / fps, 3), 'sharp': round(float(cv2.Laplacian(gray, cv2.CV_64F).var()), 2), 'motion': None if motion is None else round(motion, 5),
                    'luma': round(luma, 4), 'luma_std': round(lstd, 4), 'sat': round(float(hsv[:, :, 1].mean() / 255.0), 4),
                    'black': bool(luma < 0.06 and lstd < 0.04), 'frozen': bool(motion is not None and motion < 0.0008),
                    'face': face, 'sal': {'cx': round(cx, 4), 'cy': round(cy, 4), 'conc': round(conc, 4)}, 'dhash': dhash(gray)})
    h, w = (cv2.imread(files[0]).shape[:2] if files else (0, 0))
    return {'schema': 'oge.edit_features.v1', 'sample_fps': fps, 'n': len(out), 'frame_w': w, 'frame_h': h, 'face_detector': 'mediapipe_blaze_face_short_range' if det else None, 'face_error': face_err, 'samples': out}

def cmd_words():
    video, work, bindir = sys.argv[2], arg('--work'), arg('--bin')
    ffmpeg, whisper = os.path.join(bindir, 'ffmpeg'), os.path.join(bindir, 'whisper-cli')
    wav = os.path.join(work, 'w.wav')
    p = sh([ffmpeg, '-hide_banner', '-nostdin', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', video, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav])
    if p.returncode != 0 or not os.path.exists(wav): return {'schema': 'oge.edit_words.v1', 'ok': True, 'has_audio': False, 'words': [], 'language': None}
    base = os.path.join(work, 'tr')
    vad = arg('--vad-model')
    p = sh([whisper, '-m', arg('--whisper-model'), '-f', wav, '-l', arg('--lang', 'auto'), '-oj', '-of', base, '-np', '-t', '4', '--suppress-nst', '-ml', '1', '-sow', *(['--vad', '-vm', vad] if vad else [])], 900)
    if p.returncode != 0 or not os.path.exists(base + '.json'): return {'schema': 'oge.edit_words.v1', 'ok': False, 'reason': 'whisper_failed', 'words': []}
    j = json.load(open(base + '.json', encoding='utf-8', errors='replace'))
    words = []
    for s in j.get('transcription', []):
        t = re.sub(r'\s+', ' ', s.get('text', '')).strip()
        a, b = int(s['offsets']['from']), int(s['offsets']['to'])
        if not t or re.fullmatch(r'[\[\(].*[\]\)]', t) or b <= a: continue
        if not re.search(r'[^\W_]', t):          # pure punctuation token: glue to previous word
            if words: words[-1]['text'] += t
            continue
        words.append({'start_ms': a, 'end_ms': b, 'text': t})
    return {'schema': 'oge.edit_words.v1', 'ok': True, 'has_audio': True, 'language': (j.get('result') or {}).get('language'), 'words': words}

def cmd_safezone():
    work, bindir = arg('--work'), arg('--bin')
    W, H = int(arg('--w')), int(arg('--h')); fr = [int(x) for x in arg('--frames').split(',') if x != '']
    ass, fontsdir = arg('--ass'), arg('--fontsdir')
    if not fr: return {'boxes': []}
    sel = '+'.join(f'eq(n\\,{n})' for n in fr)
    d = os.path.join(work, 'sz'); os.makedirs(d, exist_ok=True)
    for old in glob.glob(os.path.join(d, 's_*.png')): os.remove(old)
    p = subprocess.run([os.path.join(bindir, 'ffmpeg'), '-hide_banner', '-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', f'color=c=black:s={W}x{H}:r=30:d={(max(fr) + 2) / 30}',
            '-vf', f"ass={ass}:fontsdir={fontsdir},select='{sel}'", '-vsync', '0', os.path.join(d, 's_%03d.png')], capture_output=True, timeout=300, cwd=work)
    if p.returncode != 0: raise RuntimeError('ass render failed: ' + p.stderr.decode('utf-8', 'replace')[-400:])
    boxes = []
    for n, f in zip(sorted(fr), sorted(glob.glob(os.path.join(d, 's_*.png')))):
        g = cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2GRAY)
        ys, xs = np.nonzero(g > 12)
        boxes.append({'frame': n, 'bbox': None if len(xs) == 0 else {'left': int(xs.min()), 'top': int(ys.min()), 'right': int(xs.max()) + 1, 'bottom': int(ys.max()) + 1}})
    return {'w': W, 'h': H, 'boxes': boxes}

def cmd_watermark():
    video, work, bindir = sys.argv[2], arg('--work'), arg('--bin'); fps = float(arg('--fps', '2'))
    files = frames(os.path.join(bindir, 'ffmpeg'), video, work, fps, 120, 'wm')[:120]
    if len(files) < 6: return {'schema': 'oge.edit_watermark.v1', 'flagged': False, 'reason': 'too_few_frames', 'regions': []}
    g = np.stack([cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2GRAY).astype(np.float32) for f in files])
    H, W = g.shape[1:]
    tstd = g.std(axis=0); med = np.median(g, axis=0).astype(np.float32)
    gx = cv2.Sobel(med, cv2.CV_32F, 1, 0); gy = cv2.Sobel(med, cv2.CV_32F, 0, 1); edges = np.sqrt(gx ** 2 + gy ** 2)
    # Moving content blurs away in the temporal MEDIAN image, a persistent overlay stays sharp. So: strong edges of the median image
    # whose pixels barely vary over time = static structure. Semi-transparent logos are caught (the edge itself is static even though
    # the video shows through); a locked-off camera makes MANY border cells static -> that is background, not an overlay.
    R, C = 8, 6
    regions, interior, ring_edge, ring_static = [], [], 0, 0
    for r in range(R):
        for c in range(C):
            ys, ye, xs, xe = r * H // R, (r + 1) * H // R, c * W // C, (c + 1) * W // C
            ring = r in (0, R - 1) or c in (0, C - 1)
            E = edges[ys:ye, xs:xe] > 150; ne = float(E.mean())
            if not ring: interior.append(float(np.median(tstd[ys:ye, xs:xe]))); continue
            if ne < 0.02: continue
            ring_edge += 1; sef = float((tstd[ys:ye, xs:xe][E] < 10.0).mean())
            if sef >= 0.6:
                ring_static += 1
                regions.append({'cell': [r, c], 'box': [round(xs / W, 3), round(ys / H, 3), round(xe / W, 3), round(ye / H, 3)], 'static_edge_fraction': round(sef, 3), 'edge_density': round(ne, 3)})
    inner_motion = float(np.median(interior)) if interior else 0.0
    # OCR the four corners of the temporal-median frame (text that survives the median is static text)
    med = med.astype(np.uint8); ocr = []
    tess = os.path.join(bindir, 'tesseract')
    for name, (x0, y0, x1, y1) in {'tl': (0, 0, .4, .14), 'tr': (.6, 0, 1, .14), 'bl': (0, .86, .4, 1), 'br': (.6, .86, 1, 1)}.items():
        crop = med[int(y0 * H):int(y1 * H), int(x0 * W):int(x1 * W)]
        crop = cv2.resize(crop, None, fx=3, fy=3, interpolation=cv2.INTER_CUBIC); cp = os.path.join(work, f'ocr_{name}.png'); cv2.imwrite(cp, crop)
        t = subprocess.run([tess, cp, 'stdout', '--psm', '6', 'tsv'], capture_output=True, timeout=60).stdout.decode('utf-8', 'replace')
        ws = []
        for line in t.splitlines()[1:]:
            cols = line.split('\t')
            if len(cols) >= 12 and cols[11].strip():
                try: conf = float(cols[10])
                except ValueError: continue
                if conf >= 60 and re.search(r'[^\W_]{3,}', cols[11]): ws.append(cols[11].strip())
        if ws: ocr.append({'corner': name, 'text': ' '.join(ws)})
    moving = inner_motion > 10.0                                   # rest of the frame must actually change, otherwise "static" proves nothing
    # A logo is an ANOMALY among border cells; a locked-off camera makes most border cells static (background, not overlay) -> not flagged.
    static_frac = ring_static / max(1, ring_edge)
    flagged = bool(moving and static_frac < 0.5 and (0 < len(regions) <= 4 or len(ocr) > 0))
    return {'schema': 'oge.edit_watermark.v1', 'flagged': flagged, 'frame_motion_median_std': round(inner_motion, 2), 'ring_static_fraction': round(static_frac, 3), 'ring_cells_with_edges': ring_edge, 'regions': regions[:12], 'corner_text': ocr,
            'rule': 'border cell: >=2% strong edges in temporal-median image of which >=60% have temporal std<10; interior median temporal std>10; <50% of textured border cells static (locked-off camera = background); 1-4 such cells; OR static corner text (OCR conf>=60)'}

if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    try:
        res = {'features': cmd_features, 'words': cmd_words, 'safezone': cmd_safezone, 'watermark': cmd_watermark}[cmd]()
        print(json.dumps(res, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({'ok': False, 'error': f'{type(e).__name__}: {e}'})); sys.exit(1)
