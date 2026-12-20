/**
 * Facebook Page creation via Graph API — ELIGIBILITY-GATED. `POST /{user-id}/accounts` works only for test users or apps allowlisted by
 * a Facebook representative (provider-contracts §6, community-accounts S20). Default route is ASSISTED. The API route is taken only if a
 * non-expired `account_route_capabilities` row says allowlisted=true (recorded by the operator, with evidence). Creation is recorded in
 * `account_creation_attempts` BEFORE the call; an ambiguous outcome becomes 'unknown' and is never retried blindly (UNKNOWN_REMOTE rule).
 */
import { withScope } from '../../infrastructure/database/db.js';
import { META_VERSION } from '../../integrations/oauth/providers.js';
import { redactString } from '../../infrastructure/security/redact.js';
import type { OAuthHttp } from '../../integrations/oauth/types.js';
import type { BrandScope } from './oauth-service.js';

export type PageCreateResult =
  | { route: 'assisted'; reason: string; instruction: string }
  | { route: 'api'; status: 'created'; pageId: string }
  | { route: 'api'; status: 'unknown' | 'failed'; reason: string };

export async function createFacebookPage(d: { pool: import('../../infrastructure/database/db.js').Pool; http: OAuthHttp; now?: () => Date }, scope: BrandScope, i: { name: string; category: string; about?: string; userId: string; userToken: () => Promise<string> }): Promise<PageCreateResult> {
  const now = (d.now ?? (() => new Date()))();
  const assisted = (reason: string): PageCreateResult => ({ route: 'assisted', reason, instruction: `In Meta Business Suite, inside the brand Business Portfolio, create the Facebook Page "${i.name}" (category: ${i.category}) using the dedicated OGE browser profile; then run OAuth consent so OGE can discover and verify it.` });
  const cap = (await withScope(d.pool, scope, c => c.query(`SELECT allowlisted, valid_until FROM oge.account_route_capabilities WHERE platform='facebook' AND route='facebook_page_create' ORDER BY created_at DESC, id LIMIT 1`))).rows[0];
  if (!cap) return assisted('no capability record: Page creation by API is only available to allowlisted apps / test users');
  if (!cap.allowlisted) return assisted('capability record says the app is NOT allowlisted');
  if (new Date(cap.valid_until) <= now) return assisted('capability record expired');
  const attempt = await withScope(d.pool, scope, async c => {
    try { return (await c.query(`INSERT INTO oge.account_creation_attempts(tenant_id, brand_id, platform, route) VALUES ($1,$2,'facebook','facebook_page_create') RETURNING id`, [scope.tenantId, scope.brandId])).rows[0].id as string; }
    catch (e) { if ((e as { code?: string }).code === '23505') return null; throw e; }
  });
  if (!attempt) return assisted('a creation attempt already exists for this brand (created/unknown): check discovery before creating again');
  const set = (status: string, detail: string, subject?: string) => withScope(d.pool, scope, c => c.query(`UPDATE oge.account_creation_attempts SET status=$2, detail=$3, subject_id=COALESCE($4, subject_id) WHERE id=$1`, [attempt, status, detail.slice(0, 300), subject ?? null]));
  try {
    const token = await i.userToken();
    const res = await d.http.request({ method: 'POST', url: `https://graph.facebook.com/${META_VERSION}/${encodeURIComponent(i.userId)}/accounts`, headers: { authorization: `Bearer ${token}` },
      form: { name: i.name, category_enum: i.category, ...(i.about && { about: i.about }) } });          // params per community-accounts S20
    const id = (res.json as { id?: unknown } | null)?.id;
    if (res.status >= 200 && res.status < 300 && typeof id === 'string') { await set('created', 'created', id); return { route: 'api', status: 'created', pageId: id }; }
    if (res.status >= 400 && res.status < 500) { await set('failed', `http ${res.status}`); return { route: 'api', status: 'failed', reason: redactString(String((res.json as any)?.error?.message ?? res.status)).slice(0, 160) }; }
    await set('unknown', `http ${res.status}`); return { route: 'api', status: 'unknown', reason: 'ambiguous provider answer: check /me/accounts discovery before any retry' };
  } catch (e) { await set('unknown', 'transport error'); return { route: 'api', status: 'unknown', reason: `transport error (${(e as Error).name}): check discovery before any retry` }; }
}
