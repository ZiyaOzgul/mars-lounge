/**
 * localDb.js
 * SQLite database via sql.js (WASM), persisted to Electron userData/san-lucas.db.
 *
 * Data ownership:
 *   table_defs                → LOCAL ONLY (never synced to Supabase)
 *   table_labels              → LOCAL ONLY (masaya verilen geçici ad)
 *   categories                → LOCAL + SUPABASE  (is_synced flag, synced via sync.js when online)
 *   products                  → LOCAL + SUPABASE  (is_synced flag, synced via sync.js when online)
 *   ingredients               → LOCAL + SUPABASE  (is_synced flag)
 *   product_variants          → LOCAL + SUPABASE  (is_synced flag)
 *   product_variant_ingredients → LOCAL ONLY (rebuilt from variants on sync)
 */

import initSqlJs from 'sql.js'

let db = null

function requireDb() {
  if (!db) throw new Error('[localDb] Database not initialized — call initDb() first')
}

// Monotonic local id generator. Raw Date.now() (+ a small random offset)
// collides when many rows are created in the same millisecond — pull loops
// then silently drop rows via INSERT OR IGNORE, and multi-item order saves
// throw on the UNIQUE constraint and lose the sale.
let _lastLocalId = 0
function newLocalId() {
  let id = Date.now()
  if (id <= _lastLocalId) id = _lastLocalId + 1
  _lastLocalId = id
  return id
}

export function isDbInitialized() { return db !== null }

// Supabase'de payments.processed_by UUID tipinde. Buraya UUID olmayan bir
// şey gönderildiğinde Postgres 22P02 ("invalid input syntax for type uuid")
// ile reddediyor ve ödeme SONSUZA KADAR senkron olamıyor — her turda aynı
// hatayla tekrar deneniyor. Canlı sistemde garson adı ("USMAN") bu alana
// yazıldığı için tam olarak bu oldu. Artık gönderilmeden önce kontrol
// ediliyor: UUID değilse null gider, ödeme kaydı kaybolmaz.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v.trim())
}

// Garson adından Supabase kullanıcı kimliğini çözer. Personel tablosunda
// zaten supabase_uid var; ödeme yolunda kullanılmıyordu. Bulunamazsa null
// döner — ödemenin kaydedilmesi personelin eşleşmesinden önemli.
export function getStaffUidByName(name) {
  requireDb()
  const clean = String(name ?? '').trim()
  if (!clean) return null
  try {
    const res = db.exec(
      'SELECT supabase_uid FROM staff WHERE name = ? AND supabase_uid IS NOT NULL LIMIT 1',
      [clean]
    )
    const uid = res.length && res[0].values.length ? res[0].values[0][0] : null
    return isUuid(uid) ? uid : null
  } catch {
    return null // supabase_uid kolonu olmayan eski sürümler
  }
}

// ── meta (LOCAL ONLY, key/value) ──────────────────────────────────
// Tek seferlik göç ve geri dolum bayrakları burada tutuluyor. Şimdiye
// kadar her çağıran yerde satır içi SQL yazılıyordu; senkron tarafından
// da kullanılacağı için dışa açık hâle getirildi.
export function getMeta(key) {
  requireDb()
  const res = db.exec('SELECT value FROM meta WHERE key = ?', [String(key)])
  return res.length && res[0].values.length ? res[0].values[0][0] : null
}

export async function setMeta(key, value) {
  requireDb()
  db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [String(key), String(value)])
  await persistDb()
}

// Set when initDb() had to recover from a corrupt/unreadable db file (from
// the rolling .bak backup, or — only as a last resort — a fresh empty db).
// Never cleared automatically; AppContext reads it once right after initDb()
// resolves and surfaces it as a persistent, visible warning so a recovered
// or reset local database is never mistaken for a clean start.
let dbInitWarning = null
export function getDbInitWarning() { return dbInitWarning }

// Set whenever a disk write from persistDb() fails (disk full, file lock,
// antivirus/OneDrive lock, …). Until this was tracked, a failing write was
// completely invisible — the app kept running normally while nothing
// reached disk, and everything since the last successful write was lost on
// the next crash/restart. persistDb() is called from dozens of write paths
// and is not React-aware, so state changes are pushed to a single
// module-level subscriber (registered by AppContext on mount) instead of a
// full event bus. Cleared automatically on the next successful write.
let dbWriteFailure = null
export function getDbWriteFailure() { return dbWriteFailure }

let dbWriteFailureListener = null
// AppContext calls this once on mount. Returns an unsubscribe function.
export function onDbWriteFailureChange(listener) {
  dbWriteFailureListener = listener
  return () => { if (dbWriteFailureListener === listener) dbWriteFailureListener = null }
}

function setDbWriteFailure(next) {
  if (dbWriteFailure === next) return
  dbWriteFailure = next
  dbWriteFailureListener?.(next)
}

// ── Seed data (inserted once on first run) ────────────────────────
// Masa sayısı. Supabase'deki public.tables ile AYNI id aralığını (1..N)
// kaplamak zorunda: siparişler table_id'yi olduğu gibi Supabase'e gönderiyor,
// karşılıkta satır yoksa foreign key hatası alınır.
const TABLE_DEF_COUNT = 30
const SEED_TABLE_DEFS = Array.from({ length: TABLE_DEF_COUNT }, (_, i) => ({ id: i + 1, name: `Masa-${i + 1}` }))


