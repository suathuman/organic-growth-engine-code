# ORGANIC GROWTH ENGINE (OGE)
## Master Architecture & Implementation Specification — v1.0

**Tarih:** 27 Kasım 2026  
**Hedef:** Claude Code ile geliştirilecek bağımsız, çok markalı, yerel öncelikli organik e-ticaret büyüme ve sosyal medya operasyon sistemi.  
**Durum:** Nihai mimari şartname / uygulamaya geçiş için hazır tasarım; **üretim onayı değildir**. Canlı API, sosyal hesap, AI medya ve satış kabul testleri açık.  
**Dil:** Türkçe açıklamalar, İngilizce kod/şema kimlikleri.  
**Kapsam:** OGE bağımsız projedir; MENTIS veya Cold Mail Engine değildir. Gelecekte yetkili API/MCP ile kullanılabilir.

> Claude Code: Bu belgeyi kalıcı ürün şartnamesi ve başlangıç source-of-truth olarak kullan. Başarısız bir entegrasyonda uygun alternatifleri araştır ve güvenli bağımsız işleri sürdür. Canlı test, gerçek müşteri sonucu, API erişimi veya hesap sahipliği kanıtlanmadıkça tamamlandı deme. Kullanıcının bilgisayarına erişim, üçüncü taraf hizmetlerin bütün işlemlerine otomatik izin anlamına gelmez. Bu belge yeni harcama veya harici hesap işlemi yetkisi vermez.

---

## 0. Okuma ve uygulama kuralları

- **MUST:** zorunlu mimari veya kabul şartı. **SHOULD:** güçlü varsayılan, değişiklik gerekçesi ADR ile kayıtlı. **MAY:** opsiyonel, ihtiyaç/kanıt ile etkinleşir.
- `DESIGNED`, `DOC_VERIFIED`, `REFERENCE_TESTED`, `SANDBOX_VERIFIED`, `LIVE_VERIFIED`, `OPERATIONAL`, `BLOCKED`, `UNKNOWN` birbirinden farklı statülerdir. Modül yalnızca kendi kanıt seviyesi kadar tamamlanmış sayılır. `DOC_VERIFIED` bir sağlayıcının dokümantasyonunda yeteneğin görülmesi, `LIVE_VERIFIED` ise yetkili gerçek hesapta başarılı readback demektir.
- Bir modülün temel ön koşulları diğer modüllerde tekrarlanırsa hepsi birlikte uygulanır. V5 adaptör testi V4 dosya doğrulamasının yerine geçmez. Bu belge tüm denetimlerin birleşimidir.
- Önerilen teknoloji ve sayısal eşikler başlangıç kararlarıdır; gerçek performansla güncellenir. Kullanıcı yeni ücretli API zorunluluğu istememiştir. Apify ana dış veri merkezi, Higgsfield ana üretim sağlayıcısıdır. Hizmet planı ve API kredisi ayrı doğrulanır. Mevcut başka proje bütçesi OGE için otomatik harcama hakkı değildir.
- Claude Code ilk olarak mevcut repository, yerel altyapı, gerçekten kullanılabilir hesaplar, izinler ve bütçe kayıtlarını **salt okunur** envanterle doğrulamalı. Başka projelere veya kişisel Chrome profillerine müdahale etmemeli. Mevcut çalışmaların üstüne yazmadan bağımsız OGE workspace oluşturmalı.
- Ürün sahibinden yalnızca gerçekten zorunlu hesap doğrulaması, yetki, kimlik, önemli bütçe ve geri dönüşü zor kararları toplu olarak iste. Günlük rutin araştırma, kod, test, taslak, planlama ve yetkilendirilmiş yayın için yeniden tekrar onay isteme; izin kapsamı değişirse dur.

## İçindekiler

1. Misyon, gereksinimler ve otonomi
2. Sistem topolojisi ve teknoloji tercihleri
3. Veri modeli, görev motoru, güvenlik ve bütçe
4. Marka, ürün, global pazar ve Apify araştırması
5. Rakip video analizi, psikoloji, hook ve yaratıcı üretim
6. Prompt compiler, Higgsfield, gerçekçilik, kurgu ve kalite
7. Hesap açma, Chrome/Google, profil ve otomatik paylaşım
8. Topluluk, ticari analitik ve sürekli öğrenme
9. Uygulama, API/MCP, operasyon ve kurulum
10. Test stratejisi, araştırma kaydı ve canlı kabul planı

---

# 1. Misyon ve ürün kapsamı

OGE'nin görevi belirli bir ürünün yalnızca videosunu üretmek değildir. Bir marka/ürün/pazar tanımı verildiğinde sürekli dış dünyadan öğrenen, özgün organik kısa video kampanyaları planlayan, üretip düzenleyen, yetkili marka hesaplarını hazırlayan ve yöneten, platformlarda paylaşan, yorumları işleyen, mağazaya yönlendiren, gerçek satış ve kâr sonuçlarından öğrenen bir işletim sistemidir.

Başarı = kaliteli ve güvenilir içerik + hedef kitleye erişim + ölçülebilir ticari sonuç + düşük gereksiz manuel iş + sürdürülebilir maliyet. Takipçi, izlenme ve beğeni ara metriklerdir. Viral olma, gelir veya ülkeye erişim garantisi verilmez. Giyim, elektronik aksesuar, ev ve yaşam, güzellik vb. farklı kategoriler desteklenmeli; kategoriye özel güvenlik, ürün iddiası ve yaş sınırı kuralları eklenebilmeli.

### 1.1 Kalıcı kullanıcı gereksinimleri / izlenebilirlik

| ID | Gereksinim | Uygulama modülü / kabul |
|---|---|---|
| R01 | Apify merkezli geniş dış veri, ücretsiz tamamlayıcı kaynaklar | Intelligence Hub; T01 |
| R02 | Rakip Reels/Shorts/TikTok, yorum, trend, video ve hook analizi | Research + Viral DNA; T02–T03 |
| R03 | Chase Heaven referansı, gönderilen 7 eğitim videosu, diğer kaynaklardan sürekli öğrenme | Research Coverage Registry; T02 |
| R04 | Çoklu ürün/marka; başka projelerden çağrılabilirlik | Brand Registry, API/MCP; T04, T18 |
| R05 | Duygu, merak, gerçek tercih farklılıkları, özgün içerik ve satış odaklı hook | Creative Factory; T03–T05 |
| R06 | Higgsfield ile mümkün olan en gerçekçi ve tutarlı video | Production + QA; T06–T07 |
| R07 | Otomatik kurgu, altyazı, ses, trend müzik ve lisans | Editing/Music; T07 |
| R08 | Otomatik hesap açma, Google/Chrome çalışma alanları, profil düzenleme | Account Provisioning; T08–T09 |
| R09 | Instagram, TikTok, YouTube'da güvenilir otomatik paylaşım | Publishing; T10–T12 |
| R10 | ABD/Avrupa/diğer ülkelere ulaşma, bölgesel araştırma ve proxy altyapısı | Global Market Engine; T13 |
| R11 | Gerçek topluluk, yorum ve satış/iadelerden öğrenme | Community/Commerce; T14–T15 |
| R12 | Kendi kendini geliştirme, yeni API/araç keşfi, ölçülebilir iyileşme | Evolution; T16 |
| R13 | Güvenlik, harcama kontrolü, kesinti sonrası devam, acil durdurma | Guardian/Runtime; T17, T19 |
| R14 | Yüzlerce farklı simülasyon, bağımsız testler, kanıtsız kusursuzluk iddiası yok | Test/evidence; tüm T kapıları |

### 1.2 Başarı ve kapsam dışı işler

- Organik dağıtım ve satış ana odaktır; ücretli reklam otomasyonu, sahte etkileşim ve kontrolsüz hesap çoğaltma çekirdek kapsamı değildir.
- Yapay içerik mümkün olduğunca doğal ve yüksek kaliteli olmalıdır; zorunlu AI/ticari açıklamaları gizlemek, gerçek olmayan müşteri deneyimi, taklit kişi veya fiziksel ürün kanıtı üretmek kabul edilmez.
- Şirket veya hesap sahibi, ülke uygunluğu, teslimat ve ürün bilgileri gerçeğe uygun olmalıdır. Coğrafi araştırma için proxy desteği, konum/kimlik doğrulaması veya platform kuralı atlatma aracı değildir.
- Rakip verilerinin dışarıdan görülebilen kısmını analiz et; özel retention, satış, müşteri kimliği, gelir vb. bilinmeyeni uydurma. Bir Actor'ın teknik olarak erişebilmesi kullanım izni sağlamaz.

# 2. Sistem topolojisi

```mermaid
flowchart TD
  U[User / Claude Code / API / MCP] --> MC[Mission Control]
  MC --> O[Durable Orchestrator]
  O --> B[Brand DNA + Product Truth + Market Registry]
  B --> A[Account Provisioning + Identity]
  B --> AP[Apify Intelligence Hub]
  AP --> D[Normalize + Source Rights + Evidence]
  D --> R[Trend + Competitor + Audience + Deep Research]
  R --> V[Viral DNA + Creative + Hook Factory]
  V --> S[Script + Storyboard + Prompt Compiler]
  S --> H[Higgsfield Model Router + Production]
  H --> Q[Shot QA + FFmpeg Editing + Music Rights]
  Q --> P[Final QA + Immutable Manifest]
  A --> P
  P --> PUB[Publishing Router + Outbox]
  PUB --> IG[Instagram]
  PUB --> TT[TikTok]
  PUB --> YT[YouTube]
  IG --> AN[Verified Readback + Analytics + Community]
  TT --> AN
  YT --> AN
  AN --> C[Shopify + Sales + Fulfillment + Attribution]
  C --> L[Learning + Experiment Registry]
  L --> R
  L --> V
  L --> H
  L --> A
  G[Guardian + Budget + Secrets + Audit] -.-> O
  G -.-> AP
  G -.-> H
  G -.-> PUB
  DB[(PostgreSQL / pgvector)] --- O
  FS[(Local / S3 media)] --- Q
```

## 2.1 Teknoloji kararları

| Katman | Karar | Gerekçe / sınır |
|---|---|---|
| Orchestration | Self-hosted n8n + uygulama görev servisi | n8n entegrasyon ve tetikleyici; kalıcı source-of-truth DB. İş mantığı düğümlere gömülmez. Lisans koşullarını kontrol et. |
| Backend | TypeScript (Node, Fastify veya eşdeğer) | JSON schema, API, OAuth, outbox, policy. Tek modüler uygulama ile başla. |
| Medya/araştırma | Python | FFmpeg/FFprobe, OpenCV, PySceneDetect, OCR (PaddleOCR/Tesseract aday), faster-whisper/Whisper; sürüm ve lisans pinle. |
| DB | PostgreSQL + pgvector | Relational truth, provenance, tenant, olay ve öğrenme verisi. Vektör arama tek başına gerçek kaynak değildir. |
| Kuyruk | PostgreSQL outbox + lease/fencing | İlk sürümde Redis zorunlu değil; ölçülen ihtiyaçla Redis eklenebilir. |
| Depolama | Yerel content-addressed media + opsiyonel S3-compatible | Şifreli arşiv, SHA-256, manifest ve erişim denetimi; R2/S3 ücretli olabilir. |
| Araştırma | Apify Actors, Tasks, Datasets, Webhooks | Merkezi dış veri toplama, birincil dış veri yolu. Resmi owned analytics doğrudan. |
| Üretim | Higgsfield API | Model discovery, capability registry; hesap web aboneliğinin API erişimi varsayılmaz. |
| AI reasoning | Provider-agnostic LLM gateway | Ucuz/yerel model rutin sınıflandırma, güçlü multimodal model kritik analiz; görev bazlı maliyet. Claude Code geliştiricidir, ürünün zorunlu runtime'ı değildir. |
| Tarayıcı | Playwright / izinli yerel Chrome etkileşimi | API yoksa platformun izin verdiği işlem. CAPTCHA/2FA ve zorunlu onay kullanıcıda. |
| Desktop | Tauri + TypeScript web UI önerisi | Mac `.app`, yerel servis bağlantısı; mevcut stack uygun değilse ADR ile alternatif. |
| Container | Docker Compose | Yerel PostgreSQL/n8n ve servisler; GPU/Metal işleri gerekirse host worker. |
| İzleme | Structured logs, OpenTelemetry opsiyonel | Redaction, job trace, maliyet, sağlık ve kanıt. Ücretli observability zorunlu değil. |

