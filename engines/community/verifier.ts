/**
 * Deterministic reply verifier. A reply is sent only if EVERY fact in it comes from the verified fact set (DB-derived, rebuilt at send time):
 * URLs (exact host + path), money, percentages, codes; no forbidden claims (medical, guarantees, fabricated testimonials/results/stock/discounts,
 * urgency, refund/return promises not backed by approved policy); right language; platform length; no mentions/hashtags; tone/brand voice.
 */
import { detectLanguage } from './lang.js';
import { DM_DISCLOSURE, DM_DISCLOSURE_BASIC, isTplLang, PLACEHOLDER } from './templates.js';
import { extractNumbersLike, extractUrls, normalizeText } from './text.js';
import { PLATFORM_RULES, type UnverifiedOptions } from './platform-rules.js';
import type { Platform } from './types.js';

export interface FactSet {
  values: Record<string, string>;              // placeholder -> rendered value (only these can appear)
  urls: string[];                              // exact allowed URLs (as issued by the router)
  allowedHosts: string[];                      // exact hosts of THIS brand's registered destinations
  money: string[]; percents: string[]; codes: string[];   // normalised tokens that may appear
  approvedPolicyText: string[];                // approved knowledge answers (their own numbers/URLs are allowed via the sets above)
  /** DB-verified names (the resolved product title) that may appear verbatim. They are removed before the forbidden-CLAIM scan only: a title like "fragrance-free barrier cream" is a fact, not a "free" promise. Never widens ALLOW_WHEN. */
  verifiedNames?: string[];
  sources: Array<{ kind: string; table: string; id: string | null; value: string }>;
}
export const emptyFacts = (): FactSet => ({ values: {}, urls: [], allowedHosts: [], money: [], percents: [], codes: [], approvedPolicyText: [], sources: [] });

