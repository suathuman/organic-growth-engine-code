/**
 * YouTube resumable upload adapter (provider 'google', platform 'youtube'). Contract: docs/research/provider-contracts-2026-11-28.md §3.
 *
 *   0. local quota check (videos.insert bucket: 100 calls/day, contract §3.2)
 *   1. POST upload/youtube/v3/videos?uploadType=resumable&part=snippet,status[,paidProductPlacementDetails]   → 200 + Location: session URI
 *      body = video resource: snippet.title/description/categoryId, status.privacyStatus (ALWAYS explicit), status.selfDeclaredMadeForKids,
 *      status.containsSyntheticMedia, paidProductPlacementDetails.hasPaidProductPlacement (explicit, contract §3.5)
 *   2. hooks.recordHandle(sha256(session URI))  — the URI itself is a bearer-like secret and never leaves the process / the session store
 *   3. PUT <session URI> Content-Range chunks (all but the last a multiple of 256 KiB). NO Authorization on the session PUT
 *      (contract §3.4 lists none; whether it is expected is UNVERIFIED → option `authOnUpload`).
 *   4. interruption (network / 500 / 502 / 503 / 504): PUT Content-Length:0 Content-Range:bytes *\/TOTAL → 308 + Range → resume at N+1;
 *      200/201 + resource → the upload had completed (strongest dedupe signal) → accepted. Bounded resumes.
 * EFFECT BOUNDARY: the request that carries the LAST byte. Before it: 404 / failures ⇒ not_sent (a fresh session is a fresh attempt). After it was sent:
 *   404 / unresolved interruption ⇒ THROW (ambiguous → UNKNOWN_REMOTE, never retried). A definitive 4xx answer to the final chunk ⇒ not created.
 * Readback: channels.list mine=true (ownership) + videos.list part=status,processingDetails,snippet (+ snippet.channelId must equal the channel; that field
 *   is NOT spelled out in the contract → UNVERIFIED, fail closed when missing). Handle-only readback (session hash ≠ video id) returns found:false:
 *   reconcile() quarantines remoteId ≠ handle, so the video id must be delivered by publish() itself (step 4).
 * UNVERIFIED: JSON error envelope; `paidProductPlacementDetails` as an insert `part` name; session PUT auth; relatedPlaylists.uploads (not used).
 */
import crypto from 'node:crypto';
import type { Manifest } from '../../engines/publishing-engine/manifest.js';
import type { PublishAdapter, PublishAck, PublishHooks, PublishNotSent, PublishReject, Readback } from '../../engines/publishing-engine/delivery.js';
import { classifyYtError, type YtError } from './errors.js';
import type { Http, HttpResponse } from './http.js';
import { QuotaTracker } from './quota.js';

export const YT_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
export const YT_API = 'https://www.googleapis.com/youtube/v3';
export const CHUNK_UNIT = 256 * 1024;
const CHANNEL = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{6,64}$/;
export const sessionHash = (uri: string) => crypto.createHash('sha256').update(uri).digest('hex');

export interface SessionStore { put(hash: string, s: { uri: string; total: number }): Promise<void> | void; get(hash: string): Promise<{ uri: string; total: number } | null> | { uri: string; total: number } | null }
export const memorySessions = (): SessionStore => { const m = new Map<string, { uri: string; total: number }>(); return { put: (h, s) => { m.set(h, s); }, get: h => m.get(h) ?? null }; };

