/**
 * player/queue.js — 播放队列、三种播放模式、播放/切歌/会话恢复
 */
import { $, $$, ICON_PAUSE, ICON_PLAY, MODE_ICONS, audio, cleanTitle, fmt, safeCssUrl, toFileUrl } from '../core/dom.js'
import { getTrackByPath, getTrackIndex, state } from '../core/state.js'
import { getOffset, getPlayCount, getRecent, incPlayCount, isFav, pushRecent, setOffset } from '../core/store.js'
import { toast } from '../core/ui.js'
import { extractAmbientColor } from '../core/theme.js'
import { loadCover, setCover } from '../library/cover.js'
import { stopPreview } from '../library/search.js'
import { analyzeTrackLoudness, applyCurrentTrackGain, prefetchNextTrackLoudness } from './audio.js'
import { measureLeadSilence, renderLpMiniPanel, renderLyrics, syncLyrics, updateOffsetChip } from './lyrics.js'
import { patchQueueActive, patchQueueList, patchQueueMode } from '../views/sheet.js'

export async function playPath(p) {
  const idx = getTrackIndex(p)
  if (idx >= 0) return play(idx)
  const rec = getRecent().find((x) => x.path === p)
  const base = String(p).split(/[\\/]/).pop()
  return playTrack(rec ? { ...rec, hasLrc: false } : { path: p, title: base }, -1)
}


/* ---------------- 播放模式 / 队列 / 换声源 / 会话持久化 ---------------- */
export const trackByPath = (p) => getTrackByPath(p)


export function paintPlayMode() {
  const btn = $('#pbMode')
  const ic = $('#pbModeIcon')
  const mName = state.mode === 'shuffle' ? '随机播放' : state.mode === 'one' ? '单曲循环' : '顺序循环'
  if (btn) {
    btn.classList.toggle('on', state.mode !== 'loop')
    btn.title = '播放模式：' + mName
  }
  if (ic) {
    const use = ic.querySelector('use')
    const href = MODE_ICONS[state.mode] || MODE_ICONS.loop
    if (use) use.setAttribute('href', href)
    else ic.innerHTML = `<use href="${href}"/>`
  }
  const qc = $('#pbQueueCount')
  if (qc) qc.textContent = state.queuePaths.length ? String(state.queuePaths.length) : ''
  const sub = $('#lpHeadSub')
  if (sub) {
    sub.textContent = state.queuePaths.length && state.qPos >= 0
      ? `${mName} · ${state.qPos + 1} / ${state.queuePaths.length}`
      : '正在播放'
  }
}


export function buildShuffleDeck(paths, opts = {}) {
  const list = Array.isArray(paths) ? paths.slice() : []
  if (list.length <= 1) return list
  if (typeof MusicPlayRandom !== 'undefined' && typeof MusicPlayRandom.buildShuffleOrder === 'function') {
    return MusicPlayRandom.buildShuffleOrder({
      paths: list,
      anchorPath: opts.anchorPath != null ? opts.anchorPath : null,
      excludeFirstPath: opts.excludeFirstPath != null ? opts.excludeFirstPath : null,
      strategy: state.randomStrategy || 'no-repeat',
      playCountOf: getPlayCount,
    })
  }
  // 兜底：若 lib/random.js 未加载，做原地 Fisher-Yates 洗牌并保持 anchor 在下标 0
  const anchor = opts.anchorPath != null && list.includes(opts.anchorPath) ? opts.anchorPath : null
  const rest = anchor != null ? list.filter((p) => p !== anchor) : list
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = rest[i]; rest[i] = rest[j]; rest[j] = tmp
  }
  return anchor != null ? [anchor, ...rest] : rest
}


