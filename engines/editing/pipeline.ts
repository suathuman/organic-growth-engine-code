/** Orchestration: objective + sources → EDL → render → QC. Rights gate fires in plan, render and QC. */
import fs from 'node:fs';
import path from 'node:path';
import { planEdit } from './planner.js';
import { renderEdl, type RenderResult } from './render.js';
import { runQc, type QcReport } from './qc.js';
import { FFMPEG, run, ensureDir } from './proc.js';
import type { Edl, Objective } from './types.js';
import type { SourceAnalysis } from './analysis.js';
import type { BeatGrid } from './music.js';

export interface EditOutcome { edl: Edl; render: RenderResult; qc: QcReport; sources: SourceAnalysis[]; beats: BeatGrid | null; timingsMs: { plan: number; render: number; qc: number } }
export async function editVideo(objective: Objective, sourcePaths: string[], outFile: string, o: { stemsDir?: string } = {}): Promise<EditOutcome> {
  let t = Date.now(); const { edl, sources, beats } = await planEdit(objective, sourcePaths); const plan = Date.now() - t;
  t = Date.now(); const render = await renderEdl(edl, outFile, { stemsDir: o.stemsDir }); const rend = Date.now() - t;
  t = Date.now(); const qc = await runQc({ file: outFile, platform: objective.platform, edl, beats, label: render.label }); const q = Date.now() - t;
  return { edl, render, qc, sources, beats, timingsMs: { plan, render: rend, qc: q } };
}

/** Evidence helpers: a contact sheet (tile of frames at `fps`) and a few full frames, kept small (png, ≤ 540 px wide per tile). */
export async function contactSheet(file: string, outPng: string, opts: { fps?: number; cols?: number; tileW?: number; maxFrames?: number } = {}) {
  ensureDir(path.dirname(outPng)); const fps = opts.fps ?? 2, cols = opts.cols ?? 8, w = opts.tileW ?? 216, n = opts.maxFrames ?? 32;
  const rows = Math.ceil(n / cols);
  const r = await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', file, '-vf', `fps=${fps},scale=${w}:-2,tile=${cols}x${rows}`, '-frames:v', '1', outPng], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error('contact sheet failed: ' + r.stderr.slice(-200));
}
export async function extractFrames(file: string, outDir: string, times: number[], width = 540) {
  ensureDir(outDir);
  for (const [i, t] of times.entries()) await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:-2`, path.join(outDir, `frame_${String(i).padStart(2, '0')}_${t.toFixed(2)}s.png`)], { timeoutMs: 60_000 });
}
export const writeJson = (p: string, v: unknown) => { ensureDir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(v, null, 1)); };