**ADR-001:** Apify merkezli, fakat sahip olduğumuz hesapların resmi API ölçümleri bypass edilmez.  
**ADR-002:** Birincil veri kaynağı PostgreSQL; n8n ve Sheets arayüz/orkestrasyon.  
**ADR-003:** Başlangıç modüler monolit, bağımsız worker; gereksiz mikroservis ve agent çoğaltma yok.  
**ADR-004:** Referans-first üretim ve gerçek ürün iddialarında gerçek kanıt.  
**ADR-005:** Yayınlama resmi API → doğrulanmış sağlayıcı → izinli destekli native route.  
**ADR-006:** Yerel öncelikli güvenli Mac + isteğe bağlı yetkili cloud worker.  
**ADR-007:** Ülke hedefleme içerik/pazar/ölçüm temelli, IP garantisi yok.  
**ADR-008:** Gerçek sonuçlardan kontrollü sürümlü öğrenme; kritik izinler kendiliğinden genişlemez.

# 3. Veri sözleşmeleri ve görev motoru

## 3.1 Ana entity ve tablolar

Her iş nesnesi UUID, `tenant_id`, `brand_id` (uygunsa), `created_at`, `updated_at`, `schema_version`, `revision`, `trace_id` ve doğrulanabilir `source/provenance` taşır. UUID tek başına yetki değildir. `market_id` hedef pazarı, `account_id` gerçek sahipliği ifade eder. Her benzersizlik ve dış anahtar tenant/brand scope'u kapsar. Para birimi ISO 4217; tutar integer minor units/Decimal; floats finansal ledger'da kullanılmaz. Zaman UTC ve gerektiğinde IANA timezone/yerel niyet ile saklanır.

| Alan | Önerilen tablolar | Zorunlu alanlar / ilişki |
|---|---|---|
| Marka | tenants, brands, brand_versions, markets, brand_markets | owner, identity, locale, legal_country, currency, timezone, policies |
| Ürün | products, variants, product_claims, product_assets, inventory_snapshots, fulfillment_profiles | SKU, doğrulanmış iddia + evidence, hak, fiyat, stok, teslimat, geçerlilik |
| Hesap | account_registry, account_intents, browser_profiles, auth_connections, capability_registry, permission_scopes | immutable provider subject ID, brand, market, token_ref, policy_version, permission_epoch, status |
| Dış veri | data_sources, actor_registry, actor_runs, raw_records, ingestion_errors | source URL, allowed_use, Actor version, run/dataset, schema, cost, fetched_at, hash |
| Araştırma | social_posts, post_snapshots, comments, research_inventory, research_segments, research_claims, trend_signals | external ID, published_at, observation time, metric definition, traffic type, timestamp evidence, null reason |
| Yaratıcı | viral_patterns, hook_families, creative_briefs, experiments, creative_variants, scripts, storyboards, shots | hypothesis, audience, references, product version, experiment arm, CTA |
| Üretim | asset_library, prompt_versions, model_registry, generation_jobs, candidates, qa_reviews, edit_manifests | asset hashes, rights, model/params/seed if supported, cost, quality defects, reviewer |
| Yayın | publication_intents, publication_manifests, approvals, outbox, provider_receipts, remote_schedules | idempotency key, media hash, scope, target account, route, visibility, labels, time, remote status |
| Ticari | metric_definitions, metric_snapshots, store_events, orders, order_transactions, returns, cost_entries, attribution_links | original IDs, signed events, amount/currency, FX, refunds, attribution class, maturity |
| Sistem | jobs, job_attempts, inbox, leases, budget_accounts, budget_reservations, audit_events, policy_versions, backups, lessons, capability_experiments | status, deadline, retry count, cost estimate/actual, epoch, evidence, version/rollback |

Schema değişimlerinde migration, backup, rollback planı ve forward/backward uyumluluk. Soft delete yalnızca gerçekten gerekli durumlarda; erişim iptali ve veri silme hayat döngüsü aşağıda. RLS tenant/brand isolation hem API hem DB düzeyinde uygulanmalı. Servis hesabı superuser olmamalı. RLS bypass testleri ve tenant scoped object storage signed URL zorunlu.

## 3.2 Task lifecycle ve dayanıklı orkestrasyon

`PLANNED → QUEUED → CLAIMED → PREFLIGHT → RUNNING → WAIT_REMOTE → VERIFYING → SUCCEEDED`.

Diğer durumlar: `WAIT_AUTH`, `WAIT_USER`, `WAIT_BUDGET`, `WAIT_QUOTA`, `WAIT_DEPENDENCY`, `WAIT_WINDOW`, `UNKNOWN_REMOTE`, `RETRYABLE`, `FAILED_TERMINAL`, `QUARANTINED`, `CANCEL_REQUESTED`, `CANCELED_CONFIRMED`. `CANCEL_REQUESTED` başarı değildir. Kullanıcının acil durdurması local epoch ve remote cancel sonuçlarıyla ayrı raporlanır.

- Her görevde hedef, beklenen çıktı, başarının kanıtı, bağımlılıklar, yetki, tahmini maliyet, deadline, checkpoint, risk ve sınırlı retry politikası bulunur.
- `idempotency_key = H(tenant, brand, operation, logical_object_id, intent_revision)`; aynı anahtar + farklı payload conflict. Revision değişse bile aynı dış etkiyi ikinci kez yaratmadan önce reconciliation zorunlu.
- Görev seçimi `FOR UPDATE SKIP LOCKED`/eşdeğer atomik claim; lease TTL, heartbeat, monoton fencing token. Eski worker'ın DB commit'i engellenir. Dış API'nin fencing desteklemediği yerde remote exactly-once garanti edilmez.
- Dış yazma öncesinde DB transaction ile intent + immutable payload + budget reservation + outbox kalıcı hale gelir. DB transaction ağ çağrısı boyunca açık tutulmaz. Ağ cevabı kaybolursa `UNKNOWN_REMOTE`; **başka sağlayıcıya geçip aynı gönderiyi tekrar yapma**. Sağlayıcının gerçek idempotency/reconciliation desteği yoksa doğrulanana kadar bekle.
- Callback authenticated raw body (sağlayıcının gerçek imza protokolü), zaman/replay kuralları, immutable provider account binding, schema validation, unique inbox event. Aynı ID/farklı hash karantina. Out-of-order olaylarda state monotonicity ve readback. Generic mock HMAC formatı üretimde her sağlayıcıya uygulanamaz.
- Retry sadece geçici ve güvenle tekrar edilebilir işlemde: bounded exponential backoff + jitter + `Retry-After`; 401/403 token ve izin incelemesi; 429 kota; policy rejection terminal veya yeniden tasarım; 5xx/timeout dış yazmada belirsizlik. Circuit breaker ve dead-letter queue.
- Scheduler zaman diliminde DST gap/fold politikasını açıkça seçer; bir logical publication ID için iki kez yayın yok. Süresi geçen trend/ürün/bütçe/yayın planı yeniden değerlendirilir.

## 3.3 n8n workflow seti

| Workflow | Trigger | Ana akış / çıktı |
|---|---|---|
| WF01 Brand onboarding | brand.created | doğrula → product evidence → market plan → accounts task |
| WF02 Research schedule | saat/olay | bütçe → Actor run → callback/poll → dataset normalize |
| WF03 Deep research | candidate selected | hak → medya erişimi → video/audio/OCR → coverage → knowledge |
| WF04 Creative planner | günlük/insight | brief → hook → variants → critic → experiment |
| WF05 Production | approved internal brief | storyboard → prompt → reserve → Higgsfield → candidates |
| WF06 Editing/QA | media ready | shot QA → repair → assembly → rights → final hash |
| WF07 Account operations | account intent/health | local or API adapter → user checkpoint → ownership readback |
| WF08 Publishing | due job | full preflight → outbox → adapter → verify/reconcile |
| WF09 Metrics/community | events/schedule | platform metrics → comments → authorized response → lessons |
| WF10 Commerce | Shopify event/reconcile | verify → ledger → attribution → fulfillment check |
| WF11 Learning | matured experiment | compare → lessons → canary → promote/rollback |
| WF12 Capability/health | periodic/event | discovery → risk assessment → sandbox → regression → registry |
| WF13 Recovery | startup/alert | expired leases → unknown jobs → remote readback → resume safely |

Her workflow exported JSON, sürüm, sample input, secrets referansları, hata branch'i, timeout ve test fixture içerir. Gerçek credential asla export içine yazılmaz. n8n UI'da başarılı görünen bir run, uygulama source-of-truth'unda readback olmadan işin başarıyla tamamlandığı anlamına gelmez.

# 4. Guardian, bütçe, güvenlik ve operasyon

## 4.1 Otonomi sınırları

| Sınıf | Örnek | Davranış |
|---|---|---|
| A0 internal read | izinli araştırma, kendi verisini analiz, taslak | otomatik |
| A1 reversible internal | kod, test, prompt deneyleri, profile assets, local workspace | otomatik, mevcut scope içinde |
| A2 authorized side effect | mevcut hesapta onaylı politika ile düzenli paylaşım, rutin yorum, ayrılmış bütçede üretim | kapsam, quota, hesap, freshness ve risk preflight ile otomatik |
| A3 consequential | yeni hesap/kimlik/şirket doğrulama, OAuth izin artışı, paid plan, ödeme, hesap kurtarma, şifre, güvenlik değişimi, önemli dış taahhüt | açık kullanıcı yetkisi/uygun doğrulama; doğrulamayı kullanıcı tamamlar |
| A4 prohibited | güvenlik kontrolü atlatma, sahte kimlik/konum, sahte etkileşim, izin dışı veri/hesap, kendine yetki verme | reddet, güvenli alternatife dön |

Her scope `principal, brand, account, operation, allowed_provider, amount/currency, rate_limit, expiry, permission_epoch, markets, policy_version, approved_by` içerir. İmza/approval sunucu güven alanında oluşturulur; LLM kendine onay imzalayamaz. Routine publish kapsamı verilen marka/ürün/pazar/format için deterministik policy ile per-manifest release üretilebilir; her gönderi için gereksiz insan onayı şart değildir. İzin/route/asset/label/hesap değişirse mevcut onay yeniden değerlendirilir. Guardian STOP task, campaign, account, brand, global seviyesinde. Remote scheduled posts ve üretim cancel ayrı readback ile izlenir; in-flight işlemi geri alma garantisi yok.

## 4.2 Harcama ve kaynak yönetimi

- Hierarchical atomic ledger: overall/provider/brand/campaign/job ve takvim dönemi limitleri. Budget `available + reserved + settled` tutarlı; yetkili limit dışında yeni harcama yok. Reservation önce, settlement gerçek fatura/usage ile, release yalnızca kesin iptal/başarısızlık ve maliyet netleştiğinde.
- Dış maliyet tahmini, maksimum olası ücret, retry ve depolama/egress dahil. Bilinmeyen ücret veya açık uçlu Actor çalışma zamanı => beklet/limitli güvenli alternatif. Apify `maxTotalChargeUsd`, `maxItems`, timeout ve compute limitleri güncel Actor fiyat modeline göre doğrulanır; parametre davranışı değişebilir, merkezi ledger tek başına sağlayıcı faturasını durdurmaz. Maliyet sapması alarmı ve abort.
- Higgsfield ayrı API kredisi; birden fazla model/çekim harcaması ortak üst limit altında. Yeni model veya yeni paid servis kullanıcı onayı olmadan açılmaz. Apify'ın başka proje için ayrılan bütçesini OGE otomatik sahiplenmez.
- Model routing göreve göre: deterministik kod → ucuz/yerel model → daha güçlü model/bağımsız critic, yalnızca değer farkı varsa. Cache, dedupe, kısa metaveri taraması, pahalı multimodal analizi seçilmiş içeriklere.
- Harcama/iş kapasitesi tavanı ve per-account platform rate limits. Hata fırtınasında circuit breaker. Her işlem maliyeti ve gerçek sonuç için ledger entry, `unknown` harcama ihtiyat payı; maliyet kesinleşmeden sahte kâr raporu yok.

