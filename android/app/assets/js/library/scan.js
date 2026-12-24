/*
 * library/scan.js — 曲库扫描/刷新与路径索引。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

const _trackByPathMap = new Map();
let _lastResumeAudioTotal = -1;
let _scanReqSeq = 0;
let _libGeneration = 0;
let _appliedLibGeneration = 0;
const _listAudioPending = new Map();
const _storageInfoPending = new Map();

window.__onListAudioResp = function (reqId, ok, rawOrErr) {
  const key = String(reqId);
  const rec = _listAudioPending.get(key);
  if (!rec) return;
  _listAudioPending.delete(key);
  clearTimeout(rec.timer);
  if (ok) rec.resolve(rawOrErr);
  else rec.reject(new Error(String(rawOrErr || '读取本地音频列表失败')));
};

window.__onStorageInfoResp = function (reqId, ok, rawOrErr) {
  const key = String(reqId);
  const rec = _storageInfoPending.get(key);
  if (!rec) return;
  _storageInfoPending.delete(key);
  clearTimeout(rec.timer);
  if (ok) rec.resolve(rawOrErr);
  else rec.reject(new Error(String(rawOrErr || '读取存储信息失败')));
};

function requestListAudioAsync() {
  if (!A) return Promise.resolve('[]');
  if (typeof A.listAudioAsync === 'function') {
    return new Promise((resolve, reject) => {
      const reqId = 'la' + (++_scanReqSeq) + '_' + Date.now();
      const timer = setTimeout(() => {
        if (_listAudioPending.delete(reqId)) reject(new Error('读取本地音频列表超时'));
      }, 30000);
      _listAudioPending.set(reqId, { resolve, reject, timer });
      try {
        A.listAudioAsync(reqId);
      } catch (e) {
        if (_listAudioPending.delete(reqId)) {
          clearTimeout(timer);
          if (typeof A.listAudio === 'function') {
            try { resolve(A.listAudio()); return; } catch (e2) { reject(e2); return; }
          }
          reject(e);
        }
      }
    });
  }
  if (typeof A.listAudio === 'function') {
    try {
      return Promise.resolve(A.listAudio());
    } catch (e) {
      return Promise.reject(e);
    }
  }
  return Promise.resolve('[]');
}

function getStorageInfoAsync() {
  if (!A) return Promise.resolve({});
  if (typeof A.storageInfoAsync === 'function') {
    return new Promise((resolve, reject) => {
      const reqId = 'si' + (++_scanReqSeq) + '_' + Date.now();
      const timer = setTimeout(() => {
        if (_storageInfoPending.delete(reqId)) reject(new Error('读取存储信息超时'));
      }, 15000);
      _storageInfoPending.set(reqId, { resolve, reject, timer });
      try {
        A.storageInfoAsync(reqId);
      } catch (e) {
        if (_storageInfoPending.delete(reqId)) {
          clearTimeout(timer);
          if (typeof A.storageInfo === 'function') {
            try { resolve(A.storageInfo()); return; } catch (e2) { reject(e2); return; }
          }
          reject(e);
        }
      }
    }).then((raw) => JSON.parse(raw || '{}'));
  }
  if (typeof A.storageInfo === 'function') {
    try {
      return Promise.resolve(JSON.parse(A.storageInfo() || '{}'));
    } catch (e) {
      return Promise.reject(e);
    }
  }
  return Promise.resolve({});
}

/* ---------------- 数据 ---------------- */
/** 构建 basename -> metaKey 单次索引，彻底消除 O(N×M) localStorage 全扫 */
function buildMetaBaseIndex() {
  const map = new Map();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || k.indexOf('meta:') !== 0) continue;
      const base = k.slice(5).split('/').pop();
      if (base && !map.has(base)) map.set(base, k);
    }
  } catch (e) { }
  return map;
}

