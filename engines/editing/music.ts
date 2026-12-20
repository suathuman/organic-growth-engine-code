/**
 * Music: licence gate (hard) + beat detection.
 *
 * RIGHTS (spec §10.3 Music Registry): a track without a COMPLETE recorded licence can never be used in an export. The gate is
 * enforced three times: planner (refuses to plan), renderer (refuses to render), QC (refuses to pass an export that carries
 * a track whose licence does not verify). A licence is: source, licence id, allowed platforms, expiry — plus territories and
 * commercial-use flag, and the sha256 of the audio file so a licence cannot be re-attached to different bytes.
 * Persistence is in-code/JSON (EDL snapshot) — a DB table (music_licenses) is DESIGNED, not built; see docs/research/editing-engine.md.
 * REAL music libraries (TikTok Commercial Music Library, Meta Sound Collection, YouTube Audio Library, any paid catalogue) are
 * BLOCKED: no licence/credentials are available to this project, and nothing may be downloaded.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import type { EditPlatform } from './specs.js';
import { ffmpeg, RunDir, run, FFMPEG } from './proc.js';

export interface MusicLicense {
  source: string;               // where the audio came from (provenance), e.g. 'generated:oge-synth' or a vendor/library name
  licenseId: string;            // vendor licence/contract/receipt id
  allowedPlatforms: EditPlatform[];
  expiry: string;               // ISO date; export date must be <= expiry
  commercialUse: boolean;       // organic-only licences must not be used in paid/commercial context
  territories: string[];        // ISO country codes or 'WORLD'
  sha256: string;               // audio file hash the licence was issued for
}
export interface MusicTrack { id: string; path: string; title: string; license?: Partial<MusicLicense> | null }

export const MUSIC_LIBRARIES: Record<string, { status: 'BLOCKED'; reason: string }> = {
  tiktok_commercial_music_library: { status: 'BLOCKED', reason: 'needs a TikTok business account + in-app selection; no credentials/licence available' },
  meta_sound_collection: { status: 'BLOCKED', reason: 'Meta-side licence only; not exportable; no access' },
  youtube_audio_library: { status: 'BLOCKED', reason: 'no network download allowed in this project phase; per-track terms unverified' },
  paid_catalogue: { status: 'BLOCKED', reason: 'no subscription (A3: paid plan needs user approval)' },
};

export function sha256File(p: string): string { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

export interface GateResult { ok: boolean; reasons: string[] }
/** Pure check. `now` is injectable so expiry is testable. Returns every reason (not just the first). */
export function musicGate(track: MusicTrack | null | undefined, platform: EditPlatform, now = new Date(), commercial = true): GateResult {
  const r: string[] = [];
  if (!track) return { ok: true, reasons: [] };           // no music is always allowed (silence / dialogue only)
  const l = track.license;
  if (!l) return { ok: false, reasons: ['no_license_recorded'] };
  if (!l.source || !String(l.source).trim()) r.push('license_source_missing');
  if (!l.licenseId || !String(l.licenseId).trim()) r.push('license_id_missing');
  if (!Array.isArray(l.allowedPlatforms) || l.allowedPlatforms.length === 0) r.push('allowed_platforms_missing');
  else if (!l.allowedPlatforms.includes(platform)) r.push(`platform_not_licensed:${platform}`);
  if (!l.expiry || !Number.isFinite(Date.parse(l.expiry))) r.push('expiry_missing_or_invalid');
  else if (Date.parse(l.expiry + (l.expiry.length === 10 ? 'T23:59:59Z' : '')) < now.getTime()) r.push(`license_expired:${l.expiry}`);
  if (commercial && l.commercialUse !== true) r.push('commercial_use_not_licensed');
  if (!Array.isArray(l.territories) || l.territories.length === 0) r.push('territories_missing');
  if (!l.sha256 || !/^[0-9a-f]{64}$/.test(l.sha256)) r.push('license_sha256_missing');
  else if (fs.existsSync(track.path) && sha256File(track.path) !== l.sha256) r.push('audio_hash_does_not_match_license');
  if (!fs.existsSync(track.path)) r.push('audio_file_missing');
  return { ok: r.length === 0, reasons: r };
}
export class MusicRightsError extends Error { constructor(public reasons: string[], public trackId: string) { super(`music rights gate: track ${trackId} refused: ${reasons.join(', ')}`); this.name = 'MusicRightsError'; } }
export function assertMusicCleared(track: MusicTrack | null | undefined, platform: EditPlatform, now = new Date(), commercial = true): void {
  const g = musicGate(track, platform, now, commercial);
  if (!g.ok) throw new MusicRightsError(g.reasons, track!.id);
}

// ---------------------------------------------------------------------------------------------------------------- beats
export interface BeatGrid { bpm: number; periodS: number; phaseS: number; beats: number[]; confidence: number; durationS: number }
const SR = 22050, HOP = 220; // 10 ms onset-envelope resolution