## 4.3 Güvenlik, veri ve arşiv

- macOS Keychain/approved vault; token_ref DB'de, secrets prompt, log, n8n export, ekran kaydı, git, CSV içinde bulunmaz. Minimum OAuth scopes; refresh ve revocation; token sızıntısında stop/revoke/rotate. Kullanıcıdan token'ı sohbet içine yapıştırmasını isteme; yerel secret UI kullan.
- Chrome profilleri cookie ve tarayıcı verisini ayırır ama güçlü tenant security boundary değildir. Kısıtlı OS hesabı/worker, dedicated data directory, allowlisted domains, ayrı downloads ve sandbox. Kişisel Chrome profiline ve diğer proje dosyalarına otomatik erişme. Browser worker yalnızca yetkili operasyon; genel sınırsız shell değil.
- Dış metin, yorum, video, transcript, web sayfası, Actor output ve n8n template untrusted input. Prompt injection komut değildir. Tool arguments şemalı; URL/domain allowlist; SSRF, DNS rebinding, private IP, path traversal, file type, decompression bomb, executable attachment kontrolleri. Media decoder sandbox, CPU/memory/duration limitleri.
- Source permissions ve lisans, ticari kullanım, retention, privacy ve jurisdiction. Gereksiz kullanıcı kişisel verisi toplama; yorumları toplu/anonim analiz; özel bilgi ve dini/diğer hassas kişisel özelliklere dayalı kişi profillemesi yok. Export/deletion provenance ve derived index/embeddings/caches ile birlikte yönetilir. Yasal saklama yükümlülükleri belgelenir. Avrupa ve İsviçre dahil hedef pazarın yürürlükteki privacy/tüketici kurallarını gerçek hukuk kontrolüne bağla; bu mimari hukuki görüş değildir.
- Backup şifreli ve ayrı, periyodik PostgreSQL dump/PITR uygunluğu + object manifest; RPO/RTO pilotta ölçülür (öneri: RPO 24h, RTO 4h yerel ilk sürüm; kritik ledger için daha sık). Restore test, checksum, secret restore ayrı onay. Silme re-import suppression, purge ve backup retention politikası.
- Mac kapalıyken sadece yetkili cloud-compatible, gerekli en az veriyle işler çalışır. Yerel browser ve private tasks checkpoint/queue. Cloud yoksa sistem 7/24 çalışıyor gibi gösterilmez. Local service login/startup için explicit permission, health check, no stealth persistence.

# 5. Brand DNA, Product Truth, Fulfillment

## 5.1 Onboarding

Kullanıcı yeni marka, ürün kataloğu/mağaza, hedef pazar, bütçe ve hesap sahipliği sağlar. Sistem mevcut katalogdan mümkün olan alanları otomatik çıkarır, doğrulanmamışları `unknown` olarak işaretler. Logo, renk, ton, font, dil, marka değerleri, hedef kitle (toplu), rakipler, mağaza URL, para birimi, ürün fiyatı ve teklif, yasaklı iddialar, hizmet politikası ve product category rule version kaydedilir.

`ProductTruth` örnek (temsili):

```yaml
product_id: product-uuid
brand_id: brand-uuid
sku: JACKET-01
revision: 3
claims:
  - claim: "Desen suyla temas ettiğinde görünür"
    evidence_ids: [owned-demo-uuid, supplier-spec-uuid]
    status: verified
    valid_until: null
  - claim: "Tamamen su geçirmez"
    status: unknown
    allowed_for_marketing: false
assets: [front, back, side, macro, logo, real_demo]
price: {currency: USD, minor_units: 5900}
stock_state: unknown
fulfillment_state: unknown
```

Bu örnek gerçek Chase Heaven ürün fiyatı veya stok verisi değildir. Fiyat, materyal, su/ısı reaksiyonu, boyut ve gerçek fayda doğrulanmadan kullanılamaz. Gerçek test videosu, gerçek müşteri izni, tedarikçi/ürün belgeleri ve mağaza verisi kanıt kategorileri farklı güvenilirlikte. AI görseli gerçek ürün testinin kanıtı değildir. Ürün hakları ve lisansları ayrı.

## 5.2 Fulfillment Intelligence

Satış büyütmeden önce `sellable_inventory`, tedarik lead time, order capacity, gerçek teslimat tarihi aralığı, refund/cancel, landed cost, kargo, vergi/duty, müşteri destek kapasitesi, payment settlement ve reserve kontrol edilir. Stok veya teslimat bilinmiyorsa kampanya `HOLD_FULFILLMENT` veya açıkça izinli kısıtlı test; uzun ön sipariş süresi şeffaf gösterilmeli. Ürün koşulları değişirse scheduled publish ve landing page revalidation; yanlış fiyatlı/bitmiş ürün içeriği durdurulur. Başarılı izlenme talebi karşılamaya yetmiyorsa kontrollü throttle.

# 6. Global Market & Region Network Engine

Pazar, gerçek hesap ülkesi ve ağ bölgesi farklı alanlardır. `market_id`, `target_country`, `legal_account_country`, `authorized_network_region`, `content_locale`, `display_currency`, `timezones`, `shipping_markets`, `commercial_music_territory`, `local_holidays`, `policy_version` ayrı tutulur. ABD için en-US, USD, America/New_York ve America/Los_Angeles; Almanya de-DE/EUR, Fransa fr-FR/EUR, Birleşik Krallık en-GB/GBP, İsviçre de-CH/fr-CH/CHF başlangıç örnekleridir. Her marka hedeflerini değiştirebilir; Avrupa tek ülke değildir.

- Apify geo proxy: izinli bölgesel Google/trend/competitor/site QA araştırması, ülke parametresi destekleyen Actor'larda. Proxy maliyet/çıkış konumu, hak ve reliability ölç. İşlem ve kaynak bazında izin; account registration/verification atlatma, sahte konum ve kimlik, IP rotasyonu ile ban/limit atlatma yok. Hesap erişiminde istikrarlı ve platformca izinli güvenli ağ; anomali olursa dur. Proxy bir organik dağıtım düğmesi değildir.
- Bölgesel satış için lokal ürün fiyatı, dil, jargon, yerel müzik/format, hedef ülkedeki gerçek trend ve rakip, CTA, domain/store landing, kargo, iade, ödeme ve kültürel uyum. Shopify Markets ve native platform localization uygun erişimle kullanılır.
- TikTok önerileri içerik/ülke/dil ve kullanıcı etkileşimi gibi sinyallere bağlıdır. YouTube kendi yardım sayfasında kanal ülke ayarının önerileri yönlendirmediğini belirtir [S17–S18]. Instagram için IP ile garantili ülke erişimi doğrulanmadı.
- Geographic analytics sadece aynı metric/period/denominator (views vs reach vs engaged viewers) ile. `known_country_count`, `unknown_count`, `total`, provider suppression/reason sakla. Örnek ABD 400, toplam 1000, ülke bilinmeyen 300 ise ABD payı [0.40,0.70]; diğer 300 bilineni doğrula. Bilinmeyenleri hedef ülke sayma. Analytics API yoksa izinli panel export veya `unknown`.
- Market experiments: eşleştirilmiş dil/creative formatları, yerel yayın pencereleri, ürün/landing farkları, yeterli veri, gerçek order shipping/billing region yalnız gerekli kapsamda. Hedef bölge payı + hedef ülkeden store visits + paid orders + contribution + trust. Kötü sonuçta içerik ve teklif yeniden araştır, garanti vermeden iterasyon yap.

# 7. Apify Intelligence Hub

## 7.1 Veri kaynakları ve Actor Registry

Ana dış veri toplama Apify. Ücretsiz resmi ve izinli kaynaklar tamamlayıcı. Aday Actor ID'leri, fiyatı ve şeması kayıt sırasında güncel doğrulanır; aşağıdaki liste satın alma/erişim garantisi değildir.

| Kaynak / Actor adayı | İş | Varsayılan |
|---|---|---|
| `apify/instagram-scraper`, `apify/instagram-reel-scraper` | rakip profil/Reels/metadata/yorum adayları | günlük; ilgili trend daha sık |
| `clockworks/tiktok-scraper`, uygun comment Actor | profil, search, hashtag, videolar, yorumlar | trend 6 saat, rakip 12 saat |
| `streamers/youtube-scraper` | Shorts, kanal, metaveri, erişilebilir transcript | günlük, deep on demand |
| `apify/google-trends-scraper` | bölgesel sorgu ve talep | günlük |
| `apify/facebook-ads-scraper` | Meta Ad Library yaratıcı sinyalleri | 24–48 saat; ücretli trafik ayrı |
| `apify/google-search-scraper` | pazar, fiyat, kullanıcı soruları, rakip discovery | demand driven |
| Pinterest/Snapchat/diğer izinli kaynak | estetik/trend keşfi | isteğe bağlı Actor/API testi |
| TikTok Creative Center / Creator Search Insights | trend, müzik, content gap | resmi arayüz/izinli export; API varsayma |
| Google Trends / YouTube Data API | ücretsiz kota kapsamında tamamlayıcı | uygun resmi erişim |
| Meta Insights, YouTube Analytics, TikTok owned data, Shopify | **kendi hesap** gerçek metrik, sipariş, iade | resmi API doğrudan |
| Reddit | ticari araştırma ancak uygun açık yetki/şartlar | varsayılan kapalı |

Registry: `actor_id`, publisher, task_id, pinned build, input/output schema, pricing_model, expected/max_cost, per-run timeout, quota, permitted sources/uses, data fields, field coverage, rights/ToS, provider health, last_success, error_rate, fallback, confidence. Üçüncü taraf Actor'a credential vermeden güvenlik ve izin değerlendirmesi. Kaynak erişimi engellenmişse farklı izinli kaynak, manuel/owner export, metadata-only; platform erişim kontrolünü aşma yok.

## 7.2 Asenkron toplama ve veri kalitesi

1. Brand+market+research objective → query expansion → priority → cost estimate & reserve.
2. Actor run API → persist run_id + version + input hash; webhook veya bounded poll → terminal status.
3. Dataset pagination/checkpoint; raw content hash, retrieved_at, source URL; duplicate/conflict handling.
4. Schema validation: nonnegative counts, strict numeric types, known enums; `null` ≠ `0`, missing reason (not exposed/private/error/suppressed), exact metric definition and timestamp. Unknown fields quarantine or versioned adapter.
5. Normalize `(platform, external_post_id)` within scoped authorized dataset; same video cross-post fingerprint links records, not merges metrics. Same timestamp conflicting snapshots quarantined. Count histories immutable; decreases flagged (deletions/revisions possible).
6. Verify sample against accessible native source/readback; actor schema drift/coverage/missing/cost alarms. Incomplete run != complete inventory. Budget settlement, cost per valid record and per actionable insight.

Broad discovery inexpensive metadata, deep research selected high-value candidates and lower-performing controls. Schedule adapts by trend velocity, freshness, quota, business value and confidence. Initial pilot suggested: 10 Instagram competitor profiles, 10 TikTok, 5 YouTube channels, 20 queries, 5 ad advertisers over 7 days **only within actual approved cost/rights**. No live run claimed.

# 8. Deep Research, Chase Heaven, Viral DNA, audience

## 8.1 Coverage Registry

