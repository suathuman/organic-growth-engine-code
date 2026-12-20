/** Mutation-killing tests for deep-research coverage: unionLength / fullCoverage / coverageStatus (exact reasons, boundaries, ordering). */
import { describe, expect, it } from 'vitest';
import { unionLength, fullCoverage, coverageStatus, COVERAGE_STATUSES, type CoverageStatusInput } from '../../engines/deep-research/coverage.js';

const S = (start_ms: number, end_ms: number) => ({ start_ms, end_ms });

describe('unionLength', () => {
  it('exact lengths and gaps', () => {
    expect(unionLength(100, [])).toEqual({ ok: true, lengthMs: 0, gaps: [S(0, 100)] });
    expect(unionLength(100, [S(0, 100)])).toEqual({ ok: true, lengthMs: 100, gaps: [] });
    expect(unionLength(100, [S(10, 20)])).toEqual({ ok: true, lengthMs: 10, gaps: [S(0, 10), S(20, 100)] });
    expect(unionLength(100, [S(0, 10)])).toEqual({ ok: true, lengthMs: 10, gaps: [S(10, 100)] });
    expect(unionLength(100, [S(90, 100)])).toEqual({ ok: true, lengthMs: 10, gaps: [S(0, 90)] });
    expect(unionLength(100, [S(0, 40), S(60, 100)])).toEqual({ ok: true, lengthMs: 80, gaps: [S(40, 60)] });
  });
  it('half-open: touching spans leave no gap, one ms apart leaves a 1 ms gap', () => {
    expect(unionLength(100, [S(0, 50), S(50, 100)])).toEqual({ ok: true, lengthMs: 100, gaps: [] });
    expect(unionLength(100, [S(0, 49), S(50, 100)])).toEqual({ ok: true, lengthMs: 99, gaps: [S(49, 50)] });
    expect(unionLength(1, [S(0, 1)])).toEqual({ ok: true, lengthMs: 1, gaps: [] });
  });
  it('overlaps, containment, duplicates, unsorted input; input is not reordered', () => {
    const spans = [S(50, 80), S(0, 30), S(20, 60), S(25, 28), S(0, 30), S(90, 95)];
    const copy = JSON.parse(JSON.stringify(spans));
    expect(unionLength(100, spans)).toEqual({ ok: true, lengthMs: 80 + 5, gaps: [S(80, 90), S(95, 100)] });
    expect(spans).toEqual(copy);
    expect(unionLength(100, [S(10, 90), S(20, 30)])).toEqual({ ok: true, lengthMs: 80, gaps: [S(0, 10), S(90, 100)] });
    expect(unionLength(100, [S(20, 30), S(10, 90)])).toEqual({ ok: true, lengthMs: 80, gaps: [S(0, 10), S(90, 100)] });
    expect(unionLength(100, [S(0, 100), S(0, 100)])).toEqual({ ok: true, lengthMs: 100, gaps: [] });
    expect(unionLength(100, [S(10, 50), S(10, 70)])).toEqual({ ok: true, lengthMs: 60, gaps: [S(0, 10), S(70, 100)] });   // same start: shorter first by tie-break
    expect(unionLength(100, [S(10, 70), S(10, 50)])).toEqual({ ok: true, lengthMs: 60, gaps: [S(0, 10), S(70, 100)] });
    expect(unionLength(100, [S(0, 30), S(30, 60), S(60, 100)])).toEqual({ ok: true, lengthMs: 100, gaps: [] });
  });
  it('sort is numeric, not lexicographic', () => {
    expect(unionLength(1000, [S(100, 200), S(20, 30), S(3, 9)])).toEqual({ ok: true, lengthMs: 100 + 10 + 6, gaps: [S(0, 3), S(9, 20), S(30, 100), S(200, 1000)] });
  });
  it('validation reasons and boundaries', () => {
    for (const d of [0, -1, 1.5, NaN, Infinity, '100', null, undefined, 2 ** 53]) expect(unionLength(d, [])).toEqual({ ok: false, reason: 'invalid_duration' });
    for (const s of [undefined, null, {}, 'x', 5]) expect(unionLength(100, s)).toEqual({ ok: false, reason: 'invalid_spans' });
    for (const x of [null, undefined, 5, 'x']) expect(unionLength(100, [S(0, 1), x])).toEqual({ ok: false, reason: 'invalid_span:1' });
    for (const x of [{ start_ms: '1', end_ms: 5 }, { start_ms: 1, end_ms: 5.5 }, { start_ms: 1.5, end_ms: 5 }, { start_ms: NaN, end_ms: 5 }, { start_ms: 1 }, {}, { start_ms: 1, end_ms: null }])
      expect(unionLength(100, [S(0, 1), S(1, 2), x])).toEqual({ ok: false, reason: 'non_integer_span:2' });
    expect(unionLength(100, [S(-1, 5)])).toEqual({ ok: false, reason: 'negative_start:0' });
    expect(unionLength(100, [S(0, 5)])).toMatchObject({ ok: true });
    expect(unionLength(100, [S(5, 5)])).toEqual({ ok: false, reason: 'empty_or_inverted_span:0' });
    expect(unionLength(100, [S(6, 5)])).toEqual({ ok: false, reason: 'empty_or_inverted_span:0' });
    expect(unionLength(100, [S(5, 6)])).toMatchObject({ ok: true });
    expect(unionLength(100, [S(0, 101)])).toEqual({ ok: false, reason: 'end_beyond_duration:0' });
    expect(unionLength(100, [S(0, 100)])).toMatchObject({ ok: true });
    expect(unionLength(100, [S(0, 1), S(0, 2), S(3, 1000)])).toEqual({ ok: false, reason: 'end_beyond_duration:2' });
    // check order within one span: integer, negative start, inverted, beyond
    expect(unionLength(100, [S(-5, -10)])).toEqual({ ok: false, reason: 'negative_start:0' });
    expect(unionLength(100, [S(50, 20)])).toEqual({ ok: false, reason: 'empty_or_inverted_span:0' });
    expect(unionLength(100, [S(150, 120)])).toEqual({ ok: false, reason: 'empty_or_inverted_span:0' });
    expect(unionLength(100, [S(0.5, -1)])).toEqual({ ok: false, reason: 'non_integer_span:0' });
    // the first invalid span index wins
    expect(unionLength(100, [S(0, 1), S(-1, 2), S(5, 5)])).toEqual({ ok: false, reason: 'negative_start:1' });
    expect(unionLength(100, [S(0, 1)] as never[])).toMatchObject({ ok: true });
  });
  it('duration check precedes spans check', () => expect(unionLength(0, 'x')).toEqual({ ok: false, reason: 'invalid_duration' }));
  it('randomised: length equals brute-force set size, gaps are exactly the uncovered runs', () => {
    let s = 99; const rnd = (n: number) => { s = (s * 48271) % 2147483647; return s % n; };
    for (let k = 0; k < 200; k++) {
      const dur = 1 + rnd(60); const spans: ReturnType<typeof S>[] = []; const n = rnd(7);
      for (let i = 0; i < n; i++) { const a = rnd(dur); const b = a + 1 + rnd(dur - a); spans.push(S(a, b)); }
      const covered = new Array<boolean>(dur).fill(false); for (const sp of spans) for (let t = sp.start_ms; t < sp.end_ms; t++) covered[t] = true;
      const gaps: ReturnType<typeof S>[] = []; for (let t = 0; t < dur; t++) if (!covered[t]) { const last = gaps[gaps.length - 1]; if (last && last.end_ms === t) last.end_ms = t + 1; else gaps.push(S(t, t + 1)); }
      expect(unionLength(dur, spans)).toEqual({ ok: true, lengthMs: covered.filter(Boolean).length, gaps });
    }
  });
});

