/**
 * Facebook Page Reels publishing adapter (Extension 001 §3) — implements the shared PublishAdapter contract, so it runs
 * behind the same Guardian preflight, CAS-verified bytes, outbox/fencing, budget and tenant isolation as every platform.
 *
 * Flow (docs/research/facebook-graph-api.md §2, DOC_VERIFIED, not live-tested):
 *   1. POST /{page-id}/video_reels upload_phase=start          → video_id  (creates an UNPUBLISHED container only)
 *   2. hooks.recordHandle(video_id)                            → durable BEFORE any effect; throws if our lease was lost
 *   3. POST rupload.facebook.com/video-upload/{v}/{video_id}    → bytes (offset 0, file_size) — still unpublished
 *   4. POST /{page-id}/video_reels upload_phase=finish video_state=PUBLISHED description is_ai_generated  ← THE effect
 * Outcome classification:
 *   - any failure in 1–3 → not_sent (provably nothing was published; same logical effect may be retried later)
 *   - definitive Graph refusal in 4: rate_limit → not_sent(retryable); auth/permission → not_sent(non-retryable, RECONNECT);
 *     invalid/policy/duplicate → rejected; transient/5xx/unknown/network → THROW (ambiguous → UNKNOWN_REMOTE, never retried)
 * Readback: GET /{video-id}?fields=status + membership of the id in GET /{page-id}/video_reels (account proof).
 * Remote scheduling is deliberately not used (cancel/reschedule undocumented) — OGE schedules locally (ADR-016).
 */
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import type { PublishAdapter, PublishAck, PublishHooks, PublishNotSent, PublishReject, Readback } from '../../engines/publishing-engine/delivery.js';
import { authHeader, classifyGraphError, graphUrl, type GraphHttp } from './graph.js';

export const FB_GRAPH_VERSION = 'v27.0'; // latest on 2026-11-28 (changelog); ≥2-year support window
const ID = /^[0-9]{5,25}$/;

export interface FacebookReelsOptions { version?: string; tokenFor: (m: Manifest) => Promise<string>; pageScanLimit?: number }

export class FacebookReelsAdapter implements PublishAdapter {
  readonly provider = 'meta';
  private v: string;
  constructor(private http: GraphHttp, private o: FacebookReelsOptions) { this.v = o.version ?? FB_GRAPH_VERSION; }

  async publish(m: Manifest, media: { sha256: string; bytes: Buffer }, _key: string, hooks: PublishHooks): Promise<PublishAck | PublishReject | PublishNotSent> {
    if (m.platform !== 'facebook' || !ID.test(m.accountExternalId)) return { kind: 'not_sent', code: 'not_a_facebook_page_manifest', retryable: false };
    let token: string;
    try { token = await this.o.tokenFor(m); } catch { return { kind: 'not_sent', code: 'token_unavailable', retryable: false }; }
    const page = m.accountExternalId;
    // 1. START — creates an unpublished upload container.
    let videoId: string;
    try {
      const r = await this.http.request({ method: 'POST', url: graphUrl(this.v, `${page}/video_reels`), headers: authHeader(token), body: new URLSearchParams({ upload_phase: 'start' }) });
      const e = classifyGraphError(r);
      if (e) return { kind: 'not_sent', code: `start:${e.klass}:${e.code}`, retryable: e.retryable, ...(e.retryAfterMs !== undefined && { retryAfterMs: e.retryAfterMs }) };
      videoId = String((r.json as { video_id?: unknown })?.video_id ?? '');
      if (!ID.test(videoId)) return { kind: 'not_sent', code: 'start:malformed_response', retryable: true };
    } catch { return { kind: 'not_sent', code: 'start:network', retryable: true }; }
    // 2. Durable handle before anything else; a lost lease aborts here (the exception propagates — no effect is made).
    await hooks.recordHandle(videoId);
    // 3. Byte transfer of the CAS-verified buffer (URL is constructed, never taken from the response).
    try {
      const r = await this.http.request({ method: 'POST', url: `https://rupload.facebook.com/video-upload/${this.v}/${videoId}`,
        headers: { ...authHeader(token), offset: '0', file_size: String(media.bytes.length), 'content-type': 'application/octet-stream' }, body: media.bytes });
      const e = classifyGraphError(r);
      if (e || (r.json as { success?: unknown })?.success !== true) return { kind: 'not_sent', code: `upload:${e?.klass ?? 'no_success'}`, retryable: e ? e.retryable : true };
    } catch { return { kind: 'not_sent', code: 'upload:network', retryable: true }; }
    // 4. FINISH — the publishing effect.
    const body = new URLSearchParams({ upload_phase: 'finish', video_id: videoId, video_state: 'PUBLISHED', description: m.caption, is_ai_generated: m.disclosures.synthetic ? 'true' : 'false' });
    const r = await this.http.request({ method: 'POST', url: graphUrl(this.v, `${page}/video_reels`), headers: authHeader(token), body }); // network error → throws → ambiguous
    const e = classifyGraphError(r);
    if (!e) {
      if ((r.json as { success?: unknown })?.success !== true) throw new Error('finish: 2xx without success=true (ambiguous)');
      return { kind: 'accepted', remoteId: videoId };
    }
    if (e.klass === 'rate_limit') return { kind: 'not_sent', code: `finish:rate_limit:${e.code}`, retryable: true, ...(e.retryAfterMs !== undefined && { retryAfterMs: e.retryAfterMs }) };
    if (e.klass === 'auth' || e.klass === 'permission') return { kind: 'not_sent', code: `finish:${e.klass}:${e.code}`, retryable: false };
    if (e.klass === 'invalid' || e.klass === 'policy' || e.klass === 'duplicate') return { kind: 'rejected', code: `finish:${e.klass}:${e.code}` };
    throw new Error(`finish: ${e.klass} ${e.code} (ambiguous)`);
  }

