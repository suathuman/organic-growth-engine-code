/**
 * O9 warm-up daily list (owner chat 2026-12-02): "run as much of the warm-up list as the system can". Each item of the owner's checklist
 * (scalpriva/forschung/2026-12-02-deep/synth/account-warmup-2026-12.md §8) is mapped to what the OFFICIAL APIs allow, from the code and the research
 * docs (not from memory). What an official API allows on OWN content is automated (comment replies, metric pulls, queue approval through a recorded
 * owner delegation); everything that acts on OTHER people's content or accounts (watching, liking, following, commenting on creators' posts,
 * DMs to strangers / collab invites) and every status screen without an API stays with the owner as a pre-drafted tap list of ≤ 2 minutes.
 * NO browser automation, bots or unofficial endpoints are used or planned for those (platform ToS + ban risk on new accounts: research §6, §7).
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';

export type WarmPlatform = 'instagram' | 'tiktok' | 'youtube' | 'facebook';
export type Mode = 'AUTOMATED' | 'AUTOMATED_UNVERIFIED' | 'HUMAN_TAP' | 'NO_API';
export interface Capability { item: string; platform: WarmPlatform; mode: Mode; how: string; refs: string[] }

const R6 = 'account-warmup-2026-12.md §6'; const R7 = 'account-warmup-2026-12.md §7'; const CA = 'docs/research/community-accounts-apis-2026-11-29.md';
/** Item × platform → mode. HUMAN_TAP = an API may exist but acting on others' content automatically is ToS/ban risk (or needs per-action consent). */
export const CAPABILITY_MAP: Capability[] = [
  ...(['instagram', 'tiktok', 'youtube', 'facebook'] as const).flatMap(p => [
    { item: 'watch_niche_and_like', platform: p, mode: 'HUMAN_TAP' as Mode, how: p === 'youtube' ? 'videos.rate exists, but YouTube requires prior, specific, express consent per automated like and bans fake engagement → human taps' : 'no official endpoint to like others\' posts (TikTok Business comment/like is for OWN videos only) → human taps', refs: [R6, R7, CA] },
    { item: 'comment_on_creators', platform: p, mode: 'HUMAN_TAP' as Mode, how: p === 'youtube' ? 'commentThreads.insert can comment on any video, but automated comments need express consent and identical/untargeted comments are spam → owner posts pre-drafted, distinct lines' : 'no official endpoint to comment on others\' posts (APIs cover own media / mentions only) → owner posts pre-drafted lines', refs: [R6, R7, CA] },
    { item: 'weekly_follow_and_collab_dm', platform: p, mode: 'HUMAN_TAP' as Mode, how: 'follows and cold DMs/collab invites are human-only (no API for follows on IG/TikTok; messaging APIs only answer user-initiated threads); YouTube subscriptions.insert exists but automated follows are fake engagement', refs: [R6, R7, CA] },
  ]),
  { item: 'reply_own_comments', platform: 'instagram', mode: 'AUTOMATED', how: 'community engine: POST /{ig-comment-id}/replies + private reply (comment→DM, 1 per comment, ≤7 days); operator-granted policy row', refs: [CA, 'engines/community/send.ts'] },
  { item: 'reply_own_comments', platform: 'facebook', mode: 'AUTOMATED', how: 'community engine: POST /{object-id}/comments + Messenger private reply', refs: [CA, 'engines/community/send.ts'] },
  { item: 'reply_own_comments', platform: 'youtube', mode: 'AUTOMATED', how: 'community engine: comments.insert (50 units), owner consent recorded in the policy row; no DM API', refs: [CA, 'integrations/youtube/community-comments.ts'] },
  { item: 'reply_own_comments', platform: 'tiktok', mode: 'AUTOMATED_UNVERIFIED', how: 'community engine: /business/comment/reply/create/ on owned videos (Accounts API access form; webhook signature UNVERIFIED); comment-to-message not for UK/EEA accounts', refs: [CA, 'integrations/tiktok/community-business.ts'] },
  { item: 'status_check', platform: 'instagram', mode: 'NO_API', how: 'Account Status (recommendation eligibility) has no documented API → owner opens it; media insights reader exists (DESIGNED/UNVERIFIED)', refs: ['account-warmup-2026-12.md §4', 'engines/analytics/instagram-insights.ts'] },
  { item: 'status_check', platform: 'tiktok', mode: 'NO_API', how: 'FYF-ineligibility / Account Check notices have no documented API → owner looks; public video counts via Display API video/list (DOC_VERIFIED)', refs: ['account-warmup-2026-12.md §4', 'engines/analytics/tiktok-insights.ts'] },
  { item: 'status_check', platform: 'youtube', mode: 'NO_API', how: '"viewed vs swiped away" is a Studio metric; YouTube Analytics API not researched (UNVERIFIED) → owner looks', refs: [CA, 'account-warmup-2026-12.md §4'] },
  { item: 'status_check', platform: 'facebook', mode: 'AUTOMATED_UNVERIFIED', how: 'Reels video_insights (DOC_VERIFIED, not live-tested); originality notices in the professional dashboard have no API → owner looks weekly', refs: ['engines/analytics/facebook-insights.ts'] },
  ...(['instagram', 'tiktok', 'youtube', 'facebook'] as const).map(p => ({ item: 'approve_tomorrows_queue', platform: p, mode: 'AUTOMATED' as Mode, how: 'owner-delegated release approver principal (recorded, expiring, revocable scope) signs only critic-passed + preflight-READY releases; anything else stays for the owner', refs: ['apps/principals/delegated-approver.ts'] })),
];
export const capabilityFor = (item: string, platform: WarmPlatform) => CAPABILITY_MAP.find(c => c.item === item && c.platform === platform) ?? null;

