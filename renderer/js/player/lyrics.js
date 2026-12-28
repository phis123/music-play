/**
 * player/lyrics.js — 双语歌词渲染与自动跟随（scrollLyricsTo 是唯一程序滚动入口）
 */
import { $, audio, cleanTitle, fmt, ico, toAudioProtocolUrl } from '../core/dom.js'
import { getActiveTrack, state } from '../core/state.js'
import { setOffset } from '../core/store.js'
import {
  cacheLeadSilence,
  computeLeadSilenceFromChannels,
  formatGainInfoText,
  getCurrentTrackEffectiveGain,
  getDecodeContext,
  getSharedLeadSilence,
  shouldMeasureLeadSilence,
} from './audio.js'
import { playTrack } from './queue.js'


export function applyLyricsStyle() {
  document.documentElement.style.setProperty('--lrc-size', (state.lrcSize || 18) + 'px')
  document.documentElement.style.setProperty('--lrc-accent', state.lrcColor || '#ec4141')
  try {
    localStorage.setItem('desk:lrcSize', String(state.lrcSize || 18))
    localStorage.setItem('desk:lrcColor', state.lrcColor || '#ec4141')
  } catch { }
}


export function pushFloatStyle() {
  try {
    localStorage.setItem('lyColor', state.floatColor)
    localStorage.setItem('lySize', String(state.floatSize))
    localStorage.setItem('lyBgOpacity', String(state.floatBgOpacity))
  } catch { }
  window.api?.floatStyle?.({
    color: state.floatColor,
    size: state.floatSize,
    bgOpacity: state.floatBgOpacity,
  })
}


export function renderLyrics() {
  const box = $('#lpLyrics')
  box.innerHTML = ''
  state.activeIdx = -1
  $('#lpEmpty').classList.toggle('hidden', state.lines.length > 0)
  const frag = document.createDocumentFragment()
  state.lines.forEach((l) => {
    const d = document.createElement('div')
    d.className = 'ly-line'
    const ts = document.createElement('span')
    ts.className = 'lrc-ts tnum'
    ts.textContent = fmt((l.t || 0) / 1000)
    d.appendChild(ts)
    if (l.pair && l.pair.length > 1) {
      const en = document.createElement('div')
      en.className = 'en'
      en.textContent = l.pair[0]
      const zh = document.createElement('div')
      zh.className = 'zh'
      zh.textContent = l.pair[1]
      d.appendChild(en)
      d.appendChild(zh)
    } else {
      const one = document.createElement('div')
      one.className = 'one'
      one.textContent = l.text
      d.appendChild(one)
    }
    frag.appendChild(d)
  })
  box.appendChild(frag)
  state.activeIdx = -2
  syncLyrics(true)
  pushFloat()
}


function findLyricIndex(lines, ms, prevIdx) {
  const len = lines.length
  if (!len) return -1
  const target = ms + 60
  if (prevIdx >= 0 && prevIdx < len && lineTime(lines[prevIdx]) <= target) {
    if (prevIdx + 1 >= len || lineTime(lines[prevIdx + 1]) > target) return prevIdx
    if (prevIdx + 2 >= len || lineTime(lines[prevIdx + 2]) > target) return prevIdx + 1
  }
  if (lineTime(lines[0]) > target) return -1
  let lo = 0
  let hi = len - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineTime(lines[mid]) <= target) lo = mid
    else hi = mid - 1
  }
  return lo
}


function applyLineClasses(kids, i, idx) {
  if (i < 0 || i >= kids.length) return
  const dist = Math.abs(i - idx)
  const cl = kids[i].classList
  cl.toggle('cur', i === idx)
  cl.toggle('near', dist === 1)
  cl.toggle('far', dist >= 3)
}


