/**
 * player/queue.js — 播放队列、三种播放模式、播放/切歌/会话恢复
 */
import { $, $$, ICON_PAUSE, ICON_PLAY, MODE_ICONS, audio, cleanTitle, fmt, safeCssUrl, toFileUrl } from '../core/dom.js'
import { flushListFilter, getActiveTrack, getTrackByPath, getTrackIndex, rememberExternalTrack, resolveTrackByPath, setExternalTrackLookup, state } from '../core/state.js'
import { getOffset, getPlayCount, getPlaylists, getRecent, incPlayCount, isFav, pushRecent, setOffset } from '../core/store.js'
import { toast } from '../core/ui.js'
import { extractAmbientColor } from '../core/theme.js'
import { loadCover, setCover } from '../library/cover.js'
import { stopPreview } from '../library/search.js'
import { analyzeTrackLoudness, applyCurrentTrackGain, cancelPendingLoudness, prefetchNextTrackLoudness } from './audio.js'
import { measureLeadSilence, renderLpMiniPanel, renderLyrics, syncLyrics, updateOffsetChip } from './lyrics.js'
import { patchQueueActive, patchQueueCount, patchQueueInsert, patchQueueList, patchQueueMode } from '../views/sheet.js'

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

function bumpQueueGen() {
  state.queueGen = (state.queueGen || 0) + 1
  return state.queueGen
}

