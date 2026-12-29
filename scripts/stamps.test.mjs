// Damga karti saf yardimcilari icin cevrimdisi test. Calistir:
//   node scripts/stamps.test.mjs
import assert from 'node:assert/strict'
import {
  suggestedStampCount, clampStampCount, canRedeem, rewardCandidates, rewardDiscountAmount,
  isAlreadyStampedError, localInputToIso, isoToLocalInput, validateStampSettings,
  buildPromotionPayload, resolveProduct, isStampCounted, suggestedStampCountWithReward,
} from '../src/lib/stamps.js'

// Kasa: yerel id'ler Supabase id'lerinden FARKLI
const categories = [
  { id: 1111, remote_id: 5 },   // sayilan
  { id: 2222, remote_id: 6 },   // sayilmayan
  { id: 3333, remote_id: null }, // henuz senkron degil
]
const products = [
  { id: 101, remote_id: 900, categoryId: 1111 },
  { id: 102, remote_id: 901, categoryId: 2222 },
  { id: 103, remote_id: null, categoryId: 3333 },
]
const items = [
  { id: 'a', productId: 101, qty: 2 },
  { id: 'b', productId: 102, qty: 5 },
  { id: 'c', productId: 103, qty: 1 },
  { id: 'd', productId: 101, qty: 1, paid: true },
]

assert.equal(suggestedStampCount(items, products, categories, [5]), 3) // 2 + 1 (odenmis kalem de sayilir)
assert.equal(suggestedStampCount(items, products, categories, []), 0)
assert.equal(suggestedStampCount(items, products, categories, [999]), 0)
// yerel id ile karismamali: 1111 Supabase id'si degil
assert.equal(suggestedStampCount(items, products, categories, [1111]), 0)
assert.equal(suggestedStampCount([{ productId: 101, qty: 50 }], products, categories, [5]), 20) // tavan
assert.equal(suggestedStampCount(null, products, categories, [5]), 0)
// QR kalemi Supabase urun id'si ile gelirse
assert.equal(resolveProduct(900, products).id, 101)
assert.equal(isStampCounted({ productId: 900 }, products, categories, [5]), true)

// Odul: sayilan kalem -1, sayilmayan 0, asla 0'in alti degil
assert.equal(suggestedStampCountWithReward(items, products, categories, [5], items[0]), 2)
assert.equal(suggestedStampCountWithReward(items, products, categories, [5], items[1]), 3)
assert.equal(suggestedStampCountWithReward(items, products, categories, [5], null), 3)
assert.equal(suggestedStampCountWithReward([{ productId: 101, qty: 1 }], products, categories, [5], { productId: 101, qty: 1 }), 0)
assert.equal(suggestedStampCountWithReward([], products, categories, [5], items[0]), 0)

assert.equal(clampStampCount(-3), 0)
assert.equal(clampStampCount('7.9'), 7)
assert.equal(clampStampCount(99), 20)
assert.equal(clampStampCount('x'), 0)

assert.equal(canRedeem(10, 10), true)
assert.equal(canRedeem(9, 10), false)
assert.equal(canRedeem(0, 0), false)

// Odul adaylari: sayilan varsa yalniz onlar, yoksa tum odenmemisler
let c = rewardCandidates(items, products, categories, [5])
assert.deepEqual(c.map(i => i.id), ['a'])
c = rewardCandidates(items, products, categories, [])
assert.deepEqual(c.map(i => i.id), ['a', 'b', 'c'])

assert.equal(rewardDiscountAmount(85, 200), 85)
assert.equal(rewardDiscountAmount(85, 40), 40)   // kalani asmaz
assert.equal(rewardDiscountAmount(85, 0), 0)
assert.equal(rewardDiscountAmount(0, 50), 0)
assert.equal(rewardDiscountAmount(33.333, 100), 33.33)

assert.equal(isAlreadyStampedError('bu siparişe zaten damga basıldı'), true)
assert.equal(isAlreadyStampedError('yetkisiz'), false)

// Tarih: TR saati (UTC+3) <-> ISO
assert.equal(localInputToIso('2026-12-31T20:30'), '2026-12-31T17:30:00.000Z')
assert.equal(localInputToIso('2026-01-01T01:00'), '2025-12-31T22:00:00.000Z')
assert.equal(localInputToIso(''), null)
assert.equal(localInputToIso('abc'), null)
assert.equal(isoToLocalInput('2026-12-31T17:30:00.000Z'), '2026-12-31T20:30')
assert.equal(isoToLocalInput(localInputToIso('2026-06-15T00:00')), '2026-06-15T00:00')
assert.equal(isoToLocalInput(null), '')

assert.equal(validateStampSettings({ goal: 10, label: 'Kahve' }), null)
assert.ok(validateStampSettings({ goal: 1, label: 'Kahve' }))
assert.ok(validateStampSettings({ goal: 51, label: 'Kahve' }))
assert.ok(validateStampSettings({ goal: 5.5, label: 'Kahve' }))
assert.ok(validateStampSettings({ goal: 10, label: '   ' }))
assert.ok(validateStampSettings({ goal: 10, label: 'x'.repeat(41) }))

const ok = buildPromotionPayload({
  productId: 900, badge: ' Yeni ', message: '', startsLocal: '2026-12-01T09:00',
  endsLocal: '2026-12-31T23:59', isActive: true, sortOrder: '3',
})
assert.equal(ok.error, null)
assert.deepEqual(ok.payload, {
  product_id: 900, badge: 'Yeni', message: null,
  starts_at: '2026-12-01T06:00:00.000Z', ends_at: '2026-12-31T20:59:00.000Z',
  is_active: true, sort_order: 3,
})
assert.ok(buildPromotionPayload({ productId: null, badge: 'Yeni' }).error)
assert.ok(buildPromotionPayload({ productId: 1, badge: '' }).error)
assert.ok(buildPromotionPayload({ productId: 1, badge: 'x'.repeat(25) }).error)
assert.ok(buildPromotionPayload({ productId: 1, badge: 'Yeni', message: 'x'.repeat(161) }).error)
assert.ok(buildPromotionPayload({ productId: 1, badge: 'Yeni', startsLocal: '2026-12-02T10:00', endsLocal: '2026-12-02T10:00' }).error)
assert.ok(buildPromotionPayload({ productId: 1, badge: 'Yeni', startsLocal: '2026-12-03T10:00', endsLocal: '2026-12-02T10:00' }).error)
assert.equal(buildPromotionPayload({ productId: 1, badge: 'Yeni', endsLocal: '2026-12-02T10:00' }).error, null)

console.log('stamps.test: tum kontroller gecti')
