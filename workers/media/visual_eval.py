#!/usr/bin/env python3
"""Visual evaluation — machine metrics (Extension 002 §8). Stdlib + pinned ffmpeg only; runs on CPU; no model weights.
Implements the cheap, reimplementable parts identified in docs/research/visual-generation-research.md §D:
  - temporal_flicker   VBench-style: mean |frame_t − frame_t−1| on luma (signalstats YDIF) → score = (255 − mean)/255
  - sharpness          ffmpeg blurdetect (lower blur = sharper) per frame
  - exposure_clipping  share of frames whose luma 1%/99% percentiles touch 16/235 (signalstats YLOW/YHIGH)
  - scene_cuts         ffmpeg scdet count (product/loop clips usually expect 0)
  - palette_distance   mean nearest-palette RGB distance of downsampled pixels vs. a HEX palette (0 = on palette)
  - aspect/duration    from ffprobe
Everything else (product fidelity, anatomy, prompt adherence, commercial suitability) is NOT machine-scored here: it is
reported as `requires_review` so a high technical score can never stand in for human judgement.
Usage: visual_eval.py <file> --bin <dir> [--palette '#RRGGBB,#RRGGBB'] [--expect-aspect 9:16] [--expect-duration-ms N]
"""
import json, os, re, subprocess, sys

def arg(a, k, d=None): return a[a.index(k) + 1] if k in a else d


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
def run(cmd, t=600): return _run(cmd, t)

def main(a):
    f, b = a[1], arg(a, '--bin')
    ff, fp = os.path.join(b, 'ffmpeg'), os.path.join(b, 'ffprobe')
    out = {'schema': 'oge.visual_eval.v1', 'ok': False, 'score_source': 'machine_metric', 'metrics': {}, 'requires_review':
           ['product_fidelity', 'human_anatomy', 'prompt_adherence', 'physical_plausibility', 'commercial_suitability', 'character_consistency']}
    p = run([fp, '-v', 'error', '-protocol_whitelist', 'file', '-show_streams', '-show_format', '-of', 'json', f])
    if p.returncode != 0: out['reason'] = 'probe_failed'; return out
    meta = json.loads(p.stdout); v = next((s for s in meta.get('streams', []) if s.get('codec_type') == 'video'), None)
    if not v: out['reason'] = 'no_video_stream'; return out
    fmt = str(meta.get('format', {}).get('format_name', ''))
    if fmt not in ('mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm', 'image2', 'png_pipe', 'jpeg_pipe', 'webp_pipe'): out['reason'] = f'container_not_allowed:{fmt}'; return out
    w, h = int(v.get('width', 0)), int(v.get('height', 0)); dur = float(meta.get('format', {}).get('duration', 0) or 0)
    is_still = fmt.endswith('_pipe') or fmt == 'image2' or dur == 0
    m = out['metrics']; m['width'], m['height'], m['duration_ms'], m['still'] = w, h, round(dur * 1000), is_still
    ea = arg(a, '--expect-aspect')
    if ea: aw, ah = map(int, ea.split(':')); m['aspect_ok'] = w * ah == h * aw
    ed = arg(a, '--expect-duration-ms')
    if ed and not is_still: m['duration_ok'] = abs(round(dur * 1000) - int(ed)) <= 250
    # signalstats + blurdetect in one decode pass (frames downscaled to 360p for speed; metrics are relative)
    p = run([ff, '-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-i', f, '-map', '0:v:0', '-vf',
             'scale=-2:360,signalstats,blurdetect,metadata=print:file=-', '-f', 'null', '-'])
    txt = p.stdout.decode('utf-8', 'replace')
    ydif = [float(x) for x in re.findall(r'lavfi\.signalstats\.YDIF=([0-9.]+)', txt)]
    ylow = [float(x) for x in re.findall(r'lavfi\.signalstats\.YLOW=([0-9.]+)', txt)]
    yhigh = [float(x) for x in re.findall(r'lavfi\.signalstats\.YHIGH=([0-9.]+)', txt)]
    blur = [float(x) for x in re.findall(r'lavfi\.blur=([0-9.]+)', txt)]
    if not ylow: out['reason'] = 'decode_failed'; return out
    if not is_still and len(ydif) > 1:
        mean = sum(ydif[1:]) / (len(ydif) - 1)
        m['temporal_flicker_mean_abs_diff'] = round(mean, 3); m['temporal_flicker_score'] = round((255 - mean) / 255, 4)
    m['blur_mean'] = round(sum(blur) / len(blur), 3) if blur else None
    m['exposure_clipped_frame_share'] = round(sum(1 for lo, hi in zip(ylow, yhigh) if lo <= 16 or hi >= 235) / len(ylow), 3)
    if not is_still:
        sc = run([ff, '-hide_banner', '-nostdin', '-v', 'info', '-protocol_whitelist', 'file', '-i', f, '-map', '0:v:0', '-vf', 'scdet=threshold=10', '-f', 'null', '-'])
        m['scene_cuts'] = len(re.findall(r'lavfi\.scd\.time', sc.stderr.decode('utf-8', 'replace')))
    pal = arg(a, '--palette')
    if pal:
        cols = [tuple(int(c[i:i + 2], 16) for i in (1, 3, 5)) for c in pal.split(',') if re.fullmatch(r'#[0-9A-Fa-f]{6}', c)]
        r = run([ff, '-hide_banner', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-i', f, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=32:32', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
        px = r.stdout
        if cols and len(px) >= 3:
            ds = [min(((px[i] - c[0]) ** 2 + (px[i + 1] - c[1]) ** 2 + (px[i + 2] - c[2]) ** 2) ** 0.5 for c in cols) for i in range(0, len(px) - 2, 3)]
            m['palette_distance_mean'] = round(sum(ds) / len(ds), 2)   # 0 = every sampled pixel on a palette colour; max ≈ 441
    out['ok'] = True
    return out

if __name__ == '__main__':
    print(json.dumps(main(sys.argv)))
