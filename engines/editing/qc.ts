/**
 * Final technical QC — evaluates the OUTPUT FILE (decoded/measured), never "ffmpeg exited 0". Works on any mp4; checks that need
 * the EDL (planned cuts, captions, rights snapshot, source watermark flags) report `skipped` when no EDL is given.
 * Thresholds are constants (QC_THRESHOLDS) recorded in every report. All were set before measuring EXCEPT the advisory colour rule
 * (lumaSpreadFloor/lumaSpreadImprove), which was rewritten twice after real measurements (see docs/research/editing-engine.md).
 * Severity: 'blocker' fails the export; 'advisory' is reported but does not fail it.
 */
import fs from 'node:fs';
import { FFMPEG, FFPROBE, RunDir, WHISPER_MODEL, VAD_MODEL, BIN, probeSync, run, ensureDir, FONT_SRC, type ProbeInfo } from './proc.js';
import { measureLoudness } from './render.js';
import { detectBeats, musicGate, type BeatGrid } from './music.js';
import { PLATFORM_SPECS, RESOLUTION, STYLE_SPECS, safeBoxPx, type Aspect, type EditPlatform, type Style } from './specs.js';
import { pyWorker } from './analysis.js';
import { buildAss } from './captions.js';
import type { Edl } from './types.js';
import { verifyBurnedLabel, type LabelMeta } from './label.js';

export const QC_THRESHOLDS = {
  loudnessToleranceLu: 1.0, truePeakMaxDbtp: -1.0, blackMaxS: 0.5, freezeMaxS: 1.0, freezeNoiseDb: -60, freezeMinDetectS: 0.5,
  cutMatchToleranceS: 0.067, cutRecallMin: 0.8, cutPrecisionMin: 0.8, beatToleranceS: 0.08, beatWithinMinFrac: 0.8,
  subtitleMedianAbsS: 0.30, subtitleMatchedMinFrac: 0.6, durationToleranceFrac: 0.05, durationToleranceMinS: 0.5, safeZoneTolerancePx: 2, avSyncMaxDiffS: 0.15, lumaSpreadFloor: 0.12, lumaSpreadImprove: 0.8,
} as const;

export interface Check { id: string; pass: boolean | null; severity: 'blocker' | 'advisory'; status: 'pass' | 'fail' | 'skipped'; measured: Record<string, unknown>; threshold: string; detail: string }
export interface QcReport { schema: 'oge.edit_qc.v1'; file: string; platform: EditPlatform; aspect: Aspect; probe: ProbeInfo | null; thresholds: typeof QC_THRESHOLDS; checks: Check[]; pass: boolean; failed: string[]; specStatus: 'UNVERIFIED'; ms: number }
export interface QcInput { file: string; platform: EditPlatform; aspect?: Aspect; targetDurationS?: number; edl?: Edl; expectBeatSync?: boolean; beats?: BeatGrid | null; now?: Date; skip?: string[]; label?: LabelMeta | null }

const mk = (id: string, severity: Check['severity'], pass: boolean, measured: Record<string, unknown>, threshold: string, detail = ''): Check => ({ id, severity, pass, status: pass ? 'pass' : 'fail', measured, threshold, detail });
const skipped = (id: string, why: string, severity: Check['severity'] = 'blocker'): Check => ({ id, severity, pass: null, status: 'skipped', measured: {}, threshold: '', detail: why });

export function moovBeforeMdat(file: string): { faststart: boolean; boxes: string[] } {
  const fd = fs.openSync(file, 'r'); const size = fs.fstatSync(fd).size; const boxes: string[] = []; let off = 0; const h = Buffer.alloc(16);
  try {
    while (off + 8 <= size && boxes.length < 64) {
      fs.readSync(fd, h, 0, 16, off); let sz = h.readUInt32BE(0); const type = h.toString('latin1', 4, 8);
      if (sz === 1) sz = Number(h.readBigUInt64BE(8)); else if (sz === 0) sz = size - off;
      boxes.push(type); if (sz < 8) break; off += sz;
    }
  } finally { fs.closeSync(fd); }
  const mi = boxes.indexOf('moov'), di = boxes.indexOf('mdat');
  return { faststart: mi >= 0 && di >= 0 && mi < di, boxes };
}

