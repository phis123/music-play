/**
 * library/search.js — 首页仪表盘 + 实时搜索（本地过滤 + 网易云在线歌曲/声音）与试听下载入口
 */
import { $, $$, cleanTitle, esc, fmtDur, fmtPlays, ico, safeCssUrl } from '../core/dom.js'
import { getActiveTrack, getTrackByPath, getTrackIndex, state, upsertTrackSorted } from '../core/state.js'
import { getPlaylists, getRecent, getSearchHist, pushSearchHist } from '../core/store.js'
import { observeCovers } from './cover.js'
import { invalidateHealthCache } from './health.js'
import { rescan } from './scan.js'
import { trackRowHtml } from '../views/lists.js'
import { normKey } from '../views/sheet.js'
import { render } from '../views/router.js'


/* ---------------- 状态 ---------------- */
export const search = {
  kw: '',
  tab: 'song',
  loading: false,
  songs: [],
  voices: [],
  song: null,
  err: '',
  playingVoiceId: null,
  downloading: {},
}

export function matchLocalTrack(t, kw) {
  const k = normKey(kw)
  if (!k) return true
  if (t._searchHay == null) {
    t._searchHay = normKey([t.title, t.artist, t.album, String(t.path || '').split(/[\\/]/).pop()].join(' '))
  }
  return t._searchHay.includes(k)
}

export function filterLocalTracks(list, kw) {
  const src = Array.isArray(list) ? list : []
  const k = normKey(kw)
  if (!k) return src.slice()
  const out = []
  for (let i = 0; i < src.length; i++) {
    const t = src[i]
    if (!t) continue
    if (t._searchHay == null) {
      t._searchHay = normKey([t.title, t.artist, t.album, String(t.path || '').split(/[\\/]/).pop()].join(' '))
    }
    if (t._searchHay.includes(k)) out.push(t)
  }
  return out
}


function greetingText() {
  const h = new Date().getHours()
  if (h < 6) return '夜深了'
  if (h < 12) return '早上好'
  if (h < 18) return '下午好'
  return '晚上好'
}


