#!/usr/bin/env python3
"""Measures how well the MediaPipe anatomy heuristic agrees with the model-review anatomy_defects of the Ai MODA semantic files.
Runs vision_qa.py anatomy on every photo of every album (venv python passed as argv[2]). Output: confusion counts + per-album rows."""
import glob, json, os, subprocess, sys
P, VPY = sys.argv[1], sys.argv[2]
D = os.path.join(P, 'daten/research/ai-moda/derived'); albums = json.load(open(os.path.join(D, 'albums.json')))['albums']
rows = []
for f in sorted(glob.glob(os.path.join(D, 'semantic', '*.json'))):
    if os.path.basename(f).startswith('_'): continue
    s = json.load(open(f)); aid = str(s.get('album_id'))
    photos = [r for r in albums.get(aid, []) if r.startswith('photos/')]
    if not photos: continue
    review = bool(s.get('anatomy_defects'))
    flags = []
    for ph in photos:
        r = subprocess.run([VPY, '-I', os.path.join(P, 'code/workers/media/vision_qa.py'), 'anatomy', os.path.join(P, 'daten/research/ai-moda/source', ph), '--models', os.path.join(P, 'daten/models/mediapipe')], capture_output=True, timeout=120)
        try: flags += json.loads(r.stdout).get('flags', [])
        except Exception: pass
    rows.append({'album': aid, 'photos': len(photos), 'review_defect': review, 'heuristic_flag': bool(flags), 'flags': flags[:6]})
tp = sum(r['review_defect'] and r['heuristic_flag'] for r in rows); fp = sum(not r['review_defect'] and r['heuristic_flag'] for r in rows)
fn = sum(r['review_defect'] and not r['heuristic_flag'] for r in rows); tn = sum(not r['review_defect'] and not r['heuristic_flag'] for r in rows)
out = {'albums': len(rows), 'photos': sum(r['photos'] for r in rows), 'tp': tp, 'fp': fp, 'fn': fn, 'tn': tn,
       'recall_vs_review': round(tp / max(1, tp + fn), 3), 'precision_vs_review': round(tp / max(1, tp + fp), 3),
       'note': 'reference = model review on downscaled contact sheets (not human ground truth)', 'rows': rows}
json.dump(out, open(os.path.join(D, 'anatomy-heuristic-agreement.json'), 'w'), indent=1)
print(json.dumps({k: v for k, v in out.items() if k != 'rows'}))