async function filterStderr(file: string, vf: string, extra: string[] = []): Promise<string> {
  const r = await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'info', '-i', file, ...extra, '-map', '0:v:0', '-vf', vf, '-an', '-f', 'null', '-'], { timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error('ffmpeg filter pass failed: ' + r.stderr.slice(-300)); return r.stderr;
}
export async function detectCuts(file: string, threshold = 10, preFps?: number): Promise<{ t: number; score: number }[]> {
  const err = await filterStderr(file, `${preFps ? `fps=${preFps},` : ''}scdet=threshold=${threshold}`);
  const out: { t: number; score: number }[] = [];
  for (const m of err.matchAll(/lavfi\.scd\.score:\s*([0-9.]+),\s*lavfi\.scd\.time:\s*([0-9.]+)/g)) { const t = Number(m[2]); if (t > 0.05) out.push({ t, score: Number(m[1]) }); }
  return out;
}
export async function detectBlackFreeze(file: string) {
  const T = QC_THRESHOLDS;
  const err = await filterStderr(file, `blackdetect=d=0.05:pix_th=0.10:pic_th=0.98,freezedetect=n=${T.freezeNoiseDb}dB:d=${T.freezeMinDetectS}`);
  const black = [...err.matchAll(/black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g)].map(m => ({ start: +m[1]!, end: +m[2]!, dur: +m[3]! }));
  const starts = [...err.matchAll(/freeze_start:\s*([0-9.]+)/g)].map(m => +m[1]!), durs = [...err.matchAll(/freeze_duration:\s*([0-9.]+)/g)].map(m => +m[1]!);
  const freeze = starts.map((s, i) => ({ start: s, dur: durs[i] ?? NaN })); // an open freeze at EOF has no duration line → counted to end below
  return { black, freeze, errTail: err.slice(-0) };
}
async function lumaPerFrame(file: string, tmp: string): Promise<{ t: number; y: number }[]> {
  const p = `${tmp}/signal.txt`;
  await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', file, '-map', '0:v:0', '-vf', `fps=10,scale=270:-2,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG:file=${p}`, '-an', '-f', 'null', '-'], { timeoutMs: 300_000, cwd: tmp });
  const txt = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; const out: { t: number; y: number }[] = []; let t = 0;
  for (const l of txt.split('\n')) { const a = /pts_time:([0-9.]+)/.exec(l); if (a) t = +a[1]!; const b = /YAVG=([0-9.]+)/.exec(l); if (b) out.push({ t, y: +b[1]! / 255 }); }
  return out;
}

