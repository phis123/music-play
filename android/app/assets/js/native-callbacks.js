/*
 * native-callbacks.js — 原生 WebView 回调入口（window.onTick/onPlaying/onEnded/…）。函数名与签名保持不变。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

/* ---------------- 原生回调 ---------------- */
function syncOverlayStateFromNative() {
  try {
    S.overlayShown = !!(A && typeof A.overlayShown === 'function' && A.overlayShown());
    S.overlayLocked = S.overlayShown && !!(A && ((typeof A.isOverlayLocked === 'function' && A.isOverlayLocked()) || (typeof A.overlayLocked === 'function' && A.overlayLocked())));
  } catch (e) { }
}

window.onTick = function (sec) {
  S.pos = sec;
  const pct = S.dur ? Math.min(100, (sec / S.dur) * 100) : 0;
  $('#miniBar').style.width = pct + '%';
  const npEl = document.getElementById('np');
  const npOpen = npEl && !npEl.classList.contains('hidden');
  if (npOpen) {
    const r = $('#npRange');
    if (!r || !r.dataset.drag) {
      $('#npCur').textContent = fmt(sec);
      if (r) {
        r.value = Math.round(pct * 10);
        r.style.setProperty('--seek-pct', pct.toFixed(1) + '%');
      }
    }
    syncLyric(sec);
  } else if (S.lyrics.length && S.overlayShown) {
    // 播放页收起但开启了桌面悬浮词时，用二分/游标定位，不触碰 #npLyrics DOM
    const t = sec - S.offset / 1000;
    const idx = typeof findLyricIndex === 'function' ? findLyricIndex(S.lyrics, t, S.lyricIdx) : -1;
    if (idx !== S.lyricIdx) {
      S.lyricIdx = idx;
      pushOverlay();
    }
  }
  if (Date.now() - _posSaveTimer > 4000) {
    _posSaveTimer = Date.now();
    savePlayerSession(true);
  }
};

window.onPlaying = function (dur) {
  if (S._errSkipTimer) { clearTimeout(S._errSkipTimer); S._errSkipTimer = null; }
  S._consecutiveErrors = 0;
  const wasPlaying = !!S.playing;
  S.playing = true;
  if (dur > 0 && dur !== S.dur) {
    S.dur = dur;
    $('#npDur').textContent = fmt(S.dur);
  }
  if (!wasPlaying) {
    paintPlayIcon();
  }
};

window.onPaused = function () {
  S.playing = false;
  paintPlayIcon();
};

window.onEnded = function () {
  // 试听不建队列：播完直接收尾，别把用户切到队列里的本地歌，也别卡在「播放中」
  if (S.previewPath) {
    exitPreviewMode();
    S.playing = false;
    paintPlayIcon();
    diagLog('preview', '试听播完，已退出试听态');
    return;
  }
  queueNext(1, true);
};

window.onPlayerError = function (what, extra) {
  diag('onPlayerError what=' + what + ' extra=' + extra);
  if (S.previewPath) {
    exitPreviewMode();
    S.playing = false;
    paintPlayIcon();
    toast('试听失败（' + (what === -2 ? '播放服务未就绪' : what) + '），请重新点试听');
    return;
  }
  if (S._errSkipTimer) { clearTimeout(S._errSkipTimer); S._errSkipTimer = null; }
  const qLen = S.queuePaths ? S.queuePaths.length : 0;
  const maxSkips = Math.min(5, qLen - 1);
  const nextErrCount = (S._consecutiveErrors || 0) + 1;
  if (what !== -2 && qLen > 1 && nextErrCount <= maxSkips) {
    S._consecutiveErrors = nextErrCount;
    S._errSkipTimer = setTimeout(function () {
      S._errSkipTimer = null;
      if (S.previewPath || !S.queuePaths || S.queuePaths.length <= 1) return;
      S._errorSkipping = true;
      try {
        queueNext(1, false);
      } finally {
        S._errorSkipping = false;
      }
    }, 150);
    return;
  }
  S._consecutiveErrors = 0;
  S.playing = false;
  paintPlayIcon();
  toast(what === -2 ? '播放服务未就绪' : (qLen > 1 ? '连续多首曲目无法播放，已停止' : '播放失败'));
};

