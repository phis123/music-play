/*
 * views/router.js — 渲染分发、封面绘制、标签同步与返回/切标签。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

/* ---------------- 渲染 ---------------- */
function render() {
  const v = $('#view');
  let html = '';
  const p = S.page;
  _pendingSongList = [];
  if (typeof _currentShownTracks !== 'undefined') _currentShownTracks = [];
  if (typeof cancelHomeSearchChunks === 'function') cancelHomeSearchChunks();
  if (p.name === 'local') html = viewLocal();
  else if (p.name === 'liked') html = viewLiked();
  else if (p.name === 'recent') html = viewRecent();
  else if (p.name === 'voices') html = viewVoices();
  else if (p.name === 'import') html = viewImport();
  else if (p.name === 'health') html = viewHealth();
  else if (p.name === 'settings') html = viewSettings();
  else if (p.name === 'playlists') html = viewPlaylists();
  else if (p.name === 'playlist') html = viewPlaylist(p.arg);
  else if (S.tab === 'me') html = viewMe();
  else html = viewHome();

  v.innerHTML = html;
  v.scrollTop = 0;
  if (p.name === 'import') mountImportRowsChunked();
  if (_pendingSongList && _pendingSongList.length > SONG_FIRST_CHUNK) mountSongRowsChunked();
  if (p.name !== 'local' && p.name !== 'liked' && p.name !== 'recent' && p.name !== 'playlist' && S.tab === 'home' && typeof mountHomeSearchChunked === 'function') {
    mountHomeSearchChunked();
  }
  paintCovers(v);
  syncTabs();
  paintShuffle();
  const si = document.getElementById('sheetInput');
  if (si && (S.sheet.kind === 'newpl' || S.sheet.kind === 'renamepl')) { try { si.focus(); } catch (e) { } }
}

function bindOneCoverEl(el, io) {
  if (!el || (el.dataset && el.dataset.covBound)) return;
  el.dataset.covBound = '1';
  const t = S.tracks[+el.dataset.cover];
  if (!t) return;
  if (S.covers.has(t.path)) {
    const url = S.covers.get(t.path);
    if (url) {
      if (typeof applyCoverBg === 'function') {
        applyCoverBg(el, url, t.path);
      } else {
        const safe = typeof safeCssUrl === 'function' ? safeCssUrl(url) : '';
        if (safe) el.style.backgroundImage = `url("${safe}")`;
      }
    }
    return;
  }
  if (io) {
    io.observe(el);
  } else {
    coverFor(t, el);
  }
}

function paintCovers(rootEl, fromChildIndex) {
  const scope = rootEl || document;
  const io = ensureCoverObserver();
  if (Number.isInteger(fromChildIndex) && fromChildIndex >= 0 && scope && scope.children) {
    for (let i = fromChildIndex; i < scope.children.length; i++) {
      const child = scope.children[i];
      if (!child) continue;
      if (child.dataset && child.dataset.cover != null) {
        bindOneCoverEl(child, io);
      }
      if (typeof child.querySelectorAll === 'function') {
        child.querySelectorAll('[data-cover]:not([data-cov-bound])').forEach((el) => bindOneCoverEl(el, io));
      }
    }
    return;
  }
  scope.querySelectorAll('[data-cover]:not([data-cov-bound])').forEach((el) => bindOneCoverEl(el, io));
}

function syncTabs() {
  document.querySelectorAll('[data-tab]').forEach((el) => {
    el.classList.toggle('active', S.page.name === el.dataset.tab);
  });
  document.querySelectorAll('.rail-item[data-go], .tab[data-go]').forEach((el) => {
    el.classList.toggle('active', S.page.name === el.dataset.go);
  });
}

/* ---------------- 导航 ---------------- */
function goBack() {
  markNavTransition();
  if (S.page.name === 'playlist') S.page = { name: 'playlists', arg: null };
  else S.page = { name: S.tab, arg: null };
  render();
}

function setTab(tab) {
  markNavTransition();
  S.tab = tab;
  S.page = { name: tab, arg: null };
  S.q = '';
  render();
}
