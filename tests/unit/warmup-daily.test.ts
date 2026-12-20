/** O9 warm-up daily list: capability map (official API vs human) and the owner's ≤ 2-minute tap list. Nothing acting on other people's content is automated. */
import { describe, expect, it } from 'vitest';
import { buildTapList, CAPABILITY_MAP, TAP_BUDGET_S, type TapInput } from '../../engines/account-lifecycle/warmup-daily.js';

const NOW = new Date('2026-12-02T08:00:00Z');
const base = (o: Partial<TapInput> = {}): TapInput => ({ now: NOW, weekday: 3, platforms: [{ platform: 'instagram', ageDays: 5 }, { platform: 'tiktok', ageDays: 5 }, { platform: 'youtube', ageDays: 5 }, { platform: 'facebook', ageDays: 5 }],
  heldOwnComments: [], pendingApprovals: 0, ...o });

describe('capability map', () => {
  it('covers every checklist item on every platform; acting on others\' content / accounts is never automated', () => {
    for (const item of ['watch_niche_and_like', 'comment_on_creators', 'reply_own_comments', 'status_check', 'approve_tomorrows_queue', 'weekly_follow_and_collab_dm'])
      for (const p of ['instagram', 'tiktok', 'youtube', 'facebook']) expect(CAPABILITY_MAP.filter(c => c.item === item && c.platform === p)).toHaveLength(1);
    for (const c of CAPABILITY_MAP.filter(x => ['watch_niche_and_like', 'comment_on_creators', 'weekly_follow_and_collab_dm'].includes(x.item))) expect(c.mode).toBe('HUMAN_TAP');
    expect(CAPABILITY_MAP.filter(c => c.item === 'status_check' && c.mode === 'NO_API').map(c => c.platform).sort()).toEqual(['instagram', 'tiktok', 'youtube']);
    for (const c of CAPABILITY_MAP) expect(c.refs.length).toBeGreaterThan(0);
  });
});

describe('tap list', () => {
  it('fits in 2 minutes; status screens without an API come first; comments are prompts, never canned text', () => {
    const t = buildTapList(base());
    expect(t.totalSeconds).toBeLessThanOrEqual(TAP_BUDGET_S); expect(t.items.slice(0, 3).map(i => i.id)).toEqual(['status:instagram', 'status:tiktok', 'status:youtube']);
    expect(t.items.map(i => i.id)).toEqual(expect.arrayContaining(['likes', 'creator_comments'])); expect(t.items.some(i => i.id === 'weekly')).toBe(false);
    expect(new Set(t.items.find(i => i.id === 'creator_comments')!.drafts).size).toBe(3);
  });
  it('held comments and approvals the delegation left are on the list; whatever exceeds the budget is listed as skipped, not dropped', () => {
    const t = buildTapList(base({ weekday: 1, heldOwnComments: [{ platform: 'instagram', count: 4 }, { platform: 'tiktok', count: 2 }], pendingApprovals: 5 }));
    expect(t.totalSeconds).toBeLessThanOrEqual(TAP_BUDGET_S);
    expect(t.items.map(i => i.id)).toEqual(expect.arrayContaining(['held:instagram', 'held:tiktok']));
    expect([...t.items, ...t.skippedToday].map(i => i.id)).toEqual(expect.arrayContaining(['approvals', 'weekly', 'likes', 'creator_comments']));
    expect(t.skippedToday.length).toBeGreaterThan(0);
  });
  it('specific creator posts become per-post prompts', () => {
    const t = buildTapList(base({ creatorPosts: [{ platform: 'tiktok', url: 'https://www.tiktok.com/@barber/video/1', topic: 'their skin-fade wash routine' }] }));
    expect(t.items.find(i => i.id === 'creator_comments')!.drafts).toEqual(['https://www.tiktok.com/@barber/video/1 — ask about: their skin-fade wash routine']);
  });
});
