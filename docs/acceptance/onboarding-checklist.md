# OGE — birleşik API ve hesap kurulum kontrol listesi (kullanıcı adımları)

Güncelleme: 2026-11-28 (pre-live directive). Sırlar **sohbete yazılmaz**: her biri aşağıdaki komutla doğrudan Keychain'e girilir
(`-w` sonunda değer sorulur). Sistem bu adımlar olmadan PRE_LIVE seviyesine kadar geliştirilir; canlı doğrulama ancak bunlarla başlar.
Durum: `blockers.md` · kapılar: `register.md` · kalan canlı doğrulamalar: `live-verification-register.md`.

## 0. Zaten yapılmış olanlar
- Winninghunter API anahtarı Keychain'de (`oge/winninghunter/api-key`); **sınırsız kullanım onaylandı**; sohbette kalması kabul edildi (2026-11-28).
- LLM API (Anthropic) **onaylandı**. Anahtar `!` ile girildiği için **boş kaydedildi** → Mac Terminal'de: `security add-generic-password -U -s oge -a anthropic/api-key -w` (sistem boş/biçimsiz anahtarı "yapılandırılmamış" sayar).
- DB rolleri oluşturuldu: `oge_operator` (insan onayları) ve `oge_guardian` (Guardian imzacısı) — parolaları `pg/oge_operator`, `pg/oge_guardian`.
- Otomatik üretilen yerel anahtarlar (sen bir şey yapmazsın): OAuth state anahtarı `oauth/state-key`, yorum yazarı karma tuzu `community/pepper`.