export function replaceQueue(paths, opts = {}) {
  const cleanPaths = Array.isArray(paths) ? paths.filter(Boolean) : []
  state.hist = []
  if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
  state.originalQueuePaths = cleanPaths.slice()
  if (!cleanPaths.length) {
    state.queuePaths = []
    state.qPos = -1
    return -1
  }
  let anchorPath = null
  if (!opts.randomStart) {
    if (opts.startPath && cleanPaths.includes(opts.startPath)) {
      anchorPath = opts.startPath
    } else if (Number.isInteger(opts.startIndex) && opts.startIndex >= 0 && opts.startIndex < cleanPaths.length) {
      anchorPath = cleanPaths[opts.startIndex]
    } else {
      anchorPath = cleanPaths[0]
    }
  }
  if (state.mode === 'shuffle') {
    state.queuePaths = buildShuffleDeck(state.originalQueuePaths, { anchorPath })
    state.qPos = 0
  } else {
    state.queuePaths = state.originalQueuePaths.slice()
    state.qPos = anchorPath != null ? Math.max(0, state.queuePaths.indexOf(anchorPath)) : 0
  }
  return state.qPos
}


export function rebuildShuffleDeckForCurrentTrack() {
  state.hist = []
  if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
  if (state.mode !== 'shuffle' || !state.queuePaths.length) return
  const curPath = (state.qPos >= 0 && state.qPos < state.queuePaths.length) ? state.queuePaths[state.qPos] : null
  const base = (Array.isArray(state.originalQueuePaths) && state.originalQueuePaths.length)
    ? state.originalQueuePaths
    : state.queuePaths
  state.originalQueuePaths = base.slice()
  state.queuePaths = buildShuffleDeck(state.originalQueuePaths, { anchorPath: curPath })
  state.qPos = curPath ? Math.max(0, state.queuePaths.indexOf(curPath)) : 0
  paintPlayMode()
  savePlayerSession()
  if (state.sheetKind === 'queue') patchQueueList({ scrollToCur: true })
}


export function setPlayMode(mode, opts = {}) {
  const prevMode = state.mode
  state.mode = mode
  state.hist = []
  if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
  let orderChanged = false
  if (!opts.skipRebuild && state.queuePaths.length) {
    const curPath = (state.qPos >= 0 && state.qPos < state.queuePaths.length) ? state.queuePaths[state.qPos] : null
    if (!Array.isArray(state.originalQueuePaths) || !state.originalQueuePaths.length) {
      state.originalQueuePaths = state.queuePaths.slice()
    }
    if (mode === 'shuffle' && prevMode !== 'shuffle') {
      state.queuePaths = buildShuffleDeck(state.originalQueuePaths, { anchorPath: curPath })
      state.qPos = curPath ? Math.max(0, state.queuePaths.indexOf(curPath)) : 0
      orderChanged = true
    } else if (prevMode === 'shuffle' && mode !== 'shuffle') {
      state.queuePaths = state.originalQueuePaths.slice()
      state.qPos = curPath ? Math.max(0, state.queuePaths.indexOf(curPath)) : (state.queuePaths.length ? 0 : -1)
      orderChanged = true
    }
  }
  try { localStorage.setItem('desk:mode', mode) } catch { }
  paintPlayMode()
  savePlayerSession()
  if (state.sheetKind === 'queue') {
    if (orderChanged) patchQueueList({ scrollToCur: true })
    else patchQueueMode()
  }
}


export function cyclePlayMode() {
  const next = state.mode === 'loop' ? 'shuffle' : state.mode === 'shuffle' ? 'one' : 'loop'
  setPlayMode(next)
  toast(next === 'shuffle' ? '随机播放' : next === 'one' ? '单曲循环' : '顺序循环')
}


export function applyVolume(v, muted) {
  if (typeof v === 'number') state.vol = Math.max(0, Math.min(1, v))
  if (typeof muted === 'boolean') state.muted = muted
  audio.volume = state.vol
  audio.muted = state.muted
  try { localStorage.setItem('desk:vol', String(state.vol)) } catch { }
  const pct = state.muted ? 0 : Math.round(state.vol * 100)
  const r = $('#volRange')
  if (r) {
    r.value = String(pct)
    r.style.setProperty('--pct', pct + '%')
  }
  const p = $('#volPct')
  if (p) p.textContent = pct + '%'
  const b = $('#pbVol')
  if (b) {
    const href = (state.muted || pct === 0) ? '#ico-volume-x' : pct < 45 ? '#ico-volume-1' : '#ico-volume-2'
    const use = b.querySelector('use')
    if (use) use.setAttribute('href', href)
  }
}


