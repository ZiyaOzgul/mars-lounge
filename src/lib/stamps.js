// Damga karti (sadakat) — saf yardimcilar. Ag, React ya da Supabase YOK;
// bu yuzden scripts/stamps.test.mjs ile cevrimdisi test edilebilir.
//
// ID ESLEMESI (onemli): kasadaki (sql.js) urun ve kategori `id`leri YEREL
// kimliklerdir (Date.now() tabanli). Supabase `categories.id` / `products.id`
// degerleri kasadaki satirlarin `remote_id` kolonundadir. site_settings.
// stamp_category_ids ve promotions.product_id SUPABASE kimlikleridir; bu
// dosyadaki her esleme `remote_id` uzerinden yapilir, yerel id ile karistirilmaz.

export const STAMP_MAX_PER_GIVE = 20
export const STAMP_GOAL_MIN = 2
export const STAMP_GOAL_MAX = 50
export const STAMP_LABEL_MAX = 40
export const PROMO_BADGE_MAX = 24
export const PROMO_MESSAGE_MAX = 160
export const PROMO_BADGE_PRESETS = ['Yeni', 'Deneyin', 'Şefin Önerisi', 'Sezonun Lezzeti']

// Turkiye yil boyu UTC+3 (yaz saati uygulamasi yok).
const TR_OFFSET_MS = 3 * 60 * 60 * 1000

export function toRemoteId(row) {
  if (!row || row.remote_id == null || row.remote_id === '') return null
  const n = Number(row.remote_id)
  return Number.isFinite(n) ? n : null
}

/** Kasadaki urunu bul: once yerel id, bulunamazsa Supabase id (QR kalemleri). */
export function resolveProduct(productId, products) {
  if (productId == null || !Array.isArray(products)) return null
  return products.find(p => String(p.id) === String(productId))
    ?? products.find(p => p.remote_id != null && String(p.remote_id) === String(productId))
    ?? null
}

/** Urunun kategorisinin SUPABASE kategori kimligi (yoksa null). */
export function categoryRemoteIdOfProduct(product, categories) {
  if (!product || !Array.isArray(categories)) return null
  const cat = categories.find(c => String(c.id) === String(product.categoryId))
  return toRemoteId(cat)
}

export function isStampCounted(item, products, categories, stampCategoryIds) {
  if (!Array.isArray(stampCategoryIds) || stampCategoryIds.length === 0) return false
  const rid = categoryRemoteIdOfProduct(resolveProduct(item?.productId, products), categories)
  if (rid == null) return false
  return stampCategoryIds.some(id => Number(id) === rid)
}

/** Onerilen damga: secili kategorilerdeki kalemlerin adetleri toplami (0..20). */
export function suggestedStampCount(items, products, categories, stampCategoryIds) {
  if (!Array.isArray(items)) return 0
  let sum = 0
  for (const it of items) {
    if (!isStampCounted(it, products, categories, stampCategoryIds)) continue
    const q = Math.floor(Number(it.qty))
    if (Number.isFinite(q) && q > 0) sum += q
  }
  return clampStampCount(sum)
}

/**
 * Ödül kullanıldıysa ücretsiz verilen ürün damga kazandırmaz: sayılan
 * kategoridedeyse öneri 1 azalır (0'ın altına inmez).
 */
export function suggestedStampCountWithReward(items, products, categories, stampCategoryIds, rewardItem) {
  const base = suggestedStampCount(items, products, categories, stampCategoryIds)
  const minus = rewardItem && isStampCounted(rewardItem, products, categories, stampCategoryIds) ? 1 : 0
  return Math.max(0, base - minus)
}

export function clampStampCount(n, max = STAMP_MAX_PER_GIVE) {
  const v = Math.floor(Number(n))
  if (!Number.isFinite(v) || v < 0) return 0
  return Math.min(v, max)
}

export function canRedeem(balance, goal) {
  return Number(goal) > 0 && Number(balance) >= Number(goal)
}