async function decodeMono(file: string, run_: RunDir): Promise<Float32Array> {
  const r = await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', file, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error('decode failed: ' + r.stderr.slice(-300));
  void run_;
  const b = r.stdout; return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length - (b.length % 4)));
}

/**
 * Onset strength = two-band positive log-energy flux: band A on the raw signal (dominated by bass/kick — the beat carrier in most
 * dance/pop music), band B on the first difference (high-passed: hats/snares/clicks, weighted 0.5). Each band is scaled by its own 99th
 * percentile so neither dominates by level, then a local mean is subtracted.
 */
export function onsetEnvelope(x: Float32Array): Float32Array {
  const n = Math.floor(x.length / HOP), win = HOP * 2;
  const band = (diff: boolean) => {
    const e = new Float32Array(n), f = new Float32Array(n);
    for (let i = 0; i < n; i++) { let s = 0; const a = i * HOP; for (let k = 0; k < win && a + k + 1 < x.length; k++) { const d = diff ? x[a + k + 1]! - x[a + k]! : x[a + k]!; s += d * d; } e[i] = Math.log(1e-6 + s / win); }
    for (let i = 1; i < n; i++) f[i] = Math.max(0, e[i]! - e[i - 1]!);
    const sorted = Float32Array.from(f).sort(); const p99 = sorted[Math.floor(n * 0.99)] || 1;
    return f.map(v => v / p99);
  };
  const A = band(false), B = band(true), env = new Float32Array(n);
  for (let i = 0; i < n; i++) env[i] = A[i]! + 0.5 * B[i]!;
  const out = new Float32Array(n); const w = 50;
  for (let i = 0; i < n; i++) { let m = 0, c = 0; for (let k = Math.max(0, i - w); k < Math.min(n, i + w); k++) { m += env[k]!; c++; } out[i] = Math.max(0, env[i]! - m / c); }
  return out;
}

/**
 * Tempo + phase by comb-filter search: for every candidate period (60–180 BPM, 0.25 BPM steps) and phase, sum the envelope at
 * k·P+φ. Score = mean tap strength × N^0.25 (the exponent mildly prefers the faster of two harmonically-related candidates but
 * not so much that every grid of half-beats wins). Beats are then refined to the local envelope peak (±40 ms) so swing/tempo drift
 * in real music is followed instead of an ideal grid.
 */
export function detectBeatsFromEnvelope(env: Float32Array, durationS: number): BeatGrid {
  const dt = HOP / SR, n = env.length, lat = dt; // env frame i covers samples [i·HOP, i·HOP+2·HOP): stamp it at the window centre (+1 hop)
  let best = { score: -1, period: 0.5, phase: 0 }; let second = 0;
  for (let bpm = 70; bpm <= 180; bpm += 0.25) {
    const P = 60 / bpm, Pf = P / dt;
    for (let ph = 0; ph < Pf; ph += 1) {
      let s = 0, c = 0; for (let t = ph; t < n - 1; t += Pf) { const i = Math.floor(t), f = t - i; s += env[i]! * (1 - f) + env[i + 1]! * f; c++; }
      if (c < 4) continue; const score = (s / c) * Math.pow(c, 0.25);
      if (score > best.score) { if (Math.abs(P - best.period) > 0.01) second = Math.max(second, best.score); best = { score, period: P, phase: ph * dt + lat }; }
    }
  }
  const mean = env.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const beats: number[] = [];
  for (let t = best.phase; t < durationS - 0.02; t += best.period) {
    const c = Math.round(t / dt); let bi = c, bv = -1; for (let k = Math.max(0, c - 4); k <= Math.min(n - 1, c + 4); k++) if (env[k]! > bv) { bv = env[k]!; bi = k; }
    beats.push(+(bv > mean * 2 ? bi * dt + lat : t + lat).toFixed(4));
  }
  // refit phase from the peak-refined beats (median residual vs ideal grid) so the exported grid is one consistent comb
  const res = beats.map((b, i) => b - (best.phase + i * best.period)).sort((a, b) => a - b); const med = res[Math.floor(res.length / 2)] ?? 0;
  const grid = beats.map((_, i) => +(best.phase + med + i * best.period).toFixed(4)).filter(b => b >= 0);
  return { bpm: +(60 / best.period).toFixed(2), periodS: +best.period.toFixed(5), phaseS: +(best.phase + med).toFixed(4), beats: grid, confidence: +Math.min(1, best.score / ((second || best.score) * 1.5 + 1e-9) * 0.66 + 0.2).toFixed(2), durationS };
}
export async function detectBeats(file: string, durationS?: number): Promise<BeatGrid> {
  const x = await decodeMono(file, undefined as never);
  const dur = durationS ?? x.length / SR;
  return detectBeatsFromEnvelope(onsetEnvelope(x), dur);
}
void ffmpeg;
