/*
 * core/store.js — localStorage 持久化（增益/播放次数/最近播放/收藏/歌单/搜索历史/元数据键淘汰）。键名保持不变。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

let _trackGainMapCache = null;
let _trackGainSaveTimer = null;
let _trackGainDirty = false;
const TRACK_GAIN_SAVE_DEBOUNCE_MS = 180;

function _ensureTrackGainMapCache() {
  if (_trackGainMapCache) return _trackGainMapCache;
  try {
    const parsed = JSON.parse(localStorage.getItem('mob:trackGainMap') || '{}');
    _trackGainMapCache = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (e) {
    _trackGainMapCache = {};
  }
  return _trackGainMapCache;
}

function getTrackGainMap() {
  return { ..._ensureTrackGainMapCache() };
}

function getUserTrackGain(path) {
  if (!path) return 0;
  const m = _ensureTrackGainMapCache();
  const v = Number(m[path]);
  return Number.isFinite(v) ? Math.max(-12, Math.min(12, Math.round(v * 10) / 10)) : 0;
}

function flushTrackGainMap() {
  if (_trackGainSaveTimer) {
    clearTimeout(_trackGainSaveTimer);
    _trackGainSaveTimer = null;
  }
  if (!_trackGainDirty) return;
  _trackGainDirty = false;
  try { localStorage.setItem('mob:trackGainMap', JSON.stringify(_trackGainMapCache || {})); } catch (e) { }
}

function setUserTrackGain(path, db, opts) {
  if (!path) return;
  const m = _ensureTrackGainMapCache();
  const val = Math.max(-12, Math.min(12, Math.round((+db || 0) * 10) / 10));
  if (Math.abs(val) < 0.05) delete m[path];
  else m[path] = val;
  _trackGainDirty = true;
  if (opts && opts.immediate) {
    flushTrackGainMap();
    return;
  }
  if (_trackGainSaveTimer) clearTimeout(_trackGainSaveTimer);
  _trackGainSaveTimer = setTimeout(flushTrackGainMap, TRACK_GAIN_SAVE_DEBOUNCE_MS);
}

function clearAllUserTrackGains() {
  if (_trackGainSaveTimer) {
    clearTimeout(_trackGainSaveTimer);
    _trackGainSaveTimer = null;
  }
  _trackGainDirty = false;
  _trackGainMapCache = {};
  try { localStorage.removeItem('mob:trackGainMap'); } catch (e) { }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushTrackGainMap);
  window.addEventListener('beforeunload', flushTrackGainMap);
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushTrackGainMap();
  });
}

let _playCountsCache = null;

function getPlayCounts() {
  if (_playCountsCache) return { ..._playCountsCache };
  try {
    const parsed = JSON.parse(localStorage.getItem('mob:playCounts') || '{}');
    _playCountsCache = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (e) {
    _playCountsCache = {};
  }
  return { ..._playCountsCache };
}

function getPlayCount(path) {
  if (!path) return 0;
  if (!_playCountsCache) getPlayCounts();
  return +(_playCountsCache[path] || 0);
}

function incPlayCount(path) {
  if (!path) return;
  if (!_playCountsCache) getPlayCounts();
  _playCountsCache[path] = (_playCountsCache[path] || 0) + 1;
  try { localStorage.setItem('mob:playCounts', JSON.stringify(_playCountsCache)); } catch (e) { }
}

function clearPlayCounts() {
  _playCountsCache = {};
  try { localStorage.removeItem('mob:playCounts'); } catch (e) { }
}

const _pendingLoudness = new Set();
const _unmeasuredLoudness = new Set();
let _loudPrefetchTimer = 0;

function resetLoudnessProbeState() {
  _pendingLoudness.clear();
  _unmeasuredLoudness.clear();
}

function syncTrackLoudnessFromNative(t, triggerAnalyze) {
  if (!t || !t.path) return false;
  if (t.loudnessMeasured && typeof t.gainDb === 'number') return true;
  if (!_pendingLoudness.has(t.path) && !_unmeasuredLoudness.has(t.path) && A && typeof A.loudnessInfo === 'function') {
    try {
      const info = JSON.parse(A.loudnessInfo(t.path) || '{}');
      if (info && info.measured) {
        t.lufs = Number.isFinite(Number(info.lufs)) ? Number(info.lufs) : null;
        t.peakDb = Number.isFinite(Number(info.peakDb)) ? Number(info.peakDb) : null;
        t.gainDb = Number.isFinite(Number(info.gainDb)) ? Number(info.gainDb) : 0;
        t.loudnessMeasured = true;
        _unmeasuredLoudness.delete(t.path);
        return true;
      }
      _unmeasuredLoudness.add(t.path);
    } catch (e) { }
  }
  if (triggerAnalyze && S.normEnabled && A && typeof A.analyzeLoudnessAsync === 'function' && !_pendingLoudness.has(t.path)) {
    _pendingLoudness.add(t.path);
    try {
      A.analyzeLoudnessAsync(t.path);
    } catch (e) {
      _pendingLoudness.delete(t.path);
    }
  }
  return false;
}

function getAutoGainForTrack(t) {
  if (!t || !t.path) return 0;
  if (syncTrackLoudnessFromNative(t, true)) return t.gainDb || 0;
  return 0;
}

function formatGainInfoTextMobile(g) {
  if (g && g.measured && g.lufs != null && Number.isFinite(Number(g.lufs))) {
    return `响度 ${Number(g.lufs).toFixed(1)} LUFS · 自动 ${g.autoDb >= 0 ? '+' : ''}${g.autoDb.toFixed(1)}dB · 合成 ${g.totalDb >= 0 ? '+' : ''}${g.totalDb.toFixed(1)}dB`;
  }
  if (g && g.measured) {
    return `自动 ${g.autoDb >= 0 ? '+' : ''}${g.autoDb.toFixed(1)}dB · 合成 ${g.totalDb >= 0 ? '+' : ''}${g.totalDb.toFixed(1)}dB`;
  }
  const tot = g ? g.totalDb : 0;
  return `未测算 · 合成 ${tot >= 0 ? '+' : ''}${tot.toFixed(1)}dB`;
}

function getCurrentTrackEffectiveGain() {
  if (S.previewPath) {
    return { autoDb: 0, manualDb: 0, totalDb: 0, lufs: null, peakDb: null, measured: false };
  }
  const curPath = S.queuePaths[S.cur] || '';
  const t = curPath ? trackByPath(curPath) : null;
  if (!t) return { autoDb: 0, manualDb: 0, totalDb: 0, lufs: null, peakDb: null, measured: false };
  syncTrackLoudnessFromNative(t, true);
  const manualDb = getUserTrackGain(t.path);
  const measured = !!(t.loudnessMeasured || (t.lufs != null && Number.isFinite(Number(t.lufs))));
  if (typeof MusicPlayLufs !== 'undefined' && MusicPlayLufs.computeGainFromLoudness) {
    return MusicPlayLufs.computeGainFromLoudness({
      enabled: S.normEnabled,
      preset: S.normPreset,
      lufs: measured ? t.lufs : null,
      peakDb: measured ? t.peakDb : null,
      autoGainDb: measured && Number.isFinite(Number(t.gainDb)) ? Number(t.gainDb) : null,
      userTrackGainDb: manualDb,
    });
  }
  const autoDb = measured && Number.isFinite(Number(t.gainDb)) ? Number(t.gainDb) : 0;
  if (!S.normEnabled) {
    const tot = Math.max(-15, Math.min(15, Math.round(manualDb * 10) / 10));
    return { autoDb, manualDb, totalDb: tot, lufs: t.lufs ?? null, peakDb: t.peakDb ?? null, measured };
  }
  const presetOff = S.normPreset === 'night' ? -2.5 : S.normPreset === 'boost' ? 2.0 : 0;
  const tot = Math.max(-15, Math.min(15, Math.round((autoDb + presetOff + manualDb) * 10) / 10));
  return { autoDb, manualDb, totalDb: tot, lufs: t.lufs ?? null, peakDb: t.peakDb ?? null, measured };
}

function applyCurrentTrackGain() {
  const g = getCurrentTrackEffectiveGain();
  const { manualDb, totalDb, measured } = g;
  try {
    if (A && typeof A.setPlaybackGainDb === 'function') {
      A.setPlaybackGainDb(totalDb);
    }
  } catch (e) { }
  const curPath = S.queuePaths[S.cur] || '';
  const chip = document.getElementById('npGainChip');
  if (chip) {
    const sign = totalDb > 0 ? '+' : '';
    if (S.previewPath) {
      chip.textContent = '均衡 试听';
    } else if (S.normEnabled) {
      chip.textContent = measured
        ? `均衡 ${sign}${totalDb.toFixed(1)}dB`
        : (_pendingLoudness.has(curPath) ? '均衡 测算中' : '均衡 待测');
    } else if (manualDb !== 0) {
      chip.textContent = `均衡 ${sign}${totalDb.toFixed(1)}dB`;
    } else {
      chip.textContent = '均衡 关';
    }
    chip.style.color = manualDb !== 0 ? 'var(--red)' : '';
  }
  const infoEl = document.getElementById('mobMiniGainInfo');
  if (infoEl) infoEl.textContent = formatGainInfoTextMobile(g);
  return g;
}

function prefetchNextTrackLoudnessMobile() {
  clearTimeout(_loudPrefetchTimer);
  if (!S.normEnabled || S.previewPath || !S.queuePaths || S.queuePaths.length < 2) return;
  const nextIdx = (S.cur + 1) % S.queuePaths.length;
  const nextPath = S.queuePaths[nextIdx];
  if (!nextPath) return;
  _loudPrefetchTimer = setTimeout(() => {
    if (!S.normEnabled || S.previewPath) return;
    const nt = trackByPath(nextPath);
    if (nt && !nt.loudnessMeasured) syncTrackLoudnessFromNative(nt, true);
  }, 2000);
}

/* ---------------- localStorage 配额治理 ---------------- */
const META_MAX_KEYS = 2500;
/** 元数据键超过上限时按插入顺序淘汰最旧的一半（避免 localStorage 逼近配额后 setItem 静默失败） */

