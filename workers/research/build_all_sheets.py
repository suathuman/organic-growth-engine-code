#!/usr/bin/env python3
"""Builds one contact sheet per Ai MODA album (and per unanchored media item) via contact_sheet.py. Idempotent (skips existing).
Usage: build_all_sheets.py <project_dir>"""
import json, os, subprocess, sys
P = sys.argv[1]; D = os.path.join(P, 'daten/research/ai-moda/derived'); out = os.path.join(D, 'sheets-all'); os.makedirs(out, exist_ok=True)
a = json.load(open(os.path.join(D, 'albums.json')))
jobs = [(k, v) for k, v in a['albums'].items()] + [(f"u-{os.path.basename(r).split('.')[0]}", [r]) for r in a['unanchored']]
made = 0
for k, refs in jobs:
    o = os.path.join(out, f'{k}.jpg')
    if os.path.exists(o): continue
    r = subprocess.run([sys.executable, '-I', os.path.join(P, 'code/workers/research/contact_sheet.py'), os.path.join(P, 'code/.pixi/envs/default/bin'),
                        os.path.join(P, 'daten/research/ai-moda/source'), o, *refs], capture_output=True, timeout=600)
    made += r.returncode == 0 and os.path.exists(o)
print(json.dumps({'jobs': len(jobs), 'made_now': made, 'present': len(os.listdir(out))}))
