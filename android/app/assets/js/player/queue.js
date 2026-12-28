/*
 * player/queue.js — 播放队列、下一首插入、随机/循环策略。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

function buildShuffleDeckMobile(paths, opts) {
  const options = opts || {};
  const list = Array.isArray(paths) ? paths.slice() : [];
  if (list.length <= 1) return list;
  if (typeof MusicPlayRandom !== 'undefined' && typeof MusicPlayRandom.buildShuffleOrder === 'function') {
    return MusicPlayRandom.buildShuffleOrder({
      paths: list,
      anchorPath: options.anchorPath != null ? options.anchorPath : null,
      excludeFirstPath: options.excludeFirstPath != null ? options.excludeFirstPath : null,
      strategy: S.randomStrategy || 'no-repeat',
      playCountOf: getPlayCount,
    });
  }
  const anchor = options.anchorPath != null && list.includes(options.anchorPath) ? options.anchorPath : null;
  const rest = anchor != null ? list.filter((p) => p !== anchor) : list;
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const x = rest[i]; rest[i] = rest[j]; rest[j] = x;
  }
  return anchor != null ? [anchor].concat(rest) : rest;
}

function bumpMobileQueueGen() {
  S.queueGen = (S.queueGen || 0) + 1;
  return S.queueGen;
}

function arraysEqualPathsMobile(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function replaceQueue(paths, opts) {
  const options = opts || {};
  const cleanPaths = Array.isArray(paths) ? paths.filter(Boolean) : [];
  S.hist = [];
  if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
  S.originalQueuePaths = cleanPaths.slice();
  bumpMobileQueueGen();
  if (!cleanPaths.length) {
    S.queuePaths = [];
    S.cur = -1;
    return -1;
  }
  let anchorPath = null;
  if (!options.randomStart) {
    if (options.startPath && cleanPaths.includes(options.startPath)) {
      anchorPath = options.startPath;
    } else if (Number.isInteger(options.startIndex) && options.startIndex >= 0 && options.startIndex < cleanPaths.length) {
      anchorPath = cleanPaths[options.startIndex];
    } else {
      anchorPath = cleanPaths[0];
    }
  }
  if (S.mode === 'shuffle') {
    S.queuePaths = buildShuffleDeckMobile(S.originalQueuePaths, { anchorPath: anchorPath });
    S.cur = 0;
  } else {
    S.queuePaths = S.originalQueuePaths.slice();
    S.cur = anchorPath != null ? Math.max(0, S.queuePaths.indexOf(anchorPath)) : 0;
  }
  return S.cur;
}

function rebuildShuffleDeckForCurrentTrack() {
  S.hist = [];
  if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
  if (S.mode !== 'shuffle' || !S.queuePaths.length) return;
  const curPath = (S.cur >= 0 && S.cur < S.queuePaths.length) ? S.queuePaths[S.cur] : null;
  const base = (Array.isArray(S.originalQueuePaths) && S.originalQueuePaths.length)
    ? S.originalQueuePaths
    : S.queuePaths;
  S.originalQueuePaths = base.slice();
  S.queuePaths = buildShuffleDeckMobile(S.originalQueuePaths, { anchorPath: curPath });
  bumpMobileQueueGen();
  S.cur = curPath ? Math.max(0, S.queuePaths.indexOf(curPath)) : 0;
  paintShuffle();
  savePlayerSession();
  if (S.sheet && S.sheet.kind === 'queue') refreshOpenSheet();
}

const MODE_ICONS = {
  loop: '<path d="M17.5 3.8 20.5 6.8l-3 3"/><path d="M4 11.5v-1.2A3.5 3.5 0 0 1 7.5 6.8h13"/><path d="M6.5 20.2 3.5 17.2l3-3"/><path d="M20 12.5v1.2a3.5 3.5 0 0 1-3.5 3.5h-13"/>',
  shuffle: '<path d="M3.5 7h3.2c1.8 0 3 .9 4.2 2.6l2.2 3.2c1.2 1.7 2.4 2.7 4.2 2.7h3.2"/><path d="m17.8 12.8 2.7 2.7-2.7 2.7"/><path d="M3.5 15.5h3.2c1.2 0 2.2-.4 3-1.3"/><path d="M13.6 9.3c1-1.4 2.1-2.3 3.7-2.3h3.2"/><path d="m17.8 4.3 2.7 2.7-2.7 2.7"/>',
  one: '<path d="M17.5 3.8 20.5 6.8l-3 3"/><path d="M4 11.5v-1.2A3.5 3.5 0 0 1 7.5 6.8h13"/><path d="M6.5 20.2 3.5 17.2l3-3"/><path d="M20 12.5v1.2a3.5 3.5 0 0 1-3.5 3.5h-13"/><path d="M12.3 14.8V9.6l-1.5 1"/>',
};

function paintShuffle() {
  const b = document.getElementById('npShuffle');
  if (b) {
    b.classList.toggle('on', S.mode !== 'loop');
    const ic = document.getElementById('npModeIcon') || b.querySelector('svg');
    if (ic) ic.innerHTML = MODE_ICONS[S.mode] || MODE_ICONS.loop;
  }
  const sub = document.getElementById('npHeadSub');
  if (sub) {
    const mName = S.mode === 'shuffle' ? '随机播放' : S.mode === 'one' ? '单曲循环' : '顺序循环';
    sub.textContent = (S.queuePaths.length && S.cur >= 0) ? `${mName} · ${S.cur + 1} / ${S.queuePaths.length}` : '本地曲库';
  }
  const qc = document.getElementById('npQueueCount');
  if (qc) qc.textContent = S.queuePaths.length ? String(S.queuePaths.length) : '';
}

function setPlayMode(mode, opts) {
  const options = opts || {};
  const prevMode = S.mode;
  S.mode = mode;
  S.shuffle = (mode === 'shuffle');
  S.hist = [];
  if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
  if (!options.skipRebuild && S.queuePaths.length) {
    const curPath = (S.cur >= 0 && S.cur < S.queuePaths.length) ? S.queuePaths[S.cur] : null;
    if (mode === 'shuffle' && prevMode !== 'shuffle') {
      S.originalQueuePaths = S.queuePaths.slice();
      S.queuePaths = buildShuffleDeckMobile(S.originalQueuePaths, { anchorPath: curPath });
      S.cur = curPath ? Math.max(0, S.queuePaths.indexOf(curPath)) : 0;
      bumpMobileQueueGen();
    } else if (prevMode === 'shuffle' && mode !== 'shuffle') {
      if (!Array.isArray(S.originalQueuePaths) || !S.originalQueuePaths.length) {
        S.originalQueuePaths = S.queuePaths.slice();
      }
      S.queuePaths = S.originalQueuePaths.slice();
      S.cur = curPath ? Math.max(0, S.queuePaths.indexOf(curPath)) : (S.queuePaths.length ? 0 : -1);
      bumpMobileQueueGen();
    }
  }
  try {
    localStorage.setItem('playMode', mode);
    localStorage.setItem('shuffle', S.shuffle ? '1' : '0');
  } catch (e) { }
  paintShuffle();
  savePlayerSession();
}

function ensureShuffle(skipRebuild) {
  if (S.mode === 'shuffle') return;
  setPlayMode('shuffle', { skipRebuild: !!skipRebuild });
}

function toggleShuffle() {
  const prev = S.mode;
  const next = S.mode === 'loop' ? 'shuffle' : S.mode === 'shuffle' ? 'one' : 'loop';
  setPlayMode(next);
  toast(next === 'shuffle' ? '随机播放' : next === 'one' ? '单曲循环' : '顺序循环');
  if (S.sheet && S.sheet.kind === 'queue') {
    if (prev !== 'shuffle' && next !== 'shuffle') {
      if (!patchMobileQueueMode()) refreshOpenSheet();
    } else {
      refreshOpenSheet();
    }
  }
}

function playShuffleAll() {
  if (!S.tracks.length) return;
  ensureShuffle(true);
  playAt(S.tracks, 0, { randomStart: true });
  toast('随机播放 ' + S.tracks.length + ' 首');
}

function refreshOpenSheet() {
  if (typeof cancelMobileQueueChunks === 'function') cancelMobileQueueChunks();
  const dlg = sheetDlg();
  if (dlg && dlg.open && S.sheet && S.sheet.kind) {
    dlg.innerHTML = sheetHtml();
    if (S.sheet.kind === 'queue' && typeof mountMobileQueueChunked === 'function' && S.queuePaths.length > (typeof MOBILE_QUEUE_FIRST_CHUNK === 'number' ? MOBILE_QUEUE_FIRST_CHUNK : 40)) {
      mountMobileQueueChunked(typeof MOBILE_QUEUE_FIRST_CHUNK === 'number' ? MOBILE_QUEUE_FIRST_CHUNK : 40);
    }
  }
}

function patchMobileQueueActive() {
  const dlg = sheetDlg();
  if (!dlg || !dlg.open || !S.sheet || S.sheet.kind !== 'queue') return false;
  const box = document.getElementById('qListBox');
  if (!box) return false;
  const curGen = S.queueGen || 0;
  if (box.dataset && box.dataset.qGen !== undefined && Number(box.dataset.qGen) !== curGen) {
    return false;
  }
  const rows = box.querySelectorAll('.q-item');
  if (rows.length > S.queuePaths.length) return false;
  // 校验已挂载前缀行的 data-q-path 与 S.queuePaths 一致（允许异步分块未挂完）
  for (let i = 0; i < rows.length; i++) {
    const rowPath = rows[i] && rows[i].dataset ? rows[i].dataset.qPath : undefined;
    if (rowPath !== undefined && rowPath !== S.queuePaths[i]) {
      return false;
    }
  }
  if (rows.length < S.queuePaths.length && S.cur >= rows.length) {
    return false;
  }
  const curRow = (S.cur >= 0 && S.cur < rows.length) ? rows[S.cur] : null;
  box.querySelectorAll('.q-item.cur').forEach((el) => {
    if (el === curRow) return;
    el.classList.remove('cur');
    const idxEl = el.querySelector('.q-item-idx');
    if (idxEl) idxEl.textContent = String((+el.dataset.qJump) + 1);
  });
  if (curRow) {
    curRow.classList.add('cur');
    const idxEl = curRow.querySelector('.q-item-idx');
    if (idxEl) idxEl.innerHTML = `<span class="eq-bars${S.playing ? '' : ' paused'}"><i></i><i></i><i></i></span>`;
  }
  return true;
}

function patchMobileQueueMode() {
  const dlg = sheetDlg();
  if (!dlg || !dlg.open || !S.sheet || S.sheet.kind !== 'queue') return false;
  const btn = dlg.querySelector('[data-q-mode]');
  if (!btn) return false;
  const modeIcon = S.mode === 'shuffle' ? ico('shuffle', 'ico-xs') : ico('repeat', 'ico-xs');
  const modeText = S.mode === 'shuffle' ? '随机播放' : S.mode === 'one' ? '单曲循环' : '顺序循环';
  btn.innerHTML = `${modeIcon}<span>${modeText}</span>`;
  return true;
}

function patchMobileQueueRemove(rmIdx) {
  const dlg = sheetDlg();
  if (!dlg || !dlg.open || !S.sheet || S.sheet.kind !== 'queue') return false;
  if (!S.queuePaths.length) return false;
  const box = document.getElementById('qListBox');
  if (!box) return false;
  const rows = box.querySelectorAll('.q-item');
  if (!Number.isInteger(rmIdx) || rmIdx < 0 || rmIdx >= rows.length) {
    return false;
  }
  // 支持分块挂载态：已挂载行恰好是删除前 S.queuePaths 的前缀或全量
  if (rows.length > S.queuePaths.length + 1) {
    return false;
  }
  rows[rmIdx].remove();
  if (box.dataset) box.dataset.qGen = String(S.queueGen || 0);
  const after = box.querySelectorAll('.q-item');
  for (let i = rmIdx; i < after.length; i++) {
    const row = after[i];
    row.dataset.qJump = String(i);
    if (row.dataset.qPath !== undefined && S.queuePaths[i] !== undefined) {
      row.dataset.qPath = S.queuePaths[i];
    }
    const rmBtn = row.querySelector('[data-q-rm]');
    if (rmBtn) rmBtn.dataset.qRm = String(i);
    if (i !== S.cur) {
      const idxEl = row.querySelector('.q-item-idx');
      if (idxEl) idxEl.textContent = String(i + 1);
    }
  }
  const titleEl = dlg.querySelector('.sheet-title');
  if (titleEl) titleEl.textContent = `播放队列 · ${S.queuePaths.length}`;
  patchMobileQueueActive();
  return true;
}

/* ---------------- 播放队列操作 & 下一首播放 ---------------- */
function openQueueSheet() {
  openSheet('queue');
  setTimeout(() => {
    const curEl = document.querySelector('#qListBox .q-item.cur');
    if (curEl && curEl.scrollIntoView) {
      try { curEl.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { }
    }
  }, 60);
}

const MOBILE_MAX_HIST = 300;

function getQueueCtrlMobile() {
  return typeof MusicPlayQueueState !== 'undefined' ? MusicPlayQueueState : null;
}

function applyQueueSnapshotMobile(snap) {
  if (!snap) return;
  S.queuePaths = snap.queuePaths;
  S.cur = snap.pos;
  S.hist = snap.hist;
}

function resetEmptyQueuePlaybackMobile() {
  const ctrl = getQueueCtrlMobile();
  applyQueueSnapshotMobile(ctrl ? ctrl.clearQueue() : { queuePaths: [], pos: -1, hist: [] });
  S.originalQueuePaths = [];
  bumpMobileQueueGen();
  if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
  S.playing = false;
  S._restoredNeedsPlay = false;
  if (A && A.pause) A.pause();
  paintPlayIcon();
  paintShuffle();
  if (S.sheet && (S.sheet.kind === 'queue' || S.sheet.kind === 'npset')) refreshOpenSheet();
  updatePlayingRowInPlace();
}

function recoverMobileQueueCursorAfterPrune(prevCur) {
  if (!S.queuePaths.length) {
    S.cur = -1;
    S.playing = false;
    S._restoredNeedsPlay = false;
    if (A && A.pause) A.pause();
    if (typeof paintPlayIcon === 'function') paintPlayIcon();
    return false;
  }
  const safeCur = Math.min(Math.max(0, Number.isInteger(prevCur) ? prevCur : 0), S.queuePaths.length - 1);
  S.cur = safeCur;
  S.playing = false;
  S.pos = 0;
  const nt = trackByPath(S.queuePaths[safeCur]);
  if (nt) {
    S._restoredNeedsPlay = true;
    if (typeof showMini === 'function') showMini(nt);
    if (typeof loadLyrics === 'function') loadLyrics(nt);
  } else {
    S._restoredNeedsPlay = false;
  }
  if (A && A.pause) A.pause();
  if (typeof paintPlayIcon === 'function') paintPlayIcon();
  return true;
}

function clearQueueState() {
  const ctrl = getQueueCtrlMobile();
  applyQueueSnapshotMobile(ctrl ? ctrl.clearQueue() : { queuePaths: [], pos: -1, hist: [] });
  S.originalQueuePaths = [];
  bumpMobileQueueGen();
  if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
}

function replaceQueueState(paths, startPos) {
  const ctrl = getQueueCtrlMobile();
  if (ctrl && ctrl.replaceQueue) {
    applyQueueSnapshotMobile(ctrl.replaceQueue(paths, startPos));
  } else {
    const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
    S.queuePaths = list;
    S.cur = list.length ? Math.min(Math.max(0, startPos || 0), list.length - 1) : -1;
    S.hist = [];
  }
  S.originalQueuePaths = S.queuePaths.slice();
  bumpMobileQueueGen();
  if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
}

function removeQueueItemAt(rmIdx) {
  const ctrl = getQueueCtrlMobile();
  let res;
  if (ctrl && ctrl.removeAt) {
    res = ctrl.removeAt({ queuePaths: S.queuePaths, pos: S.cur, hist: S.hist, index: rmIdx });
  } else if (Number.isInteger(rmIdx) && rmIdx >= 0 && rmIdx < S.queuePaths.length) {
    const removedPath = S.queuePaths[rmIdx];
    const wasCurrent = rmIdx === S.cur;
    const nextQueue = S.queuePaths.slice();
    nextQueue.splice(rmIdx, 1);
    let nextPos = -1;
    let nextHist = [];
    if (nextQueue.length) {
      nextPos = wasCurrent ? Math.min(rmIdx, nextQueue.length - 1) : (rmIdx < S.cur ? S.cur - 1 : S.cur);
      const stillIn = nextQueue.indexOf(removedPath) >= 0;
      nextHist = Array.isArray(S.hist) ? (stillIn ? S.hist.slice() : S.hist.filter((p) => p !== removedPath)) : [];
    }
    res = { removed: true, wasCurrent, removedPath, queuePaths: nextQueue, pos: nextPos, hist: nextHist };
  } else {
    res = { removed: false, wasCurrent: false, removedPath: null, queuePaths: S.queuePaths, pos: S.cur, hist: S.hist };
  }
  if (res.removed) {
    applyQueueSnapshotMobile(res);
    bumpMobileQueueGen();
    if (!S.queuePaths.length) {
      S.originalQueuePaths = [];
      if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
    } else if (Array.isArray(S.originalQueuePaths) && res.removedPath && !S.queuePaths.includes(res.removedPath)) {
      const origIdx = S.originalQueuePaths.indexOf(res.removedPath);
      if (origIdx >= 0) S.originalQueuePaths.splice(origIdx, 1);
    }
  }
  return res;
}

function pruneDeletedPathFromQueue(path) {
  if (!path || !S.queuePaths.length) {
    return { changed: false, removedCount: 0, wasCurrent: false };
  }
  const prevCur = S.cur;
  const ctrl = getQueueCtrlMobile();
  const res = ctrl && ctrl.removePath
    ? ctrl.removePath({ queuePaths: S.queuePaths, pos: S.cur, hist: S.hist, path })
    : { changed: false, removedCount: 0, wasCurrent: false, queuePaths: S.queuePaths, pos: S.cur, hist: S.hist };
  if (Array.isArray(S.originalQueuePaths) && S.originalQueuePaths.length) {
    S.originalQueuePaths = S.originalQueuePaths.filter((p) => p !== path);
  }
  if (res.changed) {
    applyQueueSnapshotMobile(res);
    bumpMobileQueueGen();
    if (!S.queuePaths.length) {
      S.originalQueuePaths = [];
      if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
    }
    if (res.wasCurrent) {
      recoverMobileQueueCursorAfterPrune(prevCur);
    }
    paintShuffle();
    savePlayerSession();
    if (S.sheet && S.sheet.kind === 'queue') refreshOpenSheet();
    updatePlayingRowInPlace();
  }
  return res;
}

function reconcileQueueWithLibrary() {
  if (!S.queuePaths.length) {
    return { changed: false, removedCount: 0, wasCurrent: false };
  }
  const prevCur = S.cur;
  const ctrl = getQueueCtrlMobile();
  const isValidPath = typeof _trackByPathMap !== 'undefined' && _trackByPathMap && typeof _trackByPathMap.has === 'function'
    ? (p) => _trackByPathMap.has(p)
    : (p) => Boolean(trackByPath(p));
  const res = ctrl && ctrl.pruneQueue
    ? ctrl.pruneQueue({
      queuePaths: S.queuePaths,
      pos: S.cur,
      hist: S.hist,
      isValidPath,
    })
    : { changed: false, removedCount: 0, wasCurrent: false, queuePaths: S.queuePaths, pos: S.cur, hist: S.hist };
  if (Array.isArray(S.originalQueuePaths) && S.originalQueuePaths.length) {
    S.originalQueuePaths = S.originalQueuePaths.filter(isValidPath);
  }
  if (res.changed) {
    applyQueueSnapshotMobile(res);
    bumpMobileQueueGen();
    if (!S.queuePaths.length) {
      S.originalQueuePaths = [];
      if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
    }
    if (res.wasCurrent) {
      recoverMobileQueueCursorAfterPrune(prevCur);
    }
    if (typeof paintShuffle === 'function') paintShuffle();
    if (typeof savePlayerSession === 'function') savePlayerSession();
    if (S.sheet && S.sheet.kind === 'queue' && typeof refreshOpenSheet === 'function') refreshOpenSheet();
    if (typeof updatePlayingRowInPlace === 'function') updatePlayingRowInPlace();
  }
  return res;
}

function playNextInsert(t) {
  if (!t || !t.path) return;
  const ctrl = getQueueCtrlMobile();
  const prevCurPath = (S.cur >= 0 && S.cur < S.queuePaths.length) ? S.queuePaths[S.cur] : null;
  let res;
  if (ctrl && ctrl.insertPlayNext) {
    res = ctrl.insertPlayNext({
      queuePaths: S.queuePaths,
      pos: S.cur,
      hist: S.hist,
      path: t.path,
    });
  } else if (!S.queuePaths.length || S.cur < 0 || S.cur >= S.queuePaths.length) {
    res = { changed: true, action: 'play', queuePaths: [t.path], pos: 0, hist: [] };
  } else if (prevCurPath === t.path) {
    res = { changed: false, action: 'already-playing', queuePaths: S.queuePaths, pos: S.cur, hist: S.hist };
  } else {
    const nextQueue = S.queuePaths.slice();
    const existIdx = nextQueue.indexOf(t.path);
    let nextPos = S.cur;
    if (existIdx >= 0) {
      nextQueue.splice(existIdx, 1);
      nextPos = existIdx < S.cur ? S.cur - 1 : S.cur;
    }
    nextQueue.splice(nextPos + 1, 0, t.path);
    res = { changed: true, action: 'inserted', queuePaths: nextQueue, pos: nextPos, hist: Array.isArray(S.hist) ? S.hist : [] };
  }
  if (!res || res.action === 'noop') return;
  if (res.action === 'already-playing') {
    toast('当前正在播放这首歌');
    return;
  }
  if (res.action === 'play') {
    playAt([t], 0);
    toast('开始播放：' + (t.title || ''));
    return;
  }
  if (!Array.isArray(S.originalQueuePaths) || !S.originalQueuePaths.length) {
    S.originalQueuePaths = S.queuePaths.slice();
  }
  applyQueueSnapshotMobile(res);
  bumpMobileQueueGen();
  if (S.mode !== 'shuffle') {
    S.originalQueuePaths = S.queuePaths.slice();
  } else if (!S.originalQueuePaths.includes(t.path)) {
    const origCurIdx = prevCurPath ? S.originalQueuePaths.indexOf(prevCurPath) : -1;
    if (origCurIdx >= 0) S.originalQueuePaths.splice(origCurIdx + 1, 0, t.path);
    else S.originalQueuePaths.push(t.path);
  }
  paintShuffle();
  savePlayerSession();
  if (S.sheet && S.sheet.kind === 'queue') refreshOpenSheet();
  toast('已设为下一首播放：' + (t.title || ''));
}

// 三策略算法已下沉到 assets/js/random.js（与桌面端 lib/random.js 逐字节同步的
// 普通 script 副本，Android WebView 不能 require）；这里只做状态适配。
function pickNextShuffleIndexMobile() {
  // 兜底：assets/js/random.js 缺失时退化为真随机
  if (typeof MusicPlayRandom === 'undefined' || !MusicPlayRandom.pickNextShuffleIndex) {
    return Math.floor(Math.random() * Math.max(1, S.queuePaths.length))
  }
  return MusicPlayRandom.pickNextShuffleIndex({
    queuePaths: S.queuePaths,
    qPos: S.cur,
    strategy: S.randomStrategy || 'no-repeat',
    playedSet: S.shufflePlayed,
    playCountOf: getPlayCount,
  });
}

function playQueueIndex(index, opts) {
  if (!Number.isInteger(index) || index < 0 || index >= S.queuePaths.length) return false;
  const options = opts || {};
  const t = trackByPath(S.queuePaths[index]);
  if (!t) return false;
  if (!S._errorSkipping) {
    if (S._errSkipTimer) { clearTimeout(S._errSkipTimer); S._errSkipTimer = null; }
    S._consecutiveErrors = 0;
  }
  S.cur = index;
  S.playing = true;
  S._restoredNeedsPlay = false;
  pushRecent(t.path);
  incPlayCount(t.path);
  applyCurrentTrackGain();
  if (A) A.playEx(t.path, t.title || '', t.artist || '', t.cover || '');
  prefetchNextTrackLoudnessMobile();
  showMini(t);
  loadLyrics(t);
  paintPlayIcon();
  paintShuffle();
  if (options.deferPersist && typeof scheduleSavePlayerSession === 'function') {
    scheduleSavePlayerSession(false);
  } else {
    savePlayerSession();
  }
  if (S.sheet && S.sheet.kind === 'queue') {
    if (!patchMobileQueueActive()) refreshOpenSheet();
  } else if (S.sheet && S.sheet.kind === 'npset') {
    refreshOpenSheet();
  }
  updatePlayingRowInPlace();
  return true;
}

function playAt(list, i, opts) {
  if (!Array.isArray(list) || !list.length) return;
  const options = opts || {};
  if (typeof flushMobileListFilter === 'function') flushMobileListFilter();
  const paths = list.map((x) => x && x.path).filter(Boolean);
  if (!paths.length) return;
  if (!options.randomStart && S.queuePaths.length > 0 && arraysEqualPathsMobile(paths, S.originalQueuePaths)) {
    const startIdx = (Number.isInteger(i) && i >= 0 && i < paths.length) ? i : 0;
    const targetPath = list[startIdx] && list[startIdx].path ? list[startIdx].path : paths[0];
    let qIdx = -1;
    if (S.mode !== 'shuffle' && S.queuePaths[startIdx] === targetPath) {
      qIdx = startIdx;
    } else {
      qIdx = S.queuePaths.indexOf(targetPath);
    }
    if (qIdx >= 0) {
      playQueueIndex(qIdx, { deferPersist: true });
      return;
    }
  }
  replaceQueue(paths, { startIndex: i, randomStart: !!options.randomStart });
  playQueueIndex(S.cur);
}

function queueNext(delta, autoEnded) {
  if (!S.queuePaths.length) return;
  if (!S._errorSkipping) {
    if (S._errSkipTimer) { clearTimeout(S._errSkipTimer); S._errSkipTimer = null; }
    S._consecutiveErrors = 0;
  }
  const isValidPath = typeof _trackByPathMap !== 'undefined' && _trackByPathMap && typeof _trackByPathMap.has === 'function'
    ? (p) => _trackByPathMap.has(p) || Boolean(trackByPath(p))
    : (p) => Boolean(trackByPath(p));

  if (S.mode === 'shuffle' && delta > 0 && S.cur + delta >= S.queuePaths.length) {
    const lastPath = (S.cur >= 0 && S.cur < S.queuePaths.length) ? S.queuePaths[S.cur] : null;
    const base = (Array.isArray(S.originalQueuePaths) && S.originalQueuePaths.length)
      ? S.originalQueuePaths
      : S.queuePaths;
    const validBase = base.filter(isValidPath);
    if (!validBase.length) {
      resetEmptyQueuePlaybackMobile();
      return;
    }
    S.originalQueuePaths = validBase.slice();
    S.queuePaths = buildShuffleDeckMobile(S.originalQueuePaths, { excludeFirstPath: lastPath });
    bumpMobileQueueGen();
    S.hist = [];
    if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
    if (!playQueueIndex(0)) resetEmptyQueuePlaybackMobile();
    return;
  }

  const ctrl = typeof getQueueCtrlMobile === 'function' ? getQueueCtrlMobile() : null;
  const effectiveMode = S.mode === 'shuffle' ? 'loop' : S.mode;
  let res;
  if (ctrl && ctrl.resolveStep) {
    res = ctrl.resolveStep({
      queuePaths: S.queuePaths,
      pos: S.cur,
      hist: S.hist,
      mode: effectiveMode,
      delta,
      autoEnded,
      maxHist: MOBILE_MAX_HIST,
      isValidPath,
      pickShuffleIndex: () => pickNextShuffleIndexMobile(),
    });
  } else {
    const n = S.queuePaths.length;
    const pos = Number.isInteger(S.cur) ? S.cur : -1;
    const d = delta < 0 ? -1 : 1;
    if (autoEnded && effectiveMode === 'one' && pos >= 0 && pos < n && isValidPath(S.queuePaths[pos])) {
      res = { action: 'repeat-one', pos, path: S.queuePaths[pos], hist: S.hist };
    } else {
      const start = (pos < 0 || pos >= n) ? (d < 0 ? n - 1 : 0) : ((pos + d) % n + n) % n;
      res = { action: 'empty', pos: -1, path: null, hist: [] };
      for (let tried = 0; tried < n; tried++) {
        const idx = ((start + tried * d) % n + n) % n;
        const p = S.queuePaths[idx];
        if (isValidPath(p)) {
          res = { action: 'play', pos: idx, path: p, hist: S.hist };
          break;
        }
      }
    }
  }

  if (res.action === 'empty') {
    resetEmptyQueuePlaybackMobile();
    return;
  }
  S.hist = res.hist;
  if (!playQueueIndex(res.pos)) {
    resetEmptyQueuePlaybackMobile();
  }
}
