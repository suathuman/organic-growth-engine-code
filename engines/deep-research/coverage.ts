// Integer-millisecond half-open interval coverage (spec §8.1/§8.2). Fail closed on malformed input.

export interface Span { start_ms: number; end_ms: number } // [start_ms, end_ms)
export interface Gap { start_ms: number; end_ms: number }

export type UnionResult =
  | { ok: true; lengthMs: number; gaps: Gap[] }
  | { ok: false; reason: string };

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);

/** Validates spans against [0,duration). Returns reason string or null. */
function validate(durationMs: unknown, spans: unknown): string | null {
  if (!isInt(durationMs) || durationMs <= 0) return 'invalid_duration';
  if (!Array.isArray(spans)) return 'invalid_spans';
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i] as unknown;
    if (typeof s !== 'object' || s === null) return `invalid_span:${i}`;
    const { start_ms, end_ms } = s as Record<string, unknown>;
    if (!isInt(start_ms) || !isInt(end_ms)) return `non_integer_span:${i}`;
    if (start_ms < 0) return `negative_start:${i}`;
    if (end_ms <= start_ms) return `empty_or_inverted_span:${i}`;
    if (end_ms > durationMs) return `end_beyond_duration:${i}`;
  }
  return null;
}

export function unionLength(durationMs: unknown, spans: unknown): UnionResult {
  const err = validate(durationMs, spans);
  if (err) return { ok: false, reason: err };
  const dur = durationMs as number;
  const sorted = [...(spans as Span[])].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
  let covered = 0;
  let cursor = 0;
  const gaps: Gap[] = [];
  for (const s of sorted) {
    if (s.start_ms > cursor) gaps.push({ start_ms: cursor, end_ms: s.start_ms });
    const from = Math.max(s.start_ms, cursor);
    if (s.end_ms > from) { covered += s.end_ms - from; cursor = s.end_ms; }
  }
  if (cursor < dur) gaps.push({ start_ms: cursor, end_ms: dur });
  return { ok: true, lengthMs: covered, gaps };
}

export type FullCoverageResult =
  | { ok: true; full: boolean; perModality: Record<string, { lengthMs: number; gaps: Gap[] }> }
  | { ok: false; reason: string };

export function fullCoverage(
  durationMs: unknown,
  byModality: unknown,
  requiredModalities: unknown,
): FullCoverageResult {
  if (!isInt(durationMs) || durationMs <= 0) return { ok: false, reason: 'invalid_duration' };
  if (typeof byModality !== 'object' || byModality === null || Array.isArray(byModality)) return { ok: false, reason: 'invalid_modalities' };
  if (!Array.isArray(requiredModalities) || requiredModalities.length === 0 ||
    requiredModalities.some((m) => typeof m !== 'string' || m === '')) return { ok: false, reason: 'invalid_required' };
  const by = byModality as Record<string, unknown>;
  for (const k of Object.keys(by)) { // validate everything supplied, required or not
    const err = validate(durationMs, by[k]);
    if (err) return { ok: false, reason: `${k}:${err}` };
  }
  const perModality: Record<string, { lengthMs: number; gaps: Gap[] }> = {};
  let full = true;
  for (const m of new Set(requiredModalities as string[])) {
    const spans = Object.prototype.hasOwnProperty.call(by, m) ? by[m] : [];
    const r = unionLength(durationMs, spans);
    if (!r.ok) return r;
    perModality[m] = { lengthMs: r.lengthMs, gaps: r.gaps };
    if (r.lengthMs !== durationMs) full = false;
  }
  return { ok: true, full, perModality };
}

export const COVERAGE_STATUSES = [
  'DISCOVERED', 'METADATA_ONLY', 'TRANSCRIPT_ONLY', 'PARTIAL_AV', 'FULL_AV_REVIEW',
  'INACCESSIBLE', 'RIGHTS_RESTRICTED', 'DELETED', 'UNKNOWN',
] as const;
export type CoverageStatus = (typeof COVERAGE_STATUSES)[number];

export interface CoverageStatusInput {
  deleted: unknown;
  rightsRestricted: unknown;
  accessible: unknown;
  /** Verified media duration from decode/probe; null when unverified. */
  durationMs: unknown;
  visualSpans: unknown;
  audioSpans: unknown;
  /** true / false (explicit no-audio) / null (unknown). */
  hasAudio: unknown;
  hasTranscript: unknown;
  hasMetadata: unknown;
  reviewerId: unknown;
}
export type CoverageStatusResult = { ok: true; status: CoverageStatus } | { ok: false; reason: string };

export function coverageStatus(i: CoverageStatusInput): CoverageStatusResult {
  for (const k of ['deleted', 'rightsRestricted', 'accessible', 'hasTranscript', 'hasMetadata'] as const) {
    if (typeof i[k] !== 'boolean') return { ok: false, reason: `${k}_not_boolean` };
  }
  if (i.hasAudio !== true && i.hasAudio !== false && i.hasAudio !== null) return { ok: false, reason: 'hasAudio_invalid' };
  if (i.reviewerId !== null && typeof i.reviewerId !== 'string') return { ok: false, reason: 'reviewerId_invalid' };

  if (i.deleted === true) return { ok: true, status: 'DELETED' };
  if (i.rightsRestricted === true) return { ok: true, status: 'RIGHTS_RESTRICTED' };
  if (i.accessible === false) return { ok: true, status: 'INACCESSIBLE' };

  const lower = (): CoverageStatus => i.hasTranscript === true ? 'TRANSCRIPT_ONLY' : i.hasMetadata === true ? 'METADATA_ONLY' : 'DISCOVERED';

  if (i.durationMs === null) {
    const nonEmpty = (s: unknown) => !Array.isArray(s) || s.length > 0;
    if (nonEmpty(i.visualSpans) || nonEmpty(i.audioSpans)) return { ok: false, reason: 'spans_without_verified_duration' };
    return { ok: true, status: lower() };
  }
  const v = unionLength(i.durationMs, i.visualSpans);
  if (!v.ok) return { ok: false, reason: `visual:${v.reason}` };
  const a = unionLength(i.durationMs, i.audioSpans);
  if (!a.ok) return { ok: false, reason: `audio:${a.reason}` };
  const visualFull = v.lengthMs === i.durationMs;
  const audioOk = i.hasAudio === false ? true : a.lengthMs === i.durationMs;
  const reviewer = typeof i.reviewerId === 'string' && i.reviewerId.trim() !== '';
  if (visualFull && audioOk && reviewer) return { ok: true, status: 'FULL_AV_REVIEW' };
  if (v.lengthMs > 0 || a.lengthMs > 0) return { ok: true, status: 'PARTIAL_AV' };
  return { ok: true, status: lower() };
}