function homeDashboardHtml() {
  const total = state.tracks.length
  const measured = state.tracks.filter((x) => !!(x && x.loudnessMeasured)).length
  const presetMap = { standard: '-14 LUFS', night: '-17 LUFS', boost: '-12 LUFS' }
  const normLabel = state.normEnabled
    ? (state.libraryLoading && !total
      ? `响度均衡 ${presetMap[state.normPreset] || '-14 LUFS'} · 扫描中…`
      : `响度均衡 ${presetMap[state.normPreset] || '-14 LUFS'} · 已测 ${measured}/${total}`)
    : '响度均衡已关闭'

  const headerHtml = `
    <div class="home-header">
      <div>
        <h1 class="home-greeting">${greetingText()}</h1>
        <div class="home-meta">${state.libraryLoading && !total ? '正在扫描本地曲库…' : `本地曲库共 <span class="tnum">${total}</span> 首曲目`}</div>
      </div>
      <button class="lufs-pill${state.normEnabled ? ' is-on' : ''}" data-home-nav="#/settings" title="前往响度平衡设置">
        ${ico('wave', 'ic--xs')}
        <span class="tnum">${normLabel}</span>
      </button>
    </div>`

  if (!total) {
    if (state.libraryLoading) {
      return headerHtml + `
        <div class="empty-state is-loading">
          <div class="empty-medallion">${ico('disc', 'ic--lg')}</div>
          <div class="empty-title">正在加载本地曲库…</div>
          <div class="empty-desc">正在后台扫描本地音乐目录，曲目加载完成后会自动显示</div>
        </div>`
    }
    return headerHtml + `
      <div class="empty-state">
        <div class="empty-medallion">${ico('disc', 'ic--lg')}</div>
        <div class="empty-title">曲库还是空的</div>
        <div class="empty-desc">选择一个本地音乐文件夹，或通过上方搜索与「批量导入」构建你的离线曲库</div>
        <div class="empty-acts">
          <button class="btn-sm primary" data-home-pickfolder="1">${ico('folder', 'ic--xs')}<span>选择音乐目录</span></button>
          <button class="btn-sm" data-home-nav="#/import">${ico('import', 'ic--xs')}<span>批量导入歌单</span></button>
        </div>
      </div>`
  }

  const recent = getRecent()
  const curTrack = typeof getActiveTrack === 'function' ? getActiveTrack() : (state.cur >= 0 ? state.tracks[state.cur] : null)
  const resumeTrack = curTrack || (recent[0] ? (getTrackByPath(recent[0].path) || recent[0]) : state.tracks[0])
  const resumeIdx = resumeTrack ? getTrackIndex(resumeTrack.path) : -1

  const heroHtml = resumeTrack ? `
    <div class="home-hero">
      <div class="hero-resume">
        <div class="hero-resume-cov cover-box" ${resumeIdx >= 0 ? `data-rowcov="${resumeIdx}"` : ''}>
          ${resumeIdx < 0 ? ico('disc', 'ic--lg') : ''}
        </div>
        <div class="hero-resume-info">
          <div class="hero-resume-eyebrow">${curTrack ? '正在播放' : '继续聆听'}</div>
          <div class="hero-resume-title">${esc(cleanTitle(resumeTrack.title))}</div>
          <div class="hero-resume-sub">
            <span>${esc(resumeTrack.artist || '未知艺人')}</span>
            ${resumeTrack.bitrate ? `<span class="tnum">· ${resumeTrack.bitrate}k</span>` : ''}
            ${resumeTrack.hasLrc ? '<span class="badge">双语词</span>' : ''}
          </div>
          <div class="hero-resume-acts">
            <button class="btn-sm primary" data-home-resume="1">${ico('play', 'ic--xs ic--solid')}<span>${curTrack ? '继续播放' : '立即播放'}</span></button>
            <button class="btn-sm" data-home-lyrics="1">${ico('lyrics', 'ic--xs')}<span>沉浸歌词</span></button>
          </div>
        </div>
      </div>
      <div class="hero-quick-grid">
        <button class="quick-tile" data-home-nav="#/liked">
          <span class="quick-tile-ic is-accent">${ico('heart-fill', 'ic--sm')}</span>
          <span class="quick-tile-main">
            <span class="quick-tile-title">我喜欢的音乐</span>
            <span class="quick-tile-sub">同步本地收藏夹</span>
          </span>
          ${ico('chev-right', 'ic--xs')}
        </button>
        <button class="quick-tile" data-home-nav="#/local">
          <span class="quick-tile-ic">${ico('disc', 'ic--sm')}</span>
          <span class="quick-tile-main">
            <span class="quick-tile-title">全部本地音乐</span>
            <span class="quick-tile-sub tnum">${total} 首曲目</span>
          </span>
          ${ico('chev-right', 'ic--xs')}
        </button>
        <button class="quick-tile" data-home-nav="#/import">
          <span class="quick-tile-ic">${ico('import', 'ic--sm')}</span>
          <span class="quick-tile-main">
            <span class="quick-tile-title">批量导入歌单</span>
            <span class="quick-tile-sub">智能匹配高音质声源</span>
          </span>
          ${ico('chev-right', 'ic--xs')}
        </button>
        <button class="quick-tile" data-home-nav="#/health">
          <span class="quick-tile-ic">${ico('health', 'ic--sm')}</span>
          <span class="quick-tile-main">
            <span class="quick-tile-title">曲库体检与补全</span>
            <span class="quick-tile-sub">歌词与封面一键修复</span>
          </span>
          ${ico('chev-right', 'ic--xs')}
        </button>
      </div>
    </div>` : ''

  const recentCards = recent.slice(0, 8).map((r) => {
    const t = getTrackByPath(r.path) || r
    const idx = getTrackIndex(t.path)
    return `
      <div class="media-card" data-home-playpath="${esc(t.path)}">
        <div class="media-card-art cover-box" ${idx >= 0 ? `data-rowcov="${idx}"` : ''}>
          ${idx < 0 ? ico('disc', 'ic--lg') : ''}
          <span class="card-play-fab">${ico('play', 'ic--sm ic--solid')}</span>
        </div>
        <div class="media-card-title">${esc(cleanTitle(t.title))}</div>
        <div class="media-card-sub">${esc(t.artist || '未知艺人')}</div>
      </div>`
  }).join('')

  const recentSec = recent.length ? `
    <section class="home-sec">
      <div class="home-sec-head">
        <h2 class="home-sec-title">最近常听</h2>
        <button class="btn-ghost" data-home-nav="#/recent"><span>查看全部</span>${ico('chev-right', 'ic--xs')}</button>
      </div>
      <div class="card-grid">${recentCards}</div>
    </section>` : ''

  const playlists = getPlaylists()
  const plCards = playlists.slice(0, 8).map((p) => {
    const first = p.tracks && p.tracks[0]
    const covIdx = first ? getTrackIndex(first.path) : -1
    return `
      <div class="media-card" data-home-nav="#/playlist/${esc(p.id)}">
        <div class="media-card-art cover-box" ${covIdx >= 0 ? `data-rowcov="${covIdx}"` : ''}>
          ${covIdx < 0 ? ico('playlist', 'ic--lg') : ''}
          <span class="card-play-fab">${ico('play', 'ic--sm ic--solid')}</span>
        </div>
        <div class="media-card-title">${esc(p.name)}</div>
        <div class="media-card-sub tnum">${p.tracks.length} 首曲目</div>
      </div>`
  }).join('')

  const plSec = playlists.length ? `
    <section class="home-sec">
      <div class="home-sec-head">
        <h2 class="home-sec-title">自建歌单</h2>
      </div>
      <div class="card-grid">${plCards}</div>
    </section>` : ''

  const localSample = !recent.length ? `
    <section class="home-sec">
      <div class="home-sec-head">
        <h2 class="home-sec-title">本地曲库精选</h2>
        <button class="btn-ghost" data-home-nav="#/local"><span>全部歌曲</span>${ico('chev-right', 'ic--xs')}</button>
      </div>
      <div class="tracklist">${state.tracks.slice(0, 8).map((t, i) => trackRowHtml(t, i, i + 1)).join('')}</div>
    </section>` : ''

  return `<div class="home-dash">${headerHtml}${heroHtml}${recentSec}${plSec}${localSample}</div>`
}


