/**
 * Worker process entry (`tsx apps/worker/runner.ts <tenantId>` delegates here). Registers ALL handlers + schedules through buildRuntime(),
 * writes the health file, and shuts down gracefully: SIGTERM/SIGINT → stop claiming → drain in-flight jobs (hard cap `OGE_DRAIN_MS`, default 55 s,
 * below launchd's ExitTimeOut) → exit 0. A crash leaves leases to expire; the next process recovers them (no duplicate effects: outbox + fencing).
 *  `--health <tenantId>`: print the health report and exit 0/1 (for supervisors).
 */
import path from 'node:path';
import { createPool, withScope } from '../../../infrastructure/database/db.js';
import { addSecret, readSecret } from '../../../infrastructure/security/keychain.js';
import { AnthropicGateway } from '../../../engines/creative-intelligence/llm-gateway.js';
import { InstagramReelsAdapter } from '../../../integrations/instagram/reels.js';
import { InstagramLoginReelsAdapter } from '../../../integrations/instagram/reels-iglogin.js';
import { fetchIgLoginTransport } from '../../../integrations/instagram/graph-iglogin.js';
import { hostedMediaFetcher } from '../../../integrations/instagram/hosted-media.js';
import { FacebookReelsAdapter } from '../../../integrations/meta/facebook-reels.js';
import { YouTubeUploadAdapter } from '../../../integrations/youtube/upload.js';
import { fetchGraphTransport } from '../../../integrations/meta/graph.js';
import { fetchTransport as ytTransport } from '../../../integrations/youtube/http.js';
import { instagramInsightReader } from '../../../engines/analytics/instagram-insights.js';
import { youtubeInsightReader } from '../../../engines/analytics/youtube-insights.js';
import { tiktokInsightReader } from '../../../engines/analytics/tiktok-insights.js';
import { keychainStore, type AdapterFactories } from '../publish-routing.js';
import { buildRuntime, newRunner } from './registry.js';
import { readHealth } from './health.js';
import { productionOAuthDeps } from '../../api/oauth-prod.js';
import { fetchOAuthTransport } from '../../../integrations/oauth/http.js';
import { PROVIDERS } from '../../../integrations/oauth/providers.js';
import type { OAuthDeps } from '../../../engines/account-manager/oauth-service.js';
import { providerProfileApi } from '../../../engines/account-manager/profile.js';
import { accountOnboardingDeps } from '../../../engines/account-manager/onboarding-deps.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { TikTokBusinessPublishAdapter, TTB_PUBLISH_HOSTS } from '../../../integrations/tiktok/business-publish.js';
import { fetchTransport as fetchTikTokTransport } from '../../../integrations/tiktok/http.js';
import { tiktokCommunityAdapter } from '../../../integrations/tiktok/community-business.js';
import { checkDestinationUrl, httpDestinationCheck, ROUTER_HEALTH_TTL_MS, type FetchLike } from '../../../engines/conversion/destination-health.js';
import { PROJECT_DIR } from '../../../infrastructure/database/config.js';
import { GuardianClient } from '../../../guardian/signer/socket.js';
import { graphCommunityAdapter } from '../../../integrations/meta/community-graph.js';
import { youtubeCommunityAdapter } from '../../../integrations/youtube/community-comments.js';
import { QuotaTracker } from '../../../integrations/youtube/quota.js';
import { IG_GRAPH_VERSION } from '../../../integrations/instagram/reels.js';

