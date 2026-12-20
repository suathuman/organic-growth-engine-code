/** O7 follow-up: release slot allocation per account inside the release transaction (advisory lock): concurrent releases never share a slot,
 *  every pair is >= 3.5 h apart, and a new revision of the same logical effect keeps its slot. oge_test only. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool } from '../helpers/db.js';
import { allocateOwnerSlot } from '../../apps/worker/production-handlers.js';
import { canonicalize, sha256 } from '../../engines/publishing-engine/manifest.js';
import { buildPublication } from '../fixtures/fake-instagram-publication.js';

let pool: Pool; let casRoot = '';
beforeAll(async () => { pool = appPool(6); casRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-slots-')); });
afterAll(async () => { await pool.end(); fs.rmSync(casRoot, { recursive: true, force: true }); });
const SLOTS = ['08:30', '12:00', '15:30', '19:00'];

describe('owner posting slots at release', () => {
  it('six concurrent releases on one account: distinct slots, all >= 210 min apart (incl. the existing release); a re-release keeps its slot', async () => {
    const b = await buildPublication(pool, casRoot, { platform: 'instagram', provider: 'meta_graph', subject: `1784140${crypto.randomInt(1e8, 1e9)}` });
    const now = new Date();
    const release = (k: string) => withScope(pool, b, async c => {
      const pick = await allocateOwnerSlot(c, { brandId: b.brandId, accountId: b.manifest.accountId, logicalEffectKey: k, now, tz: 'Europe/London', slots: SLOTS, minGapMinutes: 210 });
      const m = { ...b.manifest, logicalEffectKey: k, dueAtUtc: pick!.dueAtUtc }; const { canonical, digest } = canonicalize(m);
      await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5)`, [b.tenantId, b.brandId, k, canonical, digest]);
      return pick!;
    });
    const keys = Array.from({ length: 6 }, () => sha256(`slot-${crypto.randomUUID()}`));
    const picks = await Promise.all(keys.map(release));
    const ts = [Date.parse(b.manifest.dueAtUtc), ...picks.map(p => Date.parse(p.dueAtUtc))].sort((x, y) => x - y);
    for (let k = 1; k < ts.length; k++) expect(ts[k]! - ts[k - 1]!).toBeGreaterThanOrEqual(210 * 60_000);
    const again = await withScope(pool, b, c => allocateOwnerSlot(c, { brandId: b.brandId, accountId: b.manifest.accountId, logicalEffectKey: keys[0]!, now, tz: 'Europe/London', slots: SLOTS, minGapMinutes: 210 }));
    expect(again).toEqual({ dueAtUtc: new Date(Date.parse(picks[0]!.dueAtUtc)).toISOString(), reason: 'kept_slot_of_previous_revision' });
  });
});
