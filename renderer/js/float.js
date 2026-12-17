const $ = (s) => document.querySelector(s)
const $$ = (s) => Array.from(document.querySelectorAll(s))

const S = {
  color: localStorage.getItem('lyColor') || '#ffffff',
  size: Math.min(44, Math.max(14, +(localStorage.getItem('lySize') || 22))),
  bgOpacity: Math.min(85, Math.max(0, +(localStorage.getItem('lyBgOpacity') || 0))),
}

/* ---------- 样式 ---------- */
function applyStyle(save) {
  document.documentElement.style.setProperty('--ly-color', S.color)
  document.documentElement.style.setProperty('--ly-size', S.size + 'px')
  document.documentElement.style.setProperty(
    '--ly-bg',
    S.bgOpacity > 0 ? `rgba(18, 19, 24, ${(S.bgOpacity / 100).toFixed(2)})` : 'transparent'
  )
  $('#szVal').textContent = S.size
  $$('.sw').forEach((el) => el.classList.toggle('on', el.dataset.c.toLowerCase() === S.color.toLowerCase()))
  if (save) {
    localStorage.setItem('lyColor', S.color)
    localStorage.setItem('lySize', String(S.size))
    localStorage.setItem('lyBgOpacity', String(S.bgOpacity))
  }
  resize()
}

function resize() {}

function setLockIcon(locked) {
  const useEl = $('#bLock use')
  if (useEl) useEl.setAttribute('href', locked ? '#ico-lock' : '#ico-unlock')
}

let lastKey = ''
let unlockLabel = 'Ctrl+Alt+L'
let toastTimer = null

function toast(msg, ms = 4000) {
  const h = $('#hint')
  if (!h) return
  h.textContent = msg
  h.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => h.classList.remove('show'), ms)
}

/* ---------- 数据 ---------- */
function apply(payload) {
  if (!payload) return
  const t = [payload.title, payload.artist].filter(Boolean).join(' · ')
  const key = t + '\u0001' + (payload.en || '') + '\u0001' + (payload.zh || '')
  if (key === lastKey) return
  lastKey = key
  $('#title').textContent = t
  $('#en').textContent = payload.en || ''
  $('#zh').textContent = payload.zh || ''
}

/* ---------- 事件 ---------- */
window.api?.onFloatUpdate?.(apply)
window.api?.onFloatStyle?.((st) => {
  if (!st || typeof st !== 'object') return
  if (st.color) S.color = st.color
  if (st.size) S.size = Math.min(44, Math.max(14, +st.size))
  if (st.bgOpacity != null) S.bgOpacity = Math.min(85, Math.max(0, +st.bgOpacity))
  applyStyle(true)
})
window.api?.onFloatLocked?.((locked) => {
  document.body.classList.toggle('locked', !!locked)
  setLockIcon(!!locked)
  if (locked) toast(`已锁定 · ${unlockLabel} 解锁`, 4000)
  else toast('已解锁，可拖动 / 点击', 1600)
})
window.api?.onFloatKeyinfo?.((p) => {
  if (p && p.key) unlockLabel = p.key
  if (p && typeof p.locked === 'boolean' && p.locked) {
    document.body.classList.add('locked')
    setLockIcon(true)
    toast(`已锁定 · ${unlockLabel} 解锁`, 4000)
  }
})

$('#bPrev')?.addEventListener('click', () => window.api.floatCmd('prev'))
$('#bNext')?.addEventListener('click', () => window.api.floatCmd('next'))
$('#bClose')?.addEventListener('click', () => window.api.floatClose())
$('#bLock')?.addEventListener('click', () => {
  document.body.classList.add('locked')
  setLockIcon(true)
  toast(`已锁定 · ${unlockLabel} 解锁`, 4000)
  window.api.floatLock(true)
})

$('#bStyle')?.addEventListener('click', (e) => {
  e.stopPropagation()
  $('#panel').classList.toggle('hidden')
})
document.addEventListener('click', (e) => {
  if (!$('#panel').contains(e.target) && !e.target.closest('#bStyle')) $('#panel').classList.add('hidden')
})

$$('.sw').forEach((el) => el.addEventListener('click', () => {
  S.color = el.dataset.c
  applyStyle(true)
}))
$('#szDown')?.addEventListener('click', () => { S.size = Math.max(14, S.size - 2); applyStyle(true) })
$('#szUp')?.addEventListener('click', () => { S.size = Math.min(44, S.size + 2); applyStyle(true) })

window.addEventListener('resize', resize)
applyStyle(false)