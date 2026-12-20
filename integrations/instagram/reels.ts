/**
 * Instagram Reels publishing adapter (provider 'meta', platform 'instagram') — Facebook-Login variant ONLY
 * (graph.facebook.com + rupload.facebook.com; contract §1.1/§1.3). Contract source: docs/research/provider-contracts-2026-11-28.md §1.
 * Instagram-Login (graph.instagram.com, no Facebook Page) is a SEPARATE adapter: integrations/instagram/reels-iglogin.ts (provider 'instagram_login', default off) — it cannot
 * reuse this flow because the resumable upload is documented only for Facebook Login (§1.3 Step B); it publishes via `video_url` instead.
 *
 *   0. GET  /{ig}/content_publishing_limit?fields=quota_usage,config   runtime quota (config.quota_total, never hard-coded)
 *   1. POST /{ig}/media  media_type=REELS upload_type=resumable caption [is_ai_generated]   → container id (+uri)
 *   2. hooks.recordHandle(container id)                                 durable BEFORE the effectful call
 *   3. POST rupload.facebook.com/ig-api-upload/{v}/{container}  offset/file_size + bytes   (still unpublished)
 *   4. GET  /{container}?fields=status_code,status  until FINISHED | ERROR | EXPIRED, bounded wait
 *   5. POST /{ig}/media_publish?creation_id={container}                 ← THE EFFECT (the only effectful request)
 * Outcome: failures in 0–4 → not_sent (nothing published) or rejected (definitive, terminal refusal of the content);
 *   5: definitive refusal → not_sent/rejected; anything ambiguous → inline readback: container status PUBLISHED AND exactly one
 *   media with the exact caption created since the attempt started ⇒ accepted(media id); otherwise THROW (→ UNKNOWN_REMOTE, never retried).
 * Why inline: reconcile() quarantines a handle-only readback whose remoteId ≠ handle (container id ≠ media id), so the only
 *   way to deliver the real media id for an ambiguous publish is to resolve it here (a status read is not a retry).
 * Readback: GET /{media}?fields=… (+ owner check) AND membership in GET /{ig}/media (account proof).
 * UNVERIFIED (not in §1): `limit` on /{ig}/media, following paging.next (§1.3 documents `since`/`until` only).
 * UNVERIFIED (kept behind options / fail closed): `is_ai_generated` on REELS specifically (option aiLabel); instagram-login rupload;
 *   100 vs 50 posts/24 h (we read config.quota_total at runtime); meaning of container `status` subcodes.
 */
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import type { PublishAdapter, PublishAck, PublishHooks, PublishNotSent, PublishReject, Readback } from '../../engines/publishing-engine/delivery.js';
import { authHeader, graphUrl, type GraphHttp, type GraphResponse } from '../meta/graph.js';
import { classifyIgError, type IgError } from './errors.js';

export const IG_GRAPH_VERSION = 'v27.0'; // contract §1.1: guide examples use v27.0
const NUM = /^[0-9]{5,25}$/;

export interface InstagramReelsOptions {
  version?: string;
  tokenFor: (m: Manifest) => Promise<string>;
  /** `is_ai_generated` container field (contract §1.3). UNVERIFIED for media_type=REELS specifically (§1 UNVERIFIED list):
   *  default true (documented generically for container creation); false ⇒ a synthetic manifest fails closed (not_sent). */
  aiLabel?: boolean;
  /** share_to_feed (documented bool). Omitted from the request when undefined. */
  shareToFeed?: boolean;
  pollIntervalMs?: number; pollMaxMs?: number;           // contract guidance: ~1/min, ≤5 min
  sleep?: (ms: number) => Promise<void>; now?: () => number;
  pageScanLimit?: number; quotaRetryMs?: number;
}

const ns = (code: string, retryable: boolean, retryAfterMs?: number): PublishNotSent => ({ kind: 'not_sent', code, retryable, ...(retryAfterMs !== undefined && { retryAfterMs }) });

