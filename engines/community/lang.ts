/** Language + market detection (no network, no model): script + stop-word scoring. Unknown stays 'und' — never guessed with confidence. */
import { normalizeText } from './text.js';

export type Lang = 'en' | 'de' | 'es' | 'fr' | 'tr' | 'ru' | 'it' | 'pt' | 'und';
const STOP: Record<Exclude<Lang, 'und' | 'ru'>, string[]> = {
  en: ['the', 'is', 'are', 'and', 'you', 'this', 'it', 'to', 'for', 'my', 'do', 'does', 'how', 'where', 'what', 'can', 'in', 'of', 'with', 'your', 'was', 'have', 'on', 'not', 'i', 'im', 'its', 'will', 'we', 'me', 'much', 'get', 'buy', 'link', 'ship', 'price'],
  de: ['der', 'die', 'das', 'ist', 'und', 'ich', 'ihr', 'nicht', 'mit', 'für', 'ein', 'eine', 'wie', 'wo', 'was', 'kann', 'auch', 'den', 'dem', 'zu', 'bei', 'von', 'es', 'sie', 'wir', 'mein', 'meine', 'bitte', 'noch', 'gibt', 'kostet', 'preis', 'liefert', 'kaffee'],
  es: ['el', 'la', 'los', 'las', 'es', 'de', 'que', 'y', 'en', 'un', 'una', 'por', 'con', 'para', 'cuánto', 'cómo', 'dónde', 'qué', 'mi', 'su', 'se', 'lo', 'hacen', 'envíos', 'quiero', 'perro', 'perrito'],
  fr: ['le', 'la', 'les', 'est', 'et', 'des', 'une', 'un', 'pour', 'que', 'je', 'vous', 'pas', 'sur', 'avec', 'dans', 'ce', 'cette', 'où', 'quel', 'quels', 'est-ce', 'ma', 'mon', 'crème', 'veux', 'livrez'],
  tr: ['bu', 've', 'bir', 'için', 'mi', 'mı', 'ne', 'çok', 'nereden', 'nasıl', 'var', 'ile', 'da', 'de', 'ben', 'kadar', 'ürün', 'fiyatı', 'ışık', 'istiyorum', 'bence', 'ama'],
  it: ['il', 'lo', 'gli', 'è', 'che', 'non', 'per', 'con', 'una', 'di', 'sono', 'come', 'dove', 'quanto', 'costa', 'spedite'],
  pt: ['o', 'os', 'as', 'não', 'para', 'com', 'uma', 'que', 'é', 'quanto', 'custa', 'onde', 'comprar', 'vocês', 'entregam', 'brasil'],
};
const SET = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v)])) as Record<string, Set<string>>;

export function detectLanguage(raw: string): { lang: Lang; confidence: number } {
  const t = normalizeText(raw).toLowerCase();
  const letters = [...t].filter(c => /\p{L}/u.test(c));
  if (letters.length < 2) return { lang: 'und', confidence: 0 };
  const cyr = letters.filter(c => /\p{Script=Cyrillic}/u.test(c)).length;
  if (cyr / letters.length > 0.5) return { lang: 'ru', confidence: 0.95 };
  const words = t.split(/[^\p{L}\p{M}'-]+/u).filter(Boolean);
  const score: Record<string, number> = {};
  for (const [l, set] of Object.entries(SET)) score[l] = words.filter(w => set.has(w)).length;
  if (/[ğışİ]/u.test(t)) score.tr = (score.tr ?? 0) + 2;
  if (/[äöüß]/u.test(t)) score.de = (score.de ?? 0) + 1.5;
  if (/[ñ¿¡]/u.test(t)) score.es = (score.es ?? 0) + 2;
  if (/[àâçéèêëîïôûùœ]/u.test(t) && !/[äöüß]/u.test(t)) score.fr = (score.fr ?? 0) + 0.5;
  if (/[ãõ]/u.test(t)) score.pt = (score.pt ?? 0) + 2;
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
  const [best, bestScore] = ranked[0]!; const second = ranked[1]?.[1] ?? 0;
  if (bestScore < 1) return { lang: /^[\x00-\x7f\p{Emoji}\p{P}\s]+$/u.test(t) && words.length <= 3 ? 'en' : 'und', confidence: 0.3 };
  return { lang: best as Lang, confidence: Math.min(0.98, 0.5 + 0.12 * (bestScore - second) + 0.03 * bestScore) };
}

export const LANG_DEFAULT_MARKET: Record<string, string> = { de: 'DE', fr: 'FR', en: 'US', es: 'ES', tr: 'TR', ru: 'RU', it: 'IT', pt: 'PT' };
const COUNTRY_CUES: Array<[string, RegExp]> = [
  ['CH', /\b(?:switzerland|schweiz|suisse|svizzera)\b/iu], ['DE', /\b(?:germany|deutschland|allemagne|almanya)\b/iu], ['GB', /\b(?:uk|united kingdom|england|britain|großbritannien)\b/iu],
  ['CA', /\b(?:canada|kanada|toronto|vancouver)\b/iu], ['US', /\b(?:usa|united states|america)\b/iu], ['FR', /\b(?:france|frankreich)\b/iu], ['AT', /\b(?:austria|österreich|autriche)\b/iu],
  ['BE', /\b(?:belgium|belgien|belgique|belgië)\b/iu], ['NO', /\b(?:norway|norwegen|norvège)\b/iu], ['AU', /\b(?:australia|australien)\b/iu], ['MX', /\b(?:méxico|mexico)\b/iu],
  ['TR', /\b(?:türkiye|turkey|türkei)\b/iu], ['ES', /\b(?:españa|spain|spanien)\b/iu],
];
/** market = explicit country cue in the text > the account's market > language default. `explicit` markets may be outside the brand's markets (the caller must check). */
export function detectMarket(text: string, lang: Lang, o: { accountMarket?: string | null } = {}): { market: string | null; source: 'explicit' | 'account' | 'language' | 'none' } {
  const t = normalizeText(text);
  for (const [m, rx] of COUNTRY_CUES) if (rx.test(t)) return { market: m, source: 'explicit' };
  if (/\bCHF\b/.test(t)) return { market: 'CH', source: 'explicit' };
  if (o.accountMarket) return { market: o.accountMarket, source: 'account' };
  const d = LANG_DEFAULT_MARKET[lang]; return d ? { market: d, source: 'language' } : { market: null, source: 'none' };
}
