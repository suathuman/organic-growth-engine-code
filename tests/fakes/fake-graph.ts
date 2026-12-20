/** In-process fake of the documented Facebook Page Reels endpoints (contract tests only — NOT evidence of live behaviour). */
import crypto from 'node:crypto';
import type { GraphHttp, GraphRequest, GraphResponse } from '../../integrations/meta/graph.js';

type Err = { status: number; code: number; subcode?: number; headers?: Record<string, string> };
export interface Faults {
  start?: Err | 'throw'; upload?: Err | 'throw' | 'short'; finish?: Err | 'throw' | 'publish_then_throw' | 'success_false';
  statusOverride?: Record<string, unknown>; hideFromPage?: boolean; tokenInvalid?: boolean;
}
export class FakeGraph implements GraphHttp {
  videos = new Map<string, { phase: 'container' | 'uploaded' | 'published'; sha?: string; desc?: string; ai?: string; state?: string }>();
  pageReels: string[] = []; calls: GraphRequest[] = []; published = 0;
  constructor(public page: string, public token: string, public faults: Faults = {}) {}
  private err(e: Err): GraphResponse { return { status: e.status, headers: e.headers ?? {}, json: { error: { code: e.code, error_subcode: e.subcode, message: `fake ${e.code}`, fbtrace_id: 'x' } } }; }
  private ok(json: unknown): GraphResponse { return { status: 200, headers: {}, json }; }
  async request(r: GraphRequest): Promise<GraphResponse> {
    this.calls.push(r);
    const u = new URL(r.url);
    if (u.search.includes('access_token') || r.url.includes(this.token)) throw new Error('token leaked into URL');
    if (r.headers?.authorization !== `OAuth ${this.token}` || this.faults.tokenInvalid) return this.err({ status: 400, code: 190, subcode: 463 });
    const parts = u.pathname.split('/').filter(Boolean);
    if (u.hostname === 'rupload.facebook.com') {
      const id = parts[2]!; const v = this.videos.get(id);
      if (this.faults.upload === 'throw') throw new Error('socket hang up');
      if (typeof this.faults.upload === 'object') return this.err(this.faults.upload);
      const body = r.body as Buffer;
      if (!v || r.headers?.offset !== '0' || r.headers?.file_size !== String(body.length)) return this.err({ status: 400, code: 6000 });
      if (this.faults.upload === 'short') return this.ok({ success: false });
      v.phase = 'uploaded'; v.sha = crypto.createHash('sha256').update(body).digest('hex');
      return this.ok({ success: true });
    }
    if (u.hostname !== 'graph.facebook.com' || parts[0] !== 'v27.0') return this.err({ status: 400, code: 100 });
    const [, a, b] = parts;
    if (r.method === 'POST' && b === 'video_reels') {
      if (a !== this.page) return this.err({ status: 403, code: 200 });
      const f = Object.fromEntries((r.body as URLSearchParams).entries());
      if (f.upload_phase === 'start') {
        if (this.faults.start === 'throw') throw new Error('ETIMEDOUT');
        if (this.faults.start) return this.err(this.faults.start);
        const id = String(1e14 + this.videos.size + 1); this.videos.set(id, { phase: 'container' });
        return this.ok({ video_id: id, upload_url: `https://rupload.facebook.com/video-upload/v27.0/${id}` });
      }
      if (f.upload_phase === 'finish') {
        const v = this.videos.get(f.video_id ?? '');
        if (this.faults.finish === 'throw') throw new Error('ECONNRESET');
        if (typeof this.faults.finish === 'object') return this.err(this.faults.finish);
        if (!v || v.phase !== 'uploaded' || f.video_state !== 'PUBLISHED') return this.err({ status: 400, code: 100 });
        v.phase = 'published'; v.desc = f.description; v.ai = f.is_ai_generated; this.published++;
        if (!this.faults.hideFromPage) this.pageReels.unshift(f.video_id!);
        if (this.faults.finish === 'publish_then_throw') throw new Error('response lost after publish');
        if (this.faults.finish === 'success_false') return this.ok({ success: false });
        return this.ok({ success: true });
      }
    }
    if (r.method === 'GET' && b === 'video_reels' && a === this.page) return this.ok({ data: this.pageReels.map(id => ({ id })), paging: {} });
    if (r.method === 'GET' && a && !b && u.searchParams.get('fields') === 'status') {
      const v = this.videos.get(a); if (!v) return this.err({ status: 404, code: 803 });
      const status = this.faults.statusOverride ?? (v.phase === 'published'
        ? { video_status: 'ready', processing_phase: { status: 'complete' }, publishing_phase: { status: 'complete', publish_status: 'published' } }
        : { video_status: 'upload_complete', publishing_phase: { status: 'not_started' } });
      return this.ok({ id: a, status });
    }
    return this.err({ status: 400, code: 100 });
  }
}
