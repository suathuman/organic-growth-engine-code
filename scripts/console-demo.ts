/**
 * Komuta Duvarı DEMO (ADR-023). Seeds a FRESH synthetic tenant in the TEST database (oge_test — never oge_dev), 5 brands ×
 * 4 accounts in varied, realistic states, then serves the API on 127.0.0.1 with the DEMO banner on.
 * The console token (console:read + system:stop, 8 h, this synthetic tenant only) is written ONLY to a 0600 file under
 * daten/tmp as the console URL with a #token= fragment (fragments are never sent to a server or logged). The path is printed,
 * never the token.
 * Usage: pnpm tsx scripts/console-demo.ts [port=55490]
 */
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, createTenant, withScope, type Pool } from '../infrastructure/database/db.js';
import { buildServer, mintToken } from '../apps/api/server.js';
import { createAccount, reserve, settle } from '../guardian/budgets/ledger.js';
import { requestStop } from '../guardian/emergency-stop/stop.js';
import { factEvidence } from '../tests/helpers/signers.js';

const DB = 'oge_test';
const port = Number(process.argv[2] ?? 55490);
const pool: Pool = createPool('oge_app', DB, 6);
const slug = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '');
const hex = () => crypto.randomBytes(32).toString('hex');
const now = Date.now();
const at = (h: number) => new Date(now + h * 3600e3);

const BRANDS = [
  { name: 'Voltcoat', tz: 'America/New_York', ccy: 'USD', market: 'US' },
  { name: 'Halden', tz: 'Europe/London', ccy: 'GBP', market: 'GB' },
  { name: 'Küchenwerk', tz: 'Europe/Berlin', ccy: 'EUR', market: 'DE' },
  { name: 'Trailtail', tz: 'America/Toronto', ccy: 'CAD', market: 'CA' },
  { name: 'Emberfold', tz: 'Australia/Sydney', ccy: 'AUD', market: 'AU' },
];
const PLATFORMS = ['instagram', 'tiktok', 'youtube', 'facebook'] as const;
const CAPTIONS = ['Yağmurda renk değiştiren ceket — gerçek test', 'Stüdyodan ilk kareler, yeni sezon', 'Sabah rutini: 3 parça, 5 kombin', '48 saat dağda, tek ceket', 'Kumaş yakın plan: neden su tutmuyor?',
  'Müşteri sorusu: beden nasıl seçilir?', 'Paketlemeden önce son kontrol', 'Gece çekimi: yansıtıcı detaylar', 'Haftanın en çok sorulan ürünü', 'Arka plan: üretim atölyesi', 'Yeni renk geldi', 'Kargo günü'];
const BIOS = ['Sokak için tasarlandı, hava için test edildi.\nAB içinde ücretsiz kargo', 'Gerçek ürün, gerçek test. Kurgu yok.', 'Küçük atölye, büyük detay.\nYeni sezon yayında', 'Her parça 30 gün iade garantili.'];
const subjectFor = (p: string) => p === 'youtube' ? `UC${randomUUID().replace(/-/g, '').slice(0, 22)}` : p === 'tiktok' ? `ttb_${Math.floor(Math.random() * 1e12)}` : `1784${Math.floor(Math.random() * 1e12)}`;

const boot = createPool('oge_operator', DB, 1);                                  // tenant creation is a bootstrap act (0035 M1)
const tenantId = await createTenant(boot, `demo-wall-${randomUUID().slice(0, 6)}`); await boot.end();
const T = { tenantId };
const root = await createAccount(pool, T, { parentId: null, scopeKind: 'overall', scopeRef: 'overall', currency: 'USD', limitMinor: 250_000, periodStart: at(-24 * 10), periodEnd: at(24 * 20) });
for (let i = 0; i < 9; i++) {
  const r = await reserve(pool, T, { leafAccountId: root, amountMinor: 4_000 + i * 900, currency: 'USD', idempotencyKey: hex() });
  if (r.reservationId) await settle(pool, T, r.reservationId, 3_500 + i * 700, `demo-usage-${i}`);
}

