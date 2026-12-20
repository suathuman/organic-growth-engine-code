/**
 * ADR-028 option (a), end to end against the real PG oge_test: the approver process surface on a REAL socket (listen on 127.0.0.1:0 + fetch with
 * an Origin header), running on the oge_approver pool ALONE (auth lookup + idempotency + signing all through that role — the first proof that
 * the inherited oge_app grants are enough). Written in a worktree without a DB: NOT RUN yet; run from code/ after merge (see devlog).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, approverPool } from '../helpers/db.js';
import { humanTask } from '../../apps/worker/diagnosis.js';
import { mintToken } from '../../apps/api/server.js';
import { buildApproverServer } from '../../apps/approver/server.js';
import { buildPublication, type Built } from '../fixtures/fake-instagram-publication.js';
import { APPROVER } from '../helpers/signers.js';

const ORIGIN = 'http://127.0.0.1:55470';
let pool: Pool; let ap: Pool; let casRoot = ''; let app: FastifyInstance; let base = ''; let b: Built; let job = ''; let tok = '';
let keyLoads = 0;
beforeAll(async () => {
  pool = appPool(4); ap = approverPool(6); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-approver-proc-'));
  b = await buildPublication(pool, casRoot, { platform: 'instagram', provider: 'meta_graph', subject: `1784140${crypto.randomInt(1e8, 1e9)}` });
  job = (await humanTask(pool, b.tenantId, b.brandId, { kind: 'release_approval_request', type: 'release_approval', subject: b.manifestId,
    detail: { manifestId: b.manifestId, publicationId: b.publicationId, platform: 'instagram' } })).jobId!;
  tok = (await mintToken(pool, { tenantId: b.tenantId }, 'approver-proc', ['release:approve'], 3600_000)).token;   // minted by the APP role, like the owner's console token
  app = buildApproverServer(ap, { approver: { pool: ap, principal: 'policy-service', loadKey: () => { keyLoads++; return APPROVER.privateKey; }, casRoot }, consoleOrigin: ORIGIN });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
});
afterAll(async () => { await app.close(); await pool.end(); await ap.end(); fs.rmSync(casRoot, { recursive: true, force: true }); });

const H = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${tok}`, origin: ORIGIN, ...extra });
const confirm = (body: unknown, key: string) => fetch(`${base}/v1/console/approve-all/confirm`, { method: 'POST', headers: H({ 'content-type': 'application/json', 'idempotency-key': key }), body: JSON.stringify(body) });
const state = async () => (await withScope(pool, b, c => c.query(`SELECT state FROM oge.jobs WHERE id=$1`, [job]))).rows[0].state as string;

describe('approver process: real socket, oge_approver pool only', () => {
  it('preflight from the console origin works without a token; a foreign origin is refused', async () => {
    const ok = await fetch(`${base}/v1/console/approve-all/confirm`, { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type,idempotency-key' } });
    expect(ok.status).toBe(204); expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    const bad = await fetch(`${base}/v1/console/approve-all/preview`, { headers: H({ origin: 'http://evil.example' }) });
    expect(bad.status).toBe(403); expect(bad.headers.get('access-control-allow-origin')).toBeNull();
  });
  it('anything else is 404 on the live socket', async () => {
    for (const p of ['/v1/console/wall', '/console', '/v1/brands']) expect((await fetch(base + p, { headers: H() })).status, p).toBe(404);
  });
  it('preview (with ?days=7, as the console sends it) -> confirm approves -> the same Idempotency-Key replays -> a second confirm with a new key is idempotent', async () => {
    const pr = await fetch(`${base}/v1/console/approve-all/preview?days=7`, { headers: H() });
    expect(pr.status).toBe(200); expect(pr.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    const pv = await pr.json() as { count: number; items: { jobId: string; digest: string }[] };
    expect(pv.count).toBe(1); expect(pv.items[0]!.jobId).toBe(job);
    const body = { items: pv.items.map(i => ({ job_id: i.jobId, digest: i.digest })) };

    const c1 = await confirm(body, 'proc-key-0000000001'); expect(c1.status).toBe(200);
    expect(await c1.json()).toMatchObject({ approved: 1, skipped: 0, alreadyHandled: 0 }); expect(await state()).toBe('SUCCEEDED');

    const loadsAfterFirst = keyLoads; expect(loadsAfterFirst).toBe(1);
    const c2 = await confirm(body, 'proc-key-0000000001');                          // same key: stored response, no re-run
    expect(c2.headers.get('idempotent-replay')).toBe('true'); expect((await c2.json() as { approved: number }).approved).toBe(1);

    const c3 = await confirm(body, 'proc-key-0000000002');                          // second confirm, new key: nothing is approved twice
    expect(await c3.json()).toMatchObject({ approved: 0, skipped: 0, alreadyHandled: 1 });
    expect(keyLoads).toBe(loadsAfterFirst + 2);                                     // key is read per confirm (replay included), never cached

    const n = (await withScope(pool, b, c => c.query(`SELECT count(*)::int n FROM oge.approvals WHERE manifest_id=$1 AND approved_by='policy-service' AND id <> $2`, [b.manifestId, b.approvalId]))).rows[0].n;
    expect(n).toBe(1);                                                              // exactly one approval row from three requests
    const audits = (await withScope(pool, { tenantId: b.tenantId }, c => c.query(`SELECT detail FROM oge.audit_events WHERE action='release.approve_all'`))).rows;
    expect(audits.filter(a => a.detail.approved === 1)).toHaveLength(1);           // one batch audit row with an approval
    expect((await (await fetch(`${base}/v1/console/approve-all/preview`, { headers: H() })).json() as { count: number }).count).toBe(0);
  });
  it('the same token has no access to anything but the two routes; a scope-less token is 403', async () => {
    const weak = (await mintToken(pool, { tenantId: b.tenantId }, 'approver-proc-weak', ['console:read'], 3600_000)).token;
    expect((await fetch(`${base}/v1/console/approve-all/preview`, { headers: { authorization: `Bearer ${weak}` } })).status).toBe(403);
  });
});
