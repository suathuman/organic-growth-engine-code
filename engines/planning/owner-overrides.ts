/**
 * Per-brand OWNER OVERRIDES (decisions the brand owner made explicitly, e.g. SCALPRIVA_PLAYBOOK_v2.1_EK §6 O2/O5/O7/O8/O9).
 * They are brand data, never global defaults: the warm-up defaults (warmupStage), the critic's global rules and the community
 * defaults stay as they are for every other brand. Every override carries WHO decided it, WHERE (source) and WHEN (decidedAt);
 * the operator script (apps/operator/owner-overrides.ts) records the whole document as an append-only audit row
 * `brand.owner_overrides` (latest row wins; history kept). Readers (planner, brief drafter, community respond/triage) only read that row.
 * Nothing here can WIDEN an authorization: the community part only narrows (no profile link before day N) or adds a classifier
 * trigger; DM sending still needs the operator-granted community policy row (send.ts).
 */
import { z } from 'zod/v4';
import type { CreativeRules } from '../creative-intelligence/creative-critic.js';
import { slotProblems } from './posting-slots.js';

export const OwnerOverridesSchema = z.object({
  schema: z.literal('oge.owner_overrides.v1'),
  brandSlug: z.string().min(2).max(64),
  /** where the decision was made, e.g. "owner chat 2026-12-02" */
  source: z.string().min(5).max(200),
  decidedAt: z.iso.date(),
  decidedBy: z.string().min(2).max(120),
  /** O7: posts per platform per day from an account-age day on (overrides the warm-up CAP only; convert unlock stays on the defaults) */
  cadence: z.object({
    fromAccountAgeDay: z.number().int().min(0).max(60),
    postsPerPlatformPerDay: z.number().int().min(1).max(10),
    /** follow-up: local posting slots ("HH:MM", brand timezone) the day's posts are spread over, per account, >= minGapMinutes apart */
    slots: z.array(z.string()).min(1).max(10).optional(),
    minGapMinutes: z.number().int().min(60).max(720).optional(),
    slotsSource: z.string().min(2).max(200).optional(),
    ref: z.string().min(2).max(40).optional(),
  }).superRefine((c, ctx) => { if (c.slots) for (const e of slotProblems(c.slots, c.minGapMinutes ?? 210, c.postsPerPlatformPerDay)) ctx.addIssue({ code: 'custom', message: e, path: ['slots'] }); }).optional(),
  /** O2 / O5: brand-level creative rules enforced by the critic */
  creative: z.object({
    noPriceInCreative: z.boolean().default(false),
    effectBeatEveryVideo: z.boolean().default(false),
    /** O5 follow-up: "before and after"-style progress beats allowed for labelled + disclosed AI dramatisations (claims risk owner-attested) */
    beforeAfterDramatised: z.boolean().optional(),
    ref: z.string().min(2).max(40).optional(),
  }).optional(),
  /** O8: link routing for comments */
  community: z.object({
    /** Instagram: the profile link is treated as NOT set before this account-age day (whatever the policy row says) — commenters get the link by private reply */
    instagramProfileLinkFromDay: z.number().int().min(0).max(120).optional(),
    /** a comment consisting of one of these words (case-insensitive, optional punctuation/emoji) is purchase intent ("comment LINK" prompt) */
    linkKeywords: z.array(z.string().regex(/^[\p{L}\p{N}]{2,24}$/u)).max(10).default([]),
    /** O8 follow-up: platforms on which a "Comment <KEYWORD> for the link" prompt may appear in the video. Only where comment→private reply exists (IG, FB). */
    keywordPromptPlatforms: z.array(z.enum(['instagram', 'facebook'])).max(2).optional(),
    /** follow-up: LLM-written objection replies grounded in the APPROVED objection bank (engines/community/objection-reply.ts); sending still needs the
     *  operator-granted policy row with the class delegated (criticism only via the explicit criticismReplies grant) */
    objectionReplies: z.boolean().optional(),
    /** comment→DM follow-up (research 2026-12-02 §9.4): the 7-day link cool-down per person ('user', default) or per person AND post ('user_post') */
    linkCooldownScope: z.enum(['user', 'user_post']).optional(),
    /** comment→DM (research §9.6): DM links from 'consider' posts go to this path on the brand's registered destination (e.g. a quiz page) */
    /** comment→DM first-message sequence on convert posts: A link-first (default) or B opt-in first (needs operator-enabled messaging + approved copy) */
    dmSequence: z.enum(['A', 'B']).optional(),
    considerPath: z.string().regex(/^\/(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9/_.~%-]{1,250}$/).optional(),
    ref: z.string().min(2).max(40).optional(),
  }).optional(),
});
export type OwnerOverrides = z.infer<typeof OwnerOverridesSchema>;

