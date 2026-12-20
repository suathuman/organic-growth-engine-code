# ADR-009 — PostgreSQL 17 + pgvector proje-yerel pixi ortamında (Docker Compose yerine)
Tarih: 2026-11-27 · Durum: Kabul (kullanıcı seçimi)
**Bağlam:** Spec §2.1 Docker Compose önerir. Ortam: dahili disk %96 dolu (7,8 GB boş); varsayılan Colima VM'i başka projelerle ilişkili ve geçmişte kurtarma yaşanmış; Homebrew `postgresql@17` dry-run'ı 6 paylaşılan kütüphaneyi (lz4, zstd, readline, xz, libunistring, ca-certificates) yükseltiyordu.
**Karar:** `brew install pixi` (tek formül, yükseltme yok) + `code/pixi.toml` ile conda-forge `postgresql=17.*`, `pgvector=0.8.*`. Veri `../daten/pgdata` (SSD), `127.0.0.1:55432`, unix socket `../daten/run` (0700), host auth scram-sha-256, otomatik başlatma yok.
**Doğrulama:** initdb `noowners` APFS SSD üzerinde başarılı; `PostgreSQL 17.12`, `vector 0.8.1` (2026-11-27).
**Sonuç/Risk:** SSD çıkarılırsa DB durur. Docker Compose taşınabilirlik için ileride eklenebilir (ölçülen ihtiyaçla).
