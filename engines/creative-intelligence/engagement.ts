/**
 * ENG-01 — content objective + engagement design (brand-agnostic).
 * Organic distribution is earned by sends/shares, saves, completion/rewatch and comment conversations, not by a buy-now CTA. A brief therefore says
 *   - what the video is FOR: reach (be watched and passed on; the product may be absent), consider (understand the method/product), convert (decide);
 *   - HOW it earns engagement: the format it rides, the share trigger and its intended recipient, the comment prompt, the save reason, the loop device.
 * The critic applies objective-specific rules (a reach video is not punished for not selling) and screens platform-penalised engagement bait
 * (vote / react / share / tag / comment baiting, follow-for-follow). Rules are data here so research can refine them without touching the critic.
 */
export type Objective = 'reach' | 'consider' | 'convert';
export const OBJECTIVES: readonly Objective[] = ['reach', 'consider', 'convert'];
export interface ShareTrigger { line: string; recipient: string }
export interface EngagementDesign { format?: string; trendRef?: string; shareTrigger?: ShareTrigger; commentPrompt?: string; saveReason?: string; loopDevice?: string }

const s = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const label = (v: unknown) => s(v, 60).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
export const asObjective = (v: unknown): Objective => (OBJECTIVES as readonly string[]).includes(String(v)) ? v as Objective : 'convert';

/** Lenient on input (LLM output), strict on output: empty strings dropped, labels normalised, lengths capped. */
export function normalizeEngagement(raw: unknown): EngagementDesign {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const st = (r.share_trigger ?? r.shareTrigger) as Record<string, unknown> | undefined;
  const out: EngagementDesign = {};
  const format = label(r.format); if (format) out.format = format;
  const trendRef = s(r.trend_ref ?? r.trendRef, 160); if (trendRef) out.trendRef = trendRef;
  if (st && typeof st === 'object') { const line = s(st.line, 160), recipient = s(st.recipient, 80); if (line && recipient) out.shareTrigger = { line, recipient }; }
  const cp = s(r.comment_prompt ?? r.commentPrompt, 160); if (cp) out.commentPrompt = cp;
  const sr = s(r.save_reason ?? r.saveReason, 160); if (sr) out.saveReason = sr;
  const ld = s(r.loop_device ?? r.loopDevice, 160); if (ld) out.loopDevice = ld;
  return out;
}
export const mechanics = (e: EngagementDesign) => (['shareTrigger', 'commentPrompt', 'saveReason', 'loopDevice'] as const).filter(k => e[k] !== undefined);
export const engagementText = (e: EngagementDesign | undefined) => e ? [e.shareTrigger?.line, e.commentPrompt, e.saveReason].filter(Boolean).join(' \n ') : '';

/**
 * Platform-penalised engagement bait. Meta demotes vote/react/share/tag/comment baiting; TikTok's For You eligibility excludes content that
 * manipulates engagement (like-for-like, follow-for-follow); YouTube treats incentivised engagement as spam. A genuine question, a "send this to
 * the friend who…" share line, or "save this for later" is NOT bait: they ask for an action that has a reason in the content itself.
 */
export const BAIT_RULES: { code: string; re: RegExp; severity: 'block' | 'warn'; why: string }[] = [
  { code: 'comment_baiting', re: /\b([Cc]omment|[Tt]ype|[Dd]rop)\s+["'“‘]?(yes|no|YES|NO|[A-Z]{2,}|\d+|an? emoji|🔥|❤️)["'”’]?\s+(if|for|below|in the comments|to (get|win|see|unlock))\b/, severity: 'block', why: 'asks for a fixed token instead of an opinion' },
  { code: 'vote_baiting', re: /\b(like|react|comment)\s+(if|for)\b[^.\n]{0,40}\b(or|and)\s+(comment|like|share|react)\s+(if|for)\b/i, severity: 'block', why: 'reaction-as-vote' },
  { code: 'react_baiting', re: /\b(like|double[- ]tap|react)\s+(this\s+)?(if|for)\s+/i, severity: 'block', why: 'reaction requested for a condition' },
  { code: 'share_baiting', re: /\bshare\s+(this\s+)?(with|to)\s+(\d+|three|five|ten)\b|\bshare\s+to\s+win\b|\bshare\s+if\s+you\b/i, severity: 'block', why: 'share requested for a quota/prize/condition' },
  { code: 'tag_baiting', re: /\btag\s+(\d+|three|five|ten)\s+(friends|people|mates)\b/i, severity: 'block', why: 'tag quota' },
  { code: 'follow_for_follow', re: /\b(follow|like|sub)\s*(4|for)\s*(follow|like|sub)\b|\b(f4f|l4l|s4s)\b/i, severity: 'block', why: 'reciprocal engagement' },
  { code: 'tag_baiting_friend', re: /\btag\s+(?:(?:a|your|the|that)\s+(?:friend|mate|buddy|bro|partner|boyfriend|girlfriend|person|guy|one)|someone|anyone)\b/i, severity: 'block', why: 'tag request (Instagram: explicit tag asks are not recommended; measured share rate 0.19/1k)' },
  { code: 'comment_keyword_for_dm', re: /\b[Cc]omment\s+["'“‘]?[A-Z]{2,}["'”’]?\s+(and|&)\s+([Ii]'?ll|[Ww]e'?ll|[Ii] will|[Ww]e will|get)\b/, severity: 'block', why: 'comment-a-keyword-for-a-DM (Instagram names it engagement bait)' },
  { code: 'follow_gated_part', re: /\bfollow\s+(me\s+)?(for|to see|to get|for the)\s+(part|pt\.?)\s*\d+\b/i, severity: 'block', why: 'follow-gated next part (TikTok: inflating follows is FYF-ineligible)' },
  { code: 'share_instruction', re: /\b(send|share)\s+(this|it)\s+(to|with)\b/i, severity: 'warn', why: 'literal share instruction: put the recipient in the content ("for the guy who…", "the gift he will actually use") instead' },
];
export function screenBait(text: string): { code: string; severity: 'block' | 'warn'; match: string; why: string }[] {
  const hits: { code: string; severity: 'block' | 'warn'; match: string; why: string }[] = [];
  for (const r of BAIT_RULES) { const m = text.match(r.re); if (m) hits.push({ code: r.code, severity: r.severity, match: m[0], why: r.why }); }
  return hits;
}

/** CTA vocabulary per intent. Engagement CTAs are a legitimate close for reach/consider videos. */
export const COMMERCE_CTA = /\b(shop|get yours|get (it|one|your)|order|tap|grab|buy|try|see (it|the)|check (it|out)|link|bio|find (it|us|the)|available|start (your|the)|take the (quiz|check)|free (scalp )?check)\b/i;
/** …or a direct question to the viewer ("what's your move when the wind picks up?", "rate his reaction 1–10?"): a question IS a comment prompt (organic research 2026-12-02). */
export const ENGAGEMENT_CTA = /\b(comment|tell (me|us)|reply|send (this|it)|share (this|it)|save (this|it)|follow|part \d|part two|next part|watch (till|to) the end|which (one|would)|would you|stitch|duet)\b|(?:^|[.!?…]\s+)(?:what|who|which|where|when|why|how|rate|guess|name|finish|have you|did you|do you|are you|is it|be honest|worst|best|favou?rite|first|last|your)\b[^.!?]*\?/i;
