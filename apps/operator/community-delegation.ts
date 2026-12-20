/**
 * O8/O9 owner-delegated hands-off community mode, recorded. Reading of send.ts (2026-12-02): the normal reply / private-reply path is NOT held for a
 * human — it sends when the operator-granted policy row (oge.community_policies: enabled, authorized_until, auto_classes, private_reply_enabled, caps)
 * allows it. Only an AMBIGUOUS private message (timeout / lost response) is held, because no readback exists for DMs and a blind resend could
 * send a second DM (platform rule: one private reply per comment). That hold stays.
 * So "auto-send" is not a new send path: it is this operator act that writes the policy row from the owner's recorded decision (who / where / when),
 * time-boxed (≤ 30 days, renewable), with the classes the owner delegated. Exactly-once (outbox effect key per comment + action), the 7-day IG/FB
 * window, TikTok's region rule and the per-account caps are still enforced in send.ts / platform-rules.ts. Widening is operator-only (DB trigger).
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { ROUTINE_CLASSES } from '../../engines/community/policy.js';

export interface CommunityDelegation {
  accountId: string; source: string; decidedAt: string; decidedBy: string;
  /** classes the engine may answer without a human (routine classes + moderation of spam/scam/harassment) */
  autoClasses: string[]; privateReply: boolean; profileLinkSet: boolean;
  validDays: number; dailyCap?: number; hourlyCap?: number; replyLanguages?: string[];
  /** comment→DM lane caps (0043), separate from the public-reply caps; hourly max = Meta's 750 calls/h per account */
  privateHourlyCap?: number; privateDailyCap?: number;
  /** owner follow-up: answer legitimate criticism / objections without a human (bank-grounded objection replies, else the criticism acknowledgement).
   *  An explicit owner grant, never implied by autoClasses. */
  criticismReplies?: boolean;
}
const ALLOWED = new Set<string>([...ROUTINE_CLASSES, 'spam', 'scam_phishing', 'harassment']);

export function validateDelegation(d: CommunityDelegation): string[] {
  const e: string[] = [];
  if (!/^[0-9a-f-]{36}$/.test(d.accountId)) e.push('accountId');
  if (d.source.trim().length < 5) e.push('source'); if (!/^\d{4}-\d{2}-\d{2}$/.test(d.decidedAt)) e.push('decidedAt'); if (d.decidedBy.trim().length < 2) e.push('decidedBy');
  if (!d.autoClasses.length || d.autoClasses.some(c => !ALLOWED.has(c))) e.push('autoClasses');      // criticism / complaints / safety / medical are never delegated
  if (!Number.isInteger(d.validDays) || d.validDays < 1 || d.validDays > 30) e.push('validDays(1..30)');
  if (d.dailyCap !== undefined && (d.dailyCap < 0 || d.dailyCap > 1000)) e.push('dailyCap'); if (d.hourlyCap !== undefined && (d.hourlyCap < 0 || d.hourlyCap > 200)) e.push('hourlyCap');
  if (d.privateHourlyCap !== undefined && (!Number.isInteger(d.privateHourlyCap) || d.privateHourlyCap < 0 || d.privateHourlyCap > 750)) e.push('privateHourlyCap(0..750)');
  if (d.privateDailyCap !== undefined && (!Number.isInteger(d.privateDailyCap) || d.privateDailyCap < 0 || d.privateDailyCap > 5000)) e.push('privateDailyCap(0..5000)');
  return e;
}

/** Operator role only (oge_operator). dryRun returns the row that WOULD be written. */
export async function grantCommunityDelegation(op: Pool, scope: { tenantId: string; brandId: string }, d: CommunityDelegation, o: { dryRun: boolean; now?: Date }) {
  const bad = validateDelegation(d); if (bad.length) throw new Error(`invalid delegation: ${bad.join(',')}`);
  const now = o.now ?? new Date(); const until = new Date(now.getTime() + d.validDays * 86_400_000);
  const approvedBy = `owner:${d.decidedBy} (${d.source}, ${d.decidedAt})`.slice(0, 200);
  const auto = d.criticismReplies ? [...new Set([...d.autoClasses, 'legitimate_criticism'])] : d.autoClasses;
  const row = { enabled: true, auto_classes: auto, criticism_ack_enabled: d.criticismReplies === true, authorized_until: until.toISOString(), approved_by: approvedBy, private_reply_enabled: d.privateReply, profile_link_set: d.profileLinkSet,
    daily_reply_cap: d.dailyCap ?? 30, hourly_reply_cap: d.hourlyCap ?? 10, private_reply_hourly_cap: d.privateHourlyCap ?? 120, private_reply_daily_cap: d.privateDailyCap ?? 1000, reply_languages: d.replyLanguages ?? ['en'] };
  if (o.dryRun) return { written: false, row };
  await withScope(op, { tenantId: scope.tenantId }, async c => {
    await c.query(`INSERT INTO oge.community_policies(tenant_id, brand_id, account_id, enabled, auto_classes, authorized_until, approved_by, private_reply_enabled, profile_link_set, daily_reply_cap, hourly_reply_cap, reply_languages, criticism_ack_enabled, private_reply_hourly_cap, private_reply_daily_cap)
      VALUES ($1,$2,$3,true,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (tenant_id, brand_id, account_id) DO UPDATE SET enabled=true, auto_classes=EXCLUDED.auto_classes, authorized_until=EXCLUDED.authorized_until, approved_by=EXCLUDED.approved_by,
        private_reply_enabled=EXCLUDED.private_reply_enabled, profile_link_set=EXCLUDED.profile_link_set, daily_reply_cap=EXCLUDED.daily_reply_cap, hourly_reply_cap=EXCLUDED.hourly_reply_cap, reply_languages=EXCLUDED.reply_languages, criticism_ack_enabled=EXCLUDED.criticism_ack_enabled,
        private_reply_hourly_cap=EXCLUDED.private_reply_hourly_cap, private_reply_daily_cap=EXCLUDED.private_reply_daily_cap`,
      [scope.tenantId, scope.brandId, d.accountId, auto, until, approvedBy, d.privateReply, d.profileLinkSet, row.daily_reply_cap, row.hourly_reply_cap, row.reply_languages, row.criticism_ack_enabled, row.private_reply_hourly_cap, row.private_reply_daily_cap]);
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'operator:community-delegation','community.owner_delegation','account',$3,$4::jsonb)`,
      [scope.tenantId, scope.brandId, d.accountId, JSON.stringify({ ...d, authorizedUntil: until.toISOString() })]);
  });
  return { written: true, row };
}