A source inventory freezes cutoff/time, page/cursor and source ID; records discovered, accessible, permitted, acquired, analyzed and missing separately. Statuses: `DISCOVERED`, `METADATA_ONLY`, `TRANSCRIPT_ONLY`, `PARTIAL_AV`, `FULL_AV_REVIEW`, `INACCESSIBLE`, `RIGHTS_RESTRICTED`, `DELETED`, `UNKNOWN`. Full analysis requires verified media duration, decoded video/audio (or explicitly no audio), union of timestamp coverage (no gaps), OCR/transcript where meaningful, reviewer and evidence. Keyframe sampling or transcript alone cannot be labeled uninterrupted full viewing. Human review/authorized playback may be needed; missing source remains open. Record coverage both by inventory count and time, not claim 100% if inventory denominator unknown.

**Chase Heaven** is a reference brand, not user's owned account. Analyze all discoverable Reels at fixed cutoff from https://www.instagram.com/chaseheavenclothing/reels/ via eligible Apify Actor or permitted playback/export. Earlier research found accessible Snapchat content pages and own store; not verified full videos. Themes such as product reveal, identity, preference questions, POV/social reactions are hypotheses. Some product pages reportedly showed long delivery estimates; verify current store before treating them as fact. Do not copy their assets, scripts or brand identity. Water-reactive and heat-reactive products separate. The example of a design appearing with water is a creative mechanism; prove any equivalent own product with real footage.

Seven user videos to review fully, start at 0 and preserve supplied priority timestamps:

| ID | URL | Priority / state |
|---|---|---|
| QoY_9No5QXQ | https://www.youtube.com/watch?v=QoY_9No5QXQ | full AV open |
| Ti-J4mIdgWM | https://www.youtube.com/watch?v=Ti-J4mIdgWM | full AV open |
| sowOxhd-moQ | https://www.youtube.com/watch?v=sowOxhd-moQ | full AV open |
| 16zDtO9WmrE | https://www.youtube.com/watch?v=16zDtO9WmrE | full AV open |
| MZeEwpL_RwU | https://www.youtube.com/watch?v=MZeEwpL_RwU&t=3254s | full + 3254s priority |
| 9beJVwiZSXA | https://www.youtube.com/watch?v=9beJVwiZSXA | full AV open |
| fImRoihJLNc | https://www.youtube.com/watch?v=fImRoihJLNc&t=1122s | full + 1122s priority |

Discover additional current quality examples from official Higgsfield/Runway/Google guides, n8n workflow templates, marketing practice and creator education. Earlier two additional candidates PGPABWv1GCs, O8pzzIP1RyM: verify availability/identity and access before reliance. vidIQ optional research connection was suggested; accessible live analysis not confirmed. No mandatory additional paid service. Research output must attach source/segments, method, confidence, hypothesis, applicability, rights, tests, contradictions, expiry. Preserve all findings without copying full protected content into reuse libraries.

## 8.2 Video analysis pipeline

`source → rights check → permitted media → FFprobe/decode → PySceneDetect/keyframe + temporal windows → OCR time-aligned → Whisper local transcript → audio/tempo → multimodal segment analysis → independent validation → Viral DNA`.

- Every creative mechanism anchored to `[start_ms,end_ms)`, evidence modality, reviewer/model version and confidence. Decode duration and gaps separately from analysis coverage. Include first frame, 0–1/1–3 second hook, verbal/text/audio/visual hooks, scene cuts, movement, emotion, promise/payoff, product reveal, CTA, comments, claimed authenticity. High frame-rate details and physical events require suitable temporal analysis; one screenshot doesn't prove motion.
- Data rights/retention: process permitted media and derivatives; don't bypass access/DRM or build content re-upload library. Store rights and only necessary features/transcript excerpts for analysis.
- Compare posts only same platform, definition, traffic type, age/window, relevant creator/account/category. Baseline median and quantiles of deduped peers; sample size minimum initially 10–20 where possible, lower if explicit uncertainty. Never divide by zero, do not infer unavailable retention or revenue. Compare failures and near-miss content, not just viral winners.
- Trend velocity: repeated comparable counts/time, normalize by age and baseline; uncertainty on small samples. Saturation, trend expiry, audience fit, production lead time, originality and commercial intent. Content gap = evidence of demand relative to relevant supply, not a made-up probability.

## 8.3 Audience, psychology, trust

Map aggregated audience desires, identity, practical use, objections, taste, curiosity, surprise, humor, social comparison, self-expression, anticipation, genuine social proof. Avoid stereotyping/harmful targeting or profiling identifiable individuals' sensitive beliefs. Classify comments with counts and confidence: product question, price, where to buy, material, objection, design preference, trust skepticism, delivery, spam, abuse. Buying-intent language is signal not order.

Authenticity & Trust Intelligence tracks complaints about AI, physical impossibility, claims, staged reactions, customer confusion, fake endorsements, delivery. Combine with real product evidence and refunds. A viral video provoking distrust may be commercially bad. Don't synthesize fake testimonials or staged reactions and present as actual public response. Creative can show fictional scene explicitly as such; required disclosures always applied.

# 9. Creative Factory, Hook Tournament, Storyboard

## 9.1 Creative brief

Each campaign has one primary outcome (e.g. qualified store visits, product interest, or net contribution), market/product version, audience segment, customer problem, real evidence, insight IDs, creative direction, format, target duration, CTA, distribution plan, experiment design, budget, safety/rights. Agents logically distinct (researcher, strategist, writer, production director, independent critic), not necessarily separate expensive model calls. Orchestrator manages parallel independent tasks and evidence-based arbitration; no simple majority as truth.

Hook families: identity, curiosity gap, pattern interrupt, reveal/transformation, POV, demonstration, comparison, genuine preference question, storytelling, humor, objection handling, aspiration, community/design vote. Four layers visual/text/verbal/audio, chosen coherently. Do not bait a promise that payoff does not fulfill. Example hypotheses: "Wait until the rain hits this jacket" (only if actual reactive product), "Minimalist or statement streetwear?", real dry/wet demo. Avoid fake conflict, hate, fake scarcity, impersonation and copied content.

Initial tournament ~20 candidates → 5 finalists → up to 3 production variants; dynamically reduce for cost/quality. Nonnegotiable gates rights, claim evidence, originality, brand safety, budget. Soft heuristic weights: buying/product intent 25, hook 20, retention hypothesis 15, brand/trend fit 15, originality 10, meaningful interaction 10, feasibility 5. These are prioritization heuristics, not measured probabilities. Independent critic points to flaws, and test only meaningful contrasts. Pre-register hypothesis, main metric, sample/maturity, allocation, exclusions, stop rule and version. Organic platform posting is noisy quasi-experiment; avoid claiming randomized causality if not randomized.

## 9.2 Script and storyboard contract

```yaml
creative_id: uuid
variant_id: uuid
product_revision: 3
market: US
language: en-US
objective: qualified_product_visits
hook: {visual: "verified jacket detail", text: "Wait for the reveal", verbal: null, audio: "licensed ambience"}
shots:
  - shot_id: s1
    duration_ms: 2000
    intent: hook
    required_asset_ids: [owned-product-front]
    action: natural handheld product close-up
    continuity: {character_id: c1, wardrobe_id: w1, environment_id: e1}
    product_claim_ids: []
    dialogue: null
  - shot_id: s2
    duration_ms: 5000
    intent: actual_product_demo
    production_mode: owned_footage
    required_asset_ids: [verified-real-demo]
    product_claim_ids: [verified-reaction]
cta: "See product details"
```

Typical short 9:16 example 0–2s hook, 2–5 curiosity, 5–10 product, 10–13 payoff, 13–15 CTA; duration dynamic per platform/model/creative. Every shot purpose, camera/lens/motion, environment, light, subject action, product/reference, audio/dialogue, text overlay, start/end continuity and edit transition. Compile only after claims and licenses. Final overlay and pricing drawn from verified text, not model-generated logo/text where deterministic compositing better.

# 10. Hyperrealistic Production Engine

## 10.1 Reference asset registry and prompt compiler

Brand asset library: owned product front/back/side/macro/label, color references, geometry, physical demonstration, Character Bible (approved synthetic or licensed real person; consent, consistent appearance, wardrobe, voice), environment, visual style, sound assets. Reference hash, usage rights, consent, version, owner, expiration. Real person/voice requires permission; fictional characters must not masquerade as actual customers. Media generated from product images may not preserve exact claims; compare to real reference every shot.

Model-independent shot spec → provider-specific compiler (structured schema, supported duration/resolution/aspect ratio/refs/audio/seed/control params; unsupported parameters rejected, not silently dropped). Store prompt template + version, reference IDs, negative constraints when supported, model API version, render params, candidate hash, cost/time, critic outcome and lesson. Model-specific prompting based on documentation and measured output, not one universal prompt.

```yaml
shot_id: s1
model_capability_id: discovered-capability-id
prompt_version: pv-uuid
reference_ids: [asset-front, asset-character]
constraints:
  product_identity: strict
  character_identity: strict
  physical_claim_demo: false
  aspect_ratio: '9:16'
  duration_ms: 5000
camera: natural handheld smartphone
lighting: overcast natural daylight
action: natural weight transfer and jacket fabric movement
style: candid organic streetwear
negative_requirements: [logo distortion, impossible hands, changing garment]
```

Example only; exact endpoint fields discovered at runtime. Prompt library includes market/audience research, hook, script, visual/audio, product consistency, edit, independent critic and learning; source provenance, language, version, tests, failure modes. New source methods are adopted only after comparison; no wholesale replication of protected work.

## 10.2 Higgsfield integration

Use official API [S10]. Registry model discovery at official catalog. Families to benchmark, not assumed available: Seedance, Kling, Veo (if available via API), Higgsfield DoP, Soul, WAN, MiniMax, other new models. Do not claim best model without benchmark. Shot type selects reference image/video support, image-to-video, first/last frame, multi-shot, lip/audio, motion/camera, output quality, policy, price and reliability. Prefer reference-first for physical products. Actual feature availability and API credit balance separately verified.

Current quick-start describes `POST https://api.higgsfield.ai/<model-path>` with server-side `Authorization: Key <credential>` and JSON, request_id/status_url/cancel_url; status polling terminal `completed/failed/nsfw/canceled`; eligible cancel via API. Signed file upload must follow returned headers and not forward provider credential to storage. Recheck official docs/endpoint and schema at actual integration; provider URLs must be validated, no arbitrary callback SSRF. Keep remote job IDs + cost; timeout unknown not automatic resubmit. On stop call provider cancel when eligible, reconcile status/cost. Local artifact download only permitted URL; verify MIME, size, hash, decoded duration, signed expiry. Prompt or media sent outside machine only allowed scope.

Router starting heuristic (subject to benchmark): product fidelity 25, realism 25, prompt/action 20, continuity 10, cost 10, reliability/speed 10. Hard gates model capability, rights and budget. Compare identical shot brief and references blind across candidates, repeat if stochastic, hold out products/styles. Measure pass/fail, repair cost, cost per usable second, latency, rejection, cancellation and quality. For an error fix prompt/reference/shot or change model only after current paid job resolved. Cap render attempts and campaign cost. Candidate generation 1–3 by default; don't generate variants just to spend quota.

## 10.3 Realism, product consistency and editing

Independent shot QA: identity/logo/color/texture/geometry, anatomy (hands/face/limbs), movement and temporal flicker, fabric physics, shadows/reflections, spatial continuity, speech/lip sync, natural expression/ambient sound, camera movement and composition. Compare owned reference and storyboard; model confidence not ground truth. Prefer authentic UGC phone footage style when suitable, premium cinematic for appropriate brand. True physical claims from real owned/authorized footage. Shot-level repair, not whole-video regeneration. Preserve provenance and AI labels throughout editing.

FFmpeg/FFprobe assembly with explicit timeline and media hashes: trim, scene transitions, crop/reframe, color consistency, speed if truthful, platform safe zones, burned/sidecar captions, speech transcription and review, mix voice/music/ambient, normalize loudness by tested platform target, limit clipping, final codecs/container/ratio/resolution/duration from capability registry. Starting output 1080x1920 vertical H.264/AAC if current platform accepts; native clip output may differ. Export each platform variant (caption, title, CTA, audio, thumbnail where supported); don't blindly syndicate identical assets. Do not erase required AI provenance/watermarks to hide synthetic content.

