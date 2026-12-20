#!/usr/bin/env python3
"""Ai MODA research coverage registry (Extension 002 §3). Input: records.json from telegram_export.py. Stdlib only, `python -I`.
Rule-based, transparent classification (regex dictionaries below) — every label can be traced to the matched pattern.
Historical model names, prices and capability claims are recorded as HYPOTHESES (status 'unverified_historical').
Rights: content belongs to the channel author (Ai MODA, t.me/moda_by_ai). OGE stores it only for research; prompts are not
reused verbatim in production and creator generations are never republished (rights field on every record).
Usage: ai_moda_registry.py records.json > registry.json
"""
import json, re, sys
from collections import Counter

MODELS = {  # canonical name → pattern (case-insensitive)
  'Midjourney': r'midjourney|\bmj\b', 'Krea': r'\bkrea\b', 'Nano Banana Pro': r'nano\s*banana\s*pro', 'Nano Banana': r'nano\s*banana(?!\s*pro)',
  'Kling': r'\bkling\b', 'Veo': r'\bveo\b(?!seebot)', 'VeoSeeBot (3rd-party bot)': r'veoseebot', 'Recraft': r'recraft', 'Higgsfield Soul': r'\bsoul\s*\d', 'Higgsfield': r'higgsfield|хиггсфилд',
  'Higgsfield Popcorn': r'popcorn', 'Seedream': r'seedream', 'Seedance': r'seedance', 'Flux': r'\bflux\b', 'Runway': r'runway', 'Sora': r'\bsora\b',
  'GPT image / ChatGPT': r'gpt[- ]?image|chatgpt|\bgpt\b', 'Gemini': r'gemini', 'Hailuo/MiniMax': r'hailuo|minimax', 'Wan': r'\bwan\s*\d', 'Ideogram': r'ideogram',
  'Leonardo': r'leonardo', 'Freepik': r'freepik', 'Pika': r'\bpika\b', 'Luma': r'\bluma\b|dream machine', 'Perplexity': r'perplexity', 'CapCut/InShot (editing)': r'capcut|inshot',
}
TECHNIQUES = {
  'first_last_frame': r'перв\w+ и последн\w+ кадр|first and last frame|last frame|последн\w+ кадр|start(?:ing)? frame|end frame',
  'seamless_loop': r'зациклив|seamless loop|loop',
  'morphing_transition': r'морфинг|morph',
  'outfit_extraction_flatlay': r'extract and display only the clothing|flatlay|flat lay|флэтлей',
  'invisible_mannequin_ghost': r'invisible mannequin|ghost mannequin|невидим\w+ манекен',
  'product_card_catalog': r'карточк\w+ товара|catalog-style|product look',
  'multi_reference': r'референс|reference images|up to \d+ ref|до \d+ референс',
  'turntable_rotation': r'rotating platform|turning 180|spins? 360|orbit',
  'hex_palette_lock': r'HEX:|#[0-9a-fA-F]{6}',
  'lighting_scheme': r'светов\w+ схем|схем\w+ свет|lighting|direct flash|rim light|softbox|key light',
  'film_emulation': r'35mm|film grain|shot on .*film|пленк|vintage film',
  'camera_angle_spec': r'low-angle|aerial|45-degree|medium full shot|full[- ]body|close-up|wide shot|ракурс',
  'camera_motion_spec': r'tracking|dolly|pan\b|tilt|camera (?:orbit|follows|starts)|no camera mov|static camera',
  'negative_constraints': r'\bno (?:extra limbs|distorted hands|text|logos|watermark|morphing|cuts|camera)|absolutely no',
  'identity_preservation': r'same (?:model|character)|maintain identity|character stays identical|один персонаж|одним персонажем',
  'physics_motion_realism': r'realistic physics|natural pace|natural motion|fluid and natural|realistic movement',
  'skin_realism': r'un-retouched skin|skin texture|pores|natural skin',
  'fabric_realism': r'fabric texture|realistic fabric|drape|knit texture|denim folds|garment shape',
  'typography_in_image': r'font|serif|typograph',
  'brand_identity_codes': r'айдентик|identity|визуальные коды',
  'post_editing_speed_ramp': r'скорост\w+ в любом приложении|capcut|inshot|монтаж',
}
CLASSES = [
  ('prompt_post', lambda r: '#prompt' in r['hashtags'] or '#promt' in r['hashtags'] or bool(r['blockquotes'])),
  ('video_post', lambda r: '#video' in r['hashtags'] or any(m['ref'].startswith(('video_files', 'round_video')) for m in r['media'])),
  ('education', lambda r: bool(re.search(r'урок|разбор|как |схем|бывают|совет|гайд|tips', r['text'], re.I))),
  ('closed_club_teaser', lambda r: '#закрытыйклуб' in r['hashtags'] or 'закрыт' in r['text'].lower()),
  ('promo_or_referral', lambda r: bool(re.search(r'рефк|реферал|промокод|скидк|подписал|токенов|дарят', r['text'], re.I))),
  ('opinion_or_market', lambda r: bool(re.search(r'дешево|себестоимост|реальность|виральн|инстаграм|алгоритм|охват|threads|pinterest', r['text'], re.I))),
  ('media_only', lambda r: not r['text'] and bool(r['media'])),
]
CLAIM_PATTERNS = {
  'cost_claim': r'\d[\d\s]*(?:р\b|руб|₽|\$|usd|тысяч|токен)',
  'capability_claim': r'идеально|неплохо держит|отказывается|не способен|лучше|хуже|держит|ловит',
  'platform_performance_claim': r'просмотр|охват|алгоритм|виральн|подписчик',
}
PRIORITY = {249, 325, 335, 404, 497, 558, 624, 649, 670, 773, 779, 993, 1237, 1250, 1252}

