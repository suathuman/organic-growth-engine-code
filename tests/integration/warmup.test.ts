/** ADR-029 new-account warm-up on real PostgreSQL (oge_test): the preflight gate (warmupGate), planner due shift (warmupAdjustDue), the Command Wall
 *  read function (warmupView) and the health watch handler (slow-down vs alert, owner-override precedence, human task, no deletion).
 *  WRITTEN BUT NOT RUN from the worktree (DB tests cannot run here): run `npx vitest run tests/integration/warmup.test.ts` from a checkout with the DB. */
import { beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { warmupAdjustDue, warmupGate } from '../../engines/warmup/store.js';
import { warmupView } from '../../engines/warmup/view.js';
import { warmupHealthHandlers } from '../../apps/worker/warmup-health.js';
import { factEvidence } from '../helpers/signers.js';

const NOW = new Date('2026-12-10T08:00:00Z');   // 09:00 Berlin, inside window A
const DAY = 86_400_000;
let pool: Pool; type S = { tenantId: string; brandId: string };
const hex = () => crypto.randomBytes(32).toString('hex');
// the Scalpriva owner overrides (scalpriva/oge/owner-overrides-2026-12-02-v2.json), inlined: cadence from age day 4 (4/day, slots), IG profile link from day 8, keyword prompt on IG/FB
const OWNER_DOC = { schema: 'oge.owner_overrides.v1', brandSlug: 'scalpriva', source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner',
  cadence: { fromAccountAgeDay: 4, postsPerPlatformPerDay: 4, slots: ['08:30', '12:00', '15:30', '19:00'], minGapMinutes: 210 },
  community: { instagramProfileLinkFromDay: 8, linkKeywords: ['LINK', 'HAIR'], keywordPromptPlatforms: ['instagram', 'facebook'] } };

async function brand(label: string, owner: boolean): Promise<S> {
  const s = await freshBrand(pool, label);
  await withScope(pool, s, async c => {
    await c.query(`UPDATE oge.brands SET timezone='Europe/Berlin' WHERE id=$1`, [s.brandId]);
    if (owner) await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2::uuid,'test','brand.owner_overrides','brand',$2::text,$3::jsonb)`, [s.tenantId, s.brandId, JSON.stringify(OWNER_DOC)]);
  });
  return s;
}
async function account(s: S, ageDays: number, o: { platform?: string; challenge?: boolean } = {}) {
  const subject = `1784${Math.floor(Math.random() * 1e12)}`;
  return withScope(pool, s, async c => {   // an ACTIVE account needs verified ownership evidence (account-lifecycle.test.ts:73), same pattern as command-wall.test.ts
    const ev = await factEvidence(c, { tenantId: s.tenantId, brandId: s.brandId, kind: 'owner', subjectRef: subject });
    return (await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, status, challenge_open, ownership_verified_at, ownership_evidence_id, created_at) VALUES ($1,$2,$3,$4,'ACTIVE',$5,$6,$7,$8) RETURNING id`,
      [s.tenantId, s.brandId, o.platform ?? 'instagram', subject, o.challenge ?? false, new Date(), ev, new Date(NOW.getTime() - ageDays * DAY - 60_000)])).rows[0].id as string;
  });
}
async function pub(s: S, accountId: string, state: string, o: { dispatchedAt?: Date; due?: Date; remoteId?: string; updatedAt?: Date } = {}) {
  return withScope(pool, s, async c => {
    const canonical = JSON.stringify({ accountId, dueAtUtc: (o.due ?? NOW).toISOString(), schema: 'oge.publication.v1' });
    const m = (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`, [s.tenantId, s.brandId, hex(), canonical, crypto.createHash('sha256').update(canonical).digest('hex')])).rows[0].id;
    return (await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, dispatched_at, remote_id, verified_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$5,$7) RETURNING id`,
      [s.tenantId, s.brandId, m, state, o.dispatchedAt ?? null, o.remoteId ?? null, o.updatedAt ?? NOW])).rows[0].id as string;
  });
}
const gate = (s: S, accountId: string, caption: string, publicationId = randomUUID()) => withScope(pool, s, c => warmupGate(c, { accountId, publicationId, caption, now: NOW, record: true }));
const events = (s: S, action: string, objectId?: string) => withScope(pool, s, async c => (await c.query(`SELECT detail FROM oge.audit_events WHERE action=$1 ${objectId ? 'AND object_id=$2' : ''} ORDER BY id`, objectId ? [action, objectId] : [action])).rows.map(r => r.detail));

