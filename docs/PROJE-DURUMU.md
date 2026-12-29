# Proje Durumu ve Devir Notları

> Bu dosya, canlı sistemin **kod dışında kalan** bilgisini taşır: ne yapıldı, ne bilerek
> yapılmadı, hangi kararlar kullanıcıyı bekliyor. Yeni bir oturum ya da yeni bir makine
> bu dosyayı okuyarak kaldığı yerden devam edebilir.
>
> **Son güncelleme: 13 Eylül 2026 — sürüm v1.3.2**

## Sistem özeti

Kafede **tek bir Windows PC** üzerinde çalışan canlı bir POS. Operatör bilgisayarı
**hiç kapatmıyor** — uygulama günlerce açık kalıyor. Bu yüzden uzun çalışma süresine
bağlı hatalar (bellek büyümesi, renderer çökmesi, oturum yenileme) burada günlük
olaydır, kenar durum değil.

- Supabase projesi: `bhxqjrocctiqoaxvooho` (eu-north-1, Postgres 17)
- Release: **yalnızca `v*` tag'i** CI'ı tetikler. `main`'e push tek başına release üretmez.
- Uygulama **kendini günceller**: açılışta ve 4 saatte bir kontrol eder, indirince
  kullanıcıya sorar, "Daha Sonra" dense bile `autoInstallOnAppQuit = true` sayesinde
  sonraki kapanışta kurulur. Yani **tag atmak = güncelleme canlı kasaya gider.**
