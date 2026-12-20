/**
 * Approver process configuration (ADR-028 option a). Pure: no I/O, no secrets. A bad value throws; the process never starts half-configured.
 */
import { isApproverOrigin } from '../api/console-routes.js';

export const APPROVER_DEFAULT_PORT = 55472;   // 55470 API, 55471 OAuth callback, 55480 dashboard
export const APPROVER_PRINCIPAL_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/;   // same rule as scripts/approver.ts
export interface ApproverConfig { host: string; port: number; principal: string; db: string; consoleOrigin: string; keyRef: string }

/** Loopback literals only: 127.0.0.0/8 or ::1. No hostnames (no resolver surprises), no 0.0.0.0, no empty string (= all interfaces). */
export function isLoopbackHost(host: string): boolean {
  if (host === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return !!m && m.slice(1).every(o => Number(o) <= 255 && String(Number(o)) === o);
}
export function assertLoopbackHost(host: string): string {
  if (!isLoopbackHost(host)) throw new Error('the approver binds to a loopback address only (127.x.x.x or ::1); refusing to start');
  return host;
}

export function parseApproverConfig(env: Record<string, string | undefined>): ApproverConfig {
  const host = assertLoopbackHost(env.OGE_APPROVER_HOST ?? '127.0.0.1');
  const port = env.OGE_APPROVER_PORT === undefined ? APPROVER_DEFAULT_PORT : Number(env.OGE_APPROVER_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('OGE_APPROVER_PORT must be an integer in 1024..65535');
  const apiPort = Number(env.OGE_API_PORT ?? 55470);
  if (port === apiPort || port === 55471) throw new Error('OGE_APPROVER_PORT collides with the API / OAuth callback port');
  const principal = env.OGE_APPROVER_PRINCIPAL ?? '';
  if (!APPROVER_PRINCIPAL_RE.test(principal)) throw new Error('OGE_APPROVER_PRINCIPAL must name the registered release approver (see scripts/approver.ts register)');
  const consoleOrigin = env.OGE_APPROVER_CONSOLE_ORIGIN ?? `http://127.0.0.1:${apiPort}`;
  if (!isApproverOrigin(consoleOrigin)) throw new Error('OGE_APPROVER_CONSOLE_ORIGIN must be http://127.0.0.1:<port>');
  return { host, port, principal, db: env.OGE_DB ?? 'oge_dev', consoleOrigin, keyRef: `keychain:oge/guardian/release-approver/${principal}` };
}

/** One-line startup banner. Names the key REFERENCE (a keychain account), never any key material. */
export function startupBanner(c: ApproverConfig): string {
  return `OGE approver listening on http://${c.host.includes(':') ? `[${c.host}]` : c.host}:${c.port} (db ${c.db}, principal ${c.principal}, console origin ${c.consoleOrigin}); routes: GET /v1/console/approve-all/preview, POST /v1/console/approve-all/confirm`;
}
