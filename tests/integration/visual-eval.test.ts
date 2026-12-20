/**
 * Visual evaluation machine metrics against constructed fixtures (synthetic rule tests — NOT tests of generated output).
 * Oracles are set by construction: flickering vs. steady clip, blurred vs. sharp image, on-palette vs. off-palette image, cuts.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PIXI_BIN, pythonPath } from '../../engines/deep-research/media-segments.js';
import { CODE_DIR } from '../../infrastructure/database/config.js';

let dir = '', py = '';
const FF = path.join(PIXI_BIN, 'ffmpeg');
const ff = (args: string[]) => execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const evalf = (f: string, extra: string[] = []) => JSON.parse(execFileSync(py, ['-I', path.join(CODE_DIR, 'workers/media/visual_eval.py'), f, '--bin', PIXI_BIN, ...extra]).toString());
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-veval-')); py = pythonPath();
  ff(['-f', 'lavfi', '-i', 'color=c=gray:s=360x640:r=25:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'steady.mp4')]);
  ff(['-f', 'lavfi', '-i', 'color=c=gray:s=360x640:r=25:d=3', '-vf', "eq=brightness='0.25*mod(n,2)':eval=frame", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'flicker.mp4')]);
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=720x1280', '-frames:v', '1', path.join(dir, 'sharp.png')]);
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=720x1280', '-vf', 'gblur=sigma=8', '-frames:v', '1', path.join(dir, 'blur.png')]);
  ff(['-f', 'lavfi', '-i', 'color=c=0xE8E4DA:s=360x640', '-frames:v', '1', path.join(dir, 'onpal.png')]);
  ff(['-f', 'lavfi', '-i', 'color=c=0x00FF00:s=360x640', '-frames:v', '1', path.join(dir, 'offpal.png')]);
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=360x640:r=25:d=1', '-f', 'lavfi', '-i', 'color=c=blue:s=360x640:r=25:d=1', '-filter_complex', '[0][1]concat=n=2:v=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'cut.mp4')]);
}, 120_000);

describe('visual_eval machine metrics', () => {
  it('temporal flicker separates a flickering clip from a steady one', () => {
    const s = evalf(path.join(dir, 'steady.mp4')), f = evalf(path.join(dir, 'flicker.mp4'));
    expect(s.metrics.temporal_flicker_score).toBeGreaterThan(0.99); expect(f.metrics.temporal_flicker_score).toBeLessThan(0.9);
  });
  it('blur metric ranks a blurred image above a sharp one; aspect check', () => {
    const sh = evalf(path.join(dir, 'sharp.png'), ['--expect-aspect', '9:16']), bl = evalf(path.join(dir, 'blur.png'));
    expect(bl.metrics.blur_mean).toBeGreaterThan(sh.metrics.blur_mean); expect(sh.metrics.aspect_ok).toBe(true);
  });
  it('palette distance: on-palette ≈ 0, off-palette large', () => {
    const P = ['--palette', '#E8E4DA,#2B2B2B,#4A5B70'];
    expect(evalf(path.join(dir, 'onpal.png'), P).metrics.palette_distance_mean).toBeLessThan(5);
    expect(evalf(path.join(dir, 'offpal.png'), P).metrics.palette_distance_mean).toBeGreaterThan(100);
  });
  it('scene cuts counted; human-judgement dimensions are never machine-scored', () => {
    const c = evalf(path.join(dir, 'cut.mp4'));
    expect(c.metrics.scene_cuts).toBe(1); expect(c.requires_review).toEqual(expect.arrayContaining(['product_fidelity', 'human_anatomy', 'prompt_adherence']));
    expect(c.score_source).toBe('machine_metric');
  });
});