export function syncLyrics(force) {
  if (!state.lines.length) return
  const page = $('#lyricsPage')
  const pageOpen = !!(page && !page.classList.contains('hidden'))
  if (!pageOpen && !state.floatOn) return

  const prevIdx = state.activeIdx
  const idx = findLyricIndex(state.lines, audio.currentTime * 1000, prevIdx)
  const idxChanged = idx !== prevIdx

  if (!pageOpen) {
    if (idxChanged) {
      state.activeIdx = idx
      pushFloat()
    }
    return
  }

  const pane = document.querySelector('.lp-right')
  const box = $('#lpLyrics')
  if (!pane || !box) return
  const kids = box.children

  if (idxChanged || force) {
    if (force || prevIdx < 0) {
      for (let i = 0; i < kids.length; i++) applyLineClasses(kids, i, idx)
    } else {
      const lo1 = Math.max(0, prevIdx - 3)
      const hi1 = Math.min(kids.length - 1, prevIdx + 3)
      for (let i = lo1; i <= hi1; i++) applyLineClasses(kids, i, idx)
      const lo2 = Math.max(0, idx - 3)
      const hi2 = Math.min(kids.length - 1, idx + 3)
      for (let i = lo2; i <= hi2; i++) applyLineClasses(kids, i, idx)
    }
    state.activeIdx = idx
    if (idxChanged) pushFloat()
  }

  const wasUserScroll = !!(state.lastUserScrollAt && state.lastUserScrollAt > 0)
  const following = !wasUserScroll || (Date.now() - state.lastUserScrollAt > 3000)
  if (!force && !following) return

  const resumedFromUser = wasUserScroll && following
  if (force || resumedFromUser) {
    state.lastUserScrollAt = 0
    $('#lpResume')?.classList.add('hidden')
  }

  if (!force && !idxChanged && !resumedFromUser) return

  if (idx <= 0) {
    scrollLyricsTo(0, !force)
  } else {
    const el = kids[idx]
    if (!el) return
    const top = el.offsetTop - pane.clientHeight / 2 + el.offsetHeight / 2
    scrollLyricsTo(top, !force)
  }
}


const LEAD_SILENCE_MAX_BYTES = 768 * 1024
let _standaloneLeadController = null

export async function measureLeadSilence(path) {
  let controller = null
  try {
    if (!shouldMeasureLeadSilence(path)) return null
    const shared = getSharedLeadSilence(path)
    if (shared !== undefined) return await shared

    if (_standaloneLeadController) {
      try { _standaloneLeadController.abort() } catch { }
    }
    controller = typeof AbortController === 'function' ? new AbortController() : null
    _standaloneLeadController = controller

    const res = await fetch(
      toAudioProtocolUrl(path),
      controller ? { signal: controller.signal } : undefined
    )
    if (!res || !res.ok) return null
    let buf = null
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      const chunks = []
      let got = 0
      try {
        while (got < LEAD_SILENCE_MAX_BYTES) {
          const { done, value } = await reader.read()
          if (done || !value) break
          const need = LEAD_SILENCE_MAX_BYTES - got
          const slice = value.byteLength > need ? value.subarray(0, need) : value
          chunks.push(slice)
          got += slice.byteLength
        }
      } finally {
        try { await reader.cancel() } catch { }
      }
      if (got < 4096) return null
      const merged = new Uint8Array(got)
      let off = 0
      for (const c of chunks) { merged.set(c, off); off += c.byteLength }
      buf = merged.buffer
    } else {
      const full = await res.arrayBuffer()
      buf = full.byteLength > LEAD_SILENCE_MAX_BYTES ? full.slice(0, LEAD_SILENCE_MAX_BYTES) : full
    }
    if (controller && controller.signal.aborted) return null
    const ctx = getDecodeContext()
    if (!ctx) return null
    const decoded = await ctx.decodeAudioData(buf)
    if (controller && controller.signal.aborted) return null
    if (!decoded || !decoded.numberOfChannels || !decoded.length) return null
    const channels = []
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      channels.push(decoded.getChannelData(c))
    }
    const leadMs = computeLeadSilenceFromChannels(channels, decoded.sampleRate)
    if (leadMs != null) cacheLeadSilence(path, leadMs)
    return leadMs
  } catch (e) {
    return null
  } finally {
    if (controller && _standaloneLeadController === controller) {
      _standaloneLeadController = null
    }
  }
}


export function lineTime(l) {
  return l.t + (state.offsetMs || 0)
}

export function applyLyricPadding() {
  const pane = document.querySelector('.lp-right')
  const box = $('#lpLyrics')
  if (!pane || !box) return
  const pad = Math.max(80, Math.round(pane.clientHeight / 2 - 30))
  box.style.paddingTop = pad + 'px'
  box.style.paddingBottom = pad + 'px'
}

export function markUserScroll() {
  state.lastUserScrollAt = Date.now()
  $('#lpResume')?.classList.remove('hidden')
}

export function resumeFollow() {
  state.lastUserScrollAt = 0
  $('#lpResume')?.classList.add('hidden')
  syncLyrics(true)
}

export let lyricsAutoScrollAt = 0


export function scrollLyricsTo(top, smooth) {
  const pane = document.querySelector('.lp-right')
  if (!pane) return
  lyricsAutoScrollAt = Date.now()
  try {
    pane.scrollTo({ top: Math.max(0, Math.round(top)), behavior: smooth ? 'smooth' : 'auto' })
  } catch (e) {
    pane.scrollTop = Math.max(0, Math.round(top))
  }
}