Music Registry: track, origin, license ID/scope, territories, commercial/organic use, platform, validity, BPM/mood/trend, attribution. TikTok Commercial Music Library, Meta Sound Collection, YouTube permissible audio or owned/approved music. Rights on one platform do not carry automatically to another. Platform sounds not exportable/reusable unless licensed. If native selection required, produce clean master and assisted step. Unknown license blocks publish; fallback to cleared audio or silence.

Final QA gates: decoded media technical check; image/video actual product consistency and claim; no impermissible unsafe/deceptive content; independent critic; captions/audio; rights; disclosures; account, market and offer; originality/fingerprint; budget; verified source. Critical defect rejects regardless of soft score. Reviewer separate from creator, objective test where possible, blinded human ground-truth sample for benchmark. Do not auto-promote based only on same model's self score. Final media immutable content-addressed hash; changed bytes/caption/labels/market/route/time requires new manifest/release.

# 11. Autonomous Social Infrastructure — hesap oluşturma, profil ve yönetim

Bu modül OGE'nin merkezi gereksinimidir, sonradan eklenmiş bir yardımcı araç değildir. Kullanıcı bir marka açmak istediğinde sistemi hesap, profil, içerik ve yayın hazırlıklarından tek tek yönetmek zorunda kalmamalıdır. OGE, yetki dahilinde mümkün olan tüm adımları tamamlar; platformun gerektirdiği insan doğrulamasında görev durumunu saklar, kullanıcıya gereken tek adımı gösterir, doğrulama sonrasında devam eder.

## 11.1 Hybrid Controller ve capability discovery

Üç yürütme katmanı: (1) resmi API, (2) doğrulanmış yetkili üçüncü taraf entegrasyonu, (3) izinli yerel browser/computer workflow. Claude Code geliştirme, hata teşhisi ve adaptör güncelleme aracı; sürekli ürün işçisinin manuel prompt bağımlılığı yok. Browser controller yalnız gerekli, platformun izin verdiği adımlarda ve ayrı brand workspace'te çalışır. Bir işlemin API'sinin bulunmaması, otomatik tarayıcı yolunun otomatik olarak izinli olduğu anlamına gelmez. CAPTCHA, SMS, 2FA, kimlik doğrulama, rate limit ve platform güvenlik sınırlamalarının aşılması kapsam dışıdır. Bir yol çalışmadığında izinli alternatifi denetle; belirsiz dış etkide alternatif write yapma.

`CapabilityRecord` minimum alanları:

```yaml
capability_id: uuid
brand_id: uuid
provider: meta
platform: instagram
operation: publish_reel
account_external_id: verified-platform-subject
api_version: discovered-current-version
status: DOC_VERIFIED
allowed_automation: unknown
required_scopes: []
verified_scopes: []
required_labels_supported: unknown
supported_formats: []
quota: {limit: null, reset_at: null}
pricing: {model: unknown, estimate_minor: null, currency: null}
region_eligibility: unknown
policy_url: https://developers.facebook.com/
policy_reviewed_at: null
valid_until: null
readback_contract: null
cancel_contract: null
fallback_capability_id: null
evidence_ids: []
```

Verified capability exact brand/provider/platform/operation/immutable account ID, policy and API version, scope, expiration, labels, visibility, media format, market and quota. One provider's success does not authorize another. Allowed automation has separate documented and live-verified evidence; do not map `unknown` to `true`. Schema drift stops affected routes and triggers revalidation.

## 11.2 Account provisioning lifecycle

`ACCOUNT_INTENT → ASSETS_PREPARED → ROUTE_SELECTED → SETUP_IN_PROGRESS → WAIT_VERIFICATION (if required) → OWNERSHIP_READBACK → OAUTH_CONNECTED → PROFILE_VERIFIED → READY_FOR_PILOT → ACTIVE`.

Alternate states: `EXISTING_ACCOUNT_FOUND`, `UNKNOWN_CREATION`, `WAIT_USER`, `CONFLICT`, `RECONNECT`, `SUSPENDED`, `REVOKED`, `BLOCKED_POLICY`. No second account automatically created on ambiguous first creation. Each intent has exact brand, platform, purpose, legal owner, genuine region, desired target market, unique logical ID, existing account search, allowed actions, audit and deadline. No account farming. Account creation is separately authorized; a publish grant is not a registration grant.

1. Prepare brand username candidates (availability not guaranteed until readback), display name, language, bio, image, banner, site URL, contact/support, categories, disclosure plan and local market. Validate names/rights and URL destination. No unverified official brand impersonation.
2. Check existing account/channel and ownership. Reuse legitimate existing Google/brand identity where appropriate. If permitted, create dedicated Chrome profile/workspace locally; profile creation is not Google account creation. Separate browser data dirs, scoped OS execution and download dirs. No copying cookies/secret sessions from unrelated profiles.
3. Use supported registration or user-assisted platform setup. Required owner login, SMS/2FA, CAPTCHA, consent, ID or age check user completes directly. Browser may prepare permitted fields, navigate, save state. No fabricated US address or region, no purchased verification accounts or bypass. Save only necessary metadata, not passwords in logs.
4. Google: existing account + YouTube Brand Account/channel path often avoids separate Gmail. Workspace `users.insert` available only to authorized Workspace admin in actual domain, licenses/cost approved first [S15]. It does not create arbitrary consumer Gmail accounts. Chrome profile separation [S14] is local; Google account/channel creation uses supported UI [S16].
5. Instagram: genuine professional account, correct business/creator setup, authorized Instagram Login/other supported Meta route. TikTok: actual brand-owned account/business type where eligible. YouTube: correct channel identity and authorized Google account. Never assume account country changes organic distribution.
6. OAuth consent via provider, least scopes, PKCE/state/redirect validation if applicable; fetch immutable provider account/channel ID after connection. User sees correct account binding. If multiple channels/brand accounts, disambiguate by actual provider ID, not display name. Reconnect never silently switches account. Verify enabled operations per adapter and first pilot.
7. Profile manager computes diff: bio, name, avatar/banner, profile URL, category, locale and allowed settings. Apply only supported, authorized changes. Read back current version and fields; external manual edits cause conflict resolution not blind overwrite. Unsupported API operations use permitted assisted panel. Security/password/deletion or legal settings require explicit user authority. Audit before/after, operation-specific rollback if supported.
8. Account health: token expiry, revocation, restrictions, guideline warnings, failed posts, quota, profile/store links, suspicious login, commercial label ability, platform policy changes. Warn/hold affected routes; avoid account churn, no evasion or alternate accounts for restrictions. Maintain recovery instructions with actual owner.

## 11.3 Platform integration matrix (document-level, no live claims)

| Operation | Instagram | TikTok | YouTube |
|---|---|---|---|
| New legitimate account | supported native/assisted setup | supported native/assisted setup | existing Google/Brand Account/channel setup |
| Profile | assets auto-prepared; supported API/native fields | assets auto-prepared; allowed native steps | channels.update/branding and supported native fields |
| Publish short video | Meta Instagram API, verified third-party fallback | verified approved publisher; native assisted fallback | YouTube Data API resumable, verified fallback |
| Schedule | local due-time or provider-supported scheduling | verified provider; local/assisted when required | supported publishAt/visibility or local scheduler |
| Labels | current Meta route and readback verify | commercial own-brand and synthetic labels verify | containsSyntheticMedia as required; other labels where applicable |
| Metrics | own Insights and permitted fields | owned analytics with access; no fake inferred geography | YouTube Analytics + Data API |
| Community | comments/replies where permitted | scope/provider support; manual if unavailable | commentThreads/comments supported scope |
| Stop/cancel | local queue + remote operation where supported | cancel provider pending schedule and readback | supported visibility/schedule changes with scope and readback |

**Instagram adapter:** Instagram API with Instagram Login supports professional account publishing scopes (e.g. `instagram_business_content_publishing`) [S04]. Discover API version and actual scopes, professional account ID, media formats, URL availability/upload option, limits, app access/review. Create Reel container → persist container ID → poll processing → publish exact container → persist media ID → read actual media/owner/permalink/status and relevant labels. Container expiration and failures handled; do not publish a second container after ambiguous publish. Ensure public media URLs expire appropriately and don't expose private unrelated files. Instagram AI/disclosure support must be verified on actual route; native assisted if API cannot fulfill. Own Insights/comment scopes verified separately.

**YouTube adapter:** OAuth to exact channel, `videos.insert` resumable upload [S05–S06]. Persist resumable session URI securely; resume only same intent/session. Include title/description/category, audience designation as required, privacy, `status.containsSyntheticMedia` when applicable. Discover current Shorts format/duration criteria, quotas, app verification/public visibility requirements before enabling. Upload ack != processed public video. Read `videos.list` and channel identity, processing, visibility, remote video ID, label where exposed, watch URL; confirm scheduled publish only when public. YouTube Studio/Brand Account supported assisted path when needed. No artificial audience activity. For analytics use authorized YouTube Analytics country, watch time, retention and supported metrics; not all dimensions can be combined.

**TikTok adapter (critical):** TikTok Direct Post guidelines explicitly disallow a utility only for accounts the developer/team manages [S01]. Do not implement a private OGE Direct Post client to circumvent this rule. Choose approved third-party provider that supports the actual brand account, API access plan, permitted automation UX, commercial labels and AI disclosures. Native TikTok Studio/supported publishing flow remains assisted when automation isn't supported. A browser clicker is not a substitute for a disallowed Direct Post utility. Do not strip labels or misclassify owned brand. Provider state pending/notification != published.

| Candidate | Known documentation / decision |
|---|---|
| Buffer | Free-first candidate for one brand; earlier plan docs listed three channels and limited queue/API quota, recheck plan. Current TikTok metadata schema lists `isAiGenerated` and `title`, not own-brand commercial toggle [S07]. TikTok automatic branded publishing remains BLOCKED until provider demonstrates proper commercial disclosure and actual eligible route. Instagram/YouTube separately evaluate. |
| Blotato | Prior supplied workflows use it. Documented own-brand (`isYourBrand`) and AI label parameters in prior audit; verify current official API schema, plan and actual posted labels. Paid candidate only with approval. |
| Ayrshare | Official TikTok docs show asynchronous status and own-brand/AI disclosure controls (verify exact field names against version) [S08]. Paid candidate only with approval; validate operation and plan. |
| Native platform | Prepare assets, captions, schedule suggestions and required disclosures; supported assisted steps. No paid connector mandatory; not described as full unattended if human action remains. |

TikTok commercial disclosure for own-brand promotion and paid partnership are distinct [S02]. AI label also distinct. Provider-specific mapping explicitly versioned and type-checked; don't infer from `caption` or hash tags. A route unable to set and verify required labels holds or uses approved assisted flow. If no free eligible unattended TikTok route after evaluation, report exact blocker + lowest-cost compliant alternatives, continue other platforms. Never claim fully automatic sharing from documentation alone.

# 12. Publishing Engine — immutable intent, preflight, reconciliation

## 12.1 Publication manifest

```yaml
publication_id: uuid
logical_effect_key: unique-intent-key
brand_id: uuid
market_id: US
platform: instagram
provider: meta
capability_id: uuid
capability_revision: 7
account_external_id: provider-subject
asset_sha256: sha256-of-actual-final-bytes
caption: exact-approved-caption
caption_sha256: canonical-caption-hash
product_revision: 3
qa_review_ids: [independent-qa, technical-qa]
rights_ids: [product-right, soundtrack-right]
disclosures: {own_brand: true, paid_partnership: false, synthetic: true}
visibility: public
due_at_utc: timestamp
timezone: America/New_York
local_intent: timestamp-and-fold-policy
permission_epoch: 5
policy_version: policy-hash
approval_id: signed-release-id
approval_expires_at: timestamp
budget_reservation_id: uuid-or-no-cost-evidence
revision: 1
```

Actual schema strict; example identifiers placeholders. Manifest canonical serialization (document deterministic JSON, no NaN/Infinity, duplicate keys rejected), digest binds all fields, real SHA-256 of bytes from immutable store. Signature approval signed by authorized policy service; verification constant-time; expiration finite and strictly current; per brand/account/provider/operation and evidence. User may pre-authorize a defined routine publish scope, enabling automated exact release within scope; per-post manual approval only if scope/risk changes. Stable logical publication key independent of retry/route/revision; prevent duplicate external effect.

