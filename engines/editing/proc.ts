/**
 * Bounded child processes for the editing engine. Children run in their OWN process group (detached) and the WHOLE group is
 * SIGKILLed on timeout — execFileSync's timeout only kills the direct child, which would orphan ffmpeg/whisper workers.
 * Tools are the pinned project binaries (pixi env, same ones `pixi run -q ffmpeg` resolves to) — never PATH lookups.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CODE_DIR, PROJECT_DIR } from '../../infrastructure/database/config.js';
import { createRunDir, cleanupRun, preflight } from '../../infrastructure/storage/guardian.js';

export const BIN = path.join(CODE_DIR, '.pixi/envs/default/bin');
export const FFMPEG = path.join(BIN, 'ffmpeg');
export const FFPROBE = path.join(BIN, 'ffprobe');
export const WHISPER = path.join(BIN, 'whisper-cli');
export const WHISPER_MODEL = path.join(PROJECT_DIR, 'daten/models/whisper/ggml-small.bin');
export const VAD_MODEL = path.join(PROJECT_DIR, 'daten/models/whisper/ggml-silero-v5.1.2.bin');
export const VISION_PY = path.join(PROJECT_DIR, 'daten/venvs/vision/bin/python');
export const MEDIAPIPE_DIR = path.join(PROJECT_DIR, 'daten/models/mediapipe');
export const WORKER = path.join(CODE_DIR, 'workers/media/edit_features.py');
export const FONT_SRC = '/System/Library/Fonts/Supplemental/Arial Bold.ttf'; // covers Latin + Cyrillic (verified by caption render test)
export const CACHE_DIR = path.join(PROJECT_DIR, 'daten/cache/edit-analysis');

export interface ProcResult { code: number | null; signal: string | null; stdout: Buffer; stderr: string; timedOut: boolean; ms: number }
export class ProcError extends Error { constructor(msg: string, public res: ProcResult) { super(msg); this.name = 'ProcError'; } }
const MAX_STDOUT = 256 * 1024 * 1024;

export function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number; input?: Buffer } = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const p = spawn(cmd, args, { cwd: opts.cwd, detached: true, stdio: [opts.input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = []; let outLen = 0, err = '', timedOut = false;
    const killGroup = () => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, opts.timeoutMs ?? 600_000);
    p.stdout!.on('data', (b: Buffer) => { outLen += b.length; if (outLen <= MAX_STDOUT) out.push(b); else killGroup(); });
    p.stderr!.on('data', (b: Buffer) => { if (err.length < 8 * 1024 * 1024) err += b.toString('utf8'); });
    if (opts.input) { p.stdin!.end(opts.input); }
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', (code, signal) => { clearTimeout(timer); killGroup(); resolve({ code, signal, stdout: Buffer.concat(out), stderr: err, timedOut, ms: Date.now() - t0 }); });
  });
}

/** Runs and throws on non-zero exit / timeout. */
export async function runOk(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<ProcResult> {
  const r = await run(cmd, args, opts);
  if (r.timedOut) throw new ProcError(`${path.basename(cmd)} timed out after ${opts.timeoutMs ?? 600_000} ms (process group killed)`, r);
  if (r.code !== 0) throw new ProcError(`${path.basename(cmd)} exited ${r.code}: ${r.stderr.split('\n').slice(-8).join(' | ').slice(0, 1200)}`, r);
  return r;
}
export const ffmpeg = (args: string[], o: { cwd?: string; timeoutMs?: number } = {}) => runOk(FFMPEG, ['-hide_banner', '-nostdin', '-y', ...args], o);

export interface ProbeInfo {
  duration: number; width: number; height: number; fps: number; hasAudio: boolean; vcodec: string; vprofile: string | null; pixFmt: string; acodec: string | null;
  sampleRate: number | null; channels: number | null; size: number; bitRate: number; rotation: number;
}
export function probeSync(file: string): ProbeInfo {
  const j = JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-protocol_whitelist', 'file', '-show_streams', '-show_format', '-of', 'json', file], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }).toString());
  const v = j.streams.find((s: { codec_type: string }) => s.codec_type === 'video'); const a = j.streams.find((s: { codec_type: string }) => s.codec_type === 'audio');
  if (!v) throw new Error(`no video stream: ${file}`);
  const [n, d] = String(v.avg_frame_rate ?? v.r_frame_rate).split('/').map(Number);
  const rot = Number(((v.side_data_list ?? []) as { rotation?: number }[]).find(x => x.rotation !== undefined)?.rotation ?? v.tags?.rotate ?? 0);
  const swap = Math.abs(rot) === 90 || Math.abs(rot) === 270;
  const w = Number(v.width), h = Number(v.height);
  return { duration: Number(j.format.duration ?? v.duration), width: swap ? h : w, height: swap ? w : h, fps: d ? n! / d : n!, hasAudio: !!a, vcodec: v.codec_name, vprofile: v.profile ?? null,
    pixFmt: v.pix_fmt, acodec: a?.codec_name ?? null, sampleRate: a ? Number(a.sample_rate) : null, channels: a ? Number(a.channels) : null, size: Number(j.format.size), bitRate: Number(j.format.bit_rate ?? 0), rotation: rot };
}

/** Per-run scratch directory (Storage Guardian: SSD only, capacity preflight, marker so cleanup only removes OUR dirs). */
export class RunDir {
  readonly dir: string;
  constructor(purpose: string, expectedBytes = 512 * 1024 ** 2) { preflight(expectedBytes); this.dir = createRunDir(purpose.slice(0, 40), expectedBytes); }
  p(...parts: string[]) { return path.join(this.dir, ...parts); }
  /** Removes only this run dir (guardian refuses anything that isn't a marked dir directly under daten/tmp). */
  cleanup() { return cleanupRun(this.dir); }
}
export function ensureDir(d: string) { fs.mkdirSync(d, { recursive: true }); return d; }
