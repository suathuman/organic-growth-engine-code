/**
 * TikTok Content Posting API — Direct Post adapter (provider 'tiktok', platform 'tiktok'). Contract: provider-contracts §2.
 *
 *   1. POST /v2/post/publish/creator_info/query/   privacy options, max duration, interaction flags, posting caps (20 req/min)
 *   2. POST /v2/post/publish/video/init/           post_info{title,privacy_level,disable_*,brand_*_toggle,is_aigc} + source_info{FILE_UPLOAD,
 *        video_size, chunk_size, total_chunk_count}  → publish_id, upload_url (valid 1 h)          (6 req/min)
 *   3. hooks.recordHandle(publish_id)
 *   4. PUT <upload_url> sequential chunks, Content-Range bytes first-last/total   206 = chunk accepted · 201 = all received
 *   5. POST /v2/post/publish/status/fetch/ {publish_id}    (30 req/min)  — readback / waitForStatus()
 * Chunk rules (§2.4): 5–64 MB chunks, last chunk absorbs the remainder (≤128 MB), total_chunk_count = floor(size/chunk), <5 MB ⇒ one chunk,
 *   chunk_size = size, ≤1000 chunks, sequential, ≤4 GB. Constants here are the conservative reading of "MB" (5 MiB … 64e6 bytes).
 * EFFECT BOUNDARY: the request carrying the FINAL chunk (nothing can publish without the bytes). Init/creator_info failures — including an
 *   ambiguous init — are `not_sent`, NON-retryable (flagged `init_unconfirmed`: a dangling init may consume the creator's small daily cap). A final chunk
 *   that errors/times out is resolved with ONE status fetch (all bytes received ⇒ accepted; fewer ⇒ the chunk did not land and is re-sent);
 *   otherwise THROW (ambiguous).
 * UNAUDITED CLIENT (§2.7): only SELF_ONLY. Any other privacy is refused here unless option `audited: true`. Branded content cannot be SELF_ONLY.
 * Readback: status/fetch exposes NEITHER account NOR privacy → accountExternalId stays undefined (reconcile quarantines) unless the
 *   Display API check (`displayVerify`, scope video.list, PUBLIC videos only) finds publicaly_available_post_id in the creator's own list.
 * UNVERIFIED (kept behind options / fail closed): upload_url host (option `uploadHosts`, required, no default); publish_id charset (the outbox accepts
 *   only [A-Za-z0-9_.:-]; real ids are expected to contain '~', so remoteId = publish_id with '~'→':' and it is refused if it holds ':' or other
 *   characters); required-ness of brand toggles; cancel endpoint (none built); webhooks (none built).
 */
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import type { PublishAdapter, PublishAck, PublishHooks, PublishNotSent, PublishReject, Readback } from '../../engines/publishing-engine/delivery.js';
import type { Http, HttpResponse } from './http.js';

export const TT_BASE = 'https://open.tiktokapis.com';
export const MIN_CHUNK = 5 * 1024 * 1024, MAX_CHUNK = 64_000_000, MAX_FILE = 4 * 1024 ** 3, MAX_CHUNKS = 1000;
const PUBLISH_ID = /^[A-Za-z0-9_.~:-]{1,64}$/;
export const toRemoteId = (publishId: string) => publishId.replace(/~/g, ':');
export const fromRemoteId = (remoteId: string) => remoteId.replace(/:/g, '~');

export interface ChunkPlan { chunkSize: number; totalChunks: number; ranges: [number, number][] }
/** Documented chunk rules (§2.4). Throws when the file cannot be uploaded by the rules. */
export function planChunks(size: number, preferred = 10 * 1024 * 1024): ChunkPlan {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('empty file');
  if (size > MAX_FILE) throw new Error('file larger than 4 GB');
  let chunkSize = size < MIN_CHUNK ? size : Math.min(size, Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, preferred)));
  let total = Math.floor(size / chunkSize);
  if (total > MAX_CHUNKS) { chunkSize = Math.ceil(size / MAX_CHUNKS); total = Math.floor(size / chunkSize); if (chunkSize > MAX_CHUNK) throw new Error('cannot satisfy chunk rules'); }
  const ranges: [number, number][] = [];
  for (let i = 0; i < total; i++) { const a = i * chunkSize, b = i === total - 1 ? size - 1 : a + chunkSize - 1; ranges.push([a, b]); }
  if (size - (total - 1) * chunkSize > 128_000_000) throw new Error('final chunk would exceed 128 MB');
  return { chunkSize, totalChunks: total, ranges };
}

