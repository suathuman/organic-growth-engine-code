/**
 * Media analysis → research_segments (spec §8.2). Runs the pinned Python worker (workers/media/analyze.py) and stores its
 * machine observations as [start_ms, end_ms) segments: visual (scene), ocr (on-screen text), transcript, audio (activity).
 * Fail closed: the worker output is schema-checked; any segment outside [0, duration) or with end<=start rejects the whole
 * analysis. Machine-only coverage is PARTIAL_AV — FULL_AV_REVIEW requires an independent (human) review (spec §8.1).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { withScope, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { CODE_DIR, PROJECT_DIR } from '../../infrastructure/database/config.js';
import { preflight } from '../../infrastructure/storage/guardian.js';

export const PIXI_BIN = path.join(CODE_DIR, '.pixi/envs/default/bin');
export const WHISPER_MODEL = path.join(PROJECT_DIR, 'daten/models/whisper/ggml-small.bin');
/** Silero VAD (ggml) speech gate — without it whisper invented "Thank you for watching" on tone+noise (2/6 seeds). */
export const VAD_MODEL = path.join(PROJECT_DIR, 'daten/models/whisper/ggml-silero-v5.1.2.bin');
export const ANALYZER = path.join(CODE_DIR, 'workers/media/analyze.py');

export interface Seg { start_ms: number; end_ms: number }
export interface Analysis {
  schema: 'oge.media_analysis.v1'; ok: boolean; reason: string | null; file_sha256: string; duration_ms: number; has_audio: boolean;
  tools: { ffmpeg: string | null; tesseract: string | null; whisper_model_sha256: string | null; vad_model_sha256?: string | null; scene_threshold: number; ocr_fps: number };
  scenes: { cuts: { at_ms: number; score: number }[]; segments: Seg[] } | null;
  ocr?: { spans: (Seg & { text: string; conf: number | null })[]; resolution_ms: number } | null;
  transcript: { language: string | null; segments: (Seg & { text: string })[]; null_reason?: string } | null;
  audio?: { active: Seg[]; onset_ms: number | null } | null;
  hook: Record<string, unknown>; errors: string[]; warnings?: string[];
}

/** Audit M-7: the pinned interpreter is resolved from the project's own uv install dir — no PATH lookup of `uv` or `python`. */
export function pythonPath(): string {
  const root = path.join(PROJECT_DIR, 'daten/cache/uv-python');
  const dir = fs.readdirSync(root).filter(d => /^cpython-3\.12\.\d+-macos-aarch64-none$/.test(d)).sort().at(-1);
  if (!dir) throw new Error('pinned CPython 3.12 not found in daten/cache/uv-python');
  const p = path.join(root, dir, 'bin', 'python3.12'); fs.accessSync(p, fs.constants.X_OK); return p;
}