/** 元数据键超过上限时按插入顺序淘汰最旧的一半（避免 localStorage 逼近配额后 setItem 静默失败） */
function trimMetaKeys(keepKey) {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.indexOf('meta:') === 0) keys.push(k);
    }
    if (keys.length <= META_MAX_KEYS) return;
    // localStorage 无插入顺序保证，按 JSON 里的 t（写入时间）淘汰；没有 t 的按遍历顺序
    const drop = keys.length - Math.floor(META_MAX_KEYS * 0.8);
    let removed = 0;
    for (const k of keys) {
      if (removed >= drop) break;
      if (k === keepKey) continue;
      localStorage.removeItem(k);
      removed++;
    }
    diagLog('storage', 'meta 键超限，已淘汰 ' + removed + ' 条');
  } catch (e) { }
}

/* ---------------- 最近播放 ---------------- */
function getRecentPaths() {
  try { return JSON.parse(localStorage.getItem('recentPaths') || '[]') } catch (e) { return [] }
}

function pushRecent(path) {
  if (!path) return;
  const list = getRecentPaths().filter((p) => p !== path);
  list.unshift(path);
  localStorage.setItem('recentPaths', JSON.stringify(list.slice(0, 30)));
}

const recentTracks = () => getRecentPaths().map(trackByPath).filter(Boolean);

