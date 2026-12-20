/**
 * Owner follow-up 2026-12-02 (LLM comment replies): the owner's objection & reply bank
 * (scalpriva/forschung/2026-12-02-deep/synth/objection-reply-bank.md, §2 cards) imported as APPROVED community knowledge — an operator act
 * (0029 trigger: approving knowledge needs the oge_operator role), dry run by default. Never read at runtime: the reply engine only sees DB rows.
 * Per card: kind 'faq', key `objection:<Oxx>:<A|B|C>`, question = card title + "underneath" (what the commenter means), answer = the reply line.
 * A reply line with an owner placeholder ([PRICE], [REFUND TERMS], [REAL CUSTOMER] …) is SKIPPED until the owner fills it.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';

export interface ObjectionCard { id: string; title: string; underneath: string; replies: { variant: string; text: string }[] }
export function parseObjectionBank(md: string): { cards: ObjectionCard[]; skipped: string[] } {
  const cards: ObjectionCard[] = []; const skipped: string[] = [];
  const parts = md.split(/^### /m).slice(1);
  for (const p of parts) {
    const head = /^(O\d{2})\s*·\s*(.+)$/m.exec(p.split('\n')[0] ?? ''); if (!head) continue;
    const under = /\*\*Underneath:\*\*\s*(.+)/.exec(p)?.[1]?.trim() ?? '';
    const block = p.split(/\*\*Comment replies\*\*/)[1]?.split(/\n\s*\n\*\*|\n\*\*Reply video/)[0] ?? '';
    const replies: ObjectionCard['replies'] = [];
    for (const m of block.matchAll(/^- ([A-C]):\s*(.+)$/gm)) {
      const text = m[2]!.trim();
      if (/\[[^\]]+\]/.test(text)) { skipped.push(`${head[1]}:${m[1]} (owner placeholder)`); continue; }
      replies.push({ variant: m[1]!, text });
    }
    if (!replies.length && /^- [A-C] \(/m.test(block)) skipped.push(`${head[1]} (audience-split lines, e.g. O08 young/older: not imported — minors topic stays human)`);
    cards.push({ id: head[1]!, title: head[2]!.replace(/[*"]/g, '').trim(), underneath: under, replies });
  }
  return { cards, skipped };
}

export async function importObjectionBank(op: Pool, scope: { tenantId: string; brandId: string }, cards: ObjectionCard[], o: { dryRun: boolean; approvedBy: string }) {
  const rows = cards.flatMap(c => c.replies.map(r => ({ key: `objection:${c.id}:${r.variant}`, question: `${c.title} — ${c.underneath}`.slice(0, 1000), answer: r.text })));
  if (o.dryRun) return { written: 0, rows };
  let written = 0;
  await withScope(op, { tenantId: scope.tenantId }, async c => {
    for (const r of rows) written += (await c.query(`INSERT INTO oge.community_knowledge(tenant_id, brand_id, kind, key, market, lang, question, answer, source, status, approved_by, approved_at) VALUES ($1,$2,'faq',$3,NULL,'en',$4,$5,'operator','APPROVED',$6,now()) ON CONFLICT DO NOTHING`,
      [scope.tenantId, scope.brandId, r.key, r.question, r.answer, o.approvedBy])).rowCount ?? 0;
    await c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail) VALUES ($1,$2,'operator:objection-bank','community.objection_bank_import','brand',$3,$4::jsonb)`,
      [scope.tenantId, scope.brandId, scope.brandId, JSON.stringify({ rows: rows.length, written, approvedBy: o.approvedBy })]);
  });
  return { written, rows };
}
