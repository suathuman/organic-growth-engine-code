#!/usr/bin/env python3
"""Native (pixi/conda-forge) dependency license gate. Fails on missing licenses and on network-copyleft / non-free terms.
GPL components are allowed ONLY because OGE invokes them as separate CLI processes (ffmpeg, x264/x265 inside ffmpeg) and never
links or redistributes them; any new GPL package must be added to CLI_ONLY_GPL deliberately. Model weights are checked by hash."""
import json, glob, hashlib, os, sys
CODE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DENY = ('AGPL', 'SSPL', 'BUSL', 'Commons-Clause', 'proprietary', 'NonCommercial', 'CC-BY-NC')
# Reviewed 2026-11-28: GPL packages that live only inside the local tool environment (separate processes; nothing linked into
# or shipped with OGE code). freetype is dual "GPL-2.0-only OR FTL" (FTL chosen). Adding a package here is a deliberate decision.
CLI_ONLY_GPL = {'ffmpeg': 'invoked as CLI', 'x264': 'inside ffmpeg CLI', 'x265': 'inside ffmpeg CLI', 'lzo': 'ffmpeg dependency',
                'readline': 'psql CLI line editing'}
MODELS = {'whisper/ggml-small.bin': '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',  # MIT (openai/whisper)
          'whisper/ggml-silero-v5.1.2.bin': '29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf',  # MIT (snakers4/silero-vad)
          'mediapipe/hand_landmarker.task': 'fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1',  # Apache-2.0
          'mediapipe/pose_landmarker_lite.task': '59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a',
          'mediapipe/blaze_face_short_range.tflite': 'b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f',
          'whisper/ggml-base.bin': '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe'}
bad, rows = [], []
for f in sorted(glob.glob(os.path.join(CODE, '.pixi/envs/default/conda-meta/*.json'))):
    j = json.load(open(f)); lic = (j.get('license') or '').strip(); n = j['name']
    rows.append({'name': n, 'version': j['version'], 'license': lic})
    if not lic: bad.append(f'{n}: no license metadata')
    elif any(d.lower() in lic.lower() for d in DENY): bad.append(f'{n}: denied license {lic}')
    else:
        # Disjunctive SPDX ("A OR B"): acceptable if at least one alternative is non-GPL (we elect that one).
        alts = [x.strip(' ()') for x in lic.replace(' or ', ' OR ').split(' OR ')]
        strong = all('GPL' in x and 'LGPL' not in x for x in alts)
        if strong and n not in CLI_ONLY_GPL: bad.append(f'{n}: GPL ({lic}) not in CLI_ONLY_GPL')
mdir = os.path.join(os.path.dirname(CODE), 'daten/models')
for rel, want in MODELS.items():
    p = os.path.join(mdir, rel)
    if os.path.exists(p):
        h = hashlib.sha256(open(p, 'rb').read()).hexdigest()
        if h != want: bad.append(f'model {rel}: sha256 {h} != pinned')
print(f'{len(rows)} native packages; GPL (CLI-only): {sorted(r["name"] for r in rows if r["name"] in CLI_ONLY_GPL)}')
if '--json' in sys.argv: print(json.dumps(rows, indent=1))
if bad: print('\n'.join(bad)); sys.exit(1)
