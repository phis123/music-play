/**
 * core/theme.js — 主题解析与应用、封面取色氛围背景
 */
import { $ } from './dom.js'
import { state } from './state.js'
import { toast } from './ui.js'

/* ---------------- 主题与封面氛围色引擎 ---------------- */
const THEME_LABELS = {
  light: '浅色',
  dark: '深色',
  ryo: '山田凉',
  'ryo-dark': '山田凉·夜',
  anon: '千早爱音',
  'anon-dark': '千早爱音·夜',
  auto: '跟随系统',
}

const CUSTOM_THEMES = new Set(['ryo', 'ryo-dark', 'anon', 'anon-dark'])
export function isCustomTheme(mode) { return CUSTOM_THEMES.has(mode) }
export function getLastCustomTheme() {
  try {
    const v = localStorage.getItem('desk:lastCustomTheme')
    if (isCustomTheme(v)) return v
  } catch { }
  return 'ryo'
}

export function resolveTheme(mode) {
  if (mode === 'dark' || mode === 'light' || isCustomTheme(mode)) return mode
  try {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch { return 'light' }
}

export function applyTheme(mode) {
  if (mode === 'theme') mode = getLastCustomTheme()
  if (mode === 'system') mode = 'auto'
  if (mode) state.theme = mode
  if (isCustomTheme(state.theme)) {
    try { localStorage.setItem('desk:lastCustomTheme', state.theme) } catch { }
  }
  try { localStorage.setItem('desk:theme', state.theme) } catch { }
  const eff = resolveTheme(state.theme)
  document.documentElement.dataset.theme = eff
  const label = THEME_LABELS[state.theme] || '浅色'
  const lbl = $('#themeLabel')
  if (lbl) lbl.textContent = '外观：' + label
  const btn = $('#btnTheme')
  if (btn) {
    btn.title = '切换外观主题（当前：' + label + '）'
    const useEl = btn.querySelector('use')
    if (useEl) {
      useEl.setAttribute('href', (eff === 'ryo' || eff === 'ryo-dark' || eff === 'anon' || eff === 'anon-dark') ? '#ico-sparkle' : eff === 'dark' ? '#ico-moon' : '#ico-sun')
    }
  }
}

try {
  const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)')
  if (mq && typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', () => {
      if (state.theme === 'auto' || state.theme === 'system') applyTheme('auto')
    })
  }
} catch { }

export function cycleTheme() {
  const order = ['light', 'dark', 'ryo', 'ryo-dark', 'anon', 'anon-dark', 'auto']
  const idx = order.indexOf(state.theme)
  const next = order[(idx + 1) % order.length]
  applyTheme(next)
  toast('已切换外观：' + (THEME_LABELS[next] || next))
}

export const _ambientCache = new Map()
const AMBIENT_CACHE_MAX = 100
let _ambientReqId = 0

function setAmbientCache(k, rgb) {
  if (!k) return
  if (_ambientCache.has(k)) _ambientCache.delete(k)
  _ambientCache.set(k, rgb)
  if (_ambientCache.size > AMBIENT_CACHE_MAX) {
    const oldest = _ambientCache.keys().next().value
    if (oldest !== undefined) _ambientCache.delete(oldest)
  }
}

export function extractAmbientColor(url, cacheKey) {
  const reqId = ++_ambientReqId
  if (!url) {
    document.documentElement.style.setProperty('--ambient-rgb', '217, 27, 72')
    return
  }
  const key = cacheKey || (url.length <= 256 ? url : `len:${url.length}:${url.slice(0, 64)}:${url.slice(-32)}`)
  if (_ambientCache.has(key)) {
    const rgb = _ambientCache.get(key)
    setAmbientCache(key, rgb)
    document.documentElement.style.setProperty('--ambient-rgb', rgb)
    return
  }
  try {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = function () {
      try {
        const c = document.createElement('canvas')
        c.width = 16; c.height = 16
        const ctx = c.getContext('2d')
        ctx.drawImage(img, 0, 0, 16, 16)
        const data = ctx.getImageData(0, 0, 16, 16).data
        let rSum = 0, gSum = 0, bSum = 0, wSum = 0
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3]
          if (a < 128) continue
          const max = Math.max(r, g, b), min = Math.min(r, g, b)
          const lum = (max + min) / 2
          if (lum < 20 || lum > 238) continue
          const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255))
          const w = 1 + sat * 3
          rSum += r * w; gSum += g * w; bSum += b * w; wSum += w
        }
        let rgb = '217, 27, 72'
        if (wSum > 0) {
          rgb = `${Math.round(rSum / wSum)}, ${Math.round(gSum / wSum)}, ${Math.round(bSum / wSum)}`
        }
        setAmbientCache(key, rgb)
        if (reqId === _ambientReqId) {
          document.documentElement.style.setProperty('--ambient-rgb', rgb)
        }
      } catch { }
    }
    img.src = url
  } catch { }
}