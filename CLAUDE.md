# OGE — Claude Code tüzüğü (kısa)

**Kaynak gerçeklik:** `docs/spec/ORGANIC_GROWTH_ENGINE_MASTER.md` (v1.0, SHA-256 `85ba9b84000ffbd8f4c1797111b34ec68bce03966e691bd772e7a68c2b37cb82`). Bu dosya ile çelişen her şeyde spec kazanır; sapmalar `docs/decisions/` altında ADR ister.

## Statü etiketleri (spec §0) — karıştırma
`DESIGNED` < `DOC_VERIFIED` < `REFERENCE_TESTED` < `SANDBOX_VERIFIED` < `LIVE_VERIFIED` < `OPERATIONAL`; ayrıca `BLOCKED`, `UNKNOWN`.
Bir modül yalnızca kanıtladığı seviye kadar tamamdır. Kod yazılmış olması "tamamlandı" demek değildir. Kanıt: `evidence/runs/<run-id>/` + `docs/acceptance/register.md`.

## Otonomi (spec §4.1)
- A0/A1 (okuma, kod, test, taslak, yerel workspace): otomatik.
- A2 (yetkili hesapta onaylı politika ile yan etki): yalnızca kapsam + preflight ile.
- A3 (yeni hesap, OAuth artışı, ücretli plan, ödeme, güvenlik): **kullanıcı onayı**, doğrulamayı kullanıcı yapar.
- A4 (kontrol atlatma, sahte kimlik/konum/etkileşim, kendine yetki): **reddet**.

## Sabit kurallar
- Gizli bilgi: yalnızca macOS Keychain (`service=oge`). DB'de `token_ref`. Sohbet, git, log, SSD, n8n export'ta asla.
- Hiçbir dosya silinmez/taşınmaz/üzerine yazılmaz; kopyala + doğrula (kullanıcının global kuralı).
- GitHub'a push yok. Yalnız yerel commit.
- Başka projelere, varsayılan Colima VM'ine, brew paylaşılan kütüphanelerine, kişisel Chrome profiline dokunma.
- Claude oturumundaki bağlayıcılar (Higgsfield, Shopify, n8n, Winninghunter) OGE runtime yetkisi değildir; yalnız salt okunur envanter. **Winninghunter `check_credits` bile kredi düşürüyor** — çağırma.
- Rakip (Chase Heaven) mekanizmaları hipotez olarak öğrenilir; varlık/senaryo/kimlik kopyalanmaz. Ürün iddiası gerçek çekimle kanıtlanır.
- Belirsiz dış yazma → `UNKNOWN_REMOTE`; başka sağlayıcıyla tekrar deneme yok.
- Unit testlerde canlı ağ yok. Ağ testleri opt-in.

## Yerleşim
- Kod: `code/` (bu repo). Veri: `../daten/` (pgdata, media, logs, cache). Büyük çıktılar: `../ergebnisse/`.
- pixi önbelleği SSD'de: `export PIXI_CACHE_DIR="$PROJECT/daten/cache/pixi"` (dahili disk dolu). Medya araçları (ffmpeg 8.1 GPL CLI, tesseract 5.5, whisper.cpp 1.9) pixi'de pinli; modeller `daten/models/` (hash CI'da, ADR-015).
- PostgreSQL: `pixi run pg-start` → `127.0.0.1:55432` (ADR-009). Otomatik başlatma yok.
- Takip ekranı: `python3 scripts/dashboard_server.py` → `http://127.0.0.1:55480`; güncelleme `scripts/progress.py`.

## Belgeler
`docs/decisions/` (ADR) · `docs/acceptance/register.md` + `blockers.md` · `docs/devlog.md` (karar/hata/öğrenim) · `docs/research/` · `evidence/reference-audits/original/` (önceki denetimler, değiştirilmez).
