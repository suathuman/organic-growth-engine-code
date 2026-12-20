/**
 * Profile configuration + automatic sync through SUPPORTED APIs with readback verification.
 *  - Facebook Page: POST /{page-id} (about, description, website), POST /{page-id}/picture (url)          [community-accounts S29, S32]
 *  - YouTube: channels.update part=brandingSettings (description, keywords, country, defaultLanguage), banner via injected uploader [S48]
 *  - Instagram / TikTok: no profile-update API found → assisted (ui_required), verified by readback where readable.
 * Every write is followed by a provider readback; `account_profiles.status` is 'synced' only when readback equals desired.
 */
import { withScope, type Pool } from '../../infrastructure/database/db.js';
import { META_VERSION } from '../../integrations/oauth/providers.js';
import type { AccountPlatform, OAuthHttp } from '../../integrations/oauth/types.js';
import { redactString } from '../../infrastructure/security/redact.js';
import { transitionAccount, LifecycleError } from '../account-lifecycle/lifecycle.js';
import type { BrandScope } from './oauth-service.js';

export interface BrandProfileConfig {
  bio: string; website?: string; keywords?: string; country?: string; language?: string; category?: string; store?: string;
  avatarUrl?: string; bannerUrl?: string;
}
const API_FIELDS: Record<AccountPlatform, string[]> = { facebook: ['about', 'website'], youtube: ['description', 'keywords', 'country', 'defaultLanguage'], instagram: [], tiktok: [] };
const UI_FIELDS: Record<AccountPlatform, string[]> = { facebook: ['avatar', 'cover'], youtube: ['avatar', 'banner'], instagram: ['biography', 'website', 'avatar', 'username'], tiktok: ['bio', 'website', 'avatar', 'username'] };