// ── Schema ────────────────────────────────────────────────────────
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS table_defs (
    id   INTEGER PRIMARY KEY,
    name TEXT    NOT NULL
  );

  -- Masaya verilen gecici görünen ad ("Ziya", "Pencere kenarı"). Masa
  -- numarasının YERİNE geçmez, yanında görünür — kasiyer numarayı
  -- bilmeden masayı bulabilsin diye. Masa kapanınca silinir.
  -- table_defs gibi SADECE YEREL: tek bir kasada anlamlı, görsel bir
  -- kolaylık; Supabase'e gitmez, QR menüyü ve raporları etkilemez.
  CREATE TABLE IF NOT EXISTS table_labels (
    table_id   INTEGER PRIMARY KEY,
    label      TEXT    NOT NULL,
    created_at TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS categories (
    id         INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    color      TEXT    NOT NULL,
    icon       TEXT    NOT NULL DEFAULT 'tag',
    is_synced  INTEGER NOT NULL DEFAULT 0,
    remote_id  TEXT
  );

  CREATE TABLE IF NOT EXISTS products (
    id          INTEGER PRIMARY KEY,
    name        TEXT    NOT NULL,
    price       REAL    NOT NULL,
    stock       INTEGER NOT NULL DEFAULT 0,
    category_id INTEGER NOT NULL,
    image_url   TEXT,
    is_synced   INTEGER NOT NULL DEFAULT 0,
    remote_id   TEXT,
    FOREIGN KEY (category_id) REFERENCES categories(id)
  );

  CREATE TABLE IF NOT EXISTS orders (
    id             INTEGER PRIMARY KEY,
    local_id       TEXT    UNIQUE NOT NULL,
    table_id       INTEGER NOT NULL,
    table_name     TEXT    NOT NULL,
    status         TEXT    NOT NULL DEFAULT 'completed',
    payment_method TEXT    NOT NULL,
    subtotal       REAL    NOT NULL DEFAULT 0,
    tax            REAL    NOT NULL DEFAULT 0,
    discount       REAL    NOT NULL DEFAULT 0,
    total          REAL    NOT NULL DEFAULT 0,
    is_synced      INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT    NOT NULL,
    closed_at      TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS order_items (
    id         INTEGER PRIMARY KEY,
    local_id   TEXT    UNIQUE NOT NULL,
    order_id   INTEGER NOT NULL,
    product_id INTEGER,
    name       TEXT    NOT NULL,
    quantity   INTEGER NOT NULL,
    unit_price REAL    NOT NULL,
    note       TEXT,
    added_at   TEXT,
    is_synced  INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (order_id) REFERENCES orders(id)
  );

  CREATE TABLE IF NOT EXISTS payments (
    id              INTEGER PRIMARY KEY,
    local_id        TEXT    UNIQUE NOT NULL,
    order_id        INTEGER NOT NULL,
    amount          REAL    NOT NULL,
    payment_method  TEXT    NOT NULL,
    payer_label     TEXT,
    processed_by    TEXT,
    device          TEXT    NOT NULL DEFAULT 'desktop',
    is_synced       INTEGER NOT NULL DEFAULT 0,
    remote_id       TEXT,
    created_at      TEXT    NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id)
  );

  CREATE TABLE IF NOT EXISTS payment_items (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    payment_id    INTEGER NOT NULL,
    order_item_id INTEGER NOT NULL,
    is_synced     INTEGER NOT NULL DEFAULT 0,
    UNIQUE (order_item_id),
    FOREIGN KEY (payment_id)    REFERENCES payments(id)    ON DELETE CASCADE,
    FOREIGN KEY (order_item_id) REFERENCES order_items(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS pending_deletes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type TEXT    NOT NULL,
    remote_id   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ingredients (
    id               INTEGER PRIMARY KEY,
    name             TEXT    NOT NULL,
    unit             TEXT    NOT NULL DEFAULT 'adet',
    stock_amount     REAL    NOT NULL DEFAULT 0,
    min_stock_alert  REAL    NOT NULL DEFAULT 0,
    created_at       TEXT    NOT NULL,
    is_synced        INTEGER NOT NULL DEFAULT 0,
    remote_id        TEXT
  );

  CREATE TABLE IF NOT EXISTS product_variants (
    id         INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL,
    name       TEXT    NOT NULL,
    price      REAL    NOT NULL,
    created_at TEXT    NOT NULL,
    is_synced  INTEGER NOT NULL DEFAULT 0,
    remote_id  TEXT,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS product_variant_ingredients (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    variant_id    INTEGER NOT NULL,
    ingredient_id INTEGER NOT NULL,
    amount_used   REAL    NOT NULL,
    FOREIGN KEY (variant_id)    REFERENCES product_variants(id) ON DELETE CASCADE,
    FOREIGN KEY (ingredient_id) REFERENCES ingredients(id)      ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS staff (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL,
    role        TEXT    NOT NULL DEFAULT 'Garson',
    is_active   INTEGER NOT NULL DEFAULT 1,
    permissions TEXT    NOT NULL DEFAULT '{}',
    created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS users (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    email    TEXT    NOT NULL UNIQUE,
    password TEXT    NOT NULL,
    role     TEXT    NOT NULL DEFAULT 'admin'
  );

  CREATE TABLE IF NOT EXISTS modifiers (
    id          INTEGER PRIMARY KEY,
    local_id    TEXT    UNIQUE NOT NULL,
    category_id INTEGER,
    product_id  INTEGER,
    name        TEXT    NOT NULL,
    price_delta REAL    NOT NULL DEFAULT 0,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    is_active   INTEGER NOT NULL DEFAULT 1,
    is_synced   INTEGER NOT NULL DEFAULT 0,
    remote_id   TEXT,
    CHECK ((category_id IS NULL) <> (product_id IS NULL)),
    FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE,
    FOREIGN KEY (product_id)  REFERENCES products(id)   ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS product_modifier_excludes (
    product_id  INTEGER NOT NULL,
    modifier_id INTEGER NOT NULL,
    is_synced   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (product_id, modifier_id),
    FOREIGN KEY (product_id)  REFERENCES products(id)  ON DELETE CASCADE,
    FOREIGN KEY (modifier_id) REFERENCES modifiers(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS order_item_modifiers (
    id            INTEGER PRIMARY KEY,
    local_id      TEXT    UNIQUE NOT NULL,
    order_item_id INTEGER NOT NULL,
    modifier_id   INTEGER,
    name          TEXT    NOT NULL,
    price_delta   REAL    NOT NULL,
    quantity      INTEGER NOT NULL DEFAULT 1,
    is_synced     INTEGER NOT NULL DEFAULT 0,
    remote_id     TEXT,
    FOREIGN KEY (order_item_id) REFERENCES order_items(id) ON DELETE CASCADE
  );
`

// ── Init ──────────────────────────────────────────────────────────

// new SQL.Database(bytes) bozuk bir dosyayı HİÇ ŞİKÂYET ETMEDEN açar —
// doğrulama yapmaz. Bozulma ancak ilk gerçek sorguda patlar. Eskiden
// SCHEMA kurtarma try/catch'inin DIŞINDA çalıştığı için, en yaygın
// bozulma şekli (yarım yazılmış dosya / bozuk sayfa) .bak kurtarmasını
// hiç tetiklemiyordu: hata kurtarma bloğuna hiç uğramadan dışarı
// kaçıyordu. Açma + şema + bütünlük kontrolünü tek yerde toplayıp
// hepsini kurtarma try/catch'inin İÇİNE alıyoruz.
function openAndVerify(SQL, bytes) {
  const candidate = bytes ? new SQL.Database(bytes) : new SQL.Database()
  try {
    candidate.run(SCHEMA)
    // Sayfa bütünlüğü: bozuk bir dosya burada "database disk image is
    // malformed" atar ve çağıran taraf yedeğe geçebilir.
    candidate.exec('PRAGMA quick_check(1)')
  } catch (e) {
    try { candidate.close() } catch { /* zaten kullanılamaz durumda */ }
    throw e
  }
  return candidate
}

// Son çare: dosyayı DOĞRULAMADAN açar, yalnızca şemanın kurulabildiğini
// kontrol eder. quick_check'i geçemeyen ama büyük kısmı hâlâ okunabilen bir
// dosyayı kurtarmak için — boş bir veritabanına düşmekten her zaman iyidir.
// Başarısız olursa null döner.
function openBestEffort(SQL, bytes) {
  try {
    const candidate = new SQL.Database(bytes)
    candidate.run(SCHEMA) // en azından yazılabilir olmalı
    return candidate
  } catch (e) {
    console.error('[localDb] Son çare açılış da başarısız:', e)
    return null
  }
}

// sql.js bir WASM tuzağına düştüğünde ("memory access out of bounds",
// "unreachable" vb.) instance KALICI olarak ölür: sonraki her sorgu aynı
// hatayı verir. Uygulamanın donup yeniden başlatılmadan düzelmemesinin
// sebebi tam olarak budur — React'i yeniden render etmek işe yaramaz,
// çünkü bozulan JS değil WASM heap'idir.
export function isWasmTrap(err) {
  // Asıl ölçüt bu: V8 gerçek bir WASM tuzağında daima
  // WebAssembly.RuntimeError atar.
  if (typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) return true

  const msg   = String(err?.message ?? err ?? '')
  const stack = String(err?.stack ?? '')

  // Metin eşleştirme yalnızca hata tipini kaybetmiş (serileşmiş, IPC'den
  // geçmiş) durumlar için bir emniyet ağı. Bu yüzden SADECE başka bağlamda
  // ortaya çıkmayacak, WASM'e özgü ifadeler.
  if (/memory access out of bounds|unreachable executed|table index is out of bounds|null function or function signature mismatch|indirect call to null/i.test(msg)) {
    return true
  }

  // "unreachable" tek başına TEHLİKELİ: ağ hataları da bu kelimeyi taşıyor
  // ("Network is unreachable", "net::ERR_ADDRESS_UNREACHABLE",
  // "host unreachable"). Bir dönem bu kelime düz eşleştiriliyordu; global
  // unhandledrejection dinleyicisiyle birleşince internet kesildiğinde
  // uygulama kendini 10 saniyede bir yeniden yükler hâle geliyordu — yani
  // tam olarak çevrimdışı senaryoda. Artık ancak yığın izi gerçekten
  // wasm'ı gösteriyorsa tuzak sayıyoruz.
  return /\bunreachable\b/i.test(msg) && /wasm-function\[|\.wasm/i.test(stack)
}

export async function initDb() {
  if (db) return db

  const SQL = await initSqlJs({
    locateFile: () => './sql-wasm.wasm',
  })

  // Load existing db file from Electron userData (null on first run)
  let loaded = null
  if (window.electronAPI?.db?.read) {
    try { loaded = await window.electronAPI.db.read() } catch (e) {
      console.warn('[localDb] Could not read DB file from disk', e)
    }
  }
  if (!loaded) {
    // First run — no file on disk yet. Clean empty db, no warning.
    db = openAndVerify(SQL, null)
  } else {
    try {
      db = openAndVerify(SQL, new Uint8Array(loaded))
    } catch (e) {
      // The live file exists but failed to parse (truncated write, disk
      // corruption, …). NEVER silently reseed an empty db here — that would
      // discard the user's entire local database with no trace. Try the
      // rolling backup first; only give up and go fresh if that also fails.
      console.error('[localDb] Ana veritabanı dosyası bozuk — okunamadı:', e)

      let backupLoaded = null
      if (window.electronAPI?.db?.readBackup) {
        try { backupLoaded = await window.electronAPI.db.readBackup() } catch (be) {
          console.error('[localDb] Yedek dosyası okunamadı', be)
        }
      }

      if (backupLoaded) {
        try {
          db = openAndVerify(SQL, new Uint8Array(backupLoaded))
          dbInitWarning =
            'Ana veritabanı dosyası bozuk olduğu için bir önceki yedekten geri yüklendi. ' +
            'Kapanmadan hemen önce yapılan birkaç işlem kaybolmuş olabilir — lütfen açık ' +
            'masaları ve son siparişleri kontrol edin.'
          console.error('[localDb] KRİTİK: yedekten kurtarma yapıldı —', dbInitWarning)
        } catch (be) {
          console.error('[localDb] Yedek dosyası da bozuk — okunamadı:', be)
          // Son çare sırası ÖNEMLİ: boş bir veritabanı, kısmen bozuk bir
          // veritabanından daha kötüdür. quick_check bir sayfada hata
          // bulduğunda dosyanın geri kalanı hâlâ okunabilir olabiliyor;
          // boşa düşmek kasiyere "tüm veri gitti" gibi görünür. Bu yüzden
          // önce ana dosyayı DOĞRULAMADAN açmayı deniyoruz.
          db = openBestEffort(SQL, new Uint8Array(loaded))
          dbInitWarning = db
            ? 'Yerel veritabanı dosyasında bozulma var ve yedeği de okunamadı. ' +
              'Uygulama mevcut dosyayla devam ediyor — bazı kayıtlar eksik ya da ' +
              'hatalı olabilir. LÜTFEN HEMEN DESTEK EKİBİYLE İLETİŞİME GEÇİN ve ' +
              'bu arada Ayarlar → Sistem üzerinden bir yedek alın.'
            : null
          if (!db) {
            db = openAndVerify(SQL, null)
            dbInitWarning =
              'Yerel veritabanı dosyası VE yedeği hiç açılamadı. Boş bir ' +
              'veritabanıyla devam ediliyor — satış geçmişi sunucudan geri ' +
              'çekilecek. Lütfen destek ekibiyle iletişime geçin.'
          }
        }
      } else {
        db = openAndVerify(SQL, null)
        dbInitWarning =
          'Yerel veritabanı dosyası bozuk olduğu için okunamadı ve bir yedek bulunamadı. ' +
          'Boş bir veritabanıyla devam ediliyor — önceki veriler kurtarılamadı. Lütfen ' +
          'destek ekibiyle iletişime geçin.'
      }
    }
  }

  // ŞEMA openAndVerify içinde kuruldu — burada tekrarlanmıyor.

  // Migrations — idempotent, no-op if column already exists
  const migrations = [
    `ALTER TABLE categories ADD COLUMN icon      TEXT    NOT NULL DEFAULT 'tag'`,
    `ALTER TABLE categories ADD COLUMN is_synced INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE categories ADD COLUMN remote_id TEXT`,
    `ALTER TABLE products   ADD COLUMN is_synced  INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE products   ADD COLUMN remote_id  TEXT`,
    `ALTER TABLE products   ADD COLUMN image_url  TEXT`,
    `ALTER TABLE products   ADD COLUMN recipe     TEXT`,
    // orders / order_items tables added in schema; these cover old DBs that ran schema before orders existed
    `ALTER TABLE orders ADD COLUMN subtotal REAL NOT NULL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN tax      REAL NOT NULL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN discount REAL NOT NULL DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN table_name TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE order_items ADD COLUMN name TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE orders ADD COLUMN cash_amount REAL`,
    `ALTER TABLE orders ADD COLUMN card_amount REAL`,
    `ALTER TABLE orders ADD COLUMN iban_amount REAL`,
    // Veresiye (müşteri borcu) — diğer yöntemlerle aynı şekilde tutulur.
    // settled_at null ise borç hâlâ açık; settled_method borcun hangi yolla
    // kapatıldığını söyler (cash/card/iban).
    `ALTER TABLE orders ADD COLUMN veresiye_amount REAL`,
    `ALTER TABLE payments ADD COLUMN settled_at TEXT`,
    `ALTER TABLE payments ADD COLUMN settled_method TEXT`,
    `ALTER TABLE orders ADD COLUMN remote_id   TEXT`,
    `ALTER TABLE order_items ADD COLUMN variant_id INTEGER`,
    `ALTER TABLE ingredients ADD COLUMN container_name TEXT`,
    `ALTER TABLE ingredients ADD COLUMN container_size REAL NOT NULL DEFAULT 0`,
    `ALTER TABLE ingredients ADD COLUMN image_url TEXT`,
    `ALTER TABLE orders ADD COLUMN waiter_name TEXT`,
    `ALTER TABLE staff ADD COLUMN contact TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE staff ADD COLUMN email TEXT`,
    `ALTER TABLE staff ADD COLUMN supabase_uid TEXT`,
    `ALTER TABLE categories ADD COLUMN image_url TEXT`,
    `CREATE TABLE IF NOT EXISTS product_ingredients (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id    INTEGER NOT NULL,
      ingredient_id INTEGER NOT NULL,
      amount_used   REAL    NOT NULL,
      FOREIGN KEY (product_id)    REFERENCES products(id)    ON DELETE CASCADE,
      FOREIGN KEY (ingredient_id) REFERENCES ingredients(id) ON DELETE CASCADE
    )`,
    // Per-item note + timestamp (parity with Supabase migration 2026-06-26)
    `ALTER TABLE order_items ADD COLUMN note TEXT`,
    `ALTER TABLE order_items ADD COLUMN added_at TEXT`,
    // Mobile parity: active orders live in Supabase, status='active' on Windows too
    // (existing rows default to 'completed' — no change needed)
    // payments table — split payment support, mirrors Supabase
    `CREATE TABLE IF NOT EXISTS payments (
      id              INTEGER PRIMARY KEY,
      local_id        TEXT    UNIQUE NOT NULL,
      order_id        INTEGER NOT NULL,
      amount          REAL    NOT NULL,
      payment_method  TEXT    NOT NULL,
      payer_label     TEXT,
      processed_by    TEXT,
      device          TEXT    NOT NULL DEFAULT 'desktop',
      is_synced       INTEGER NOT NULL DEFAULT 0,
      remote_id       TEXT,
      created_at      TEXT    NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id)
    )`,
    `CREATE TABLE IF NOT EXISTS payment_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id    INTEGER NOT NULL,
      order_item_id INTEGER NOT NULL,
      is_synced     INTEGER NOT NULL DEFAULT 0,
      UNIQUE (order_item_id),
      FOREIGN KEY (payment_id)    REFERENCES payments(id)    ON DELETE CASCADE,
      FOREIGN KEY (order_item_id) REFERENCES order_items(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_payments_order_id        ON payments(order_id)`,
    `CREATE INDEX IF NOT EXISTS idx_payment_items_payment_id ON payment_items(payment_id)`,
    `CREATE INDEX IF NOT EXISTS idx_order_items_order_id     ON order_items(order_id)`,
    `ALTER TABLE order_items ADD COLUMN remote_id TEXT`,
    `ALTER TABLE products ADD COLUMN points_value INTEGER NOT NULL DEFAULT 0`,
    // Modifiers (cafe owner defines per-category/per-product priced extras)
    `CREATE INDEX IF NOT EXISTS idx_modifiers_category_id          ON modifiers(category_id)`,
    `CREATE INDEX IF NOT EXISTS idx_modifiers_product_id           ON modifiers(product_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pmod_excludes_product_id       ON product_modifier_excludes(product_id)`,
    `CREATE INDEX IF NOT EXISTS idx_order_item_modifiers_item_id   ON order_item_modifiers(order_item_id)`,
    // Small key/value store for one-time maintenance flags (travels with the DB file)
    `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
    // "Gunu Bitir" kayitlari — raporlarin gun siniri. Bkz. src/lib/businessDay.js
    `CREATE TABLE IF NOT EXISTS day_closures (
      id         INTEGER PRIMARY KEY,
      local_id   TEXT UNIQUE NOT NULL,
      closed_at  TEXT NOT NULL,
      closed_by  TEXT,
      is_synced  INTEGER NOT NULL DEFAULT 0,
      remote_id  TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_day_closures_closed_at ON day_closures(closed_at DESC)`,
    // Bir siparis grubuna verilen kisi adi ("Ziya", "Ali"). Masaya verilen
    // ada (table_labels) benzer ama masanin DEGIL, o masadaki tek bir
    // siparisin adi — ayni masada oturan iki kisi ayri ayri takip
    // edilebilsin, biri kalkip baska masaya gecerse adi ve urunleri
    // birlikte tasinsin diye.
    //
    // SADECE YEREL: Supabase'in orders tablosunda boyle bir kolon yok ve
    // sema DEGISTIRILMIYOR. Push yalnizca sabit bir kolon listesi
    // gonderdigi icin (bkz. sync.js orderPayload) bu kolon disarı cikmaz;
    // QR menuyu ve raporlari etkilemez.
    `ALTER TABLE orders ADD COLUMN guest_label TEXT`,
    // Satis tarihi elle duzeltildiyse ASIL kapanis zamani (ilk duzeltmede bir
    // kez yazilir, sonra degismez). Para kaydinin tarihi sessizce
    // degismesin — "Kapananlar"da "tarih duzeltildi" isareti ve asil saat
    // bundan gosteriliyor. SADECE YEREL: Supabase semasina dokunulmadi.
    `ALTER TABLE orders ADD COLUMN closed_at_original TEXT`,
    // Offline login fallback: PBKDF2 salt+hash per email, saved on every
    // successful online login so the same account can log in with no
    // internet on this device. Never stores the plaintext password.
    `CREATE TABLE IF NOT EXISTS offline_credentials (
      email      TEXT PRIMARY KEY,
      salt       TEXT NOT NULL,
      hash       TEXT NOT NULL,
      iterations INTEGER NOT NULL,
      user_json  TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  ]
  for (const sql of migrations) {
    try { db.run(sql) } catch { /* column already exists — ignore */ }
  }

  // ── Tek seferlik: kuyrukta takılı kalmış processed_by değerleri ──
  // Supabase payments.processed_by UUID bekliyor. Garson adı yazılmış
  // satırlar her senkron turunda 22P02 alıp sonsuza kadar kuyrukta
  // kalıyordu. Adı çözebiliyorsak personelin supabase_uid'sine
  // çeviriyoruz, çözemiyorsak NULL yapıyoruz — ödemenin sunucuya
  // ulaşması, hangi personelin aldığı bilgisinden önemli.
  try {
    if (db.exec("SELECT value FROM meta WHERE key = 'payments-processed-by-uuid-v1'").length === 0) {
      const bad = db.exec(
        "SELECT id, processed_by FROM payments WHERE processed_by IS NOT NULL AND processed_by != ''"
      )
      let fixed = 0, nulled = 0
      if (bad.length) {
        for (const [pid, value] of bad[0].values) {
          if (isUuid(value)) continue
          const uid = getStaffUidByName(value)
          if (uid) {
            db.run('UPDATE payments SET processed_by = ? WHERE id = ?', [uid, pid])
            fixed++
          } else {
            db.run('UPDATE payments SET processed_by = NULL WHERE id = ?', [pid])
            nulled++
          }
        }
      }
      db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('payments-processed-by-uuid-v1', ?)",
        [new Date().toISOString()])
      if (fixed || nulled) {
        console.warn(`[localDb] processed_by düzeltmesi: ${fixed} kayıt personel kimliğine çevrildi, ${nulled} kayıt boşaltıldı`)
      }
      await persistDb()
    }
  } catch (e) {
    console.warn('[localDb] processed_by düzeltmesi atlandı', e)
  }

  // Seed on first run (empty tables)
  const isEmpty = db.exec('SELECT COUNT(*) as c FROM table_defs')[0]?.values[0][0] === 0
  if (isEmpty) {
    for (const t of SEED_TABLE_DEFS) {
      db.run('INSERT INTO table_defs (id, name) VALUES (?, ?)', [t.id, t.name])
    }
    await persistDb()
  }

  // Seed default admin user if no users exist
  const noUsers = db.exec('SELECT COUNT(*) FROM users')[0]?.values[0][0] === 0
  if (noUsers) {
    db.run(`INSERT INTO users (email, password, role) VALUES (?, ?, 'admin')`,
      ['marsadmin@marslounge.com', '123456789'])
    await persistDb()
  }

  // Migration: drop the legacy zero-padded list ('Masa-01' …), then top the
  // table list up to TABLE_DEF_COUNT. The fill is ADDITIVE on purpose — it
  // only inserts ids that are missing, so raising the table count never wipes
  // a table the user renamed ("Masa-7" → "Teras 1") in an earlier version.
  const hasOldNames = db.exec("SELECT COUNT(*) FROM table_defs WHERE name LIKE 'Masa-0%'")?.[0]?.values?.[0]?.[0] > 0
  if (hasOldNames) {
    db.run('DELETE FROM table_defs WHERE id BETWEEN 1 AND ?', [TABLE_DEF_COUNT])
  }
  const existingRes = db.exec('SELECT id FROM table_defs WHERE id BETWEEN 1 AND ?', [TABLE_DEF_COUNT])
  const existingIds = new Set(existingRes.length ? existingRes[0].values.map(([id]) => id) : [])
  let addedTableDefs = 0
  for (let i = 1; i <= TABLE_DEF_COUNT; i++) {
    if (existingIds.has(i)) continue
    db.run('INSERT INTO table_defs (id, name) VALUES (?, ?)', [i, `Masa-${i}`])
    addedTableDefs++
  }
  if (hasOldNames || addedTableDefs > 0) {
    await persistDb()
  }

  // One-time cleanup: the Settings "Masa Ekle" button minted ids from
  // Date.now(), which overflows Supabase's int4 orders.table_id — those tables
  // could never sync, and now that 1..TABLE_DEF_COUNT is seeded they also show
  // up as visual duplicates ("Masa 21" beside "Masa-21"). Drop the ones no
  // local order references; anything with history is kept so nothing is
  // orphaned. Guarded by a meta flag so a deliberately added table later is
  // not deleted out from under the user on the next restart.
  const dedupeRes  = db.exec("SELECT value FROM meta WHERE key = 'table-defs-dedupe-v1'")
  const dedupeDone = dedupeRes.length && dedupeRes[0].values.length
  if (!dedupeDone) {
    const strayRes = db.exec(
      `SELECT id, name FROM table_defs
        WHERE id NOT BETWEEN 1 AND ?
          AND id NOT IN (SELECT table_id FROM orders WHERE table_id IS NOT NULL)`,
      [TABLE_DEF_COUNT]
    )
    const strays = strayRes.length ? strayRes[0].values : []
    for (const [id, name] of strays) {
      db.run('DELETE FROM table_defs WHERE id = ?', [id])
      console.log(`[localDb] Senkronlanamayan yinelenen masa silindi: ${name} (id ${id})`)
    }
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('table-defs-dedupe-v1', '1')", [])
    await persistDb()
  }

  // One-time migration: move locally-stored images from the old '/products/…'
  // path (served over HTTP by the dev/Vite server) to the 'app-image://local/…'
  // scheme (served by the app-image:// protocol handler). Skipped entirely
  // under a browser dev session (no window.electronAPI) so it can run later
  // under Electron instead of silently marking itself done.
  const migrateLegacyImage = window.electronAPI?.images?.migrateLegacy
  if (migrateLegacyImage) {
    const imgDoneRes = db.exec("SELECT value FROM meta WHERE key = 'image-path-migration-v1'")
    const imgDone = imgDoneRes.length && imgDoneRes[0].values.length
    if (!imgDone) {
      for (const table of ['products', 'categories', 'ingredients']) {
        const rows = db.exec(`SELECT id, image_url, remote_id FROM ${table} WHERE image_url LIKE '/products/%'`)
        if (!rows.length) continue
        for (const [id, image_url, remote_id] of rows[0].values) {
          const filename = image_url.split('/').pop()
          const migrated = await migrateLegacyImage(filename)
          if (migrated) {
            db.run(`UPDATE ${table} SET image_url = ? WHERE id = ?`, [`app-image://local/${filename}`, id])
          } else if (remote_id) {
            // Leave unchanged — the next pull will overwrite with the https URL
          } else {
            db.run(`UPDATE ${table} SET image_url = NULL WHERE id = ?`, [id])
          }
        }
      }
      db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('image-path-migration-v1', '1')", [])
      await persistDb()
    }
  }

  return db
}

// ── Persist to disk ───────────────────────────────────────────────
// Called on every write, many of them on hot paths — never add retries,
// delays, or other work here that would slow it down. Detect and report
// the result only.
export async function persistDb() {
  if (!db || !window.electronAPI?.db?.write) return
  const data = db.export()
  const result = await window.electronAPI.db.write(data)
  if (result?.ok === false) {
    const message = result.error || 'Bilinmeyen hata'
    console.error('[localDb] KRİTİK: veritabanı diske yazılamadı — girilen veriler kayıt altına alınmıyor:', message)
    setDbWriteFailure({ message, timestamp: Date.now() })
    return
  }
  if (result?.backupFailed) {
    // Main write succeeded — the real data is safe on disk. Only the rolling
    // .bak copy failed, which is low severity: log it, don't alarm the operator.
    console.warn('[localDb] Yedek (.bak) dosyası yazılamadı — ana veritabanı yazımı başarılı, veri güvende')
  }
  setDbWriteFailure(null)
}

// ── table_defs (LOCAL ONLY) ───────────────────────────────────────
export function getAllTableDefs() {
  requireDb()
  const res = db.exec('SELECT id, name FROM table_defs ORDER BY id')
  if (!res.length) return []
  return res[0].values.map(([id, name]) => ({ id, name }))
}

export async function insertTableDef(name) {
  requireDb()
  const id = newLocalId()
  db.run('INSERT INTO table_defs (id, name) VALUES (?, ?)', [id, name])
  await persistDb()
  return { id, name }
}

// ── table_labels (LOCAL ONLY) ─────────────────────────────────────
// Masaya verilen geçici ad. { [tableId]: label } döner ki çağıran taraf
// masa başına arama yapmasın — masalar sayfası her saniye yeniden
// render oluyor (canlı saat), oradaki her kart için ayrı sorgu atmak
// gereksiz maliyet olurdu.
export function getAllTableLabels() {
  requireDb()
  const res = db.exec('SELECT table_id, label FROM table_labels')
  if (!res.length) return {}
  return Object.fromEntries(res[0].values.map(([id, label]) => [String(id), label]))
}

// Boş/whitespace bir ad etiketi siler — kullanıcı alanı temizleyerek
// masayı numarasına döndürebilsin.
export async function setTableLabel(tableId, label) {
  requireDb()
  const clean = String(label ?? '').trim().slice(0, 24)
  if (!clean) return clearTableLabel(tableId)
  db.run(
    `INSERT INTO table_labels (table_id, label, created_at) VALUES (?, ?, ?)
     ON CONFLICT(table_id) DO UPDATE SET label = excluded.label`,
    [Number(tableId), clean, new Date().toISOString()]
  )
  await persistDb()
}

export async function clearTableLabel(tableId) {
  requireDb()
  db.run('DELETE FROM table_labels WHERE table_id = ?', [Number(tableId)])
  await persistDb()
}

export async function updateTableDef(id, name) {
  requireDb()
  db.run('UPDATE table_defs SET name = ? WHERE id = ?', [name, id])
  await persistDb()
}

export async function deleteTableDef(id) {
  requireDb()
  db.run('DELETE FROM table_defs WHERE id = ?', [id])
  await persistDb()
}

// ── categories (LOCAL + SUPABASE) ────────────────────────────────
export function getAllCategories() {
  requireDb()
  const res = db.exec('SELECT id, name, color, icon, is_synced, remote_id, image_url FROM categories ORDER BY id')
  if (!res.length) return []
  return res[0].values.map(([id, name, color, icon, is_synced, remote_id, image_url]) => ({
    id, name, color, icon, is_synced: !!is_synced, remote_id, imageUrl: image_url ?? null,
  }))
}

export async function insertCategory({ name, color, icon = 'tag', imageUrl = null }) {
  requireDb()
  const id = newLocalId()
  db.run(
    'INSERT INTO categories (id, name, color, icon, image_url, is_synced) VALUES (?, ?, ?, ?, ?, 0)',
    [id, name, color, icon, imageUrl]
  )
  await persistDb()
  return { id, name, color, icon, imageUrl, is_synced: false }
}

export async function updateCategory(id, fields) {
  requireDb()
  const { name, color, icon, imageUrl = null } = fields
  db.run(
    'UPDATE categories SET name = ?, color = ?, icon = ?, image_url = ?, is_synced = 0 WHERE id = ?',
    [name, color, icon, imageUrl, id]
  )
  await persistDb()
}

export function getCategoryRemoteId(localId) {
  requireDb()
  const res = db.exec('SELECT remote_id FROM categories WHERE id = ?', [localId])
  return res[0]?.values[0]?.[0] ?? null
}

export async function deleteCategory(id) {
  requireDb()
  const remoteRes = db.exec('SELECT remote_id FROM categories WHERE id = ?', [id])
  const remoteId = remoteRes[0]?.values[0]?.[0]
  db.run('DELETE FROM categories WHERE id = ?', [id])
  if (remoteId) {
    db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('category', ?)", [remoteId])
  }
  await persistDb()
}

// ── products (LOCAL + SUPABASE) ───────────────────────────────────
export function getAllProducts() {
  requireDb()
  const res = db.exec(
    'SELECT id, name, price, stock, category_id, image_url, recipe, points_value, is_synced, remote_id FROM products ORDER BY id'
  )
  if (!res.length) return []
  return res[0].values.map(([id, name, price, stock, category_id, image_url, recipe, points_value, is_synced, remote_id]) => ({
    id, name, price, stock, categoryId: category_id, imageUrl: image_url ?? null,
    recipe: recipe ?? null, pointsValue: points_value ?? 0, is_synced: !!is_synced, remote_id,
  }))
}

export async function upsertProduct({ id, name, price, stock, categoryId, imageUrl = null, recipe = null, pointsValue = 0 }) {
  requireDb()
  const existing = db.exec('SELECT id FROM products WHERE id = ?', [id])
  if (existing.length && existing[0].values.length) {
    db.run(
      'UPDATE products SET name = ?, price = ?, stock = ?, category_id = ?, image_url = ?, recipe = ?, points_value = ?, is_synced = 0 WHERE id = ?',
      [name, price, stock, categoryId, imageUrl, recipe, pointsValue, id]
    )
  } else {
    db.run(
      'INSERT INTO products (id, name, price, stock, category_id, image_url, recipe, points_value, is_synced) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
      [id, name, price, stock, categoryId, imageUrl, recipe, pointsValue]
    )
  }
  await persistDb()
}

export async function deleteProduct(id) {
  requireDb()
  const res = db.exec('SELECT image_url, remote_id FROM products WHERE id = ?', [id])
  const imageUrl = res[0]?.values[0]?.[0]
  const remoteId = res[0]?.values[0]?.[1]
  db.run('DELETE FROM products WHERE id = ?', [id])
  if (remoteId) {
    db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('product', ?)", [remoteId])
  }
  await persistDb()
  return imageUrl
}

export async function clearAllDataExceptTables() {
  requireDb()
  // Children before parents; sql.js doesn't cascade, so clear everything
  // explicitly or orphan rows (variants, recipes, payments…) linger and
  // resurface as ghost data after the next pull.
  const tables = [
    'payment_items', 'payments',
    'order_item_modifiers', 'order_items', 'orders',
    'product_modifier_excludes', 'modifiers',
    'product_variant_ingredients', 'product_ingredients', 'product_variants',
    'products', 'categories', 'ingredients',
    'pending_deletes',
  ]
  for (const t of tables) db.run(`DELETE FROM ${t}`)
  db.run("DELETE FROM meta WHERE key = 'dedupe-v1'")
  await persistDb()
}

// ── ingredients (LOCAL + SUPABASE) ───────────────────────────────
export function getAllIngredients() {
  requireDb()
  const res = db.exec(
    'SELECT id, name, unit, stock_amount, min_stock_alert, created_at, is_synced, remote_id, container_name, container_size, image_url FROM ingredients ORDER BY name'
  )
  if (!res.length) return []
  return res[0].values.map(([id, name, unit, stock_amount, min_stock_alert, created_at, is_synced, remote_id, container_name, container_size, image_url]) => ({
    id, name, unit, stockAmount: stock_amount, minStockAlert: min_stock_alert,
    createdAt: created_at, is_synced: !!is_synced, remote_id,
    containerName: container_name || null, containerSize: container_size || 0, imageUrl: image_url || null,
  }))
}

export async function upsertIngredient({ id, name, unit, stockAmount, minStockAlert, containerName, containerSize, imageUrl }) {
  requireDb()
  const now = new Date().toISOString()
  const cn = containerName || null
  const cs = containerSize || 0
  const img = imageUrl || null
  const existing = db.exec('SELECT id FROM ingredients WHERE id = ?', [id])
  if (existing.length && existing[0].values.length) {
    db.run(
      'UPDATE ingredients SET name=?, unit=?, stock_amount=?, min_stock_alert=?, container_name=?, container_size=?, image_url=?, is_synced=0 WHERE id=?',
      [name, unit, stockAmount, minStockAlert, cn, cs, img, id]
    )
  } else {
    db.run(
      'INSERT INTO ingredients (id, name, unit, stock_amount, min_stock_alert, container_name, container_size, image_url, created_at, is_synced) VALUES (?,?,?,?,?,?,?,?,?,0)',
      [id, name, unit, stockAmount, minStockAlert, cn, cs, img, now]
    )
  }
  await persistDb()
}

export async function deleteIngredient(id) {
  requireDb()
  const res = db.exec('SELECT remote_id FROM ingredients WHERE id = ?', [id])
  const remoteId = res[0]?.values[0]?.[0]
  db.run('DELETE FROM ingredients WHERE id = ?', [id])
  if (remoteId) {
    db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('ingredient', ?)", [remoteId])
  }
  await persistDb()
}

// ── product_variants + recipes (LOCAL + SUPABASE) ─────────────────
export function getVariantsForProduct(productId) {
  requireDb()
  const vRes = db.exec(
    'SELECT id, product_id, name, price FROM product_variants WHERE product_id = ? ORDER BY id',
    [productId]
  )
  if (!vRes.length) return []
  const variants = vRes[0].values.map(([id, product_id, name, price]) => ({
    id, productId: product_id, name, price, ingredients: [],
  }))
  for (const v of variants) {
    const rRes = db.exec(
      `SELECT pvi.id, pvi.ingredient_id, i.name, i.unit, pvi.amount_used
       FROM product_variant_ingredients pvi
       JOIN ingredients i ON i.id = pvi.ingredient_id
       WHERE pvi.variant_id = ?`,
      [v.id]
    )
    if (rRes.length && rRes[0].values.length) {
      v.ingredients = rRes[0].values.map(([id, ingredientId, ingName, unit, amountUsed]) => ({
        id, ingredientId, name: ingName, unit, amountUsed,
      }))
    }
  }
  return variants
}

export function getAllVariantsAll() {
  requireDb()
  const vRes = db.exec('SELECT id, product_id, name, price FROM product_variants ORDER BY product_id, id')
  if (!vRes.length) return {}
  const map = {}
  const variantObjs = vRes[0].values.map(([id, product_id, name, price]) => {
    if (!map[product_id]) map[product_id] = []
    const v = { id, productId: product_id, name, price, ingredients: [] }
    map[product_id].push(v)
    return v
  })
  const rRes = db.exec(
    `SELECT pvi.variant_id, pvi.ingredient_id, i.name, i.unit, pvi.amount_used
     FROM product_variant_ingredients pvi
     JOIN ingredients i ON i.id = pvi.ingredient_id`
  )
  if (rRes.length && rRes[0].values.length) {
    const byVariant = {}
    variantObjs.forEach(v => { byVariant[v.id] = v })
    for (const [variant_id, ingredientId, ingName, unit, amountUsed] of rRes[0].values) {
      if (byVariant[variant_id]) {
        byVariant[variant_id].ingredients.push({ ingredientId, name: ingName, unit, amountUsed })
      }
    }
  }
  return map
}

export async function replaceVariants(productId, variants) {
  requireDb()
  // Snapshot existing variants so kept rows preserve their remote identity
  // and removed rows leave a tombstone for the remote delete on next sync.
  const oldRes = db.exec('SELECT id, remote_id, created_at FROM product_variants WHERE product_id = ?', [productId])
  const oldById = new Map()
  if (oldRes.length) {
    for (const [oid, oRemote, oCreated] of oldRes[0].values) {
      oldById.set(oid, { remoteId: oRemote ?? null, createdAt: oCreated })
    }
  }

  // Delete existing variants (cascades to product_variant_ingredients)
  db.run('DELETE FROM product_variants WHERE product_id = ?', [productId])
  const now = new Date().toISOString()
  const keptIds = new Set()
  for (const v of variants) {
    const isExisting = v.id && !String(v.id).startsWith('new_')
    const vid = isExisting ? v.id : newLocalId()
    const old = isExisting ? oldById.get(vid) : null
    if (isExisting) keptIds.add(vid)
    db.run(
      'INSERT INTO product_variants (id, product_id, name, price, created_at, is_synced, remote_id) VALUES (?,?,?,?,?,0,?)',
      [vid, productId, v.name, parseFloat(v.price) || 0, old?.createdAt || now, old?.remoteId ?? null]
    )
    for (const ing of (v.ingredients ?? [])) {
      if (!ing.ingredientId) continue
      db.run(
        'INSERT INTO product_variant_ingredients (variant_id, ingredient_id, amount_used) VALUES (?,?,?)',
        [vid, ing.ingredientId, parseFloat(ing.amountUsed) || 0]
      )
    }
  }

  for (const [oid, meta] of oldById) {
    if (!keptIds.has(oid) && meta.remoteId) {
      db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('variant', ?)", [meta.remoteId])
    }
  }
  await persistDb()
}

export function consumeIngredients(items) {
  requireDb()
  const lowStock = []
  const warned = new Set()

  const checkLowStock = (ingredient_id) => {
    if (warned.has(ingredient_id)) return
    const sRes = db.exec(
      'SELECT name, stock_amount, min_stock_alert FROM ingredients WHERE id = ?',
      [ingredient_id]
    )
    if (sRes.length && sRes[0].values.length) {
      const [name, stock_amount, min_stock_alert] = sRes[0].values[0]
      if (min_stock_alert > 0 && stock_amount <= min_stock_alert) {
        lowStock.push({ id: ingredient_id, name, stockAmount: stock_amount, minStockAlert: min_stock_alert })
        warned.add(ingredient_id)
      }
    }
  }

  for (const item of items) {
    if (!item.variantId) continue
    const rRes = db.exec(
      'SELECT ingredient_id, amount_used FROM product_variant_ingredients WHERE variant_id = ?',
      [item.variantId]
    )
    if (!rRes.length) continue
    for (const [ingredient_id, amount_used] of rRes[0].values) {
      db.run(
        'UPDATE ingredients SET stock_amount = MAX(0, stock_amount - ?), is_synced = 0 WHERE id = ?',
        [amount_used * (item.qty ?? 1), ingredient_id]
      )
      checkLowStock(ingredient_id)
    }
  }

  // Direct product→ingredient recipe (no variant)
  for (const item of items) {
    if (item.variantId) continue
    if (!item.productId) continue
    const rRes = db.exec(
      'SELECT ingredient_id, amount_used FROM product_ingredients WHERE product_id = ?',
      [item.productId]
    )
    if (!rRes.length) continue
    for (const [ingredient_id, amount_used] of rRes[0].values) {
      db.run(
        'UPDATE ingredients SET stock_amount = MAX(0, stock_amount - ?), is_synced = 0 WHERE id = ?',
        [amount_used * (item.qty ?? 1), ingredient_id]
      )
      checkLowStock(ingredient_id)
    }
  }

  return lowStock
}

// ── product_ingredients (direct recipe, no variant) ───────────────
export function getIngredientsForProduct(productId) {
  requireDb()
  const res = db.exec(
    `SELECT pi.id, pi.ingredient_id, i.name, i.unit, pi.amount_used
     FROM product_ingredients pi
     JOIN ingredients i ON i.id = pi.ingredient_id
     WHERE pi.product_id = ? ORDER BY pi.id`,
    [productId]
  )
  if (!res.length) return []
  return res[0].values.map(([id, ingredient_id, name, unit, amount_used]) => ({
    id, ingredientId: ingredient_id, name, unit, amountUsed: amount_used,
  }))
}

export async function replaceProductIngredients(productId, rows) {
  requireDb()
  db.run('DELETE FROM product_ingredients WHERE product_id = ?', [productId])
  for (const row of rows) {
    if (!row.ingredientId || !row.amountUsed) continue
    db.run(
      'INSERT INTO product_ingredients (product_id, ingredient_id, amount_used) VALUES (?,?,?)',
      [productId, Number(row.ingredientId), parseFloat(row.amountUsed)]
    )
  }
  await persistDb()
}

export function getAllProductIngredientsAll() {
  requireDb()
  const res = db.exec(
    `SELECT pi.product_id, pi.ingredient_id, i.name, i.unit, pi.amount_used
     FROM product_ingredients pi
     JOIN ingredients i ON i.id = pi.ingredient_id
     ORDER BY pi.product_id, pi.id`
  )
  if (!res.length) return {}
  const map = {}
  for (const [product_id, ingredient_id, name, unit, amount_used] of res[0].values) {
    if (!map[product_id]) map[product_id] = []
    map[product_id].push({ ingredientId: ingredient_id, name, unit, amountUsed: amount_used })
  }
  return map
}

// ── modifiers (LOCAL + SUPABASE) ──────────────────────────────────
// A modifier is either category-scoped (applies to every product in the
// category) or product-scoped (applies only to one product). The owner
// defines them in Settings (category) or in the product edit modal.
// product_modifier_excludes lets a single product opt out of an inherited
// category modifier (e.g., this espresso has no "süt seçimi").

export function getAllModifiers() {
  requireDb()
  const res = db.exec(
    `SELECT id, local_id, category_id, product_id, name, price_delta, sort_order, is_active, is_synced, remote_id
     FROM modifiers
     ORDER BY COALESCE(category_id, 0), COALESCE(product_id, 0), sort_order, id`
  )
  if (!res.length) return []
  return res[0].values.map(([id, local_id, category_id, product_id, name, price_delta, sort_order, is_active, is_synced, remote_id]) => ({
    id,
    localId: local_id,
    categoryId: category_id ?? null,
    productId: product_id ?? null,
    name,
    priceDelta: Number(price_delta) || 0,
    sortOrder: sort_order ?? 0,
    isActive: !!is_active,
    is_synced: !!is_synced,
    remote_id: remote_id ?? null,
  }))
}

export function getModifiersForCategory(categoryId) {
  return getAllModifiers().filter(m => m.categoryId === categoryId && m.isActive)
}

// Returns category-inherited modifiers (minus excluded) + product-specific modifiers,
// shaped for the order-add UI. Each entry: { id, name, priceDelta, source: 'category'|'product', sortOrder }
export function getEffectiveModifiersForProduct(productId, categoryId) {
  requireDb()
  const all = getAllModifiers()
  const excluded = new Set()
  const exRes = db.exec('SELECT modifier_id FROM product_modifier_excludes WHERE product_id = ?', [productId])
  if (exRes.length) {
    for (const [mid] of exRes[0].values) excluded.add(mid)
  }
  const result = []
  for (const m of all) {
    if (!m.isActive) continue
    if (m.categoryId != null && m.categoryId === categoryId && !excluded.has(m.id)) {
      result.push({ ...m, source: 'category' })
    } else if (m.productId != null && m.productId === productId) {
      result.push({ ...m, source: 'product' })
    }
  }
  result.sort((a, b) => (a.sortOrder - b.sortOrder) || (a.id - b.id))
  return result
}

export async function upsertModifier({ id, localId, categoryId = null, productId = null, name, priceDelta = 0, sortOrder = 0, isActive = true }) {
  requireDb()
  if ((categoryId == null) === (productId == null)) {
    throw new Error('[localDb.upsertModifier] exactly one of categoryId/productId must be set')
  }
  const lid = localId || crypto.randomUUID()
  if (id) {
    db.run(
      `UPDATE modifiers
       SET category_id = ?, product_id = ?, name = ?, price_delta = ?, sort_order = ?, is_active = ?, is_synced = 0
       WHERE id = ?`,
      [categoryId, productId, name, Number(priceDelta) || 0, sortOrder, isActive ? 1 : 0, id]
    )
    await persistDb()
    return id
  }
  const newId = newLocalId()
  db.run(
    `INSERT INTO modifiers (id, local_id, category_id, product_id, name, price_delta, sort_order, is_active, is_synced)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [newId, lid, categoryId, productId, name, Number(priceDelta) || 0, sortOrder, isActive ? 1 : 0]
  )
  await persistDb()
  return newId
}

export async function deleteModifier(id) {
  requireDb()
  const res = db.exec('SELECT remote_id FROM modifiers WHERE id = ?', [id])
  const remoteId = res[0]?.values[0]?.[0]
  db.run('DELETE FROM modifiers WHERE id = ?', [id])
  if (remoteId) {
    db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('modifier', ?)", [remoteId])
  }
  await persistDb()
}

export function getProductModifierExcludes(productId) {
  requireDb()
  const res = db.exec('SELECT modifier_id FROM product_modifier_excludes WHERE product_id = ?', [productId])
  if (!res.length) return []
  return res[0].values.map(([mid]) => mid)
}

export async function setProductModifierExclude(productId, modifierId, excluded) {
  requireDb()
  if (excluded) {
    db.run(
      'INSERT OR IGNORE INTO product_modifier_excludes (product_id, modifier_id, is_synced) VALUES (?, ?, 0)',
      [productId, modifierId]
    )
  } else {
    db.run(
      'DELETE FROM product_modifier_excludes WHERE product_id = ? AND modifier_id = ?',
      [productId, modifierId]
    )
  }
  await persistDb()
}

// ── order_item_modifiers ──────────────────────────────────────────
// Attached to a saved order_items row. Snapshots name + price_delta so
// historical orders stay correct even if the modifier catalog changes.

export async function insertOrderItemModifiers(orderItemId, modifiers) {
  requireDb()
  if (!modifiers || !modifiers.length) return
  for (const m of modifiers) {
    const qty = Math.max(1, Number(m.quantity) || 1)
    db.run(
      `INSERT INTO order_item_modifiers
         (local_id, order_item_id, modifier_id, name, price_delta, quantity, is_synced)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      [
        crypto.randomUUID(),
        orderItemId,
        m.modifierId ?? m.id ?? null,
        m.name,
        Number(m.priceDelta) || 0,
        qty,
      ]
    )
  }
  await persistDb()
}

export function getOrderItemModifiers(orderItemId) {
  requireDb()
  const res = db.exec(
    `SELECT id, local_id, modifier_id, name, price_delta, quantity, is_synced, remote_id
     FROM order_item_modifiers
     WHERE order_item_id = ?
     ORDER BY id`,
    [orderItemId]
  )
  if (!res.length) return []
  return res[0].values.map(([id, local_id, modifier_id, name, price_delta, quantity, is_synced, remote_id]) => ({
    id,
    localId: local_id,
    modifierId: modifier_id ?? null,
    name,
    priceDelta: Number(price_delta) || 0,
    quantity: Number(quantity) || 1,
    is_synced: !!is_synced,
    remote_id: remote_id ?? null,
  }))
}

export function getModifiersForOrderItems(orderItemIds) {
  requireDb()
  if (!orderItemIds?.length) return {}
  const placeholders = orderItemIds.map(() => '?').join(',')
  const res = db.exec(
    `SELECT order_item_id, id, local_id, modifier_id, name, price_delta, quantity
     FROM order_item_modifiers
     WHERE order_item_id IN (${placeholders})
     ORDER BY id`,
    orderItemIds
  )
  if (!res.length) return {}
  const map = {}
  for (const [orderItemId, id, local_id, modifier_id, name, price_delta, quantity] of res[0].values) {
    if (!map[orderItemId]) map[orderItemId] = []
    map[orderItemId].push({
      id,
      localId: local_id,
      modifierId: modifier_id ?? null,
      name,
      priceDelta: Number(price_delta) || 0,
      quantity: Number(quantity) || 1,
    })
  }
  return map
}

export async function deleteOrderItemModifiers(orderItemId) {
  requireDb()
  db.run('DELETE FROM order_item_modifiers WHERE order_item_id = ?', [orderItemId])
  await persistDb()
}

// ── orders / order_items ──────────────────────────────────────────

export async function saveCompletedOrder(txData) {
  requireDb()
  const orderId   = newLocalId()
  const localId   = crypto.randomUUID()
  const now       = new Date().toISOString()
  const closedAt  = txData.closedAt ?? now

  // Per-method buckets for the payment breakdown report. The modal's payment
  // rows carry the real method mix (Tutar Gir can mix nakit/kart/iban even
  // though the order's payment_method collapses to 'split').
  const payRows = txData.paymentRows ?? []
  const sumMethod = (m) =>
    Math.round(payRows.filter(r => r.payment_method === m)
      .reduce((s, r) => s + Number(r.amount || 0), 0) * 100) / 100
  let cashAmt = sumMethod('cash')
  let cardAmt = sumMethod('card')
  let ibanAmt = sumMethod('iban')
  let veresiyeAmt = sumMethod('veresiye')
  if (!payRows.length) {
    cashAmt     = txData.paymentMethod === 'cash'     ? txData.total : 0
    cardAmt     = txData.paymentMethod === 'card'     ? txData.total : 0
    ibanAmt     = txData.paymentMethod === 'iban'     ? txData.total : 0
    veresiyeAmt = txData.paymentMethod === 'veresiye' ? txData.total : 0
  }

  // If this was a QR order already in Supabase, mark as pre-synced to avoid duplicate
  const isSynced = txData.supabaseOrderId ? 1 : 0
  const remoteId = txData.supabaseOrderId ?? null

  db.run(
    `INSERT INTO orders
       (id, local_id, table_id, table_name, status, payment_method,
        subtotal, tax, discount, total, cash_amount, card_amount, iban_amount, veresiye_amount, is_synced, remote_id, created_at, closed_at, waiter_name)
     VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      orderId,
      localId,
      txData.tableId,
      txData.tableName ?? '',
      txData.paymentMethod,
      txData.subtotal ?? txData.total,
      txData.tax ?? 0,
      txData.discount ?? 0,
      txData.total,
      cashAmt > 0 ? cashAmt : null,
      cardAmt > 0 ? cardAmt : null,
      ibanAmt > 0 ? ibanAmt : null,
      veresiyeAmt > 0 ? veresiyeAmt : null,
      isSynced,
      remoteId,
      now,
      closedAt,
      txData.waiterName ?? null,
    ]
  )

  for (const item of (txData.items ?? [])) {
    const itemId = newLocalId()
    db.run(
      `INSERT INTO order_items
         (id, local_id, order_id, product_id, variant_id, name, quantity, unit_price, is_synced)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        itemId,
        crypto.randomUUID(),
        orderId,
        item.productId ?? item.id ?? null,
        item.variantId ?? null,
        item.name,
        item.qty,
        item.unitPrice,
      ]
    )
    if (item.modifiers && item.modifiers.length) {
      for (const m of item.modifiers) {
        db.run(
          `INSERT INTO order_item_modifiers
             (local_id, order_item_id, modifier_id, name, price_delta, quantity, is_synced)
           VALUES (?, ?, ?, ?, ?, ?, 0)`,
          [
            crypto.randomUUID(),
            itemId,
            m.modifierId ?? m.id ?? null,
            m.name,
            Number(m.priceDelta) || 0,
            Math.max(1, Number(m.quantity) || 1),
          ]
        )
      }
    }
  }

  // Odeme satirlari. Hizli yol (masa ilk senkrondan once tek seferde
  // odendiginde) eskiden HIC payments satiri yazmiyordu. Ciro, siparisin
  // veresiye payini payments'tan dusuyor (VERESIYE_PER_ORDER); satir
  // olmayinca veresiye kasaya girmis para gibi ciroya giriyor ve borclunun
  // adi kayboldugu icin veresiye defterinde hic gorunmuyordu (3 Ekim'de
  // cevrimdisi gunde 4 siparis, ₺4.490 borc). Ayni satirlari yavas yolun
  // addPayments'i de yaziyor; nakit/kart/IBAN dagilimi hala yukaridaki
  // siparis kolonlarindan okunuyor, ona dokunulmuyor.
  // Modal satir gondermediyse (eski cagri bicimi) tek yontemli odeme
  // tutarin tamami olarak yazilir; 'split' satirsiz gelemez, uydurulmaz.
  const odemeler = payRows.length
    ? payRows
    : (['cash', 'card', 'iban', 'veresiye', 'points'].includes(txData.paymentMethod)
        ? [{ amount: txData.total, payment_method: txData.paymentMethod, payer_label: null }]
        : [])
  for (const r of odemeler) {
    const amount = Math.round(Number(r.amount || 0) * 100) / 100
    if (!(amount > 0) || !r.payment_method) continue
    db.run(
      `INSERT INTO payments
         (id, local_id, order_id, amount, payment_method, payer_label, processed_by, device, is_synced, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'desktop', 0, ?)`,
      [newLocalId(), crypto.randomUUID(), orderId, amount, r.payment_method,
       r.payer_label || null, txData.processedBy || null, closedAt]
    )
  }

  const lowStockWarnings = consumeIngredients(txData.items ?? [])
  await persistDb()
  return { lowStockWarnings }
}

export function getDailyRevenue() {
  requireDb()
  // Veresiye satış anında sayılmaz, tahsil edildiği gün sayılır — bkz.
  // _revenueRows. Bugünün cirosu da aynı kurala uymalı, yoksa masalar
  // sayfasındaki tutar raporlarla çelişir.
  const res = db.exec(
    `SELECT
       COALESCE((SELECT SUM(COALESCE(o.total,0) - COALESCE(v.tutar,0))
                 FROM orders o
                 LEFT JOIN (${VERESIYE_PER_ORDER}) v ON v.order_id = o.id
                 WHERE o.status='completed'
                   AND date(o.closed_at, 'localtime') = date('now','localtime')), 0)
     + COALESCE((SELECT SUM(p.amount) FROM payments p
                 WHERE p.payment_method='veresiye' AND p.settled_at IS NOT NULL
                   AND date(p.settled_at, 'localtime') = date('now','localtime')), 0)`
  )
  return res[0]?.values[0][0] ?? 0
}

// ── Pull helpers (used by sync.js to write Supabase data into localDb) ───────

// A row deleted locally mid-pull must not be re-inserted from the remote
// snapshot — its tombstone in pending_deletes will delete it remotely on the
// next push. Checked inside every ...FromRemote insert branch because the
// snapshot taken at pull start can race with deletes made while pulling.
function hasPendingDelete(entityType, remoteId) {
  const res = db.exec(
    'SELECT 1 FROM pending_deletes WHERE entity_type = ? AND remote_id = ? LIMIT 1',
    [entityType, Number(remoteId)]
  )
  return res.length > 0 && res[0].values.length > 0
}

export async function upsertCategoryFromRemote({ remoteId, name, color, icon, imageUrl }) {
  requireDb()
  const existing = db.exec('SELECT id, is_synced FROM categories WHERE remote_id = ?', [String(remoteId)])
  if (existing.length && existing[0].values.length) {
    const [localId, isSynced] = existing[0].values[0]
    if (!isSynced) return // local pending edit wins until it has been pushed
    db.run(
      'UPDATE categories SET name=?, color=?, icon=?, image_url=?, is_synced=1 WHERE id=?',
      [name, color, icon ?? 'tag', imageUrl ?? null, localId]
    )
  } else {
    if (hasPendingDelete('category', remoteId)) return
    const localId = newLocalId()
    db.run(
      'INSERT OR IGNORE INTO categories (id, name, color, icon, image_url, is_synced, remote_id) VALUES (?,?,?,?,?,1,?)',
      [localId, name, color, icon ?? 'tag', imageUrl ?? null, String(remoteId)]
    )
  }
}

export async function upsertIngredientFromRemote({ remoteId, name, unit, stockAmount, minStockAlert }) {
  requireDb()
  const existing = db.exec('SELECT id, is_synced FROM ingredients WHERE remote_id = ?', [String(remoteId)])
  if (existing.length && existing[0].values.length) {
    // Update fields — preserve local image and container data
    const [localId, isSynced] = existing[0].values[0]
    if (!isSynced) return // local pending edit/stock change wins until pushed
    db.run(
      'UPDATE ingredients SET name=?, unit=?, stock_amount=?, min_stock_alert=?, is_synced=1 WHERE id=?',
      [name, unit, stockAmount, minStockAlert, localId]
    )
  } else {
    if (hasPendingDelete('ingredient', remoteId)) return
    const localId = newLocalId()
    const now = new Date().toISOString()
    db.run(
      'INSERT OR IGNORE INTO ingredients (id, name, unit, stock_amount, min_stock_alert, created_at, is_synced, remote_id) VALUES (?,?,?,?,?,?,1,?)',
      [localId, name, unit, stockAmount, minStockAlert, now, String(remoteId)]
    )
  }
}

// Insert/update a modifier coming from Supabase. Resolves remote
// category/product ids back to local ids; if the parent isn't pulled
// yet we skip — the next sync pass will pick it up.
export async function upsertModifierFromRemote({ remoteId, remoteCategoryId, remoteProductId, name, priceDelta, sortOrder, isActive }) {
  requireDb()
  let localCatId = null
  let localProdId = null
  if (remoteCategoryId != null) {
    const r = db.exec('SELECT id FROM categories WHERE remote_id = ?', [String(remoteCategoryId)])
    localCatId = r.length && r[0].values.length ? r[0].values[0][0] : null
    if (localCatId == null) return false
  }
  if (remoteProductId != null) {
    const r = db.exec('SELECT id FROM products WHERE remote_id = ?', [String(remoteProductId)])
    localProdId = r.length && r[0].values.length ? r[0].values[0][0] : null
    if (localProdId == null) return false
  }

  const existing = db.exec('SELECT id, is_synced FROM modifiers WHERE remote_id = ?', [String(remoteId)])
  if (existing.length && existing[0].values.length) {
    const [localId, isSynced] = existing[0].values[0]
    if (!isSynced) return true // local pending edit wins until it has been pushed
    db.run(
      `UPDATE modifiers
       SET category_id = ?, product_id = ?, name = ?, price_delta = ?, sort_order = ?, is_active = ?, is_synced = 1
       WHERE id = ?`,
      [localCatId, localProdId, name, Number(priceDelta) || 0, sortOrder ?? 0, isActive ? 1 : 0, localId]
    )
  } else {
    if (hasPendingDelete('modifier', remoteId)) return true
    const localId = newLocalId()
    db.run(
      `INSERT OR IGNORE INTO modifiers
         (id, local_id, category_id, product_id, name, price_delta, sort_order, is_active, is_synced, remote_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [localId, crypto.randomUUID(), localCatId, localProdId,
       name, Number(priceDelta) || 0, sortOrder ?? 0, isActive ? 1 : 0, String(remoteId)]
    )
  }
  return true
}

// Insert/update a product variant coming from Supabase. Resolves the remote
// product id back to the local product; skips if the parent isn't pulled yet
// (next pass picks it up) or if the product has a pending local variant set
// (replaceVariants marks the whole set unsynced — local state is authoritative
// until pushed).
export async function upsertVariantFromRemote({ remoteId, remoteProductId, localId, name, price }) {
  requireDb()
  const pRes = db.exec('SELECT id FROM products WHERE remote_id = ?', [String(remoteProductId)])
  const localProdId = pRes.length && pRes[0].values.length ? pRes[0].values[0][0] : null
  if (localProdId == null) return false

  const dirty = db.exec('SELECT 1 FROM product_variants WHERE product_id = ? AND is_synced = 0 LIMIT 1', [localProdId])
  if (dirty.length && dirty[0].values.length) return true

  const existing = db.exec('SELECT id FROM product_variants WHERE remote_id = ?', [String(remoteId)])
  if (existing.length && existing[0].values.length) {
    db.run(
      'UPDATE product_variants SET product_id = ?, name = ?, price = ?, is_synced = 1 WHERE id = ?',
      [localProdId, name, Number(price) || 0, existing[0].values[0][0]]
    )
    return true
  }
  if (hasPendingDelete('variant', remoteId)) return true

  // Adopt a row this device pushed earlier: the remote local_id is the
  // integer id we sent at push time.
  const adoptId = Number(localId)
  if (localId != null && Number.isFinite(adoptId)) {
    const own = db.exec('SELECT id FROM product_variants WHERE id = ? AND product_id = ?', [adoptId, localProdId])
    if (own.length && own[0].values.length) {
      db.run(
        'UPDATE product_variants SET name = ?, price = ?, is_synced = 1, remote_id = ? WHERE id = ?',
        [name, Number(price) || 0, String(remoteId), adoptId]
      )
      return true
    }
  }

  const newId = newLocalId()
  db.run(
    'INSERT OR IGNORE INTO product_variants (id, product_id, name, price, created_at, is_synced, remote_id) VALUES (?,?,?,?,?,1,?)',
    [newId, localProdId, name, Number(price) || 0, new Date().toISOString(), String(remoteId)]
  )
  return true
}

export async function upsertProductModifierExcludeFromRemote({ remoteProductId, remoteModifierId }) {
  requireDb()
  const pr = db.exec('SELECT id FROM products WHERE remote_id = ?', [String(remoteProductId)])
  const mr = db.exec('SELECT id FROM modifiers WHERE remote_id = ?', [String(remoteModifierId)])
  const localProd = pr.length && pr[0].values.length ? pr[0].values[0][0] : null
  const localMod  = mr.length && mr[0].values.length ? mr[0].values[0][0] : null
  if (localProd == null || localMod == null) return false
  db.run(
    'INSERT OR IGNORE INTO product_modifier_excludes (product_id, modifier_id, is_synced) VALUES (?, ?, 1)',
    [localProd, localMod]
  )
  // Mark existing rows synced (in case they were inserted offline first)
  db.run('UPDATE product_modifier_excludes SET is_synced = 1 WHERE product_id = ? AND modifier_id = ?',
    [localProd, localMod])
  return true
}

export async function upsertProductFromRemote({ remoteId, name, price, stock, remoteCatId, imageUrl, pointsValue = 0 }) {
  requireDb()
  // Resolve local category id from its remote_id
  const catRes = db.exec('SELECT id FROM categories WHERE remote_id = ?', [String(remoteCatId)])
  const localCatId = catRes.length && catRes[0].values.length ? catRes[0].values[0][0] : remoteCatId

  const existing = db.exec('SELECT id, is_synced FROM products WHERE remote_id = ?', [String(remoteId)])
  if (existing.length && existing[0].values.length) {
    const [localId, isSynced] = existing[0].values[0]
    if (!isSynced) return // local pending edit wins until it has been pushed
    db.run(
      'UPDATE products SET name=?, price=?, stock=?, category_id=?, image_url=?, points_value=?, is_synced=1 WHERE id=?',
      [name, price, stock, localCatId, imageUrl ?? null, pointsValue ?? 0, localId]
    )
  } else {
    if (hasPendingDelete('product', remoteId)) return
    const localId = newLocalId()
    db.run(
      'INSERT OR IGNORE INTO products (id, name, price, stock, category_id, image_url, points_value, is_synced, remote_id) VALUES (?,?,?,?,?,?,?,1,?)',
      [localId, name, price, stock, localCatId, imageUrl ?? null, pointsValue ?? 0, String(remoteId)]
    )
  }
}

// ── One-time duplicate cleanup ────────────────────────────────────
// The old push code upserted categories/ingredients by device-local id, so a
// row pulled from Supabase forked into a duplicate on every edit (color
// change, stock consumption). The push is fixed; this merges the duplicates
// that already exist. Losers are remapped onto a deterministic keeper
// (prefer the oldest remote row), tombstoned in pending_deletes so the
// remote copies get deleted on the next push, then removed locally.
// Idempotent — guarded by a meta flag and safe to run twice.
export async function dedupeSyncedEntities() {
  requireDb()
  const doneRes = db.exec("SELECT value FROM meta WHERE key = 'dedupe-v1'")
  if (doneRes.length && doneRes[0].values.length) return null
  const removed = { categories: 0, ingredients: 0 }

  // Keeper preference: has remote_id (oldest remote row wins), else lowest local id
  const pickKeeper = (rows) => [...rows].sort((a, b) => {
    const ar = a.remoteId != null ? Number(a.remoteId) : Infinity
    const br = b.remoteId != null ? Number(b.remoteId) : Infinity
    if (ar !== br) return ar - br
    return a.id - b.id
  })[0]

  const groupBy = (rows, keyFn) => {
    const groups = new Map()
    for (const r of rows) {
      const k = keyFn(r)
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(r)
    }
    return groups
  }

  // ── Categories: group by normalized name ─────────────────────────
  const catRes = db.exec('SELECT id, name, remote_id FROM categories')
  const cats = catRes.length ? catRes[0].values.map(([id, name, remote_id]) => ({ id, name, remoteId: remote_id })) : []
  for (const [, group] of groupBy(cats, c => String(c.name).trim().toLowerCase())) {
    if (group.length < 2) continue
    const keeper = pickKeeper(group)
    for (const loser of group) {
      if (loser.id === keeper.id) continue
      // Remap FKs — flag unsynced so the new category assignment pushes too
      db.run('UPDATE products  SET category_id = ?, is_synced = 0 WHERE category_id = ?', [keeper.id, loser.id])
      db.run('UPDATE modifiers SET category_id = ?, is_synced = 0 WHERE category_id = ?', [keeper.id, loser.id])
      if (loser.remoteId != null) {
        db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('category', ?)", [loser.remoteId])
      }
      db.run('DELETE FROM categories WHERE id = ?', [loser.id])
      removed.categories++
    }
  }

  // ── Ingredients: group by normalized name + unit ─────────────────
  const ingRes = db.exec('SELECT id, name, unit, stock_amount, remote_id FROM ingredients')
  const ings = ingRes.length ? ingRes[0].values.map(([id, name, unit, stock_amount, remote_id]) =>
    ({ id, name, unit, stockAmount: stock_amount, remoteId: remote_id })) : []
  for (const [, group] of groupBy(ings, i => `${String(i.name).trim().toLowerCase()}|${i.unit}`)) {
    if (group.length < 2) continue
    const keeper = pickKeeper(group)
    // Duplicates fork with independently-decremented stock — keep the max
    // (safest against dupes that were zeroed by double consumption)
    const maxStock = Math.max(...group.map(i => Number(i.stockAmount) || 0))
    if (maxStock !== (Number(keeper.stockAmount) || 0)) {
      db.run('UPDATE ingredients SET stock_amount = ?, is_synced = 0 WHERE id = ?', [maxStock, keeper.id])
    }
    for (const loser of group) {
      if (loser.id === keeper.id) continue
      // Recipe remaps — drop loser rows that would collide with an existing keeper row
      db.run(
        `DELETE FROM product_variant_ingredients WHERE ingredient_id = ?
         AND variant_id IN (SELECT variant_id FROM product_variant_ingredients WHERE ingredient_id = ?)`,
        [loser.id, keeper.id]
      )
      db.run('UPDATE product_variant_ingredients SET ingredient_id = ? WHERE ingredient_id = ?', [keeper.id, loser.id])
      db.run(
        `DELETE FROM product_ingredients WHERE ingredient_id = ?
         AND product_id IN (SELECT product_id FROM product_ingredients WHERE ingredient_id = ?)`,
        [loser.id, keeper.id]
      )
      db.run('UPDATE product_ingredients SET ingredient_id = ? WHERE ingredient_id = ?', [keeper.id, loser.id])
      if (loser.remoteId != null) {
        db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('ingredient', ?)", [loser.remoteId])
      }
      db.run('DELETE FROM ingredients WHERE id = ?', [loser.id])
      removed.ingredients++
    }
  }

  db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('dedupe-v1', ?)", [new Date().toISOString()])
  await persistDb()
  return removed
}

// Remove local rows whose remote counterpart no longer exists (deleted on
// another device, or product deactivated). Only fully-synced rows are touched
// (is_synced = 1 with a remote_id) so pending local work is never dropped.
// The caller must skip this when the remote set came back empty — an empty
// list usually means RLS/auth returned nothing, not an intentional full wipe.
export function reconcileRemoteDeletions(entityType, remoteIds) {
  requireDb()
  if (!remoteIds || remoteIds.length === 0) return 0
  const tableMap = {
    category: 'categories', product: 'products', ingredient: 'ingredients',
    variant: 'product_variants', modifier: 'modifiers',
  }
  const table = tableMap[entityType]
  if (!table) return 0
  const idSet = new Set(remoteIds.map(String))
  const res = db.exec(`SELECT id, remote_id FROM ${table} WHERE remote_id IS NOT NULL AND is_synced = 1`)
  let removed = 0
  if (res.length) {
    for (const [localId, remoteId] of res[0].values) {
      if (!idSet.has(String(remoteId))) {
        db.run(`DELETE FROM ${table} WHERE id = ?`, [localId])
        removed++
      }
    }
  }
  // sql.js doesn't enforce FK cascades — sweep recipe/variant orphans
  if (removed > 0 && (entityType === 'product' || entityType === 'variant')) {
    db.run('DELETE FROM product_variants WHERE product_id NOT IN (SELECT id FROM products)')
    db.run('DELETE FROM product_ingredients WHERE product_id NOT IN (SELECT id FROM products)')
    db.run('DELETE FROM product_variant_ingredients WHERE variant_id NOT IN (SELECT id FROM product_variants)')
  }
  return removed
}

// ── Sync helpers (used by sync.js) ────────────────────────────────
export function getUnsyncedCategories() {
  const res = db.exec('SELECT id, name, color, icon, image_url, remote_id FROM categories WHERE is_synced = 0')
  return res.length ? res[0].values : []
}

export function getUnsyncedProducts() {
  const res = db.exec(
    'SELECT id, name, price, stock, category_id, image_url, recipe, points_value, remote_id FROM products WHERE is_synced = 0'
  )
  return res.length ? res[0].values : []
}

// If the local row was deleted while its push was in flight, marking it
// synced is a no-op — but the freshly-created/updated remote copy would then
// resurrect on the next pull. Tombstone it so the next push deletes it.
function tombstoneIfRowGone(entityType, remoteId) {
  if (db.getRowsModified() === 0) {
    db.run('INSERT INTO pending_deletes (entity_type, remote_id) VALUES (?, ?)', [entityType, remoteId])
  }
}

export async function markCategorySynced(id, remoteId) {
  db.run('UPDATE categories SET is_synced = 1, remote_id = ? WHERE id = ?', [remoteId, id])
  tombstoneIfRowGone('category', remoteId)
  await persistDb()
}

export async function markProductSynced(id, remoteId) {
  db.run('UPDATE products SET is_synced = 1, remote_id = ? WHERE id = ?', [remoteId, id])
  tombstoneIfRowGone('product', remoteId)
  await persistDb()
}

export async function markIngredientSynced(id, remoteId) {
  db.run('UPDATE ingredients SET is_synced = 1, remote_id = ? WHERE id = ?', [remoteId, id])
  tombstoneIfRowGone('ingredient', remoteId)
  await persistDb()
}

export function getUnsyncedVariants() {
  requireDb()
  const res = db.exec(
    `SELECT pv.id, pv.remote_id, p.remote_id as product_remote_id, pv.name, pv.price
     FROM product_variants pv
     JOIN products p ON p.id = pv.product_id
     WHERE pv.is_synced = 0 AND p.remote_id IS NOT NULL`
  )
  return res.length ? res[0].values : []
}

export async function markVariantSynced(id, remoteId) {
  db.run('UPDATE product_variants SET is_synced = 1, remote_id = ? WHERE id = ?', [remoteId, id])
  tombstoneIfRowGone('variant', remoteId)
  await persistDb()
}

export function getUnsyncedOrders() {
  const res = db.exec(
    `SELECT id, local_id, table_id, status, payment_method, total, created_at, closed_at, waiter_name, discount, remote_id
     FROM orders WHERE is_synced = 0`
  )
  return res.length ? res[0].values : []
}

export function getUnsyncedOrderItems() {
  const res = db.exec(
    `SELECT oi.id, oi.local_id, o.remote_id as order_remote_id,
            oi.quantity, oi.unit_price, p.remote_id as product_remote_id,
            pv.remote_id as variant_remote_id, oi.note, oi.added_at, oi.remote_id
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     LEFT JOIN products p ON p.id = oi.product_id
     LEFT JOIN product_variants pv ON pv.id = oi.variant_id
     WHERE oi.is_synced = 0`
  )
  return res.length ? res[0].values : []
}

// pushed: sunucuya giden satirin anlik goruntusu. Istek yoldayken satir
// degistiyse (or. hizli satista masa o saniyelerde kapatildi: active ->
// completed) is_synced=1 yazmak o degisikligi sessizce yutuyordu — sunucu
// 'active' kaliyor, siparis bir sonraki senkronda masaya geri geliyordu.
// Artik yalnizca gonderilenle ayni kaldiysa "gonderildi" sayiyoruz; remote_id
// her durumda yaziliyor ki bir sonraki tur UPDATE ile gitsin.
export async function markOrderSynced(id, remoteId, pushed = null) {
  if (!pushed) {
    db.run('UPDATE orders SET is_synced = 1, remote_id = ? WHERE id = ?', [remoteId, id])
  } else {
    db.run(
      `UPDATE orders SET remote_id = ?,
              is_synced = CASE WHEN status = ?
                                AND IFNULL(total, 0) = ?
                                AND IFNULL(closed_at, '') = ?
                                AND IFNULL(payment_method, '') = ?
                                AND IFNULL(discount, 0) = ?
                                AND IFNULL(table_id, -1) = ?
                               THEN 1 ELSE is_synced END
       WHERE id = ?`,
      [remoteId, pushed.status, Number(pushed.total) || 0, pushed.closed_at ?? '',
       pushed.payment_method ?? '', Number(pushed.discount) || 0,
       pushed.table_id ?? -1, id]
    )
  }
  await persistDb()
}

// Hizli yol karari icin: bu grup yerelde zaten kalicilastirilmis (ve belki
// sunucuya gonderilmis) bir aktif siparis olarak duruyor mu?
export function hasActiveOrderForGroup(groupLocalId) {
  requireDb()
  if (groupLocalId == null) return false
  const res = db.exec("SELECT 1 FROM orders WHERE local_id = ? AND status = 'active' LIMIT 1", [String(groupLocalId)])
  return !!(res.length && res[0].values.length)
}

export function markOrderItemSynced(id) {
  db.run('UPDATE order_items SET is_synced = 1 WHERE id = ?', [id])
}

export function getPendingDeletes() {
  if (!db) return []
  const res = db.exec('SELECT id, entity_type, remote_id FROM pending_deletes')
  if (!res.length) return []
  return res[0].values.map(([id, entity_type, remote_id]) => ({ id, entity_type, remote_id }))
}

// ── Modifier sync helpers ─────────────────────────────────────────
// A modifier may have either category_id OR product_id; we resolve the
// corresponding remote_id at push time so the row is FK-correct.
export function getUnsyncedModifiers() {
  requireDb()
  const res = db.exec(
    `SELECT m.id, m.local_id, m.category_id, m.product_id, m.name, m.price_delta,
            m.sort_order, m.is_active, m.remote_id,
            c.remote_id as category_remote_id,
            p.remote_id as product_remote_id
     FROM modifiers m
     LEFT JOIN categories c ON c.id = m.category_id
     LEFT JOIN products   p ON p.id = m.product_id
     WHERE m.is_synced = 0`
  )
  return res.length ? res[0].values : []
}

export async function markModifierSynced(id, remoteId) {
  db.run('UPDATE modifiers SET is_synced = 1, remote_id = ? WHERE id = ?', [String(remoteId), id])
  tombstoneIfRowGone('modifier', remoteId)
  await persistDb()
}

export function getUnsyncedProductModifierExcludes() {
  requireDb()
  const res = db.exec(
    `SELECT pme.product_id, pme.modifier_id,
            p.remote_id as product_remote_id,
            m.remote_id as modifier_remote_id
     FROM product_modifier_excludes pme
     LEFT JOIN products  p ON p.id = pme.product_id
     LEFT JOIN modifiers m ON m.id = pme.modifier_id
     WHERE pme.is_synced = 0`
  )
  return res.length ? res[0].values : []
}

export async function markProductModifierExcludeSynced(productId, modifierId) {
  db.run(
    'UPDATE product_modifier_excludes SET is_synced = 1 WHERE product_id = ? AND modifier_id = ?',
    [productId, modifierId]
  )
  await persistDb()
}

export function getUnsyncedOrderItemModifiers() {
  requireDb()
  const res = db.exec(
    `SELECT oim.id, oim.local_id, oi.remote_id as order_item_remote_id,
            m.remote_id as modifier_remote_id,
            oim.name, oim.price_delta, oim.quantity
     FROM order_item_modifiers oim
     JOIN order_items oi  ON oi.id = oim.order_item_id
     LEFT JOIN modifiers m ON m.id = oim.modifier_id
     WHERE oim.is_synced = 0`
  )
  return res.length ? res[0].values : []
}

export async function markOrderItemModifierSynced(id, remoteId) {
  db.run('UPDATE order_item_modifiers SET is_synced = 1, remote_id = ? WHERE id = ?', [String(remoteId), id])
  await persistDb()
}

export async function clearPendingDelete(id) {
  db.run('DELETE FROM pending_deletes WHERE id = ?', [id])
  await persistDb()
}

// ── offline_credentials (LOCAL ONLY — offline login fallback) ─────
// Upserted on every successful online login (see Login.jsx) so the same
// account can authenticate on this device with no internet. Only a
// PBKDF2 salt+hash is stored — never the plaintext password.
export async function saveOfflineCredential({ email, salt, hash, iterations, user }) {
  requireDb()
  const cleanEmail = email.trim().toLowerCase()
  const now = new Date().toISOString()
  db.run(
    `INSERT INTO offline_credentials (email, salt, hash, iterations, user_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET
       salt = excluded.salt, hash = excluded.hash, iterations = excluded.iterations,
       user_json = excluded.user_json, updated_at = excluded.updated_at`,
    [cleanEmail, salt, hash, iterations, JSON.stringify(user), now]
  )
  await persistDb()
}

export function getOfflineCredential(email) {
  if (!db) return null
  const cleanEmail = email.trim().toLowerCase()
  const res = db.exec(
    'SELECT salt, hash, iterations, user_json FROM offline_credentials WHERE email = ?',
    [cleanEmail]
  )
  if (!res.length || !res[0].values.length) return null
  const [salt, hash, iterations, userJson] = res[0].values[0]
  let user = null
  try { user = JSON.parse(userJson) } catch { user = null }
  if (!user) return null
  return { salt, hash, iterations, user }
}

export function checkLogin(email, password) {
  requireDb()
  const res = db.exec(
    'SELECT id, email, role FROM users WHERE email = ? AND password = ? LIMIT 1',
    [email.trim().toLowerCase(), password]
  )
  if (!res.length || !res[0].values.length) return null
  const [id, em, role] = res[0].values[0]
  return { id, email: em, role }
}

export function getUnsyncedCount() {
  if (!db) return 0
  const res = db.exec(`
    SELECT
      (SELECT COUNT(*) FROM categories               WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM products                 WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM ingredients              WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM product_variants         WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM orders                   WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM order_items              WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM payments                 WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM payment_items            WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM modifiers                WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM product_modifier_excludes WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM order_item_modifiers     WHERE is_synced = 0) +
      (SELECT COUNT(*) FROM pending_deletes)
    AS total
  `)
  return res[0]?.values[0][0] ?? 0
}

// Kuyrukta ne bekliyor — kullaniciya "5 kayit bekliyor" demek yetmiyor,
// "3 siparis, 2 silme" demek gerekiyor ki tikanmanin nerede oldugu
// anlasilsin. Yalnizca sifirdan buyuk olanlar doner.
export function getUnsyncedBreakdown() {
  if (!db) return {}
  const sorgular = {
    'kategori':        "SELECT COUNT(*) FROM categories WHERE is_synced = 0",
    'ürün':            "SELECT COUNT(*) FROM products WHERE is_synced = 0",
    'malzeme':         "SELECT COUNT(*) FROM ingredients WHERE is_synced = 0",
    'varyant':         "SELECT COUNT(*) FROM product_variants WHERE is_synced = 0",
    'sipariş':         "SELECT COUNT(*) FROM orders WHERE is_synced = 0",
    'sipariş kalemi':  "SELECT COUNT(*) FROM order_items WHERE is_synced = 0",
    'ödeme':           "SELECT COUNT(*) FROM payments WHERE is_synced = 0",
    'ödeme kalemi':    "SELECT COUNT(*) FROM payment_items WHERE is_synced = 0",
    'ekstra':          "SELECT COUNT(*) FROM modifiers WHERE is_synced = 0",
    'sipariş ekstrası': "SELECT COUNT(*) FROM order_item_modifiers WHERE is_synced = 0",
    'silme':           "SELECT COUNT(*) FROM pending_deletes",
  }
  const out = {}
  for (const [ad, sql] of Object.entries(sorgular)) {
    try {
      const n = db.exec(sql)[0]?.values[0][0] ?? 0
      if (n > 0) out[ad] = n
    } catch { /* tablo yoksa atla */ }
  }
  return out
}

// ── Gün bitirme (iş günü sınırları) ───────────────────────────────
// Kapanış anları raporların gün sınırını belirler; hesaplama mantığı
// src/lib/businessDay.js içinde, burada yalnızca saklama var.

/** Artan sırada tüm kapanış anları (ISO). */
export function getDayClosures() {
  requireDb()
  const res = db.exec('SELECT closed_at FROM day_closures ORDER BY closed_at ASC')
  return res.length ? res[0].values.map(([c]) => c) : []
}

/** En son kapanış anı, yoksa null. */
export function getLastDayClosure() {
  const all = getDayClosures()
  return all.length ? all[all.length - 1] : null
}

export async function insertDayClosure(closedBy = null, closedAt = null) {
  requireDb()
  const iso = closedAt || new Date().toISOString()
  // Mukerrer kapanis korumasi: 10 dakika icinde ikinci "Günü Bitir" yok
  // sayilir. 5 Aralik 2026'da 7 sn arayla iki kapanis yazildi ve aradaki
  // bos dilim "Dun" raporunu bosaltti. Yalnizca bu cihazin elle bastigi
  // kapanis icin (closedAt verilmemis); uzaktan gelenlere dokunulmaz.
  if (!closedAt) {
    const last = getLastDayClosure()
    if (last && Math.abs(new Date(iso).getTime() - new Date(last).getTime()) < 10 * 60_000) {
      console.warn('[DayClosure] son kapanıştan 10 dk geçmedi — ikinci kapanış yazılmadı', last)
      return { localId: null, closedAt: last, duplicate: true }
    }
  }
  const localId = `dc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  db.run(
    'INSERT INTO day_closures (id, local_id, closed_at, closed_by, is_synced) VALUES (?, ?, ?, ?, 0)',
    [newLocalId(), localId, iso, closedBy || null]
  )
  await persistDb()
  return { localId, closedAt: iso }
}

export function getUnsyncedDayClosures() {
  requireDb()
  const res = db.exec(
    'SELECT id, local_id, closed_at, closed_by FROM day_closures WHERE is_synced = 0'
  )
  return res.length ? res[0].values : []
}

export async function markDayClosureSynced(id, remoteId) {
  requireDb()
  db.run('UPDATE day_closures SET is_synced = 1, remote_id = ? WHERE id = ?', [String(remoteId), id])
  await persistDb()
}

/** Supabase'den gelen kapanışı yerelde yoksa ekler (local_id ile tekilleştirir). */
export async function upsertRemoteDayClosure({ localId, closedAt, closedBy, remoteId }) {
  requireDb()
  const exists = db.exec('SELECT 1 FROM day_closures WHERE local_id = ? LIMIT 1', [localId])
  if (exists.length && exists[0].values.length) return false
  db.run(
    'INSERT INTO day_closures (id, local_id, closed_at, closed_by, is_synced, remote_id) VALUES (?, ?, ?, ?, 1, ?)',
    [newLocalId(), localId, closedAt, closedBy || null, remoteId != null ? String(remoteId) : null]
  )
  await persistDb()
  return true
}

// ── Reporting queries ─────────────────────────────────────────────

// Rapor aralıkları artık takvim günü değil İŞ GÜNÜ sınırlarına dayanıyor:
// startIso/endIso tam zaman damgasıdır ve aralık [başlangıç, bitiş) —
// üst sınır hariçtir. closed_at UTC ISO olarak saklandığı için düz metin
// karşılaştırması doğru sıralamayı verir. null = o yönde sınır yok.
function _dateClause(startIso, endIso) {
  const parts = []
  const params = []
  if (startIso) { parts.push('closed_at >= ?'); params.push(startIso) }
  if (endIso)   { parts.push('closed_at < ?');  params.push(endIso) }
  if (!parts.length) return { clause: '', params: [] }
  return { clause: 'AND ' + parts.join(' AND '), params }
}

// Raporlarin en tepesindeki ciro karti. v1.5.0'da veresiye kurali veri
// katmanina tasinirken BURASI ATLANMISTI: grafik ve odeme dagilimi
// duzelmisti ama basliktaki buyuk rakam hala veresiyeyi satis aninda
// sayiyordu. Kullanicinin gordugu ilk sayi oldugu icin "veresiye hala
// ciroya dokunuyor" izlenimi buradan geliyordu.
export function getReportKpis(startIso, endIso) {
  requireDb()
  const w = _revenueWhere(startIso, endIso)

  // Siparis sayisi degismiyor: satis gerceklesti, yalnizca parasinin ne
  // zaman kasaya girdigi farkli.
  const cntRes = db.exec(
    `SELECT COUNT(*) FROM orders o WHERE o.status='completed'${w.sales}`,
    w.salesParams
  )
  const orderCount = cntRes[0]?.values[0][0] ?? 0

  const res = db.exec(
    `SELECT COALESCE(SUM(tutar),0) FROM (
       SELECT COALESCE(o.total,0) - COALESCE(v.tutar,0) AS tutar
       FROM orders o
       LEFT JOIN (${VERESIYE_PER_ORDER}) v ON v.order_id = o.id
       WHERE o.status='completed'${w.sales}
       UNION ALL
       SELECT p.amount FROM payments p WHERE ${w.settled}
     )`,
    w.params
  )
  const revenue = res[0]?.values[0][0] ?? 0

  // Ortalama sepet ciroyla tutarli olsun — ucu ayri sayi gosterip
  // kullaniciyi "bunlar nasil toplanmiyor" sorusuyla bas basa birakmayalim.
  const avgOrder = orderCount > 0 ? revenue / orderCount : 0
  return { revenue, orderCount, avgOrder }
}

export function getTopProduct(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT oi.name, SUM(oi.quantity) as qty
     FROM order_items oi JOIN orders o ON oi.order_id = o.id
     WHERE o.status='completed' ${clause}
     GROUP BY oi.name ORDER BY qty DESC LIMIT 1`,
    params
  )
  if (!res.length || !res[0].values.length) return { name: '—', qty: 0 }
  const [name, qty] = res[0].values[0]
  return { name, qty }
}

// src/lib/businessDay.js'deki businessDayOf ile aynı mantık. Burada ayrı
// duruyor çünkü localDb tarayıcı/Electron dışında da (testlerde) yükleniyor
// ve ek import zinciri istemiyoruz.
function _businessDayOf(iso, closuresAsc = []) {
  const pad = n => String(n).padStart(2, '0')
  const asLocal = (v) => {
    const x = new Date(v)
    return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`
  }
  const closures = [...closuresAsc].sort()
  if (!closures.length || iso < closures[0]) return asLocal(iso)
  let start = closures[0]
  for (const c of closures) {
    if (c <= iso) start = c
    else break
  }
  // businessDay.js labelForClosure ile AYNI kural: kapanis + 6 saat.
  return asLocal(new Date(start).getTime() + 6 * 3_600_000)
}

// ── Veresiye ve ciro ──────────────────────────────────────────────
// Veresiye SATIŞ anında ciroya girmez — para kasaya girmemiştir. Tahsil
// edildiğinde, TAHSİL TARİHİNE göre girer. Bu yüzden her ciro sorgusu iki
// parçanın toplamıdır:
//
//   1. Dönemde kapanan siparişlerin toplamı EKSİ o siparişlerin veresiye payı
//   2. Dönemde TAHSİL EDİLEN veresiye tutarları (closed_at değil, settled_at)
//
// Bir siparişin veresiye payı payments tablosundan geliyor: hem tam veresiye
// hem parçalı (split) siparişi aynı şekilde ele alır ve tahsilat kaydıyla
// birebir aynı tutarı kullanır — orders.veresiye_amount ile payments arasında
// yuvarlama farkı oluşamaz. Müşterinin veritabanında payments satırı olmayan
// veresiye sipariş yok (kontrol edildi), yani bu kaynak eksiksiz.
const VERESIYE_PER_ORDER = `
  SELECT order_id, SUM(amount) AS tutar
  FROM payments WHERE payment_method = 'veresiye' GROUP BY order_id`

// (zaman, tutar) çiftleri döndürür — çağıran taraf ister saate, ister iş
// gününe, ister aya gruplar. İki kaynak da aynı şekle sahip olduğu için
// gruplama mantığı hiç değişmeden çalışıyor.
function _revenueRows(startIso, endIso) {
  const params = []
  const salesWhere = []
  if (startIso) { salesWhere.push('o.closed_at >= ?') }
  if (endIso)   { salesWhere.push('o.closed_at < ?') }
  if (startIso) params.push(startIso)
  if (endIso)   params.push(endIso)

  const settledWhere = ["p.payment_method = 'veresiye'", 'p.settled_at IS NOT NULL']
  if (startIso) { settledWhere.push('p.settled_at >= ?'); params.push(startIso) }
  if (endIso)   { settledWhere.push('p.settled_at < ?');  params.push(endIso) }

  const sql = `
    SELECT o.closed_at AS ts, COALESCE(o.total,0) - COALESCE(v.tutar,0) AS tutar
    FROM orders o
    LEFT JOIN (${VERESIYE_PER_ORDER}) v ON v.order_id = o.id
    WHERE o.status = 'completed'${salesWhere.length ? ' AND ' + salesWhere.join(' AND ') : ''}
    UNION ALL
    SELECT p.settled_at AS ts, p.amount AS tutar
    FROM payments p
    WHERE ${settledWhere.join(' AND ')}`

  const res = db.exec(sql, params)
  return res.length ? res[0].values : []
}

// Dönemde tahsil edilen veresiyenin yöntem bazında dökümü. Tahsilat
// yapıldığında para o yöntemle kasaya girer, o yüzden ödeme dağılımında
// nakit/kart/IBAN kovalarına eklenmesi gerekiyor.
// Ciro sorgulari iki kaynagi birlestiriyor ve ikisi FARKLI tarih kolonuna
// gore filtreleniyor: satislar o.closed_at, veresiye tahsilatlari
// p.settled_at. _dateClause tek bir kolon adi uretti§i icin burada elle
// kuruyoruz. Donen params sirasi SQL'deki sira ile ayni olmak zorunda.
function _revenueWhere(startIso, endIso, salesAlias = 'o', payAlias = 'p') {
  const params = []
  const sales = []
  if (startIso) { sales.push(`${salesAlias}.closed_at >= ?`) }
  if (endIso)   { sales.push(`${salesAlias}.closed_at < ?`) }
  if (startIso) params.push(startIso)
  if (endIso)   params.push(endIso)

  const settled = [`${payAlias}.payment_method = 'veresiye'`, `${payAlias}.settled_at IS NOT NULL`]
  if (startIso) { settled.push(`${payAlias}.settled_at >= ?`); params.push(startIso) }
  if (endIso)   { settled.push(`${payAlias}.settled_at < ?`);  params.push(endIso) }

  // salesParams: yalnizca satis kosulunun parametreleri. params dizisinin
  // basindaki ayni degerler — yalnizca satis tarafini sorgulayanlar (orn.
  // siparis sayisi) elle dilimlemek zorunda kalmasin.
  const salesParams = []
  if (startIso) salesParams.push(startIso)
  if (endIso)   salesParams.push(endIso)

  return {
    sales: sales.length ? ' AND ' + sales.join(' AND ') : '',
    settled: settled.join(' AND '),
    params,
    salesParams,
  }
}

export function getSettledVeresiyeByMethod(startIso, endIso) {
  requireDb()
  const where = ["payment_method = 'veresiye'", 'settled_at IS NOT NULL']
  const params = []
  if (startIso) { where.push('settled_at >= ?'); params.push(startIso) }
  if (endIso)   { where.push('settled_at < ?');  params.push(endIso) }
  const res = db.exec(
    `SELECT COALESCE(NULLIF(settled_method,''),'cash') AS yontem, COALESCE(SUM(amount),0)
     FROM payments WHERE ${where.join(' AND ')} GROUP BY yontem`,
    params
  )
  const out = { cash: 0, card: 0, iban: 0, total: 0 }
  if (res.length) {
    for (const [method, amount] of res[0].values) {
      const key = ['cash', 'card', 'iban'].includes(method) ? method : 'cash'
      out[key] += Number(amount) || 0
      out.total += Number(amount) || 0
    }
  }
  return out
}

export function getRevenueByPeriod(mode, rangeStart, rangeEnd, closures = []) {
  requireDb()
  const pad = n => String(n).padStart(2, '0')

  // Aralıktaki tamamlanmış satışları çek; kovalama JS tarafında yapılıyor
  // çünkü iş günü sınırları SQL'de ifade edilemiyor (kapanış anları veriye
  // değil, ayrı bir tabloya dayanıyor).
  // Satışlar (veresiye düşülmüş) + dönemde tahsil edilen veresiye.
  // Bkz. _revenueRows.
  const rows = _revenueRows(rangeStart, rangeEnd)

  // ── Tek gün: saatlik döküm ──
  if (mode === 'today' || mode === 'yesterday' || mode === 'day') {
    const map = {}
    for (const [iso, total] of rows) {
      const h = new Date(iso).getHours()
      map[h] = (map[h] ?? 0) + Number(total)
    }
    return Array.from({ length: 24 }, (_, h) => ({ label: `${pad(h)}:00`, value: map[h] ?? 0 }))
  }

  // ── Hafta / Ay: iş günü bazında döküm ──
  if (mode === 'week' || mode === 'month') {
    const map = {}
    for (const [iso, total] of rows) {
      const d = _businessDayOf(iso, closures)
      map[d] = (map[d] ?? 0) + Number(total)
    }
    if (mode === 'week') {
      const now = new Date()
      const day = now.getDay()
      const mon = new Date(now); mon.setDate(now.getDate() + (day === 0 ? -6 : 1 - day))
      const labels = ['Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cts', 'Paz']
      return Array.from({ length: 7 }, (_, i) => {
        const d = new Date(mon); d.setDate(mon.getDate() + i)
        const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
        return { label: labels[i], value: map[key] ?? 0 }
      })
    }
    const now = new Date()
    const y = now.getFullYear(), m = now.getMonth()
    const daysInMonth = new Date(y, m + 1, 0).getDate()
    return Array.from({ length: daysInMonth }, (_, i) => {
      const key = `${y}-${pad(m + 1)}-${pad(i + 1)}`
      return { label: String(i + 1), value: map[key] ?? 0 }
    })
  }

  // ── Toplam: aylık döküm ──
  const TR_MONTHS = ['Oca','Şub','Mar','Nis','May','Haz','Tem','Ağu','Eyl','Eki','Kas','Ara']
  const map = {}
  for (const [iso, total] of rows) {
    const d = _businessDayOf(iso, closures)
    const key = d.slice(0, 7)
    map[key] = (map[key] ?? 0) + Number(total)
  }
  const keys = Object.keys(map).sort()
  if (!keys.length) {
    const now = new Date()
    return [{ label: `${TR_MONTHS[now.getMonth()]} ${String(now.getFullYear()).slice(2)}`, value: 0 }]
  }
  return keys.map(k => {
    const [y2, m2] = k.split('-')
    return { label: `${TR_MONTHS[parseInt(m2) - 1]} ${y2.slice(2)}`, value: map[k] }
  })
}
export function getPaymentBreakdown(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT
       COALESCE(SUM(CASE WHEN payment_method='cash'  THEN total
                         WHEN payment_method='split' THEN COALESCE(cash_amount,0)
                         ELSE 0 END), 0) as nakit,
       COALESCE(SUM(CASE WHEN payment_method='card'  THEN total
                         WHEN payment_method='split' THEN COALESCE(card_amount,0)
                         ELSE 0 END), 0) as kart,
       COALESCE(SUM(CASE WHEN payment_method='iban'  THEN total
                         WHEN payment_method='split' THEN COALESCE(iban_amount,0)
                         ELSE 0 END), 0) as iban,
       0 as veresiye
     FROM orders WHERE status='completed' ${clause}`,
    params
  )
  const [nakit, kart, iban] = res[0]?.values[0] ?? [0, 0, 0]

  // Nakit/kart/IBAN kovaları satış anında zaten veresiyeyi içermiyordu
  // (veresiye siparişte total tamamen veresiye, split'te ayrı kolonda).
  // Değişen şey: veresiye artık ayrı bir kova olarak GÖSTERİLMİYOR, çünkü
  // o para kasaya girmemiştir. Tahsil edildiğinde hangi yöntemle alındıysa
  // (settled_method) o kovaya, tahsil tarihiyle ekleniyor.
  const settled = getSettledVeresiyeByMethod(startIso, endIso)

  return [
    { name: 'Nakit', value: nakit + settled.cash },
    { name: 'Kart',  value: kart  + settled.card },
    { name: 'IBAN',  value: iban  + settled.iban },
  ]
}

// ── Veresiye (müşteri borcu) ──────────────────────────────────────
// Veresiye normal bir ödeme satırı olarak yazılır (masa kapanır), ama parası
// henüz alınmamıştır. Borçlunun adı payer_label'da tutulur; settled_at null
// olduğu sürece borç açıktır.

// Rapor için dönem özeti. periodTotal = bu dönemde verilen veresiye,
// openTotal = bu dönemde verilenlerden hâlâ tahsil edilmemiş olanlar.
export function getVeresiyeSummary(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT COALESCE(SUM(p.amount),0),
            COALESCE(SUM(CASE WHEN p.settled_at IS NULL THEN p.amount ELSE 0 END),0)
     FROM payments p JOIN orders o ON o.id = p.order_id
     WHERE o.status='completed' AND p.payment_method='veresiye' ${clause}`,
    params
  )
  const [periodTotal, openTotal] = res[0]?.values[0] ?? [0, 0]
  return { periodTotal, openTotal }
}

// Defter kayıtları. status: open | settled | all. Tarih aralığı vermeden çağrılırsa tüm zamanları kapsar — defterin
// amacı "kim ne kadar borçlu" olduğu, dönemsel rapor değil.
export function getVeresiyeLedger({ status = 'open' } = {}) {
  requireDb()
  const res = db.exec(
    `SELECT p.id, p.local_id, COALESCE(NULLIF(TRIM(p.payer_label),''),'(isimsiz)'),
            p.amount, p.created_at, p.settled_at, p.settled_method,
            o.table_name, o.id
     FROM payments p JOIN orders o ON o.id = p.order_id
     WHERE p.payment_method='veresiye'
           ${status === 'open' ? 'AND p.settled_at IS NULL' : status === 'settled' ? 'AND p.settled_at IS NOT NULL' : ''}
     ORDER BY p.created_at DESC`
  )
  if (!res.length) return []
  return res[0].values.map(([id, localId, name, amount, createdAt, settledAt, settledMethod, tableName, orderId]) => ({
    id, localId, name, amount, createdAt,
    settledAt: settledAt || null,
    settledMethod: settledMethod || null,
    tableName: tableName || '',
    orderId,
  }))
}

// Kişi bazında toplam açık borç — defter ekranının üst özeti.
export function getVeresiyeByPerson() {
  requireDb()
  const res = db.exec(
    `SELECT COALESCE(NULLIF(TRIM(payer_label),''),'(isimsiz)') AS kisi,
            COALESCE(SUM(amount),0), COUNT(*), MAX(created_at)
     FROM payments
     WHERE payment_method='veresiye' AND settled_at IS NULL
     GROUP BY kisi ORDER BY 2 DESC`
  )
  if (!res.length) return []
  return res[0].values.map(([name, total, count, lastAt]) => ({ name, total, count, lastAt }))
}

export async function settleVeresiye(paymentId, method) {
  requireDb()
  if (!['cash', 'card', 'iban'].includes(method)) {
    throw new Error('Geçersiz tahsilat yöntemi: ' + method)
  }
  // settled_at IS NULL şartı: aynı borcun iki kez tahsil edilmesini engeller.
  // Bu artık ciroyu da etkiliyor — ikinci tahsilat, tarihi değiştirip tutarı
  // başka bir güne kaydırırdı. Ayrıca ekranda iki kişi aynı anda
  // "tahsil et" derse ikinci çağrı hiçbir satırı güncellemez.
  // is_synced sıfırlanır ki tahsilat bir sonraki turda Supabase'e de gitsin.
  db.run(
    `UPDATE payments SET settled_at = ?, settled_method = ?, is_synced = 0
     WHERE id = ? AND payment_method = 'veresiye' AND settled_at IS NULL`,
    [new Date().toISOString(), method, paymentId]
  )
  await persistDb()
}

// Birden fazla borcu tek seferde tahsil eder — defter ekraninda bir kisinin
// secili borclari icin. Tek tek settleVeresiye cagirmak yerine tek diske
// yazma yapiyor: persistDb TUM veritabanini yaziyor, 5 borc icin 5 tam
// yazma gereksiz.
export async function settleVeresiyeMany(paymentIds, method) {
  requireDb()
  if (!['cash', 'card', 'iban'].includes(method)) {
    throw new Error('Geçersiz tahsilat yöntemi: ' + method)
  }
  const ids = (paymentIds ?? []).filter(Boolean)
  if (!ids.length) return 0
  const now = new Date().toISOString()
  let n = 0
  for (const id of ids) {
    // settled_at IS NULL: zaten tahsil edilmis bir borcu ikinci kez
    // isaretlemek tarihini degistirip tutari baska bir gune kaydirirdi.
    db.run(
      `UPDATE payments SET settled_at = ?, settled_method = ?, is_synced = 0
       WHERE id = ? AND payment_method = 'veresiye' AND settled_at IS NULL`,
      [now, method, id]
    )
    n++
  }
  await persistDb()
  return n
}

// Yanlislikla girilmis bir veresiye kaydini siler.
//
// Bu duz bir DELETE degil: ciro hesabi veresiye payini payments
// tablosundan cikariyor (bkz. _revenueRows). Kayit oylece silinirse
// cikarma da kalkar ve KASAYA HIC GIRMEMIS bir para ciroya eklenir.
// Bu yuzden siparisin de duzeltilmesi gerekiyor:
//
//   * Siparisin tamami veresiyeydi (baska odeme yok) -> siparis IPTAL
//     edilir. Boyle bir satis hic olmamis sayilir, urunler satilmamis
//     kabul edilir ve Siparisler sayfasinda "Iptal" olarak iz kalir.
//   * Siparis parcaliydi (nakit + veresiye gibi) -> yalnizca veresiye payi
//     dusulur: tutar azaltilir, fark indirime yazilir. Boylece
//     subtotal - indirim = tutar = gercekten alinan para esitligi korunur.
//
// Uzakta da varsa tombstone birakilir; senkron bir sonraki turda Supabase
// tarafindan da siler.
export async function deleteVeresiye(paymentId) {
  requireDb()
  const res = db.exec(
    `SELECT id, order_id, amount, remote_id, settled_at
     FROM payments WHERE id = ? AND payment_method = 'veresiye'`,
    [paymentId]
  )
  if (!res.length || !res[0].values.length) {
    return { ok: false, error: 'Veresiye kaydı bulunamadı' }
  }
  const [pid, orderId, amountRaw, remoteId] = res[0].values[0]
  const amount = Number(amountRaw) || 0

  // Junction satirlari (hangi kalemleri kapatiyordu) ve kaydin kendisi
  db.run('DELETE FROM payment_items WHERE payment_id = ?', [pid])
  db.run('DELETE FROM payments WHERE id = ?', [pid])
  if (remoteId) {
    db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('payment', ?)", [remoteId])
  }

  // Siparisin akibeti
  const kalan = db.exec('SELECT COALESCE(SUM(amount),0) FROM payments WHERE order_id = ?', [orderId])
  const kalanOdeme = Number(kalan[0]?.values[0][0]) || 0

  let outcome
  if (kalanOdeme <= 0.01) {
    // Tamami veresiyeydi -> iptal
    db.run(
      `UPDATE orders SET status = 'cancelled', veresiye_amount = NULL, is_synced = 0
       WHERE id = ?`,
      [orderId]
    )
    outcome = 'cancelled'
  } else {
    // Parcali -> yalnizca veresiye payini dus
    db.run(
      `UPDATE orders
         SET total = ROUND(MAX(0, COALESCE(total,0) - ?), 2),
             discount = ROUND(COALESCE(discount,0) + ?, 2),
             veresiye_amount = NULL,
             is_synced = 0
       WHERE id = ?`,
      [amount, amount, orderId]
    )
    outcome = 'reduced'
  }

  await persistDb()
  return { ok: true, outcome, amount, orderId }
}

// Yanlışlıkla "ödendi" işaretlenen bir borcu geri açar.
export async function unsettleVeresiye(paymentId) {
  requireDb()
  db.run(
    `UPDATE payments SET settled_at = NULL, settled_method = NULL, is_synced = 0
     WHERE id = ? AND payment_method = 'veresiye'`,
    [paymentId]
  )
  await persistDb()
}

// Discount + points + gross/net revenue for the Reports payment breakdown card.
// Points redemptions are stored per-payment (not on the order's amount columns),
// so they're summed separately from the `payments` table.
export function getPaymentMethodDetail(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  // netRevenue de veresiyeyi satış anında saymıyor, tahsil edildiği dönemde
  // sayıyor — bkz. _revenueRows. İndirim satış anına ait kalıyor.
  const res = db.exec(
    `SELECT COALESCE(SUM(discount),0),
            COALESCE(SUM(COALESCE(o.total,0) - COALESCE(v.tutar,0)),0)
     FROM orders o
     LEFT JOIN (${VERESIYE_PER_ORDER}) v ON v.order_id = o.id
     WHERE o.status='completed' ${clause.replace(/closed_at/g, 'o.closed_at')}`,
    params
  )
  const [discount, salesNet] = res[0]?.values[0] ?? [0, 0]
  const netRevenue = Number(salesNet) + getSettledVeresiyeByMethod(startIso, endIso).total

  const pointsRes = db.exec(
    `SELECT COALESCE(SUM(p.amount),0)
     FROM payments p JOIN orders o ON o.id = p.order_id
     WHERE o.status='completed' AND p.payment_method='points' ${clause}`,
    params
  )
  const points = pointsRes[0]?.values[0]?.[0] ?? 0

  return {
    discount,
    points,
    netRevenue,
    grossRevenue: netRevenue + discount,
  }
}

// Masa bazli ciro da ayni kurala uyuyor, yoksa basliktaki toplam ile alt
// dokum birbirini tutmaz. Tahsil edilen veresiye, borcun dogdugu masaya
// yaziliyor — sonucta o masanin satisiydi.
export function getTableRevenue(startIso, endIso) {
  requireDb()
  const w = _revenueWhere(startIso, endIso)
  const res = db.exec(
    `SELECT ad, COALESCE(SUM(tutar),0) as rev FROM (
       SELECT o.table_name AS ad, COALESCE(o.total,0) - COALESCE(v.tutar,0) AS tutar
       FROM orders o
       LEFT JOIN (${VERESIYE_PER_ORDER}) v ON v.order_id = o.id
       WHERE o.status='completed' AND o.table_name != ''${w.sales}
       UNION ALL
       SELECT o.table_name AS ad, p.amount AS tutar
       FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE ${w.settled} AND o.table_name != ''
     ) GROUP BY ad ORDER BY rev DESC LIMIT 5`,
    w.params
  )
  if (!res.length) return []
  return res[0].values.map(([name, value]) => ({ name, value }))
}

export function getTopProducts(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT oi.name, SUM(oi.quantity) as qty, SUM(oi.quantity * oi.unit_price) as rev
     FROM order_items oi JOIN orders o ON oi.order_id = o.id
     WHERE o.status='completed' ${clause}
     GROUP BY oi.name ORDER BY qty DESC LIMIT 5`,
    params
  )
  if (!res.length) return []
  return res[0].values.map(([name, qty, revenue]) => ({ name, qty, revenue }))
}

export function getProductSalesDetail(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  // "Günlük ortalama" böleni iş günü sayısı olmalı. Takvim günü sayarsak gece
  // yarısını aşan bir gün iki gün gibi görünür ve ortalama olduğundan düşük
  // çıkar. Bölme SQL'de yapılamıyor çünkü sınırlar day_closures'ta duruyor.
  const daysRes = db.exec(
    `SELECT closed_at FROM orders WHERE status='completed' ${clause}`,
    params
  )
  const closures = getDayClosures()
  const daySet = new Set((daysRes[0]?.values ?? []).map(([iso]) => _businessDayOf(iso, closures)))
  const days = daySet.size || 1
  const res = db.exec(
    `SELECT oi.name,
            COALESCE(c.name, '—') as cat_name,
            SUM(oi.quantity) as qty,
            SUM(oi.quantity * oi.unit_price) as revenue
     FROM order_items oi
     JOIN orders o ON oi.order_id = o.id
     LEFT JOIN products p ON oi.product_id = p.id
     LEFT JOIN categories c ON p.category_id = c.id
     WHERE o.status='completed' ${clause}
     GROUP BY oi.name ORDER BY revenue DESC`,
    params
  )
  if (!res.length) return []
  return res[0].values.map(([name, category, qty, revenue]) => ({
    name, category, qty, revenue,
    dailyAvg: days > 0 ? revenue / days : 0,
  }))
}

export function getTableProductBreakdown(tableName, startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT oi.name, SUM(oi.quantity) as qty, SUM(oi.quantity * oi.unit_price) as revenue
     FROM order_items oi JOIN orders o ON oi.order_id = o.id
     WHERE o.status='completed' AND o.table_name=? ${clause}
     GROUP BY oi.name ORDER BY revenue DESC`,
    [tableName, ...params]
  )
  if (!res.length) return []
  return res[0].values.map(([name, qty, revenue]) => ({ name, qty, revenue }))
}

export function getProductTableBreakdown(productName, startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT o.table_name, SUM(oi.quantity) as qty, SUM(oi.quantity * oi.unit_price) as revenue
     FROM order_items oi JOIN orders o ON oi.order_id = o.id
     WHERE o.status='completed' AND oi.name=? ${clause}
     GROUP BY o.table_name ORDER BY revenue DESC`,
    [productName, ...params]
  )
  if (!res.length) return []
  return res[0].values.map(([table, qty, revenue]) => ({ table, qty, revenue }))
}

// ── Staff performance queries ─────────────────────────────────────

// Personel cirosu da ayni kurala uyuyor. Siparis sayisi yalnizca gercek
// satislardan geliyor (tahsilat satirlari sayiya eklenmiyor), ciro ise
// satis + o donemde tahsil edilen veresiye.
export function getStaffPerformance(startIso, endIso) {
  requireDb()
  const w = _revenueWhere(startIso, endIso)
  const res = db.exec(
    `SELECT ad, SUM(adet) as order_count, COALESCE(SUM(tutar),0) as revenue FROM (
       SELECT o.waiter_name AS ad, 1 AS adet,
              COALESCE(o.total,0) - COALESCE(v.tutar,0) AS tutar
       FROM orders o
       LEFT JOIN (${VERESIYE_PER_ORDER}) v ON v.order_id = o.id
       WHERE o.status='completed'
         AND o.waiter_name IS NOT NULL AND o.waiter_name != ''${w.sales}
       UNION ALL
       SELECT o.waiter_name AS ad, 0 AS adet, p.amount AS tutar
       FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE ${w.settled}
         AND o.waiter_name IS NOT NULL AND o.waiter_name != ''
     ) GROUP BY ad ORDER BY revenue DESC`,
    w.params
  )
  if (!res.length) return []
  return res[0].values.map(([name, orderCount, revenue]) => ({ name, orderCount, revenue }))
}

export function getStaffItemBreakdown(staffName, startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT oi.name, SUM(oi.quantity) as qty, SUM(oi.quantity * oi.unit_price) as revenue
     FROM order_items oi
     JOIN orders o ON oi.order_id = o.id
     WHERE o.status = 'completed' AND o.waiter_name = ? ${clause}
     GROUP BY oi.name
     ORDER BY revenue DESC`,
    [staffName, ...params]
  )
  if (!res.length) return []
  return res[0].values.map(([name, qty, revenue]) => ({ name, qty, revenue }))
}