export function bindLyricsInteraction() {
  const pane = document.querySelector('.lp-right')
  if (!pane) return
  if (!pane.dataset.bound) {
    pane.dataset.bound = '1'
    pane.addEventListener('wheel', markUserScroll, { passive: true })
    pane.addEventListener('touchmove', markUserScroll, { passive: true })
    pane.addEventListener('scroll', () => {
      if (Date.now() - lyricsAutoScrollAt < 800) return
      markUserScroll()
    }, { passive: true })
    pane.addEventListener('scrollend', () => { lyricsAutoScrollAt = 0 }, { passive: true })
    pane.addEventListener('keydown', (e) => {
      if (e.key === 'PageUp' || e.key === 'PageDown' || e.key === 'ArrowUp' ||
          e.key === 'ArrowDown' || e.key === 'Home' || e.key === 'End') {
        markUserScroll()
      }
    })
    pane.addEventListener('click', (e) => {
      const el = e.target.closest('.ly-line')
      if (!el) return
      const box = $('#lpLyrics')
      const i = Array.prototype.indexOf.call(box.children, el)
      const line = state.lines[i]
      if (!line) return
      audio.currentTime = line.t / 1000
      if (audio.paused) audio.play().catch(() => {})
      state.lastUserScrollAt = 0
      $('#lpResume')?.classList.add('hidden')
      syncLyrics(true)
    })
    window.addEventListener('resize', () => { applyLyricPadding(); syncLyrics(true) })
  }
  const btn = $('#lpResume')
  if (btn && !btn.dataset.bound) {
    btn.dataset.bound = '1'
    btn.addEventListener('click', resumeFollow)
  }
}


export function currentLine() {
  const l = state.lines[state.activeIdx]
  if (!l) {
    const active = typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
    return { en: '', zh: state.lines.length ? '' : (active ? '无歌词' : '等待播放…') }
  }
  if (l.pair && l.pair.length > 1) return { en: l.pair[0], zh: l.pair[1] }
  return { en: '', zh: l.text }
}

export function pushFloat() {
  if (!state.floatOn) return
  const t = typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
  window.api.floatPush({
    title: t ? cleanTitle(t.title) : '',
    artist: t ? (t.artist || '') : '',
    ...currentLine(),
  })
}


export function updateOffsetChip() {
  const el = $('#lpOff')
  if (el) {
    const ms = Math.round(state.offsetMs || 0)
    el.textContent = '偏移 ' + (ms > 0 ? '+' : '') + (ms / 1000).toFixed(1) + 's'
    el.classList.toggle('is-active', !!ms)
  }
  if (state.lpMiniOpen) renderLpMiniPanel()
}


export function nudgeOffset(deltaMs) {
  const t = typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
  if (!t) return
  state.offsetMs = Math.round((state.offsetMs || 0) + deltaMs)
  setOffset(t.path, state.offsetMs)
  updateOffsetChip()
  syncLyrics(true)
}


