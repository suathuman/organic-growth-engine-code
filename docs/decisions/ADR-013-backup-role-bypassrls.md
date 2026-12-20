# ADR-013 — Ayrı salt-okunur yedek rolü (`oge_backup`, BYPASSRLS)
Tarih: 2026-11-28 · Durum: Kabul
**Bağlam:** Tüm tenant tablolarında FORCE ROW LEVEL SECURITY tablo sahibine (`oge_owner`) de uygulanıyor. `pg_dump` bu rolle veri satırlarını okuyamadı (`query would be affected by row-level security policy`). İlk yedek, tablolar boşken alındığı için başarılı görünmüştü; yani yedekleme sessizce işe yaramaz hale gelebilirdi.
**Karar:** `oge_backup` rolü: LOGIN, NOSUPERUSER, BYPASSRLS, yalnız `pg_read_all_data` (yazma yetkisi yok). Parola Keychain'de (`oge/pg/oge_backup`). Bağlantı yalnız loopback. Yedek dosyaları 0600. Geri yükleme yerel süper kullanıcı (unix socket, trust) ile yapılır ve ayrı bir işlemdir.
**Kanıt:** `evidence/runs/2026-11-28-p1-tests/restore-drill-oge_test.json`: 31 tablo, 7.711 satır, satır + içerik md5 farkı 0, migration checksum'ları aynı, restore sonrası 30 tabloda FORCE RLS korunuyor; dump 94 ms, restore 227 ms.
**Risk:** BYPASSRLS güçlü bir yetki. Rol uygulama tarafından asla kullanılmaz (yalnız `migrate.ts backup()` ve tatbikat). PITR/WAL arşivleme yok; RPO = son dump'tan beri geçen süre.