export function getStaffHourlySales(staffName, startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT CAST(strftime('%H', closed_at) AS INTEGER) as hour,
            COUNT(*) as orders,
            COALESCE(SUM(total), 0) as revenue
     FROM orders
     WHERE status = 'completed' AND waiter_name = ? ${clause}
     GROUP BY hour
     ORDER BY hour`,
    [staffName, ...params]
  )
  if (!res.length) return []
  return res[0].values.map(([hour, orders, revenue]) => ({ hour, orders, revenue }))
}

// ── Category revenue ──────────────────────────────────────────────

export function getCategoryRevenue(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT COALESCE(c.name, 'Kategorisiz') as category,
            SUM(oi.quantity) as qty,
            SUM(oi.quantity * oi.unit_price) as revenue
     FROM order_items oi
     JOIN orders o ON oi.order_id = o.id
     LEFT JOIN products p ON p.id = oi.product_id
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE o.status = 'completed' ${clause}
     GROUP BY c.name
     ORDER BY revenue DESC`,
    params
  )
  if (!res.length || !res[0].values.length) return []
  const rows = res[0].values.map(([category, qty, revenue]) => ({ category, qty, revenue }))
  const total = rows.reduce((s, r) => s + r.revenue, 0) || 1
  return rows.map(r => ({ ...r, pct: Math.round((r.revenue / total) * 100) }))
}

