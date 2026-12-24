/**
 * player/queue.js — 播放队列、三种播放模式、播放/切歌/会话恢复
 */
import { $, $$, ICON_PAUSE, ICON_PLAY, MODE_ICONS, audio, cleanTitle, fmt, safeCssUrl, toFileUrl } from '../core/dom.js'
import { getTrackByPath, getTrackIndex, state } from '../core/state.js'
import { getOffset, getRecent, incPlayCount, isFav, pushRecent, setOffset } from '../core/store.js'
import { toast } from '../core/ui.js'
import { extractAmbientColor } from '../core/theme.js'
import { loadCover, setCover } from '../library/cover.js'
import { stopPreview } from '../library/search.js'
import { analyzeTrackLoudness, applyCurrentTrackGain, cancelPendingLoudness, prefetchNextTrackLoudness } from './audio.js'
import { measureLeadSilence, renderLpMiniPanel, renderLyrics, syncLyrics, updateOffsetChip } from './lyrics.js'
import { patchQueueActive, patchQueueCount, patchQueueMode } from '../views/sheet.js'
import { pickNextShuffleIndex } from '../app.js'

const DESK_MAX_HIST = 200

function getQueueCtrl() {
  return typeof MusicPlayQueueState !== 'undefined' ? MusicPlayQueueState : null
}

function applyQueueSnapshot(snap) {
  if (!snap) return
  state.queuePaths = snap.queuePaths
  state.qPos = snap.pos
  state.hist = snap.hist
}

function syncQueueDrawerPatch() {
  if (state.sheetKind !== 'queue') return
  patchQueueCount()
  patchQueueActive()
}

function resetEmptyQueuePlayback() {
  applyQueueSnapshot(getQueueCtrl() ? getQueueCtrl().clearQueue() : { queuePaths: [], pos: -1, hist: [] })
  state.cur = -1
  try { audio.pause() } catch { }
  try { audio.removeAttribute('src') } catch { }
  paintPlayMode()
  syncQueueDrawerPatch()
  renderActiveRowInView()
}

export function clearQueueState() {
  const ctrl = getQueueCtrl()
  applyQueueSnapshot(ctrl ? ctrl.clearQueue() : { queuePaths: [], pos: -1, hist: [] })
}

export function replaceQueueState(paths, startPos) {
  const ctrl = getQueueCtrl()
  if (ctrl && ctrl.replaceQueue) {
    applyQueueSnapshot(ctrl.replaceQueue(paths, startPos))
  } else {
    const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : []
    state.queuePaths = list
    state.qPos = list.length ? Math.min(Math.max(0, startPos || 0), list.length - 1) : -1
    state.hist = []
  }
}

export function removeQueueItemAt(rmIdx) {
  const ctrl = getQueueCtrl()
  const res = ctrl && ctrl.removeAt
    ? ctrl.removeAt({ queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist, index: rmIdx })
    : { removed: false, wasCurrent: false, removedPath: null, queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist }
  if (res.removed) applyQueueSnapshot(res)
  return res
}

export function pruneDeletedPathFromQueue(path) {
  if (!path || !state.queuePaths.length) {
    return { changed: false, removedCount: 0, wasCurrent: false }
  }
  const ctrl = getQueueCtrl()
  const res = ctrl && ctrl.removePath
    ? ctrl.removePath({ queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist, path })
    : { changed: false, removedCount: 0, wasCurrent: false, queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist }
  if (res.changed) {
    applyQueueSnapshot(res)
    if (res.wasCurrent) {
      state.cur = -1
      try { audio.pause() } catch { }
      try { audio.removeAttribute('src') } catch { }
    }
    paintPlayMode()
    savePlayerSession()
    syncQueueDrawerPatch()
    renderActiveRowInView()
  }
  return res
}