describe('fullCoverage', () => {
  it('exact result for full and partial coverage', () => {
    expect(fullCoverage(100, { v: [S(0, 100)], a: [S(0, 50), S(50, 100)] }, ['v', 'a'])).toEqual({ ok: true, full: true, perModality: { v: { lengthMs: 100, gaps: [] }, a: { lengthMs: 100, gaps: [] } } });
    expect(fullCoverage(100, { v: [S(0, 100)], a: [S(0, 99)] }, ['v', 'a'])).toEqual({ ok: true, full: false, perModality: { v: { lengthMs: 100, gaps: [] }, a: { lengthMs: 99, gaps: [S(99, 100)] } } });
    expect(fullCoverage(100, { v: [S(0, 100)] }, ['v'])).toMatchObject({ ok: true, full: true });
  });
  it('a required modality that is absent counts as fully uncovered; unrequired ones are validated but not reported', () => {
    expect(fullCoverage(100, { v: [S(0, 100)] }, ['v', 'a'])).toEqual({ ok: true, full: false, perModality: { v: { lengthMs: 100, gaps: [] }, a: { lengthMs: 0, gaps: [S(0, 100)] } } });
    expect(fullCoverage(100, { v: [S(0, 100)], extra: [S(0, 5)] }, ['v'])).toEqual({ ok: true, full: true, perModality: { v: { lengthMs: 100, gaps: [] } } });
    expect(fullCoverage(100, { v: [S(0, 100)], extra: [S(0, 500)] }, ['v'])).toEqual({ ok: false, reason: 'extra:end_beyond_duration:0' });
    expect(fullCoverage(100, { v: [S(0, 100)], extra: 'junk' }, ['v'])).toEqual({ ok: false, reason: 'extra:invalid_spans' });
    expect(fullCoverage(100, {}, ['a'])).toMatchObject({ ok: true, full: false });
  });
  it('inherited property names never count as supplied spans', () => {
    expect(fullCoverage(100, {}, ['toString'])).toEqual({ ok: true, full: false, perModality: { toString: { lengthMs: 0, gaps: [S(0, 100)] } } });
    expect(fullCoverage(100, {}, ['constructor'])).toMatchObject({ ok: true, full: false });
  });
  it('duplicate required modalities are collapsed', () => {
    const r = fullCoverage(100, { v: [S(0, 100)] }, ['v', 'v', 'v']); expect(r).toEqual({ ok: true, full: true, perModality: { v: { lengthMs: 100, gaps: [] } } });
  });
  it('full is false as soon as ONE required modality is short (the other still full, either order)', () => {
    expect(fullCoverage(100, { a: [S(0, 100)], b: [S(0, 10)] }, ['a', 'b'])).toMatchObject({ full: false });
    expect(fullCoverage(100, { a: [S(0, 100)], b: [S(0, 10)] }, ['b', 'a'])).toMatchObject({ full: false });
    expect(fullCoverage(100, { a: [S(0, 10)], b: [S(0, 100)] }, ['a', 'b'])).toMatchObject({ full: false });
  });
  it('input validation reasons', () => {
    for (const d of [0, -5, 1.5, '5', null, undefined, NaN]) expect(fullCoverage(d, {}, ['v'])).toEqual({ ok: false, reason: 'invalid_duration' });
    for (const m of [null, undefined, [], 'x', 5]) expect(fullCoverage(100, m, ['v'])).toEqual({ ok: false, reason: 'invalid_modalities' });
    for (const rq of [undefined, null, [], 'v', {}, [''], ['v', ''], ['v', 5], [null], [undefined]]) expect(fullCoverage(100, {}, rq)).toEqual({ ok: false, reason: 'invalid_required' });
    expect(fullCoverage(100, { v: [S(0, 101)] }, ['v'])).toEqual({ ok: false, reason: 'v:end_beyond_duration:0' });
    expect(fullCoverage(100, { v: [S(0, 50)], w: [S(-1, 3)] }, ['v'])).toEqual({ ok: false, reason: 'w:negative_start:0' });
    // validation order: duration, modalities, required, spans
    expect(fullCoverage(0, null, [])).toEqual({ ok: false, reason: 'invalid_duration' });
    expect(fullCoverage(5, null, [])).toEqual({ ok: false, reason: 'invalid_modalities' });
    expect(fullCoverage(5, { v: 'x' }, [])).toEqual({ ok: false, reason: 'invalid_required' });
  });
});