// ── Ingredient consumption ────────────────────────────────────────

export function getIngredientConsumption(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const consumed = {}

  // Direct product recipe consumption
  const directRes = db.exec(
    `SELECT pi.ingredient_id, SUM(pi.amount_used * oi.quantity)
     FROM order_items oi
     JOIN orders o ON oi.order_id = o.id
     JOIN product_ingredients pi ON pi.product_id = oi.product_id
     WHERE o.status = 'completed' AND oi.variant_id IS NULL ${clause}
     GROUP BY pi.ingredient_id`,
    params
  )
  if (directRes.length) directRes[0].values.forEach(([id, c]) => { consumed[id] = (consumed[id] || 0) + c })

  // Variant recipe consumption
  const variantRes = db.exec(
    `SELECT pvi.ingredient_id, SUM(pvi.amount_used * oi.quantity)
     FROM order_items oi
     JOIN orders o ON oi.order_id = o.id
     JOIN product_variant_ingredients pvi ON pvi.variant_id = oi.variant_id
     WHERE o.status = 'completed' AND oi.variant_id IS NOT NULL ${clause}
     GROUP BY pvi.ingredient_id`,
    params
  )
  if (variantRes.length) variantRes[0].values.forEach(([id, c]) => { consumed[id] = (consumed[id] || 0) + c })

  const ingRes = db.exec('SELECT id, name, unit, stock_amount, min_stock_alert FROM ingredients ORDER BY name')
  if (!ingRes.length) return []
  return ingRes[0].values.map(([id, name, unit, stock_amount, min_stock_alert]) => ({
    id, name, unit,
    currentStock: stock_amount,
    minStockAlert: min_stock_alert,
    consumed: consumed[id] || 0,
  }))
}