window.onDownload = function (pct, name, got, total) {
  const label = pct >= 0 ? pct + '%' : (got > 0 ? mbStr(got, total) : '下载中');
  const slot = typeof _activeDownload !== 'undefined' ? _activeDownload : null;
  const isBatch = slot ? !!slot.isBatch : !!(imp.busy && window.__impCurrent);
  if (isBatch) {
    const it = (slot && slot.item) || window.__impCurrent;
    if (it) {
      it.prog = label;
      imp.curPct = pct;
      if (it._lastProgLabel !== label) {
        it._lastProgLabel = label;
        const rowIdx = it._idx != null ? it._idx : imp.items.indexOf(it);
        const el = document.getElementById('impprog-' + rowIdx);
        if (el) el.textContent = label;
      }
      if (typeof scheduleUpdImpBar === 'function') scheduleUpdImpBar();
      else updImpBar();
      stepTask(imp.doneCount, `正在下载 (${imp.doneCount + 1}/${imp.totalCount})：${it.song.name} · ${label}`);
    }
    return;
  }
  if (S.sheet && S.sheet.kind === 'source' && S.srcSwitch.busyId) {
    const p = pct >= 0 ? pct : 50;
    S.srcSwitch.dlPct = p;
    S.srcSwitch.dlText = `正在下载声源：${label}${got > 0 ? ' (' + mbStr(got, total) + ')' : ''}`;
    const bEl = document.getElementById('srcDlBar');
    const tEl = document.getElementById('srcDlText');
    if (bEl) bEl.style.width = p + '%';
    if (tEl) tEl.textContent = S.srcSwitch.dlText;
  }
  const k = S.voices.activeKey;
  if (!k) return;
  S.voices.busy[k] = label;
  const sel = S.voices.activeIdx == null ? '[data-dl]' : '[data-dl="' + S.voices.activeIdx + '"]';
  const btn = document.querySelector(sel);
  if (btn) btn.textContent = label;
};

window.onMediaNext = function () { queueNext(1); };

window.onMediaPrev = function () { queueNext(-1); };

window.onMediaToggleLike = function () {
  if (S.previewPath) {
    try { if (A && typeof A.setNotificationLike === 'function') A.setNotificationLike(false); } catch (e) { }
    return;
  }
  const curPath = S.queuePaths[S.cur] || '';
  if (!curPath) return;
  const nowOn = !S.favs.has(curPath);
  if (nowOn) S.favs.add(curPath); else S.favs.delete(curPath);
  saveFavs();
  paintNpFav();
  const t = typeof trackByPath === 'function' ? trackByPath(curPath) : null;
  if (t && t._idx != null) {
    document.querySelectorAll(`[data-fav="${t._idx}"]`).forEach((btn) => {
      btn.classList.toggle('on', nowOn);
      const useEl = btn.querySelector('use');
      if (useEl) useEl.setAttribute('href', nowOn ? '#ico-heart-fill' : '#ico-heart');
    });
  }
  if (S.page && S.page.name === 'liked') {
    try { render(); } catch (e) { }
  }
};

window.onMediaToggleLyrics = function (enabled, locked) {
  S.overlayShown = !!enabled;
  S.overlayLocked = !!(enabled && locked);
  if (enabled) {
    try { if (typeof pushOverlayStyle === 'function') pushOverlayStyle(); } catch (e) { }
    try { if (typeof pushOverlay === 'function') pushOverlay(); } catch (e) { }
  }
  if (S.page && S.page.name === 'settings') {
    try { render(); } catch (e) { }
  }
  if (S.sheet && S.sheet.kind === 'npset') {
    try { if (typeof refreshOpenSheet === 'function') refreshOpenSheet(); } catch (e) { }
  }
};

let _loudnessMeterTimer = null;
let _loudnessMeterLastPaintAt = 0;
let _loudnessMeterPendingCount = null;
const LOUDNESS_METER_THROTTLE_MS = 100;

function _paintLoudnessMeterNow(explicitCount) {
  const statEl = document.getElementById('mobLoudnessStatsText');
  if (!statEl) return;
  const total = Array.isArray(S.tracks) ? S.tracks.length : 0;
  let c;
  if (explicitCount != null && Number.isFinite(Number(explicitCount))) {
    c = Math.min(total, Math.max(0, Math.round(Number(explicitCount))));
  } else {
    c = 0;
    for (let i = 0; i < total; i++) {
      if (S.tracks[i] && S.tracks[i].loudnessMeasured) c++;
    }
  }
  statEl.textContent = `已精确测算 ${c} / ${total} 首（支持 MP3/FLAC/M4A/OGG/WAV）`;
  const barEl = document.getElementById('mobLoudnessMeterBar');
  if (barEl && total) barEl.style.width = Math.round((c / total) * 100) + '%';
  const clearBtn = document.querySelector('[data-set-clearloud]');
  if (clearBtn) clearBtn.disabled = c === 0;
  _loudnessMeterLastPaintAt = Date.now();
}

