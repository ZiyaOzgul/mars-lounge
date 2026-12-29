import { createClient } from '@supabase/supabase-js'
import { compressToWebp, contentTypeForName, IMAGE_PROFILES } from './imageCompress.js'

const url        = import.meta.env.VITE_SUPABASE_URL
const key        = import.meta.env.VITE_SUPABASE_ANON_KEY

// Single-window Electron desktop app — navigator.locks cross-tab coordination is unnecessary
// and has been observed to deadlock (getSession hangs → all subsequent auth and PostgREST
// calls block because they wait for the JWT). Pass-through lock disables cross-tab queueing.
const noLock = (_name, _acquireTimeout, fn) => fn()

// supabase is null when env vars are not configured (offline / dev without credentials)
// Realtime yeniden baglanma araligi. Varsayilan kisa bir merdivenden sonra
// 10 saniyede sabitleniyor; sunucu uzun sure ulasilamaz oldugunda bu saatte
// ~360 baglanti denemesi demek. 3 Ekim 2026'daki kota kilidinde loglarda
// saatte 250-350 basarisiz websocket denemesi vardi. Kisa kopmalar yine
// saniyeler icinde toparlaniyor; uzun kesintide 2 dakikada bire iniyor.
const REALTIME_RECONNECT_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000]
const realtimeReconnectAfterMs = (tries) =>
  REALTIME_RECONNECT_MS[tries - 1] ?? 120_000

export const supabase = url && key
  ? createClient(url, key, {
      auth: { lock: noLock },
      realtime: { reconnectAfterMs: realtimeReconnectAfterMs },
    })
  : null
export const isSupabaseReady = !!supabase

if (import.meta.env.DEV) {
  console.log('[Supabase] config', {
    urlHost: url ? new URL(url).host : '(missing)',
    anonKeyPrefix: key ? key.slice(0, 12) + '…' : '(missing)',
    isReady: !!(url && key),
  })
}

// Ayrıcalıklı personel işlemleri "staff-admin" Edge Function'ında yaşar —
// service role key artık uygulama paketine girmez. Fonksiyon, çağıranın
// JWT'sinin admin olduğunu sunucuda doğrular.
async function invokeStaffAdmin(payload) {
  if (!supabase) throw new Error('Supabase yapılandırılmamış. .env dosyasını kontrol edin.')
  const { data, error } = await supabase.functions.invoke('staff-admin', { body: payload })
  if (error) {
    // FunctionsHttpError: sunucunun döndürdüğü Türkçe mesajı yüzeye çıkar
    let msg = error.message
    try {
      const body = await error.context?.json?.()
      if (body?.error) msg = body.error
    } catch { /* gövde okunamadı — genel mesajla devam */ }
    throw new Error(msg)
  }
  if (data?.error) throw new Error(data.error)
  return data
}

export async function createStaffUser(email, password, fullName, permissions) {
  const data = await invokeStaffAdmin({ action: 'create', email, password, fullName, permissions })
  return data.uid
}

export async function updateStaffPermissions(supabaseUid, permissions) {
  await invokeStaffAdmin({ action: 'update-permissions', uid: supabaseUid, permissions })
}

export async function deleteStaffUser(supabaseUid) {
  await invokeStaffAdmin({ action: 'delete', uid: supabaseUid })
  // profile auto-deletes via ON DELETE CASCADE
}

export async function listMembers() {
  const data = await invokeStaffAdmin({ action: 'list-members' })
  return data.members
}

export async function setMemberPoints(uid, points) {
  const data = await invokeStaffAdmin({ action: 'set-points', uid, points })
  return data.points
}

export async function deleteMember(uid) {
  await invokeStaffAdmin({ action: 'delete', uid })
}

// ── Damga karti + web menu (site_settings / promotions / stamp_*) ─────────
// BILEREK syncHealth'e (noteWriteRejected) baglanmaz: bu cagrilar siparis/odeme
// kuyrugunun parcasi degil; hatalari cagiran yerde gosterilir ve kirmizi
// "OTURUM SORUNU" bandini tetiklemez.

function requireClient() {
  if (!supabase) throw new Error('Supabase yapılandırılmamış.')
  return supabase
}

export async function getSiteSettings() {
  const { data, error } = await requireClient()
    .from('site_settings')
    .select('stamps_enabled, stamp_goal, stamp_reward_label, stamp_category_ids, web_theme')
    .eq('id', 1)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return data
}

// RLS: yalnizca personel UPDATE yapabilir; yetkisiz guncelleme HATA VERMEZ,
// 0 satiri etkiler. Bu yuzden .select() ile donen satir sayisina bakilir.
export async function updateSiteSettings(patch) {
  const { data, error } = await requireClient()
    .from('site_settings')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', 1)
    .select()
  if (error) throw new Error(error.message)
  if (!data || data.length === 0) throw new Error('Kaydedilemedi — yetkiniz yok ya da ayar satırı bulunamadı.')
  return data[0]
}

export async function listPromotions() {
  const { data, error } = await requireClient()
    .from('promotions')
    .select('*')
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true })
  if (error) throw new Error(error.message)
  return data ?? []
}

export async function createPromotion(payload) {
  const { data, error } = await requireClient().from('promotions').insert(payload).select()
  if (error) throw new Error(error.message)
  if (!data || data.length === 0) throw new Error('Öneri eklenemedi — yetkiniz olmayabilir.')
  return data[0]
}