export function defaultAdapterFactories(): { factories: AdapterFactories; notConfigured: string[] } {
  const f: AdapterFactories = {}; const nc: string[] = [];
  f['meta/instagram'] = ({ tokenFor }) => new InstagramReelsAdapter(fetchGraphTransport(), { tokenFor });
  f['meta/facebook'] = ({ tokenFor }) => new FacebookReelsAdapter(fetchGraphTransport(), { tokenFor });
  // YouTube: made-for-kids and category are LEGAL / editorial declarations the operator must make (no default) → env, else not registered (fail closed)
  const kids = process.env.OGE_YT_MADE_FOR_KIDS, cat = process.env.OGE_YT_CATEGORY_ID;
  if ((kids === 'true' || kids === 'false') && cat) f['google/youtube'] = ({ tokenFor }) => new YouTubeUploadAdapter(ytTransport(), { tokenFor, madeForKids: kids === 'true', categoryId: cat });
  else nc.push('google/youtube (set OGE_YT_MADE_FOR_KIDS and OGE_YT_CATEGORY_ID)');
  nc.push('tiktok/tiktok (preflight denies unaudited Direct Post; not registered)');
  // G4: TikTok API for Business video publish — DEFAULT OFF. Needs (a) the explicit opt-in (field names are UNVERIFIED), (b) a media base URL on a VERIFIED URL property
  // (the API pulls the video from a URL), and (c) per account an attested eligibility evidence record on its capability (preflight: tiktok_business_not_eligible otherwise).
  const ttMedia = process.env.OGE_TIKTOK_BUSINESS_MEDIA_BASE; let ttHost = ''; try { ttHost = ttMedia ? new URL(ttMedia).hostname : ''; } catch { ttHost = ''; }
  if (process.env.OGE_TIKTOK_BUSINESS_PUBLISH === '1' && ttMedia?.startsWith('https://') && ttHost) {
    f['tiktok_business/tiktok'] = ({ tokenFor }) => new TikTokBusinessPublishAdapter({ http: fetchTikTokTransport(TTB_PUBLISH_HOSTS), tokenFor, verifiedHosts: [ttHost], unverifiedBusinessApi: true, mediaUrlFor: async (_m, sha) => `${ttMedia.replace(/\/+$/, '')}/${sha}.mp4` });
  } else nc.push('tiktok_business/tiktok (default OFF: set OGE_TIKTOK_BUSINESS_PUBLISH=1 + OGE_TIKTOK_BUSINESS_MEDIA_BASE=https://<verified domain>/…; field names UNVERIFIED; needs Accounts API access + attested eligibility evidence)');
  // Instagram API with Instagram Login (graph.instagram.com, NO Facebook Page) — DEFAULT OFF, separate route 'instagram_login/instagram'. Needs the explicit opt-in
  // (contract points are UNVERIFIED: docs/research/provider-contracts-iglogin-2026-12-02.md) and an operator-hosted, content-addressed media base (Meta fetches video_url;
  // the adapter proves the hosted file hashes to the manifest asset before creating a container). Per account the capability row must carry provider 'instagram_login'.
  const igMedia = process.env.OGE_IGLOGIN_MEDIA_BASE; let igHost = ''; try { igHost = igMedia ? new URL(igMedia).hostname : ''; } catch { igHost = ''; }
  if (process.env.OGE_IGLOGIN_PUBLISH === '1' && igMedia?.startsWith('https://') && igHost) {
    f['instagram_login/instagram'] = ({ tokenFor }) => new InstagramLoginReelsAdapter(fetchIgLoginTransport(), { unverifiedInstagramLogin: true, tokenFor, verifiedHosts: [igHost], fetchMedia: hostedMediaFetcher(igHost),
      mediaUrlFor: async (_m, sha) => `${igMedia.replace(/\/+$/, '')}/${sha}.mp4`, captionResolutionUnverified: process.env.OGE_IGLOGIN_CAPTION_RESOLVE === '1' });
  } else nc.push('instagram_login/instagram (default OFF: set OGE_IGLOGIN_PUBLISH=1 + OGE_IGLOGIN_MEDIA_BASE=https://<media host>/…; contract points UNVERIFIED; capability provider must be instagram_login)');
  return { factories: f, notConfigured: nc };
}

