> Tek kontrol listesi: `docs/acceptance/onboarding-checklist.md` (C1b, B1–B6, Instagram/TikTok/YouTube/Facebook, Shopify).

# Toplu engelleyici listesi (spec §20.2.3) — tek seferde istenir

P1 iç işleri bunları beklemez. Hiçbir anahtarı sohbete yazmayın; Keychain komutu en altta.

| ID | Gerekli | Açtığı kapılar | Not |
|---|---|---|---|
| B1 | Apify API token + OGE'ye ayrılmış aylık USD tavanı + Chase Heaven public Reels/yorum toplama onayı | T01, T02 | Başka projenin Apify bütçesi otomatik kullanılmaz (§0) |
| B1 durum (2026-12-02) | Token kullanıcıdan alındı → yalnız Keychain `keychain:oge/apify/token`; kullanıcı yazılı: "kullan". Tavan: Apify hesabının kendi sert limiti **29 USD/ay** (`/v2/users/me/limits`, döngü 12.→11. gün; 2026-12-02'de 11.11 USD kullanılmış). OGE bu hesap limitini aşamaz; her koşudan önce kalan bütçe okunur | T01, T02 | Chase Heaven toplama onayı ayrıca kayıtlı değilse sorulur |
| B2 | Higgsfield **API** anahtarı + API kredi bakiyesi + test tavanı | T06 | Web/MCP hesabındaki 542,15 kredi API kredisi sayılmaz; ayrıca doğrulanmalı |
| B3 | Kendi marka: ad, yasal sahip, ülke; ilk ürün + gerçek kanıtlar (ön/arka/yan/makro, etiket, gerçek su/ısı demosu); hedef pazar; ilk platform | T05, T08 | Chase Heaven yalnız referans |
| B4 | Meta geliştirici uygulaması (App Review: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, gerekirse `publish_video`, `pages_manage_engagement`, `read_insights`, `pages_manage_metadata`) + **her marka için kendi Facebook Page'i** (Meta Business Portfolio'da sahiplik, Page ID, CREATE_CONTENT/MODERATE/ANALYZE görevleri) + IG profesyonel hesap (ve Accounts Center otomatik paylaşım ayarının ekran görüntüsü kanıtı); Google Cloud + YouTube kanalı; TikTok rota kararı | T08–T12, T14, T21, T22 | Page oluşturma API ile genel uygulamalara kapalı → Meta Business Suite'te siz açarsınız (assisted); OGE sahipliği okuyarak doğrular |
| B5 | Shopify mağazası + minimum özel uygulama kapsamı; Claude Shopify bağlayıcısı yeniden giriş istiyor (`/mcp`) | T15 | |
| B6 | 7 YouTube eğitim videosunun dosyaları (sizin sağlamanız) veya izinli alternatif | T02 | Doğrudan YouTube indirme yapılmaz (ToS) |

Keychain'e güvenli giriş (değer ekranda görünmez):
```
security add-generic-password -s oge -a apify/token -w      # sorulunca yapıştırın
security add-generic-password -s oge -a higgsfield/api-key -w
```
