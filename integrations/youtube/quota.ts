/**
 * YouTube Data API quota accounting (contract §3.2, fetched 2026-11-28).
 *   default 10,000 units/day for most methods; SEPARATE buckets: 100 `videos.insert` calls/day and 100 `search.list` calls/day;
 *   reset at midnight Pacific Time. The videos.insert page says "1 unit in the Video Uploads bucket" while a Dec-2025 revision note says
 *   ~100 units → the 100-calls/day bucket is treated as binding (contract §3 UNVERIFIED). Limits are overridable (quota extension).
 */
export type QuotaBucket = 'default' | 'video_uploads' | 'search';
export interface QuotaCost { bucket: QuotaBucket; units: number }
const COST: Record<string, QuotaCost> = {
  'videos.insert': { bucket: 'video_uploads', units: 1 }, 'search.list': { bucket: 'search', units: 1 },
  'videos.list': { bucket: 'default', units: 1 }, 'channels.list': { bucket: 'default', units: 1 }, 'commentThreads.list': { bucket: 'default', units: 1 },
  'comments.list': { bucket: 'default', units: 1 }, 'playlistItems.list': { bucket: 'default', units: 1 },
  'videos.update': { bucket: 'default', units: 50 }, 'commentThreads.insert': { bucket: 'default', units: 50 }, 'comments.insert': { bucket: 'default', units: 50 },
  'comments.setModerationStatus': { bucket: 'default', units: 50 }, 'thumbnails.set': { bucket: 'default', units: 50 },
};
export const DEFAULT_LIMITS: Record<QuotaBucket, number> = { default: 10_000, video_uploads: 100, search: 100 };

/** Cost of a documented method; an undocumented method throws (never guess a quota cost). */
export function youtubeQuotaCost(method: string): QuotaCost {
  const c = COST[method]; if (!c) throw new Error(`quota cost not documented for ${method}`); return c;
}
const PT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
/** Pacific-Time calendar day (YYYY-MM-DD) of an instant — the quota day. */
export const pacificDay = (ms: number) => PT.format(new Date(ms));
/** First instant (minute resolution) of the next Pacific-Time day. */
export function nextQuotaResetMs(ms: number): number {
  const d = pacificDay(ms); let t = Math.floor(ms / 60_000) * 60_000;
  for (let i = 0; i < 26 * 60; i++) { t += 60_000; if (pacificDay(t) !== d) return t; }
  throw new Error('unreachable');
}

/** In-process usage tracker (single worker). Persist `snapshot()` if more than one process spends the same project quota. */
export class QuotaTracker {
  private day = ''; private used: Record<QuotaBucket, number> = { default: 0, video_uploads: 0, search: 0 };
  constructor(private limits: Record<QuotaBucket, number> = DEFAULT_LIMITS, private now: () => number = Date.now) {}
  private roll() { const d = pacificDay(this.now()); if (d !== this.day) { this.day = d; this.used = { default: 0, video_uploads: 0, search: 0 }; } }
  can(method: string, times = 1): { ok: boolean; bucket: QuotaBucket; remaining: number; resetAtMs: number } {
    this.roll(); const c = youtubeQuotaCost(method); const need = c.units * times;
    return { ok: this.used[c.bucket] + need <= this.limits[c.bucket], bucket: c.bucket, remaining: Math.max(0, this.limits[c.bucket] - this.used[c.bucket]), resetAtMs: nextQuotaResetMs(this.now()) };
  }
  spend(method: string, times = 1) { this.roll(); const c = youtubeQuotaCost(method); this.used[c.bucket] += c.units * times; }
  snapshot() { this.roll(); return { day: this.day, used: { ...this.used }, limits: { ...this.limits } }; }
}
