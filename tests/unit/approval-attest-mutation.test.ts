/** Mutation-killing tests for release approvals + evidence attestations (pure crypto parts + registry lookup via a fake client). */
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { sign, verify, validateClaims, verifyWithApprovers, type ApprovalClaims } from '../../guardian/permissions/approval.js';
import { attest, verifyAttestation, verifyWithRegistry, verifyEvidenceRow, FACT_KINDS, FACT_PURPOSES, type EvidenceFields, type EvidenceRow } from '../../guardian/permissions/evidence-attest.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const kp = crypto.generateKeyPairSync('ed25519'); const kp2 = crypto.generateKeyPairSync('ed25519');
const pem = (k: crypto.KeyObject) => k.export({ type: 'spki', format: 'pem' }).toString();
const claims = (o: Partial<ApprovalClaims> = {}): ApprovalClaims => ({ manifestDigest: 'a'.repeat(64), tenantId: 't', brandId: 'b', accountId: 'a', provider: 'p', platform: 'ig', operation: 'publish', scopeId: 's', permissionEpoch: 1, policyVersion: 1, expiresAt: '2026-06-01T01:00:00.000Z', ...o });
const v = (c: ApprovalClaims) => validateClaims(c, NOW);

describe('validateClaims', () => {
  it('accepts a good claim set', () => expect(v(claims())).toBeNull());
  it('digest must be 64 lower-case hex', () => {
    for (const d of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), ' ' + 'a'.repeat(64), 'a'.repeat(64) + '\n', 'x' + 'a'.repeat(64)]) expect(v(claims({ manifestDigest: d }))).toBe('manifest digest must be sha256 hex');
    expect(v(claims({ manifestDigest: '0123456789abcdef'.repeat(4) }))).toBeNull();
  });
  it.each(['tenantId', 'brandId', 'accountId', 'provider', 'platform', 'operation', 'scopeId'] as const)('missing/empty/non-string %s', k => {
    for (const bad of ['', undefined, null, 5, {}]) expect(v(claims({ [k]: bad } as never))).toBe(`missing ${k}`);
  });
  it('epoch / version must be safe integers >= 1', () => {
    for (const x of [0, -1, 1.5, NaN, Infinity, 2 ** 53, '1', null]) { expect(v(claims({ permissionEpoch: x as never }))).toBe('invalid permission epoch'); expect(v(claims({ policyVersion: x as never }))).toBe('invalid policy version'); }
    expect(v(claims({ permissionEpoch: 1, policyVersion: 2 ** 53 - 1 }))).toBeNull();
  });
  it('expiresAt format is strict ISO UTC', () => {
    for (const x of ['', '2026-06-01', '2026-06-01T01:00:00', '2026-06-01T01:00:00+00:00', '2026-06-01T01:00:00.1Z', '2026-06-01T01:00:00.0000Z', ' 2026-06-01T01:00:00Z', '2026-06-01T01:00:00Z ', '2026-06-01 01:00:00Z', 'x2026-06-01T01:00:00Z', 5, null, undefined, 'Infinity'])
      expect(v(claims({ expiresAt: x as never }))).toBe('expiresAt must be finite ISO UTC');
    expect(v(claims({ expiresAt: '2026-06-01T01:00:00Z' }))).toBeNull();
    expect(v(claims({ expiresAt: '2026-06-01T01:00:00.123Z' }))).toBeNull();
  });
  it('non-string expiresAt is rejected even when its string form would be valid', () => {
    expect(v(claims({ expiresAt: { toString: () => '2026-06-01T01:00:00.000Z' } as never }))).toBe('expiresAt must be finite ISO UTC');
    expect(v(claims({ expiresAt: new Date('2026-06-01T01:00:00.000Z') as never }))).toBe('expiresAt must be finite ISO UTC');
  });
  it('shape-valid but impossible dates are not finite', () => { expect(v(claims({ expiresAt: '2026-13-45T25:61:61Z' }))).toBe('expiresAt not finite'); });
  it('expiry boundary is exclusive: exp <= now is expired', () => {
    expect(v(claims({ expiresAt: NOW.toISOString() }))).toBe('approval expired');
    expect(v(claims({ expiresAt: '2026-05-31T23:59:59.999Z' }))).toBe('approval expired');
    expect(v(claims({ expiresAt: '2026-06-01T00:00:00.001Z' }))).toBeNull();
  });
  it('TTL cap is exactly 7 days (inclusive)', () => {
    expect(v(claims({ expiresAt: '2026-06-08T00:00:00.000Z' }))).toBeNull();
    expect(v(claims({ expiresAt: '2026-06-08T00:00:00.001Z' }))).toBe('approval TTL exceeds maximum');
    expect(v(claims({ expiresAt: '2027-06-08T00:00:00.000Z' }))).toBe('approval TTL exceeds maximum');
  });
  it('check order: digest, fields, epoch, version, format, expiry', () => {
    expect(v(claims({ manifestDigest: 'x', tenantId: '' }))).toBe('manifest digest must be sha256 hex');
    expect(v(claims({ tenantId: '', permissionEpoch: 0 }))).toBe('missing tenantId');
    expect(v(claims({ permissionEpoch: 0, policyVersion: 0 }))).toBe('invalid permission epoch');
    expect(v(claims({ policyVersion: 0, expiresAt: 'x' }))).toBe('invalid policy version');
  });
});

