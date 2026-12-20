#!/usr/bin/env python3
"""OGE media analysis worker (spec §8.2): scene cuts, on-screen text (OCR) and speech transcript, all as [start_ms, end_ms)
segments, plus a machine-observed hook summary for the first 3 s. Stdlib only, Python 3.12 (ADR-011).

Tools are the PINNED project-local binaries (pixi: ffmpeg 8.1, tesseract 5.5, whisper.cpp 1.9) — never whatever is on PATH.
Every result records tool versions and the model SHA-256 so a segment can be traced to exactly what produced it.
Output is a machine observation, not a verified judgement: status ceiling REFERENCE_TESTED until checked on real footage.
Untrusted input: run with `python -I`, hard timeouts, size limit, argv-only subprocesses (no shell), temp dir per call.

Usage: analyze.py <file> --bin <pixi-bin-dir> --whisper-model <ggml.bin> [--ocr-fps 2] [--scene-threshold 10]
                  [--lang auto] [--max-bytes N] [--timeout S] [--no-transcript] [--no-ocr]
"""
import hashlib, json, os, re, subprocess, sys, tempfile

SCHEMA = 'oge.media_analysis.v1'


def arg(argv, name, default=None):
    return argv[argv.index(name) + 1] if name in argv else default


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()



# --- audit M-8: bounded, killable subprocesses (shared snippet; scripts run with -I so no local imports) ---
import signal as _signal, tempfile as _tempfile
_ACTIVE = []
MAX_CAPTURE = 64 * 1024 * 1024
class _Res:
    def __init__(self, rc, out, err): self.returncode, self.stdout, self.stderr = rc, out, err
def _run(cmd, timeout):
    """Child runs in its own process group; on timeout or SIGTERM the whole group is killed (no orphaned ffmpeg/whisper);
    stdout/stderr spill to temp files and at most MAX_CAPTURE bytes of each are read back."""
    with _tempfile.TemporaryFile() as fo, _tempfile.TemporaryFile() as fe:
        p = subprocess.Popen(cmd, stdout=fo, stderr=fe, start_new_session=True)
        _ACTIVE.append(p)
        try:
            rc = p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            try: os.killpg(p.pid, _signal.SIGKILL)
            except ProcessLookupError: pass
            p.wait(); raise
        finally:
            _ACTIVE.remove(p)
        fo.seek(0); fe.seek(0)
        return _Res(rc, fo.read(MAX_CAPTURE), fe.read(MAX_CAPTURE))
def _on_term(signum, frame):
    for p in list(_ACTIVE):
        try: os.killpg(p.pid, _signal.SIGKILL)
        except ProcessLookupError: pass
    os._exit(143)
_signal.signal(_signal.SIGTERM, _on_term)
# --- end snippet ---
def run(cmd, timeout):
    return _run(cmd, timeout)


def norm_text(s):
    return re.sub(r'\s+', ' ', s).strip()


def tool_version(cmd, timeout=30):
    try:
        p = run(cmd, timeout)
        line = (p.stdout or p.stderr).decode('utf-8', 'replace').splitlines()
        return line[0].strip() if line else None
    except Exception:
        return None


def scenes(ffmpeg, path, duration_ms, threshold, timeout):
    """Cut points from ffmpeg scdet (score 0-100). Segments are contiguous and cover [0, duration)."""
    p = run([ffmpeg, '-hide_banner', '-nostdin', '-v', 'info', '-protocol_whitelist', 'file,pipe', '-i', path, '-map', '0:v:0', '-vf', f'scdet=threshold={threshold}', '-f', 'null', '-'], timeout)
    if p.returncode != 0:
        return None, 'scene_detect_failed'
    err = p.stderr.decode('utf-8', 'replace')
    cuts = []
    for score, t in re.findall(r'lavfi\.scd\.score:\s*([0-9.]+),\s*lavfi\.scd\.time:\s*([0-9.]+)', err):
        ms = round(float(t) * 1000)
        if 0 < ms < duration_ms and (not cuts or ms - cuts[-1]['at_ms'] > 0):
            cuts.append({'at_ms': ms, 'score': round(float(score), 2)})
    bounds = [0] + [c['at_ms'] for c in cuts] + [duration_ms]
    segs = [{'start_ms': a, 'end_ms': b} for a, b in zip(bounds, bounds[1:]) if b > a]
    return {'cuts': cuts, 'segments': segs, 'threshold': threshold}, None


