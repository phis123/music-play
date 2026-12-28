/**
 * core/state.js — 全局状态对象（唯一可变真相，其它模块只读写它的字段）
 * 本文件由 renderer/js/app.js 阶段4 模块化拆分而来：函数体逐字保留，仅新增 import/export。
 */


export const state = {
  tracks: [],
  cur: -1,
  activeTrack: null,
  queuePaths: [],
  originalQueuePaths: [],
  queueGen: 0,
  qPos: -1,
  hist: [],
  mode: (function () { try { return localStorage.getItem('desk:mode') || 'loop' } catch { return 'loop' } })(),
  vol: (function () { try { const v = parseFloat(localStorage.getItem('desk:vol')); return Number.isFinite(v) ? v : 1 } catch { return 1 } })(),
  muted: false,
  lines: [],
  activeIdx: -1,
  lastUserScrollAt: 0,
  floatOn: false,
  offsetMs: 0,
  searchTab: 'local',
  root: '',
  sheetKind: '',
  srcSwitch: { track: null, kw: '', loading: false, cands: [], err: '', prevId: '', busyId: '', savedTime: 0, wasPlaying: false },
  theme: (function () { try { return localStorage.getItem('desk:theme') || 'auto' } catch { return 'auto' } })(),
  listFilter: '',
  listSort: 'default',
  healthTab: 'dup',
  task: { active: false, kind: '', title: '', sub: '', done: 0, total: 0, ok: 0, fail: 0, errors: [], indet: false, stopLabel: '' },
  // 0.4.4：主设置（音量平衡 / 随机策略 / 歌词字号与配色）+ 悬浮歌词样式 + 单曲设置
  normEnabled: (function () { try { const v = localStorage.getItem('desk:normEnabled'); return v == null ? true : v === '1' } catch { return true } })(),
  normPreset: (function () { try { return localStorage.getItem('desk:normPreset') || 'standard' } catch { return 'standard' } })(),
  randomStrategy: (function () { try { return localStorage.getItem('desk:randomStrategy') || 'no-repeat' } catch { return 'no-repeat' } })(),
  shufflePlayed: new Set(),
  lrcSize: (function () { try { return Math.min(28, Math.max(14, +(localStorage.getItem('desk:lrcSize') || 18))) } catch { return 18 } })(),
  lrcColor: (function () { try { return localStorage.getItem('desk:lrcColor') || '#ec4141' } catch { return '#ec4141' } })(),
  floatColor: (function () { try { return localStorage.getItem('lyColor') || '#ffffff' } catch { return '#ffffff' } })(),
  floatSize: (function () { try { return Math.min(40, Math.max(14, +(localStorage.getItem('lySize') || 22))) } catch { return 22 } })(),
  floatBgOpacity: (function () { try { return Math.min(80, Math.max(0, +(localStorage.getItem('lyBgOpacity') || 0))) } catch { return 0 } })(),
  floatLocked: false,
  lpMiniOpen: false,
  shownTracks: [],
  libraryLoading: false,
}

// O(1) 路径索引：自动与 state.tracks 同步（按数组引用 + 长度校验，自愈防漂移）
let _indexedTracksRef = null
let _indexedTracksLen = -1
const _trackIndexByPath = new Map()
const _externalTrackMeta = new Map()
let _externalTrackLookup = null
let _listFilterFlusher = null

export function setExternalTrackLookup(fn) {
  _externalTrackLookup = typeof fn === 'function' ? fn : null
}

export function setListFilterFlusher(fn) {
  _listFilterFlusher = typeof fn === 'function' ? fn : null
}

export function flushListFilter() {
  if (_listFilterFlusher) _listFilterFlusher()
}

export function rememberExternalTrack(t) {
  if (!t || !t.path) return
  _externalTrackMeta.set(t.path, t)
}

export function getActiveTrack() {
  if (state.cur >= 0 && state.cur < state.tracks.length && state.tracks[state.cur]) {
    return state.tracks[state.cur]
  }
  return state.activeTrack || null
}

export function resolveTrackByPath(path) {
  if (!path) return undefined
  const libTrack = getTrackByPath(path)
  if (libTrack) return libTrack
  const ext = _externalTrackMeta.get(path)
  if (ext) return ext
  if (state.activeTrack && state.activeTrack.path === path) return state.activeTrack
  if (_externalTrackLookup) {
    const found = _externalTrackLookup(path)
    if (found && found.path) {
      _externalTrackMeta.set(path, found)
      return found
    }
  }
  return undefined
}

export function hasExternalTrack(path) {
  if (!path) return false
  if (_externalTrackMeta.has(path)) return true
  if (state.activeTrack && state.activeTrack.path === path) return true
  return false
}

function ensureTrackIndex() {
  const arr = state.tracks
  if (arr === _indexedTracksRef && arr.length === _indexedTracksLen) return
  _trackIndexByPath.clear()
  for (let i = 0; i < arr.length; i++) {
    const t = arr[i]
    if (t && t.path) _trackIndexByPath.set(t.path, i)
  }
  _indexedTracksRef = arr
  _indexedTracksLen = arr.length
}

export function setTracks(list) {
  state.tracks = Array.isArray(list) ? list : []
  _indexedTracksRef = null
  _indexedTracksLen = -1
  ensureTrackIndex()
}

export function getTrackIndex(path) {
  if (!path) return -1
  ensureTrackIndex()
  const idx = _trackIndexByPath.get(path)
  return idx === undefined ? -1 : idx
}

export function getTrackByPath(path) {
  const idx = getTrackIndex(path)
  return idx >= 0 ? state.tracks[idx] : undefined
}

