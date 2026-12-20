/**
 * Platform registry (Extension 001 §6): the ONE place platform-specific facts live, so no platform is a hardcoded exception.
 * Every fact carries its verification status (spec §0). Values marked UNVERIFIED must not be relied on for an automatic
 * publish decision — the preflight treats an UNVERIFIED rule as "unknown", never as "allowed".
 */
export const PLATFORMS = ['instagram', 'tiktok', 'youtube', 'facebook'] as const;
export type Platform = (typeof PLATFORMS)[number];
export type Verif = 'DOC_VERIFIED' | 'UNVERIFIED';

export interface MediaRules {
  aspect: { w: number; h: number }; minWidth: number; minHeight: number;
  minDurationMs: number; maxDurationMs: number; minFps: number; maxFps: number;
  videoCodecs: string[]; audioCodecs: string[]; maxBytes: number | null; source: string; status: Verif;
}
export interface PlatformSpec {
  platform: Platform;
  /** What provider_subject_id means for this platform. */
  subjectKind: 'ig_user_id' | 'tiktok_open_id' | 'youtube_channel_id' | 'facebook_page_id';
  subjectPattern: RegExp;
  media: MediaRules;
  /** Remote disclosures the platform API can set (and that readback can confirm). 'unknown' = not established. */
  disclosure: { ai_label: 'api' | 'none' | 'unknown'; paid_partnership: 'api' | 'none' | 'unknown'; source: string };
  scheduling: { supported: boolean | 'unknown'; minLeadMs?: number; maxLeadMs?: number; source: string };
  /** Accounts on other platforms whose automatic sharing can publish INTO this platform (duplicate risk). */
  autoCrosspostSources: Platform[];
  /** Provider-enforced cap on API-published posts per account per rolling 24 h (null = none documented). Enforced by OGE. */
  maxApiPublishesPer24h: number | null;
  /** Which disclosures the provider lets us READ BACK after publishing. 'request_only' = can be set, cannot be confirmed by API. */
  labelReadback: { synthetic: 'readable' | 'request_only' | 'unknown'; paid_partnership: 'readable' | 'request_only' | 'unsupported' | 'unknown' };
  /** Permissions a token must hold for automatic publishing on this platform. */
  requiredPermissions: string[];
}

const IG_REELS: MediaRules = {
  aspect: { w: 9, h: 16 }, minWidth: 540, minHeight: 960, minDurationMs: 3_000, maxDurationMs: 900_000, minFps: 23, maxFps: 60,
  videoCodecs: ['h264', 'hevc'], audioCodecs: ['aac'], maxBytes: 300 * 1024 * 1024,
  source: 'spec §11 (prior audit, not re-checked for 2026)', status: 'UNVERIFIED',
};