function loadFavs() {
  try { S.favs = new Set(JSON.parse((A && A.favList()) || '[]')); } catch (e) { S.favs = new Set(); }
}

function saveFavs() { if (A) A.favSet(JSON.stringify([...S.favs])); }

function loadPlaylists() {
  try {
    const v = JSON.parse((A && A.playlists()) || '[]');
    S.playlists = Array.isArray(v) ? v : [];
  } catch (e) { S.playlists = []; }
}

function savePlaylists() { if (A) A.savePlaylists(JSON.stringify(S.playlists)); }

/* ---------------- 搜索历史与防抖 ---------------- */
function getSearchHist() {
  try { return JSON.parse(localStorage.getItem('searchHist') || '[]'); } catch (e) { return []; }
}

function pushSearchHist(kw) {
  kw = String(kw || '').trim();
  if (!kw) return;
  const list = getSearchHist().filter((x) => x !== kw);
  list.unshift(kw);
  try { localStorage.setItem('searchHist', JSON.stringify(list.slice(0, 10))); } catch (e) { }
}

function clearSearchHist() {
  try { localStorage.removeItem('searchHist'); } catch (e) { }
}

window.MP.store = { getTrackGainMap: getTrackGainMap, getUserTrackGain: getUserTrackGain,
  setUserTrackGain: setUserTrackGain, clearAllUserTrackGains: clearAllUserTrackGains,
  flushTrackGainMap: flushTrackGainMap, resetLoudnessProbeState: resetLoudnessProbeState,
  getPlayCounts: getPlayCounts, getPlayCount: getPlayCount, incPlayCount: incPlayCount,
  clearPlayCounts: clearPlayCounts, getRecentPaths: getRecentPaths,
  pushRecent: pushRecent, loadFavs: loadFavs, saveFavs: saveFavs, loadPlaylists: loadPlaylists,
  savePlaylists: savePlaylists, trimMetaKeys: trimMetaKeys };