/** Runs the worker in isolated mode (-I), argv only. */
export function analyzeFile(file: string, opts: { python?: string; model?: string; timeoutMs?: number; extra?: string[] } = {}): Analysis {
  preflight(512 * 1024 ** 2); // frames + wav scratch; refuses if the SSD is missing or below reserve
  const out = execFileSync(opts.python ?? pythonPath(), ['-I', ANALYZER, file, '--bin', PIXI_BIN, '--whisper-model', opts.model ?? WHISPER_MODEL, '--vad-model', VAD_MODEL, ...(opts.extra ?? [])],
    { timeout: opts.timeoutMs ?? 900_000, maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(out.toString()) as Analysis;
}

const int = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);
/** Returns a list of violations (empty = acceptable). */
export function checkAnalysis(a: Analysis): string[] {
  const e: string[] = [];
  if (a?.schema !== 'oge.media_analysis.v1') return ['bad schema'];
  if (!a.ok) e.push(`worker not ok: ${a.reason}`);
  if (!/^[0-9a-f]{64}$/.test(a.file_sha256 ?? '')) e.push('bad file_sha256');
  if (!int(a.duration_ms) || a.duration_ms <= 0) return [...e, 'bad duration'];
  const seg = (s: Seg, what: string) => { if (!int(s.start_ms) || !int(s.end_ms) || s.start_ms < 0 || s.end_ms <= s.start_ms || s.end_ms > a.duration_ms) e.push(`bad ${what} segment ${JSON.stringify(s)}`); };
  if (!a.scenes) e.push('scenes missing'); else a.scenes.segments.forEach(s => seg(s, 'scene'));
  a.ocr?.spans.forEach(s => seg(s, 'ocr'));
  a.transcript?.segments.forEach(s => seg(s, 'transcript'));
  a.audio?.active.forEach(s => seg(s, 'audio'));
  if (a.has_audio && !a.transcript) e.push('audio present but no transcript');
  return e;
}

export type IngestStatus = 'INGESTED' | 'EXISTS';
/** Stores one analysis for an inventory item. Idempotent per (inventory, file hash, tool versions). */
export async function ingestAnalysis(pool: Pool, scope: Scope, inventoryId: string, a: Analysis): Promise<{ status: IngestStatus; segments: number }> {
  const errs = checkAnalysis(a); if (errs.length) throw new Error(`analysis rejected: ${errs.join('; ')}`);
  const reviewer = 'machine:workers/media/analyze.py';
  const ver = (k: string) => `${k}|file:${a.file_sha256.slice(0, 16)}|ffmpeg:${a.tools.ffmpeg?.split(' ')[2] ?? '?'}|tess:${a.tools.tesseract?.split(' ')[1] ?? '?'}|whisper:${a.tools.whisper_model_sha256?.slice(0, 12) ?? 'none'}|vad:${a.tools.vad_model_sha256?.slice(0, 12) ?? 'none'}|scd:${a.tools.scene_threshold}|ocrfps:${a.tools.ocr_fps}`;
  return withScope(pool, scope, async c => {
    const inv = (await c.query(`SELECT id, duration_ms, media_sha256 FROM oge.research_inventory WHERE id=$1 FOR UPDATE`, [inventoryId])).rows[0];
    if (!inv) throw new Error('inventory item not found in scope');
    if (inv.duration_ms != null && Math.abs(inv.duration_ms - a.duration_ms) > 1000) throw new Error('analysis duration does not match inventory duration');
    // Audit M-8: the inventory item is bound to the first analysed file; an analysis of different bytes is refused.
    if (inv.media_sha256 && inv.media_sha256 !== a.file_sha256) throw new Error('analysis is of a different media file than the inventory item');
    if (!inv.media_sha256) await c.query(`UPDATE oge.research_inventory SET media_sha256=$2 WHERE id=$1`, [inventoryId, a.file_sha256]);
    // Dedupe on the exact file + tool/model/parameter fingerprint: a re-analysis with another model or threshold is stored.
    const ex = await c.query(`SELECT 1 FROM oge.research_segments WHERE inventory_id=$1 AND reviewer=$2 AND model_version=$3 LIMIT 1`, [inventoryId, reviewer, ver('scdet')]);
    if (ex.rowCount) return { status: 'EXISTS' as const, segments: 0 };
    const rows: [string, Seg, string | null, unknown, string, number | null][] = [];
    a.scenes!.segments.forEach((s, i) => rows.push(['visual', s, `scene_${i + 1}`, { cut_score_at_start: i === 0 ? null : a.scenes!.cuts[i - 1]?.score ?? null }, ver('scdet'), null]));
    a.ocr?.spans.forEach(s => rows.push(['ocr', s, 'on_screen_text', { text: s.text }, ver('tesseract'), s.conf]));
    a.transcript?.segments.forEach(s => rows.push(['transcript', s, 'speech', { text: s.text, language: a.transcript!.language }, ver('whisper'), null]));
    a.audio?.active.forEach(s => rows.push(['audio', s, 'audio_active', null, ver('silencedetect'), null]));
    for (const [modality, s, label, analysis, mv, conf] of rows)
      await c.query(`INSERT INTO oge.research_segments(tenant_id, inventory_id, modality, start_ms, end_ms, label, analysis, reviewer, model_version, confidence) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)`,
        [scope.tenantId, inventoryId, modality, s.start_ms, s.end_ms, label, analysis === null ? null : JSON.stringify(analysis), reviewer, mv, conf]);
    await c.query(`UPDATE oge.research_inventory SET duration_ms=COALESCE(duration_ms,$2), has_audio=$3,
       coverage_status = CASE WHEN coverage_status IN ('DISCOVERED','METADATA_ONLY','TRANSCRIPT_ONLY') THEN 'PARTIAL_AV' ELSE coverage_status END WHERE id=$1`,
      [inventoryId, a.duration_ms, a.has_audio ? 'true' : 'false']);
    return { status: 'INGESTED' as const, segments: rows.length };
  });
}