export function renderLpMiniPanel() {
  const box = $('#lpMiniPanel')
  if (!box) return
  box.classList.toggle('hidden', !state.lpMiniOpen)
  $('#lpGearBtn')?.classList.toggle('on', !!state.lpMiniOpen)
  $('#lpMiniBtn2')?.classList.toggle('on', !!state.lpMiniOpen)
  if (!state.lpMiniOpen) return

  const gainInfo = getCurrentTrackEffectiveGain()
  const { manualDb } = gainInfo
  const offSec = ((state.offsetMs || 0) / 1000).toFixed(1)
  const floatSwatches = ['#ffffff', '#ec4141', '#4da3ff', '#ffd54a', '#4ade80', '#ff8ad4', '#c084fc', '#111114']

  box.innerHTML = `
    <div class="lp-mini-topbar">
      <span class="lp-mini-topbar-title">${ico('sliders', 'ic--sm')}<span>单曲调校</span></span>
      <button class="lp-mini-close" data-close-panel="1" title="关闭">${ico('close', 'ic--sm')}</button>
    </div>

    <div class="lp-mini-sec">
      <div class="lp-mini-head">
        <span class="lp-mini-title">${ico('wave', 'ic--sm')}<span>本曲声音平衡</span></span>
        <span class="lp-mini-sub tnum" id="lpMiniGainInfo">${formatGainInfoText(gainInfo)}</span>
      </div>
      <div class="lp-mini-row">
        <span class="lp-mini-lbl">微调</span>
        <input type="range" id="lpMiniGainRange" min="-12" max="12" step="0.5" value="${manualDb}">
        <span class="set-val-badge tnum" id="lpMiniGainVal">${manualDb > 0 ? '+' : ''}${manualDb.toFixed(1)}dB</span>
      </div>
      <div class="lp-mini-chips">
        <button class="lp-mini-chip tnum" data-mini-gain="-1.5">-1.5dB</button>
        <button class="lp-mini-chip tnum" data-mini-gain="-0.5">-0.5dB</button>
        <button class="lp-mini-chip tnum${manualDb === 0 ? ' on' : ''}" data-mini-gain="reset">0dB</button>
        <button class="lp-mini-chip tnum" data-mini-gain="0.5">+0.5dB</button>
        <button class="lp-mini-chip tnum" data-mini-gain="1.5">+1.5dB</button>
        <button class="lp-mini-chip${state.normEnabled ? ' on' : ''}" data-mini-normtoggle="1" style="margin-left:auto">${state.normEnabled ? '全局均衡:开' : '全局均衡:关'}</button>
      </div>
    </div>

    <div class="lp-mini-sec">
      <div class="lp-mini-head">
        <span class="lp-mini-title">${ico('clock', 'ic--sm')}<span>歌词时间偏移</span></span>
        <span class="lp-mini-sub tnum" id="lpMiniOffVal">当前偏移 ${state.offsetMs > 0 ? '+' : ''}${offSec}s</span>
      </div>
      <div class="lp-mini-row">
        <span class="lp-mini-lbl">时间轴</span>
        <input type="range" id="lpMiniOffRange" min="-5000" max="5000" step="100" value="${Math.max(-5000, Math.min(5000, state.offsetMs || 0))}">
      </div>
      <div class="lp-mini-chips">
        <button class="lp-mini-chip tnum" data-mini-off="-500">-0.5s</button>
        <button class="lp-mini-chip tnum" data-mini-off="-100">提前 0.1s</button>
        <button class="lp-mini-chip tnum${!state.offsetMs ? ' on' : ''}" data-mini-off="reset">重置 0.0s</button>
        <button class="lp-mini-chip tnum" data-mini-off="100">延后 0.1s</button>
        <button class="lp-mini-chip tnum" data-mini-off="500">+0.5s</button>
      </div>
    </div>

    <div class="lp-mini-sec">
      <div class="lp-mini-head">
        <span class="lp-mini-title">${ico('float-lyrics', 'ic--sm')}<span>桌面悬浮歌词</span></span>
        <div class="lp-mini-head-acts">
          <button class="lp-mini-chip${state.floatOn ? ' on' : ''}" data-mini-float="toggle">${state.floatOn ? '已开启' : '开启浮窗'}</button>
          <button class="lp-mini-chip${state.floatLocked ? ' on' : ''}" data-mini-float="lock">${ico(state.floatLocked ? 'unlock' : 'lock', 'ic--xs')}<span>${state.floatLocked ? '解锁' : '锁定'}</span></button>
        </div>
      </div>
      <div class="lp-mini-row">
        <span class="lp-mini-lbl">字号</span>
        <input type="range" id="lpMiniFloatSz" min="14" max="40" step="1" value="${state.floatSize}">
        <span class="set-val-badge tnum" id="lpMiniFloatSzVal">${state.floatSize}px</span>
      </div>
      <div class="lp-mini-row">
        <span class="lp-mini-lbl">底色</span>
        <input type="range" id="lpMiniFloatBg" min="0" max="80" step="5" value="${state.floatBgOpacity}">
        <span class="set-val-badge tnum" id="lpMiniFloatBgVal">${state.floatBgOpacity}%</span>
      </div>
      <div class="lp-mini-row">
        <span class="lp-mini-lbl">配色</span>
        <div class="set-swatches">
          ${floatSwatches.map((c) => `<span class="set-swatch${state.floatColor.toLowerCase() === c ? ' on' : ''}" data-mini-floatcol="${c}" style="width:20px;height:20px;background:${c}"></span>`).join('')}
        </div>
      </div>
    </div>`
}


export function toggleLpMiniPanel(forceState) {
  state.lpMiniOpen = typeof forceState === 'boolean' ? forceState : !state.lpMiniOpen
  renderLpMiniPanel()
}


export async function openLyrics() {
  const active = typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
  if (!active && state.tracks.length) {
    await playTrack(state.tracks[0], 0, { autoPlay: false })
  }
  if (!(typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur])) return
  $('#lyricsPage').classList.remove('hidden')
  document.body.classList.add('lyrics-open')
  bindLyricsInteraction()
  applyLyricPadding()
  state.lastUserScrollAt = 0
  state.activeIdx = -2
  $('#lpResume')?.classList.add('hidden')
  syncLyrics(true)
}

export function closeLyrics() {
  state.lpMiniOpen = false
  renderLpMiniPanel()
  $('#lyricsPage').classList.add('hidden')
  document.body.classList.remove('lyrics-open')
}