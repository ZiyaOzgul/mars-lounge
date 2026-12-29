import { useState, useEffect, useCallback, useRef } from 'react'
import { useApp } from '../../context/AppContext.jsx'
import {
  saveCompletedOrder,
  ensurePersistedActiveOrder, getPaidItemIds, getOrderTotalPaid,
  setOrderStatus, consumeIngredients, moveOrderToTable, completeActiveOrder,
  getAllActiveOrders, deleteActiveOrderCascade, hasActiveOrderForGroup,
  getDayClosures, insertDayClosure,
  isDbInitialized,
  getAllTableLabels,
  getStaffUidByName,
  setTableLabel as persistTableLabel,
  clearTableLabel as persistClearTableLabel,
  setOrderGuestLabel as persistOrderGuestLabel,
} from '../../lib/localDb.js'
import { hoursSinceLastClosure } from '../../lib/businessDay.js'
import { PAYMENT_TOLERANCE } from '../../lib/money.js'
import ConfirmModal from '../../components/ConfirmModal/ConfirmModal.jsx'
import { addPayments } from '../../lib/orderOperations.js'
import { supabase, isSupabaseReady } from '../../lib/supabase.js'
import { playAlertSound } from '../../lib/alertSound.js'
import { idleMinutes as computeIdleMinutes } from '../../lib/tableActivity.js'
import TableCard from '../../components/TableCard/TableCard.jsx'
import OrderPanel from '../../components/OrderPanel/OrderPanel.jsx'
import PaymentModal from '../../components/PaymentModal/PaymentModal.jsx'
import QRApprovalModal from '../../components/QRApprovalModal/QRApprovalModal.jsx'
import './Tables.css'


// Kaçırılan QR siparişlerini yakalama turu. Realtime asıl yol; bu yalnızca
// soket sessizce koptuğunda devreye giren emniyet ağı.
const PENDING_SWEEP_MS = 45_000

// Son gün bitirmeden bu kadar saat geçtiyse bilgilendirme gösterilir.
const CLOSURE_REMINDER_HOURS = 24

// Kapatma akisinda kasiyeri bekletebilecek uzak istekler icin ust sinir.
// Internet "bagli ama calismiyor" durumundayken (modem WAN'i dustu, Wi-Fi
// bagli) fetch dakikalarca asili kalabiliyor; odeme ekrani "Isleniyor"da
// takiliyordu (bkz. orderOperations.js addPayments notu).
const REMOTE_TIMEOUT_MS = 10_000

// Masa kapandi — sunucuda baska aktif siparis yoksa masayi bosalt.
// ARKA PLANDA calisir, kasiyeri beklemez; basarisizlik yalnizca loglanir
// (masanin sunucudaki doluluk bayragi yalnizca bilgi amacli).
// closedRemoteIds: az once kapatilan siparisler. Onlarin "tamamlandi"
// durumu sunucuya henuz ulasmamis olabilir; sayima katilmazlar.
function freeTableRemotely(tableId, closedRemoteIds = []) {
  if (!isSupabaseReady) return
  void (async () => {
    try {
      let q = supabase.from('orders').select('id').eq('table_id', tableId).eq('status', 'active')
      const ids = closedRemoteIds.filter(id => id != null).map(Number)
      if (ids.length) q = q.not('id', 'in', `(${ids.join(',')})`)
      const { data: rem, error } = await q.limit(1).abortSignal(AbortSignal.timeout(REMOTE_TIMEOUT_MS))
      if (error) throw error
      if (!rem?.length) {
        await supabase.from('tables').update({ status: 'empty' }).eq('id', tableId)
          .abortSignal(AbortSignal.timeout(REMOTE_TIMEOUT_MS))
      }
    } catch (e) {
      console.warn('[Tables] masa durumu sunucuda güncellenemedi (kasiyeri etkilemez)', e)
    }
  })()
}

function getLiveTime() {
  return new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })
}

function modSum(modifiers) {
  if (!modifiers?.length) return 0
  return modifiers.reduce((s, m) => s + (Number(m.priceDelta) || 0) * (Number(m.quantity) || 1), 0)
}

function groupSubtotal(items) {
  return (items ?? []).reduce((s, i) => s + i.qty * (i.unitPrice + modSum(i.modifiers)), 0)
}

// FIX 2 — bir masaya sabit ₺ indirim uygulandıktan sonra ürün silinir/adet
// azaltılırsa ara toplam küçülebilir; indirim tutarı buna göre yeniden
// sınırlandırılmazsa toplam sıfıra (hatta altına) düşebiliyordu (₺140'lık
// ürün ₺0 karşılığında kapanıyordu). DiscountEditor giriş anında aynı kuralı
// uyguluyor (amount < subtotal, kesin küçük) — burada da aynı kuralı koruyup
// ödenmemiş ürün varken toplamın asla sıfıra inmemesini garanti ediyoruz.
// Tek yetkili nokta burası: OrderPanel ve PaymentModal ikisi de yalnızca
// table.discount.amount'u okuyor, biz burada zaten sınırlanmış değeri
// yazıyoruz — ayrı ayrı yamamaya gerek kalmıyor, makbuz da (receipt.js)
// aynı okunan değeri kullandığı için otomatik tutarlı kalıyor.
function clampDiscountToSubtotal(discount, subtotal, existingNotice) {
  if (!discount || !(Number(discount.amount) > 0)) {
    return { discount, notice: existingNotice ?? null }
  }
  // Kuruş hassasiyetinde en az 0.01 borç kalsın — tam subtotal'e eşitlemek
  // aynı hatayı (toplam sıfır) yeniden üretir.
  const maxAllowed = Math.max(0, Math.round((subtotal - 0.01) * 100) / 100)
  if (discount.amount <= maxAllowed) {
    return { discount, notice: existingNotice ?? null }
  }
  // Bildirimdeki "önceki tutar" hep kasiyerin girdiği ORİJİNAL değeri
  // göstersin — art arda küçülmelerde ara adımları değil.
  const from = existingNotice?.from ?? discount.amount
  const notice = { from, to: maxAllowed }
  return {
    discount: maxAllowed > 0 ? { ...discount, amount: maxAllowed } : null,
    notice,
  }
}

