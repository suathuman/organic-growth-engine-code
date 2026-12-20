/**
 * Burned-in "Dramatisation" plate — real ffmpeg (pinned pixi binary) on synthetic sources: the renderer burns the plate over the AI
 * shots only, the verifier finds it from the DECODED output, and the negative controls (no overlay, wrong rect, a span over a non-AI
 * shot, tampered plate) all fail. The match thresholds are checked against the measured CRF-20 numbers (logged in the test output).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RenderResult } from '../../engines/editing/render.js';
import { H, labelEdl, renderLabelFixture } from '../fixtures/label-render.js';
import { runQc } from '../../engines/editing/qc.js';
import { run, FFMPEG } from '../../engines/editing/proc.js';
import { CAP_HEIGHT_RATIO, LABEL_THRESHOLDS, renderLabelPng, verifyBurnedLabel, type LabelMeta } from '../../engines/editing/label.js';
import { renderEdl } from '../../engines/editing/render.js';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-label-it-'));
let A = '', B = '', labelled: RenderResult, plain: RenderResult;
const edl = (withLabel: boolean) => labelEdl(A, B, withLabel);

beforeAll(async () => { ({ A, B, labelled, plain } = await renderLabelFixture(DIR)); }, 300_000);
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe('renderer burns the plate over AI shots only', () => {
  it('records label metadata: spans = the AI shot, rect inside every 9:16 safe box, captions moved below it', () => {
    const m = labelled.label!; expect(m).toBeTruthy();
    expect(m.spans).toEqual([{ startS: 1.5, endS: 3, shotIds: ['s01'] }]);
    expect(m.aiShots.map(s => s.shotId)).toEqual(['s01']);
    expect(m.rect).toMatchObject({ x: 60, y: 250 });
    expect(labelled.graph).toContain('overlay=x=60:y=250');
    expect(plain.label).toBeNull();
    expect(edl(true).safeZone.top).toBeGreaterThan(m.rect.y + m.rect.h);
  });
  it('verifier finds the plate in the decoded output at start/mid/end of the AI span (measured CRF-20 numbers within thresholds)', async () => {
    const v = await verifyBurnedLabel(labelled.out, labelled.label);
    console.log('label samples (CRF 20)', JSON.stringify(v.samples));
    expect(v.reasons).toEqual([]); expect(v.ok).toBe(true); expect(v.samples.length).toBe(3);
    for (const s of v.samples) { expect(s.t).toBeGreaterThanOrEqual(1.5); expect(s.t).toBeLessThan(3); expect(s.mae).toBeLessThan(LABEL_THRESHOLDS.maxMeanAbsErr / 2); expect(s.corr).toBeGreaterThan(0.95); }
  });
  it('edit QC blocker passes on the labelled render', async () => {
    const e = edl(true);
    const qc = await runQc({ file: labelled.out, platform: 'instagram', edl: { ...e, headline: [] }, label: labelled.label, skip: ['cuts'] });
    const c = qc.checks.find(x => x.id === 'dramatisation_label')!;
    expect(c.status).toBe('pass'); expect(c.severity).toBe('blocker');
  }, 120_000);
});

describe('negative controls fail', () => {
  it('no overlay in the pixels → fails at every sample, and as a QC blocker', async () => {
    const v = await verifyBurnedLabel(plain.out, labelled.label);
    expect(v.ok).toBe(false); expect(v.samples.every(s => !s.ok)).toBe(true);
    console.log('no-overlay samples', JSON.stringify(v.samples));
    const qc = await runQc({ file: plain.out, platform: 'instagram', edl: { ...edl(true), headline: [] }, label: labelled.label, skip: ['cuts'] });
    expect(qc.failed).toContain('dramatisation_label');
  }, 120_000);
  it('missing label metadata where the plan wanted one → QC blocker fails', async () => {
    const qc = await runQc({ file: labelled.out, platform: 'instagram', edl: { ...edl(true), headline: [] }, label: null, skip: ['cuts'] });
    expect(qc.failed).toContain('dramatisation_label');
  }, 120_000);
  it('wrong rect (plate claimed 300 px lower) → fails', async () => {
    const m: LabelMeta = { ...labelled.label!, rect: { ...labelled.label!.rect, y: labelled.label!.rect.y + 300 } };
    const v = await verifyBurnedLabel(labelled.out, m); expect(v.ok).toBe(false);
  });
  it('a span over the NON-AI shot (where no plate was burned) → fails', async () => {
    const m: LabelMeta = { ...labelled.label!, spans: [{ startS: 0, endS: 1.5, shotIds: ['s00'] }], aiShots: [{ shotId: 's00', sourceSha: 'a'.repeat(64), startS: 0, endS: 1.5 }] };
    const v = await verifyBurnedLabel(labelled.out, m); expect(v.ok).toBe(false); expect(v.reasons.some(r => r.startsWith('label_not_visible'))).toBe(true);
  });
  it('an AI shot outside the spans, or a swapped plate PNG → fails before decoding', async () => {
    const m1: LabelMeta = { ...labelled.label!, aiShots: [...labelled.label!.aiShots, { shotId: 's02', sourceSha: 'b'.repeat(64), startS: 3, endS: 4 }] };
    expect((await verifyBurnedLabel(labelled.out, m1)).reasons).toContain('ai_shot_unlabelled:s02');
    const m2: LabelMeta = { ...labelled.label!, pngSha256: '0'.repeat(64) };
    expect((await verifyBurnedLabel(labelled.out, m2)).reasons).toContain('label_png_sha_mismatch');
  });
});

describe('the record cannot vouch for the wording', () => {
  it('a plate burned with other words ("Sponsored") but recorded as "Dramatisation" fails: the reference is re-drawn from LABEL_TEXT', async () => {
    const e = edl(true); e.label = { ...e.label!, text: 'Sponsored' };
    const r = await renderEdl(e, path.join(DIR, 'sponsored.mp4'));
    const forged: LabelMeta = { ...r.label!, text: 'Dramatisation' };   // self-consistent record: its own PNG + sha, claimed wording
    const v = await verifyBurnedLabel(r.out, forged);
    console.log('forged-wording samples', JSON.stringify(v.samples));
    expect(v.ok).toBe(false); expect(v.reasons.some(x => x.startsWith('label_not_visible'))).toBe(true);
  }, 120_000);
});

describe('plate legibility', () => {
  it('cap height of the rendered text ≥ 1.4 % of the frame height and the text sits inside the plate padding', async () => {
    const r = labelled.label!.rect, png = path.join(DIR, 'plate-check.png');
    await renderLabelPng(png, r, labelled.label!.fontSize);
    const g = (await run(FFMPEG, ['-v', 'error', '-i', png, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])).stdout;
    const rows: number[] = [], cols: number[] = [];
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) if (g[y * r.w + x]! > 128) { rows.push(y); cols.push(x); }
    const cap = Math.max(...rows) - Math.min(...rows) + 1;
    expect(cap / H).toBeGreaterThanOrEqual(LABEL_THRESHOLDS.minCapHeightFrac);
    expect(cap / labelled.label!.fontSize).toBeGreaterThanOrEqual(CAP_HEIGHT_RATIO);
    expect(Math.min(...cols)).toBeGreaterThan(4); expect(Math.max(...cols)).toBeLessThan(r.w - 4);
  });
});