export async function updatePromotion(id, payload) {
  const { data, error } = await requireClient()
    .from('promotions')
    .update({ ...payload, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
  if (error) throw new Error(error.message)
  if (!data || data.length === 0) throw new Error('Öneri güncellenemedi — yetkiniz yok ya da kayıt silinmiş.')
  return data[0]
}

export async function deletePromotion(id) {
  const { data, error } = await requireClient().from('promotions').delete().eq('id', id).select()
  if (error) throw new Error(error.message)
  if (!data || data.length === 0) throw new Error('Öneri silinemedi — yetkiniz yok ya da kayıt zaten silinmiş.')
}

/** Tek uyenin damga bakiyesi; satir yoksa 0. */
export async function getStampBalance(userId) {
  const { data, error } = await requireClient()
    .from('stamp_cards').select('balance').eq('user_id', userId).maybeSingle()
  if (error) throw new Error(error.message)
  return data?.balance ?? 0
}

/** Tum uyelerin bakiyesi: { [user_id]: balance } */
export async function listStampBalances() {
  const { data, error } = await requireClient().from('stamp_cards').select('user_id, balance')
  if (error) throw new Error(error.message)
  const map = {}
  for (const r of data ?? []) map[r.user_id] = r.balance ?? 0
  return map
}

async function stampRpc(name, args) {
  const { data, error } = await requireClient().rpc(name, args)
  if (error) throw new Error(error.message)
  return data
}

export const giveStamps = (userId, count, orderId = null, note = null) =>
  stampRpc('give_stamps', { p_user_id: userId, p_count: count, p_order_id: orderId, p_note: note })

export const redeemStamps = (userId, expectedBalance, orderId = null) =>
  stampRpc('redeem_stamps', { p_user_id: userId, p_expected_balance: expectedBalance, p_order_id: orderId })

export const adjustStamps = (userId, delta, note) =>
  stampRpc('adjust_stamps', { p_user_id: userId, p_delta: delta, p_note: note })

/**
 * Upload product image bytes to Supabase Storage bucket "products".
 * Returns the public URL of the uploaded file.
 * @param {ArrayBuffer} bytes - Raw image bytes
 * @param {string} filename   - Filename e.g. "1774611379896.png"
 * @returns {Promise<string>} Public URL
 */
export async function deleteProductImage(filename) {
  if (!supabase) return
  const { error } = await supabase.storage.from('product-images').remove([filename])
  if (error) console.error('[Supabase] ✗ Failed to delete image', error)
}

// Dosya adlari zaman damgali ve her yuklemede yeni — ayni adres asla farkli
// icerik gostermiyor, bu yuzden 1 yillik onbellek guvenli. Eskiden hic
// cacheControl verilmiyordu (varsayilan 1 saat): telefonlar ve Netlify'in
// resim CDN'i ayni dosyayi tekrar tekrar indiriyordu.
const IMAGE_CACHE_CONTROL = '31536000'

// Yuklemeden once WebP'ye cevirip kucultur (bkz. imageCompress.js).
// Donusturme basarisiz olursa ya da kazanc yoksa orijinal, DOGRU turle
// yuklenir — resim yuklemesi bu yuzden asla basarisiz olmamali.
async function uploadMenuImage(bucket, profile, bytes, filename) {
  if (!supabase) throw new Error('Supabase not configured')
  let body = new Blob([bytes], { type: contentTypeForName(filename) })
  let name = filename
  try {
    const out = await compressToWebp(bytes, profile)
    if (out) {
      body = out.blob
      name = filename.replace(/\.[^.]+$/, '') + '.webp'
      console.log(`[Supabase] görsel sıkıştırıldı: ${filename} ${(bytes.byteLength / 1024).toFixed(0)} KB → ${name} ${(out.blob.size / 1024).toFixed(0)} KB (${out.width}×${out.height})`)
    }
  } catch (e) {
    console.warn('[Supabase] görsel sıkıştırılamadı, orijinal yükleniyor', filename, e)
  }
  const { error } = await supabase.storage.from(bucket).upload(name, body, {
    upsert: true,
    contentType: body.type || contentTypeForName(name),
    cacheControl: IMAGE_CACHE_CONTROL,
  })
  if (error) throw error
  const { data } = supabase.storage.from(bucket).getPublicUrl(name)
  return data.publicUrl
}

export async function uploadProductImage(bytes, filename) {
  return uploadMenuImage('product-images', IMAGE_PROFILES.product, bytes, filename)
}

export async function uploadCategoryImage(bytes, filename) {
  // Storage yazma politikalari authenticated ister (anon yazamaz).
  return uploadMenuImage('category-images', IMAGE_PROFILES.category, bytes, filename)
}

export async function resetSupabaseData() {
  if (!supabase) throw new Error('Supabase not configured')
  // Delete in FK-safe order (children before parents). payment_items and
  // order_item_modifiers reference order_items — skipping them makes every
  // parent delete fail on FK and the reset silently half-completes.
  await supabase.from('payment_items').delete().gte('id', 0)
  await supabase.from('payments').delete().gte('id', 0)
  await supabase.from('order_item_modifiers').delete().gte('id', 0)
  await supabase.from('order_items').delete().gte('id', 0)
  await supabase.from('orders').delete().gte('id', 0)
  await supabase.from('product_modifier_excludes').delete().gte('product_id', 0)
  await supabase.from('modifiers').delete().gte('id', 0)
  await supabase.from('product_variants').delete().gte('id', 0)
  await supabase.from('product_ingredients').delete().gte('id', 0)
  await supabase.from('products').delete().gte('id', 0)
  await supabase.from('categories').delete().gte('id', 0)
  await supabase.from('ingredients').delete().gte('id', 0)
}

