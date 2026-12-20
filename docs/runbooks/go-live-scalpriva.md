# Go-live Scalpriva: komut sırası (YouTube, Facebook Sayfası, Instagram path B)

Tarih 2026-12-03. Karar kaynağı: K1 = path B (IG, FB Sayfasına bağlanır; Facebook Login ile `meta/instagram`, dosya doğrudan yüklenir, barındırma yok), K2 = TikTok yalnız Studio zamanlayıcısı (API yok), K4 = geliştirici uygulaması + OAuth yetkisi için A3 onayı VAR. Ayrıntı ve kaynaklar: `docs/research/meta-redirect-localhost-2026-12-03.md`, plan `scalpriva/dokumente/RESMI_API_BAGLANTI_PLANI_2026-12-03.md`.
Etiketler: **OWNER** = parola/kimlik/telefon/ödeme/imza kararı. **DESKTOP-CLAUDE** = girişli Chrome'da tık (parola yok, sır yazılmaz). **CLAUDE** = terminal/kod.

```
export PROJECT="/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine"; cd "$PROJECT/code"
export OGE_DB=oge_dev OGE_OPERATOR=suat T=<tenantId> B=<brandId>      # golive dalı main'e birleşmiş olmalı (aksi halde worktrees/golive)
```

## 0. Bilinen ENGELLER (bu runbook bunların kapanmasını bekler; sessizce atlanmaz)
- **G1 ACTIVE yolu yok.** Preflight, router ve planner `ACTIVE` ister. Üretimde hiçbir kod hesabı `PROFILE_VERIFIED`'ın ötesine taşımıyor (`READY_FOR_PILOT` Guardian-onaylı `policy` kanıtı ister; yazan yok). Adım 8 (capability) bundan önce yazılabilir, **yayın** yapılamaz. Çözüm ayrı bir iş: Guardian'ın hesap-hazırlık kanıtı + operatör geçişi. Operatör komutu kanıtı kendisi üretmez (A4).
- **G2 Aktif `policy_versions` satırı yok.** Capability komutu `no_active_policy` ile durur; sessizce `{}` yazmaz. Operatör bir politika sürümünü etkinleştirmeli (`oge_operator`, 0035).
- **G3 Özel (private) test gönderisi için yol yok.** `apps/worker/production-handlers.ts` manifestte `visibility: 'public'` sabitler. YouTube'da private-önce-public ancak bu açılınca olur. Meta'da (FB/IG Reels) zaten "private" kavramı yok; ilk gönderi herkese açık olur (adım 10).
- **G4 Capability durumu (sahip kararı, ADR gerekir):** `DOC_VERIFIED` iken preflight `ASSISTED` döner ve dağıtıcı yalnız `READY`'de gönderir. İlk canlı gönderi için `LIVE_VERIFIED` gerekir; bu yalnız sahibin yazılı pilot kabulüyle (`--basis`), kısa süreli (2 gün) yazılır. `CLAUDE.md` kuralı (durum = kanıtlanan) bunun dışına çıktığı için bu bir sapmadır: `docs/decisions/` altında ADR ister. Kanıt gelince yeni revizyon (adım 12; komut, kalan süre istenen sürenin yarısından azsa yeni satır yazar).

## 1. Anahtar zinciri
Sıra önemli: roller admin zincirinden ÖNCE yaratılır (`addSecret` login zincirine yazar; admin zinciri varken ayrıcalıklı okuma yalnız oradan yapılır), sonra migrate hepsini kopyalar.
| # | Etiket | Komut |
|---|---|---|
| 1.1 | CLAUDE | `pnpm -s pnpm -s tsx scripts/create-principal-roles.ts` (yalnız `oge_approver`/`oge_reviewer` yoksa; `pg/oge_super` login zincirinde okunur) |
| 1.2 | OWNER | `mkdir -p "$PROJECT/daten/secure"; security create-keychain -P "$PROJECT/daten/secure/oge-admin.keychain-db"; security set-keychain-settings -lut 300 "$PROJECT/daten/secure/oge-admin.keychain-db"; security list-keychains -d user -s ~/Library/Keychains/login.keychain-db` (parolayı sen seç) |
| 1.3 | OWNER | `security unlock-keychain "$PROJECT/daten/secure/oge-admin.keychain-db"` |
| 1.4 | CLAUDE | `pnpm -s pnpm -s tsx scripts/admin-keychain-migrate.ts` (kopyalar + doğrular; eski kopyaların silme komutlarını yazdırır, sen karar verirsin) |

