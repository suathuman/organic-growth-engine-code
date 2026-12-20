/**
 * Command Wall routes (ADR-023). Registered by buildServer, so every route inherits its loopback-only + bearer-token hook.
 *
 *   GET  /console, /console/app.js, /console/app.css   static shell (no data, no auth: a browser navigation cannot send a
 *                                                      bearer header). EXACT path + GET only; strict CSP; no inline script.
 *   GET  /v1/console/wall                    console:read
 *   GET  /v1/console/budget                  console:read
 *   GET  /v1/console/phones                  console:read   (profile screens: observed metrics only)
 *   POST /v1/console/stagger-preview         console:read   (pure computation, writes nothing)
 *   POST /v1/console/cards/pause/preview     console:read + system:stop   (writes nothing)
 *   POST /v1/console/cards/pause/confirm     system:stop + Idempotency-Key (stops + audit in one transaction)
 */
import fs from 'node:fs';
import type crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { withScope, type Client, type Pool, type Scope } from '../../infrastructure/database/db.js';
import { loadWall } from '../../engines/command-wall/wall.js';
import { loadBudget } from '../../engines/command-wall/budget-view.js';
import { loadPhones } from '../../engines/command-wall/phones.js';
import { openTasks } from '../operator/console.js';
import { planStagger } from '../../engines/command-wall/stagger.js';
import { ApproverError, previewApproveAll, signAllApprovalRequests, APPROVE_ALL_MAX } from '../principals/approver.js';
import { confirmPauseCard, PauseCardError, previewPauseCard } from '../../engines/command-wall/pause-card.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'console', 'public');
const STATIC: Record<string, { file: string; type: string }> = {
  '/console': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/console/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/console/approve-all.js': { file: 'approve-all.js', type: 'text/javascript; charset=utf-8' },
  '/console/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
};
export const CONSOLE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** ADR-028: the owner's bearer token is sent to the approver origin, so it is exactly one literal loopback origin (http://127.0.0.1:<port>) — nothing else is ever put into connect-src. */
export const APPROVER_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/;
export function isApproverOrigin(o: string): boolean { const m = APPROVER_ORIGIN_RE.exec(o); return !!m && Number(m[1]) <= 65535; }
export function consoleCsp(approverOrigin?: string): string {
  if (!approverOrigin) return CONSOLE_CSP;
  if (!isApproverOrigin(approverOrigin)) throw new Error('approver origin must be http://127.0.0.1:<port>');
  return CONSOLE_CSP.replace("connect-src 'self'", `connect-src 'self' ${approverOrigin}`);
}
const ORIGIN_META = /(<meta name="oge-approver-origin" content=")[^"]*(">)/;

/** True only for the exact static shell URLs (no query string, no prefix match). Used by the auth hook. */
export function isConsoleStatic(method: string, url: string): boolean {
  return method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC, url);
}