export interface YouTubeUploadOptions {
  tokenFor: (m: Manifest) => Promise<string>;
  /** status.selfDeclaredMadeForKids — REQUIRED, no default (a legal declaration the operator must make). */
  madeForKids: boolean;
  /** snippet.categoryId — REQUIRED: a default id is not in the contract. */
  categoryId: string;
  titleFor?: (m: Manifest) => string; tags?: string[];
  /** Chunk size, a multiple of 256 KiB (contract §3.4). Default 8 MiB. */
  chunkBytes?: number; maxResumes?: number;
  sessions?: SessionStore; quota?: QuotaTracker;
  /** UNVERIFIED part name `paidProductPlacementDetails` (set explicitly since 2026-11-16). Default true; false omits the part (and the body field). */
  paidPlacementPart?: boolean;
  /** UNVERIFIED: send the bearer token on the session PUT. Default false. */
  authOnUpload?: boolean;
  mime?: string; now?: () => number;
  /** Injectable sleep + base backoff for resumes (contract §3.4: back off, honour Retry-After). */
  sleep?: (ms: number) => Promise<void>; backoffBaseMs?: number;
}
const ns = (code: string, retryable: boolean, retryAfterMs?: number): PublishNotSent => ({ kind: 'not_sent', code, retryable, ...(retryAfterMs !== undefined && { retryAfterMs }) });

export class YouTubeUploadAdapter implements PublishAdapter {
  readonly provider = 'google';
  private sessions: SessionStore; readonly quota: QuotaTracker; private now: () => number; private chunk: number;
  constructor(private http: Http, private o: YouTubeUploadOptions) {
    this.chunk = o.chunkBytes ?? 8 * 1024 * 1024;
    if (!Number.isInteger(this.chunk) || this.chunk <= 0 || this.chunk % CHUNK_UNIT !== 0) throw new Error('chunkBytes must be a positive multiple of 256 KiB (contract §3.4)');
    this.sessions = o.sessions ?? memorySessions(); this.now = o.now ?? Date.now; this.quota = o.quota ?? new QuotaTracker(undefined, this.now);
  }
  private errOut(stage: string, e: YtError): PublishNotSent | PublishReject {
    if (e.klass === 'invalid' || e.klass === 'policy' || e.klass === 'forbidden') return { kind: 'rejected', code: `${stage}:${e.klass}:${e.reason ?? e.status}` };
    return ns(`${stage}:${e.klass}:${e.reason ?? e.status}`, e.retryable, e.retryAfterMs);
  }

  async publish(m: Manifest, media: { sha256: string; bytes: Buffer }, _key: string, hooks: PublishHooks): Promise<PublishAck | PublishReject | PublishNotSent> {
    if (m.platform !== 'youtube' || !CHANNEL.test(m.accountExternalId)) return ns('not_a_youtube_manifest', false);
    const total = media.bytes.length; if (total === 0) return ns('empty_media', false);
    if (m.caption.length > 5000) return { kind: 'rejected', code: 'description_too_long' }; // snippet.description ≤5000 bytes (§3.5; chars ≤ bytes ⇒ conservative only for ASCII; checked in bytes below)
    if (Buffer.byteLength(m.caption, 'utf8') > 5000) return { kind: 'rejected', code: 'description_too_long' };
    const title = (this.o.titleFor?.(m) ?? m.caption.split('\n')[0]!.trim()).slice(0, 100) || 'Untitled';
    const q = this.quota.can('videos.insert');
    if (!q.ok) return ns('quota_exhausted_local', true, Math.max(60_000, q.resetAtMs - this.now()));
    let token: string; try { token = await this.o.tokenFor(m); } catch { return ns('token_unavailable', false); }
    const paid = this.o.paidPlacementPart !== false;
    const part = ['snippet', 'status', ...(paid ? ['paidProductPlacementDetails'] : [])].join(',');
    const body = { snippet: { title, description: m.caption, categoryId: this.o.categoryId, ...(this.o.tags && { tags: this.o.tags }) },
      status: { privacyStatus: m.visibility, selfDeclaredMadeForKids: this.o.madeForKids, containsSyntheticMedia: m.disclosures.synthetic },
      ...(paid && { paidProductPlacementDetails: { hasPaidProductPlacement: m.disclosures.paid_partnership } }) };

    // 1. session
    let uri: string;
    try {
      const r = await this.http.request({ method: 'POST', url: `${YT_UPLOAD}?uploadType=resumable&part=${part}`, body: JSON.stringify(body),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(total), 'x-upload-content-type': this.o.mime ?? 'video/mp4' } });
      const e = classifyYtError(r, this.now); if (e) return this.errOut('session', e);
      const loc = r.headers['location'] ?? ''; const ok = this.sessionUri(loc);
      if (r.status !== 200 || !ok) return ns('session:no_valid_location', true);
      uri = ok; this.quota.spend('videos.insert');
    } catch { return ns('session:network', true); }
    // 2. durable handle (hash only) BEFORE any byte moves
    const handle = sessionHash(uri);
    await this.sessions.put(handle, { uri, total });
    await hooks.recordHandle(handle);