## 2. İmzacı ve onaylayıcı kaydı
| # | Etiket | Komut |
|---|---|---|
| 2.1 | CLAUDE | `pnpm -s tsx scripts/register-guardian.ts $T` (kilit açıksa; Guardian anahtarı yalnız admin zincirinde) |
| 2.2 | CLAUDE | `pnpm -s tsx scripts/register-reviewer.ts $T qa-reviewer` |
| 2.3 | CLAUDE | `pnpm -s tsx scripts/approver.ts $T register release-approver-1` |
| 2.4 | CLAUDE | AYRI süreçler: `pnpm -s tsx scripts/guardian-signerd.ts` · `pnpm -s tsx scripts/operator-daemon.ts $T` · `OGE_APPROVER_PRINCIPAL=release-approver-1 npm run approver` · `npm run api` (REST 55470 + OAuth callback 55471) |
| 2.5 | CLAUDE | `pnpm -s tsx scripts/mint-api-token.ts $T golive brand:read,brand:write,console:read $B 7` |

## 3. YouTube ortam değerleri (CLAUDE; editoryal beyan, kod varsayılanı yok, ayarlı değilse adaptör kaydolmaz)
`OGE_YT_MADE_FOR_KIDS=false` (kanal "çocuklar için değil") ve `OGE_YT_CATEGORY_ID=26` (Howto & Style). Worker'a ver:
- elle: `OGE_YT_MADE_FOR_KIDS=false OGE_YT_CATEGORY_ID=26 pnpm -s tsx apps/worker/runner.ts $T`
- LaunchAgent: `ops/launchd/com.oge.worker.plist.template` iki değeri taşır (kurulum hâlâ operatör işi); kod üreticisi için `writeLaunchAgent({ …, extraEnv: { OGE_YT_MADE_FOR_KIDS: 'false', OGE_YT_CATEGORY_ID: '26' } }, outDir)`.
Doğrulama: worker açılış satırındaki `not configured` listesinde `google/youtube` OLMAMALI (test: `tests/unit/youtube-env-registration.test.ts`). Kategori id'sini bağlantıdan sonra `videoCategories.list` ile doğrula (26 = Howto & Style).

## 4. Geliştirici uygulamaları ve sırlar
| # | Etiket | İş |
|---|---|---|
| 4.1 | DESKTOP-CLAUDE | Plan §5 Y1, Y2 (Google projesi + Audience), M2, M5 (Meta Business uygulaması; Page yöneticisi profille). IG'yi FB Sayfasına bağlama (B1): Instagram girişi Chrome'da açıksa DESKTOP-CLAUDE, değilse OWNER (parola). |
| 4.2 | OWNER | Google OAuth istemcisini oluştur (sır ekranda görünür). Terminalde gizli sorulara yapıştır: `security add-generic-password -U -s oge -a oauth/google/client-id -w` · `…/oauth/google/client-secret -w` · `…/oauth/meta_facebook/client-id -w` · `…/oauth/meta_facebook/client-secret -w` |

## 5. YouTube OAuth
| # | Etiket | Komut |
|---|---|---|
| 5.1 | CLAUDE | `curl -s -X POST http://127.0.0.1:55470/v1/oauth/authorize -H @<(printf 'authorization: Bearer %s' "$(security find-generic-password -s oge -a api/golive -w)") -H 'content-type: application/json' -d '{"platform":"youtube","capabilities":["publish"]}'` → `url` |
| 5.2 | DESKTOP-CLAUDE | URL'yi aç, @Scalpriva kanalını seç, "Allow" (Testing ekranındaysa "Continue"). Token doğrudan Keychain'e gider. |
| 5.3 | CLAUDE | `GET /v1/oauth/connections` (status active) ve `GET /v1/console/wall` (yanıttaki `accounts[]`: `id`, `platform`, `status`; aynı `-H @<(printf …)` başlığıyla, `console:read` kapsamlı token) ile hesap id'sini ve durumu (`OAUTH_CONNECTED`) oku → `YT=<accountId>` |