const _zhCollator = (typeof Intl !== 'undefined' && Intl.Collator) ? new Intl.Collator('zh') : null

export function compareTrackTitle(a, b) {
  const sa = String(a && a.title)
  const sb = String(b && b.title)
  return _zhCollator ? _zhCollator.compare(sa, sb) : sa.localeCompare(sb, 'zh')
}

export function removeTrackByPath(path) {
  if (!path) return { removed: false, index: -1, indicesShifted: false }
  ensureTrackIndex()
  const idx = _trackIndexByPath.get(path)
  if (idx === undefined || idx < 0 || idx >= state.tracks.length) {
    return { removed: false, index: -1, indicesShifted: false }
  }
  const curTrack = state.cur >= 0 ? state.tracks[state.cur] : null
  const curPath = curTrack ? curTrack.path : ''

  state.tracks.splice(idx, 1)
  _trackIndexByPath.delete(path)
  for (let i = idx; i < state.tracks.length; i++) {
    const t = state.tracks[i]
    if (t && t.path) _trackIndexByPath.set(t.path, i)
  }
  _indexedTracksRef = state.tracks
  _indexedTracksLen = state.tracks.length

  if (!curPath || curPath === path) {
    state.cur = -1
    if (state.activeTrack && state.activeTrack.path === path) state.activeTrack = null
  } else {
    const nextCur = _trackIndexByPath.get(curPath)
    state.cur = nextCur === undefined ? -1 : nextCur
  }
  _externalTrackMeta.delete(path)

  if (Array.isArray(state.queuePaths) && state.queuePaths.length) {
    let removedBeforeQPos = 0
    let removedAtQPos = false
    const nextQueue = []
    for (let i = 0; i < state.queuePaths.length; i++) {
      if (state.queuePaths[i] === path) {
        if (i < state.qPos) removedBeforeQPos++
        else if (i === state.qPos) removedAtQPos = true
      } else {
        nextQueue.push(state.queuePaths[i])
      }
    }
    state.queuePaths = nextQueue
    if (!nextQueue.length || removedAtQPos) {
      state.qPos = -1
    } else if (state.qPos >= 0) {
      state.qPos = Math.min(nextQueue.length - 1, Math.max(0, state.qPos - removedBeforeQPos))
    }
  }

  return { removed: true, index: idx, indicesShifted: idx < state.tracks.length }
}

export function upsertTrackSorted(track) {
  if (!track || !track.path) return { inserted: false, updated: false, index: -1, indicesShifted: false }
  ensureTrackIndex()
  const curTrack = state.cur >= 0 ? state.tracks[state.cur] : null
  const curPath = curTrack ? curTrack.path : ''

  const existingIdx = _trackIndexByPath.get(track.path)
  if (existingIdx !== undefined && existingIdx >= 0 && existingIdx < state.tracks.length) {
    const existing = state.tracks[existingIdx]
    const titleChanged = existing.title !== track.title
    const searchFieldChanged = titleChanged || existing.artist !== track.artist || existing.album !== track.album
    Object.assign(existing, track)
    if (searchFieldChanged) delete existing._searchHay
    if (titleChanged) delete existing._cleanTitle
    if (!titleChanged) {
      return { inserted: false, updated: true, index: existingIdx, indicesShifted: false }
    }
    state.tracks.splice(existingIdx, 1)
    let lo = 0
    let hi = state.tracks.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (compareTrackTitle(state.tracks[mid], existing) <= 0) lo = mid + 1
      else hi = mid
    }
    state.tracks.splice(lo, 0, existing)
    const start = Math.min(existingIdx, lo)
    const end = Math.max(existingIdx, lo)
    for (let i = start; i <= end && i < state.tracks.length; i++) {
      const t = state.tracks[i]
      if (t && t.path) _trackIndexByPath.set(t.path, i)
    }
    _indexedTracksRef = state.tracks
    _indexedTracksLen = state.tracks.length
    if (curPath) {
      const nextCur = _trackIndexByPath.get(curPath)
      state.cur = nextCur === undefined ? -1 : nextCur
    }
    return { inserted: false, updated: true, index: lo, indicesShifted: lo !== existingIdx }
  }

  let lo = 0
  let hi = state.tracks.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (compareTrackTitle(state.tracks[mid], track) <= 0) lo = mid + 1
    else hi = mid
  }
  const insertIdx = lo
  state.tracks.splice(insertIdx, 0, track)
  for (let i = insertIdx; i < state.tracks.length; i++) {
    const t = state.tracks[i]
    if (t && t.path) _trackIndexByPath.set(t.path, i)
  }
  _indexedTracksRef = state.tracks
  _indexedTracksLen = state.tracks.length
  if (curPath) {
    const nextCur = _trackIndexByPath.get(curPath)
    state.cur = nextCur === undefined ? -1 : nextCur
  }
  return { inserted: true, updated: false, index: insertIdx, indicesShifted: insertIdx < state.tracks.length - 1 }
}

export function patchTrackFields(path, patch) {
  if (!path || !patch || typeof patch !== 'object') return null
  const idx = getTrackIndex(path)
  if (idx < 0) return null
  const t = state.tracks[idx]
  const searchFieldChanged =
    (Object.prototype.hasOwnProperty.call(patch, 'title') && patch.title !== t.title) ||
    (Object.prototype.hasOwnProperty.call(patch, 'artist') && patch.artist !== t.artist) ||
    (Object.prototype.hasOwnProperty.call(patch, 'album') && patch.album !== t.album)
  Object.assign(t, patch, { path: t.path })
  if (searchFieldChanged) delete t._searchHay
  if (Object.prototype.hasOwnProperty.call(patch, 'title')) delete t._cleanTitle
  return t
}