function _scheduleLoudnessMeterUpdate(cachedCount, immediate) {
  if (cachedCount != null && Number.isFinite(Number(cachedCount))) {
    _loudnessMeterPendingCount = Number(cachedCount);
  }
  if (immediate) {
    if (_loudnessMeterTimer) {
      clearTimeout(_loudnessMeterTimer);
      _loudnessMeterTimer = null;
    }
    const count = _loudnessMeterPendingCount;
    _loudnessMeterPendingCount = null;
    _paintLoudnessMeterNow(count);
    return;
  }
  const now = Date.now();
  if (!_loudnessMeterTimer && (now - _loudnessMeterLastPaintAt) >= LOUDNESS_METER_THROTTLE_MS) {
    const count = _loudnessMeterPendingCount;
    _loudnessMeterPendingCount = null;
    _paintLoudnessMeterNow(count);
    return;
  }
  if (!_loudnessMeterTimer) {
    const delay = Math.max(16, LOUDNESS_METER_THROTTLE_MS - (now - _loudnessMeterLastPaintAt));
    _loudnessMeterTimer = setTimeout(() => {
      _loudnessMeterTimer = null;
      const count = _loudnessMeterPendingCount;
      _loudnessMeterPendingCount = null;
      _paintLoudnessMeterNow(count);
    }, delay);
  }
}

window.onLoudnessReady = function (path, lufs, peakDb, gainDb, cachedCount) {
  try {
    if (typeof _pendingLoudness !== 'undefined') _pendingLoudness.delete(path);
    if (typeof _unmeasuredLoudness !== 'undefined') _unmeasuredLoudness.delete(path);
    const t = typeof trackByPath === 'function' ? trackByPath(path) : null;
    if (t) {
      t.lufs = Number.isFinite(Number(lufs)) ? Number(lufs) : null;
      t.peakDb = Number.isFinite(Number(peakDb)) ? Number(peakDb) : null;
      t.gainDb = Number.isFinite(Number(gainDb)) ? Number(gainDb) : 0;
      t.loudnessMeasured = true;
    }
    if (!S.previewPath && (S.queuePaths[S.cur] || '') === path) {
      applyCurrentTrackGain();
      if (S.sheet && S.sheet.kind === 'npset') refreshOpenSheet();
    }
    if (document.getElementById('mobLoudnessStatsText')) {
      _scheduleLoudnessMeterUpdate(cachedCount, false);
    }
  } catch (e) { }
};

window.onLoudnessScanProgress = function (done, total, ok, fail) {
  if (S.task && S.task.kind === 'loudness') {
    if (total > 0) S.task.total = total;
    stepTask(done, `已测算 ${done}/${total}（成功 ${ok} 首）`);
  }
};

window.onLoudnessScanDone = function (done, total, ok, fail) {
  if (_loudnessMeterTimer || _loudnessMeterPendingCount != null) {
    _scheduleLoudnessMeterUpdate(_loudnessMeterPendingCount, true);
  }
  if (S.task && S.task.kind === 'loudness') {
    finishTask('响度分析完成', total > 0 ? `共处理 ${done} 首，成功 ${ok} 首` : '全部曲目已完成测算');
  }
  if (S.page && S.page.name === 'settings') {
    try { render(); } catch (e) { }
  }
};