export async function main(tenantId: string): Promise<void> {
  if (process.argv[2] === '--health') { const r = readHealth(path.join(process.env.OGE_RUN_DIR ?? '.', `worker-${process.argv[3]}.json`)); process.stdout.write(JSON.stringify(r) + '\n'); process.exit(r.ok ? 0 : 1); }
  const pool = createPool('oge_app', process.env.OGE_DB ?? 'oge_dev', 8);
  const budgetLeaf = (provider: string) => async (brandId: string) => ((await withScope(pool, { tenantId, brandId }, c => c.query(
    `SELECT b.id FROM oge.budget_accounts b JOIN oge.budget_accounts p ON p.id=b.parent_id WHERE b.scope_kind='brand' AND b.scope_ref=$1 AND p.scope_kind='provider' AND p.scope_ref=$2 AND b.period_end > now() ORDER BY b.period_end DESC LIMIT 1`, [brandId, provider]))).rows[0]?.id ?? null);
  const { factories, notConfigured } = defaultAdapterFactories();
  // ---- account manager (OAuth) wiring. Secrets by Keychain ref only: oauth/state-key, oauth/<provider>/client-id|client-secret. The callback listener belongs to the API process.
  const db = process.env.OGE_DB ?? 'oge_dev';
  // H-NEW-1: the worker never holds the operator role. Same builder as the API/callback process → same state-key decoding (the worker
  // used to read the key as utf8 while the callback read base64: every real authorization would have failed `invalid_state`).
  const oauth: OAuthDeps = { ...productionOAuthDeps(pool, db), providers: PROVIDERS };
  const profileApi = providerProfileApi(fetchOAuthTransport());
  const onboarding = () => accountOnboardingDeps(oauth, { profileApi, assets: async () => { throw new Error('brand profile assets are not configured (operator must supply avatar/cover)'); } });
  oauth.onboarding = onboarding;
  // Guardian signer (ADR-022): a SEPARATE daemon (scripts/guardian-signerd.ts) holds the key + oge_guardian role; the worker only talks to its Unix socket.
  // Socket absent → fail closed: no ownership attestation (accounts stay OWNERSHIP_READBACK) and no auto brief approvals. Never in-process signing.
  const socket = process.env.OGE_GUARDIAN_SOCKET ?? path.join(PROJECT_DIR, 'daten/run/guardian.sock');
  const guardian = fs.existsSync(socket) && fs.statSync(socket).isSocket() ? new GuardianClient(socket) : null;
  if (guardian) oauth.guardian = guardian; else notConfigured.push(`guardian signer socket (${socket}) absent → accounts stay OWNERSHIP_READBACK, no auto brief approvals`);
  // Community: per-account adapters (token read through the account row, never cached). TikTok: Business comment API under the SAME explicit opt-in as
  // Business publishing (OGE_TIKTOK_BUSINESS_COMMUNITY=1; field names UNVERIFIED), otherwise OFF.
  const tokenByRef = async (ref: string) => { const r = (await withScope(pool, { tenantId }, c => c.query(`SELECT token_ref FROM oge.account_registry WHERE provider_subject_id=$1 AND token_ref IS NOT NULL LIMIT 1`, [ref]))).rows[0]; if (!r) throw new Error('no credential for account'); return readSecret(r.token_ref); };
  const pepper = (): string => { const ref = 'keychain:oge/community/pepper'; try { return readSecret(ref); } catch { addSecret('community/pepper', crypto.randomBytes(32).toString('base64url')); return readSecret(ref); } };   // generate-once, never overwritten
  const ttCommunity = process.env.OGE_TIKTOK_BUSINESS_COMMUNITY === '1'; if (!ttCommunity) notConfigured.push('tiktok community (default OFF: set OGE_TIKTOK_BUSINESS_COMMUNITY=1; Business comment API field names UNVERIFIED; needs Accounts API access)');
  const yq = new QuotaTracker(); const ytHttp = ytTransport(); const gHttp = fetchGraphTransport();
  const community = { adapterFor: (a: { platform: string; accountRef: string }) => a.platform === 'instagram' || a.platform === 'facebook' ? graphCommunityAdapter({ http: gHttp, version: IG_GRAPH_VERSION, platform: a.platform, tokenFor: tokenByRef }) : a.platform === 'youtube' ? youtubeCommunityAdapter({ http: ytHttp, quota: yq, tokenFor: tokenByRef })
    : a.platform === 'tiktok' && ttCommunity ? tiktokCommunityAdapter({ http: fetchTikTokTransport(TTB_PUBLISH_HOSTS), tokenFor: tokenByRef, unverifiedBusinessApi: true }) : null,
    pepper, llm: AnthropicGateway.fromKeychain(), llmBudgetLeaf: budgetLeaf('anthropic'),   // every community LLM call metered (shared monthly cap on the provider account)
    // PLR-05: real destination checks — before a link is issued (router hook, stale/unknown state) and every 30 min (destination_health sweep)
    routeOpts: { healthCheck: httpDestinationCheck(), healthTtlMs: ROUTER_HEALTH_TTL_MS }, destinationCheck: (url: string) => checkDestinationUrl(globalThis.fetch as unknown as FetchLike, url) };
  let apifyToken: string | null = null; try { apifyToken = readSecret('keychain:oge/apify/token').trim(); } catch { apifyToken = null; } if (apifyToken !== null && apifyToken.length < 20) apifyToken = null;
  const research = apifyToken ? await (async () => { const { ApifyClient, createTransport } = await import('../../../integrations/apify/client.js'); const tok = apifyToken!; return { clientFor: () => new ApifyClient({ http: createTransport({ token: tok }) }) }; })() : undefined;
  const rt = await buildRuntime(pool, {
    tenantId, adapterFactories: factories, signingKey: () => Buffer.alloc(32),   // preflight no longer uses an HMAC key (ADR-022): approvals are verified against the Guardian's registered public key
    ...(guardian && { guardian }), ...(process.env.OGE_CAS_ROOT && { casRoot: process.env.OGE_CAS_ROOT }),
    insightReaders: { instagram: instagramInsightReader(fetchGraphTransport()), youtube: youtubeInsightReader(ytTransport()), tiktok: tiktokInsightReader(ytTransport(['open.tiktokapis.com'])) },
    cycle: { llm: () => AnthropicGateway.fromKeychain(), llmBudgetLeaf: budgetLeaf('anthropic'), onboardingDeps: onboarding }, optionalDeps: { 'account-handlers': { oauth, profileApi }, 'community-handlers': community }, genLeaf: async b => (await budgetLeaf('higgsfield')(b)) ?? (await budgetLeaf('fakegen')(b)),
    ...(research && { research }), healthFile: path.join(process.env.OGE_RUN_DIR ?? '.', `worker-${tenantId}.json`),
    runner: { ...(process.env.OGE_MAX_CYCLES && { maxCycles: Number(process.env.OGE_MAX_CYCLES) }), pollMs: Number(process.env.OGE_POLL_MS ?? 1000) },
  });
  const nc = ['disclosure verifier (needs pilot-recorded label patterns + a logged-out render profile; until a route is VALIDATED every synthetic Facebook reel goes to operator review — engines/publishing-engine/quarantine.ts)', ...notConfigured, ...rt.info.notConfigured, ...(Object.keys(rt.handlers).includes('production_tick') ? ['generation provider adapter (Higgsfield needs operator-configured hosts; jobs wait until one is injected)'] : [])];
  process.stderr.write(`[worker] tenant ${tenantId}: ${Object.keys(rt.handlers).length} handlers, ${rt.schedules.length} schedules; not configured: ${nc.join(' | ') || '-'}; optional modules loaded=${rt.info.optionalLoaded.join(',') || '-'} absent=${rt.info.optionalAbsent.join(',') || '-'}\n`);
  const r = newRunner(pool, rt); const drainMs = Number(process.env.OGE_DRAIN_MS ?? 55_000);
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.once(s, () => { process.stderr.write(`[worker] ${s}: draining (max ${drainMs} ms)\n`); r.stop(); setTimeout(() => { process.stderr.write('[worker] drain timeout: leases left for recovery\n'); process.exit(0); }, drainMs).unref(); });
  process.on('unhandledRejection', e => process.stderr.write(`[worker] unhandledRejection: ${String((e as Error)?.message ?? e).slice(0, 300)}\n`));
  await r.run(); await pool.end();
}