## 6. Meta OAuth (iki yol; kanıt: research notu)
**Yol 1 (loopback redirect).** DESKTOP-CLAUDE: Meta uygulaması → Facebook Login for Business → Valid OAuth Redirect URIs'e `http://127.0.0.1:55471/oauth/callback/meta_facebook` ekle ve kaydet. **Resmî belgeler HTTPS zorlar ve localhost istisnası yazmaz** (topluluk kaynakları çelişir; `localhost` ≠ `127.0.0.1`). Panel kabul ederse: CLAUDE iki bağlantı başlatır (aynı 5.1 komutu): `{"platform":"facebook","capabilities":["publish"]}` ve **`{"platform":"instagram","provider":"meta_facebook","capabilities":["publish"]}`** (provider verilmezse IG varsayılanı `meta_instagram`, yani path A olur: yanlış). DESKTOP-CLAUDE her URL'de "Allow" (FB için Sayfa "Scalpriva" seç). Sonra adım 7.
**Yol 2 (panel reddederse: token içe aktarma, barındırma yok).**
| # | Etiket | Komut |
|---|---|---|
| 6.1 | OWNER | developers.facebook.com → Tools → Graph API Explorer: OGE uygulamasını seç, "User Token", izinler `pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish, instagram_manage_comments, instagram_manage_messages, pages_manage_engagement, pages_messaging, pages_manage_metadata, pages_read_user_content, instagram_manage_insights, read_insights, business_management`, "Generate Access Token". Terminalde gizli soruya yapıştır (ekrana/sohbete yazma): `security add-generic-password -s oge -a oauth/import/meta-$(date +%Y%m%d) -w` |
| 6.2 | CLAUDE | kuru: `pnpm -s tsx scripts/token-import.ts $T $B --platform facebook --slot oauth/import/meta-<tarih>` (debug_token + bulunan Sayfa; yazmaz) |
| 6.3 | CLAUDE | `pnpm -s tsx scripts/token-import.ts $T $B --platform facebook --slot oauth/import/meta-<tarih> --apply` ardından `--platform instagram … --apply` (uzun ömürlü takas, debug_token, callback ile aynı bağlama yolu, denetim satırı; birden çok aday varsa `--subject <id>`). Kısa ömürlü token 2 saatte ölür; slot silinmez, yazdırılmaz. |
Not: panel aynı uygulamada Sayfa rolü olan kullanıcıyı ister (Standard Access); Explorer token'ı o kullanıcıyla alınmalı.

## 7. Sahiplik doğrulaması (CLAUDE)
Guardian soketi açıksa bağlama sırasında kendiliğinden olur (hesap `OAUTH_CONNECTED`, `ownership_verified_at` dolu). Değilse soketi başlat (2.4); worker bekleyenleri tamamlar. Hesap id'leri: `FB=<…> IG=<…> YT=<…>`.

