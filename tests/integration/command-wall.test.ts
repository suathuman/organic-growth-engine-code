/** ADR-023 Command Wall through the REST API (fastify.inject, real PG oge_test): read model, isolation, static shell, budget,
 *  stagger preview, and the one-approval-card bulk pause. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto, { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { buildServer, mintToken } from '../../apps/api/server.js';
import { CONSOLE_CSP } from '../../apps/api/console-routes.js';
import { createAccount, reserve, settle } from '../../guardian/budgets/ledger.js';
import { factEvidence } from '../helpers/signers.js';
import { humanTask } from '../../apps/worker/diagnosis.js';

const NOW = new Date('2026-12-01T12:00:00Z');
let pool: Pool; let app: FastifyInstance;
let A: { tenantId: string; brandId: string }, B: { tenantId: string; brandId: string }; let A2 = '';
let tokA = '', tokAbrand2 = '', tokAnoStop = '', tokAnoConsole = '', tokB = '';
const acc: Record<string, string> = {};

const hex = () => crypto.randomBytes(32).toString('hex');
async function account(scope: { tenantId: string; brandId: string }, handle: string, o: { status?: string; challenge?: boolean; platform?: string; ready?: boolean } = {}) {
  const subject = `1784${Math.floor(Math.random() * 1e12)}`;
  return withScope(pool, scope, async c => {
    const owned = (o.status ?? 'ACTIVE') === 'ACTIVE';
    const ev = owned ? await factEvidence(c, { tenantId: scope.tenantId, brandId: scope.brandId, kind: 'owner', subjectRef: subject }) : null;
    const id = (await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, display_handle, status, challenge_open, legal_country, ownership_verified_at, ownership_evidence_id, token_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'DE',$8,$9,$10) RETURNING id`, [scope.tenantId, scope.brandId, o.platform ?? 'instagram', subject, handle, o.status ?? 'ACTIVE', o.challenge ?? false, owned ? new Date() : null, ev, o.ready ? 'keychain:oge/meta/wall-test' : null])).rows[0].id as string;
    if (o.ready) await c.query(`INSERT INTO oge.capability_registry(tenant_id, brand_id, account_id, provider, platform, operation, api_version, status, allowed_automation, own_brand_label_supported, ai_label_supported, markets, paid, policy_version, valid_until, paid_partnership_label_supported)
      VALUES ($1,$2,$3,'meta','instagram','publish_short_video','v-test','LIVE_VERIFIED','true','true','true','{DE}',false,1,$4,'true')`, [scope.tenantId, scope.brandId, id, new Date(NOW.getTime() + 30 * 86400e3)]);
    return id;
  });
}
async function pub(scope: { tenantId: string; brandId: string }, accountId: string, state: string, o: { due?: string; updatedAt?: Date; verifiedAt?: Date } = {}) {
  return withScope(pool, scope, async c => {
    const canonical = JSON.stringify({ accountId, dueAtUtc: o.due ?? '2026-12-02T18:00:00.000Z', schema: 'oge.publication.v1' });
    const m = (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`,
      [scope.tenantId, scope.brandId, hex(), canonical, crypto.createHash('sha256').update(canonical).digest('hex')])).rows[0].id;
    return (await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, updated_at, verified_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [scope.tenantId, scope.brandId, m, state, o.updatedAt ?? NOW, o.verifiedAt ?? null])).rows[0].id as string;
  });
}

beforeAll(async () => {
  pool = appPool(6); app = buildServer(pool, { now: () => NOW, consoleEnv: { db: 'oge_test', demo: true } });
  A = await freshBrand(pool, 'wall-a'); B = await freshBrand(pool, 'wall-b');
  // brands start ONBOARDING; preflight (hence the wall's eligibility) denies brand_not_active — activate them (a tenant decision, 0007)
  for (const t of [A, B]) await withScope(pool, { tenantId: t.tenantId }, c => c.query(`UPDATE oge.brands SET status='ACTIVE' WHERE id=$1`, [t.brandId]));
  A2 = randomUUID();
  await withScope(pool, { tenantId: A.tenantId }, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone, status) VALUES ($1,$2,$3,'Brand A2','EUR','Europe/Berlin','ACTIVE')`, [A2, A.tenantId, `b-${A2.slice(0, 8)}`]));
  const A2s = { tenantId: A.tenantId, brandId: A2 };
  acc.clean = await account(A, 'clean', { ready: true });
  acc.busy = await account(A, 'busy', { ready: true });
  acc.unready = await account(A, 'unready');   // ACTIVE + owned but no credential and no capability
  acc.challenged = await account(A, 'challenged', { challenge: true });
  acc.setup = await account(A, 'setup', { status: 'SETUP_IN_PROGRESS' });
  acc.other = await account(A2s, 'other-brand', { platform: 'tiktok' });
  acc.foreign = await account(B, 'foreign');
  await withScope(pool, A, c => c.query(`INSERT INTO oge.account_health(tenant_id, brand_id, account_id, state, problems, checked_at) VALUES ($1,$2,$3,'healthy','[]',$4),($1,$2,$5,'degraded','["refresh token expires within horizon"]',$4)`,
    [A.tenantId, A.brandId, acc.clean, NOW, acc.busy]));
  await pub(A, acc.busy, 'LOCAL_SCHEDULED', { due: '2026-12-01T15:00:00.000Z' });
  await pub(A, acc.busy, 'RELEASED', { due: '2026-12-01T13:30:00.000Z' });
  await pub(A, acc.busy, 'IN_FLIGHT');
  await pub(A, acc.busy, 'PUBLIC_VERIFIED', { verifiedAt: new Date(NOW.getTime() - 3600e3) });
  await pub(A, acc.busy, 'PUBLIC_VERIFIED', { verifiedAt: new Date(NOW.getTime() - 20 * 86400e3), updatedAt: new Date(NOW.getTime() - 20 * 86400e3) }); // old: not counted
  await pub(A, acc.busy, 'UNKNOWN_REMOTE');
  await pub(A, acc.busy, 'QUARANTINED');
  await pub(A, acc.busy, 'REJECTED');
  await withScope(pool, A, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail, at) VALUES
     ($1,$2,'t','account.transition','account',$3,'{"from":"ACTIVE","to":"SUSPENDED"}',$4),($1,$2,'t','account.transition','account',$3,'{"from":"SUSPENDED","to":"RECONNECT"}',$4),
     ($1,$2,'t','account.transition','account',$3,'{"from":"ACTIVE","to":"SUSPENDED"}',$5)`, [A.tenantId, A.brandId, acc.busy, new Date(NOW.getTime() - 86400e3), new Date(NOW.getTime() - 30 * 86400e3)]));
  await withScope(pool, A, c => c.query(`INSERT INTO oge.jobs(tenant_id, brand_id, kind, state, idempotency_key, payload, payload_sha256, autonomy_class) VALUES ($1,$2,'human_task','WAIT_USER',$3,'{}',$4,'A1')`, [A.tenantId, A.brandId, hex(), hex()]));

  tokA = (await mintToken(pool, { tenantId: A.tenantId }, 'wall-a', ['console:read', 'system:stop'], 3600_000)).token;
  tokAbrand2 = (await mintToken(pool, A2s, 'wall-a2', ['console:read', 'system:stop'], 3600_000)).token;
  tokAnoStop = (await mintToken(pool, { tenantId: A.tenantId }, 'wall-ro', ['console:read'], 3600_000)).token;
  tokAnoConsole = (await mintToken(pool, { tenantId: A.tenantId }, 'wall-jobs', ['job:read', 'system:stop'], 3600_000)).token;
  tokB = (await mintToken(pool, { tenantId: B.tenantId }, 'wall-b', ['console:read', 'system:stop'], 3600_000)).token;
});
afterAll(async () => { await app.close(); await pool.end(); });

const req = (method: 'GET' | 'POST', url: string, token?: string, body?: unknown, idem: string | false = `k-${randomUUID()}`) => app.inject({
  method, url, remoteAddress: '127.0.0.1',
  headers: { ...(token && { authorization: `Bearer ${token}` }), ...(idem && method === 'POST' && { 'idempotency-key': idem }) },
  ...(body !== undefined && { payload: body as object }),
});
type Card = { id: string; handle: string; status: string; challengeOpen: boolean; health: { state: string } | null; activation: { status: string; stage: string }; authorization: { state: string; hasCredential: boolean; permissionEpoch: number; notes: string[] }; eligibility: { decision: string; eligible: boolean; findings: { level: string; code: string }[] }; stops: { level: string }[]; queue: { waiting: number; running: number; shared7d: number; unclear: number; rejected7d: number }; nextDueAt: string | null; lastSharedAt: string | null; restrictionEvents14d: number; score: { score: number; band: string; deductions: { code: string }[] } };
const wallOf = async (tok: string) => { const r = await req('GET', '/v1/console/wall', tok); expect(r.statusCode).toBe(200); return r.json() as { env: unknown; accounts: Card[]; brands: { id: string; waits: Record<string, number>; timezone: string }[]; totals: Record<string, number> }; };
const byHandle = (w: { accounts: Card[] }, h: string) => w.accounts.find(a => a.handle === h)!;

describe('static shell', () => {
  it('serves the three files without a token, with strict headers', async () => {
    for (const [u, t] of [['/console', 'text/html'], ['/console/app.js', 'text/javascript'], ['/console/app.css', 'text/css']]) {
      const r = await req('GET', u!);
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toContain(t);
      expect(r.headers['content-security-policy']).toBe(CONSOLE_CSP);
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['cache-control']).toBe('no-store');
    }
    expect((await req('GET', '/console')).body).not.toMatch(/<script>|\son[a-z]+=/i);   // no inline script / handlers
  });
  it('nothing else is exempt: lookalike paths and every data route still need the token', async () => {
    for (const u of ['/console/', '/console?x=1', '/console/app.js?v=2', '/console/index.html', '/v1/console/wall', '/v1/console/budget']) expect((await req('GET', u)).statusCode).toBe(401);
    expect((await req('POST', '/console', undefined, {})).statusCode).toBe(401);
  });
  it('still loopback-only', async () => {
    expect((await app.inject({ method: 'GET', url: '/console', remoteAddress: '10.1.2.3' })).statusCode).toBe(403);
  });
});

describe('wall read model', () => {
  it('needs console:read', async () => {
    expect((await req('GET', '/v1/console/wall', tokAnoConsole)).statusCode).toBe(403);
  });
  it('tenant token sees both brands, never the other tenant; env label passes through', async () => {
    const w = await wallOf(tokA);
    expect(w.env).toEqual({ db: 'oge_test', demo: true });
    expect(w.accounts.map(a => a.handle).sort()).toEqual(['busy', 'challenged', 'clean', 'other-brand', 'setup', 'unready']);
    expect(w.accounts.some(a => a.id === acc.foreign)).toBe(false);
    expect(w.brands.find(b => b.id === A2)!.timezone).toBe('Europe/Berlin');
  });
  it('brand token sees only its brand', async () => {
    expect((await wallOf(tokAbrand2)).accounts.map(a => a.handle)).toEqual(['other-brand']);
  });
  it('queue buckets, next due, last shared, ambiguous outcomes, restrictions in 14 days', async () => {
    const b = byHandle(await wallOf(tokA), 'busy');
    expect(b.queue).toEqual({ waiting: 2, running: 1, shared7d: 1, unclear: 2, rejected7d: 1 });
    expect(b.nextDueAt).toBe('2026-12-01T13:30:00.000Z');
    expect(b.lastSharedAt).toBe(new Date(NOW.getTime() - 3600e3).toISOString());
    expect(b.restrictionEvents14d).toBe(1);                                // the 30-day-old one and the non-restriction transition do not count
    expect(b.score.deductions.map(d => d.code)).toEqual(['unclear_outcomes', 'restrictions_14d', 'health_degraded']);   // biggest deduction first
    expect(b.score.score).toBe(100 - 25 - 30 - 20);
  });
  it('a resolved quarantine no longer counts as ambiguous', async () => {
    const before = byHandle(await wallOf(tokA), 'clean').queue.unclear;
    const p = await pub(A, acc.clean!, 'QUARANTINED');
    expect(byHandle(await wallOf(tokA), 'clean').queue.unclear).toBe(before + 1);
    await withScope(pool, A, c => c.query(`INSERT INTO oge.publication_resolutions(tenant_id, brand_id, publication_id, decision, evidence, resolved_by, previous_state) VALUES ($1,$2,$3,'withdraw','{"note":"taken down by hand"}','tester','QUARANTINED')`, [A.tenantId, A.brandId, p]))
      .catch(e => { if (!/permission|policy|operator/i.test(String(e))) throw e; });       // 0034: operator role only — then the row simply stays open
    const rows = await withScope(pool, A, c => c.query(`SELECT 1 FROM oge.publication_resolutions WHERE publication_id=$1`, [p]));
    expect(byHandle(await wallOf(tokA), 'clean').queue.unclear).toBe(before + (rows.rowCount ? 0 : 1));
  });
  it('four separate indicators: health, activation, authorization, publish eligibility (exact codes)', async () => {
    const w = await wallOf(tokA);
    const clean = byHandle(w, 'clean'), unready = byHandle(w, 'unready'), setup = byHandle(w, 'setup');
    expect(clean.health!.state).toBe('healthy');
    expect(clean.activation).toMatchObject({ status: 'ACTIVE', stage: 'active' });
    expect(clean.authorization).toMatchObject({ state: 'ok', hasCredential: true });
    // an ACTIVE, unchallenged, unstopped account is NOT automatically eligible any more: preflight's credential + capability gates speak
    expect(unready.activation.stage).toBe('active');
    expect(unready.authorization).toMatchObject({ state: 'missing', hasCredential: false });
    expect(unready.eligibility.decision).toBe('DENIED');
    expect(unready.eligibility.findings.map(f => f.code)).toEqual(expect.arrayContaining(['no_credential_ref', 'capability_not_found']));
    expect(setup.activation.stage).toBe('setup');
    expect(byHandle(w, 'busy').health!.state).toBe('degraded');
    expect(JSON.stringify(w)).not.toMatch(/keychain:/);   // token refs never leave the DB
  });
  it('enforced badges: challenge and setup are not publishable; brand waits are reported', async () => {
    const w = await wallOf(tokA);
    expect(byHandle(w, 'challenged').eligibility.eligible).toBe(false);
    expect(byHandle(w, 'challenged').eligibility.findings.map(f => f.code)).toContain('account_challenge_open');
    expect(byHandle(w, 'setup').eligibility.eligible).toBe(false);
    expect(byHandle(w, 'setup').eligibility.findings.map(f => f.code)).toContain('account_status:SETUP_IN_PROGRESS');
    expect(byHandle(w, 'clean').eligibility).toEqual({ decision: 'READY', eligible: true, findings: [] });
    expect(w.brands.find(b => b.id === A.brandId)!.waits).toEqual({ WAIT_USER: 1 });
  });
});

describe('budget meter', () => {
  it('share left, burn per day, typical run; tenant-scoped', async () => {
    const start = new Date(NOW.getTime() - 86400e3), end = new Date(NOW.getTime() + 29 * 86400e3);
    const root = await createAccount(pool, { tenantId: A.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'overall', currency: 'USD', limitMinor: 10_000, periodStart: start, periodEnd: end });
    const r = await reserve(pool, { tenantId: A.tenantId }, { leafAccountId: root, amountMinor: 700, currency: 'USD', idempotencyKey: hex() });
    expect(r.status).toBe('RESERVED');
    await settle(pool, { tenantId: A.tenantId }, r.reservationId!, 700, 'test-usage-1');
    const res = await req('GET', '/v1/console/budget', tokA); expect(res.statusCode).toBe(200);
    const line = (res.json() as { lines: { id: string; leftPct: number; settledMinor: string; typicalRunMinor: string; lowRun: boolean; tone: string }[] }).lines.find(l => l.id === root)!;
    expect(line).toMatchObject({ leftPct: 93, settledMinor: '700', typicalRunMinor: '700', lowRun: false, tone: 'ok' });
    const other = (await req('GET', '/v1/console/budget', tokB)).json() as { lines: { id: string }[] };
    expect(other.lines.some(l => l.id === root)).toBe(false);
  });
});

describe('stagger preview', () => {
  const body = (ids: string[], o: Record<string, unknown> = {}) => ({ account_ids: ids, start: { y: 2026, m: 12, d: 2, hh: 20, mm: 0 }, zone: 'Europe/Berlin', gap_minutes: 15, ...o });
  it('publishable accounts get slots, others are skipped with the enforced reason; nothing is written', async () => {
    const before = await withScope(pool, { tenantId: A.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs`)).then(r => r.rows[0].n);
    const r = await req('POST', '/v1/console/stagger-preview', tokA, body([acc.clean!, acc.challenged!, acc.busy!]), false);
    expect(r.statusCode).toBe(200);
    const j = r.json() as { preview_only: boolean; slots: { accountId: string; utc: string }[]; skipped: { accountId: string; reason: string }[] };
    expect(j.preview_only).toBe(true);
    expect(j.slots.map(s => s.utc)).toEqual(['2026-12-02T19:00:00.000Z', '2026-12-02T19:15:00.000Z']);
    expect(j.skipped).toHaveLength(1);
    expect(j.skipped[0]!.accountId).toBe(acc.challenged);
    expect(j.skipped[0]!.reason.split(',')).toContain('account_challenge_open');   // preflight's exact code
    expect(await withScope(pool, { tenantId: A.tenantId }, c => c.query(`SELECT count(*)::int n FROM oge.jobs`)).then(r => r.rows[0].n)).toBe(before);
  });
  it('another tenant\'s account → 404; bad gap / past start → 400/422', async () => {
    expect((await req('POST', '/v1/console/stagger-preview', tokA, body([acc.foreign!]), false)).statusCode).toBe(404);
    expect((await req('POST', '/v1/console/stagger-preview', tokA, body([acc.clean!], { gap_minutes: 20 }), false)).statusCode).toBe(422);
    expect((await req('POST', '/v1/console/stagger-preview', tokA, body([acc.clean!], { start: { y: 2026, m: 11, d: 1, hh: 1, mm: 0 } }), false)).json()).toEqual({ error: 'start_in_past' });
    expect((await req('POST', '/v1/console/stagger-preview', tokA, body([acc.clean!], { shell: 'x' }), false)).statusCode).toBe(400);
  });
});

describe('approval card: bulk pause', () => {
  const ids = () => [acc.clean!, acc.setup!];
  it('preview needs both scopes, writes nothing, and states the consequences', async () => {
    expect((await req('POST', '/v1/console/cards/pause/preview', tokAnoStop, { account_ids: ids(), reason: 'policy review' }, false)).statusCode).toBe(403);
    const r = await req('POST', '/v1/console/cards/pause/preview', tokA, { account_ids: ids(), reason: 'policy review' }, false);
    expect(r.statusCode).toBe(200);
    const card = r.json() as { digest: string; items: { accountId: string; alreadyStopped: boolean }[]; warnings: string[] };
    expect(card.items.map(i => i.accountId)).toEqual(ids());
    expect(card.warnings.join(' ')).toMatch(/geri alınamaz/);
    expect((await wallOf(tokA)).accounts.filter(a => a.stops.length)).toEqual([]);
  });
  it('out-of-scope ids → 404 for the whole card (no partial card)', async () => {
    expect((await req('POST', '/v1/console/cards/pause/preview', tokA, { account_ids: [acc.clean!, acc.foreign!], reason: 'policy review' }, false)).statusCode).toBe(404);
    expect((await req('POST', '/v1/console/cards/pause/preview', tokAbrand2, { account_ids: [acc.clean!], reason: 'policy review' }, false)).statusCode).toBe(404);
  });
  it('confirm with a digest of a different card → 409 and nothing stops', async () => {
    const card = (await req('POST', '/v1/console/cards/pause/preview', tokA, { account_ids: ids(), reason: 'policy review' }, false)).json() as { digest: string };
    const r = await req('POST', '/v1/console/cards/pause/confirm', tokA, { account_ids: [acc.clean!], reason: 'policy review', digest: card.digest });
    expect(r.statusCode).toBe(409);
    expect((await wallOf(tokA)).accounts.filter(a => a.stops.length)).toEqual([]);
  });
  it('confirm without Idempotency-Key → 400', async () => {
    expect((await req('POST', '/v1/console/cards/pause/confirm', tokA, { account_ids: ids(), reason: 'policy review', digest: 'a'.repeat(64) }, false)).statusCode).toBe(400);
  });
  it('confirm stops exactly the card\'s accounts in one go, bumps their epoch, audits, and replays on a double click', async () => {
    const epoch = () => withScope(pool, A, c => c.query(`SELECT permission_epoch FROM oge.account_registry WHERE id=$1`, [acc.clean])).then(r => r.rows[0].permission_epoch as number);
    const e0 = await epoch();
    const card = (await req('POST', '/v1/console/cards/pause/preview', tokA, { account_ids: ids(), reason: 'policy review' }, false)).json() as { digest: string };
    const key = `k-${randomUUID()}`;
    const r1 = await req('POST', '/v1/console/cards/pause/confirm', tokA, { account_ids: ids(), reason: 'policy review', digest: card.digest }, key);
    expect(r1.statusCode).toBe(202);
    expect((r1.json() as { stopped: unknown[] }).stopped).toHaveLength(2);
    const r2 = await req('POST', '/v1/console/cards/pause/confirm', tokA, { account_ids: ids(), reason: 'policy review', digest: card.digest }, key);
    expect(r2.headers['idempotent-replay']).toBe('true');
    expect(r2.json()).toEqual(r1.json());
    const w = await wallOf(tokA);
    expect(byHandle(w, 'clean').stops.map(s => s.level)).toEqual(['account']);
    expect(byHandle(w, 'clean').eligibility.eligible).toBe(false);
    expect(byHandle(w, 'clean').eligibility.findings.map(f => f.code)).toContain('stopped:account');
    expect(byHandle(w, 'busy').stops).toEqual([]);
    expect(await epoch()).toBe(e0 + 1);
    const audits = await withScope(pool, { tenantId: A.tenantId }, c => c.query(`SELECT action FROM oge.audit_events WHERE action IN ('console.pause_card.confirm','stop.request') AND at > now() - interval '1 minute'`));
    expect(audits.rows.filter(r => r.action === 'stop.request').length).toBeGreaterThanOrEqual(2);
    expect(audits.rows.some(r => r.action === 'console.pause_card.confirm')).toBe(true);
    // a second, new card over the same accounts stops nothing twice
    const again = (await req('POST', '/v1/console/cards/pause/preview', tokA, { account_ids: ids(), reason: 'second look' }, false)).json() as { digest: string; items: { alreadyStopped: boolean }[] };
    expect(again.items.every(i => i.alreadyStopped)).toBe(true);
    const r3 = await req('POST', '/v1/console/cards/pause/confirm', tokA, { account_ids: ids(), reason: 'second look', digest: again.digest });
    expect(r3.json()).toMatchObject({ stopped: [], alreadyStopped: ids() });
  });
  it('tenant B cannot pause tenant A accounts', async () => {
    const r = await req('POST', '/v1/console/cards/pause/confirm', tokB, { account_ids: [acc.busy!], reason: 'cross tenant', digest: 'a'.repeat(64) });
    expect([404, 409]).toContain(r.statusCode);
    expect(byHandle(await wallOf(tokA), 'busy').stops).toEqual([]);
  });
});

describe('human task list (WP-2)', () => {
  it('needs console:read; lists open human tasks of the caller\'s scope only, each with the exact resolving CLI command; nothing to act on', async () => {
    expect((await req('GET', '/v1/console/tasks', tokAnoConsole)).statusCode).toBe(403);
    const subj = randomUUID();
    await humanTask(pool, A.tenantId, A.brandId, { type: 'publication_outcome_unclear', subject: subj, detail: { publicationId: subj } });
    type T = { type: string; subject: string; command: string };
    const mine = ((await req('GET', '/v1/console/tasks', tokA)).json() as { tasks: T[] }).tasks.find(t => t.subject === subj)!;
    expect(mine.type).toBe('publication_outcome_unclear'); expect(mine.command).toContain(`unclear-absent ${subj}`);
    expect(((await req('GET', '/v1/console/tasks', tokB)).json() as { tasks: T[] }).tasks.some(t => t.subject === subj)).toBe(false);        // other tenant
    expect(((await req('GET', '/v1/console/tasks', tokAbrand2)).json() as { tasks: T[] }).tasks.some(t => t.subject === subj)).toBe(false);  // other brand
    expect((await req('POST', '/v1/console/tasks', tokA)).statusCode).toBe(404);                                                              // read-only
  });
});

describe('phone view', () => {
  it('needs console:read; shows only observed metrics of OGE posts, latest read wins, null stays null; isolated per tenant and brand', async () => {
    expect((await req('GET', '/v1/console/phones', tokAnoConsole)).statusCode).toBe(403);
    const remote = `ig_${randomUUID().slice(0, 8)}`;
    const pid = await pub(A, acc.busy!, 'PUBLIC_VERIFIED', { verifiedAt: new Date(NOW.getTime() - 5 * 3600e3) });
    await withScope(pool, A, c => c.query(`UPDATE oge.publications SET remote_id=$2 WHERE id=$1`, [pid, remote]));
    await withScope(pool, { tenantId: A.tenantId }, c => c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value, null_reason) VALUES
      ($1,'instagram',$2,$3,'views','ig.views',1000,NULL),($1,'instagram',$2,$4,'views','ig.views',1600,NULL),($1,'instagram',$2,$4,'saves','ig.saved',NULL,'not_exposed'),
      ($1,'instagram',$2,$5,'views','ig.views',999999,NULL)`, [A.tenantId, remote, new Date(NOW.getTime() - 2 * 3600e3), new Date(NOW.getTime() - 3600e3), new Date(NOW.getTime() + 3600e3)]));
    await withScope(pool, A, c => c.query(`INSERT INTO oge.account_profiles(tenant_id, brand_id, account_id, observed, status, last_synced_at) VALUES ($1,$2,$3,'{"biography":"hello","name":"Busy"}','synced',$4)`, [A.tenantId, A.brandId, acc.busy, NOW]));
    const r = await req('GET', '/v1/console/phones', tokA); expect(r.statusCode).toBe(200);
    type P = { accountId: string; handle: string; contentCount: number; followers: { value: number | null; reason?: string }; profile: { name: string; bio: string }; totals: Record<string, number | null>; posts: { remoteId: string; metrics: Record<string, { value: number | null; reason?: string }>; viewsPerHour: number | null }[] };
    const phones = (r.json() as { phones: P[] }).phones;
    expect(phones.some(p => p.accountId === acc.foreign)).toBe(false);
    const busy = phones.find(p => p.accountId === acc.busy)!;
    const post = busy.posts.find(p => p.remoteId === remote)!;
    expect(post.metrics.views!.value).toBe(1600);                 // the future read (after "now") is ignored
    expect(post.metrics.saves).toMatchObject({ value: null, reason: 'not_exposed' });
    expect(post.viewsPerHour).toBe(600);
    expect(busy.followers).toEqual({ value: null, reason: 'not_collected' });
    expect(busy.profile).toMatchObject({ name: 'Busy', bio: 'hello' });
    expect(busy.contentCount).toBe(busy.posts.length);            // only shared posts with a remote id are counted
    expect(busy.totals.views).toBe(1600);
    const brandOnly = ((await req('GET', '/v1/console/phones', tokAbrand2)).json() as { phones: P[] }).phones;
    expect(brandOnly.map(p => p.handle)).toEqual(['other-brand']);
  });
});

