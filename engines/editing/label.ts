/**
 * Burned-in "Dramatisation" label for AI result shots (owner O5 + the GLOBAL E2 gate): the on-screen label must be IN the rendered
 * pixels, not only in the draft. Pipeline:
 *  - `labelSpec`  — size + position: an OPAQUE plate (dark box, white Arial Bold) so the pixels under it never depend on the footage,
 *                   placed at the top-left of the INTERSECTION of every platform's safe box for the aspect (the same asset is published
 *                   to Instagram, TikTok, YouTube Shorts and Facebook Reels), sized for mobile legibility (cap height ≥ 1.4 % of H).
 *  - `renderLabelPng` — the plate as a PNG drawn with the pinned ffmpeg `ass` filter (libass; no drawtext needed).
 *  - `labelSpans` — the timeline spans of every EDL shot whose source is an AI source, adjacent spans merged (no flicker).
 *  - `verifyBurnedLabel` — the pre-publish check: decodes the RENDERED file at the start/middle/end of EVERY AI shot, crops the label
 *                   rect and compares it to the plate re-drawn from LABEL_TEXT (mean abs error AND luma correlation); spans must cover every AI shot.
 * One verifier, used by edit QC (blocker) and by the delegated approver on the exact CAS bytes it signs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG, FONT_SRC, ffmpeg, run } from './proc.js';
import { EDIT_PLATFORMS, PLATFORM_SPECS, RESOLUTION, FPS, type Aspect, type SafeBox } from './specs.js';
import type { Edl } from './types.js';

export const LABEL_TEXT = 'Dramatisation';
export const LABEL_THRESHOLDS = { maxMeanAbsErr: 28, minCorrelation: 0.8, minCapHeightFrac: 0.014 } as const;
/** Arial Bold cap height / font size, measured on the rendered plate (25 px at size 40 → 0.625; tests re-measure). */
export const CAP_HEIGHT_RATIO = 0.6;
export interface LabelRect { x: number; y: number; w: number; h: number }
export interface LabelSpan { startS: number; endS: number; shotIds: string[] }
export interface AiShotSpan { shotId: string; sourceSha: string; startS: number; endS: number }
/** What the renderer writes (EDL + edit record): enough to re-verify the rendered file later without the EDL. */
export interface LabelMeta {
  schema: 'oge.dramatisation_label.v1'; text: string; frameW: number; frameH: number; rect: LabelRect; fontSize: number;
  pngSha256: string; pngBase64: string; spans: LabelSpan[]; aiShots: AiShotSpan[]; placement: string;
}
export interface LabelSample { t: number; mae: number; corr: number; ok: boolean }
export interface LabelVerdict { ok: boolean; reasons: string[]; samples: LabelSample[]; thresholds: typeof LABEL_THRESHOLDS }

/** Safe box (px) that is safe on EVERY platform offering this aspect. */
export function intersectSafeBox(aspect: Aspect): { left: number; top: number; right: number; bottom: number } {
  const { w, h } = RESOLUTION[aspect]; const boxes = EDIT_PLATFORMS.map(p => PLATFORM_SPECS[p].safe[aspect]).filter((b): b is SafeBox => !!b);
  if (!boxes.length) throw new Error(`no safe zone for aspect ${aspect}`);
  return { left: Math.round(Math.max(...boxes.map(b => b.left)) * w), top: Math.round(Math.max(...boxes.map(b => b.top)) * h),
    right: Math.round(Math.min(...boxes.map(b => b.right)) * w), bottom: Math.round(Math.min(...boxes.map(b => b.bottom)) * h) };
}
export function labelSpec(aspect: Aspect, text = LABEL_TEXT): { rect: LabelRect; fontSize: number; safe: ReturnType<typeof intersectSafeBox> } {
  const { w, h } = RESOLUTION[aspect]; const safe = intersectSafeBox(aspect);
  const fontSize = Math.round(Math.min(w, h) * 46 / 1080), pad = Math.round(fontSize * 0.55);
  const rect = { x: safe.left, y: safe.top, w: 2 * Math.ceil((Math.round(fontSize * 0.5 * text.length) + 2 * pad) / 2), h: 2 * Math.ceil(fontSize * 1.6 / 2) };
  if (rect.x + rect.w > safe.right || rect.y + rect.h > safe.bottom) throw new Error('label does not fit the safe box');
  return { rect, fontSize, safe };
}
/** Text that sits below the label: the caption/headline safe box loses the label strip at the top. */
export function textSafeBelowLabel(safe: Edl['safeZone'], rect: LabelRect): Edl['safeZone'] {
  return { ...safe, top: Math.max(safe.top, rect.y + rect.h + Math.round(rect.h * 0.3)) };
}

