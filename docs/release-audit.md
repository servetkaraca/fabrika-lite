# Release audit — 2026-11-25

## Sonuç

Kod tabanı, test edilebilir **tek süreçli SQLite pilotu** olarak derlenip doğrulanabiliyor; bu sonuç production go-live onayı değildir. Gerçek host, credential, e-posta alan adı, off-site storage, izleme sistemi, üretim verisi veya bağımsız güvenlik/KVKK incelemesi bu çalışma alanında yok. Bunlar tamamlanmadan müşteri verisiyle canlıya çıkılmamalıdır.

## Bu denetimde yapılan repo değişiklikleri

- `.nvmrc` ile eşleşmesi için `engines.node` Node 22 serisine (`>=22 <23`) alındı. `npm test`, dosyalar arası paralel kaynak yarışını azaltmak için tek concurrency ile çalışıyor.
- `.github/workflows/ci.yml` eklendi: Node 22, kilitli `npm ci`, tüm JavaScript dosyalarında sözdizimi kontrolü, test ve tam dependency audit. Push, PR, manuel çalıştırma ve haftalık zamanlama var; **deploy adımı ve production secret yok**.
- Ürün bölümü için güvenlik amacı taşımayan, kullanılmayan `Math.random()` tabanlı HTML işareti kaldırıldı; selector aynı `data-section` niteliğiyle çalışmayı sürdürüyor.
- CSV dışa aktarımı `=`, `+`, `-`, `@` ve baştaki kontrol karakterleriyle başlayan hücreleri metin olarak nötrleştiriyor; UI regresyon testi gerçek dışa aktarılan CSV içeriğini doğruluyor.
- Secret-safe `production:preflight` ve salt-okunur `production:smoke` CLI’ları var. Smoke aracı loopback/public HTTPS sağlık durumunu, TLS doğrulamasını ve public güvenlik başlıklarını denetliyor; credential kullanmıyor, gerçek host gerektiriyor.
- `deployment:check`, Linux hostta root olarak protected env file izinlerini (içerikleri okumadan), servis UID/GID ayrımını, symlink sınırlarını ve release/SQLite/backup sahiplik-modlarını doğruluyor. Yerel fixture testleri ilk kurulumda henüz yok olan DB dosyasına da izin veriyor.
- Managed PostgreSQL hedefi için `test:postgres-live` eklendi: ayrı/boş test veritabanı ve açık acknowledgement olmadan bağlantı kurmaz; rastgele test şemasında migration/store/concurrency kontrolleri yapıp şemayı kaldırır. Host/URI verilmediğinden canlı bağlantı bu denetimde atlandı.
- SAP hedefi kullanıcı tarafından seçildi; SAP sürümü/API ve veri yönü ile PLC protokolü henüz bilinmiyor. Secret istemeyen teknik keşif/checklist belgesi eklendi; canlı bağlantı veya field mapping yapılmış gibi raporlanmıyor.
- Production başlangıçta loopback dışı `HOST`, tekrar kullanılan session/MFA/metrics secret’ları, kısa metrics token’ı, geçersiz/eksik MFA anahtarı ve eksik/relative/release içi `DB_FILE` değerlerini SQLite dosyası açılmadan/oluşturulmadan reddediyor; regresyon testleri bunu doğruluyor.

## Doğrulama kanıtı

Denetim sırasında Node 22.23.5 altında taze `npm ci` çalıştırıldı (163 paket; kurulum audit’i 0 bulgu); ardından `npm test` **24 testte 23 geçti, 1 isteğe bağlı canlı PostgreSQL testi atlandı**. `production-smoke` birim testleri **2/2**, Linux deployment filesystem-check fixture testleri **4/4** geçti; tam `npm audit` **0 vulnerability** bildirdi. `npm run test:postgres-live` doğrulama kapısını geçti, fakat gerçek PostgreSQL bağlantısı yapılandırılmadığından scratch-schema migration/concurrency testi atlandı. Tüm JavaScript dosyaları `node --check` ile, systemd servis ve yedek servis/timer şablonları `systemd-analyze verify` ile kontrol edildi; CI YAML ve push/PR tetikleyicileri doğrulandı. `Math.random()` taraması temizdi. NPM kurulumunda iki bakım/deprecation uyarısı görüldü (`whatwg-encoding`, `prebuild-install`); güvenlik açığı bildirimi yok. Fixture testleri gerçek host UID/GID, ACL ve mount durumunun yerine geçmez; canlı `deployment:check`/`production:smoke` çalıştırılmadı çünkü host, domain ve TLS uç noktası yok.

## Go-live öncesi dış bağımlılıklar / release blockers

| Öncelik | Açık iş | Neden repo testleriyle kapatılamıyor |
|---|---|---|
| P0 | Host, firewall, TLS, Nginx ve systemd kurulumu | Gerçek sunucu ve operatör değişikliği gerekir; şablonlar kurulmuş değildir. |
| P0 | Secret manager/env dosyaları, gerçek Resend anahtarı, gönderici domain DNS kayıtları ve e-posta teslim testi | Gerçek hesap/alan adı ve kontrollü mailbox gerekir; preflight DNS veya provider erişimini doğrulamaz. Secret’ları sohbete koymayın. |
| P0 | Günlük yedek timer’ı, farklı hata alanında/off-site kopya, alarm ve gerçek restore tatbikatı | Hedef storage, anahtar escrow’u, gerçek DB ve bakım penceresi gerekir. |
| P0 | Monitoring/incident rota ve operasyon sahipliği | Prometheus/Alertmanager veya eşdeğer sistem, probe ve sorumlu ekip gerekir. |
| P0 | Bağımsız pentest, tenant-isolation review ve KVKK/privacy/legal değerlendirmesi | Yetkili bağımsız inceleme ve veri işleme kararları gerekir. |
| P1 | Managed PostgreSQL runtime ve çoklu app instance | Managed servis hedefi seçildi; sağlayıcı ve PostgreSQL sürümü henüz belirtilmedi. Mevcut API senkron SQLite kullanıyor. PostgreSQL migrator/store sınıfları tek başına runtime adaptörü değildir; geniş repository/transaction refaktörü ve gerçek managed PostgreSQL concurrency testi gerekir. |
| P1 | PLC/SCADA ve SAP ERP bağlantıları, makine alarmı ve canlı telemetri | ERP hedefi SAP olarak seçildi; SAP sürümü, API/IDoc/OData erişimi, iş nesnesi eşlemesi ve yönü belirtilmedi. PLC modeli/protokolü de seçilmedi. Güvenlik sınırı, tag eşlemesi ve kabul kriterleri olmadan saha entegrasyonu uydurulamaz. |
| P1 | Üretim MFA/secret rotation, RPO/RTO, saklama ve destek prosedürleri | Sorumlu, politika, eski anahtar escrow’u ve sahada tatbikat gerekir. |

## Kullanım sınırı

`production:preflight` yapılandırma biçimini ve key ayrımını denetler; secret entropisini ölçmez, dosya sahipliği/izinlerini, symlink/mount durumunu, canlı DNS/TLS, Resend teslimatını, yedek hedefinin erişilebilirliğini veya restore edilebilirliğini kanıtlamaz. `npm test` ve temiz dependency audit’i de production sertifikası değildir.