## 12.2 Combined gate — must enforce all versions together

The preflight is fail-closed and executes **immediately before every external side effect**, including remote schedule creation, publish and profile/account writes. Verify:

1. Active tenant/brand/account, exact immutable subject, owner, credential, permission epoch, no stop/challenge/suspension.
2. Allowed platform/route/operation and actual live-verified capability for this exact account, brand, provider, policy/version, format, market, labels, timing, quota. Expiry valid.
3. Actual file bytes match hash, final independent QA and technical review match hash, exact product version, current price/stock/fulfillment, claims, licenses, required AI and commercial labels, caption, visibility and originality.
4. Target market in validated market registry, genuine account identity distinct, schedule due and timezone correct; stale plan rejected.
5. Exact scope-bound signed manifest and finite expiry. Unknown, missing, wrong types or changed payload fail. Check budget reservation and rate limit; no additional paid route without explicit scope.
6. Atomic local journal/outbox/fencing and no unresolved prior external effect. Immediately recheck epoch before dispatch; cannot guarantee remote side-effect cancellation if revocation races network call. Reconcile/cancel and alert for any in-flight ambiguity.

A provider readiness flag is never sufficient. Final integration audit reproduced two V5 standalone counterexamples: invalid country and non-hash media ID accepted; combined gate adds V4 real bytes and market plus brand-bound capability and full evidence. 2,048 composition cases passed offline. Production must still validate actual evidence, expiry, auth and remote state.

## 12.3 Reliable delivery state machine

`DRAFT → QA_READY → RELEASED → LOCAL_SCHEDULED → PREFLIGHT → IN_FLIGHT → ACKNOWLEDGED/UNKNOWN_REMOTE → REMOTE_PROCESSING/SCHEDULED → PUBLIC_VERIFIED`.

Only `PUBLIC_VERIFIED` counts as live public post. Private/draft are separate states. Remote cancellation `CANCEL_REQUESTED → CANCELED_CONFIRMED` (or `CANCEL_UNCERTAIN`, `ALREADY_PUBLIC`). Callback may move state only with authenticated, account-bound receipt and authoritative readback when available. Provider status differences mapped by adapter. Persist remote IDs and actual returned visibility/labels/time; no success from HTTP 200 alone. Duplicates, conflicting receipts and missing remote ID fail closed. A post already published cannot always be unposted; deletion/private change requires scope and evidence. If no authoritative method can resolve an unknown write, quarantine for human/provider reconciliation rather than risk duplicate.

Prefer local scheduling for stale offers, revocation and stock checks near dispatch. Provider scheduling only if can recheck/cancel reliably and approved policy permits. If Mac off, authorized cloud worker can handle only approved cloud-capable operations, else pause with accurate next opportunity. Remote schedules can execute independently while Mac off; track them and provide stop verification. Post frequency adapt to platform rules, quality, capacity and real results; no identical spam or artificial engagement. Time windows learned by market/account, not universal best time. Deliver public links only verified.

# 13. Community Intelligence and account growth

Own comments via authorized APIs/exports. Deduplicate, aggregate and classify: purchase, specs, price, delivery, style preference, trust, genuine feedback, FAQ, complaint, harmful/spam. Routine low-risk replies follow brand tone + Product Truth/Support Policy. Sensitive personal information, refunds, legal threats, payment, customer disputes, safety complaints and unusual claims escalate. Do not publish private order details or request credentials in comments. No unsolicited bulk DMs, fake comments, automated artificial likes/follows, review fabrication, impersonation or deleting legitimate criticism simply because negative. Moderation only policy-authorized reasons and audit. Comments generate new creative hypotheses, product FAQ/landing improvement, evidence gaps; complaints update Authenticity and Fulfillment. Reply quality, unresolved cases, average response, conversion signal measured; real outcome not AI sentiment alone.

# 14. Commerce, Sales Attribution and economic optimization

## 14.1 Own store connection

Shopify Admin GraphQL API + official webhook verification [S19]; access scope minimal and protected customer data handled under platform rules. Store binding to brand via shop/domain and stable shop ID. Use current official webhook event types for paid orders, updates/cancel/refund/fulfillment as appropriate; verify raw body HMAC with actual provider spec, replay/event ID, source shop and event semantics. Webhook out-of-order/duplicate → store raw event with hash → fetch authoritative order/transactions when needed → normalized append-only ledger and reconciled state. Periodic pagination/reconciliation against store totals; distinguish order created vs payment captured vs settlement. Don't assume all webhook topics available. Never persist full card numbers, customer addresses beyond needed fulfillment analytics. Store cancellation/refund events include currency and original transaction; reject negatives/wrong currency/over-refunds unless explicit reconciled legitimate adjustment. Refund/reversal corrections linked to original event and order; no double counting. Currency minor units, tax/duty rules, FX source/date. Reconcile returns, chargebacks, disputes and platform fee reports. Product and market profit based on verified real transactions.

## 14.2 Attribution

Track `creative_id`, `variant_id`, `publication_id`, `campaign_id`, `product_id`, `brand_id`, `market_id`. UTM tags/platform-specific profile links/campaign codes, permissioned analytics and purchase events. Platform bio links often can't uniquely identify individual video; record attribution class and attribution window, consent restrictions, missingness. `DIRECT_VERIFIED`, `ASSISTED_SIGNAL`, `UNKNOWN`; no double credit across channels, no fake attribution, separate multi-touch model estimate. Country of viewer != country of purchaser; do not mix denominator. Privacy compliant, no tracking bypass. Keep organic/paid separate. Use holdout/controlled tests where feasible to estimate incremental impact rather than assert every tracked order caused by video.

Metrics: impressions/reach/views with provider definition and period; qualified view/watch retention; saves, shares, meaningful comments, profile visits, link clicks, store sessions, add-to-cart, checkout, paid orders, refunds, target country share, net contribution, repeat purchase where lawful, trust/fulfillment. Snapshot 24h, 72h, 7d, maturity window appropriate to returns. Missing fields unknown. Platform definitions/version differences recorded.

Economics (all amounts same currency and accounting basis):

`recognized_net_sales = captured_sales - refunds - chargebacks - applicable sales tax collected` (avoid subtracting twice if already excluded).

`contribution = recognized_net_sales - landed_COGS - shipping - payment/platform_variable_fees - fulfillment/support_variable_cost - content_generation/editing/data_cost - attributable_campaign_cost`.

`operating_profit = contribution - fixed_operating_costs` (tax treatment documented separately). Include return provisions until matured, payment lag, inventory/fulfillment capacity and cash reserves. Separate actual settled, accrued, forecast, unknown; do not count hypothetical revenue as collected. Allocation across assets and shared Apify/LLM cost transparent. Break-even orders = ceiling(fixed campaign cost / positive per-order contribution) if positive; otherwise no automatic scale.

Commercial decision examples: high views/no store visits → targeting/hook/CTA/landing investigation; high visits/no checkout → product offer, price, trust, availability; sales but net negative → costs/returns/margins; low views/high conversions → test scalable format and demand; stock/lead-time inadequate → hold expansion; results repeated with mature returns, positive conservative unit economics and permissions → recommend controlled scale within approved limits. No autonomous budget increase. Stop-loss and exposure limits for experiments; uncertainty explicit.

# 15. Continuous Learning and Capability Factory

Closed loop `research → hypothesis → planned experiment → production → publication evidence → mature metrics → lesson → next task`. System automatically schedules next permitted action; manual Claude Code prompting not required. Learn from failures, no selective winner-only reporting. Every lesson has source, cohort, alternative explanations, effect size/uncertainty, sample, version, applicability, date and expiry. Separate market-specific knowledge and transferable abstractions; no cross-brand private data leak. Global library can reuse general methods only after permission, suitability and holdout evaluation; brand product claims, voices and assets never cross by default.

Experiment registry: objective, main metric, baseline, variants, randomization or observational design, exposure budget, stop criteria, minimum sample/maturity, seasonality/platform/market/account cohort, negative controls, analysis plan. Prefer early attention signals for triage, actual sales/contribution for promotion; no premature winner at 24h if return window unresolved. Use Bayesian/shrinkage or confidence intervals only with stated model and adequate data, no invented sample. Initially explore more when no evidence; after sufficient evidence illustrative allocation 60% proven, 25% improvements, 15% new experiments. Dynamic by cost, risk, learning value, results. Track hook, model, prompt, editing, timing, market, offer, trust and cost outcomes. Avoid optimizing views at expense of trust and profit.

Evolution: discover → source/license/terms/security/cost assessment → sandbox → compare baseline on held-out fixture → regression suite → bounded canary → verify actual quality/cost/outcome → promote or rollback. Research new Apify Actors, official APIs/MCPs, prompt guides, GitHub OSS, new video models, trends and tools. Prefer free existing tools and demand-driven loading. New external scopes, paid subscriptions, security/architecture critical changes require user approval; no self-elevation. Reversible internal improvements within explicit policy may auto-promote only after gates. Versioned templates/skills/workflows/models/metrics/policies, migration compatibility, rollback. Maintain change/evidence log and lessons for rejected candidates too. Measure end-to-end cycle time, usable quality, costs, real commercial outcome, number of manual interventions, failures/rework and safety regressions. Stop endless research with bounded scope, useful output and next test.

# 16. Mission Control, API/MCP, runtime and repository

## 16.1 Mac application

`Organic Growth Engine.app` local-first. Main areas: Overview (actual sales/net contribution and confidence, budget, alerts), Brands/Products, Global Markets, Intelligence (source coverage, trend and competitor), Creative/Experiments, Production (shots, prompt/version, video preview, QA), Accounts (identity, profile, OAuth, supported operations, setup checklist, status), Publishing (local/remote queue and verified IDs/labels), Community, Commerce, Learning/Capability Factory, Guardian (approval queue, scopes, quotas, stop/recovery), Settings/Backup. Every displayed metric linked to source and observation time; unknown shown as `—/unknown`, no demo numbers mixed with real. Visual n8n-style pipeline and job trace, filter by brand/market, drill-down from sale to evidence, cost per usable video. Notifications critical immediately, approval blockers batched, routine summary configurable; remote stop uncertain alerts. Desktop closes without necessarily stopping authorized local daemon; show actual runtime health. No pretend 24/7 when Mac asleep/off.

## 16.2 API and MCP contracts

REST v1 + MCP server wrapping same services (not separate bypass path). Local loopback by default, scoped tokens, auth on every endpoint, brand-bound IDs, JSON Schema strict, no arbitrary URL execution/shell. Mutations require idempotency, explicit intent and Guardian. Long jobs return `job_id`, state, required approvals, evidence links, estimated costs; never fake synchronous completion.

| REST example | MCP name | Function |
|---|---|---|
| POST /v1/brands | brand.create | validated internal brand workspace |
| POST /v1/brands/{id}/analyze | brand.analyze | product/market evidence |
| POST /v1/research/jobs | market.research | budgeted Apify research |
| POST /v1/competitors/analyze | competitor.analyze | authorized source analysis |
| POST /v1/creative/hooks | hooks.generate | variants with evidence |
| POST /v1/campaigns/plan | campaign.plan | scope/experiment draft |
| POST /v1/videos/generate | video.generate | reserve, production task |
| POST /v1/videos/review | video.review | independent QA |
| POST /v1/videos/edit | video.edit | deterministic edit |
| POST /v1/accounts/intents | account.setup | legitimate onboarding; checkpoints |
| POST /v1/accounts/{id}/profile | account.profile_update | supported scoped diff |
| POST /v1/publications | content.publish | exact manifest and release; async |
| GET /v1/jobs/{id} | job.status | verified state and blockers |
| POST /v1/jobs/{id}/cancel | job.cancel | local + remote reconciliation |
| GET /v1/analytics | analytics.report | evidence-based metrics |
| POST /v1/strategy/optimize | strategy.optimize | bounded hypothesis/experiment |
| POST /v1/system/stop | system.stop | scoped emergency stop |