/** AI shots of the EDL (source sha in `aiShas`) as timeline spans; label spans = the same, adjacent/overlapping ones merged. */
export function labelSpans(shots: (Pick<Edl['shots'][number], 'id' | 'sourceSha' | 'tlStartFrame' | 'frames'> & { transitionOut?: { frames: number } | null })[], aiShas: Iterable<string>): { aiShots: AiShotSpan[]; spans: LabelSpan[] } {
  const ai = new Set(aiShas); const r3 = (x: number) => +x.toFixed(3); const total = Math.max(0, ...shots.map(s => s.tlStartFrame + s.frames));
  const aiShots = shots.filter(s => ai.has(s.sourceSha)).map(s => ({ shotId: s.id, sourceSha: s.sourceSha, startS: r3(s.tlStartFrame / FPS), endS: r3((s.tlStartFrame + s.frames) / FPS) })).sort((a, b) => a.startS - b.startS);
  // a crossfade shows AI pixels for the WHOLE transition (the shot's segment only holds half of it): the plate covers both full transitions
  const pad = shots.map((s, i) => ({ id: s.id, a: Math.max(0, s.tlStartFrame - (shots[i - 1]?.transitionOut?.frames ?? 0)), b: Math.min(total, s.tlStartFrame + s.frames + (s.transitionOut?.frames ?? 0)) }));
  const padded = aiShots.map(s => { const p = pad.find(x => x.id === s.shotId)!; return { ...s, startS: r3(p.a / FPS), endS: r3(p.b / FPS) }; }).sort((a, b) => a.startS - b.startS);
  const spans: LabelSpan[] = [];
  for (const s of padded) { const last = spans.at(-1); if (last && s.startS <= last.endS + 1e-6) { last.endS = Math.max(last.endS, s.endS); last.shotIds.push(s.shotId); } else spans.push({ startS: s.startS, endS: s.endS, shotIds: [s.shotId] }); }
  return { aiShots, spans };
}

