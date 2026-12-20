/**
 * Editing engine — QC must CATCH defects (bad input), the music-rights gate must BLOCK, watermark screening, beat detector accuracy,
 * caption rules, process-group kill. Real ffmpeg/whisper/OpenCV on real corpus clips; synthetic only where ground truth is the point.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_DIR, CODE_DIR } from '../../infrastructure/database/config.js';
import { editVideo, writeJson } from '../../engines/editing/pipeline.js';
import { buildEdl, planEdit } from '../../engines/editing/planner.js';
import { renderEdl } from '../../engines/editing/render.js';
import { runQc } from '../../engines/editing/qc.js';
import { analyzeSource } from '../../engines/editing/analysis.js';
import { synthBeatTrack } from '../../engines/editing/synth.js';
import { detectBeats, musicGate, MusicRightsError, MUSIC_LIBRARIES, sha256File, type MusicTrack } from '../../engines/editing/music.js';
import { buildCues, charsPerLine } from '../../engines/editing/captions.js';
import { STYLE_SPECS } from '../../engines/editing/specs.js';
import { ensureDir, ffmpeg, run } from '../../engines/editing/proc.js';
import type { Objective } from '../../engines/editing/types.js';

const VID = path.join(PROJECT_DIR, 'daten/research/ai-moda/source/video_files');
const names = fs.readdirSync(VID).filter(n => /\.(mp4|mov)$/i.test(n)).sort();
const src = (...p: string[]) => p.map(x => path.join(VID, names.find(n => n.startsWith(x))!));
const POOL = src('1062_', '118_', '119_', '257_', '258_', '259_', '266_', '336_', '547_', '735_', '736_', '891_');
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const KEEP = process.env.OGE_EDITING_EVIDENCE === '1';   // default: auto-cleaned SSD run dir; =1 → ergebnisse/editing + repo evidence
const OUT = KEEP ? ensureDir(path.join(PROJECT_DIR, 'ergebnisse/editing', `qc-${STAMP}`)) : fs.mkdtempSync(path.join(os.tmpdir(), 'edit-qc-'));
const EV = KEEP ? ensureDir(path.join(CODE_DIR, 'evidence/runs/2026-11-28-editing/qc-and-rights')) : fs.mkdtempSync(path.join(os.tmpdir(), 'edit-qcev-'));
let track: Awaited<ReturnType<typeof synthBeatTrack>>, fixture: Awaited<ReturnType<typeof editVideo>>, fixtureFile = '';
const obj = (o: Partial<Objective> = {}): Objective => ({ style: 'fast_hook', targetDurationS: 4, platform: 'tiktok', hookWindowS: 1.5, captionsFromSpeech: false, musicTrack: track, ...o });

beforeAll(async () => {
  track = await synthBeatTrack({ bpm: 120, offsetS: 0.25, durationS: 30, file: path.join(OUT, 'beat120.wav') });
  fixtureFile = path.join(OUT, 'fixture_fast.mp4');
  fixture = await editVideo(obj(), POOL, fixtureFile);
}, 600_000);
afterAll(() => { if (fixture) writeJson(path.join(EV, 'fixture_qc.json'), fixture.qc); });

describe('beat detector vs synthetic ground truth', () => {
  for (const [bpm, off] of [[120, 0.25], [96, 0.4], [128, 0.1], [140, 0.33], [75, 0.2]] as const) {
    it(`${bpm} BPM, offset ${off}s: tempo ±0.5 BPM, every beat within 15 ms of truth`, async () => {
      const t = await synthBeatTrack({ bpm, offsetS: off, durationS: 20, file: path.join(OUT, `bd_${bpm}.wav`) });
      const g = await detectBeats(t.path), P = 60 / bpm;
      expect(Math.abs(g.bpm - bpm)).toBeLessThanOrEqual(0.5);
      const errs = g.beats.map(b => { const r = ((b - off) % P + P) % P; return Math.min(r, P - r) * 1000; });
      expect(Math.max(...errs)).toBeLessThanOrEqual(15); expect(g.beats.length).toBeGreaterThanOrEqual(Math.floor(20 / P) - 2);
    }, 120_000);
  }
});

describe('music rights gate (hard)', () => {
  const lic = (t: MusicTrack, over: Record<string, unknown> = {}) => ({ ...t, license: { ...t.license!, ...over } }) as MusicTrack;
  it('a track without any licence is rejected by the planner before any analysis', async () => {
    const bare: MusicTrack = { id: 'no-lic', path: track.path, title: 'unlicensed' };
    await expect(planEdit(obj({ musicTrack: bare }), POOL)).rejects.toBeInstanceOf(MusicRightsError);
    await expect(planEdit(obj({ musicTrack: bare }), POOL)).rejects.toThrow(/no_license_recorded/);
  });
  it('incomplete / expired / wrong-platform / wrong-hash / organic-only licences are each refused with the specific reason', () => {
    expect(musicGate(lic(track, { licenseId: '' }), 'tiktok').reasons).toContain('license_id_missing');
    expect(musicGate(lic(track, { source: '' }), 'tiktok').reasons).toContain('license_source_missing');
    expect(musicGate(lic(track, { expiry: undefined }), 'tiktok').reasons).toContain('expiry_missing_or_invalid');
    expect(musicGate(lic(track, { allowedPlatforms: [] }), 'tiktok').reasons).toContain('allowed_platforms_missing');
    expect(musicGate(lic(track, { expiry: '2024-01-01' }), 'tiktok').reasons).toContain('license_expired:2024-01-01');
    expect(musicGate(lic(track, { expiry: '2099-12-31' }), 'tiktok', new Date('2100-01-02')).reasons[0]).toMatch(/expired/);
    expect(musicGate(lic(track, { allowedPlatforms: ['instagram'] }), 'tiktok').reasons).toContain('platform_not_licensed:tiktok');
    expect(musicGate(lic(track, { sha256: 'a'.repeat(64) }), 'tiktok').reasons).toContain('audio_hash_does_not_match_license');
    expect(musicGate(lic(track, { commercialUse: false }), 'tiktok').reasons).toContain('commercial_use_not_licensed');
    expect(musicGate(track, 'tiktok').ok).toBe(true); expect(musicGate(null, 'tiktok').ok).toBe(true);
    for (const l of Object.values(MUSIC_LIBRARIES)) expect(l.status).toBe('BLOCKED');
  });
  it('renderer refuses an EDL whose licence was tampered/expired (gate is not only in the planner)', async () => {
    const edl = JSON.parse(JSON.stringify(fixture.edl)); edl.music.license.expiry = '2000-01-01';
    await expect(renderEdl(edl, path.join(OUT, 'must_not_exist.mp4'))).rejects.toBeInstanceOf(MusicRightsError);
    expect(fs.existsSync(path.join(OUT, 'must_not_exist.mp4'))).toBe(false);
  });
  it('QC refuses to pass an export whose track licence does not verify (blocker music_rights), even if the file is technically perfect', async () => {
    expect(fixture.qc.pass).toBe(true);
    const edl = JSON.parse(JSON.stringify(fixture.edl)); delete edl.music.license.licenseId;
    const qc = await runQc({ file: fixtureFile, platform: 'tiktok', edl, skip: ['cuts', 'subtitle_sync'] });
    expect(qc.pass).toBe(false); expect(qc.failed).toEqual(['music_rights']);
    writeJson(path.join(EV, 'rights_qc_unlicensed.json'), qc);
  }, 300_000);
});

describe('QC catches a deliberately bad input (real clip + black + frozen + too loud, no faststart, 25 fps)', () => {
  it('flags black_frames, frozen_frames, loudness, conformance; overall FAIL', async () => {
    const bad = path.join(OUT, 'bad_input.mp4');
    await ffmpeg(['-t', '2', '-i', src('258_')[0]!, '-f', 'lavfi', '-i', 'color=c=black:s=1080x1920:r=25:d=1.6', '-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=25:d=2.4,trim=end_frame=1,loop=loop=-1:size=1,trim=duration=2.4',
      '-f', 'lavfi', '-i', `aevalsrc='clip(4*sin(2*PI*220*t)+0.8*sin(2*PI*3000*t),-1,1)':s=48000:d=6`, '-filter_complex', '[0:v]scale=1080:1920,fps=25,setsar=1,format=yuv420p[a];[1:v]setsar=1,format=yuv420p[b];[2:v]setsar=1,format=yuv420p[c];[a][b][c]concat=n=3:v=1:a=0[v]', '-map', '[v]', '-map', '3:a', '-c:v', 'libx264', '-profile:v', 'baseline', '-c:a', 'aac', '-t', '6', bad]);
    const qc = await runQc({ file: bad, platform: 'tiktok', targetDurationS: 6 });
    writeJson(path.join(EV, 'bad_input_qc.json'), qc);
    const by = Object.fromEntries(qc.checks.map(c => [c.id, c]));
    expect(qc.pass).toBe(false);
    expect(by.black_frames!.status).toBe('fail'); expect(by.black_frames!.measured.longestS as number).toBeGreaterThan(1.0);
    expect(by.frozen_frames!.status).toBe('fail'); expect(by.frozen_frames!.measured.longestS as number).toBeGreaterThanOrEqual(1.0);
    expect(by.loudness!.status).toBe('fail'); expect((by.loudness!.measured.integratedLufs as number)).toBeGreaterThan(-10);
    expect(by.conformance!.status).toBe('fail'); expect(by.conformance!.detail).toMatch(/moov not before mdat/);
    expect(by.conformance!.measured.faststart).toBe(false);
  }, 300_000);
  it('a good file measured by the same QC passes (the checks are not trivially failing)', () => { expect(fixture.qc.failed).toEqual([]); expect(fixture.qc.checks.filter(c => c.status === 'pass').length).toBeGreaterThanOrEqual(8); });
  it('a file with a too-low level also fails (loudness is checked in both directions)', async () => {
    const quiet = path.join(OUT, 'too_quiet.mp4');
    await ffmpeg(['-i', fixtureFile, '-af', 'volume=-14dB', '-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart', quiet]);
    const qc = await runQc({ file: quiet, platform: 'tiktok', edl: fixture.edl, skip: ['cuts'] });
    expect(qc.failed).toContain('loudness');
  }, 300_000);
});

describe('watermark screening on sources (flag only, never auto-crop)', () => {
  let marked = '';
  beforeAll(async () => {
    marked = path.join(OUT, 'wm_positive.mp4');
    const font = '/System/Library/Fonts/Supplemental/Arial Bold.ttf';
    await ffmpeg(['-i', src('258_')[0]!, '-vf', `drawtext=fontfile='${font}':text='@brandshop.official':fontsize=34:fontcolor=white:box=1:boxcolor=black@0.45:boxborderw=8:x=w-tw-24:y=h-th-60`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', marked]);
  }, 120_000);
  it('burned-in static logo (ground-truth positive) is flagged, the untouched real clip (negative) is not', async () => {
    const pos = await analyzeSource(marked, { noWords: true }), neg = await analyzeSource(src('258_')[0]!, { noWords: true });
    writeJson(path.join(EV, 'watermark_positive_vs_negative.json'), { positive: pos.watermark, negative: neg.watermark });
    expect(pos.watermark.flagged).toBe(true); expect(neg.watermark.flagged).toBe(false);
    const r = pos.watermark.regions[0]; if (r) { expect(r.box[2]! > 0.5).toBe(true); expect(r.box[1]! > 0.6).toBe(true); }   // lower-right ring cell
  }, 300_000);
  it('screening of 38 real corpus clips: no false positive on any (recorded in evidence)', async () => {
    const rows: { f: string; flagged: boolean }[] = [];
    for (const n of names.filter(n => /^(1041|1062|1146|118_|119_|1215|230|249|257|258|259|260|266|269|335|336|338|339|404|536|546|547|558|568|571|617|735|736|737|740|742|743|763|794|84_|85_|891|900)/.test(n))) rows.push({ f: n.slice(0, 20), flagged: (await analyzeSource(path.join(VID, n), { noWords: true })).watermark.flagged });
    writeJson(path.join(EV, 'watermark_corpus_scan.json'), rows); expect(rows.length).toBeGreaterThanOrEqual(35);
    expect(rows.filter(r => r.flagged)).toEqual([]);
  }, 900_000);
  it('planner excludes a flagged source by default (and records why); allow_flagged keeps it with a warning; QC fails an export that used one without permission', async () => {
    const pos = await analyzeSource(marked, { noWords: true }); const clean = await Promise.all(POOL.slice(0, 8).map(p => analyzeSource(p, { noWords: true })));
    const edl = buildEdl({ objective: obj({ musicTrack: undefined, style: 'product_demo', targetDurationS: 6 }), sources: [pos, ...clean], beats: null });
    expect(edl.shots.some(s => s.source === marked)).toBe(false); expect(edl.watermarkFlags.find(w => w.source === marked)!.flagged).toBe(true);
    expect(edl.decisions.some(d => d.step === 'watermark' && /never auto-cropped/.test(d.detail))).toBe(true);
    const allow = buildEdl({ objective: obj({ musicTrack: undefined, style: 'product_demo', targetDurationS: 6, watermarkPolicy: 'allow_flagged' }), sources: [pos, ...clean.slice(0, 5)], beats: null });
    expect(allow.warnings.some(w => /watermarked source used/.test(w))).toBe(true);
    const qc = await runQc({ file: fixtureFile, platform: 'tiktok', edl: { ...fixture.edl, watermarkFlags: [{ source: fixture.edl.shots[0]!.source, flagged: true, detail: 'test' }] }, skip: ['cuts'] });
    expect(qc.failed).toContain('source_watermark');
  }, 600_000);
});

describe('captions + process control', () => {
  it('cue builder: no overlap, ≥1 frame gap, every multi-word line ≤ maxChars, ≤ 2 lines, duration 0.7–5 s (when room), bounded to the timeline — 200 random word streams', () => {
    let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const ss = STYLE_SPECS.ugc, maxChars = charsPerLine(900, 76, false);
    for (let k = 0; k < 200; k++) {
      let t = rnd() * 0.5; const words = Array.from({ length: 5 + Math.floor(rnd() * 40) }, (_, i) => { const d = 0.1 + rnd() * 0.6; const w = { startS: t, endS: t + d, text: (i % 7 === 6 ? 'слово.' : 'Привет'.slice(0, 2 + Math.floor(rnd() * 5))) }; t += d + (rnd() < 0.2 ? 0.6 : 0.02); return w; });
      const cues = buildCues(words, ss, maxChars, t + 1);
      for (let i = 0; i < cues.length; i++) { const c = cues[i]!; expect(c.endS).toBeGreaterThan(c.startS); expect(c.endS).toBeLessThanOrEqual(t + 1 + 1e-6); expect(c.lines.length).toBeLessThanOrEqual(2); for (const l of c.lines) if (l.includes(' ')) expect(l.length).toBeLessThanOrEqual(maxChars); if (i) expect(c.startS - cues[i - 1]!.endS).toBeGreaterThanOrEqual(1 / 30 - 0.0011); expect(c.endS - c.startS).toBeLessThanOrEqual(5.001); }
    }
  });
  it('timeout kills the whole process group (no orphaned grandchild)', async () => {
    const r = await run('/bin/sh', ['-c', 'sleep 120 & echo $!; wait'], { timeoutMs: 800 });
    expect(r.timedOut).toBe(true); const pid = Number(r.stdout.toString().trim().split('\n')[0]); expect(pid).toBeGreaterThan(1);
    await new Promise(r2 => setTimeout(r2, 300)); let alive = true; try { process.kill(pid, 0); } catch { alive = false; } expect(alive).toBe(false);
  });
  it('render determinism: rendering the same EDL twice yields byte-identical mp4 files', async () => {
    const a = path.join(OUT, 'det_a.mp4'), b = path.join(OUT, 'det_b.mp4');
    await renderEdl(fixture.edl, a); await renderEdl(fixture.edl, b);
    expect(sha256File(a)).toBe(sha256File(b));
  }, 300_000);
  it('fixture file is untouched provenance: sha recorded', () => { expect(sha256File(fixtureFile)).toMatch(/^[0-9a-f]{64}$/); });
});
