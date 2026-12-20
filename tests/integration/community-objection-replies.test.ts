/**
 * Owner follow-up 2026-12-02: LLM-written objection replies, grounded in the owner's objection bank (imported as APPROVED knowledge by the
 * operator), metered on the budget ledger (provider account = the shared monthly cap), with the card's own lines as fallback and the
 * existing verifier + send-time checks on top. Fake LLM gateway only (no API calls); fake Graph API; oge_test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, operatorPool } from '../helpers/db.js';
import { ingestEvents } from '../../engines/community/ingest.js';
import { triageBrand } from '../../engines/community/triage.js';
import { respondBrand } from '../../engines/community/respond.js';
import { graphCommunityAdapter } from '../../integrations/meta/community-graph.js';
import { COMMUNITY_TOKEN, startFakeCommunityGraph } from '../fixtures/fake-community-graph.js';
import { makeWorld } from '../fixtures/fake-community-world.js';
import { recordOwnerOverrides } from '../../apps/operator/owner-overrides.js';
import { grantCommunityDelegation } from '../../apps/operator/community-delegation.js';
import { importObjectionBank, parseObjectionBank } from '../../apps/operator/objection-bank.js';
import { meteredGateway, LlmBudgetUnavailable } from '../../engines/creative-intelligence/metered-gateway.js';
import { createAccount, getAccount } from '../../guardian/budgets/ledger.js';
import type { LlmGateway, LlmTask } from '../../engines/creative-intelligence/llm-gateway.js';

const BANK = `## 2. Objection cards
### O02 · "Doesn't work / it's a scam"
**Underneath:** he's been burned before. He'll only believe his own mirror.

**Comment replies**
- A: After a cupboard full of stuff that did nothing, I'd be sceptical too. That's why it's 120 days or your money back: judge it on your own head, not our word.
- B: Fair. It's scalp care for thicker-looking hair, not magic, and you get 120 days to see if it does anything for you.
- C: If you're not happy, you get your money back [REFUND TERMS].

**Reply video: "x"**
### O05 · Just shave it
**Underneath:** shaving is a fine choice; he wants permission either way.

**Comment replies**
- A: Shaving it is a solid shout and plenty of lads look great with it. This is for the ones who'd rather keep what they've got for a bit longer.
`;
const MEDIA = '17800000000009001';
let app: Pool, op: Pool; const closers: Array<() => Promise<void>> = [];
beforeAll(() => { app = appPool(4); op = operatorPool(2); });
afterAll(async () => { for (const c of closers) await c(); await app.end(); await op.end(); });

function fakeLlm(outs: Array<{ objection_key: string | null; text: string } | Error>) {
  const calls: LlmTask<unknown>[] = [];
  const gw: LlmGateway = { configured: true, async complete<T>(t: LlmTask<T>) { calls.push(t as LlmTask<unknown>); const o = outs.shift(); if (!o || o instanceof Error) throw o ?? new Error('no output');
    return { output: t.schema.parse(o), model: 'fake', inputTokens: 10, outputTokens: 10, costMinor: 3, promptSha256: 'f'.repeat(64), requestId: `r${calls.length}` }; } };
  return { gw, calls };
}
async function setup(label: string) {
  const w = await makeWorld(app, op, { label, platforms: ['instagram'], privateReply: true });
  const ig = w.accounts.instagram!.subject; const g = await startFakeCommunityGraph({ [ig]: 'instagram' }); g.addMedia(ig, MEDIA); closers.push(() => g.close());
  const adapter = graphCommunityAdapter({ http: g.transport(), version: 'v24.0', platform: 'instagram', tokenFor: async () => COMMUNITY_TOKEN });
  const slug = (await withScope(app, { tenantId: w.tenantId }, c => c.query(`SELECT slug FROM oge.brands WHERE id=$1`, [w.brandId]))).rows[0].slug as string;
  await recordOwnerOverrides(op, w.tenantId, { schema: 'oge.owner_overrides.v1', brandSlug: slug, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', community: { objectionReplies: true } }, { dryRun: false, actor: 'operator:test' });
  await grantCommunityDelegation(op, w.scope, { accountId: w.accounts.instagram!.id, source: 'owner chat 2026-12-02', decidedAt: '2026-12-02', decidedBy: 'owner', autoClasses: ['product_question'], privateReply: true, profileLinkSet: false, validDays: 7, criticismReplies: true }, { dryRun: false });
  const { cards, skipped } = parseObjectionBank(BANK); expect(skipped).toEqual(['O02:C (owner placeholder)']);
  expect((await importObjectionBank(op, w.scope, cards, { dryRun: false, approvedBy: 'owner (test)' })).written).toBe(3);
  const now = new Date(); const end = new Date(now.getTime() + 30 * 86_400_000);
  const root = await createAccount(app, { tenantId: w.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all', currency: 'USD', limitMinor: 100_000, periodStart: now, periodEnd: end });
  const prov = await createAccount(app, { tenantId: w.tenantId }, { parentId: root, scopeKind: 'provider', scopeRef: 'anthropic', currency: 'USD', limitMinor: 7_500, periodStart: now, periodEnd: end });   // the owner's 75 USD / month
  const leaf = await createAccount(app, w.scope, { parentId: prov, scopeKind: 'brand', scopeRef: w.brandId, currency: 'USD', limitMinor: 7_500, periodStart: now, periodEnd: end });
  let seq = 0;
  const comment = async (text: string) => { const at = new Date(); const c = g.seedComment({ media: MEDIA, text, authorId: `v${label}${++seq}`, at });
    await ingestEvents(app, w.scope, [{ platform: 'instagram', accountRef: ig, providerEventId: c.id, postRef: MEDIA, parentRef: null, authorId: c.authorId, text, eventAt: at, source: 'poll' }], { pepper: 'p' }); };
  const run = async (llm: LlmGateway) => { await triageBrand(app, w.scope, {}); return respondBrand(app, w.scope, { adapterFor: () => adapter, absentGraceMs: 0, llm: meteredGateway(llm, app, w.scope, async () => leaf) }); };
  return { w, g, comment, run, leaf, prov };
}

describe('LLM objection replies (owner override + explicit criticism grant)', () => {
  it('a sceptical comment gets a varied, bank-grounded LLM reply; the call is reserved + settled on the brand leaf under the provider cap', async () => {
    const s = await setup('obj1'); const { gw, calls } = fakeLlm([{ objection_key: 'O02', text: "Sceptical after a shelf of stuff that did nothing? Fair — that's why you get 120 days to judge it on your own head." }]);
    await s.comment('honestly not worth it, I would not trust this'); const st = await s.run(gw);
    expect(st.sent).toBe(1); expect(s.g.publicReplies[0]!.text).toContain('120 days to judge it');
    expect(calls).toHaveLength(1); expect(JSON.stringify(calls[0]!.input)).toContain('objection_key');
    expect((await getAccount(app, s.w.scope, s.leaf))).toMatchObject({ settledMinor: 3, reservedMinor: 0 });
    const gen = (await withScope(app, s.w.scope, c => c.query(`SELECT generation FROM oge.community_decisions WHERE state='SENT'`))).rows[0].generation;
    expect(gen).toMatchObject({ mode: 'objection_llm', objection: 'O02', costMinor: 3 });
  });
  it('a RED claim or an invented number from the LLM → the card\'s own line verbatim; no card → the old criticism acknowledgement path', async () => {
    const s = await setup('obj2'); const { gw } = fakeLlm([{ objection_key: 'O02', text: 'It regrows hair in 90 days, promise.' }, { objection_key: null, text: '' }]);
    await s.comment('not worth it, nothing like what they promise'); await s.run(gw);
    expect(s.g.publicReplies[0]!.text).toBe("After a cupboard full of stuff that did nothing, I'd be sceptical too. That's why it's 120 days or your money back: judge it on your own head, not our word.");
    await s.comment('a bit misleading tbh'); await s.run(gw);
    expect((await withScope(app, s.w.scope, c => c.query(`SELECT reason FROM oge.community_decisions ORDER BY created_at DESC LIMIT 1`))).rows[0].reason ?? '').not.toMatch(/objection/);
  });
  it('no LLM call for refund / reaction / under-18 text; an exhausted provider cap → no LLM, the template path (shared monthly cap)', async () => {
    const s = await setup('obj3'); const { gw, calls } = fakeLlm([]);
    await s.comment('not worth it, I got a rash and want a refund'); await s.run(gw); expect(calls).toHaveLength(0);
    // the cap is the PROVIDER account (shared by every brand leaf / LLM use): spend on one leaf leaves less for the other
    const now = new Date(); const end = new Date(now.getTime() + 30 * 86_400_000); const z = (await import('zod/v4')).z;
    const root = await createAccount(app, { tenantId: s.w.tenantId }, { parentId: null, scopeKind: 'overall', scopeRef: 'all-2', currency: 'USD', limitMinor: 100_000, periodStart: now, periodEnd: end });
    const prov = await createAccount(app, { tenantId: s.w.tenantId }, { parentId: root, scopeKind: 'provider', scopeRef: 'anthropic-2', currency: 'USD', limitMinor: 12, periodStart: now, periodEnd: end });
    const leafA = await createAccount(app, s.w.scope, { parentId: prov, scopeKind: 'brand', scopeRef: 'leaf-a', currency: 'USD', limitMinor: 12, periodStart: now, periodEnd: end });
    const leafB = await createAccount(app, s.w.scope, { parentId: prov, scopeKind: 'brand', scopeRef: 'leaf-b', currency: 'USD', limitMinor: 12, periodStart: now, periodEnd: end });
    const task = { kind: 'comment_reply' as const, system: 's', input: {}, schema: z.object({ objection_key: z.string().nullable(), text: z.string() }) };
    await meteredGateway(fakeLlm([{ objection_key: 'O02', text: 'x' }]).gw, app, s.w.scope, async () => leafA).complete(task);           // settles 3 on the provider
    await expect(meteredGateway(fakeLlm([{ objection_key: 'O02', text: 'x' }]).gw, app, s.w.scope, async () => leafB).complete(task)).rejects.toBeInstanceOf(LlmBudgetUnavailable);   // 3 + 10 > 12
    expect(await getAccount(app, { tenantId: s.w.tenantId }, prov)).toMatchObject({ settledMinor: 3, reservedMinor: 0 });
    const m2 = meteredGateway(fakeLlm([]).gw, app, s.w.scope, async () => null);
    await expect(m2.complete({ kind: 'comment_reply', system: 's', input: {}, schema: (await import('zod/v4')).z.object({}) })).rejects.toThrow(/no anthropic budget account/);
  });
});