## 1. Yetkili kimlik bilgilerini ayır (C1b — ~5 dk, ücretsiz, EN ÖNEMLİ)
Parolayı sen seçersin, kimseye vermezsin. Bu yapılana kadar yetkili parolalar (owner/backup/super/**operator**) ve imza anahtarları
aynı macOS kullanıcısındaki süreçlerden okunabilir — DB rol sınırı var ama anahtar ayrımı yok.
```
mkdir -p "/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/daten/secure"
security create-keychain -P "/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/daten/secure/oge-admin.keychain-db"
security set-keychain-settings -lut 300 "/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/daten/secure/oge-admin.keychain-db"
security list-keychains -d user -s ~/Library/Keychains/login.keychain-db
cd "/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/code" && pnpm -s tsx scripts/admin-keychain-migrate.ts
```
Komut kopyalar + doğrular; eski kopyaların silme komutlarını **sana yazdırır** (sen çalıştırırsın). Ardından:
`pnpm -s tsx scripts/register-reviewer.ts <tenantId> qa-reviewer` (bağımsız kanıt imzacısı; özel anahtar yalnız admin keychain'de).
Yayın onaylayıcı anahtarı da aynı şekilde kaydedilir (policy-service; Ed25519).
**Guardian imzacısı** (ikinci bağımsız imzacı, ADR-022): `pnpm -s tsx scripts/register-guardian.ts <tenantId>` (anahtar admin keychain'de) ve
imzacı sürecini ayrı başlat: `pnpm -s tsx scripts/guardian-signerd.ts` (worker'dan AYRI süreç; ideal: ayrı macOS kullanıcısı veya ayrı LaunchAgent).
Guardian çalışmıyorsa sistem güvenli tarafta kalır: hesaplar OWNERSHIP_READBACK'te bekler, otomatik brief onayı verilmez.

## 2. Araştırma kaynakları
| Kaynak | Senden | Açar |
|---|---|---|
| Apify (B1) | token → `security add-generic-password -s oge -a apify/token -w`; aylık USD tavanı; Chase Heaven + 3–5 rakip toplama onayı (yorumlar dahil mi?) | aktör değerlendirme, gerçek viral/trend/yorum araştırması |
| Winninghunter | ✅ anahtar + sınırsız onay; ilk araştırma yapıldı (`docs/research/winninghunter-chase-heaven-2026-11-28.md`) | reklam, ürün, mağaza, TikTok trend verisi |

## 3. Üretim — Higgsfield (B2)
Resmi API `api.higgsfield.ai`, kimlik `Key id:secret` (docs/research/provider-contracts-2026-11-28.md §4).
- `security add-generic-password -s oge -a higgsfield/key-id -w` ve `-a higgsfield/key-secret -w`
- Test bütçesi (USD): kademeli benchmark (ucuz görsel → video).

## 4. Yaratıcı üretim için LLM API (onaylandı — yalnız anahtar Terminal'den yeniden girilmeli, bkz. §0)
`brief_draft` işleyicisi Claude Opus 5.5 ile kanıta dayalı brief + storyboard üretir; bağımsız eleştirmen geçmezse en fazla 2 revizyon,
yine geçmezse insan incelemesi. Maliyet marka bütçesine işlenir — bunun için markaya `anthropic` sağlayıcı bütçe hesabı tanımlanmalı.

## 5. Marka ve ürün gerçeği (B3)
Marka adı, yasal sahip/ülke, hedef pazarlar, ilk ürün(ler), fiyat, stok/teslimat; her ürün için gerçek fotoğraflar
(ön/arka/yan, malzeme/dikiş/logo yakın) ve iddia edilen her özellik için gerçek demo çekimi → `~/Organic Grown/brand-assets/`.

## 6. Platform hesapları (B4) — her marka kendi hesaplarıyla
Hesap açma adımları platformlarda **yalnız arayüzden** yapılabiliyor (resmi kaynak doğrulandı). OGE bunları asistanlı akışla yürütür:
markaya özel ayrı Chrome profili açar, adımı ve talimatı gösterir, sen tamamlarsın (kimlik/CAPTCHA/MFA sende), OGE API ile doğrular, kaldığı yerden devam eder.
| Platform | Senden | Not |
|---|---|---|
| Google / YouTube | Google hesabı (marka), Brand Account kanalı, Google Cloud projesi + OAuth onay ekranı | `videos.insert` için ayrı günlük kota; AI içerik `containsSyntheticMedia` |
| Meta | Business Portfolio, markanın Facebook Page'i, Meta geliştirici uygulaması + App Review izinleri, Instagram Professional hesabı Page'e bağlı | IG yayın limiti çalışma anında okunur |
| TikTok | Business hesap + TikTok for Business geliştirici uygulaması; herkese açık paylaşım için **Accounts API Access Application Form** (2026-03-20'den beri zorunlu) + doğrulanmış video alan adı | Business API: 6/dk, 15/gün paylaşım; DM AB/CH/UK hesaplarında yok |

**OAuth uygulama bilgileri** (her sağlayıcı için bir kez; değerler sorulduğunda yapıştır):
```
security add-generic-password -U -s oge -a oauth/meta_facebook/client-id -w
security add-generic-password -U -s oge -a oauth/meta_facebook/client-secret -w
security add-generic-password -U -s oge -a oauth/meta_instagram/client-id -w
security add-generic-password -U -s oge -a oauth/meta_instagram/client-secret -w
security add-generic-password -U -s oge -a oauth/google/client-id -w
security add-generic-password -U -s oge -a oauth/google/client-secret -w
security add-generic-password -U -s oge -a oauth/tiktok/client-id -w
security add-generic-password -U -s oge -a oauth/tiktok/client-secret -w
```
Uygulamalarda yönlendirme adresi olarak tam olarak şunu kaydet: `http://127.0.0.1:55471/oauth/callback/<meta_facebook|meta_instagram|google|tiktok>`.
**Go-live eki (2026-12-03):** Meta Facebook Login HTTPS yönlendirme zorlar; loopback istisnası resmî belgede yok. Panel `http://127.0.0.1:55471/…` adresini reddederse token içe aktarma yolu: `security add-generic-password -s oge -a oauth/import/<etiket> -w` (Graph API Explorer kullanıcı token'ı) → `scripts/token-import.ts`. YouTube için worker ortamına `OGE_YT_MADE_FOR_KIDS=false` ve `OGE_YT_CATEGORY_ID=26` (Howto & Style) verilir; yoksa adaptör kaydolmaz. Bağlantıdan sonra capability + kapsam: `scripts/golive-capabilities.ts` (kuru çalışma varsayılan, `--apply`). Tam sıra: `docs/runbooks/go-live-scalpriva.md`.
Sonra bağlantı: OGE her hesap için onay linki üretir → sen tarayıcıda onaylarsın → token doğrudan Keychain'e gider, hesap otomatik keşfedilir,
Guardian sahipliği doğrular, yayın/yorum/analitik kendiliğinden başlar. Facebook Page'i API ile açmak yalnız Meta'nın izin listesindeki
uygulamalara açık; normalde Page'i sen Business Suite'te açarsın, OGE bağlar. Kullanıcı adı müsaitliği için resmi API yok (öneri listesi gelir).

## 7. Ticaret — Shopify (B5)
Mağaza, özel uygulama (`read_orders`, `read_products`, `read_inventory`; ücret verisi için Shopify Payments, maliyet için "View product costs"),
webhook sırrı `shopify/<mağaza>.myshopify.com/webhook`, Admin token `shopify/<mağaza>.myshopify.com/admin`; ürün maliyetleri,
kargo maliyeti ve sabit giderler (girilmezse kâr "bilinmiyor" kalır — asla 0 sayılmaz).

## 8. Müzik ve ses (YENİ)
Ticari kullanım lisanslı bir müzik kütüphanesi (kaynak/lisans/izinli platformlar) — yoksa kurgu motoru yalnız lisanslı/kendi sesini
kullanır; lisanssız parça dışa aktarımda reddedilir.

## 9. Sürekli çalışma (senin onayın)
Worker'ın Claude Code olmadan sürekli çalışması için bir macOS LaunchAgent kurulumu (otomatik başlatma). Onay verirsen plist'i
oluşturup gösteririm; sen yüklersin. Sonrası: günlük şifreli yedekleme (`scripts/backup-encrypted.ts`) ve cihaz dışı kopya yeri kararı.

## 10. Eğitim videoları (B6) ve sistem
7 eğitim videosunun dosyaları (YouTube'dan otomatik indirme yok). Dahili disk: bekleyen macOS güncellemesi/12 GB swap → güncelle/yeniden başlat.
