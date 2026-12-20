/** Real ffmpeg renders for the Dramatisation plate: 3 shots (owned testsrc2 / AI dark noise / owned), plate over the AI shot only. */
import path from 'node:path';
import { renderEdl, type RenderResult } from '../../engines/editing/render.js';
import { ffmpeg } from '../../engines/editing/proc.js';
import { planLabel, textSafeBelowLabel } from '../../engines/editing/label.js';
import { safeBoxPx } from '../../engines/editing/specs.js';
import type { Edl, EdlShot } from '../../engines/editing/types.js';

export const W = 1080, H = 1920;

const shot = (id: string, source: string, sourceSha: string, tlStartFrame: number, frames: number): EdlShot => ({
  id, role: 'main', source, sourceSha, srcStartS: 0, tlStartFrame, frames, transitionOut: null,
  reframe: { mode: 'crop', srcW: W, srcH: H, zoom: 1, scaledW: W, scaledH: H, cropX: 0, cropY: 0, centre: { cx: 0.5, cy: 0.5, basis: 'centre' }, visibleAreaFrac: 1 } as EdlShot['reframe'],
  colour: { lumaBefore: 0.4, satBefore: 0.3, brightness: 0, contrast: 1, saturation: 1, lumaAfterEst: 0.4 }, score: null, hasSpeech: false,
});
export function labelEdl(A: string, B: string, withLabel: boolean): Edl {
  const shots = [shot('s00', A, 'a'.repeat(64), 0, 45), shot('s01', B, 'b'.repeat(64), 45, 45), shot('s02', A, 'a'.repeat(64), 90, 30)];
  const label = withLabel ? planLabel(shots, '9:16', ['b'.repeat(64)]) : null;
  const safe = safeBoxPx('instagram', '9:16');
  return {
    schema: 'oge.edl.v1', objective: { style: 'ugc', targetDurationS: 4, platform: 'instagram', hookWindowS: 1.5, captionsFromSpeech: false, musicTrackId: null, headline: 'scalpriva', ...(withLabel && { dramatisationLabel: { aiSourceShas: ['b'.repeat(64)] } }) },
    platform: 'instagram', aspect: '9:16', width: W, height: H, fps: 30, totalFrames: 120, durationS: 4, specStatus: 'UNVERIFIED', shots, cuts: [],
    dialogue: [], captions: [], headline: [{ text: 'scalpriva', startS: 0.2, endS: 3.5 }], music: null, sfx: [], audio: { targetLufs: -14, truePeakDbtp: -1 },
    export: { videoCodec: 'libx264', profile: 'high', pixFmt: 'yuv420p', crf: 20, maxrateKbps: 8000, audioKbps: 128, faststart: true, maxBytes: 300 * 1024 ** 2 },
    beat: null, safeZone: label ? textSafeBelowLabel(safe, label.rect) : safe, watermarkFlags: [], decisions: [], warnings: [], label,
  };
}

export async function renderLabelFixture(dir: string): Promise<{ A: string; B: string; labelled: RenderResult; plain: RenderResult }> {
  const A = path.join(dir, 'owned.mp4'), B = path.join(dir, 'ai_dark.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=30:d=4`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', A]);
  // the AI "result" shot is DARK moving noise: the hardest background for a dark plate
  await ffmpeg(['-f', 'lavfi', '-i', `color=c=0x181818:s=${W}x${H}:r=30:d=4,noise=alls=40:allf=t`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', B]);
  return { A, B, labelled: await renderEdl(labelEdl(A, B, true), path.join(dir, 'labelled.mp4')), plain: await renderEdl(labelEdl(A, B, false), path.join(dir, 'plain.mp4')) };
}