const base = (o: Partial<Record<keyof CoverageStatusInput, unknown>> = {}): CoverageStatusInput => ({ deleted: false, rightsRestricted: false, accessible: true, durationMs: null, visualSpans: [], audioSpans: [], hasAudio: null, hasTranscript: false, hasMetadata: false, reviewerId: null, ...o } as CoverageStatusInput);
const st = (o: Partial<Record<keyof CoverageStatusInput, unknown>> = {}) => { const r = coverageStatus(base(o)); return r.ok ? r.status : `ERR:${r.reason}`; };

describe('coverageStatus', () => {
  it('status list', () => expect([...COVERAGE_STATUSES]).toEqual(['DISCOVERED', 'METADATA_ONLY', 'TRANSCRIPT_ONLY', 'PARTIAL_AV', 'FULL_AV_REVIEW', 'INACCESSIBLE', 'RIGHTS_RESTRICTED', 'DELETED', 'UNKNOWN']));
  it('exact results are { ok: true, status }', () => { expect(coverageStatus(base())).toEqual({ ok: true, status: 'DISCOVERED' }); expect(coverageStatus(base({ deleted: 'x' }))).toEqual({ ok: false, reason: 'deleted_not_boolean' }); });
  it('boolean fields must be real booleans (named in the reason, first offender wins in listed order)', () => {
    for (const k of ['deleted', 'rightsRestricted', 'accessible', 'hasTranscript', 'hasMetadata']) for (const bad of ['true', 1, 0, null, undefined, {}]) expect(st({ [k]: bad })).toBe(`ERR:${k}_not_boolean`);
    expect(st({ deleted: 1, rightsRestricted: 1, accessible: 1 })).toBe('ERR:deleted_not_boolean');
    expect(st({ rightsRestricted: 1, accessible: 1, hasTranscript: 1 })).toBe('ERR:rightsRestricted_not_boolean');
    expect(st({ accessible: 1, hasTranscript: 1 })).toBe('ERR:accessible_not_boolean');
    expect(st({ hasTranscript: 1, hasMetadata: 1 })).toBe('ERR:hasTranscript_not_boolean');
    expect(st({ hasMetadata: 1 })).toBe('ERR:hasMetadata_not_boolean');
  });
  it('hasAudio / reviewerId validation', () => {
    for (const bad of [undefined, 'true', 1, 0, {}]) expect(st({ hasAudio: bad })).toBe('ERR:hasAudio_invalid');
    for (const ok of [true, false, null]) expect(st({ hasAudio: ok })).not.toMatch(/^ERR/);
    for (const bad of [5, undefined, {}, true, []]) expect(st({ reviewerId: bad })).toBe('ERR:reviewerId_invalid');
    for (const ok of [null, '', 'r1']) expect(st({ reviewerId: ok })).not.toMatch(/^ERR/);
    expect(st({ hasAudio: 'x', reviewerId: 5 })).toBe('ERR:hasAudio_invalid');
  });
  it('precedence: DELETED > RIGHTS_RESTRICTED > INACCESSIBLE > media evidence', () => {
    expect(st({ deleted: true, rightsRestricted: true, accessible: false })).toBe('DELETED');
    expect(st({ rightsRestricted: true, accessible: false })).toBe('RIGHTS_RESTRICTED');
    expect(st({ accessible: false, hasTranscript: true })).toBe('INACCESSIBLE');
    expect(st({ deleted: true, durationMs: 100, visualSpans: [S(0, 100)], audioSpans: [S(0, 100)], reviewerId: 'r' })).toBe('DELETED');
    expect(st({ rightsRestricted: true, durationMs: 100, visualSpans: [S(0, 100)], audioSpans: [S(0, 100)], reviewerId: 'r' })).toBe('RIGHTS_RESTRICTED');
    expect(st({ accessible: false, durationMs: 100, visualSpans: [S(0, 100)], audioSpans: [S(0, 100)], reviewerId: 'r' })).toBe('INACCESSIBLE');
    // typed validation runs before precedence
    expect(st({ deleted: true, hasMetadata: 'x' })).toBe('ERR:hasMetadata_not_boolean');
  });
  it('unverified duration: only lower statuses; spans without duration fail closed', () => {
    expect(st({})).toBe('DISCOVERED'); expect(st({ hasMetadata: true })).toBe('METADATA_ONLY'); expect(st({ hasTranscript: true })).toBe('TRANSCRIPT_ONLY'); expect(st({ hasTranscript: true, hasMetadata: true })).toBe('TRANSCRIPT_ONLY');
    expect(st({ visualSpans: [S(0, 1)] })).toBe('ERR:spans_without_verified_duration');
    expect(st({ audioSpans: [S(0, 1)] })).toBe('ERR:spans_without_verified_duration');
    expect(st({ visualSpans: 'junk' })).toBe('ERR:spans_without_verified_duration');       // non-array counts as non-empty: fail closed
    expect(st({ audioSpans: null })).toBe('ERR:spans_without_verified_duration');
    expect(st({ visualSpans: undefined })).toBe('ERR:spans_without_verified_duration');
    expect(st({ visualSpans: [], audioSpans: [], hasMetadata: true })).toBe('METADATA_ONLY');
    expect(st({ reviewerId: 'r', hasMetadata: true })).toBe('METADATA_ONLY');
  });
  it('full AV review needs full visual + (full audio or explicit no-audio) + non-blank reviewer', () => {
    const full = { durationMs: 100, visualSpans: [S(0, 100)], audioSpans: [S(0, 100)], hasAudio: true, reviewerId: 'rev' };
    expect(st(full)).toBe('FULL_AV_REVIEW');
    expect(st({ ...full, hasAudio: null })).toBe('FULL_AV_REVIEW');          // unknown audio flag does not excuse missing audio spans...
    expect(st({ ...full, hasAudio: null, audioSpans: [S(0, 50)] })).toBe('PARTIAL_AV'); // ...it requires them
    expect(st({ ...full, audioSpans: [S(0, 99)] })).toBe('PARTIAL_AV');
    expect(st({ ...full, visualSpans: [S(0, 99)] })).toBe('PARTIAL_AV');
    expect(st({ ...full, hasAudio: false, audioSpans: [] })).toBe('FULL_AV_REVIEW');
    expect(st({ ...full, hasAudio: false, audioSpans: [S(0, 10)] })).toBe('FULL_AV_REVIEW');
    expect(st({ ...full, hasAudio: false, visualSpans: [S(0, 99)] })).toBe('PARTIAL_AV');
    expect(st({ ...full, reviewerId: null })).toBe('PARTIAL_AV');
    expect(st({ ...full, reviewerId: '' })).toBe('PARTIAL_AV');
    expect(st({ ...full, reviewerId: '   ' })).toBe('PARTIAL_AV');
    expect(st({ ...full, reviewerId: ' r ' })).toBe('FULL_AV_REVIEW');
    expect(st({ ...full, audioSpans: [] })).toBe('PARTIAL_AV');
    expect(st({ ...full, visualSpans: [S(0, 40), S(40, 100)], audioSpans: [S(0, 60), S(50, 100)] })).toBe('FULL_AV_REVIEW');
    expect(st({ ...full, visualSpans: [S(0, 40), S(41, 100)] })).toBe('PARTIAL_AV');
  });
  it('partial: any covered millisecond of either modality; none → lower status', () => {
    expect(st({ durationMs: 100, visualSpans: [S(0, 1)] })).toBe('PARTIAL_AV');
    expect(st({ durationMs: 100, audioSpans: [S(99, 100)] })).toBe('PARTIAL_AV');
    expect(st({ durationMs: 100 })).toBe('DISCOVERED');
    expect(st({ durationMs: 100, hasMetadata: true })).toBe('METADATA_ONLY');
    expect(st({ durationMs: 100, hasTranscript: true })).toBe('TRANSCRIPT_ONLY');
    expect(st({ durationMs: 100, hasTranscript: true, visualSpans: [S(0, 5)] })).toBe('PARTIAL_AV');
    expect(st({ durationMs: 100, hasAudio: false, reviewerId: 'r' })).toBe('DISCOVERED');     // no spans at all: nothing reviewed
  });
  it('transcript alone can never produce FULL_AV_REVIEW', () => {
    expect(st({ durationMs: 100, hasTranscript: true, reviewerId: 'r', hasAudio: false })).toBe('TRANSCRIPT_ONLY');
    expect(st({ durationMs: 100, hasTranscript: true, reviewerId: 'r', hasAudio: true, audioSpans: [S(0, 100)] })).toBe('PARTIAL_AV');
  });
  it('span errors are prefixed with the modality, visual first', () => {
    expect(st({ durationMs: 100, visualSpans: [S(0, 101)] })).toBe('ERR:visual:end_beyond_duration:0');
    expect(st({ durationMs: 100, audioSpans: [S(-1, 5)] })).toBe('ERR:audio:negative_start:0');
    expect(st({ durationMs: 100, visualSpans: [S(5, 5)], audioSpans: [S(-1, 5)] })).toBe('ERR:visual:empty_or_inverted_span:0');
    expect(st({ durationMs: 0 })).toBe('ERR:visual:invalid_duration');
    expect(st({ durationMs: 1.5 })).toBe('ERR:visual:invalid_duration');
    expect(st({ durationMs: '100' })).toBe('ERR:visual:invalid_duration');
    expect(st({ durationMs: undefined })).toBe('ERR:visual:invalid_duration');
    expect(st({ durationMs: 100, visualSpans: 'x' })).toBe('ERR:visual:invalid_spans');
    expect(st({ durationMs: 100, audioSpans: 'x' })).toBe('ERR:audio:invalid_spans');
  });
});