function Tables() {
  const { tableDefs, triggerSync, isOnline, runtimeStates, setRuntimeStates, currentUser, logoutUser,
          rebuildRuntimeFromDb } = useApp()
  const [clock,          setClock]          = useState(getLiveTime)
  const [nowTs,          setNowTs]          = useState(() => Date.now())
  const [selectedTableId, setSelectedTableId] = useState(null)
  const [paymentTable,   setPaymentTable]   = useState(null)
  const [paymentOrder,   setPaymentOrder]   = useState(null)
  const [qrTable,        setQrTable]        = useState(null)
  const [qrQueue,        setQrQueue]        = useState([])
  const [profileOpen,    setProfileOpen]    = useState(false)
  const [tableFilter,    setTableFilter]    = useState('all') // 'all' | 'open'
  const [lowStockAlerts, setLowStockAlerts] = useState([])
  const [refreshing,     setRefreshing]     = useState(false)
  const [closures,       setClosures]       = useState([])
  const [endDayOpen,     setEndDayOpen]     = useState(false)
  const [endingDay,      setEndingDay]      = useState(false)
  // Hatırlatma yalnızca kapatılana kadar görünür; her açılışta yeniden değerlendirilir.
  const [reminderDismissed, setReminderDismissed] = useState(false)
  // FEATURE — "Masayı İptal Et": onay bekleyen hedef (tüm masa ya da tek grup).
  const [cancelTarget,   setCancelTarget]   = useState(null)
  const [cancelling,     setCancelling]     = useState(false)
  // Masaya verilen geçici adlar: { [tableId]: "Ziya" } — bkz. table_labels
  const [tableLabels,    setTableLabels]    = useState({})
  // FIX 3 — ödeme akışı: masa bazlı çift-gönderim kilidi + görünür hata.
  // Ref eşzamanlı (senkron) kontrol için — aynı tık anında iki kez çağrılmayı
  // React state güncellemesinin render'a yansımasını beklemeden engeller.
  const payingTableIdsRef = useRef(new Set())
  const [payingTableIds, setPayingTableIds] = useState(() => new Set())
  const [paymentError,   setPaymentError]   = useState(null) // { tableId, message } | null

  useEffect(() => {
    const timer = setInterval(() => { setClock(getLiveTime()); setNowTs(Date.now()) }, 1000)
    return () => clearInterval(timer)
  }, [])

  // Payments/payment_items realtime moved to AppContext's always-on
  // 'desktop-orders-realtime' channel so payment updates propagate app-wide,
  // not just while this page is mounted.

  // Ekrani yerel veritabanindan sifirdan kurar, sonra senkron turu calistirir.
  // Amac: "sildigim siparis geri geliyor, ancak kapat-ac ile duzeliyor"
  // durumunu uygulamayi kapatmadan cozmek. Once DB'den yeniden kurulur (ekranda
  // asili kalmis kayitlar boylece temizlenir), ardindan senkron son durumu
  // getirir ve merge yeniden calisir.
  const handleRefresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      rebuildRuntimeFromDb()
      setSelectedTableId(null)
      if (isOnline) await triggerSync({ manual: true, full: true })
    } catch (e) {
      console.warn('[Tables] yenileme başarısız', e)
    } finally {
      // Kisa bir gecikme: is aninda bitse bile kullanici geri bildirimi gorsun
      setTimeout(() => setRefreshing(false), 400)
    }
  }, [refreshing, rebuildRuntimeFromDb, isOnline, triggerSync])

  // Gün bitirme kayıtları — raporların gün sınırı bunlara dayanıyor.
  const reloadClosures = useCallback(() => {
    try { setClosures(getDayClosures()) } catch { /* db henüz hazır değil */ }
  }, [])

  useEffect(() => { reloadClosures() }, [reloadClosures])

  const isAdmin = currentUser?.role === 'admin'
  const hoursSince = hoursSinceLastClosure(closures, new Date(nowTs))
  const lastClosureIso = closures.length ? closures[closures.length - 1] : null
  // Hiç kapanış yoksa hatırlatma göstermiyoruz: özellik yeni açıldığında
  // her kasada uyarı çıkmasının anlamı yok.
  const showReminder =
    !reminderDismissed && hoursSince !== null && hoursSince >= CLOSURE_REMINDER_HOURS

  const handleEndDay = async () => {
    if (endingDay) return
    setEndingDay(true)
    try {
      await insertDayClosure(currentUser?.id ?? null)
      reloadClosures()
      setReminderDismissed(true)
      if (isOnline) triggerSync()
    } catch (e) {
      console.error('[Tables] gün bitirilemedi', e)
    } finally {
      setEndingDay(false)
      setEndDayOpen(false)
    }
  }

  // ── Realtime QR order subscription ──────────────────────────────
  // Turns one pending order row into a queued approval card. Shared by the
  // realtime handler and the catch-up sweep below so both paths build the
  // exact same shape and hit the same de-dupe.
  const enqueuePendingOrder = useCallback(async (newOrder, { alert = true } = {}) => {
    if (!newOrder?.table_id) {
      console.warn('[QR-DEBUG] Aborted: order has no table_id', newOrder)
      return
    }
    if (alert) playAlertSound()

    const openMinutes = newOrder.created_at
      ? Math.max(0, Math.floor((Date.now() - new Date(newOrder.created_at).getTime()) / 60000))
      : 0

    // Realtime, orders satiri eklendigi ANDA tetikleniyor; web tarafi
    // order_items'i AYRI bir istekle hemen sonra yaziyor. Yani ilk sorgu
    // kalemleri henuz gormeyebilir ve onay ekrani "Sipariş detayları
    // bekleniyor..." diye bos kalir. Kisa araliklarla birkac kez deniyoruz.
    let orderItems = []
    const fetchItems = async () => {
      // variant_id + product_variants(name) SART: bunlar secilmeden gelen
      // ad yalnizca ana urun oluyordu. "COOL LIME (Nane)" onay ekraninda ve
      // onaydan sonra masada duz "COOL LIME" olarak gorunuyor, musterinin
      // hangi versiyonu istedigi kayboluyordu. Fiyat zaten dogru geliyor
      // (unit_price varyantin fiyati), kaybolan yalnizca ad bilgisiydi.
      const { data, error } = await supabase
        .from('order_items')
        // note SART: musterinin QR'da yazdigi urun notu. Secilmeyince onay
        // ekraninda gorunmuyor, onaydan sonra masaya bos notla yaziliyor ve
        // kalicilastirma sunucudaki notun uzerine bos yaziyordu.
        .select('id, quantity, unit_price, variant_id, note, products(name), product_variants(name), order_item_modifiers(id, modifier_id, name, price_delta, quantity)')
        .eq('order_id', newOrder.id)
      if (error) { console.warn('[QR-DEBUG] order_items query error:', error); return null }
      return data
    }
    try {
      let data = await fetchItems()
      for (let attempt = 0; (!data || data.length === 0) && attempt < 3; attempt++) {
        await new Promise(r => setTimeout(r, 400))
        data = await fetchItems()
      }
      if (data) {
        orderItems = data.map(item => ({
          id:        item.id,
          // sync.js'teki remoteItemName ile AYNI bicim: "Ürün (Varyant)".
          // Iki yol ayni siparisi farkli adla gostermesin.
          name:      item.product_variants?.name
            ? `${item.products?.name ?? 'Ürün'} (${item.product_variants.name})`
            : (item.products?.name ?? 'Ürün'),
          variantId: item.variant_id ?? null,
          qty:       item.quantity,
          unitPrice: item.unit_price,
          note:      item.note ?? '',
          modifiers: (item.order_item_modifiers ?? []).map(m => ({
            id:         m.id,
            modifierId: m.modifier_id ?? null,
            name:       m.name,
            priceDelta: Number(m.price_delta) || 0,
            quantity:   Number(m.quantity) || 1,
          })),
        }))
      }
    } catch (e) {
      console.warn('[QR-DEBUG] Could not fetch QR order items', e)
    }

    console.log('[QR-DEBUG] Pushing to qrQueue:', { tableId: newOrder.table_id, orderId: newOrder.id, itemCount: orderItems.length })
    // Realtime can re-deliver on reconnect, and the catch-up sweep re-reads
    // the same rows — never queue the same order twice
    // De-dupe, ama KORU DEGIL GUNCELLE: kuyruktaki kayit kalemsiz kalmissa
    // (ilk sorgu yarisi kaybetmisti) ve bu turda kalemler geldiyse, eski
    // kaydin uzerine yaziyoruz. Eskiden `prev` aynen donuyordu ve bos
    // kalem listesi kalici hale geliyordu — 45 saniyelik tarama da
    // duzeltemiyordu.
    const entry = { tableId: newOrder.table_id, orderId: newOrder.id, openMinutes, orderItems }
    setQrQueue(prev => {
      const idx = prev.findIndex(q => q.orderId === newOrder.id)
      if (idx === -1) return [...prev, entry]
      const mevcut = prev[idx]
      if ((mevcut.orderItems?.length ?? 0) > 0 || orderItems.length === 0) return prev
      const next = [...prev]
      next[idx] = { ...mevcut, orderItems }
      return next
    })
    setRuntimeStates(prev => ({
      ...prev,
      [newOrder.table_id]: {
        ...(prev[newOrder.table_id] ?? {}),
        status: 'occupied',
        type:   'qr',
      },
    }))
  }, [setRuntimeStates])

  useEffect(() => {
    if (!isSupabaseReady) return

    const channel = supabase
      .channel('qr-orders-alert')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'orders', filter: 'status=eq.pending' },
        (payload) => {
          console.log('[QR-DEBUG] Realtime INSERT received:', payload.new)
          enqueuePendingOrder(payload.new)
        }
      )
      .subscribe((status) => {
        // Kanal durumu sessizce bozulabiliyordu; en azından konsola düşsün ki
        // "sipariş düşmedi" şikayetinde bakılacak bir iz olsun.
        if (status === 'SUBSCRIBED') console.log('[QR-DEBUG] realtime kanal bağlandı')
        else console.warn('[QR-DEBUG] realtime kanal durumu:', status)
      })

    return () => { supabase.removeChannel(channel) }
  }, [enqueuePendingOrder])

  // ── Catch-up sweep for missed QR orders ─────────────────────────
  // A pending order reaches the desktop ONLY through the realtime handler
  // above — pullFromSupabase filters on status='active', so nothing else ever
  // reads it. If the socket drops, the order stays invisible.
  //
  // Mount + reconnect alone was not enough: a register stays open all day, and
  // when the websocket dies silently the OS is still online, so navigator.onLine
  // never flips and nothing re-triggers. Hence the periodic tick — it is the
  // only path that recovers a missed QR order without restarting the app.
  // De-dupe in enqueuePendingOrder makes repeat runs harmless; no sound,
  // because these are not fresh arrivals.
  useEffect(() => {
    if (!isSupabaseReady || !isOnline) return
    let cancelled = false

    const sweep = async () => {
      const { data, error } = await supabase
        .from('orders')
        .select('id, table_id, created_at')
        .eq('status', 'pending')
        .not('table_id', 'is', null)
      if (error) {
        console.warn('[QR-DEBUG] Bekleyen sipariş taraması başarısız', error)
        return
      }
      if (cancelled || !data?.length) return
      console.log(`[QR-DEBUG] Catch-up: ${data.length} bekleyen sipariş bulundu`)
      for (const o of data) {
        if (cancelled) return
        await enqueuePendingOrder(o, { alert: false })
      }
    }

    sweep()
    const timer = setInterval(sweep, PENDING_SWEEP_MS)
    return () => { cancelled = true; clearInterval(timer) }
  }, [isOnline, enqueuePendingOrder])

  // Auto-open QR approval modal when a new QR order arrives.
  // Adjust-during-render (guarded) instead of a setState-in-effect.
  if (!qrTable && qrQueue.length > 0) {
    const next = qrQueue[0]
    const def = tableDefs.find(t => t.id === Number(next.tableId))
    if (def) setQrTable({ ...def, ...next })
  }

  // Masaya verilen geçici adlar: { [tableId]: "Ziya" }. Yerel-only, masa
  // boşalınca silinir. tableDefs dolduğunda veritabanı hazır demektir —
  // ayrı bir dbReady bayrağına gerek yok.
  useEffect(() => {
    if (!isDbInitialized()) return
    try { setTableLabels(getAllTableLabels()) }
    catch (e) { console.warn('[Tables] masa adları okunamadı', e) }
  }, [tableDefs.length])

  // Masa boşaldığında adı otomatik sil. Tek yerden bakmak, kapatma /
  // iptal / taşıma / başka cihazdan kapanma yollarının hepsini kapsar —
  // her birine ayrı temizlik koymaktan güvenli.
  //
  // Sadece "doluydu → boşaldı" GEÇİŞİNDE siliyoruz, "şu an boş" durumunda
  // değil: kasiyer masayı açmadan önce ad verebiliyor (boş masaya tıkla,
  // adı yaz, sonra ürün ekle) ve düz boşluk kontrolü o adı daha ilk ürün
  // girilmeden siliyordu.
  const prevOccupiedRef = useRef(new Set())
  useEffect(() => {
    const now  = new Set(Object.keys(runtimeStates))
    const prev = prevOccupiedRef.current
    prevOccupiedRef.current = now

    const closed = [...prev].filter(id => !now.has(id))
    if (closed.length === 0) return

    setTableLabels(prevLabels => {
      const hit = closed.filter(id => prevLabels[id])
      if (hit.length === 0) return prevLabels
      const next = { ...prevLabels }
      for (const id of hit) delete next[id]
      for (const id of hit) {
        persistClearTableLabel(id).catch(e =>
          console.warn('[Tables] masa adı silinemedi', id, e))
      }
      return next
    })
  }, [runtimeStates])

  const handleSetGuestLabel = useCallback((tableId, label) => {
    const key = String(tableId)
    const clean = String(label ?? '').trim().slice(0, 24)
    setTableLabels(prev => {
      const next = { ...prev }
      if (clean) next[key] = clean
      else delete next[key]
      return next
    })
    persistTableLabel(tableId, clean).catch(e =>
      console.warn('[Tables] masa adı kaydedilemedi', e))
  }, [])

  // Bir siparis grubuna kisi adi verir ("Ziya"). Masa adindan farki: masa
  // adi masanin tamaminin adi, bu ise o masadaki TEK bir siparisin sahibi.
  // Ayni masada oturan iki kisi ayri gruplarda takip edilsin, biri kalkinca
  // adi ve urunleri birlikte tasinabilsin diye. Tamamen opsiyonel — ad
  // verilmezse grup eskisi gibi "Sipariş 1/2" olarak gorunur.
  const handleSetGroupLabel = useCallback((tableId, groupLocalId, label) => {
    const clean = String(label ?? '').trim().slice(0, 24)
    let persistedId = null
    setRuntimeStates(prev => {
      const existing = prev[tableId]
      if (!existing) return prev
      const orders = existing.orders ?? []
      const idx = orders.findIndex(o => o.localId === groupLocalId)
      if (idx === -1) return prev
      persistedId = orders[idx].persistedOrderId ?? null
      const newOrders = orders.map((o, i) =>
        i === idx ? { ...o, guestLabel: clean || null } : o)
      return { ...prev, [tableId]: { ...existing, orders: newOrders } }
    })
    // Grup diske yazilmissa adi hemen yaz; yazilmamissa (henuz urun yok)
    // debounce'li kalicilastirici ilk urunde zaten birlikte yazacak.
    if (persistedId) {
      persistOrderGuestLabel(persistedId, clean).catch(e =>
        console.warn('[Tables] sipariş adı kaydedilemedi', e))
    }
  }, [setRuntimeStates])

  // Bir KISIYI (siparis grubunu) urunleriyle birlikte baska masaya tasir.
  // "Ürün Taşı"dan farki: grup kimligini koruyor — hedef masada mevcut bir
  // grubun icine karismiyor, kendi adiyla ayri bir grup olarak duruyor.
  //
  // Senkron acisindan guvenli: bu bir SILME degil, var olan siparis satirinin
  // table_id'sinin GUNCELLENMESI. local_id/remote_id ayni kaliyor, tombstone
  // devreye girmiyor — "sildim, geri geldi" sinifindaki sorunlar bu yolda
  // olusamaz (bkz. sync.js — orders push'u remote_id ile UPDATE ediyor).
  const handleMoveGroupToTable = useCallback((fromTableId, groupLocalId, toTableId) => {
    if (fromTableId === toTableId) return
    const fromState = runtimeStates[fromTableId]
    const group = (fromState?.orders ?? []).find(o => o.localId === groupLocalId)
    if (!group) return

    const toName = tableDefs.find(t => t.id === toTableId)?.name ?? ''
    if (group.persistedOrderId) {
      moveOrderToTable(group.persistedOrderId, toTableId, toName)
        .catch(e => console.warn('[Tables] kişi taşıma — sipariş taşınamadı', e))
    }

    setRuntimeStates(prev => {
      const from = prev[fromTableId]
      if (!from) return prev
      const fromOrders = from.orders ?? []
      const idx = fromOrders.findIndex(o => o.localId === groupLocalId)
      if (idx === -1) return prev
      const moving = fromOrders[idx]
      const remaining = fromOrders.filter((_, i) => i !== idx)

      const next = { ...prev }
      // Kaynak masada baska grup kalmadiysa masa bosalir — masaya verilmis
      // gecici ad da "doluydu → bosaldi" gecis etkisiyle temizlenir.
      if (remaining.length === 0) delete next[fromTableId]
      else next[fromTableId] = { ...from, orders: remaining }

      const to = prev[toTableId]
      const base = to ?? {
        status: 'occupied',
        type: 'normal',
        openTime: getLiveTime(),
        openedAt: new Date().toISOString(),
        openMinutes: 0,
        waiter: from.waiter ?? '—',
        orders: [],
      }
      const toOrders = base.orders ?? []
      next[toTableId] = {
        ...base,
        status: 'occupied',
        // label sira numarasi; guestLabel (kisi adi) oldugu gibi tasiniyor.
        orders: [...toOrders, { ...moving, label: `Sipariş ${toOrders.length + 1}` }],
      }
      return next
    })
    setSelectedTableId(null)
  }, [runtimeStates, tableDefs, setRuntimeStates])

  // Merge tableDefs with runtime states — new tables from Settings appear as empty
  const displayTables = tableDefs.map(def => {
    const state = runtimeStates[def.id] ?? { status: 'empty' }
    const orderItems = (state.orders ?? []).flatMap(o => o.items)
    const openMinutes = state.openedAt
      ? Math.max(0, Math.floor((nowTs - new Date(state.openedAt).getTime()) / 60000))
      : 0
    // Only meaningful for occupied tables — idle time since the last ordered item.
    const idleMinutes = state.status === 'occupied'
      ? computeIdleMinutes({ items: orderItems, openedAt: state.openedAt }, nowTs)
      : 0
    // Masada adi verilmis kisiler — kart uzerinde gorunsun ki kasiyer
    // masayi acmadan kimin oturdugunu gorebilsin.
    const guestNames = (state.orders ?? []).map(o => o.guestLabel).filter(Boolean)
    return { ...def, ...state, orderItems, openMinutes, idleMinutes, guestNames, guestLabel: tableLabels[String(def.id)] ?? null }
  })

  const visibleTables = tableFilter === 'open'
    ? displayTables.filter(t => t.status === 'occupied')
    : displayTables

  const selectedTable = selectedTableId !== null
    ? displayTables.find(t => t.id === selectedTableId) ?? null
    : null

  const occupied  = displayTables.filter(t => t.status === 'occupied')
  const aktif     = occupied.length
  const bekleyen  = occupied.filter(t => t.type === 'qr').length

  // ── Card click ──────────────────────────────────────────────────
  const handleCardClick = (table) => {
    if (table.type === 'qr') {
      // Pull first queued order for this table to show in approval modal
      const queued = qrQueue.find(q => q.tableId === table.id)
      if (queued) {
        const def = tableDefs.find(t => t.id === Number(queued.tableId))
        if (def) setQrTable({ ...def, ...queued })
      }
      return
    }
    setSelectedTableId(prev => prev === table.id ? null : table.id)
  }

  // ── Item management ─────────────────────────────────────────────
  // Mobile parity model: every unit is its own row (qty always 1).
  // Adding the same product twice creates TWO rows so each can carry its own note.
  const makeLineItem = (product, modifiers = []) => ({
    id:        crypto.randomUUID(),          // unique per row, regardless of product
    productId: product.productId ?? product.id,
    name:      product.name,
    unitPrice: product.price,
    qty:       1,
    note:      '',
    variantId: product.variantId ?? null,
    modifiers: Array.isArray(modifiers) ? modifiers : [],
    addedAt:   new Date().toISOString(),
  })

  const handleAddItem = (tableId, product, targetGroupId = null, modifiers = []) => {
    const newItem = makeLineItem(product, modifiers)
    const firstGroupId = crypto.randomUUID()
    setRuntimeStates(prev => {
      const existing = prev[tableId]
      if (!existing) {
        return {
          ...prev,
          [tableId]: {
            status: 'occupied',
            type: 'normal',
            openTime: getLiveTime(),
            openedAt: new Date().toISOString(),
            openMinutes: 0,
            waiter: '—',
            orders: [{ localId: firstGroupId, label: 'Sipariş 1', supabaseOrderId: null, items: [newItem] }],
            activeGroupId: firstGroupId,
          },
        }
      }
      const orders = existing.orders ?? []
      if (targetGroupId) {
        const idx = orders.findIndex(o => o.localId === targetGroupId)
        if (idx !== -1) {
          const newOrders = orders.map((o, i) => i === idx ? { ...o, items: [...o.items, newItem] } : o)
          return { ...prev, [tableId]: { ...existing, status: 'occupied', orders: newOrders, activeGroupId: targetGroupId } }
        }
      }

      // FIX — urun eklenecek grubu secme sirasi.
      //
      // Eskiden tek kural "supabaseOrderId === null olan ilk grup" idi; niyeti
      // QR siparisinin icine elle urun dusurmemekti. Ama bizim kendi
      // grubumuz da ~1 saniye sonra Supabase'e gidip bir remote_id
      // kazaniyor — o andan sonra kural onu da "QR" sanip HER YENI URUN ICIN
      // YENI BIR GRUP aciyordu. Canli olcum (4 urun, aralarinda 1-3 sn):
      //   Sipariş 1 ₺140 · Sipariş 2 ₺140 · Sipariş 3 ₺140 · Sipariş 4 ₺100
      // yani tek masa Supabase'de 4 ayri siparis (2136/2137/2138/2141)
      // olarak duruyordu. Kisi bazli takip bu haliyle imkansiz — her urun
      // ayri "kisi" gibi gorunuyor.
      //
      // Yeni sira: 1) en son dokunulan grup, 2) henuz gonderilmemis ilk
      // yerel grup, 3) listedeki son grup. Yani urunler kasiyerin uzerinde
      // calistigi grubun altina birikiyor; ayirmak istedigi anda
      // "+ Yeni Sipariş" (ya da kisi adi vermek) bilincli bir hareket.
      let idx = existing.activeGroupId
        ? orders.findIndex(o => o.localId === existing.activeGroupId)
        : -1
      if (idx === -1) idx = orders.findIndex(o => o.supabaseOrderId === null)
      if (idx === -1 && orders.length > 0) idx = orders.length - 1

      if (idx === -1) {
        const newGroup = { localId: crypto.randomUUID(), label: `Sipariş ${orders.length + 1}`, supabaseOrderId: null, items: [newItem] }
        return { ...prev, [tableId]: { ...existing, status: 'occupied', orders: [...orders, newGroup], activeGroupId: newGroup.localId } }
      }
      const newOrders = orders.map((o, i) => i === idx ? { ...o, items: [...o.items, newItem] } : o)
      return { ...prev, [tableId]: { ...existing, status: 'occupied', orders: newOrders, activeGroupId: orders[idx].localId } }
    })
  }

  // Replace the modifier list on an existing line item (driven by the
  // customize modal in 'edit' mode). The customize flow no longer surfaces
  // a free-text note field, so `note` is left untouched.
  const handleUpdateItemModifiers = (tableId, itemId, modifiers, subOrderLocalId) => {
    setRuntimeStates(prev => {
      const existing = prev[tableId]
      if (!existing) return prev
      const newOrders = (existing.orders ?? []).map(o => {
        if (subOrderLocalId && o.localId !== subOrderLocalId) return o
        return { ...o, items: o.items.map(i => (i.id === itemId && !i.paid) ? { ...i, modifiers: Array.isArray(modifiers) ? modifiers : [] } : i) }
      })
      return { ...prev, [tableId]: { ...existing, orders: newOrders } }
    })
  }

  // Masanin TAMAMINI baska bir (bos) masaya tasir: butun siparis gruplari,
  // kalicilastirilmis olanlar dahil. Urun bazli tasima ayri bir akis
  // (handleMoveItemsToTable) ve bundan etkilenmiyor.
  const handleMoveWholeTable = (fromTableId, toTableId) => {
    const fromState = runtimeStates[fromTableId]
    const groups = fromState?.orders ?? []
    if (!groups.length) return

    const toName = tableDefs.find(t => t.id === toTableId)?.name ?? ''
    for (const g of groups) {
      if (!g.persistedOrderId) continue
      moveOrderToTable(g.persistedOrderId, toTableId, toName)
        .catch(e => console.warn('[Tables] masa taşıma — kalıcı sipariş taşınamadı', e))
    }

    // Masaya verilen geçici ad da masayla BİRLİKTE gitsin. "Ziya" diye
    // adlandırılmış masayı komple taşıyınca ad eski masada kalıp siliniyordu;
    // kasiyer taşıdığı masayı yeniden adlandırmak zorunda kalıyordu.
    //
    // Kaynakta ad yoksa hedefin kendi adına dokunmuyoruz (boş bir masa da
    // önceden adlandırılmış olabilir) — yalnızca taşınan ad varsa o kazanır.
    // Masa kapandığında ad zaten "doluydu → boşaldı" geçişinde siliniyor,
    // yani masa numarasına dönüş bu yolda da kendiliğinden oluyor.
    const movingLabel = tableLabels[String(fromTableId)]
    if (movingLabel) {
      setTableLabels(prev => {
        const next = { ...prev }
        delete next[String(fromTableId)]
        next[String(toTableId)] = movingLabel
        return next
      })
      // Sırayla: iki persistDb aynı anda çalışıp birbirinin yazdığını
      // ezmesin (db.export() bağlantıyı kapatıp yeniden açıyor).
      persistClearTableLabel(fromTableId)
        .then(() => persistTableLabel(toTableId, movingLabel))
        .catch(e => console.warn('[Tables] masa adı taşınamadı', e))
    }

    setRuntimeStates(prev => {
      const from = prev[fromTableId]
      if (!from) return prev
      const moving = from.orders ?? []
      if (!moving.length) return prev

      const next = { ...prev }
      delete next[fromTableId]

      const to = prev[toTableId]
      // Hedef masa doluysa gruplar mevcutlarin arkasina eklenir; bos ise
      // kaynagin acilis saati korunur ki "ne kadardir acik" bilgisi kaymasin.
      const merged = [...(to?.orders ?? []), ...moving]
      next[toTableId] = to
        ? { ...to, status: 'occupied', orders: merged }
        : { ...from, status: 'occupied', orders: merged }

      return next
    })
    setSelectedTableId(null)
  }


  // Move selected items from one order group into another table's active group.
  const handleMoveItemsToTable = (fromTableId, subOrderLocalId, itemIds, toTableId, toSubOrderLocalId = null) => {
    if (!itemIds || itemIds.length === 0) return
    // Paid items stay where their payment was recorded
    const srcGroup = (runtimeStates[fromTableId]?.orders ?? []).find(o => o.localId === subOrderLocalId)
    const paidIds = new Set((srcGroup?.items ?? []).filter(i => i.paid).map(i => i.id))
    itemIds = itemIds.filter(id => !paidIds.has(id))
    if (itemIds.length === 0) return
    const idSet = new Set(itemIds)
    setRuntimeStates(prev => {
      const fromState = prev[fromTableId]
      if (!fromState) return prev
      const fromOrders = fromState.orders ?? []
      const fromIdx = fromOrders.findIndex(o => o.localId === subOrderLocalId)
      if (fromIdx === -1) return prev
      const fromGroup = fromOrders[fromIdx]
      // Tasinan her urune YENI kimlik verilir. Eskiden ayni kimlikle
      // gidiyordu; o kimlik kaynak siparisin yerel order_items.local_id'si
      // oldugu icin (UNIQUE) hedef masa kalicilastirilirken INSERT patliyordu.
      // Hedef masa numarasi kaynaktan kucukse once o isleniyor, hata her
      // turda tekrarlaniyor ve masa "Odeme islenirken hata olustu" ile
      // kapanamiyordu (27 Kasim 2026). Yeni kimlikle kaynak eski satiri silip
      // mezar tasi birakiyor, hedef yeni satir ekliyor — hedef numarasi buyuk
      // oldugunda zaten olan davranisin aynisi. Eski kimlikler
      // recentlyRemovedRef'e otomatik dustugu icin senkron onlari geri getirmez.
      const movingItems = fromGroup.items
        .filter(i => idSet.has(i.id))
        .map(i => ({ ...i, id: crypto.randomUUID() }))
      const remainingFromItems = fromGroup.items.filter(i => !idSet.has(i.id))

      const newFromOrders = remainingFromItems.length === 0
        ? fromOrders.filter((_, i) => i !== fromIdx)
        : fromOrders.map((o, i) => i === fromIdx ? { ...o, items: remainingFromItems } : o)

      const next = { ...prev }
      if (newFromOrders.length === 0) delete next[fromTableId]
      else next[fromTableId] = { ...fromState, orders: newFromOrders }

      const toState = prev[toTableId] ?? {
        status: 'occupied',
        type: 'normal',
        openTime: getLiveTime(),
        openedAt: new Date().toISOString(),
        openMinutes: 0,
        waiter: '—',
        orders: [],
      }
      const toOrders = toState.orders ?? []
      let targetIdx = toSubOrderLocalId
        ? toOrders.findIndex(o => o.localId === toSubOrderLocalId)
        : toOrders.findIndex(o => o.supabaseOrderId === null)
      let newToOrders
      if (targetIdx === -1) {
        newToOrders = [...toOrders, { localId: crypto.randomUUID(), label: `Sipariş ${toOrders.length + 1}`, supabaseOrderId: null, items: movingItems }]
      } else {
        newToOrders = toOrders.map((o, i) => i === targetIdx ? { ...o, items: [...o.items, ...movingItems] } : o)
      }
      next[toTableId] = { ...toState, status: 'occupied', orders: newToOrders }
      return next
    })
  }

  const handleNewGroup = (tableId) => {
    setRuntimeStates(prev => {
      const existing = prev[tableId] ?? {}
      const orders = existing.orders ?? []
      const newGroupId = crypto.randomUUID()
      const newGroup = { localId: newGroupId, label: `Sipariş ${orders.length + 1}`, supabaseOrderId: null, items: [] }
      return {
        ...prev,
        [tableId]: { ...existing, orders: [...orders, newGroup], activeGroupId: newGroupId },
      }
    })
  }

  // discount: { amount, label } | null — OrderPanel/PaymentModal totals read table.discount,
  // close flow persists it to orders.discount. paymentTable is a snapshot, so patch it too.
  const handleSetDiscount = (tableId, discount) => {
    setRuntimeStates(prev => {
      const existing = prev[tableId]
      if (!existing) return prev
      // Kasiyerin bilinçli her indirim işlemi (uygula/kaldır/bildirim
      // kapat — bkz. OrderPanel'in "Tamam" tuşu) eski küçülme bildirimini
      // temizler; artık geçerli olan yeni değeri görüyor.
      return { ...prev, [tableId]: { ...existing, discount: discount ?? undefined, discountClampNotice: undefined } }
    })
    setPaymentTable(prev => (prev && prev.id === tableId)
      ? { ...prev, discount: discount ?? undefined, discountClampNotice: undefined }
      : prev)
  }

  const handleUpdateQty = (tableId, itemId, newQty, subOrderLocalId) => {
    if (newQty <= 0) { handleRemoveItem(tableId, itemId, subOrderLocalId); return }
    setRuntimeStates(prev => {
      const existing = prev[tableId]
      if (!existing) return prev
      const newOrders = (existing.orders ?? []).map(o => {
        if (subOrderLocalId && o.localId !== subOrderLocalId) return o
        return { ...o, items: o.items.map(i => (i.id === itemId && !i.paid) ? { ...i, qty: newQty } : i) }
      })
      // FIX 2: adet düşürüldüğünde ara toplam küçülebilir — indirimi güncel
      // ara toplama göre yeniden sınırlandır (bkz. clampDiscountToSubtotal).
      const newSubtotal = groupSubtotal(newOrders.flatMap(o => o.items))
      const { discount, notice } = clampDiscountToSubtotal(existing.discount, newSubtotal, existing.discountClampNotice)
      return { ...prev, [tableId]: { ...existing, orders: newOrders, discount: discount ?? undefined, discountClampNotice: notice ?? undefined } }
    })
  }

  const handleRemoveItem = (tableId, itemId, subOrderLocalId) => {
    // Paid items are financially committed — never removable
    const state = runtimeStates[tableId]
    const group = (state?.orders ?? []).find(o =>
      subOrderLocalId ? o.localId === subOrderLocalId : o.items.some(i => i.id === itemId))
    const target = group?.items.find(i => i.id === itemId)
    if (target?.paid) return

    // If this empties a group that was materialized for partial payment:
    // block when money was already taken (would orphan the payments),
    // otherwise cancel the persisted order so it doesn't resurrect on restart.
    if (group?.persistedOrderId) {
      const remaining = group.items.filter(i => i.id !== itemId)
      if (remaining.length === 0) {
        if ((group.paidAmount ?? 0) > 0) return
        setOrderStatus(group.persistedOrderId, 'cancelled')
          .catch(e => console.warn('[Tables] persisted order cancel failed', e))
      }
    }

    setRuntimeStates(prev => {
      const existing = prev[tableId]
      if (!existing) return prev
      const newOrders = (existing.orders ?? [])
        .map(o => {
          if (subOrderLocalId && o.localId !== subOrderLocalId) return o
          return { ...o, items: o.items.filter(i => i.id !== itemId || i.paid) }
        })
        .filter(o => o.items.length > 0)
      if (newOrders.length === 0) {
        const next = { ...prev }
        delete next[tableId]
        return next
      }
      // FIX 2: ürün kaldırıldığında ara toplam küçülebilir — indirimi güncel
      // ara toplama göre yeniden sınırlandır (bkz. clampDiscountToSubtotal).
      const newSubtotal = groupSubtotal(newOrders.flatMap(o => o.items))
      const { discount, notice } = clampDiscountToSubtotal(existing.discount, newSubtotal, existing.discountClampNotice)
      return { ...prev, [tableId]: { ...existing, orders: newOrders, discount: discount ?? undefined, discountClampNotice: notice ?? undefined } }
    })
  }

  // ── "Masayı İptal Et" ───────────────────────────────────────────
  // Masa yanlışlıkla açıldığında ürünleri tek tek silmek yerine tüm siparişi
  // (ya da scopeGroupLocalId verilmişse tek grubu) tek adımda iptal eder.
  // scopeGroupLocalId = null → tüm masa, aksi halde tek sipariş grubu —
  // applyPaymentTx'in scopeGroupLocalId kuralıyla aynı kural.
  //
  // Güvenlik: hiçbir kapsamda kısmi/parça ödeme varsa iptal edilmez — para
  // kaydını yok etmemek için. Bu, hem butonu devre dışı bırakan OrderPanel
  // tarafında hem de burada (onay tıklanmadan hemen önce) iki kez kontrol
  // edilir.
  const groupHasPayment = (g) => (g?.paidAmount ?? 0) > 0 || (g?.items ?? []).some(i => i.paid)

  const requestCancelTable = (tableId, scopeGroupLocalId) => {
    const state = runtimeStates[tableId]
    const groups = scopeGroupLocalId
      ? (state?.orders ?? []).filter(o => o.localId === scopeGroupLocalId)
      : (state?.orders ?? [])
    if (groups.length === 0) return
    if (groups.some(groupHasPayment)) return // buton zaten devre dışı — savunma amaçlı ikinci kontrol
    const items = groups.flatMap(g => g.items)
    const itemCount = items.reduce((s, i) => s + i.qty, 0)
    const total = groupSubtotal(items)
    const tableName = tableDefs.find(t => t.id === tableId)?.name ?? ''
    setCancelTarget({
      tableId,
      scopeGroupLocalId,
      tableName,
      itemCount,
      total,
      groupLabel: scopeGroupLocalId ? (groups[0]?.label ?? null) : null,
    })
  }

  const handleCancelTable = async () => {
    if (!cancelTarget || cancelling) return
    const { tableId, scopeGroupLocalId } = cancelTarget
    setCancelling(true)
    try {
      const state = runtimeStates[tableId]
      const groups = scopeGroupLocalId
        ? (state?.orders ?? []).filter(o => o.localId === scopeGroupLocalId)
        : (state?.orders ?? [])
      // Savunma amaçlı yeniden kontrol: onay ekranı açıkken başka bir
      // cihazdan ödeme gelmiş olabilir — masayı sil-öncesi son kez doğrula.
      if (groups.length === 0 || groups.some(groupHasPayment)) {
        setCancelTarget(null)
        return
      }

      // Kalıcı db kaydı — handleRemoveItem ile aynı kural: hiç
      // kalıcılaştırılmamış (persistedOrderId yok) bir grup zaten sadece
      // runtime'da yaşıyor, silinecek db satırı yok. Kalıcılaşmış ama hiç bu
      // cihazdan çıkmamış (supabaseOrderId yok) bir grup güvenle sert
      // silinebilir (deleteActiveOrderCascade) — uzlaştırılacak uzak kayıt
      // yok. Uzağa ulaşmış (supabaseOrderId var) bir grup ASLA sert
      // silinmez — setOrderStatus ile 'cancelled' işaretlenir ki senkron bir
      // sonraki turda uzak tarafı da kapatsın, sipariş geri dirilmesin.
      for (const g of groups) {
        if (!g.persistedOrderId) continue
        try {
          if (g.supabaseOrderId == null) {
            await deleteActiveOrderCascade(g.persistedOrderId)
          } else {
            await setOrderStatus(g.persistedOrderId, 'cancelled')
          }
        } catch (e) {
          console.warn('[Tables] masa iptal — kalıcı sipariş temizlenemedi', e)
        }
      }

      setRuntimeStates(prev => {
        const existing = prev[tableId]
        if (!existing) return prev
        const cancelledIds = new Set(groups.map(g => g.localId))
        const newOrders = (existing.orders ?? []).filter(o => !cancelledIds.has(o.localId))
        if (newOrders.length === 0) {
          const next = { ...prev }
          delete next[tableId]
          return next
        }
        return { ...prev, [tableId]: { ...existing, orders: newOrders } }
      })

      if (!scopeGroupLocalId) setSelectedTableId(null)

      // Uzak taraf: QR/senkron olmuş siparişleri 'cancelled' işaretle, hiç
      // aktif sipariş kalmadıysa masayı serbest bırak — handleQRReject'teki
      // desenin aynısı.
      if (isSupabaseReady) {
        const remoteIds = [...new Set(groups.map(g => g.supabaseOrderId).filter(id => id != null).map(Number))]
        for (const rid of remoteIds) {
          try { await supabase.from('orders').update({ status: 'cancelled' }).eq('id', rid) }
          catch (e) { console.warn('[Tables] masa iptal — uzak sipariş güncellenemedi', e) }
        }
        try {
          const { data: rem } = await supabase.from('orders').select('id').eq('table_id', tableId).eq('status', 'active').limit(1)
          if (!rem?.length) await supabase.from('tables').update({ status: 'empty' }).eq('id', tableId)
        } catch (e) { console.warn('[Tables] masa durumu güncellenemedi', e) }
      }
      if (isOnline) triggerSync()
    } finally {
      setCancelling(false)
      setCancelTarget(null)
    }
  }

  // ── Payment / QR ────────────────────────────────────────────────
  // Single entry point for both modals. scopeGroupLocalId = null → whole
  // table (Masayı Kapat), otherwise the sub-order group being paid.
  //
  // Fast path (unchanged behavior): full payment with no prior partial
  // payments → saveCompletedOrder + clear the table/group.
  //
  // Materialized path: any partial payment persists the group(s) as active
  // orders in sql.js, records payments via addPayments and keeps the table
  // OPEN with the covered items marked paid. The table/group only closes
  // once everything is paid.
  // FIX 3 — çift-gönderim kilidi: aynı masa için bir ödeme işlemi sürerken
  // ikinci bir çağrı (hızlı çift tık, ya da modal kapanmadığı için kasiyerin
  // "Tahsil Et"e tekrar basması) hiçbir şey yapmadan döner. Ref senkron
  // kontrol sağlıyor — React state güncellemesinin render'a yansımasını
  // beklemez, aynı olay döngüsü turunda bile ikinci çağrıyı yakalar.
  // PaymentModal'ın kendi completedRef'inden BAĞIMSIZ, ayrı bir kilit —
  // öyle istendi çünkü completedRef yalnızca tek bir modal örneğini korur,
  // bu ise masa kimliğine göre çalışır ve gerçek işi yapan bu fonksiyonun
  // kendisini korur.
  const applyPaymentTx = async (transactionData, scopeGroupLocalId) => {
    const tableId = transactionData.tableId
    if (payingTableIdsRef.current.has(tableId)) return false
    payingTableIdsRef.current.add(tableId)
    setPayingTableIds(new Set(payingTableIdsRef.current))
    setPaymentError(null)
    try {
      // Dönüş değeri: true = ödeme kaydedildi, false = kaydedilmedi. PaymentModal
      // damga ödülünü yalnızca kesin sonuca göre iade eder / damga basar.
      return await applyPaymentTxInner(transactionData, scopeGroupLocalId)
    } finally {
      payingTableIdsRef.current.delete(tableId)
      setPayingTableIds(new Set(payingTableIdsRef.current))
    }
  }

  // Asıl ödeme mantığı — matematik, bölüşüm ve işlem sırası DEĞİŞMEDİ; tek
  // fark, ödeme modalının artık işlem gerçekten başarılı olmadan
  // kapatılmaması ve başarısızlıkta kasiyere görünür bir Türkçe hata
  // gösterilmesi (FIX 3). Önceden en tepede koşulsuz kapatılıyordu — bu da
  // kasiyerin "başarısız oldu" sanıp aynı tutarı ikinci kez tahsil etmesine
  // yol açıyordu (özellikle materialized yolda: addPayments para kaydını
  // ödeme satırını EN BAŞTA yazıyor, sonraki adımlar yine de patlayabiliyordu).
  const applyPaymentTxInner = async (transactionData, scopeGroupLocalId) => {
    const tableId = transactionData.tableId
    const state = runtimeStates[tableId]
    const groups = scopeGroupLocalId
      ? (state?.orders ?? []).filter(o => o.localId === scopeGroupLocalId)
      : (state?.orders ?? [])
    // Grup yerelde zaten aktif siparis olarak yazilmissa (1 sn'lik
    // kalicilastirma) hizli yol KULLANILMAZ. Eskiden yalnizca ekrandaki
    // persistedOrderId'ye bakiliyordu; o alan ancak ilk senkron turu bitince
    // dolar. Masa acilip birkac saniye icinde hesabi alindiginda (hizli satis)
    // sunucuya gonderilmekte olan aktif kayit gorulmuyor, yerelden siliniyor,
    // sunucuda 'active' kaliyordu → sonraki senkron masayi geri getiriyordu.
    // Kasiyer ya iptal ediyor ya da ikinci kez tahsil ediyordu (Aralik'ta 18
    // hayalet iptal, 5 cift tahsilat / ₺950). Normal yol ayni tek satiri
    // tamamlar; ikiz siparis olusmaz.
    const hasPersisted = groups.some(g => g.persistedOrderId || hasActiveOrderForGroup(g.localId))

    if (transactionData.isFullPayment && !hasPersisted) {
      // ── Fast path ──
      setRuntimeStates(prev => {
        const existing = prev[tableId]
        if (!existing) return prev
        const newOrders = scopeGroupLocalId
          ? (existing.orders ?? []).filter(o => o.localId !== scopeGroupLocalId)
          : []
        if (newOrders.length === 0) {
          const next = { ...prev }
          delete next[tableId]
          return next
        }
        return { ...prev, [tableId]: { ...existing, orders: newOrders } }
      })
      if (!scopeGroupLocalId) setSelectedTableId(null)
      try {
        // processedBy: yavas yoldaki addPayments ile ayni kural — ad degil
        // personel UUID'si (bkz. asagidaki not, 22P02).
        const { lowStockWarnings } = await saveCompletedOrder({
          ...transactionData,
          processedBy: getStaffUidByName(transactionData.waiterName),
        })

        // ── Uzak satırları ÖNCE kapat ──
        // Sıra kritik: pullFromSupabase status='active' satırları geri çekiyor.
        // Yerel kaydı önce silip uzak satırı sonra kapatırsak, aradaki pencerede
        // düşen bir senkron turu siparişi masaya geri koyuyordu — "sildiğim
        // sipariş geri geliyor" şikayetinin kaynağı buydu. Artık uzak taraf
        // kapanmadan yerel kayda dokunmuyoruz.
        let remoteClosed = true
        if (isSupabaseReady) {
          const remoteIds = [...new Set(
            [transactionData.supabaseOrderId, ...groups.map(g => g.supabaseOrderId)]
              .filter(rid => rid != null)
              .map(Number)
          )]
          for (const rid of remoteIds) {
            const patch = {
              status: 'completed',
              payment_method: transactionData.paymentMethod,
              closed_at: transactionData.closedAt,
            }
            // Toplam yalnızca ana siparişe yazılır; QR alt siparişleri kendi
            // tutarlarını korur.
            if (rid === Number(transactionData.supabaseOrderId)) patch.total = transactionData.total

            // Tek seferlik yeniden deneme: kapanış anındaki geçici ağ hatası
            // siparişin geri gelmesine yol açmasın.
            let lastErr = null
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const { error } = await supabase.from('orders').update(patch).eq('id', rid)
                  .abortSignal(AbortSignal.timeout(REMOTE_TIMEOUT_MS))
                if (!error) { lastErr = null; break }
                lastErr = error
              } catch (e) {
                // Zaman asimi AbortError firlatir — basarisiz deneme say
                lastErr = e
              }
            }
            if (lastErr) {
              remoteClosed = false
              console.error(`[Tables] ✗ Uzak sipariş kapatılamadı (remote:${rid})`, lastErr)
            }
          }
        }

        // The debounced persister may have materialized these groups as ACTIVE
        // local orders. Remove them now — otherwise the ghost-cleanup pass in
        // AppContext flips the remote QR orders we just marked completed back
        // to 'cancelled', and the customer loses the loyalty points the
        // completion trigger just awarded.
        //
        // Uzak kapanış başarısızsa yerel kaydı BİLEREK bırakıyoruz: silersek
        // uzak satır 'active' kalır ve bir sonraki senkronda sipariş yeniden
        // belirir. Duran kayıt, senkronun tekrar denemesine imkan verir.
        if (remoteClosed) {
          try {
            const closedGroupIds = new Set(groups.map(g => String(g.localId)))
            for (const o of getAllActiveOrders()) {
              if (closedGroupIds.has(String(o.local_id))) await deleteActiveOrderCascade(o.id)
            }
          } catch (e) {
            console.warn('[Tables] ghost active-order cleanup failed', e)
          }
        } else {
          console.warn('[Tables] ⚠ Uzak kapanış eksik — yerel aktif kayıt korundu, senkron tekrar deneyecek')
        }
        if (lowStockWarnings?.length) setLowStockAlerts(lowStockWarnings)
        console.log(`[Tables] ✓ Order completed — Masa ${tableId} | ₺${transactionData.total?.toFixed(2)} | ${transactionData.paymentMethod}`)
        // Table just closed — free it up remotely if nothing else is active
        // there. Arka planda: kasiyer bunu beklemez.
        freeTableRemotely(tableId, [transactionData.supabaseOrderId, ...groups.map(g => g.supabaseOrderId)])
        if (isOnline) triggerSync()

        // İşlem gerçekten başarılı oldu — ödeme modalını ancak şimdi kapat.
        setPaymentTable(null)
        setPaymentOrder(null)
        return true
      } catch (e) {
        console.error('[Tables] Failed to save order to DB', e)
        setPaymentError({
          tableId,
          message: 'Ödeme kaydedilemedi — bağlantı ya da veritabanı hatası oluştu. Tekrar "Tahsil Et"e basmadan önce masayı ve Siparişler sayfasını kontrol edin; aynı tutar iki kez alınabilir.',
        })
      }
      return false
    }

    // ── Materialized path (partial payment, or closing an order that already
    //    has partial payments) ──
    if (groups.length === 0) { setPaymentTable(null); setPaymentOrder(null); return false }
    // Hata mesaji icin: ilk odeme satiri yazilmadan once patladiysa para
    // KAYDEDILMEMISTIR. Eskiden her durumda "tutar kismen kaydedilmis olabilir"
    // deniyordu; kasiyer bunu "parcali odendi" diye okuyordu.
    let paymentsWritten = false
    try {
      const discount = transactionData.discount ?? 0

      // 0. Partial-quantity rows: payment_items marks a whole order_item as
      // paid, so a row covering only part of a line's quantity first splits
      // the runtime item — the paid portion becomes its own line (and its
      // own db row via ensurePersistedActiveOrder below). Rows are cloned so
      // the id remap never leaks back into transactionData.
      const paymentRows = (transactionData.paymentRows ?? []).map(r => ({
        ...r,
        order_item_ids: r.order_item_ids ? [...r.order_item_ids] : r.order_item_ids,
        item_amounts: r.item_amounts ? { ...r.item_amounts } : r.item_amounts,
      }))
      const workGroups = groups.map(g => ({ ...g, items: g.items.map(i => ({ ...i })) }))
      {
        const byId = new Map()
        workGroups.forEach(g => g.items.forEach(i => byId.set(String(i.id), { g, i })))
        for (const row of paymentRows) {
          if (!row.order_item_ids?.length || !row.item_qtys) continue
          row.order_item_ids = row.order_item_ids.map(iid => {
            const hit = byId.get(String(iid))
            const payQty = Math.floor(Number(row.item_qtys[iid]) || 0)
            if (!hit || hit.i.paid || payQty <= 0 || payQty >= hit.i.qty) return iid
            const split = { ...hit.i, id: crypto.randomUUID(), qty: payQty }
            hit.i.qty -= payQty
            hit.g.items.splice(hit.g.items.indexOf(hit.i) + 1, 0, split)
            byId.set(String(split.id), { g: hit.g, i: split })
            if (row.item_amounts?.[iid] != null) {
              row.item_amounts[split.id] = row.item_amounts[iid]
              delete row.item_amounts[iid]
            }
            return split.id
          })
        }
      }
      const allSub = workGroups.reduce((s, g) => s + groupSubtotal(g.items), 0)

      // 1. Persist each involved group as an active order
      const infos = []
      for (const g of workGroups) {
        const gSub = groupSubtotal(g.items)
        const gDiscount = allSub > 0 ? discount * (gSub / allSub) : 0
        const gTotal = Math.round((gSub - gDiscount) * 100) / 100
        const info = await ensurePersistedActiveOrder({
          tableId,
          tableName: transactionData.tableName,
          waiterName: transactionData.waiterName ?? state?.waiter ?? null,
          groupLocalId: g.localId,
          supabaseOrderId: g.supabaseOrderId ?? null,
          items: g.items,
          total: gTotal,
          discount: Math.round(gDiscount * 100) / 100,
        })
        infos.push({ group: g, gTotal, ...info })
      }

      // 2. Split the modal's payment rows across the involved groups.
      // Item rows follow their items; amount-only rows fill remaining
      // balances in group order.
      const groupOfItem = new Map()
      workGroups.forEach(g => g.items.forEach(i => groupOfItem.set(String(i.id), g.localId)))
      const rowsByGroup = new Map(infos.map(i => [i.group.localId, []]))
      const remainingByGroup = new Map(infos.map(i => [
        i.group.localId,
        Math.max(0, i.gTotal - getOrderTotalPaid(i.orderId)),
      ]))

      for (const row of paymentRows) {
        if (row.order_item_ids?.length) {
          const idsByGroup = new Map()
          for (const itemId of row.order_item_ids) {
            const gid = groupOfItem.get(String(itemId)) ?? infos[0].group.localId
            if (!idsByGroup.has(gid)) idsByGroup.set(gid, [])
            idsByGroup.get(gid).push(itemId)
          }
          const entries = [...idsByGroup.entries()]
          let allocated = 0
          entries.forEach(([gid, ids], idx) => {
            let amount
            if (entries.length === 1) {
              amount = Number(row.amount)
            } else if (idx === entries.length - 1) {
              amount = Math.round((Number(row.amount) - allocated) * 100) / 100
            } else {
              amount = Math.round(ids.reduce((s, iid) => s + (Number(row.item_amounts?.[iid]) || 0), 0) * 100) / 100
              allocated += amount
            }
            rowsByGroup.get(gid)?.push({ ...row, amount, order_item_ids: ids })
            remainingByGroup.set(gid, Math.max(0, (remainingByGroup.get(gid) ?? 0) - amount))
          })
        } else {
          // Amount-only row (Eşit Böl / Tutar Gir / Tek) — waterfall across groups
          let left = Number(row.amount)
          for (const info of infos) {
            if (left <= 0.001) break
            const gid = info.group.localId
            const rem = remainingByGroup.get(gid) ?? 0
            const isLast = info === infos[infos.length - 1]
            const take = isLast ? left : Math.min(left, rem)
            if (take <= 0.001) continue
            const amount = Math.round(take * 100) / 100
            rowsByGroup.get(gid)?.push({ ...row, amount, order_item_ids: undefined })
            remainingByGroup.set(gid, Math.max(0, rem - amount))
            left = Math.round((left - amount) * 100) / 100
          }
        }
      }

      // 3. Record payments per group and decide which groups close
      const coveredByGroup = new Map()
      for (const info of infos) {
        const rows = rowsByGroup.get(info.group.localId) ?? []
        const paidSet = getPaidItemIds(info.orderId)
        const mappedRows = rows
          .map(r => ({
            amount: r.amount,
            payment_method: r.payment_method,
            payer_label: r.payer_label ?? null,
            order_item_ids: (r.order_item_ids ?? [])
              .map(iid => info.itemIdMap[iid])
              .filter(dbId => dbId != null && !paidSet.has(dbId)),
          }))
          .filter(r => Number(r.amount) > 0)
        info.completed = false
        info.paidNow = getOrderTotalPaid(info.orderId)
        if (mappedRows.length) {
          paymentsWritten = true
          const payRes = await addPayments({
            orderLocalId: info.orderId,
            orderRemoteId: info.remoteId ? Number(info.remoteId) : null,
            tableId,
            total: info.gTotal,
            // Garson ADI değil, Supabase kullanıcı kimliği. Ad zaten
            // orders.waiter_name'de saklanıyor; buraya ad yazmak ödemenin
            // hiç senkron olamamasına yol açıyordu (22P02).
            processedBy: getStaffUidByName(transactionData.waiterName),
            rows: mappedRows,
          })
          info.completed = payRes.completed
          info.paidNow = payRes.paid
        }
        coveredByGroup.set(
          info.group.localId,
          new Set(rows.flatMap(r => (r.order_item_ids ?? []).map(String)))
        )
      }

      // isFullPayment yuvarlama artığı kalsa bile kapsamdaki her şeyi kapatır.
      // closeWithRemainder ise kasiyerin bilinçli kararı: yuvarlama payını aşan
      // gerçek bir kalan var ama masa yine de kapatılacak (müşteri gitti vb.).
      const lowStock = []
      let anyClosed = false
      for (const info of infos) {
        const close = transactionData.isFullPayment || transactionData.closeWithRemainder || info.completed
        info.close = close
        if (!close) continue
        anyClosed = true
        const gSub = groupSubtotal(info.group.items)
        const panelDiscount = allSub > 0 ? Math.round(discount * (gSub / allSub) * 100) / 100 : 0

        // Tahsil edilmeyen fark indirim olarak yazılır ve sipariş tutarı
        // gerçekten alınan paraya çekilir — yoksa ciro, kasaya hiç girmemiş
        // bir parayı girmiş gibi gösterir. Yuvarlama payının altındaki fark
        // yok sayılır, böylece normal kapanışlarda davranış birebir aynı kalır.
        const paidForGroup = getOrderTotalPaid(info.orderId)
        const rawShort = gSub - panelDiscount - paidForGroup
        const shortfall = rawShort > PAYMENT_TOLERANCE ? Math.round(rawShort * 100) / 100 : 0

        await completeActiveOrder(info.orderId, {
          subtotal: gSub,
          tax: 0,
          discount: Math.round((panelDiscount + shortfall) * 100) / 100,
          total: shortfall > 0 ? Math.round((gSub - panelDiscount - shortfall) * 100) / 100 : null,
          closedAt: transactionData.closedAt,
        })
        if (shortfall > 0) {
          console.warn(`[Tables] Masa ${tableId} kalanla kapatıldı — ${shortfall.toFixed(2)} ₺ indirim olarak yazıldı`)
        }
        const warnings = consumeIngredients(info.group.items ?? [])
        if (warnings?.length) lowStock.push(...warnings)
      }

      // 4. Update runtime state: mark paid items, drop closed groups
      setRuntimeStates(prev => {
        const existing = prev[tableId]
        if (!existing) return prev
        const newOrders = (existing.orders ?? [])
          .map(o => {
            const info = infos.find(i => i.group.localId === o.localId)
            if (!info) return o
            if (info.close) return null
            const covered = coveredByGroup.get(o.localId) ?? new Set()
            // info.group carries the split-adjusted items — a partially paid
            // line is now two lines, so use it instead of the stale o.items
            return {
              ...o,
              persistedOrderId: info.orderId,
              supabaseOrderId: o.supabaseOrderId ?? (info.remoteId ? Number(info.remoteId) : null),
              paidAmount: info.paidNow,
              items: info.group.items.map(i => covered.has(String(i.id)) ? { ...i, paid: true } : i),
            }
          })
          .filter(Boolean)
        if (newOrders.length === 0) {
          const next = { ...prev }
          delete next[tableId]
          return next
        }
        return { ...prev, [tableId]: { ...existing, orders: newOrders } }
      })
      if (transactionData.isFullPayment && !scopeGroupLocalId) setSelectedTableId(null)

      if (lowStock.length) setLowStockAlerts(lowStock)
      console.log(`[Tables] ✓ ${transactionData.isFullPayment ? 'Order closed' : 'Partial payment'} — Masa ${tableId} | ₺${transactionData.paymentRows?.reduce((s, r) => s + Number(r.amount), 0).toFixed(2)}`)
      // A group just closed — free the table remotely if nothing else is
      // active there. Arka planda: kasiyer bunu beklemez. Kapanan
      // siparislerin "tamamlandi" durumu sunucuya henuz ulasmamis olabilir,
      // o yuzden sayima katilmiyorlar.
      if (anyClosed) {
        freeTableRemotely(tableId, infos.filter(i => i.close).map(i => i.remoteId))
      }
      if (isOnline) triggerSync()

      // İşlem gerçekten başarılı oldu — ödeme modalını ancak şimdi kapat.
      setPaymentTable(null)
      setPaymentOrder(null)
      return true
    } catch (e) {
      console.error('[Tables] Failed to record payment', e)
      setPaymentError({
        tableId,
        message: paymentsWritten
          ? 'Ödeme işlenirken hata oluştu. Tutar kısmen kaydedilmiş olabilir — tekrar tahsil etmeden önce masayı ve Siparişler sayfasını kontrol edin, aynı tutarı iki kez almayın.'
          : `Ödeme KAYDEDİLMEDİ — masa açık, tutar değişmedi, tekrar deneyebilirsiniz. Sorun sürerse bu mesajı bildirin. (${e?.message ?? e})`,
      })
      return false
    }
  }

  const handlePaymentComplete = (transactionData) => applyPaymentTx(transactionData, null)
  const handlePartialPaymentComplete = (transactionData) =>
    applyPaymentTx(transactionData, transactionData.subOrderLocalId)

  // Guards a double-click on Onayla/Reddet: both clicks see the same
  // qrQueue[0], so without this the queue gets sliced twice and the NEXT
  // order silently disappears.
  const qrActionRef = useRef(null)

  const handleQRApprove = async () => {
    const current = qrQueue[0]
    if (!current) return
    if (qrActionRef.current === current.orderId) return
    qrActionRef.current = current.orderId
    const moreForSameTable = qrQueue.slice(1).some(o => o.tableId === current.tableId)
    setQrQueue(prev => prev.slice(1))
    setRuntimeStates(prev => {
      const existing = prev[current.tableId] ?? {}
      const prevOrders = existing.orders ?? []
      // Same Supabase order already approved as a group → don't duplicate it
      if (prevOrders.some(o => o.supabaseOrderId === current.orderId)) {
        return { ...prev, [current.tableId]: { ...existing, status: 'occupied', type: moreForSameTable ? 'qr' : 'normal' } }
      }
      const qrCount = prevOrders.filter(o => o.supabaseOrderId !== null).length
      const label = qrCount === 0 ? 'QR Sipariş' : `QR Sipariş ${qrCount + 1}`
      const newGroup = { localId: crypto.randomUUID(), label, supabaseOrderId: current.orderId, items: current.orderItems }
      return {
        ...prev,
        [current.tableId]: {
          ...existing,
          status:   'occupied',
          type:     moreForSameTable ? 'qr' : 'normal',
          openTime: existing.openTime ?? getLiveTime(),
          openedAt: existing.openedAt ?? new Date().toISOString(),
          waiter:   existing.waiter ?? 'Garson',
          orders:   [...prevOrders, newGroup],
        },
      }
    })
    setQrTable(null)
    if (current.orderId && isSupabaseReady) {
      try {
        await supabase.from('orders').update({ status: 'active' }).eq('id', current.orderId)
      } catch (e) {
        console.warn('[Tables] Could not update QR order status to active', e)
      }
    }
  }

  const handleQRReject = async () => {
    const current = qrQueue[0]
    if (!current) return
    if (qrActionRef.current === current.orderId) return
    qrActionRef.current = current.orderId
    const moreForSameTable = qrQueue.slice(1).some(o => o.tableId === current.tableId)
    setQrQueue(prev => prev.slice(1))
    if (!moreForSameTable) {
      setRuntimeStates(prev => {
        const next = { ...prev }
        delete next[current.tableId]
        return next
      })
    }
    setQrTable(null)
    if (current.orderId && isSupabaseReady) {
      try {
        await supabase.from('orders').update({ status: 'cancelled' }).eq('id', current.orderId)
        const { data: rem } = await supabase.from('orders').select('id').eq('table_id', current.tableId).eq('status', 'active').limit(1)
        if (!rem?.length) await supabase.from('tables').update({ status: 'empty' }).eq('id', current.tableId)
      } catch (e) {
        console.warn('[Tables] Could not update QR order status to cancelled', e)
      }
    }
  }

  return (
    <div className="tables-page">
      <div className="tables-main">

        {/* ── Header ── */}
        <div className="tables-header">
          <div className="tables-header__left">
            <h1 className="tables-title">Masalar</h1>
            <span className="tables-subtitle">{aktif} açık masa</span>
          </div>

          <div className="tables-header__right">
            <div className="stats-chip">
              <span className="stats-chip__label">AKTİF</span>
              <span className="stats-chip__value">{aktif}</span>
            </div>
            <div className="stats-chip stats-chip--bordered">
              <span className="stats-chip__label">BEKLEYEN</span>
              <span className="stats-chip__value">{bekleyen}</span>
            </div>
            {isAdmin && (
              <button
                className="tables-endday-btn"
                onClick={() => setEndDayOpen(true)}
                title="Günü bitir — raporlar bu andan sonrasını yeni güne yazar"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 2v6M12 16v6M2 12h6M16 12h6" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
                Günü Bitir
              </button>
            )}
            <button
              className={`icon-btn tables-refresh${refreshing ? ' tables-refresh--busy' : ''}`}
              onClick={handleRefresh}
              disabled={refreshing}
              title="Masaları yenile — ekranı veritabanından yeniden kurar"
              aria-label="Masaları yenile"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 2v6h-6" /><path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
                <path d="M3 22v-6h6" /><path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
              </svg>
            </button>
            <div className="stats-clock">
              <span className="stats-clock__label">CANLI SAAT</span>
              <span className="stats-clock__time">{clock}</span>
            </div>
            <button className="icon-btn" aria-label="Bildirimler">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
            </button>
            <button className="icon-btn icon-btn--user" aria-label="Kullanıcı" onClick={() => setProfileOpen(true)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
              </svg>
            </button>
          </div>
        </div>

        {/* ── Low stock alert ── */}
      {lowStockAlerts.length > 0 && (
        <div className="tables-low-stock-banner">
          <span>⚠ Düşük stok: {lowStockAlerts.map(a => `${a.name} (${a.stockAmount} kaldı)`).join(', ')}</span>
          <button className="tables-low-stock-banner__close" onClick={() => setLowStockAlerts([])}>✕</button>
        </div>
      )}

      {/* ── Filter tabs ── */}
        <div className="tables-filter-tabs">
          <button
            className={`tables-filter-tab ${tableFilter === 'all' ? 'tables-filter-tab--active' : ''}`}
            onClick={() => setTableFilter('all')}
          >
            Tüm Masalar
            <span className="tables-filter-tab__count">{displayTables.length}</span>
          </button>
          <button
            className={`tables-filter-tab ${tableFilter === 'open' ? 'tables-filter-tab--active' : ''}`}
            onClick={() => setTableFilter('open')}
          >
            Açık Masalar
            <span className="tables-filter-tab__count tables-filter-tab__count--open">{aktif}</span>
          </button>
        </div>

        {/* ── Table Grid ── */}
        <div className="tables-grid">
          {visibleTables.map(table => (
            <TableCard
              key={table.id}
              table={{
                ...table,
                itemCount: table.orderItems?.length ?? 0,
                total: table.orderItems
                  ? table.orderItems.reduce((s, i) => {
                      const modSum = (i.modifiers || []).reduce((ms, m) => ms + (Number(m.priceDelta) || 0) * (Number(m.quantity) || 1), 0)
                      return s + i.qty * (i.unitPrice + modSum)
                    }, 0)
                  : 0,
              }}
              isSelected={table.id === selectedTableId}
              onClick={() => handleCardClick(table)}
            />
          ))}
        </div>

      </div>

      {/* ── Order Panel ── */}
      {selectedTable && (
        <OrderPanel
          table={selectedTable}
          tables={displayTables}
          onClose={() => setSelectedTableId(null)}
          onCloseTable={() => setPaymentTable(selectedTable)}
          onAddItem={(tableId, product, modifiers) => handleAddItem(tableId, product, selectedTable.activeGroupId ?? null, modifiers)}
          onUpdateNote={handleUpdateItemModifiers}
          onUpdateQty={handleUpdateQty}
          onRemoveItem={handleRemoveItem}
          onNewGroup={handleNewGroup}
          onMoveWholeTable={handleMoveWholeTable}
          onMoveItemsToTable={handleMoveItemsToTable}
          onSetDiscount={handleSetDiscount}
          onCancelTable={requestCancelTable}
          onSetGuestLabel={handleSetGuestLabel}
          onSetGroupLabel={handleSetGroupLabel}
          onMoveGroupToTable={handleMoveGroupToTable}
          onPayOrder={(tableId, subOrderLocalId) => {
            const tbl = displayTables.find(t => t.id === tableId)
            const order = (runtimeStates[tableId]?.orders ?? []).find(o => o.localId === subOrderLocalId)
            if (tbl && order) setPaymentOrder({ ...order, tableId })
          }}
        />
      )}

      {paymentOrder && (
        <PaymentModal
          table={displayTables.find(t => t.id === paymentOrder.tableId) ?? {}}
          partialOrder={paymentOrder}
          alreadyPaid={paymentOrder.paidAmount ?? 0}
          submitting={payingTableIds.has(paymentOrder.tableId)}
          errorMessage={paymentError?.tableId === paymentOrder.tableId ? paymentError.message : null}
          onClose={() => { setPaymentOrder(null); setPaymentError(null) }}
          onComplete={handlePartialPaymentComplete}
          onSetDiscount={handleSetDiscount}
        />
      )}

      {paymentTable && (
        <PaymentModal
          table={paymentTable}
          alreadyPaid={(paymentTable.orders ?? []).reduce((s, o) => s + (o.paidAmount || 0), 0)}
          submitting={payingTableIds.has(paymentTable.id)}
          errorMessage={paymentError?.tableId === paymentTable.id ? paymentError.message : null}
          onClose={() => { setPaymentTable(null); setPaymentError(null) }}
          onComplete={handlePaymentComplete}
          onSetDiscount={handleSetDiscount}
        />
      )}

      {/* Masayı İptal Et — onay */}
      <ConfirmModal
        open={!!cancelTarget}
        title="Masayı iptal et"
        danger
        confirmText={cancelling ? 'İptal ediliyor…' : 'Evet, iptal et'}
        cancelText="Vazgeç"
        onCancel={() => !cancelling && setCancelTarget(null)}
        onConfirm={handleCancelTable}
        message={cancelTarget && (
          <div className="tables-endday-body">
            <p>
              {cancelTarget.scopeGroupLocalId ? (
                <><strong>{cancelTarget.tableName}</strong> masasındaki <strong>{cancelTarget.groupLabel ?? 'seçili sipariş'}</strong> grubu iptal edilecek.</>
              ) : (
                <><strong>{cancelTarget.tableName}</strong> masasındaki <strong>tüm siparişler</strong> iptal edilecek.</>
              )}
            </p>
            <p className="tables-endday-meta">
              {cancelTarget.itemCount} ürün · ₺{cancelTarget.total.toLocaleString('tr-TR', { minimumFractionDigits: 2 })} tutarındaki sipariş silinecek. Bu işlem geri alınamaz.
            </p>
          </div>
        )}
      />

      {/* Günü bitirme onayı */}
      <ConfirmModal
        open={endDayOpen}
        title="Günü bitir"
        danger={false}
        confirmText={endingDay ? 'Bitiriliyor…' : 'Evet, günü bitir'}
        cancelText="Vazgeç"
        onCancel={() => setEndDayOpen(false)}
        onConfirm={handleEndDay}
        message={
          <div className="tables-endday-body">
            <p>
              Bu andan itibaren yapılan satışlar <strong>yeni güne</strong> yazılacak.
              Gece açık kalınan saatler bugünün cirosunda kalır.
            </p>
            {lastClosureIso ? (
              <p className="tables-endday-meta">
                Son gün bitirme:{' '}
                {new Date(lastClosureIso).toLocaleString('tr-TR', {
                  day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
                })}
              </p>
            ) : (
              <p className="tables-endday-meta">
                İlk gün bitirme kaydı — bundan öncesi takvim gününe göre raporlanır.
              </p>
            )}
          </div>
        }
      />

      {/* Gün bitirmeyi unutma hatırlatması — yalnızca bilgilendirme */}
      {showReminder && (
        <div className="tables-reminder-overlay" onClick={() => setReminderDismissed(true)}>
          <div className="tables-reminder" onClick={e => e.stopPropagation()}>
            <div className="tables-reminder__icon">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" /><path d="M12 8v5M12 16h.01" />
              </svg>
            </div>
            <h3 className="tables-reminder__title">Günü sonlandırmayı unuttunuz mu?</h3>
            <p className="tables-reminder__text">
              Son gün bitirmenin üzerinden <strong>{Math.floor(hoursSince)} saat</strong> geçti.
              O zamandan beri yapılan tüm satışlar aynı güne yazılıyor.
            </p>
            <div className="tables-reminder__actions">
              <button className="tables-reminder__later" onClick={() => setReminderDismissed(true)}>
                Şimdilik kapat
              </button>
              {isAdmin && (
                <button
                  className="tables-reminder__go"
                  onClick={() => { setReminderDismissed(true); setEndDayOpen(true) }}
                >
                  Günü bitir
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {qrTable && (
        <QRApprovalModal
          table={qrTable}
          onApprove={handleQRApprove}
          onReject={handleQRReject}
        />
      )}

      {profileOpen && (
        <ProfileModal
          user={currentUser}
          onClose={() => setProfileOpen(false)}
          onLogout={() => { setProfileOpen(false); logoutUser() }}
        />
      )}
    </div>
  )
}

// ── Profile Modal ─────────────────────────────────────────────────

function ProfileModal({ user, onClose, onLogout }) {
  const initials = user?.email
    ? user.email.slice(0, 2).toUpperCase()
    : '?'

  const roleLabel = user?.role === 'admin' ? 'Yönetici' : (user?.role ?? '—')

  const today = new Date().toLocaleDateString('tr-TR', {
    day: '2-digit', month: 'long', year: 'numeric',
  })

  return (
    <div className="profile-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="profile-modal">

        <button className="profile-modal__close-x" onClick={onClose} aria-label="Kapat">
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M5 5l10 10M15 5L5 15" strokeLinecap="round"/>
          </svg>
        </button>

        {/* Avatar */}
        <div className="profile-modal__avatar">{initials}</div>

        {/* Info */}
        <div className="profile-modal__info">
          <p className="profile-modal__email">{user?.email ?? '—'}</p>
          <span className="profile-modal__role-badge">{roleLabel}</span>
        </div>

        {/* Details */}
        <div className="profile-modal__details">
          <div className="profile-modal__detail-row">
            <span className="profile-modal__detail-label">Oturum tarihi</span>
            <span className="profile-modal__detail-value">{today}</span>
          </div>
          <div className="profile-modal__detail-row">
            <span className="profile-modal__detail-label">Kullanıcı ID</span>
            <span className="profile-modal__detail-value">#{user?.id ?? '—'}</span>
          </div>
        </div>

        {/* Logout */}
        <button className="profile-modal__logout" onClick={onLogout}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
            <polyline points="16 17 21 12 16 7"/>
            <line x1="21" y1="12" x2="9" y2="12"/>
          </svg>
          Çıkış Yap
        </button>

      </div>
    </div>
  )
}

export default Tables