let _posSaveAt = 0
let _lastSavedPosPath = ''
let _lastSavedPosSec = -1

/** timeupdate 节流：每 4 秒且整数秒变化时把播放位置落盘一次（暂停/未变化时跳过） */
export function maybeAutoSavePosition() {
  if (audio.paused) return
  const now = Date.now()
  if (now - _posSaveAt <= 4000) return
  const curTrack = state.tracks[state.cur]
  const curPath = curTrack ? curTrack.path : (state.queuePaths[state.qPos] || '')
  const curSec = Math.floor(audio.currentTime || 0)
  if (!curPath || (curPath === _lastSavedPosPath && curSec === _lastSavedPosSec)) return
  _posSaveAt = now
  savePlayerSession(true)
}

export function savePlayerSession(posOnly) {
  try {
    const curTrack = state.tracks[state.cur]
    const curPath = curTrack ? curTrack.path : (state.queuePaths[state.qPos] || '')
    if (!curPath) return
    if (!posOnly) {
      const origQ = (Array.isArray(state.originalQueuePaths) && state.originalQueuePaths.length)
        ? state.originalQueuePaths
        : state.queuePaths
      localStorage.setItem('desk:session', JSON.stringify({
        queue: state.queuePaths.slice(0, 500),
        originalQueue: origQ.slice(0, 500),
        qPos: state.qPos,
        path: curPath,
        mode: state.mode,
      }))
    }
    const sec = Math.floor(audio.currentTime || 0)
    _lastSavedPosPath = curPath
    _lastSavedPosSec = sec
    localStorage.setItem('desk:pos', JSON.stringify({
      path: curPath,
      pos: sec,
    }))
  } catch { }
}


export async function restorePlayerSession() {
  if (!state.tracks.length || state.cur >= 0) return
  try {
    const sess = JSON.parse(localStorage.getItem('desk:session') || 'null')
    if (!sess || !sess.path) return
    const validQ = (sess.queue || []).filter((p) => trackByPath(p))
    if (!validQ.length) return
    let qi = validQ.indexOf(sess.path)
    if (qi < 0) qi = Math.min(Math.max(0, sess.qPos || 0), validQ.length - 1)
    const t = trackByPath(validQ[qi])
    if (!t) return
    const validOrig = Array.isArray(sess.originalQueue)
      ? sess.originalQueue.filter((p) => trackByPath(p))
      : []
    state.queuePaths = validQ
    state.originalQueuePaths = validOrig.length ? validOrig : validQ.slice()
    state.qPos = qi
    state.hist = []
    if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
    if (sess.mode) state.mode = sess.mode
    const posObj = JSON.parse(localStorage.getItem('desk:pos') || 'null')
    const savedSec = (posObj && posObj.path === t.path && posObj.pos > 0) ? posObj.pos : 0
    await playTrack(t, state.tracks.indexOf(t), { autoPlay: false, restoreSec: savedSec })
    paintPlayMode()
  } catch { }
}


export function captureVisibleQueue(targetPath) {
  let paths = []
  if (Array.isArray(state.shownTracks) && state.shownTracks.length) {
    const hitInShown = state.shownTracks.findIndex((t) => t && t.path === targetPath)
    if (hitInShown >= 0) {
      replaceQueue(state.shownTracks.map((t) => t.path), { startPath: targetPath })
      return
    }
  }
  const rows = $$('#view .track-row')
  paths = rows.map((el) => {
    if (el.dataset.path) return el.dataset.path
    if (el.dataset.i != null && state.tracks[+el.dataset.i]) return state.tracks[+el.dataset.i].path
    return ''
  }).filter(Boolean)
  if (paths.length && paths.includes(targetPath)) {
    replaceQueue(paths, { startPath: targetPath })
  } else if (!state.queuePaths.includes(targetPath)) {
    replaceQueue(state.tracks.map((t) => t.path), { startPath: targetPath })
  } else {
    state.qPos = state.queuePaths.indexOf(targetPath)
  }
}


