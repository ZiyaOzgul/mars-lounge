import './StampToast.css'

// Uygulamada genel bir bildirim (toast) altyapisi yok. Odeme modali basarili
// odemeden sonra kapandigi icin, damga sonucunu modalden bagimsiz gosteren kucuk,
// engellemeyen bir bildirim gerekiyor. React agacina bagli degildir; hicbir
// durumda firlatmaz (odemeyi asla etkilememeli).
let host = null

function getHost() {
  if (host && document.body.contains(host)) return host
  host = document.createElement('div')
  host.className = 'stamp-toast-host'
  document.body.appendChild(host)
  return host
}

/** kind: 'info' | 'success' | 'error' */
export function showStampToast(message, kind = 'info', ms = 6000) {
  try {
    const el = document.createElement('div')
    el.className = `stamp-toast stamp-toast--${kind}`
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status')
    el.textContent = message
    const remove = () => { try { el.remove() } catch { /* yoksay */ } }
    el.addEventListener('click', remove)
    getHost().appendChild(el)
    setTimeout(remove, kind === 'error' ? Math.max(ms, 10000) : ms)
  } catch (e) {
    console.warn('[StampToast] gösterilemedi', e)
  }
}
