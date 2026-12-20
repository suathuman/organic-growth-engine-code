/**
 * Assisted, resumable onboarding (pre-live §3) on real PG + a real dedicated Chrome profile against a local fake signup site.
 * Oracles: steps persist and resume after a crash without redoing finished work; human steps can only be confirmed by the
 * operator session and are verified by readback; a wrong readback sends the step back to the human; brand profiles are isolated;
 * the personal Chrome profile is refused; an interrupted browser signup continues from the persisted session.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand, operatorPool } from '../helpers/db.js';
import { advanceOnboarding, confirmAssistedStep, startOnboarding, type OnboardingDeps } from '../../engines/account-lifecycle/onboarding.js';
import { assertSafe, openWorkspace, provisionWorkspace } from '../../infrastructure/browser/workspace.js';
import { withGuardian } from '../helpers/signers.js';
import { startFakeSignup } from '../fixtures/fake-signup-site.js';

const op = operatorPool(2);   // the human operator's DB role (0025)
let pool: Pool; let S: { tenantId: string; brandId: string };
const ROOT = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-profiles-'));
beforeAll(async () => { pool = appPool(4); S = await freshBrand(pool, 'onb'); });
afterAll(async () => { await pool.end(); await op.end(); });

function fakeDeps(over: Partial<OnboardingDeps> = {}) {
  const calls: string[] = []; const remote = { channel: null as null | { subjectId: string }, profile: {} as Record<string, unknown> };
  const base: Omit<OnboardingDeps, 'guardian'> = {
    validateBrandAssets: async () => { calls.push('assets'); return { ok: true, problems: [], assets: { description: 'Reactive streetwear', keywords: 'streetwear', country: 'US', avatar: 'sha:aa', banner: 'sha:bb' } }; },
    marketConfig: async () => { calls.push('market'); return { locale: 'en-US', timezone: 'America/New_York', country: 'US' }; },
    provisionWorkspace: async (sc, pl, m) => { calls.push('workspace'); return { profileDir: provisionWorkspace({ tenantId: sc.tenantId, brandId: sc.brandId!, platform: pl, ...m }, ROOT).profileDir }; },
    readbackAccount: async () => { calls.push('readback'); return remote.channel; },
    applyProfile: async (_s, _p, _id, f) => { calls.push('applyProfile'); Object.assign(remote.profile, f); return remote.profile; },
    readProfile: async () => remote.profile,
    health: async () => ({ ok: true, problems: [] }),
    ...over,
  };
  const deps: OnboardingDeps = withGuardian(base);   // ownership_readback / health_check are completed by the Guardian signer (own DB role)
  return { deps, calls, remote };
}
const B = () => ({ tenantId: S.tenantId, brandId: S.brandId });

describe('assisted resumable onboarding', () => {
  it('YouTube plan: auto steps run, human steps wait, operator confirms, readback verifies, profile applied + verified, completes', async () => {
    const f = fakeDeps(); const run = await startOnboarding(pool, B(), 'youtube');
    expect(await startOnboarding(pool, B(), 'youtube')).toBe(run);                          // idempotent: one live run
    let r = await advanceOnboarding(pool, B(), run, f.deps);
    expect(r).toMatchObject({ status: 'wait_user', step: 'account_created' }); expect(r.instruction).toContain(path.join(S.tenantId, S.brandId, 'youtube'));
    expect(r.executed).toEqual(['brand_assets', 'market_config', 'browser_workspace', 'account_created']);
    // a production (brand-scoped) process cannot confirm a human step — DB-enforced
    await expect(withScope(pool, B(), c => c.query(`UPDATE oge.onboarding_steps SET operator_input='{}' WHERE run_id=$1 AND key='account_created'`, [run]))).rejects.toThrow(/operator/);
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run, 'account_created', 'operator', { channelHandle: '@brand' });
    r = await advanceOnboarding(pool, B(), run, f.deps); expect(r).toMatchObject({ status: 'wait_user', step: 'oauth_consent' });
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run, 'oauth_consent', 'operator');
    // provider does not show the channel yet → retry later (not done, not failed)
    r = await advanceOnboarding(pool, B(), run, f.deps); expect(r).toMatchObject({ status: 'running', step: 'ownership_readback' });
    f.remote.channel = { subjectId: 'UC123' };
    const later = () => new Date(Date.now() + 120_000);
    r = await advanceOnboarding(pool, B(), run, f.deps, { now: later });
    expect(r).toMatchObject({ status: 'wait_user', step: 'profile_ui' });                     // avatar/banner are UI steps
    expect(f.remote.profile).toMatchObject({ description: 'Reactive streetwear', country: 'US' });
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run, 'profile_ui', 'operator');
    r = await advanceOnboarding(pool, B(), run, f.deps, { now: later });
    expect(r).toMatchObject({ status: 'wait_user', step: 'profile_ui' }); expect(r.instruction).toMatch(/differs for: avatar, banner/);   // human said done, readback disagrees
    f.remote.profile.avatar = 'sha:aa'; f.remote.profile.banner = 'sha:bb';
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run, 'profile_ui', 'operator');
    r = await advanceOnboarding(pool, B(), run, f.deps, { now: later });
    expect(r.status).toBe('completed');
    expect(f.calls.filter(c => c === 'assets')).toHaveLength(1);                             // finished steps never re-run
    // the readback registered the observed channel for THIS brand and linked it to the run
    const acct = (await withScope(pool, B(), c => c.query(`SELECT a.platform, a.provider_subject_id, a.status, (r.account_id = a.id) AS linked FROM oge.account_registry a JOIN oge.onboarding_runs r ON r.id=$1`, [run]))).rows;
    expect(acct).toEqual([{ platform: 'youtube', provider_subject_id: 'UC123', status: 'OWNERSHIP_READBACK', linked: true }]);
    // the same provider channel can never be onboarded for a second brand
    const s3 = await freshBrand(pool, 'onb-dup'); const sc3 = { tenantId: S.tenantId, brandId: (await withScope(pool, { tenantId: S.tenantId }, c => c.query(`INSERT INTO oge.brands(tenant_id, slug, name, default_currency, timezone) VALUES ($1,'dup-brand','Dup','USD','America/New_York') RETURNING id`, [S.tenantId]))).rows[0].id as string };
    void s3;
    const run3 = await startOnboarding(pool, sc3, 'youtube');
    await advanceOnboarding(pool, sc3, run3, f.deps);
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run3, 'account_created', 'operator'); await advanceOnboarding(pool, sc3, run3, f.deps);
    await confirmAssistedStep(op, { tenantId: S.tenantId }, run3, 'oauth_consent', 'operator');
    expect(await advanceOnboarding(pool, sc3, run3, f.deps)).toMatchObject({ status: 'failed', step: 'ownership_readback', error: expect.stringContaining('already registered to another brand') });
  });

  it('crash in the middle of a step: a stale running step is retried, finished steps are not repeated', async () => {
    const s2 = await freshBrand(pool, 'onb-crash'); const sc = { tenantId: s2.tenantId, brandId: s2.brandId };
    let crash = true; const f = fakeDeps({ marketConfig: async () => { if (crash) { crash = false; throw Object.assign(new Error('SIGKILL'), { kill: true }); } return { locale: 'de-DE', timezone: 'Europe/Berlin', country: 'DE' }; } });
    const run = await startOnboarding(pool, sc, 'instagram');
    // simulate the process dying while market_config is running: mark it running and never finish
    await advanceOnboarding(pool, sc, run, { ...f.deps, marketConfig: () => new Promise(() => undefined) as never }, { maxSteps: 1 });   // brand_assets done
    void advanceOnboarding(pool, sc, run, { ...f.deps, marketConfig: () => new Promise(() => undefined) as never }, { maxSteps: 1 });     // hangs forever = crashed worker
    await new Promise(r => setTimeout(r, 300));
    expect((await advanceOnboarding(pool, sc, run, f.deps)).status).toBe('running');            // fresh lease: another worker must not take it
    const r = await advanceOnboarding(pool, sc, run, f.deps, { now: () => new Date(Date.now() + 3_600_000) });   // lease stale → retried
    expect(r).toMatchObject({ status: 'running', step: 'market_config' });                     // the injected first-call error → retry
    const r2 = await advanceOnboarding(pool, sc, run, f.deps, { now: () => new Date(Date.now() + 7_200_000) });
    expect(r2).toMatchObject({ status: 'wait_user', step: 'account_created' });
    expect(f.calls.filter(c => c === 'assets')).toHaveLength(1);
    const st = (await withScope(pool, sc, c => c.query(`SELECT key, status, attempts FROM oge.onboarding_steps WHERE run_id=$1 ORDER BY ordinal`, [run]))).rows.slice(0, 3);
    expect(st).toEqual([{ key: 'brand_assets', status: 'done', attempts: 1 }, { key: 'market_config', status: 'done', attempts: 3 }, { key: 'browser_workspace', status: 'done', attempts: 1 }]);
  });

  it('brand isolation: another brand cannot see or advance this run; invalid assets fail the run visibly', async () => {
    const other = await freshBrand(pool, 'onb-other');
    const run = await startOnboarding(pool, B(), 'tiktok');
    await expect(advanceOnboarding(pool, { tenantId: other.tenantId, brandId: other.brandId }, run, fakeDeps().deps)).rejects.toThrow(/not visible/);
    const bad = fakeDeps({ validateBrandAssets: async () => ({ ok: false, problems: ['avatar must be square ≥ 320 px'], assets: {} }) });
    expect(await advanceOnboarding(pool, B(), run, bad.deps)).toMatchObject({ status: 'failed', step: 'brand_assets', error: expect.stringContaining('square') });
  });
});

describe('dedicated Chrome workspaces (real Chrome, local fake signup site)', () => {
  it('refuses personal profiles; isolates brands; an interrupted signup resumes from the persisted session; single-session lock', async () => {
    const site = await startFakeSignup();
    const brandA = provisionWorkspace({ tenantId: S.tenantId, brandId: S.brandId, platform: 'test', locale: 'en-US', timezone: 'America/New_York', country: 'US' }, ROOT);
    const brandB = provisionWorkspace({ tenantId: S.tenantId, brandId: randomUUID(), platform: 'test', locale: 'de-DE', timezone: 'Europe/Berlin', country: 'DE' }, ROOT);
    expect((fs.statSync(brandA.profileDir).mode & 0o777).toString(8)).toBe('700');
    try {
      // session 1: sign up, reach the verification (human) step, then the browser "crashes"
      let s = await openWorkspace(brandA);
      await expect(openWorkspace(brandA)).rejects.toThrow(/already open|busy/);                 // single session per identity
      let p = await s.context.newPage(); await p.goto(`${site.url}/`);
      await p.fill('input[name=email]', 'brand-a@example.test'); await p.click('button');
      expect(await p.textContent('#state')).toBe('verify');
      expect(await p.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('America/New_York');   // market config applied
      const pid = (s.context.browser() as unknown as { process?: () => { pid?: number } } | null)?.process?.()?.pid;
      if (pid) process.kill(pid, 'SIGKILL'); await s.close().catch(() => undefined);
      // session 2: same profile → continues AT the verification step (no new signup)
      s = await openWorkspace(brandA); p = await s.context.newPage(); await p.goto(`${site.url}/`);
      expect(await p.textContent('#state')).toBe('verify');
      await p.fill('input[name=code]', site.codeFor('brand-a@example.test')); await p.click('button');  // the human types the code
      expect(await p.textContent('#state')).toBe('profile');
      await s.close();
      // brand B's profile shares nothing with brand A
      const sb = await openWorkspace(brandB); const pb = await sb.context.newPage(); await pb.goto(`${site.url}/`);
      expect(await pb.textContent('#state')).toBe('signup');
      expect(await pb.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('Europe/Berlin');
      await sb.close();
      expect(site.accounts.size).toBe(1);                                                        // exactly one account, never duplicated
    } finally { await site.close(); }
  }, 120_000);
  it('a workspace directory replaced by a symlink to somewhere else is refused at open (re-audit H7)', async () => {
    const ws = provisionWorkspace({ tenantId: S.tenantId, brandId: randomUUID(), platform: 'test', locale: 'en-US', timezone: 'America/New_York', country: 'US' }, ROOT);
    const elsewhere = fs.mkdtempSync(path.join(process.env.OGE_TMP ?? os.tmpdir(), 'oge-elsewhere-'));
    fs.copyFileSync(path.join(ws.profileDir, 'oge-workspace.json'), path.join(elsewhere, 'oge-workspace.json'));
    fs.renameSync(ws.profileDir, ws.profileDir + '.orig'); fs.symlinkSync(elsewhere, ws.profileDir);   // tamper: profile dir now points outside the root
    await expect(openWorkspace(ws)).rejects.toThrow(/outside the OGE profiles root/);
  });
  it('refuses the personal Chrome profile, paths outside the OGE root, and invalid identities', () => {
    expect(() => assertSafe(path.join(os.homedir(), 'Library/Application Support/Google/Chrome/Default'))).toThrow(/personal Chrome profile/);
    expect(() => assertSafe(path.join(os.homedir(), 'Desktop/x'))).toThrow(/outside the OGE profiles root/);
    expect(() => provisionWorkspace({ tenantId: S.tenantId, brandId: S.brandId, platform: 'x!', locale: 'en-US', timezone: 'America/New_York', country: 'US' })).toThrow(/invalid workspace identity/);
    expect(() => provisionWorkspace({ tenantId: S.tenantId, brandId: S.brandId, platform: 'test', locale: 'english', timezone: 'America/New_York', country: 'US' }, ROOT)).toThrow(/invalid market/);
  });
});
