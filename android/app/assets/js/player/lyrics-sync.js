/*
 * player/lyrics-sync.js — LRC 解析、歌词渲染/同步、悬浮词推送与手动滚动保护。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

function applyLyricsStyle() {
  document.documentElement.style.setProperty('--lrc-size', (S.lrcSize || 18) + 'px');
  document.documentElement.style.setProperty('--lrc-accent', S.lrcColor || '#ec4141');
  try {
    localStorage.setItem('mob:lrcSize', String(S.lrcSize || 18));
    localStorage.setItem('mob:lrcColor', S.lrcColor || '#ec4141');
  } catch (e) { }
}

let _overlayStyleTimer = null;

function pushOverlayStyle(immediate) {
  const applyNow = () => {
    try {
      localStorage.setItem('mob:floatColor', S.floatColor);
      localStorage.setItem('mob:floatSizeSp', String(S.floatSizeSp));
      localStorage.setItem('mob:floatBgOpacity', String(S.floatBgOpacity));
      if (A && typeof A.overlaySetStyle === 'function') {
        const sz = Math.max(12, Math.min(30, Math.round(+S.floatSizeSp || 18)));
        const alpha = Math.max(0, Math.min(220, Math.round(((+S.floatBgOpacity || 0) / 100) * 255)));
        A.overlaySetStyle(String(S.floatColor || '#ffffff'), sz, alpha);
      } else if (A && typeof A.overlayColor === 'function') {
        A.overlayColor(String(S.floatColor || '#ffffff'));
      }
    } catch (e) { }
  };
  if (immediate !== false) {
    clearTimeout(_overlayStyleTimer);
    applyNow();
  } else {
    clearTimeout(_overlayStyleTimer);
    _overlayStyleTimer = setTimeout(applyNow, 45);
  }
}

/* ---------------- 歌词 ---------------- */
function setOffset(ms) {
  const p = S.queuePaths[S.cur];
  if (!p) return;
  S.offset = Math.max(-5000, Math.min(5000, Math.round(ms)));
  localStorage.setItem('off:' + p, String(S.offset));
  const el = document.getElementById('npOffset');
  if (el) el.textContent = (S.offset > 0 ? '+' : '') + (S.offset / 1000).toFixed(1) + 's';
  S.lyricIdx = -2;
  syncLyric(S.pos || 0);
}

let _lyricLoadSeq = 0;
const _lyricPending = new Map();

window.__onLyricResp = function (reqId, txt) {
  const key = String(reqId || '');
  const cb = _lyricPending.get(key);
  if (!cb) return;
  _lyricPending.delete(key);
  cb(typeof txt === 'string' ? txt : '');
};

function loadLyrics(t) {
  const mySeq = ++_lyricLoadSeq;
  S.lyrics = [];
  S.lyricIdx = -1;
  S.lastUserScrollAt = 0;
  document.getElementById('npResume')?.classList.add('hidden');
  S.offset = +(localStorage.getItem('off:' + t.path) || 0);
  const offEl = $('#npOffset');
  if (offEl) offEl.textContent = (S.offset > 0 ? '+' : '') + (S.offset / 1000).toFixed(1) + 's';
  if (!A || !t.hasLrc) { renderLyrics(); return; }
  const targetPath = t.path;
  if (typeof A.loadTrackLyricAsync === 'function') {
    const reqId = 'ly' + mySeq + '_' + Date.now();
    renderLyrics();
    _lyricPending.set(reqId, (txt) => {
      if (mySeq !== _lyricLoadSeq) return;
      if ((S.queuePaths[S.cur] || '') !== targetPath) return;
      if (!txt) return;
      S.lyrics = parseLrc(txt);
      renderLyrics();
    });
    try {
      A.loadTrackLyricAsync(reqId, targetPath);
      return;
    } catch (e) {
      _lyricPending.delete(reqId);
    }
  }
  const lrcPath = t.path.replace(/\.[^.]+$/, '') + '.lrc';
  let txt = A.readText(lrcPath);
  if (!txt && A.loadLyric) txt = A.loadLyric(t.path);
  if (!txt && A.loadLyricByBase) txt = A.loadLyricByBase(t.path);
  if (!txt) { renderLyrics(); return; }
  S.lyrics = parseLrc(txt);
  renderLyrics();
}

function parseLrc(txt) {
  const shared = window.MusicPlayLrc && window.MusicPlayLrc.parseLrc;
  if (typeof shared !== 'function') return [];
  return shared(txt).map((r) => ({
    t: r.t / 1000,
    text: r.pair ? r.pair[0] : r.text,
    tr: r.pair ? r.pair.slice(1).join(' / ') : '',
  }));
}

let _lyricElsByLine = [];
let _lastPaintedLyricIdx = -1;

/** 二分 + 顺序游标快路径查找当前歌词行索引（O(1) 顺序推进 / O(log N) 拖动跳转） */
function findLyricIndex(lines, t, curIdx) {
  const n = lines ? lines.length : 0;
  if (!n) return -1;
  const target = t + 0.05;
  if (curIdx >= 0 && curIdx < n) {
    if (lines[curIdx].t <= target) {
      if (curIdx + 1 >= n || lines[curIdx + 1].t > target) return curIdx;
      if (curIdx + 2 >= n || lines[curIdx + 2].t > target) return curIdx + 1;
    }
  }
  if (lines[0].t > target) return -1;
  let lo = 0, hi = n - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= target) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