export class InstagramReelsAdapter implements PublishAdapter {
  readonly provider = 'meta';
  private v: string; private sleep: (ms: number) => Promise<void>; private now: () => number;
  constructor(private http: GraphHttp, private o: InstagramReelsOptions) {
    this.v = o.version ?? IG_GRAPH_VERSION; this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms))); this.now = o.now ?? Date.now;
  }
  /** Manifest accountExternalId may carry the registry's `ig-` prefix; API paths take the bare numeric IG user id. */
  static igUserId(m: Manifest): string | null { const id = m.accountExternalId.replace(/^ig-/, ''); return NUM.test(id) ? id : null; }

  /** Pre-effect error → outcome. Terminal content refusals are `rejected`; everything else is a (maybe retryable) not_sent. */
  private pre(stage: string, e: IgError): PublishNotSent | PublishReject {
    if (e.klass === 'invalid' || e.klass === 'policy') return { kind: 'rejected', code: `${stage}:${e.klass}:${e.subcode ?? e.code}` };
    return ns(`${stage}:${e.klass}:${e.subcode ?? e.code}`, e.klass === 'auth' || e.klass === 'permission' ? false : e.retryable, e.retryAfterMs);
  }

  async publish(m: Manifest, media: { sha256: string; bytes: Buffer }, _key: string, hooks: PublishHooks): Promise<PublishAck | PublishReject | PublishNotSent> {
    const ig = InstagramReelsAdapter.igUserId(m);
    if (m.platform !== 'instagram' || !ig) return ns('not_an_instagram_manifest', false);
    if (m.visibility !== 'public') return ns('visibility_unsupported', false);            // Reels have no private/unlisted state (§1)
    if (m.disclosures.paid_partnership) return ns('paid_partnership_unsupported', false); // needs sponsor ids (FB-login only) — not built
    if (m.disclosures.synthetic && this.o.aiLabel === false) return ns('ai_label_disabled_by_option', false);
    const tags = (m.caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).length, mentions = (m.caption.match(/@[\w.]+/g) ?? []).length;
    if (m.caption.length > 2200 || tags > 30 || mentions > 20) return { kind: 'rejected', code: 'caption_limits' }; // §1.3 caption ≤2,200 / ≤30 hashtags / ≤20 @mentions
    let token: string;
    try { token = await this.o.tokenFor(m); } catch { return ns('token_unavailable', false); }
    const H = authHeader(token);

    // 0. runtime quota
    try {
      const r = await this.http.request({ method: 'GET', url: graphUrl(this.v, `${ig}/content_publishing_limit`, { fields: 'quota_usage,config', since: String(Math.floor(this.now() / 1000) - 86_400 + 60) }), headers: H });
      const e = classifyIgError(r); if (e) return this.pre('quota_check', e);
      const d = (r.json as { data?: { quota_usage?: unknown; config?: { quota_total?: unknown } }[] })?.data?.[0];
      const used = d?.quota_usage, total = d?.config?.quota_total;
      if (typeof used !== 'number' || typeof total !== 'number' || !(total > 0)) return ns('quota_unreadable', true, 60_000);
      if (used >= total) return ns('quota_exhausted', true, this.o.quotaRetryMs ?? 3_600_000);
    } catch { return ns('quota_check:network', true); }

    // 1. container
    let container: string;
    try {
      const body = new URLSearchParams({ media_type: 'REELS', upload_type: 'resumable', caption: m.caption });
      if (m.disclosures.synthetic) body.set('is_ai_generated', 'true');
      if (this.o.shareToFeed !== undefined) body.set('share_to_feed', String(this.o.shareToFeed));
      const r = await this.http.request({ method: 'POST', url: graphUrl(this.v, `${ig}/media`), headers: H, body });
      const e = classifyIgError(r); if (e) return this.pre('container', e);
      container = String((r.json as { id?: unknown })?.id ?? '');
      if (!NUM.test(container)) return ns('container:malformed_response', true);
    } catch { return ns('container:network', true); }
    // 2. durable handle BEFORE anything else (a lost lease throws here → no further request is made)
    await hooks.recordHandle(container);

    // 3. bytes (URL constructed here, never taken from the response `uri`)
    try {
      const r = await this.http.request({ method: 'POST', url: `https://rupload.facebook.com/ig-api-upload/${this.v}/${container}`,
        headers: { ...H, offset: '0', file_size: String(media.bytes.length) }, body: media.bytes });
      const dbg = (r.json as { debug_info?: { retriable?: unknown } } | null)?.debug_info;
      const e = classifyIgError(r);
      if (e) return this.pre('upload', e);
      if ((r.json as { success?: unknown } | null)?.success !== true) return ns('upload:no_success', dbg?.retriable === true);
    } catch { return ns('upload:network', true); }

    // 4. wait for FINISHED (bounded)
    const t0 = this.now(), every = this.o.pollIntervalMs ?? 60_000, max = this.o.pollMaxMs ?? 300_000;
    for (;;) {
      let r: GraphResponse;
      try { r = await this.http.request({ method: 'GET', url: graphUrl(this.v, container, { fields: 'status_code,status' }), headers: H }); } catch { return ns('poll:network', true); }
      const e = classifyIgError(r); if (e) return this.pre('poll', e);
      const sc = (r.json as { status_code?: string; status?: string } | null)?.status_code;
      if (sc === 'FINISHED') break;
      if (sc === 'ERROR') return ns('container_error', false);   // `status` subcode meaning is UNVERIFIED → human decision
      if (sc === 'EXPIRED') return ns('container_expired', true); // not published within 24 h → fresh container on retry
      if (sc === 'PUBLISHED') throw new Error('container already PUBLISHED before our publish call (ambiguous)');
      if (sc !== 'IN_PROGRESS') return ns(`container_status_unknown:${String(sc)}`, false);
      if (this.now() - t0 + every > max) return ns('container_processing_timeout', true);
      await this.sleep(every);
    }

    // 5. media_publish — THE effect. A throw (network/timeout) is ambiguous.
    const attemptStart = this.now();
    let r: GraphResponse | null = null;
    try { r = await this.http.request({ method: 'POST', url: graphUrl(this.v, `${ig}/media_publish`, { creation_id: container }), headers: H }); } catch (e) { if (String((e as Error).message).startsWith('blocked outbound url')) return ns('publish:blocked_url', false); r = null; }
    if (r) {
      const e = classifyIgError(r);
      if (!e) {
        const id = String((r.json as { id?: unknown })?.id ?? '');
        if (NUM.test(id)) return { kind: 'accepted', remoteId: id };
      } else if (e.klass === 'quota' || e.klass === 'rate_limit' || e.klass === 'auth' || e.klass === 'permission' || e.klass === 'not_ready' || e.klass === 'container_gone' || e.klass === 'new_container')
        return ns(`publish:${e.klass}:${e.subcode ?? e.code}`, e.klass === 'auth' || e.klass === 'permission' ? false : true, e.retryAfterMs);
      else if (e.klass === 'invalid' || e.klass === 'policy' || e.klass === 'duplicate') return { kind: 'rejected', code: `publish:${e.klass}:${e.subcode ?? e.code}` };
    }
    // ambiguous → read the truth before giving up
    const resolved = await this.resolveAmbiguous(m, ig, container, token, attemptStart).catch(() => null);
    if (resolved) return { kind: 'accepted', remoteId: resolved };
    throw new Error('media_publish outcome ambiguous');
  }

  /** Container PUBLISHED + exactly one media with this exact caption created since the attempt ⇒ its id. Otherwise null (stay ambiguous). */
  private async resolveAmbiguous(m: Manifest, ig: string, container: string, token: string, attemptStart: number): Promise<string | null> {
    const H = authHeader(token);
    const c = await this.http.request({ method: 'GET', url: graphUrl(this.v, container, { fields: 'status_code' }), headers: H });
    if (classifyIgError(c) || (c.json as { status_code?: string } | null)?.status_code !== 'PUBLISHED') return null;
    const l = await this.http.request({ method: 'GET', url: graphUrl(this.v, `${ig}/media`, { fields: 'id,caption,timestamp,permalink', since: String(Math.floor(attemptStart / 1000) - 60), limit: '50' }), headers: H });
    if (classifyIgError(l)) return null;
    const hits = ((l.json as { data?: { id?: string; caption?: string; timestamp?: string }[] })?.data ?? [])
      .filter(x => x.caption === m.caption && typeof x.id === 'string' && NUM.test(x.id) && Date.parse(String(x.timestamp ?? '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) >= attemptStart - 60_000);
    return hits.length === 1 ? hits[0]!.id! : null;
  }

  async readback(m: Manifest, remoteId: string | null, remoteHandle?: string | null): Promise<Readback> {
    const ig = InstagramReelsAdapter.igUserId(m);
    const id = remoteId ?? remoteHandle ?? null;
    if (!ig || !id || !NUM.test(id)) return { found: false };
    const token = await this.o.tokenFor(m), H = authHeader(token);
    if (!remoteId) return this.readbackByContainer(m, ig, id, token);
    const r = await this.http.request({ method: 'GET', url: graphUrl(this.v, id, { fields: 'id,media_type,permalink,timestamp,owner,username,caption,is_ai_generated' }), headers: H });
    const e = classifyIgError(r);
    if (e?.klass === 'not_found') return { found: false };
    if (e) throw new Error(`readback media: ${e.klass} ${e.code}`);
    const j = r.json as { id?: string; media_type?: string; permalink?: string; owner?: { id?: string }; is_ai_generated?: unknown };
    if (j.id !== id) return { found: false };
    const ownerOk = j.owner?.id === undefined ? true : j.owner.id === ig;   // `owner` availability is not guaranteed (§1.3 Step E): membership below is the hard proof
    const listed = ownerOk && await this.listedOnAccount(ig, id, token);
    return {
      found: true, matchedBy: 'remote_id', remoteId: id, accountExternalId: listed ? m.accountExternalId : 'not_listed_on_account',
      // A media node exists only once published. A non-reel object is never adopted as the approved post.
      status: j.media_type === 'VIDEO' ? 'published' : 'failed',
      visibility: 'public', ...(j.permalink && { permalink: j.permalink }),
      labels: { own_brand: true, synthetic: typeof j.is_ai_generated === 'boolean' ? j.is_ai_generated : null, paid_partnership: null }, // paid: not readable → null
    };
  }

  private async readbackByContainer(m: Manifest, ig: string, container: string, token: string): Promise<Readback> {
    const r = await this.http.request({ method: 'GET', url: graphUrl(this.v, container, { fields: 'status_code,status' }), headers: authHeader(token) });
    const e = classifyIgError(r);
    if (e?.klass === 'not_found' || e?.klass === 'container_gone') return { found: false };
    if (e) throw new Error(`readback container: ${e.klass} ${e.code}`);
    const sc = (r.json as { status_code?: string })?.status_code;
    // PUBLISHED: live, but the container does not name the media id and reconcile() would quarantine remoteId ≠ handle → not resolvable here.
    // (found:false WITHOUT absence: it must never be read as "not posted" — the post exists.)
    if (sc === 'PUBLISHED') return { found: false };
    // ADR-025: a container that EXPIRED or ERRORed was never published (media_publish turns a container PUBLISHED); the effect provably
    // does not exist, so the same logical effect may be re-attempted (with a NEW container) after the settle window.
    if (sc === 'EXPIRED' || sc === 'ERROR') return { found: false, absence: { basis: `ig_container_${sc}` } };
    const status: Readback['status'] = sc === 'FINISHED' ? 'unpublished' : sc === 'IN_PROGRESS' ? 'processing' : 'failed';
    // The container was fetched with this account's token (no owner field exists on the node) — the proof is token scoping only.
    return { found: true, matchedBy: 'handle', remoteId: container, accountExternalId: m.accountExternalId, status, visibility: 'public' };
  }

  private async listedOnAccount(ig: string, id: string, token: string): Promise<boolean> {
    let url: string | null = graphUrl(this.v, `${ig}/media`, { fields: 'id', limit: '50' });
    for (let i = 0; url && i < (this.o.pageScanLimit ?? 4); i++) {
      const r = await this.http.request({ method: 'GET', url, headers: authHeader(token) });
      const e = classifyIgError(r); if (e) throw new Error(`readback list: ${e.klass} ${e.code}`);
      const j = r.json as { data?: { id?: string }[]; paging?: { next?: string } };
      if ((j.data ?? []).some(x => x.id === id)) return true;
      const next = j.paging?.next; url = next && new URL(next).hostname === 'graph.facebook.com' ? next : null;
    }
    return false;
  }
}
