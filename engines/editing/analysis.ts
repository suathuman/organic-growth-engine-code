/**
 * Source analysis for editing. Extends the OGE media analysis (workers/media/analyze.py → scene cuts, audio activity) with the
 * editing measurements from workers/media/edit_features.py (sharpness, motion, luma/saturation, black/frozen, face, saliency,
 * dHash, whisper WORD timestamps, watermark screening). Results are cached by file sha256 under daten/cache/edit-analysis, so
 * re-planning does not re-run whisper/mediapipe. All child processes are process-group killed on timeout (proc.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pythonPath, ANALYZER, type Analysis } from '../deep-research/media-segments.js';
import { preflight } from '../../infrastructure/storage/guardian.js';
import { BIN, CACHE_DIR, MEDIAPIPE_DIR, RunDir, VAD_MODEL, VISION_PY, WHISPER_MODEL, WORKER, ensureDir, probeSync, run, type ProbeInfo } from './proc.js';
import { sha256File } from './music.js';

export interface Sample {
  t: number; sharp: number; motion: number | null; luma: number; luma_std: number; sat: number; black: boolean; frozen: boolean;
  face: { cx: number; cy: number; w: number; h: number } | null; sal: { cx: number; cy: number; conc: number }; dhash: string;
}
export interface Features { schema: string; sample_fps: number; n: number; frame_w: number; frame_h: number; face_detector: string | null; face_error: string | null; samples: Sample[] }
export interface Word { start_ms: number; end_ms: number; text: string }
export interface Words { ok: boolean; has_audio: boolean; language: string | null; words: Word[] }
export interface WatermarkReport { flagged: boolean; frame_motion_median_std?: number; regions: { box: number[]; temporal_std: number; edge_density: number }[]; corner_text: { corner: string; text: string }[]; reason?: string }
export interface SourceAnalysis {
  path: string; sha256: string; probe: ProbeInfo; durationS: number;
  cutsS: number[];                                   // scene cuts (analyze.py scdet), seconds
  audioActive: { startS: number; endS: number }[];   // energy-active audio ranges (analyze.py silencedetect)
  features: Features; words: Word[]; language: string | null; watermark: WatermarkReport;
}

const cachePath = (sha: string, kind: string) => path.join(ensureDir(CACHE_DIR), `${sha}.${kind}.json`);
async function cached<T>(sha: string, kind: string, make: () => Promise<T>): Promise<T> {
  const p = cachePath(sha, kind);
  if (fs.existsSync(p)) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) as T; } catch { /* corrupt → recompute (never delete) */ } }
  const v = await make(); fs.writeFileSync(p + '.tmp', JSON.stringify(v)); fs.renameSync(p + '.tmp', p); return v;
}

export async function pyWorker(args: string[], opts: { timeoutMs?: number } = {}): Promise<unknown> {
  const r = await run(VISION_PY, ['-I', WORKER, ...args], { timeoutMs: opts.timeoutMs ?? 600_000 });
  if (r.timedOut) throw new Error(`edit_features ${args[0]} timed out (process group killed)`);
  const txt = r.stdout.toString('utf8').trim().split('\n').filter(l => l.startsWith('{')).at(-1) ?? '';
  if (r.code !== 0 || !txt) throw new Error(`edit_features ${args[0]} failed (${r.code}): ${(txt || r.stderr).slice(-400)}`);
  return JSON.parse(txt);
}

export async function analyzeSource(file: string, o: { noWords?: boolean } = {}): Promise<SourceAnalysis> {
  preflight(512 * 1024 ** 2);
  const probe = probeSync(file); const sha = sha256File(file);
  const rd = new RunDir('edit', 256 * 1024 ** 2);
  try {
    const scene = await cached<Analysis>(sha, 'scenes', async () => {
      const r = await run(pythonPath(), ['-I', ANALYZER, file, '--bin', BIN, '--whisper-model', WHISPER_MODEL, '--vad-model', VAD_MODEL, '--no-ocr', '--no-transcript'], { timeoutMs: 600_000 });
      if (r.timedOut) throw new Error('analyze.py timed out'); const a = JSON.parse(r.stdout.toString()) as Analysis;
      if (!a.ok) throw new Error(`analyze.py not ok: ${a.reason} ${a.errors?.join(',')}`); return a;
    });
    const features = await cached<Features>(sha, 'features', async () => { const d = rd.p('feat'); ensureDir(d); return await pyWorker(['features', file, '--bin', BIN, '--work', d, '--models', MEDIAPIPE_DIR]) as Features; });
    const words = o.noWords ? { ok: true, has_audio: probe.hasAudio, language: null, words: [] } as Words
      : await cached<Words>(sha, 'words', async () => { const d = rd.p('words'); ensureDir(d); return await pyWorker(['words', file, '--bin', BIN, '--work', d, '--whisper-model', WHISPER_MODEL, '--vad-model', VAD_MODEL], { timeoutMs: 900_000 }) as Words; });
    const watermark = await cached<WatermarkReport>(sha, 'watermark.v4', async () => { const d = rd.p('wm'); ensureDir(d); return await pyWorker(['watermark', file, '--bin', BIN, '--work', d]) as WatermarkReport; });
    return { path: file, sha256: sha, probe, durationS: scene.duration_ms / 1000, cutsS: (scene.scenes?.cuts ?? []).map(c => c.at_ms / 1000),
      audioActive: (scene.audio?.active ?? []).map(s => ({ startS: s.start_ms / 1000, endS: s.end_ms / 1000 })), features, words: words.words, language: words.language, watermark };
  } finally { rd.cleanup(); }
}
export { VISION_PY };