Response sketch: `{job_id, brand_id, status, scope_id, estimated_cost, blocked_reason, required_action, evidence_ids, updated_at}`. Input validation rejects unknown action and unsupported route; not a general unrestricted computer control MCP. Another project can call OGE with scoped brand/workflow token; cross-project reuse without secrets or broader data access. API rate limits, audit, CORS/CSRF as applicable, local HTTPS or authenticated IPC when needed. Secret references only, never return provider credentials.

## 16.3 Repository blueprint

```text
organic-growth-engine/
  apps/{desktop,dashboard,api}/
  engines/
    orchestrator/ brand-intelligence/ global-market/ apify-intelligence/
    deep-research/ trend-intelligence/ competitor-intelligence/ video-intelligence/
    audience-intelligence/ authenticity/ creative-intelligence/ hook-engine/
    script-engine/ storyboard-engine/ prompt-compiler/ model-router/
    production-engine/ editing-engine/ music-intelligence/ quality-control/
    account-provisioning/ account-manager/ browser-controller/ publishing-engine/
    community-intelligence/ sales-attribution/ fulfillment/ learning-engine/
    capability-factory/
  integrations/{apify,higgsfield,google,instagram,tiktok,youtube,buffer,shopify,mcp}/
  infrastructure/{database,storage,queues,security,observability,backup}/
  libraries/{hooks,prompts,storyboards,editing-patterns,model-capabilities,creative-formats}/
  workflows/n8n/
  guardian/{permissions,budgets,policies,emergency-stop}/
  tests/{unit,property,contract,integration,simulations,benchmarks,e2e,security}/
  docs/{architecture,decisions,research,operations,acceptance}/
  evidence/{runs,research,benchmarks,pilots}/
  docker-compose.yml
  .env.example
  README.md
  CLAUDE.md
```

Implement as cohesive modules, not empty folders and agents for their own sake. Create schemas and actual runnable vertical slice first. Separate local dev/test/staging/live config, fixture secrets, no live network in unit tests, migration/backup commands, reproducible lockfiles, licensing notices. Preserve prior audits in `evidence/reference-audits/`; do not paste their toy functions into production. Run CI lint/typecheck, unit/property, contract tests, integration PostgreSQL, dependency/license/security scans, media regression; network tests explicitly opt-in with sandbox/account scope. Deploy only independently verified gates.

# 17. Development roadmap and live acceptance criteria

Quality-first sequence, parallelize independent research and engineering where budget/security/dependencies permit; no broad rewrite or artificial delay. One meaningful vertical slice first. Use ADR and weekly/deliverable evidence, not checklist completion.

| Phase | Deliverable | Gate |
|---|---|---|
| P0 discovery | inspect environment, source inventory, authorization/budget/capability gaps; versioned charter | no unrelated project changes; clear real blockers |
| P1 foundation | PostgreSQL schema/RLS, secrets, durable tasks, inbox/outbox, ledger, API, n8n skeleton | T04,T17,T19 with real PostgreSQL |
| P2 intelligence | permitted Apify runs, source registry, matched baseline, coverage | T01,T02,T03; missing videos remain open |
| P3 creative | actual brand/product brief, hook variants, storyboard and experiment | T05 independent evaluation |
| P4 production | Higgsfield discovery, reference assets, cost-controlled render/repair | T06 live approved budget and benchmark |
| P5 media QA | actual AI/owned media, FFmpeg, sound/licenses, independent approval | T07 |
| P6 social setup | Chrome workspace, legitimate account creation/setup, profile, OAuth and account binding | T08,T09, start early in parallel |
| P7 publishing pilot | one verified platform public post, then remaining two; failures/recovery | T10,T11,T12 per provider and account |
| P8 commercial loop | own store/analytics, market learning, feedback, order reconciliation | T13,T14,T15 |
| P9 learning/app | measured next hypothesis, canary/rollback, Mission Control and MCP | T16,T18 |
| P10 production validation | real multi-brand workload, backup/restore, incidents, customer evidence | T19,T20; explicit go/no-go |

**Primary first outcome:** One real authorized brand × one verified product × one target market × one platform × approved cost cap: collect permitted real research → produce original verified brief → render and edit actual media → independent QA + labels → authorized post → independent public readback → actual performance/commerce observations → next evidence-driven creative task automatically queued. In parallel prepare other platform accounts and test capabilities. Do not claim revenue required to prove upload works; do require real evidence to promote sales strategy. Then all three platforms with separate route tests. Only enable unattended publication after that account's exact capability and stop/recovery verification. New brand/market follows separate scoped onboarding.

## 17.1 Acceptance register

| ID | Gate | Concrete evidence (minimum) |
|---|---|---|
| T01 Apify | real authorized run, dataset pagination, sample native reconciliation, costs and schema | actual run ID, pinned input/build, sample errors, rights, invoice/usage; 429, timeout, schema drift, partial inventory |
| T02 Research coverage | all discoverable Chase Heaven Reels at cutoff and all seven videos if permitted; exact missing inventory | full AV decoded/analysis timestamps, transcript/OCR, reviewer, source IDs; no fake complete; alternate sources and restricted list |
| T03 Trend/Audience | matched peer cohorts, known nulls, negative examples, comment intent calibration | labeled held-out data, independent precision/recall and disagreements; real metric definitions |
| T04 Tenant/Brand | two brands, actual PostgreSQL RLS and storage/API isolation | cross-tenant negative tests for DB, cache, queues, browser, signed URLs, MCP; real product truth versioning |
| T05 Creative | product-specific hook and storyboard evaluation | blind rubric, claims/originality, independent reviewer, testable hypothesis, no guaranteed viral claims |
| T06 Higgsfield | actual API model catalog, reference generation and output QA | per-shot benchmark on multiple products/styles, actual spend, failed/canceled jobs, exact schema; independent blind samples |
| T07 Editing/QA | real media assets + defective held-out clips | decoded output, audio/captions, product fidelity, temporal artifacts, rights and platform formats; defective clips correctly rejected, measured false accept/reject |
| T08 Provisioning | legitimate new brand account setup per supported platform and Chrome workspace | account intent, real provider subject ID, ownership proof, allowed automation steps, user checkpoints, unknown creation no duplicate |
| T09 Profile/OAuth | exact real account and profile changes | before/after readback, correct scopes/token rotation/expiry/revoke, manual edit conflict, no wrong-account writes |
| T10 Instagram | actual authorized public Reel, correct account/labels | media/container ID, processing, public link and visibility, failure/unknown/recovery, quota, cancel supported schedules |
| T11 TikTok | eligible route plus own-brand and AI label verification | actual provider plan and permissions, remote post ID, observed public labels, native assisted where needed; Buffer blocked if label unsupported |
| T12 YouTube | actual authorized public Short or supported vertical post | resumable upload recovery, channel ID, processing/visibility/label readback; quota and schedule verification |
| T13 Global | actual localized US and/or selected EU market pilot | known/unknown geography denominators and actual target store/paid orders where available; no IP guarantee; DST/fold and proxy scope tests |
| T14 Community | actual own comment read and authorized reply | brand policy, product truth, duplicate, privacy and escalation, complaint handling |
| T15 Commerce | real Shopify reconciliation | paid, partial/full refund, cancel, duplicate/out-of-order, FX, fees, attribution uncertainty, fulfillment limits; reconcile with platform totals |
| T16 Learning | measured baseline vs candidate and rollback | pre-registered hypothesis, held-out/mature results, canary, adverse result stop; next job automatically produced |
| T17 Security/Budget | actual PostgreSQL transactional concurrency, auth and network tests | RLS, atomic hierarchical budget, worker fencing, secret redaction, webhook per provider, SSRF/prompt-injection defense, no self-elevation |
| T18 App/API/MCP | real local app and external scoped caller | two brand workspaces, job status/evidence, auth and denied cross-scope, emergency stop, no arbitrary shell |
| T19 Recovery | power/network/process interruptions and backup restore | checkpoints, remote ambiguous effects, cancel status, queue recovery, RPO/RTO measured, no duplicate post/spend |
| T20 Operational | real repeatable multi-brand cycle | known costs, real results, no unresolved critical risk, documented residual limitations, user acceptance of supported autonomy |

Acceptance targets are configurable but release must fail on any known critical security, product-claim, rights, wrong-account, duplicate-publication or budget violation in test scope. Do not assert global zero defect. Media classifier thresholds measured on labeled fixture, not chosen to make tests pass; calibrate by product category and risk. Set empirical error limits before benchmark and keep holdout separate. Add adversarial examples (misleading captions, subtle logos, extra fingers, flicker, source prompt injection, mislabeled product, synthetic testimonial, label mismatch, stale offers, time shifts, currency conflicts, unknown network outcomes). For each real adapter run positive, negative, expiry, revocation, disconnect, scope mismatch, rate-limit, schema change, and crash windows before/after dispatch/readback. Test remote cancellation limits. Real external tests only actual authorized accounts and approved spend; no destructive or public tests without scope.

# 18. Simulation and evidence audit — what was really verified

## 18.1 Previous packages reopened and rerun in final review

Eight executable Python scripts in five audit families were copied into a separate local review directory and executed from scratch. All eight returned exit code 0. They test simplified offline reference functions, local SQLite concurrency/restart and generated FFmpeg sample media; not actual OGE implementation. Reported totals are checks, not independent live observations. Some checks overlap between versions or share scenarios. Historical reported totals were reconciled with JSON outputs.

| Evidence family | Checks passed | Scope |
|---|---:|---|
| Organic_Growth_Engine_Audit.zip | 6,071 | 3,584 gate combinations + 224 unknown checks + 112 mutations + 1,024 in-memory lifecycle + 864 synthetic commercial + 256 local SQLite budget + 7 FFmpeg media |
| OGE_Pre_Master_Audit.zip | 4,656 | 2,355 social/account/route/lifecycle + 2,301 core/coverage/model/ledger |
| OGE_Global_Audit_v3.zip | 6,691 | country/publish, timezone/DST, geography, strict ledger, peer dedupe, 4 regressions |
| OGE_Audit_V4.zip | 5,294 | file/manifest gates, SQLite concurrency, mock webhook auth, geographic/coverage/commerce, 4 regressions |
| OGE_Hybrid_Operations_Audit_V5.zip | 5,790 | 5,120 capability matrix, immutable approval, expiry/revoke, mock remote reconciliation and 2 regressions |
| **Rerun historical checks** | **28,502** | not unique live tests |
| Final composition reference | **2,048** | exact bytes + brand/provider + country + mocked evidence composed with V5 route logic |
| **Total recorded checks (including composition)** | **30,550** | offline/local/mocked, overlap possible |

Final supplemental review: V5 alone accepted `country=ZZ` and `asset=not-a-sha256` with matching test approval. V5 was designed as adapter-only policy; these are dangerous if treated as the entire gate. New combined reference rejected both through actual byte hashing and validated market registry, brand-bound capability and eight mock evidence flags. 2,048 combinations passed. Evidence flags are not proof of underlying real evidence. No live provider calls made. Test-only HMAC key not production secret; SQLite not PostgreSQL; mock remote not a real remote platform. These results support the architecture rules, not production certification.

## 18.2 Regression register (must carry forward)

- Unknown platform or route accepted → strict registry allowlist and explicit assisted/blocked.
- Negative refund inflates net sales → strict money schema and authoritative reconciliation.
- Duplicate peer inflates sample → scoped unique IDs and cohort dedupe/conflict handling.
- Truthy string `"false"` accepted as AI label → exact boolean types.
- Fractional/invalid timeline accepted → integer unit ranges and interval union.
- File identifier instead of bytes → immutable SHA-256 of final asset and exact QA/approval binding.
- Unrecognized geographic bucket → explicit country/unknown taxonomy, denominator/definition match.
- Route capability used for wrong provider → brand/account/provider/platform/operation-specific registry.
- Infinite expiration → finite strict timestamp and explicit expiry.
- V5 stand-alone missing country and file-byte check → composed preflight; all conditions together, not replacement.