function arraysEqualPaths(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function lookupExternalFromStore(path) {
  if (!path) return null
  if (typeof getRecent === 'function') {
    const rec = getRecent().find((x) => x && x.path === path)
    if (rec) return rec
  }
  if (typeof getPlaylists === 'function') {
    const pls = getPlaylists()
    for (let i = 0; i < pls.length; i++) {
      const tracks = pls[i] && pls[i].tracks
      if (!Array.isArray(tracks)) continue
      const hit = tracks.find((x) => x && x.path === path)
      if (hit) return hit
    }
  }
  return null
}

if (typeof setExternalTrackLookup === 'function') {
  setExternalTrackLookup(lookupExternalFromStore)
}

function syncQueueDrawerPatch() {
  if (state.sheetKind !== 'queue') return
  const box = document.getElementById('qListBox')
  if (box && (!state.queuePaths.length || (box.children && box.children.length > state.queuePaths.length))) {
    patchQueueList()
    return
  }
  patchQueueCount()
  patchQueueActive()
}

function resetEmptyQueuePlayback() {
  applyQueueSnapshot(getQueueCtrl() ? getQueueCtrl().clearQueue() : { queuePaths: [], pos: -1, hist: [] })
  state.originalQueuePaths = []
  bumpQueueGen()
  if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
  state.cur = -1
  state.activeTrack = null
  try { audio.pause() } catch { }
  try { audio.removeAttribute('src') } catch { }
  paintPlayMode()
  syncQueueDrawerPatch()
  renderActiveRowInView()
}

export function clearQueueState() {
  const ctrl = getQueueCtrl()
  applyQueueSnapshot(ctrl ? ctrl.clearQueue() : { queuePaths: [], pos: -1, hist: [] })
  state.originalQueuePaths = []
  bumpQueueGen()
  if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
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
  state.originalQueuePaths = state.queuePaths.slice()
  bumpQueueGen()
  if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
}

export function removeQueueItemAt(rmIdx) {
  const ctrl = getQueueCtrl()
  let res
  if (ctrl && ctrl.removeAt) {
    res = ctrl.removeAt({ queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist, index: rmIdx })
  } else if (Number.isInteger(rmIdx) && rmIdx >= 0 && rmIdx < state.queuePaths.length) {
    const removedPath = state.queuePaths[rmIdx]
    const wasCurrent = rmIdx === state.qPos
    const nextQueue = state.queuePaths.slice()
    nextQueue.splice(rmIdx, 1)
    let nextPos = -1
    let nextHist = []
    if (nextQueue.length) {
      nextPos = wasCurrent ? Math.min(rmIdx, nextQueue.length - 1) : (rmIdx < state.qPos ? state.qPos - 1 : state.qPos)
      const stillIn = nextQueue.indexOf(removedPath) >= 0
      nextHist = Array.isArray(state.hist) ? (stillIn ? state.hist.slice() : state.hist.filter((p) => p !== removedPath)) : []
    }
    res = { removed: true, wasCurrent, removedPath, queuePaths: nextQueue, pos: nextPos, hist: nextHist }
  } else {
    res = { removed: false, wasCurrent: false, removedPath: null, queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist }
  }
  if (res.removed) {
    applyQueueSnapshot(res)
    bumpQueueGen()
    if (!state.queuePaths.length) {
      state.originalQueuePaths = []
      if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
    } else if (Array.isArray(state.originalQueuePaths) && res.removedPath && !state.queuePaths.includes(res.removedPath)) {
      const origIdx = state.originalQueuePaths.indexOf(res.removedPath)
      if (origIdx >= 0) state.originalQueuePaths.splice(origIdx, 1)
    }
  }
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
  if (Array.isArray(state.originalQueuePaths) && state.originalQueuePaths.length) {
    state.originalQueuePaths = state.originalQueuePaths.filter((p) => p !== path)
  }
  if (res.changed) {
    applyQueueSnapshot(res)
    bumpQueueGen()
    if (!state.queuePaths.length) {
      state.originalQueuePaths = []
      if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
    }
    if (res.wasCurrent) {
      state.cur = -1
      state.activeTrack = null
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
  const isValidPath = (p) => Boolean(trackByPath(p))
  const res = ctrl && ctrl.pruneQueue
    ? ctrl.pruneQueue({
      queuePaths: state.queuePaths,
      pos: state.qPos,
      hist: state.hist,
      isValidPath,
    })
    : { changed: false, removedCount: 0, wasCurrent: false, queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist }

  if (Array.isArray(state.originalQueuePaths) && state.originalQueuePaths.length) {
    state.originalQueuePaths = state.originalQueuePaths.filter(isValidPath)
  }
  applyQueueSnapshot(res)
  if (state.qPos >= 0 && state.queuePaths[state.qPos]) {
    const active = trackByPath(state.queuePaths[state.qPos])
    state.cur = getTrackIndex(state.queuePaths[state.qPos])
    state.activeTrack = active || state.activeTrack || null
  } else if (res.wasCurrent) {
    state.cur = -1
    state.activeTrack = null
    try { audio.pause() } catch { }
    try { audio.removeAttribute('src') } catch { }
  }
  if (!state.queuePaths.length) {
    state.originalQueuePaths = []
    if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
  }
  if (res.changed) {
    bumpQueueGen()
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
  const resolved = trackByPath(p)
  const base = String(p).split(/[\\/]/).pop()
  const trackObj = resolved ? { ...resolved, hasLrc: !!resolved.hasLrc } : { path: p, title: base, hasLrc: false }
  if (typeof rememberExternalTrack === 'function') rememberExternalTrack(trackObj)
  return playTrack(trackObj, -1)
}


/* ---------------- 播放模式 / 队列 / 换声源 / 会话持久化 ---------------- */
export const trackByPath = (p) => (typeof resolveTrackByPath === 'function' ? resolveTrackByPath(p) : getTrackByPath(p))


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
  bumpQueueGen()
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
  bumpQueueGen()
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
    if (mode === 'shuffle' && prevMode !== 'shuffle') {
      state.originalQueuePaths = state.queuePaths.slice()
      state.queuePaths = buildShuffleDeck(state.originalQueuePaths, { anchorPath: curPath })
      state.qPos = curPath ? Math.max(0, state.queuePaths.indexOf(curPath)) : 0
      bumpQueueGen()
      orderChanged = true
    } else if (prevMode === 'shuffle' && mode !== 'shuffle') {
      if (!Array.isArray(state.originalQueuePaths) || !state.originalQueuePaths.length) {
        state.originalQueuePaths = state.queuePaths.slice()
      }
      state.queuePaths = state.originalQueuePaths.slice()
      state.qPos = curPath ? Math.max(0, state.queuePaths.indexOf(curPath)) : (state.queuePaths.length ? 0 : -1)
      bumpQueueGen()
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
let _deskSessionStore = null
let _sessionSaveTimer = null
let _pendingSessionSave = null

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
  try { localStorage.removeItem('desk:origQueue') } catch { }
  try { localStorage.removeItem('desk:pos') } catch { }
}

function activeDeskTrack() {
  return typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
}

export function scheduleSavePlayerSession(opts = {}) {
  const posOnly = !!opts.posOnly
  const overrideSec = opts.overrideSec
  if (!_pendingSessionSave) {
    _pendingSessionSave = { posOnly, overrideSec }
  } else {
    _pendingSessionSave.posOnly = _pendingSessionSave.posOnly && posOnly
    if (Number.isFinite(overrideSec)) _pendingSessionSave.overrideSec = overrideSec
  }
  if (_sessionSaveTimer) clearTimeout(_sessionSaveTimer)
  const delay = opts.immediate ? 0 : 300
  _sessionSaveTimer = setTimeout(() => {
    flushPlayerSession()
  }, delay)
}

export function flushPlayerSession() {
  if (_sessionSaveTimer) {
    clearTimeout(_sessionSaveTimer)
    _sessionSaveTimer = null
  }
  if (!_pendingSessionSave) return
  const pending = _pendingSessionSave
  _pendingSessionSave = null
  savePlayerSession(pending.posOnly, pending.overrideSec)
}

/** timeupdate 节流：每 4 秒且整数秒变化时把播放位置落盘一次（暂停/未变化时跳过） */
export function maybeAutoSavePosition() {
  if (audio.paused) return
  const now = Date.now()
  if (now - _posSaveAt <= 4000) return
  const curTrack = activeDeskTrack()
  const curPath = curTrack ? curTrack.path : (state.queuePaths[state.qPos] || '')
  const curSec = Math.floor(audio.currentTime || 0)
  if (!curPath || (curPath === _lastSavedPosPath && curSec === _lastSavedPosSec)) return
  _posSaveAt = now
  savePlayerSession(true)
}

export function savePlayerSession(posOnly, overrideSec) {
  try {
    if (_sessionSaveTimer) {
      clearTimeout(_sessionSaveTimer)
      _sessionSaveTimer = null
    }
    _pendingSessionSave = null
    const store = getDeskSessionStore()
    const curTrack = activeDeskTrack()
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
    const origQ = (Array.isArray(state.originalQueuePaths) && state.originalQueuePaths.length)
      ? state.originalQueuePaths
      : state.queuePaths
    if (store) {
      store.save({
        queuePaths: state.queuePaths,
        originalQueue: origQ,
        queueGen: state.queueGen,
        cur: state.qPos,
        path: curPath,
        mode: state.mode,
        pos: sec,
        posOnly: !!posOnly,
      })
      return
    }
    const saveOrig = state.mode === 'shuffle'
    if (!posOnly) {
      localStorage.setItem('desk:session', JSON.stringify({
        queue: state.queuePaths,
        originalQueue: saveOrig ? origQ : undefined,
        qPos: state.qPos,
        path: curPath,
        mode: state.mode,
      }))
      if (!saveOrig) {
        try { localStorage.removeItem('desk:origQueue') } catch { }
      }
    }
    localStorage.setItem('desk:pos', JSON.stringify({
      path: curPath,
      pos: sec,
    }))
  } catch { }
}


export async function restorePlayerSession() {
  if (!state.tracks.length || activeDeskTrack()) return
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
          originalQueue: Array.isArray(legacy.originalQueue) ? legacy.originalQueue : [],
          cur: Number.isInteger(legacy.qPos) ? legacy.qPos : 0,
          path: legacy.path || '',
          mode: legacy.mode || '',
          posObj,
        }
      }
    }
    if (!sess || !sess.queue.length) return
    const origCur = Number.isInteger(sess.cur) ? sess.cur : -1
    const validQ = []
    let removedBeforeCur = 0
    for (let i = 0; i < sess.queue.length; i++) {
      const p = sess.queue[i]
      if (trackByPath(p)) {
        validQ.push(p)
      } else if (origCur >= 0 && i < origCur) {
        removedBeforeCur++
      }
    }
    if (!validQ.length) return
    const adjustedCur = (origCur >= 0 && origCur < sess.queue.length)
      ? Math.min(Math.max(0, origCur - removedBeforeCur), validQ.length - 1)
      : -1
    let qi = -1
    if (adjustedCur >= 0 && (!sess.path || validQ[adjustedCur] === sess.path)) {
      qi = adjustedCur
    } else if (sess.path) {
      qi = validQ.indexOf(sess.path)
    }
    if (qi < 0) qi = adjustedCur >= 0 ? adjustedCur : 0
    const t = trackByPath(validQ[qi])
    if (!t) return
    const restoredMode = sess.mode || state.mode
    if (sess.mode) state.mode = sess.mode
    const rawOrig = Array.isArray(sess.originalQueue) ? sess.originalQueue : []
    const validOrig = restoredMode === 'shuffle' ? rawOrig.filter((p) => trackByPath(p)) : []
    const validQSet = validOrig.length ? new Set(validQ) : null
    const origCompatible = validOrig.length > 0 && validOrig.length === validQ.length && validOrig.every((p) => validQSet.has(p))
    replaceQueueState(validQ, qi)
    state.originalQueuePaths = origCompatible ? validOrig : validQ.slice()
    if (store && sess.version === 2 && validQ.length === sess.queue.length) {
      store.primeSavedQueue(validQ, state.queueGen)
      if (typeof store.primeSavedOrigQueue === 'function') {
        store.primeSavedOrigQueue(rawOrig.length ? rawOrig : null)
      }
    }
    if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
    const posObj = sess.posObj
    const savedSec = (posObj && posObj.path === t.path && posObj.pos > 0) ? posObj.pos : 0
    await playTrack(t, getTrackIndex(t.path), { autoPlay: false, restoreSec: savedSec, keepQueue: true })
    if (rawOrig.length && !origCompatible) {
      savePlayerSession(false, savedSec)
    }
    paintPlayMode()
  } catch { }
}