export interface OwnerCadence { fromAccountAgeDay: number; postsPerPlatformPerDay: number; source: string; decidedAt: string; slots?: string[]; minGapMinutes?: number }

/** Lenient read of a stored audit detail: invalid or absent => null (no override; defaults apply). */
export function parseOwnerOverrides(raw: unknown): OwnerOverrides | null {
  const r = OwnerOverridesSchema.safeParse(raw); return r.success ? r.data : null;
}
export function ownerCadenceOf(o: OwnerOverrides | null | undefined): OwnerCadence | null {
  return o?.cadence ? { fromAccountAgeDay: o.cadence.fromAccountAgeDay, postsPerPlatformPerDay: o.cadence.postsPerPlatformPerDay, source: o.source, decidedAt: o.decidedAt,
    ...(o.cadence.slots && { slots: o.cadence.slots, minGapMinutes: o.cadence.minGapMinutes ?? 210 }) } : null;
}
/** Per-platform daily cap under the owner cadence: 0 before the owner's first posting day (age known), the owner's number afterwards (also past day 30). */
export function ownerPlatformCap(c: OwnerCadence, ageDays: number | null | undefined): number {
  if (ageDays !== null && ageDays !== undefined && ageDays < c.fromAccountAgeDay) return 0;
  return c.postsPerPlatformPerDay;
}

/** O8: is the profile link usable for this platform/account right now? Narrowing only: never true when the policy row says false. */
export function effectiveProfileLinkSet(policyProfileLinkSet: boolean, platform: string, accountAgeDays: number | null | undefined, o: OwnerOverrides | null | undefined): boolean {
  if (!policyProfileLinkSet) return false;
  const from = o?.community?.instagramProfileLinkFromDay;
  if (platform === 'instagram' && from !== undefined) {
    if (accountAgeDays === null || accountAgeDays === undefined) return false;   // unknown age: fail closed (owner said no link the first days)
    return accountAgeDays >= from;
  }
  return true;
}

/**
 * O8 keyword trigger, loosened per the comment→DM research (2026-12-02 §9.3): the comment is the keyword (or a generic "link" word in one of the
 * European languages) plus at most 3 short courtesy/filler tokens ("HAIR please", "hair!!", "#hair", "link pls", "Link bitte", "lien svp",
 * "hair 🙏"). Typos: doubled letters ("hairr", "haaair") and ONE adjacent transposition ("hiar") for keywords of >= 4 letters — no general
 * edit distance ("fair", "pair", "air" never match). Any other word makes it a sentence ("my hair is falling out") => no trigger, and a
 * near-miss (keyword present but rejected) is reported for tuning. Generic link words only count while the brand runs a keyword prompt.
 */
