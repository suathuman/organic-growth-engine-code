/**
 * Instagram Reels publishing adapter, provider 'instagram_login', platform 'instagram' — Instagram API with INSTAGRAM LOGIN
 * (host graph.instagram.com, Instagram User token, NO Facebook Page). Sibling of reels.ts (Facebook Login, provider 'meta').
 * Contract + sources + UNVERIFIED list: docs/research/provider-contracts-iglogin-2026-12-02.md. DEFAULT OFF (see apps/worker/launch/main.ts).
 *
 * Difference to reels.ts: the resumable upload (`upload_type=resumable` + rupload.facebook.com) is documented ONLY for apps with Facebook Login
 * for Business, so this adapter uses the standard upload: the container gets `video_url`, which Meta fetches ("we cURL the video"). Consequently
 *   - the bytes are NOT sent by us. `mediaUrlFor(m, sha256)` must return an https URL on a host in `verifiedHosts` (operator-controlled);
 *   - before any container exists the adapter downloads that URL itself (`fetchMedia`) and requires sha256 + length to equal the manifest-verified
 *     bytes. Residual TOCTOU (the URL could change between our probe and Meta's fetch) cannot be closed from here → operator-hosted, immutable,
 *     content-addressed path (`<sha>.mp4`) is a deployment requirement.
 *   0. GET  /{ig}/content_publishing_limit?fields=quota_usage,config&since=…   runtime quota (config.quota_total, never hard-coded)
 *   1. (probe) fetchMedia(url) must hash to the manifest asset
 *   2. POST /{ig}/media  media_type=REELS video_url caption [is_ai_generated] [share_to_feed]   → container id
 *   3. hooks.recordHandle(container id)                       durable BEFORE the effectful call
 *   4. GET  /{container}?fields=status_code,status            until FINISHED | ERROR | EXPIRED, bounded wait
 *   5. POST /{ig}/media_publish {creation_id}                 ← THE EFFECT (the only effectful request)
 * Outcomes mirror reels.ts: pre-effect failures → not_sent / rejected (definitive terminal refusal); ambiguous publish → THROW (UNKNOWN_REMOTE, never
 * retried) unless it can be resolved exactly. Resolution by caption needs the `caption` field of the media list, which the reference marks Facebook-Login
 * only → it is OFF unless `captionResolutionUnverified` is set, and then still requires container PUBLISHED + exactly one media whose returned caption
 * equals the manifest caption (a missing caption never matches; there is no timestamp-only fallback).
 * Readback: matchedBy remote_id (media id) or handle (container id) only; account proof = `owner` (if returned: must equal our id) AND membership in
 * GET /{ig}/media. `caption` and `media_product_type` are NOT requested (Facebook-Login only per the reference → could make every reconcile throw).
 */
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import type { PublishAdapter, PublishAck, PublishHooks, PublishNotSent, PublishReject, Readback } from '../../engines/publishing-engine/delivery.js';
import { sha256 as sha256hex } from '../../engines/publishing-engine/manifest.js';
import type { GraphHttp, GraphResponse } from '../meta/graph.js';
import { classifyIgError, type IgError } from './errors.js';
import { IGL_VERSION, iglAuth, iglUrl, safeNextLink } from './graph-iglogin.js';

const NUM = /^[0-9]{5,25}$/;
const MEDIA_FETCH_SUBCODES = new Set([2207052, 2207003]); // §1.5: media could not be fetched from URI / download timed out → OUR hosting, not a content refusal
const MAX_REEL_BYTES = 300 * 1024 * 1024;                 // reel spec: ≤300 MB

export interface InstagramLoginReelsOptions {
  /** Explicit opt-in: several points of the Instagram-Login contract are UNVERIFIED (see the research doc). */
  unverifiedInstagramLogin: boolean;
  version?: string;
  tokenFor: (m: Manifest) => Promise<string>;
  /** Public https URL of the exact asset bytes (Meta fetches it). null → cannot publish. */
  mediaUrlFor(m: Manifest, sha256: string): Promise<string | null>;
  /** Hosts the operator controls for media hosting. Exact host match (case-insensitive). */
  verifiedHosts: readonly string[];
  /** Downloads the hosted file the same way Meta will (anonymous GET). Used to prove the URL serves the verified bytes. */
  fetchMedia(url: string): Promise<Buffer>;
  /** `is_ai_generated`: documented for container creation on both logins; for media_type=REELS specifically UNVERIFIED. false ⇒ a synthetic manifest fails closed. */
  aiLabel?: boolean;
  shareToFeed?: boolean;
  /** Enable caption-based resolution of an ambiguous publish (needs `caption` in the media list: UNVERIFIED on this host). Default off. */
  captionResolutionUnverified?: boolean;
  pollIntervalMs?: number; pollMaxMs?: number;
  sleep?: (ms: number) => Promise<void>; now?: () => number;
  pageScanLimit?: number; quotaRetryMs?: number;
}