function applyLibraryPayload(raw) {
  const arr = JSON.parse(raw || '[]');
  S.tracks = arr.filter((t) => t && t.path);
  _trackByPathMap.clear();
  const baseIndex = buildMetaBaseIndex();
  // 立刻套用本地缓存的原歌曲元数据（作者/专辑/封面/歌词）并建立 O(1) 索引与预计算检索串
  for (let i = 0; i < S.tracks.length; i++) {
    const t = S.tracks[i];
    t._idx = i;
    _trackByPathMap.set(t.path, t);
    const nativeHasArtist = !!(t.artist && String(t.artist).trim());
    const nativeHasMeta = !!t.hasMeta;
    try {
      let m = null;
      const exactKey = 'meta:' + t.path;
      const cached = localStorage.getItem(exactKey);
      if (cached) { try { m = JSON.parse(cached); } catch (e) { } }
      if (!m) {
        const base = String(t.path).split('/').pop();
        const hitKey = base ? baseIndex.get(base) : '';
        if (hitKey) {
          try {
            m = JSON.parse(localStorage.getItem(hitKey) || 'null');
            if (m && hitKey !== exactKey) localStorage.setItem(exactKey, JSON.stringify(m));
          } catch (e) { }
        }
      }
      if (m) {
        const isAuthLocal = m.source === 'import' || m.source === 'id3';
        // 优先级护栏：真实内嵌 ID3 或磁盘侧车 .meta.json 优先于历史/自动补齐猜测，防止误配元数据覆盖正确标签
        const allowOverwriteCore = isAuthLocal || (!nativeHasMeta && !nativeHasArtist);
        if (allowOverwriteCore) {
          if (m.title) t.title = m.title;
          if (m.artist) t.artist = m.artist;
          if (m.album) t.album = m.album;
          if (m.cover) t.cover = m.cover;
        } else {
          if (!t.title && m.title) t.title = m.title;
          if (!t.artist && m.artist) t.artist = m.artist;
          if (!t.album && m.album) t.album = m.album;
          if (!t.cover && m.cover && isAuthLocal) t.cover = m.cover;
        }
        if (m.hasLrc) t.hasLrc = true;
        if (!(t.metaDuration > 0) && +(m.duration || 0) > 0 && (isAuthLocal || !nativeHasMeta)) {
          t.metaDuration = Math.round(+(m.duration));
        }
        if (!t.songId && m.songId) t.songId = m.songId;
        if (!t.alias || !t.alias.length) {
          if (m.alias && allowOverwriteCore) t.alias = String(m.alias).split('|').filter(Boolean);
        } else if (typeof t.alias === 'string') {
          t.alias = t.alias.split('|').filter(Boolean);
        }
        t._metaSource = nativeHasMeta ? (t.metaSource || 'import') : (m.source || (nativeHasArtist ? 'id3' : 'legacy'));
        if (m.v >= 2) t._enriched = true;
      } else {
        if (typeof t.alias === 'string') t.alias = t.alias.split('|').filter(Boolean);
        t._metaSource = nativeHasMeta ? (t.metaSource || 'import') : (nativeHasArtist ? 'id3' : '');
      }
    } catch (e) { }
    t._metaLoaded = true;
    t._searchHay = '';
    if (typeof trackHay === 'function') trackHay(t);
  }
  S._libDirty = false;
  _lastResumeAudioTotal = S.tracks.length;
  if (typeof reconcileQueueWithLibrary === 'function') reconcileQueueWithLibrary();
  return S.tracks.length;
}

function loadLibrary() {
  if (!A) return;
  const gen = ++_libGeneration;
  try {
    const raw = A.listAudio();
    applyLibraryPayload(raw);
    if (gen > _appliedLibGeneration) _appliedLibGeneration = gen;
  } catch (e) {
    S.tracks = [];
    _trackByPathMap.clear();
    diagLog('library', 'loadLibrary 失败: ' + (e && (e.stack || e.message) || e));
  }
  return S.tracks.length;
}

function loadLibraryAsync() {
  if (!A) return Promise.resolve(0);
  const gen = ++_libGeneration;
  return requestListAudioAsync().then((raw) => {
    if (gen < _libGeneration || gen < _appliedLibGeneration) {
      return S.tracks.length;
    }
    try {
      applyLibraryPayload(raw);
      if (gen > _appliedLibGeneration) _appliedLibGeneration = gen;
    } catch (e) {
      S.tracks = [];
      _trackByPathMap.clear();
      diagLog('library', 'loadLibraryAsync 解析失败: ' + (e && (e.stack || e.message) || e));
    }
    return S.tracks.length;
  }, (e) => {
    if (gen < _libGeneration || gen < _appliedLibGeneration) {
      return S.tracks.length;
    }
    diagLog('library', 'loadLibraryAsync 失败: ' + (e && (e.stack || e.message) || e));
    throw e;
  });
}

/** 回前台时快速判定曲库是否发生变化，未变则跳过全量扫描避免 UI 卡顿 */
let _resumeCheckSeq = 0;