export const LINK_WORDS = ['link', 'links', 'lien', 'liens', 'enlace', 'enlaces', 'collegamento', 'linkje', 'linku', 'linka', 'odkaz', 'länk', 'lank', 'linkki', 'σύνδεσμος', 'ссылка', 'ссылку', 'bağlantı', 'baglanti', 'linki', 'hivatkozás'] as const;
const FILLERS = new Set(['please', 'pls', 'plz', 'plez', 'pleas', 'plis', 'thanks', 'thank', 'thx', 'ty', 'me', 'send', 'the', 'a', 'dm', 'pm', 'msg', 'now', 'i', 'want', 'need', 'yes', 'info', 'here', 'too', 'for', 'us', 'it',
  'bitte', 'danke', 'mir', 'schick', 'schicken', 'den', 'mal', 'ja', 'por', 'favor', 'porfa', 'porfavor', 'gracias', 'el', 'la', 'mi', 'si', 'sí', 'svp', 'stp', 'merci', 'le', 'moi', 'oui', 's', 'il', 'te', 'plait', 'plaît', 'vous',
  'per', 'favore', 'grazie', 'lo', 'alsjeblieft', 'aub', 'graag', 'dank', 'ik', 'proszę', 'prosze', 'dzięki', 'dzieki', 'tak', 'obrigado', 'obrigada', 'o', 'tack', 'kiitos', 'lütfen', 'lutfen', 'пожалуйста', 'мне']);
const collapse = (w: string) => w.replace(/(\p{L})\1+/gu, '$1');
function keywordToken(tok: string, kw: string): boolean {
  const k = kw.toLowerCase(); if (tok === k) return true;
  if (collapse(tok) === collapse(k) && Math.abs(tok.length - k.length) <= 3) return true;        // "hairr", "haaair"
  if (k.length >= 4 && tok.length === k.length) {                                                  // one adjacent transposition: "hiar"
    const d = [...tok].map((ch, i) => (ch !== k[i] ? i : -1)).filter(i => i >= 0);
    if (d.length === 2 && d[1] === d[0]! + 1 && tok[d[0]!] === k[d[1]!] && tok[d[1]!] === k[d[0]!]) return true;
  }
  return false;
}
export interface KeywordMatch { keyword: string | null; nearMiss: { token: string; reason: 'too_many_words' | 'unknown_words' } | null }
export function matchLinkKeyword(text: string, keywords: readonly string[]): KeywordMatch {
  if (!keywords.length) return { keyword: null, nearMiss: null };
  const toks = text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/u).filter(Boolean);
  if (!toks.length) return { keyword: null, nearMiss: null };
  let hit: string | null = null; let hitTok = ''; const others: string[] = [];
  for (const t of toks) {
    const k = keywords.find(kw => keywordToken(t, kw)) ?? ((LINK_WORDS as readonly string[]).includes(collapse(t)) || (LINK_WORDS as readonly string[]).includes(t) ? 'link' : null);
    if (!k) { others.push(t); continue; }
    const resolved = k === 'link' ? (keywords.find(kw => kw.toLowerCase() === 'link') ?? 'link') : k;
    if (!hit || (hit.toLowerCase() === 'link' && resolved.toLowerCase() !== 'link')) { hit = resolved; hitTok = t; }   // brand keyword wins over a generic link word
  }
  if (!hit) return { keyword: null, nearMiss: null };
  const unknown = others.filter(o => !FILLERS.has(o) && !FILLERS.has(collapse(o)));
  if (unknown.length) return { keyword: null, nearMiss: { token: hitTok, reason: 'unknown_words' } };
  if (others.length > 3) return { keyword: null, nearMiss: { token: hitTok, reason: 'too_many_words' } };
  return { keyword: hit, nearMiss: null };
}
/** Back-compatible wrapper: the matched keyword (as configured) or null. */
export function isLinkKeywordComment(text: string, keywords: readonly string[]): string | null { return matchLinkKeyword(text, keywords).keyword; }

/** The critic / drafter rules this brand's owner decided (absent override → no brand rules; global gates still apply). */
export function creativeRulesOf(o: OwnerOverrides | null | undefined): CreativeRules {
  const r: CreativeRules = { noPrice: o?.creative?.noPriceInCreative === true, effectBeatEveryVideo: o?.creative?.effectBeatEveryVideo === true };
  if (o?.creative?.beforeAfterDramatised === true) r.beforeAfterDramatised = true;
  const kw = o?.community?.linkKeywords ?? []; const pl = o?.community?.keywordPromptPlatforms ?? [];
  if (kw.length && pl.length) r.commentKeywordPrompt = { keywords: kw, platforms: pl };
  return r;
}
