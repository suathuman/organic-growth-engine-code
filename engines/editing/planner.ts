/**
 * EDL planner: content objective + analysed sources (+ beat grid) → Edit Decision List. Pure and deterministic
 * (seeded PRNG; same inputs ⇒ byte-identical EDL JSON). Every creative decision is heuristic and logged in `decisions`.
 *
 *  1. Rights gate (music) – refuses to plan with a track lacking a complete, matching licence.
 *  2. Cut plan – shot lengths per style; with music, cuts snap to beats (frame-rounded; a 30 fps grid bounds the snap error at 16.7 ms).
 *  3. Candidate windows per source – never cross a source scene cut; reject black / blurry / mostly-frozen windows.
 *  4. Scoring – percentile-normalised motion, sharpness, subject (face / saliency concentration), saturation, steadiness × style weights.
 *  5. Sequencing – hook-first (best window in slot 0, inside the hook window), no same-source repeat, no reuse of a source region, no near-duplicate
 *     frames, visually distinct cuts (dHash) so a cut is actually a cut (and detectable by QC).
 *  6. Reframe – subject-aware crop (face centre, else saliency centre), or blurred-pad when a crop would discard most of the frame.
 *  7. Colour – per-shot eq towards a target blended from the style look and the median of the selected shots (look consistency).
 *  8. Captions / dialogue / SFX / music mix parameters / export spec.
 */
import { createHash } from 'node:crypto';
import { analyzeSource, type SourceAnalysis, type Sample } from './analysis.js';
import { detectBeats, assertMusicCleared, type BeatGrid } from './music.js';
import { FPS, PLATFORM_SPECS, RESOLUTION, STYLE_SPECS, safeBoxPx, type Aspect, type StyleSpec, type Transition } from './specs.js';
import { buildCues, charsPerLine, type WordT } from './captions.js';
import type { Colour, Cue, DialoguePiece, Decision, Edl, EdlShot, Objective, PlannedCut, Reframe, SfxEvent, ShotScore } from './types.js';
import { planLabel, textSafeBelowLabel } from './label.js';

// ------------------------------------------------------------------------------------------------------------------ utils
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)]! : 0; };
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const r3 = (x: number) => +x.toFixed(3);
export function hamming(a: string, b: string): number { let d = 0; for (let i = 0; i < a.length; i++) { let x = parseInt(a[i]!, 16) ^ parseInt(b[i]!, 16); while (x) { d += x & 1; x >>= 1; } } return d; }
function pctRank(sorted: number[], v: number) { if (!sorted.length) return 0.5; let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m]! < v) lo = m + 1; else hi = m; } return lo / sorted.length; }

// ------------------------------------------------------------------------------------------------------ cut plan
export interface CutPlan { boundaries: number[]; kinds: Transition[]; xfadeFrames: number[]; beatSnapped: number }
export function planCuts(totalFrames: number, ss: StyleSpec, beatFrames: number[] | null, rand: () => number): CutPlan {
  const minF = Math.ceil(ss.shotMinS * FPS), maxF = Math.floor(ss.shotMaxS * FPS), tgt = ss.shotTargetS * FPS;
  const b: number[] = []; let cur = 0, snapped = 0;
  for (;;) {
    const remaining = totalFrames - cur;
    if (remaining <= maxF * 1.15 && remaining >= minF) break;
    if (remaining < minF) { if (b.length && cur - (b.at(-2) ?? 0) + remaining <= maxF * 1.4) b.pop(); break; }
    const ideal = cur + tgt * (0.7 + 0.6 * rand()); let next: number | null = null;
    if (beatFrames) {
      let bestD = Infinity;
      for (const bf of beatFrames) if (bf >= cur + minF && bf <= cur + maxF && totalFrames - bf >= minF) { const d = Math.abs(bf - ideal); if (d < bestD) { bestD = d; next = bf; } }
      if (next !== null) snapped++;
    }
    if (next === null) next = clamp(Math.round(ideal), cur + minF, Math.min(cur + maxF, totalFrames - minF));
    if (next <= cur) break;
    b.push(next); cur = next;
  }
  const kinds: Transition[] = [], xf: number[] = []; let tcount = 0;
  b.forEach((_, i) => {
    const xs = ss.transitions.filter(t => t !== 'cut');
    if (ss.xfadeEvery > 0 && xs.length && (i + 1) % ss.xfadeEvery === 0) { kinds.push(xs[tcount++ % xs.length]!); xf.push(even(ss.xfadeS * FPS)); } else { kinds.push('cut'); xf.push(0); }
  });
  return { boundaries: b, kinds, xfadeFrames: xf, beatSnapped: snapped };
}