_MONTHS = {'Januar': 'January', 'Februar': 'February', 'März': 'March', 'Mai': 'May', 'Juni': 'June', 'Juli': 'July', 'Oktober': 'October', 'Dezember': 'December'}
def _de2en(d):
    for k, v in _MONTHS.items(): d = d.replace(k, v)
    return d

def main(path):
    R = json.load(open(path, encoding='utf-8'))
    byid = {r['id']: r for r in R}
    # Album/thread linking: Telegram renders follow-up messages of the same author/burst with class "joined". A media-only
    # message is linked to the nearest preceding text-bearing message of its joined run (the prompt it illustrates).
    anchor, last_text = {}, None
    for r in R:
        if r['kind'] != 'default': last_text = None; continue
        if r['text']: last_text = r['id']
        elif not r['joined']: last_text = None
        anchor[r['id']] = last_text if not r['text'] else r['id']
    # Fix (batch-6 finding): Telegram puts an album's caption on its LAST message, so photos sent before the caption have the
    # identical timestamp but no preceding text. Group consecutive default messages with the same timestamp; a group with exactly
    # one text-bearing message anchors all its media to that message.
    i = 0
    while i < len(R):
        j = i
        while j + 1 < len(R) and R[j + 1]['kind'] == 'default' and R[i]['kind'] == 'default' and R[j + 1]['date'] == R[i]['date']: j += 1
        grp = R[i:j + 1]; texts = [g['id'] for g in grp if g['text']]
        if len(grp) > 1 and len(texts) == 1:
            for g in grp: anchor[g['id']] = texts[0]
        i = j + 1
    # Albums split across a second boundary (caption 1 s after the photos): media-only runs followed by a text post ≤ 2 s later.
    from datetime import datetime
    def ts(d):
        for fmt in ('%d %B %Y, %H:%M:%S',):
            try: return datetime.strptime(_de2en(d), fmt).timestamp()
            except Exception: return None
    for k, r in enumerate(R):
        if r['kind'] == 'default' and not r['text'] and r['media'] and anchor.get(r['id']) is None:
            nxt = next((x for x in R[k + 1:] if x['kind'] == 'default' and x['text']), None)
            if nxt and ts(r['date']) is not None and ts(nxt['date']) is not None and 0 <= ts(nxt['date']) - ts(r['date']) <= 2:
                anchor[r['id']] = nxt['id']
    # Reviewed manual links (with their evidence) — e.g. a round video captioned minutes later.
    import os as _os
    ml = _os.path.join(_os.path.dirname(path), 'manual-links.json')
    if _os.path.exists(ml):
        for l in json.load(open(ml))['links']:
            if anchor.get(l['message_id']) is None: anchor[l['message_id']] = l['anchor']
    out = []
    for r in R:
        text = r['text'] + '\n' + '\n'.join(r['blockquotes'])
        tags = [h for h in r['hashtags'] if not re.fullmatch(r'#[0-9a-f]{6}', h)]   # hex colours are palette values, not tags
        rr = {**r, 'hashtags': tags}
        models = sorted(k for k, p in MODELS.items() if re.search(p, text, re.I))
        techniques = sorted(k for k, p in TECHNIQUES.items() if re.search(p, text, re.I))
        classes = [c for c, f in CLASSES if f(rr)] or (['service'] if r['kind'] == 'service' else ['other'])
        claims = sorted(k for k, p in CLAIM_PATTERNS.items() if re.search(p, r['text'], re.I))
        parent = byid.get(r['reply_to']) if r['reply_to'] else None
        out.append({
            'message_id': r['id'], 'date': r['date'], 'kind': r['kind'], 'joined_to_previous': r['joined'], 'reply_to': r['reply_to'],
            'source': {'channel': 'Ai MODA', 'handle': '@moda_by_ai', 'export': 'Telegram Desktop HTML', 'anchor': f'messages.html#message{r["id"]}'},
            'priority': r['id'] in PRIORITY, 'classes': classes, 'hashtags': tags,
            'hex_palette': sorted(set(re.findall(r'#[0-9A-Fa-f]{6}\b', text))),
            'models_mentioned': models, 'models_status': 'unverified_historical' if models else None,
            'techniques': techniques, 'claims': claims, 'claims_status': 'hypothesis' if claims else None,
            'prompt_blocks': [b for b in r['blockquotes']] or ([r['text']] if '#prompt' in r['hashtags'] and not r['blockquotes'] else []),
            'text_chars': len(r['text']), 'links': r['links'],
            'media': r['media'], 'media_count': len(r['media']), 'media_present': sum(m['exists'] for m in r['media']),
            'album_anchor': anchor.get(r['id']),
            'thread_parent_has_prompt': bool(parent and ('#prompt' in parent['hashtags'])),
            'rights': 'third_party_creator_content: research only; no verbatim production reuse; never republish generations',
            'coverage': {'text_parsed': True, 'media_visual_review': 'pending', 'media_machine_analysis': 'pending'},
        })
    s = {
        'records': len(out), 'default_messages': sum(o['kind'] == 'default' for o in out), 'text_bearing': sum(o['text_chars'] > 0 for o in out),
        'prompt_tagged': sum('#prompt' in o['hashtags'] for o in out), 'unique_blockquotes': len({b for r in R for b in r['blockquotes']}),
        'media_refs': sum(o['media_count'] for o in out), 'media_present': sum(o['media_present'] for o in out),
        'classes': Counter(c for o in out for c in o['classes']), 'models': Counter(m for o in out for m in o['models_mentioned']),
        'techniques': Counter(t for o in out for t in o['techniques']), 'claims': Counter(c for o in out for c in o['claims']),
        'date_range': [next(o['date'] for o in out if o['date']), out[-1]['date']],
        'media_linked_to_text_post': sum(o['media_count'] for o in out if o['album_anchor'] is not None),
        'media_unlinked': sum(o['media_count'] for o in out if o['album_anchor'] is None),
    }
    return {'schema': 'oge.research.ai_moda_registry.v1', 'summary': s, 'records': out}

if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1]), ensure_ascii=False, indent=1, default=dict))
