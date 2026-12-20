/**
 * Editing registry: the ONE place where platform export specs, safe zones and style pacing live.
 * Platform numbers are creator-guidance conventions recorded WITHOUT network access (session rule: no network) — every row is
 * status UNVERIFIED (spec §0) until re-checked against the platform's current documentation; the engine treats them as
 * conservative working values and records `specStatus` in each EDL/QC report so nobody mistakes them for DOC_VERIFIED.
 */
export const EDIT_PLATFORMS = ['instagram', 'tiktok', 'youtube_shorts', 'facebook_reels', 'youtube_long'] as const;
export type EditPlatform = (typeof EDIT_PLATFORMS)[number];
export type Aspect = '9:16' | '16:9' | '1:1' | '4:5';
export type Style = 'ugc' | 'cinematic' | 'product_demo' | 'fashion_editorial' | 'fast_hook';
export const STYLES: Style[] = ['ugc', 'cinematic', 'product_demo', 'fashion_editorial', 'fast_hook'];

export const FPS = 30; // timeline + export frame rate (sources 16–60 fps are normalised to CFR 30 before any cut maths)
export const RESOLUTION: Record<Aspect, { w: number; h: number }> = { '9:16': { w: 1080, h: 1920 }, '16:9': { w: 1920, h: 1080 }, '1:1': { w: 1080, h: 1080 }, '4:5': { w: 1080, h: 1350 } };

/** Safe zone = the box (fractions of the frame) in which captions/text may be placed so platform UI does not cover them. */
export interface SafeBox { left: number; top: number; right: number; bottom: number }
export interface PlatformEditSpec {
  platform: EditPlatform; defaultAspect: Aspect; aspects: Aspect[];
  minDurationS: number; maxDurationS: number; maxBytes: number; maxVideoKbps: number; audioKbps: number;
  loudnessLufs: number; truePeakDbtp: number;
  safe: Partial<Record<Aspect, SafeBox>>;
  specStatus: 'UNVERIFIED'; source: string;
}
/** Pixel margins are quoted at the 1080x1920 reference and converted to fractions. */
const px = (l: number, t: number, r: number, b: number, W: number, H: number): SafeBox => ({ left: l / W, top: t / H, right: 1 - r / W, bottom: 1 - b / H });
const FEED = px(54, 54, 54, 108, 1080, 1350); // 5% title-safe + room for the feed caption/progress bar
const SQUARE = px(54, 54, 54, 108, 1080, 1080);
const WIDE = px(96, 54, 96, 108, 1920, 1080); // 16:9: 5% action-safe + bottom strip for player controls
export const PLATFORM_SPECS: Record<EditPlatform, PlatformEditSpec> = {
  tiktok: { platform: 'tiktok', defaultAspect: '9:16', aspects: ['9:16', '1:1', '4:5'], minDurationS: 3, maxDurationS: 600, maxBytes: 287 * 1024 ** 2, maxVideoKbps: 12_000, audioKbps: 192, loudnessLufs: -14, truePeakDbtp: -1,
    safe: { '9:16': px(60, 130, 120, 480, 1080, 1920), '1:1': SQUARE, '4:5': FEED },
    specStatus: 'UNVERIFIED', source: 'TikTok creator-guide convention: ~130 px top (search/following bar), ~480 px bottom (caption/CTA), ~120 px right (action rail) at 1080x1920; loudness −14 LUFS is the common streaming-platform target. Not re-checked for 2026.' },
  instagram: { platform: 'instagram', defaultAspect: '9:16', aspects: ['9:16', '1:1', '4:5'], minDurationS: 3, maxDurationS: 90, maxBytes: 300 * 1024 ** 2, maxVideoKbps: 10_000, audioKbps: 192, loudnessLufs: -14, truePeakDbtp: -1,
    safe: { '9:16': px(60, 250, 120, 340, 1080, 1920), '1:1': SQUARE, '4:5': FEED },
    specStatus: 'UNVERIFIED', source: 'Instagram Reels convention: ~250 px top (header), ~340 px bottom (caption/audio row), ~120 px right (action column); feed 4:5/1:1 use 5% margins. publishing-engine/platforms.ts lists 540x960 min and 90 s+ Reels as UNVERIFIED too.' },
  youtube_shorts: { platform: 'youtube_shorts', defaultAspect: '9:16', aspects: ['9:16'], minDurationS: 1, maxDurationS: 180, maxBytes: 500 * 1024 ** 2, maxVideoKbps: 12_000, audioKbps: 192, loudnessLufs: -14, truePeakDbtp: -1,
    safe: { '9:16': px(60, 180, 140, 380, 1080, 1920) },
    specStatus: 'UNVERIFIED', source: 'YouTube Shorts convention: ~180 px top, ~380 px bottom (title/channel/subscribe), ~140 px right (like/comment rail). YouTube normalises to ≈ −14 LUFS. Max 180 s is the 2024+ Shorts limit as remembered, not re-checked.' },
  facebook_reels: { platform: 'facebook_reels', defaultAspect: '9:16', aspects: ['9:16', '4:5', '1:1'], minDurationS: 3, maxDurationS: 90, maxBytes: 300 * 1024 ** 2, maxVideoKbps: 10_000, audioKbps: 192, loudnessLufs: -14, truePeakDbtp: -1,
    safe: { '9:16': px(60, 210, 120, 400, 1080, 1920), '1:1': SQUARE, '4:5': FEED },
    specStatus: 'UNVERIFIED', source: 'Facebook Reels convention (similar to Instagram): ~210 px top, ~400 px bottom, ~120 px right. docs/research/facebook-graph-api.md covers the API, not the UI overlay geometry.' },
  youtube_long: { platform: 'youtube_long', defaultAspect: '16:9', aspects: ['16:9'], minDurationS: 1, maxDurationS: 3600, maxBytes: 2 * 1024 ** 3, maxVideoKbps: 16_000, audioKbps: 256, loudnessLufs: -14, truePeakDbtp: -1,
    safe: { '16:9': WIDE },
    specStatus: 'UNVERIFIED', source: 'YouTube 16:9 convention: 5% title/action-safe margins + ~10% bottom strip for player controls and end-card overlays; −14 LUFS reference level.' },
};
export function safeBoxPx(platform: EditPlatform, aspect: Aspect) {
  const b = PLATFORM_SPECS[platform].safe[aspect]; if (!b) throw new Error(`no safe zone for ${platform} ${aspect}`);
  const { w, h } = RESOLUTION[aspect];
  return { left: Math.round(b.left * w), top: Math.round(b.top * h), right: Math.round(b.right * w), bottom: Math.round(b.bottom * h) };
}

