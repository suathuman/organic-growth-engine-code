#!/usr/bin/env python3
"""Contact sheet for one research post: photos side by side + 4 evenly spaced frames per video (pinned ffmpeg, argv only).
Usage: contact_sheet.py <bin_dir> <source_dir> <out.jpg> <ref> [<ref> ...]"""
import json, os, subprocess, sys
b, src, out, refs = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
ff, fp = os.path.join(b, 'ffmpeg'), os.path.join(b, 'ffprobe')
args, filt, n = [], '', 0
for r in refs:
    p = os.path.join(src, r)
    if r.startswith('photos/'):
        args += ['-i', p]; filt += f'[{n}:v]scale=-2:400,setsar=1,pad=ceil(iw/2)*2:400[v{n}];'; n += 1
    else:
        d = float(json.loads(subprocess.run([fp, '-v', 'error', '-protocol_whitelist', 'file', '-show_entries', 'format=duration', '-of', 'json', p], capture_output=True, timeout=60).stdout)['format']['duration'])
        for k in (1, 3, 5, 7):
            args += ['-ss', f'{d * k / 8:.2f}', '-i', p]; filt += f'[{n}:v]scale=-2:400,setsar=1,pad=ceil(iw/2)*2:400[v{n}];'; n += 1
ins = ''.join(f'[v{j}]' for j in range(n))
graph = filt + (f'{ins}hstack=inputs={n}[h];[h]scale=min(2600\\,iw):-2[o]' if n > 1 else f'[v0]copy[o]')
r = subprocess.run([ff, '-hide_banner', '-loglevel', 'error', '-y', *args, '-filter_complex', graph, '-map', '[o]', '-frames:v', '1', out], capture_output=True, timeout=300)
print(out if r.returncode == 0 else r.stderr.decode()[:300])
