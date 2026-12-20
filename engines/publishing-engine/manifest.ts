/** Publication manifest (spec §12.1): strict schema, canonical serialization, digest binds every field. */
import crypto from 'node:crypto';
import { canonicalJson, parseStrict } from '../../libraries/canonical/canonical-json.js';

import { isPlatform, type Platform } from './platforms.js';
export type { Platform };
export type Visibility = 'public' | 'private' | 'unlisted';
export interface Disclosures { own_brand: boolean; paid_partnership: boolean; synthetic: boolean }
export interface Manifest {
  schema: 'oge.publication.v1';
  logicalEffectKey: string;          // stable, independent of retry/route/revision
  tenantId: string; brandId: string;
  marketId: string;
  platform: Platform; provider: string; operation: 'publish_short_video';
  capabilityId: string; capabilityRevision: number;
  accountId: string; accountExternalId: string;
  assetSha256: string;
  caption: string; captionSha256: string;
  productId: string; productRevision: number;
  qaEvidenceIds: string[]; rightsEvidenceIds: string[];
  disclosures: Disclosures;
  visibility: Visibility;
  dueAtUtc: string; timezone: string;
  permissionEpoch: number; policyVersion: number;
  revision: number;
}

const KEYS = ['schema', 'logicalEffectKey', 'tenantId', 'brandId', 'marketId', 'platform', 'provider', 'operation', 'capabilityId', 'capabilityRevision',
  'accountId', 'accountExternalId', 'assetSha256', 'caption', 'captionSha256', 'productId', 'productRevision', 'qaEvidenceIds', 'rightsEvidenceIds',
  'disclosures', 'visibility', 'dueAtUtc', 'timezone', 'permissionEpoch', 'policyVersion', 'revision'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

export const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');

/** Returns a list of schema violations (empty = valid). Exact types: no truthy strings, no extra keys. */
export function validateManifest(m: unknown): string[] {
  const e: string[] = [];
  if (typeof m !== 'object' || m === null || Array.isArray(m)) return ['manifest must be an object'];
  const o = m as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  const want = [...KEYS].sort();
  if (keys.join() !== want.join()) e.push(`keys mismatch: extra=[${keys.filter(k => !want.includes(k as never))}] missing=[${want.filter(k => !keys.includes(k))}]`);
  const str = (k: string, re?: RegExp) => { if (typeof o[k] !== 'string' || !(o[k] as string).length || (re && !re.test(o[k] as string))) e.push(`invalid ${k}`); };
  const int = (k: string) => { if (typeof o[k] !== 'number' || !Number.isSafeInteger(o[k]) || (o[k] as number) < 1) e.push(`invalid ${k}`); };
  if (o.schema !== 'oge.publication.v1') e.push('invalid schema');
  str('logicalEffectKey', HEX64);
  for (const k of ['tenantId', 'brandId', 'capabilityId', 'accountId', 'productId']) str(k, UUID);
  str('marketId', /^[A-Z]{2}$/);
  if (!isPlatform(o.platform)) e.push('invalid platform');
  str('provider', /^[a-z0-9_-]{2,32}$/);
  if (o.operation !== 'publish_short_video') e.push('invalid operation');
  str('accountExternalId'); str('assetSha256', HEX64); str('captionSha256', HEX64);
  if (typeof o.caption !== 'string') e.push('invalid caption');
  else if (o.captionSha256 !== sha256(o.caption)) e.push('captionSha256 does not match caption');
  for (const k of ['capabilityRevision', 'productRevision', 'permissionEpoch', 'policyVersion', 'revision']) int(k);
  for (const k of ['qaEvidenceIds', 'rightsEvidenceIds']) {
    const v = o[k];
    if (!Array.isArray(v) || v.length === 0 || !v.every(x => typeof x === 'string' && UUID.test(x)) || new Set(v).size !== v.length) e.push(`invalid ${k}`);
  }
  const d = o.disclosures as Record<string, unknown> | undefined;
  if (typeof d !== 'object' || d === null || Object.keys(d).sort().join() !== 'own_brand,paid_partnership,synthetic' || !Object.values(d).every(v => typeof v === 'boolean'))
    e.push('disclosures must have exactly own_brand, paid_partnership, synthetic as booleans');
  if (!['public', 'private', 'unlisted'].includes(o.visibility as string)) e.push('invalid visibility');
  str('dueAtUtc', ISO_Z); if (typeof o.dueAtUtc === 'string' && !Number.isFinite(Date.parse(o.dueAtUtc))) e.push('invalid dueAtUtc');
  str('timezone', /^[A-Za-z_]+\/[A-Za-z_]+(\/[A-Za-z_]+)?$/);
  return e;
}

export function canonicalize(m: Manifest): { canonical: string; digest: string } {
  const errs = validateManifest(m); if (errs.length) throw new Error(`invalid manifest: ${errs.join('; ')}`);
  const canonical = canonicalJson(m);
  return { canonical, digest: sha256(canonical) };
}

/** Parses stored canonical text strictly (duplicate keys rejected) and verifies it is byte-identical to re-canonicalization. */
export function parseCanonical(text: string): { manifest: Manifest; digest: string } {
  const parsed = parseStrict(text);
  const errs = validateManifest(parsed); if (errs.length) throw new Error(`invalid manifest: ${errs.join('; ')}`);
  const re = canonicalJson(parsed);
  if (re !== text) throw new Error('stored manifest is not canonical');
  return { manifest: parsed as Manifest, digest: sha256(text) };
}
