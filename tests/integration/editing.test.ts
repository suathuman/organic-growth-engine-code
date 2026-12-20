/**
 * Professional Automated Editing engine — REAL TOOLS on REAL footage (Ai MODA research corpus used as INPUT only; outputs stay in
 * ergebnisse/editing, evidence = EDL + QC JSON + contact sheet + frames). Music/SFX are synthesised (aevalsrc) so beats are ground truth.
 * Assertions are on MEASURED properties of the output file (ffprobe, ebur128, scdet, blackdetect/freezedetect, whisper re-run, ASS pixel bbox).
 * Thresholds live in engines/editing/qc.ts (QC_THRESHOLDS). Hard QC thresholds were not relaxed to make a test pass; the ADVISORY colour
 * rule was rewritten after measurements and the slow-pacing clip was lengthened 8→12 s so it has ≥3 cuts (both documented).
 * Outputs go to the auto-cleaned SSD run dir unless OGE_EDITING_EVIDENCE=1 (then ergebnisse/editing + evidence/runs/2026-11-28-editing).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_DIR, CODE_DIR } from '../../infrastructure/database/config.js';
import { editVideo, contactSheet, extractFrames, writeJson, type EditOutcome } from '../../engines/editing/pipeline.js';
import { synthBeatTrack } from '../../engines/editing/synth.js';
import { detectCuts, QC_THRESHOLDS } from '../../engines/editing/qc.js';
import { STYLE_SPECS, PLATFORM_SPECS, RESOLUTION, type Style } from '../../engines/editing/specs.js';
import { ensureDir, probeSync, run, FFMPEG } from '../../engines/editing/proc.js';
import type { MusicTrack } from '../../engines/editing/music.js';
import type { Objective } from '../../engines/editing/types.js';

const VID = path.join(PROJECT_DIR, 'daten/research/ai-moda/source/video_files');
const names = fs.readdirSync(VID).filter(n => /\.(mp4|mov)$/i.test(n)).sort();
const src = (...prefixes: string[]) => prefixes.map(p => { const n = names.find(x => x.startsWith(p)); if (!n) throw new Error('corpus clip missing: ' + p); return path.join(VID, n); });
const PORTRAIT = src('1041_', '1062_', '118_', '119_', '257_', '258_', '259_', '266_', '269_', '336_', '547_', '558_', '617_', '735_', '736_', '737_', '84_', '85_', '891_', '794_');
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const KEEP = process.env.OGE_EDITING_EVIDENCE === '1';
const OUT = KEEP ? ensureDir(path.join(PROJECT_DIR, 'ergebnisse/editing', `run-${STAMP}`)) : fs.mkdtempSync(path.join(os.tmpdir(), 'edit-out-'));
const EV = KEEP ? ensureDir(path.join(CODE_DIR, 'evidence/runs/2026-11-28-editing')) : fs.mkdtempSync(path.join(os.tmpdir(), 'edit-ev-'));
const res: Record<string, EditOutcome & { file: string }> = {};
let work = '', music120: MusicTrack & { truth: { bpm: number; offsetS: number } }, music96: typeof music120, music100: typeof music120, music90: typeof music120;
const chk = (o: EditOutcome, id: string) => o.qc.checks.find(c => c.id === id)!;
const meanShot = (cuts: { t: number }[], dur: number) => dur / (cuts.length + 1);
const truthBeats = (t: { bpm: number; offsetS: number }, until: number) => { const out: number[] = []; for (let x = t.offsetS; x < until; x += 60 / t.bpm) out.push(x); return out; };
const nearest = (g: number[], t: number) => Math.min(...g.map(b => Math.abs(b - t)));
/** cuts DETECTED in the output vs the synthetic track's KNOWN beats (independent of the engine's own beat detector) */
async function assertTruthSync(name: string, t: { bpm: number; offsetS: number }) {
  const o = res[name]!, cuts = await detectCuts(o.file, 10); const truth = truthBeats(t, o.edl.durationS + 1);
  const errs = cuts.map(c => nearest(truth, c.t) * 1000); writeJson(path.join(EV, name, 'truth_beat_error.json'), { detected: cuts.length, errsMs: errs.map(Math.round), bpm: t.bpm });
  expect(cuts.length).toBeGreaterThanOrEqual(3); expect(errs.filter(e => e <= 80).length / cuts.length).toBeGreaterThanOrEqual(0.8);
}

