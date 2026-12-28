/*
 * player/playback.js — 播放控制（播放/暂停/恢复）与播放状态持久化。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

/* ---------------- 播放状态持久化与恢复 ---------------- */
let _posSaveTimer = 0;

let _lastSavedPosKey = '';
let _mobileSessionStore = null;
let _mobileSessionSaveTimer = null;
let _mobilePendingSessionSave = null;

function getMobileSessionStore() {
  if (_mobileSessionStore) return _mobileSessionStore;
  const mod = typeof globalThis !== 'undefined' ? globalThis.MusicPlaySession : null;
  if (mod && typeof mod.createSessionStore === 'function') {
    _mobileSessionStore = mod.createSessionStore({ prefix: 'player' });
    return _mobileSessionStore;
  }
  return null;
}

function clearMobileSessionFallback() {
  try { localStorage.removeItem('player:session'); } catch (e) { }
  try { localStorage.removeItem('player:queue'); } catch (e) { }
  try { localStorage.removeItem('player:origQueue'); } catch (e) { }
  try { localStorage.removeItem('player:pos'); } catch (e) { }
}

function scheduleSavePlayerSession(posOnly) {
  if (_mobilePendingSessionSave === null) {
    _mobilePendingSessionSave = !!posOnly;
  } else {
    _mobilePendingSessionSave = _mobilePendingSessionSave && !!posOnly;
  }
  if (_mobileSessionSaveTimer) clearTimeout(_mobileSessionSaveTimer);
  _mobileSessionSaveTimer = setTimeout(function () {
    flushPlayerSession();
  }, 300);
}

function flushPlayerSession() {
  if (_mobileSessionSaveTimer) {
    clearTimeout(_mobileSessionSaveTimer);
    _mobileSessionSaveTimer = null;
  }
  if (_mobilePendingSessionSave === null) return;
  const posOnly = _mobilePendingSessionSave;
  _mobilePendingSessionSave = null;
  savePlayerSession(posOnly);
}

function savePlayerSession(posOnly) {
  try {
    if (_mobileSessionSaveTimer) {
      clearTimeout(_mobileSessionSaveTimer);
      _mobileSessionSaveTimer = null;
    }
    _mobilePendingSessionSave = null;
    const store = getMobileSessionStore();
    if (!S.queuePaths.length || S.cur < 0) {
      if (!posOnly) {
        _lastSavedPosKey = '';
        if (store) store.clear();
        else clearMobileSessionFallback();
      }
      return;
    }
    const p = S.queuePaths[S.cur] || '';
    if (!p) {
      if (!posOnly) {
        _lastSavedPosKey = '';
        if (store) store.clear();
        else clearMobileSessionFallback();
      }
      return;
    }
    const secInt = Math.floor(S.pos || 0);
    const key = p + '|' + secInt;
    if (posOnly && key === _lastSavedPosKey) return;
    _lastSavedPosKey = key;
    const origQ = (Array.isArray(S.originalQueuePaths) && S.originalQueuePaths.length)
      ? S.originalQueuePaths
      : S.queuePaths;
    if (store) {
      store.save({
        queuePaths: S.queuePaths,
        originalQueue: origQ,
        queueGen: S.queueGen,
        cur: S.cur,
        path: p,
        mode: S.mode,
        pos: secInt,
        posOnly: !!posOnly,
      });
      return;
    }
    if (!posOnly) {
      const saveOrig = S.mode === 'shuffle';
      localStorage.setItem('player:session', JSON.stringify({
        q: S.queuePaths,
        origQ: saveOrig ? origQ : undefined,
        cur: S.cur,
        path: p,
        mode: S.mode,
      }));
      if (!saveOrig) {
        try { localStorage.removeItem('player:origQueue'); } catch (e) { }
      }
    }
    localStorage.setItem('player:pos', JSON.stringify({
      path: p,
      pos: secInt,
    }));
  } catch (e) { }
}