window.onDownloadDone = function (ok, pathOrMsg) {
  const slot = typeof _activeDownload !== 'undefined' ? _activeDownload : null;
  if (slot && typeof _activeDownload !== 'undefined') _activeDownload = null;
  const k = S.voices.activeKey;
  const ctx = (slot && slot.ctx) || window.__dlCtx || null;
  const batch = slot ? !!slot.isBatch : !!(imp.busy && window.__impCurrent);
  let finishedIt = null;
  if (batch) {
    const it = (slot && slot.item) || window.__impCurrent;
    finishedIt = it;
    if (it) {
      it.running = false;
      it.done = !!ok;
      it.prog = '';
      if (!ok) {
        it.skip = true;
        it.err = String(pathOrMsg || '下载失败');
        recordTaskError(it.song.name, it.err);
      }
    }
    imp.doneCount = (imp.doneCount || 0) + 1;
    if (window.__impCurrent === it) window.__impCurrent = null;
  } else if (k) {
    S.voices.busy[k] = ok ? '完成' : '失败';
  }

  if (ok && ctx && pathOrMsg && pathOrMsg.indexOf('/') >= 0) {
    const path = pathOrMsg;
    S._libDirty = true;
    if (ctx.lrc && A.saveLyric) {
      try { A.saveLyric(path, ctx.lrc); } catch (e) { }
    }
    const songObj = ctx.song || {};
    const voiceObj = ctx.voice || {};
    const metaObj = {
      title: songObj.name || '',
      artist: songObj.artist || '',
      album: songObj.album || '',
      cover: songObj.cover || '',
      hasLrc: !!(ctx.lrc && ctx.lrc.length > 30),
      alias: Array.isArray(songObj.alias) ? songObj.alias.join('|') : String(songObj.alias || ''),
      songId: songObj.id || 0,
      duration: songObj.duration || 0,
      voiceId: voiceObj.voiceId || voiceObj.mainTrackId || 0,
      mainTrackId: voiceObj.mainTrackId || 0,
      voiceTitle: voiceObj.title || '',
      source: 'import',
      v: 3,
    };
    try {
      localStorage.setItem('meta:' + path, JSON.stringify(metaObj));
    } catch (e) { }
    if (typeof writeMetaSidecar === 'function') writeMetaSidecar(path, metaObj);
    if (!batch) toast(/Android\/data\//.test(String(pathOrMsg)) ? '已保存到应用私有目录（公共目录不可写）' : '已保存到 Music/');
  } else if (!batch) {
    toast(ok ? (/Android\/data\//.test(String(pathOrMsg)) ? '已保存到应用私有目录' : '已保存到 Music/') : ('下载失败：' + pathOrMsg));
  } else if (!ok) {
    toast('下载失败已记录：' + pathOrMsg);
  }
  if (ok && !batch) { refreshLibrary([0, 800, 2000, 4000, 7000]); }
  window.__dlCtx = null;
  if (slot && typeof slot.finish === 'function') {
    slot.finish(ok, pathOrMsg);
  }
  if (batch) {
    if (finishedIt) {
      finishedIt._lastProgLabel = '';
      updateSingleImpRow(finishedIt._idx);
    }
    updImpBar();
    scheduleSaveImpState(false);
    if (window.__impStop) {
      if (typeof clearImportPrefetch === 'function') clearImportPrefetch();
      window.__impQueue = []; imp.busy = false;
      scheduleSaveImpState(true);
      finishTask('批量下载已停止', `已处理 ${imp.doneCount} / ${imp.totalCount} 首`);
      if (S.page.name === 'import') render();
      toast('已停止下载');
      return;
    }
    nextImportDownload();
    return;
  }
  render();
};

window.onAppResume = function () {
  // 回前台：若曲库文件数与脏标记均未变化，跳过同步扫描避免切回卡顿
  try {
    grabBridge();
    syncOverlayStateFromNative();
    if (A && typeof A.isPlaying === 'function') {
      const nativePlaying = !!A.isPlaying();
      if (nativePlaying !== !!S.playing) {
        S.playing = nativePlaying;
        if (typeof paintPlayIcon === 'function') paintPlayIcon();
      }
    }
    if (S.page.name === 'import') {
      render();
    } else if (typeof maybeRefreshLibraryOnResume === 'function') {
      maybeRefreshLibraryOnResume();
    } else {
      refreshLibrary([0, 700, 1800]);
    }
  } catch (e) {
    try { render(); } catch (e2) { }
  }
};

window.onAndroidBack = function () {
  if (S.sheet && S.sheet.kind) { closeSheet(); return true; }   // 弹层最优先
  const npB = $('#np');
  if (!npB.classList.contains('hidden')) {
    if (npB.classList.contains('mode-lyrics')) { npB.classList.remove('mode-lyrics'); if (typeof syncNpModeUi === 'function') syncNpModeUi(); return true; }
    npB.classList.add('hidden');
    if (typeof syncSystemBars === 'function') syncSystemBars();
    return true;
  }
  if (S.page.name !== 'home' && S.page.name !== 'me') { goBack(); return true; }
  return false;
};