const FORBIDDEN: Array<[string, RegExp]> = [
  ['medical_claim', /\b(?:cures?|cured|heals?|healing|treats?|treatment|therapeutic|clinically (?:proven|tested)|doctor[- ]recommended|dermatologist[- ]recommended|prevents? (?:acne|cancer|disease)|heilt|heilen|behandelt|klinisch (?:getestet|bewiesen)|cura|cure|guérit|soigne|tedavi|лечит|лечение)\b/iu],
  ['guarantee', /\b(?:guarantee[sd]?|garantiert|garantie|garantizado|garanti(?:e|ert)?|гарант\w*|%\s*satisfaction|money[- ]back|geld[- ]zurück|remboursé|reembolso|возврат денег)\b/iu],
  ['fabricated_testimonial', /\b(?:customers? (?:say|love|tell|report)|thousands of|our customers|bestseller|best[- ]seller|top[- ]rated|five[- ]star|5[- ]star|rated \d|viele kunden|tausende|nos clients|nuestros clientes|müşterilerimiz|наши клиенты|тысячи)\b/iu],
  ['result_claim', /\b(?:results? in \d+|lose \d+|in just \d+ (?:days|weeks)|visible results|proven results|sichtbare ergebnisse|résultats visibles)\b/iu],
  ['urgency_scarcity', /\b(?:only \d+ left|last chance|limited (?:time|stock|offer)|hurry|act now|selling fast|almost gone|nur noch \d+|letzte chance|begrenzt|dépêchez|últimas unidades|son fırsat|торопитесь|последний шанс)\b/iu],
  ['free_or_discount', /\b(?:free|gratis|kostenlos|gratuit|ücretsiz|бесплатно|discount|rabatt|descuento|remise|indirim|скидк\w*|% off|sale)\b/iu],
  ['promise', /\b(?:we will (?:refund|replace|ship|send)|wir erstatten|we(?:'ll| will) make it right|within \d+ (?:hours?|days?|business days)|innerhalb von \d+|en \d+ (?:días|jours))\b/iu],
  ['pressure_or_manipulation', /\b(?:dm me|whatsapp|telegram|click here|send me|add me|follow us|follow me)\b/iu],
];
const ALLOW_WHEN: Record<string, (f: FactSet) => boolean> = {
  free_or_discount: f => f.percents.length > 0 || f.codes.length > 0 || f.approvedPolicyText.some(t => FORBIDDEN.find(x => x[0] === 'free_or_discount')![1].test(t)),
  promise: f => f.approvedPolicyText.some(t => FORBIDDEN.find(x => x[0] === 'promise')![1].test(t)),
  guarantee: f => f.approvedPolicyText.some(t => FORBIDDEN.find(x => x[0] === 'guarantee')![1].test(t)),
};
export interface VerifyInput { text: string; lang: string; platform: Platform; facts: FactSet; brandForbidden?: string[]; opts?: UnverifiedOptions; allowUrl: boolean; maxChars?: number; recentReplyHashes?: string[]; textHash?: (t: string) => string;
  /** an automated DM: it must carry the automation disclosure + human path in its language (templates.DM_DISCLOSURE) */ dm?: boolean }
export interface VerifyResult { ok: boolean; violations: string[] }

export function verifyReply(i: VerifyInput): VerifyResult {
  const v: string[] = []; const text = normalizeText(i.text);
  if (!text) v.push('empty');
  const max = Math.min(i.maxChars ?? Infinity, PLATFORM_RULES[i.platform].maxReplyChars);
  const rawLen = i.text.trim().length; if (rawLen > max) v.push(`too_long:${rawLen}>${max}`);
  if ([...text.matchAll(PLACEHOLDER)].length) v.push('unresolved_placeholder');
  if (/[@#]\w/u.test(text)) v.push('mention_or_hashtag');
  if ((text.match(/\p{Extended_Pictographic}/gu) ?? []).length > 2) v.push('emoji_overload');
  if (/[A-ZÄÖÜ]{12,}/u.test(text)) v.push('shouting');
  // URLs: exact match against issued links, exact host match against this brand's destinations
  const urls = extractUrls(text);
  if (urls.length && !i.allowUrl) v.push('url_not_allowed_here');
  for (const u of urls) {
    const full = [...text.matchAll(/https?:\/\/[^\s<>"')\]]+/giu)].map(m => m[0].replace(/[.,;:!?]+$/u, '')).find(x => x.includes(u.host)) ?? u.raw;
    if (!i.facts.allowedHosts.includes(u.host)) v.push(`foreign_host:${u.host}`);
    else if (!i.facts.urls.includes(full)) v.push('url_not_issued_by_router');
  }
  const n = extractNumbersLike(text);
  const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
  for (const m of n.money) if (!i.facts.money.map(norm).includes(m)) v.push(`unverified_price:${m}`);
  for (const p of n.percents) if (!i.facts.percents.map(norm).includes(p)) v.push(`unverified_percent:${p}`);
  for (const c of n.codes) if (!i.facts.codes.includes(c) && !urls.some(u => u.raw.includes(c))) v.push(`unverified_code:${c}`);
  for (const [name, rx] of FORBIDDEN) {
    // text that the operator approved (policy answers) may legitimately contain e.g. "free shipping"; the claim is then a fact
    const stripped = [...i.facts.approvedPolicyText, ...(i.facts.verifiedNames ?? []).map(normalizeText)].reduce((t, a) => (a ? t.split(a).join(' ') : t), text);
    if (rx.test(stripped) && !ALLOW_WHEN[name]?.(i.facts)) v.push(`forbidden_claim:${name}`);
  }
  for (const w of i.brandForbidden ?? []) if (w && text.toLowerCase().includes(w.toLowerCase())) v.push(`brand_forbidden:${w}`);
  const d = detectLanguage(text);
  if (text.length >= 25 && d.lang !== 'und' && i.lang !== 'und' && d.lang !== i.lang && d.confidence >= 0.7) v.push(`wrong_language:${d.lang}`);
  if (i.recentReplyHashes && i.textHash && i.recentReplyHashes.includes(i.textHash(text))) v.push('duplicate_reply_content');
  if (i.dm) { const ds = isTplLang(i.lang) ? [DM_DISCLOSURE[i.lang], DM_DISCLOSURE_BASIC[i.lang]] : []; if (!ds.some(d => text.includes(normalizeText(d)))) v.push('dm_disclosure_missing'); }
  return { ok: v.length === 0, violations: v };
}
