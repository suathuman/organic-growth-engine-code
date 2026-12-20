/**
 * Outcomes + learning. Reply -> click (UTM token) -> order signals from existing order tables; recurring-question mining into
 * knowledge CANDIDATES (never used until an operator approves them: DB trigger); per-class metrics.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { CLASSES } from './types.js';
import { normalizeText } from './text.js';

/** link token: `utm_content=ocr-<token>` (public/profile links) or `ocr=<token>` (DM links, whose utm_content carries the post id) */
const TOKEN = /(?:utm_content=ocr-|[?&]ocr=)([a-z0-9]{10,16})(?![a-z0-9])/i;
/** Match recent orders' landing_site (link token, see TOKEN) to links WE issued for this brand; one signal per (link, order). Idempotent. */
export async function attributeOutcomes(pool: Pool, scope: { tenantId: string; brandId: string }, o: { sinceDays?: number; now?: () => Date } = {}): Promise<{ matched: number; orders: number }> {
  const now = (o.now ?? (() => new Date()))();
  return withScope(pool, scope, async c => {
    const rows = (await c.query(`SELECT o.id AS order_id, x.landing_site, o.ordered_at FROM oge.orders o JOIN oge.order_extras x ON x.order_id=o.id AND x.brand_id=o.brand_id
      WHERE o.brand_id=$1 AND NOT o.is_test AND (x.landing_site LIKE '%utm_content=ocr-%' OR x.landing_site LIKE '%ocr=%') AND o.ordered_at > $2::timestamptz - ($3 || ' days')::interval`, [scope.brandId, now, String(o.sinceDays ?? 30)])).rows;
    let matched = 0;
    for (const r of rows) {
      const t = TOKEN.exec(String(r.landing_site))?.[1]?.toLowerCase(); if (!t) continue;
      const link = (await c.query(`SELECT id, issued_at FROM oge.conversion_links WHERE brand_id=$1 AND token=$2`, [scope.brandId, t])).rows[0];
      if (!link || new Date(r.ordered_at) < new Date(link.issued_at)) continue;   // an order before the link existed cannot be caused by it
      const ins = await c.query(`INSERT INTO oge.conversion_signals(tenant_id, brand_id, link_id, kind, order_id, source, evidence) VALUES ($1,$2,$3,'order',$4,'order_extras.landing_site',$5) ON CONFLICT DO NOTHING`, [scope.tenantId, scope.brandId, link.id, r.order_id, JSON.stringify({ token: t })]);
      matched += ins.rowCount ?? 0;
    }
    return { matched, orders: rows.length };
  });
}
/** A click observed for a token (e.g. from a redirect/analytics hook). Unknown tokens are ignored. */
export async function recordClick(pool: Pool, scope: { tenantId: string; brandId: string }, token: string, source = 'analytics'): Promise<boolean> {
  if (!/^[a-z0-9]{10,16}$/.test(token)) return false;
  return withScope(pool, scope, async c => { const l = (await c.query(`SELECT id FROM oge.conversion_links WHERE brand_id=$1 AND token=$2`, [scope.brandId, token])).rows[0]; if (!l) return false;
    await c.query(`INSERT INTO oge.conversion_signals(tenant_id, brand_id, link_id, kind, source) VALUES ($1,$2,$3,'click',$4)`, [scope.tenantId, scope.brandId, l.id, source]); return true; });
}

