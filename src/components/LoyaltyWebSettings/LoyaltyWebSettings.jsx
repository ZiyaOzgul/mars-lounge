import { useState, useEffect, useCallback } from 'react'
import ConfirmModal from '../ConfirmModal/ConfirmModal.jsx'
import PromotionDialog from '../PromotionDialog/PromotionDialog.jsx'
import {
  getSiteSettings, updateSiteSettings, listPromotions, createPromotion,
  updatePromotion, deletePromotion,
} from '../../lib/supabase.js'
import {
  STAMP_GOAL_MIN, STAMP_GOAL_MAX, STAMP_LABEL_MAX, toRemoteId, validateStampSettings,
} from '../../lib/stamps.js'
import './LoyaltyWebSettings.css'

const THEMES = [
  { id: 'none', label: 'Yok' },
  { id: 'winter', label: 'Kış (kar efekti)' },
]

function fmtRange(p) {
  const f = (iso) => new Date(iso).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Istanbul' })
  if (!p.starts_at && !p.ends_at) return 'Süresiz'
  return `${p.starts_at ? f(p.starts_at) : '…'} → ${p.ends_at ? f(p.ends_at) : '…'}`
}

// Ayarlar > "Sadakat ve Web". Yalnızca çevrimiçi: site_settings / promotions
// Supabase'te yaşar (kasa yerelinde karşılığı yok). Kategori ve ürün kimlikleri:
// kasadaki `id` YEREL, Supabase karşılığı `remote_id` — tüm eşleme remote_id ile.
function LoyaltyWebSettings({ isOnline, categories, products }) {
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState(null)

  // Damga kartı formu
  const [enabled, setEnabled] = useState(false)
  const [goal, setGoal] = useState('10')
  const [label, setLabel] = useState('')
  const [catIds, setCatIds] = useState([])
  const [stampMsg, setStampMsg] = useState(null) // { kind, text }
  const [stampSaving, setStampSaving] = useState(false)

  // Tema
  const [theme, setTheme] = useState('none')
  const [themeMsg, setThemeMsg] = useState(null)
  const [themeSaving, setThemeSaving] = useState(false)

  // Web önerileri
  const [promos, setPromos] = useState([])
  const [promoMsg, setPromoMsg] = useState(null)
  const [dialog, setDialog] = useState(null) // null | { promo: obj|null }
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [busyId, setBusyId] = useState(null)

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const [cfg, list] = await Promise.all([getSiteSettings(), listPromotions()])
      if (cfg) {
        setEnabled(!!cfg.stamps_enabled)
        setGoal(String(cfg.stamp_goal ?? 10))
        setLabel(cfg.stamp_reward_label ?? '')
        setCatIds((cfg.stamp_category_ids ?? []).map(Number))
        setTheme(cfg.web_theme ?? 'none')
      }
      setPromos(list)
      setLoaded(true)
    } catch (e) {
      setLoadError(e?.message ?? String(e))
    }
  }, [])

  useEffect(() => { if (isOnline) load() }, [isOnline, load])

  if (!isOnline) {
    return <p className="lw-offline">Bu bölüm internet bağlantısı gerektirir</p>
  }
  if (loadError) {
    return (
      <div className="lw-banner lw-banner--error">
        <span>Ayarlar okunamadı: {loadError}</span>
        <button className="lw-btn" onClick={load}>Tekrar Dene</button>
      </div>
    )
  }
  if (!loaded) return <p className="lw-muted">Yükleniyor…</p>

  const toggleCat = (rid) => setCatIds(prev => prev.includes(rid) ? prev.filter(x => x !== rid) : [...prev, rid])

  const saveStamps = async () => {
    const err = validateStampSettings({ goal, label })
    if (err) { setStampMsg({ kind: 'error', text: err }); return }
    setStampSaving(true)
    setStampMsg(null)
    try {
      const row = await updateSiteSettings({
        stamps_enabled: enabled,
        stamp_goal: Number(goal),
        stamp_reward_label: label.trim(),
        stamp_category_ids: catIds,
      })
      setEnabled(!!row.stamps_enabled)
      setGoal(String(row.stamp_goal))
      setLabel(row.stamp_reward_label ?? '')
      setCatIds((row.stamp_category_ids ?? []).map(Number))
      setStampMsg({ kind: 'ok', text: 'Damga kartı ayarları kaydedildi.' })
    } catch (e) {
      setStampMsg({ kind: 'error', text: e?.message ?? String(e) })
    } finally {
      setStampSaving(false)
    }
  }

  const saveTheme = async () => {
    setThemeSaving(true)
    setThemeMsg(null)
    try {
      const row = await updateSiteSettings({ web_theme: theme })
      setTheme(row.web_theme ?? 'none')
      setThemeMsg({ kind: 'ok', text: 'Web teması kaydedildi.' })
    } catch (e) {
      setThemeMsg({ kind: 'error', text: e?.message ?? String(e) })
    } finally {
      setThemeSaving(false)
    }
  }

  const productName = (productId) =>
    products.find(p => toRemoteId(p) === Number(productId))?.name ?? `Ürün #${productId} (kasada bulunamadı)`

  const reloadPromos = async () => setPromos(await listPromotions())

  const savePromo = async (payload) => {
    if (dialog?.promo) await updatePromotion(dialog.promo.id, payload)
    else await createPromotion(payload)
    await reloadPromos()
    setDialog(null)
    setPromoMsg({ kind: 'ok', text: 'Öneri kaydedildi.' })
  }

  const toggleActive = async (p) => {
    setBusyId(p.id)
    setPromoMsg(null)
    try {
      await updatePromotion(p.id, { is_active: !p.is_active })
      await reloadPromos()
    } catch (e) {
      setPromoMsg({ kind: 'error', text: e?.message ?? String(e) })
    } finally {
      setBusyId(null)
    }
  }

  const confirmDelete = async () => {
    const target = deleteTarget
    setDeleteTarget(null)
    if (!target) return
    setBusyId(target.id)
    setPromoMsg(null)
    try {
      await deletePromotion(target.id)
      await reloadPromos()
      setPromoMsg({ kind: 'ok', text: 'Öneri silindi.' })
    } catch (e) {
      setPromoMsg({ kind: 'error', text: e?.message ?? String(e) })
    } finally {
      setBusyId(null)
    }
  }

  const nextSort = promos.reduce((m, p) => Math.max(m, Number(p.sort_order) || 0), 0) + 1
  const knownRemote = new Set(categories.map(toRemoteId).filter(x => x != null))
  const unknownCount = catIds.filter(id => !knownRemote.has(id)).length

  return (
    <div className="lw">
      {/* ── Damga Kartı ── */}
      <section className="lw-block">
        <h3 className="lw-block__title">Damga Kartı</h3>
        <label className="lw-check">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          <span>Damga kartı açık</span>
        </label>
        <div className="lw-row">
          <div className="lw-field">
            <label className="lw-label">Ödül için damga sayısı ({STAMP_GOAL_MIN}-{STAMP_GOAL_MAX})</label>
            <input
              className="lw-input lw-input--short"
              type="number" min={STAMP_GOAL_MIN} max={STAMP_GOAL_MAX} step="1"
              value={goal} onChange={e => setGoal(e.target.value)}
            />
          </div>
          <div className="lw-field lw-field--grow">
            <label className="lw-label">Ödül adı ({label.length}/{STAMP_LABEL_MAX})</label>
            <input
              className="lw-input"
              maxLength={STAMP_LABEL_MAX} value={label}
              placeholder="Örn. Kahve"
              onChange={e => setLabel(e.target.value)}
            />
          </div>
        </div>
        <div className="lw-field">
          <label className="lw-label">Damga sayılan kategoriler</label>
          <div className="lw-cats">
            {categories.length === 0 && <span className="lw-muted">Kategori yok.</span>}
            {categories.map(c => {
              const rid = toRemoteId(c)
              return (
                <label key={c.id} className={`lw-cat ${rid == null ? 'lw-cat--off' : ''}`}>
                  <input
                    type="checkbox"
                    disabled={rid == null}
                    checked={rid != null && catIds.includes(rid)}
                    onChange={() => rid != null && toggleCat(rid)}
                  />
                  <span>{c.name}{rid == null ? ' (senkron bekliyor)' : ''}</span>
                </label>
              )
            })}
          </div>
          {unknownCount > 0 && (
            <span className="lw-muted">Kasada karşılığı olmayan {unknownCount} kategori seçili kalacak.</span>
          )}
        </div>
        {stampMsg && <div className={`lw-banner lw-banner--${stampMsg.kind}`}>{stampMsg.text}</div>}
        <button className="lw-btn lw-btn--primary" onClick={saveStamps} disabled={stampSaving}>
          {stampSaving ? 'Kaydediliyor…' : 'Kaydet'}
        </button>
      </section>

      {/* ── Web Teması ── */}
      <section className="lw-block">
        <h3 className="lw-block__title">Web Teması</h3>
        <div className="lw-themes">
          {THEMES.map(t => (
            <label key={t.id} className={`lw-theme ${theme === t.id ? 'lw-theme--on' : ''}`}>
              <input type="radio" name="web-theme" checked={theme === t.id} onChange={() => setTheme(t.id)} />
              <span>{t.label}</span>
            </label>
          ))}
        </div>
        {themeMsg && <div className={`lw-banner lw-banner--${themeMsg.kind}`}>{themeMsg.text}</div>}
        <button className="lw-btn lw-btn--primary" onClick={saveTheme} disabled={themeSaving}>
          {themeSaving ? 'Kaydediliyor…' : 'Kaydet'}
        </button>
      </section>

      {/* ── Web Önerileri ── */}
      <section className="lw-block">
        <div className="lw-block__head">
          <h3 className="lw-block__title">Web Önerileri</h3>
          <button className="lw-btn lw-btn--primary" onClick={() => setDialog({ promo: null })}>+ Öneri Ekle</button>
        </div>
        <p className="lw-muted">QR menüyü açan müşteriye, aktif ve tarihi uygun öneriler pencere olarak gösterilir.</p>
        {promoMsg && <div className={`lw-banner lw-banner--${promoMsg.kind}`}>{promoMsg.text}</div>}
        {promos.length === 0 ? (
          <p className="lw-muted">Henüz öneri yok.</p>
        ) : (
          <div className="lw-promos">
            {promos.map(p => (
              <div key={p.id} className={`lw-promo ${p.is_active ? '' : 'lw-promo--off'}`}>
                <span className="lw-promo__order">{p.sort_order}</span>
                <div className="lw-promo__info">
                  <strong>{productName(p.product_id)}</strong>
                  <span><em className="lw-promo__badge">{p.badge}</em> {p.message || ''}</span>
                  <span className="lw-muted">{fmtRange(p)}</span>
                </div>
                <label className="lw-check" title="Aktif / pasif">
                  <input type="checkbox" checked={!!p.is_active} disabled={busyId === p.id} onChange={() => toggleActive(p)} />
                  <span>Aktif</span>
                </label>
                <button className="lw-btn" disabled={busyId === p.id} onClick={() => setDialog({ promo: p })}>Düzenle</button>
                <button className="lw-btn lw-btn--danger" disabled={busyId === p.id} onClick={() => setDeleteTarget(p)}>Sil</button>
              </div>
            ))}
          </div>
        )}
      </section>

      {dialog && (
        <PromotionDialog
          promotion={dialog.promo}
          products={products}
          nextSortOrder={nextSort}
          onSave={savePromo}
          onCancel={() => setDialog(null)}
        />
      )}
      <ConfirmModal
        open={!!deleteTarget}
        title="Öneriyi Sil"
        message={deleteTarget ? `"${productName(deleteTarget.product_id)}" önerisi kalıcı olarak silinecek.` : ''}
        confirmText="Sil"
        cancelText="İptal"
        danger
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}

export default LoyaltyWebSettings
