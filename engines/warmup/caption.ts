/**
 * Warm-up caption restrictions (ADR-029). Pure. Runs on the RAW caption for links and hashtags (normalisation would erase `://`, `.` and `#`),
 * and on a folded copy (NFKD, no accents, lower case, punctuation -> space, `%` -> " percent ") for phrase lists.
 * The manifest has no bio field: the "bio-link CTA" restriction is a caption phrase check ("link in bio" in several languages).
 * LIMITATION: lexical. It proves that none of the configured phrases / URL shapes appears; it cannot prove the caption is not salesy.
 *
 * Owner override (ADR-029 §precedence): a brand whose override allows a "Comment <KEYWORD> for the link" prompt on this platform (O8
 * keywordPromptPlatforms + linkKeywords, from account day `fromAccountAgeDay`) may use exactly that prompt. Only the prompt text is removed
 * before the checks; everything else in the caption is still checked, and the allowance is reported as `owner_override`.
 */
import type { PlatformPolicy } from './policy.js';

export const fold = (x: string) => ` ${x.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/%/g, ' percent ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const TLDS = 'com|net|org|de|fr|es|it|nl|eu|uk|co|io|shop|store|link|bio|me|ly|app|page|tr|pl|ch|at|se|no|dk|fi|be|pt|cz|info|xyz|site|online|us|ca|au';
const URL_RE = new RegExp(`https?:\\/\\/\\S+|\\bwww\\.\\S+|(?<![@\\p{L}\\p{N}])[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)*\\.(?:${TLDS})(?![\\p{L}\\p{N}])(?:\\/\\S*)?`, 'iu');
const HASHTAG_RE = /(?<![\p{L}\p{N}&])[#＃][\p{L}\p{N}_]+/gu;
export const countHashtags = (c: string) => (c.match(HASHTAG_RE) ?? []).length;

const COMMENT_WORDS = 'comment|kommentiere|kommentier|commente|comenta|commenta|reageer|skomentuj|yorum yap';
const LINK_WORDS = 'link|links|lien|enlace|collegamento|linkje|linku|odkaz|baglanti|bağlantı';
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// the "comment <KEYWORD> for the link" prompt = comment word + (up to 3 words) + KEYWORD + optional filler words + a "link" word.
const FILL = "(?:for|to|get|and|i'll|ill|send|you|the|a|my|your|me|dm|it|below|here|free|fur|den|fuer|pour|le|el|la|il|per)";
const promptRe = (kw: string, needLink: boolean) => new RegExp(`(?:${COMMENT_WORDS})\\b(?:\\s+[\\p{L}\\p{N}]+){0,3}?\\s+"?(${kw})"?\\b${needLink ? '' : '(?:'}(?:\\s+${FILL}){0,6}\\s+(?:${LINK_WORDS})\\b${needLink ? '' : ')?'}`, 'iu');
/** Removes the owner-allowed prompt (keyword from the brand's override); returns the remaining text and the allowed keyword (or null). Anything else in the sentence stays checked. */
export function stripAllowedPrompt(caption: string, keywords: readonly string[]): { text: string; allowed: string | null } {
  if (!keywords.length) return { text: caption, allowed: null };
  const m = promptRe(keywords.map(esc).join('|'), false).exec(caption); if (!m) return { text: caption, allowed: null };
  return { text: caption.slice(0, m.index) + ' ' + caption.slice(m.index + m[0].length), allowed: m[1]!.toUpperCase() };
}
/** The same prompt with ANY keyword: by default it is a sales CTA ("comment X for the link") and is held unless the brand's override allows it for this platform and day. */
export const findAnyLinkPrompt = (text: string): string | null => promptRe('[\\p{L}\\p{N}]{2,24}', true).exec(text)?.[0]?.trim().slice(0, 60) ?? null;

export interface OwnerContentAllowance { keywords: readonly string[] }
export interface CaptionResult { holds: string[]; allowed: string[] }

export function checkCaption(caption: string, c: PlatformPolicy['content'], allow: OwnerContentAllowance | null): CaptionResult {
  const holds: string[] = []; const allowed: string[] = [];
  const s = stripAllowedPrompt(caption, allow?.keywords ?? []);
  if (s.allowed) allowed.push(`owner_override:comment_keyword_prompt:${s.allowed}`);
  const raw = s.text; const f = fold(raw);
  const hit = (list: readonly string[]) => list.map(p => fold(p)).find(p => p.trim().length > 0 && f.includes(p));
  if (c.forbidLinks.value) { const m = URL_RE.exec(raw); if (m) holds.push(`warmup_caption_link:${m[0].slice(0, 40)}`); }
  if (c.forbidBioLinkCta.value) { const p = hit(c.bioLinkPhrases.value); if (p) holds.push(`warmup_caption_bio_link_cta:${p.trim()}`); }
  if (c.forbidCta.value) { const p = hit(c.ctaPhrases.value); if (p) holds.push(`warmup_caption_cta:${p.trim()}`); const q = findAnyLinkPrompt(raw); if (q) holds.push(`warmup_caption_cta:comment_for_link_prompt:${q}`); }
  if (c.forbidHealthClaims.value) { const p = hit(c.healthClaimPhrases.value); if (p) holds.push(`warmup_caption_health_claim:${p.trim()}`); }
  const n = countHashtags(raw); if (n > c.maxHashtags.value) holds.push(`warmup_caption_hashtags:count=${n},max=${c.maxHashtags.value}`);
  return { holds, allowed };
}