export function viewSearchBody() {
  const kw = String(search.kw || '').trim()
  if (!kw && !search.loading && !search.err && !search.songs.length && !search.voices.length && !search.song) {
    return homeDashboardHtml()
  }

  const localHits = kw ? filterLocalTracks(state.tracks, kw) : []
  const localSec = kw
    ? `<div class="result-head" style="margin-top:10px">
         <span class="result-title">本地曲库匹配 (${localHits.length})</span>
       </div>
       ${localHits.length
         ? `<div class="tracklist" style="margin-bottom:16px">${localHits.slice(0, 12).map((t, i) => trackRowHtml(t, getTrackIndex(t.path), i + 1)).join('')}</div>`
         : `<div class="search-hint" style="padding:12px 0">本地曲库无匹配</div>`}`
    : ''

  if (search.loading) return localSec + `<div class="search-hint">正在搜索网易云曲库…</div>`
  if (search.err) return localSec + `<div class="search-hint" style="color:var(--accent)">${esc(search.err)}</div>`

  if (search.tab === 'voice') {
    if (!search.voices.length) return localSec + `<div class="search-hint">按回车或点「搜在线」，查找网易云播客里的声音</div>`
    return localSec + voiceListHtml()
  }

  if (search.song) {
    return `
      <div class="result-head">
        <button id="btnBackSongs" class="btn-ghost">${ico('back', 'ic--xs')}<span>返回歌曲列表</span></button>
        <span class="result-title">《${esc(search.song.name)}》的相关声音</span>
      </div>
      ${search.voices.length ? voiceListHtml() : `<div class="search-hint">没找到匹配的声音</div>`}`
  }

  if (!search.songs.length) return localSec + `<div class="search-hint">按回车或点「搜在线」查找网易云在线歌曲</div>`

  const rows = search.songs.map((s, i) => {
    const safeCov = safeCssUrl(s.cover)
    return `
    <div class="song-row" data-song="${i}">
      <div class="cov cover-box"${safeCov ? ` style="background-image:url(&quot;${esc(safeCov)}&quot;)"` : ''}></div>
      <div class="s-main">
        <div class="s-name">${esc(s.name)}${s.fee === 1 ? '<span class="vip">VIP</span>' : ''}</div>
        <div class="s-sub">${esc(s.artist || '未知艺人')}${s.album ? ' · ' + esc(s.album) : ''}</div>
      </div>
      <div class="s-dur tnum">${fmtDur(s.duration)}</div>
      <button class="btn-sm" data-pick="${i}">找声音</button>
    </div>`
  }).join('')
  return localSec + `<div class="result-head"><span class="result-title">在线搜索结果 (${search.songs.length})</span></div><div class="songlist">${rows}</div>`
}