export interface ConsoleHelpers {
  need: (s: 'console:read' | 'system:stop' | 'release:approve') => (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  needIdem: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  scopeOf: (req: FastifyRequest) => Scope;
  idempotent: (req: FastifyRequest, reply: FastifyReply, run: (c: Client) => Promise<{ code: number; body: unknown }>) => Promise<unknown>;
  audit: (c: Client, req: FastifyRequest, action: string, objectType: string, objectId: string, detail: unknown) => Promise<unknown>;
  err: (reply: FastifyReply, code: number, error: string) => unknown;
  now?: () => Date;
  /** Which database the wall reads; anything but the real one is shown with a DEMO banner. */
  env?: { db: string; demo: boolean };
  /** Approve-all. ABSENT in the main API (apps/api/main.ts never wires it: 503 approver_not_configured); given only to the separate loopback approver process (apps/approver, ADR-028 option a). */
  approver?: ConsoleApprover;
  /** Where the console panel finds the separate approver process (CSP connect-src + the page's meta tag). Absent: the page keeps its default and the panel hides itself. */
  approverOrigin?: string;
}
export interface ConsoleApprover { pool: Pool; principal: string; loadKey: () => crypto.KeyObject; casRoot?: string }

const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const ids = (max: number) => ({ type: 'array', minItems: 1, maxItems: max, uniqueItems: true, items: { type: 'string', pattern: UUID } });
const reason = { type: 'string', minLength: 3, maxLength: 500 };
const int = (min: number, max: number) => ({ type: 'integer', minimum: min, maximum: max });

export function registerConsoleRoutes(app: FastifyInstance, pool: Pool, h: ConsoleHelpers): void {
  const now = h.now ?? (() => new Date());
  const csp = consoleCsp(h.approverOrigin);
  const bytes = new Map(Object.entries(STATIC).map(([u, s]) => {
    const raw = fs.readFileSync(path.join(PUBLIC_DIR, s.file));
    return [u, h.approverOrigin && s.file === 'index.html' ? Buffer.from(raw.toString('utf8').replace(ORIGIN_META, `$1${h.approverOrigin}$2`)) : raw] as const;
  }));

  for (const [url, s] of Object.entries(STATIC)) {
    app.get(url, async (_req, reply) => reply
      .header('content-type', s.type).header('content-security-policy', csp).header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer').header('cache-control', 'no-store').header('x-frame-options', 'DENY')
      .send(bytes.get(url)));
  }

  const env = h.env ?? { db: 'unknown', demo: true };
  app.get('/v1/console/wall', { preHandler: [h.need('console:read')] }, async req => ({ env, ...(await loadWall(pool, h.scopeOf(req), now())) }));

  app.get('/v1/console/budget', { preHandler: [h.need('console:read')] }, async req => loadBudget(pool, h.scopeOf(req), now()));

  app.get('/v1/console/phones', { preHandler: [h.need('console:read')] }, async req => loadPhones(pool, h.scopeOf(req), now()));

  // WP-2: open human tasks, READ-ONLY, each with the exact operator CLI command that resolves it (no privileged act from the web shell)
  app.get('/v1/console/tasks', { preHandler: [h.need('console:read')] }, async req => ({ tasks: await openTasks(pool, h.scopeOf(req)) }));

  app.post('/v1/console/stagger-preview', {
    preHandler: [h.need('console:read')],
    schema: { body: { type: 'object', additionalProperties: false, required: ['account_ids', 'start', 'zone', 'gap_minutes'], properties: {
      account_ids: ids(50),
      start: { type: 'object', additionalProperties: false, required: ['y', 'm', 'd', 'hh', 'mm'], properties: { y: int(2000, 2200), m: int(1, 12), d: int(1, 31), hh: int(0, 23), mm: int(0, 59) } },
      zone: { type: 'string', pattern: '^[A-Za-z_]+/[A-Za-z_]+(/[A-Za-z_]+)?$' },
      gap_minutes: int(15, 720),
      dst: { type: 'string', enum: ['strict', 'lenient'] } } } },
  }, async (req, reply) => {
    const b = req.body as { account_ids: string[]; start: { y: number; m: number; d: number; hh: number; mm: number }; zone: string; gap_minutes: number; dst?: 'strict' | 'lenient' };
    const wall = await loadWall(pool, h.scopeOf(req), now());
    const byId = new Map(wall.accounts.map(a => [a.id, a]));
    if (!b.account_ids.every(id => byId.has(id))) return h.err(reply, 404, 'account_not_found');
    // WP-5: eligibility is accountReadiness (the preflight account gate); the skip reason lists its exact codes.
    const accounts = b.account_ids.map(id => { const a = byId.get(id)!; return { id, publishable: a.eligibility.eligible,
      reason: a.eligibility.eligible ? undefined : a.eligibility.findings.map(x => x.code).join(',') || 'not_eligible' }; });
    const policy = b.dst === 'lenient' ? { gap: 'shift_forward', fold: 'earlier' } as const : { gap: 'reject', fold: 'reject' } as const;
    const r = planStagger({ accounts, start: b.start, zone: b.zone, gapMinutes: b.gap_minutes, policy, now: now() });
    if (!r.ok) return h.err(reply, 422, r.error);
    return { preview_only: true, note: 'Önizleme: hiçbir şey zamanlanmadı. Yayın manifest → onay → preflight yolundan geçer.', ...r };
  });

  const cardBody = (withDigest: boolean) => ({ type: 'object', additionalProperties: false,
    required: withDigest ? ['account_ids', 'reason', 'digest'] : ['account_ids', 'reason'],
    properties: { account_ids: ids(100), reason, ...(withDigest && { digest: { type: 'string', pattern: '^[0-9a-f]{64}$' } }) } });
  const cardScope = (req: FastifyRequest) => ({ tenantId: req.principal!.tenantId, brandId: req.principal!.brandId });

  app.post('/v1/console/cards/pause/preview', { preHandler: [h.need('console:read'), h.need('system:stop')], schema: { body: cardBody(false) } }, async (req, reply) => {
    const b = req.body as { account_ids: string[]; reason: string };
    try { return await withScope(pool, h.scopeOf(req), c => previewPauseCard(c, cardScope(req), b.account_ids, b.reason)); }
    catch (e) { if (e instanceof PauseCardError) return h.err(reply, e.code === 'not_found' ? 404 : 400, e.code); throw e; }
  });

  app.post('/v1/console/cards/pause/confirm', { preHandler: [h.need('system:stop'), h.needIdem], schema: { body: cardBody(true) } }, async (req, reply) => {
    const b = req.body as { account_ids: string[]; reason: string; digest: string };
    return h.idempotent(req, reply, async c => {
      try {
        const r = await confirmPauseCard(c, cardScope(req), b.account_ids, b.reason, b.digest, `api-token:${req.principal!.tokenId}`);
        await h.audit(c, req, 'console.pause_card.confirm', 'approval_card', r.digest, { accounts: b.account_ids.length, stopped: r.stopped.length, alreadyStopped: r.alreadyStopped.length });
        return { code: 202, body: { ...r, note: 'Yerel yayın engellendi. Uçuştaki/platformda zamanlanmış etkiler ayrıca uzlaştırılır.' } };
      } catch (e) {
        if (e instanceof PauseCardError) return { code: e.code === 'not_found' ? 404 : e.code === 'digest_mismatch' ? 409 : 400, body: { error: e.code } };
        throw e;
      }
    });
  });

  registerApproveAllRoutes(app, h);
}

/**
 * Approve-all routes (ADR-028). Registered here for the main API (503 approver_not_configured: it never holds the key) and, with a real
 * `approver`, by the loopback approver process (apps/approver) — the SAME handlers, no copy.
 */
export function registerApproveAllRoutes(app: FastifyInstance, h: ConsoleHelpers): void {
  const now = h.now ?? (() => new Date());
  // ---- Approve all pending release approvals (owner). Tenant-wide token only; each item goes through the existing single-item path. ----
  const tenantOnly = (req: FastifyRequest) => req.principal!.brandId == null;
  app.get('/v1/console/approve-all/preview', { preHandler: [h.need('release:approve')], schema: { querystring: { type: 'object', additionalProperties: false, properties: { days: { type: 'string', pattern: '^([1-9]|[12][0-9]|30)$' } } } } }, async (req, reply) => {
    if (!h.approver) return h.err(reply, 503, 'approver_not_configured');
    if (!tenantOnly(req)) return h.err(reply, 403, 'tenant_token_required');
    const days = (req.query as { days?: string }).days;
    return previewApproveAll(h.approver.pool, { tenantId: req.principal!.tenantId }, now(), h.approver.casRoot, days === undefined ? undefined : Number(days));
  });
  app.post('/v1/console/approve-all/confirm', { preHandler: [h.need('release:approve'), h.needIdem], schema: { body: { type: 'object', additionalProperties: false, required: ['items'], properties: {
    items: { type: 'array', minItems: 1, maxItems: APPROVE_ALL_MAX, items: { type: 'object', additionalProperties: false, required: ['job_id', 'digest'], properties: { job_id: { type: 'string', pattern: UUID }, digest: { type: 'string', pattern: '^[0-9a-f]{64}$' } } } } } } } }, async (req, reply) => {
    const ap = h.approver; if (!ap) return h.err(reply, 503, 'approver_not_configured');
    if (!tenantOnly(req)) return h.err(reply, 403, 'tenant_token_required');
    const b = req.body as { items: { job_id: string; digest: string }[] };
    let privateKey: crypto.KeyObject;
    try { privateKey = ap.loadKey(); } catch { return h.err(reply, 503, 'approver_key_unavailable'); }   // locked/missing keychain: clean 503 BEFORE the idempotency row exists (a retry with the same key stays possible); no detail echoed
    return h.idempotent(req, reply, async () => {                       // same key -> stored response replayed; a new key re-runs, and the single path refuses anything already closed
      try {
        const r = await signAllApprovalRequests(ap.pool, { tenantId: req.principal!.tenantId }, b.items.map(i => ({ jobId: i.job_id, digest: i.digest })),
          { principal: ap.principal, privateKey, actor: `api-token:${req.principal!.tokenId}`, now: now(), ...(ap.casRoot && { casRoot: ap.casRoot }) });
        return { code: 200, body: r };
      } catch (e) { if (e instanceof ApproverError && e.code === 'bad_batch') return { code: 400, body: { error: e.code } }; throw e; }
    });
  });
}