export function captureVisibleQueue(targetPath) {
  if (typeof flushListFilter === 'function') flushListFilter()
  let paths = []
  if (Array.isArray(state.shownTracks) && state.shownTracks.length) {
    const hitInShown = state.shownTracks.findIndex((t) => t && t.path === targetPath)
    if (hitInShown >= 0) {
      paths = state.shownTracks.map((t) => t.path).filter(Boolean)
    }
  }
  if (!paths.length) {
    const rows = $$('#view .track-row')
    const domPaths = rows.map((el) => {
      if (el.dataset.path) return el.dataset.path
      if (el.dataset.i != null && state.tracks[+el.dataset.i]) return state.tracks[+el.dataset.i].path
      return ''
    }).filter(Boolean)
    if (domPaths.length && domPaths.includes(targetPath)) {
      paths = domPaths
    }
  }
  if (paths.length) {
    const sameOrig = state.queuePaths.length > 0 && arraysEqualPaths(paths, state.originalQueuePaths)
    if (sameOrig) {
      if (state.mode === 'shuffle') {
        const qIdx = state.queuePaths.indexOf(targetPath)
        if (qIdx >= 0) { state.qPos = qIdx; return }
      } else {
        const vIdx = paths.indexOf(targetPath)
        if (vIdx >= 0 && state.queuePaths[vIdx] === targetPath) { state.qPos = vIdx; return }
        const qIdx = state.queuePaths.indexOf(targetPath)
        if (qIdx >= 0) { state.qPos = qIdx; return }
      }
    }
    replaceQueue(paths, { startPath: targetPath })
  } else if (!state.queuePaths.includes(targetPath)) {
    replaceQueue(state.tracks.map((t) => t.path), { startPath: targetPath })
  } else {
    state.qPos = state.queuePaths.indexOf(targetPath)
  }
}