export const PLATFORM_SPECS: Record<Platform, PlatformSpec> = {
  instagram: {
    platform: 'instagram', subjectKind: 'ig_user_id', subjectPattern: /^(ig-)?[0-9]{5,25}$/, media: IG_REELS,
    disclosure: { ai_label: 'unknown', paid_partnership: 'unknown', source: 'not yet researched for IG content publishing API' },
    scheduling: { supported: 'unknown', source: 'not yet researched' }, autoCrosspostSources: ['facebook'],
    maxApiPublishesPer24h: null, labelReadback: { synthetic: 'unknown', paid_partnership: 'unknown' }, requiredPermissions: [],
  },
  tiktok: {
    platform: 'tiktok', subjectKind: 'tiktok_open_id', subjectPattern: /^[A-Za-z0-9._-]{4,128}$/, media: { ...IG_REELS, maxDurationMs: 600_000 },
    disclosure: { ai_label: 'unknown', paid_partnership: 'unknown', source: 'spec §11.3' },
    scheduling: { supported: 'unknown', source: 'route-dependent (spec §11.3)' }, autoCrosspostSources: [],
    // OGE publishes TikTok ONLY through the Business Accounts API (Direct Post is denied): "6/min, 15/day per account"
    // (docs/research/community-accounts-apis-2026-11-29.md §4a [S3], DOC_VERIFIED as rendered text, not live-tested)
    maxApiPublishesPer24h: 15, labelReadback: { synthetic: 'unknown', paid_partnership: 'unknown' }, requiredPermissions: [],
  },
  youtube: {
    platform: 'youtube', subjectKind: 'youtube_channel_id', subjectPattern: /^UC[A-Za-z0-9_-]{22}$/, media: { ...IG_REELS, maxDurationMs: 180_000 },
    disclosure: { ai_label: 'unknown', paid_partnership: 'unknown', source: 'not yet researched' },
    scheduling: { supported: 'unknown', source: 'not yet researched' }, autoCrosspostSources: [],
    maxApiPublishesPer24h: null, labelReadback: { synthetic: 'unknown', paid_partnership: 'unknown' }, requiredPermissions: [],
  },
  // Facebook: docs/research/facebook-graph-api.md (F.1, 2026-11-28, DOC_VERIFIED from developers.facebook.com; not live-tested).
  facebook: {
    platform: 'facebook', subjectKind: 'facebook_page_id', subjectPattern: /^[0-9]{5,25}$/,
    media: { aspect: { w: 9, h: 16 }, minWidth: 540, minHeight: 960, minDurationMs: 3_000, maxDurationMs: 90_000, minFps: 24, maxFps: 60,
      videoCodecs: ['h264', 'hevc', 'vp9', 'av1'], audioCodecs: ['aac'], maxBytes: null, // Reels guide states no file-size limit
      source: 'https://developers.facebook.com/docs/video-api/guides/reels-publishing', status: 'DOC_VERIFIED' },
    // is_ai_generated on video_reels FINISH (self-claim). video_reels has NO sponsor_id/branded-content parameter.
    disclosure: { ai_label: 'api', paid_partnership: 'none', source: 'video_reels reference + Reels guide' },
    // Remote scheduling exists (10 min – 29 days) but cancel/reschedule of a scheduled reel is undocumented → OGE schedules
    // LOCALLY and dispatches at due time (ADR-016), so a scheduled post can always be cancelled before it exists remotely.
    scheduling: { supported: true, minLeadMs: 10 * 60_000, maxLeadMs: 29 * 86_400_000, source: 'Reels guide' },
    autoCrosspostSources: ['instagram'], // Accounts Center auto-share is not readable via API → evidence-backed account_links only
    maxApiPublishesPer24h: 30,
    labelReadback: { synthetic: 'request_only', paid_partnership: 'unsupported' },
    requiredPermissions: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
  },
};

export const isPlatform = (x: unknown): x is Platform => typeof x === 'string' && (PLATFORMS as readonly string[]).includes(x);

/** Checks probed media facts (workers/media/probe.py output) against platform rules. Returns violations; [] = conforms. */
export function checkMedia(p: Platform, probe: { width?: number; height?: number; decoded_duration_ms?: number | null; video_codec?: string | null; audio_codec?: string | null; has_audio?: boolean }, byteSize: number): string[] {
  const r = PLATFORM_SPECS[p].media; const e: string[] = [];
  const { width: w, height: h } = probe;
  if (!w || !h || w * r.aspect.h !== h * r.aspect.w) e.push(`aspect_not_${r.aspect.w}:${r.aspect.h}`);
  if ((w ?? 0) < r.minWidth || (h ?? 0) < r.minHeight) e.push('resolution_too_low');
  const d = probe.decoded_duration_ms ?? 0;
  if (d < r.minDurationMs) e.push('too_short'); if (d > r.maxDurationMs) e.push('too_long');
  if (!probe.video_codec || !r.videoCodecs.includes(probe.video_codec)) e.push(`video_codec:${probe.video_codec}`);
  if (probe.has_audio && (!probe.audio_codec || !r.audioCodecs.includes(probe.audio_codec))) e.push(`audio_codec:${probe.audio_codec}`);
  if (r.maxBytes !== null && byteSize > r.maxBytes) e.push('file_too_large');
  return e;
}