def ocr(ffmpeg, tesseract, path, duration_ms, fps, tmp, timeout, max_frames=360):
    """Samples frames at `fps`, OCRs each (tesseract TSV, word conf >= 60), merges identical consecutive text into spans."""
    step = 1000.0 / fps
    n = min(max_frames, int(duration_ms // step) + 1)
    fdir = os.path.join(tmp, 'frames'); os.mkdir(fdir)
    p = run([ffmpeg, '-hide_banner', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', path, '-map', '0:v:0', '-vf', f'fps={fps}:round=down', '-frames:v', str(n),
             '-start_number', '0', os.path.join(fdir, 'f_%05d.png')], timeout)
    if p.returncode != 0:
        return None, 'frame_extract_failed'
    frames = sorted(x for x in os.listdir(fdir) if x.endswith('.png'))
    obs = []
    for i, name in enumerate(frames):
        t = run([tesseract, os.path.join(fdir, name), 'stdout', '--psm', '11', 'tsv'], 60)
        words, confs = [], []
        for line in t.stdout.decode('utf-8', 'replace').splitlines()[1:]:
            cols = line.split('\t')
            if len(cols) >= 12 and cols[11].strip():
                try:
                    c = float(cols[10])
                except ValueError:
                    continue
                w = cols[11].strip()
                # Texture noise filter (observed on test patterns: '‘wh a', '&'): keep only words with >=2 consecutive alphanumerics.
                if c >= 60 and re.search(r'[^\W_]{2,}', w):
                    words.append(w); confs.append(c)
        obs.append({'t_ms': round(i * step), 'text': norm_text(' '.join(words)), 'conf': round(sum(confs) / len(confs) / 100, 3) if confs else None})
    spans = []
    for o in obs:
        end = min(duration_ms, round(o['t_ms'] + step))
        if spans and spans[-1]['text'].lower() == o['text'].lower() and spans[-1]['end_ms'] >= o['t_ms']:
            spans[-1]['end_ms'] = end
            if o['conf'] is not None:
                spans[-1]['_c'].append(o['conf'])
        else:
            spans.append({'start_ms': o['t_ms'], 'end_ms': end, 'text': o['text'], '_c': [o['conf']] if o['conf'] is not None else []})
    out = []
    for s in spans:
        if len(re.findall(r'[^\W_]', s['text'])) >= 3 and s['end_ms'] > s['start_ms']:
            out.append({'start_ms': s['start_ms'], 'end_ms': s['end_ms'], 'text': s['text'], 'conf': round(sum(s['_c']) / len(s['_c']), 3) if s['_c'] else None})
    expected = int(duration_ms // step) + 1
    return {'fps': fps, 'frames': len(frames), 'spans': out, 'resolution_ms': round(step),
            'truncated': expected > max_frames, 'covered_ms': min(duration_ms, round(len(frames) * step))}, None


def audio_activity(ffmpeg, path, duration_ms, timeout, noise_db=-35, min_silence_s=0.15):
    """Energy-based audio onset/activity (ffmpeg silencedetect). Whisper segment timestamps are coarse (observed: speech at
    500 ms reported as 0 ms), so hook timing uses this measurement, not the transcript offsets."""
    p = run([ffmpeg, '-hide_banner', '-nostdin', '-v', 'info', '-protocol_whitelist', 'file,pipe', '-i', path, '-map', '0:a:0', '-af', f'silencedetect=noise={noise_db}dB:d={min_silence_s}', '-f', 'null', '-'], timeout)
    if p.returncode != 0:
        return None, 'silencedetect_failed'
    err = p.stderr.decode('utf-8', 'replace')
    events = sorted([(float(t) * 1000, 'start') for t in re.findall(r'silence_start:\s*(-?[0-9.]+)', err)] +
                    [(float(t) * 1000, 'end') for t in re.findall(r'silence_end:\s*([0-9.]+)', err)])
    silent, active, cur, in_sil = [], [], 0, False
    for t, kind in events:
        t = max(0, min(duration_ms, round(t)))
        if kind == 'start' and not in_sil:
            if t > cur: active.append({'start_ms': cur, 'end_ms': t})
            cur, in_sil = t, True
        elif kind == 'end' and in_sil:
            if t > cur: silent.append({'start_ms': cur, 'end_ms': t})
            cur, in_sil = t, False
    if not in_sil and duration_ms > cur: active.append({'start_ms': cur, 'end_ms': duration_ms})
    active = [x for x in active if x['end_ms'] - x['start_ms'] >= 50]
    return {'noise_db': noise_db, 'active': active, 'onset_ms': active[0]['start_ms'] if active else None}, None


def transcript(ffmpeg, whisper, model, path, lang, tmp, timeout, vad=None):
    wav = os.path.join(tmp, 'audio.wav')
    p = run([ffmpeg, '-hide_banner', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', path, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], timeout)
    if p.returncode != 0:
        return None, 'audio_extract_failed'
    base = os.path.join(tmp, 'tr')
    p = run([whisper, '-m', model, '-f', wav, '-l', lang, '-oj', '-of', base, '-np', '-t', '4', '--suppress-nst', *(['--vad', '-vm', vad] if vad else [])], timeout)
    if p.returncode != 0 or not os.path.exists(base + '.json'):
        return None, 'whisper_failed'
    with open(base + '.json', encoding='utf-8', errors='replace') as f:
        j = json.load(f)
    segs = []
    for s in j.get('transcription', []):
        a, b = int(s['offsets']['from']), int(s['offsets']['to'])
        text = norm_text(s.get('text', ''))
        if text and b > a:
            segs.append({'start_ms': a, 'end_ms': b, 'text': text})
    return {'language': (j.get('result') or {}).get('language'), 'segments': segs}, None


def main(argv):
    path = argv[1]
    bindir = arg(argv, '--bin'); model = arg(argv, '--whisper-model'); vad = arg(argv, '--vad-model')
    fps = float(arg(argv, '--ocr-fps', '2')); thr = float(arg(argv, '--scene-threshold', '10'))
    lang = arg(argv, '--lang', 'auto'); timeout = int(arg(argv, '--timeout', '600')); max_bytes = int(arg(argv, '--max-bytes', str(2 * 1024 ** 3)))
    out = {'schema': SCHEMA, 'ok': False, 'reason': None, 'file_sha256': None, 'observation': 'machine', 'errors': [], 'warnings': []}
    if not bindir or not os.path.isdir(bindir):
        out['reason'] = 'bin_dir_required'; return out
    ffmpeg, ffprobe, tess, whisper = (os.path.join(bindir, x) for x in ('ffmpeg', 'ffprobe', 'tesseract', 'whisper-cli'))
    try:
        st = os.stat(path)
    except OSError:
        out['reason'] = 'not_found'; return out
    if not os.path.isfile(path) or st.st_size == 0: out['reason'] = 'not_regular_or_empty'; return out
    if st.st_size > max_bytes: out['reason'] = 'too_large'; return out
    out['file_sha256'] = sha256_file(path)
    p = run([ffprobe, '-v', 'error', '-protocol_whitelist', 'file', '-show_streams', '-show_format', '-of', 'json', path], timeout)
    if p.returncode != 0: out['reason'] = 'probe_failed'; return out
    meta = json.loads(p.stdout or b'{}')
    streams = meta.get('streams', [])
    v = next((s for s in streams if s.get('codec_type') == 'video'), None)
    a = next((s for s in streams if s.get('codec_type') == 'audio'), None)
    if v is None: out['reason'] = 'no_video_stream'; return out
    # Audit M-8: untrusted media — container allowlist (no HLS/concat/playlist demuxers), dimension and duration caps.
    fmt = str(meta.get('format', {}).get('format_name', ''))
    if fmt not in ('mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm'): out['reason'] = f'container_not_allowed:{fmt[:40]}'; return out
    if int(v.get('width', 0)) > 4096 or int(v.get('height', 0)) > 4096: out['reason'] = 'dimensions_exceed_limit'; return out
    if float(meta.get('format', {}).get('duration', 0) or 0) > 15 * 60: out['reason'] = 'duration_exceeds_limit'; return out
    duration_ms = round(float(meta.get('format', {}).get('duration', 0)) * 1000)
    if duration_ms <= 0: out['reason'] = 'unknown_duration'; return out
    out.update({'duration_ms': duration_ms, 'width': int(v.get('width', 0)), 'height': int(v.get('height', 0)), 'has_audio': a is not None})
    out['tools'] = {'ffmpeg': tool_version([ffmpeg, '-version']), 'tesseract': tool_version([tess, '--version']),
                    'whisper_model_sha256': sha256_file(model) if model and os.path.isfile(model) else None,
                    # Speech gate: without VAD, whisper invented text on tone+noise in 1 of 4 runs (2026-11-28).
                    'vad_model_sha256': sha256_file(vad) if vad and os.path.isfile(vad) else None,
                    'scene_threshold': thr, 'ocr_fps': fps, 'lang': lang}
    with tempfile.TemporaryDirectory(prefix='oge-analyze-') as tmp:
        try:
            sc, e = scenes(ffmpeg, path, duration_ms, thr, timeout); out['scenes'] = sc
            if e: out['errors'].append(e)
            if '--no-ocr' not in argv:
                oc, e = ocr(ffmpeg, tess, path, duration_ms, fps, tmp, timeout); out['ocr'] = oc
                if e: out['errors'].append(e)
                if oc and oc['truncated']: out['warnings'].append(f"ocr_truncated_at_{oc['covered_ms']}ms")
            out['transcript'] = None
            if a is not None:
                aa, e = audio_activity(ffmpeg, path, duration_ms, timeout); out['audio'] = aa
                if e: out['errors'].append(e)
            else:
                out['audio'] = None
            if '--no-transcript' in argv:
                pass
            elif a is None:
                out['transcript'] = {'language': None, 'segments': [], 'null_reason': 'no_audio_stream'}
            elif not out['tools']['whisper_model_sha256']:
                out['transcript'] = None; out['errors'].append('whisper_model_missing')
            else:
                tr, e = transcript(ffmpeg, whisper, model, path, lang, tmp, timeout, vad if out['tools']['vad_model_sha256'] else None); out['transcript'] = tr
                if not out['tools']['vad_model_sha256']: out['warnings'].append('no_vad_speech_gate')
                if e: out['errors'].append(e)
        except subprocess.TimeoutExpired:
            out['reason'] = 'timeout'; return out
    # Hook summary (first 3 s) — machine-observed, used as research features, never as a verdict.
    cuts = (out.get('scenes') or {}).get('cuts', [])
    spans = (out.get('ocr') or {}).get('spans', [])
    segs = (out.get('transcript') or {}).get('segments', []) if out.get('transcript') else []
    out['hook'] = {
        'first_cut_ms': cuts[0]['at_ms'] if cuts else None,
        'cuts_in_first_3000ms': sum(1 for c in cuts if c['at_ms'] < 3000),
        'text_in_first_1000ms': [s['text'] for s in spans if s['start_ms'] < 1000],
        'audio_onset_ms': (out.get('audio') or {}).get('onset_ms'),   # any sound (music too), not speech
        'transcript_start_ms_coarse': segs[0]['start_ms'] if segs else None,
        'speech_in_first_3000ms': ' '.join(s['text'] for s in segs if s['start_ms'] < 3000) or None,
    }
    out['ok'] = not out['errors']
    if out['errors'] and not out['reason']: out['reason'] = 'partial'
    return out


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(json.dumps({'ok': False, 'reason': 'usage'})); sys.exit(2)
    print(json.dumps(main(sys.argv), ensure_ascii=False))