export function playNextInsert(t) {
  if (!t || !t.path) return
  const ctrl = getQueueCtrl()
  const prevCurPath = (state.qPos >= 0 && state.qPos < state.queuePaths.length) ? state.queuePaths[state.qPos] : null
  const exist = state.queuePaths.indexOf(t.path)
  let res
  if (ctrl && ctrl.insertPlayNext) {
    res = ctrl.insertPlayNext({
      queuePaths: state.queuePaths,
      pos: state.qPos,
      hist: state.hist,
      path: t.path,
    })
  } else if (!state.queuePaths.length || state.qPos < 0 || state.qPos >= state.queuePaths.length) {
    res = { changed: true, action: 'play', queuePaths: [t.path], pos: 0, hist: [] }
  } else if (prevCurPath === t.path) {
    res = { changed: false, action: 'already-playing', queuePaths: state.queuePaths, pos: state.qPos, hist: state.hist }
  } else {
    const nextQueue = state.queuePaths.slice()
    let nextPos = state.qPos
    if (exist >= 0) {
      nextQueue.splice(exist, 1)
      nextPos = exist < state.qPos ? state.qPos - 1 : state.qPos
    }
    nextQueue.splice(nextPos + 1, 0, t.path)
    res = { changed: true, action: 'inserted', queuePaths: nextQueue, pos: nextPos, hist: Array.isArray(state.hist) ? state.hist : [] }
  }
  if (!res || res.action === 'noop') return
  if (res.action === 'already-playing') {
    toast('当前正在播放这首歌')
    return
  }
  if (res.action === 'play') {
    replaceQueue([t.path], { startIndex: 0 })
    playTrack(t, state.tracks.indexOf(t), { keepQueue: true })
    toast('开始播放：' + cleanTitle(t.title))
    return
  }
  if (!Array.isArray(state.originalQueuePaths) || !state.originalQueuePaths.length) {
    state.originalQueuePaths = state.queuePaths.slice()
  }
  applyQueueSnapshot(res)
  bumpQueueGen()
  const insertIdx = state.qPos + 1
  if (state.mode !== 'shuffle') {
    state.originalQueuePaths = state.queuePaths.slice()
  } else if (!state.originalQueuePaths.includes(t.path)) {
    const origCurIdx = prevCurPath ? state.originalQueuePaths.indexOf(prevCurPath) : -1
    if (origCurIdx >= 0) state.originalQueuePaths.splice(origCurIdx + 1, 0, t.path)
    else state.originalQueuePaths.push(t.path)
  }
  paintPlayMode()
  savePlayerSession()
  if (state.sheetKind === 'queue') patchQueueInsert(t.path, exist, insertIdx)
  toast('已设为下一首播放：' + cleanTitle(t.title))
}


