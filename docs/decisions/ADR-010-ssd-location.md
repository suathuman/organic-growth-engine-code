# ADR-010 — Proje konumu: MENTIS SSD
Tarih: 2026-11-27 · Durum: Kabul (kullanıcı seçimi)
`/Volumes/MENTIS SSD/PROJEKTE/organic-growth-engine/` — `code/` (git), `dokumente/`, `daten/`, `ergebnisse/`. Gizli bilgiler SSD'ye yazılmaz (SSD kuralı #1); Keychain kullanılır. `tagessync.sh` repo'yu yerel commit'ler; `.gitignore` veri/env/secret dışlar. pixi/uv cache'leri `daten/cache/` altında (dahili diski korumak için). Orijinal kaynak dosyalar `~/Organic Grown/` içinde yerinde bırakıldı.
