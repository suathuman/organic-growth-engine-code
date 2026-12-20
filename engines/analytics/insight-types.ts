/** Shared shape of the per-platform insight readers (Instagram / YouTube / TikTok / Facebook). null ≠ 0: an absent metric is NULL with a reason. */
export interface Snapshot { metric: string; value: number | null; nullReason: string | null; definition: string }
export class InsightError extends Error {
  constructor(public klass: 'auth' | 'permission' | 'rate_limit' | 'transient' | 'not_found' | 'invalid' | 'unknown', public retryable: boolean, msg: string, public retryAfterMs?: number) { super(msg); this.name = 'InsightError'; }
}
export interface InsightReader { platform: 'instagram' | 'youtube' | 'tiktok' | 'facebook'; provider: string; read(token: string, remoteId: string): Promise<Snapshot[]> }
export const nn = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : null);