export interface TikTokDirectPostOptions {
  tokenFor: (m: Manifest) => Promise<string>;
  /** Hosts a provider-returned upload_url may point to. REQUIRED: the contract does not name the upload host (UNVERIFIED). */
  uploadHosts: string[];
  /** Video duration in seconds (probe result). REQUIRED: creator_info.max_video_post_duration_sec cannot be checked without it. null ⇒ fail closed. */
  videoDurationSec: (m: Manifest, media: { sha256: string; bytes: Buffer }) => number | null;
  /** Client passed TikTok's audit. Default false ⇒ only SELF_ONLY posts are sent (contract §2.7). */
  audited?: boolean;
  /** Interaction toggles (contract UX rules: off by default). */
  allowComment?: boolean; allowDuet?: boolean; allowStitch?: boolean;
  chunkBytes?: number; maxChunkRetries?: number; mime?: 'video/mp4' | 'video/quicktime' | 'video/webm';
  /** Verify public posts through the Display API (video.list, public only) — adds account proof + is_aigc readback. */
  displayVerify?: boolean;
  sleep?: (ms: number) => Promise<void>;
}
const isBlocked = (e: unknown) => String((e as Error)?.message ?? '').startsWith('blocked outbound url');
const ns = (code: string, retryable: boolean, retryAfterMs?: number): PublishNotSent => ({ kind: 'not_sent', code, retryable, ...(retryAfterMs !== undefined && { retryAfterMs }) });
const PRIV: Record<Manifest['visibility'], string | null> = { public: 'PUBLIC_TO_EVERYONE', private: 'SELF_ONLY', unlisted: null };

interface Env { ok: boolean; code: string; status: number; data: any; retryAfterMs?: number }
function env(r: HttpResponse): Env {
  const j = r.json as { data?: unknown; error?: { code?: unknown } } | null;
  const code = typeof j?.error?.code === 'string' ? j.error.code : r.status >= 200 && r.status < 300 ? 'missing_error_envelope' : `http_${r.status}`;
  const ra = /^\d+$/.test(r.headers['retry-after'] ?? '') ? Number(r.headers['retry-after']) * 1000 : undefined;
  return { ok: r.status >= 200 && r.status < 300 && code === 'ok', code, status: r.status, data: (j?.data ?? {}) as any, ...(ra !== undefined && { retryAfterMs: ra }) };
}
/** Documented error codes → outcome (creator_info + init tables). */
function refuse(stage: string, e: Env): PublishNotSent | PublishReject {
  const c = e.code, tag = `${stage}:${c}`;
  if (c === 'spam_risk_user_banned_from_posting' || c === 'privacy_level_option_mismatch' || c === 'invalid_param') return { kind: 'rejected', code: tag };
  if (c === 'spam_risk_too_many_posts' || c === 'reached_active_user_cap') return ns(tag, true, 6 * 3600_000);   // per-creator / per-client daily caps
  if (c === 'rate_limit_exceeded' || e.status === 429) return ns(tag, true, e.retryAfterMs ?? 60_000);   // Retry-After: UNVERIFIED for TikTok (§2.8 documents no rate-limit headers); 60 s fallback
  if (c === 'access_token_invalid' || c === 'scope_not_authorized') return ns(tag, false);                             // refresh / re-consent happens outside the adapter
  if (c === 'unaudited_client_can_only_post_to_private_accounts' || c === 'url_ownership_unverified') return ns(tag, false);
  if (e.status >= 500) return ns(tag, true, e.retryAfterMs ?? 30_000);
  return ns(tag, false);
}