/**
 * Odul adaylari: odenmemis kalemler. Sayilan kategorideki kalem varsa yalnizca
 * onlar (oncelik), hic yoksa herhangi bir odenmemis kalem.
 */
export function rewardCandidates(items, products, categories, stampCategoryIds) {
  const unpaid = (items ?? []).filter(i => !i.paid && Number(i.qty) > 0)
  const counted = unpaid.filter(i => isStampCounted(i, products, categories, stampCategoryIds))
  return counted.length > 0 ? counted : unpaid
}

/** Odul indirimi: TEK adet birim fiyat, kalan tutari asamaz. 2 haneye yuvarlanir. */
export function rewardDiscountAmount(unitPrice, remaining) {
  const u = Number(unitPrice)
  const r = Number(remaining)
  if (!(u > 0) || !(r > 0)) return 0
  return Math.round(Math.min(u, r) * 100) / 100
}

export function isAlreadyStampedError(message) {
  return /zaten damga/i.test(String(message ?? ''))
}

// ── Tarih: datetime-local (Turkiye saati) <-> ISO ────────────────────

/** "2026-12-31T20:30" (TR yerel) -> ISO (UTC). Bos/gecersiz -> null. */
export function localInputToIso(value) {
  if (!value) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value))
  if (!m) return null
  const [, y, mo, d, h, mi] = m.map(Number)
  const ms = Date.UTC(y, mo - 1, d, h, mi) - TR_OFFSET_MS
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** ISO -> "YYYY-MM-DDTHH:mm" (TR yerel). Bos/gecersiz -> ''. */
export function isoToLocalInput(iso) {
  if (!iso) return ''
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return ''
  return new Date(t + TR_OFFSET_MS).toISOString().slice(0, 16)
}

// ── Dogrulama ────────────────────────────────────────────────────────

/** Damga karti ayarlari. Hata mesaji ya da null doner. */
export function validateStampSettings({ goal, label }) {
  const g = Number(goal)
  if (!Number.isInteger(g) || g < STAMP_GOAL_MIN || g > STAMP_GOAL_MAX) {
    return `Damga hedefi ${STAMP_GOAL_MIN}-${STAMP_GOAL_MAX} arasında tam sayı olmalı.`
  }
  const l = String(label ?? '').trim()
  if (l.length < 1 || l.length > STAMP_LABEL_MAX) {
    return `Ödül adı 1-${STAMP_LABEL_MAX} karakter olmalı.`
  }
  return null
}

/**
 * Web onerisi formu. { error, payload } doner; payload sunucuya gidecek alanlar.
 * startsLocal / endsLocal: datetime-local degerleri (TR saati).
 */
export function buildPromotionPayload({ productId, badge, message, startsLocal, endsLocal, isActive, sortOrder }) {
  const pid = Number(productId)
  if (!Number.isFinite(pid) || pid <= 0) return { error: 'Bir ürün seçin.' }
  const b = String(badge ?? '').trim()
  if (b.length < 1 || b.length > PROMO_BADGE_MAX) return { error: `Rozet 1-${PROMO_BADGE_MAX} karakter olmalı.` }
  const msg = String(message ?? '').trim()
  if (msg.length > PROMO_MESSAGE_MAX) return { error: `Mesaj en fazla ${PROMO_MESSAGE_MAX} karakter olabilir.` }
  const startsAt = localInputToIso(startsLocal)
  const endsAt = localInputToIso(endsLocal)
  if (startsLocal && !startsAt) return { error: 'Başlangıç tarihi geçersiz.' }
  if (endsLocal && !endsAt) return { error: 'Bitiş tarihi geçersiz.' }
  if (startsAt && endsAt && !(new Date(endsAt) > new Date(startsAt))) {
    return { error: 'Bitiş tarihi başlangıçtan sonra olmalı.' }
  }
  const order = Math.trunc(Number(sortOrder))
  return {
    error: null,
    payload: {
      product_id: pid,
      badge: b,
      message: msg || null,
      starts_at: startsAt,
      ends_at: endsAt,
      is_active: !!isActive,
      sort_order: Number.isFinite(order) ? order : 0,
    },
  }
}