let k = 0;
for (const [bi, br] of BRANDS.entries()) {
  const brandId = randomUUID(); const B = { tenantId, brandId };
  await withScope(pool, T, c => c.query(`INSERT INTO oge.brands(id, tenant_id, slug, name, default_currency, timezone) VALUES ($1,$2,$3,$4,$5,$6)`, [brandId, tenantId, slug(br.name) + '-' + br.market.toLowerCase(), br.name, br.ccy, br.tz]));
  for (const [pi, platform] of PLATFORMS.entries()) {
    k++;
    const handle = `${slug(br.name)}.${['studio', 'daily', 'tv', 'shop'][pi]}`;
    const status = k === 7 ? 'SUSPENDED' : k === 12 ? 'RECONNECT' : k === 15 ? 'SETUP_IN_PROGRESS' : k === 19 ? 'READY_FOR_PILOT' : 'ACTIVE';
    const subject = subjectFor(platform);
    const id = await withScope(pool, B, async c => {
      const owned = ['ACTIVE', 'SUSPENDED', 'RECONNECT', 'READY_FOR_PILOT'].includes(status);
      const ev = owned ? await factEvidence(c, { tenantId, brandId, kind: 'owner', subjectRef: subject }) : null;
      return (await c.query(`INSERT INTO oge.account_registry(tenant_id, brand_id, platform, provider_subject_id, display_handle, status, challenge_open, legal_country, ownership_verified_at, ownership_evidence_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [tenantId, brandId, platform, subject, handle, status, k === 10, br.market, owned ? new Date() : null, ev])).rows[0].id as string;
    });
    const health = k % 9 === 4 ? 'degraded' : status === 'RECONNECT' ? 'lost' : 'healthy';
    if (k !== 15) await withScope(pool, B, c => c.query(`INSERT INTO oge.account_health(tenant_id, brand_id, account_id, state, problems, checked_at, token_expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [tenantId, brandId, id, health, JSON.stringify(health === 'healthy' ? [] : health === 'lost' ? ['connection reconnect_required'] : ['refresh token expires within horizon']), at(k === 3 ? -60 : -(k % 5) - 1), k === 5 ? at(30) : at(24 * 40)]));
    if (status === 'ACTIVE') {
      const pubs: [string, number][] = [['LOCAL_SCHEDULED', 2 + (k % 6)], ['RELEASED', 9 + k]];
      for (let j = 0; j < 9; j++) pubs.push(['PUBLIC_VERIFIED', -(5 + k + j * 19)]);
      if (k % 4 === 1) pubs.push(['IN_FLIGHT', 0]);
      if (k === 2 || k === 13) pubs.push(['UNKNOWN_REMOTE', -3]);
      if (k === 17) pubs.push(['QUARANTINED', -8]);
      if (k % 6 === 0) pubs.push(['QA_READY', 26]);
      let j = 0;
      for (const [state, hrs] of pubs) {
        const shared = state === 'PUBLIC_VERIFIED';
        const remote = shared ? `${platform}_${randomUUID().replace(/-/g, '').slice(0, 16)}` : null;
        const caption = CAPTIONS[(k * 3 + j++) % CAPTIONS.length]!;
        await withScope(pool, B, async c => {
          const canonical = JSON.stringify({ accountId: id, caption, demo: true, dueAtUtc: at(hrs).toISOString(), platform, schema: 'oge.publication.v1' });
          const m = (await c.query(`INSERT INTO oge.publication_manifests(tenant_id, brand_id, logical_effect_key, revision, canonical, digest) VALUES ($1,$2,$3,1,$4,$5) RETURNING id`,
            [tenantId, brandId, hex(), canonical, crypto.createHash('sha256').update(canonical).digest('hex')])).rows[0].id;
          await c.query(`INSERT INTO oge.publications(tenant_id, brand_id, manifest_id, state, updated_at, verified_at, remote_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [tenantId, brandId, m, state, hrs < 0 ? at(hrs) : new Date(), shared ? at(hrs) : null, remote]);
        });
        if (!remote) continue;
        // two reads of the platform insights (24 h bucket and "now"), so velocity is real arithmetic on observed values
        const viral = (k + j) % 7 === 0;
        const base = Math.round((900 + ((k * 7919 + j * 104729) % 9000)) * (viral ? 9 : 1) * (platform === 'tiktok' ? 2.4 : platform === 'youtube' ? 0.8 : 1));
        const names: Record<string, [string, number | null][]> = {
          instagram: [['views', 1], ['likes', 0.061], ['comments', 0.004], ['shares', 0.011], ['saves', 0.017]],
          tiktok: [['views', 1], ['likes', 0.083], ['comments', 0.005], ['shares', 0.014], ['saves', 0.009]],
          youtube: [['views', 1], ['likes', 0.041], ['comments', 0.003], ['shares', null], ['saves', null]],
          facebook: [['plays', 1], ['reactions', 0.032], ['comments', 0.002], ['shares', 0.006], ['saves', null]],
        };
        for (const [obsAt, f] of [[at(Math.max(hrs + 2, -1.5)), 0.86], [new Date(now - (k % 5 + 2) * 60_000), 1]] as [Date, number][]) {
          for (const [metric, ratio] of names[platform]!) await withScope(pool, T, c => c.query(`INSERT INTO oge.post_snapshots(tenant_id, platform, external_id, observed_at, metric, metric_definition, value, null_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
            [tenantId, platform, remote, obsAt, metric, `demo.${platform}.${metric}.v1`, ratio === null ? null : Math.round(base * ratio * f), ratio === null ? 'not_exposed' : null]));
        }
      }
      await withScope(pool, B, c => c.query(`INSERT INTO oge.account_profiles(tenant_id, brand_id, account_id, observed, status, last_synced_at) VALUES ($1,$2,$3,$4,'synced',$5)`,
        [tenantId, brandId, id, JSON.stringify({ name: br.name, biography: BIOS[k % BIOS.length], website: `${slug(br.name)}.example` }), at(-2)]));
    }
    if (k === 7 || k === 9) await withScope(pool, B, c => c.query(`INSERT INTO oge.audit_events(tenant_id, brand_id, actor, action, object_type, object_id, detail, at) VALUES ($1,$2,'demo','account.transition','account',$3,'{"from":"ACTIVE","to":"SUSPENDED"}',$4)`, [tenantId, brandId, id, at(-30)]));
    if (k === 14) await requestStop(pool, B, 'account', id, 'Müşteri şikâyeti incelemesi', 'demo-operator');
  }
  if (bi === 1) await withScope(pool, B, c => c.query(`INSERT INTO oge.jobs(tenant_id, brand_id, kind, state, idempotency_key, payload, payload_sha256, autonomy_class) VALUES ($1,$2,'human_task','WAIT_USER',$3,'{}',$4,'A1'),($1,$2,'generate','WAIT_BUDGET',$5,'{}',$6,'A1')`, [tenantId, brandId, hex(), hex(), hex(), hex()]));
}

const { token } = await mintToken(pool, T, 'console-demo', ['console:read', 'system:stop'], 8 * 3600e3);
const app = buildServer(pool, { consoleEnv: { db: DB, demo: true } });
await app.listen({ host: '127.0.0.1', port });
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'daten', 'tmp');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'console-demo-url.txt');
fs.writeFileSync(file, `http://127.0.0.1:${port}/console#token=${token}\n`, { mode: 0o600 });
fs.chmodSync(file, 0o600);
console.log(`DEMO tenant ${tenantId} (${DB}) · Komuta Duvarı: http://127.0.0.1:${port}/console`);
console.log(`Giriş bağlantısı (token içerir, 0600): ${file}`);
