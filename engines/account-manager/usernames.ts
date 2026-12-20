/**
 * Username / handle suggestions. NO official availability API exists on any platform (community-accounts-apis-2026-11-29 §6), so
 * availability is ALWAYS 'unknown' and every candidate carries the assisted instruction for the human check. Rules per platform are
 * syntactic limits (Instagram/TikTok/YouTube/Facebook help pages; exact numbers marked UNVERIFIED where docs were not fetched).
 */
import type { AccountPlatform } from '../../integrations/oauth/types.js';

export interface UsernameRule { min: number; max: number; chars: RegExp; noTrailingDot: boolean; noDoubleDot: boolean; lower: boolean; note: string }
export const USERNAME_RULES: Record<AccountPlatform, UsernameRule> = {
  instagram: { min: 1, max: 30, chars: /^[a-z0-9._]+$/, noTrailingDot: false, noDoubleDot: true, lower: true, note: 'letters, numbers, periods, underscores (UNVERIFIED limits)' },
  tiktok: { min: 2, max: 24, chars: /^[a-z0-9._]+$/, noTrailingDot: true, noDoubleDot: false, lower: true, note: 'letters, numbers, underscores, periods; no trailing period (UNVERIFIED limits)' },
  youtube: { min: 3, max: 30, chars: /^[a-z0-9._-]+$/, noTrailingDot: false, noDoubleDot: false, lower: true, note: 'YouTube handle: 3-30 chars, letters/numbers/_ - . (UNVERIFIED limits)' },
  facebook: { min: 5, max: 50, chars: /^[a-z0-9.]+$/, noTrailingDot: true, noDoubleDot: true, lower: true, note: 'Page username: letters, numbers, periods, min 5 (UNVERIFIED limits)' },
};
export function validateUsername(platform: AccountPlatform, name: string): { ok: boolean; problems: string[] } {
  const r = USERNAME_RULES[platform]; const p: string[] = [];
  if (name.length < r.min || name.length > r.max) p.push(`length must be ${r.min}-${r.max}`);
  if (!r.chars.test(name)) p.push('contains characters not allowed on this platform');
  if (r.noTrailingDot && name.endsWith('.')) p.push('must not end with a period');
  if (r.noDoubleDot && name.includes('..')) p.push('must not contain consecutive periods');
  if (/^\d+$/.test(name)) p.push('must not be digits only');
  return { ok: !p.length, problems: p };
}
const fold = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/ß/g, 'ss').replace(/ı/g, 'i');
export interface UsernameCandidate { username: string; valid: true; availability: 'unknown'; assistedCheck: string }

export function suggestUsernames(brand: { name: string; slug?: string; market?: string; category?: string }, platform: AccountPlatform, o: { limit?: number; taken?: ReadonlySet<string> } = {}): UsernameCandidate[] {
  const r = USERNAME_RULES[platform];
  const words = fold(brand.name).split(/[^a-z0-9]+/).filter(Boolean); const joined = words.join(''); const slug = fold(brand.slug ?? '').replace(/[^a-z0-9]/g, '');
  const sep = platform === 'facebook' ? '.' : '_'; const dot = words.join('.'), us = words.join('_');
  const market = (brand.market ?? '').toLowerCase(); const cat = fold(brand.category ?? '').replace(/[^a-z0-9]/g, '');
  const raw = [joined, us, dot, slug, `${joined}official`, `${joined}${sep}official`, `the${joined}`, `${joined}${sep}shop`, market && `${joined}${sep}${market}`, cat && `${joined}${sep}${cat}`, `${joined}hq`, `get${joined}`].filter(Boolean) as string[];
  const seen = new Set<string>(); const out: UsernameCandidate[] = [];
  for (let c of raw) {
    c = c.replace(/\.{2,}/g, '.').replace(/^[._-]+|[._-]+$/g, '').slice(0, r.max).replace(/[._-]+$/g, '');
    if (!c || seen.has(c) || o.taken?.has(c) || !validateUsername(platform, c).ok) continue;
    seen.add(c);
    out.push({ username: c, valid: true, availability: 'unknown', assistedCheck: `No official availability API exists for ${platform}: while signed in to the dedicated OGE browser profile, type "${c}" in the ${platform} username field and read the platform's own availability message; report the result back.` });
    if (out.length >= (o.limit ?? 8)) break;
  }
  return out;
}