export function playNextInsert(t) {
  if (!t || !t.path) return
  if (!state.queuePaths.length || state.qPos < 0) {
    replaceQueue([t.path], { startIndex: 0 })
    playTrack(t, state.tracks.indexOf(t), { keepQueue: true })
    toast('开始播放：' + cleanTitle(t.title))
    return
  }
  const curPath = state.queuePaths[state.qPos]
  if (curPath === t.path) {
    toast('当前正在播放这首歌')
    return
  }
  if (!Array.isArray(state.originalQueuePaths) || !state.originalQueuePaths.length) {
    state.originalQueuePaths = state.queuePaths.slice()
  }
  const exist = state.queuePaths.indexOf(t.path)
  if (exist >= 0) {
    state.queuePaths.splice(exist, 1)
    state.qPos = state.queuePaths.indexOf(curPath)
  }
  state.queuePaths.splice(state.qPos + 1, 0, t.path)
  if (state.mode !== 'shuffle') {
    state.originalQueuePaths = state.queuePaths.slice()
  } else if (!state.originalQueuePaths.includes(t.path)) {
    const origCurIdx = state.originalQueuePaths.indexOf(curPath)
    if (origCurIdx >= 0) state.originalQueuePaths.splice(origCurIdx + 1, 0, t.path)
    else state.originalQueuePaths.push(t.path)
  }
  paintPlayMode()
  savePlayerSession()
  if (state.sheetKind === 'queue') patchQueueList()
  toast('已设为下一首播放：' + cleanTitle(t.title))
}


export function stepQueue(delta, autoEnded) {
  if (!state.queuePaths.length && state.tracks.length) {
    replaceQueue(state.tracks.map((t) => t.path), { startIndex: Math.max(0, state.cur) })
  }
  if (!state.queuePaths.length) return
  let nextPos = state.qPos
  let rebuiltDeck = false
  if (autoEnded && state.mode === 'one' && state.qPos >= 0) {
    audio.currentTime = 0
    audio.play().catch(() => {})
    return
  } else if (state.mode === 'shuffle' && delta > 0 && state.qPos + delta >= state.queuePaths.length) {
    const lastPath = (state.qPos >= 0 && state.qPos < state.queuePaths.length) ? state.queuePaths[state.qPos] : null
    const base = (Array.isArray(state.originalQueuePaths) && state.originalQueuePaths.length)
      ? state.originalQueuePaths
      : state.queuePaths
    state.originalQueuePaths = base.slice()
    state.queuePaths = buildShuffleDeck(state.originalQueuePaths, { excludeFirstPath: lastPath })
    state.hist = []
    if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
    nextPos = 0
    rebuiltDeck = true
  } else {
    nextPos = state.qPos + delta
    if (nextPos < 0) nextPos = state.queuePaths.length - 1
    if (nextPos >= state.queuePaths.length) nextPos = 0
  }
  state.qPos = nextPos
  const p = state.queuePaths[nextPos]
  const t = trackByPath(p)
  if (t) playTrack(t, state.tracks.indexOf(t), { keepQueue: true })
  if (rebuiltDeck && state.sheetKind === 'queue') patchQueueList({ scrollToCur: true })
}


export function play(i) {
  if (i < 0 || i >= state.tracks.length) return
  const t = state.tracks[i]
  captureVisibleQueue(t.path)
  return playTrack(t, i, { keepQueue: true })
}