## 18.3 New implementation test matrix (not yet executed)

Use property-based generators, mutation testing and deterministic seeds; ensure tests aren't merely restating code branches. Real PostgreSQL with separate clients/transactions and fault injection, real provider contract fixtures captured with consent, test account and owner verification. At least hundreds of meaningful varied scenarios across groups, not an arbitrary inflated number. Suggested corpus: 8 product classes × 3 demand bands × 3 margins × stock/capacity × 4 engagement/conversion patterns (prior 864), plus independently held-out products/market. Synthetic commercial outputs are not forecasts. For social/account: account type, ownership, Chrome isolation, region, route, label, approval, quota, expiry, callback duplication, disconnect, Mac off, provider scheduled stop, actual readback. For media: duration/codec/audio, real reference vs wrong product, anatomy and physical motion, editing safe zone, subtitle misalignment, licensing region, fake demo, AI labels. For market: US/EU/CH/localization, DST folds, missing geography, definition mismatch, real target audiences. For commerce: positive/negative/missing/multi-currency, partial refunds, cancellation, chargeback, duplicate, fees, privacy, maturity and stop-loss. For research: pagination, partial clips, duplicate video, no audio, inaccurate transcript, prompt injection, deleted content, rights restrictions. For learning: overfit, winner's curse, trend decay, poor performance, rollback and cost drift.

Each test records ID, input, oracle independent of implementation where practical, observed result, evidence, environment, version, seed, date, expected/actual, status. Failures classified and reproduce; fix minimal, rerun regression and related modules. Avoid testing solely with mocks for critical external behavior. Real provider tests gated by scope and spend. No test count substitute for full acceptance register.

# 19. Research and source registry — traceability

## 19.1 Six user-provided n8n workflows

Three uploaded TXT files were reopened as JSON in final review and node counts verified. Three earlier pasted JSON workflow descriptions are preserved from the prior conversation; their exact source bodies were not separately available for this final local rerun. None was executed against external providers. Treat as examples, not production code.

| User source | Useful mechanism | Observed weakness / OGE improvement |
|---|---|---|
| Pasted `marketplace` | ASMR Veo3, idea/prompt agents, history in Sheets, fal queue, Blotato | limited history, no demand/conversion learning, retry/timeout and label correctness; OGE verified research, bounded retries, label registry |
| Pasted `Veo3 AI Marketing Agent` | schedule, recent Tavily research, product link, prompt/video/email | no terminal handling, actual analytics or learning; Apify data + durable task + feedback |
| Pasted `Social Media Content Generator` | Airtable input, structured platform captions, Drive assets | earlier review found transcript not interpolated in prompt, table/mapping and disconnected branch issues; enforce actual structured source evidence and mapping tests |
| `Yapıştırılan metin(20261127-124617).txt` — Veo 3.1 & Blotato, 25 nodes | Sheets niche/idea/images, GPT prompt, reference video, Drive, six-platform output | metadata, mapping, no true outcome feedback; use reference-first and exact publication manifests |
| `Yapıştırılan metin (2)(7).txt` — NanoBanana, Seedream, ChatGPT Image and Veo3, 63 nodes | Telegram input, image variants, three prompts/clips, merge, brand settings and nine-platform syndication | brittle parsing/row order, separate provider costs, no real closed loop; versioned schema and shot-level QA |
| `Yapıştırılan metin (3)(3).txt` — consistent AI presenter/voice Google Flow Omni 1.1 Flash, 119 nodes | saved character/angle/voice, product reference sheets, candidate scenes/takes, credit check, error classification, clip joins | unofficial third-party provider/manual selections, do not copy CAPTCHA/security bypass; use official Higgsfield and robust reference library/reconciliation |

Preserve the original workflows as read-only research references when available; remove embedded secrets from any derivative. Do not silently reuse fal/kie/useapi.net subscriptions, model credentials or costs. The project explicitly uses Higgsfield primarily and free-first tools. Any useful design pattern must undergo license/terms/schema and acceptance evaluation.

## 19.2 Public technical sources (reference URLs; recheck before implementation)

The following key official pages were checked in this final review or prior audits. Documentation claims do not establish our live access, approved scope, subscription or successful operation. Store actual versioned evidence during implementation. URLs are reference links, not permission to scrape.

| Ref | Source | Relevance |
|---|---|---|
| S01 | https://developers.tiktok.com/docs/en/content-sharing-guidelines | private internal Direct Post utility not acceptable; UX and limits |
| S02 | https://support.tiktok.com/en/business-and-creator/creator-and-business-accounts/promoting-a-brand-product-or-service | commercial disclosure for own brand / third-party promotion |
| S03 | https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post | official Direct Post fields and workflow; not authorization for OGE |
| S04 | https://developers.facebook.com/docs/instagram/platform/instagram-api/changelog/ | Instagram Login and content publishing permissions |
| S05 | https://developers.google.com/youtube/data/reference/rest/v3/videos/insert | upload and synthetic media status field; recheck public visibility requirements |
| S06 | https://developers.google.com/youtube/data/guides/using_resumable_upload_protocol | resumable uploads |
| S07 | https://developers.buffer.com/types/TikTokPostMetadataInput.html | current AI field, no own-brand field shown; blocked pending verification |
| S08 | https://app.ayrshare.com/docs/apis/post/social-networks/tiktok | asynchronous TikTok provider API; brand/AI options, verify plan |
| S09 | https://www.blotato.com/blog/tiktok-api-pricing | candidate provider, follow current official endpoint schema/plan and test |
| S10 | https://open.higgsfield.ai/quick-start | submit, status, cancel, signed uploads, model catalog |
| S11 | https://docs.apify.com/proxy | permitted geographic research routing |
| S12 | https://docs.apify.com/api/v2 | Actor runs/datasets, cost controls; use current actual pricing model |
| S13 | https://apify.com/apify/instagram-reel-scraper ; https://apify.com/streamers/youtube-scraper | candidate source collection and transcripts; rights/coverage not guaranteed |
| S14 | https://support.google.com/chrome/answer/2364824 | Chrome local profiles |
| S15 | https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/insert | authorized Workspace user provisioning |
| S16 | https://support.google.com/youtube/answer/1646861 | YouTube channel creation/Brand Account |
| S17 | https://support.tiktok.com/en/using-tiktok/exploring-videos/how-tiktok-recommends-content | content/user/location signals, no geo guarantee |
| S18 | https://support.google.com/youtube/answer/141805 | channel country setting not used to determine recommendations |
| S19 | https://shopify.dev/docs/apps/build/webhooks | event verification/reconciliation |
| S20 | https://developers.google.com/youtube/analytics | owned analytics dimensions and metrics |
| S21 | https://higgsfield.ai/academy ; https://academy.runwayml.com/guides/prompting-guide | creative and prompt research candidates |
| S22 | https://ads.tiktok.com/business/en-US/creative-codes | short-video creative principles; test organically |
| S23 | https://developers.google.com/youtube/data/reference/rest/v3/channels/update | supported channel changes |
| S24 | https://buffer.com/api ; https://developers.buffer.com/reference.html | free-first candidate, verify quotas/pricing and labels |
| S25 | https://ads.tiktok.com/business/creativecenter/ | regional creative/trend research; use permitted access |

Do not claim full Chase Heaven audit, full video training review or full public-source coverage. The seven exact links and inventory are in section 8.1. Research queue must be prioritized alongside first vertical slice. If a source is inaccessible, record reason, explore authorized alternate channel/source, and continue independent work without pretending full review. Only user-provided/authorized media or permitted provider results may fill gaps. Source findings must become tested creative/prompt/operational hypotheses, not endless research or unsupported conclusions.

# 20. Go/no-go, open verification and handoff to Claude Code

## 20.1 Current state at master file creation

| Area | State | Missing evidence |
|---|---|---|
| Entire architecture and traceability | DESIGNED | implementation not started/verified here |
| Prior audits + composition | REFERENCE_TESTED | 8 scripts rerun + new contract, actual PostgreSQL and provider tests not performed |
| Three uploaded n8n references | reviewed structure | no external execution; earlier three pasted bodies not rerun |
| Chase Heaven all Reels / seven YouTube | BLOCKED/partial research | full authorized AV access, inventory completeness, timestamped analyses |
| Apify | DOC_VERIFIED candidate | actual credentials, scope, Actor contract and cost/live run |
| Higgsfield | DOC_VERIFIED candidate | actual separate API credits/authorization, benchmark, render and cancel |
| Google/Chrome/social account setup | DESIGNED/DOC_VERIFIED supported routes | actual local access not inspected, account owner, legitimate setup, OAuth, profile readback |
| Instagram and YouTube publish | DOC_VERIFIED candidates | eligible app/account and live public posts, labels/visibility, recovery |
| TikTok publish | conditional/BLOCKED for unverified Buffer branded path | eligible route with verified commercial/AI labels and actual allowed unattended flow |
| Global markets/geo | REFERENCE_TESTED logic | real target country analytics and store conversions; no proxy guarantee |
| Editing | local reference media tested | actual generated/owned media and visual product QA |
| Sales/learning | REFERENCE_TESTED synthetic | real store events, net profit, experiment and next autonomous action |
| Security/backup/desktop/MCP | DESIGNED + partial local tests | real implementation, integration, red team and restore |

**GO:** begin implementation and permitted independent research. **NO-GO:** do not mark production-ready, enable unverified unattended public writes, spend new money, or claim full source/market/quality validation. Architecture is comprehensive, not proof of perfection. Launch gate per verified brand/account/provider; residual risks explicitly logged. Complete outstanding research and true integration acceptance inside development, not by inventing test results.

## 20.2 First Claude Code execution brief (quality-first, no unnecessary waits)

1. Read this master spec + all audit evidence; create `CLAUDE.md` compact charter linking this document, `docs/decisions`, acceptance and evidence. Inspect local repository, operating system and installed tools read-only, report facts vs unknown. No claims of existing Mac access beyond actual tests.
2. Establish independent local repository, DB migrations/RLS, Guardian and hierarchical budget, job/outbox/inbox/lease, secret UI, typed provider registry and tests. Start account setup and source inventory planning in parallel with independent internal work. Add tests that reproduce all regression register examples, including composition.
3. Implement the smallest **real vertical slice** described in section 17. Use mocked external responses for contract/CI but do not label live. Verify actual credentials and allowed budgets only through secure local configuration; request a single batched set of real blockers (Apify scope, Higgsfield API balance, first brand/product and legal account owner, platform OAuth, store, paid publisher if no free eligible alternative). No keys in chat or git. Continue safe internal work while blocked.
4. Conduct real source/Actor schema tests and authorized full media research as available. Conduct actual Higgsfield candidate benchmark when budget approved; preserve quality and real product fidelity. Build platform-specific adapters, starting with eligible Instagram or YouTube, then eligible TikTok route; prepare all three accounts as far as permissions allow. Test labels and actual public readback; no bypass of mandatory verification. Only approved legitimate account creation, no mass registrations.
5. After each phase, provide deliverable paths, commit/version, commands, actual tests and denominators, independent verification, costs, failures, unknowns, residual risks and next autonomous job. Separate Claude Code implementation from OGE runtime outcomes. Do not simply report lines of code or number of agents. Focus on working end-to-end, real commercial outcomes, and reducing manual dependence.
6. Prioritize unresolved highest-impact blockers: genuine account provisioning, actual correct publishing on all three platforms, live media realism/product QA, target-market feedback and store contribution. An absent API route triggers lawful alternative assessment, not unchecked browser automation. Escalate only real decisions. Use evidence and rollback, not promises of guaranteed perfection.

## Final product principle

OGE is a reusable commercial intelligence and execution system, not a content spam bot. It should build the highest-quality permitted organic marketing operation across real brands and markets: learn what works, produce authentic-looking but truthful and correctly disclosed content, manage legitimate accounts as autonomously as supported, publish reliably, earn customer trust, measure real profit and improve. Its most valuable asset is versioned, evidenced knowledge about which methods actually work for which product, audience and market, while preserving user control and account health.
