/**
 * core/dom.js — 基础 DOM 与格式化工具（$, audio 元素、统一 SVG 图标、转义、时间与 URL 格式化）
 */

export const $ = (s) => document.querySelector(s)

export const $$ = (s) => Array.from(document.querySelectorAll(s))

export const audio = $('#audio')

/** 统一 24×24 SVG 精灵图标引用（禁止在 UI 中使用裸 Emoji 或单字按钮） */
export const ico = (name, cls = '') =>
  `<svg class="ic${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#ico-${name}"/></svg>`

export const ICON_PLAY = ico('play', 'ic--solid')

export const ICON_PAUSE = ico('pause', 'ic--solid')

export const MODE_ICONS = {
  loop: '#ico-repeat',
  shuffle: '#ico-shuffle',
  one: '#ico-repeat-one',
}

/* ---------------- 工具 ---------------- */
export const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
}

export const cleanTitle = (t) => String(t || '').replace(/^\d{1,3}\s*[-_.、)\]]\s*/, '').trim() || String(t || '')

export const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/**
 * 校验并转义用于 CSS `url(...)` 的封面地址，防止引号/括号/换行注入伪造 CSS 规则（P1-8）。
 * 仅允许 http(s)://、file:// 与 data:image/；其余返回空串。
 */
export function safeCssUrl(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s || /[\r\n\u0000-\u001f]/.test(s)) return ''
  if (!/^(?:https?:\/\/|file:\/\/\/?|data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$)/i.test(s)) return ''
  return s.replace(/['"()\\\s]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
}

export const toFileUrl = (p) => 'file:///' + String(p).replace(/\\/g, '/').split('/')
  .map((seg, i) => (i === 0 ? seg : encodeURIComponent(seg))).join('/')

export const AUDIO_PROTOCOL_SCHEME = 'music-audio'

export const toAudioProtocolUrl = (p) =>
  `${AUDIO_PROTOCOL_SCHEME}://local?path=${encodeURIComponent(String(p || ''))}`

export const fmtDur = (sec) => {
  sec = Math.round(sec || 0)
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

export const fmtPlays = (n) => {
  const num = Number(n)
  if (!Number.isFinite(num) || num < 0) return '0'
  return num >= 10000 ? (num / 10000).toFixed(1) + '万' : String(Math.floor(num))
}