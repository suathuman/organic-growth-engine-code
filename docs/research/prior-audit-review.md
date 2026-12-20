# Önceki denetimlerin kod incelemesi (2026-11-27)

Kaynak: `evidence/reference-audits/original/` (54 dosya, zip SHA-256 `4a53d3f8f0a1b6a7…`). 8 betik + final_contract tam okundu ve Python 3.12.15 ile yeniden koşuldu: 9/9 exit 0, 28.502 + 2.048 = 30.550 kontrol, kayıtlı değerlerle eşleşiyor (`evidence/runs/2026-11-27-reference-rerun/reconciliation.json`). `oge_audit/local_results.json` ve `oge_v4/cases.csv` byte düzeyinde farklı; ikisi de eşzamanlı SQLite iş sırasından kaynaklanıyor, beklenen bir durum, değişmezler geçti. `prior/` kopyaları orijinallerle hash olarak aynı.

## Bulunan zayıflıklar (yeni test tasarımına girdi)
1. `oge_audit/audit.py`: "mutation" testi kendi kendini doğruluyor. Ön koşul çıkarılınca kapının ALLOW demesi her zaman doğru, bu yüzden 112/112 sonucu bilgi taşımıyor. **Yeni:** gerçek mutasyon (kod mutasyonu veya bağımsız oracle).
2. `oge_audit/audit.py`: stateful simülatör sıralı çalışıyor, gerçek eşzamanlılık yok (kendisi de bunu kabul ediyor). **Yeni:** ayrı PG bağlantıları.
3. `oge_v4/audit.py` `concurrent_budget`: `a and b and c if cond else d` ifadesinde koşullu ifade en düşük önceliğe sahip. Bu yüzden cond=False olduğunda yalnız `used==8*X` kontrol ediliyor, `used==summed` kontrol edilmiyor. Sonuç değişmiyor ama oracle zayıf.
4. `oge_v5` `prior_regression 'route-specific capability'`: eski gate'in hiç okumadığı `verified_route` anahtarıyla gösteriliyor. Karşı örnek geçerli ama zayıf.
5. `final_contract.py`: kanıtlar boolean flag olarak modellenmiş. Spec §18.1 "evidence flags are not proof" diyor. **Yeni:** kanıt = kapsamlı kayıt ID'si + DB'de varlık, sahiplik ve geçerlilik kontrolü.
6. `oge_global_audit` `share_bounds`: bilinmeyen kova olarak yalnız `'ZZ'` kabul ediliyor, diğer tanınmayan kodlar sessizce atılıyor (V4'te düzeltildi). **Yeni:** kapalı taksonomi.
7. HMAC, mock zarf formatı kullanıyor (kendisi de kabul ediyor). **Yeni:** sağlayıcıya özgü doğrulayıcı (önce Shopify).
8. SQLite, PostgreSQL değil. RLS ve fencing hiç test edilmemiş.

Toy fonksiyonlar üretim koduna kopyalanmayacak (spec §16.3). §18.2 regresyonları yeni koda karşı yeniden ifade edilecek.
