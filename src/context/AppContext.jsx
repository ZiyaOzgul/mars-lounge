import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react'
import {
  initDb, isDbInitialized, getDbInitWarning,
  getDbWriteFailure, onDbWriteFailureChange,
  getAllTableDefs, insertTableDef, updateTableDef, deleteTableDef,
  getAllCategories,  insertCategory,  updateCategory,  deleteCategory,
  getAllProducts,    upsertProduct,   deleteProduct,
  getAllIngredients, upsertIngredient, deleteIngredient,
  replaceVariants,  getAllVariantsAll,
  replaceProductIngredients, getAllProductIngredientsAll,
  getAllModifiers, upsertModifier, deleteModifier,
  getProductModifierExcludes, setProductModifierExclude,
  getEffectiveModifiersForProduct,
  getUnsyncedCount, getUnsyncedBreakdown, clearAllDataExceptTables,
  dedupeSyncedEntities, getAllActiveOrders,
  ensurePersistedActiveOrder, setOrderStatus, deleteActiveOrderCascade,
  findStaffForAuth,
} from '../lib/localDb.js'
import { getSyncHealth, getAuthFailure, noteWriteRejected, noteWriteAccepted, onSyncHealthChange,
         beginSyncTurn, serverErrorsInTurn, isServerUnavailable } from '../lib/syncHealth.js'
import { isOwnEcho, pruneEchoes } from '../lib/syncEcho.js'

// Sunucu ulasilamazken (402 kota kilidi, 5xx, ag) otomatik senkron turlari
// bu araliklarla seyreliyor. 3 Ekim 2026'da proje kilitlendiginde masaustu
// saatte ~500 basarisiz istekle sunucuyu dovmeye devam etti ve log kotasini
// daha da doldurdu. Elle senkron bu bekleme suresini her zaman atlar.
const SYNC_BACKOFF_STEPS_MS = [60_000, 120_000, 300_000, 600_000, 900_000]

// Periyodik guvenlik agi. Canli degisiklikler realtime ile aninda geliyor;
// bu tur yalnizca kacirilan bir olayi ve basarisiz push'lari yakalamak icin.
// 60 sn idi — gunde ~1.400 tam tur demekti.
const PERIODIC_SYNC_MS = 120_000
import { reopenOrder } from '../lib/reopenOperations.js'
import { syncToSupabase, pullFromSupabase } from '../lib/sync.js'
import { deleteProductImage, resetSupabaseData, supabase, isSupabaseReady } from '../lib/supabase.js'
import { getLastPassword, clearLastPassword } from '../lib/offlineAuth.js'

const CACHED_USER_KEY = 'san-lucas-cached-user'

function readCachedUser(authUserId) {
  try {
    const raw = localStorage.getItem(CACHED_USER_KEY)
    if (!raw) return null
    const cached = JSON.parse(raw)
    return cached?.id === authUserId ? cached : null
  } catch (e) {
    console.warn('[Auth] önbellek profili okunamadı', e)
    return null
  }
}

function writeCachedUser(user) {
  try {
    localStorage.setItem(CACHED_USER_KEY, JSON.stringify(user))
  } catch (e) {
    console.warn('[Auth] önbellek profili yazılamadı', e)
  }
}

// Yerel personel kaydındaki izinleri kullanıcıya bağlar. DB henüz hazır
// değilse dokunmaz — önbellekteki izinler (varsa) korunur, hasPerm admin'i
// her durumda geçirir. İzin düzenlemeleri personelin bir sonraki girişinde
// devreye girer.
function attachStaffPermissions(user) {
  if (!user) return user
  try {
    if (isDbInitialized()) {
      const staffRow = findStaffForAuth(user.id, user.email)
      if (staffRow) return { ...user, permissions: staffRow.permissions }
    }
  } catch (e) {
    console.warn('[Auth] personel izinleri okunamadı', e)
  }
  return user
}

async function fetchProfileForUser(authUser) {
  if (!authUser) return null
  let profile = null
  let profileFailed = false
  if (isSupabaseReady) {
    try {
      const result = await Promise.race([
        supabase
          .from('profiles')
          .select('full_name, role, can_take_orders, can_close_tables, can_manage_products')
          .eq('id', authUser.id)
          .maybeSingle(),
        new Promise((resolve) => setTimeout(() => {
          console.warn('[Auth] profiles sorgusu 8s içinde dönmedi — varsayılan profil ile devam ediliyor')
          resolve({ data: null, __timedOut: true })
        }, 8000)),
      ])
      profile = result?.data ?? null
      if (result?.__timedOut) profileFailed = true
    } catch (e) {
      console.warn('[Auth] profiles sorgusu hata verdi — varsayılan profil ile devam ediliyor', e)
      profileFailed = true
    }
  }
  if (profile) {
    const user = attachStaffPermissions({
      id:                  authUser.id,
      email:               authUser.email,
      full_name:           profile.full_name ?? null,
      role:                profile.role ?? 'waiter',
      can_take_orders:     profile.can_take_orders     ?? true,
      can_close_tables:    profile.can_close_tables    ?? false,
      can_manage_products: profile.can_manage_products ?? false,
    })
    writeCachedUser(user)
    return user
  }
  // Profile fetch timed out or errored — prefer the last known cached profile
  // for this same user over silently downgrading them to hardcoded defaults.
  if (profileFailed) {
    const cached = readCachedUser(authUser.id)
    if (cached) {
      console.log('[Auth] profiles sorgusu başarısız — önbellekteki profil kullanılıyor')
      return attachStaffPermissions({ ...cached, id: authUser.id, email: authUser.email })
    }
  }
  return attachStaffPermissions({
    id:                  authUser.id,
    email:               authUser.email,
    full_name:           null,
    role:                'waiter',
    can_take_orders:     true,
    can_close_tables:    false,
    can_manage_products: false,
  })
}

const AppContext = createContext(null)

function modSum(modifiers) {
  if (!modifiers?.length) return 0
  return modifiers.reduce((s, m) => s + (Number(m.priceDelta) || 0) * (Number(m.quantity) || 1), 0)
}

function groupSubtotal(items) {
  return (items ?? []).reduce((s, i) => s + i.qty * (i.unitPrice + modSum(i.modifiers)), 0)
}

// Maps a materialized active order (localDb.getAllActiveOrders row) onto a
// runtime order group + the base table state it belongs to. Shared by the
// init-hydration effect (full rebuild on app start) and
// mergeActiveOrdersIntoRuntime (additive merge on every sync). Pure — the
// caller is responsible for the sibling-dependent "Sipariş N" label and for
// deciding whether an existing table state should be reused instead of the
// freshly built one here.
function hydrateGroupFromActiveOrder(o) {
  const isRemote = o.remote_id != null
  const items = o.items.map(r => ({
    // QR items keep their Supabase integer id as the runtime id;
    // manual items use their uuid local_id — matches how
    // ensurePersistedActiveOrder keys the rows.
    id: isRemote && r.remote_id != null ? Number(r.remote_id) : r.local_id,
    productId: r.product_id ?? null,
    variantId: r.variant_id ?? null,
    name: r.name,
    unitPrice: r.unit_price,
    qty: r.quantity,
    note: r.note || '',
    addedAt: r.added_at || o.created_at,
    modifiers: r.modifiers,
    paid: r.paid,
  }))
  const group = {
    localId: o.local_id,
    supabaseOrderId: isRemote ? Number(o.remote_id) : null,
    persistedOrderId: o.id,
    paidAmount: o.totalPaid,
    // Gruba verilen kisi adi ("Ziya"). Opsiyonel; yoksa label (Sipariş N)
    // gorunmeye devam eder. Yeniden kurulumda kaybolmasin diye diskten
    // okunuyor — bkz. orders.guest_label (YEREL kolon).
    guestLabel: o.guest_label || null,
    items,
  }
  const tableState = {
    status: 'occupied',
    type: 'normal',
    openTime: o.created_at
      ? new Date(o.created_at).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })
      : undefined,
    openedAt: o.created_at,
    waiter: o.waiter_name || '—',
    orders: [],
  }
  return { group, tableState }
}