## 8. Capability + kapsam komutu (CLAUDE yazar, OWNER onaylar; **varsayılan kuru çalışma**)
Önce kuru (hiçbir şey yazmaz, planı ve uyarıları gösterir; sağlayıcıdan canlı geri okuma yapar, kanıt veya geri okuma uyuşmazsa reddeder):
```
pnpm -s tsx scripts/golive-capabilities.ts $T $FB --status LIVE_VERIFIED --basis "owner pilot acceptance 2026-12-xx" --markets <PAZAR> --ai-label true --own-brand-label true --valid-days 2 --scope-days 2
pnpm -s tsx scripts/golive-capabilities.ts $T $IG  …aynı…      # provider meta, rota meta/instagram
pnpm -s tsx scripts/golive-capabilities.ts $T $YT  …aynı…      # provider google, rota google/youtube (adaptörün kayıtlı anahtarı; 'youtube' yazılsa yönlenmezdi)
```
**OWNER** çıktıyı okur ve "evet" der (A3). Sonra aynı komutlar `--apply` ile: capability revizyonu + `permission_scopes` (A2, `oge-runtime`, sorumlu = `$OGE_OPERATOR`, hesabın epoch'u, aktif politika) + tek transaction'da denetim satırı. Tekrar çalıştırmak hiçbir şey eklemez. Reddedilirse (`ownership_readback_mismatch`, `no_active_policy`, `account_not_connected`, `permissions_missing` …) sebep ekrana ve denetim tablosuna yazılır. Not: `permission_scopes` tablosunda imza sütunu yok (migration yasak); imzalı olan Guardian sahiplik kanıtıdır, kimliği denetim satırında.

## 9. Politika ve hazırlık (G1/G2 kapanınca)
`policy_versions` aktif, hesap `ACTIVE`. Bu iki koşul olmadan 10–12 çalışmaz.

## 10. İlk test gönderisi
| # | Etiket | İş |
|---|---|---|
| 10.1 | CLAUDE | Brief → üretim → QA (`pnpm -s tsx scripts/reviewer.ts $T queue/show/attest …`) → onay isteği. YouTube'da private-önce-public yalnız G3 kapanınca; o zamana kadar ilk gönderi herkese açık tek Reel/Short. |
| 10.2 | OWNER | `pnpm -s tsx scripts/approver.ts $T list` · `show <jobId>` · `sign <jobId> --principal release-approver-1 --digest <show çıktısı>` (ya da Komuta Duvarı "Approve all"). İmza insan kararıdır. |
| 10.3 | CLAUDE | Yayın sonucu: `PUBLIC_VERIFIED`/permalink, FB AI etiketi (request-only; disclosure route doğrulaması LV-PUB-21), kanıt `evidence/runs/<run-id>/`. |

## 11. Görünürlük kontrolü (U1 riski: Business uygulamada test gönderileri yalnız rol sahiplerine mi görünür?)
| # | Etiket | İş |
|---|---|---|
| 11.1 | DESKTOP-CLAUDE | Permalink'leri **çıkış yapılmış** (hiçbir hesapta oturumsuz) bir tarayıcı penceresinde aç; videonun oynadığını, YouTube'da "Herkese açık"ı ve etiketleri doğrula. Giriş yapma, parola yazma. |
| 11.2 | CLAUDE | Sonucu kanıta ekle; LV-PUB-19/20/21 satırlarını güncelle. Görünmüyorsa DUR: capability'yi `BLOCKED` yap, sahibe bildir. |

## 12. Kalıcı capability (CLAUDE; kanıt gelince)
`--status LIVE_VERIFIED --basis "evidence/runs/<run-id>" --valid-days 30 --scope-days 30 … --apply` (yeni revizyon; eskisi dokunulmaz). Ancak ondan sonra günlük akış API'ye bırakılır, Chrome'dan paylaşım bırakılır (plan S1). TikTok: haftalık Studio oturumu, API yok.

## Ek: Meta localhost bulgusu (özet; ayrıntı research notunda)
- Resmî Login Security sayfası: "Enforce HTTPS ... requires HTTPS for OAuth Redirects ... All new apps created as of March 2018 have this setting on by default"; Strict Mode: tam eşleşme. **localhost istisnası belgede yok.**
- Topluluk: 2018 cevabı "development modunda localhost http çalışır"; aynı soruda 2021 notu "artık izin verilmiyor". Çelişkili, resmî değil.
- Sonuç: Yol 1 denenir (ücretsiz, 1 dk); reddedilirse Yol 2. Yol 2 hosting/ücret gerektirmez.

> **Not (2026-12-03):** sahibin "Comment HAIR → DM link" kararı (wp3 owner override, hesap günü 4+) IG yorum okuma/yanıt ve DM için `instagram_manage_comments` + `instagram_manage_messages` (Facebook Login varyantı; Instagram Login'deki karşılığı `instagram_business_manage_*`) ister; FB Sayfa yorum/mesaj için `pages_manage_engagement` + `pages_messaging`. Bunlar 6.1 izin listesine eklendi. Varsayılan saat dilimi Europe/Berlin (marka GLOBAL, Avrupa dahil; UK değil); `--markets` Avrupa pazarlarıyla verilir.