const STOP = new Set(['the', 'and', 'this', 'that', 'what', 'does', 'with', 'have', 'your', 'from', 'for', 'are', 'you', 'can', 'how', 'ist', 'das', 'der', 'die', 'und', 'ein', 'eine', 'wie', 'ich', 'ihr', 'est', 'les', 'des', 'que', 'una', 'los']);
const tokensOf = (t: string) => new Set(normalizeText(t).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 4 && !STOP.has(w)));
const jaccard = (a: Set<string>, b: Set<string>) => { const i = [...a].filter(x => b.has(x)).length; return i / (a.size + b.size - i || 1); };
/** Recurring product/shipping questions the engine could not answer from approved knowledge -> knowledge CANDIDATES (support + evidence ids). */
export async function mineFaqCandidates(pool: Pool, scope: { tenantId: string; brandId: string }, o: { minSupport?: number; sinceDays?: number; now?: () => Date } = {}): Promise<{ created: number; updated: number }> {
  const now = (o.now ?? (() => new Date()))();
  return withScope(pool, scope, async c => {
    const rows = (await c.query(`SELECT e.id, e.text, e.lang FROM oge.community_events e JOIN oge.community_decisions d ON d.event_id=e.id AND d.brand_id=e.brand_id
      WHERE e.brand_id=$1 AND e.primary_class IN ('product_question','shipping_question') AND d.state IN ('HELD','NOOP') AND e.received_at > $2::timestamptz - ($3 || ' days')::interval AND NOT (e.labels && ARRAY['safety_concern','medical_legal_sensitive','complaint']::text[])`, [scope.brandId, now, String(o.sinceDays ?? 60)])).rows;
    // greedy similarity clustering (Jaccard >= 0.3 against the cluster's first question): paraphrases of one question land together
    const clusters: Array<{ rep: Set<string>; ids: string[]; sample: string; lang: string | null; freq: Map<string, number> }> = [];
    for (const r of rows) { const tk = tokensOf(r.text); if (tk.size < 2) continue; let cl = clusters.find(x => jaccard(x.rep, tk) >= 0.3);
      if (!cl) { cl = { rep: tk, ids: [], sample: r.text, lang: r.lang, freq: new Map() }; clusters.push(cl); }
      cl.ids.push(r.id); for (const w of tk) cl.freq.set(w, (cl.freq.get(w) ?? 0) + 1); }
    const groups = new Map<string, { ids: string[]; sample: string; lang: string | null }>();
    for (const cl of clusters) groups.set([...cl.freq].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4).map(x => x[0]).sort().join(' '), cl);
    let created = 0, updated = 0;
    for (const [k, g] of groups) {
      if (g.ids.length < (o.minSupport ?? 3)) continue;
      const ex = (await c.query(`SELECT id FROM oge.community_knowledge WHERE brand_id=$1 AND kind='faq' AND key=$2 AND status IN ('CANDIDATE','APPROVED')`, [scope.brandId, k])).rows[0];
      if (ex) { await c.query(`UPDATE oge.community_knowledge SET support_count=$2, evidence_event_ids=$3 WHERE id=$1 AND status='CANDIDATE'`, [ex.id, g.ids.length, g.ids.slice(0, 20)]); updated++; continue; }
      await c.query(`INSERT INTO oge.community_knowledge(tenant_id, brand_id, kind, key, lang, question, answer, source, status, support_count, evidence_event_ids) VALUES ($1,$2,'faq',$3,$4,$5,'(operator: write the verified answer)','mined','CANDIDATE',$6,$7)`,
        [scope.tenantId, scope.brandId, k, g.lang && /^[a-z]{2}$/.test(g.lang) ? g.lang : null, g.sample.slice(0, 300), g.ids.length, g.ids.slice(0, 20)]); created++;
    }
    return { created, updated };
  });
}

export interface ClassMetrics { cls: string; events: number; replied: number; held: number; hidden: number; escalated: number; left: number; clicks: number; orders: number }
export async function classMetrics(pool: Pool, scope: { tenantId: string; brandId: string }, o: { sinceDays?: number; now?: () => Date } = {}): Promise<{ perClass: ClassMetrics[]; totals: { events: number; sent: number; clicks: number; orders: number; unknownRemote: number } }> {
  const now = (o.now ?? (() => new Date()))();
  return withScope(pool, scope, async c => {
    const r = (await c.query(`SELECT e.primary_class AS cls, count(*)::int events,
        count(*) FILTER (WHERE d.action IN ('reply','private_reply') AND d.state='SENT')::int replied, count(*) FILTER (WHERE d.state='HELD')::int held, count(*) FILTER (WHERE d.action='hide' AND d.state='SENT')::int hidden,
        count(*) FILTER (WHERE d.action='escalate' OR EXISTS (SELECT 1 FROM oge.community_escalations x WHERE x.event_id=e.id))::int escalated, count(*) FILTER (WHERE d.action='leave')::int "left",
        coalesce(sum((SELECT count(*) FROM oge.conversion_signals s WHERE s.link_id=d.link_id AND s.kind='click')),0)::int clicks, coalesce(sum((SELECT count(*) FROM oge.conversion_signals s WHERE s.link_id=d.link_id AND s.kind='order')),0)::int orders
      FROM oge.community_events e LEFT JOIN oge.community_decisions d ON d.event_id=e.id AND d.brand_id=e.brand_id WHERE e.brand_id=$1 AND e.primary_class IS NOT NULL AND e.received_at > $2::timestamptz - ($3 || ' days')::interval GROUP BY e.primary_class`, [scope.brandId, now, String(o.sinceDays ?? 30)])).rows as ClassMetrics[];
    const by = new Map(r.map(x => [x.cls, x]));
    const perClass = CLASSES.map(k => by.get(k) ?? { cls: k, events: 0, replied: 0, held: 0, hidden: 0, escalated: 0, left: 0, clicks: 0, orders: 0 });
    const unknown = (await c.query(`SELECT count(*)::int n FROM oge.community_decisions WHERE brand_id=$1 AND state='UNKNOWN_REMOTE'`, [scope.brandId])).rows[0].n;
    return { perClass, totals: { events: perClass.reduce((a, x) => a + x.events, 0), sent: perClass.reduce((a, x) => a + x.replied + x.hidden, 0), clicks: perClass.reduce((a, x) => a + x.clicks, 0), orders: perClass.reduce((a, x) => a + x.orders, 0), unknownRemote: unknown } };
  });
}