export type Transition = 'cut' | 'fade' | 'fadeblack' | 'dissolve' | 'wipeleft';
export interface StyleSpec {
  style: Style;
  shotMinS: number; shotMaxS: number; shotTargetS: number;
  /** boundaries may use these transitions; 'cut' is always allowed. xfadeEvery: every n-th boundary is a transition (0 = never). */
  transitions: Transition[]; xfadeEvery: number; xfadeS: number;
  /** relative weights for shot scoring (all features are percentile-normalised to 0..1 across the candidate pool) */
  weights: { motion: number; sharp: number; subject: number; sat: number; steady: number };
  grade: { lumaTarget: number; satTarget: number; contrast: number; maxBright: number; maxSat: number };
  caption: { sizeFrac: number; maxWordsPerCue: number; popIn: boolean; maxLines: number; uppercase: boolean };
  sfx: 'hit_on_cut' | 'whoosh_on_xfade' | 'none';
  musicGainDb: number; duckDb: number;
}
export const STYLE_SPECS: Record<Style, StyleSpec> = {
  fast_hook: { style: 'fast_hook', shotMinS: 0.5, shotMaxS: 1.2, shotTargetS: 0.8, transitions: ['cut'], xfadeEvery: 0, xfadeS: 0,
    weights: { motion: 0.45, sharp: 0.2, subject: 0.25, sat: 0.1, steady: 0 }, grade: { lumaTarget: 0.47, satTarget: 0.42, contrast: 1.08, maxBright: 0.14, maxSat: 1.3 },
    caption: { sizeFrac: 0.044, maxWordsPerCue: 3, popIn: true, maxLines: 2, uppercase: true }, sfx: 'hit_on_cut', musicGainDb: -3, duckDb: 10 },
  ugc: { style: 'ugc', shotMinS: 1.5, shotMaxS: 4, shotTargetS: 2.4, transitions: ['cut'], xfadeEvery: 0, xfadeS: 0,
    weights: { motion: 0.2, sharp: 0.3, subject: 0.4, sat: 0.1, steady: 0 }, grade: { lumaTarget: 0.45, satTarget: 0.36, contrast: 1.03, maxBright: 0.14, maxSat: 1.2 },
    caption: { sizeFrac: 0.042, maxWordsPerCue: 4, popIn: true, maxLines: 2, uppercase: false }, sfx: 'none', musicGainDb: -9, duckDb: 14 },
  cinematic: { style: 'cinematic', shotMinS: 2.5, shotMaxS: 5.5, shotTargetS: 3.6, transitions: ['fade', 'dissolve', 'fadeblack'], xfadeEvery: 1, xfadeS: 0.6,
    weights: { motion: 0.1, sharp: 0.35, subject: 0.25, sat: 0.1, steady: 0.2 }, grade: { lumaTarget: 0.4, satTarget: 0.32, contrast: 1.1, maxBright: 0.14, maxSat: 1.1 },
    caption: { sizeFrac: 0.038, maxWordsPerCue: 5, popIn: false, maxLines: 2, uppercase: false }, sfx: 'whoosh_on_xfade', musicGainDb: -4, duckDb: 12 },
  product_demo: { style: 'product_demo', shotMinS: 1.6, shotMaxS: 3.6, shotTargetS: 2.4, transitions: ['cut'], xfadeEvery: 0, xfadeS: 0,
    weights: { motion: 0.15, sharp: 0.4, subject: 0.3, sat: 0.1, steady: 0.05 }, grade: { lumaTarget: 0.5, satTarget: 0.38, contrast: 1.04, maxBright: 0.14, maxSat: 1.2 },
    caption: { sizeFrac: 0.04, maxWordsPerCue: 4, popIn: true, maxLines: 2, uppercase: false }, sfx: 'none', musicGainDb: -6, duckDb: 12 },
  fashion_editorial: { style: 'fashion_editorial', shotMinS: 1.2, shotMaxS: 3, shotTargetS: 1.9, transitions: ['cut', 'dissolve'], xfadeEvery: 4, xfadeS: 0.25,
    weights: { motion: 0.25, sharp: 0.3, subject: 0.3, sat: 0.1, steady: 0.05 }, grade: { lumaTarget: 0.44, satTarget: 0.34, contrast: 1.08, maxBright: 0.14, maxSat: 1.1 },
    caption: { sizeFrac: 0.036, maxWordsPerCue: 5, popIn: false, maxLines: 2, uppercase: true }, sfx: 'none', musicGainDb: -4, duckDb: 12 },
};