- Yerel geliştirme için `.env` gerekir (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`).
  Değerler Supabase panelinden veya GitHub Actions secrets'tan alınır. **Repoya girmez.**
- Ana süreç logu: `%APPDATA%\Mars Lounge Cafe\logs\main.log`
- Yerel veritabanı: `%APPDATA%\Mars Lounge Cafe\san-lucas.db`

## Bilinmesi şart olan iki mimari gerçek

### 1. Yerel veritabanı kaynak, Supabase kopya

Raporlar yerel sql.js üzerinden okur. `sync.js` yalnızca yerelde bilinmeyen siparişleri
çeker (`filterUnknownRemoteOrders`), mevcut satırların üzerine asla yazmaz.
Sonuç: **yerel dosyanın kaybı, geri dönüşü olmayan geçmiş kaybıdır.**

`COMPLETED_PULL_WINDOW_DAYS = 30` (`src/lib/sync.js:50`) — boş bir yerel veritabanı
sunucudan yalnızca son 30 günü çeker.

Bazı veriler **yalnızca yerelde** yaşar, sunucuda karşılığı yoktur:
`table_defs` (masa isimleri), personel izinleri, `offline_credentials`,
`product_variant_ingredients`, ve `cash_amount` / `card_amount` / `iban_amount` /
`veresiye_amount`.

**Hedef mimari:** Supabase kaynak, yerel = çevrimdışı tamponu ve önbellek.
Sırayla: (a) boş yerelde tüm geçmişi çek, (b) eksik kolonları push et,
(c) local-only tabloları senkronize et.
Uzun vade: `better-sqlite3` — sql.js her değişiklikte tüm dosyayı yeniden yazıyor,
bu bir ana veri deposu için doğası gereği kırılgan.

### 2. Tanı logları olmadan üretimde kör kalınır

Paketlenmiş uygulamada `console.log` hiçbir yere gitmez. v1.3.2'de dosya loglaması
eklendi. Yeni tanı eklerken mutlaka `logLine()` kullan.

## Yapılanlar (v1.3.1 + v1.3.2)

| Alan | Değişiklik |
|---|---|
| Veri dayanıklılığı | `db-write` atomik (tmp → `.bak` → rename); yazma hatası `{ok, error}` dönüyor ve ekranda kalıcı kırmızı banner çıkıyor. Önceden tamamen sessizdi — saatlerce süren veri kaybının muhtemel sebebi buydu |
| Bozuk veritabanı | Sessiz sıfırlama kaldırıldı; `.bak`'tan kurtarma denenir, olmazsa görünür uyarı |
| Kapanış | Pencere `close` ve `before-quit`'te bekleyen yazma flush ediliyor (3 sn timeout; uygulama asla kapanamaz duruma düşmez) |
| Çökme | `render-process-gone` → otomatik reload + crash-loop koruması (5 dakikada 3); `unresponsive` / `responsive` loglanıyor |
| Bakım | 05:00–07:00 arası reload, **yalnızca renderer onaylarsa**; açık masa, süren senkron veya bekleyen veri varsa onaylamaz, onaydan önce flush eder |
| Hata görünürlüğü | ErrorBoundary + global `error` / `unhandledrejection`; ana süreçte `uncaughtException` yakalanıp dosyaya yazılıyor |
| Senkron | FK ihlali (23503) alan silme istekleri kuyruktan düşüyor — dakikalık sonsuz döngü durdu |
| Yarış | Silinen ürün, 1 sn'lik debounce içinde gelen senkronla geri gelmiyor (8 sn TTL'li koruma listesi) |
| Para | İndirim, ürün silinince yeniden sınırlanıyor (hesap sıfıra düşemiyor); tahsilat hatası görünür, çift tahsilat kilitli |
| Yeni özellik | **Masayı İptal Et** — tüm masa veya tek grup, onay zorunlu, ödeme almış masada devre dışı, uzak siparişler silinmez `cancelled` işaretlenir. `cancel_order` iznine bağlı ve bu izin **varsayılan kapalı** |
| Güvenlik | Sıfırlama: admin + yazılı onay (`SIFIRLA` / `TUM VERILERI SIL`) + yerel PBKDF2 şifre kontrolü |
| Veresiye | "Düzeltme" modu, tahsil edilmiş ödemeyi silmeden önce tutar/kim/tarih listeleyen onay istiyor |
| Raporlar | Açık bırakılınca donmuyor, 60 saniyede bir tazeleniyor |

## Açık sorunlar

### Yüksek öncelik

**1. `initDb` sertleştirmesi.** `db.run(SCHEMA)` kurtarma `try/catch`'inin **dışında**
(`src/lib/localDb.js` ~300). sql.js constructor'da dosyayı doğrulamaz; bozukluk ilk
gerçek sorguda `memory access out of bounds` olarak patlar ve kurtarma hiç denenmez.
Ayrıca `src/context/AppContext.jsx:708-709` hata durumunda bile `setDbReady(true)`
diyor, yani uygulama kullanılamaz haldeyken "açık" görünüyor.
Gerekli: şema adımını kurtarma kapsamına al, açılışta `PRAGMA integrity_check` çalıştır,
hata halinde net bir kurtarma ekranı göster. **Bozuk bir dosyayla bilerek test edilmeli.**

**2. Hızlı kapanış ödeme kaydı oluşturmuyor.** `Tables.jsx` fast path →
`saveCompletedOrder` (`localDb.js:1084-1179`) `payments` tablosuna hiç yazmıyor.
Yalnızca masa açıldıktan ~1 saniye içinde ödenirse tetiklenir (vakaların ~%1'i).
Canlı etkisi: 13 kapanmış siparişin ödeme kaydı yok, toplam 3.330 TL.

**3. Stok yarışı.** `Ingredients.jsx:13-19` modal açılışında stoğu bir kez okuyor,
`localDb.js:691-710` mutlak değer yazıyor (fark değil). Modal açıkken yapılan satışlar
kaydedince geri yazılıyor.

### Orta öncelik

4. **Reçete geriye dönük uygulanıyor** — `consumeIngredients` reçeteyi kapanış anında
   okuyor (`localDb.js:1215`). Mesai içinde reçete değişirse, o an masalarda duran
   hazırlanmış ürünler yeni reçeteyle düşülür.
5. **Dolu masa silinebiliyor** — `localDb.js:562-566` kontrolsüz siliyor; Ayarlar'daki
   buton masa doluyken de aktif.
6. **Veresiye tahsil / geri al onaysız** — `Veresiye.jsx:222-245`. Ayrıca
   `settleVeresiye` `settled_at IS NULL` kontrolü yapmıyor, aynı borç iki kez tahsil
   işaretlenebiliyor.
7. **`staff-admin` fail-open** — `supabase/functions/staff-admin/index.ts:99-104`
   admin silme kontrolü sorgu hatasını yok sayıyor. (Ana yetki kontrolü sağlam.)
8. **Reçetede kullanılan malzeme uyarısız silinebiliyor** — `localDb.js:712-721`.
9. **Gün sonu sınırı** — `businessDay.js:74-84`, eşleşen kapanış dilimi yoksa takvim
   gece yarısına düşüyor. `day_closures` 9 Eylül'de başladığı için öncesi ve "Günü Bitir"
   basılmayan geceler takvim sınırıyla hesaplanıyor; hafta/ay sekmeleri iki semantiği
   aynı toplamda karıştırıyor.
10. **Yerel izin blob'u ile yetki yükseltme** — `localDb.js:2412-2434` `insertStaff` /
    `updateStaff` çağıranın rolünü kontrol etmiyor, izinler yerel sqlite'ta düz duruyor.

### Düşük öncelik / bilinçli bırakılan

11. **`anon` INSERT açık** (`orders`, `order_items`, `with_check: true`).
    **Kullanıcı bilerek bıraktı** — QR ileride kullanılacak. QR devreye alınırken
    daraltılmalı: `order_type = 'qr'` ve `status = 'pending'` zorunlu kılınmalı, tutar
    sunucuda hesaplanmalı, tercihen tüm akış bir edge function üzerinden geçmeli.
    *(Bugüne kadar 0 QR siparişi var; şu an hiçbir işlevi korumuyor.)*
12. 13 indekssiz foreign key — en önemlisi `orders.table_id`.
13. Ürün silinince `product_variants` / `product_ingredients` artık satırları kalıyor.
14. Login hatası yanıltıcı: Supabase yapılandırılmamışken "ilk giriş için internet
    gerekli" diyor (`Login.jsx:72` → `:45`). `.env` yokken geliştiriciyi yanıltır.

## Mimari: yerel çalışma alanı, Supabase kayıt defteri (14 Eylül 2026)

Uygulama **local-first** kalıyor ve bu bilinçli bir tercih: kasa, internet
takıldı diye satışı durduramaz ve sql.js anlık, Supabase her yazmada
gidip gelen bir tur demek. Sunucu-öncelikliye geçmek çevrimdışı gereksinimini
ortadan kaldırmadığı için karmaşıklığı azaltmaz, sadece yön değiştirir —
üstüne 4.400 satırlık veri katmanının canlı sistemde yeniden yazılması gelir.

Değişen şey konvansiyon: eskiden "yerel kaynak, Supabase kopya" idi. Artık:

- **Yazma önce yerele gider** (hız + çevrimdışı).
- **Çelişkide uzak taraf kazanır.** Sipariş durumu/kapanışı için Supabase
  yetkili; `sync.js` içindeki uzlaştırma adımı yerelde açık kalmış ama uzakta
  kapanmış siparişleri kapatıyor.
- **Yerel dosya yeniden kurulabilir olmalı**, yeri doldurulamaz değil.

### Neden 30 günlük pencere kaldırıldı

`COMPLETED_PULL_WINDOW_DAYS = 30` yüzünden yerel dosya bozulup sıfırdan
kurulduğunda 30 günden eski geçmiş **bir daha geri gelmiyordu**. Bugün bu 5
günlük kayıp (ilk sipariş 10 Ağustos); altı ay sonra aynı kaza beş aylık
geçmişi siler. Artık `meta` tablosundaki `completed-backfill-v1` bayrağı
yoksa geçmişin tamamı bir kez çekiliyor; sonraki turlar 30 günlük pencereyle
devam ediyor. Bayrak yalnızca çekim eksiksiz tamamlanırsa yazılıyor.

### Bu sırada bulunan canlı hata: PostgREST 1000 satır sınırı

Kapanmış siparişlerin id listesi tek istekte çekiliyordu. Canlı projede
ölçüldü:

```
GET /rest/v1/orders?select=id&status=eq.completed
→ HTTP 206 · Content-Range: 0-999/1443
```

1.443 siparişin **1.000'i** dönüyordu; kalan 443'ü liste hiç görmüyordu.
Kendi kasasında oluşan siparişler zaten yerelde olduğu için etkisi sınırlı
kaldı, ama başka cihazdan (QR/mobil) kapanan bir satış bu eşiğin ötesine
düşerse raporlara hiç girmiyordu. Artık `.range()` ile sayfalanıyor.

Ayrıca `.in('id', …)` filtresi binlerce id'yi sorgu dizesine koyup isteği
uzunluk sınırında düşürebiliyordu — 100'lük parçalara bölündü. Ve
`insertRemoteCompletedOrder` artık `persist: false` kabul ediyor: geri
dolumda sipariş başına tam veritabanı yazımı uygulamayı dakikalarca
dondururdu, şimdi parça başına bir kez yazılıyor.

### Yedekleme (14 Eylül 2026)

`.bak` tek kuşak tutuyor ve her yazmada üzerine yazılıyor — bozulma iki kez
diske inerse sağlam kopya kalmıyor. Buna ek olarak tarihli anlık görüntüler
alınıyor: `%APPDATA%Mars Lounge Cafeackupssan-lucas-YYYY-MM-DD_HHmm.db`

- **Ne zaman:** açılıştan 90 sn sonra, 6 saatte bir kontrol (en fazla 12
  saatte bir dosya), ve gece bakımında reload'dan ÖNCE (zorla).
  Periyodik olan asıl iş yapan tetikleyici — bu PC hiç yeniden başlatılmıyor.
- **Saklama:** 14 gün, ama en yeni 3 tanesi yaşına bakılmadan korunur.
  Uzun kapalı kalma sonrası "hepsi eski" diye her şeyin silinmesini engeller.
- **Bozuk dosya yedeklenmez:** SQLite başlık imzası + boyut kontrolü. Bozuk
  bir dosyayı yedeklemek sağlam kuşakları emekliye ayırdığı için hiç yedek
  almamaktan kötüdür.
- **Atomik:** `.tmp` + rename, yani yarım yazılmış dosya asla `.db` olarak
  listeye girmez.
- **Arayüz:** Ayarlar → Sistem → Veritabanı Yedekleri. Elle yedek, klasörü
  açma ve log dosyasını gösterme buradan.

**Kapsam sınırı:** Bu yedekler yerel diskte. Dosya bozulmasına karşı korur,
PC'nin komple gitmesine karşı DEĞİL. Satış verisi (siparişler, kalemler,
ödemeler) zaten Supabase'de ve artık tam geri dolumla geri gelebiliyor;
yerel yedeğin asıl değeri sadece yerelde yaşayan şeyler (masa tanımları,
masa adları, çevrimdışı kimlik bilgileri, meta bayrakları) ve sunucuya
henüz gitmemiş kayıtlar.

### 22P02: ödeme senkronunu kilitleyen UUID hatası (15 Eylül 2026)

Belirti: `[Sync] ✗ Ödeme yüklenemedi — code=22P02 | msg=invalid input syntax
for type uuid: "USMAN"`

Kök neden: Supabase'de `payments.processed_by` **uuid** tipinde, ama
`Tables.jsx` oraya garson ADINI gönderiyordu. Postgres satırı reddediyor,
ödeme `is_synced = 0` kalıyor ve HER senkron turunda aynı hatayla yeniden
deneniyor — yani sonsuza kadar kuyrukta.

Neden geç fark edildi: garson seçilmeyen ödemelerde alan `null` gidiyor ve
sorun çıkmıyor. Müşterinin veritabanında 1.533 ödemenin `processed_by`'ı
null, yalnızca 2 tanesi "USMAN" — ve o ikisi de senkronlanmamıştı.

Üç katmanlı düzeltme:
1. `localDb.isUuid()` — tek doğru kaynak.
2. `orderOperations.addPayments` ve `sync.js` push'u: UUID olmayan değer
   `null` olarak gider. Ödemenin sunucuya ulaşması, personel eşleşmesinden
   önemli.
3. `Tables.jsx` artık `getStaffUidByName()` ile gerçek `staff.supabase_uid`
   değerini gönderiyor. Ad zaten `orders.waiter_name`'de duruyordu.

Ayrıca tek seferlik göç (`payments-processed-by-uuid-v1`): kuyrukta kalmış
satırlar personel kimliğine çevriliyor, çözülemezse boşaltılıyor. Müşterinin
gerçek veritabanı kopyasında test edildi — 2 kayıt da null'lanmadan doğru
uid'ye çevrildi.

**Not:** `staff` tablosunda `supabase_uid` kolonu zaten vardı, ödeme yolunda
hiç kullanılmıyordu.

### ⚠️ Yayınlanan sürüm kurulmuyor olabilir (16 Eylül 2026)

**v1.3.2 12 Eylül'de yayınlandı ama müşteri 15 Eylül'de hâlâ v1.3.1
kullanıyordu.** Kanıt: müşterinin userData klasöründe `logs/` hiç
oluşmamıştı — dosya loglaması (`logLine`) v1.3.2 ile gelmişti ve 15
dakikada bir yazıyor.

Sebep: `autoUpdater.autoInstallOnAppQuit = true` — güncelleme YALNIZCA
uygulama kapanırken kuruluyor. Bu kasa hiç kapatılmıyor, uygulama günlerce
açık kalıyor. "Şimdi Yeniden Başlat / Daha Sonra" penceresi servis sırasında
çıkınca doğal olarak "Daha Sonra" seçiliyor. Sonuç: sürüm süresiz olarak
kurulmadan bekliyor.

**Bunun bedeli somut:** v1.3.1'de `webContents.getProcessMemoryInfo()`
çağrılıyordu — bu API Electron 29'da yok, senkron TypeError fırlatıyor ve
`setInterval` içinden fırladığı için Electron'un "A JavaScript error
occurred in the main process" penceresi **15 dakikada bir** kasiyerin
karşısına çıkıyordu. `4e5a0eb` bunu düzeltmişti — ama düzeltme hiç
kurulmadığı için müşteri haftalarca bu hatayı yaşamaya devam etti.

Düzeltme: gece bakım penceresinde, kasiyer onay verdiğinde, bekleyen bir
güncelleme varsa `win.reload()` yerine `autoUpdater.quitAndInstall(true, true)`
çalışıyor. Sessiz kurulum + otomatik yeniden başlatma; kasiyerin bir şey
yapması gerekmiyor.

**Kural: bir sürümü yayınlamak, müşteriye ulaştığı anlamına GELMEZ.**
Doğrulamanın tek yolu kurulu sürümü teyit etmek (Ayarlar'daki sürüm bilgisi
ya da userData'da beklenen dosyaların varlığı).

### Her ürün ayrı sipariş grubu açıyordu (22 Eylül 2026)

Kişi bazlı adisyon özelliğini denerken çıktı ve **daha büyük bir hataydı**:
masaya arka arkaya eklenen her ürün AYRI bir sipariş grubu (ve Supabase'de
ayrı bir `orders` satırı) oluşturuyordu.

Kök neden — `Tables.jsx` `handleAddItem`, tek kural:

    const manualIdx = orders.findIndex(o => o.supabaseOrderId === null)
    if (manualIdx === -1) { /* YENİ GRUP AÇ */ }

Kuralın niyeti "QR siparişinin içine elle ürün düşürme" idi. Ama bizim kendi
grubumuz da ~1 saniyelik debounce'tan sonra Supabase'e gidip bir `remote_id`
kazanıyor; o andan itibaren kural onu da QR sanıp her yeni ürün için yeni
grup açıyordu. Yani ayıraç aslında "uzakta var mı" idi, "kim oluşturdu" değil.

Ölçüm (canlı dev oturumu, aralarında 1–4 sn ile 4 ürün):

    Sipariş 1 ₺140 · Sipariş 2 ₺140 · Sipariş 3 ₺140 · Sipariş 4 ₺100
    → Supabase: orders 2136, 2137, 2138, 2141 (tek masa, dört adisyon)

**Müşterinin kendi verisinde de aynısı var** — tek tıkla eklenen adetler tek
grupta, ayrı tıklar ayrı grupta:

    masa 13 → orders 2165 (19:46:15), 2166 (19:46:20), 2167 (19:46:27)
    masa 6  → orders 2170, 2171, 2173, 2174, 2175 (hepsi 1 kalem)
    masa 10 → 2176 (3× OREOLU MILKSHAKE, aynı ms) + 2177 (2× MARS, 4 sn sonra)

Bu, "Masa 4'te 7 ayrı ödenmiş-ama-kapanmamış sipariş" ve "25 tamamlanmış
siparişin payments satırı yok" gibi eski bulguların da muhtemel kaynağı:
tek bir masa oturumu onlarca `orders` satırına bölünüyor.

Düzeltme — hedef grup seçme sırası:
  1. açıkça verilen `targetGroupId`
  2. `activeGroupId` (en son dokunulan grup) — artık ürün eklerken de yazılıyor
  3. henüz gönderilmemiş ilk yerel grup (eski kural)
  4. listedeki son grup — yenisini açmak yerine
Ayırmak artık bilinçli bir hareket: "+ Yeni Sipariş" ya da kişi adı vermek.

### Kişi bazlı adisyon: masaya oturanı adıyla takip etme (22 Eylül 2026)

Masaya verilen ad (`table_labels`, v1.4.0) masanın TAMAMINI adlandırıyordu.
Buna ek olarak artık masadaki her sipariş grubu bir kişiye ad verilerek
takip edilebiliyor ve o kişi, ürünleriyle birlikte başka bir masaya
taşınabiliyor.

- `orders.guest_label` — **YEREL kolon** (migration). Supabase şemasına
  dokunulmadı; push sabit bir kolon listesi gönderdiği için dışarı çıkmaz,
  QR menüyü ve raporları etkilemez. Diske yazıldığı için kapat-aç sonrası ad
  kaybolmuyor.
- Grup `label`'ı ("Sipariş 2") sıra numarası olarak duruyor; `guestLabel`
  onun yerine değil yanında. Ad silinince grup yine numarasıyla görünür.
- Taşıma bir SİLME DEĞİL: var olan siparişin `table_id`'si güncelleniyor.
  `local_id`/`remote_id` sabit kalıyor, `pending_deletes`'e hiçbir şey
  düşmüyor — bu yüzden "sildim, geri geldi" sınıfı sorunlar bu yolda
  oluşamaz (push tarafı zaten `remote_id` ile UPDATE ediyor, DELETE değil).
- Hedef masa dolu olabilir: kişi orada kendi adıyla ayrı bir adisyon olarak
  durur, mevcut siparişin içine karışmaz.

Doğrulama — müşterinin gerçek veritabanı kopyası üzerinde 22 iddia
(`guest_label` eski veriye zarar vermiyor, taşımada satır kaybı yok, ciro ve
ödeme sayısı değişmiyor) ve canlı arayüzde uçtan uca senaryo:
Masa-1'de Ali (3 ürün ₺410) + Ziya (2 ürün ₺250) → Ziya Masa-6'ya taşındı →
Masa-1: Ali, 3 ürün ₺410 · Masa-6: Ziya, 4 ürün ₺420 (masanın kendi ₺170'i
korunarak).

### "Yazma sunucuya ulaşmadı ve kimse fark etmedi" (25 Eylül 2026)

Bu projedeki en pahalı hata sınıfı tek bir cümleyle özetlenebiliyor:
**ekran "oldu" diyor, sunucuya hiçbir şey gitmiyor.** Üç ayrı olayda çıktı,
üçü de haftalarca sessiz kaldı:

| olay | neden görünmedi |
|---|---|
| v1.7.1 — silinen ürün geri geliyor | PostgREST 0 satır silse bile DELETE'te hata dönmüyor |
| v1.8.2 — silinen sipariş kalemi geri geliyor | silme hiç kuyruğa alınmıyordu; `deleteOrderItemRow`'da "Track delete for sync" yorumu vardı, altında kod yoktu. `sync.js` tableMap'inde de `order_item` türü yoktu |
| kapanmayan masalar | RLS 42501 reddi, sonsuza kadar sessizce tekrar deneniyor |

Ortak payda mimari DEĞİL: kaynağın yerel olması bu hataları üretmiyor,
**gizliyor.** Yerel yazma başarılı olduğu an ekran "tamam" diyor; sunucu
yazması arka planda kuyruğa giriyor ve başarısız olursa hiçbir iz bırakmıyor.

Özellikle sinsi olan: oturum düşüp anon'a inerse **okuma ve ekleme çalışmaya
devam ediyor** (`orders_select` ve `orders_insert` anon'a açık), yalnızca
**güncelleme ve silme** reddediliyor (`authenticated + is_staff()`). Yani
uygulama sapasağlam görünürken masalar kapanmıyor, silinenler geri geliyor.

**src/lib/syncHealth.js** bu sessizliği bozmak için eklendi:

- **Kuyruk tıkanması** — bir şey `SYNC_STUCK_MINUTES` (5 dk) üzerinde
  gönderilemiyorsa ekranda kalıcı uyarı, dökümüyle ("3 sipariş, 2 silme").
  Sayaç `meta` tablosunda (`sync-backlog-since`) tutuluyor; asıl tehlikeli
  senaryo günlerce süren tıkanma olduğu için yeniden başlatmayı atlatmalı.
- **Yazma reddi** — push hatalarının hepsi `sync.js`'teki `err()`'den
  geçiyor, RLS/JWT reddi orada tek noktadan yakalanıyor. Ağ hatası buna
  DAHİL DEĞİL (tekrar denemekle geçer); reddedilen yazma geçmez, kasiyerin
  yeniden giriş yapması gerekir — banner'da "Çıkış yap" düğmesi var.
  Bir yazma başarıyla geçtiği anda uyarı kalkıyor.

**Kural: bir yazmanın yerelde başarılı olması, sunucuya ulaştığı anlamına
GELMEZ.** Sunucuya gitmesi gereken her mutasyonun ya doğrulanması ya da
başarısızlığının görünür olması şart.

### Kota kilidi ve kasanın durması (3 Ekim 2026)

**Ne oldu:** ücretsiz planda 5 GB'lık *cached egress* kotası aşıldı (8 GB).
UTC 06:00'dan itibaren Supabase her isteğe — REST, Auth, realtime — HTTP 402
döndü. Gerçek gövde:

    Service for this project is restricted due to the following violations:
    exceed_cached_egress_quota. The project owner must upgrade their plan or
    remove spend caps to restore service.

Ücretsiz planda kilit, fatura döneminin başına kadar (org 8 Ağustos'ta
açıldı → ~her ayın 8'i) ya da Pro'ya geçilene kadar sürüyor.

**Egress'i kim yaktı — masaüstü DEĞİL, QR menüdeki resimler:**

| | dosya | toplam | ortalama |
|---|---|---|---|
| category-images | 10 | 21 MB | 2,17 MB |
| product-images | 60 | 33 MB | 565 KB |

`mars-lounge-web/app/components/menu/ProductCatalog.tsx` kategori resimlerini
`backgroundImage: url(...)` ile basıyor — Next.js resim optimizasyonunu
atlıyor, her müşteri 10 adet ~2 MB PNG indiriyor. Ürün resimlerinin
orijinalleri de Netlify ImageCDN tarafından tekrar tekrar çekiliyor. Yüklenen
dosyalarda `Cache-Control` yok. Günde ~180 MB → bir ayda 5-8 GB.
**4 Ekim 2026'da düzeltildi** (kilit kalktıktan sonra, organizasyon Pro plana geçti):
  * 70 orijinal yedeklendi: `D:\code\Mars Lounge\yedek\storage-2026-10-04\orijinal\`
    (boyutlar storage kaydıyla birebir doğrulandı)
  * WebP'ye çevrildi — kategori 800 px q95, ürün 1200 px q90 (menüdeki gerçek
    gösterime göre). 54,3 MB → 12,9 MB. Ölçülen PSNR en düşük 35,3 dB;
    düşük skorlar yoğun damla/doku içeren fotoğraflardan, görsel karşılaştırmada
    fark yok. Orijinalden büyük çıkan 1 küçük JPEG olduğu gibi bırakıldı.
  * Yeni dosyalar YENİ adla yüklendi (`.webp`), orijinallerin üstüne yazılmadı;
    eski adresi kullanan bir istemci kalırsa resmi yine görür. Veritabanı
    adresleri ancak dosya herkese açık adresten doğrulandıktan sonra
    güncellendi; geri alma komutları `yedek/storage-2026-10-04/geri-al.sql`.
  * QR menü (`mars-lounge-web`): kategori kutucukları `next/image` ile.
  * Masaüstü (v1.8.4): `src/lib/imageCompress.js` — yeni yüklenen resimler
    yüklemeden önce aynı profillerle WebP'ye çevriliyor (Chromium canvas,
    yeni bağımlılık yok). Doğru `contentType` ve 1 yıllık `cacheControl`
    veriliyor; eskiden storage'daki dosyaların hepsi `application/octet-stream`
    görünüyordu ve önbellek süresi varsayılan 1 saatti.

**Log kotasını masaüstü doldurdu:** günde 16.896 isteğin %92'si.
  * Her senkron turunda tüm katalog yeniden çekiliyordu (7 tablo × ~1.100/gün)
  * Uygulama kendi push'unun realtime yankısına tepki verip ek tam tur
    başlatıyordu (saatte 60 olması gereken tur 131'e çıkıyordu)
  * Kapanan siparişlerin id listesi her turda 30 günü baştan tarıyordu
  * Kilitliyken geri çekilme yoktu: saatte ~500 REST + ~300 realtime denemesi

**Kasa neden durdu — asıl ders:** local-first tasarım tam bu an için vardı
ama giriş akışı onu kilitledi. 402 alan token yenilemesi supabase-js'in
oturumu silip `SIGNED_OUT` yayınlamasına yol açtı, uygulama kasiyeri giriş
ekranına attı; giriş ekranı da yalnızca "ağ hatası"nda çevrimdışı girişe
düşüyordu, 402'de düşmedi. Yerel veritabanı ve satış akışı sağlamken kasa
kullanılamaz hale geldi.

**v1.8.3'teki düzeltmeler:**
  * Bilinçli çıkış dışındaki `SIGNED_OUT` kasiyeri atmıyor — çevrimdışı moda
    geçiriyor; sunucu dönünce `ensureSession()` oturumu sessizce kuruyor
  * Giriş ekranı sunucu ulaşılamazken (402/5xx/ağ) çevrimdışı girişe düşüyor
  * `syncHealth.isServerUnavailable()` — 402/5xx/ağ hatasını RLS reddinden
    ayırıyor (kilit "oturum sorunu" diye gösterilmiyor); hem `code` hem
    `status` okunuyor (AuthApiError'da HTTP durumu `status`'ta)
  * Geri çekilme: sunucu ulaşılamazsa otomatik turlar 1 → 2 → 5 → 10 → 15 dk;
    elle senkron beklemeyi atlıyor
  * Katalog her turda değil, açılışta + 15 dakikada bir + elle senkronda
  * Kendi push'umuzun realtime yankısı `syncEcho.js` ile yok sayılıyor
  * Kapanan sipariş listesi artımlı (son listelemeden bu yana, 10 dk pay;
    6 saatte bir tam pencere)
  * `tables.status` aynı değer için tekrar PATCH'lenmiyor
  * Periyodik tur 60 sn → 120 sn
  * Realtime yeniden bağlanma uzun kesintide 2 dakikada bire iniyor
  * "Sunucuya ulaşılamıyor — kasa yerelde çalışıyor" bandı

**Kural: sunucu ne yaparsa yapsın, bu cihazda daha önce giriş yapmış
personel satışa devam edebilmeli.** Kimlik doğrulama hatası (yanlış şifre)
ile sunucu hatası (402, 5xx, ağ) ASLA aynı muameleyi görmemeli.

### 1.8.4 sonrası bildirilen üç sorun (7 Ekim 2026)

Kullanıcı "1.8.4'ten sonra başladı" dedi. Üçü de test edilerek doğrulandı;
ikisinin 1.8.4'ün koduyla ilgisi yok, zamanlama tesadüfü:

**1. Oralet'e varyant seçince eklenemiyor ("ekstra yok" uyarısı).**
Varyant listesinin kaydırması yoktu, flex öğeleri `min-height: auto`
yüzünden küçülemiyordu. ORALET'e 6 Ekim'de (1.8.4 kurulumundan ~1 saat sonra)
4 varyant eklenip sayı 11'e çıkınca 1366×768 ekranda "Ekle" butonu
917–962 px'e (ekranın altına) itildi; kasiyerin gördüğü son şey "Bu ürün için
tanımlı ekstra yok" kutusuydu. Ölçüldü: 5 varyantla buton 635–680 px'te,
11'le ekran dışında. Düzeltme: varyantlar iki sütun, listeler kendi içinde
kayıyor, başlık/adet/buton sabit; varyantlı ürünlerde "ekstra yok" kutusu
gizli. 1024×600'den 1920×1080'e kadar, 30 varyantta bile buton ekranda.

**2. "Masayı Kapat" bazen "İşleniyor"da takılıyor.**
Kapatma akışı ödemeyi yerele yazdıktan SONRA Supabase isteklerini `await`
ediyordu (`addPayments` adım 3–4, masayı boşaltma). İnternet "bağlı ama
çalışmıyor"ken (modem WAN'ı düşük, Wi-Fi bağlı) fetch'in zaman aşımı yok,
istek süresiz asılı kalıyor. 6–7 Ekim gecesi masaüstü TR 00:45 → 12:38
arası sunucuya hiç ulaşamadı. Eski kodla yeniden üretildi: 30 sn sonra ödeme
adımı hâlâ bitmemiş. Düzeltme: yerel kayıt anında biter, uzak gönderim arka
planda ve 10 sn zaman aşımlı (sync.js zaten tekrar dener). Ölçüldü: aynı
koşulda masa 2 ms'de kapanıyor.

**3. Kapanan masa geri geliyor, "ödendi" göründüğü için kapanmıyor.**
2'nin devamı: "İşleniyor"da bekleyen kasiyer uygulamayı yenileyince işlem
yarıda kalıyordu — ödeme YAZILMIŞ, sipariş KAPANMAMIŞ. Masa geri geliyor;
kalan 0 olduğu için ödeme ekranındaki `canComplete` (`commitAmount > 0`)
butonu KALICI kilitliyordu. Canlıda örnek: #2662 (Masa-1, ₺300, nakit
ödendi, sunucuda açık). #2447 (30 Eylül, 1.8.2) aynı durumda — yani hata
1.8.4'ten eski. Düzeltme: tamamen ödenmiş açık masa "Masayı Kapat" ile yeni
tahsilat yapılmadan kapatılabiliyor.

**Ek: eşzamanlı senkron turları (benim 1.8.2 hatam).** `triggerSync`
kilidi `await ensureSession()`'dan SONRA kapatıyordu; o beklerken gelen
ikinci istek ikinci bir tur başlatıyordu. Loglarda #2662 ve #2663 4 ms
arayla ikişer kez PATCH'lenmişti. Kilit artık ilk iş kapanıyor.

**Kural: kasiyerin beklediği yolda ağ isteği `await` edilmez.** Yerel kayıt
bitince ekran kapanır; sunucu arka planda, zaman aşımıyla. Bir ağ isteğinin
sonucuna gerçekten bağlıysa (hızlı yoldaki uzak kapatma gibi) mutlaka
`abortSignal(AbortSignal.timeout(...))`.

### Satış tarihi düzeltme (7 Ekim 2026, v1.8.5)

Bir hata yüzünden açık kalıp ertesi gün kapatılan sipariş ertesi günün
cirosuna düşüyor, gerçekte ödendiği günün kasası açık veriyordu. "Kapananlar"
→ siparişe tıkla → **Satış zamanı → Tarihi Düzelt** ile gerçek ödeme zamanı
girilebiliyor.

- Bütün ciro hesapları (raporlar, günlük ciro, ödeme dağılımı, masa/personel)
  satış gününü YALNIZCA `orders.closed_at`'ten okuyor; veresiye tahsilatları
  ayrıca `settled_at`'ten. Tek alanı değiştirmek ciroyu her yerde tutarlı
  taşır — bu, değişiklik öncesi tüm sorgular taranarak doğrulandı.
- Ciro günü "Günü Bitir" kapanışlarına göre (takvim günü değil). Pencere,
  kaydetmeden önce yeni zamanın HANGİ iş gününe düşeceğini gösteriyor
  ("₺300, 7 Ekim cirosundan çıkıp 6 Ekim cirosuna yazılacak").
- Asıl kapanış zamanı `orders.closed_at_original`'da (YEREL kolon) bir kez
  saklanır; listede "Tarih düzeltildi" işareti ve asıl saat görünür. Asıl
  zamana geri alınca işaret kalkar. Supabase'de yalnızca `closed_at` değişir
  (şemaya dokunulmadı) — asıl zamanın izi yalnızca bu cihazda.
- Kurallar: yalnızca tamamlanmış sipariş; ileri tarih yok; siparişin
  açılışından önce yok.
- Yetki: `edit_sale_date` ("Satış Tarihini Düzelt"), varsayılan kapalı,
  yönetici her zaman geçer.

### Gün sonu cirosu farklı, kapat-aç ile düştü (12 Ekim 2026, v1.8.6)

**Şikâyet:** gün sonu sayımında sistemdeki ciro kasadan farklı; uygulama
kapatılıp açılınca rakam düştü.

**Kök neden kod değil — kasada İKİ kurulum var.** Supabase edge loglarında
user-agent `mars-lounge-cafe/<sürüm>` taşıyor. 12 Ekim 00:22–00:24 (TR) aynı
kafe IP'sinden uygulama dönüşümlü açılmış: 1.6.0 → 1.8.5 → 1.6.0 → 1.6.0 →
1.8.5. Güncellenmeyen ayrı bir 1.6.0 kurulumu duruyor ve 1.8.5 ile aynı
userData'yı (san-lucas.db + oturum) paylaşıyor. 1.6.0'ın ciro kartı
`SUM(total)` — veresiyeyi kasaya girmiş sayıyor. O gece fark tam **₺820**
(00:01 ₺470 + 00:04 ₺350 veresiye): 1.6.0 ₺13.135, 1.8.5 ₺12.315 (doğru).
1.6.0 o gece yalnızca 2 dakika açıktı ve sunucuya hiçbir şey yazmadı (0
POST/PATCH). Sunucu verisi temiz: son 14 günde her siparişin tutarı
ödemeleriyle birebir tutuyor.

**Yapılacak (müşteri PC'sinde, elle):** 1.6.0 kurulumunu kaldır. Kısayollara
sağ tık → "Dosya konumunu aç"; Windows Uygulamalar listesinde iki Mars
Lounge olabilir. Kaldırılana kadar risk sürüyor — eski kod yeni sürümün
veritabanı dosyasına yazabilir.

**Ciro şikâyetinde ilk bakılacak yer:** loglarda birden fazla sürüm var mı.

Araştırırken bulunan ve 1.8.6'da düzeltilenler:

1. **Hızlı yol ödeme satırı yazmıyordu** (`saveCompletedOrder`). Masa ilk
   senkrondan önce tek seferde ödenince (çevrimdışı gün, ya da açılıp
   saniyeler içinde kapanan masa) `payments` satırı yoktu. Ciro veresiye
   payını `payments`'tan düştüğü için veresiye kasaya girmiş sayılıyor,
   borçlunun adı kaybolduğu için **veresiye defterinde hiç görünmüyordu**.
   Artık modalın ödeme satırları (borçlu adı, personel UUID'si) siparişle
   aynı işlemde yazılıyor ve senkronla sunucuya gidiyor. Nakit/kart/IBAN
   dağılımı yine siparişin kolonlarından okunuyor, değişmedi.
   **Geçmişe dokunulmadı.** Sunucuda bu durumdaki 4 sipariş (hepsi 3 Ekim,
   kota kilidi günü): #2538 Masa 23 ₺1.870, #2543 Masa 2 ₺2.020, #2557
   Masa 8 ₺600 veresiye, #2534 Masa 16 ₺355 karma. Borçlu adları hiçbir
   yerde kayıtlı değil; düzeltme kullanıcı kararını bekliyor (aşağıda).
2. **Siparişler sayfası tarih filtresi** saatsiz tarih veriyordu; "Bugün"
   için `closed_at >= '2026-10-11' AND closed_at < '2026-10-11'` hiçbir satır
   döndürmüyor, ciro hep ₺0 görünüyordu. Artık Raporlar ile aynı "Günü
   Bitir" sınırları; "Toplam Ciro" Raporlar'ın sayısıyla aynı (veresiye
   kuralı dahil).
3. **Tek kopya kilidi** (`electron/main.js`, `requestSingleInstanceLock`).
   İkinci açılış hiçbir şey başlatmadan kapanıyor, açık pencere öne geliyor.
   Denendi: Electron 29'da ikinci kopyada `app.quit()` sonrası `whenReady`
   YİNE çalışıyor — o yüzden whenReady'nin başında ayrıca dönülüyor. Sınır:
   kilidi yalnızca bu kodu taşıyan sürümler tanır, 1.6.0'ı durdurmaz.

### Menü resimleri 800 px'e küçültüldü (22 Kasım 2026)

Amaç: ücretsiz plana dönüş. Kasım ölçümü: resim trafiği günde 103–183 MB
(~4,4 GB/ay, ücretsiz önbellekli kota 5 GB). Trafiğin TAMAMI Netlify
ImageCDN'den (QR menü `next/image`); telefonlar Supabase'e hiç gelmiyor.
Netlify her dosyayı günde ~14–18 kez yeniden çekiyor — 1 yıllık
Cache-Control bunu engellemiyor, o yüzden tek kaldıraç asıl dosya boyutu.

- 78 kullanılan resim (69 ürün, 9 kategori): 15,5 MB → 8,1 MB (%47).
  Genişlik en fazla 800 px (ürün detayı 2x ekranda ~828 ister) ve şu anki
  genişliği asla geçmiyor (kategoriler 600 px kaldı). WebP q82, PSNR ort.
  36,6 / en düşük 33,3 dB. 67'si asıl PNG/JPEG'den kodlandı.
- Yeni adlar `<numara>-w800.webp`; eski dosyalar silinmedi. 78/78 kayıt
  doğru dosyaya eşleşiyor (yükleme öncesi/sonrası kayıt kayıt doğrulandı).
- Yedek + betikler + geri alma: `D:\code\Mars Lounge\yedek\storage-2026-11-22\`
  (`orijinal/` 152 dosya 70,4 MB, `adresler.json`, `geri-al.sql` 78 satır).
- Windows uygulamasına dokunulmadı. DİKKAT: kasanın ürün yükleme profili
  hâlâ 1200 px (`src/lib/imageCompress.js`); kasadan yeni ürün resmi
  yüklenirse büyük gelir. Kullanıcı yeni resim eklenmeyeceğini söyledi.
- Depoda kullanılmayan ~150 dosya duruyor (eski PNG/JPEG/WebP); trafiğe
  yansımıyor, 1 GB sınırının çok altında.

### Masa kapanmıyor "kısmen kaydedilmiş olabilir", sahte oturum uyarısı, web notları (27 Kasım 2026, v1.8.7)

**Masa kapanmıyor.** Kasiyer: "parçalı ödendi diyor, kapanmıyor; ödeme
alınmamıştı, tutar aynı". Kök neden: "Ürün Taşı" ürünü ESKİ runtime
kimliğiyle taşıyordu; o kimlik kaynak siparişin `order_items.local_id`'si
(UNIQUE). Hedef masa zaten kalıcıysa ve numarası kaynaktan KÜÇÜKSE
`materializeOpenTables` önce onu işliyor → INSERT `UNIQUE constraint failed:
order_items.local_id` → tüm tur duruyor. Tahsil Et de aynı yerden patlıyor
(`ensurePersistedActiveOrder`, ödeme satırından ÖNCE) → para yazılmıyor ama
mesaj "kısmen kaydedilmiş olabilir" diyordu. Gerçek localDb.js ile Node'da
tekrarlandı. Düzeltme:
- `Tables.jsx handleMoveItemsToTable`: taşınan ürüne yeni uuid (hedef numarası
  büyük olduğunda zaten olan davranış).
- `AppContext.materializeOpenTables`: grup başına try/catch — tek bozuk grup
  diğer masaların diske yazılmasını durduramaz.
- Ödeme satırı yazılmadan patlarsa mesaj artık "Ödeme KAYDEDİLMEDİ — masa açık"
  ve hata metnini gösterir.
- AÇIK: renderer console'u kasa PC'de dosyaya yazılmıyor (`main.js` yalnız
  main process). Bu yüzden hata sahada kanıtlanamadı; mekanizma koddan +
  testten. Aynı belirti sürerse ilk iş renderer hatalarını `logLine`'a
  yönlendirmek.

**Sahte "OTURUM SORUNU".** Giriş ekranındayken realtime/periyodik senkron
çalışıp oturumsuz `ensureSession` uyarıyı kuruyordu; başarılı giriş onu
silmiyordu. Artık giriş yokken `triggerSync` atlanıyor (ref render'da
atanıyor — AppShell'in ilk senkronu üstten önce çalışır), SIGNED_IN uyarıyı
siliyor. Kasa çıkışı ve "beni hatırla=0" açılışı `signOut({ scope: 'local' })`
— varsayılan global, aynı hesabın TÜM cihazlarını atıyordu (22 Kasım'da
yükleme betiği kasayı bu yüzden attı).

**Web notları kasaya gelmiyordu.** Kasa sorunu değil: `mars-lounge-web/lib/
supabase/actions.ts` `notes`'u `order_items`'a hiç yazmıyordu (30 günde
sunucuda sıfır not). `note: item.notes?.trim() || null` eklendi. Kasa
`order_items.note`'u zaten çekip QR onayı/masa/ödeme ekranında gösteriyor.

### "Dün" boş, gün cirosu yanlış, QR notu hâlâ gelmiyor (5 Aralık 2026, v1.8.8)

**Ciro.** Formül doğruydu (4 Aralık takvim günü 14.720 − 390 veresiye =
14.330, kullanıcının gördüğü sayı birebir), ARALIK yanlıştı. Dilim etiketi
başlangıç kapanışının takvim tarihiydi; 3 Aralık 23:50'de kapatılınca 4
Aralık vardiyası "3 Aralık" adını aldı, 4 Aralık seçilince takvim gününe
düşüldü (gece 00:37–03:14 satışları dışarıda kaldı). Ayrıca 5 Aralık 03:15'te
"Günü Bitir" 7 sn arayla iki kez basıldı; "Dün" son iki kapanış arası olduğu
için 7 sn'lik boş dilim döndü. Düzeltme (`src/lib/businessDay.js`):
- Etiket = kapanış + 6 saatin tarihi (`labelForClosure`). Sunucudaki 8
  gerçek kapanışla test edildi, hepsi doğru güne düşüyor. `localDb.js
  _businessDayOf` aynı kuralı tekrarlar.
- "Dün" = bugünün etiketinden bir önceki günün `rangeForDate`'i (aynı güne
  düşen dilimler birleşir). Gün 30 saattir kapatılmadıysa saate göre.
- `insertDayClosure`: 10 dk içindeki ikinci elle kapanış yazılmaz.
- Doğru vardiya cirosu (brüt − veresiye + tahsil edilen veresiye): 29 Kas
  16.920, 30 Kas 12.575, 1 Ara 14.285, 2 Ara 14.479, 3 Ara 21.030, 4 Ara
  17.510. Kullanıcının "3 Aralık 65.000" rakamı hiçbir aralıkla birebir
  üretilemedi (ay başından bugüne 67.304); ekran bilgisi bekleniyor.
- Sunucuda 5 Aralık'taki çift kapanış (id 103/104) duruyor; yeni kuralla
  zararsız, silinmedi.

**QR notu.** Web 27 Kasım'dan beri `note` gönderiyor (loglarda `columns=...note`),
ama kasa QR siparişini çekerken `note`'u SEÇMİYOR ve `note: ''` yazıyordu
(`Tables.jsx enqueuePendingOrder`). Onaydan sonra kalıcılaştırma boş notu
sunucudaki notun üzerine yazıyordu. Artık `note` seçilip taşınıyor.

### Kapatılan masa geri geliyor, çift tahsilat (29 Aralık 2026, v1.8.9)

**Belirti.** "Masayı kapatınca bazen geri geliyor." Sunucuda 1 Aralık'tan beri
18 iptal, 2 dk içinde açılmış aynı kalemli bir tamamlanmış siparişin ikizi
(ör. #6036 iptal / #6037 tahsil, masa 2, 20:02:52–54). 5 ikiz ise ikinci kez
TAHSİL edilmiş olarak kapanmış: #4937/4938, #5440/5441, #5625/5626,
#5853/5854, #5986/5987, toplam ₺950 fazla ciro. Hepsi hızlı satış: masa
açılıp 1–3 sn içinde hesap alınmış.

**Neden.** 1 sn'lik kalıcılaştırma (`materializeOpenTables`) masayı aktif
sipariş olarak yazıp sunucuya gönderiyor. Ekrandaki grup `persistedOrderId`'yi
ancak gönderim + çekim + birleştirme bitince öğreniyor. O aralıkta tahsil
edilince `applyPaymentTxInner` hızlı yola giriyordu: yeni bir tamamlanmış
sipariş yazıyor, yerel aktif kaydı `deleteActiveOrderCascade` ile siliyor,
ama sunucudaki aktif kopyayı tanımadığı için kapatmıyordu. Sonraki çekim
yetimi yeni bir aktif sipariş olarak indirip masaya geri koyuyordu. Kasiyer ya
iptal ediyor ya da yeniden tahsil ediyordu. Ek olarak `markOrderSynced`
istek yoldayken yapılan değişikliği (active → completed) koşulsuz
`is_synced=1` ile yutuyordu.

**Düzeltme.**
- `Tables.jsx`: yerelde grubun aktif kaydı varsa (`hasActiveOrderForGroup`)
  hızlı yol kullanılmaz; normal yol aynı tek satırı tamamlar.
- `localDb.markOrderSynced(id, remoteId, pushed)`: yalnızca gönderilenle aynı
  kaldıysa `is_synced=1`; `remote_id` her durumda yazılır.
- `AppContext.materializeOpenTables`: senkron sürerken remote_id'siz hayalet
  kayıt silinmez, `cancelled` işaretlenir.
- Kırmızı oturum uyarısı artık bağlamı, kodu ve saati küçük yazıyla gösteriyor
  (kasiyerin fotoğrafından neden okunabilsin). Uyarının asıl nedeni aşağıdaki
  bölümde.
- Gerçek kod ile Node testi: yoldayken kapanan sipariş tekrar gönderiliyor,
  değişmeyen sipariş eskisi gibi işaretleniyor.

**Açık:** ₺950'lik 5 çift tahsilat verisi düzeltilmedi; kullanıcı kararı
bekleniyor.

### Kalkmayan kırmızı "OTURUM SORUNU" — gün bitirme kaydı (29 Aralık 2026, v1.8.9)

**Belirti.** Kasada gün boyu kırmızı "oturum sorunu, sunucu değişikliklerinizi
reddediyor" uyarısı. Kasiyer iki kez çıkış-giriş yaptı (12:14 ve 16:31),
uyarı geri geldi.

**Kanıt (28 Aralık loglarından).** Oturumda sorun YOK: saatlik token yenilemeleri
hepsi 200, iki çıkış da kasanın kendi `logout?scope=local` isteği (kasiyer).
Eski 1.6.0 ya da mobil/web kaynaklı çıkış görülmedi. Kasadan gelen TEK 4xx:
`POST /rest/v1/day_closures` → 403, 08:56:57Z'den itibaren dakikada bir, gece
01:00'e kadar ~700 kez. Postgres: `new row violates row-level security policy
(USING expression) for table "day_closures"`.

**Neden.** 11:56'da "Günü Bitir" basıldı; kayıt sunucuya ulaştı (201, id 127)
ama kasada "gönderildi" işaretlenmedi (ilk yanıt kasaya ulaşmamış olmalı:
5 sn sonraki tur aynı satırı tekrar gönderdi). Push "merge" upsert'iydi
(ON CONFLICT DO UPDATE) ve `day_closures`'ta UPDATE politikası yok: satır
sunucuda olduğu için her tekrar RLS 42501 ile reddedildi. Ret
`noteWriteRejected`'i tetikleyip kırmızı uyarıyı açtı. Çıkış-giriş yerel
kuyruğu değiştirmediği için uyarı hep geri geldi. Bu "idempotent upsert"
kuralının (CLAUDE.md #12) UPDATE izni olmayan tek tablodaki kırılmasıdır.

**Düzeltme (`sync.js`).** Kapanış `ignoreDuplicates: true` ile gidiyor
(ON CONFLICT DO NOTHING, yalnızca INSERT politikası gerekir). Satır sunucuda
zaten varsa kimliği `local_id` ile okunup yerelde senkron işaretleniyor ve
uyarı kalkıyor. Gerçek bir ret (oturum kaybı) uyarıyı açmaya devam ediyor.
Gerçek `sync.js` + `localDb` + sahte Supabase ile test: yeni kodda 14/14
geçiyor. Eski kod 28 Aralık'taki takılmayı aynen üretiyor (8 test kalıyor).

**Bilinmesi gereken:** 1.8.8'deki kasada takılı kapanış (id 127) v1.8.9
kurulana kadar dakikada bir reddedilmeye ve uyarıyı açmaya devam eder.
Satış verisine zararı yok; reddedilen yalnızca zaten sunucuda olan kapanış
kaydı. Sunucu tarafında `day_closures` için staff UPDATE politikası eklenirse
eski sürüm de bir dakika içinde kendiliğinden düzelir. Bu bir şema değişikliği
ve kullanıcı onayı gerekir.

### Müşteri kendini yönetici yapabiliyordu + damga kartı şeması (29 Aralık 2026)

İki göç canlıya uygulandı (`supabase/migrations/20261229102246_*` ve
`20261229102319_*`; sürüm numaraları canlıdaki `schema_migrations` ile aynı).

**Güvenlik açığı (kapatıldı).** İkisi de yalnızca herkese açık anon anahtarla
kullanılabiliyordu:

1. `handle_new_user` rolü kayıt metadatasından alıyordu —
   `signUp({ options: { data: { role: 'admin' } } })` yapan herkes admin
   profiliyle doğuyordu. Artık rol her zaman `customer`.
2. `profiles_update` politikası kullanıcının kendi satırına izin veriyor ama
   kolon sınırı yoktu; müşteri kendi `role`, `permissions`, `loyalty_points`
   alanlarını değiştirebiliyordu (`role='admin'` → `is_staff()` → tüm
   siparişler, ürünler, üyeler). Artık `authenticated` yalnızca `full_name`
   ve `phone` kolonlarını güncelleyebilir.

Kırılan bir şey yok: kasa ve web `profiles`'ı yalnızca okuyor; puan
tetikleyicileri ve `redeem_loyalty_points` SECURITY DEFINER; personel
hesapları `staff-admin` (service role) ile açılıyor. Mobil admin
uygulamasındaki rol/izin değiştirme düğmeleri zaten çalışmıyordu (RLS
başkasının satırını sessizce eliyordu); artık açık hata veriyorlar. Mobil
admin kullanılmıyor (kullanıcı, 29 Aralık) — yönetim kasadan yapılıyor.

**Açık soru:** 7 Aralık'ta kayıt metadatasında `role: 'admin'` ile açılmış bir
yönetici hesabı var (id `06aeba06…`, gmail). 10 Aralık'ta masa 6'dan iki
normal QR siparişi vermiş. Kasanın personel ekranı yalnızca garson açabildiği
için ya elle yapılmış ya da bu açıkla açılmış. Kullanıcıya soruldu; tanınmıyorsa
`update profiles set role='customer'` ile düşürülmeli.

**Yeni şema (damga kartı, web önerileri, site ayarları).** Mevcut tablolara
dokunulmadı.
- `site_settings` (tek satır): `stamps_enabled`, `stamp_goal`,
  `stamp_reward_label`, `stamp_category_ids`, `web_theme` (`none`/`winter`).
  Herkes okur, personel günceller.
- `promotions`: web menüsünde açılışta gösterilen ürün önerileri. Herkes okur,
  personel yazar.
- `stamp_cards` + `stamp_events` (defter): yalnızca `give_stamps`,
  `redeem_stamps`, `adjust_stamps` fonksiyonlarıyla yazılır (hepsi
  `is_staff()` kontrolü yapar). Aynı siparişe iki kez damga basılamaz
  (kısmi unique index), ödül iyimser kilitle kullanılır (ekrandaki bakiye
  değiştiyse hiçbir şey düşmez), bakiye eksiye düşemez.
- Göç, canlıda tek işlem içinde 31 kontrolle denendi ve geri alındı, sonra
  uygulandı.

### Damga kartı, web önerileri, kış teması (29 Aralık 2026, v1.9.0)

Puan sistemi arayüzden kaldırıldı (veritabanı ve tetikleyiciler yerinde);
yerine damga kartı geldi. Kasa tarafı yalnızca çevrimiçiyken çalışır, sql.js'e
yansıtılmaz, senkron kuyruğuna girmez, hataları kırmızı oturum bandına gitmez.

- **Ayarlar → Sadakat ve Web** (`LoyaltyWebSettings`): damga kartı aç/kapa,
  hedef (2-50), ödül adı, sayılan kategoriler; web teması (`none`/`winter`);
  web önerileri (`promotions`, `PromotionDialog`). Kategori/ürün eşlemesi
  `remote_id` üzerinden (kasadaki `id` yerel, Date.now tabanlı). Web, ayarı en
  geç ~1 dk içinde görür (`"use cache"`, cacheLife minutes).
- **Ödeme ekranı** (`PaymentModal` + `StampPanel`): QR siparişindeki
  `orders.user_id` üyeyi verir. Önerilen damga = üyenin sipariş grubundaki,
  sayılan kategorilerdeki kalem adedi (ödül olarak verilen ürün hariç);
  kasiyer değiştirebilir. Damga yalnızca ödeme **kaydedildikten** sonra ve
  yalnızca hesap **kapanıyorsa** basılır (`give_stamps`, `p_order_id` = üyenin
  uzak sipariş id'si; aynı siparişe ikinci damga sunucuda reddedilir).
  Ödül (`redeem_stamps`) ödemeden ÖNCE ekrandaki bakiyeyle düşülür; ödeme
  kaydedilemezse `adjust_stamps(+hedef)` ile otomatik iade. Ödül tutarı
  seçilen kalemin TEK adet fiyatı, **indirim** olarak yazılır
  (`orders.discount`) — eski puan gibi ödeme satırı değil, ciroya girmez.
  Ödül hesabın tamamını karşılarsa "Masayı Kapat" ile ₺0 kapanır
  (`payment_method='cash'`, nadir materialize yolunda `completeActiveOrder`
  'card' yazabilir — ₺0, ciroya etkisi yok).
- `Tables.jsx` `applyPaymentTx` artık `true`/`false` döndürüyor (ödeme
  kaydedildi mi). Yalnızca dönüş değerleri eklendi; hesap mantığı aynı.
- **Üyeler**: damga bakiyesi, "ödül hazır", elle damga ekle, açıklamalı düzelt.
- Doğrulama: `scripts/stamps.test.mjs` (saf yardımcılar), eslint, vite build,
  ve yeni bileşenlerin ağ kapalı, sahte verili sunucu tarafı çizim duman
  testi (ödeme ekranı 5 durum, damga paneli, ayarlar, öneri penceresi,
  üyeler). Kasa arayüzü gerçek Electron'da çalıştırılmadan yayınlandı
  (kullanıcı kararı); ilk gerçek damga/ödül denemesi kafede yapılacak.

### Web "Hesabım" sayfası (29 Aralık 2026)

Karşılama sayfasından giriş/kayıt yapan müşteri `/profile?table=N`'e gider
(menüden giriş yapan menüde kalır). Sayfa: damga kartı + ödül ve seçilebilecek
kategoriler, aktif öneriler ("Fırsatlar"), en çok içtikleri, son 10 sipariş,
altta sabit "Masa N menüsüne geç". Öneri/favoriye dokununca
`/menu?table=N&from=landing&product=ID` ürün penceresini açar.

- **DB yükü:** kullanıcı verisi için tek istek, `my_profile_summary()`
  (migration `20261229141308`, SECURITY INVOKER, yalnız authenticated,
  ~1-4 KB). İstemcide sessionStorage 120 sn önbellek. Öneri/ürün/kategori/
  ayar sunucu önbelleğinden (tüm ziyaretçiler ortak). Realtime/polling yok;
  resim yalnızca öneri kartında 64 px (`next/image`).
- Eski profil sayfası açılışta 3 istek atıyordu (son 20 siparişin kalemleri
  ve ekleri iç içe dahil).
- Aynı işte: menü başlığında ve sipariş durum sayfasında "MASA MASA 1"
  düzeltildi (`lib/tableLabel.ts`). Garson sayfasında "Table Masa 1" hâlâ var.
- Giriş yapmış görünüm gerçek hesapla denenmedi (canlı Supabase'e parola
  girilmiyor); sahte verili geçici önizleme sayfasıyla doğrulandı.

### Açık kalan mimari soru: kaynak Supabase mi olmalı

Üç uygulama (masaüstü kasa, QR menü, mobil) aynı Supabase'e bağlı. Öneri,
veriyi ikiye ayırmak:

- **Katalog** (ürün, kategori, varyant, modifier) → Supabase authoritative.
  Üçünün paylaştığı, nadiren değişen, tek ekrandan düzenlenen veri; "sildim
  geri geldi" şikayeti tam olarak burada. Çevrimdışıyken katalog düzenleme
  kapalı olur, satış etkilenmez (okuma yeterli).
- **Sipariş/ödeme** → local-first kalsın. İnternet kesintisinde ayakta
  kalması gereken tek şey bu, ve local-first'ün asıl gerekçesi bu.

Karar kullanıcıya bırakıldı (25 Eylül 2026) — çevrimdışıyken ürün
düzenlemenin kapanması kasa için davranış değişikliği.

## Canlı veri durumu (13 Eylül 2026)

- **Masa 4** — ✅ **ÇÖZÜLDÜ (14 Eylül 2026).** 20 Ağustos'tan kalma 6 + 12 Eylül'den
  1 sipariş (toplam 7) `completed` yapıldı; `closed_at` paranın alındığı ana yazıldı.
  Ayrıntı, kök neden ve rollback SQL: `docs/masa4-duzeltme-2026-09-14.md`.
  Kök neden `orderOperations.js:67` — tolerans 0,001 TL, ödeme toplamın bir kuruş
  altında kalırsa sipariş hiç kapanmıyor. **Bu hâlâ açık**, bkz. aşağıdaki liste.
- **Masa 1 / 3 / 4** — 11-12 Eylül gecesinden kalan 8 sipariş, ödeme yok (1.850 TL).
  Gerçekten unutulmuş mu yoksa hâlâ açık mı, kafedeki kişiye sorulacaktı; cevap gelmedi.
- **Tahsil edilmiş veresiye** — 5 kayıt / 1.580 TL (sipariş 1263, 1307, 1392, 1393, 1394).
  Açık kalan: 1 kayıt / 100 TL (sipariş 1525, "VELİ").
- **28 split sipariş / 16.514 TL** — nakit/kart dağılımı yalnızca yerelde; yeniden
  kurulumda ya da ikinci cihazda sıfır görünür.
- `day_closures` yalnızca 3 kayıt (9, 10, 11 Eylül, ~02:45 civarı).

## Kullanıcı kararı bekleyenler

- [ ] **Veritabanı yedeği alınmadı.** En kritik açık madde.
- [ ] Masa 1/3/4'teki gece kalıntıları iptal edilsin mi?
- [x] ~~Masa 4'ün Ağustos siparişleri `completed` mi `cancelled` mı?~~ → `completed`
      yapıldı (14 Eylül 2026), `docs/masa4-duzeltme-2026-09-14.md`
- [x] ~~**Ödeme toleransı 0,001 TL**~~ → `src/lib/money.js` ile 5 kuruşa çıkarıldı ve
      tek kaynağa taşındı (14 Eylül 2026). Aynı sabit `PaymentModal.jsx` ve
      `orderOperations.js` tarafından paylaşılıyor; eskiden ikisinde ayrı ayrı
      `+ 0.001` yazıyordu ve senkron kalmaları hiçbir şeyle garanti değildi.
- [x] ~~**Ödeme anındaki indirim `orders.discount`'a yazılmıyor**~~ →
      `ensurePersistedActiveOrder` artık `subtotal` ve `discount` alanlarını da yazıyor
      (14 Eylül 2026). Sipariş kapanmasa bile indirim veride görünüyor.
- [x] ~~Yuvarlama payını aşan gerçek kalan masayı kilitliyor~~ → PaymentModal'a
      "kalanı sil, masayı kapat" onayı eklendi. Fark indirim olarak yazılıyor ve
      sipariş tutarı gerçekten alınan paraya çekiliyor, böylece ciro şişmiyor.
- [ ] Düzenli otomatik yedekleme isteniyor mu?
- [ ] **Kasadaki eski 1.6.0 kurulumu kaldırılacak** (12 Ekim 2026) — müşteri
      PC'sinde elle; bkz. "Gün sonu cirosu farklı".
- [ ] **3 Ekim'in defterde görünmeyen 4 veresiyesi** (#2534, #2538, #2543,
      #2557 — ₺4.845, veresiye payı en az ₺4.490). Deftere eklenirse 3 Ekim
      cirosu veresiye payı kadar düşer ve borç defterde görünür. Borçlu adları
      bilinmiyor.
- [ ] **Aralık'taki 5 çift tahsilat (₺950)** — #4937, #5440, #5625, #5853,
      #5986 hayalet ikizin ikinci kez tahsil edilmiş hali. Para gerçekten
      iki kez alınmadıysa kasadan iptal edilmeli; bkz. "Kapatılan masa geri
      geliyor".
- [ ] **`day_closures` UPDATE politikası** — eklenirse 1.8.8'deki kasanın
      takılı kapanışı (id 127) güncellemeden düzelir ve kırmızı uyarı kalkar.
      Şema değişikliği, kullanıcı onayı bekliyor; bkz. "Kalkmayan kırmızı
      OTURUM SORUNU".
- [x] ~~**`06aeba06…` yönetici hesabı**~~ → kullanıcı kararıyla `customer`'a
      düşürüldü (29 Aralık 2026). Kasanın hesabı ayrı ("Mars Lounge Admin"),
      etkilenmedi. Personel artık: 1 admin + 2 garson.
- [x] ~~E-posta onayı~~ → kullanıcı Supabase'te "Confirm email"i kapattı
      (29 Aralık 2026); kayıt olan müşteri doğrudan giriş yapar. Onayı hiç
      tamamlamamış 9 hesap (21'in 9'u — hazır e-posta servisinin saatlik
      sınırı yüzünden onay e-postaları muhtemelen ulaşmadı) `email_confirmed_at`
      yazılarak onaylı işaretlendi.
- [ ] **`orders` / `order_items` / `order_item_modifiers` herkese açık
      okunuyor** (29 Aralık 2026'da fark edildi, eski) — SELECT politikası
      `true`, anon dahil. İsim/telefon açıkta değil (`profiles` korumalı) ama
      tüm siparişler, tutarlar ve `user_id`'ler okunabiliyor. QR sipariş durum
      sayfası anonim okumaya dayanıyor; sıkılaştırma o sayfayı ve kasayı
      bozmadan planlanmalı. `my_profile_summary` invoker olduğu için
      sıkılaştırmadan etkilenmez.

## Bu projede öğrenilen çalışma kuralları

- **Veri değiştiren hiçbir işlemi yedek almadan yapma.** Bu kural bir kez ihlal edildi
  ve güncelleme sırasında veritabanı bozulmasıyla sonuçlandı.
- Şema veya veri değişikliği önce kullanıcıya sorulur; onaysız veritabanına yazılmaz.
- **Bir API'nin var olduğunu doğrulamadan kabul etme.**
  `webContents.getProcessMemoryInfo()` Electron 29'da yok; doğrulanmadan gönderildi ve
  kasiyere 15 dakikada bir hata penceresi çıkardı.
- `electron/` altında değişiklik yaptıysan `node --check` çalıştır. Vite bu klasörü
  paketlemez, yani sözdizimi hatası build'den sorunsuz geçer ve uygulamayı çalışma
  anında bozar.
- Tanı kodu (log, ölçüm) **asla** uygulamayı düşürmemeli — gövdesi tamamen `try/catch`
  içinde olmalı.
- Sürüm yükseltirken `package.json` ve `package-lock.json`'ın **kök** `version` alanı
  (satır 3 ve 9) birlikte güncellenir. Aynı sürüm numarasını taşıyan bağımlılıklara dokunma.
- Doğrulama seti: `npx eslint .` + `npx vite build` + `electron/` için `node --check`.