// ── Order history ─────────────────────────────────────────────────

export function getOrdersList(startIso, endIso) {
  requireDb()
  const { clause, params } = _dateClause(startIso, endIso)
  const res = db.exec(
    `SELECT o.id, o.closed_at, o.table_name, o.payment_method, o.total, o.waiter_name,
            GROUP_CONCAT(oi.name || ' ×' || oi.quantity, ', ') as items_summary,
            (SELECT COALESCE(SUM(p.amount),0) FROM payments p
              WHERE p.order_id = o.id AND p.payment_method = 'veresiye') as veresiye
     FROM orders o
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.status = 'completed' ${clause}
     GROUP BY o.id
     ORDER BY o.closed_at DESC`,
    params
  )
  if (!res.length || !res[0].values.length) return []
  // veresiye: siparisin veresiye payi — ciro hesaplayan cagiranlar dusmek icin
  // kullanir (bkz. VERESIYE_PER_ORDER, Orders sayfasi KPI'si).
  const orders = res[0].values.map(([id, closedAt, tableName, paymentMethod, total, waiterName, itemsSummary, veresiye]) => ({
    id, closedAt, tableName, paymentMethod, total,
    waiterName: waiterName || null,
    itemsSummary: itemsSummary || '',
    veresiye: Number(veresiye) || 0,
    items: [],
  }))

  const orderIds = orders.map(o => o.id)
  if (orderIds.length === 0) return orders

  const itemsByOrder = {}
  const allItemIds = []
  const placeholders = orderIds.map(() => '?').join(',')
  const itemsRes = db.exec(
    `SELECT id, order_id, name, quantity, unit_price
     FROM order_items
     WHERE order_id IN (${placeholders})
     ORDER BY id`,
    orderIds
  )
  if (itemsRes.length && itemsRes[0].values.length) {
    for (const [iid, oid, name, qty, unitPrice] of itemsRes[0].values) {
      if (!itemsByOrder[oid]) itemsByOrder[oid] = []
      itemsByOrder[oid].push({ id: iid, name, qty, unitPrice, modifiers: [] })
      allItemIds.push(iid)
    }
  }

  const modsMap = getModifiersForOrderItems(allItemIds)
  for (const items of Object.values(itemsByOrder)) {
    for (const it of items) {
      it.modifiers = modsMap[it.id] || []
    }
  }

  for (const o of orders) {
    o.items = itemsByOrder[o.id] || []
  }
  return orders
}

