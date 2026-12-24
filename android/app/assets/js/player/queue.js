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

function replaceQueue(paths, opts) {
  const options = opts || {};
  const cleanPaths = Array.isArray(paths) ? paths.filter(Boolean) : [];
  S.hist = [];
  if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
  S.originalQueuePaths = cleanPaths.slice();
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
    sub.textContent = S.queuePaths.length ? `${mName} · ${S.cur + 1} / ${S.queuePaths.length}` : '本地曲库';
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
    if (!Array.isArray(S.originalQueuePaths) || !S.originalQueuePaths.length) {
      S.originalQueuePaths = S.queuePaths.slice();
    }
    if (mode === 'shuffle' && prevMode !== 'shuffle') {
      S.queuePaths = buildShuffleDeckMobile(S.originalQueuePaths, { anchorPath: curPath });
      S.cur = curPath ? Math.max(0, S.queuePaths.indexOf(curPath)) : 0;
    } else if (prevMode === 'shuffle' && mode !== 'shuffle') {
      S.queuePaths = S.originalQueuePaths.slice();
      S.cur = curPath ? Math.max(0, S.queuePaths.indexOf(curPath)) : (S.queuePaths.length ? 0 : -1);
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
  const next = S.mode === 'loop' ? 'shuffle' : S.mode === 'shuffle' ? 'one' : 'loop';
  setPlayMode(next);
  toast(next === 'shuffle' ? '随机播放' : next === 'one' ? '单曲循环' : '顺序循环');
  if (S.sheet && S.sheet.kind === 'queue') refreshOpenSheet();
}

function playShuffleAll() {
  if (!S.tracks.length) return;
  ensureShuffle(true);
  playAt(S.tracks, 0, { randomStart: true });
  toast('随机播放 ' + S.tracks.length + ' 首');
}

function refreshOpenSheet() {
  const dlg = sheetDlg();
  if (dlg && dlg.open && S.sheet && S.sheet.kind) {
    dlg.innerHTML = sheetHtml();
  }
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

function playNextInsert(t) {
  if (!t) return;
  if (!S.queuePaths.length || S.cur < 0) {
    playAt([t], 0);
    toast('开始播放：' + (t.title || ''));
    return;
  }
  if (S.queuePaths[S.cur] === t.path) {
    toast('当前正在播放这首歌');
    return;
  }
  const curPath = S.queuePaths[S.cur];
  if (!Array.isArray(S.originalQueuePaths) || !S.originalQueuePaths.length) {
    S.originalQueuePaths = S.queuePaths.slice();
  }
  const existIdx = S.queuePaths.indexOf(t.path);
  if (existIdx >= 0) {
    S.queuePaths.splice(existIdx, 1);
    S.cur = S.queuePaths.indexOf(curPath);
  }
  S.queuePaths.splice(S.cur + 1, 0, t.path);
  if (S.mode !== 'shuffle') {
    S.originalQueuePaths = S.queuePaths.slice();
  } else if (!S.originalQueuePaths.includes(t.path)) {
    const origCurIdx = S.originalQueuePaths.indexOf(curPath);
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

function playAt(list, i, opts) {
  if (!Array.isArray(list) || !list.length) return;
  const options = opts || {};
  const paths = list.map((x) => x && x.path).filter(Boolean);
  if (!paths.length) return;
  replaceQueue(paths, { startIndex: i, randomStart: !!options.randomStart });
  const targetPath = S.queuePaths[S.cur];
  const t = trackByPath(targetPath) || list.find((x) => x && x.path === targetPath) || list[i];
  if (!t) return;
  pushRecent(t.path);
  incPlayCount(t.path);
  S.playing = true;
  S._restoredNeedsPlay = false;
  applyCurrentTrackGain();
  if (A) A.playEx(t.path, t.title || '', t.artist || '', t.cover || '');
  prefetchNextTrackLoudnessMobile();
  showMini(t);
  loadLyrics(t);
  paintPlayIcon();
  paintShuffle();
  savePlayerSession();
  updatePlayingRowInPlace();
}

function queueNext(delta, autoEnded) {
  if (!S.queuePaths.length) return;
  let i;
  if (autoEnded && S.mode === 'one' && S.cur >= 0) {
    i = S.cur;
  } else if (S.mode === 'shuffle' && delta > 0 && S.cur + delta >= S.queuePaths.length) {
    const lastPath = (S.cur >= 0 && S.cur < S.queuePaths.length) ? S.queuePaths[S.cur] : null;
    const base = (Array.isArray(S.originalQueuePaths) && S.originalQueuePaths.length)
      ? S.originalQueuePaths
      : S.queuePaths;
    S.originalQueuePaths = base.slice();
    S.queuePaths = buildShuffleDeckMobile(S.originalQueuePaths, { excludeFirstPath: lastPath });
    S.hist = [];
    if (S.shufflePlayed && typeof S.shufflePlayed.clear === 'function') S.shufflePlayed.clear();
    i = 0;
  } else {
    i = S.cur + delta;
    if (i < 0) i = S.queuePaths.length - 1;
    if (i >= S.queuePaths.length) i = 0;
  }
  const t = trackByPath(S.queuePaths[i]);
  if (!t) return;
  pushRecent(t.path);
  incPlayCount(t.path);
  S.cur = i;
  S.playing = true;
  S._restoredNeedsPlay = false;
  applyCurrentTrackGain();
  if (A) A.playEx(t.path, t.title || '', t.artist || '', t.cover || '');
  prefetchNextTrackLoudnessMobile();
  showMini(t);
  loadLyrics(t);
  paintPlayIcon();
  paintShuffle();
  savePlayerSession();
  if (S.sheet && (S.sheet.kind === 'queue' || S.sheet.kind === 'npset')) refreshOpenSheet();
  updatePlayingRowInPlace();
}
