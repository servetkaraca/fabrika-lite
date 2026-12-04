# Fabrika Lite — Üretim ve OEE Takip Uygulaması

Küçük ve orta ölçekli üreticiler için **vardiya, duruş ve fire kayıtlarını** tek yerde toplayan ve bunları **OEE (Toplam Ekipman Etkinliği)** panosunda raporlayan çok kullanıcılı bir web uygulaması.

> Bu proje, bir endüstri mühendisi olarak sahada gördüğüm bir ihtiyaçtan doğdu: Birçok KOBİ'de üretim verisi kâğıt formlarda ya da dağınık Excel dosyalarında tutuluyor; OEE ve kayıp analizi ya hiç yapılmıyor ya da elle, gecikmeli hazırlanıyor. Fabrika Lite bu veriyi vardiya sonunda birkaç dakikada girilebilir, anında analiz edilebilir hale getirmeyi amaçlıyor.

![Üretim panosu](docs/screenshots/pano.png)

## Ne yapıyor?

- **Vardiya girişi:** Operatör veya vardiya sorumlusu makine, vardiya ve ürün bazında planlı süre, üretim adedi, fire ve duruşları girer. Aynı vardiyada birden fazla ürün çalıştırılabilir; uygulama vardiya kapasitesini aşan girişi engeller ve OEE'yi kaydetmeden önce canlı gösterir.
- **OEE panosu:** Kullanılabilirlik × Performans × Kalite; makine bazında OEE ve tesis hedefi, günlük OEE eğilimi, planlı sürenin kayıplara dağılımı, en çok zaman kaybettiren duruşlar ve vardiya karşılaştırması.
- **Onay akışı:** Vardiya sorumlusu kayıtları inceler, düzeltir ve onaylar; her değişiklik denetim kaydına (audit log) yazılır.
- **Roller:** Yönetici, vardiya sorumlusu, operatör ve görüntüleyici; her kullanıcı yalnızca yetkili olduğu firma, tesis ve makineleri görür.
- **Tanımlar:** Makine, ürün, vardiya ve duruş nedenleri; ürün ve makine bazında ideal çevrim süresi. Hız değişse bile geçmiş kayıtların OEE'si korunur.
- **Veri aktarımı:** Excel uyumlu CSV dışa/içe aktarma, firma yedeği ve geri yükleme.
- **Mobil uyumlu:** Sahada telefondan kullanılabilir.

| Vardiya girişi | Kayıtlar | Telefon görünümü |
|---|---|---|
| ![Vardiya girişi](docs/screenshots/vardiya-girisi.png) | ![Kayıtlar](docs/screenshots/kayitlar.png) | ![Mobil](docs/screenshots/mobil.png) |

## OEE nasıl hesaplanıyor?

| Bileşen | Formül |
|---|---|
| Kullanılabilirlik | (Planlı süre − Duruş) / Planlı süre |
| Performans | (Toplam adet × İdeal çevrim süresi) / Net çalışma süresi |
| Kalite | (Toplam adet − Fire) / Toplam adet |
| **OEE** | Kullanılabilirlik × Performans × Kalite = İyi ürünün ideal süresi / Planlı süre |

Birden fazla ürün içeren vardiyalarda değerler ürünlerin ideal çevrim süreleriyle ağırlıklandırılır. Hesaplama ve doğrulama kuralları (kapasite, %110 hız toleransı vb.) sunucu tarafında uygulanır ve otomatik testlerle kontrol edilir.

## Nasıl geliştirildi?

Proje **yapay zekâ destekli yazılım geliştirme** yaklaşımıyla hazırlandı:

- **Benim rolüm:** Problemi ve kullanıcıları (operatör, vardiya sorumlusu, yönetici) tanımlamak; OEE, vardiya kapasitesi, ideal hız ve onay akışı gibi iş kurallarını üretim sahası deneyimime göre belirlemek; ekranları ve önceliklendirmeyi (MVP kapsamı, pilot planı) yönetmek; çıktıları test ederek yön vermek.
- **Yapay zekânın rolü:** Kodlama, test yazımı, hata ayıklama ve kod incelemesinde [Claude Code](https://claude.com/claude-code) kullanıldı.
- İlk sürüm tek dosyalık bir HTML prototipti; geri bildirimlerle çok kullanıcılı, test edilmiş bir web uygulamasına dönüştürüldü. Ürün planı [`docs/`](docs/) klasöründe ve git geçmişinde izlenebilir.

## Teknolojiler

Node.js 22 · Express · SQLite (better-sqlite3) · bağımlılıksız HTML/CSS/JavaScript arayüz · Node test runner + jsdom ile 25 otomatik test · GitHub Actions CI

## Çalıştırma

```bash
nvm use        # Node 22
npm ci
npm start      # http://localhost:3000
```

Demo hesapları (parola `demo123`): `admin@demo.local` (yönetici), `vardiya@demo.local` (vardiya sorumlusu), `operator@demo.local` (operatör), `rapor@demo.local` (görüntüleyici). Boş veritabanında son 30 güne ait **kurgusal** örnek üretim verisi otomatik oluşturulur.

```bash
npm test
```

## Durum

Çalışan bir **prototip / portfolyo projesidir**; canlı bir fabrikada kullanılmamıştır ve herkese açık bir sunucuda yayında değildir. Gerçek kullanım öncesinde yapılması gerekenler [`docs/release-audit.md`](docs/release-audit.md) dosyasında listelenmiştir.

---

# Teknik ayrıntılar

Çok kullanıcılı üretim/OEE takibi için ilk çalıştırılabilir web prototipi. Tek HTML prototipinden ayrıdır; eski dosya değiştirilmemiştir.

## Özellikler

- E-posta/parola ile oturum açma; dört demo rolü ve SQLite üzerinde kalıcı oturum deposu. Parola sıfırlama tek kullanımlık, süresi sınırlı token kullanır; token hash’lenir, başarıda mevcut oturumlar iptal edilir. Kullanıcı ayarlarından isteğe bağlı TOTP tabanlı MFA ve tek kullanımlık kurtarma kodları yönetilir.
- Yönetici, vardiya sorumlusu, operatör ve görüntüleyici için sunucu tarafı rol ve makine kapsamı denetimi. Firma yöneticisi kendi firmasındaki tüm tesislere erişir; diğer roller tesis/makine kapsamındadır.
- Self-service yeni firma kaydı: firma, ilk tesis, yönetici hesabı, makine ve ürün; e-posta doğrulanana kadar tüm yeni tenant verisi pasif kalır.
- Firma yöneticisi firma adını tüm tesislerde ortak olacak şekilde güncelleyebilir; değişiklik tenant kapsamlı audit kaydı üretir. Aynı firmada tesis oluşturma akışında ilk makine, üç varsayılan vardiya ve duruş nedenleri otomatik eklenir. Firma ürün kataloğu tesisler arasında ortaktır.
- Yönetici için firma/tesis kapsamlı makine, ürün, vardiya ve duruş nedeni ekleme, düzenleme, pasifleştirme/yeniden etkinleştirme; silme yerine pasifleştirme ile kayıt ve audit geçmişi korunur. Ürün kataloğu firma genelinde paylaşılır.
- Kullanılmış ürün ve makinenin kodu kilitlenir; ürün ölçü birimi de üretim kullanımı başladıktan sonra değiştirilemez. İdeal süre ve vardiya kapasitesi değişiklikleri yalnızca yeni kayıtları etkiler; geçmiş snapshot’lar korunur.
- Firma içindeki mevcut kullanıcıyı tesise/role/makine kapsamına atama; son tesis yöneticisinin erişimini kaldırma engellenir.
- Yönetici için 72 saatlik, tek kullanımlık, makine kapsamlı davetler; yapılandırılmış üretim e-postasıyla gönderme, başarısız teslimatı yeniden deneme ve davet token’ıyla doğrulanan e-postanın mevcut hesaba parolayı sıfırlamadan, yalnızca davet kapsamındaki yeni rolü ekleyerek bağlanması.
- Aynı makine/tarih/vardiyada birden fazla ürün bölümü ekleme.
- Vardiya kapasitesini sunucu tarafında transaction içinde doğrulama; yinelenen ürün bölümünü engelleme.
- Vardiya sorumlusunun kayıtları gözden geçirmesi, planlı süre/adet/fire/not/duruş düzeltmesi ve onaylaması; düzenleme yeniden onay durumuna alır.
- Bir bölümde birden fazla duruş nedeni.
- Ürün varsayılan ideal süresi ve makine–ürün özel hızı; her kayıt kullanılan hızı saklar. Tek HTML uygulamasındaki gibi bölüm bazında net sürenin %110’una kadar ideal-hız toleransı korunur; %100 üzerindeki OEE/performans uyarıyla gösterilir, kırpılmaz.
- OEE panosu: yönetici tarafından tesis bazında ayarlanabilen hedef; tarih aralığı ve makine filtreleri; makine hedef çizgisi, günlük OEE eğilimi, planlı süre/kayıp dağılımı, duruş payı, vardiya karşılaştırması ve öncelikli içgörüler; raporu yazdırma.
- Vardiya girişinde mevcut ve yeni ürün bölümlerini birlikte hesaplayan canlı OEE/kullanılabilirlik/performans/kalite önizlemesi; kapasite, çevrim hızı, fire ve duruş doğrulama uyarıları. Kayıttan sonra aynı tarih/vardiya korunarak sıradaki makineye geçilir; tek ürünlü girişte ürün ve planlı süre taşınır.
- Kayıt listesinde metin arama; tarih aralığı, makine, ürün ve inceleme durumu filtreleri; Türkçe Excel uyumlu CSV dışa aktarma (formül enjeksiyonuna karşı hücre nötrleştirme dahil) ve olay bazlı audit log. Filtre seçenekleri yalnızca sunucunun mevcut firma/tesis/makine kapsamı için döndürdüğü kayıtlardan üretilir. Yönetici, kayıt bölümünü gerekçe ve tam onay ifadesiyle geri alınabilir şekilde arşivleyebilir veya kapasite uygunsa geri yükleyebilir; arşivlenen bölümler etkin listeler/OEE’den çıkarılır, fiziksel veri ve duruşlar korunur, her iki işlem audit edilir. Kalıcı tekil silme sunulmaz.
- Yönetici için eski tek HTML prototipi ve yeni dışa aktarma CSV’leriyle uyumlu CSV içe aktarma; yazmadan önce önizleme, yinelenen satır atlama, satır hata raporu, transaction/rollback, tenant kapsamı ve audit kaydı.
- Firma yöneticisi için tenant kapsamlı JSON yedeği indirme; yedeği checksum/kapsam doğrulamasından geçirme, hiçbir şeyi değiştirmeyen geri yükleme önizlemesi ve yalnızca eksik kayıtları ekleyen, atomik ve audit edilen geri yükleme.
- Yöneticiye özel, yalnızca seçili tesisin vardiya/üretim/duruş geçmişini kalıcı olarak temizleme. Önce sunucunun ürettiği firma yedeği indirilip aynen geri yüklenerek doğrulanır; ardından parola ve etkinse tek kullanımlık MFA doğrulaması, kısa süreli yetki ve tam yazılı onay gerekir. Transaction yalnızca seçili tesis geçmişini ve bağlı alt kayıtları siler; tenant/site tanımları, kullanıcılar, roller, MFA, diğer tesisler ve audit geçmişi korunur. Yedek/restore doğrulaması başarısızsa silme kapalı kalır.
- Yalnızca üretim dışı ortamda yönetici için, boş tesise 14/30/60 günlük kurgusal örnek veri yükleme; gruplar audit kimliğiyle işaretlenir. Kaldırma yalnızca seçilen örnek bölümleri siler, aynı vardiyadaki gerçek bölümleri ve diğer tesisleri korur; üretimde araç kapalıdır.
- Giriş/davet kabulü için temel deneme sınırı; tarayıcıdan gelen yazma isteklerinde Origin doğrulaması. Security response headers, sağlık/readiness kontrolü, request-ID/structured HTTP logs ve bearer-protected Prometheus metrik endpoint’i.

## Yerel çalıştırma

Bu proje için önerilen Node sürümü `.nvmrc` içinde sabitlenen Node 22’dir. `nvm` kullanıyorsanız proje klasöründe:

```bash
nvm install
nvm use
npm ci
npm start
```

`nvm` yoksa Node 22 LTS’yi kurup yeni bir Terminal açın; `node -v` çıktısının `v22.x` olduğunu doğrulayın. macOS’ta klasör adında boşluk varsa `cd "/path/to/fabrika-lite-web-mvp 4"` biçiminde tırnak kullanın; klasör yolunu tek başına komut olarak çalıştırmayın. Ekran görüntüsündeki `Node 26 / No prebuilt binaries found` hatası `better-sqlite3` için yerel derlemeye düşüldüğünü ve Xcode Command Line Tools bulunmadığını gösteriyor: önerilen çözüm Node 22’ye geçmek; Node 26’da kalınacaksa `xcode-select --install` ile Apple Command Line Tools kurup `npm ci` komutunu yeniden çalıştırın. Uygulama `http://localhost:3000` adresinde açılır. Veri dosyası ve oturumlar `data/fabrika-lite.sqlite` içine yazılır. Alternatif veritabanı yolu için `DB_FILE=/tmp/fabrika-test.sqlite` kullanılabilir. Boş bir yerel veritabanı ilk kez oluşturulurken panoyu ayrıntılı göstermek için son 30 güne ait kurgusal örnek üretim kayıtları eklenir; süreyi `FABRIKA_DEMO_DAYS=0..60` ile ayarlayın. Var olan veritabanına örnek satırlar otomatik eklenmez. Üretim dışı ortamda yönetici, **Ayarlar → Örnek veri araçları** bölümünden kayıt içermeyen yeni bir tesise 14, 30 veya 60 takvim günlük örnek yükleyebilir. Örnek grubu aynı bölümden geri alınabilir; sadece o gruptaki sentetik bölümler silinir, gerçek üretim bölümleri korunur. Üretim modunda bu arayüz/API kapalıdır. İzole önizlemede tarayıcı çerezleri engellenirse `PREVIEW_SESSION_HEADER=true` oturum köprüsü kullanılabilir; bu köprü `NODE_ENV=production` iken her zaman kapalıdır. Yerel geliştirmede varsayılan oturum anahtarı vardır; dağıtımda mutlaka özel bir `SESSION_SECRET` belirleyin.

Üretim modunda (`NODE_ENV=production`) uygulama üretilmiş, en az 32 karakterli ve şablon yer tutucusu olmayan `SESSION_SECRET` olmadan başlamaz; bozuk/şablon `MFA_ENCRYPTION_KEY`, eksik/göreli/release içi `DB_FILE`, loopback dışı `HOST`, tekrar kullanılan session/MFA/metrics anahtarları ve ayarlı bırakılmış `REPLACE_...` mail/metrics değerleri de fail-fast reddedilir. MFA, bind ve DB yolu doğrulanmadan SQLite dosyası açılmaz/oluşturulmaz. `HOST` belirtilmemişse yalnızca `127.0.0.1` üzerinde dinler ve oturum cookie’si otomatik `Secure` olarak ayarlanır. HTTPS sonlandıran proxy/host yapılandırması ayrıca doğrulanmalıdır. Tek sunuculu SQLite pilotunun service account, ayrı yedek hesabı, loopback Nginx ve kurtarma adımları için [`docs/deployment-runbook.md`](docs/deployment-runbook.md) belgesini; son repo denetimi ve kalan release-blocker’lar için [`docs/release-audit.md`](docs/release-audit.md) belgesini kullanın. Secret’lar app ve backup env dosyalarından yüklüyken `npm run production:preflight`, secret uzunluğu/yer tutucu kontrolleri ve key ayrımını, gönderici adresi biçimini, HTTPS origin’i, loopback bind’i ve veri/yedek yollarını secret değerlerini yazdırmadan denetler; gerçek entropiyi, DNS/SPF/DKIM’i, TLS’nin canlı çalışmasını veya host dosya izinlerini doğrulamaz. Kurulu Linux hostta root olarak `npm run deployment:check`, protected env dosyalarının içeriğini okumadan ownership/mode, ayrı servis hesapları, root-owned immutable release, SQLite/WAL/SHM erişimi ve şifreli yedek sahipliği/izinlerini kontrol eder. Çalıştırma komutu `docs/deployment-runbook.md` içindedir; ACL/mount seçenekleri ve gerçek deployment yine operatör doğrulaması ister. Şablonlar herhangi bir sunucuya burada kurulmuş değildir.

Self-service firma kaydı e-posta doğrulaması gerektirir. Yerel prototipte e-posta gönderilmez; doğrulama bağlantısı ekranda gösterilir. Üretimde kayıt endpoint’i, e-posta teslimi yapılandırılmadıysa kapalı kalır. Kayıt formu botlara karşı iki katmanla korunur: kullanıcıya görünmeyen bir tuzak alan doldurulursa hiçbir kayıt oluşturulmadan normal yanıt döner, ayrıca son bir saatteki doğrulanmamış firma kaydı sayısı `REGISTRATION_HOURLY_LIMIT` (varsayılan 30) değerini aşarsa yeni kayıtlar 429 ile geçici olarak reddedilir. Bu, IP başına mevcut deneme sınırına eklenir; yüksek trafikli herkese açık yayında Cloudflare Turnstile gibi bir CAPTCHA hâlâ önerilir.

Resend sağlayıcısı için şu ortam değişkenleri gerekir:

```bash
NODE_ENV=production
SESSION_SECRET=<en-az-32-karakterlik-rastgele-gizli-deger>
PUBLIC_APP_URL=https://uygulama.ornek.com
RESEND_API_KEY=<resend-api-key>
RESEND_FROM_EMAIL="Fabrika Lite <noreply@ornek.com>"
MFA_ENCRYPTION_KEY=<32-baytlik-base64-anahtar>
BACKUP_ENCRYPTION_KEY=<ayri-32-baytlik-base64-anahtar>
METRICS_BEARER_TOKEN=<en-az-32-karakterlik-scrape-gizlisi>
```

`MFA_ENCRYPTION_KEY` ve `BACKUP_ENCRYPTION_KEY` birbirinden bağımsız, üretimde 32 baytlık Base64 veya 64 karakter hexadecimal anahtar olmalıdır (`openssl rand -base64 32`). Production uygulaması eksik/bozuk `MFA_ENCRYPTION_KEY` ile açılmaz. İkisini de secret manager dışında saklamayın; MFA ve yedek anahtarları için ayrı rotation/escrow planı tutun. Anahtar kaybında MFA sırları açılamaz; yedek anahtarı kaybolursa tam yedekler geri yüklenemez. Yerel geliştirmede MFA anahtarı geliştirme oturum anahtarından türetilir; yedek anahtarı açıkça yapılandırılmalıdır.

`GET /api/health` DB readiness ve HTTP status verir. Kurulumdan sonra `npm run production:smoke` komutunu `NODE_ENV=production`, loopback `HOST`/`PORT` ve gerçek `PUBLIC_APP_URL` ortam değişkenleriyle çalıştırın; loopback ve herkese açık HTTPS health endpoint’lerini, TLS doğrulamasını ve güvenlik başlıklarını salt-okunur biçimde test eder. Kullanım örneği `docs/deployment-runbook.md` içindedir; gerçek host gerekir ve uygulama verisi yazmaz. Production `/internal/metrics` yalnızca 32+ karakterli `METRICS_BEARER_TOKEN` Authorization başlığıyla erişilir; counters process-local’dır, merkezi monitoring/Alertmanager, TLS/secret provisioning ve notification channel deployment tarafında kurulmalıdır. JSON API logları request ID, method/path/status/duration tutar; query/body/token/email yazmaz. Prometheus rule şablonu `deploy/monitoring/prometheus-alerts.yml` içindedir.

### Yerel demo hesapları

Yalnızca üretim dışı yerel çalıştırmada seed edilir; parolaları `demo123`:

- `admin@demo.local` — firma yöneticisi
- `vardiya@demo.local` — vardiya sorumlusu
- `operator@demo.local` — operatör
- `rapor@demo.local` — görüntüleyici

## Parola sıfırlama

Giriş ekranındaki **Parolanızı mı unuttunuz?** akışı, hesabın varlığını açıklamayan yanıt verir. Üretimde bağlantı Resend üzerinden e-postayla gönderilir; geliştirme ortamında test bağlantısı ekranda gösterilir. Token veritabanında yalnızca SHA-256 özetiyle tutulur, bir saat geçerlidir ve tek kullanımlıdır. Parola değişince kullanıcının mevcut oturumları iptal edilir ve parola değişikliği audit kaydına eklenir.

## Kullanıcı daveti

Yönetici daveti e-posta adresine ve yalnızca seçilen tesis/rol/makine kapsamına bağlar. Üretimde Resend, herkese açık 72 saatlik tek kullanımlık bağlantıyı e-postalar; raw token veritabanında tutulmaz. Teslim hatası durumunda yönetici arayüzünden yeniden gönderim token’ı döndürür ve önceki bağlantıyı geçersiz kılar. Yerel mod provider çağrısı yapmadan geliştirme linki üretir.

Davet edilen adres mevcut hesaba aitse yeni parola/hesap oluşturulmaz: kullanıcı mevcut parola ve varsa MFA ile giriş yapar, oturum e-postası davet e-postasıyla eşleştiğinde sadece davet edilen rol ataması mevcut kullanıcı kimliğine eklenir. Eşleşmeyen giriş/oturum 403 ile reddedilir. Yeni kullanıcı ise davet token’ıyla adresini doğrular, en az 10 karakterli kendi parolasını belirler.

## İki aşamalı doğrulama (MFA)

Kullanıcı **Ayarlar → İki aşamalı doğrulama** bölümünden TOTP tabanlı authenticator doğrulamasını kurabilir. Kurulum mevcut parolayı ve uygulamadaki ilk kodu gerektirir. Parola sonrasında girişte 6 haneli TOTP veya tek kullanımlık kurtarma kodu sorulur; kod denemeleri sınırlıdır ve TOTP tekrar kullanımı engellenir. Kurtarma kodları yalnızca bir kez gösterilir, veritabanında hash’leri saklanır. TOTP sırrı AES-256-GCM ile kullanıcı kimliğine bağlı olarak şifrelenir; üretimde `MFA_ENCRYPTION_KEY` zorunludur. Eski, kullanıcıya bağlanmamış şifreli kayıtlar mevcut anahtarla başarıyla doğrulandıklarında yeni biçime çevrilir. Anahtar kaybında sırlar açılamaz.

MFA anahtarı rotasyonu için SQLite kullanan uygulamayı tamamen durdurun; protected secret environment’ta `MFA_OLD_ENCRYPTION_KEY`, `MFA_NEW_ENCRYPTION_KEY`, birbirinden farklı `BACKUP_ENCRYPTION_KEY` ve `BACKUP_DIR` ayarlayıp `DATABASE_QUIESCED=YES MFA_ROTATION_CONFIRMATION=REWRAP_MFA_SECRETS npm run mfa:rotate-key` çalıştırın. Araç önce şifreli tam veritabanı güvenlik yedeği üretip doğrular, sonra iki MFA tablosunu tek transaction içinde yeniden şifreler ve her satırı doğrular; herhangi bir hata tüm DB değişikliklerini geri alır. Başarıdan sonra uygulamanın `MFA_ENCRYPTION_KEY` değerini yeni anahtara alın, açılışı/smoke testini doğrulayın ve eski anahtarı yedek saklama/geri dönüş süresi bitene kadar ayrı escrow’da koruyun. Bu araç gerçek üretim veritabanında burada çalıştırılmamıştır.

## CSV içe aktarma

Yönetici, **Kayıtlar → CSV içe aktar** bölümünden bir UTF-8 `.csv` veya `.txt` dosyası seçer. Uygulama önce veritabanına yazmayan bir önizleme gösterir; geçerli satırlar, yinelenen kayıtlar, satır hataları ve oluşturulacak tanımlar listelenir. Hatalı satır varsa geçerli satırları aktarmak için ayrıca onay gerekir. Bir dosya en fazla 900 KB ve 5.000 veri satırı olabilir.

Hem tek HTML prototipinin `Tarih / Makine / Bölüm / Vardiya / Ürün…` CSV başlıkları hem web uygulamasının `Tarih / Makine kodu / Makine / Hat / Vardiya…` dışa aktarma başlıkları desteklenir; noktalı virgül veya virgül ayırıcı, BOM, Türkçe ondalık değerler, çok satırlı/tırnaklı hücreler ve eski duruş JSON biçimi tanınır. İçe aktarılan bölüm mevcut tenant/tesis kapsamına yazılır, sunucu tarafında vardiya kapasitesi, ideal hız/OEE (aynı %110 net-süre toleransı dahil), adet, fire, tarih ve duruşlar doğrulanır; mevcut kayıtlar güncellenmez, aynı vardiya/ürün yinelenirse atlanır. Yeni tanımlar audit kaydıyla oluşturulabilir; içe aktarılan üretim bölümleri normal inceleme/onay akışında bekler.

## Firma yedeği ve geri yükleme

**Ayarlar → Firma yedeği** yalnızca firma yöneticilerine görünür. JSON yedeği aynı firma ve tüm tesislerindeki makine/ürün/vardiya/duruş tanımlarını, hızları, vardiya/üretim/duruş kayıtlarını ve audit geçmişini içerir. İçe aktarma en fazla 20 MB ve 100.000 veri satırı kabul eder; dosya checksum’u, firma/tesis kimlikleri ve kayıt ilişkileri doğrulanır.

Yükleme önce yazmayan bir önizleme sunar. Yalnızca açık onaydan sonra aynı kayıt kimliği ve içeriğine sahip satırlar yinelenen sayılır; geri yükleme **eksik** satırları transaction içinde ekler. Mevcut satırlar güncellenmez veya silinmez; çakışma olursa işlem bütünüyle geri alınır. Kullanıcı hesapları, parola hash’leri, rol/tesis yetkileri, oturumlar, MFA sırları ve kurtarma kodları dışarı aktarılmaz ya da geri verilmez. Bu özellik aynı mevcut firma ve tesis kimlikleri içinde veri kurtarmaya yöneliktir; tam veritabanı yedeğinin yerine geçmez.

## Tesis üretim geçmişini temizleme

**Ayarlar → Üretim geçmişini temizle** yalnızca firma yöneticilerine görünür ve yalnızca oturumun seçili olduğu firma/tesis için kapsamlanır. Uygulama önce sunucu tarafından oluşturulan, aynı tenant JSON yedeğiyle aynı formatta bir yedek indirir. Yönetici bu dosyayı güvenli bir konuma kaydettikten sonra aynısını tekrar yükler. Sunucu tek kullanımlık 30 dakikalık bilet, checksum ve sunucu tarafından verilen backup ID’sini, firma/tesis kapsamını ve mevcut tenant snapshot’ını doğrular; ayrıca yedeğin geri yükleme önizlemesini yazmadan çalıştırır. Dosya büyükse, bozuksa, yeniden imzalanmışsa, eskiyse, kapsam dışıysa veya restore doğrulamasından geçmezse silme başlamaz.

Yedek doğrulandıktan sonra yönetici mevcut parolasını yeniden girer; MFA etkinse authenticator kodu ya da kullanılmamış kurtarma kodu da gerekir. Bu adımın yetkisi 5 dakika geçerlidir. Son olarak `DELETE_SITE_PRODUCTION_HISTORY` ifadesi aynen yazılmalıdır. Tek SQLite transaction’ında yalnızca o tesisteki `shift_runs` silinir; bağlı üretim bölümleri ve duruşlar FK cascade ile silinir. Makine/ürün/vardiya/duruş tanımları, kullanıcılar, roller, MFA, firma/tesis kimliği, diğer tesisler ve tüm mevcut audit kayıtları korunur. Yeni `site_production_history / purge` audit kaydı yedek ID/checksum ve silinen adetleri içerir. Son doğrulamadan sonra üretim verisi değişmişse hiçbir kayıt silinmez ve işlem yeni yedekle baştan başlatılır.

Bu, uygulama verisi için mevcut tenant JSON yedeğini kullanır; parola/MFA/oturum gibi kimlik verilerini içermez ve tam, şifreli SQLite yedeğinin yerine geçmez. Uygulamanın tam yedekleme/saklama altyapısı canlı ortama ayrıca kurulmalı ve düzenli geri yükleme tatbikatı yapılmalıdır.

## Şifreli tam veritabanı yedeği ve tatbikat

`npm run backup:full`, SQLite online snapshot’ını uygulama tabloları dahil komple alır (kullanıcı/parola hash’leri, rol atamaları, oturumlar, MFA şifreli sırları, audit ve üretim verisi dahildir), AES-256-GCM ile şifreleyip yalnızca `BACKUP_DIR` içinde 0700 dizin/0600 dosya izinleriyle yazar ve başarı bildirmeden önce dosyayı geri okuyup kimlik doğrulama/SQLite integrity kontrolünden geçirir. Bu, tenant JSON yedeğinden ayrı ve daha hassas bir felaket-kurtarma yedeğidir. `BACKUP_ENCRYPTION_KEY` zorunludur; 14 günlük dosya saklama varsayılanı yapılandırılabilir. Snapshot üst sınırı 512 MiB’dir ve oluşturma sırasında bellek kullanımı veritabanı boyutunun birkaç katına çıkabilir; daha büyük üretim DB’leri için yönetilen PostgreSQL/storage-native backup kullanılmalıdır.

```bash
export DB_FILE=/var/lib/fabrika-lite/fabrika-lite.sqlite
export BACKUP_DIR=/var/backups/fabrika-lite
export BACKUP_ENCRYPTION_KEY="$(openssl rand -base64 32)" # bir defalık üretin; her çalıştırmada yeniden üretmeyin
npm run backup:full
npm run backup:verify -- /var/backups/fabrika-lite/fabrika-full-....flb
npm run backup:drill -- /var/backups/fabrika-lite/fabrika-full-....flb
```

`backup:verify` anahtar/doğrulama tag’ini ve SQLite bütünlüğünü denetler. `backup:drill` gerçek tam yedeği geçici, izole bir veritabanına geri yükleyip tablo/foreign-key kontrolleri yapar ve tatbikat kopyasını siler; bu proje testi yerel fixture üzerinde çalışır, gerçek üretim yedeğine tatbikat yapıldığı anlamına gelmez. Günlük çalıştırma için `deploy/systemd/fabrika-lite-backup.{service,timer}` şablonlarını kurup `deploy/backup.env.example` dosyasını güvenli bir secret dosyasına dönüştürün; timer bu workspace’te etkinleştirilmemiştir. Anahtar yedeklerle aynı diskte tutulmamalıdır.

Gerçek veritabanını değiştiren restore yalnızca uygulama ve tüm writer süreçleri durdurulduktan, hedef/anahtar doğrulandıktan ve ikinci bir operatör onayıyla yürütülmelidir. Komut eski hedefi önce **şifreli** geri dönüş yedeğine alır, açılmış snapshot bütünlüğünü doğrular ve atomic dosya değiştirme uygular:

```bash
DATABASE_QUIESCED=YES RESTORE_CONFIRMATION=REPLACE_DATABASE \\
  npm run backup:restore -- /secure/path/fabrika-full-....flb
```

Tam yedekler parola/rol/oturum bilgisi içerir: sınırlı erişimli, şifreli off-site/object storage, key escrow/rotation, saklama-imha politikası ve düzenli **gerçek üretim geri yükleme tatbikatı** ayrıca sağlanmalıdır. Bu teslimatta otomatik yedekleme kodu ve systemd şablonu vardır; dış ortama kurulum, schedule çalışması ve production restore tatbikatı yapılmış değildir.

## Testler

```bash
npm test
```

Testler Node 22’de sırayla çalışır; `.github/workflows/ci.yml` push/PR ve haftalık zamanlamada kilitli kurulum, JS sözdizimi, testler ve tam `npm audit` denetimini çalıştırır. CI dağıtım yapmaz; erişim anahtarı veya production secret kullanmaz. Mevcut PostgreSQL migration/store altyapısını gerçek managed PostgreSQL üzerinde sınamak için, yalnızca ayrı ve silinebilir test veritabanında `FABRIKA_TEST_POSTGRES_URL` ile `FABRIKA_TEST_POSTGRES_DISPOSABLE=YES_I_AM_USING_A_DISPOSABLE_DATABASE` ayarlayıp `npm run test:postgres-live` çalıştırın; harness rastgele şema oluşturup testi bitince siler. Ayrıntı ve sınırlar [`docs/postgres-integration.md`](docs/postgres-integration.md) belgesindedir; bu test API runtime’ını PostgreSQL’e taşımaz.

`npm test`; API/kripto/restore testlerine ek olarak JSDOM ile gerçek `app.js` üzerinde boş pano yönlendirmesini, kayıp dağılımı/günlük trend/içgörü/vardiya karşılaştırması ve rapor yazdırma seçeneklerini, Kayıtlar ekranında tarih/makine/ürün/onay filtreleri, arama, sayaç, sıfırlama ve filtre sonrası inceleme kontrollerini; geri alınabilir arşivleme/geri yüklemede rol, audit, kapasite ve veri korumasını, OEE formül rehberini, tesis hedefinin ve tenant kapsamlı firma adının kaydedilmesini, canlı OEE önizlemesini ve %110 net süre toleransındaki uyarı/sınır davranışını, kayıt sonrası sıradaki makineye tarih/vardiya/tek ürün süre taşımasını, manuel veri/PLC ayrımını, adet-fire açıklamalarını ve üretime hazırlık kontrol listesini; MFA kurulum, recovery challenge, kapatma ve yeni/mevcut kullanıcı daveti uçtan uca UI akışını; self-service kayıt, parola sıfırlama token’ının hash’lenmesi/tek kullanımı/süresi ve oturum iptalini, hesap varlığını açıklamayan production yanıtını, preview-session bridge ile cookie’siz giriş ve bozuk token’dan toparlanmayı; TOTP MFA kurulumu, kullanıcıya bağlı AES-GCM sır şifrelemesi, eski AAD’siz şifreli sırların başarılı doğrulama sonrası yeni biçime taşınması, tekrar/yanlış kod reddi, tek kullanımlık kurtarma kodları ve kapatma akışını; mevcut hesapla çapraz tenant davet bağlama, farklı hesapla kabul engeli, yeni kullanıcı davet kabulü, token rotasyonu, production e-posta gönderimi ve başarısız teslimat retry akışını; tanım yönetiminin doğrulama, tenant/rol kapsamı, pasifleştirme/yeniden etkinleştirme ve geçmiş ideal süre/kapasite snapshot’larını; güvenli CSV önizlemesi, eski/yeni şema uyumluluğu, yinelenen ve hatalı satır işlemi/rollback; tenant yedek checksum/rol denetimi, yazmayan önizleme, eksik kayıt ekleme, çakışmada mevcut veriyi koruma ve rollback; ayrıca AES-256-GCM tam SQLite yedeği, yanlış anahtar/bozuk tag reddi, parolalar/roller/oturum/MFA dahil restore, pre-restore encrypted safety backup ve integrity check; site OEE hedefi doğrulama/rol/audit, boş tesiste site kapsamlı örnek veri yükleme, üretim ortamı engeli ve yalnızca işaretli örnek veriyi audit ederek silme/gerçek kayıtları koruma; üretim geçmişi temizliğinde yönetici/tesis kapsamı, server-issued yedek eşleşmesi, no-write restore rehearsal, MFA/parola step-up, tek kullanımlık/süreli yetkiler, tam onay ifadesi, audit kaydı ve diğer tesis/tenant/tanımların korunması; vardiya kapasite/OEE, inceleme/düzeltme/onay, session, Origin/rate-limit, audit ve eşzamanlılık akışlarını kontrol eder. MFA key-rotation fixture testleri eski ve yeni formatları, ayrı ve doğrulanmış pre-rotation yedeği, quiescence/confirmation guard’larını ve bir satır açılamadığında transaction rollback’ini doğrular. Production yapılandırma testleri eksik/bozuk/yer tutucu MFA anahtarı ve yer tutucu session/metrics ayarıyla açılışın reddini, SQLite runtime’ında `DATABASE_URL` guard’ını, doğru ayarla boş/demosuz üretim başlangıcını ve production sunucusunun varsayılan loopback bind’i üzerinden readiness yanıtını doğrular. `production:preflight` testleri secret uzunluğu/yer tutucu ve key ayrımı, HTTPS/public mail adresi, loopback bind ve release dışı DB/yedek yollarını denetler; secret değerlerini sonuçta göstermez. `production:smoke` birim testleri loopback/public URL, sağlıklı production payload ve güvenlik header’larını, ayrıca bozuk bind/origin/health/header durumlarında fail-closed davranışı doğrular; gerçek TLS/DNS testi yalnızca kurulu hostta yapılabilir. `deployment:check` fixture testleri korumalı env dosyaları, root-owned immutable release, DB/WAL/SHM izinleri, güvenli yedek klasörü, başlangıçta DB’nin yokluğu ve symlink/izin hatalarını doğrular; gerçek owner-ID kontrolü kurulu Linux hostta root olarak yapılmalıdır. Dağıtım şablonu testleri app/backup kimlik ayrımını, yedek anahtarının app environment’ında bulunmamasını, Nginx forwarded-header/metrics sınırını ve `UMask=0027` ile SQLite DB/WAL/SHM dosyalarının yalnızca uygulama/backup grubuna okunabilir olmasını denetler; sistemd/Nginx burada bir hosta kurulmuş veya gerçek TLS altında denenmiş sayılmaz. PostgreSQL testleri PGlite’in gömülü motorunda şema/kolon eşliği, case-insensitive uniqueness, migration checksum/tekrar çalıştırma, session ve rate-limit SQL’ini denetler; gerçek PostgreSQL sunucusunda çoklu bağlantı/eşzamanlılık testinin yerine geçmez.

## Bu prototipin sınırları

Bu **pilot/prototip**; üretim ortamına doğrudan dağıtılmamalıdır.

- Demo firma ve dört demo hesabı yalnızca `NODE_ENV` üretim olmayan yerel/prototip çalıştırmada seed edilir; yeni üretim veritabanı boş başlar. Self-service firma kaydı e-posta doğrulamasıyla çalışır. Üretim e-posta sağlayıcısı/alan adı/kimlik bilgileri bu teslimatta kurulmamıştır.
- Kullanıcı daveti production ortamında Resend üzerinden e-posta gönderir; e-posta kimlik bilgileri yoksa işlem kapalı kalır. Yerel mod yalnızca test linki gösterir. Gerçek gönderim ve mailbox teslimi harici sağlayıcı/alan adı doğrulaması ister.
- Çalışan uygulama hâlâ tek süreç/SQLite içindir; PostgreSQL runtime/repository adaptörü yoktur. PostgreSQL baseline şeması, tesis OEE hedefi için checksum’lu ileri migration ve advisory-lock migration runner’ı ve paylaşımlı session/rate-limit store sınıfları eklendi; migration/schema/store SQL’i PGlite’in gömülü PostgreSQL WASM motorunda test edildi, ancak desteklenen bir PostgreSQL sunucusunda veya çoklu bağlantı/eşzamanlı yazıcı koşullarında çalıştırılmadı ve uygulamaya bağlanmadı. `npm run db:migrate:postgres` yalnızca `DATABASE_URL` ile şema migration’ını çalıştırır; mevcut API’yi PostgreSQL’e geçirmez ve üretim veritabanında henüz kullanılmamalıdır. Bu SQLite runtime yanlışlıkla `DATABASE_URL` ile başlatılırsa sessizce SQLite’a düşmek yerine açılışı reddeder. Prod SaaS için senkron SQLite çağrılarını transaction/async uyumlu depolama katmanına taşımak ve gerçek PostgreSQL entegrasyon/çoklu-yazıcı testlerini tamamlamak gerekir.
- Uygulama oturumları ve rate-limit durumu hâlen SQLite’tadır; yeni PostgreSQL store sınıfları devre dışı bırakılmıştır ve çok sunuculu üretim altyapısı sayılmaz. Yeni logging/security headers/readiness kontrolü eklendi ama merkezi log/metrics/alert/incident sistemi bağlanmamıştır.
- TOTP MFA, AES-256-GCM ile kullanıcıya bağlanmış şifreli sır, eski ciphertext uyumluluğu, tek kullanımlık hash’li kurtarma kodları ve login challenge mevcuttur. SQLite için yedekli MFA key-rotation CLI’si eklendi fakat gerçek veride çalıştırılmadı; secret-manager güncellemesi/escrow, yardım masası/anahtar kaybı prosedürü, MFA zorunluluk politikası ve production rotation tatbikatı hâlâ gerekli.
- Tenant JSON ve şifreli tam SQLite yedek aracı, doğrulama/tatbikat komutları ve systemd timer şablonu mevcuttur. Timer çalıştırılmamış/kurulmamış, off-site hedef/secret manager sağlanmamış, production veritabanı geri yükleme tatbikatı yapılmamıştır.
- CSP/security headers, Origin denetimi ve temel auth rate limit uygulandı; bağımsız penetrasyon testi, KVKK veri envanteri/retention, aydınlatma-metni/hukuki inceleme, DPA ve incident response bu kod değişikliğinden tamamlanmış sayılmaz.
- Gerçek zamanlı PLC/SCADA/OPC UA/Modbus/SAP ERP bağlantısı, edge gateway/telemetri, makine alarmı/uyarı kanalı ve gelişmiş planlı/öngörü raporları henüz bağlı değildir. SAP hedefi seçildi ancak ürün/sürüm/API ve veri akışı; PLC protokolü ve tag’ler henüz bilinmiyor. Saha güvenliği ve mapping netleşmeden canlı veri uydurulmaz; non-secret teknik keşif formu [`docs/integration-discovery-checklist.md`](docs/integration-discovery-checklist.md) içindedir.
- Dış müşteri verisi veya halka açık üretim dağıtımı öncesinde PostgreSQL’e gerçek migrasyon, e-posta/domain doğrulaması, secrets/backup/alert kurulumu, bağımsız güvenlik-KVKK incelemesi, tenant yetki testi ve gerçek geri yükleme tatbikatı gereklidir.

## Başlangıç mimarisi

- Arayüz: bağımlılıksız, duyarlı HTML/CSS/JS.
- API: Node.js + Express.
- Prototip veritabanı: SQLite (`better-sqlite3`).
- Üretim hedefi: PostgreSQL, kalıcı oturum deposu, yönetilen kimlik doğrulama ve otomatik yedek. OEE/kapasite iş kuralları sunucu tarafında kalmalıdır.
