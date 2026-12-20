/**
 * TikTok API for Business — Accounts API VIDEO PUBLISH adapter (provider 'tiktok_business', platform 'tiktok'). Acceptance G4.
 * Source: docs/research/community-accounts-apis-2026-11-29.md §4a [S3] (POST /open_api/v1.3/business/video/publish/ "publishes a PUBLIC video post to an owned
 * TikTok Account"; `business_id` (= open_id), `video_url` on a VERIFIED URL property, post_info{caption<=2200,is_brand_organic,is_branded_content,is_ai_generated,
 * upload_to_draft,...}; returns `share_id`; status via /business/publish/status/; 6/min and 15/day per account). This is a DIFFERENT product from the
 * developers.tiktok.com Content Posting API ("Direct Post", integrations/tiktok/direct-post.ts), whose unaudited clients are limited to SELF_ONLY.
 *
 * DEFAULT OFF, FAIL CLOSED. Nothing here can run unless ALL of these hold (each is enforced, none is a flag you can forget):
 *   1. the caller passes `unverifiedBusinessApi: true` (request/response FIELD NAMES below are UNVERIFIED: the portal pages were read as rendered text, no schema);
 *   2. the shared preflight finds an ATTESTED eligibility evidence record on the account's capability (Accounts API access form approved + verified domain),
 *      see `tiktokBusinessSubject` — otherwise `tiktok_business_not_eligible` (DENIED);
 *   3. the media URL is on a verified host (`verifiedHosts`); otherwise the call is `not_sent` and nothing leaves the process.
 *
 * EFFECT BOUNDARY = the publish POST. Its response carries only `share_id` (UNVERIFIED shape). Auth/permission/rate limit → not_sent; 4xx business error → rejected;
 * network/5xx/2xx-without-share_id → AMBIGUOUS (throw → UNKNOWN_REMOTE, never retried; no handle exists to resolve it, so reconcile never adopts a guess).
 * REMOTE ID: the ack stores the `share_id`. Reconcile reads /business/publish/status/ by it; once the video exists the readback returns the VIDEO id
 * (`replacesRemoteId = share_id`), which reconcile adopts as the publication's remote id (exact-match swap) — the id the community poller and analytics need.
 * READBACK proves only what the response states: account (`business_id`), visibility, and labels are reported ONLY if present in the response; anything missing stays
 * undefined/null and reconcile falls through to QUARANTINED (operator review), never to "verified".
 */
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import type { PublishAck, PublishAdapter, PublishHooks, PublishNotSent, PublishReject, Readback } from '../../engines/publishing-engine/delivery.js';
import type { Http } from './http.js';

export const TTB_PUBLISH_BASE = 'https://business-api.tiktok.com/open_api/v1.3';
/** Separate allowlist (do NOT widen TT_HOSTS of the Content Posting transport). */
export const TTB_PUBLISH_HOSTS = ['business-api.tiktok.com'] as const;
export interface TikTokBusinessPublishOptions {
  http: Http; tokenFor(m: Manifest): Promise<string>;
  /** Public URL of the media on a VERIFIED URL property of the account (the API pulls the video from it; it does not accept bytes). null → cannot publish. */
  mediaUrlFor(m: Manifest, sha256: string): Promise<string | null>;
  /** Hosts verified as URL properties for this app/account (from the eligibility evidence). Exact host match. */
  verifiedHosts: readonly string[];
  /** Explicit opt-in: field names are UNVERIFIED. */
  unverifiedBusinessApi: boolean; baseUrl?: string;
}
const json = (r: { json: unknown }) => (r.json ?? {}) as { code?: number; message?: string; data?: Record<string, unknown> };
const rejectCode = (http: number, code: number | undefined) => `tiktok:${http}:${code ?? 'x'}`;