function restorePlayerSession() {
  if (S._sessionRestored || !S.tracks.length || S.queuePaths.length) return;
  S._sessionRestored = true;
  try {
    const store = getMobileSessionStore();
    let raw = store ? store.load() : null;
    if (!raw && !store) {
      const legacy = JSON.parse(localStorage.getItem('player:session') || 'null');
      if (legacy && Array.isArray(legacy.q) && legacy.q.length) {
        const posObj = JSON.parse(localStorage.getItem('player:pos') || 'null');
        raw = {
          version: 1,
          queue: legacy.q,
          originalQueue: Array.isArray(legacy.origQ) ? legacy.origQ : [],
          cur: Number.isInteger(legacy.cur) ? legacy.cur : 0,
          path: legacy.path || '',
          mode: legacy.mode || '',
          posObj,
        };
      }
    }
    if (!raw || !raw.queue.length) return;
    const origCur = Number.isInteger(raw.cur) ? raw.cur : -1;
    const valid = [];
    let removedBeforeCur = 0;
    for (let i = 0; i < raw.queue.length; i++) {
      const p = raw.queue[i];
      if (trackByPath(p)) {
        valid.push(p);
      } else if (origCur >= 0 && i < origCur) {
        removedBeforeCur++;
      }
    }
    if (!valid.length) return;
    const adjustedCur = (origCur >= 0 && origCur < raw.queue.length)
      ? Math.min(Math.max(0, origCur - removedBeforeCur), valid.length - 1)
      : -1;
    let idx = -1;
    if (adjustedCur >= 0 && (!raw.path || valid[adjustedCur] === raw.path)) {
      idx = adjustedCur;
    } else if (raw.path) {
      idx = valid.indexOf(raw.path);
    }
    if (idx < 0) idx = adjustedCur >= 0 ? adjustedCur : 0;
    const t = trackByPath(valid[idx]);
    if (!t) return;
    const restoredMode = raw.mode || S.mode;
    const rawOrig = Array.isArray(raw.originalQueue)
      ? raw.originalQueue
      : (Array.isArray(raw.origQ) ? raw.origQ : []);
    const validOrig = restoredMode === 'shuffle' ? rawOrig.filter((p) => !!trackByPath(p)) : [];
    const validSet = validOrig.length ? new Set(valid) : null;
    const origCompatible = validOrig.length > 0 && validOrig.length === valid.length && validOrig.every((p) => validSet.has(p));
    replaceQueueState(valid, idx);
    S.originalQueuePaths = origCompatible ? validOrig : valid.slice();
    if (store && raw.version === 2 && valid.length === raw.queue.length) {
      store.primeSavedQueue(valid, S.queueGen);
      if (typeof store.primeSavedOrigQueue === 'function') {
        store.primeSavedOrigQueue(rawOrig.length ? rawOrig : null);
      }
    }
    if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
    if (rawOrig.length && !origCompatible) {
      savePlayerSession(false);
    }
    const posObj = raw.posObj;
    const savedSec = (posObj && posObj.path === t.path && posObj.pos > 0) ? posObj.pos : 0;
    S.pos = savedSec;
    S.dur = t.duration || 0;
    S._restoredNeedsPlay = !(A && A.isPlaying && A.isPlaying());
    showMini(t);
    loadLyrics(t);
    const pct = S.dur ? Math.min(100, (savedSec / S.dur) * 100) : 0;
    $('#miniBar').style.width = pct + '%';
    $('#npCur').textContent = fmt(savedSec);
    const r = $('#npRange');
    if (r) {
      r.value = Math.round(pct * 10);
      r.style.setProperty('--seek-pct', pct.toFixed(1) + '%');
    }
    if (savedSec > 0) syncLyric(savedSec);
    paintPlayIcon();
    paintShuffle();
  } catch (e) { }
}