export function getOrderItems(orderId) {
  requireDb()
  const res = db.exec(
    `SELECT id, name, quantity, unit_price FROM order_items WHERE order_id = ? ORDER BY id`,
    [orderId]
  )
  if (!res.length || !res[0].values.length) return []
  const items = res[0].values.map(([id, name, quantity, unitPrice]) => ({
    id, name, quantity, unitPrice, modifiers: [],
  }))
  const modsMap = getModifiersForOrderItems(items.map(i => i.id))
  for (const it of items) {
    it.modifiers = modsMap[it.id] || []
  }
  return items
}

// ── staff CRUD (LOCAL ONLY) ───────────────────────────────────────

// Tek kaynak: src/lib/permissions.js (yeni anahtarlar otomatik yansır)
import { DEFAULT_PERMISSIONS } from './permissions.js'

export function getAllStaff() {
  requireDb()
  const res = db.exec('SELECT id, name, role, is_active, permissions, created_at, contact, email, supabase_uid FROM staff ORDER BY name')
  if (!res.length) return []
  return res[0].values.map(([id, name, role, is_active, permissions, created_at, contact, email, supabase_uid]) => ({
    id,
    name,
    role,
    contact: contact || '',
    email: email || '',
    supabaseUid: supabase_uid || null,
    isActive: !!is_active,
    permissions: (() => { try { return { ...DEFAULT_PERMISSIONS, ...JSON.parse(permissions || '{}') } } catch { return { ...DEFAULT_PERMISSIONS } } })(),
    createdAt: created_at,
  }))
}

// Giriş yapan Supabase kullanıcısını yerel personel kaydıyla eşler
// (önce supabase_uid, yoksa e-posta). Kayıt yoksa null — çağıran
// önbellek/varsayılan izinlere düşer.
export function findStaffForAuth(supabaseUid, email) {
  if (!db) return null
  const all = getAllStaff()
  return all.find(s => s.supabaseUid && supabaseUid && s.supabaseUid === supabaseUid)
      ?? all.find(s => s.email && email && s.email.toLowerCase() === email.toLowerCase())
      ?? null
}

export async function insertStaff({ name, role = 'Garson', contact = '', email = '', supabaseUid = null, permissions = {} }) {
  requireDb()
  const perms = JSON.stringify({ ...DEFAULT_PERMISSIONS, ...permissions })
  const now   = new Date().toISOString()
  db.run(
    'INSERT INTO staff (name, role, contact, is_active, permissions, created_at, email, supabase_uid) VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
    [name.trim(), role.trim(), contact.trim(), perms, now, email.trim(), supabaseUid]
  )
  await persistDb()
  const res = db.exec('SELECT last_insert_rowid()')
  const id  = res[0].values[0][0]
  return { id, name: name.trim(), role: role.trim(), contact: contact.trim(), email: email.trim(), supabaseUid, isActive: true, permissions: { ...DEFAULT_PERMISSIONS, ...permissions }, createdAt: now }
}

export async function updateStaff({ id, name, role, contact = '', isActive, permissions }) {
  requireDb()
  const perms = JSON.stringify({ ...DEFAULT_PERMISSIONS, ...permissions })
  db.run(
    'UPDATE staff SET name = ?, role = ?, contact = ?, is_active = ?, permissions = ? WHERE id = ?',
    [name.trim(), role.trim(), contact.trim(), isActive ? 1 : 0, perms, id]
  )
  await persistDb()
}

export async function deleteStaff(id) {
  requireDb()
  db.run('DELETE FROM staff WHERE id = ?', [id])
  await persistDb()
}

// ── Active order / order items (parity with mobile) ───────────────
// Active orders are kept in Supabase as the source of truth (mobile model).
// Windows mirrors them locally for offline reads & sync queue.