// ── Provider ─────────────────────────────────────────────────────
export function AppProvider({ children }) {
  const [dbReady,       setDbReady]       = useState(false)
  const [dbError,       setDbError]       = useState(null)
  // Separate from dbError on purpose: dbError gates sync/persistence effects
  // below (used for a genuinely unusable db), while a recovered-from-backup
  // or reseeded-fresh db is fully usable — it just needs a loud, persistent,
  // visible warning so the recovery is never mistaken for a clean start.
  const [dbRecoveryWarning, setDbRecoveryWarning] = useState(null)
  // Loud, persistent warning for a failing disk write (disk full, file lock,
  // antivirus/OneDrive lock, …) — see localDb.js persistDb(). Non-null means
  // whatever the operator enters right now is NOT reaching disk. Cleared
  // automatically the moment a write succeeds again.
  const [dbWriteWarning, setDbWriteWarning] = useState(() => getDbWriteFailure())
  const [tableDefs,     setTableDefs]     = useState([])
  const [categories,    setCategories]    = useState([])
  const [products,      setProducts]      = useState([])
  const [ingredients,   setIngredients]   = useState([])
  const [productVariants, setProductVariants] = useState({}) // { [productId]: Variant[] }
  const [productIngredients, setProductIngredients] = useState({}) // { [productId]: [{ingredientId,name,unit,amountUsed}] }
  const [modifiers, setModifiers] = useState([]) // flat list, scope via categoryId|productId
  const [isSyncing,     setIsSyncing]     = useState(false)
  const [lastSyncAt,    setLastSyncAt]    = useState(null)
  const [unsyncedCount, setUnsyncedCount] = useState(0)
  // Senkron sağlığı: kuyruk tıkanması + yazma reddi (RLS / düşmüş oturum).
  // Bkz. src/lib/syncHealth.js — bu iki sinyal olmadan başarısız bir yazma
  // haftalarca görünmez kalabiliyordu.
  const [syncStuck,   setSyncStuck]   = useState(null) // { minutes, count, breakdown } | null
  const [authFailure, setAuthFailure] = useState(null) // { code, message, at } | null
  // Sunucu ulasilamiyor (402 kota kilidi / 5xx / ag): { since, retryAt } | null.
  // Kasiyer satisa devam edebiliyor; bu yalnizca "QR siparisleri gelmiyor,
  // kayitlar sonra gonderilecek" bilgisini vermek icin.
  const [serverDown,  setServerDown]  = useState(null)
  const backoffRef = useRef({ failures: 0, until: 0, since: 0 })
  const [syncLogs,      setSyncLogs]      = useState([])
  const [isOnline,      setIsOnline]      = useState(navigator.onLine)
  // Loyalty: TL value of 1 point (used when redeeming points at checkout)
  const [pointRate,     setPointRate]     = useState(() => {
    const stored = Number(localStorage.getItem('san-lucas-point-rate'))
    return Number.isFinite(stored) && stored > 0 ? stored : 1
  })
  const [runtimeStates, setRuntimeStates] = useState({})
  const [currentUser,   setCurrentUser]   = useState(null)
  const [authReady,     setAuthReady]     = useState(false)
  // Refs so concurrent-sync checks never read stale state: a sync request that
  // arrives mid-sync is queued (pendingResyncRef) and re-run when the current
  // one finishes, instead of being silently dropped (lost local edits).
  const isSyncingRef      = useRef(false)
  const pendingResyncRef  = useRef(false)
  const initialSyncRanRef = useRef(false)
  // Always holds the latest runtimeStates — read by the maintenance-reload
  // handler below, which is registered once on mount and would otherwise
  // close over a stale (initial) runtimeStates.
  const runtimeStatesRef  = useRef(runtimeStates)
  useEffect(() => { runtimeStatesRef.current = runtimeStates }, [runtimeStates])
  const loginUser  = useCallback((u) => setCurrentUser(u), [])
  // triggerSync girisli kullanici olmadan calismamali (bkz. orada). State
  // yerine ref: triggerSync'in bagimliliklarini degistirmeden guncel degeri okur.
  // Render sirasinda atanir, efektte DEGIL: AppShell (alt bilesen) giristen
  // sonraki ilk senkronu kendi efektinde baslatiyor ve React alt bilesenin
  // efektini ustunkinden ONCE calistirir — efektte guncellenseydi o tur
  // ref'i hala bos gorup atlanirdi.
  const currentUserRef = useRef(currentUser)
  currentUserRef.current = currentUser
  // Kasiyer "Çıkış yap"a bastığında true. Supabase'in SIGNED_OUT olayı hem
  // bilinçli çıkışta hem de oturum yenilemesi başarısız olduğunda geliyor;
  // ikisini ayırmanın tek yolu bu bayrak (bkz. onAuthStateChange).
  const userLogoutRef = useRef(false)
  const logoutUser = useCallback(async () => {
    userLogoutRef.current = true
    // scope 'local': YALNIZCA bu kasanin oturumu kapanir. Varsayilan
    // ('global') ayni personel hesabiyla acik TUM cihazlarin oturumunu
    // sunucuda iptal ediyordu (22 Kasim 2026, kasa bu yuzden atildi).
    if (isSupabaseReady) {
      try { await supabase.auth.signOut({ scope: 'local' }) } catch (e) { console.error('[Auth] signOut failed', e) }
    }
    localStorage.removeItem(CACHED_USER_KEY)
    clearLastPassword()
    setCurrentUser(null)
  }, [])

  // Restore Supabase session on mount + listen for auth state changes.
  useEffect(() => {
    if (!isSupabaseReady) { setAuthReady(true); return }
    let mounted = true
    ;(async () => {
      // "Beni hatırla" unchecked at last login → don't auto-restore the
      // persisted Supabase session; drop it and send the user to Login.
      // Missing key (existing installs) defaults to remember=true.
      if (localStorage.getItem('san-lucas-remember-me') === '0') {
        try { await supabase.auth.signOut({ scope: 'local' }) } catch (e) { console.warn('[Auth] remember-me=0 signOut failed', e) }
        localStorage.removeItem(CACHED_USER_KEY)
        if (mounted) setAuthReady(true)
        return
      }
      try {
        // Guard: if getSession ever hangs (e.g. corrupt storage), fall through to
        // login after 12s instead of leaving the app on a permanent white screen.
        // 12s is comfortable for cold-start DNS + first request to Supabase;
        // if it ever fires, onAuthStateChange will still log the user in when
        // the real session eventually resolves in the background.
        const result = await Promise.race([
          supabase.auth.getSession(),
          new Promise((resolve) => setTimeout(() => {
            console.warn('[Auth] getSession timed out after 12s — showing login; will auto-login if session resolves later')
            resolve({ data: { session: null }, __timedOut: true })
          }, 12000)),
        ])
        const session = result?.data?.session
        if (mounted && session?.user) {
          const u = await fetchProfileForUser(session.user)
          if (mounted) setCurrentUser(u)
        }
      } catch (e) {
        console.error('[Auth] getSession failed', e)
      } finally {
        if (mounted) setAuthReady(true)
      }
    })()
    const { data: sub } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!mounted) return
      console.log('[Auth] state change', event, session?.user?.id ?? null)
      // ISTEMSIZ oturum kaybi: kasiyeri ATMA.
      //
      // 3 Ekim 2026: proje kota asimiyla kilitlenip her istege 402 donunce
      // token yenilemesi basarisiz oldu, supabase-js oturumu silip SIGNED_OUT
      // yayinladi ve uygulama kasiyeri giris ekranina atti. Giris ekrani da
      // 402'yi "ag hatasi" saymadigi icin cevrimdisi girise dusmedi — kasa
      // tamamen durdu. Oysa yerel veritabani ve satis akisi saglamdi.
      //
      // Artik: bilincli cikis disindaki her SIGNED_OUT'ta kasiyer icerde
      // kalir, cevrimdisi moda gecer, satis yerelde devam eder. Sunucu
      // donunce ensureSession() bellekteki parolayla oturumu sessizce kurar.
      if (event === 'SIGNED_OUT' && !userLogoutRef.current) {
        console.warn('[Auth] oturum istemsiz düştü — kasiyer çıkarılmıyor, çevrimdışı moda geçiliyor')
        setCurrentUser(prev => (prev ? { ...prev, offlineAuth: true } : prev))
        return
      }
      if (event === 'SIGNED_OUT' || !session?.user) {
        userLogoutRef.current = false
        setCurrentUser(null)
        return
      }
      // Gercek bir oturum kuruldu: onceden kalmis "OTURUM SORUNU" uyarisi
      // artik gecersiz. Eskiden yalnizca bir yazma basariyla gidince
      // kalkiyordu; gonderilecek kayit yoksa basarili giristen sonra da
      // ekranda kaliyordu.
      if (event === 'SIGNED_IN' && session?.access_token) {
        noteWriteAccepted()
        setAuthFailure(null)
      }
      // SIGNED_IN / TOKEN_REFRESHED — refresh user profile
      const u = await fetchProfileForUser(session.user)
      if (mounted) setCurrentUser(u)
    })
    return () => { mounted = false; sub?.subscription?.unsubscribe() }
  }, [])

  useEffect(() => {
    const up = () => setIsOnline(true)
    const dn = () => setIsOnline(false)
    window.addEventListener('online',  up)
    window.addEventListener('offline', dn)
    return () => {
      window.removeEventListener('online',  up)
      window.removeEventListener('offline', dn)
    }
  }, [])

  // persistDb() is called from dozens of places outside React and can't
  // set state directly — it pushes failure/recovery through a single
  // module-level subscriber instead. Mirror that into state here so the
  // banner below updates immediately, in both directions.
  useEffect(() => {
    const unsubscribe = onDbWriteFailureChange((failure) => setDbWriteWarning(failure))
    return unsubscribe
  }, [])

  const refreshUnsyncedCount = useCallback(() => {
    if (isDbInitialized()) setUnsyncedCount(getUnsyncedCount())
  }, [])

  const refreshLocalData = useCallback(() => {
    setCategories(getAllCategories())
    setProducts(getAllProducts())
    setIngredients(getAllIngredients())
    setProductVariants(getAllVariantsAll())
    setProductIngredients(getAllProductIngredientsAll())
    setModifiers(getAllModifiers())
    setUnsyncedCount(getUnsyncedCount())
  }, [])

  // After a pull, mirror payments made on other devices into the open
  // tables: refresh paid flags/amounts, and drop groups whose order was
  // completed or cancelled elsewhere.
  const refreshRuntimePaidState = useCallback(() => {
    if (!isDbInitialized()) return
    let actives
    try { actives = getAllActiveOrders() } catch { return }
    const byLocalId = new Map(actives.map(o => [String(o.local_id), o]))
    setRuntimeStates(prev => {
      let changed = false
      const next = {}
      for (const [tid, state] of Object.entries(prev)) {
        const orders = state.orders ?? []
        if (orders.length === 0) { next[tid] = state; continue } // QR-pending tables etc.
        const newOrders = []
        let stateChanged = false
        for (const g of orders) {
          if (!g.persistedOrderId) { newOrders.push(g); continue }
          const o = byLocalId.get(String(g.localId))
          if (!o) { stateChanged = true; continue } // closed/cancelled on another device
          const paidKeys = new Set()
          for (const r of o.items) {
            if (!r.paid) continue
            paidKeys.add(String(r.local_id))
            if (r.remote_id != null) paidKeys.add(String(r.remote_id))
          }
          let groupChanged = (g.paidAmount ?? 0) !== o.totalPaid
          const newItems = g.items.map(i => {
            const paid = paidKeys.has(String(i.id))
            if (!!i.paid !== paid) { groupChanged = true; return { ...i, paid } }
            return i
          })
          if (groupChanged) {
            stateChanged = true
            newOrders.push({ ...g, items: newItems, paidAmount: o.totalPaid })
          } else {
            newOrders.push(g)
          }
        }
        if (newOrders.length === 0) { changed = true; continue } // table fully closed elsewhere
        if (stateChanged) { changed = true; next[tid] = { ...state, orders: newOrders } }
        else next[tid] = state
      }
      return changed ? next : prev
    })
  }, [])

  // ── Fix: a removed order item can resurrect ────────────────────
  // handleRemoveItem (Tables.jsx) updates runtimeStates immediately through
  // the setRuntimeStates this context exposes, but the SQL row is only
  // deleted ~1s later by the debounced materializeOpenTables below. If a
  // sync lands inside that window (any table in the cafe can trigger the
  // realtime channel), mergeActiveOrdersIntoRuntime — additive on purpose,
  // so a genuine remote addition (QR order) still appears — would see the
  // not-yet-deleted DB row and re-add the item the cashier just removed.
  // Wrapping the exposed setter to diff prev/next and remember removed item
  // ids for a few seconds (comfortably longer than the 1s debounce) lets the
  // merge below skip re-adding them, with no Tables.jsx change needed — it
  // already calls this same context setter.
  const RECENTLY_REMOVED_TTL_MS = 8000
  const recentlyRemovedRef = useRef(new Map()) // itemId (string) -> removedAt (ms)

  const isRecentlyRemoved = useCallback((id) => {
    if (id == null) return false
    const ts = recentlyRemovedRef.current.get(String(id))
    return ts != null && (Date.now() - ts) < RECENTLY_REMOVED_TTL_MS
  }, [])

  const trackedSetRuntimeStates = useCallback((update) => {
    setRuntimeStates(prev => {
      const next = typeof update === 'function' ? update(prev) : update
      const now = Date.now()
      for (const [tid, prevState] of Object.entries(prev)) {
        const prevIds = new Set()
        for (const g of prevState.orders ?? []) for (const i of g.items) prevIds.add(String(i.id))
        if (prevIds.size === 0) continue
        const nextState = next[tid]
        const nextIds = new Set()
        if (nextState) for (const g of nextState.orders ?? []) for (const i of g.items) nextIds.add(String(i.id))
        for (const id of prevIds) {
          if (!nextIds.has(id)) recentlyRemovedRef.current.set(id, now)
        }
      }
      // Opportunistic cleanup so the map never grows unbounded across a shift.
      for (const [id, ts] of recentlyRemovedRef.current) {
        if (now - ts > RECENTLY_REMOVED_TTL_MS) recentlyRemovedRef.current.delete(id)
      }
      return next
    })
  }, [])

  // After a pull, additively merge every active order sitting on Supabase
  // into the runtime table state — this is how a table opened by another
  // device (QR, mobile, another desktop) appears here live, without waiting
  // for an app restart. Never removes anything (refreshRuntimePaidState
  // already handles orders closed elsewhere); only appends new groups/items
  // and backfills ids on ones we already know about.
  const mergeActiveOrdersIntoRuntime = useCallback(() => {
    if (!isDbInitialized()) return
    let actives
    try { actives = getAllActiveOrders() } catch { return }
    setRuntimeStates(prev => {
      let changed = false
      const next = { ...prev }
      for (const o of actives) {
        const tid = String(o.table_id)
        const state = next[tid]
        const orders = state?.orders ?? []
        const idx = orders.findIndex(g =>
          g.persistedOrderId === o.id ||
          g.localId === o.local_id ||
          (o.remote_id != null && g.supabaseOrderId === Number(o.remote_id))
        )

        if (idx === -1) {
          // Unknown order — append a freshly hydrated group (creating the
          // table's base state only if it doesn't exist yet)
          const { group, tableState } = hydrateGroupFromActiveOrder(o)
          const base = state ?? tableState
          group.label = `Sipariş ${(base.orders?.length ?? 0) + 1}`
          next[tid] = { ...base, orders: [...(base.orders ?? []), group] }
          changed = true
          continue
        }

        // Known order — backfill ids and append any DB items missing locally
        const g = orders[idx]
        const knownIds = new Set(g.items.map(i => String(i.id)))
        const newItems = []
        for (const r of o.items) {
          if (knownIds.has(String(r.local_id))) continue
          if (r.remote_id != null && knownIds.has(String(r.remote_id))) continue
          // Not yet deleted from disk, but removed on this screen moments ago
          // — don't resurrect it (see the "removed order item" note above).
          if (isRecentlyRemoved(r.local_id) || (r.remote_id != null && isRecentlyRemoved(r.remote_id))) continue
          newItems.push({
            id: r.remote_id != null ? Number(r.remote_id) : r.local_id,
            productId: r.product_id ?? null,
            variantId: r.variant_id ?? null,
            name: r.name,
            unitPrice: r.unit_price,
            qty: r.quantity,
            note: r.note || '',
            addedAt: r.added_at || o.created_at,
            modifiers: r.modifiers,
            paid: r.paid,
          })
        }
        const supabaseOrderId = o.remote_id != null ? Number(o.remote_id) : g.supabaseOrderId
        const persistedOrderId = o.id
        const idsChanged = g.supabaseOrderId !== supabaseOrderId || g.persistedOrderId !== persistedOrderId
        if (!newItems.length && !idsChanged) continue

        const newOrders = [...orders]
        newOrders[idx] = {
          ...g,
          supabaseOrderId,
          persistedOrderId,
          items: newItems.length ? [...g.items, ...newItems] : g.items,
        }
        next[tid] = { ...state, orders: newOrders }
        changed = true
      }
      return changed ? next : prev
    })
  }, [isRecentlyRemoved])

  // Ekran durumunu yerel veritabanindan SIFIRDAN kurar (birlestirmez).
  //
  // mergeActiveOrdersIntoRuntime bilerek yalnizca ekleme yapiyor, hicbir seyi
  // silmiyor. Bu yuzden yerelde artik var olmayan bir masa/siparis ekranda
  // asili kalabiliyor ve ancak uygulama kapanip acilinca temizleniyordu —
  // "sildigim sey geri geliyor, kapat-ac ile duzeliyor" sikayeti buradan
  // geliyor. Bu fonksiyon ayni sifirdan kurulumu uygulamayi kapatmadan yapar.
  const rebuildRuntimeFromDb = useCallback(() => {
    if (!isDbInitialized()) return
    let actives
    try { actives = getAllActiveOrders() } catch { return }

    const next = {}
    for (const o of actives) {
      const tid = String(o.table_id)
      const { group, tableState } = hydrateGroupFromActiveOrder(o)
      const base = next[tid] ?? tableState
      group.label = `Sipariş ${(base.orders?.length ?? 0) + 1}`
      next[tid] = { ...base, orders: [...(base.orders ?? []), group] }
    }
    // Tamamen degistir: DB'de olmayan masa ekranda da kalmaz.
    setRuntimeStates(next)
  }, [])

  // Tek yerden tazeleme: sync sonrasi, syncHealth olay verdiginde ve
  // dakikada bir. Sayac zamana bagli oldugu icin (kuyruk degismese de
  // "5 dakika doldu" anı gelir) periyodik kontrol şart.
  const refreshSyncHealth = useCallback(() => {
    if (!isDbInitialized()) return
    try {
      const count = getUnsyncedCount()
      setUnsyncedCount(count)
      const health = getSyncHealth(count)
      setSyncStuck(health.stuck
        ? { minutes: health.minutes, count: health.count, breakdown: getUnsyncedBreakdown() }
        : null)
    } catch (e) {
      console.warn('[AppContext] senkron sağlığı okunamadı', e)
    }
    setAuthFailure(getAuthFailure())
  }, [])

  useEffect(() => {
    const off = onSyncHealthChange(refreshSyncHealth)
    const t = setInterval(refreshSyncHealth, 60_000)
    return () => { off(); clearInterval(t) }
  }, [refreshSyncHealth])

  // Oturumu her senkron turundan ONCE saglama al.
  //
  // Eskiden buna hic dokunulmuyordu: supabase-js'in kendi otomatik yenileme
  // zamanlayicisina guveniliyordu. O zamanlayici pencere arka plandayken
  // bogulabiliyor (bkz. main.js backgroundThrottling) ve bir kez kacirinca
  // kendiliginde toparlamiyor. Sonuc: uygulama girisli gorunuyor, okuma ve
  // ekleme anon olarak calisiyor, GUNCELLEME VE SILME sessizce reddediliyor.
  // Masalarin kapanmamasinin ve silinenlerin geri gelmesinin kaynagi bu.
  //
  // Sira: gecerli token varsa dokunma → yoksa yenile → o da olmazsa
  // giriste bellege alinan parolayla sessizce yeniden giris yap. Ucu de
  // olmazsa kullaniciya goster. Kasiyerin hicbir sey yapmasi gerekmiyor.
  // Oturum istegi 402/5xx aldiysa bu tur "sunucu ulasilamiyor" sayilir ve
  // geri cekilmeyi besler (bkz. triggerSync'in finally blogu).
  const authServerErrorRef = useRef(false)

  const ensureSession = useCallback(async () => {
    if (!isSupabaseReady) return false
    const yenilendi = (session) => {
      if (!session?.access_token) return false
      noteWriteAccepted()
      setAuthFailure(null)
      return true
    }
    try {
      const { data: sess } = await supabase.auth.getSession()
      const s = sess?.session
      // Son 2 dakikaya girdiyse de yenile — tam sinirda bir push'un
      // yarisinda token'in olmesini istemiyoruz.
      const kalanMs = s?.expires_at ? s.expires_at * 1000 - Date.now() : -1
      if (s?.access_token && kalanMs > 120_000) return true

      const { data: r, error: rErr } = await supabase.auth.refreshSession()
      if (!rErr && yenilendi(r?.session)) {
        console.log('[Auth] oturum yenilendi')
        return true
      }
      if (rErr) console.warn('[Auth] refreshSession başarısız', rErr)
      // Sunucu kilitli ya da ulasilamiyorsa bu bir oturum sorunu DEGIL:
      // parolayla yeniden girisi denemek bosuna istek, "oturum sorunu"
      // uyarisi da yaniltici olur. Geri cekilme bunu ele aliyor.
      if (rErr && isServerUnavailable(rErr)) {
        authServerErrorRef.current = true
        console.warn('[Auth] sunucu ulaşılamıyor — oturum yenileme ertelendi', rErr?.message ?? rErr)
        return false
      }

      const pwd = getLastPassword()
      const email = currentUser?.email
      if (pwd && email) {
        const { data: si, error: siErr } = await supabase.auth.signInWithPassword({ email, password: pwd })
        if (!siErr && yenilendi(si?.session)) {
          console.log('[Auth] oturum bellekteki parolayla sessizce kurtarıldı')
          return true
        }
        if (siErr) console.warn('[Auth] sessiz yeniden giriş başarısız', siErr)
        if (siErr && isServerUnavailable(siErr)) {
          authServerErrorRef.current = true
          console.warn('[Auth] sunucu ulaşılamıyor — sessiz yeniden giriş ertelendi', siErr?.message ?? siErr)
          return false
        }
      }

      noteWriteRejected(
        { code: '42501', message: 'Oturum yenilenemedi — güncelleme ve silme sunucuda reddediliyor' },
        'oturum tazeleme')
      setAuthFailure(getAuthFailure())
      return false
    } catch (e) {
      console.warn('[Auth] oturum tazeleme hatası', e)
      return false
    }
  }, [currentUser])

  // opts.manual: kullanici bastı → geri cekilme beklemesini atla.
  // opts.full:   katalogu da cek (acilis disinda elle senkron, yenile tusu).
  // DIKKAT: onClick={triggerSync} gibi dogrudan baglanirsa ilk arguman
  // React olay nesnesi olur; o yuzden bayraklari === true ile okuyoruz.
  const triggerSync = useCallback(async (opts = {}) => {
    const manual = opts?.manual === true
    const full   = opts?.full === true
    if (!manual && Date.now() < backoffRef.current.until) {
      const kalan = Math.round((backoffRef.current.until - Date.now()) / 1000)
      console.log(`[Sync] sunucu ulaşılamıyor — otomatik tur atlandı, ${kalan} sn sonra tekrar denenecek`)
      return
    }
    if (isSyncingRef.current) {
      pendingResyncRef.current = true
      console.warn('[Sync] ⚠ başka bir sync çalışıyor — bu istek kuyruğa alındı, bitince tekrar denenecek')
      return
    }
    if (!isSupabaseReady) {
      console.warn('[Sync] ⚠ triggerSync atlandı — Supabase yapılandırılmamış')
      return
    }
    // Giris ekranindayken (QR/realtime olayi ya da periyodik tur) senkron
    // CALISMAZ: oturum olmadan ensureSession basarisiz olup "OTURUM SORUNU"
    // uyarisini hazirliyor, kasiyer dogru giris yapsa bile uyarı ekranda
    // kaliyordu. Bekleyen kayitlar yerelde durur, giristen hemen sonraki
    // acilis senkronu (App.jsx) onlari gonderir.
    if (!currentUserRef.current) {
      console.log('[Sync] giriş yapılmamış — tur atlandı')
      return
    }
    const t0 = performance.now()
    const pre = isDbInitialized() ? getUnsyncedCount() : 0
    console.log(`[Sync] ▶ triggerSync başlıyor — bekleyen=${pre}, online=${navigator.onLine}`)

    // KILIT ILK ISTE KAPANIR. FIX (7 Ekim 2026): kilit eskiden asagidaki
    // await ensureSession()'dan SONRA kapaniyordu. ensureSession aga
    // cikabiliyor (token yenileme, sessiz yeniden giris); o beklerken gelen
    // ikinci bir istek kilidi acik bulup AYNI ANDA ikinci bir tur
    // baslatiyordu. Loglarda ayni siparisin 4 ms arayla iki kez PATCH'lendigi
    // goruldu (#2662, #2663). Iki tur ayni bekleyen kaydi birlikte isliyor,
    // birinin cekme adimi digerinin gonderme adimina karisabiliyordu.
    isSyncingRef.current = true
    setIsSyncing(true)
    setSyncLogs([])
    const addLog = (type, text) =>
      setSyncLogs(prev => [...prev, { id: Date.now() + Math.random(), time: new Date(), type, text }])
    addLog('info', `Senkronizasyon başlatıldı (bekleyen=${pre})…`)
    try {
      beginSyncTurn()
      pruneEchoes()
      authServerErrorRef.current = false
      // Yazmalar RLS'e takilmadan once oturumu saglama al (yukariya bak).
      await ensureSession()

      const pushed = await syncToSupabase(addLog)
      console.log('[Sync] push sonucu →', pushed)
      await pullFromSupabase(addLog, { catalog: full })
      refreshLocalData()
      refreshRuntimePaidState()
      mergeActiveOrdersIntoRuntime()
      const post = isDbInitialized() ? getUnsyncedCount() : 0
      refreshSyncHealth()
      setLastSyncAt(new Date())
      addLog('info', `Senkronizasyon tamamlandı. Kalan bekleyen=${post}`)
      console.log(`[Sync] ✓ bitti — ${Math.round(performance.now() - t0)}ms, kalan bekleyen=${post}`)
    } catch (e) {
      console.error('[Sync] ✗ triggerSync hata', e)
      addLog('error', 'Senkronizasyon hatası: ' + (e.message ?? String(e)))
    } finally {
      // Geri cekilme: bu turda sunucu ulasilamaz hatasi aldiysak bir sonraki
      // otomatik turu artan aralikla ertele; temiz bir tur sayaci sifirlar.
      const sunucuYok = serverErrorsInTurn() > 0 || authServerErrorRef.current
      if (sunucuYok) {
        const f = backoffRef.current.failures + 1
        const bekle = SYNC_BACKOFF_STEPS_MS[Math.min(f - 1, SYNC_BACKOFF_STEPS_MS.length - 1)]
        const since = backoffRef.current.since || Date.now()
        backoffRef.current = { failures: f, until: Date.now() + bekle, since }
        setServerDown({ since, retryAt: Date.now() + bekle })
        console.warn(`[Sync] sunucu ulaşılamıyor (${f}. ardışık tur) — ${Math.round(bekle / 1000)} sn geri çekiliniyor`)
      } else if (backoffRef.current.failures > 0) {
        backoffRef.current = { failures: 0, until: 0, since: 0 }
        setServerDown(null)
        console.log('[Sync] sunucu yeniden ulaşılabilir — normal senkron sürüyor')
      }
      isSyncingRef.current = false
      setIsSyncing(false)
      if (pendingResyncRef.current) {
        pendingResyncRef.current = false
        console.log('[Sync] ↻ kuyruğa alınmış sync isteği yeniden çalıştırılıyor')
        setTimeout(() => triggerSync(), 0)
      }
    }
  }, [refreshLocalData, refreshRuntimePaidState, mergeActiveOrdersIntoRuntime, refreshSyncHealth, ensureSession])

  const syncIfOnline = useCallback((reason = '?') => {
    console.log(`[Sync] syncIfOnline çağrıldı (sebep=${reason}) — isOnline=${navigator.onLine}, supabaseReady=${isSupabaseReady}`)
    if (!navigator.onLine) {
      console.log('[Sync] syncIfOnline atlandı — offline')
      return
    }
    triggerSync()
  }, [triggerSync])

  // Reconnection: the online event alone only flips the banner — actually
  // push the queue + pull fresh data as soon as the network is back.
  useEffect(() => {
    const onReconnect = () => syncIfOnline('reconnect')
    window.addEventListener('online', onReconnect)
    return () => window.removeEventListener('online', onReconnect)
  }, [syncIfOnline])

  // An offline-authed session was only verified against a local PBKDF2 hash
  // — it has no real Supabase JWT, so pushes would be rejected by RLS. As
  // soon as the connection returns, try to establish a real session: first
  // a plain refresh (covers "was already logged in, just went offline
  // briefly"), then a real sign-in using the password kept in memory from
  // the offline login form. Never logs the user out on failure — they keep
  // working offline-style and the 60s periodic sync will retry.
  useEffect(() => {
    const onReconnect = async () => {
      if (!currentUser?.offlineAuth || !isSupabaseReady) return
      try {
        const { data: refreshed, error: refreshErr } = await supabase.auth.refreshSession()
        if (refreshErr) console.warn('[Auth] offline→online refreshSession hata', refreshErr)
        let session = refreshed?.session ?? null
        if (!session) {
          const pwd = getLastPassword()
          if (pwd) {
            const { data: signInData, error: signInErr } = await supabase.auth.signInWithPassword({
              email: currentUser.email,
              password: pwd,
            })
            if (signInErr) console.warn('[Auth] offline→online signInWithPassword hata', signInErr)
            else session = signInData?.session ?? null
          }
        }
        if (session?.user) {
          const u = await fetchProfileForUser(session.user) // no offlineAuth flag — real session recovered
          setCurrentUser(u)
          console.log('[Auth] offline oturum online kurtarıldı, senkronizasyon tetikleniyor')
          syncIfOnline('offline-auth-recovered')
        } else {
          console.warn('[Auth] offline oturum online kurtarılamadı — çevrimdışı çalışmaya devam ediliyor')
        }
      } catch (e) {
        console.warn('[Auth] offline→online re-auth hata', e)
      }
    }
    window.addEventListener('online', onReconnect)
    return () => window.removeEventListener('online', onReconnect)
  }, [currentUser, syncIfOnline])

  // Periodic re-sync: retries failed pushes and picks up remote changes even
  // if no realtime event or local CRUD ever fires (e.g. RLS-empty first pull).
  useEffect(() => {
    if (!dbReady || dbError) return
    const t = setInterval(() => {
      if (initialSyncRanRef.current) syncIfOnline('interval')
    }, PERIODIC_SYNC_MS)
    return () => clearInterval(t)
  }, [dbReady, dbError, syncIfOnline])

  // Always-on realtime: orders/order_items/payments/payment_items changing on
  // Supabase (QR, mobile, another desktop) debounce into a single
  // triggerSync so the pull-driven merge above picks them up quickly without
  // polling. Payments/payment_items used to be subscribed per-page in
  // Tables.jsx — moved here so payment updates propagate app-wide, even when
  // the Tables page isn't mounted.
  useEffect(() => {
    if (!isSupabaseReady) return
    let t = null
    const debounced = () => {
      if (t) clearTimeout(t)
      t = setTimeout(() => {
        t = null
        if (navigator.onLine) triggerSync()
      }, 1000)
    }
    debounced.cancel = () => { if (t) { clearTimeout(t); t = null } }

    // Kendi push'umuzun yankisiysa tur baslatma — bkz. src/lib/syncEcho.js.
    // Baska cihazdan (QR, mobil) gelen degisiklik buradan gecmez, aninda
    // senkron tetikler.
    const onChange = (payload) => {
      const row = payload?.new && Object.keys(payload.new).length ? payload.new : payload?.old
      const id = payload?.table === 'payment_items' ? row?.order_item_id : row?.id
      if (isOwnEcho(payload?.table, id)) return
      debounced()
    }

    const ch = supabase
      .channel('desktop-orders-realtime')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'orders' }, onChange)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'orders' }, onChange)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_items' }, onChange)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'order_items' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payments' }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'payment_items' }, onChange)
      .subscribe()

    return () => { debounced.cancel(); supabase.removeChannel(ch) }
  }, [triggerSync])

  // ── Init DB on mount ───────────────────────────────────────────
  useEffect(() => {
    initDb().then(() => {
      setTableDefs(getAllTableDefs())
      setCategories(getAllCategories())
      setProducts(getAllProducts())
      setIngredients(getAllIngredients())
      setProductVariants(getAllVariantsAll())
      setProductIngredients(getAllProductIngredientsAll())
      setModifiers(getAllModifiers())
      setUnsyncedCount(getUnsyncedCount())
      // Rebuild open tables from materialized active orders so a table with
      // partial payments survives an app restart (paid flags included).
      // Tables that never had a partial payment stay in-memory-only as before.
      try {
        const actives = getAllActiveOrders()
        if (actives.length) {
          const hydrated = {}
          for (const o of actives) {
            const { group, tableState } = hydrateGroupFromActiveOrder(o)
            const t = hydrated[o.table_id] ?? tableState
            group.label = `Sipariş ${t.orders.length + 1}`
            t.orders.push(group)
            hydrated[o.table_id] = t
          }
          setRuntimeStates(hydrated)
          console.log(`[AppContext] ${actives.length} aktif sipariş geri yüklendi (kısmi ödemeli masalar)`)
        }
      } catch (e) {
        console.warn('[AppContext] aktif sipariş geri yükleme hatası', e)
      }
      const initWarning = getDbInitWarning()
      if (initWarning) {
        console.error('[AppContext] Veritabanı kurtarma uyarısı:', initWarning)
        setDbRecoveryWarning(initWarning)
      }
      setDbReady(true)
    }).catch(err => {
      console.error('[AppContext] DB init failed', err)
      setDbError(err.message ?? 'Veritabanı başlatılamadı')
      setDbReady(true)
      setIsSyncing(false)
    })
  }, [])

  // ── Initial sync — gated on BOTH the local DB and the auth session ──
  // Running the first pull before the Supabase session is restored returns
  // zero rows under RLS, which looked like "products never arrive on a
  // fresh install". Guarded via isSyncingRef so a user-triggered
  // syncIfOnline can't race it (it gets queued instead).
  useEffect(() => {
    if (!dbReady || dbError || !authReady || initialSyncRanRef.current) return
    if (!isDbInitialized()) return
    initialSyncRanRef.current = true
    ;(async () => {
      isSyncingRef.current = true
      setIsSyncing(true)
      try {
        await syncToSupabase()
        await pullFromSupabase()
        // One-time merge of duplicates created by the old local_id-only push.
        // Runs after the pull so remote copies are present and get tombstoned;
        // the deletes reach Supabase on the next sync pass.
        const deduped = await dedupeSyncedEntities()
        if (deduped && (deduped.categories || deduped.ingredients)) {
          console.log(`[AppContext] duplicate temizliği: ${deduped.categories} kategori, ${deduped.ingredients} malzeme birleştirildi`)
          pendingResyncRef.current = true
        }
        refreshLocalData()
        refreshRuntimePaidState()
        mergeActiveOrdersIntoRuntime()
      } catch (e) {
        console.error('[AppContext] açılış senkronizasyonu hata verdi', e)
      } finally {
        isSyncingRef.current = false
        setIsSyncing(false)
        if (pendingResyncRef.current) {
          pendingResyncRef.current = false
          setTimeout(() => triggerSync(), 0)
        }
      }
    })()
  }, [dbReady, dbError, authReady, refreshLocalData, refreshRuntimePaidState, mergeActiveOrdersIntoRuntime, triggerSync])

  // ── Persist every open table (debounced) ───────────────────────
  // Any change to the open tables is materialized into sql.js ~1s later so a
  // crash or restart can't lose an open table — hydration on the next launch
  // rebuilds all of them, not just partially-paid ones. Orders whose group
  // was removed from the UI with nothing paid are cleaned up so they don't
  // resurrect as ghost tables.
  //
  // Pulled out into its own function (rather than inlined in the debounce
  // effect below) so the exact same materialize+persist work can also be run
  // immediately — and awaited — from the before-quit flush handler, instead
  // of duplicating the body.
  const materializeOpenTables = useCallback(async () => {
    if (!isDbInitialized()) return
    try {
      const liveGroupIds = new Set()
      for (const [tidStr, state] of Object.entries(runtimeStates)) {
        const tableId = Number(tidStr)
        const groups = state.orders ?? []
        const discount = state.discount?.amount ?? 0
        const allSub = groups.reduce((s, g) => s + groupSubtotal(g.items), 0)
        for (const g of groups) {
          liveGroupIds.add(String(g.localId))
          if (!g.items?.length) continue
          const gSub = groupSubtotal(g.items)
          const gDiscount = allSub > 0 ? discount * (gSub / allSub) : 0
          const gTotal = Math.round((gSub - gDiscount) * 100) / 100
          // Grup basina ayri try: tek bir sorunlu grup eskiden TUM turu
          // durduruyordu — ondan sonra gelen masalar diske yazilmiyor,
          // asagidaki temizlik dongusu hic calismiyordu.
          try {
            await ensurePersistedActiveOrder({
              tableId,
              tableName: tableDefs.find(td => td.id === tableId)?.name ?? '',
              waiterName: state.waiter && state.waiter !== '—' ? state.waiter : null,
              groupLocalId: g.localId,
              supabaseOrderId: g.supabaseOrderId ?? null,
              items: g.items,
              total: gTotal,
              guestLabel: g.guestLabel ?? null,
            })
          } catch (e) {
            console.warn(`[AppContext] masa ${tableId} grup ${g.localId} kalıcılaştırılamadı`, e)
          }
        }
      }
      for (const o of getAllActiveOrders()) {
        if (liveGroupIds.has(String(o.local_id)) || o.totalPaid > 0) continue
        // remote_id bos olsa bile o an bir senkron turu bu satiri gonderiyor
        // olabilir: silersek yanit gelince sunucuda 'active' bir yetim kalir
        // ve sonraki cekmede masa geri gelir. Senkron surerken silmek yerine
        // iptal isaretle; tur bitince iptal de sunucuya gider.
        if (o.remote_id == null && !isSyncingRef.current) {
          await deleteActiveOrderCascade(o.id) // never left this device — no trace needed
        } else {
          await setOrderStatus(o.id, 'cancelled') // propagates to Supabase on next push
        }
      }
      // A local change just got materialized — push it out promptly instead
      // of waiting for the 60s periodic re-sync.
      if (navigator.onLine && isSupabaseReady && isDbInitialized() && getUnsyncedCount() > 0) {
        syncIfOnline('local-change')
      }
    } catch (e) {
      console.warn('[AppContext] açık masalar kalıcılaştırılamadı', e)
    }
  }, [runtimeStates, tableDefs, syncIfOnline])

  // Always holds the latest materializeOpenTables — read by the flush
  // handler below, which is registered once on mount and would otherwise
  // close over a stale (initial) runtimeStates/tableDefs.
  const materializeRef = useRef(materializeOpenTables)
  useEffect(() => { materializeRef.current = materializeOpenTables }, [materializeOpenTables])

  // Holds the pending debounce timer id so the flush handler can cancel it
  // and run the same work immediately instead of racing it.
  const persistTimerRef = useRef(null)

  useEffect(() => {
    if (!dbReady || dbError) return
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null
      materializeOpenTables()
    }, 1000)
    return () => {
      clearTimeout(persistTimerRef.current)
      persistTimerRef.current = null
    }
  }, [dbReady, dbError, materializeOpenTables])

  // ── Flush the pending debounced write before Electron quits ────
  // main.js holds app quit at 'before-quit', sends 'flush-before-quit', and
  // waits (up to 3s) for the ack sent here. Cancel the pending debounce timer
  // (it would otherwise run redundantly a moment later) and run+await the
  // same materialize function the timer uses, then ack. Safe to fire with
  // nothing pending — materializeOpenTables() is a no-op-ish pass in that case.
  useEffect(() => {
    const unsubscribe = window.electronAPI?.lifecycle?.onFlushBeforeQuit?.(async () => {
      try {
        if (persistTimerRef.current) {
          clearTimeout(persistTimerRef.current)
          persistTimerRef.current = null
        }
        await materializeRef.current()
      } catch (e) {
        console.error('[AppContext] before-quit flush hata verdi', e)
      } finally {
        window.electronAPI?.lifecycle?.ackFlushBeforeQuit?.()
      }
    })
    return () => { if (typeof unsubscribe === 'function') unsubscribe() }
  }, [])

  // ── Nightly maintenance reload (renderer-side approval) ─────────
  // main.js sends this at 05:00 local and ONLY reloads if we call back
  // approveMaintenanceReload(); if no approval arrives within 60s it skips
  // and retries in 30 minutes, so declining here is always safe. Approve
  // only when it's genuinely safe: no open table with items, no sync in
  // flight, and no unsynced work sitting local that would be better pushed
  // first. win.reload() does NOT fire the window 'close' event, so the
  // before-quit flush above never runs on this path — the pending debounce
  // must be cancelled and materializeOpenTables() run+awaited here before
  // approving, exactly like the before-quit handler does. Approving without
  // flushing first would reintroduce the data-loss bug this change set
  // exists to fix.
  useEffect(() => {
    const unsubscribe = window.electronAPI?.lifecycle?.onMaintenanceReloadRequest?.(async () => {
      try {
        const hasOpenTables = Object.values(runtimeStatesRef.current).some(state =>
          (state.orders ?? []).some(g => (g.items?.length ?? 0) > 0)
        )
        const hasUnsynced = isDbInitialized() && getUnsyncedCount() > 0
        if (hasOpenTables || isSyncingRef.current || hasUnsynced) {
          console.log(`[AppContext] Gece bakım yeniden başlatması ertelendi — açıkMasa=${hasOpenTables}, senkronizasyonDevamEdiyor=${isSyncingRef.current}, bekleyenVeri=${hasUnsynced}`)
          return
        }
        if (persistTimerRef.current) {
          clearTimeout(persistTimerRef.current)
          persistTimerRef.current = null
        }
        await materializeRef.current()
        console.log('[AppContext] Gece bakım yeniden başlatması onaylandı')
        window.electronAPI?.lifecycle?.approveMaintenanceReload?.()
      } catch (e) {
        console.error('[AppContext] Gece bakım yeniden başlatma kontrolü hata verdi — onaylanmadı', e)
      }
    })
    return () => { if (typeof unsubscribe === 'function') unsubscribe() }
  }, [])

  // If the user signs in after the initial sync already ran (getSession
  // timeout path or manual login), re-sync so RLS-gated data arrives
  // without an app restart.
  const prevUserIdRef = useRef(null)
  useEffect(() => {
    const uid = currentUser?.id ?? null
    if (uid && !prevUserIdRef.current && initialSyncRanRef.current && dbReady && !dbError) {
      syncIfOnline('auth-restored')
    }
    prevUserIdRef.current = uid
  }, [currentUser, dbReady, dbError, syncIfOnline])

  // ── Ensure DB is ready (handles HMR resets and failed init) ───
  const ensureDb = useCallback(async () => {
    if (!isDbInitialized()) {
      await initDb()
      setTableDefs(getAllTableDefs())
      setCategories(getAllCategories())
      setProducts(getAllProducts())
      setIngredients(getAllIngredients())
      setProductVariants(getAllVariantsAll())
      setDbError(null)
    }
  }, [])

  // ── table_defs actions (LOCAL ONLY) ───────────────────────────
  const addTableDef = useCallback(async (name) => {
    try {
      await ensureDb()
      const row = await insertTableDef(name)
      setTableDefs(getAllTableDefs())
      return row
    } catch (err) {
      console.error('[AppContext] addTableDef failed', err)
      throw err
    }
  }, [ensureDb])

  const editTableDef = useCallback(async (id, name) => {
    try {
      await ensureDb()
      await updateTableDef(id, name)
      setTableDefs(getAllTableDefs())
    } catch (err) {
      console.error('[AppContext] editTableDef failed', err)
      throw err
    }
  }, [ensureDb])

  const removeTableDef = useCallback(async (id) => {
    try {
      await ensureDb()
      await deleteTableDef(id)
      setTableDefs(getAllTableDefs())
    } catch (err) {
      console.error('[AppContext] removeTableDef failed', err)
      throw err
    }
  }, [ensureDb])

  // ── categories actions (LOCAL + future SUPABASE) ──────────────
  const addCategory = useCallback(async (fields) => {
    try {
      await ensureDb()
      const row = await insertCategory(fields)
      setCategories(getAllCategories())
      refreshUnsyncedCount()
      syncIfOnline('addCategory')
      console.log(`[AppContext] ✓ Category added: "${fields.name}" (id:${row?.id})`)
      return row
    } catch (err) {
      console.error('[AppContext] addCategory failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  const editCategory = useCallback(async (id, fields) => {
    try {
      await ensureDb()
      await updateCategory(id, fields)
      setCategories(getAllCategories())
      refreshUnsyncedCount()
      syncIfOnline('editCategory')
      console.log(`[AppContext] ✓ Category updated: "${fields.name}" (id:${id})`)
    } catch (err) {
      console.error('[AppContext] editCategory failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  const removeCategory = useCallback(async (id) => {
    try {
      await ensureDb()
      await deleteCategory(id)
      setCategories(getAllCategories())
      refreshUnsyncedCount()
      syncIfOnline('removeCategory')
      console.log(`[AppContext] ✓ Category deleted (id:${id})`)
    } catch (err) {
      console.error('[AppContext] removeCategory failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  // ── products actions (LOCAL + SUPABASE) ───────────────────────
  const saveProduct = useCallback(async (data) => {
    try {
      await ensureDb()
      await upsertProduct(data)
      setProducts(getAllProducts())
      refreshUnsyncedCount()
      syncIfOnline('saveProduct')
      console.log(`[AppContext] ✓ Product saved: "${data.name}" ₺${data.price} (id:${data.id ?? 'new'})`)
    } catch (err) {
      console.error('[AppContext] saveProduct failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  const removeProduct = useCallback(async (id) => {
    try {
      await ensureDb()
      const imageUrl = await deleteProduct(id)
      if (imageUrl && imageUrl.startsWith('/products/')) {
        window.electronAPI?.images?.deleteFile(imageUrl)
        const filename = imageUrl.replace('/products/', '')
        deleteProductImage(filename).catch(() => {})
      }
      setProducts(getAllProducts())
      refreshUnsyncedCount()
      syncIfOnline('removeProduct')
      console.log(`[AppContext] ✓ Product deleted (id:${id})`)
    } catch (err) {
      console.error('[AppContext] removeProduct failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  // ── ingredients actions ───────────────────────────────────────
  const saveIngredient = useCallback(async (data) => {
    try {
      await ensureDb()
      await upsertIngredient(data)
      setIngredients(getAllIngredients())
      refreshUnsyncedCount()
      syncIfOnline('saveIngredient')
    } catch (err) {
      console.error('[AppContext] saveIngredient failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  const removeIngredient = useCallback(async (id) => {
    try {
      await ensureDb()
      await deleteIngredient(id)
      setIngredients(getAllIngredients())
      refreshUnsyncedCount()
      syncIfOnline('removeIngredient')
    } catch (err) {
      console.error('[AppContext] removeIngredient failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  // ── product variant actions ───────────────────────────────────
  const saveVariants = useCallback(async (productId, variants) => {
    try {
      await ensureDb()
      await replaceVariants(productId, variants)
      setProductVariants(getAllVariantsAll())
    } catch (err) {
      console.error('[AppContext] saveVariants failed', err)
      throw err
    }
  }, [ensureDb])

  const saveProductIngredients = useCallback(async (productId, rows) => {
    try {
      await ensureDb()
      await replaceProductIngredients(productId, rows)
      setProductIngredients(getAllProductIngredientsAll())
    } catch (err) {
      console.error('[AppContext] saveProductIngredients failed', err)
      throw err
    }
  }, [ensureDb])

  // ── modifiers actions (LOCAL + SUPABASE) ──────────────────────
  const saveModifier = useCallback(async (data) => {
    try {
      await ensureDb()
      const id = await upsertModifier(data)
      setModifiers(getAllModifiers())
      refreshUnsyncedCount()
      syncIfOnline('saveModifier')
      return id
    } catch (err) {
      console.error('[AppContext] saveModifier failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  const removeModifier = useCallback(async (id) => {
    try {
      await ensureDb()
      await deleteModifier(id)
      setModifiers(getAllModifiers())
      refreshUnsyncedCount()
      syncIfOnline('removeModifier')
    } catch (err) {
      console.error('[AppContext] removeModifier failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  // Toggle whether a product opts out of an inherited category modifier.
  const setModifierExcluded = useCallback(async (productId, modifierId, excluded) => {
    try {
      await ensureDb()
      await setProductModifierExclude(productId, modifierId, excluded)
      refreshUnsyncedCount()
      syncIfOnline('setModifierExcluded')
    } catch (err) {
      console.error('[AppContext] setModifierExcluded failed', err)
      throw err
    }
  }, [ensureDb, refreshUnsyncedCount, syncIfOnline])

  // Resolve effective modifier list for a product (category-inherited minus
  // excluded, plus product-specific). Pure read — caller passes categoryId
  // from the product to avoid an extra lookup here.
  const effectiveModifiersForProduct = useCallback((productId, categoryId) => {
    if (!isDbInitialized()) return []
    return getEffectiveModifiersForProduct(productId, categoryId)
  }, [modifiers])

  const productModifierExcludes = useCallback((productId) => {
    if (!isDbInitialized()) return []
    return getProductModifierExcludes(productId)
  }, [modifiers])

  const setPointRatePersist = useCallback((value) => {
    const n = Number(String(value).replace(',', '.'))
    const clamped = Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 1
    localStorage.setItem('san-lucas-point-rate', String(clamped))
    setPointRate(clamped)
  }, [])

  const resetAllData = useCallback(async () => {
    await ensureDb()
    await clearAllDataExceptTables()
    setRuntimeStates({}) // open tables reference deleted rows — drop them too
    refreshLocalData()
  }, [ensureDb, refreshLocalData])

  const resetOnlineData = useCallback(async () => {
    await resetSupabaseData()
    await ensureDb()
    await clearAllDataExceptTables()
    setRuntimeStates({})
    refreshLocalData()
  }, [ensureDb, refreshLocalData])

  // ── Reopen a closed order (Kapananlar page) ───────────────────
  // Correction mode cancels + restores stock/payments on the original order;
  // "new order" mode leaves it untouched. Either way the selected items land
  // as a fresh runtime group on the target table — the debounced persister
  // above (not called directly here) materializes it into sql.js.
  const reopenClosedOrder = useCallback(async ({ orderId, selectedItemIds, mode, targetTableId }) => {
    try {
      await ensureDb()
      const group = await reopenOrder({ orderId, selectedItemIds, mode })
      setRuntimeStates(prev => {
        const existing = prev[targetTableId]
        const base = existing ?? {
          status: 'occupied',
          type: 'normal',
          openTime: new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' }),
          openedAt: new Date().toISOString(),
          waiter: '—',
          orders: [],
        }
        const orders = base.orders ?? []
        const labeledGroup = { ...group, label: `Sipariş ${orders.length + 1}` }
        return {
          ...prev,
          [targetTableId]: { ...base, status: 'occupied', orders: [...orders, labeledGroup] },
        }
      })
      refreshLocalData()
      syncIfOnline('reopen')
    } catch (err) {
      console.error('[AppContext] reopenClosedOrder failed', err)
      throw err
    }
  }, [ensureDb, refreshLocalData, syncIfOnline])

  return (
    <AppContext.Provider value={{
      dbReady, dbError, dbRecoveryWarning, dbWriteWarning,
      // Table defs (local only)
      tableDefs, addTableDef, editTableDef, removeTableDef,
      // Categories (local + cloud)
      categories, addCategory, editCategory, removeCategory,
      // Products (local + cloud)
      products, saveProduct, removeProduct,
      // Ingredients (local + cloud)
      ingredients, saveIngredient, removeIngredient,
      // Product variants
      productVariants, saveVariants,
      // Product ingredients (direct recipe)
      productIngredients, saveProductIngredients,
      // Modifiers (category- or product-scoped priced extras)
      modifiers, saveModifier, removeModifier,
      setModifierExcluded, productModifierExcludes,
      effectiveModifiersForProduct,
      // Sync
      isSyncing, lastSyncAt, unsyncedCount, triggerSync, refreshUnsyncedCount, isOnline,
      syncStuck, authFailure, refreshSyncHealth, serverDown,
      // Ekran durumunu DB'den sifirdan kurar — Masalar sayfasindaki yenile butonu
      rebuildRuntimeFromDb,
      // Reset
      resetAllData, resetOnlineData,
      // Reopen a closed order (correction / new order)
      reopenClosedOrder,
      // Sync logs
      syncLogs,
      // Loyalty points
      pointRate, setPointRatePersist,
      // Active table orders (persists across navigation). Wrapped so a
      // locally-removed item can't be resurrected by a merge landing inside
      // the ~1s materialize debounce — see the note above mergeActiveOrdersIntoRuntime.
      runtimeStates, setRuntimeStates: trackedSetRuntimeStates,
      // Auth
      currentUser, loginUser, logoutUser, authReady,
    }}>
      {children}
    </AppContext.Provider>
  )
}

// eslint-disable-next-line react-refresh/only-export-components -- context provider + hook are co-located by design
export function useApp() {
  return useContext(AppContext)
}