/**
 * Comment→DM funnel metrics per post (research 2026-12-02 §8.2): keyword comments, near-misses (matcher tuning), DM coverage (sent ÷ eligible
 * keyword/purchase-intent comments), expired (missed the 7-day window), pending, DM reply rate (people who answered ÷ first DMs, messaging
 * only), clicks and orders on DM links, opt-outs. Non-follower reach (the demotion test) needs IG insights and is NOT here.
 */
export interface DmPostMetrics { postRef: string; platform: string; keywordComments: number; nearMisses: number; dmEligible: number; dmSent: number; dmExpired: number; dmPending: number; coverage: number | null;
  dmThreads: number; dmReplied: number; replyRate: number | null; clicks: number; orders: number; optOuts: number }
export async function dmFunnelMetrics(pool: Pool, scope: { tenantId: string; brandId: string }, o: { sinceDays?: number; now?: () => Date } = {}): Promise<DmPostMetrics[]> {
  const now = (o.now ?? (() => new Date()))();
  return withScope(pool, scope, async c => {
    const rows = (await c.query(`SELECT e.post_ref, e.platform,
        count(*) FILTER (WHERE e.signals ? 'linkKeyword')::int AS keyword_comments,
        count(*) FILTER (WHERE e.signals ? 'keywordNearMiss')::int AS near_misses,
        count(*) FILTER (WHERE 'purchase_intent' = ANY(e.labels))::int AS dm_eligible,
        count(*) FILTER (WHERE d.action='private_reply' AND d.state='SENT')::int AS dm_sent,
        count(*) FILTER (WHERE d.reason='private_reply_window_expired')::int AS dm_expired,
        count(*) FILTER (WHERE 'purchase_intent' = ANY(e.labels) AND d.state IN ('PLANNED','QUEUED','UNKNOWN_REMOTE'))::int AS dm_pending,
        coalesce(sum((SELECT count(*) FROM oge.conversion_signals s WHERE s.link_id=d.link_id AND s.kind='click') + (SELECT count(*) FROM oge.conversion_signals s JOIN oge.conversion_links l ON l.id=s.link_id WHERE l.event_id=e.id AND l.method='messaging' AND s.kind='click')),0)::int AS clicks,
        coalesce(sum((SELECT count(*) FROM oge.conversion_signals s WHERE s.link_id=d.link_id AND s.kind='order') + (SELECT count(*) FROM oge.conversion_signals s JOIN oge.conversion_links l ON l.id=s.link_id WHERE l.event_id=e.id AND l.method='messaging' AND s.kind='order')),0)::int AS orders
      FROM oge.community_events e LEFT JOIN oge.community_decisions d ON d.event_id=e.id AND d.brand_id=e.brand_id
      WHERE e.brand_id=$1 AND e.post_ref IS NOT NULL AND NOT e.is_own AND e.received_at > $2::timestamptz - ($3 || ' days')::interval GROUP BY e.post_ref, e.platform ORDER BY e.post_ref`, [scope.brandId, now, String(o.sinceDays ?? 30)])).rows;
    const th = (await c.query(`SELECT t.post_ref, count(*)::int AS threads, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM oge.community_dm_messages m WHERE m.thread_id=t.id AND m.direction='in'))::int AS replied,
        count(*) FILTER (WHERE t.step='OPTED_OUT')::int AS opt_outs FROM oge.community_dm_threads t WHERE t.brand_id=$1 AND t.created_at > $2::timestamptz - ($3 || ' days')::interval GROUP BY t.post_ref`, [scope.brandId, now, String(o.sinceDays ?? 30)])).rows;
    const tb = new Map(th.map(r => [r.post_ref as string, r]));
    return rows.map(r => { const t = tb.get(r.post_ref); const threads = t?.threads ?? 0, replied = t?.replied ?? 0;
      return { postRef: r.post_ref, platform: r.platform, keywordComments: r.keyword_comments, nearMisses: r.near_misses, dmEligible: r.dm_eligible, dmSent: r.dm_sent, dmExpired: r.dm_expired, dmPending: r.dm_pending,
        coverage: r.dm_eligible ? r.dm_sent / r.dm_eligible : null, dmThreads: threads, dmReplied: replied, replyRate: threads ? replied / threads : null, clicks: r.clicks, orders: r.orders, optOuts: t?.opt_outs ?? 0 }; });
  });
}