export function voiceListHtml() {
  const rows = search.voices.map((v, i) => {
    const dl = search.downloading[v.voiceId]
    const playing = search.playingVoiceId === v.voiceId
    const safeCov = safeCssUrl(v.cover)
    return `
      <div class="voice-row">
        <div class="v-cov cover-box"${safeCov ? ` style="background-image:url(&quot;${esc(safeCov)}&quot;)"` : ''}></div>
        <div class="v-main">
          <div class="v-title">${esc(v.title || '(无标题)')}</div>
          <div class="v-sub">${esc(v.radio || '未知电台')} · <span class="tnum">${fmtDur(v.duration)}</span> · <span class="tnum">${esc(fmtPlays(v.plays))}</span>播放</div>
        </div>
        <button class="btn-sm" data-preview="${i}">${ico(playing ? 'pause' : 'play', 'ic--xs ic--solid')}<span>${playing ? '停止' : '试听'}</span></button>
        <button class="btn-sm primary" data-download="${i}" ${dl && dl !== '失败' ? 'disabled' : ''}>${dl || '下载'}</button>
      </div>`
  }).join('')
  return `<div class="voicelist">${rows}</div>`
}


export function viewHome() {
  const kw = String(search.kw || '').trim()
  const tabs = ['song', 'voice'].map((t) => {
    const label = t === 'song' ? '在线歌曲' : '播客声音'
    return `<button class="tab ${search.tab === t ? 'active' : ''}" data-tab="${t}">${label}</button>`
  }).join('')
  const hist = getSearchHist()
  const histHtml = hist.length
    ? `<div class="search-hist" id="searchHistBar">
        <span class="search-hist-lbl">最近搜索</span>
        ${hist.map((h) => `<button class="search-pill" data-qhist="${esc(h)}">${esc(h)}</button>`).join('')}
        <button class="btn-ghost search-hist-clear" data-qhist-clear="1">清空</button>
      </div>`
    : '<div id="searchHistBar"></div>'

  const showSearchTabs = !!(kw || search.songs.length || search.voices.length || search.song || search.loading || search.err)

  return `
    <div class="home">
      <div class="search-wrap">
        <label class="search-box">
          ${ico('search', 'ic--sm')}
          <input id="searchInput" type="search" placeholder="搜索本地曲库 / 网易云歌曲与播客声音…"
                 value="${esc(search.kw)}">
          <button id="btnSearch">搜在线</button>
        </label>
      </div>
      ${histHtml}
      <div class="search-tabs${showSearchTabs ? '' : ' hidden'}">${tabs}</div>
      <div id="homeSearchBody">${viewSearchBody()}</div>
    </div>`
}


export function updateHomeSearchBody() {
  const box = $('#homeSearchBody')
  if (!box) { render(); return }
  const kw = String(search.kw || '').trim()
  const showTabs = !!(kw || search.songs.length || search.voices.length || search.song || search.loading || search.err)
  document.querySelector('.search-tabs')?.classList.toggle('hidden', !showTabs)
  box.innerHTML = viewSearchBody()
  bindHomeBodyEvents()
  observeCovers(box)
}