export interface TapItem { id: string; platform: WarmPlatform | 'all'; seconds: number; action: string; drafts?: string[]; priority: number }
export interface TapInput {
  now: Date; weekday: number;                                   // 0 = Sunday (brand-local)
  platforms: { platform: WarmPlatform; ageDays: number | null }[];
  /** comments on our own posts the engine did NOT answer (held / escalated) — the owner answers those in own words */
  heldOwnComments: { platform: WarmPlatform; count: number }[];
  /** releases still waiting for an approval after the delegated approver ran (HOLD / ASSISTED / outside the delegation) */
  pendingApprovals: number;
  /** optional: specific creator posts to comment on (from research inventory); without them the list gives open prompts, never canned comments */
  creatorPosts?: { platform: WarmPlatform; url: string; topic: string }[];
  weeklyDay?: number;                                           // default Monday
}
export const TAP_BUDGET_S = 120;

/** Pure: the owner's ≤ 2-minute tap list. Highest-priority items first; whatever does not fit the budget is listed as `skippedToday` (never silently dropped). */
export function buildTapList(i: TapInput): { items: TapItem[]; totalSeconds: number; skippedToday: TapItem[] } {
  const live = i.platforms.filter(p => p.ageDays === null || p.ageDays >= 0);
  const all: TapItem[] = [];
  // 1. status screens without an API (a notice means: stop that platform 72 h — research §9 back-off)
  for (const p of live) if (capabilityFor('status_check', p.platform)?.mode === 'NO_API')
    all.push({ id: `status:${p.platform}`, platform: p.platform, seconds: 15, priority: 1, action: { instagram: 'Instagram → Settings → Account Status: any red / "not eligible to be recommended"? If yes tell OGE (platform pauses 72 h).', tiktok: 'TikTok → latest post analytics / notifications: any "not eligible for For You" or Account Check notice?', youtube: 'YouTube Studio → latest Short → "viewed vs swiped away": note the %.', facebook: '' }[p.platform] });
  // 2. own comments the engine held for a human
  for (const h of i.heldOwnComments.filter(x => x.count > 0)) all.push({ id: `held:${h.platform}`, platform: h.platform, seconds: Math.min(30, 10 * h.count), priority: 2, action: `Answer ${h.count} held comment(s) on ${h.platform} in your own words (OGE inbox lists them with a draft; no links typed in comments).` });
  // 3. approvals the delegation could not take
  if (i.pendingApprovals > 0) all.push({ id: 'approvals', platform: 'all', seconds: Math.min(30, 10 * i.pendingApprovals), priority: 3, action: `Look at ${i.pendingApprovals} release(s) the delegated approver left for you (preflight HOLD/ASSISTED or outside the delegation).` });
  // 4. niche engagement by hand (no automation)
  const young = live.filter(p => p.platform === 'tiktok' || p.platform === 'instagram').map(p => p.platform);
  if (young.length) all.push({ id: 'likes', platform: 'all', seconds: 30, priority: 4, action: `Open ${young.join(' then ')} search "men's hair routine" / "barber fade": like ~10 posts you genuinely like (watch them fully).` });
  const posts = (i.creatorPosts ?? []).slice(0, 3);
  all.push({ id: 'creator_comments', platform: 'all', seconds: 30, priority: 5, action: posts.length ? 'Comment on these creators\' posts in your own words (each different; no links, no brand plug):' : 'Leave 2 specific comments on niche creators\' posts in your own words (each different; no links, no brand plug). Openers if stuck:',
    drafts: posts.length ? posts.map(p => `${p.url} — ask about: ${p.topic}`) : ['ask what they do differently on wash day', 'name the exact step you are copying and why', 'ask how long before they noticed a difference in their routine'] });
  // 5. weekly
  if (i.weekday === (i.weeklyDay ?? 1)) all.push({ id: 'weekly', platform: 'all', seconds: 30, priority: 6, action: 'Weekly: follow 3–5 relevant creators/barbers; send ONE collab DM by hand (draft in OGE; personalise the first line).' });
  const sorted = all.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  const items: TapItem[] = []; const skippedToday: TapItem[] = []; let t = 0;
  for (const x of sorted) { if (t + x.seconds <= TAP_BUDGET_S) { items.push(x); t += x.seconds; } else skippedToday.push(x); }
  return { items, totalSeconds: t, skippedToday };
}