function maybeRefreshLibraryOnResume() {
  grabBridge();
  if (!S.tracks.length || S._libDirty) {
    refreshLibrary([0, 700, 1800]);
    return;
  }
  if (A && (typeof A.storageInfoAsync === 'function' || typeof A.storageInfo === 'function')) {
    const myCheck = ++_resumeCheckSeq;
    getStorageInfoAsync().then((si) => {
      if (myCheck !== _resumeCheckSeq) return;
      if (!S.tracks.length || S._libDirty) {
        refreshLibrary([0, 700, 1800]);
        return;
      }
      const curTotal = (si && typeof si.publicAudio === 'number' ? si.publicAudio : 0)
        + (si && typeof si.privateAudio === 'number' ? si.privateAudio : 0);
      if (curTotal === _lastResumeAudioTotal && curTotal === S.tracks.length) {
        return;
      }
      refreshLibrary([0, 700, 1800]);
    }).catch(() => {
      if (myCheck !== _resumeCheckSeq) return;
      refreshLibrary([0, 700, 1800]);
    });
    return;
  }
  refreshLibrary([0, 700, 1800]);
}

/** 重新读库并重绘；空了就隔一会儿再试（权限刚批 / 媒体库还没扫完很常见） */
let libTimer = null;
let _refreshSeq = 0;

function refreshLibrary(delays) {
  const seq = Array.isArray(delays) && delays.length ? delays : [0, 800, 2000, 4000];
  clearTimeout(libTimer);
  const myRefresh = ++_refreshSeq;
  let i = 0;
  const step = () => {
    if (myRefresh !== _refreshSeq) return;
    grabBridge();
    loadLibraryAsync().catch(() => S.tracks.length).then(() => {
      if (myRefresh !== _refreshSeq) return;
      restorePlayerSession();
      render();
      checkMediaStoreHint();
      diagLog('library', 'tracks=' + S.tracks.length + ' root=' + (function () { try { return (A && A.rootDir) ? A.rootDir() : ''; } catch (e) { return ''; } })());
      if (S.tracks.length || i >= seq.length - 1) {
        if (!S.tracks.length) { try { if (A && A.rescan) A.rescan(); } catch (e) { } }
        return;
      }
      i++;
      libTimer = setTimeout(step, seq[i] - seq[i - 1]);
    });
  };
  step();
}

/** 系统媒体库不可用（缺「音乐和音频」权限）时提示一次，避免整库显示「未知艺人」 */
let _msHinted = false;

function checkMediaStoreHint() {
  if (_msHinted || !S.tracks.length) return;
  let ok = true;
  try { ok = A && typeof A.mediaStoreOk === 'function' ? !!A.mediaStoreOk() : true; } catch (e) { ok = true; }
  if (ok) return;
  _msHinted = true;
  const noArtist = S.tracks.filter((t) => !t.artist).length;
  if (noArtist === 0) return;
  setTimeout(() => {
    toast(`系统媒体库不可用，已改用文件内嵌标签读取歌手（${noArtist} 首无歌手）`);
  }, 1200);
}

/** 清理非权威（非分享链接导入）的 localStorage 元数据缓存，便于冲掉历史误配猜测 */
function clearNonAuthoritativeMetaCache() {
  let cleared = 0;
  try {
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || k.indexOf('meta:') !== 0) continue;
      try {
        const m = JSON.parse(localStorage.getItem(k) || 'null');
        if (!m || m.source !== 'import') toRemove.push(k);
      } catch (e) {
        toRemove.push(k);
      }
    }
    for (let i = 0; i < toRemove.length; i++) {
      localStorage.removeItem(toRemove[i]);
      cleared++;
    }
  } catch (e) { }
  return cleared;
}

/** 强制重建歌手/专辑标签与封面：清 ID3 缓存 + 清非权威猜测 meta:* + 清封面内存缓存 + 重新扫描 */
function rebuildTagsAndCovers() {
  try { if (A && A.clearTagCache) A.clearTagCache(); } catch (e) { }
  const cleared = clearNonAuthoritativeMetaCache();
  S.covers.clear();
  _coverMiss.clear();
  if (typeof resetCoverRequests === 'function') resetCoverRequests();
  S._libDirty = true;
  try { if (A && A.rescan) A.rescan(); } catch (e) { }
  startTask('enrich', '正在重建歌手与封面', `已清空标签缓存${cleared ? `与 ${cleared} 条自动猜测缓存` : ''}，重新扫描曲库…`, 1, false);
  setTimeout(() => {
    refreshLibrary([0, 1200, 2600]);
    setTimeout(() => finishTask('歌手与封面已重建', '已按文件内嵌标签与侧车元数据重新读取曲库信息', 4000), 2800);
  }, 400);
}

const trackByPath = (p) => _trackByPathMap.get(p) || S.tracks.find((t) => t.path === p);

const favTracks = () => [...S.favs].map(trackByPath).filter(Boolean);
