/**
 * Renderer: EDL → one video filter graph (shots, reframe, colour, xfade/concat, burned ASS captions + headline) encoded to a
 * silent H.264 intermediate, one audio graph (dialogue, sidechain-ducked music, SFX) → loudness-targeted master, then a mux with
 * `+faststart`. Deterministic (bitexact flags, no timestamps, EDL-only inputs). The loudness stage MEASURES instead of trusting
 * single-pass loudnorm: it measures the mix, applies static gain + a limiter, encodes AAC, re-measures the ENCODED file and corrects
 * (≤ 4 iterations) until integrated loudness is within ±0.3 LU of target and true peak ≤ target − 0.3 dB. Child processes are
 * process-group killed on timeout. Only its own run directory is cleaned.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, RunDir, ensureDir, FONT_SRC, run, ffmpeg, runOk } from './proc.js';
import { assertMusicCleared } from './music.js';
import { buildAss } from './captions.js';
import { synthSfx } from './synth.js';
import { STYLE_SPECS, type Style } from './specs.js';
import type { Edl, EdlShot } from './types.js';
import { materializeLabel, overlayFilter, type LabelMeta } from './label.js';

export interface Loudness { integrated: number | null; truePeak: number | null; lra: number | null }
export interface RenderResult { out: string; durationS: number; graph: string; ass: string; loudnessIterations: { iter: number; gainDb: number; ceilingDb: number; integrated: number | null; truePeak: number | null }[]; label: LabelMeta | null; timingsMs: Record<string, number>; dialogueGainDb: number[]; musicGainDb: number | null }

export async function measureLoudness(file: string, timeoutMs = 120_000): Promise<Loudness> {
  const r = await run(FFMPEG, ['-hide_banner', '-nostdin', '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { timeoutMs });
  if (r.code !== 0) return { integrated: null, truePeak: null, lra: null };
  const sum = r.stderr.slice(r.stderr.lastIndexOf('Summary:'));
  const num = (re: RegExp) => { const m = re.exec(sum); return m ? Number(m[1]) : null; };
  const I = num(/I:\s+(-?[0-9.]+|-inf)\s+LUFS/), TP = num(/True peak:[\s\S]*?Peak:\s+(-?[0-9.]+|-inf)\s+dBFS/), LRA = num(/LRA:\s+(-?[0-9.]+)\s+LU/);
  return { integrated: Number.isFinite(I) ? I : null, truePeak: Number.isFinite(TP) ? TP : null, lra: LRA };
}

const f = (x: number) => x.toFixed(6);
function shotChain(i: number, s: EdlShot, W: number, H: number): string {
  const c = s.colour, eq = `eq=brightness=${c.brightness}:contrast=${c.contrast}:saturation=${c.saturation}`;
  const tail = `format=yuv420p,tpad=stop_mode=clone:stop_duration=2,trim=end_frame=${s.frames},setpts=PTS-STARTPTS`;
  if (s.reframe.mode === 'crop') {
    const r = s.reframe;
    return `[${i}:v]fps=30,scale=${r.scaledW}:${r.scaledH}:flags=bicubic,crop=${W}:${H}:${r.cropX}:${r.cropY},setsar=1,${eq},${tail}[v${i}]`;
  }
  return `[${i}:v]fps=30,${eq},split=2[a${i}][b${i}];[a${i}]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=24:3,eq=brightness=-0.08[bg${i}];` +
    `[b${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg${i}];[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2,setsar=1,${tail}[v${i}]`;
}
export function buildVideoGraph(edl: Edl, hasAss: boolean): string {
  const W = edl.width, H = edl.height, parts: string[] = edl.shots.map((s, i) => shotChain(i, s, W, H));
  let cur = 'v0', L = edl.shots[0]!.frames;
  for (let i = 1; i < edl.shots.length; i++) {
    const prev = edl.shots[i - 1]!, nxt = edl.shots[i]!, lab = `c${i}`;
    if (prev.transitionOut) { const d = prev.transitionOut.frames; parts.push(`[${cur}][v${i}]xfade=transition=${prev.transitionOut.kind}:duration=${f(d / 30)}:offset=${f((L - d) / 30)}[${lab}]`); L += nxt.frames - d; }
    else { parts.push(`[${cur}][v${i}]concat=n=2:v=1:a=0[${lab}]`); L += nxt.frames; }
    cur = lab;
  }
  if (L !== edl.totalFrames) throw new Error(`EDL frame accounting broken: graph ${L} ≠ totalFrames ${edl.totalFrames}`);
  // the Dramatisation plate goes on AFTER captions/headline, so no text can cover it (input index = shots.length, a looped PNG)
  if (edl.label) parts.push(`[${cur}]${hasAss ? 'ass=captions.ass:fontsdir=fonts,' : ''}fps=30[base]`, `[${edl.shots.length}:v]format=rgba[lab]`, `[base][lab]${overlayFilter(edl.label)},format=yuv420p[vout]`);
  else parts.push(`[${cur}]${hasAss ? 'ass=captions.ass:fontsdir=fonts,' : ''}fps=30,format=yuv420p[vout]`);
  return parts.join(';\n');
}

async function integrated(file: string, ss?: number, t?: number): Promise<number | null> {
  const r = await run(FFMPEG, ['-hide_banner', '-nostdin', ...(ss !== undefined ? ['-ss', String(ss), '-t', String(t)] : []), '-i', file, '-map', '0:a:0', '-af', 'ebur128', '-f', 'null', '-'], { timeoutMs: 120_000 });
  const m = /I:\s+(-?[0-9.]+)\s+LUFS/.exec(r.stderr.slice(r.stderr.lastIndexOf('Summary:'))); return m ? Number(m[1]) : null;
}

export async function renderEdl(edl: Edl, outFile: string, opts: { keepWork?: boolean; now?: Date; runDir?: RunDir; timeoutMs?: number; stemsDir?: string } = {}): Promise<RenderResult> {
  if (edl.music) assertMusicCleared({ id: edl.music.trackId, path: edl.music.path, title: '', license: edl.music.license }, edl.platform, opts.now);
  const rd = opts.runDir ?? new RunDir('edit', 1024 ** 3); const tm: Record<string, number> = {}; const T = opts.timeoutMs ?? 900_000;
  const t0 = Date.now(); const tick = (k: string) => { tm[k] = Date.now() - t0 - Object.values(tm).reduce((a, b) => a + b, 0); };
  try {
    const style = STYLE_SPECS[edl.objective.style as Style];
    if (fs.existsSync(outFile)) throw new Error(`refusing to overwrite existing file ${outFile}`);
    ensureDir(path.dirname(outFile)); ensureDir(rd.p('fonts')); fs.copyFileSync(FONT_SRC, rd.p('fonts', 'Arial Bold.ttf'));
    const hasAss = edl.captions.length > 0 || edl.headline.length > 0;
    let assText = '';
    if (hasAss) { assText = buildAss({ width: edl.width, height: edl.height, safe: edl.safeZone, style, cues: edl.captions, headline: edl.headline }).ass; fs.writeFileSync(rd.p('captions.ass'), assText); }
    // ---------------- video
    const graph = buildVideoGraph(edl, hasAss);
    const vArgs: string[] = [];
    for (const s of edl.shots) vArgs.push('-ss', String(s.srcStartS), '-t', f(s.frames / 30 + 0.25), '-i', s.source);
    const label = edl.label ? (await materializeLabel(edl.label, { width: edl.width, height: edl.height }, rd.dir)) : null;
    if (label) vArgs.push('-loop', '1', '-framerate', '30', '-i', label.png);
    await ffmpeg([...vArgs, '-filter_complex', graph, '-map', '[vout]', '-an', '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'medium', '-crf', String(edl.export.crf), '-maxrate', `${edl.export.maxrateKbps}k`, '-bufsize', `${edl.export.maxrateKbps * 2}k`,
      '-pix_fmt', 'yuv420p', '-r', '30', '-g', '60', '-bf', '2', '-frames:v', String(edl.totalFrames), '-fflags', '+bitexact', '-flags:v', '+bitexact', '-map_metadata', '-1', 'video.mp4'], { cwd: rd.dir, timeoutMs: T });
    tick('video');
    // ---------------- audio
    const total = edl.totalFrames / 30; const dialogueGainDb: number[] = []; let musicGainDb: number | null = null;
    const stemMaps: string[] = [];
    const aIn: string[] = [], aParts: string[] = []; let idx = 0; const mixLabels: string[] = [];
    const fmt = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
    let musLabel: string | null = null;
    if (edl.music) {
      const ml = await integrated(edl.music.path); musicGainDb = ml === null ? 0 : Math.max(-20, Math.min(20, -14 - ml)) + edl.music.gainDb;
      aIn.push('-ss', String(edl.music.startS), '-t', f(total + 0.5), '-i', edl.music.path);
      aParts.push(`[${idx}:a]${fmt},volume=${musicGainDb.toFixed(2)}dB,afade=t=out:st=${f(Math.max(0, total - edl.music.fadeOutS))}:d=${edl.music.fadeOutS},apad=whole_dur=${f(total)},atrim=0:${f(total)},asetpts=PTS-STARTPTS[mus]`);
      musLabel = 'mus'; idx++;
    }
    let dlgLabel: string | null = null;
    if (edl.dialogue.length) {
      const labs: string[] = [];
      for (const [k, d] of edl.dialogue.entries()) {
        const li = await integrated(d.source, d.srcStartS, d.durS); const g = li === null ? 0 : Math.max(-12, Math.min(24, -16 - li)); dialogueGainDb.push(+g.toFixed(2));
        aIn.push('-ss', String(d.srcStartS), '-t', f(d.durS), '-i', d.source);
        aParts.push(`[${idx}:a]${fmt},volume=${g.toFixed(2)}dB,atrim=0:${f(d.durS)},asetpts=PTS-STARTPTS,afade=t=in:d=0.01,afade=t=out:st=${f(Math.max(0, d.durS - 0.03))}:d=0.03,adelay=${Math.round(d.tlStartS * 1000)}:all=1[dl${k}]`);
        labs.push(`[dl${k}]`); idx++;
      }
      aParts.push(labs.length > 1 ? `${labs.join('')}amix=inputs=${labs.length}:normalize=0:duration=longest,apad=whole_dur=${f(total)},atrim=0:${f(total)}[dlg]` : `${labs[0]}apad=whole_dur=${f(total)},atrim=0:${f(total)}[dlg]`);
      dlgLabel = 'dlg';
    }
    if (musLabel && dlgLabel) {
      const ratio = Math.max(2, 1 / (1 - Math.min(0.92, (edl.music!.duckDb) / 24)));   // speech sits ≈ 24 dB above the −38 dB threshold → reduction ≈ duckDb
      const stems = !!opts.stemsDir;   // optional measurement stems: music before/after ducking (used to MEASURE the ducking depth in tests)
      aParts.push(`[dlg]asplit=2[dlgm][dlgsc]`, stems ? `[mus]asplit=2[mus_a][mus_raw]` : `[mus]anull[mus_a]`, `[mus_a][dlgsc]sidechaincompress=threshold=0.0126:ratio=${ratio.toFixed(2)}:attack=15:release=350:makeup=1[musd0]`);
      aParts.push(stems ? `[musd0]asplit=2[musd][musd_stem]` : `[musd0]anull[musd]`);
      mixLabels.push('[musd]', '[dlgm]');
      if (stems) stemMaps.push('-map', '[mus_raw]', '-c:a', 'pcm_s16le', 'stem_music_raw.wav', '-map', '[musd_stem]', '-c:a', 'pcm_s16le', 'stem_music_ducked.wav');
    } else { if (musLabel) mixLabels.push('[mus]'); if (dlgLabel) mixLabels.push('[dlg]'); }
    if (edl.sfx.length) {
      const sf = await synthSfx(rd.dir);
      for (const [k, e] of edl.sfx.slice(0, 40).entries()) {
        aIn.push('-i', e.kind === 'hit' ? sf.hit : sf.whoosh);
        aParts.push(`[${idx}:a]${fmt},volume=${e.gainDb}dB,adelay=${Math.round(e.atS * 1000)}:all=1[sx${k}]`); mixLabels.push(`[sx${k}]`); idx++;
      }
    }
    const iters: RenderResult['loudnessIterations'] = [];
    const mux = async (aSrc: string | null, name: string) => {
      const base = ['-i', 'video.mp4', ...(aSrc ? ['-i', aSrc] : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'])];
      await ffmpeg([...base, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', `${edl.export.audioKbps}k`, '-ar', '48000', '-ac', '2', '-t', f(total), '-movflags', '+faststart', '-fflags', '+bitexact', '-map_metadata', '-1', name], { cwd: rd.dir, timeoutMs: T });
    };
    if (!mixLabels.length) { await mux(null, 'final.mp4'); }
    else {
      aParts.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:normalize=0:duration=longest,atrim=0:${f(total)},asetpts=PTS-STARTPTS[mix]`);
      await ffmpeg([...aIn, '-filter_complex', aParts.join(';\n'), '-map', '[mix]', '-c:a', 'pcm_f32le', 'mix.wav', ...stemMaps], { cwd: rd.dir, timeoutMs: T });
      tick('audio_mix');
      const m0 = await measureLoudness(rd.p('mix.wav')); if (m0.integrated === null) throw new Error('mix has no measurable loudness (silent mix)');
      let gain = edl.audio.targetLufs - m0.integrated, ceil = -2.0 - 0.2;
      for (let it = 1; it <= 5; it++) {
        const lin = Math.pow(10, ceil / 20).toFixed(4);
        await ffmpeg(['-i', 'mix.wav', '-af', `volume=${gain.toFixed(3)}dB,alimiter=limit=${lin}:attack=3:release=40:level=false`, '-c:a', 'pcm_f32le', 'master.wav'], { cwd: rd.dir, timeoutMs: T });
        await mux('master.wav', 'final.mp4');
        const m = await measureLoudness(rd.p('final.mp4')); iters.push({ iter: it, gainDb: +gain.toFixed(3), ceilingDb: +ceil.toFixed(2), integrated: m.integrated, truePeak: m.truePeak });
        if (m.integrated === null) throw new Error('encoded output has no measurable loudness');
        const dI = edl.audio.targetLufs - m.integrated, tpOver = (m.truePeak ?? -99) - (edl.audio.truePeakDbtp - 0.3);
        if (Math.abs(dI) <= 0.3 && tpOver <= 0) break;
        if (tpOver > 0) ceil -= tpOver + 0.1;
        gain += dI * 0.9 + (tpOver > 0 ? 0.3 : 0);
      }
      tick('audio_loudness');
    }
    fs.copyFileSync(rd.p('final.mp4'), outFile); tick('mux');
    if (opts.stemsDir) for (const n of ['stem_music_raw.wav', 'stem_music_ducked.wav']) if (fs.existsSync(rd.p(n))) { ensureDir(opts.stemsDir); fs.copyFileSync(rd.p(n), path.join(opts.stemsDir, n)); }
    return { out: outFile, durationS: total, graph, ass: assText, label: label?.meta ?? null, loudnessIterations: iters, timingsMs: tm, dialogueGainDb, musicGainDb };
  } finally { if (!opts.keepWork && !opts.runDir) rd.cleanup(); }
}
void runOk;