export class TikTokDirectPostAdapter implements PublishAdapter {
  readonly provider = 'tiktok';
  private sleep: (ms: number) => Promise<void>;
  constructor(private http: Http, private o: TikTokDirectPostOptions) { this.sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms))); }
  private H(t: string) { return { authorization: `Bearer ${t}`, 'content-type': 'application/json; charset=UTF-8' }; }
  private uploadUrl(u: unknown): string | null {
    if (typeof u !== 'string' || u.length > 256) return null;
    try { const x = new URL(u); return x.protocol === 'https:' && x.username === '' && this.o.uploadHosts.some(h => x.hostname === h || x.hostname.endsWith(`.${h}`)) ? x.toString() : null; } catch { return null; }
  }

  async publish(m: Manifest, media: { sha256: string; bytes: Buffer }, _key: string, hooks: PublishHooks): Promise<PublishAck | PublishReject | PublishNotSent> {
    if (m.platform !== 'tiktok') return ns('not_a_tiktok_manifest', false);
    const privacy = PRIV[m.visibility]; if (!privacy) return ns('visibility_unsupported', false);
    if (privacy !== 'SELF_ONLY' && !this.o.audited) return ns('unaudited_client_public_refused', false);     // §2.7: unaudited ⇒ SELF_ONLY only
    if (m.disclosures.paid_partnership && privacy === 'SELF_ONLY') return ns('branded_content_cannot_be_private', false);
    if (m.caption.length > 2200) return { kind: 'rejected', code: 'title_too_long' };
    let plan: ChunkPlan; try { plan = planChunks(media.bytes.length, this.o.chunkBytes); } catch (e) { return ns(`chunk_plan:${(e as Error).message}`, false); }
    const dur = this.o.videoDurationSec(m, media); if (dur === null || !(dur > 0)) return ns('duration_unknown', false);
    let token: string; try { token = await this.o.tokenFor(m); } catch { return ns('token_unavailable', false); }
    const H = this.H(token);

    // 1. creator_info — first, always
    let ci: Env;
    try { ci = env(await this.http.request({ method: 'POST', url: `${TT_BASE}/v2/post/publish/creator_info/query/`, headers: H })); } catch { return ns('creator_info:network', true); }
    if (!ci.ok) return refuse('creator_info', ci);
    const opts: unknown = ci.data.privacy_level_options;
    if (!Array.isArray(opts) || !opts.includes(privacy)) return ns(`privacy_option_unavailable:${privacy}`, false);
    const maxDur = ci.data.max_video_post_duration_sec; if (typeof maxDur !== 'number') return ns('creator_info:max_duration_missing', false);
    if (dur > maxDur) return { kind: 'rejected', code: `duration_exceeds_creator_max:${maxDur}` };

    // 2. init
    const body = { post_info: { title: m.caption, privacy_level: privacy,
      disable_duet: !this.o.allowDuet || ci.data.duet_disabled === true, disable_stitch: !this.o.allowStitch || ci.data.stitch_disabled === true, disable_comment: !this.o.allowComment || ci.data.comment_disabled === true,
      brand_content_toggle: m.disclosures.paid_partnership, brand_organic_toggle: m.disclosures.own_brand,   // required-ness UNVERIFIED → always explicit
      is_aigc: m.disclosures.synthetic },
      source_info: { source: 'FILE_UPLOAD', video_size: media.bytes.length, chunk_size: plan.chunkSize, total_chunk_count: plan.totalChunks } };
    let publishId: string, upload: string;
    try {
      const e = env(await this.http.request({ method: 'POST', url: `${TT_BASE}/v2/post/publish/video/init/`, headers: H, body: JSON.stringify(body) }));
      if (!e.ok) return refuse('init', e);
      publishId = String(e.data.publish_id ?? '');
      if (!PUBLISH_ID.test(publishId) || publishId.includes(':')) return ns('init:publish_id_unusable', false);   // cannot be stored as outbox remote id → refuse before sending bytes
      const u = this.uploadUrl(e.data.upload_url); if (!u) return ns('init:upload_url_not_allowed', true);
      upload = u;
    } catch (e) { return isBlocked(e) ? ns('blocked_url', false) : ns('init:network:init_unconfirmed', false); }  // §2.10: no blind re-init (small daily cap) → human/reconcile decides
    // 3. durable handle
    await hooks.recordHandle(publishId);

    // 4. chunks — sequential; the one carrying the final byte is the effect
    const putChunk = (i: number) => { const [a, b] = plan.ranges[i]!; return this.http.request({ method: 'PUT', url: upload, headers: { 'content-type': this.o.mime ?? 'video/mp4', 'content-range': `bytes ${a}-${b}/${media.bytes.length}` }, body: media.bytes.subarray(a, b + 1) }); };
    for (let i = 0; i < plan.totalChunks; i++) {
      const last = i === plan.totalChunks - 1; let tries = 0, finalUnknown = false;
      for (;;) {
        let r: HttpResponse | null = null; let blocked = false;
        try { r = await putChunk(i); } catch (e) { r = null; blocked = isBlocked(e); }
        if (blocked && !finalUnknown) return ns('blocked_url', false);                  // refused before sending
        if (r && !last && r.status === 206) break;
        if (r && last && r.status === 201) return { kind: 'accepted', remoteId: toRemoteId(publishId) };
        // A 4xx is definitive ONLY while no earlier final-chunk attempt had an unknown outcome (that one may have landed meanwhile → the re-send gets 416/403/404/400).
        if (r && !finalUnknown && (r.status === 403 || r.status === 404 || r.status === 416)) return ns(`upload:http_${r.status}`, true);   // expired url / no task / Content-Range mismatch
        if (r && !finalUnknown && r.status === 400) return ns('upload:http_400', false);   // malformed / size mismatch — our bug
        // 5xx / network / unexpected 2xx
        if (last) {
          finalUnknown = true;
          const s = await this.statusOnce(token, publishId).catch(() => null);
          if (s && (s.status === 'PUBLISH_COMPLETE' || (s.status === 'PROCESSING_UPLOAD' && s.uploaded === media.bytes.length))) return { kind: 'accepted', remoteId: toRemoteId(publishId) };
          if (s && s.status === 'FAILED') return s.failReason === 'internal' ? ns('upload:status_failed:internal', true) : { kind: 'rejected', code: `status:${s.failReason ?? 'failed'}` };
          if (!(s && s.status === 'PROCESSING_UPLOAD' && s.uploaded !== null && s.uploaded < media.bytes.length)) throw new Error('final chunk outcome ambiguous');
        }
        if (++tries > (this.o.maxChunkRetries ?? 2)) { if (last) throw new Error('final chunk outcome ambiguous (retries exhausted)'); return ns('upload:interrupted', true); }
      }
    }
    throw new Error('unreachable');
  }

  private async statusOnce(token: string, publishId: string): Promise<{ status: string; failReason: string | null; uploaded: number | null; publicIds: string[] } | null> {
    const e = env(await this.http.request({ method: 'POST', url: `${TT_BASE}/v2/post/publish/status/fetch/`, headers: this.H(token), body: JSON.stringify({ publish_id: publishId }) }));
    if (!e.ok) { if (e.code === 'invalid_publish_id') return null; throw Object.assign(new Error(`status/fetch: ${e.code}`), { code: e.code, status: e.status }); }
    const pub = e.data.publicaly_available_post_id;   // (sic) — the documented field name
    return { status: String(e.data.status ?? ''), failReason: typeof e.data.fail_reason === 'string' ? e.data.fail_reason : null, uploaded: typeof e.data.uploaded_bytes === 'number' ? e.data.uploaded_bytes : null,
      publicIds: Array.isArray(pub) ? pub.map(String) : [] };
  }

  /** Bounded status polling (documented 30 req/min): until PUBLISH_COMPLETE / FAILED or the time budget is spent. */
  async waitForStatus(m: Manifest, remoteId: string, o: { intervalMs?: number; maxMs?: number } = {}) {
    const token = await this.o.tokenFor(m), pid = fromRemoteId(remoteId), every = o.intervalMs ?? 2000, max = o.maxMs ?? 120_000; let waited = 0;
    for (;;) { const s = await this.statusOnce(token, pid); if (!s || s.status === 'PUBLISH_COMPLETE' || s.status === 'FAILED' || s.status === 'SEND_TO_USER_INBOX' || waited + every > max) return s; await this.sleep(every); waited += every; }
  }

  async readback(m: Manifest, remoteId: string | null, remoteHandle?: string | null): Promise<Readback> {
    const id = remoteId ?? remoteHandle ?? null; if (!id) return { found: false };
    const pid = remoteId ? fromRemoteId(remoteId) : remoteHandle!; if (!PUBLISH_ID.test(pid)) return { found: false };
    const token = await this.o.tokenFor(m);
    let s; try { s = await this.statusOnce(token, pid); } catch (e) {
      if ((e as { code?: string }).code === 'token_not_authorized_for_specified_publish_id') return { found: true, matchedBy: remoteId ? 'remote_id' : 'handle', remoteId: id, accountExternalId: 'foreign_publish_id', status: 'failed' };
      throw e; }
    if (!s) return { found: false };
    const status: Readback['status'] = s.status === 'PUBLISH_COMPLETE' ? 'published' : s.status === 'PROCESSING_UPLOAD' || s.status === 'PROCESSING_DOWNLOAD' ? 'processing' : s.status === 'SEND_TO_USER_INBOX' ? 'unpublished' : 'failed';
    const rb: Readback = { found: true, matchedBy: remoteId ? 'remote_id' : 'handle', remoteId: id, status, labels: { own_brand: true, synthetic: null, paid_partnership: null } };
    // status/fetch names neither account nor privacy: stay silent (undefined) unless the Display API proves both for a PUBLIC post.
    if (status === 'published' && s.publicIds.length && this.o.displayVerify) {
      const r = env(await this.http.request({ method: 'POST', url: `${TT_BASE}/v2/video/list/?fields=id,create_time,share_url,video_description,duration,title,is_aigc`, headers: this.H(token), body: JSON.stringify({ max_count: 20 }) }));
      if (!r.ok) throw new Error(`video/list: ${r.code}`);
      const v = (Array.isArray(r.data.videos) ? r.data.videos : []).find((x: { id?: unknown }) => s!.publicIds.includes(String(x.id)));
      if (v) { rb.accountExternalId = m.accountExternalId; rb.visibility = 'public'; if (typeof v.share_url === 'string') rb.permalink = v.share_url; rb.labels = { own_brand: true, synthetic: typeof v.is_aigc === 'boolean' ? v.is_aigc : null, paid_partnership: null }; }
    }
    return rb;
  }
}