/* ---------------- 播放（O(1) 局部高亮更新，不重建大列表 DOM） ---------------- */
function updatePlayingRowInPlace() {
  const curPath = S.queuePaths[S.cur] || '';
  document.querySelectorAll('.row.playing').forEach((row) => {
    if (row.dataset.path !== curPath) {
      row.classList.remove('playing');
      const slot = row.querySelector('.row-eq-slot');
      if (slot) slot.innerHTML = '';
      else row.querySelector('.eq-bars')?.remove();
    }
  });
  if (!curPath) return;
  const curTrack = trackByPath(curPath);
  if (!curTrack || curTrack._idx == null) return;
  document.querySelectorAll(`.row[data-song="${curTrack._idx}"]`).forEach((row) => {
    row.classList.add('playing');
    const eqHtml = `<span class="eq-bars${S.playing ? '' : ' paused'}"><i></i><i></i><i></i></span>`;
    const slot = row.querySelector('.row-eq-slot');
    if (slot) slot.innerHTML = eqHtml;
  });
}

function paintNpFav() {
  if (S.previewPath) {
    const b0 = document.getElementById('npFav');
    const i0 = document.getElementById('npFavIcon');
    if (b0) b0.classList.remove('on');
    if (i0) {
      i0.setAttribute('fill', 'none');
      const u0 = i0.querySelector('use');
      if (u0) u0.setAttribute('href', '#ico-heart');
    }
    try { if (A && typeof A.setNotificationLike === 'function') A.setNotificationLike(false); } catch (e) { }
    return;
  }
  const curPath = S.queuePaths[S.cur] || '';
  const on = !!(curPath && S.favs.has(curPath));
  const btn = document.getElementById('npFav');
  const ic = document.getElementById('npFavIcon');
  if (btn) btn.classList.toggle('on', on);
  if (ic) {
    ic.setAttribute('fill', on ? 'currentColor' : 'none');
    const u = ic.querySelector('use');
    if (u) u.setAttribute('href', on ? '#ico-heart-fill' : '#ico-heart');
  }
  try { if (A && typeof A.setNotificationLike === 'function') A.setNotificationLike(on); } catch (e) { }
}

function showMini(t) {
  if (S.previewPath && t && t.path !== S.previewPath) S.previewPath = null;
  const m = $('#mini');
  m.classList.remove('hidden');
  const titleTxt = t.title || '未知标题';
  const artistTxt = t.artist || '未知艺人';
  if (typeof setMarqueeText === 'function') {
    setMarqueeText($('#miniTitle'), titleTxt);
    setMarqueeText($('#miniArtist'), artistTxt);
  } else {
    $('#miniTitle').textContent = titleTxt;
    $('#miniArtist').textContent = artistTxt;
  }
  const miniCov = $('#miniCover');
  const npCov = $('#npCover');
  if (miniCov) miniCov.style.backgroundImage = '';
  if (npCov) npCov.style.backgroundImage = '';
  document.documentElement.style.setProperty('--cover-url', 'none');
  coverFor(t, miniCov);
  coverFor(t, npCov);
  const url = S.covers.get(t.path) || t.cover || '';
  if (url) {
    const safe = typeof safeCssUrl === 'function' ? safeCssUrl(url) : '';
    if (safe) document.documentElement.style.setProperty('--cover-url', `url("${safe}")`);
  }
  extractAmbientColor(url, t.path);
  if (typeof setMarqueeText === 'function') {
    setMarqueeText($('#npTitle'), titleTxt);
    setMarqueeText($('#npArtist'), artistTxt);
  } else {
    $('#npTitle').textContent = titleTxt;
    $('#npArtist').textContent = artistTxt;
  }
  const ht = document.getElementById('npHeadTitle');
  const hs = document.getElementById('npHeadSub');
  if (ht) ht.textContent = titleTxt;
  if (hs) hs.textContent = artistTxt;
  S.dur = t.duration || 0;
  $('#npDur').textContent = fmt(S.dur);
  paintNpFav();
  paintShuffle();
  applyCurrentTrackGain();
}

function enterPreviewMode(title, artist, coverUrl, durSec) {
  const path = 'preview:' + Date.now();
  S.previewPath = path;
  S._restoredNeedsPlay = false;
  setCoverCache(path, coverUrl || '');
  showMini({
    path,
    title: title || '试听',
    artist: artist || '在线试听',
    cover: coverUrl || '',
    duration: durSec || 0,
  });
  S.playing = true;
  paintPlayIcon();
  const box = document.getElementById('npLyrics') || document.getElementById('lyricsBox');
  if (box) box.innerHTML = '<div class="np-empty">试听片段，暂无歌词</div>';
}