export async function upsertActiveOrderFromRemote(order) {
  requireDb()
  const existing = db.exec('SELECT id FROM orders WHERE remote_id = ?', [String(order.id)])
  const total = Number(order.total || 0)
  if (existing.length && existing[0].values.length) {
    db.run(
      `UPDATE orders SET status=?, payment_method=?, total=?, table_id=?, table_name=?,
                         closed_at=?, waiter_name=?, is_synced=1 WHERE remote_id=?`,
      [order.status, order.payment_method || '', total, order.table_id, order.table_name || '',
       order.closed_at || '', order.waiter_name || null, String(order.id)]
    )
  } else {
    const localId = newLocalId()
    db.run(
      `INSERT OR IGNORE INTO orders
        (id, local_id, table_id, table_name, status, payment_method, total,
         is_synced, remote_id, created_at, closed_at, waiter_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      [localId, order.local_id || crypto.randomUUID(), order.table_id,
       order.table_name || '', order.status, order.payment_method || '',
       total, String(order.id), order.created_at || new Date().toISOString(),
       order.closed_at || '', order.waiter_name || null]
    )
  }
}

// ── payments (LOCAL + SUPABASE) ──────────────────────────────────

export async function insertPayment({ localId, orderId, amount, paymentMethod, payerLabel, processedBy, device = 'desktop', createdAt }) {
  requireDb()
  const id = newLocalId()
  const now = createdAt || new Date().toISOString()
  db.run(
    `INSERT INTO payments
       (id, local_id, order_id, amount, payment_method, payer_label, processed_by, device, is_synced, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    [id, localId || crypto.randomUUID(), orderId, Number(amount),
     paymentMethod, payerLabel || null, processedBy || null, device, now]
  )
  await persistDb()
  return id
}

export async function insertPaymentItems(paymentId, orderItemIds) {
  requireDb()
  if (!orderItemIds || orderItemIds.length === 0) return
  for (const oid of orderItemIds) {
    db.run(
      `INSERT OR IGNORE INTO payment_items (payment_id, order_item_id, is_synced) VALUES (?, ?, 0)`,
      [paymentId, oid]
    )
  }
  await persistDb()
}

export function getOrderPayments(orderId) {
  requireDb()
  const pRes = db.exec(
    `SELECT id, local_id, order_id, amount, payment_method, payer_label, processed_by, device, created_at, remote_id
     FROM payments WHERE order_id = ? ORDER BY created_at`,
    [orderId]
  )
  if (!pRes.length) return []
  const payments = pRes[0].values.map(([id, local_id, order_id, amount, payment_method, payer_label, processed_by, device, created_at, remote_id]) => ({
    id, local_id, order_id, amount, payment_method, payer_label, processed_by, device, created_at, remote_id,
    order_item_ids: [],
  }))
  const piRes = db.exec(
    `SELECT payment_id, order_item_id FROM payment_items
     WHERE payment_id IN (SELECT id FROM payments WHERE order_id = ?)`,
    [orderId]
  )
  if (piRes.length) {
    const byId = {}
    payments.forEach(p => { byId[p.id] = p })
    for (const [paymentId, orderItemId] of piRes[0].values) {
      if (byId[paymentId]) byId[paymentId].order_item_ids.push(orderItemId)
    }
  }
  return payments
}

export function getPaidItemIds(orderId) {
  requireDb()
  const res = db.exec(
    `SELECT pi.order_item_id
     FROM payment_items pi
     JOIN payments p ON p.id = pi.payment_id
     WHERE p.order_id = ?`,
    [orderId]
  )
  if (!res.length) return new Set()
  return new Set(res[0].values.map(([id]) => id))
}

export function getOrderTotalPaid(orderId) {
  requireDb()
  const res = db.exec(
    `SELECT COALESCE(SUM(amount), 0) FROM payments WHERE order_id = ?`,
    [orderId]
  )
  return Number(res[0]?.values[0][0] || 0)
}

// ── Active orders local CRUD (one active order per table) ─────────

export async function insertActiveOrder({ tableId, tableName, waiterName }) {
  requireDb()
  const id = newLocalId()
  const now = new Date().toISOString()
  db.run(
    `INSERT INTO orders
       (id, local_id, table_id, table_name, status, payment_method, total,
        is_synced, created_at, closed_at, waiter_name)
     VALUES (?, ?, ?, ?, 'active', '', 0, 0, ?, '', ?)`,
    [id, crypto.randomUUID(), tableId, tableName || '', now, waiterName || null]
  )
  await persistDb()
  return id
}

export function getActiveOrderForTable(tableId) {
  requireDb()
  const res = db.exec(
    `SELECT id, local_id, table_id, table_name, status, payment_method, total,
            is_synced, remote_id, created_at, waiter_name
     FROM orders WHERE table_id = ? AND status = 'active' LIMIT 1`,
    [tableId]
  )
  if (!res.length || !res[0].values.length) return null
  const [id, local_id, table_id, table_name, status, payment_method, total, is_synced, remote_id, created_at, waiter_name] =
    res[0].values[0]
  return {
    id, local_id, table_id, table_name, status, payment_method, total,
    is_synced: !!is_synced, remote_id, created_at, waiter_name,
    order_items: getOrderItemRows(id),
  }
}

export function getOrderItemRows(orderId) {
  requireDb()
  const res = db.exec(
    `SELECT id, local_id, order_id, product_id, variant_id, name, quantity, unit_price, note, added_at, is_synced, remote_id
     FROM order_items WHERE order_id = ? ORDER BY COALESCE(added_at, ''), id`,
    [orderId]
  )
  if (!res.length) return []
  return res[0].values.map(([id, local_id, order_id, product_id, variant_id, name, quantity, unit_price, note, added_at, is_synced, remote_id]) => ({
    id, local_id, order_id, product_id, variant_id, name, quantity, unit_price,
    note: note || null, added_at: added_at || null, is_synced: !!is_synced,
    remote_id: remote_id ?? null,
  }))
}

// Remote ids for a set of local order_items ids — used when pushing
// payment_items junctions immediately after a payment.
export function getOrderItemRemoteIds(itemIds) {
  requireDb()
  if (!itemIds?.length) return {}
  const placeholders = itemIds.map(() => '?').join(',')
  const res = db.exec(`SELECT id, remote_id FROM order_items WHERE id IN (${placeholders})`, itemIds)
  const map = {}
  if (res.length) {
    for (const [id, remote] of res[0].values) {
      if (remote != null) map[id] = remote
    }
  }
  return map
}

// ── Partial payment support ───────────────────────────────────────
// Materialize a runtime order group (Tables.jsx runtimeStates) into the local
// orders/order_items tables so payments have something durable to attach to.
// Idempotent: the order is keyed by the group's runtime localId (uuid), items
// are reconciled by runtime id (manual items → order_items.local_id, QR items
// → order_items.remote_id), and rows dropped from the runtime group are
// deleted unless already paid. QR groups map onto their existing Supabase
// order via remote_id instead of creating a second remote order.
// discount/subtotal: `total` NET tutardır (indirim düşülmüş) — bütün
// tamamlanmış-sipariş yazma yolları bu düzeni kullanıyor. Eskiden aktif
// siparişte yalnızca net `total` yazılıyor, indirimin kendisi hiçbir yere
// kaydedilmiyordu; sipariş kapanana kadar `discount = 0` kalıyordu. Masa 4
// gibi hiç kapanmayan bir sipariş bu yüzden "indirimi olmayan ama eksik
// ödenmiş" görünüyordu ve ne olduğu veriden anlaşılamıyordu.
export async function ensurePersistedActiveOrder({ tableId, tableName, waiterName = null, groupLocalId, supabaseOrderId = null, items = [], total = 0, discount = 0, guestLabel = null }) {
  requireDb()
  let orderId = null
  let remoteId = supabaseOrderId != null ? String(supabaseOrderId) : null

  let res = db.exec("SELECT id, remote_id FROM orders WHERE local_id = ? AND status = 'active'", [String(groupLocalId)])
  if (!(res.length && res[0].values.length) && supabaseOrderId != null) {
    res = db.exec("SELECT id, remote_id FROM orders WHERE remote_id = ? AND status = 'active'", [String(supabaseOrderId)])
  }
  if (res.length && res[0].values.length) {
    orderId  = res[0].values[0][0]
    remoteId = res[0].values[0][1] != null ? String(res[0].values[0][1]) : remoteId
    // Only flag unsynced when something actually changed — this runs on a
    // debounce for every open table and must not spam the push queue
    const net  = Number(total) || 0
    const disc = Number(discount) || 0
    db.run(
      `UPDATE orders SET total = ?, discount = ?, subtotal = ?, table_id = ?, table_name = ?,
              is_synced = CASE WHEN total = ? AND discount = ? AND table_id = ? AND table_name = ? THEN is_synced ELSE 0 END
       WHERE id = ?`,
      [net, disc, Math.round((net + disc) * 100) / 100, tableId, tableName || '',
       net, disc, tableId, tableName || '', orderId])
    // Kisi adi AYRI yaziliyor: yerel bir alan, degismesi senkron kuyruguna
    // is dusurmemeli. Yukaridaki is_synced CASE'ine karistirilsaydi her ad
    // duzenlemesi gereksiz bir Supabase push'u tetiklerdi.
    db.run('UPDATE orders SET guest_label = ? WHERE id = ?', [guestLabel || null, orderId])
  } else {
    orderId = newLocalId()
    const net  = Number(total) || 0
    const disc = Number(discount) || 0
    db.run(
      `INSERT INTO orders
         (id, local_id, table_id, table_name, status, payment_method, subtotal, discount, total,
          is_synced, remote_id, created_at, closed_at, waiter_name, guest_label)
       VALUES (?, ?, ?, ?, 'active', '', ?, ?, ?, ?, ?, ?, '', ?, ?)`,
      [orderId, String(groupLocalId), tableId, tableName || '',
       Math.round((net + disc) * 100) / 100, disc, net,
       remoteId ? 1 : 0, remoteId, new Date().toISOString(), waiterName || null,
       guestLabel || null]
    )
  }

  const rowsRes = db.exec('SELECT id, local_id, remote_id, quantity, unit_price, note FROM order_items WHERE order_id = ?', [orderId])
  const byLocal = new Map()
  const byRemote = new Map()
  if (rowsRes.length) {
    for (const [rid, rLocal, rRemote, rQty, rPrice, rNote] of rowsRes[0].values) {
      const row = { id: rid, qty: rQty, unitPrice: rPrice, note: rNote ?? null }
      byLocal.set(String(rLocal), row)
      if (rRemote != null) byRemote.set(String(rRemote), row)
    }
  }

  const itemIdMap = {}
  const seen = new Set()
  for (const it of items) {
    const key = String(it.id)
    // QR items carry their Supabase integer id as the runtime id
    const isRemoteItem = supabaseOrderId != null && /^\d+$/.test(key)
    const existing = isRemoteItem ? (byRemote.get(key) ?? byLocal.get(key)) : byLocal.get(key)
    if (existing != null) {
      const qty = Number(it.qty) || 1
      const unitPrice = Number(it.unitPrice) || 0
      const note = it.note || null
      if (existing.qty !== qty || existing.unitPrice !== unitPrice || existing.note !== note) {
        db.run('UPDATE order_items SET quantity = ?, unit_price = ?, note = ?, is_synced = 0 WHERE id = ?',
          [qty, unitPrice, note, existing.id])
      }
      itemIdMap[it.id] = existing.id
      seen.add(existing.id)
      continue
    }
    const newId = newLocalId()
    db.run(
      `INSERT INTO order_items
         (id, local_id, order_id, product_id, variant_id, name, quantity, unit_price, note, added_at, is_synced, remote_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [newId,
       isRemoteItem ? crypto.randomUUID() : key,
       orderId,
       it.productId ?? null, it.variantId ?? null, it.name,
       Number(it.qty) || 1, Number(it.unitPrice) || 0, it.note || null,
       it.addedAt ?? new Date().toISOString(),
       isRemoteItem ? 1 : 0,
       isRemoteItem ? key : null]
    )
    for (const m of (it.modifiers ?? [])) {
      db.run(
        `INSERT INTO order_item_modifiers (local_id, order_item_id, modifier_id, name, price_delta, quantity, is_synced)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [crypto.randomUUID(), newId, m.modifierId ?? m.id ?? null, m.name,
         Number(m.priceDelta) || 0, Math.max(1, Number(m.quantity) || 1), isRemoteItem ? 1 : 0]
      )
    }
    itemIdMap[it.id] = newId
    seen.add(newId)
  }

  // Drop persisted rows no longer in the runtime group — unless already paid.
  // Kasiyer ekrandan urun kaldirdiginda satir BURADA siliniyor; mezar tasi
  // birakilmazsa silme sunucuya hic gitmiyor ve bir sonraki cekim urunu
  // geri getiriyor (bkz. queueOrderItemDelete).
  const paidSet = getPaidItemIds(orderId)
  if (rowsRes.length) {
    for (const [rid] of rowsRes[0].values) {
      if (!seen.has(rid) && !paidSet.has(rid)) {
        queueOrderItemDelete(rid)
        db.run('DELETE FROM order_item_modifiers WHERE order_item_id = ?', [rid])
        db.run('DELETE FROM order_items WHERE id = ?', [rid])
      }
    }
  }

  await persistDb()
  return { orderId, remoteId, itemIdMap }
}

// Local active orders that also exist on Supabase — the pull uses these to
// fetch payments recorded on other devices (e.g. mobile split payments).
export function getActiveRemoteOrders() {
  requireDb()
  const res = db.exec("SELECT id, remote_id FROM orders WHERE status = 'active' AND remote_id IS NOT NULL")
  if (!res.length) return []
  return res[0].values.map(([id, remote_id]) => ({ id, remoteId: remote_id }))
}

// A payment recorded on another device. Matched by remote_id, then by
// local_id (a payment this device pushed earlier); inserted as pre-synced.
export async function upsertPaymentFromRemote({ remoteId, localId, localOrderId, amount, paymentMethod, payerLabel, processedBy, device, createdAt }) {
  requireDb()
  let res = db.exec('SELECT id FROM payments WHERE remote_id = ?', [String(remoteId)])
  if (res.length && res[0].values.length) return false
  if (localId) {
    res = db.exec('SELECT id FROM payments WHERE local_id = ?', [String(localId)])
    if (res.length && res[0].values.length) {
      db.run('UPDATE payments SET remote_id = ?, is_synced = 1 WHERE id = ?', [String(remoteId), res[0].values[0][0]])
      return false
    }
  }
  const id = newLocalId()
  db.run(
    `INSERT INTO payments
       (id, local_id, order_id, amount, payment_method, payer_label, processed_by, device, is_synced, remote_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [id, localId || crypto.randomUUID(), localOrderId, Number(amount) || 0,
     paymentMethod || 'cash', payerLabel || null, processedBy || null,
     device || 'remote', String(remoteId), createdAt || new Date().toISOString()]
  )
  return true
}

export function upsertPaymentItemFromRemote({ remotePaymentId, remoteOrderItemId }) {
  requireDb()
  const p  = db.exec('SELECT id FROM payments WHERE remote_id = ?', [String(remotePaymentId)])
  const oi = db.exec('SELECT id FROM order_items WHERE remote_id = ?', [String(remoteOrderItemId)])
  const paymentId = p.length && p[0].values.length ? p[0].values[0][0] : null
  const itemId    = oi.length && oi[0].values.length ? oi[0].values[0][0] : null
  if (paymentId == null || itemId == null) return false
  db.run('INSERT OR IGNORE INTO payment_items (payment_id, order_item_id, is_synced) VALUES (?, ?, 1)', [paymentId, itemId])
  return true
}

// The order was closed (or cancelled) on another device — mirror it locally
// as already-synced so we don't push the status back.
export async function mirrorRemoteOrderStatus(orderId, { status, paymentMethod = null, closedAt = null }) {
  requireDb()
  db.run(
    `UPDATE orders SET status = ?, payment_method = COALESCE(?, payment_method),
            closed_at = COALESCE(NULLIF(?, ''), NULLIF(closed_at, ''), ?), is_synced = 1
     WHERE id = ?`,
    [status, paymentMethod, closedAt ?? '', new Date().toISOString(), orderId]
  )
  await persistDb()
}

// Supabase orders satırı masa adı taşımaz (yalnızca table_id) — yerel
// table_defs'ten çöz. Bulunamazsa çağıran tarafta '' fallback'i kullanılır.
function getTableNameById(tableId) {
  requireDb()
  if (tableId == null) return null
  const res = db.exec('SELECT name FROM table_defs WHERE id = ?', [tableId])
  return res.length && res[0].values.length ? res[0].values[0][0] : null
}

function getLocalProductIdByRemote(remoteId) {
  requireDb()
  if (remoteId == null) return null
  const res = db.exec('SELECT id FROM products WHERE remote_id = ?', [String(remoteId)])
  return res.length && res[0].values.length ? res[0].values[0][0] : null
}

function getLocalVariantIdByRemote(remoteId) {
  requireDb()
  if (remoteId == null) return null
  const res = db.exec('SELECT id FROM product_variants WHERE remote_id = ?', [String(remoteId)])
  return res.length && res[0].values.length ? res[0].values[0][0] : null
}

// A whole active order (with items + modifiers) discovered on Supabase —
// created or grown by another device (QR, mobile, another desktop) since our
// last pull. Idempotent: matched by remote_id, then local_id. A local order
// already closed/cancelled is never resurrected, and existing local items are
// only ever updated (never deleted) — an unsynced local edit always wins.
export async function upsertRemoteActiveOrder({ remoteId, localId, tableId, tableName, waiterName, total, discount = 0, createdAt, items }) {
  requireDb()
  let localOrderId = null
  let inserted = false
  const addedItemIds = []
  // Supabase sipariş satırında masa adı taşınmaz — yerel masa tanımından çöz
  const resolvedTableName = tableName ?? getTableNameById(tableId) ?? ''

  let res = db.exec('SELECT id, status, is_synced FROM orders WHERE remote_id = ?', [String(remoteId)])
  if (!(res.length && res[0].values.length) && localId != null) {
    res = db.exec('SELECT id, status, is_synced FROM orders WHERE local_id = ?', [String(localId)])
  }

  if (res.length && res[0].values.length) {
    const [id, status, isSynced] = res[0].values[0]
    localOrderId = id
    if (status !== 'active') {
      // Locally closed/cancelled wins — never resurrect
      return { localOrderId, inserted: false, addedItemIds: [] }
    }
    if (isSynced) {
      db.run(
        'UPDATE orders SET table_id = ?, table_name = ?, waiter_name = ?, total = ?, discount = ? WHERE id = ?',
        [tableId, resolvedTableName, waiterName ?? null, Number(total) || 0, Number(discount) || 0, localOrderId]
      )
    }
  } else {
    localOrderId = newLocalId()
    const newLocal = localId ?? crypto.randomUUID()
    const net = Number(total) || 0
    const disc = Number(discount) || 0
    db.run(
      `INSERT INTO orders
         (id, local_id, table_id, table_name, status, payment_method,
          subtotal, tax, discount, total, is_synced, remote_id, created_at, closed_at, waiter_name)
       VALUES (?, ?, ?, ?, 'active', '', ?, 0, ?, ?, 1, ?, ?, '', ?)`,
      [localOrderId, String(newLocal), tableId, resolvedTableName,
       net + disc, disc, net, String(remoteId),
       createdAt ?? new Date().toISOString(), waiterName ?? null]
    )
    inserted = true
  }

  addedItemIds.push(..._mergeRemoteOrderItems(localOrderId, items))

  await persistDb()
  return { localOrderId, inserted, addedItemIds }
}

// Remote sipariş kalemlerini yerel siparişe işler. Eşleşme remote_id, sonra
// local_id ile yapılır; is_synced = 0 olan yerel satır (bekleyen düzenleme)
// her zaman kazanır. Yeni eklenen yerel kalem id'lerini döner.
function _mergeRemoteOrderItems(localOrderId, items) {
  const addedItemIds = []
  // Silinmeyi bekleyen kalemler geri yazilmasin. Push henuz calismamisken
  // gelen bir pull, kasiyerin az once sildigi urunu yerele yeniden ekliyor
  // ve koruma suresi dolunca ekranda geri beliriyordu.
  const silinecek = getPendingDeleteRemoteIds('order_item')
  for (const item of (items ?? [])) {
    if (item.remoteId != null && silinecek.has(String(item.remoteId))) continue
    const localProductId = getLocalProductIdByRemote(item.productRemoteId)
    const localVariantId = getLocalVariantIdByRemote(item.variantRemoteId)

    let iRes = db.exec('SELECT id, quantity, note, is_synced FROM order_items WHERE remote_id = ?', [String(item.remoteId)])
    if (!(iRes.length && iRes[0].values.length) && item.localId != null) {
      iRes = db.exec('SELECT id, quantity, note, is_synced FROM order_items WHERE local_id = ?', [String(item.localId)])
    }

    if (iRes.length && iRes[0].values.length) {
      const [id, quantity, note, isSynced] = iRes[0].values[0]
      if (isSynced) {
        if (quantity !== item.quantity || (note || null) !== (item.note || null)) {
          db.run('UPDATE order_items SET quantity = ?, note = ? WHERE id = ?',
            [item.quantity, item.note || null, id])
        }
      }
      // is_synced = 0 → local edit pending push — local wins, skip
      continue
    }

    const newItemId = newLocalId()
    db.run(
      `INSERT INTO order_items
         (id, local_id, order_id, product_id, variant_id, name, quantity, unit_price, note, added_at, is_synced, remote_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [newItemId, item.localId ?? crypto.randomUUID(), localOrderId,
       localProductId, localVariantId, item.name, item.quantity, item.unitPrice,
       item.note || null, item.addedAt ?? new Date().toISOString(), String(item.remoteId)]
    )
    for (const m of (item.modifiers ?? [])) {
      db.run(
        `INSERT INTO order_item_modifiers
           (local_id, order_item_id, modifier_id, name, price_delta, quantity, is_synced, remote_id)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
        [crypto.randomUUID(), newItemId, m.modifierRemoteId ?? null, m.name,
         Number(m.priceDelta) || 0, Math.max(1, Number(m.quantity) || 1), String(m.remoteId)]
      )
    }
    addedItemIds.push(newItemId)
  }
  return addedItemIds
}

// Verilen remote sipariş id'lerinden yerelde HİÇ bilinmeyenleri döner.
// rows: [{ id, local_id }] — Supabase satırları.
export function filterUnknownRemoteOrders(rows) {
  requireDb()
  const unknown = []
  for (const r of (rows ?? [])) {
    let res = db.exec('SELECT id FROM orders WHERE remote_id = ?', [String(r.id)])
    if (res.length && res[0].values.length) continue
    if (r.local_id) {
      res = db.exec('SELECT id FROM orders WHERE local_id = ?', [String(r.local_id)])
      if (res.length && res[0].values.length) continue
    }
    unknown.push(r.id)
  }
  return unknown
}

// Başka bir cihazda (mobil) hem açılıp hem kapatılmış, bu cihazın hiç
// görmediği bir satış. Raporların (ciro, ödeme dağılımı, personel
// performansı) eksik kalmaması için tamamlanmış olarak, ödemeleriyle
// birlikte ve pre-synced (is_synced = 1) yazılır.
// persist=false: toplu geri dolumda kullanılır. persistDb() TÜM veritabanını
// diske yazıyor (sql.js'te kısmi yazma yok); 1.400+ siparişlik bir geri
// dolumda satır başına bir yazma, uygulamayı dakikalarca dondurur. Çağıran
// taraf partiyi bitirince persistDb()'yi bir kez kendisi çağırır.
export async function insertRemoteCompletedOrder({
  remoteId, localId, tableId, waiterName, total, discount = 0,
  paymentMethod = null, createdAt, closedAt, items, payments, persist = true,
}) {
  requireDb()
  const localOrderId = newLocalId()
  const net  = Number(total) || 0
  const disc = Number(discount) || 0

  db.run(
    `INSERT INTO orders
       (id, local_id, table_id, table_name, status, payment_method,
        subtotal, tax, discount, total, is_synced, remote_id, created_at, closed_at, waiter_name)
     VALUES (?, ?, ?, ?, 'completed', ?, ?, 0, ?, ?, 1, ?, ?, ?, ?)`,
    [localOrderId, String(localId ?? crypto.randomUUID()), tableId,
     getTableNameById(tableId) ?? '', paymentMethod || '',
     net + disc, disc, net, String(remoteId),
     createdAt ?? new Date().toISOString(),
     closedAt ?? new Date().toISOString(), waiterName ?? null]
  )

  _mergeRemoteOrderItems(localOrderId, items)

  for (const p of (payments ?? [])) {
    await upsertPaymentFromRemote({
      remoteId: p.remoteId, localId: p.localId, localOrderId,
      amount: p.amount, paymentMethod: p.paymentMethod,
      payerLabel: p.payerLabel, processedBy: p.processedBy,
      device: p.device, createdAt: p.createdAt,
    })
  }

  // Ödeme dağılımı raporu order-level tutar kolonlarını okur — masaüstünde
  // completeActiveOrder ne yapıyorsa aynısını uygula.
  const localPayments = getOrderPayments(localOrderId)
  if (localPayments.length > 0) {
    const sumMethod = (pred) => localPayments.filter(pred).reduce((s, p) => s + Number(p.amount), 0)
    const cash     = sumMethod(p => p.payment_method === 'cash')
    const iban     = sumMethod(p => p.payment_method === 'iban')
    const points   = sumMethod(p => p.payment_method === 'points')
    const veresiye = sumMethod(p => p.payment_method === 'veresiye')
    // card, "geri kalan her sey" demek — veresiye ayri tutulmazsa kart cirosuna
    // yazilir ve rapor yaniltir.
    const card     = sumMethod(p => !['cash', 'iban', 'points', 'veresiye'].includes(p.payment_method))
    const used = [['cash', cash], ['card', card], ['iban', iban], ['points', points], ['veresiye', veresiye]].filter(([, v]) => v > 0)
    const method = used.length > 1 ? 'split' : (used[0]?.[0] ?? paymentMethod ?? 'card')
    db.run(
      `UPDATE orders SET payment_method = ?, cash_amount = ?, card_amount = ?, iban_amount = ?, veresiye_amount = ?
       WHERE id = ?`,
      [method, cash > 0 ? cash : null, card > 0 ? card : null, iban > 0 ? iban : null,
       veresiye > 0 ? veresiye : null, localOrderId]
    )
  }

  if (persist) await persistDb()
  return localOrderId
}

// Close a materialized order with full financials so the reports
// (payment breakdown, KPIs) see the same columns saveCompletedOrder writes.
// total: normalde dokunulmaz (ensurePersistedActiveOrder zaten net tutarı
// yazmıştır). Yalnızca "kalanla kapat" yolunda veriliyor — orada sipariş
// tutarının gerçekten alınan paraya çekilmesi gerekiyor, yoksa ciro hiç
// girmemiş bir parayı girmiş gibi gösterir.
export async function completeActiveOrder(orderId, { subtotal, tax, discount, total = null, closedAt = null }) {
  requireDb()
  const payments = getOrderPayments(orderId)
  const sumMethod = (pred) => payments.filter(pred).reduce((s, p) => s + Number(p.amount), 0)
  const cash     = sumMethod(p => p.payment_method === 'cash')
  const iban     = sumMethod(p => p.payment_method === 'iban')
  const points   = sumMethod(p => p.payment_method === 'points')
  const veresiye = sumMethod(p => p.payment_method === 'veresiye')
  // Bkz. yukarisi: veresiye ayri tutulmazsa kart cirosuna karisir.
  const card     = sumMethod(p => !['cash', 'iban', 'points', 'veresiye'].includes(p.payment_method))
  const used = [['cash', cash], ['card', card], ['iban', iban], ['points', points], ['veresiye', veresiye]].filter(([, v]) => v > 0)
  const method = used.length > 1 ? 'split' : (used[0]?.[0] ?? 'card')
  db.run(
    `UPDATE orders SET status = 'completed', payment_method = ?, subtotal = ?, tax = ?, discount = ?,
            total = COALESCE(?, total),
            cash_amount = ?, card_amount = ?, iban_amount = ?, veresiye_amount = ?,
            closed_at = ?, is_synced = 0
     WHERE id = ?`,
    [method, Number(subtotal) || 0, Number(tax) || 0, Number(discount) || 0,
     total == null ? null : Number(total),
     cash > 0 ? cash : null, card > 0 ? card : null, iban > 0 ? iban : null,
     veresiye > 0 ? veresiye : null,
     closedAt || new Date().toISOString(), orderId]
  )
  await persistDb()
  return { method }
}

// Hard-remove a never-synced active order the UI dropped (nothing paid) —
// keeps hydration from resurrecting ghost tables.
export async function deleteActiveOrderCascade(orderId) {
  requireDb()
  db.run('DELETE FROM order_item_modifiers WHERE order_item_id IN (SELECT id FROM order_items WHERE order_id = ?)', [orderId])
  db.run('DELETE FROM order_items WHERE order_id = ?', [orderId])
  db.run('DELETE FROM orders WHERE id = ?', [orderId])
  await persistDb()
}

// All active (materialized) orders with their items, modifiers and paid state.
// Used to rebuild runtimeStates after an app restart so partially-paid tables
// survive; tables that never had a partial payment stay volatile as before.
export function getAllActiveOrders() {
  requireDb()
  const res = db.exec(
    `SELECT id, local_id, table_id, table_name, total, remote_id, created_at, waiter_name, guest_label
     FROM orders WHERE status = 'active' ORDER BY created_at, id`
  )
  if (!res.length) return []
  return res[0].values.map(([id, local_id, table_id, table_name, total, remote_id, created_at, waiter_name, guest_label]) => {
    const rows = getOrderItemRows(id)
    const modsMap = getModifiersForOrderItems(rows.map(r => r.id))
    const paidSet = getPaidItemIds(id)
    return {
      id, local_id, table_id, table_name, total,
      remote_id: remote_id ?? null, created_at, waiter_name: waiter_name || null,
      guest_label: guest_label || null,
      totalPaid: getOrderTotalPaid(id),
      items: rows.map(r => ({ ...r, modifiers: modsMap[r.id] || [], paid: paidSet.has(r.id) })),
    }
  })
}

export async function insertOrderItem({ orderId, productId, variantId, name, unitPrice, note, modifiers }) {
  requireDb()
  const id = newLocalId()
  const now = new Date().toISOString()
  db.run(
    `INSERT INTO order_items
       (id, local_id, order_id, product_id, variant_id, name, quantity, unit_price, note, added_at, is_synced)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0)`,
    [id, crypto.randomUUID(), orderId, productId || null, variantId || null,
     name, Number(unitPrice), note || null, now]
  )
  if (modifiers && modifiers.length) {
    await insertOrderItemModifiers(id, modifiers)
  } else {
    await persistDb()
  }
  return id
}

// KOK NEDEN (masadan silinen urun 5-10 sn sonra geri geliyordu):
// Kalem yalnizca YERELDE siliniyordu. Supabase'de satir duruyordu, bir
// sonraki cekim onu geri getiriyor, 8 saniyelik isRecentlyRemoved korumasi
// bitince de ekranda yeniden beliriyordu. Silmenin sunucuya gitmesi icin
// mezar tasi (pending_deletes) sart — urun/kategori silmede oldugu gibi.
//
// Yalnizca remote_id'si olan satir kuyruga girer; hic gonderilmemis bir
// kalemin sunucuda karsiligi yok, yerel silme yeterli.
function queueOrderItemDelete(localItemId) {
  const res = db.exec('SELECT remote_id FROM order_items WHERE id = ?', [localItemId])
  const remoteId = res[0]?.values[0]?.[0]
  if (remoteId) {
    db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('order_item', ?)", [remoteId])
  }
}

// Silinmeyi bekleyen uzak id'ler. Cekim tarafi bunlari geri yazmasin diye:
// push henuz calismamisken gelen bir pull, az once silinen kalemi yerele
// yeniden ekliyordu. Mezar tasi duruyorsa o kalem yok sayilir.
export function getPendingDeleteRemoteIds(entityType) {
  requireDb()
  const res = db.exec('SELECT remote_id FROM pending_deletes WHERE entity_type = ?', [entityType])
  if (!res.length) return new Set()
  return new Set(res[0].values.map(([rid]) => String(rid)))
}

export async function updateOrderItemNote(itemId, note) {
  requireDb()
  db.run('UPDATE order_items SET note = ?, is_synced = 0 WHERE id = ?', [note || null, itemId])
  await persistDb()
}

export async function deleteOrderItemRow(itemId) {
  requireDb()
  queueOrderItemDelete(itemId)
  db.run('DELETE FROM order_item_modifiers WHERE order_item_id = ?', [itemId])
  db.run('DELETE FROM order_items WHERE id = ?', [itemId])
  await persistDb()
}

export async function updateOrderTotal(orderId, total) {
  requireDb()
  db.run('UPDATE orders SET total = ?, is_synced = 0 WHERE id = ?', [Number(total), orderId])
  await persistDb()
}

// Uzakta kapanmış bir siparişi yerelde de kapatır. setOrderStatus'tan
// farkı is_synced: burada uzak taraf ZATEN doğru durumu biliyor, bu yüzden
// kaydı senkronlu (1) işaretliyoruz. setOrderStatus kullansaydık is_synced=0
// olur ve bir sonraki tur aynı durumu gereksiz yere Supabase'e geri
// gönderirdi.
export async function closeLocalOrderFromRemote(orderId, { status, closedAt, paymentMethod }) {
  requireDb()
  db.run(
    `UPDATE orders
       SET status = ?,
           closed_at = COALESCE(NULLIF(?, ''), closed_at, ?),
           payment_method = COALESCE(?, payment_method),
           is_synced = 1
     WHERE id = ?`,
    [status, closedAt ?? '', new Date().toISOString(), paymentMethod ?? null, orderId]
  )
  await persistDb()
}

export async function setOrderStatus(orderId, status, extra = {}) {
  requireDb()
  const closedAt = extra.closedAt ?? (status === 'completed' || status === 'cancelled' ? new Date().toISOString() : null)
  const paymentMethod = extra.paymentMethod ?? null
  if (paymentMethod !== null) {
    db.run(
      `UPDATE orders SET status = ?, payment_method = ?, closed_at = ?, is_synced = 0 WHERE id = ?`,
      [status, paymentMethod, closedAt || '', orderId]
    )
  } else {
    db.run(
      `UPDATE orders SET status = ?, closed_at = ?, is_synced = 0 WHERE id = ?`,
      [status, closedAt || '', orderId]
    )
  }
  await persistDb()
}

// Siparis grubuna verilen kisi adini hemen diske yazar. Debounce'li
// kalicilastirici zaten ayni degeri yaziyor; bu, kasiyer adi yazdiktan
// hemen sonra uygulama kapanirsa adin kaybolmamasi icin. is_synced'e
// dokunmuyor — yerel bir alan, senkron kuyruguna is dusurmez.
export async function setOrderGuestLabel(orderId, label) {
  requireDb()
  const clean = String(label ?? '').trim().slice(0, 24)
  db.run('UPDATE orders SET guest_label = ? WHERE id = ?', [clean || null, orderId])
  await persistDb()
}

export async function moveOrderToTable(orderId, newTableId, newTableName) {
  requireDb()
  db.run(
    `UPDATE orders SET table_id = ?, table_name = ?, is_synced = 0 WHERE id = ?`,
    [newTableId, newTableName || '', orderId]
  )
  await persistDb()
}

export async function moveOrderItemsToOrder(itemIds, targetOrderId) {
  requireDb()
  if (!itemIds || itemIds.length === 0) return
  const placeholders = itemIds.map(() => '?').join(',')
  db.run(
    `UPDATE order_items SET order_id = ?, is_synced = 0 WHERE id IN (${placeholders})`,
    [targetOrderId, ...itemIds]
  )
  await persistDb()
}

// ── Sync helpers (used by sync.js) ────────────────────────────────

export function getUnsyncedPayments() {
  requireDb()
  const res = db.exec(
    `SELECT p.id, p.local_id, o.remote_id as order_remote_id,
            p.amount, p.payment_method, p.payer_label, p.processed_by, p.device, p.created_at,
            p.settled_at, p.settled_method
     FROM payments p
     JOIN orders o ON o.id = p.order_id
     WHERE p.is_synced = 0 AND o.remote_id IS NOT NULL`
  )
  return res.length ? res[0].values : []
}

export function getUnsyncedPaymentItems() {
  requireDb()
  const res = db.exec(
    `SELECT pi.id, p.remote_id as payment_remote_id, oi.remote_id as order_item_remote_id, pi.payment_id, pi.order_item_id
     FROM payment_items pi
     JOIN payments p ON p.id = pi.payment_id
     LEFT JOIN order_items oi ON oi.id = pi.order_item_id
     WHERE pi.is_synced = 0 AND p.remote_id IS NOT NULL`
  )
  return res.length ? res[0].values : []
}

export async function markPaymentSynced(id, remoteId) {
  requireDb()
  db.run('UPDATE payments SET is_synced = 1, remote_id = ? WHERE id = ?', [String(remoteId), id])
  await persistDb()
}

export async function markPaymentItemSynced(id) {
  requireDb()
  db.run('UPDATE payment_items SET is_synced = 1 WHERE id = ?', [id])
  await persistDb()
}

// Stamp a freshly-created Supabase remote_id onto an order_item we created
// locally. (The remote_id column is guaranteed by the initDb migrations.)
export async function setOrderItemRemoteId(localItemId, remoteId) {
  requireDb()
  db.run('UPDATE order_items SET remote_id = ?, is_synced = 1 WHERE id = ?', [String(remoteId), localItemId])
  await persistDb()
}

export async function markOrderItemSyncedById(localItemId) {
  requireDb()
  db.run('UPDATE order_items SET is_synced = 1 WHERE id = ?', [localItemId])
  await persistDb()
}

// ── Reopen closed order (correction / new order) ──────────────────
// A completed order can be reopened from the "Kapananlar" page — either to
// correct a mistake (cancel the original + restore stock + delete its
// payments) or to add a follow-up order for a subset of the same items.

// Exact inverse of consumeIngredients. No low-stock warnings — restoring
// stock never needs the low-stock alert path.
export function restoreIngredients(items) {
  requireDb()
  for (const item of items) {
    if (!item.variantId) continue
    const rRes = db.exec(
      'SELECT ingredient_id, amount_used FROM product_variant_ingredients WHERE variant_id = ?',
      [item.variantId]
    )
    if (!rRes.length) continue
    for (const [ingredient_id, amount_used] of rRes[0].values) {
      db.run(
        'UPDATE ingredients SET stock_amount = stock_amount + ?, is_synced = 0 WHERE id = ?',
        [amount_used * (item.qty ?? 1), ingredient_id]
      )
    }
  }

  // Direct product→ingredient recipe (no variant)
  for (const item of items) {
    if (item.variantId) continue
    if (!item.productId) continue
    const rRes = db.exec(
      'SELECT ingredient_id, amount_used FROM product_ingredients WHERE product_id = ?',
      [item.productId]
    )
    if (!rRes.length) continue
    for (const [ingredient_id, amount_used] of rRes[0].values) {
      db.run(
        'UPDATE ingredients SET stock_amount = stock_amount + ?, is_synced = 0 WHERE id = ?',
        [amount_used * (item.qty ?? 1), ingredient_id]
      )
    }
  }
}

// Full snapshot of a completed order for the reopen flow: order header +
// items (with productId/variantId so restoreIngredients / re-adding items
// to a live table has everything it needs) + their modifiers.
export function getCompletedOrderDetail(orderId) {
  requireDb()
  const oRes = db.exec(
    `SELECT id, table_id, table_name, total, closed_at, payment_method, remote_id
     FROM orders WHERE id = ?`,
    [orderId]
  )
  if (!oRes.length || !oRes[0].values.length) return null
  const [id, tableId, tableName, total, closedAt, paymentMethod, remoteId] = oRes[0].values[0]

  const itemsRes = db.exec(
    `SELECT id, product_id, variant_id, name, unit_price, quantity, note
     FROM order_items WHERE order_id = ? ORDER BY id`,
    [orderId]
  )
  const items = itemsRes.length
    ? itemsRes[0].values.map(([iid, productId, variantId, name, unitPrice, qty, note]) => ({
        id: iid,
        productId: productId ?? null,
        variantId: variantId ?? null,
        name,
        unitPrice,
        qty,
        note: note || '',
        modifiers: [],
      }))
    : []

  const modsMap = getModifiersForOrderItems(items.map(i => i.id))
  for (const it of items) {
    it.modifiers = (modsMap[it.id] || []).map(m => ({
      modifierId: m.modifierId,
      name: m.name,
      priceDelta: m.priceDelta,
      quantity: m.quantity,
    }))
  }

  return {
    id,
    tableId,
    tableName,
    total,
    closedAt,
    paymentMethod,
    remoteId: remoteId ?? null,
    items,
  }
}

// Payments already *settled* (settled_at set) on a closed order — i.e. a
// veresiye debt that was physically collected after the order closed, days
// or weeks later. Correction-mode reopen (below) permanently deletes every
// payment row on the order, local + remote, so callers MUST show these to
// the user and get explicit confirmation before invoking that path. See
// reopenOperations.js / ReopenModal.jsx.
export function getSettledPaymentsForOrder(orderId) {
  requireDb()
  const res = db.exec(
    `SELECT amount, payment_method, payer_label, settled_at, settled_method
     FROM payments
     WHERE order_id = ? AND settled_at IS NOT NULL
     ORDER BY settled_at`,
    [orderId]
  )
  if (!res.length) return []
  return res[0].values.map(([amount, paymentMethod, payerLabel, settledAt, settledMethod]) => ({
    amount,
    paymentMethod,
    payerLabel: payerLabel || null,
    settledAt,
    settledMethod: settledMethod || null,
  }))
}

// Reopening for correction cancels the original order and undoes its
// payments — tombstoning remote payments (if any) and clearing the local
// payment rows so the order carries no stale collected amount.
export async function deleteOrderPaymentsCascade(orderId) {
  requireDb()
  const res = db.exec('SELECT id, remote_id FROM payments WHERE order_id = ?', [orderId])
  if (res.length) {
    for (const [paymentId, remoteId] of res[0].values) {
      if (remoteId) {
        db.run("INSERT INTO pending_deletes (entity_type, remote_id) VALUES ('payment', ?)", [remoteId])
      }
      db.run('DELETE FROM payment_items WHERE payment_id = ?', [paymentId])
    }
  }
  db.run('DELETE FROM payments WHERE order_id = ?', [orderId])
  await persistDb()
}

// Completed orders for the "Kapananlar" page, newest first. Items +
// modifiers are batch-loaded the same way getOrdersList does.
// Kapanmis bir siparisin SATIS ZAMANINI (closed_at) degistirir.
//
// NEDEN: bir hata yuzunden acik kalip ertesi gun kapatilan bir siparis
// ertesi gunun cirosuna dusuyor, gercekte odendigi gunun kasasi acik
// veriyordu. Butun ciro hesaplari (raporlar, gunluk ciro, odeme dagilimi,
// masa/personel dokumu) satis gununu yalnizca orders.closed_at'ten okuyor
// — bu alani degistirmek ciroyu her yerde tutarli olarak tasir. Veresiye
// TAHSILATLARI ayrica settled_at'ten sayildigi icin onlar yerinde kalir.
//
// Guvenlik:
//   * yalnizca 'completed' siparis (iptal edilmis olan ciroda yok)
//   * gelecek zaman secilemez; siparisin acilisindan once secilemez
//     (1 dk saat kaymasi payi)
//   * asil kapanis closed_at_original'a BIR KEZ yazilir; tekrar duzeltmede
//     ilk deger korunur, asil zamana geri alininca isaret kalkar
//   * is_synced = 0 → sunucuya da gider (orders push'u closed_at'i tasiyor)
export async function updateOrderSaleDate(orderId, newClosedAtIso) {
  requireDb()
  const res = db.exec(
    'SELECT status, closed_at, created_at, closed_at_original FROM orders WHERE id = ?', [orderId])
  if (!res.length || !res[0].values.length) throw new Error('Sipariş bulunamadı')
  const [status, closedAt, createdAt, original] = res[0].values[0]
  if (status !== 'completed') throw new Error('Yalnızca tamamlanmış siparişin satış tarihi değiştirilebilir')

  const yeni = new Date(newClosedAtIso)
  if (!Number.isFinite(yeni.getTime())) throw new Error('Geçersiz tarih')
  const PAY_MS = 60_000
  if (yeni.getTime() > Date.now() + PAY_MS) throw new Error('İleri bir tarih seçilemez')
  if (createdAt && yeni.getTime() < new Date(createdAt).getTime() - PAY_MS) {
    throw new Error('Sipariş açılmadan önceki bir zaman seçilemez')
  }

  const iso = yeni.toISOString()
  const asil = original || closedAt
  // Asil zamana geri alindiysa "duzeltildi" isareti kalkar
  const yeniAsil = iso === asil ? null : asil
  db.run(
    'UPDATE orders SET closed_at = ?, closed_at_original = ?, is_synced = 0 WHERE id = ?',
    [iso, yeniAsil, orderId])
  await persistDb()
  console.log(`[localDb] satış tarihi düzeltildi — sipariş ${orderId}: ${closedAt} → ${iso} (asıl: ${asil})`)
  return { previous: closedAt, next: iso, original: asil }
}

export function getClosedOrders({ sinceIso = null, limit = 200 } = {}) {
  requireDb()
  const clause = sinceIso ? "AND date(closed_at,'localtime') >= ?" : ''
  const params = sinceIso ? [sinceIso] : []
  const res = db.exec(
    `SELECT id, closed_at, table_id, table_name, total, payment_method, waiter_name, remote_id,
            created_at, closed_at_original
     FROM orders
     WHERE status = 'completed' ${clause}
     ORDER BY closed_at DESC
     LIMIT ${Number(limit) || 200}`,
    params
  )
  if (!res.length || !res[0].values.length) return []
  const orders = res[0].values.map(([id, closedAt, tableId, tableName, total, paymentMethod, waiterName, remoteId,
                                     createdAt, closedAtOriginal]) => ({
    id,
    closedAt,
    createdAt: createdAt || null,
    closedAtOriginal: closedAtOriginal || null,
    tableId,
    tableName,
    total,
    paymentMethod,
    waiterName: waiterName || null,
    remoteId: remoteId ?? null,
    items: [],
  }))

  const orderIds = orders.map(o => o.id)
  const itemsByOrder = {}
  const allItemIds = []
  const placeholders = orderIds.map(() => '?').join(',')
  const itemsRes = db.exec(
    `SELECT id, order_id, product_id, variant_id, name, quantity, unit_price, note
     FROM order_items
     WHERE order_id IN (${placeholders})
     ORDER BY id`,
    orderIds
  )
  if (itemsRes.length && itemsRes[0].values.length) {
    for (const [iid, oid, productId, variantId, name, qty, unitPrice, note] of itemsRes[0].values) {
      if (!itemsByOrder[oid]) itemsByOrder[oid] = []
      itemsByOrder[oid].push({
        id: iid,
        productId: productId ?? null,
        variantId: variantId ?? null,
        name,
        qty,
        unitPrice,
        note: note || '',
        modifiers: [],
      })
      allItemIds.push(iid)
    }
  }

  const modsMap = getModifiersForOrderItems(allItemIds)
  for (const items of Object.values(itemsByOrder)) {
    for (const it of items) {
      it.modifiers = modsMap[it.id] || []
    }
  }

  // Flag orders carrying an already-settled veresiye/payment — reopening
  // one for correction is destructive (see getSettledPaymentsForOrder), so
  // the "Kapananlar" list and reopen dialog warn about it up front.
  const settledRes = db.exec(
    `SELECT DISTINCT order_id FROM payments WHERE order_id IN (${placeholders}) AND settled_at IS NOT NULL`,
    orderIds
  )
  const settledOrderIds = new Set(
    settledRes.length ? settledRes[0].values.map(([oid]) => oid) : []
  )

  for (const o of orders) {
    o.items = itemsByOrder[o.id] || []
    o.hasSettledPayment = settledOrderIds.has(o.id)
  }
  return orders
}
