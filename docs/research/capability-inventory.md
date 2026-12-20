# Yetenek envanteri — 2026-11-27 (salt okunur)

Claude oturumuna bağlı bağlayıcılar **OGE runtime yetkisi değildir**. En fazla `DOC_VERIFIED`.

| Bağlayıcı | Çağrı | Sonuç | Statü / not |
|---|---|---|---|
| Higgsfield | `balance` | 542,15 kredi, plan `plus` | Web/MCP hesabı. API kredisi ayrı (B2) |
| Higgsfield | `models_explore list video image` | 20 model (has_more): seedance_2_5 (varsayılan, 4–30 s, omni_reference ≤30 görsel), seedance_2_0 (multi-SKU ürün kimliği, 4–15 s), magi_2, flux_3_video, grok_video_v15, minimax_hailuo, minimax_h3, cinematic_studio_3_0, marketing_studio_video (12–15 s), hf_mult_motion_control (Genjutsu), sync_so (lipsync)… | DOC_VERIFIED katalog. Spec §10.2 aileleri: Seedance, MiniMax mevcut; Kling/Veo/WAN bu sayfada görünmedi (sayfa 2 okunmadı). Benchmark yok |
| n8n (bulut) | `get_instance_context` | `{"empty":true}` | Boş örnek; OGE self-hosted n8n değil (ADR-012) |
| Shopify | `get-shop-info` | Hata: yeniden kimlik doğrulama gerekli | B5 |
| Winninghunter | `check_credits` | used 304/20000 → **çağrı 1 kredi düşürdü** (`credit_charged:true`) | Öğrenim: "okuma" çağrısı bile ücretli olabilir. Bundan sonra çağrılmaz |

Yerel ortam: macOS 26.6.2 arm64, 16 GB, node 22.20, pnpm 11.18, uv 0.12, ffmpeg 8.1.2, git 2.39, pixi 0.85 (yeni), PostgreSQL 17.12 + pgvector 0.8.1 (pixi), Python 3.12.15 (uv). Eksik: tesseract, n8n, rust. Dahili disk %96 dolu.