describe('sign / verify', () => {
  it('round trip, 128-hex ed25519 signature, deterministic', () => {
    const s = sign(claims(), kp.privateKey, NOW);
    expect(s).toMatch(/^[0-9a-f]{128}$/); expect(sign(claims(), kp.privateKey, NOW)).toBe(s);
    expect(verify(claims(), s, pem(kp.publicKey), NOW)).toEqual({ ok: true });
  });
  it('signature binds the canonical claims (key order irrelevant, every field matters)', () => {
    const s = sign(claims(), kp.privateKey, NOW);
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(claims()).reverse()))) as ApprovalClaims;
    expect(verify(reordered, s, pem(kp.publicKey), NOW)).toEqual({ ok: true });
    expect(crypto.verify(null, Buffer.from(canonicalJson(claims())), kp.publicKey, Buffer.from(s, 'hex'))).toBe(true);
    for (const o of [{ tenantId: 'x' }, { brandId: 'x' }, { accountId: 'x' }, { provider: 'x' }, { platform: 'x' }, { operation: 'x' }, { scopeId: 'x' }, { permissionEpoch: 2 }, { policyVersion: 2 }, { manifestDigest: 'b'.repeat(64) }, { expiresAt: '2026-06-01T02:00:00.000Z' }])
      expect(verify(claims(o), s, pem(kp.publicKey), NOW)).toEqual({ ok: false, reason: 'signature mismatch' });
  });
  it('a different key never verifies', () => expect(verify(claims(), sign(claims(), kp2.privateKey, NOW), pem(kp.publicKey), NOW)).toEqual({ ok: false, reason: 'signature mismatch' }));
  it('sign refuses invalid claims, non-private, non-ed25519 keys', () => {
    expect(() => sign(claims({ tenantId: '' }), kp.privateKey, NOW)).toThrow('cannot sign: missing tenantId');
    expect(() => sign(claims({ expiresAt: '2026-05-01T00:00:00.000Z' }), kp.privateKey, NOW)).toThrow('cannot sign: approval expired');
    expect(() => sign(claims(), kp.publicKey as never, NOW)).toThrow('Ed25519 private key required');
    expect(() => sign(claims(), crypto.createSecretKey(Buffer.alloc(32)), NOW)).toThrow('Ed25519 private key required');
    expect(() => sign(claims(), crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, NOW)).toThrow('Ed25519 private key required');
    expect(() => sign(claims(), undefined as never, NOW)).toThrow('Ed25519 private key required');
    expect(() => sign(claims(), null as never, NOW)).toThrow('Ed25519 private key required');
    // validation happens before key checking
    expect(() => sign(claims({ brandId: '' }), undefined as never, NOW)).toThrow('cannot sign: missing brandId');
  });
  it('sign defaults `now` to the real clock', () => {
    const live = claims({ expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(() => sign(live, kp.privateKey)).not.toThrow();
    expect(verify(live, sign(live, kp.privateKey), pem(kp.publicKey))).toEqual({ ok: true });
    expect(() => sign(claims({ expiresAt: new Date(Date.now() - 1000).toISOString() }), kp.privateKey)).toThrow('cannot sign: approval expired');
  });
  it('verify: malformed signature / missing key / invalid claims / garbage key, in that order', () => {
    const s = sign(claims(), kp.privateKey, NOW); const P = pem(kp.publicKey);
    for (const bad of [undefined, null, 5, '', 'zz', s.slice(1), s + '0', s.toUpperCase(), ' ' + s, s + '\n', 'x' + s.slice(1)])
      expect(verify(claims(), bad, P, NOW)).toEqual({ ok: false, reason: 'malformed signature' });
    expect(verify(claims(), 'f'.repeat(128), P, NOW)).toEqual({ ok: false, reason: 'signature mismatch' });
    for (const k of [null, undefined, '']) expect(verify(claims(), s, k, NOW)).toEqual({ ok: false, reason: 'no registered approver key' });
    expect(verify(claims({ tenantId: '' }), s, P, NOW)).toEqual({ ok: false, reason: 'missing tenantId' });
    expect(verify(claims({ expiresAt: '2026-05-01T00:00:00.000Z' }), s, P, NOW)).toEqual({ ok: false, reason: 'approval expired' });
    expect(verify(claims(), s, 'not a pem', NOW)).toEqual({ ok: false, reason: 'signature mismatch' });
    expect(verify(claims(), s, pem(crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey), NOW)).toEqual({ ok: false, reason: 'signature mismatch' });
    expect(verify(claims({ manifestDigest: 'bad' }), 'zz', null, NOW)).toEqual({ ok: false, reason: 'malformed signature' });
    expect(verify(claims({ manifestDigest: 'bad' }), s, null, NOW)).toEqual({ ok: false, reason: 'no registered approver key' });
  });
  it('signature must be a string even if its string form is valid hex', () => {
    const s = sign(claims(), kp.privateKey, NOW);
    expect(verify(claims(), { toString: () => s }, pem(kp.publicKey), NOW)).toEqual({ ok: false, reason: 'malformed signature' });
    expect(verify(claims(), [s], pem(kp.publicKey), NOW)).toEqual({ ok: false, reason: 'malformed signature' });
  });
  it('verify defaults `now` to the real clock (expired at real time → reason)', () => {
    const s = sign(claims(), kp.privateKey, NOW);
    expect(verify(claims(), s, pem(kp.publicKey))).toEqual({ ok: false, reason: 'approval expired' });
  });
  it('a signature accepted at issue time is rejected after expiry', () => {
    const c = claims(); const s = sign(c, kp.privateKey, NOW);
    expect(verify(c, s, pem(kp.publicKey), new Date('2026-06-01T00:59:59.999Z'))).toEqual({ ok: true });
    expect(verify(c, s, pem(kp.publicKey), new Date('2026-06-01T01:00:00.000Z'))).toEqual({ ok: false, reason: 'approval expired' });
  });
});