function renderLyrics() {
  const box = $('#npLyrics');
  const pm = document.getElementById('npPeekMain');
  const ps = document.getElementById('npPeekSub');
  _lyricElsByLine = [];
  _lastPaintedLyricIdx = -1;
  if (!S.lyrics.length) {
    box.innerHTML = '<div class="np-empty">暂无歌词 · 可点下方「换声源」或等待自动补全</div>';
    if (pm) pm.textContent = '暂无歌词';
    if (ps) ps.textContent = '轻点唱片切换歌词视图';
    return;
  }
  if (pm) pm.textContent = S.lyrics[0].text || '轻点唱片查看双语歌词';
  if (ps) ps.textContent = S.lyrics[0].tr || (S.lyrics[1] ? S.lyrics[1].text : '');
  box.innerHTML = S.lyrics.map((l, i) =>
    `<div class="np-line far" data-line="${i}">${esc(l.text)}</div>` +
    (l.tr ? `<div class="np-line tr far" data-line="${i}">${esc(l.tr)}</div>` : '')
  ).join('');
  _lyricElsByLine = new Array(S.lyrics.length);
  box.querySelectorAll('[data-line]').forEach((el) => {
    const li = +el.dataset.line;
    if (!_lyricElsByLine[li]) _lyricElsByLine[li] = [];
    _lyricElsByLine[li].push(el);
    el.addEventListener('click', () => {
      const l = S.lyrics[li];
      if (l && A) {
        S.lastUserScrollAt = 0;
        document.getElementById('npResume')?.classList.add('hidden');
        A.seek(Math.round(l.t * 1000));
      }
    });
  });
}

function pushOverlay() {
  if (!A || !A.overlayText || !S.overlayShown) return;
  const i = S.lyricIdx;
  if (i == null || i < 0 || !S.lyrics[i]) { A.overlayText('', ''); return; }
  A.overlayText(S.lyrics[i].text || '', S.lyrics[i].tr || '');
}

function scrollToCurrentLyric() {
  const group = _lyricElsByLine[S.lyricIdx];
  const first = (group && group[0]) || document.querySelector(`[data-line="${S.lyricIdx}"]`);
  if (!first) return;
  const box = $('#npLyrics');
  if (!box) return;
  const top = first.offsetTop - box.clientHeight / 2 + first.clientHeight / 2;
  box.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
}

function _paintLyricLineClass(li, activeIdx) {
  const group = _lyricElsByLine[li];
  if (!group) return;
  const dist = activeIdx < 0 ? 99 : Math.abs(li - activeIdx);
  const isCur = li === activeIdx;
  const isNear = dist === 1;
  const isFar = dist >= 3;
  for (let k = 0; k < group.length; k++) {
    const e = group[k];
    e.classList.toggle('cur', isCur);
    e.classList.toggle('near', isNear);
    e.classList.toggle('far', isFar);
  }
}

function syncLyric(sec) {
  if (!S.lyrics.length) return;
  const t = sec - S.offset / 1000;
  const prevIdx = S.lyricIdx;
  const idx = findLyricIndex(S.lyrics, t, prevIdx);
  const userScrolling = (Date.now() - (S.lastUserScrollAt || 0)) < 3800;
  document.getElementById('npResume')?.classList.toggle('hidden', !userScrolling);
  if (idx === prevIdx) return;
  S.lyricIdx = idx;
  // 只更新旧索引（含强制重绘前最后一次着色行）与新索引周边 ±3 行，避免全表遍历 DOM
  const n = S.lyrics.length;
  const dirty = new Set();
  const clearAround = (center) => {
    if (center < 0) return;
    for (let j = Math.max(0, center - 3); j <= Math.min(n - 1, center + 3); j++) dirty.add(j);
  };
  clearAround(prevIdx);
  clearAround(_lastPaintedLyricIdx);
  clearAround(idx);
  dirty.forEach((li) => _paintLyricLineClass(li, idx));
  _lastPaintedLyricIdx = idx;
  if (idx < 0) return;
  const curL = S.lyrics[idx];
  const pm = document.getElementById('npPeekMain');
  const ps = document.getElementById('npPeekSub');
  if (pm && curL) pm.textContent = curL.text || '';
  if (ps && curL) ps.textContent = curL.tr || (S.lyrics[idx + 1] ? S.lyrics[idx + 1].text : '');
  pushOverlay();
  if (!userScrolling) scrollToCurrentLyric();
}

/* ---------------- 歌词手动滚动防抢夺 ---------------- */
function bindLyricsScrollGuard() {
  const box = document.getElementById('npLyrics');
  if (!box) return;
  const markManual = () => {
    if (!S.lyrics.length) return;
    S.lastUserScrollAt = Date.now();
    document.getElementById('npResume')?.classList.remove('hidden');
  };
  box.addEventListener('touchmove', markManual, { passive: true });
  box.addEventListener('wheel', markManual, { passive: true });
}