function syncFavIcon(el, on) {
  if (!el) return
  el.classList.toggle('on', !!on)
  const use = el.querySelector('use')
  if (use) use.setAttribute('href', on ? '#ico-heart-fill' : '#ico-heart')
}


let _playToken = 0
let _pendingMetaHandler = null

async function loadTrackLyrics(t, myToken) {
  try {
    let lyr = await window.api.lyrics(t.path)
    if (myToken !== _playToken) return
    if (!lyr || !lyr.lines || !lyr.lines.length) {
      const lpSrc = $('#lpSrc')
      if (lpSrc) lpSrc.textContent = '正在搜索歌词…'
      const auto = await window.api.autoLyric({
        title: cleanTitle(t.title), artist: t.artist, filePath: t.path,
      })
      if (myToken !== _playToken) return
      if (auto && auto.ok) {
        lyr = { source: 'netease', lines: auto.lines }
        t.hasLrc = true
      }
    }
    if (myToken !== _playToken) return
    state.lines = (lyr && lyr.lines) || []
    const savedOff = getOffset(t.path)
    state.offsetMs = savedOff == null ? 0 : savedOff
    updateOffsetChip()
    if (savedOff == null && state.lines.length) {
      measureLeadSilence(t.path).then((lead) => {
        if (myToken !== _playToken) return
        if (lead == null) return
        if (lead < 150) { setOffset(t.path, 0); return }
        state.offsetMs = Math.round(lead)
        setOffset(t.path, state.offsetMs)
        updateOffsetChip()
        syncLyrics(true)
      }).catch(() => {})
    }
    state.lastUserScrollAt = 0
    state.activeIdx = -2
    $('#lpResume')?.classList.add('hidden')
    const lpSrc = $('#lpSrc')
    if (lpSrc) {
      lpSrc.textContent =
        lyr && lyr.source === 'lrc' ? '旁挂 LRC'
        : lyr && lyr.source === 'embedded' ? '内嵌歌词'
        : lyr && lyr.source === 'netease' ? '网易云（已存盘）'
        : '无歌词'
    }
    renderLyrics()
  } catch (e) {
    if (myToken !== _playToken) return
    console.warn('歌词加载失败', e)
    state.lines = []
    const lpSrc = $('#lpSrc')
    if (lpSrc) lpSrc.textContent = '无歌词'
    renderLyrics()
  }
}