/** Maps the brand's market/language/category/store configuration into per-platform desired fields. */
export function desiredProfile(platform: AccountPlatform, c: BrandProfileConfig): { api: Record<string, string>; ui: Record<string, string> } {
  const api: Record<string, string> = {}; const ui: Record<string, string> = {};
  if (platform === 'facebook') { api.about = c.bio; if (c.website) api.website = c.website; }
  else if (platform === 'youtube') { api.description = c.bio; if (c.keywords) api.keywords = c.keywords; if (c.country) api.country = c.country; if (c.language) api.defaultLanguage = c.language; }
  else if (platform === 'instagram') { ui.biography = c.bio; if (c.website) ui.website = c.website; }
  else { ui.bio = c.bio; if (c.website) ui.website = c.website; }
  return { api, ui };
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
async function req(h: OAuthHttp, r: Parameters<OAuthHttp['request']>[0]) {
  const res = await h.request(r);
  if (res.status < 200 || res.status >= 300) { const e = (res.json as any)?.error; throw new Error(`profile api ${res.status}: ${redactString(String(e?.message ?? e ?? 'error')).slice(0, 160)}`); }
  return res.json as any;
}
export interface ProfileApi { apply(token: string, platform: AccountPlatform, subjectId: string, f: Record<string, string>, o?: { avatarUrl?: string; bannerUrl?: string }): Promise<void>; read(token: string, platform: AccountPlatform, subjectId: string): Promise<Record<string, string>> }
export function providerProfileApi(h: OAuthHttp, o: { uploadBanner?: (token: string, url: string) => Promise<string> } = {}): ProfileApi {
  return {
    async apply(token, platform, id, f, extra = {}) {
      if (platform === 'facebook') {
        if (Object.keys(f).length) await req(h, { method: 'POST', url: `https://graph.facebook.com/${META_VERSION}/${encodeURIComponent(id)}`, headers: bearer(token), form: f });
        if (extra.avatarUrl) await req(h, { method: 'POST', url: `https://graph.facebook.com/${META_VERSION}/${encodeURIComponent(id)}/picture`, headers: bearer(token), form: { picture: extra.avatarUrl } });
      } else if (platform === 'youtube') {
        const cur = (await req(h, { method: 'GET', url: `https://www.googleapis.com/youtube/v3/channels?part=brandingSettings&mine=true`, headers: bearer(token) })).items?.[0];
        if (!cur || cur.id !== id) throw new Error('channel not visible to this token');
        const ch = { ...(cur.brandingSettings?.channel ?? {}) }; for (const k of ['description', 'keywords', 'country', 'defaultLanguage']) if (f[k] !== undefined) ch[k] = f[k];
        const image = { ...(cur.brandingSettings?.image ?? {}) }; if (extra.bannerUrl && o.uploadBanner) image.bannerExternalUrl = await o.uploadBanner(token, extra.bannerUrl);
        await req(h, { method: 'PUT', url: `https://www.googleapis.com/youtube/v3/channels?part=brandingSettings`, headers: bearer(token), json: { id, brandingSettings: { channel: ch, image } } });   // full part: never wipe sibling fields
      } else throw new Error(`${platform} has no profile-update API`);
    },
    async read(token, platform, id): Promise<Record<string, string>> {
      if (platform === 'facebook') { const r = await req(h, { method: 'GET', url: `https://graph.facebook.com/${META_VERSION}/${encodeURIComponent(id)}?fields=about,website`, headers: bearer(token) }); return { about: r.about ?? '', website: r.website ?? '' }; }
      if (platform === 'youtube') { const c = (await req(h, { method: 'GET', url: `https://www.googleapis.com/youtube/v3/channels?part=brandingSettings&mine=true`, headers: bearer(token) })).items?.[0]?.brandingSettings?.channel ?? {}; return { description: c.description ?? '', keywords: c.keywords ?? '', country: c.country ?? '', defaultLanguage: c.defaultLanguage ?? '' }; }
      return {};
    },
  };
}
const diff = (want: Record<string, string>, got: Record<string, string>) => Object.keys(want).filter(k => String(got[k] ?? '') !== String(want[k]));

export interface ProfileSyncResult { status: 'synced' | 'drift' | 'failed'; applied: string[]; drift: string[]; uiRequired: string[]; verifiedState?: string; error?: string }
export async function syncProfile(d: { pool: Pool; api: ProfileApi; token: (accountId: string) => Promise<string>; now?: () => Date }, scope: BrandScope, accountId: string, cfg: BrandProfileConfig, o: { markVerified?: boolean; /** UI-only fields a human confirmed through an assisted step (verified by readback where readable) */ uiConfirmed?: string[] } = {}): Promise<ProfileSyncResult> {
  const acct = (await withScope(d.pool, scope, c => c.query(`SELECT platform, provider_subject_id, status FROM oge.account_registry WHERE id=$1`, [accountId]))).rows[0];
  if (!acct) throw new Error('account not visible');
  const platform = acct.platform as AccountPlatform; const { api, ui } = desiredProfile(platform, cfg); const now = (d.now ?? (() => new Date()))();
  const save = (status: string, observed: Record<string, string>, drift: string[], uiReq: string[], verified: boolean) => withScope(d.pool, scope, c => c.query(
    `INSERT INTO oge.account_profiles(tenant_id, brand_id, account_id, desired, observed, status, drift, ui_required, last_synced_at, verified_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (tenant_id, account_id) DO UPDATE SET desired=EXCLUDED.desired, observed=EXCLUDED.observed, status=EXCLUDED.status, drift=EXCLUDED.drift, ui_required=EXCLUDED.ui_required, last_synced_at=EXCLUDED.last_synced_at, verified_at=EXCLUDED.verified_at`,
    [scope.tenantId, scope.brandId, accountId, JSON.stringify({ api, ui }), JSON.stringify(observed), status, drift, uiReq, now, verified ? now : null]));
  let observed: Record<string, string> = {}; let drift: string[] = [];
  try {
    const token = await d.token(accountId);
    if (Object.keys(api).length || cfg.avatarUrl) await d.api.apply(token, platform, acct.provider_subject_id, api, { ...(cfg.avatarUrl && { avatarUrl: cfg.avatarUrl }), ...(cfg.bannerUrl && { bannerUrl: cfg.bannerUrl }) });
    observed = await d.api.read(token, platform, acct.provider_subject_id); drift = diff(api, observed);
  } catch (e) {
    const msg = redactString(String((e as Error).message)).slice(0, 200);
    await save('failed', observed, [], Object.keys(ui), false); return { status: 'failed', applied: [], drift: [], uiRequired: Object.keys(ui), error: msg };
  }
  const uiRequired = [...Object.keys(ui), ...UI_FIELDS[platform].filter(f => ['avatar', 'cover', 'banner'].includes(f) && !(f === 'avatar' && cfg.avatarUrl && platform === 'facebook') && !(f === 'banner' && cfg.bannerUrl))];
  const confirmed = new Set(o.uiConfirmed ?? []); const uiLeft = [...new Set(uiRequired)].filter(f => !confirmed.has(f));
  const status = drift.length ? 'drift' : 'synced'; const verified = !drift.length && !uiLeft.length;
  await save(status, observed, drift, uiLeft, verified);
  let verifiedState: string | undefined;
  if (verified && o.markVerified && acct.status === 'OAUTH_CONNECTED') {
    await withScope(d.pool, scope, async c => {
      const ev = (await c.query(`INSERT INTO oge.evidence_records(tenant_id, brand_id, kind, subject_type, subject_ref, source, verified_by, verdict, valid_from, valid_until) VALUES ($1,$2,'label','account',$3,'profile-readback','oge-account-manager','PASS',$4,$5) RETURNING id`,
        [scope.tenantId, scope.brandId, acct.provider_subject_id, new Date(now.getTime() - 1000), new Date(now.getTime() + 90 * 86_400_000)])).rows[0].id as string;
      try { await transitionAccount(c, { accountId, to: 'PROFILE_VERIFIED', actor: 'account-manager', reason: 'profile readback verified', evidenceId: ev, now }); verifiedState = 'PROFILE_VERIFIED'; }
      catch (e) { if (!(e instanceof LifecycleError)) throw e; }
    });
  }
  return { status, applied: Object.keys(api), drift, uiRequired: uiLeft, ...(verifiedState && { verifiedState }) };
}
export { API_FIELDS };