beforeAll(() => { pool = appPool(6); });

describe('preflight gate', () => {
  it('quiet days hold with day and source', async () => { const s = await brand('wu-quiet', false); const a = await account(s, 1); expect(await gate(s, a, 'clean caption #a')).toEqual(['warmup_quiet_period:day=2,quiet_days=3,src=policy_default']); });
  it('day 6, default policy: clean caption passes inside the window; link / CTA / hashtags / health claim each hold', async () => {
    const s = await brand('wu-ramp', false); const a = await account(s, 5);
    expect(await gate(s, a, 'Which hairline are you? #hair')).toEqual([]);
    const h = await gate(s, a, 'cures hair loss, buy now at shop.example.com #a #b #c #d #e #f');
    expect(h.map(x => x.split(':')[0]).sort()).toEqual(['warmup_caption_cta', 'warmup_caption_hashtags', 'warmup_caption_health_claim', 'warmup_caption_link']);
  });
  it('daily cap counts ambiguous outcomes as used and reports the source', async () => {
    const s = await brand('wu-cap', false); const a = await account(s, 5);
    await pub(s, a, 'UNKNOWN_REMOTE', { dispatchedAt: new Date(NOW.getTime() - 5 * 3600_000) });
    const h = await gate(s, a, 'fine'); expect(h.some(x => x.startsWith('warmup_daily_cap:used=1,max=1,'))).toBe(true);
  });
  it('owner override: its cap (4/day from day 5), no window restriction, and ONLY the keyword prompt is allowed (decision audited as owner_override)', async () => {
    const s = await brand('wu-owner', true); const a = await account(s, 5);   // day 6 >= owner day 4
    const pid = randomUUID();
    expect(await gate(s, a, 'Hairline myths. Comment HAIR for the link #hair', pid)).toEqual([]);
    const d = (await events(s, 'warmup.decision', pid))[0]; expect(d).toMatchObject({ decision: 'ALLOWED_BY_OWNER_OVERRIDE', applied: { cadence: 'owner_override', windows: 'owner_override', content: 'owner_override' } });
    expect((await gate(s, a, 'Comment HAIR for the link. Buy now https://x.example.com')).map(x => x.split(':')[0]).sort()).toEqual(['warmup_caption_cta', 'warmup_caption_link']);
    const young = await account(s, 2); expect(await gate(s, young, 'x')).toEqual(['warmup_quiet_period:day=3,src=owner_override']);
  });
  it('the prompt is held by default: a brand without the override, TikTok/YouTube of an overridden brand, and IG before the owner day', async () => {
    const plain = await brand('wu-noowner', false); const pa = await account(plain, 5);
    expect((await gate(plain, pa, 'Comment HAIR for the link #hair')).map(x => x.split(':')[0])).toEqual(['warmup_caption_cta']);
    const s = await brand('wu-owner-tt', true);
    const tt = await account(s, 5, { platform: 'tiktok' }); expect((await gate(s, tt, 'Comment HAIR for the link #hair')).map(x => x.split(':')[0])).toEqual(['warmup_caption_cta']);
    const yt = await account(s, 5, { platform: 'youtube' }); expect((await gate(s, yt, 'Comment HAIR for the link #hair')).map(x => x.split(':')[0])).toEqual(['warmup_caption_cta']);
    const early = await account(s, 3); expect((await gate(s, early, 'Comment HAIR for the link #hair')).map(x => x.split(':')[0]).sort()).toEqual(['warmup_caption_cta', 'warmup_quiet_period']);
    expect((await gate(plain, pa, 'Link in bio, comment HAIR')).some(x => x.startsWith('warmup_caption_bio_link_cta'))).toBe(true);
  });
  it('an established account (120 days) is not restricted', async () => { const s = await brand('wu-old', false); const a = await account(s, 120); expect(await gate(s, a, 'buy now https://x.example.com #1 #2 #3 #4 #5 #6 #7')).toEqual([]); });
});

describe('planner due shift', () => {
  it('a day-2 account: the due time moves to the first window of day 4 (never earlier than the gate accepts)', async () => {
    const s = await brand('wu-due', false); const a = await account(s, 1);
    const r = await withScope(pool, s, c => warmupAdjustDue(c, { accountId: a, logicalEffectKey: hex(), now: NOW, desired: NOW }));
    expect(r.shifted).toBe(true); expect(r.due.getTime()).toBeGreaterThan(NOW.getTime() + DAY);
    const h = await withScope(pool, s, c => warmupGate(c, { accountId: a, publicationId: randomUUID(), caption: 'x', now: r.due }));
    expect(h).toEqual([]);
  });
});