function exitPreviewMode() { S.previewPath = null; }

function startOnlinePreview(opts) {
  const o = opts || {};
  const url = typeof o.url === 'string' ? o.url.trim() : '';
  if (!url) return false;
  enterPreviewMode(o.title || '试听', o.artist || '在线试听', o.cover || '', o.duration || 0);
  try {
    if (A && typeof A.previewEx === 'function') {
      A.previewEx(url, o.title || '试听', o.artist || '在线试听', o.cover || '');
    } else if (A && typeof A.preview === 'function') {
      A.preview(url, o.title || '试听', o.cover || '');
    } else {
      exitPreviewMode();
      S.playing = false;
      paintPlayIcon();
      return false;
    }
    return true;
  } catch (e) {
    exitPreviewMode();
    S.playing = false;
    paintPlayIcon();
    return false;
  }
}

let _lastPaintedPlaying = null;

function paintPlayIcon() {
  const playing = !!S.playing;
  if (_lastPaintedPlaying === playing) return;
  _lastPaintedPlaying = playing;
  document.getElementById('np')?.classList.toggle('playing', playing);
  document.querySelector('.np-stage')?.classList.toggle('playing', playing);
  const play = '<path d="M7.6 5.15c-.88-.52-1.98.11-1.98 1.13v11.44c0 1.02 1.1 1.65 1.98 1.13l9.78-5.72c.86-.5.86-1.76 0-2.26L7.6 5.15Z"/>';
  const pause = '<rect x="6" y="4.75" width="4.5" height="14.5" rx="1.6"/><rect x="13.5" y="4.75" width="4.5" height="14.5" rx="1.6"/>';
  $('#miniIcon').innerHTML = playing ? pause : play;
  $('#npIcon').innerHTML = playing ? pause : play;
  document.querySelectorAll('.eq-bars').forEach((el) => el.classList.toggle('paused', !playing));
}

function togglePlayPause() {
  if (S._restoredNeedsPlay && !S.playing && !S.previewPath && S.queuePaths.length) {
    const t = trackByPath(S.queuePaths[S.cur]);
    if (t && A) {
      const savedSec = S.pos || 0;
      S._restoredNeedsPlay = false;
      S.playing = true;
      applyCurrentTrackGain();
      A.playEx(t.path, t.title || '', t.artist || '', t.cover || '');
      prefetchNextTrackLoudnessMobile();
      if (savedSec > 1) {
        setTimeout(() => { try { A.seek(Math.round(savedSec * 1000)); } catch (e) { } }, 220);
      }
      paintPlayIcon();
      return;
    }
  }
  if (!A) return;
  if (S.playing) {
    A.pause();
    diag('pause 发出');
    S.playing = false;
    paintPlayIcon();
    return;
  }
  S._restoredNeedsPlay = false;
  A.resume();
  S.playing = true;
  paintPlayIcon();
  diag('resume 发出');
  checkAfterResume(0);
}

function checkAfterResume(attempt) {
  setTimeout(() => {
    if (!S.playing) return;
    let ok = true;
    try { ok = !!(A && A.isPlaying && A.isPlaying()); } catch (e) { }
    diag('resume 复核#' + attempt + ' ok=' + ok + ' playing(JS)=' + S.playing);
    if (ok) return;
    if (attempt === 0 && A && typeof A.recover === 'function') {
      diag('resume 复核失败 → 请求原生重开');
      try { A.recover(); } catch (e) { }
      checkAfterResume(1);
      return;
    }
    if (S.playing) {
      S.playing = false;
      paintPlayIcon();
      toast('恢复播放失败，请重新点「试听」');
      diag('resume 最终失败，界面回滚为暂停');
    }
  }, 1800);
}

try {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', function () { flushPlayerSession(); });
    window.addEventListener('beforeunload', function () { flushPlayerSession(); });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) flushPlayerSession();
    });
  }
} catch (e) { }