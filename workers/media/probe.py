#!/usr/bin/env python3
"""OGE media probe (spec §8.2, §10.3). Stdlib only, Python 3.12 (ADR-011).

Reports container/stream facts via ffprobe AND verifies the file actually decodes end-to-end (ffmpeg -f null),
so "full coverage" can be based on decoded duration, not container metadata. Output: one JSON object on stdout.
Untrusted input: run with `python -I`, hard timeout, size limit, no shell.
Usage: probe.py <file> [--max-bytes N] [--timeout S]
"""
import json, subprocess, sys, os, re, shutil, hashlib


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

def main(argv):
    path = argv[1]; max_bytes = 2 * 1024**3; timeout = 300
    if '--max-bytes' in argv: max_bytes = int(argv[argv.index('--max-bytes') + 1])
    if '--timeout' in argv: timeout = int(argv[argv.index('--timeout') + 1])
    out = {'file_sha256': None, 'ok': False, 'reason': None}
    try:
        st = os.stat(path)
    except OSError:
        out['reason'] = 'not_found'; return out
    if not os.path.isfile(path) or st.st_size == 0: out['reason'] = 'not_regular_or_empty'; return out
    if st.st_size > max_bytes: out['reason'] = 'too_large'; return out
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''): h.update(chunk)
    out['file_sha256'] = h.hexdigest()
    ffprobe, ffmpeg = shutil.which('ffprobe'), shutil.which('ffmpeg')
    if not ffprobe or not ffmpeg: out['reason'] = 'ffmpeg_missing'; return out
    try:
        p = _run([ffprobe, '-v', 'error', '-protocol_whitelist', 'file', '-show_streams', '-show_format', '-of', 'json', path], timeout)
    except subprocess.TimeoutExpired:
        out['reason'] = 'probe_timeout'; return out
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
    w, hgt = int(v.get('width', 0)), int(v.get('height', 0))
    out.update({'width': w, 'height': hgt, 'aspect_9_16': w * 16 == hgt * 9, 'video_codec': v.get('codec_name'),
                'audio_codec': a.get('codec_name') if a else None, 'has_audio': a is not None,
                'container_duration_ms': round(float(meta.get('format', {}).get('duration', 0)) * 1000) or None})
    # Full decode: ffmpeg reports progress time; any decode error => not ok.
    try:
        d = _run([ffmpeg, '-v', 'error', '-nostdin', '-xerror', '-protocol_whitelist', 'file,pipe', '-i', path, '-map', '0:v:0', *(['-map', '0:a:0'] if a else []), '-f', 'null', '-progress', 'pipe:1', '-'], timeout)
    except subprocess.TimeoutExpired:
        out['reason'] = 'decode_timeout'; return out
    times = [int(x) for x in re.findall(rb'out_time_us=(\d+)', d.stdout)]
    out['decoded_duration_ms'] = round(max(times) / 1000) if times else None
    out['decode_errors'] = d.stderr.decode('utf-8', 'replace')[:500] or None
    if d.returncode != 0 or out['decode_errors']: out['reason'] = 'decode_error'; return out
    if not out['decoded_duration_ms']: out['reason'] = 'zero_decoded_duration'; return out
    out['ok'] = True
    return out

if __name__ == '__main__':
    if len(sys.argv) < 2: print(json.dumps({'ok': False, 'reason': 'usage'})); sys.exit(2)
    print(json.dumps(main(sys.argv)))