export function stepQueue(delta, autoEnded) {
  if (!state.queuePaths.length && state.tracks.length) {
    replaceQueue(state.tracks.map((t) => t.path), { startIndex: Math.max(0, state.cur) })
  }
  if (!state.queuePaths.length) return
  const isValidPath = (p) => Boolean(trackByPath(p))
  if (state.mode === 'shuffle' && delta > 0 && state.qPos + delta >= state.queuePaths.length) {
    const lastPath = (state.qPos >= 0 && state.qPos < state.queuePaths.length) ? state.queuePaths[state.qPos] : null
    const base = (Array.isArray(state.originalQueuePaths) && state.originalQueuePaths.length)
      ? state.originalQueuePaths
      : state.queuePaths
    const validBase = base.filter(isValidPath)
    if (!validBase.length) {
      resetEmptyQueuePlayback()
      return
    }
    state.originalQueuePaths = validBase.slice()
    state.queuePaths = buildShuffleDeck(state.originalQueuePaths, { excludeFirstPath: lastPath })
    bumpQueueGen()
    state.hist = []
    if (state.shufflePlayed && typeof state.shufflePlayed.clear === 'function') state.shufflePlayed.clear()
    state.qPos = 0
    const t = trackByPath(state.queuePaths[0])
    if (t) playTrack(t, typeof getTrackIndex === 'function' ? getTrackIndex(t.path) : state.tracks.indexOf(t), { keepQueue: true })
    else resetEmptyQueuePlayback()
    if (state.sheetKind === 'queue') patchQueueList({ scrollToCur: true })
    return
  }

  const ctrl = typeof getQueueCtrl === 'function' ? getQueueCtrl() : null
  const effectiveMode = state.mode === 'shuffle' ? 'loop' : state.mode
  let res
  if (ctrl && ctrl.resolveStep) {
    res = ctrl.resolveStep({
      queuePaths: state.queuePaths,
      pos: state.qPos,
      hist: state.hist,
      mode: effectiveMode,
      delta,
      autoEnded,
      maxHist: DESK_MAX_HIST,
      isValidPath,
    })
  } else {
    const n = state.queuePaths.length
    const pos = Number.isInteger(state.qPos) ? state.qPos : -1
    const d = delta < 0 ? -1 : 1
    if (autoEnded && effectiveMode === 'one' && pos >= 0 && pos < n && isValidPath(state.queuePaths[pos])) {
      res = { action: 'repeat-one', pos, path: state.queuePaths[pos], hist: state.hist }
    } else {
      const start = (pos < 0 || pos >= n) ? (d < 0 ? n - 1 : 0) : ((pos + d) % n + n) % n
      res = { action: 'empty', pos: -1, path: null, hist: [] }
      for (let tried = 0; tried < n; tried++) {
        const idx = ((start + tried * d) % n + n) % n
        const p = state.queuePaths[idx]
        if (isValidPath(p)) {
          res = { action: 'play', pos: idx, path: p, hist: state.hist }
          break
        }
      }
    }
  }

  if (res.action === 'empty') {
    if (typeof resetEmptyQueuePlayback === 'function') resetEmptyQueuePlayback()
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
  if (t) playTrack(t, typeof getTrackIndex === 'function' ? getTrackIndex(t.path) : state.tracks.indexOf(t), { keepQueue: true })
}


export function play(i) {
  if (i < 0 || i >= state.tracks.length) return
  const t = state.tracks[i]
  captureVisibleQueue(t.path)
  return playTrack(t, i, { keepQueue: true, deferPersist: true })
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
  const resolvedIdx = Number.isInteger(i) && i >= 0 ? i : (typeof getTrackIndex === 'function' ? getTrackIndex(t.path) : state.tracks.indexOf(t))
  state.cur = resolvedIdx
  state.activeTrack = t
  if (resolvedIdx < 0 && typeof rememberExternalTrack === 'function') {
    rememberExternalTrack(t)
  }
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
      const curT = typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
      if (curT === t) {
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
  if (opts.deferPersist && typeof scheduleSavePlayerSession === 'function') {
    scheduleSavePlayerSession({ posOnly: false, overrideSec: opts.restoreSec })
  } else {
    savePlayerSession(false, opts.restoreSec)
  }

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
  }, null, { priority: 'high' })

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
  const curTrack = activeDeskTrack()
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