export function reconcileQueueWithLibrary() {
  if (!state.queuePaths.length) {
    return { changed: false, removedCount: 0, wasCurrent: false }
  }
  const ctrl = getQueueCtrl()
  const res = ctrl && ctrl.pruneQueue
    ? ctrl.pruneQueue({
      queuePaths: state.queuePaths,
      pos: state.qPos,
      hist: state.hist,
      isValidPath: (p) => Boolean(getTrackByPath(p)),
    })
    : { changed: false, removedCount: 0, wasCurrent: false, queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist }

  applyQueueSnapshot(res)
  if (state.qPos >= 0 && state.queuePaths[state.qPos]) {
    state.cur = getTrackIndex(state.queuePaths[state.qPos])
  } else if (res.wasCurrent) {
    state.cur = -1
    try { audio.pause() } catch { }
    try { audio.removeAttribute('src') } catch { }
  }
  if (res.changed) {
    paintPlayMode()
    savePlayerSession()
    syncQueueDrawerPatch()
    renderActiveRowInView()
  }
  return res
}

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


export function setPlayMode(mode) {
  state.mode = mode
  state.hist = []
  try { localStorage.setItem('desk:mode', mode) } catch { }
  paintPlayMode()
  savePlayerSession()
  if (state.sheetKind === 'queue') patchQueueMode()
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
let _deskSessionStore = null

function getDeskSessionStore() {
  if (_deskSessionStore) return _deskSessionStore
  const mod = typeof globalThis !== 'undefined' ? globalThis.MusicPlaySession : null
  if (mod && typeof mod.createSessionStore === 'function') {
    _deskSessionStore = mod.createSessionStore({ prefix: 'desk' })
    return _deskSessionStore
  }
  return null
}

function clearDeskSessionFallback() {
  try { localStorage.removeItem('desk:session') } catch { }
  try { localStorage.removeItem('desk:queue') } catch { }
  try { localStorage.removeItem('desk:pos') } catch { }
}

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

export function savePlayerSession(posOnly, overrideSec) {
  try {
    const store = getDeskSessionStore()
    const curTrack = state.tracks[state.cur]
    const curPath = curTrack ? curTrack.path : (state.queuePaths[state.qPos] || '')
    if (!state.queuePaths.length || !curPath) {
      if (!posOnly) {
        _lastSavedPosPath = ''
        _lastSavedPosSec = -1
        if (store) store.clear()
        else clearDeskSessionFallback()
      }
      return
    }
    const rawSec = Math.floor(audio.currentTime || 0)
    const sec = (Number.isFinite(overrideSec) && overrideSec > 0 && rawSec === 0)
      ? Math.floor(overrideSec)
      : rawSec
    _lastSavedPosPath = curPath
    _lastSavedPosSec = sec
    if (store) {
      store.save({
        queuePaths: state.queuePaths,
        cur: state.qPos,
        path: curPath,
        mode: state.mode,
        pos: sec,
        posOnly: !!posOnly,
      })
      return
    }
    if (!posOnly) {
      localStorage.setItem('desk:session', JSON.stringify({
        queue: state.queuePaths,
        qPos: state.qPos,
        path: curPath,
        mode: state.mode,
      }))
    }
    localStorage.setItem('desk:pos', JSON.stringify({
      path: curPath,
      pos: sec,
    }))
  } catch { }
}


export async function restorePlayerSession() {
  if (!state.tracks.length || state.cur >= 0) return
  try {
    const store = getDeskSessionStore()
    let sess = store ? store.load() : null
    if (!sess && !store) {
      const legacy = JSON.parse(localStorage.getItem('desk:session') || 'null')
      if (legacy && Array.isArray(legacy.queue) && legacy.queue.length) {
        const posObj = JSON.parse(localStorage.getItem('desk:pos') || 'null')
        sess = {
          version: 1,
          queue: legacy.queue,
          cur: Number.isInteger(legacy.qPos) ? legacy.qPos : 0,
          path: legacy.path || '',
          mode: legacy.mode || '',
          posObj,
        }
      }
    }
    if (!sess || !sess.queue.length) return
    const validQ = sess.queue.filter((p) => trackByPath(p))
    if (!validQ.length) return
    let qi = sess.path ? validQ.indexOf(sess.path) : -1
    if (qi < 0) qi = Math.min(Math.max(0, sess.cur || 0), validQ.length - 1)
    const t = trackByPath(validQ[qi])
    if (!t) return
    if (store && sess.version === 2 && validQ.length === sess.queue.length) {
      store.primeSavedQueue(validQ)
    }
    replaceQueueState(validQ, qi)
    if (sess.mode) state.mode = sess.mode
    const posObj = sess.posObj
    const savedSec = (posObj && posObj.path === t.path && posObj.pos > 0) ? posObj.pos : 0
    await playTrack(t, state.tracks.indexOf(t), { autoPlay: false, restoreSec: savedSec, keepQueue: true })
    paintPlayMode()
  } catch { }
}


export function captureVisibleQueue(targetPath) {
  let paths = []
  if (Array.isArray(state.shownTracks) && state.shownTracks.length) {
    const hitInShown = state.shownTracks.findIndex((t) => t && t.path === targetPath)
    if (hitInShown >= 0) {
      replaceQueueState(state.shownTracks.map((t) => t.path), hitInShown)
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
    replaceQueueState(paths, paths.indexOf(targetPath))
  } else if (!state.queuePaths.includes(targetPath)) {
    const allPaths = state.tracks.map((t) => t.path)
    replaceQueueState(allPaths, allPaths.indexOf(targetPath))
  } else {
    state.qPos = state.queuePaths.indexOf(targetPath)
  }
}


export function playNextInsert(t) {
  if (!t || !t.path) return
  const ctrl = getQueueCtrl()
  const res = ctrl && ctrl.insertPlayNext
    ? ctrl.insertPlayNext({
      queuePaths: state.queuePaths,
      pos: state.qPos,
      hist: state.hist,
      path: t.path,
    })
    : null
  if (!res || res.action === 'noop') return
  if (res.action === 'already-playing') {
    toast('当前正在播放这首歌')
    return
  }
  applyQueueSnapshot(res)
  if (res.action === 'play') {
    playTrack(t, state.tracks.indexOf(t))
    toast('开始播放：' + cleanTitle(t.title))
    return
  }
  paintPlayMode()
  savePlayerSession()
  toast('已设为下一首播放：' + cleanTitle(t.title))
}


export function stepQueue(delta, autoEnded) {
  if (!state.queuePaths.length && state.tracks.length) {
    replaceQueueState(state.tracks.map((t) => t.path), Math.max(0, state.cur))
  }
  if (!state.queuePaths.length) return
  const ctrl = getQueueCtrl()
  const res = ctrl && ctrl.resolveStep
    ? ctrl.resolveStep({
      queuePaths: state.queuePaths,
      pos: state.qPos,
      hist: state.hist,
      mode: state.mode,
      delta,
      autoEnded,
      maxHist: DESK_MAX_HIST,
      isValidPath: (p) => Boolean(getTrackByPath(p)),
      pickShuffleIndex: () => pickNextShuffleIndex(),
    })
    : { action: 'empty', pos: -1, path: null, hist: [] }

  if (res.action === 'empty') {
    resetEmptyQueuePlayback()
    return
  }
  state.hist = res.hist
  state.qPos = res.pos
  if (res.action === 'repeat-one') {
    audio.currentTime = 0
    audio.play().catch(() => {})
    return
  }
  const t = trackByPath(res.path)
  if (t) playTrack(t, state.tracks.indexOf(t), { keepQueue: true })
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
  if (!state._errorSkipping) state._consecutiveErrors = 0
  const myToken = ++_playToken
  if (_pendingMetaHandler) {
    audio.removeEventListener('loadedmetadata', _pendingMetaHandler)
    _pendingMetaHandler = null
  }
  state.cur = i
  if (!opts.keepQueue) captureVisibleQueue(t.path)
  pushRecent(t)

  stopPreview()
  if (typeof cancelPendingLoudness === 'function') cancelPendingLoudness(t.path)
  const shouldAutoPlay = opts.autoPlay !== false
  state._pausedRestoreLoad = !shouldAutoPlay
  state._expectPlaying = shouldAutoPlay
  if (shouldAutoPlay) incPlayCount(t.path)
  if (state.normEnabled && !t.loudnessMeasured) {
    analyzeTrackLoudness(t).then(() => {
      if (myToken !== _playToken) return
      if (state.tracks[state.cur] === t) {
        applyCurrentTrackGain()
        if (state.lpMiniOpen) renderLpMiniPanel()
      }
    }).catch(() => {})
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
  savePlayerSession(false, opts.restoreSec)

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