interface Call { sql: string; params: unknown[] }
const fakeClient = (rows: Array<{ public_key_pem: string }>) => { const calls: Call[] = []; return { calls, c: { query: async (sql: string, params: unknown[]) => { calls.push({ sql, params }); return { rows }; } } as never }; };

describe('verifyWithApprovers (registry lookup)', () => {
  it('queries tenant + principal + release_approval, unrevoked only', async () => {
    const f = fakeClient([{ public_key_pem: pem(kp.publicKey) }]); const s = sign(claims(), kp.privateKey, NOW);
    expect(await verifyWithApprovers(f.c, claims(), s, 'alice', NOW)).toEqual({ ok: true });
    expect(f.calls).toHaveLength(1); expect(f.calls[0]!.params).toEqual(['t', 'alice']);
    const sql = f.calls[0]!.sql.replace(/\s+/g, ' ');
    expect(sql).toContain('FROM oge.evidence_signers'); expect(sql).toContain('tenant_id=$1'); expect(sql).toContain('principal=$2'); expect(sql).toContain("purpose='release_approval'"); expect(sql).toContain('revoked_at IS NULL');
  });
  it('no keys → no registered approver key (signature never inspected)', async () => {
    expect(await verifyWithApprovers(fakeClient([]).c, claims(), 'junk', 'alice', NOW)).toEqual({ ok: false, reason: 'no registered approver key' });
  });
  it('tries each key, first valid wins; none valid → last verify failure', async () => {
    const s = sign(claims(), kp2.privateKey, NOW);
    expect(await verifyWithApprovers(fakeClient([{ public_key_pem: pem(kp.publicKey) }, { public_key_pem: pem(kp2.publicKey) }]).c, claims(), s, 'a', NOW)).toEqual({ ok: true });
    expect(await verifyWithApprovers(fakeClient([{ public_key_pem: pem(kp2.publicKey) }, { public_key_pem: pem(kp.publicKey) }]).c, claims(), s, 'a', NOW)).toEqual({ ok: true });
    expect(await verifyWithApprovers(fakeClient([{ public_key_pem: pem(kp.publicKey) }]).c, claims(), s, 'a', NOW)).toEqual({ ok: false, reason: 'signature mismatch' });
    expect(await verifyWithApprovers(fakeClient([{ public_key_pem: pem(kp.publicKey) }]).c, claims({ expiresAt: '2020-01-01T00:00:00.000Z' }), s, 'a', NOW)).toEqual({ ok: false, reason: 'approval expired' });
    expect(await verifyWithApprovers(fakeClient([{ public_key_pem: pem(kp.publicKey) }]).c, claims(), 'zz', 'a', NOW)).toEqual({ ok: false, reason: 'malformed signature' });
  });
  it('default now is the real clock', async () => {
    const live = claims({ expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(await verifyWithApprovers(fakeClient([{ public_key_pem: pem(kp.publicKey) }]).c, live, sign(live, kp.privateKey), 'a')).toEqual({ ok: true });
    expect(await verifyWithApprovers(fakeClient([{ public_key_pem: pem(kp.publicKey) }]).c, claims(), sign(claims(), kp.privateKey, NOW), 'a')).toEqual({ ok: false, reason: 'approval expired' });
  });
});

const F = (o: Partial<EvidenceFields> = {}): EvidenceFields => ({ tenantId: 't', brandId: 'b', kind: 'quality_independent', subjectRef: 'r', verdict: 'PASS', validUntil: '2030-01-01T00:00:00.000Z', verifiedBy: 'rev', ...o });

describe('evidence attestation', () => {
  it('attest/verify round trip; signs the normalised canonical form', () => {
    const a = attest(F(), kp.privateKey); expect(a).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyAttestation(F(), a, pem(kp.publicKey))).toBe(true);
    const expected = canonicalJson({ t: 't', b: 'b', k: 'quality_independent', s: 'r', v: 'PASS', u: '2030-01-01T00:00:00.000Z', by: 'rev' });
    expect(crypto.verify(null, Buffer.from(expected), kp.publicKey, Buffer.from(a, 'hex'))).toBe(true);
  });
  it('validUntil is normalised through Date (equivalent instants verify), but different instants do not', () => {
    const a = attest(F(), kp.privateKey);
    expect(verifyAttestation(F({ validUntil: '2030-01-01T01:00:00.000+01:00' }), a, pem(kp.publicKey))).toBe(true);
    expect(verifyAttestation(F({ validUntil: '2030-01-01T00:00:00Z' }), a, pem(kp.publicKey))).toBe(true);
    expect(verifyAttestation(F({ validUntil: '2030-01-01T00:00:00.001Z' }), a, pem(kp.publicKey))).toBe(false);
  });
  it('every field is bound', () => {
    const a = attest(F(), kp.privateKey);
    for (const o of [{ tenantId: 'x' }, { brandId: 'x' }, { brandId: null }, { kind: 'x' }, { subjectRef: 'x' }, { verdict: 'FAIL' }, { verifiedBy: 'x' }, { validUntil: '2031-01-01T00:00:00.000Z' }])
      expect(verifyAttestation(F(o), a, pem(kp.publicKey))).toBe(false);
    expect(verifyAttestation(F({ brandId: null }), attest(F({ brandId: null }), kp.privateKey), pem(kp.publicKey))).toBe(true);
    // swapping two fields' values must not collide (field names are part of the encoding)
    expect(verifyAttestation(F({ subjectRef: 'PASS', verdict: 'r' }), a, pem(kp.publicKey))).toBe(false);
  });
  it('attest key checks', () => {
    expect(() => attest(F(), kp.publicKey)).toThrow('Ed25519 private key required');
    expect(() => attest(F(), crypto.createSecretKey(Buffer.alloc(32)))).toThrow('Ed25519 private key required');
    expect(() => attest(F(), crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)).toThrow('Ed25519 private key required');
    expect(() => attest(F({ validUntil: 'not a date' }), kp.privateKey)).toThrow(RangeError);   // invalid date fails closed
  });
  it('verifyAttestation fail-closed inputs', () => {
    const a = attest(F(), kp.privateKey); const P = pem(kp.publicKey);
    for (const bad of [undefined, null, '', 'zz', a.slice(1), a + '0', a.toUpperCase(), ' ' + a, a + '\n']) expect(verifyAttestation(F(), bad as never, P)).toBe(false);
    for (const k of [null, undefined, '']) expect(verifyAttestation(F(), a, k)).toBe(false);
    expect(verifyAttestation(F(), a, 'garbage')).toBe(false);
    expect(verifyAttestation(F(), a, pem(kp2.publicKey))).toBe(false);
    expect(verifyAttestation(F({ validUntil: 'not a date' }), a, P)).toBe(false);
    expect(verifyAttestation(F(), 'f'.repeat(128), P)).toBe(false);
  });
});

describe('verifyWithRegistry / verifyEvidenceRow', () => {
  it('falsy attestation short-circuits before any query', async () => {
    const f = fakeClient([{ public_key_pem: pem(kp.publicKey) }]);
    for (const a of [null, undefined, '']) expect(await verifyWithRegistry(f.c, F(), a)).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
  it('queries tenant/principal/purposes (default [evidence]) and accepts when ANY key verifies', async () => {
    const a = attest(F(), kp2.privateKey);
    const f = fakeClient([{ public_key_pem: pem(kp.publicKey) }, { public_key_pem: pem(kp2.publicKey) }]);
    expect(await verifyWithRegistry(f.c, F(), a)).toBe(true);
    expect(f.calls[0]!.params).toEqual(['t', 'rev', ['evidence']]);
    const sql = f.calls[0]!.sql.replace(/\s+/g, ' ');
    expect(sql).toContain('tenant_id=$1'); expect(sql).toContain('principal=$2'); expect(sql).toContain('purpose = ANY($3::text[])'); expect(sql).toContain('revoked_at IS NULL');
    expect(await verifyWithRegistry(fakeClient([{ public_key_pem: pem(kp.publicKey) }]).c, F(), a)).toBe(false);
    expect(await verifyWithRegistry(fakeClient([]).c, F(), a)).toBe(false);
    const g = fakeClient([{ public_key_pem: pem(kp2.publicKey) }]); expect(await verifyWithRegistry(g.c, F(), a, ['guardian_fact', 'evidence'])).toBe(true);
    expect(g.calls[0]!.params).toEqual(['t', 'rev', ['guardian_fact', 'evidence']]);
  });
  it('FACT constants', () => { expect([...FACT_KINDS].sort()).toEqual(['owner', 'policy']); expect([...FACT_PURPOSES]).toEqual(['guardian_fact', 'evidence']); expect(FACT_KINDS.has('quality_independent')).toBe(false); });
  const row = (o: Partial<EvidenceRow> = {}): EvidenceRow => ({ tenant_id: 't', brand_id: 'b', kind: 'owner', subject_ref: 'r', verdict: 'PASS', valid_until: new Date('2030-01-01T00:00:00.000Z'), verified_by: 'rev', attestation: null, ...o });
  it('owner/policy rows use fact purposes; other kinds only "evidence"; fields map correctly', async () => {
    for (const kind of ['owner', 'policy']) {
      const f = fakeClient([{ public_key_pem: pem(kp.publicKey) }]); const a = attest(F({ kind }), kp.privateKey);
      expect(await verifyEvidenceRow(f.c, row({ kind, attestation: a }))).toBe(true); expect(f.calls[0]!.params).toEqual(['t', 'rev', ['guardian_fact', 'evidence']]);
    }
    const g = fakeClient([{ public_key_pem: pem(kp.publicKey) }]); const a = attest(F({ kind: 'quality_independent' }), kp.privateKey);
    expect(await verifyEvidenceRow(g.c, row({ kind: 'quality_independent', attestation: a }))).toBe(true); expect(g.calls[0]!.params).toEqual(['t', 'rev', ['evidence']]);
    const h = fakeClient([{ public_key_pem: pem(kp.publicKey) }]);
    expect(await verifyEvidenceRow(h.c, row({ brand_id: null, attestation: attest(F({ kind: 'owner', brandId: null }), kp.privateKey) }))).toBe(true);
    expect(await verifyEvidenceRow(h.c, row({ attestation: attest(F({ kind: 'owner', verdict: 'FAIL' }), kp.privateKey) }))).toBe(false);
    expect(await verifyEvidenceRow(h.c, row({ attestation: null }))).toBe(false);
    expect(await verifyEvidenceRow(h.c, row({ brand_id: undefined as never, attestation: attest(F({ kind: 'owner', brandId: null }), kp.privateKey) }))).toBe(true);
  });
});