const ns = (code: string, retryable: boolean, retryAfterMs?: number): PublishNotSent => ({ kind: 'not_sent', code, retryable, ...(retryAfterMs !== undefined && { retryAfterMs }) });
const jsonBody = (o: Record<string, unknown>) => Buffer.from(JSON.stringify(o), 'utf8');
const JSON_H = { 'content-type': 'application/json' };

export class InstagramLoginReelsAdapter implements PublishAdapter {
  readonly provider = 'instagram_login';
  private v: string; private sleep: (ms: number) => Promise<void>; private now: () => number;
  /** media id → `config_issue` returned together with the id (partial success, e.g. CAPTION_NOT_ATTACHED). In-process memory only. */
  private issues = new Map<string, string>();
  constructor(private http: GraphHttp, private o: InstagramLoginReelsOptions) {
    if (!o.unverifiedInstagramLogin) throw new Error('Instagram-Login publishing has UNVERIFIED contract points: pass unverifiedInstagramLogin:true to opt in');
    this.v = o.version ?? IGL_VERSION; this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms))); this.now = o.now ?? Date.now;
  }
  /** Manifest accountExternalId may carry the registry's `ig-` prefix; API paths take the bare numeric IG user id. */
  static igUserId(m: Manifest): string | null { const id = m.accountExternalId.replace(/^ig-/, ''); return NUM.test(id) ? id : null; }

  private pre(stage: string, e: IgError): PublishNotSent | PublishReject {
    if (e.subcode !== null && MEDIA_FETCH_SUBCODES.has(e.subcode)) return ns(`${stage}:media_fetch:${e.subcode}`, true);
    if (e.klass === 'invalid' || e.klass === 'policy') return { kind: 'rejected', code: `${stage}:${e.klass}:${e.subcode ?? e.code}` };
    return ns(`${stage}:${e.klass}:${e.subcode ?? e.code}`, e.klass === 'auth' || e.klass === 'permission' ? false : e.retryable, e.retryAfterMs);
  }

  /** https, no credentials, exact verified host. Returns the URL or null. */
  private async hostedUrl(m: Manifest, sha: string): Promise<string | null> {
    let url: string | null = null; try { url = await this.o.mediaUrlFor(m, sha); } catch { url = null; }
    if (!url) return null;
    try { const u = new URL(url); if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return null;
      return this.o.verifiedHosts.map(h => h.toLowerCase()).includes(u.hostname.toLowerCase()) ? u.toString() : null; } catch { return null; }
  }

  async publish(m: Manifest, media: { sha256: string; bytes: Buffer }, _key: string, hooks: PublishHooks): Promise<PublishAck | PublishReject | PublishNotSent> {
    const ig = InstagramLoginReelsAdapter.igUserId(m);
    if (m.platform !== 'instagram' || m.provider !== this.provider || !ig) return ns('not_an_instagram_login_manifest', false);
    if (m.visibility !== 'public') return ns('visibility_unsupported', false);
    if (m.disclosures.paid_partnership) return ns('paid_partnership_unsupported', false);     // is_paid_partnership / sponsor ids: Facebook Login only (guide)
    if (m.disclosures.synthetic && this.o.aiLabel === false) return ns('ai_label_disabled_by_option', false);
    const tags = (m.caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).length, mentions = (m.caption.match(/@[\w.]+/g) ?? []).length;
    if (m.caption.length > 2200 || tags > 30 || mentions > 20) return { kind: 'rejected', code: 'caption_limits' };
    if (media.bytes.length > MAX_REEL_BYTES || media.bytes.length === 0) return { kind: 'rejected', code: 'media_size_limits' };
    if (sha256hex(media.bytes) !== media.sha256 || m.assetSha256 !== media.sha256) return ns('media_hash_mismatch', false);
    const videoUrl = await this.hostedUrl(m, media.sha256);
    if (!videoUrl) return ns('media_url_not_on_verified_host', false);
    let token: string;
    try { token = await this.o.tokenFor(m); } catch { return ns('token_unavailable', false); }
    const H = iglAuth(token);

    // 0. runtime quota
    try {
      const r = await this.http.request({ method: 'GET', url: iglUrl(this.v, `${ig}/content_publishing_limit`, { fields: 'quota_usage,config', since: String(Math.floor(this.now() / 1000) - 86_400 + 60) }), headers: H });
      const e = classifyIgError(r); if (e) return this.pre('quota_check', e);
      const d = (r.json as { data?: { quota_usage?: unknown; config?: { quota_total?: unknown } }[] })?.data?.[0];
      const used = d?.quota_usage, total = d?.config?.quota_total;
      if (typeof used !== 'number' || typeof total !== 'number' || !(total > 0)) return ns('quota_unreadable', true, 60_000);
      if (used >= total) return ns('quota_exhausted', true, this.o.quotaRetryMs ?? 3_600_000);
    } catch { return ns('quota_check:network', true); }

    // 1. the hosted file must be exactly the verified asset (Meta will fetch this URL; we cannot upload bytes on this login variant)
    try {
      const got = await this.o.fetchMedia(videoUrl);
      if (got.length !== media.bytes.length || sha256hex(got) !== media.sha256) return ns('media_url_content_mismatch', false);
    } catch { return ns('media_url_unreachable', true); }

    // 2. container (Meta starts fetching video_url; nothing is published yet)
    let container: string;
    try {
      const body: Record<string, unknown> = { media_type: 'REELS', video_url: videoUrl, caption: m.caption };
      if (m.disclosures.synthetic) body.is_ai_generated = true;
      if (this.o.shareToFeed !== undefined) body.share_to_feed = this.o.shareToFeed;
      const r = await this.http.request({ method: 'POST', url: iglUrl(this.v, `${ig}/media`), headers: { ...H, ...JSON_H }, body: jsonBody(body) });
      const e = classifyIgError(r); if (e) return this.pre('container', e);
      container = String((r.json as { id?: unknown })?.id ?? '');
      if (!NUM.test(container)) return ns('container:malformed_response', true);
    } catch { return ns('container:network', true); }
    // 3. durable handle BEFORE anything else (a lost lease throws here → no further request is made)
    await hooks.recordHandle(container);

    // 4. wait for FINISHED (bounded)
    const t0 = this.now(), every = this.o.pollIntervalMs ?? 60_000, max = this.o.pollMaxMs ?? 300_000;
    for (;;) {
      let r: GraphResponse;
      try { r = await this.http.request({ method: 'GET', url: iglUrl(this.v, container, { fields: 'status_code,status' }), headers: H }); } catch { return ns('poll:network', true); }
      const e = classifyIgError(r); if (e) return this.pre('poll', e);
      const sc = (r.json as { status_code?: string } | null)?.status_code;
      if (sc === 'FINISHED') break;
      if (sc === 'ERROR') return ns('container_error', false);   // `status` subcode meaning UNVERIFIED → human decision
      if (sc === 'EXPIRED') return ns('container_expired', true);
      if (sc === 'PUBLISHED') throw new Error('container already PUBLISHED before our publish call (ambiguous)');
      if (sc !== 'IN_PROGRESS') return ns(`container_status_unknown:${String(sc)}`, false);
      if (this.now() - t0 + every > max) return ns('container_processing_timeout', true);
      await this.sleep(every);
    }

    // 5. media_publish — THE effect. A throw (network/timeout) is ambiguous.
    const attemptStart = this.now();
    let r: GraphResponse | null = null;
    try { r = await this.http.request({ method: 'POST', url: iglUrl(this.v, `${ig}/media_publish`), headers: { ...H, ...JSON_H }, body: jsonBody({ creation_id: container }) }); }
    catch (e) { if (String((e as Error).message).startsWith('blocked outbound url')) return ns('publish:blocked_url', false); r = null; }
    if (r) {
      const e = classifyIgError(r);
      if (!e) {
        const j = r.json as { id?: unknown; config_issue?: unknown } | null; const id = String(j?.id ?? '');
        if (NUM.test(id)) { if (typeof j?.config_issue === 'string') this.issues.set(id, j.config_issue.slice(0, 64)); return { kind: 'accepted', remoteId: id }; }
      } else if (e.subcode !== null && MEDIA_FETCH_SUBCODES.has(e.subcode)) return ns(`publish:media_fetch:${e.subcode}`, true);
      else if (e.klass === 'quota' || e.klass === 'rate_limit' || e.klass === 'auth' || e.klass === 'permission' || e.klass === 'not_ready' || e.klass === 'container_gone' || e.klass === 'new_container')
        return ns(`publish:${e.klass}:${e.subcode ?? e.code}`, e.klass === 'auth' || e.klass === 'permission' ? false : true, e.retryAfterMs);
      else if (e.klass === 'invalid' || e.klass === 'policy' || e.klass === 'duplicate') return { kind: 'rejected', code: `publish:${e.klass}:${e.subcode ?? e.code}` };
    }
    const resolved = await this.resolveAmbiguous(m, ig, container, token, attemptStart).catch(() => null);
    if (resolved) return { kind: 'accepted', remoteId: resolved };
    throw new Error('media_publish outcome ambiguous');
  }

  /** Off unless captionResolutionUnverified. Container PUBLISHED + exactly one listed media with a RETURNED caption equal to ours, created since the attempt ⇒ its id. */
  private async resolveAmbiguous(m: Manifest, ig: string, container: string, token: string, attemptStart: number): Promise<string | null> {
    if (!this.o.captionResolutionUnverified) return null;
    const H = iglAuth(token);
    const c = await this.http.request({ method: 'GET', url: iglUrl(this.v, container, { fields: 'status_code' }), headers: H });
    if (classifyIgError(c) || (c.json as { status_code?: string } | null)?.status_code !== 'PUBLISHED') return null;
    const l = await this.http.request({ method: 'GET', url: iglUrl(this.v, `${ig}/media`, { fields: 'id,caption,timestamp', since: String(Math.floor(attemptStart / 1000) - 60) }), headers: H });
    if (classifyIgError(l)) return null;
    const hits = ((l.json as { data?: { id?: string; caption?: unknown; timestamp?: string }[] })?.data ?? [])
      .filter(x => typeof x.caption === 'string' && x.caption === m.caption && typeof x.id === 'string' && NUM.test(x.id)
        && Date.parse(String(x.timestamp ?? '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) >= attemptStart - 60_000);
    return hits.length === 1 ? hits[0]!.id! : null;
  }

  async readback(m: Manifest, remoteId: string | null, remoteHandle?: string | null): Promise<Readback> {
    const ig = InstagramLoginReelsAdapter.igUserId(m);
    const id = remoteId ?? remoteHandle ?? null;
    if (!ig || !id || !NUM.test(id)) return { found: false };
    const token = await this.o.tokenFor(m), H = iglAuth(token);
    if (!remoteId) return this.readbackByContainer(m, id, token);
    const r = await this.http.request({ method: 'GET', url: iglUrl(this.v, id, { fields: 'id,media_type,permalink,timestamp,owner,username,is_ai_generated' }), headers: H });
    const e = classifyIgError(r);
    if (e?.klass === 'not_found') return { found: false };
    if (e) throw new Error(`readback media: ${e.klass} ${e.code}`);
    const j = r.json as { id?: string; media_type?: string; permalink?: string; owner?: { id?: string }; is_ai_generated?: unknown };
    if (j.id !== id) return { found: false };
    // `owner` is returned only when the token's user created the media. Which id form it carries under Instagram Login is UNVERIFIED →
    // a present-but-different owner is "not ours"; membership in OUR media list is the hard proof either way.
    const ownerOk = j.owner?.id === undefined ? true : j.owner.id === ig;
    const listed = ownerOk && await this.listedOnAccount(ig, id, token);
    const partial = this.issues.has(id);   // published without its caption/user tags → differs from the approved content → operator
    return {
      found: true, matchedBy: 'remote_id', remoteId: id, accountExternalId: listed ? m.accountExternalId : 'not_listed_on_account',
      status: j.media_type === 'VIDEO' && !partial ? 'published' : 'failed',
      visibility: 'public', ...(j.permalink && { permalink: j.permalink }),
      labels: { own_brand: true, synthetic: typeof j.is_ai_generated === 'boolean' ? j.is_ai_generated : null, paid_partnership: null },
    };
  }

  private async readbackByContainer(m: Manifest, container: string, token: string): Promise<Readback> {
    const r = await this.http.request({ method: 'GET', url: iglUrl(this.v, container, { fields: 'status_code,status' }), headers: iglAuth(token) });
    const e = classifyIgError(r);
    if (e?.klass === 'not_found' || e?.klass === 'container_gone') return { found: false };
    if (e) throw new Error(`readback container: ${e.klass} ${e.code}`);
    const sc = (r.json as { status_code?: string })?.status_code;
    if (sc === 'PUBLISHED') return { found: false };  // live but the container does not name the media id: NOT an absence proof
    if (sc === 'EXPIRED' || sc === 'ERROR') return { found: false, absence: { basis: `igl_container_${sc}` } };   // ADR-025: never published
    const status: Readback['status'] = sc === 'FINISHED' ? 'unpublished' : sc === 'IN_PROGRESS' ? 'processing' : 'failed';
    return { found: true, matchedBy: 'handle', remoteId: container, accountExternalId: m.accountExternalId, status, visibility: 'public' };
  }

  private async listedOnAccount(ig: string, id: string, token: string): Promise<boolean> {
    let url: string | null = iglUrl(this.v, `${ig}/media`, { fields: 'id' });
    for (let i = 0; url && i < (this.o.pageScanLimit ?? 4); i++) {
      const r = await this.http.request({ method: 'GET', url, headers: iglAuth(token) });
      const e = classifyIgError(r); if (e) throw new Error(`readback list: ${e.klass} ${e.code}`);
      const j = r.json as { data?: { id?: string }[]; paging?: { next?: string } };
      if ((j.data ?? []).some(x => x.id === id)) return true;
      url = safeNextLink(j.paging?.next);
    }
    return false;
  }
}