export interface DailySummary {
  date: string; brandId: string;
  automated: { repliesSent24h: Record<string, number>; privateRepliesSent24h: Record<string, number>; heldForOwner24h: Record<string, number>; snapshots24h: Record<string, number>; approvalsSigned24h: number };
  owner: ReturnType<typeof buildTapList>;
  capabilities: Capability[];
}
/** DB read: what the system did in the last 24 h + the owner's tap list. Read-only; writes nothing. */
export async function dailySummary(pool: Pool, scope: { tenantId: string; brandId: string }, now: Date, o: { tz?: string; creatorPosts?: TapInput['creatorPosts'] } = {}): Promise<DailySummary> {
  const since = new Date(now.getTime() - 86_400_000);
  const r = await withScope(pool, scope, async c => ({
    acc: (await c.query(`SELECT platform, floor(min(extract(epoch FROM ($1::timestamptz - created_at)) / 86400))::int age FROM oge.account_registry WHERE status='ACTIVE' GROUP BY platform`, [now])).rows,
    dec: (await c.query(`SELECT platform, action, state, count(*)::int n FROM oge.community_decisions WHERE updated_at > $1 GROUP BY 1,2,3`, [since])).rows,
    snaps: (await c.query(`SELECT pm.canonical::jsonb->>'platform' AS platform, count(*)::int n FROM oge.post_snapshots s JOIN oge.publications p ON p.remote_id=s.external_id JOIN oge.publication_manifests pm ON pm.id=p.manifest_id WHERE s.observed_at > $1 GROUP BY 1`, [since])).rows,
    signed: (await c.query(`SELECT count(*)::int n FROM oge.approvals WHERE created_at > $1`, [since])).rows[0].n as number,
    pending: (await c.query(`SELECT count(*)::int n FROM oge.jobs WHERE kind='release_approval_request' AND state IN ('QUEUED','RETRYABLE')`)).rows[0].n as number,
  }));
  const by = (f: (x: { action: string; state: string }) => boolean) => r.dec.filter(f).reduce<Record<string, number>>((a, x) => ((a[x.platform] = (a[x.platform] ?? 0) + Number(x.n)), a), {});
  const held = by(x => x.state === 'HELD');
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(new Intl.DateTimeFormat('en-US', { timeZone: o.tz ?? 'UTC', weekday: 'short' }).format(now));
  const platforms = r.acc.filter(a => ['instagram', 'tiktok', 'youtube', 'facebook'].includes(a.platform)).map(a => ({ platform: a.platform as WarmPlatform, ageDays: a.age === null ? null : Number(a.age) }));
  return { date: now.toISOString().slice(0, 10), brandId: scope.brandId,
    automated: { repliesSent24h: by(x => x.action === 'reply' && x.state === 'SENT'), privateRepliesSent24h: by(x => x.action === 'private_reply' && x.state === 'SENT'), heldForOwner24h: held,
      snapshots24h: Object.fromEntries(r.snaps.map(s => [s.platform, Number(s.n)])), approvalsSigned24h: r.signed },
    owner: buildTapList({ now, weekday, platforms, heldOwnComments: Object.entries(held).map(([platform, count]) => ({ platform: platform as WarmPlatform, count })), pendingApprovals: r.pending, ...(o.creatorPosts && { creatorPosts: o.creatorPosts }) }),
    capabilities: CAPABILITY_MAP };
}
