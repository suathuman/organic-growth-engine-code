/**
 * Command Wall (ADR-023): ONE approval card for a bulk action. Only one action exists, and it is protective:
 * "pause these accounts" = an account-level emergency stop for each (guardian/emergency-stop/stop.ts), the same power the
 * API already grants through POST /v1/system/stop. The card adds what a bulk click needs:
 *   1. preview  — the exact accounts (as the caller's scope sees them), what is already stopped, the consequences, and a
 *                 digest over the canonical card.
 *   2. confirm  — the caller sends the digest it was shown; the card is rebuilt from the request and must hash to the SAME
 *                 digest, otherwise nothing happens (what was approved is exactly what runs). All stops commit in one
 *                 transaction with their audit events, or none do.
 * Consequences, stated on the card because they are real: stops are ONE-WAY from this screen (no clear route exists; an
 * operator clears them), and an account stop bumps the account's permission epoch, so already-signed approvals for that
 * account become invalid and must be signed again.
 */
import crypto from 'node:crypto';
import type { Client } from '../../infrastructure/database/db.js';
import { canonicalJson } from '../../libraries/canonical/canonical-json.js';
import { requestStopIn } from '../../guardian/emergency-stop/stop.js';

export const PAUSE_WARNINGS = [
  'Durdurma bu ekrandan geri alınamaz; kaldırmak için operatör gerekir.',
  'Her hesabın izin dönemi artar: o hesap için imzalanmış onaylar geçersiz olur ve yeniden imzalanmalıdır.',
  'Uçuştaki veya platformda zamanlanmış paylaşımların iptali garanti değildir; ayrıca uzlaştırılır.',
] as const;

export class PauseCardError extends Error { constructor(public code: 'not_found' | 'digest_mismatch' | 'invalid', msg?: string) { super(msg ?? code); this.name = 'PauseCardError'; } }

export interface CardScope { tenantId: string; brandId: string | null }
export interface PauseCard {
  action: 'pause_accounts'; digest: string; reason: string;
  items: { accountId: string; brandId: string; platform: string; handle: string | null; alreadyStopped: boolean }[];
  warnings: readonly string[];
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function cardDigest(scope: CardScope, accountIds: string[], reason: string): string {
  const body = { v: 1, action: 'pause_accounts', tenantId: scope.tenantId, brandId: scope.brandId, accountIds: [...accountIds].sort(), reason: reason.trim() };
  return crypto.createHash('sha256').update(canonicalJson(body as never)).digest('hex');
}

function validate(accountIds: string[], reason: string) {
  if (!Array.isArray(accountIds) || accountIds.length < 1 || accountIds.length > 100) throw new PauseCardError('invalid', 'accounts_1_to_100');
  if (!accountIds.every(x => typeof x === 'string' && UUID.test(x)) || new Set(accountIds).size !== accountIds.length) throw new PauseCardError('invalid', 'account_ids');
  if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 500) throw new PauseCardError('invalid', 'reason');
}

/** Inside a scoped transaction. Unknown or out-of-scope ids → not_found for the whole card (no partial card, no existence oracle). */
export async function previewPauseCard(c: Client, scope: CardScope, accountIds: string[], reason: string): Promise<PauseCard> {
  validate(accountIds, reason);
  const rows = (await c.query(`SELECT a.id, a.brand_id, a.platform, a.display_handle,
      EXISTS (SELECT 1 FROM oge.stops s WHERE s.active AND s.level = 'account' AND s.target_id = a.id) AS stopped
    FROM oge.account_registry a WHERE a.id = ANY($1::uuid[])`, [accountIds])).rows;
  if (rows.length !== accountIds.length) throw new PauseCardError('not_found');
  const order = new Map(accountIds.map((id, i) => [id, i]));
  rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  return {
    action: 'pause_accounts', digest: cardDigest(scope, accountIds, reason), reason: reason.trim(),
    items: rows.map(r => ({ accountId: r.id, brandId: r.brand_id, platform: r.platform, handle: r.display_handle, alreadyStopped: r.stopped })),
    warnings: PAUSE_WARNINGS,
  };
}

/** Inside the caller's (idempotent, audited) transaction. Accounts already stopped at account level are not stopped twice. */
export async function confirmPauseCard(c: Client, scope: CardScope, accountIds: string[], reason: string, digest: string, by: string):
  Promise<{ digest: string; stopped: { accountId: string; stopId: string }[]; alreadyStopped: string[] }> {
  validate(accountIds, reason);
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) || digest !== cardDigest(scope, accountIds, reason)) throw new PauseCardError('digest_mismatch');
  const card = await previewPauseCard(c, scope, accountIds, reason);
  const stopped: { accountId: string; stopId: string }[] = []; const already: string[] = [];
  for (const it of card.items) {
    if (it.alreadyStopped) { already.push(it.accountId); continue; }
    const id = await requestStopIn(c, { tenantId: scope.tenantId, brandId: scope.brandId }, 'account', it.accountId, `[Komuta Duvarı] ${card.reason}`, by);
    stopped.push({ accountId: it.accountId, stopId: id });
  }
  return { digest, stopped, alreadyStopped: already };
}