async function produce(name: string, obj: Objective, sources: string[], stemsDir?: string) {
  const file = path.join(OUT, `${name}.mp4`);
  const o = await editVideo(obj, sources, file, { stemsDir });
  res[name] = { ...o, file };
  const ev = path.join(EV, name); ensureDir(ev);
  writeJson(path.join(ev, 'edl.json'), o.edl); writeJson(path.join(ev, 'qc.json'), o.qc); writeJson(path.join(ev, 'timings.json'), { ...o.timingsMs, renderStages: o.render.timingsMs, loudnessIterations: o.render.loudnessIterations, dialogueGainDb: o.render.dialogueGainDb, musicGainDb: o.render.musicGainDb });
  fs.writeFileSync(path.join(ev, 'filtergraph.txt'), o.render.graph); if (o.render.ass) fs.writeFileSync(path.join(ev, 'captions.ass'), o.render.ass);
  await contactSheet(file, path.join(ev, 'contact_sheet.png'), { fps: o.edl.durationS > 14 ? 1 : 2, cols: 8, maxFrames: 32, tileW: o.edl.width > o.edl.height ? 240 : 150 });
  await extractFrames(file, path.join(ev, 'frames'), [0.3, o.edl.durationS / 2, o.edl.durationS - 0.4], o.edl.width > o.edl.height ? 640 : 360);
  return o;
}
const commonPass = (o: EditOutcome) => {
  const failed = o.qc.checks.filter(c => c.status === 'fail').map(c => `${c.id}: ${JSON.stringify(c.measured)} ${c.detail}`);
  expect(failed, 'QC blockers/advisories failed').toEqual([]);
  expect(o.qc.pass).toBe(true);
  const L = chk(o, 'loudness').measured as { integratedLufs: number; truePeakDbtp: number };
  expect(Math.abs(L.integratedLufs - o.edl.audio.targetLufs)).toBeLessThanOrEqual(1); expect(L.truePeakDbtp).toBeLessThanOrEqual(-1);
  const p = probeSync(o.render.out);
  expect([p.width, p.height]).toEqual([o.edl.width, o.edl.height]); expect(p.vcodec).toBe('h264'); expect(p.pixFmt).toBe('yuv420p');
  expect(chk(o, 'black_frames').measured.longestS as number).toBeLessThanOrEqual(0.5);
};

beforeAll(async () => {
  work = ensureDir(path.join(OUT, 'synth'));
  music120 = await synthBeatTrack({ bpm: 120, offsetS: 0.25, durationS: 40, file: path.join(work, 'beat120.wav') });
  music96 = await synthBeatTrack({ bpm: 96, offsetS: 0.4, durationS: 40, file: path.join(work, 'beat96.wav') });
  music100 = await synthBeatTrack({ bpm: 100, offsetS: 0.3, durationS: 40, file: path.join(work, 'beat100.wav') });
  music90 = await synthBeatTrack({ bpm: 90, offsetS: 0.2, durationS: 40, file: path.join(work, 'beat90.wav') });
}, 300_000);
afterAll(() => { writeJson(path.join(EV, 'run-index.json'), { stamp: STAMP, outputDir: OUT, variants: Object.fromEntries(Object.entries(res).map(([k, v]) => [k, { file: v.file, qcPass: v.qc.pass, failed: v.qc.failed, timingsMs: v.timingsMs }])) }); });

