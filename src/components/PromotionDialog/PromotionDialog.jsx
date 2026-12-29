import { useState } from 'react'
import {
  PROMO_BADGE_MAX, PROMO_MESSAGE_MAX, PROMO_BADGE_PRESETS,
  buildPromotionPayload, isoToLocalInput,
} from '../../lib/stamps.js'
import './PromotionDialog.css'

// Web önerisi ekle / düzenle. Ürün seçimi: kasadaki ürünlerden (yalnızca
// Supabase karşılığı olanlar; promotions.product_id Supabase kimliğidir).
// Tarihler Türkiye saatiyle girilir, ISO'ya stamps.js çevirir.
function PromotionDialog({ promotion, products, nextSortOrder, onSave, onCancel }) {
  const [productId, setProductId] = useState(promotion?.product_id ?? null)
  const [query, setQuery] = useState('')
  const [badge, setBadge] = useState(promotion?.badge ?? 'Yeni')
  const [message, setMessage] = useState(promotion?.message ?? '')
  const [startsLocal, setStartsLocal] = useState(isoToLocalInput(promotion?.starts_at))
  const [endsLocal, setEndsLocal] = useState(isoToLocalInput(promotion?.ends_at))
  const [isActive, setIsActive] = useState(promotion?.is_active ?? true)
  const [sortOrder, setSortOrder] = useState(String(promotion?.sort_order ?? nextSortOrder ?? 0))
  const [error, setError] = useState(null)
  const [saving, setSaving] = useState(false)

  const selectable = products.filter(p => p.remote_id != null)
  const q = query.trim().toLocaleLowerCase('tr-TR')
  const shown = (q ? selectable.filter(p => p.name.toLocaleLowerCase('tr-TR').includes(q)) : selectable).slice(0, 60)
  const selected = selectable.find(p => Number(p.remote_id) === Number(productId))

  const submit = async () => {
    if (saving) return
    const { error: err, payload } = buildPromotionPayload({
      productId, badge, message, startsLocal, endsLocal, isActive, sortOrder,
    })
    if (err) { setError(err); return }
    setError(null)
    setSaving(true)
    try {
      await onSave(payload)
    } catch (e) {
      setError(e?.message ?? String(e))
      setSaving(false)
    }
  }

  return (
    <div className="promo-overlay" onClick={() => !saving && onCancel()}>
      <div className="promo-dialog" onClick={e => e.stopPropagation()}>
        <h3 className="promo-dialog__title">{promotion ? 'Öneriyi Düzenle' : 'Yeni Web Önerisi'}</h3>

        <div className="promo-field">
          <label className="promo-label">Ürün</label>
          {selected && <div className="promo-selected">{selected.name}</div>}
          {!selected && productId != null && (
            <div className="promo-selected promo-selected--missing">Ürün kasada bulunamadı (#{productId})</div>
          )}
          <input
            className="promo-input"
            placeholder="Ürün ara…"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <div className="promo-list">
            {shown.length === 0 && <span className="promo-empty">Ürün bulunamadı.</span>}
            {shown.map(p => (
              <button
                key={p.id}
                type="button"
                className={`promo-item ${Number(p.remote_id) === Number(productId) ? 'promo-item--on' : ''}`}
                onClick={() => setProductId(Number(p.remote_id))}
              >
                {p.name}
              </button>
            ))}
          </div>
        </div>

        <div className="promo-field">
          <label className="promo-label">Rozet ({badge.length}/{PROMO_BADGE_MAX})</label>
          <div className="promo-chips">
            {PROMO_BADGE_PRESETS.map(b => (
              <button
                key={b}
                type="button"
                className={`promo-chip ${badge === b ? 'promo-chip--on' : ''}`}
                onClick={() => setBadge(b)}
              >
                {b}
              </button>
            ))}
          </div>
          <input
            className="promo-input"
            value={badge}
            maxLength={PROMO_BADGE_MAX}
            onChange={e => setBadge(e.target.value)}
          />
        </div>

        <div className="promo-field">
          <label className="promo-label">Mesaj ({message.length}/{PROMO_MESSAGE_MAX})</label>
          <textarea
            className="promo-input promo-textarea"
            value={message}
            maxLength={PROMO_MESSAGE_MAX}
            onChange={e => setMessage(e.target.value)}
            placeholder="İsteğe bağlı kısa açıklama"
          />
        </div>

        <div className="promo-row">
          <div className="promo-field">
            <label className="promo-label">Başlangıç (isteğe bağlı)</label>
            <input className="promo-input" type="datetime-local" value={startsLocal} onChange={e => setStartsLocal(e.target.value)} />
          </div>
          <div className="promo-field">
            <label className="promo-label">Bitiş (isteğe bağlı)</label>
            <input className="promo-input" type="datetime-local" value={endsLocal} onChange={e => setEndsLocal(e.target.value)} />
          </div>
        </div>

        <div className="promo-row">
          <label className="promo-check">
            <input type="checkbox" checked={isActive} onChange={e => setIsActive(e.target.checked)} />
            <span>Aktif</span>
          </label>
          <div className="promo-field promo-field--inline">
            <label className="promo-label">Sıra</label>
            <input className="promo-input promo-input--short" type="number" step="1" value={sortOrder} onChange={e => setSortOrder(e.target.value)} />
          </div>
        </div>

        {error && <div className="promo-error">{error}</div>}

        <div className="promo-actions">
          <button type="button" className="promo-btn" onClick={onCancel} disabled={saving}>İptal</button>
          <button type="button" className="promo-btn promo-btn--primary" onClick={submit} disabled={saving}>
            {saving ? 'Kaydediliyor…' : 'Kaydet'}
          </button>
        </div>
      </div>
    </div>
  )
}

export default PromotionDialog
