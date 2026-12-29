import { useState } from 'react'
import { clampStampCount, STAMP_MAX_PER_GIVE } from '../../lib/stamps.js'
import './StampPanel.css'

function fmt(n) { return `₺${Number(n || 0).toFixed(2)}` }

// Odeme ekranindaki kompakt "Damga Karti" paneli. Yalnizca sunum: tum durum ve
// kararlar PaymentModal'da. (Cevrimdisi / uye yok / damga kapali ise hic cizilmez.)
function StampPanel({
  memberName, balance, goal, rewardLabel,
  categoriesEmpty, suggested,
  stampOn, onStampOn, stampCount, onStampCount, stampsDeferred,
  canRedeem, rewardBlocked, rewardNeedsClose, candidates, reward, onPickReward, onClearReward,
  error, disabled,
}) {
  const [picking, setPicking] = useState(false)

  return (
    <div className="stp">
      <div className="stp__head">
        <span className="stp__avatar">{(memberName || 'Ü').charAt(0).toUpperCase()}</span>
        <div className="stp__who">
          <strong>{memberName}</strong>
          <span>Damga Kartı · {rewardLabel}</span>
        </div>
        <span className={`stp__balance ${canRedeem ? 'stp__balance--ready' : ''}`}>
          {balance} / {goal} damga
        </span>
      </div>

      {error && <div className="stp__error">{error}</div>}

      {/* Ücretsiz ödül */}
      {canRedeem && (
        reward ? (
          <div className="stp__reward-applied">
            <span>Ücretsiz {rewardLabel}: {reward.name}</span>
            <strong>− {fmt(reward.amount)}</strong>
            <button type="button" title="Ödülü kaldır" onClick={onClearReward} disabled={disabled}>✕</button>
          </div>
        ) : rewardBlocked ? (
          <p className="stp__hint">Ücretsiz ödül, ürün seçerek parça parça ödemeyle birlikte kullanılamaz.</p>
        ) : (
          <>
            <button
              type="button"
              className="stp__reward-btn"
              onClick={() => setPicking(p => !p)}
              disabled={disabled || candidates.length === 0}
            >
              Ücretsiz {rewardLabel} kullan
            </button>
            {picking && (
              <div className="stp__picker">
                <span className="stp__picker-title">Ücretsiz verilecek ürünü seçin (1 adet)</span>
                {candidates.map(c => (
                  <button
                    key={c.id}
                    type="button"
                    className="stp__pick"
                    onClick={() => { setPicking(false); onPickReward(c) }}
                  >
                    <span>{c.name}</span>
                    <strong>{fmt(c.unit)}</strong>
                  </button>
                ))}
              </div>
            )}
          </>
        )
      )}

      {reward && rewardNeedsClose && (
        <p className="stp__hint stp__hint--warn">Ücretsiz ödül kullanılırken hesap tamamen kapatılmalı — kalan tutarın tamamını tahsil edin.</p>
      )}

      {/* Damga bas */}
      <div className="stp__give">
        <label className="stp__check">
          <input
            type="checkbox"
            checked={stampOn}
            onChange={e => onStampOn(e.target.checked)}
            disabled={disabled}
          />
          <span>Damga bas</span>
        </label>
        <div className="stp__stepper">
          <button type="button" onClick={() => onStampCount(clampStampCount(stampCount - 1))} disabled={disabled || stampCount <= 0}>−</button>
          <span>{stampCount}</span>
          <button type="button" onClick={() => onStampCount(clampStampCount(stampCount + 1))} disabled={disabled || stampCount >= STAMP_MAX_PER_GIVE}>+</button>
        </div>
      </div>
      {categoriesEmpty ? (
        <p className="stp__hint">Damga sayılacak kategori seçilmemiş — Ayarlar &gt; Sadakat ve Web bölümünden seçin. Sayıyı elle girebilirsiniz.</p>
      ) : (
        <p className="stp__hint">Önerilen: {suggested} damga (seçili kategorilerdeki ürün adedi).</p>
      )}
      {stampOn && stampCount > 0 && stampsDeferred && (
        <p className="stp__hint">Damga, hesap tamamen kapandığında basılır.</p>
      )}
    </div>
  )
}

export default StampPanel