    // 3/4. bytes with bounded resume. `finalUnknown` = a final-chunk attempt had an UNKNOWN outcome (threw / non-definitive answer): from then on the video may
    // exist, so no later answer to a re-sent final chunk (404 or other 4xx) is definitive — everything is resolved through the status probe or THROWS.
    let offset = 0, resumes = 0, finalUnknown = false;
    const up = (headers: Record<string, string>, b?: Buffer) => this.http.request({ method: 'PUT', url: uri, headers: { ...(this.o.authOnUpload ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(b && { body: b }) });
    const done = (r: HttpResponse): PublishAck | null => { const id = (r.json as { id?: unknown } | null)?.id; return (r.status === 200 || r.status === 201) && typeof id === 'string' && VIDEO_ID.test(id) ? { kind: 'accepted', remoteId: id } : null; };
    const sleep = this.o.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
    for (;;) {
      const end = Math.min(offset + this.chunk, total), last = end === total;
      let r: HttpResponse | null = null;
      try { r = await up({ 'content-type': this.o.mime ?? 'video/mp4', 'content-range': `bytes ${offset}-${end - 1}/${total}` }, media.bytes.subarray(offset, end)); }
      catch (e) { if (String((e as Error).message).startsWith('blocked outbound url') && !finalUnknown) return ns('upload:blocked_url', false); r = null; }
      if (r && last) { const a = done(r); if (a) return a; }
      if (r && !last && r.status === 308) { const n = this.rangeEnd(r); if (n !== null && n > offset && n < total) { offset = n; continue; } } // no progress → treated as an interruption below
      if (r && r.status >= 400 && r.status < 500 && !finalUnknown) {                       // definitive answer (the video does not exist)
        if (r.status === 404) return ns('upload:session_expired', true);
        return this.errOut('upload', classifyYtError(r, this.now)!);
      }
      if (last) finalUnknown = true;
      // interrupted (throw / 5xx / odd 2xx/3xx / any 4xx after an unknown final): back off, ask the session
      if (++resumes > (this.o.maxResumes ?? 3)) { if (finalUnknown) throw new Error('upload interrupted, session unresolved (ambiguous)'); return ns('upload:interrupted', true); }
      await sleep(Math.min(30_000, (this.o.backoffBaseMs ?? 1000) * 2 ** (resumes - 1)));   // §3.4: "check status, backoff"
      let p: HttpResponse;
      try { p = await up({ 'content-length': '0', 'content-range': `bytes */${total}` }); } catch { if (finalUnknown) throw new Error('status probe failed (ambiguous)'); return ns('upload:probe_network', true); }
      const a = done(p); if (a) return a;                                    // it had completed: the original resource
      const ra = /^\d+$/.test(p.headers['retry-after'] ?? '') ? Math.min(60, Number(p.headers['retry-after'])) * 1000 : 0;
      if (ra) await sleep(ra);                                               // §3.4: honour Retry-After on the status check
      if (p.status === 308) { const n = this.rangeEnd(p); if (n === null || n >= total) throw new Error('unusable Range in status probe (ambiguous)'); offset = n; continue; } // finalUnknown stays: an in-flight final chunk may still land
      if (p.status === 404) { if (!finalUnknown) return ns('upload:session_expired', true); throw new Error('session 404 after an unknown final-chunk outcome (ambiguous)'); }
      if (finalUnknown) throw new Error(`status probe answered ${p.status} (ambiguous)`);
      return ns(`upload:probe_${p.status}`, true);
    }
  }

  /** Provider-returned URI must stay on the Google API host (SSRF) and the upload path. */
  private sessionUri(loc: string): string | null {
    try { const u = new URL(loc); return u.protocol === 'https:' && u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/upload/youtube/v3/videos') && u.username === '' ? u.toString() : null; } catch { return null; }
  }
  /** `Range: bytes=0-N` → N+1 (bytes received); absent header → 0. */
  private rangeEnd(r: HttpResponse): number | null { const m = /^bytes=0-(\d+)$/.exec(r.headers['range'] ?? ''); return m ? Number(m[1]) + 1 : r.headers['range'] === undefined ? 0 : null; }

  async readback(m: Manifest, remoteId: string | null, remoteHandle?: string | null): Promise<Readback> {
    if (!CHANNEL.test(m.accountExternalId)) return { found: false };
    const token = await this.o.tokenFor(m); const H = { authorization: `Bearer ${token}` };
    if (!remoteId) {
      // handle = session hash: probe the session. A completed session cannot be returned (remoteId ≠ handle ⇒ reconcile quarantines).
      const s = remoteHandle ? await this.sessions.get(remoteHandle) : null; if (!s) return { found: false };
      const p = await this.http.request({ method: 'PUT', url: s.uri, headers: { 'content-length': '0', 'content-range': `bytes */${s.total}` } });
      if (p.status === 308) return { found: true, matchedBy: 'handle', remoteId: remoteHandle!, accountExternalId: m.accountExternalId, status: 'unpublished', visibility: m.visibility };
      return { found: false };
    }
    if (!VIDEO_ID.test(remoteId)) return { found: false };
    this.quota.spend('channels.list'); this.quota.spend('videos.list');
    const ch = await this.http.request({ method: 'GET', url: `${YT_API}/channels?part=id,snippet,contentDetails&mine=true`, headers: H });
    const ce = classifyYtError(ch, this.now); if (ce) throw new Error(`readback channels: ${ce.klass} ${ce.reason ?? ce.status}`);
    const mine = ((ch.json as { items?: { id?: string }[] })?.items ?? []).map(x => x.id).filter((x): x is string => typeof x === 'string');
    const paid = this.o.paidPlacementPart !== false;
    const vr = await this.http.request({ method: 'GET', url: `${YT_API}/videos?part=status,processingDetails,snippet${paid ? ',paidProductPlacementDetails' : ''}&id=${encodeURIComponent(remoteId)}`, headers: H });
    const ve = classifyYtError(vr, this.now); if (ve) throw new Error(`readback videos: ${ve.klass} ${ve.reason ?? ve.status}`);
    const v = ((vr.json as { items?: Record<string, any>[] })?.items ?? []).find(x => x.id === remoteId);
    if (!v) return { found: false };
    const channelId: unknown = v.snippet?.channelId;
    // ownership: the authorised channel (mine=true) must be the manifest account AND own the video (snippet.channelId: UNVERIFIED field → fail closed)
    const owned = mine.includes(m.accountExternalId) && channelId === m.accountExternalId;
    const up: string | undefined = v.status?.uploadStatus, ps: string | undefined = v.processingDetails?.processingStatus;
    let status: Readback['status'];
    if (up === 'failed' || up === 'rejected' || up === 'deleted' || ps === 'failed' || ps === 'terminated') status = 'failed';
    else if (up === 'processed') status = 'published';
    else status = 'processing';
    const priv = v.status?.privacyStatus;
    return {
      found: true, matchedBy: 'remote_id', remoteId, accountExternalId: owned ? m.accountExternalId : `unverified_channel:${String(channelId ?? 'none')}`, status,
      ...(typeof priv === 'string' && { visibility: priv }), permalink: `https://www.youtube.com/watch?v=${remoteId}`,
      labels: { own_brand: true, synthetic: typeof v.status?.containsSyntheticMedia === 'boolean' ? v.status.containsSyntheticMedia : null,
        paid_partnership: typeof v.paidProductPlacementDetails?.hasPaidProductPlacement === 'boolean' ? v.paidProductPlacementDetails.hasPaidProductPlacement : null },
    };
  }
}