export function bindHomeBodyEvents() {
  $$('#homeSearchBody [data-pick]').forEach((el) => el.addEventListener('click', (e) => {
    e.stopPropagation()
    pickSong(+el.dataset.pick)
  }))
  $$('#homeSearchBody .song-row').forEach((el) => el.addEventListener('click', () => pickSong(+el.dataset.song)))
  $$('#homeSearchBody [data-preview]').forEach((el) => el.addEventListener('click', () => togglePreview(+el.dataset.preview)))
  $$('#homeSearchBody [data-download]').forEach((el) => el.addEventListener('click', () => doDownload(+el.dataset.download)))
  $('#btnBackSongs')?.addEventListener('click', () => { search.song = null; search.voices = []; updateHomeSearchBody() })
}


export async function doSearch(explicitKw) {
  const kw = String(explicitKw != null ? explicitKw : ($('#searchInput')?.value || search.kw || '')).trim()
  if (!kw) return
  search.kw = kw
  const gs = $('#globalSearch')
  if (gs && gs.value !== kw) gs.value = kw
  pushSearchHist(kw)
  search.err = ''
  search.songs = []
  search.voices = []
  search.song = null
  search.playingVoiceId = null
  search.loading = true
  updateHomeSearchBody()
  try {
    if (search.tab === 'song') search.songs = await window.api.searchSongs(kw)
    else search.voices = await window.api.searchVoices(kw)
  } catch (e) {
    search.err = '搜索失败：' + (e.message || e)
  }
  search.loading = false
  updateHomeSearchBody()
}


export async function pickSong(idx) {
  const song = search.songs[idx]
  if (!song) return
  search.song = song
  search.voices = []
  search.loading = true
  render()
  try {
    search.voices = await window.api.searchVoices({ name: song.name, artist: song.artist, duration: song.duration })
  } catch (e) {
    search.err = '声音搜索失败：' + (e.message || e)
  }
  search.loading = false
  render()
}


export function stopPreview() {
  const a = $('#previewAudio')
  if (!a) return
  try { a.pause() } catch { }
  try { a.removeAttribute('src'); a.load() } catch { }
  search.playingVoiceId = null
}


export async function togglePreview(idx) {
  const v = search.voices[idx]
  if (!v) return
  const a = $('#previewAudio')
  if (search.playingVoiceId === v.voiceId) {
    stopPreview()
    render()
    return
  }
  try {
    const url = await window.api.preview(v.mainTrackId)
    if (!url) { search.err = '拿不到试听地址'; render(); return }
    stopPreview()
    a.src = url
    await a.play()
    search.playingVoiceId = v.voiceId
  } catch (e) {
    search.err = '试听失败：' + (e.message || e)
  }
  render()
}


export async function doDownload(idx) {
  const v = search.voices[idx]
  if (!v) return
  const viewEl = $('#view')
  const savedScroll = viewEl ? viewEl.scrollTop : 0
  search.downloading[v.voiceId] = '下载中…'
  updateHomeSearchBody()
  if (viewEl) viewEl.scrollTop = savedScroll
  try {
    const r = await window.api.downloadVoice({ voice: v, song: search.song || { name: v.title } })
    const kb = r && r.br ? Math.round(r.br / 1000) : 0
    search.downloading[v.voiceId] = kb ? `已保存 ${kb}k` : '已保存'
    if (r && r.track && r.track.path) {
      upsertTrackSorted(r.track)
      invalidateHealthCache()
    } else {
      try { await rescan(false) } catch { }
    }
  } catch (e) {
    search.downloading[v.voiceId] = '失败'
    search.err = '下载失败：' + (e.message || e)
  }
  const endScroll = viewEl ? viewEl.scrollTop : savedScroll
  updateHomeSearchBody()
  if (viewEl) viewEl.scrollTop = endScroll
}