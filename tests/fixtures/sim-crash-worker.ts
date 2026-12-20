/**
 * Child process for the five-brand simulation: a REAL worker that claims a publish job, runs the REAL dispatch() against the brand's Instagram fake over HTTP and is
 * SIGKILLed itself right after the effectful `media_publish` call returned (the post exists remotely; the outcome was never recorded).
 * argv[2] = JSON { tenantId, brandId, publicationId, manifestId, approvalId, igBase, igId, cas, key(hex), leaseMs, logicalId }
 */
import { createPool } from '../../infrastructure/database/db.js';
import { claim, enqueue } from '../../engines/orchestrator/tasks.js';
import { dispatch } from '../../engines/publishing-engine/delivery.js';
import { InstagramReelsAdapter } from '../../integrations/instagram/reels.js';
import type { GraphHttp, GraphRequest, GraphResponse } from '../../integrations/meta/graph.js';
import { IG_TOKEN } from './fake-instagram.js';

const a = JSON.parse(process.argv[2]!) as { tenantId: string; brandId: string; publicationId: string; manifestId: string; approvalId: string; igBase: string; cas: string; key: string; leaseMs: number; logicalId: string };
const inner: GraphHttp = { async request(r: GraphRequest): Promise<GraphResponse> {
  const u = new URL(r.url);
  const res = await fetch(`${a.igBase}${u.pathname}${u.search}`, { method: r.method, headers: { ...(r.headers ?? {}), 'x-orig-host': u.hostname }, ...(r.body !== undefined && { body: r.body as unknown as BodyInit }), redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const t = await res.text(); let j: unknown = null; try { j = t ? JSON.parse(t) : null; } catch { j = { _non_json: t.slice(0, 200) }; }
  return { status: res.status, json: j, headers: Object.fromEntries(res.headers.entries()) };
} };
const http: GraphHttp = { async request(r) { const out = await inner.request(r); if (r.method === 'POST' && new URL(r.url).pathname.endsWith('/media_publish')) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => undefined); } return out; } };
const pool = createPool('oge_app', 'oge_test', 2); const scope = { tenantId: a.tenantId, brandId: a.brandId };
await enqueue(pool, scope, { kind: 'publish_crash', operation: 'publish_short_video', logicalId: a.logicalId, revision: 1, payload: { publicationId: a.publicationId }, autonomyClass: 'A2' });
const lease = await claim(pool, scope, `crash-worker-${process.pid}`, a.leaseMs, ['publish_crash']);
if (!lease) { console.error('no job'); process.exit(3); }
const adapter = new InstagramReelsAdapter(http, { tokenFor: async () => IG_TOKEN, pollIntervalMs: 5, pollMaxMs: 15_000 });
await dispatch(pool, scope, lease, { publicationId: a.publicationId, manifestId: a.manifestId, approvalId: a.approvalId, signingKey: Buffer.from(a.key, 'hex'), adapter, casRoot: a.cas, leaseMs: a.leaseMs });
console.error('survived the kill?'); process.exit(4);
