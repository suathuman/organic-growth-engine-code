/**
 * Subtitle timing + typography. Cues are built from whisper WORD timestamps (already remapped onto the output timeline by the
 * planner). Rules: ≤ maxWords per cue, line length bounded by the platform safe-zone width, ≤ maxLines, min/max cue duration,
 * split on pauses and sentence punctuation, and NEVER overlapping (the previous cue ends ≥ 1 frame before the next starts).
 * Rendering: ASS (libass via ffmpeg `ass`), font size relative to frame height, outline relative to font size, position derived from
 * the platform safe box (so text cannot enter UI overlay areas); pop-in = 72 % → 100 % scale + short fade.
 */
import type { Cue } from './types.js';
import { FPS, type StyleSpec } from './specs.js';

export interface WordT { startS: number; endS: number; text: string }
export const CUE_MIN_S = 0.7, CUE_MAX_S = 5.0, PAUSE_BREAK_S = 0.45;
const FRAME = 1 / FPS;

export function charsPerLine(safeWidthPx: number, sizePx: number, upper: boolean): number { return Math.max(8, Math.floor(safeWidthPx / (sizePx * (upper ? 0.74 : 0.66)))); }

export function wrapGreedy(text: string, maxChars: number, maxLines: number): string[] {
  const out: string[] = []; let line = '';
  for (const w of text.split(/\s+/)) { if (line && (line + ' ' + w).length > maxChars) { out.push(line); line = w; } else line = line ? line + ' ' + w : w; }
  if (line) out.push(line);
  return out.length <= maxLines ? out : [...out.slice(0, maxLines - 1), out.slice(maxLines - 1).join(' ')];
}

export function buildCues(words: WordT[], style: StyleSpec, maxChars: number, totalS: number): Cue[] {
  const ws = words.filter(w => w.endS > 0 && w.startS < totalS).map(w => ({ ...w, startS: Math.max(0, w.startS), endS: Math.min(totalS, Math.max(w.endS, w.startS + 0.12)) })).sort((a, b) => a.startS - b.startS);
  const groups: WordT[][] = []; let cur: WordT[] = [];
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!, prev = cur.at(-1);
    const gap = prev ? w.startS - prev.endS : 0;
    const fits = (g: WordT[]) => { const l = wrapGreedy(g.map(x => x.text).join(' '), maxChars, style.caption.maxLines); return l.length <= style.caption.maxLines && l.every(x => x.length <= maxChars || !x.includes(' ')); };
    const prevEndsSentence = prev ? /[.!?…]$/.test(prev.text) : false;
    if (prev && (cur.length >= style.caption.maxWordsPerCue || !fits([...cur, w]) || gap > PAUSE_BREAK_S || prevEndsSentence || w.endS - cur[0]!.startS > CUE_MAX_S)) { groups.push(cur); cur = []; }
    cur.push(w);
  }
  if (cur.length) groups.push(cur);
  const cues: Cue[] = groups.map(g => {
    let t = g.map(w => w.text).join(' ').replace(/[,;:]+$/, ''); if (style.caption.uppercase) t = t.toLocaleUpperCase();
    return { startS: g[0]!.startS, endS: g.at(-1)!.endS, text: t, lines: wrapGreedy(t, maxChars, style.caption.maxLines) };
  });
  // timing: stretch short cues up to CUE_MIN_S when the next cue leaves room, clamp long ones, remove every overlap
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i]!, next = cues[i + 1];
    const limit = next ? next.startS - FRAME : totalS;
    c.endS = Math.min(Math.max(c.endS, c.startS + CUE_MIN_S), c.startS + CUE_MAX_S, limit);
    c.startS = +c.startS.toFixed(3); c.endS = +c.endS.toFixed(3);
    if (c.endS <= c.startS) c.endS = +(c.startS + FRAME).toFixed(3);
  }
  for (let i = 1; i < cues.length; i++) if (cues[i]!.startS < cues[i - 1]!.endS) cues[i - 1]!.endS = +(cues[i]!.startS - FRAME).toFixed(3);
  return cues.filter(c => c.endS > c.startS);
}

const tc = (s: number) => { const cs = Math.round(s * 100); const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, sec = Math.floor(cs / 100) % 60, c = cs % 100; return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(c).padStart(2, '0')}`; };
const esc = (t: string) => t.replace(/\\/g, '＼').replace(/[{}]/g, '');

export interface AssOpts { width: number; height: number; safe: { left: number; top: number; right: number; bottom: number }; style: StyleSpec; cues: Cue[]; headline: { text: string; startS: number; endS: number }[]; fontName?: string }
export function buildAss(o: AssOpts): { ass: string; fontSize: number; headlineSize: number } {
  const { width: W, height: H, safe } = o, font = o.fontName ?? 'Arial';
  const size = Math.round(H * o.style.caption.sizeFrac * (W > H ? 1.15 : 1)), outline = Math.max(2, Math.round(size * 0.075));
  const hsize = Math.round(size * 1.15);
  const mL = safe.left, mR = W - safe.right, bottomPad = Math.round(size * 0.3);
  const mvBottom = H - safe.bottom + bottomPad, mvTop = safe.top + Math.round(outline * 1.5);
  const sty = (name: string, sz: number, align: number, mv: number, prim: string) =>
    `Style: ${name},${font},${sz},${prim},&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,${outline},0,${align},${mL},${mR},${mv},1`;
  const pop = o.style.caption.popIn ? `{\\fad(70,50)\\fscx72\\fscy72\\t(0,120,\\fscx100\\fscy100)}` : `{\\fad(120,100)}`;
  const lines: string[] = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 2', 'ScaledBorderAndShadow: yes', 'YCbCr Matrix: None', '',
    '[V4+ Styles]', 'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
    sty('Cap', size, 2, mvBottom, '&H00FFFFFF'), sty('Head', hsize, 8, mvTop, '&H0000E0FF'), '',
    '[Events]', 'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text',
  ];
  for (const c of o.cues) lines.push(`Dialogue: 0,${tc(c.startS)},${tc(c.endS)},Cap,,0,0,0,,${pop}${c.lines.map(esc).join('\\N')}`);
  for (const h of o.headline) lines.push(`Dialogue: 1,${tc(h.startS)},${tc(h.endS)},Head,,0,0,0,,{\\fad(80,80)\\fscx60\\fscy60\\t(0,160,\\fscx100\\fscy100)}${wrapGreedy(h.text.toLocaleUpperCase(), charsPerLine(W - mL - mR, hsize, true), 3).map(esc).join('\\N')}`);
  return { ass: lines.join('\n') + '\n', fontSize: size, headlineSize: hsize };
}
