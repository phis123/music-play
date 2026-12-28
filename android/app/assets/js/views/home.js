/*
 * views/home.js — 首页与在线搜索（旗舰重构：稳定吸顶搜索条 + 继续播放 + 双书架 + 骨架屏 + 统一 SVG）。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

function _homeGreeting() {
  const h = new Date().getHours();
  if (h < 6) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function _onlineSkeletonHtml() {
  return `<div class="list-2col">${[0, 1, 2, 3].map(() => `
    <div class="row row-skel" aria-hidden="true">
      <div class="row-cover skeleton"></div>
      <div class="row-main">
        <div class="skeleton skel-line skel-w65"></div>
        <div class="skeleton skel-line skel-w42"></div>
      </div>
    </div>`).join('')}</div>`;
}

function _resumeHeroHtml() {
  const curPath = S.queuePaths[S.cur] || '';
  const curT = curPath ? trackByPath(curPath) : null;
  const rec = !curT && typeof recentTracks === 'function' ? recentTracks()[0] : null;
  const heroT = curT || rec || S.tracks[0];
  if (!heroT) return '';
  const idx = heroT._idx != null ? heroT._idx : S.tracks.indexOf(heroT);
  if (idx < 0) return '';
  const label = curT ? (S.playing ? '正在播放' : '继续聆听') : rec ? '最近听过' : '快速开始';
  const sub = [heroT.artist || '未知艺人', fmt(heroT.duration), heroT.hasLrc ? '双语词' : ''].filter(Boolean).join(' · ');
  const heroAttr = curT ? 'data-hero-toggle="1"' : `data-song="${idx}"`;
  const btnAttr = curT ? 'data-hero-toggle="1"' : `data-song="${idx}"`;
  return `<div class="resume-hero" ${heroAttr}>
    <div class="resume-cover" data-cover="${idx}"></div>
    <div class="resume-main">
      <div class="resume-kicker">${label}</div>
      <div class="resume-title">${esc(heroT.title || '未知标题')}</div>
      <div class="resume-sub">${esc(sub)}</div>
    </div>
    <button class="resume-play-btn" type="button" ${btnAttr} aria-label="${curT && S.playing ? '暂停' : '播放'}">${ico(curT && S.playing ? 'pause' : 'play', 'ico-sm')}</button>
  </div>`;
}

function _playlistCardHtml(p) {
  const firstT = p.tracks.map(trackByPath).find(Boolean);
  const covIdx = firstT ? (firstT._idx != null ? firstT._idx : S.tracks.indexOf(firstT)) : -1;
  return `<button class="card pl-card" data-pl="${esc(p.id)}" type="button">
    <div class="card-cover pl-card-cover" ${covIdx >= 0 ? `data-cover="${covIdx}"` : ''}>
      ${covIdx < 0 ? ico('playlist', 'pl-card-fallback') : ''}
      <span class="pl-card-count">${p.tracks.length} 首</span>
    </div>
    <div class="card-title">${esc(p.name)}</div>
    <div class="card-sub">自建歌单</div>
  </button>`;
}

const HOME_SEARCH_FIRST_CHUNK = 28;
const HOME_SEARCH_NEXT_CHUNK = 36;
let _homeSearchChunkToken = 0;
let _pendingHomeHits = [];

function cancelHomeSearchChunks() {
  _homeSearchChunkToken++;
  _pendingHomeHits = [];
}

async function mountHomeSearchChunked() {
  const list = _pendingHomeHits;
  if (!list || list.length <= HOME_SEARCH_FIRST_CHUNK) return;
  const token = ++_homeSearchChunkToken;
  await new Promise((resolve) => requestAnimationFrame(resolve));
  if (token !== _homeSearchChunkToken) return;
  let offset = HOME_SEARCH_FIRST_CHUNK;
  let deadline = performance.now() + 32;
  while (offset < list.length) {
    if (token !== _homeSearchChunkToken) return;
    const box = document.getElementById('homeSearchHitsBox');
    if (!box) return;
    const slice = list.slice(offset, offset + HOME_SEARCH_NEXT_CHUNK);
    if (!slice.length) break;
    const prevCount = box.children ? box.children.length : 0;
    const startIdx = offset;
    box.insertAdjacentHTML('beforeend', slice.map((t, k) => songRow(t, t._idx != null ? t._idx : S.tracks.indexOf(t), undefined, startIdx + k)).join(''));
    paintCovers(box, prevCount);
    offset += slice.length;
    if (offset < list.length && performance.now() >= deadline) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      deadline = performance.now() + 32;
    }
  }
}

function homeBodyHtml() {
  cancelHomeSearchChunks();
  const q = S.q.trim().toLowerCase();
  if (q) {
    const hits = typeof filterLocalTracks === 'function'
      ? filterLocalTracks(S.tracks, S.q)
      : S.tracks.filter((t) => matchTrack(t, S.q));
    _pendingHomeHits = hits;
    const firstHits = hits.slice(0, HOME_SEARCH_FIRST_CHUNK);
    const on = S.online;
    const onlineBody = on.loading
      ? _onlineSkeletonHtml()
      : on.err
        ? `<div class="search-hint err">${esc(on.err)}</div>`
        : on.songs.length
          ? `<div class="list-2col">${on.songs.map(onlineRow).join('')}</div>`
          : '<div class="search-hint">按回车或点「搜在线」查找网易云曲库</div>';
    return `
      <div class="section section-first">
        <div class="section-title">本地匹配</div>
        <div class="section-more">${hits.length} 首</div>
      </div>
      ${hits.length ? `<div class="list-2col" id="homeSearchHitsBox">${firstHits.map((t, k) => songRow(t, t._idx != null ? t._idx : S.tracks.indexOf(t), undefined, k)).join('')}</div>`
                    : '<div class="search-hint">本地没有匹配（原名 / 译名 / 别名均可搜索）</div>'}
      <div class="section">
        <div class="section-title">在线结果</div>
        <div class="section-more">${on.songs.length ? on.songs.length + ' 首' : ''}</div>
      </div>
      ${onlineBody}`;
  }

  const hist = getSearchHist();
  const histBar = hist.length
    ? `<div class="search-hist">
        <span class="search-hist-label">最近</span>
        ${hist.map((h) => `<button class="search-pill" data-qhist="${esc(h)}">${esc(h)}</button>`).join('')}
        <button class="search-hist-clear" data-qhist-clear="1">清空</button>
      </div>`
    : '';

  if (!S.tracks.length) {
    return `${histBar}
      <div class="empty-state">
        <div class="empty-state-ico">${ico('disc')}</div>
        <div class="empty-state-title">曲库还是空的</div>
        <div class="empty-state-desc">扫描设备里的本地音乐，或粘贴歌单链接批量导入双语曲库</div>
        <div class="empty-state-acts">
          <button class="hero-btn pri" data-rescan="1">${ico('refresh', 'ico-xs')}<span>扫描本地音乐</span></button>
          <button class="hero-btn" data-go="import">${ico('download', 'ico-xs')}<span>批量导入</span></button>
        </div>
      </div>`;
  }

  const recent = [...S.tracks].sort((a, b) => b.id - a.id).slice(0, 12);
  const plShelf = S.playlists.length
    ? `<div class="section">
        <div class="section-title">我的歌单</div>
        <button class="section-link" type="button" data-go="playlists">查看全部 ${ico('chev-right', 'ico-xs')}</button>
      </div>
      <div class="hscroll">${S.playlists.slice(0, 10).map(_playlistCardHtml).join('')}</div>`
    : '';

  const previewLimit = 30;
  const viewAllBtn = S.tracks.length > previewLimit
    ? `<button class="view-all-btn" type="button" data-go="local">
        <span>查看全部 ${S.tracks.length} 首歌曲</span>
        ${ico('chev-right', 'ico-sm')}
      </button>`
    : '';

  return `
    ${histBar}
    ${_resumeHeroHtml()}

    <div class="quick-grid">
      <button class="quick-tile tone-red" data-go="local" type="button">
        <span class="quick-ico">${ico('disc')}</span>
        <span class="quick-text">
          <span class="quick-name">本地音乐</span>
          <span class="quick-count">${S.tracks.length} 首</span>
        </span>
      </button>
      <button class="quick-tile tone-amber" data-go="liked" type="button">
        <span class="quick-ico">${ico('heart-fill')}</span>
        <span class="quick-text">
          <span class="quick-name">我喜欢的</span>
          <span class="quick-count">${S.favs.size} 首</span>
        </span>
      </button>
      <button class="quick-tile tone-blue" data-go="recent" type="button">
        <span class="quick-ico">${ico('clock')}</span>
        <span class="quick-text">
          <span class="quick-name">最近播放</span>
          <span class="quick-count">${typeof getRecentPaths === 'function' ? getRecentPaths().length : 0} 首</span>
        </span>
      </button>
      <button class="quick-tile tone-green" data-go="playlists" type="button">
        <span class="quick-ico">${ico('playlist')}</span>
        <span class="quick-text">
          <span class="quick-name">歌单</span>
          <span class="quick-count">${S.playlists.length} 个</span>
        </span>
      </button>
    </div>

    <div class="section">
      <div class="section-title">最近添加</div>
      <button class="section-link" type="button" data-go="local">查看全部 ${ico('chev-right', 'ico-xs')}</button>
    </div>
    <div class="hscroll">${recent.map(cardHtml).join('')}</div>

    ${plShelf}

    <div class="section">
      <div class="section-title">全部歌曲</div>
      <div class="section-acts">
        <button class="playall" data-shuffle-all type="button">${ico('shuffle', 'ico-xs')}<span>随心听</span></button>
        <button class="playall pri" data-playall type="button">${ico('play', 'ico-xs')}<span>播放全部</span></button>
      </div>
    </div>
    <div class="list-2col">${S.tracks.slice(0, previewLimit).map((t, i) => songRow(t, i, undefined, i)).join('')}</div>
    ${viewAllBtn}`;
}

function homeTopBar() {
  const lufsLabel = S.normEnabled
    ? (S.normPreset === 'night' ? 'LUFS 夜间' : S.normPreset === 'boost' ? 'LUFS 增强' : 'LUFS -14')
    : '响度均衡关闭';
  const isDarkTheme = S.theme === 'dark' || S.theme === 'ryo-dark' || S.theme === 'anon-dark';
  const isCharaTheme = S.theme === 'ryo' || S.theme === 'ryo-dark' || S.theme === 'anon' || S.theme === 'anon-dark';
  const themeIco = isCharaTheme ? (isDarkTheme ? 'sun' : 'moon') : 'sparkle';
  const themeTitle = '切换外观主题（当前：' + (THEME_LABELS[S.theme] || '浅色') + '）';
  return `<div class="home-topbar">
    <div class="home-topbar-left">
      <div class="home-title-row">
        <img class="ryo-brand-ico" src="img/ryo/ryo-home.webp" alt="" aria-hidden="true">
        <img class="anon-brand-ico" src="img/anon/anon-home.webp" alt="" aria-hidden="true">
        <h1 class="h1">${_homeGreeting()}</h1>
      </div>
      <div class="sub">本地 ${S.tracks.length} 首 · 喜欢 ${S.favs.size} 首 · ${S.playlists.length} 个歌单</div>
    </div>
    <div class="home-topbar-acts">
      <button class="lufs-pill${S.normEnabled ? ' on' : ''}" type="button" data-go="settings" aria-label="音量平衡设置">
        ${ico('wave', 'ico-xs')}<span>${lufsLabel}</span>
      </button>
      <button class="touch-btn home-theme-btn" type="button" data-quick-theme="1" aria-label="${themeTitle}" title="${themeTitle}">
        ${ico(themeIco)}
      </button>
      <button class="touch-btn home-gear-btn" type="button" data-go="settings" aria-label="设置" title="设置">
        ${ico('settings')}
      </button>
    </div>
  </div>`;
}

function viewHome() {
  return `<div class="page-shell">${homeTopBar()}${searchBar()}<div id="homeBody">${homeBodyHtml()}</div></div>`;
}

function updateHomeBody() {
  const hb = document.getElementById('homeBody');
  const qc = document.getElementById('qClear');
  if (qc) qc.style.display = S.q ? 'inline-flex' : 'none';
  if (hb) {
    hb.innerHTML = homeBodyHtml();
    paintCovers(hb);
    mountHomeSearchChunked();
  } else {
    render();
  }
}

function cardHtml(t) {
  const idx = t._idx != null ? t._idx : S.tracks.indexOf(t);
  return `<button class="card" data-song="${idx}" type="button">
    <div class="card-cover" data-cover="${idx}"></div>
    <div class="card-title">${esc(t.title || '未知标题')}</div>
    <div class="card-sub">${esc(t.artist || '未知艺人')}</div>
  </button>`;
}

function onlineRow(sg) {
  return `<div class="row" data-osong="${esc(sg.id)}">
    <div class="row-cover"${bgCoverStyle(sg.cover)}></div>
    <div class="row-main">
      <div class="row-title"><span class="row-title-txt">${esc(sg.name)}</span></div>
      <div class="row-sub">${esc(sg.artist || '未知艺人')} · ${fmt(sg.duration)}</div>
    </div>
    <span class="tag-online">在线</span>
  </div>`;
}

function searchBar() {
  return `<div class="searchbar">
    <span class="search-ico">${ico('search', 'ico-sm')}</span>
    <input id="q" type="search" placeholder="搜索本地歌曲 / 歌手 / 译名" value="${esc(S.q)}">
    <button class="q-clear" id="qClear" type="button" aria-label="清空搜索" style="display:${S.q ? 'inline-flex' : 'none'}">${ico('close', 'ico-xs')}</button>
    <button class="q-go" id="qGo" type="button">搜在线</button>
  </div>`;
}

/* ---------------- 在线搜索 ---------------- */
let onlineTimer = null;

function scheduleOnlineSearch() {
  clearTimeout(onlineTimer);
  onlineTimer = setTimeout(doOnlineSearch, 450);
}

async function doOnlineSearch() {
  const kw = S.q.trim();
  if (!kw) { S.online = { q: '', loading: false, songs: [], err: '' }; updateHomeBody(); return; }
  pushSearchHist(kw);
  if (S.online.q === kw && !S.online.err && S.online.songs.length) { updateHomeBody(); return; }
  S.online = { q: kw, loading: true, songs: [], err: '' };
  updateHomeBody();
  try {
    if (!window.neta) throw new Error('离线模式');
    const songs = await window.neta.searchSongs(kw, 12);
    if (S.q.trim() !== kw) return;
    S.online = { q: kw, loading: false, songs: songs, err: '' };
  } catch (e) {
    S.online = { q: kw, loading: false, songs: [], err: '在线搜索失败：' + (e.message || e) };
  }
  updateHomeBody();
}