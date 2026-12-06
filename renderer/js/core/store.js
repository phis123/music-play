/**
 * core/store.js — 本地持久化：最近播放 / 歌单 / 收藏 / 单曲增益 / 播放次数 / 歌词偏移 / 搜索历史
 * 内存直通缓存（write-through），避免热路径反复 JSON.parse(localStorage)。
 */

let _gainMapCache = null
let _playCountsCache = null
let _recentCache = null
let _playlistsCache = null
let _favSetCache = null

export function getTrackGainMap() {
  if (_gainMapCache) return { ..._gainMapCache }
  try { _gainMapCache = JSON.parse(localStorage.getItem('desk:trackGainMap') || '{}') || {} } catch { _gainMapCache = {} }
  return { ..._gainMapCache }
}

export function getUserTrackGain(path) {
  if (!path) return 0
  if (!_gainMapCache) getTrackGainMap()
  const v = Number(_gainMapCache[path])
  return Number.isFinite(v) ? Math.max(-12, Math.min(12, Math.round(v * 10) / 10)) : 0
}

export function setUserTrackGain(path, db) {
  if (!path) return
  if (!_gainMapCache) getTrackGainMap()
  const val = Math.max(-12, Math.min(12, Math.round((+db || 0) * 10) / 10))
  if (Math.abs(val) < 0.05) delete _gainMapCache[path]
  else _gainMapCache[path] = val
  try { localStorage.setItem('desk:trackGainMap', JSON.stringify(_gainMapCache)) } catch { }
}

export function clearAllUserTrackGains() {
  _gainMapCache = {}
  try { localStorage.removeItem('desk:trackGainMap') } catch { }
}


export function getPlayCounts() {
  if (_playCountsCache) return { ..._playCountsCache }
  try { _playCountsCache = JSON.parse(localStorage.getItem('desk:playCounts') || '{}') || {} } catch { _playCountsCache = {} }
  return { ..._playCountsCache }
}

export function getPlayCount(path) {
  if (!path) return 0
  if (!_playCountsCache) getPlayCounts()
  return +(_playCountsCache[path] || 0)
}

export function incPlayCount(path) {
  if (!path) return
  if (!_playCountsCache) getPlayCounts()
  _playCountsCache[path] = (_playCountsCache[path] || 0) + 1
  try { localStorage.setItem('desk:playCounts', JSON.stringify(_playCountsCache)) } catch { }
}

export function clearPlayCounts() {
  _playCountsCache = {}
  try { localStorage.removeItem('desk:playCounts') } catch { }
}


/* ---------------- 最近播放 ---------------- */
export const RECENT_KEY = 'recentTracks'

export function getRecent() {
  if (_recentCache) return _recentCache.slice()
  try {
    const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
    _recentCache = Array.isArray(arr) ? arr : []
  } catch { _recentCache = [] }
  return _recentCache.slice()
}

export function saveRecent(list) {
  _recentCache = Array.isArray(list) ? list.slice(0, 30) : []
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(_recentCache)) } catch { }
}

export function pushRecent(t) {
  if (!t || !t.path) return
  const list = getRecent().filter((x) => x.path !== t.path)
  list.unshift({ path: t.path, title: t.title, artist: t.artist, duration: t.duration, at: Date.now() })
  saveRecent(list)
}


export function getSearchHist() {
  try { return JSON.parse(localStorage.getItem('desk:searchHist') || '[]') } catch { return [] }
}

export function pushSearchHist(kw) {
  kw = String(kw || '').trim()
  if (!kw) return
  const list = getSearchHist().filter((x) => x !== kw)
  list.unshift(kw)
  try { localStorage.setItem('desk:searchHist', JSON.stringify(list.slice(0, 10))) } catch { }
}

export function clearSearchHist() {
  try { localStorage.removeItem('desk:searchHist') } catch { }
}


/* ---------------- 歌单 ---------------- */
export const PL_KEY = 'playlists'

export const DEF_PL = [{ id: '1', name: '新建歌单', tracks: [] }, { id: '2', name: '我的歌单', tracks: [] }]


export function getPlaylists() {
  if (_playlistsCache) return _playlistsCache
  try {
    const v = JSON.parse(localStorage.getItem(PL_KEY) || 'null')
    if (Array.isArray(v) && v.length) {
      _playlistsCache = v
      return _playlistsCache
    }
  } catch { }
  _playlistsCache = DEF_PL.map((x) => ({ ...x, tracks: [] }))
  return _playlistsCache
}

export function savePlaylists(v) {
  _playlistsCache = Array.isArray(v) ? v : DEF_PL.map((x) => ({ ...x, tracks: [] }))
  localStorage.setItem(PL_KEY, JSON.stringify(_playlistsCache))
}


/* ---------------- 我喜欢的音乐 ---------------- */
export const FAV_KEY = 'favPaths'

export const FAV_DIR = '我喜欢的音乐'


export function favSet() {
  if (_favSetCache) return _favSetCache
  try { _favSetCache = new Set(JSON.parse(localStorage.getItem(FAV_KEY) || '[]')) } catch { _favSetCache = new Set() }
  return _favSetCache
}

export function saveFavSet(set) {
  _favSetCache = set instanceof Set ? set : new Set(set || [])
  try { localStorage.setItem(FAV_KEY, JSON.stringify([..._favSetCache])) } catch { }
}

export const isFav = (p) => favSet().has(p)


/* ---------------- 开头静音测量 + 歌词偏移 ---------------- */
export const OFFSET_KEY = (path) => 'lyrOff:' + path


export function getOffset(path) {
  const v = parseFloat(localStorage.getItem(OFFSET_KEY(path)) || '')
  return Number.isFinite(v) ? v : null
}

export function setOffset(path, ms) {
  localStorage.setItem(OFFSET_KEY(path), String(Math.round(ms)))
}