export async function renderLabelPng(outPng: string, rect: LabelRect, fontSize: number, text = LABEL_TEXT): Promise<{ sha256: string; bytes: Buffer }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-label-'));
  try {
    fs.mkdirSync(path.join(dir, 'fonts')); fs.copyFileSync(FONT_SRC, path.join(dir, 'fonts', 'Arial Bold.ttf'));
    const safeText = text.replace(/[{}\\]/g, '');
    fs.writeFileSync(path.join(dir, 'label.ass'), ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${rect.w}`, `PlayResY: ${rect.h}`, 'WrapStyle: 2', 'ScaledBorderAndShadow: yes', '',
      '[V4+ Styles]', 'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
      `Style: L,Arial,${fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1`, '',
      '[Events]', 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text', `Dialogue: 0,0:00:00.00,0:00:05.00,L,,0,0,0,,${safeText}`, ''].join('\n'));
    await ffmpeg(['-f', 'lavfi', '-i', `color=c=0x141414:s=${rect.w}x${rect.h}:d=1:r=1`, '-vf', 'ass=label.ass:fontsdir=fonts,format=rgb24', '-frames:v', '1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-map_metadata', '-1', 'label.png'], { cwd: dir, timeoutMs: 60_000 });
    const bytes = fs.readFileSync(path.join(dir, 'label.png'));
    if (fs.existsSync(outPng)) throw new Error(`refusing to overwrite ${outPng}`);
    fs.writeFileSync(outPng, bytes);
    return { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The pure plan part (stored in the EDL by the planner): which shots are AI, where the plate goes. Null when no AI shot is in the cut. */
export function planLabel(shots: Edl['shots'], aspect: Aspect, aiShas: string[]): EdlLabel | null {
  const { aiShots, spans } = labelSpans(shots, aiShas); if (!spans.length) return null;
  const { rect, fontSize } = labelSpec(aspect);
  return { text: LABEL_TEXT, rect, fontSize, spans, aiShots, placement: `top-left of the intersection of all ${aspect} platform safe boxes (${EDIT_PLATFORMS.join(', ')}); specs UNVERIFIED` };
}
export interface EdlLabel { text: string; rect: LabelRect; fontSize: number; spans: LabelSpan[]; aiShots: AiShotSpan[]; placement: string }
/** Renderer part: draws the plate PNG into `dir` and returns the metadata the renderer records. */
export async function materializeLabel(l: EdlLabel, frame: { width: number; height: number }, dir: string): Promise<{ meta: LabelMeta; png: string }> {
  const png = path.join(dir, 'label.png'); const { sha256, bytes } = await renderLabelPng(png, l.rect, l.fontSize, l.text);
  return { png, meta: { schema: 'oge.dramatisation_label.v1', text: l.text, frameW: frame.width, frameH: frame.height, rect: l.rect, fontSize: l.fontSize, pngSha256: sha256, pngBase64: bytes.toString('base64'), spans: l.spans, aiShots: l.aiShots, placement: l.placement } };
}

/** ffmpeg filter fragment: overlay input `[lab]` on `[base]` during the spans. */
export function overlayFilter(meta: Pick<LabelMeta, 'rect' | 'spans'>): string {
  const en = meta.spans.map(s => `between(t\\,${s.startS.toFixed(3)}\\,${(s.endS - 0.0005).toFixed(4)})`).join('+');
  return `overlay=x=${meta.rect.x}:y=${meta.rect.y}:eof_action=repeat:enable='${en}'`;
}

async function rawGray(args: string[], n: number): Promise<Uint8Array> {
  const r = await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', ...args, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { timeoutMs: 60_000 });
  if (r.code !== 0 || r.stdout.length !== n) throw new Error(`frame decode failed (${r.stdout.length}/${n} bytes): ${r.stderr.slice(-200)}`);
  return new Uint8Array(r.stdout);
}
function compare(a: Uint8Array, b: Uint8Array): { mae: number; corr: number } {
  let s = 0, ma = 0, mb = 0; const n = a.length; for (let i = 0; i < n; i++) { s += Math.abs(a[i]! - b[i]!); ma += a[i]!; mb += b[i]!; }
  ma /= n; mb /= n; let cov = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) { const x = a[i]! - ma, y = b[i]! - mb; cov += x * y; va += x * x; vb += y * y; }
  return { mae: s / n, corr: va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0 };
}
/** Sample times inside a span: just after the start, the middle, just before the end (frame centres). */
export const sampleTimes = (sp: { startS: number; endS: number }) => {
  const f0 = Math.ceil(sp.startS * FPS - 1e-6), f1 = Math.floor(sp.endS * FPS - 1e-6);
  return [...new Set([Math.min(f0 + 1, f1), Math.round((f0 + f1) / 2), Math.max(f1 - 1, f0)])].map(f => +((f + 0.5) / FPS).toFixed(4));
};

/** Static checks on the metadata (no decoding): spans cover every AI shot, the plate is the recorded PNG, the rect is inside every platform's safe box. */
export function checkLabelMeta(meta: LabelMeta | null | undefined): string[] {
  if (!meta || meta.schema !== 'oge.dramatisation_label.v1') return ['label_meta_missing'];
  const r: string[] = [];
  if (!/\bdramati[sz]ation\b/i.test(meta.text)) r.push('label_text_not_dramatisation');
  if (!meta.aiShots.length) r.push('no_ai_shot_recorded');
  for (const s of meta.aiShots) if (!meta.spans.some(sp => sp.startS <= s.startS + 1e-3 && sp.endS >= s.endS - 1e-3)) r.push(`ai_shot_unlabelled:${s.shotId}`);
  const sha = crypto.createHash('sha256').update(Buffer.from(meta.pngBase64, 'base64')).digest('hex'); if (sha !== meta.pngSha256) r.push('label_png_sha_mismatch');
  const aspect = (Object.keys(RESOLUTION) as Aspect[]).find(a => RESOLUTION[a].w === meta.frameW && RESOLUTION[a].h === meta.frameH);
  if (!aspect) r.push('unknown_frame_size'); else {
    const s = intersectSafeBox(aspect), q = meta.rect;
    if (q.x < s.left || q.y < s.top || q.x + q.w > s.right || q.y + q.h > s.bottom) r.push('label_outside_platform_safe_zone');
    if (meta.fontSize * CAP_HEIGHT_RATIO < LABEL_THRESHOLDS.minCapHeightFrac * meta.frameH) r.push('label_too_small_for_mobile');
  }
  return r;
}

/** The pre-publish check, from the RENDERED output: every AI-shot span shows the plate at its recorded rect (start/middle/end frames). */
export async function verifyBurnedLabel(file: string, meta: LabelMeta | null | undefined): Promise<LabelVerdict> {
  const reasons = checkLabelMeta(meta); const samples: LabelSample[] = [];
  if (!meta || reasons.includes('label_meta_missing')) return { ok: false, reasons, samples, thresholds: LABEL_THRESHOLDS };
  const { x, y, w, h } = meta.rect, n = w * h; const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-labelv-'));
  try {
    // the reference is the plate re-drawn HERE from the LABEL_TEXT constant — never the record's own PNG (a record could carry any wording)
    const png = path.join(dir, 'plate.png'); await renderLabelPng(png, meta.rect, meta.fontSize, LABEL_TEXT);
    const ref = await rawGray(['-i', png, '-frames:v', '1'], n);
    for (const sh of meta.aiShots) for (const t of sampleTimes(sh)) {
      let got: Uint8Array; try { got = await rawGray(['-ss', t.toFixed(4), '-i', file, '-frames:v', '1', '-vf', `crop=${w}:${h}:${x}:${y}`], n); }
      catch (e) { reasons.push(`frame_decode_failed@${t}`); continue; }
      const c = compare(got, ref), ok = c.mae <= LABEL_THRESHOLDS.maxMeanAbsErr && c.corr >= LABEL_THRESHOLDS.minCorrelation;
      samples.push({ t, mae: +c.mae.toFixed(2), corr: +c.corr.toFixed(3), ok }); if (!ok) reasons.push(`label_not_visible@${t}s`);
    }
    if (!samples.length) reasons.push('no_frames_sampled');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return { ok: reasons.length === 0, reasons, samples, thresholds: LABEL_THRESHOLDS };
}
