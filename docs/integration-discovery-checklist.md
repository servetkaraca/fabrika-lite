# SAP, managed PostgreSQL ve saha entegrasyonu — keşif formu

Bu form, entegrasyonu canlıya bağlamadan önce teknik ekip/SAP danışmanı ile doldurulmalıdır. **Parola, token, private key, sertifika içeriği veya canlı bağlantı URI’si bu dosyaya, repoya ya da sohbete yazılmaz.** Gerçek bilgiler yoksa “bilinmiyor” bırakın; protokol/API varsayarak canlı entegrasyon yapılmaz.

## 1. SAP hedefi

- SAP ürünü: `[ ] ECC  [ ] S/4HANA  [ ] Business One  [ ] diğer: __________`
- Sürüm / release ve deployment: `________________________________________`
- Kurulum: `[ ] on-prem  [ ] private cloud  [ ] public cloud  [ ] bilinmiyor`
- Kullanılabilir arayüz: `[ ] OData/REST  [ ] IDoc  [ ] BAPI/RFC  [ ] Service Layer  [ ] CPI/PI/PO  [ ] bilinmiyor`
- Arayüzün sahibi ve test ortamı: `________________________________________`
- Kimlik doğrulama türü (yalnızca tür; credential değil): `_______________________`
- Limitler/ağ kısıtları/izinli kaynak IP’ler: `__________________________________`
- Gerçek bağlantı yönü için onay: `[ ] SAP → Fabrika Lite  [ ] iki yönlü  [ ] bilinmiyor`

**Güvenli başlangıç önerisi:** SAP’den üretim emri, malzeme ve iş merkezi gibi verileri salt-okunur içe al. Fabrika Lite’tan SAP’ye üretim teyidi, fire, stok veya durum yazmayı ayrı iş akışı, yetki, idempotency ve operatör onayı tasarlanmadan açma.

### SAP veri eşlemesi

| SAP alanı/nesnesi | Fabrika Lite karşılığı | Zorunlu mu? | Kaynak sahibi / not |
|---|---|---:|---|
| Company code / plant | Firma / tesis |  |  |
| Work center / resource | Makine / hat |  |  |
| Material / product | Ürün / birim |  |  |
| Production order | (Henüz uygulamada birinci sınıf alan değil) |  |  |
| Operation / routing step | (Henüz eşleme yok) |  |  |
| Planned quantity / unit | Üretim planı |  |  |
| Order status | İş akışı durumu |  |  |
| SAP last-change timestamp / version | Delta sync / tekrar işleme koruması |  |  |

- Tekil kayıt anahtarı (SAP object + company/plant + ID): `_______________________`
- Güncelleme/değişiklik sırası ve tombstone/silme davranışı: `____________________`
- Bir SAP kaydı hangi Fabrika Lite tenant/tesisiyle eşleşir? `____________________`
- Çakışma kararı (SAP mi, kullanıcı mı otorite?): `_____________________________`
- Zaman dilimi, çalışma takvimi ve vardiya sınırı: `____________________________`
- İzin verilen örnek payload (anonimleştirilmiş, credential içermeyen): `____________`

## 2. Managed PostgreSQL hedefi

- Sağlayıcı/ürün: `[ ] AWS RDS/Aurora  [ ] Azure Flexible Server  [ ] GCP Cloud SQL/AlloyDB  [ ] diğer: ______`
- PostgreSQL major sürümü: `__________`  Bölge/ülke: `________________________`
- TLS zorunluluğu ve CA doğrulama yöntemi (sertifika içeriği eklemeyin): `_________`
- Managed servis connection limit/pooler bilgisi: `_____________________________`
- HA/failover ve bakım penceresi: `___________________________________________`
- PITR/backup retention ve restore owner: `____________________________________`
- Ayrı boş `*_test` scratch database var mı? `[ ] evet  [ ] hayır`
- Test hesabı yalnızca o DB’de geçici schema yaratıp silebilir mi? `[ ] evet  [ ] hayır`
- Ağ izin listesi/secret manager adı (credential değil): `________________________`

İlk gerçek veritabanı doğrulaması için `docs/postgres-integration.md` içindeki opt-in test yalnızca test/scratch işaretli veritabanını kullanır; production API hâlâ SQLite’tır.

## 3. PLC/SCADA/edge gateway

- PLC marka/model/firmware: `________________________________________________`
- Protokol: `[ ] OPC UA  [ ] Modbus TCP/RTU  [ ] Siemens S7  [ ] EtherNet/IP  [ ] bilinmiyor`
- SCADA/edge gateway üreticisi ve sahibi: `___________________________________`
- İlk kapsam: `[ ] yalnızca okuma  [ ] bilinmiyor` (ilk saha sürümü için yazma yok)
- Makine/tesis eşleme anahtarı: `____________________________________________`
- Tag/signal listesi ve anlamı (run/stop/fault/count/cycle): `___________________`
- Değer türü, birim/ölçek, kalite bayrağı ve örnekleme sıklığı: `_______________`
- Kaynak timestamp’i, saat senkronizasyonu ve offline buffer davranışı: `__________`
- Plant network zone / firewall / DMZ / jump-host sınırı: `______________________`
- Safety owner, değişiklik onayı ve sahada test simülatörü: `____________________`
- Alarm eşiği, tekrar/dedupe, ack ve escalation sahibi: `________________________`

Canlı makineye komut gönderen kontrol yolu bu ürün kapsamına otomatik dahil değildir. İlk entegrasyon yalnızca izole gateway’den, tenant/site doğrulamalı ve izlenebilir read-only veri akışı olmalıdır.

## 4. Ortak kabul kriterleri

- Tenant/site eşlemesi sunucu tarafında doğrulanır; kaynak ID’ler tenantlar arasında birleştirilmez.
- Her olay `source`, `external_id`, kaynak zamanı, alım zamanı, kalite ve birim bilgisini taşır; tekrar gelen mesaj idempotent olur.
- Geçersiz değer, eski timestamp, duplicate, saat kayması, çevrimdışı kalma ve yeniden bağlanma davranışı test edilir.
- Ham credential/kişisel veri loglanmaz. Hata raporu request/correlation ID ve redakte edilmiş hata tipiyle sınırlıdır.
- Import, manuel kayıtları sessizce ezmez; çakışma ve düzeltme akışı, yetki/audit ve geri alma planı belirlenir.
- Üretim/safety owner, tenant-isolation review, veri saklama ve KVKK/privacy incelemesi kabul verir.