export async function playTrack(t, i, opts = {}) {
  if (!t) return
  const myToken = ++_playToken
  if (_pendingMetaHandler) {
    audio.removeEventListener('loadedmetadata', _pendingMetaHandler)
    _pendingMetaHandler = null
  }
  state.cur = i
  if (!opts.keepQueue) captureVisibleQueue(t.path)
  pushRecent(t)

  stopPreview()
  const shouldAutoPlay = opts.autoPlay !== false
  if (shouldAutoPlay) incPlayCount(t.path)
  let loudnessPromise = null
  if (state.normEnabled && !t.loudnessMeasured) {
    loudnessPromise = analyzeTrackLoudness(t).then(() => {
      if (myToken !== _playToken) return
      if (state.tracks[state.cur] === t) {
        applyCurrentTrackGain()
        if (state.lpMiniOpen) renderLpMiniPanel()
      }
    }).catch(() => {})
    if (shouldAutoPlay) {
      await Promise.race([loudnessPromise, new Promise((resolve) => setTimeout(resolve, 250))])
      if (myToken !== _playToken) return
    }
  }
  audio.src = toFileUrl(t.path) + (opts.bustCache ? `?t=${Date.now()}` : '')
  applyVolume(state.vol, state.muted)
  applyCurrentTrackGain()
  if (opts.restoreSec && opts.restoreSec > 0) {
    const onMeta = () => {
      audio.removeEventListener('loadedmetadata', onMeta)
      if (_pendingMetaHandler === onMeta) _pendingMetaHandler = null
      if (myToken !== _playToken) return
      try { audio.currentTime = opts.restoreSec } catch { }
      $('#pbCur').textContent = fmt(opts.restoreSec)
      const dur = audio.duration || t.duration || 0
      $('#pbDur').textContent = fmt(dur)
      if (dur > 0) {
        const pct = Math.min(100, (opts.restoreSec / dur) * 100)
        $('#pbSeek').value = String(Math.round(pct * 10))
        $('#pbSeek').style.setProperty('--seek-pct', pct.toFixed(1) + '%')
      }
    }
    _pendingMetaHandler = onMeta
    audio.addEventListener('loadedmetadata', onMeta)
  }
  if (shouldAutoPlay) {
    audio.play().catch((e) => console.warn('播放失败', e))
    setTimeout(() => {
      if (myToken !== _playToken) return
      prefetchNextTrackLoudness()
    }, 2000)
  }
  const favOn = isFav(t.path)
  syncFavIcon($('#pbFav'), favOn)
  syncFavIcon($('#lpFav'), favOn)

  const title = cleanTitle(t.title)
  $('#pbTitle').textContent = title
  $('#pbArtist').textContent = (t.artist || '未知艺人') + (t.bitrate ? ` · ${t.bitrate}k` : '')
  $('#lpTitle').textContent = title
  $('#lpArtist').textContent = t.artist || '未知艺人'
  $('#pbDur').textContent = fmt(t.duration || 0)
  applyCurrentTrackGain()
  paintPlayMode()
  savePlayerSession()

  setCover($('#pbCover'), '')
  setCover($('#lpCover'), '')
  document.documentElement.style.setProperty('--cover-url', 'none')
  loadCover(t.path, (url) => {
    if (myToken !== _playToken) return
    setCover($('#pbCover'), url)
    setCover($('#lpCover'), url)
    const safe = safeCssUrl(url)
    document.documentElement.style.setProperty('--cover-url', safe ? `url("${safe}")` : 'none')
    if (typeof extractAmbientColor === 'function') extractAmbientColor(url, t.path)
  })

  if (state.sheetKind === 'queue') patchQueueActive()
  renderActiveRowInView()

  state.lines = []
  const savedOff = getOffset(t.path)
  state.offsetMs = savedOff == null ? 0 : savedOff
  updateOffsetChip()
  state.lastUserScrollAt = 0
  state.activeIdx = -2
  $('#lpResume')?.classList.add('hidden')
  const lpSrc = $('#lpSrc')
  if (lpSrc) lpSrc.textContent = '正在加载歌词…'
  renderLyrics()

  loadTrackLyrics(t, myToken)
}


export function renderActiveRowInView() {
  const curTrack = state.tracks[state.cur]
  const curPath = curTrack ? curTrack.path : ''
  const paused = !audio || audio.paused
  $$('#view .track-row.active').forEach((el) => {
    const p = el.dataset.path || (el.dataset.i != null && state.tracks[+el.dataset.i] ? state.tracks[+el.dataset.i].path : '')
    if (!curPath || p !== curPath) {
      el.classList.remove('active')
      el.querySelector('.eq-bars')?.remove()
    }
  })
  if (!curPath) return
  const targets = state.cur >= 0
    ? $$('#view .track-row[data-i="' + state.cur + '"]')
    : $$('#view .track-row').filter((el) => el.dataset.path === curPath)
  targets.forEach((el) => {
    el.classList.add('active')
    const tt = el.querySelector('.tt')
    if (tt) {
      const oldEq = tt.querySelector('.eq-bars')
      if (!oldEq) {
        tt.insertAdjacentHTML('afterbegin', `<span class="eq-bars${paused ? ' paused' : ''}"><i></i><i></i><i></i></span>`)
      } else {
        oldEq.classList.toggle('paused', paused)
      }
    }
  })
}


/* ---------------- 事件 ---------------- */
export function setPlayIcon(playing) {
  $('#pbPlay').innerHTML = playing ? ICON_PAUSE : ICON_PLAY
  $$('.eq-bars').forEach((el) => el.classList.toggle('paused', !playing))
}