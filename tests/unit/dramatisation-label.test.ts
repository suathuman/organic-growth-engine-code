import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { CAP_HEIGHT_RATIO, LABEL_THRESHOLDS, checkLabelMeta, intersectSafeBox, labelSpans, labelSpec, overlayFilter, planLabel, sampleTimes, textSafeBelowLabel, type LabelMeta } from '../../engines/editing/label.js';
import { EDIT_PLATFORMS, PLATFORM_SPECS, safeBoxPx, type Aspect } from '../../engines/editing/specs.js';

const sh = (id: string, sha: string, start: number, frames: number) => ({ id, sourceSha: sha, tlStartFrame: start, frames });

describe('placement: inside every platform safe box, legible on mobile', () => {
  it('9:16 intersection is the strictest margin of IG/TikTok/YT Shorts/FB Reels', () => {
    expect(intersectSafeBox('9:16')).toEqual({ left: 60, top: 250, right: 940, bottom: 1440 });
  });
  for (const aspect of ['9:16', '1:1', '4:5', '16:9'] as Aspect[]) it(`${aspect}: rect fits every platform that offers the aspect, cap height ≥ 1.4 % H`, () => {
    const { rect, fontSize } = labelSpec(aspect);
    for (const p of EDIT_PLATFORMS) {
      if (!PLATFORM_SPECS[p].safe[aspect]) continue; const s = safeBoxPx(p, aspect);
      expect(rect.x).toBeGreaterThanOrEqual(s.left); expect(rect.y).toBeGreaterThanOrEqual(s.top);
      expect(rect.x + rect.w).toBeLessThanOrEqual(s.right); expect(rect.y + rect.h).toBeLessThanOrEqual(s.bottom);
    }
    const H = { '9:16': 1920, '1:1': 1080, '4:5': 1350, '16:9': 1080 }[aspect];
    expect(fontSize * CAP_HEIGHT_RATIO / H).toBeGreaterThanOrEqual(LABEL_THRESHOLDS.minCapHeightFrac);
    expect(rect.x % 2 + rect.y % 2 + rect.w % 2 + rect.h % 2).toBe(0);   // chroma-aligned
  });
  it('captions/headline move below the plate strip', () => {
    const { rect } = labelSpec('9:16'); const t = textSafeBelowLabel(safeBoxPx('instagram', '9:16'), rect);
    expect(t.top).toBeGreaterThan(rect.y + rect.h);
  });
});

describe('spans', () => {
  it('only AI-source shots, adjacent ones merged into one persistent span', () => {
    const { aiShots, spans } = labelSpans([sh('s0', 'own', 0, 30), sh('s1', 'ai', 30, 30), sh('s2', 'ai', 60, 15), sh('s3', 'own', 75, 30), sh('s4', 'ai', 105, 30)], ['ai']);
    expect(aiShots.map(s => s.shotId)).toEqual(['s1', 's2', 's4']);
    expect(spans).toEqual([{ startS: 1, endS: 2.5, shotIds: ['s1', 's2'] }, { startS: 3.5, endS: 4.5, shotIds: ['s4'] }]);
    expect(overlayFilter({ rect: { x: 60, y: 250, w: 350, h: 74 }, spans })).toBe("overlay=x=60:y=250:eof_action=repeat:enable='between(t\\,1.000\\,2.4995)+between(t\\,3.500\\,4.4995)'");
  });
  it('crossfades: the plate covers the WHOLE transition on both sides of an AI shot (its segment holds only half)', () => {
    const shots = [{ ...sh('s0', 'own', 0, 30), transitionOut: { frames: 6 } }, { ...sh('s1', 'ai', 30, 30), transitionOut: { frames: 6 } }, { ...sh('s2', 'own', 60, 30), transitionOut: null }];
    const { aiShots, spans } = labelSpans(shots, ['ai']);
    expect(aiShots).toEqual([{ shotId: 's1', sourceSha: 'ai', startS: 1, endS: 2 }]);
    expect(spans).toEqual([{ startS: 0.8, endS: 2.2, shotIds: ['s1'] }]);
  });
  it('no AI shot in the cut → no plate', () => { expect(planLabel([sh('s0', 'own', 0, 30)] as never, '9:16', ['ai'])).toBeNull(); });
  it('sample times are frame centres strictly inside the span', () => {
    const t = sampleTimes({ startS: 1.5, endS: 3 }); expect(t).toEqual([1.55, 2.25, 2.95]);
    const one = sampleTimes({ startS: 1, endS: 1 + 1 / 30 }); expect(one.length).toBe(1); expect(one[0]!).toBeGreaterThan(1); expect(one[0]!).toBeLessThan(1 + 1 / 30);
  });
});

describe('metadata checks (before any decoding)', () => {
  const png = Buffer.from('plate');
  const good = (): LabelMeta => ({ schema: 'oge.dramatisation_label.v1', text: 'Dramatisation', frameW: 1080, frameH: 1920, rect: labelSpec('9:16').rect, fontSize: labelSpec('9:16').fontSize,
    pngSha256: crypto.createHash('sha256').update(png).digest('hex'), pngBase64: png.toString('base64'), spans: [{ startS: 1, endS: 2, shotIds: ['s1'] }], aiShots: [{ shotId: 's1', sourceSha: 'x', startS: 1, endS: 2 }], placement: '' });
  it('a well-formed record passes', () => { expect(checkLabelMeta(good())).toEqual([]); });
  it('missing / old records are unverified', () => { expect(checkLabelMeta(null)).toEqual(['label_meta_missing']); expect(checkLabelMeta({} as LabelMeta)).toEqual(['label_meta_missing']); });
  it('tampering is caught', () => {
    expect(checkLabelMeta({ ...good(), text: 'AI' })).toContain('label_text_not_dramatisation');
    expect(checkLabelMeta({ ...good(), aiShots: [] })).toContain('no_ai_shot_recorded');
    expect(checkLabelMeta({ ...good(), aiShots: [{ shotId: 's9', sourceSha: 'x', startS: 2, endS: 3 }] })).toContain('ai_shot_unlabelled:s9');
    expect(checkLabelMeta({ ...good(), pngBase64: Buffer.from('other').toString('base64') })).toContain('label_png_sha_mismatch');
    expect(checkLabelMeta({ ...good(), rect: { x: 60, y: 140, w: 350, h: 74 } })).toContain('label_outside_platform_safe_zone');   // TikTok-safe but under the IG header
    expect(checkLabelMeta({ ...good(), rect: { x: 900, y: 250, w: 350, h: 74 } })).toContain('label_outside_platform_safe_zone'); // into the action rail
    expect(checkLabelMeta({ ...good(), fontSize: 20 })).toContain('label_too_small_for_mobile');
  });
});