// ------------------------------------------------------------------------------------------------------ windows
interface Pool { rank: { motion: number[]; sharp: number[]; sat: number[]; mstd: number[] } }
interface Win { src: SourceAnalysis; t0: number; len: number; feat: WinFeat; score: ShotScore }
interface WinFeat { motion: number; sharp: number; sat: number; luma: number; mstd: number; faceFrac: number; conc: number; cx: number; cy: number; basis: 'face' | 'saliency'; first: Sample; last: Sample; n: number }

function samplesIn(s: SourceAnalysis, t0: number, t1: number): Sample[] { return s.features.samples.filter(x => x.t >= t0 - 1e-6 && x.t <= t1 + 1e-6); }
function badSampleSet(s: SourceAnalysis) { return s.features.samples.map(x => x.black || x.sharp < 30); }

/** Window validity: no scene cut inside (±0.08 s margin), no black/blurry sample, ≤ 40 % frozen samples, at least 2 samples. */
function windowFeat(s: SourceAnalysis, t0: number, len: number, bad: boolean[]): WinFeat | null {
  const t1 = t0 + len;
  if (t1 > s.durationS - 0.04 || t0 < 0) return null;
  if (s.cutsS.some(c => c > t0 - 0.08 && c < t1 + 0.08)) return null;
  const idx0 = Math.ceil(t0 * s.features.sample_fps - 1e-6), idx1 = Math.floor(t1 * s.features.sample_fps + 1e-6);
  const sm = s.features.samples.slice(idx0, idx1 + 1); if (sm.length < 2) return null;
  for (let i = idx0; i <= idx1; i++) if (bad[i]) return null;
  if (sm.filter(x => x.frozen).length > 0.4 * sm.length) return null;
  const faces = sm.filter(x => x.face); const faceFrac = faces.length / sm.length;
  const useFace = faceFrac >= 0.3;
  const cx = useFace ? mean(faces.map(x => x.face!.cx)) : mean(sm.map(x => x.sal.cx)), cy = useFace ? mean(faces.map(x => x.face!.cy)) : mean(sm.map(x => x.sal.cy));
  const mo = sm.map(x => x.motion ?? 0).slice(1); const mm = mean(mo);
  return { motion: mm, sharp: mean(sm.map(x => x.sharp)), sat: mean(sm.map(x => x.sat)), luma: mean(sm.map(x => x.luma)), mstd: Math.sqrt(mean(mo.map(v => (v - mm) ** 2))), faceFrac,
    conc: mean(sm.map(x => x.sal.conc)), cx, cy, basis: useFace ? 'face' : 'saliency', first: sm[0]!, last: sm.at(-1)!, n: sm.length };
}
function buildPool(srcs: SourceAnalysis[]): Pool {
  const all = srcs.flatMap(s => s.features.samples.filter(x => !x.black));
  const sort = (f: (x: Sample) => number) => all.map(f).sort((a, b) => a - b);
  return { rank: { motion: sort(x => Math.log(1e-4 + (x.motion ?? 0))), sharp: sort(x => Math.log(1 + x.sharp)), sat: sort(x => x.sat), mstd: [] } };
}
function scoreWin(f: WinFeat, ss: StyleSpec, pool: Pool): ShotScore {
  const motion = pctRank(pool.rank.motion, Math.log(1e-4 + f.motion)), sharp = pctRank(pool.rank.sharp, Math.log(1 + f.sharp)), sat = pctRank(pool.rank.sat, f.sat);
  const subject = clamp(0.6 * f.faceFrac + 0.4 * f.conc, 0, 1), steady = 1 / (1 + 40 * f.mstd);
  const w = ss.weights;
  // look consistency: windows whose exposure is far from the style's luma target would need heavy correction → penalised at selection time
  const total = w.motion * motion + w.sharp * sharp + w.subject * subject + w.sat * sat + w.steady * steady - 0.9 * Math.max(0, Math.abs(f.luma - ss.grade.lumaTarget) - 0.12);
  return { total: r3(total), motion: r3(motion), sharp: r3(sharp), subject: r3(subject), sat: r3(sat), steady: r3(steady), faceFrac: r3(f.faceFrac) };
}
function candidates(srcs: SourceAnalysis[], len: number, ss: StyleSpec, pool: Pool, bads: Map<string, boolean[]>): Win[] {
  const out: Win[] = [];
  for (const s of srcs) {
    const step = 1 / s.features.sample_fps;
    for (let t0 = 0; t0 + len <= s.durationS; t0 = r3(t0 + step)) {
      const f = windowFeat(s, t0, len, bads.get(s.sha256)!); if (f) out.push({ src: s, t0, len, feat: f, score: scoreWin(f, ss, pool) });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------ reframe / colour
export function computeReframe(srcW: number, srcH: number, W: number, H: number, cx: number, cy: number, basis: 'face' | 'saliency' | 'centre', mode: Objective['reframe'], zoom = 1): Reframe {
  const s = Math.max(W / srcW, H / srcH), vis = (W / (srcW * s * zoom)) * (H / (srcH * s * zoom));
  const bpad = mode === 'blur_pad' || (mode !== 'crop' && vis < 0.4 && zoom === 1);
  if (bpad) return { mode: 'blur_pad', srcW, srcH, zoom: 1, scaledW: W, scaledH: H, cropX: 0, cropY: 0, centre: { cx: 0.5, cy: 0.5, basis: 'centre' }, visibleAreaFrac: 1 };
  const scaledW = even(Math.ceil(srcW * s * zoom)), scaledH = even(Math.ceil(srcH * s * zoom));
  const cropX = Math.round(clamp(cx * scaledW - W / 2, 0, scaledW - W)), cropY = Math.round(clamp(cy * scaledH - H / 2, 0, scaledH - H));
  return { mode: 'crop', srcW, srcH, zoom, scaledW, scaledH, cropX, cropY, centre: { cx: r3(cx), cy: r3(cy), basis }, visibleAreaFrac: r3(vis) };
}
function colourFor(luma: number, sat: number, targetLuma: number, ss: StyleSpec): Colour {
  const g = ss.grade, brightness = clamp(targetLuma - luma, -g.maxBright, g.maxBright);
  const saturation = clamp(g.satTarget / Math.max(sat, 0.04), 1 / g.maxSat, g.maxSat);
  return { lumaBefore: r3(luma), satBefore: r3(sat), brightness: r3(brightness), contrast: g.contrast, saturation: r3(saturation), lumaAfterEst: r3(clamp(luma + brightness, 0, 1)) };
}

// ------------------------------------------------------------------------------------------------------ main
export interface PlanInput { objective: Objective; sources: SourceAnalysis[]; beats: BeatGrid | null; now?: Date }

/** Plans with the style's shot lengths; if the material cannot supply clean windows that long, retries with shorter shots (logged). */
export function buildEdl(inp: PlanInput): Edl {
  let lastErr: unknown;
  for (const scale of [1, 0.75, 0.55, 0.4]) {
    try { const e = buildEdlOnce(inp, scale); if (scale < 1) e.warnings.push(`source material too short/fragmented for style shot lengths: max shot length scaled ×${scale}`); return e; }
    catch (err) { lastErr = err; if (!/no valid window/.test(String(err))) throw err; }
  }
  throw lastErr;
}
function buildEdlOnce(inp: PlanInput, maxScale: number): Edl {
  const obj = inp.objective, plat = PLATFORM_SPECS[obj.platform];
  const base = STYLE_SPECS[obj.style];
  const ss: StyleSpec = maxScale === 1 ? base : { ...base, shotMaxS: Math.max(base.shotMinS * 1.2, base.shotMaxS * maxScale), shotTargetS: Math.min(base.shotTargetS, Math.max(base.shotMinS, base.shotMaxS * maxScale * 0.8)) };
  const decisions: Decision[] = [], warnings: string[] = [];
  const log = (step: string, detail: string) => decisions.push({ step, detail });
  // 1. rights gate
  assertMusicCleared(obj.musicTrack, obj.platform, inp.now);
  if (obj.musicTrack) log('rights', `track ${obj.musicTrack.id} licence ${obj.musicTrack.license?.licenseId} verified for ${obj.platform} (source ${obj.musicTrack.license?.source}, expiry ${obj.musicTrack.license?.expiry})`);
  const aspect: Aspect = obj.aspect ?? plat.defaultAspect;
  if (!plat.aspects.includes(aspect)) throw new Error(`aspect ${aspect} not supported on ${obj.platform}`);
  const { w: W, h: H } = RESOLUTION[aspect];
  if (obj.targetDurationS < plat.minDurationS || obj.targetDurationS > plat.maxDurationS) throw new Error(`target duration ${obj.targetDurationS}s outside ${obj.platform} limits ${plat.minDurationS}-${plat.maxDurationS}s`);
  const seed = obj.seed ?? parseInt(createHash('sha256').update(JSON.stringify([obj.style, obj.targetDurationS, obj.platform, inp.sources.map(s => s.sha256)])).digest('hex').slice(0, 8), 16);
  const rand = rng(seed);
  const safe = safeBoxPx(obj.platform, aspect);

  // sources: dedupe by hash, watermark policy, usable video
  const seen = new Set<string>(); let srcs: SourceAnalysis[] = [];
  for (const s of inp.sources) { if (seen.has(s.sha256)) { log('dedupe', `identical file ${s.path} skipped`); continue; } seen.add(s.sha256); srcs.push(s); }
  const wmFlags = srcs.map(s => ({ source: s.path, flagged: s.watermark.flagged, detail: s.watermark.flagged ? JSON.stringify({ regions: s.watermark.regions.map(r => r.box), text: s.watermark.corner_text }) : '' }));
  if ((obj.watermarkPolicy ?? 'exclude') === 'exclude') {
    for (const s of srcs.filter(s => s.watermark.flagged)) log('watermark', `source ${s.path} FLAGGED (persistent static overlay) → excluded from planning (never auto-cropped)`);
    srcs = srcs.filter(s => !s.watermark.flagged);
  } else for (const s of srcs.filter(s => s.watermark.flagged)) warnings.push(`watermarked source used (policy allow_flagged): ${s.path}`);
  if (!srcs.length) throw new Error('no usable sources after watermark/dedupe filtering');

  const total = Math.round(obj.targetDurationS * FPS);
  const music = obj.musicTrack ? { grid: inp.beats } : null;
  if (obj.musicTrack && !inp.beats) throw new Error('music track given but no beat grid supplied');
  const beatFrames = music?.grid ? music.grid.beats.map(t => Math.round(t * FPS)).filter(f => f > 0 && f < total) : null;

  const pool = buildPool(srcs); const bads = new Map(srcs.map(s => [s.sha256, badSampleSet(s)]));
  const shots: EdlShot[] = []; const dialogue: DialoguePiece[] = []; const used: { sha: string; t0: number; t1: number; hash: string }[] = [];
  let cuts: PlanedCutInternal;

  // ---- UGC speech-driven path -------------------------------------------------------------------------------
  const wantSpeech = obj.captionsFromSpeech;
  const speechSrc = wantSpeech ? [...srcs].filter(s => s.words.length >= 4).sort((a, b) => b.words.length - a.words.length)[0] : undefined;
  let aRoll: { src: SourceAnalysis; s0: number; D: number } | null = null;
  if (wantSpeech && obj.style === 'ugc') {
    if (!speechSrc) throw new Error('ugc captionsFromSpeech needs a source with speech');
    const ws = speechSrc.words.map(w => ({ s: w.start_ms / 1000, e: w.end_ms / 1000, t: w.text }));
    const s0 = Math.max(0, ws[0]!.s - 0.12); let e = ws[0]!.e;
    for (let i = 0; i < ws.length; i++) { const w = ws[i]!, nx = ws[i + 1]; const endHere = Math.min(w.e, nx ? nx.s : w.e); if (endHere - s0 <= obj.targetDurationS + 0.2 && (!nx || nx.s - w.e > 0.05 || /[.!?]$/.test(w.t))) e = Math.max(e, endHere); }
    // end on a sentence/pause boundary at or before target
    const D = Math.min(e - s0, obj.targetDurationS); aRoll = { src: speechSrc, s0, D };
    if (D < obj.targetDurationS * 0.8) warnings.push(`speech A-roll covers only ${D.toFixed(1)} s of the ${obj.targetDurationS} s target`);
    log('a_roll', `speech source ${speechSrc.path}: ${ws.length} words, A-roll [${s0.toFixed(2)}, ${(s0 + D).toFixed(2)}] s, dialogue priority`);
  }
  const totalFrames = aRoll ? Math.round(aRoll.D * FPS) : total;
  const rem = aRoll ? new Set<string>([aRoll.src.sha256]) : new Set<string>();

  // ---- cut plan ----------------------------------------------------------------------------------------------
  let plan: CutPlan;
  if (aRoll) {
    // chunk boundaries at word gaps nearest to the ideal grid so cuts do not slice through a word
    const gaps: number[] = []; const ws = aRoll.src.words.map(w => ({ s: w.start_ms / 1000 - aRoll!.s0, e: w.end_ms / 1000 - aRoll!.s0 }));
    for (let i = 0; i + 1 < ws.length; i++) { const mid = (Math.min(ws[i]!.e, ws[i + 1]!.s) + ws[i + 1]!.s) / 2; if (mid > 0.5 && mid < aRoll.D - 0.5) gaps.push(Math.round(mid * FPS)); }
    plan = planCuts(totalFrames, ss, gaps.length ? gaps : null, rand);
  } else plan = planCuts(totalFrames, ss, beatFrames, rand);
  const B = plan.boundaries; const nShots = B.length + 1;
  log('cut_plan', `${nShots} shots, target ${ss.shotTargetS}s (min ${ss.shotMinS}, max ${ss.shotMaxS}); ${beatFrames ? `${plan.beatSnapped}/${B.length} cuts snapped to beat grid (${inp.beats!.bpm} BPM)` : aRoll ? 'cuts placed in word gaps' : 'no music → free cut timing'}; transitions: ${plan.kinds.filter(k => k !== 'cut').length} xfade`);
  cuts = { B, kinds: plan.kinds, xf: plan.xfadeFrames };
  const seg = (i: number) => {   // [S,E) on the timeline incl. half transitions
    const dIn = i > 0 ? cuts.xf[i - 1]! : 0, dOut = i < B.length ? cuts.xf[i]! : 0;
    const S = i === 0 ? 0 : B[i - 1]! - dIn / 2, E = i === B.length ? totalFrames : B[i]! + dOut / 2; return { S, E, len: E - S };
  };

  // ---- shot selection ----------------------------------------------------------------------------------------
  const cachePool = new Map<string, Win[]>();
  const cand = (frames: number, pool_: SourceAnalysis[]) => { const k = `${frames}|${pool_.map(x => x.sha256.slice(0, 6)).join(',')}`; if (!cachePool.has(k)) cachePool.set(k, candidates(pool_, frames / FPS + 0.04, ss, pool, bads)); return cachePool.get(k)!; };
  let prev: { win: Win | null; sha: string; lastHash: string } | null = null; const hookBest: { id: string; total: number }[] = [];
  const DIST_MIN = 14, NEAR_DUP = 8;
  const bPool = srcs.filter(s => !rem.has(s.sha256)); const mainPool = aRoll ? (bPool.length ? bPool : srcs) : srcs;
  let relaxed = 0;
  const chosen: (Win | { aRoll: true; start: number; frames: number })[] = [];
  const gapS = obj.minSourceGapS ?? 1.5;
  for (let i = 0; i < nShots; i++) {
    const { len } = seg(i);
    const isA = aRoll && (i % 2 === 0);
    if (isA) {   // A-roll shot: continuous with its audio
      const { S } = seg(i); const t0 = aRoll!.s0 + S / FPS; const f = windowFeat(aRoll!.src, Math.max(0, t0), len / FPS + 0.04, bads.get(aRoll!.src.sha256)!);
      const win: Win = { src: aRoll!.src, t0, len: len / FPS, feat: f ?? { motion: 0, sharp: 100, sat: 0.2, luma: 0.4, mstd: 0, faceFrac: 0, conc: 0.5, cx: 0.5, cy: 0.45, basis: 'saliency', first: aRoll!.src.features.samples[Math.floor(t0 * 4)]!, last: aRoll!.src.features.samples[Math.floor(t0 * 4)]!, n: 1 }, score: f ? scoreWin(f, ss, pool) : { total: 0, motion: 0, sharp: 0, subject: 0, sat: 0, steady: 0, faceFrac: 0 } };
      if (!f) warnings.push(`A-roll window at ${t0.toFixed(2)}s contains a cut/blur/black sample (kept: continuous with dialogue)`);
      chosen.push(win); prev = { win, sha: win.src.sha256, lastHash: win.feat.last.dhash }; continue;
    }
    let pick: Win | null = null;
    for (const level of [0, 1, 2, 3]) {
      const list = cand(len, mainPool).filter(w => {
        const hasOverlap = used.some(u => u.sha === w.src.sha256 && w.t0 < u.t1 + gapS * (level >= 2 ? 0 : 1) && w.t0 + w.len > u.t0 - gapS * (level >= 2 ? 0 : 1));
        if (hasOverlap) return false;
        if (used.some(u => hamming(u.hash, w.feat.first.dhash) <= NEAR_DUP && level < 3)) return false;       // near-duplicate frame of an already used shot
        if (prev && level < 1 && hamming(prev.lastHash, w.feat.first.dhash) < DIST_MIN) return false;        // cut must be visually distinct
        if (prev && level < 2 && prev.sha === w.src.sha256 && mainPool.length > 1) return false;               // no jump to the same source/shot
        return true;
      });
      if (!list.length) { relaxed++; continue; }
      const sc = (w: Win) => w.score.total - 0.08 * used.filter(u => u.sha === w.src.sha256).length - (prev && prev.sha === w.src.sha256 ? 0.3 : 0)
        + (i === 0 ? 0 : 0) + (w.feat.faceFrac > 0 && prev?.win && prev.win.feat.faceFrac > 0.5 ? -0.05 : 0);
      list.sort((a, b) => sc(b) - sc(a) || a.src.sha256.localeCompare(b.src.sha256) || a.t0 - b.t0);
      pick = list[0]!; if (level > 0) log('relax', `shot ${i}: constraints relaxed to level ${level}`);
      break;
    }
    if (!pick) throw new Error(`no valid window for shot ${i} (${(len / FPS).toFixed(2)} s) — sources too short/blurry/black`);
    chosen.push(pick); used.push({ sha: pick.src.sha256, t0: pick.t0, t1: pick.t0 + pick.len, hash: pick.feat.first.dhash }); prev = { win: pick, sha: pick.src.sha256, lastHash: pick.feat.last.dhash };
  }
  // hook-first: if the globally best window of slot-0 length scores higher than slot 0's pick and is unused, swap it in
  if (!aRoll && nShots) {
    const l0 = seg(0).len, best = cand(l0, mainPool).sort((a, b) => b.score.total - a.score.total || a.t0 - b.t0)[0];
    const cur = chosen[0] as Win;
    if (best && best.score.total > cur.score.total + 1e-9 && !used.slice(1).some(u => u.sha === best.src.sha256 && best.t0 < u.t1 + gapS && best.t0 + best.len > u.t0 - gapS) && !used.slice(1).some(u => hamming(u.hash, best.feat.first.dhash) <= NEAR_DUP) && (!chosen[1] || hamming((chosen[1] as Win).feat.first.dhash, best.feat.last.dhash) >= DIST_MIN)) {
      log('hook', `slot 0 replaced by strongest window (${best.score.total} > ${cur.score.total}) from ${best.src.path} @${best.t0}s`); chosen[0] = best; used[0] = { sha: best.src.sha256, t0: best.t0, t1: best.t0 + best.len, hash: best.feat.first.dhash };
    }
  }
  void hookBest;
  if (relaxed) log('relax_summary', `${relaxed} constraint-relaxation passes were needed`);

  // ---- colour targets + reframe --------------------------------------------------------------------------------
  const lumaMed = median((chosen as Win[]).map(w => w.feat.luma));
  const lumaTarget = 0.5 * ss.grade.lumaTarget + 0.5 * lumaMed;
  log('colour', `target luma ${lumaTarget.toFixed(3)} = ½·style(${ss.grade.lumaTarget}) + ½·median selected(${lumaMed.toFixed(3)}); saturation → ${ss.grade.satTarget}`);
  for (let i = 0; i < nShots; i++) {
    const w = chosen[i] as Win, { S, len } = seg(i); const p = w.src.probe;
    const zoom = 1;
    const reframe = computeReframe(p.width, p.height, W, H, w.feat.cx, w.feat.cy, w.feat.basis, obj.reframe, zoom);
    const colour = colourFor(w.feat.luma, w.feat.sat, lumaTarget, ss);
    const speech = w.src.words.some(x => x.start_ms / 1000 >= w.t0 && x.end_ms / 1000 <= w.t0 + w.len + 0.05);
    shots.push({ id: `s${String(i).padStart(2, '0')}`, role: aRoll ? (i % 2 === 0 ? 'a_roll' : 'b_roll') : 'main', source: w.src.path, sourceSha: w.src.sha256, srcStartS: r3(w.t0),
      tlStartFrame: S, frames: len, transitionOut: i < B.length && cuts.kinds[i] !== 'cut' ? { kind: cuts.kinds[i]!, frames: cuts.xf[i]! } : null, reframe, colour, score: w.score, hasSpeech: speech });
    log('shot', `${shots[i]!.id} ${(len / FPS).toFixed(2)}s ← ${w.src.path.split('/').pop()} @${w.t0.toFixed(2)}s score ${w.score.total} (motion ${w.score.motion}, sharp ${w.score.sharp}, subject ${w.score.subject}) ${reframe.mode}${reframe.mode === 'crop' ? ` centre ${reframe.centre.basis}(${reframe.centre.cx},${reframe.centre.cy})` : ''}`);
  }

  // ---- cuts vs beats ------------------------------------------------------------------------------------------
  const cutList: PlannedCut[] = B.map((f, i) => {
    const t = f / FPS; let bt: number | null = null, err: number | null = null;
    if (inp.beats) { bt = inp.beats.beats.reduce((a, c) => (Math.abs(c - t) < Math.abs(a - t) ? c : a), inp.beats.beats[0]!); err = Math.round((t - bt) * 1000); }
    return { frame: f, t: r3(t), kind: cuts.kinds[i]!, beatT: bt === null ? null : r3(bt), beatErrMs: err };
  });

  // ---- dialogue + captions ------------------------------------------------------------------------------------
  const words: WordT[] = [];
  if (aRoll) {
    dialogue.push({ source: aRoll.src.path, sourceSha: aRoll.src.sha256, srcStartS: r3(aRoll.s0), durS: r3(aRoll.D), tlStartS: 0 });
    for (const w of aRoll.src.words) { const a = w.start_ms / 1000 - aRoll.s0, b = w.end_ms / 1000 - aRoll.s0; if (a >= -0.01 && b <= aRoll.D + 0.15) words.push({ startS: Math.max(0, a), endS: Math.min(aRoll.D, b), text: w.text }); }
  } else if (wantSpeech) {
    for (const sh of shots) {
      const w = (chosen[shots.indexOf(sh)] as Win); const inWin = w.src.words.filter(x => x.start_ms / 1000 >= w.t0 - 0.02 && x.end_ms / 1000 <= w.t0 + sh.frames / FPS + 0.1);
      if (inWin.length < 2) continue;
      const tl0 = sh.tlStartFrame / FPS; dialogue.push({ source: sh.source, sourceSha: sh.sourceSha, srcStartS: sh.srcStartS, durS: r3(sh.frames / FPS), tlStartS: r3(tl0) });
      for (const x of inWin) words.push({ startS: tl0 + x.start_ms / 1000 - w.t0, endS: tl0 + x.end_ms / 1000 - w.t0, text: x.text });
    }
  }
  const durationS = totalFrames / FPS;
  const size = Math.round(H * ss.caption.sizeFrac * (W > H ? 1.15 : 1));
  const maxChars = charsPerLine(safe.right - safe.left, size, ss.caption.uppercase);
  const captions: Cue[] = obj.captionsFromSpeech ? buildCues(words, ss, maxChars, durationS) : [];
  if (obj.captionsFromSpeech) log('captions', `${words.length} words → ${captions.length} cues (≤${ss.caption.maxWordsPerCue} words, ≤${maxChars} chars/line, ${ss.caption.maxLines} lines), dialogue priority: ${dialogue.length} piece(s)`);
  const headline: Edl['headline'] = [];
  if (obj.headline) headline.push({ text: obj.headline, startS: 0.2, endS: Math.min(durationS, Math.max(1.6, obj.hookWindowS + 0.5)) });
  if (obj.cta && durationS > 4) headline.push({ text: obj.cta, startS: r3(durationS - 2.2), endS: r3(durationS - 0.1) });

  // ---- SFX ----------------------------------------------------------------------------------------------------
  const sfx: SfxEvent[] = []; const wantSfx = obj.sfx ?? ss.sfx !== 'none';
  if (wantSfx) {
    if (ss.sfx === 'hit_on_cut') for (const c of cutList) if (c.kind === 'cut') sfx.push({ kind: 'hit', atS: c.t, gainDb: -13 });
    if (ss.sfx === 'whoosh_on_xfade') for (const c of cutList) if (c.kind !== 'cut') sfx.push({ kind: 'whoosh', atS: r3(Math.max(0, c.t - 0.25)), gainDb: -16 });
    if (!sfx.length && ss.sfx === 'none') for (const c of cutList.filter((_, k) => k % 2 === 0)) sfx.push({ kind: 'hit', atS: c.t, gainDb: -16 });
  }

  const mus = obj.musicTrack ? { trackId: obj.musicTrack.id, path: obj.musicTrack.path, startS: 0, gainDb: ss.musicGainDb, duckDb: ss.duckDb, fadeOutS: 1, bpm: inp.beats?.bpm ?? null, license: obj.musicTrack.license ?? null } : null;
  if (!mus && !dialogue.length) warnings.push('no music and no dialogue: export would be silent');
  const bitrate = Math.min(plat.maxVideoKbps, aspect === '16:9' ? 12_000 : 8_000);
  const { musicTrack, ...objRest } = obj; void musicTrack;
  // burned-in Dramatisation plate over AI shots; captions/headline move below the plate's strip
  const label = obj.dramatisationLabel?.aiSourceShas.length ? planLabel(shots, aspect, obj.dramatisationLabel.aiSourceShas) : null;
  if (obj.dramatisationLabel) log('label', label ? `Dramatisation plate over ${label.aiShots.length} AI shot(s) in ${label.spans.length} span(s) at [${label.rect.x},${label.rect.y} ${label.rect.w}x${label.rect.h}]` : 'no AI source shot in the cut: no plate');
  return {
    schema: 'oge.edl.v1', objective: { ...objRest, musicTrackId: obj.musicTrack?.id ?? null }, platform: obj.platform, aspect, width: W, height: H, fps: FPS, totalFrames, durationS: r3(durationS),
    specStatus: 'UNVERIFIED', shots, cuts: cutList, dialogue, captions, headline, music: mus, sfx, audio: { targetLufs: plat.loudnessLufs, truePeakDbtp: plat.truePeakDbtp },
    export: { videoCodec: 'libx264', profile: 'high', pixFmt: 'yuv420p', crf: 20, maxrateKbps: bitrate, audioKbps: plat.audioKbps, faststart: true, maxBytes: plat.maxBytes },
    beat: inp.beats ? { bpm: inp.beats.bpm, phaseS: inp.beats.phaseS, beatCount: inp.beats.beats.length, synced: !!beatFrames && !aRoll } : null, safeZone: label ? textSafeBelowLabel(safe, label.rect) : safe, watermarkFlags: wmFlags, decisions, warnings, label,
  };
}
interface PlanedCutInternal { B: number[]; kinds: Transition[]; xf: number[] }

/** Analyse sources (cached) + detect beats, then plan. */
export async function planEdit(objective: Objective, sourcePaths: string[], now?: Date): Promise<{ edl: Edl; sources: SourceAnalysis[]; beats: BeatGrid | null }> {
  assertMusicCleared(objective.musicTrack, objective.platform, now);      // refuse before spending any analysis time
  const sources: SourceAnalysis[] = []; for (const p of sourcePaths) sources.push(await analyzeSource(p, { noWords: !objective.captionsFromSpeech }));
  const beats = objective.musicTrack ? await detectBeats(objective.musicTrack.path) : null;
  return { edl: buildEdl({ objective, sources, beats, now }), sources, beats };
}
export const edlHash = (e: Edl) => createHash('sha256').update(JSON.stringify({ ...e, decisions: undefined })).digest('hex').slice(0, 16);
