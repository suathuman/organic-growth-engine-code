/**
 * Instagram error classification — SUBCODE FIRST (contract §1.5 table, docs/research/provider-contracts-2026-11-28.md).
 * The shared `classifyGraphError` keys on `code` only and misreads several Instagram rows (e.g. code 9 / subcode 2207042 "daily
 * limit" would become `invalid`; code 4 / 2207051 "activity restricted" would become `rate_limit`), so the §1.5 subcodes are
 * mapped here first and everything else falls back to the shared classifier. Unknown stays NON-retryable: after an effectful call
 * an unclassified failure is ambiguous upstream.
 */
import { classifyGraphError, type ErrorClass, type GraphError, type GraphResponse } from '../meta/graph.js';

export type IgClass = ErrorClass | 'quota' | 'container_gone' | 'not_ready' | 'new_container';
export interface IgError extends Omit<GraphError, 'klass'> { klass: IgClass }

/** §1.5: subcode → class. `transient` rows are retryable, `invalid`/`policy` terminal. */
const BY_SUBCODE: Record<number, IgClass> = {
  2207003: 'transient',      // media download timed out
  2207020: 'new_container',  // media expired → new container
  2207001: 'transient',      // IG server error
  2207032: 'transient',      // media creation failed
  2207053: 'new_container',  // unknown upload error → new container + retry
  2207057: 'invalid',        // thumb_offset out of range
  2207051: 'policy',         // activity restricted (spam suspicion)
  2207042: 'quota',          // daily publishing limit reached (retry next day)
  2207006: 'permission',     // media not found (perm/expired token)
  2207008: 'container_gone', // container doesn't exist/expired → retry briefly, then new container
  2207050: 'policy',         // IG account restricted
  2207023: 'invalid', 2207040: 'invalid', 2207026: 'invalid', 2207052: 'invalid',
  2207004: 'invalid', 2207005: 'invalid', 2207009: 'invalid', 2207010: 'invalid',
  2207027: 'not_ready',      // media not ready for publishing → poll then retry
};

export function classifyIgError(res: GraphResponse): IgError | null {
  const base = classifyGraphError(res);
  if (!base) return null;
  const sub = base.subcode;
  const k = sub !== null ? BY_SUBCODE[sub] : undefined;
  if (!k) return base;
  const retryable = k === 'transient' || k === 'new_container' || k === 'container_gone' || k === 'not_ready' || k === 'quota';
  const { retryAfterMs: _drop, ...rest } = base;
  return { ...rest, klass: k, retryable, ...(k === 'quota' && { retryAfterMs: 6 * 3600_000 }) };
}