  async readback(m: Manifest, remoteId: string | null, remoteHandle?: string | null): Promise<Readback> {
    const id = remoteId ?? remoteHandle ?? null;
    if (!id || !ID.test(id)) return { found: false };
    const token = await this.o.tokenFor(m);
    const st = await this.http.request({ method: 'GET', url: graphUrl(this.v, id, { fields: 'status' }), headers: authHeader(token) });
    const e = classifyGraphError(st);
    if (e?.klass === 'not_found') return { found: false };
    if (e) throw new Error(`readback status: ${e.klass} ${e.code}`);
    const s = (st.json as { status?: { video_status?: string; publishing_phase?: { status?: string; publish_status?: string } } })?.status ?? {};
    const vs = s.video_status, ps = s.publishing_phase?.publish_status;
    let status: Readback['status'];
    if (vs === 'error' || vs === 'upload_failed' || vs === 'expired' || s.publishing_phase?.status === 'error') status = 'failed';
    else if (ps === 'published') status = 'published';
    else if (ps === 'draft') status = 'failed';           // we only ever request PUBLISHED; a draft is not what was approved
    else if (vs === 'upload_complete' && (!s.publishing_phase?.status || s.publishing_phase.status === 'not_started')) status = 'unpublished';
    else status = 'processing';
    // Account proof: the reel must be listed on THIS Page (the Video node itself is under-documented — see research §contradictions).
    const onPage = status === 'published' ? await this.listedOnPage(m.accountExternalId, id, token) : true;
    return {
      found: true, matchedBy: remoteId ? 'remote_id' : 'handle', remoteId: id, status, accountExternalId: onPage ? m.accountExternalId : 'not_listed_on_page',
      visibility: 'public', // Reels: only "Public" privacy applies (Reels guide)
      labels: { own_brand: true, synthetic: null, paid_partnership: null }, // AI self-claim is request-only: not readable via API
    };
  }

  private async listedOnPage(page: string, id: string, token: string): Promise<boolean> {
    let url: string | null = graphUrl(this.v, `${page}/video_reels`, { fields: 'id', limit: '50' });
    for (let i = 0; url && i < (this.o.pageScanLimit ?? 4); i++) {
      const r = await this.http.request({ method: 'GET', url, headers: authHeader(token) });
      const e = classifyGraphError(r); if (e) throw new Error(`readback list: ${e.klass} ${e.code}`);
      const j = r.json as { data?: { id?: string }[]; paging?: { next?: string } };
      if ((j.data ?? []).some(x => x.id === id)) return true;
      const next = j.paging?.next;
      url = next && new URL(next).hostname === 'graph.facebook.com' ? next : null; // never follow a foreign host
    }
    return false;
  }
}
