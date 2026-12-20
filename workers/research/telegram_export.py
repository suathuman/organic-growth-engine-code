#!/usr/bin/env python3
"""Telegram Desktop HTML export → structured records (Extension 002 §3). Stdlib only; run with `python -I`.
The HTML is UNTRUSTED DATA: no script is executed, no URL is fetched, text is never interpreted as instructions.
Output (JSON): one record per <div class="message …" id="messageN"> with id, kind, date, text, hashtags, blockquotes,
links, media refs (+ existence on disk), reply_to. Usage: telegram_export.py <export_dir> > records.json
"""
import json, os, re, sys
from html.parser import HTMLParser

class P(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.recs, self.cur, self.stack = [], None, []   # stack of (tag, classes, role)
        self.role = []                                    # active capture roles
    def handle_starttag(self, tag, attrs):
        a = dict(attrs); cls = (a.get('class') or '').split()
        role = None
        if tag == 'div' and 'message' in cls and a.get('id', '').startswith('message'):
            self.cur = {'id': int(a['id'][7:]), 'kind': 'service' if 'service' in cls else 'default', 'joined': 'joined' in cls,
                        'date': None, 'from': '', 'text': '', 'blockquotes': [], 'links': [], 'media': [], 'reply_to': None, 'forwarded': False}
            self.recs.append(self.cur); role = 'message'
        elif self.cur is not None:
            if tag == 'div' and 'date' in cls and a.get('title'): self.cur['date'] = a['title']
            if tag == 'div' and 'from_name' in cls: role = 'from'
            if tag == 'div' and 'text' in cls: role = 'text'
            if tag == 'div' and 'forwarded' in cls: self.cur['forwarded'] = True
            if tag == 'blockquote': role = 'bq'; self.cur['blockquotes'].append('')
            if tag == 'div' and 'reply_to' in cls: role = 'reply'
            if tag == 'a':
                href = a.get('href') or ''
                if 'reply' in self.role and href.startswith('#go_to_message'):
                    try: self.cur['reply_to'] = int(href.split('go_to_message')[1])
                    except ValueError: pass
                elif re.match(r'^(photos|video_files|round_video_messages|files|voice_messages|stickers|thumbs)/', href):
                    self.cur['media'].append(href)
                elif href.startswith('http'): self.cur['links'].append(href)
            if tag == 'img' and (a.get('src') or '').startswith(('photos/', 'thumbs/')) and 'userpic' not in cls and 'photo' in cls:
                pass  # thumbnails of a linked media item; the <a href> is the media reference
            if tag == 'br' and 'text' in self.role: self._put('\n')
        self.stack.append((tag, role))
        if role: self.role.append(role)
    def handle_endtag(self, tag):
        while self.stack:
            t, role = self.stack.pop()
            if role and self.role and self.role[-1] == role: self.role.pop()
            if role == 'message': self.cur = None
            if t == tag: break
    def _put(self, s):
        if self.cur is None: return
        if 'from' in self.role and 'text' not in self.role: self.cur['from'] += s
        if 'text' in self.role: self.cur['text'] += s
        if 'bq' in self.role and self.cur['blockquotes']: self.cur['blockquotes'][-1] += s
    def handle_data(self, d): self._put(d)

def main(d):
    p = P(); p.feed(open(os.path.join(d, 'messages.html'), encoding='utf-8').read())
    for r in p.recs:
        r['text'] = re.sub(r'[ \t]+\n', '\n', r['text']).strip(); r['from'] = r['from'].strip()
        r['blockquotes'] = [b.strip() for b in r['blockquotes'] if b.strip()]
        r['hashtags'] = sorted(set(h.lower() for h in re.findall(r'#[\wÀ-ɏ]+', r['text'])))
        r['media'] = [{'ref': m, 'exists': os.path.isfile(os.path.join(d, m))} for m in dict.fromkeys(r['media'])]
    return p.recs

if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1]), ensure_ascii=False))