describe('health watch', () => {
  const run = (s: S) => warmupHealthHandlers({ clock: () => NOW }).handlers.warmup_health_watch!({ pool, lease: { tenantId: s.tenantId } as never, scope: s as never, signal: new AbortController().signal });
  const tasks = (s: S, type: string) => withScope(pool, s, async c => (await c.query(`SELECT payload FROM oge.jobs WHERE kind='human_task' AND payload->>'type'=$1`, [type])).rows.map(r => r.payload));
  it('no override + measured breach (3 publish errors): slows down once (idempotent), raises a human task with evidence, deletes nothing', async () => {
    const s = await brand('wu-slow', false); const a = await account(s, 6);
    for (let i = 0; i < 3; i++) await pub(s, a, 'REJECTED', { updatedAt: new Date(NOW.getTime() - i * 3600_000) });
    await run(s); await run(s);
    const ev = await events(s, 'warmup.slowdown', a); expect(ev).toHaveLength(1); expect(ev[0]).toMatchObject({ level: 1, extendDays: 3, ownerOverride: false, reason: 'measured_breach' });
    const t = await tasks(s, 'warmup_slowdown'); expect(t).toHaveLength(1); expect(t[0].breaches[0].code).toBe('publish_errors');
    expect((await withScope(pool, s, c => c.query(`SELECT count(*)::int n FROM oge.publications`))).rows[0].n).toBe(3);   // nothing deleted
    const v = (await withScope(pool, s, c => warmupView(c, [a], NOW))).get(a)!; expect(v).toMatchObject({ health: 'slowed', slowdownLevel: 1 });
  });
  it('one incident does not chain-escalate: a second run with the same evidence adds nothing, even after the window', async () => {
    const s = await brand('wu-once', false); const a = await account(s, 6);
    await withScope(pool, s, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail, at) VALUES ($1,$2,'test','account.transition','account',$3,'{"from":"ACTIVE","to":"SUSPENDED"}'::jsonb,$4)`, [s.tenantId, s.brandId, a, new Date(NOW.getTime() - 200 * 3600_000)]));
    const run2 = (clock: Date) => warmupHealthHandlers({ clock: () => clock }).handlers.warmup_health_watch!({ pool, lease: { tenantId: s.tenantId } as never, scope: s as never, signal: new AbortController().signal });
    await run2(NOW); await run2(new Date(NOW.getTime() + 100 * 3600_000));
    expect(await events(s, 'warmup.slowdown', a)).toHaveLength(1);
  });
  it('owner override + measured breach only: ALERT (task + warmup.alert), cadence unchanged', async () => {
    const s = await brand('wu-alert', true); const a = await account(s, 6);
    for (let i = 0; i < 3; i++) await pub(s, a, 'REJECTED', { updatedAt: new Date(NOW.getTime() - i * 3600_000) });
    await run(s);
    expect(await events(s, 'warmup.slowdown', a)).toHaveLength(0); expect(await events(s, 'warmup.alert', a)).toHaveLength(1); expect(await tasks(s, 'warmup_alert')).toHaveLength(1);
    expect((await withScope(pool, s, c => warmupView(c, [a], NOW))).get(a)).toMatchObject({ postsPerDayCap: 4, capSource: 'owner_override', health: 'alert' });
  });
  it('owner override + a platform restriction signal (open challenge): lowers below the override, audited with evidence and a cooldown', async () => {
    const s = await brand('wu-restr', true); const a = await account(s, 6, { challenge: true });
    await run(s);
    const ev = await events(s, 'warmup.slowdown', a); expect(ev).toHaveLength(1); expect(ev[0]).toMatchObject({ ownerOverride: true, reason: 'platform_restriction_signal', severity: 'restriction' }); expect(ev[0].breaches[0].code).toBe('challenge_open'); expect(ev[0].cooldownUntil).toBeTruthy();
    const v = (await withScope(pool, s, c => warmupView(c, [a], NOW))).get(a)!; expect(v.postsPerDayCap).toBe(2); expect(v.health).toBe('restricted');
    expect(v.label).toMatch(/^Isınma: gün 7 \//);
  });
});