const norm = (s: string) => s.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export async function runQc(inp: QcInput): Promise<QcReport> {
  const t0 = Date.now(), T = QC_THRESHOLDS, plat = PLATFORM_SPECS[inp.platform]; const aspect = inp.aspect ?? inp.edl?.aspect ?? plat.defaultAspect;
  const target = inp.targetDurationS ?? inp.edl?.durationS; const checks: Check[] = []; const sk = new Set(inp.skip ?? []);
  const rd = new RunDir('edit', 256 * 1024 ** 2);
  try {
    let probe: ProbeInfo | null = null;
    try { probe = probeSync(inp.file); } catch (e) { checks.push(mk('decodable', 'blocker', false, { error: String(e).slice(0, 200) }, 'ffprobe must parse the file')); }
    if (probe) {
      // 1. conformance
      const res = RESOLUTION[aspect], fs_ = moovBeforeMdat(inp.file); const vFps = probe.fps;
      const issues: string[] = [];
      if (probe.vcodec !== 'h264') issues.push(`vcodec ${probe.vcodec}`); if (probe.vprofile && !/High/i.test(probe.vprofile)) issues.push(`profile ${probe.vprofile}`);
      if (probe.pixFmt !== 'yuv420p') issues.push(`pix_fmt ${probe.pixFmt}`); if (probe.width !== res.w || probe.height !== res.h) issues.push(`resolution ${probe.width}x${probe.height} ≠ ${res.w}x${res.h}`);
      if (Math.abs(vFps - 30) > 0.01) issues.push(`fps ${vFps}`); if (!probe.hasAudio) issues.push('no audio stream'); else { if (probe.acodec !== 'aac') issues.push(`acodec ${probe.acodec}`); if (probe.sampleRate !== 48000) issues.push(`sample rate ${probe.sampleRate}`); }
      if (!fs_.faststart) issues.push(`moov not before mdat (${fs_.boxes.join(',')})`);
      checks.push(mk('conformance', 'blocker', issues.length === 0, { vcodec: probe.vcodec, profile: probe.vprofile, pixFmt: probe.pixFmt, width: probe.width, height: probe.height, fps: vFps, acodec: probe.acodec, sampleRate: probe.sampleRate, faststart: fs_.faststart, boxes: fs_.boxes.slice(0, 6) }, `h264 High yuv420p ${res.w}x${res.h} 30 fps AAC 48 kHz, moov before mdat`, issues.join('; ')));
      // 2. duration / size / bitrate
      const tol = target ? Math.max(T.durationToleranceMinS, target * T.durationToleranceFrac) : 0; const dIssues: string[] = [];
      if (target !== undefined && Math.abs(probe.duration - target) > tol) dIssues.push(`duration ${probe.duration.toFixed(2)} vs target ${target} (±${tol.toFixed(2)})`);
      if (probe.duration < plat.minDurationS || probe.duration > plat.maxDurationS) dIssues.push(`outside platform ${plat.minDurationS}-${plat.maxDurationS}s`);
      if (probe.size > plat.maxBytes) dIssues.push(`size ${probe.size} > ${plat.maxBytes}`); if (probe.bitRate / 1000 > plat.maxVideoKbps + plat.audioKbps + 500) dIssues.push(`bitrate ${(probe.bitRate / 1000).toFixed(0)} kbps over cap`);
      checks.push(mk('duration_size', 'blocker', dIssues.length === 0, { durationS: +probe.duration.toFixed(3), targetS: target ?? null, bytes: probe.size, kbps: Math.round(probe.bitRate / 1000) }, `|dur−target| ≤ max(${T.durationToleranceMinS}s, ${T.durationToleranceFrac * 100}%), platform limits, size ≤ ${plat.maxBytes}`, dIssues.join('; ')));
      // 3. loudness
      const L = await measureLoudness(inp.file); const lt = inp.edl?.audio.targetLufs ?? plat.loudnessLufs;
      const lp = L.integrated !== null && Math.abs(L.integrated - lt) <= T.loudnessToleranceLu && (L.truePeak ?? 0) <= T.truePeakMaxDbtp;
      checks.push(mk('loudness', 'blocker', lp, { integratedLufs: L.integrated, truePeakDbtp: L.truePeak, lra: L.lra, targetLufs: lt }, `|I−${lt}| ≤ ${T.loudnessToleranceLu} LU and true peak ≤ ${T.truePeakMaxDbtp} dBTP`, L.integrated === null ? 'no measurable audio' : ''));
      // 4. black / frozen
      const bf = await detectBlackFreeze(inp.file);
      const blackMax = Math.max(0, ...bf.black.map(b => b.dur)); const fz = bf.freeze.map(z => (Number.isFinite(z.dur) ? z.dur : Math.max(0, probe!.duration - z.start))); const freezeMax = Math.max(0, ...fz);
      checks.push(mk('black_frames', 'blocker', blackMax <= T.blackMaxS, { intervals: bf.black.length, longestS: +blackMax.toFixed(3), at: bf.black.slice(0, 5).map(b => +b.start.toFixed(2)) }, `no black run > ${T.blackMaxS}s`));
      checks.push(mk('frozen_frames', 'blocker', freezeMax < T.freezeMaxS, { intervals: bf.freeze.length, longestS: +freezeMax.toFixed(3), at: bf.freeze.slice(0, 5).map(b => +b.start.toFixed(2)) }, `no frozen run ≥ ${T.freezeMaxS}s (freezedetect ${T.freezeNoiseDb} dB)`));
      // 5. cuts vs plan, beats
      const edl = inp.edl;
      const hasX = !!edl?.shots.some(s => s.transitionOut);
      if (edl && !sk.has('cuts')) {
        const det = await detectCuts(inp.file, 10); const planned = edl.cuts.filter(c => c.kind === 'cut');
        const match = (t: number) => det.find(d => Math.abs(d.t - t) <= T.cutMatchToleranceS);
        const hit = planned.filter(c => match(c.t)).length; const recall = planned.length ? hit / planned.length : 1;
        const extras = det.filter(d => !edl.cuts.some(c => Math.abs(c.t - d.t) <= (c.kind === 'cut' ? T.cutMatchToleranceS : 0.8)));
        const precision = det.length ? 1 - extras.length / det.length : 1;
        checks.push(mk('cut_detection', 'blocker', recall >= T.cutRecallMin && precision >= T.cutPrecisionMin, { planned: planned.length, plannedTransitions: edl.cuts.length - planned.length, detected: det.length, matched: hit, recall: +recall.toFixed(3), precision: +precision.toFixed(3), extraAt: extras.slice(0, 6).map(e => +e.t.toFixed(2)) }, `scdet(10) finds ≥ ${T.cutRecallMin * 100}% of planned hard cuts (±${T.cutMatchToleranceS * 1000} ms), ≥ ${T.cutPrecisionMin * 100}% of detections are planned`, hasX ? 'xfade boundaries are excluded from hard-cut matching' : ''));
        const beatSync = inp.expectBeatSync ?? (!!edl.beat?.synced && !hasX);
        if (beatSync && edl.music) {
          const grid = inp.beats ?? await detectBeats(edl.music.path, edl.durationS + 1);
          const errs = det.map(d => { const b = grid.beats.reduce((a, c) => (Math.abs(c - d.t) < Math.abs(a - d.t) ? c : a), grid.beats[0]!); return Math.abs(d.t - b); });
          const within = errs.filter(e => e <= T.beatToleranceS).length, frac = errs.length ? within / errs.length : 0; const sorted = [...errs].sort((a, b) => a - b);
          checks.push(mk('cut_to_beat', 'blocker', errs.length >= 3 && frac >= T.beatWithinMinFrac && recall >= T.cutRecallMin, { bpm: grid.bpm, detectedCuts: errs.length, withinTolerance: within, fraction: +frac.toFixed(3), meanAbsErrMs: Math.round(1000 * errs.reduce((a, b) => a + b, 0) / Math.max(1, errs.length)), medianAbsErrMs: Math.round(1000 * (sorted[Math.floor(sorted.length / 2)] ?? 0)), maxAbsErrMs: Math.round(1000 * (sorted.at(-1) ?? 0)) }, `≥ ${T.beatWithinMinFrac * 100}% of detected cuts within ±${T.beatToleranceS * 1000} ms of the music beat grid (needs ≥3 cuts and recall ≥ ${T.cutRecallMin})`));
        } else checks.push(skipped('cut_to_beat', hasX ? 'style uses xfades: beat error of dissolves is not defined by scene detection' : 'no music or beat sync not expected', 'advisory'));
      } else checks.push(skipped('cut_detection', 'no EDL (planned cuts unknown)')); 
      // 6. safe zone (+ subtitle timing)
      if (edl && (edl.captions.length || edl.headline.length)) {
        const w = rd.p('sz'); ensureDir(w); ensureDir(rd.p('sz', 'fonts')); fs.copyFileSync(FONT_SRC, rd.p('sz', 'fonts', 'Arial Bold.ttf'));
        const style = STYLE_SPECS[edl.objective.style as Style];
        fs.writeFileSync(rd.p('sz', 'captions.ass'), buildAss({ width: edl.width, height: edl.height, safe: edl.safeZone, style, cues: edl.captions, headline: edl.headline }).ass);
        const frames = new Set<number>();
        for (const c of [...edl.captions, ...edl.headline]) { const s = Math.round(c.startS * 30), e = Math.round(c.endS * 30); for (const n of [s + 3, s + 6, Math.round((s + e) / 2), e - 2]) if (n >= s && n < e) frames.add(n); }
        const fr = [...frames].sort((a, b) => a - b).slice(0, 120);
        const sz = await pyWorker(['safezone', '--ass', 'captions.ass', '--w', String(edl.width), '--h', String(edl.height), '--frames', fr.join(','), '--bin', BIN, '--work', w, '--fontsdir', 'fonts']) as { boxes: { frame: number; bbox: { left: number; top: number; right: number; bottom: number } | null }[] };
        const sb = safeBoxPx(inp.platform, aspect), tol = T.safeZoneTolerancePx; const viol: string[] = []; let drawn = 0;
        for (const b of sz.boxes) { if (!b.bbox) continue; drawn++; const o = b.bbox; if (o.left < sb.left - tol || o.top < sb.top - tol || o.right > sb.right + tol || o.bottom > sb.bottom + tol) viol.push(`f${b.frame}:[${o.left},${o.top},${o.right},${o.bottom}]`); }
        const bb = sz.boxes.filter(b => b.bbox).map(b => b.bbox!);
        checks.push(mk('safe_zone', 'blocker', viol.length === 0 && drawn > 0, { safeBoxPx: sb, framesChecked: sz.boxes.length, framesWithText: drawn, union: bb.length ? { left: Math.min(...bb.map(b => b.left)), top: Math.min(...bb.map(b => b.top)), right: Math.max(...bb.map(b => b.right)), bottom: Math.max(...bb.map(b => b.bottom)) } : null, violations: viol.slice(0, 5) }, `rendered text pixels (ASS over black, ≥ luma 12) inside platform safe box ±${tol}px`, drawn === 0 ? 'nothing was drawn — captions invisible?' : ''));
      } else checks.push(skipped('safe_zone', 'no captions/headline in EDL', 'advisory'));
      if (edl && edl.captions.length && !sk.has('subtitle_sync')) {
        const w = rd.p('wd'); ensureDir(w);
        const wr = await pyWorker(['words', inp.file, '--bin', BIN, '--work', w, '--whisper-model', WHISPER_MODEL, '--vad-model', VAD_MODEL], { timeoutMs: 900_000 }) as { words: { start_ms: number; end_ms: number; text: string }[] };
        const det = wr.words.map(x => ({ t: x.start_ms / 1000, n: norm(x.text) })).filter(x => x.n); const dts: number[] = []; let cursor = 0, total = 0;
        for (const c of edl.captions) {
          const toks = c.text.split(/\s+/).map(norm).filter(Boolean); if (!toks.length) continue; total++;
          const cand = det.filter(d => d.n === toks[0] && d.t >= c.startS - 1.2 && d.t <= c.startS + 1.5 && d.t >= cursor - 0.2);
          if (!cand.length) continue; const m = cand.reduce((a, b) => (Math.abs(b.t - c.startS) < Math.abs(a.t - c.startS) ? b : a)); dts.push(m.t - c.startS); cursor = m.t;
        }
        const abs = dts.map(Math.abs).sort((a, b) => a - b), med = abs[Math.floor(abs.length / 2)] ?? Infinity, frac = total ? dts.length / total : 0;
        const signed = [...dts].sort((a, b) => a - b);
        checks.push(mk('subtitle_sync', 'blocker', frac >= T.subtitleMatchedMinFrac && med <= T.subtitleMedianAbsS, { cues: total, matchedCues: dts.length, matchedFrac: +frac.toFixed(3), medianAbsOffsetS: +med.toFixed(3), medianSignedOffsetS: +(signed[Math.floor(signed.length / 2)] ?? NaN).toFixed(3), p90AbsOffsetS: +(abs[Math.floor(abs.length * 0.9)] ?? NaN).toFixed(3), whisperWords: det.length }, `whisper re-run on OUTPUT audio: first word of ≥ ${T.subtitleMatchedMinFrac * 100}% of cues found, median |Δstart| ≤ ${T.subtitleMedianAbsS}s`, 'verifies remap/encode timing against what is audible; whisper word times themselves carry ≈ ±0.2 s jitter'));
      } else checks.push(skipped('subtitle_sync', 'no captions', 'advisory'));
      // 7. watermark flags on sources + music rights
      if (edl) {
        const flagged = edl.watermarkFlags.filter(x => x.flagged && edl.shots.some(s => s.source === x.source)); const allowed = edl.objective.watermarkPolicy === 'allow_flagged';
        checks.push(mk('source_watermark', 'blocker', flagged.length === 0 || allowed, { sourcesChecked: edl.watermarkFlags.length, flaggedUsed: flagged.map(x => x.source.split('/').pop()), policy: edl.objective.watermarkPolicy ?? 'exclude' }, 'no flagged (persistent overlay) source used unless explicitly allowed; flagged sources are never auto-cropped', flagged.length ? 'flagged source in export' : ''));
        if (edl.music) { const g = musicGate({ id: edl.music.trackId, path: edl.music.path, title: '', license: edl.music.license }, inp.platform, inp.now); checks.push(mk('music_rights', 'blocker', g.ok, { trackId: edl.music.trackId, licenseId: edl.music.license?.licenseId ?? null, reasons: g.reasons }, 'complete licence (source, id, platforms, expiry, commercial) matching file hash', g.reasons.join(', '))); }
        else checks.push(mk('music_rights', 'blocker', true, { music: null }, 'no music in export → nothing to license'));
      } else checks.push(skipped('music_rights', 'no EDL: music provenance unknown (treat as UNCLEARED)'));
      // 7b. burned-in Dramatisation plate over every AI shot, verified from the decoded output (frame samples at each AI-shot span)
      if (edl?.label || inp.label) {
        const v = await verifyBurnedLabel(inp.file, inp.label ?? null);
        const planned = edl?.label ? edl.label.aiShots.map(s => s.shotId) : [];
        const missing = planned.filter(id => !inp.label?.aiShots.some(s => s.shotId === id));
        checks.push(mk('dramatisation_label', 'blocker', v.ok && missing.length === 0, { spans: inp.label?.spans ?? [], samples: v.samples, reasons: [...v.reasons, ...missing.map(m => `planned_ai_shot_not_in_meta:${m}`)], rect: inp.label?.rect ?? null },
          `every AI-shot span: plate visible at start/mid/end (MAE ≤ ${v.thresholds.maxMeanAbsErr}, corr ≥ ${v.thresholds.minCorrelation}), inside every platform safe box`));
      } else if (edl?.objective.dramatisationLabel) checks.push(mk('dramatisation_label', 'blocker', true, { aiShots: 0 }, 'no AI source shot in the cut → nothing to label'));
      // 8. colour consistency (advisory)
      if (edl && edl.shots.length >= 3) {
        const ly = await lumaPerFrame(inp.file, rd.dir); const per = edl.shots.map(s => { const a = (s.tlStartFrame + s.frames * 0.2) / 30, b = (s.tlStartFrame + s.frames * 0.8) / 30; const v = ly.filter(x => x.t >= a && x.t <= b).map(x => x.y); return v.length ? v.reduce((p, c) => p + c, 0) / v.length : NaN; }).filter(Number.isFinite);
        const before = edl.shots.map(s => s.colour.lumaBefore); const spread = (a: number[]) => Math.max(...a) - Math.min(...a);
        checks.push(mk('colour_consistency', 'advisory', per.length >= 3 && spread(per) <= Math.max(T.lumaSpreadFloor, T.lumaSpreadImprove * spread(before)), { shotLumaSpreadAfter: +spread(per).toFixed(3), shotLumaSpreadBefore: +spread(before).toFixed(3), shots: per.length, perShotLumaAfter: per.map(v => +v.toFixed(3)) }, `per-shot mean luma range (whole frame) ≤ max(${T.lumaSpreadFloor}, ${T.lumaSpreadImprove}× source-window range)`, 'whole-frame YAVG; burned captions/headline add ≈ +0.01–0.03 to the shots that carry them'));
      }
    }
    const failed = checks.filter(c => c.severity === 'blocker' && c.status === 'fail').map(c => c.id);
    return { schema: 'oge.edit_qc.v1', file: inp.file, platform: inp.platform, aspect, probe, thresholds: QC_THRESHOLDS, checks, pass: failed.length === 0 && checks.some(c => c.status === 'pass'), failed, specStatus: 'UNVERIFIED', ms: Date.now() - t0 };
  } finally { rd.cleanup(); }
}
void FFPROBE;
