/**
 * Media analysis pipeline on SYNTHETIC ground-truth fixtures (pinned pixi ffmpeg drawtext + macOS `say`).
 * Ground truth is set by construction: cuts at 1500/3500 ms, text "WAIT FOR IT" [0,1500) and "WATER REVEAL" [3500,6000),
 * speech starting at 500 ms. Tolerances: cut ±1 frame (40 ms @25 fps) + detector latency; OCR ±1 sample (500 ms); onset ±60 ms.
 * Ceiling: REFERENCE_TESTED — synthetic, clean text on flat colour; says nothing yet about real Reels.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { appPool, freshBrand } from '../helpers/db.js';
import { PROJECT_DIR, CODE_DIR } from '../../infrastructure/database/config.js';
import { analyzeFile, checkAnalysis, ingestAnalysis, PIXI_BIN, pythonPath, type Analysis } from '../../engines/deep-research/media-segments.js';

const FONT = '/System/Library/Fonts/Supplemental/Arial.ttf';
const FF = path.join(PIXI_BIN, 'ffmpeg');
let dir = '', py = '', main = '', silent = '', music = '', pool: Pool; let a: Analysis;
const ff = (args: string[]) => execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-analyze-fx-')); py = pythonPath(); pool = appPool(3);
  const speech = path.join(dir, 'speech.aiff');
  execFileSync('say', ['-o', speech, 'This jacket changes color in water']);
  main = path.join(dir, 'fx.mp4');
  const dt = (t: string) => `drawtext=fontfile=${FONT}:text='${t}':fontsize=96:fontcolor=white:x=(w-tw)/2:y=(h-th)/2`;
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=720x1280:r=25:d=1.5', '-f', 'lavfi', '-i', 'color=c=blue:s=720x1280:r=25:d=2', '-f', 'lavfi', '-i', 'color=c=green:s=720x1280:r=25:d=2.5', '-i', speech,
    '-filter_complex', `[0:v]${dt('WAIT FOR IT')}[v0];[2:v]${dt('WATER REVEAL')}[v2];[v0][1:v][v2]concat=n=3:v=1:a=0[v];[3:a]adelay=500|500,apad=whole_dur=6[a]`,
    '-map', '[v]', '-map', '[a]', '-t', '6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', main]);
  silent = path.join(dir, 'silent.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=25', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', silent]);
  music = path.join(dir, 'music.mp4'); // audio present but NO speech: tone + pink noise over a busy test pattern
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=25', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.05:sample_rate=48000:seed=3',
    '-filter_complex', '[1:a][2:a]amix=inputs=2[a]', '-map', '0:v', '-map', '[a]', '-t', '6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', music]);
  a = analyzeFile(main, { python: py });
  if (process.env.OGE_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.OGE_EVIDENCE_DIR, 'media-analysis-fixture.json'), JSON.stringify(a, null, 1));
}, 300_000);
afterAll(async () => { await pool.end(); });

describe('analysis vs constructed ground truth', () => {
  it('worker ok, schema-valid, pinned tools recorded', () => {
    expect(checkAnalysis(a)).toEqual([]);
    expect(a.duration_ms).toBe(6000);
    expect(a.tools.ffmpeg).toMatch(/^ffmpeg version 8\./); expect(a.tools.tesseract).toMatch(/^tesseract 5\./);
    expect(a.tools.vad_model_sha256).toBe('29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf');
    expect(a.warnings).toEqual([]);
    expect(a.tools.whisper_model_sha256).toBe('1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b');
  });
  it('scene cuts at 1500 and 3500 ms (±60 ms), segments contiguous over [0,6000)', () => {
    const cuts = a.scenes!.cuts.map(c => c.at_ms);
    expect(cuts).toHaveLength(2);
    expect(Math.abs(cuts[0]! - 1500)).toBeLessThanOrEqual(60); expect(Math.abs(cuts[1]! - 3500)).toBeLessThanOrEqual(60);
    const s = a.scenes!.segments; expect(s[0]!.start_ms).toBe(0); expect(s.at(-1)!.end_ms).toBe(6000);
    for (let i = 1; i < s.length; i++) expect(s[i]!.start_ms).toBe(s[i - 1]!.end_ms);
  });
  it('OCR finds both overlays in the right windows and nothing in the plain blue scene', () => {
    const sp = a.ocr!.spans;
    const w = sp.find(x => x.text.toUpperCase() === 'WAIT FOR IT'); const r = sp.find(x => x.text.toUpperCase() === 'WATER REVEAL');
    expect(w && r).toBeTruthy();
    expect(w!.start_ms).toBeLessThanOrEqual(500); expect(Math.abs(w!.end_ms - 1500)).toBeLessThanOrEqual(500);
    expect(Math.abs(r!.start_ms - 3500)).toBeLessThanOrEqual(500); expect(r!.end_ms).toBe(6000);
    expect(sp.filter(x => x.start_ms >= 2000 && x.end_ms <= 3000)).toEqual([]);
  });
  it('audio onset ≈ 500 ms; transcript is English and contains the robust words', () => {
    expect(Math.abs(a.audio!.onset_ms! - 500)).toBeLessThanOrEqual(60);
    expect(a.transcript!.language).toBe('en');
    const t = a.transcript!.segments.map(s => s.text.toLowerCase()).join(' ');
    expect(t).toMatch(/changes/); expect(t).toMatch(/colou?r/); expect(t).toMatch(/water/);
    // Documented limitation: the synthetic `say` voice's "jacket" is misheard by ggml-small ("decade"); ggml-base was unstable across runs.
    expect(a.hook).toMatchObject({ cuts_in_first_3000ms: 1, text_in_first_1000ms: ['WAIT FOR IT'] });
  });
  it('silent clip: explicit no-audio, no transcript invented', () => {
    const s = analyzeFile(silent, { python: py });
    expect(s.ok).toBe(true); expect(s.has_audio).toBe(false);
    expect(s.transcript).toEqual({ language: null, segments: [], null_reason: 'no_audio_stream' });
  }, 120_000);
  // seed=3 reproduced whisper's "Thank you for watching." hallucination without VAD (2026-11-28); the VAD gate must suppress it.
  it('audio without speech (tone + noise): no invented transcript; busy-pattern OCR noise filtered', () => {
    const m = analyzeFile(music, { python: py });
    expect(m.ok).toBe(true); expect(m.has_audio).toBe(true);
    expect(m.transcript!.segments).toEqual([]);
    for (const sp of m.ocr!.spans) expect(sp.text).toMatch(/[A-Za-z0-9]{2,}/); // no '&' / punctuation-only spans
  }, 120_000);
  it('re-analysis with another parameter set is stored separately; identical one is deduped', async () => {
    const s = await freshBrand(pool, 'media-re'); const T = { tenantId: s.tenantId };
    const inv = await withScope(pool, T, c => c.query(`INSERT INTO oge.research_inventory(tenant_id, platform, external_id, cutoff_at) VALUES ($1,'instagram',$2,now()) RETURNING id`, [s.tenantId, `re-${randomUUID().slice(0, 8)}`]).then(r => r.rows[0].id));
    expect((await ingestAnalysis(pool, T, inv, a)).status).toBe('INGESTED');
    const b = structuredClone(a); b.tools.scene_threshold = 20;
    expect((await ingestAnalysis(pool, T, inv, b)).status).toBe('INGESTED');
    expect((await ingestAnalysis(pool, T, inv, b)).status).toBe('EXISTS');
  });
  it('corrupt / non-media input fails closed', () => {
    const bad = path.join(dir, 'bad.mp4'); fs.writeFileSync(bad, 'not a video');
    const r = analyzeFile(bad, { python: py });
    expect(r.ok).toBe(false); expect(checkAnalysis(r).length).toBeGreaterThan(0);
  });
});

describe('ingestion into research_segments', () => {
  it('stores scene/ocr/transcript/audio segments once; coverage becomes PARTIAL_AV (machine-only, never FULL)', async () => {
    const s = await freshBrand(pool, 'media'); const T = { tenantId: s.tenantId };
    const inv = await withScope(pool, T, c => c.query(`INSERT INTO oge.research_inventory(tenant_id, platform, external_id, cutoff_at, coverage_status) VALUES ($1,'instagram',$2,now(),'METADATA_ONLY') RETURNING id`, [s.tenantId, `fx-${randomUUID().slice(0, 8)}`]).then(r => r.rows[0].id));
    const r1 = await ingestAnalysis(pool, T, inv, a);
    expect(r1.status).toBe('INGESTED');
    expect((await ingestAnalysis(pool, T, inv, a)).status).toBe('EXISTS');
    const rows = await withScope(pool, T, c => c.query(`SELECT modality, count(*)::int n FROM oge.research_segments WHERE inventory_id=$1 GROUP BY 1 ORDER BY 1`, [inv]).then(x => x.rows));
    expect(rows).toEqual([{ modality: 'audio', n: 1 }, { modality: 'ocr', n: 2 }, { modality: 'transcript', n: a.transcript!.segments.length }, { modality: 'visual', n: 3 }]);
    const st = await withScope(pool, T, c => c.query(`SELECT coverage_status, duration_ms, has_audio FROM oge.research_inventory WHERE id=$1`, [inv]).then(x => x.rows[0]));
    expect(st).toEqual({ coverage_status: 'PARTIAL_AV', duration_ms: 6000, has_audio: 'true' });
    // Another tenant cannot attach segments to this inventory item.
    const o = await freshBrand(pool, 'media-other');
    await expect(ingestAnalysis(pool, { tenantId: o.tenantId }, inv, a)).rejects.toThrow(/not found in scope/);
  });
  it('audit M-8: an inventory item is bound to the analysed file — an analysis of other bytes is refused', async () => {
    const s = await freshBrand(pool, 'media-bind'); const T = { tenantId: s.tenantId };
    const inv = await withScope(pool, T, c => c.query(`INSERT INTO oge.research_inventory(tenant_id, platform, external_id, cutoff_at) VALUES ($1,'instagram',$2,now()) RETURNING id`, [s.tenantId, `bd-${randomUUID().slice(0, 8)}`]).then(r => r.rows[0].id));
    await ingestAnalysis(pool, T, inv, a);
    const other = structuredClone(a); other.file_sha256 = 'f'.repeat(64);
    await expect(ingestAnalysis(pool, T, inv, other)).rejects.toThrow(/different media file/);
  });
  it('a tampered analysis (segment beyond duration) is rejected before any write', async () => {
    const bad = structuredClone(a); bad.ocr!.spans[0]!.end_ms = 9999;
    expect(checkAnalysis(bad).some(x => x.includes('ocr'))).toBe(true);
  });
});

describe('audit M-8: no orphaned media children', () => {
  it('SIGTERM to the analyzer kills its ffmpeg/whisper process group', async () => {
    const { spawn } = await import('node:child_process');
    const long = path.join(dir, `long-${randomUUID().slice(0, 6)}.mp4`);
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=25', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000', '-t', '120', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', long]);
    const p = spawn(py, ['-I', path.join(CODE_DIR, 'workers/media/analyze.py'), long, '--bin', PIXI_BIN, '--whisper-model', path.join(PROJECT_DIR, 'daten/models/whisper/ggml-small.bin')], { stdio: 'ignore' });
    const kids = () => { try { return execFileSync('/usr/bin/pgrep', ['-f', long]).toString().trim().split('\n').filter(Boolean).filter(x => Number(x) !== p.pid); } catch { return []; } };
    let before: string[] = [];
    for (let i = 0; i < 60 && before.length === 0; i++) { await new Promise(r => setTimeout(r, 250)); before = kids(); } // wait until a child (ffmpeg/whisper) runs
    expect(before.length).toBeGreaterThan(0);
    p.kill('SIGTERM');
    let after = kids(); for (let i = 0; i < 20 && after.length; i++) { await new Promise(r => setTimeout(r, 250)); after = kids(); }
    expect(after).toEqual([]);
  }, 120_000);
});