export class TikTokBusinessPublishAdapter implements PublishAdapter {
  readonly provider = 'tiktok_business';
  private base: string;
  constructor(private o: TikTokBusinessPublishOptions) {
    if (!o.unverifiedBusinessApi) throw new Error('TikTok Business publish field names are UNVERIFIED: pass unverifiedBusinessApi:true to opt in');
    this.base = o.baseUrl ?? TTB_PUBLISH_BASE;
  }
  private async call(path: string, m: Manifest, body: unknown) {
    return this.o.http.request({ method: 'POST', url: `${this.base}${path}`, headers: { 'access-token': await this.o.tokenFor(m), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  async publish(m: Manifest, media: { sha256: string; bytes: Buffer }, _key: string, _hooks: PublishHooks): Promise<PublishAck | PublishReject | PublishNotSent> {
    if (m.platform !== 'tiktok' || m.provider !== this.provider) return { kind: 'not_sent', code: 'tiktok:wrong_route', retryable: false };
    if (m.visibility !== 'public') return { kind: 'not_sent', code: 'tiktok:only_public_publish_supported', retryable: false };      // the endpoint publishes PUBLIC posts only
    if (m.caption.length > 2200) return { kind: 'not_sent', code: 'tiktok:caption_too_long', retryable: false };
    let url: string | null = null; try { url = await this.o.mediaUrlFor(m, media.sha256); } catch { url = null; }
    let host = ''; try { const u = url ? new URL(url) : null; if (u && u.protocol === 'https:' && !u.username && !u.password) host = u.hostname.toLowerCase(); } catch { host = ''; }
    if (!url || !host || !this.o.verifiedHosts.map(h => h.toLowerCase()).includes(host)) return { kind: 'not_sent', code: 'tiktok:media_url_not_on_verified_domain', retryable: false };
    const body = { business_id: m.accountExternalId, video_url: url,
      post_info: { caption: m.caption, is_brand_organic: m.disclosures.own_brand, is_branded_content: m.disclosures.paid_partnership, is_ai_generated: m.disclosures.synthetic, upload_to_draft: false } };   // UNVERIFIED field names
    let r; try { r = await this.call('/business/video/publish/', m, body); } catch { throw new Error('tiktok publish outcome unknown (network/timeout)'); }
    const j = json(r);
    if (r.status === 429) return { kind: 'not_sent', code: 'tiktok:rate_limit', retryable: true, retryAfterMs: Math.max(1000, Number(r.headers['retry-after'] ?? 60) * 1000) };
    if (r.status === 401 || r.status === 403 || j.code === 40104 || j.code === 40105) return { kind: 'not_sent', code: `tiktok:auth:${r.status}`, retryable: false };
    if (r.status >= 500) throw new Error(`tiktok publish ambiguous ${r.status}`);
    if (r.status >= 400 || (typeof j.code === 'number' && j.code !== 0)) return { kind: 'rejected', code: rejectCode(r.status, j.code) };
    const share = j.data?.share_id; if (typeof share !== 'string' || !share) throw new Error('tiktok publish 2xx without share_id');   // ambiguous: an effect may exist
    return { kind: 'accepted', remoteId: share };
  }
  async readback(m: Manifest, remoteId: string | null): Promise<Readback> {
    if (!remoteId) return { found: false };
    const r = await this.call('/business/publish/status/', m, { business_id: m.accountExternalId, share_id: remoteId });     // UNVERIFIED method + field names
    const j = json(r); if (r.status !== 200 || (typeof j.code === 'number' && j.code !== 0)) throw new Error(`tiktok status ${r.status}`);
    const d = (j.data ?? {}) as { status?: string; video_id?: string; business_id?: string; privacy_level?: string; post_info?: Record<string, unknown> };
    if (!d.status) return { found: false };
    const st = d.status.toUpperCase();
    // ADR-025: FAILED is NOT emitted as an absence proof. The documented FAILED status belongs to the Content Posting API
    // (/v2/post/publish/status/fetch/); for the Business API route it is UNVERIFIED, and an unverified field must never trigger an
    // automatic re-post. FAILED therefore stays a found/failed readback → operator path.
    const status: Readback['status'] = st === 'PUBLISH_COMPLETE' || st === 'PUBLISHED' ? 'published' : st === 'FAILED' ? 'failed' : 'processing';
    const pi = d.post_info; const bool = (k: string) => typeof pi?.[k] === 'boolean' ? pi[k] as boolean : null;
    const labels = pi && bool('is_brand_organic') !== null ? { own_brand: bool('is_brand_organic')!, synthetic: bool('is_ai_generated'), paid_partnership: bool('is_branded_content') } : undefined;
    const published = status === 'published' && typeof d.video_id === 'string' && d.video_id.length > 0;
    return { found: true, status, matchedBy: 'remote_id',
      remoteId: published ? d.video_id! : remoteId, ...(published && { replacesRemoteId: remoteId }),
      ...(typeof d.business_id === 'string' && { accountExternalId: d.business_id }),
      ...(d.privacy_level === 'PUBLIC_TO_EVERYONE' && { visibility: 'public' }), ...(labels && { labels }) };
  }
}
