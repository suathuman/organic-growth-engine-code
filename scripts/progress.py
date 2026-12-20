#!/usr/bin/env python3
"""OGE progress tracker CLI — writes ops/dashboard/progress.json atomically.
Usage:
  progress.py step <id> <status> [note]     status: todo|doing|done|blocked|failed
  progress.py log <level> <message>         level: info|ok|warn|error
  progress.py now <text>                    current activity line
"""
import json, os, sys, tempfile, datetime
from pathlib import Path
P = Path(__file__).resolve().parent.parent / 'ops' / 'dashboard' / 'progress.json'
def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')
def load(): return json.loads(P.read_text())
def save(d):
    d['updated_at'] = now()
    fd, tmp = tempfile.mkstemp(dir=P.parent, suffix='.tmp')
    with os.fdopen(fd, 'w') as f: json.dump(d, f, ensure_ascii=False, indent=1)
    os.replace(tmp, P)
def main(a):
    d = load()
    if a[0] == 'step':
        sid, st = a[1], a[2]
        assert st in ('todo','doing','done','blocked','failed'), st
        for ph in d['phases']:
            for s in ph['steps']:
                if s['id'] == sid:
                    s['status'] = st; s['at'] = now()
                    if len(a) > 3: s['note'] = a[3]
                    d['log'].insert(0, {'at': now(), 'level': {'done':'ok','failed':'error','blocked':'warn'}.get(st,'info'), 'msg': f"[{sid}] {s['title']} → {st}" + (f" — {a[3]}" if len(a)>3 else '')})
                    break
            else: continue
            break
        else: sys.exit(f'unknown step {sid}')
    elif a[0] == 'log':
        d['log'].insert(0, {'at': now(), 'level': a[1], 'msg': a[2]})
    elif a[0] == 'now':
        d['current'] = a[1]
    d['log'] = d['log'][:300]
    save(d)
if __name__ == '__main__': main(sys.argv[1:])