describe('variants on real Ai MODA clips', () => {
  it('fast hook 9:16 TikTok ~8 s, cuts beat-synced to a 120 BPM track (ground-truth beats)', async () => {
    const o = await produce('fast_hook_tiktok', { style: 'fast_hook', targetDurationS: 8, platform: 'tiktok', hookWindowS: 1.5, captionsFromSpeech: false, musicTrack: music120, headline: 'New drop' }, PORTRAIT);
    commonPass(o);
    // ground truth: beats of the synthetic track are known by construction — measure DETECTED cuts in the output against them
    const cuts = await detectCuts(res.fast_hook_tiktok!.file, 10);
    const truth = truthBeats(music120.truth, 9);
    const within = cuts.filter(c => nearest(truth, c.t) <= 0.08).length;
    expect(cuts.length).toBeGreaterThanOrEqual(Math.floor(o.edl.cuts.length * 0.8));
    expect(within / cuts.length).toBeGreaterThanOrEqual(0.8);
    expect(chk(o, 'cut_to_beat').status).toBe('pass');
    // pacing + hook + sequencing rules
    const ms = meanShot(cuts, 8); expect(ms).toBeGreaterThanOrEqual(0.5); expect(ms).toBeLessThanOrEqual(1.3);
    expect(o.edl.shots[0]!.tlStartFrame).toBe(0); expect(o.edl.shots[0]!.frames / 30).toBeLessThan(1.5 + 1e-9);
    expect(o.edl.shots[0]!.score!.total).toBeGreaterThanOrEqual(Math.max(...o.edl.shots.map(s => s.score!.total)) - 1e-9);   // strongest shot is the hook
    for (let i = 1; i < o.edl.shots.length; i++) expect(o.edl.shots[i]!.source).not.toBe(o.edl.shots[i - 1]!.source);
    expect(o.edl.shots.every(s => !s.transitionOut)).toBe(true);   // fast style: hard cuts only
    expect(o.edl.sfx.length).toBeGreaterThan(0);
    // subject-aware reframe actually used a face/saliency centre (not blind centre) on at least one shot
    expect(o.edl.shots.some(s => s.reframe.mode === 'crop' && s.reframe.centre.basis === 'face')).toBe(true);
    expect(o.edl.watermarkFlags.some(w => w.flagged)).toBe(false);
  }, 900_000);

  it('cinematic 9:16 Reels ~20 s with xfades', async () => {
    const o = await produce('cinematic_reels', { style: 'cinematic', targetDurationS: 20, platform: 'instagram', hookWindowS: 3, captionsFromSpeech: false, musicTrack: music96 }, PORTRAIT.slice(0, 14));
    commonPass(o);
    const x = o.edl.shots.filter(s => s.transitionOut); expect(x.length).toBe(o.edl.shots.length - 1);
    expect(new Set(x.map(s => s.transitionOut!.kind)).size).toBeGreaterThanOrEqual(2);
    expect(Math.abs(probeSync(res.cinematic_reels!.file).duration - 20)).toBeLessThanOrEqual(0.5);
    // measured: soft transitions are detectable on the output (scdet on a 5 fps proxy catches dissolves; hard-cut scdet@10 does not)
    const soft = await detectCuts(res.cinematic_reels!.file, 6, 5); const hard = await detectCuts(res.cinematic_reels!.file, 10);
    writeJson(path.join(EV, 'cinematic_reels', 'soft_transition_detection.json'), { planned: x.length, softDetected: soft.length, hardDetectedAt10: hard.length, soft });
    expect(soft.length).toBeGreaterThanOrEqual(Math.ceil(x.length * 0.6));
    for (const s of o.edl.shots) expect(s.frames / 30).toBeGreaterThanOrEqual(STYLE_SPECS.cinematic.shotMinS - 1e-9);
  }, 900_000);

  it('UGC with speech-driven captions (Russian speech clip, word-level whisper), music ducked under dialogue', async () => {
    const o = await produce('ugc_speech_captions', { style: 'ugc', targetDurationS: 12, platform: 'tiktok', hookWindowS: 2, captionsFromSpeech: true, musicTrack: music100 }, src('742_').concat(PORTRAIT.slice(0, 10)), path.join(OUT, 'ugc_stems'));
    commonPass(o);
    expect(chk(o, 'subtitle_sync').status).toBe('pass'); expect(chk(o, 'safe_zone').status).toBe('pass');
    const e = o.edl; expect(e.captions.length).toBeGreaterThanOrEqual(3); expect(e.dialogue).toHaveLength(1);
    // cue rules: no overlap, duration bounds, ≤ 2 lines, Cyrillic text present (font coverage proven by the pixel check above)
    for (let i = 0; i < e.captions.length; i++) { const c = e.captions[i]!; expect(c.endS).toBeGreaterThan(c.startS); expect(c.endS - c.startS).toBeLessThanOrEqual(5.001); expect(c.lines.length).toBeLessThanOrEqual(2); if (i) expect(c.startS).toBeGreaterThanOrEqual(e.captions[i - 1]!.endS); }
    expect(e.captions.some(c => /[А-Яа-яЁё]/.test(c.text))).toBe(true);
    expect(e.shots.some(s => s.role === 'a_roll')).toBe(true); expect(e.shots.some(s => s.role === 'b_roll')).toBe(true);
    expect(e.shots[0]!.role).toBe('a_roll');
    // dialogue priority is MEASURED: music level inside speech cues, ducked stem vs raw stem (mean_volume via volumedetect)
    const mv = async (f: string, a: number, b: number) => { const r = await run(FFMPEG, ['-hide_banner', '-nostdin', '-ss', String(a), '-t', String(b - a), '-i', f, '-af', 'volumedetect', '-f', 'null', '-'], { timeoutMs: 60_000 }); return Number(/mean_volume:\s*(-?[0-9.]+)/.exec(r.stderr)![1]); };
    const raw = path.join(OUT, 'ugc_stems/stem_music_raw.wav'), duck = path.join(OUT, 'ugc_stems/stem_music_ducked.wav');
    const depths: number[] = []; for (const c of e.captions.slice(1, -1)) depths.push((await mv(raw, c.startS + 0.3, c.endS - 0.1)) - (await mv(duck, c.startS + 0.3, c.endS - 0.1)));
    writeJson(path.join(EV, 'ugc_speech_captions', 'ducking_measurement.json'), { depthsDbInsideSpeechCues: depths, duckDbSetting: e.music!.duckDb });
    expect(Math.min(...depths)).toBeGreaterThanOrEqual(6);   // ≥ 6 dB reduction of the music wherever someone speaks
    expect(e.music!.duckDb).toBeGreaterThan(0);
  }, 900_000);

  it('product demo 4:5 Instagram with headline/CTA pop-in text inside the safe zone', async () => {
    const o = await produce('product_demo_4x5', { style: 'product_demo', targetDurationS: 12, platform: 'instagram', aspect: '4:5', hookWindowS: 2, captionsFromSpeech: false, musicTrack: music90, headline: 'Spring edit', cta: 'Shop the look' }, PORTRAIT.slice(2, 18));
    commonPass(o);
    expect([o.edl.width, o.edl.height]).toEqual([1080, 1350]);
    expect(chk(o, 'safe_zone').status).toBe('pass'); expect(o.edl.headline).toHaveLength(2);
    expect(chk(o, 'cut_to_beat').status).toBe('pass'); await assertTruthSync('product_demo_4x5', music90.truth);
  }, 900_000);

  it('16:9 YouTube long variant (landscape sources crop 1:1, portrait sources get blurred-pad, never a blind 3:1 crop)', async () => {
    const land = src('1063_', '1065_', '1066_', '572_', '1064_', '649_');
    const o = await produce('youtube_16x9', { style: 'product_demo', targetDurationS: 15, platform: 'youtube_long', hookWindowS: 3, captionsFromSpeech: false, musicTrack: music90, headline: 'Behind the scenes' }, [...land, ...PORTRAIT.slice(0, 4)]);
    commonPass(o);
    expect([o.edl.width, o.edl.height]).toEqual([1920, 1080]); await assertTruthSync('youtube_16x9', music90.truth);
    for (const s of o.edl.shots) { const portrait = s.reframe.srcH > s.reframe.srcW; if (portrait) expect(s.reframe.mode).toBe('blur_pad'); else expect(s.reframe.mode).toBe('crop'); }
  }, 900_000);

  it('slow vs fast pacing: measured mean shot length differs as intended (same sources, same music)', async () => {
    const slow = await produce('slow_pacing_tiktok', { style: 'product_demo', targetDurationS: 12, platform: 'tiktok', hookWindowS: 1.5, captionsFromSpeech: false, musicTrack: music120 }, PORTRAIT);
    const fast = res.fast_hook_tiktok ?? await produce('fast_hook_tiktok', { style: 'fast_hook', targetDurationS: 8, platform: 'tiktok', hookWindowS: 1.5, captionsFromSpeech: false, musicTrack: music120, headline: 'New drop' }, PORTRAIT);
    const cs = await detectCuts(slow.render.out, 10), cf = await detectCuts(fast.render.out, 10);
    const ms = meanShot(cs, 12), mf = meanShot(cf, 8);
    writeJson(path.join(EV, 'slow_pacing_tiktok', 'pacing_comparison.json'), { slowMeanShotS: ms, fastMeanShotS: mf, ratio: ms / mf, slowCuts: cs.length, fastCuts: cf.length });
    expect(mf).toBeLessThan(1.3); expect(ms).toBeGreaterThan(1.8); expect(ms / mf).toBeGreaterThan(1.8);
    expect(chk(slow, 'cut_to_beat').status).toBe('pass'); commonPass(slow); await assertTruthSync('slow_pacing_tiktok', music120.truth);
  }, 900_000);

  it('determinism: planning the same objective twice yields a byte-identical EDL', async () => {
    const { planEdit } = await import('../../engines/editing/planner.js');
    const obj: Objective = { style: 'fast_hook', targetDurationS: 8, platform: 'tiktok', hookWindowS: 1.5, captionsFromSpeech: false, musicTrack: music120, headline: 'New drop' };
    const a = await planEdit(obj, PORTRAIT), b = await planEdit(obj, PORTRAIT);
    expect(JSON.stringify(a.edl)).toBe(JSON.stringify(b.edl));
    expect(JSON.stringify(a.edl)).toBe(JSON.stringify(res.fast_hook_tiktok!.edl));
  }, 600_000);
});

describe('platform table', () => {
  it('every platform has a safe box for each supported aspect, inside the frame, marked UNVERIFIED with a source', () => {
    for (const p of Object.values(PLATFORM_SPECS)) { expect(p.specStatus).toBe('UNVERIFIED'); expect(p.source.length).toBeGreaterThan(20); for (const a of p.aspects) { const b = p.safe[a]!; expect(b).toBeTruthy(); expect(b.left).toBeGreaterThanOrEqual(0); expect(b.right).toBeLessThanOrEqual(1); expect(b.top).toBeGreaterThanOrEqual(0); expect(b.bottom).toBeLessThanOrEqual(1); expect(b.right - b.left).toBeGreaterThan(0.5); expect(RESOLUTION[a].w).toBeGreaterThan(0); } }
    expect(Object.keys(STYLE_SPECS) as Style[]).toHaveLength(5); expect(QC_THRESHOLDS.beatWithinMinFrac).toBe(0.8);
  });
});
