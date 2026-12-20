/**
 * Local transport for the Guardian signer (ADR-022): newline-delimited JSON over a Unix domain socket (mode 0600, directory 0700),
 * with a STRICT request schema — identifiers only. Unknown operations/keys are rejected; the server never reads a conclusion,
 * threshold, clock or output from the request. The Guardian process runs as a different OS account/keychain context than the
 * worker/API (see ADR-022 for what the OS boundary adds); the socket carries no credentials.
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AttestOutcome, BrandScope, GenerationCompletion, GuardianApi } from './service.js';
import type { Decision } from '../policies/brief-autonomy.js';
import type { StepResult } from '../../engines/account-lifecycle/onboarding.js';

const uuid = z.string().uuid();
const scope = { tenantId: uuid, brandId: uuid };
export const GuardianRequest = z.discriminatedUnion('op', [
  z.object({ op: z.literal('decideBrief'), ...scope, briefId: uuid }).strict(),
  z.object({ op: z.literal('completeFactStep'), ...scope, runId: uuid, key: z.enum(['ownership_readback', 'health_check']) }).strict(),
  z.object({ op: z.literal('attestOwnership'), ...scope, accountId: uuid }).strict(),
  z.object({ op: z.literal('attestCrosspostPolicy'), ...scope, sourceAccountId: uuid, targetAccountId: uuid }).strict(),
  z.object({ op: z.literal('completeGeneration'), ...scope, jobId: uuid }).strict(),
  z.object({ op: z.literal('attestTiktokBusinessEligibility'), ...scope, accountId: uuid }).strict(),   // WP-3: no host in the request (Guardian config)   // H4: identifiers only — never outputs or costs
]);
export type GuardianRequest = z.infer<typeof GuardianRequest>;
const MAX_LINE = 16 * 1024;

async function dispatch(svc: GuardianApi, r: GuardianRequest): Promise<unknown> {
  const sc: BrandScope = { tenantId: r.tenantId, brandId: r.brandId };
  switch (r.op) {
    case 'decideBrief': return svc.decideBrief(sc, r.briefId);
    case 'completeFactStep': return svc.completeFactStep(sc, r.runId, r.key);
    case 'attestOwnership': return svc.attestOwnership(sc, r.accountId);
    case 'attestCrosspostPolicy': return svc.attestCrosspostPolicy(sc, r.sourceAccountId, r.targetAccountId);
    case 'completeGeneration': return svc.completeGeneration(sc, r.jobId);
    case 'attestTiktokBusinessEligibility': return svc.attestTiktokBusinessEligibility(sc, r.accountId);
  }
}

/** Starts the Guardian socket server. The directory is created 0700 and the socket chmod 0600 (a stale socket file is replaced, never other files). */
export async function serveGuardian(svc: GuardianApi, socketPath: string): Promise<{ close(): Promise<void> }> {
  // macOS sun_path is 104 bytes (Linux 108): a longer path makes listen() silently bind a truncated name — refuse clearly instead
  if (Buffer.byteLength(socketPath) > 103) throw new Error(`guardian socket path too long for a unix socket (${Buffer.byteLength(socketPath)} > 103 bytes): ${socketPath}`);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(socketPath)) { if (!fs.statSync(socketPath).isSocket()) throw new Error('refusing to replace a non-socket file'); fs.unlinkSync(socketPath); }
  const server = net.createServer(sock => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', async chunk => {
      buf += chunk;
      if (buf.length > MAX_LINE) { sock.end(JSON.stringify({ ok: false, error: 'request too large' }) + '\n'); return; }
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let out: unknown;
        try {
          const req = GuardianRequest.parse(JSON.parse(line));
          out = { ok: true, result: await dispatch(svc, req) };
        } catch (e) { out = { ok: false, error: e instanceof z.ZodError ? 'invalid request' : String((e as Error).message).slice(0, 300) }; }
        sock.write(JSON.stringify(out) + '\n');
      }
    });
    sock.on('error', () => undefined);
  });
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(socketPath, () => res()); });
  fs.chmodSync(socketPath, 0o600);
  return { close: () => new Promise<void>(res => server.close(() => { try { fs.unlinkSync(socketPath); } catch { /* already gone */ } res(); })) };
}

/** `GuardianApi` over the socket: what oge_app processes (worker, API, MCP) hold instead of a signing key or a DB role. */
export class GuardianClient implements GuardianApi {
  constructor(private socketPath: string, private timeoutMs = 60_000) {}
  private call<T>(req: GuardianRequest): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const sock = net.createConnection(this.socketPath); let buf = '';
      const t = setTimeout(() => { sock.destroy(); reject(new Error('guardian timeout')); }, this.timeoutMs);
      sock.setEncoding('utf8');
      sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'));
      sock.on('data', d => { buf += d; const nl = buf.indexOf('\n'); if (nl < 0) return; clearTimeout(t); sock.end();
        try { const m = JSON.parse(buf.slice(0, nl)) as { ok: boolean; result?: T; error?: string }; m.ok ? resolve(m.result as T) : reject(new Error(`guardian: ${m.error}`)); } catch (e) { reject(e as Error); } });
      sock.on('error', e => { clearTimeout(t); reject(new Error(`guardian unavailable: ${e.message}`)); });
    });
  }
  decideBrief(s: BrandScope, briefId: string): Promise<Decision> { return this.call({ op: 'decideBrief', tenantId: s.tenantId, brandId: s.brandId, briefId }); }
  completeFactStep(s: BrandScope, runId: string, key: string): Promise<StepResult> { return this.call({ op: 'completeFactStep', tenantId: s.tenantId, brandId: s.brandId, runId, key: key as 'health_check' }); }
  attestOwnership(s: BrandScope, accountId: string): Promise<AttestOutcome> { return this.call({ op: 'attestOwnership', tenantId: s.tenantId, brandId: s.brandId, accountId }); }
  attestTiktokBusinessEligibility(s: BrandScope, accountId: string): Promise<AttestOutcome> { return this.call({ op: 'attestTiktokBusinessEligibility', tenantId: s.tenantId, brandId: s.brandId, accountId }); }
  attestCrosspostPolicy(s: BrandScope, sourceAccountId: string, targetAccountId: string): Promise<AttestOutcome> { return this.call({ op: 'attestCrosspostPolicy', tenantId: s.tenantId, brandId: s.brandId, sourceAccountId, targetAccountId }); }
  completeGeneration(s: BrandScope, jobId: string): Promise<GenerationCompletion> { return this.call({ op: 'completeGeneration', tenantId: s.tenantId, brandId: s.brandId, jobId }); }
}
