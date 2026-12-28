/**
 * views/lists.js — 列表类视图（歌单/喜欢/最近/本地）与行渲染、行内动作
 */
import { $, $$, audio, cleanTitle, esc, fmt, ico } from '../core/dom.js'
import { getActiveTrack, getTrackByPath, getTrackIndex, setTracks, state } from '../core/state.js'
import { FAV_DIR, favSet, getPlaylists, getRecent, isFav, saveFavSet, savePlaylists } from '../core/store.js'
import { askConfirm, askText, toast } from '../core/ui.js'
import { getSongChunkToken, nextSongChunkToken } from '../core/nav.js'
import { observeCovers } from '../library/cover.js'
import { filterLocalTracks, updateHomeSearchBody } from '../library/search.js'
import { pruneDeletedPathFromQueue } from '../player/queue.js'
import { render } from './router.js'


export function renderSidebar() {
  const el = document.getElementById('plList')
  if (!el) return
  el.innerHTML = getPlaylists().map((p) =>
    `<a class="nav-item" data-route="#/playlist/${p.id}" data-tooltip="${esc(p.name)}">${ico('playlist', 'ic--sm')}` +
    `<span class="pl-name">${esc(p.name)}</span><span class="pl-n tnum">${p.tracks.length}</span></a>`
  ).join('')
  el.querySelectorAll('.nav-item').forEach((a) => {
    a.addEventListener('click', () => { location.hash = a.dataset.route })
  })
  $$('.nav-item').forEach((el2) => el2.classList.toggle('active', el2.dataset.route === location.hash))
}


export function patchSidebarPlaylistCount(plId, count) {
  const el = document.querySelector(`#plList .nav-item[data-route="#/playlist/${plId}"] .pl-n`)
  if (el) {
    el.textContent = String(count)
    return true
  }
  renderSidebar()
  return false
}


export function closeAddMenu() {
  document.getElementById('addMenu')?.remove()
}

export function openAddMenu(t, anchor) {
  closeAddMenu()
  const list = getPlaylists()
  const menu = document.createElement('div')
  menu.id = 'addMenu'
  menu.className = 'add-menu'
  menu.innerHTML = '<div class="am-title">加入歌单</div>' +
    list.map((p) => `<button data-pl="${p.id}"><span>${esc(p.name)}</span><span class="am-n tnum">${p.tracks.length}</span></button>`).join('') +
    `<button data-pl-new="1" class="am-new">${ico('plus', 'ic--xs')}<span>新建歌单</span></button>`
  document.body.appendChild(menu)
  const r = anchor.getBoundingClientRect()
  menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 230)) + 'px'
  menu.style.top = Math.min(r.bottom + 6, window.innerHeight - 200) + 'px'
  menu.addEventListener('click', async (e) => {
    e.stopPropagation()
    const b = e.target.closest('button')
    if (!b) return
    if (b.dataset.plNew) {
      const name = await askText('新建歌单', '新歌单')
      if (!name) return
      const v = getPlaylists()
      v.push({ id: String(Date.now()), name, tracks: [] })
      savePlaylists(v)
      closeAddMenu()
      renderSidebar()
      return
    }
    const v = getPlaylists()
    const pl = v.find((x) => x.id === b.dataset.pl)
    if (!pl) return
    const added = !pl.tracks.some((x) => x.path === t.path)
    if (added) {
      pl.tracks.push({ path: t.path, title: t.title, artist: t.artist, duration: t.duration })
    }
    savePlaylists(v)
    closeAddMenu()
    patchSidebarPlaylistCount(pl.id, pl.tracks.length)
    if (added && location.hash === `#/playlist/${pl.id}`) {
      if (pl.tracks.length === 1) {
        render()
      } else {
        const base = currentListBaseTracks()
        const subEl = document.querySelector('#view .hero-sub')
        if (subEl) subEl.textContent = `共 ${pl.tracks.length} 首${totalDurStr(base)}`
        updateListBody()
      }
    }
  })
  setTimeout(() => document.addEventListener('click', closeAddMenu, { once: true }), 0)
}


export function totalDurStr(list) {
  const sec = (list || []).reduce((acc, t) => acc + (+(t && t.duration) || 0), 0)
  const mins = Math.round(sec / 60)
  return mins > 0 ? ` · 约 ${mins} 分钟` : ''
}


const _zhCnCollator = (typeof Intl !== 'undefined' && Intl.Collator) ? new Intl.Collator('zh-CN') : null

export function filterAndSortTracks(list) {
  const kw = (state.listFilter || '').trim()
  let out = kw
    ? (typeof filterLocalTracks === 'function' ? filterLocalTracks(list, kw) : (list || []).slice())
    : (list || []).slice()
  const st = state.listSort || 'default'
  if (st === 'title') {
    for (let i = 0; i < out.length; i++) {
      const t = out[i]
      if (t && t._cleanTitle == null) t._cleanTitle = cleanTitle(t.title)
    }
    out.sort((a, b) => {
      const sa = a && a._cleanTitle != null ? a._cleanTitle : cleanTitle(a && a.title)
      const sb = b && b._cleanTitle != null ? b._cleanTitle : cleanTitle(b && b.title)
      return _zhCnCollator ? _zhCnCollator.compare(sa, sb) : sa.localeCompare(sb, 'zh-CN')
    })
  } else if (st === 'artist') {
    out.sort((a, b) => {
      const sa = String(a.artist || '')
      const sb = String(b.artist || '')
      return _zhCnCollator ? _zhCnCollator.compare(sa, sb) : sa.localeCompare(sb, 'zh-CN')
    })
  } else if (st === 'duration') {
    out.sort((a, b) => (+(b.duration || 0)) - (+(a.duration || 0)))
  } else if (st === 'bitrate') {
    out.sort((a, b) => (+(b.bitrate || 0)) - (+(a.bitrate || 0)))
  }
  return out
}


export function heroCardHtml({ title, sub, firstTrack, actsHtml }) {
  const covIdx = firstTrack ? getTrackIndex(firstTrack.path) : -1
  return `<div class="hero-card">
    <div class="hero-cover cover-box" ${covIdx >= 0 ? `data-rowcov="${covIdx}"` : ''}>${covIdx < 0 ? ico('disc', 'ic--lg') : ''}</div>
    <div class="hero-main">
      <div class="hero-title">${esc(title)}</div>
      <div class="hero-sub">${esc(sub)}</div>
      <div class="hero-acts">${actsHtml || ''}</div>
    </div>
  </div>`
}


export function listToolbarHtml() {
  const st = state.listSort || 'default'
  const sorts = [
    ['default', '默认'],
    ['title', '歌名'],
    ['artist', '歌手'],
    ['duration', '时长'],
    ['bitrate', '音质'],
  ]
  return `<div class="list-toolbar">
    <div class="list-filter">
      ${ico('search', 'ic--sm')}
      <input id="listFilterInput" type="search" placeholder="在当前列表中筛选歌名/歌手…" value="${esc(state.listFilter)}">
    </div>
    <div class="list-sorts">
      ${sorts.map(([k, lbl]) => `<button class="sort-pill${st === k ? ' on' : ''}" data-sort="${k}">${lbl}</button>`).join('')}
    </div>
  </div>`
}


export function currentListBaseTracks() {
  const hash = location.hash || '#/local'
  if (hash === '#/liked') return favTracks()
  if (hash === '#/recent') {
    return getRecent().map((r) => getTrackByPath(r.path) || r)
  }
  if (hash.startsWith('#/playlist/')) {
    const pl = getPlaylists().find((p) => p.id === hash.split('/').pop())
    return pl ? pl.tracks.map((r) => getTrackByPath(r.path) || r) : []
  }
  return state.tracks
}


const LIST_FIRST_CHUNK = 40
const LIST_NEXT_CHUNK = 50
const LIST_FRAME_BUDGET_MS = 12
let _pendingListRows = []
let _pendingListIsPlaylist = false
let _listMountedOffset = 0

function renderListSliceHtml(slice, startOffset, isPlaylist) {
  const paused = !audio || audio.paused
  const activeTrack = typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
  const activePath = activeTrack ? activeTrack.path : ''
  if (isPlaylist) {
    return slice.map((t, k) => {
      const idx = getTrackIndex(t.path)
      const isCur = !!(activePath && t.path === activePath)
      const eq = isCur ? `<span class="eq-bars${paused ? ' paused' : ''}"><i></i><i></i><i></i></span>` : ''
      return `<div class="track-row${isCur ? ' active' : ''}" data-path="${esc(t.path)}" ${idx >= 0 ? `data-i="${idx}"` : ''}>
        <div class="idx"><span class="idx-num tnum">${startOffset + k + 1}</span><span class="idx-play">${ico('play', 'ic--xs ic--solid')}</span></div>
        <div class="cov cover-box" ${idx >= 0 ? `data-rowcov="${idx}"` : ''}></div>
        <div class="tt">${eq}<span class="tt-text">${esc(cleanTitle(t.title))}</span></div>
        <div class="ar">${esc(t.artist || '未知艺人')}</div>
        <div class="du tnum">${fmt(t.duration || 0)}</div>
        <div class="row-acts">
          ${idx >= 0 ? `<button class="act" data-qnext="${idx}" title="下一首播放">${ico('qnext', 'ic--sm')}</button>` : ''}
          <button class="act del" data-plrm-path="${esc(t.path)}" title="移出歌单">${ico('close', 'ic--sm')}</button>
        </div>
      </div>`
    }).join('')
  }
  return slice.map((t, k) => {
    const idx = getTrackIndex(t.path)
    if (idx >= 0) return trackRowHtml(state.tracks[idx], idx, startOffset + k + 1)
    const isCur = !!(activePath && t.path === activePath)
    const eq = isCur ? `<span class="eq-bars${paused ? ' paused' : ''}"><i></i><i></i><i></i></span>` : ''
    return `<div class="track-row${isCur ? ' active' : ''}" data-path="${esc(t.path)}">
      <div class="idx"><span class="idx-num tnum">${startOffset + k + 1}</span><span class="idx-play">${ico('play', 'ic--xs ic--solid')}</span></div>
      <div class="cov cover-box"></div>
      <div class="tt">${eq}<span class="tt-text">${esc(cleanTitle(t.title))}</span></div>
      <div class="ar">${esc(t.artist || '未知艺人')}</div>
      <div class="du tnum">${fmt(t.duration || 0)}</div>
      <div class="row-acts"></div>
    </div>`
  }).join('')
}


export function renderCurrentListRowsHtml() {
  const hash = location.hash || '#/local'
  const base = currentListBaseTracks()
  const shown = filterAndSortTracks(base)
  const isPlaylist = hash.startsWith('#/playlist/')
  state.shownTracks = shown
  _pendingListRows = shown
  _pendingListIsPlaylist = isPlaylist
  if (!shown.length) {
    _listMountedOffset = 0
    return `<div class="search-hint">没有符合筛选条件的歌曲</div>`
  }
  const firstSlice = shown.slice(0, LIST_FIRST_CHUNK)
  _listMountedOffset = firstSlice.length
  return `<div class="tracklist" id="deskTrackList">${renderListSliceHtml(firstSlice, 0, isPlaylist)}</div>`
}


export async function mountListRowsChunked() {
  const token = nextSongChunkToken()
  const isPlaylist = _pendingListIsPlaylist
  if (!_pendingListRows || _pendingListRows.length <= _listMountedOffset) return
  await new Promise((resolve) => requestAnimationFrame(resolve))
  if (token !== getSongChunkToken()) return
  let deadline = performance.now() + LIST_FRAME_BUDGET_MS
  while (_listMountedOffset < _pendingListRows.length) {
    if (token !== getSongChunkToken()) return
    const box = document.getElementById('deskTrackList')
    if (!box) return
    const start = _listMountedOffset
    const slice = _pendingListRows.slice(start, start + LIST_NEXT_CHUNK)
    if (!slice.length) break
    const prevCount = box.children ? box.children.length : 0
    box.insertAdjacentHTML('beforeend', renderListSliceHtml(slice, start, isPlaylist))
    observeCovers(box, prevCount)
    _listMountedOffset = start + slice.length
    if (_listMountedOffset < _pendingListRows.length && performance.now() >= deadline) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      deadline = performance.now() + LIST_FRAME_BUDGET_MS
    }
  }
}


export function removePlaylistTrackInView(pl, rmPath, rowEl) {
  const rmShownIdx = _pendingListRows.findIndex((x) => x && x.path === rmPath)
  state.shownTracks = (state.shownTracks || []).filter((x) => x && x.path !== rmPath)
  _pendingListRows = _pendingListRows.filter((x) => x && x.path !== rmPath)
  if (rmShownIdx >= 0 && rmShownIdx < _listMountedOffset) {
    _listMountedOffset = Math.max(0, _listMountedOffset - 1)
  }

  const base = pl.tracks.map((r) => getTrackByPath(r.path) || r)
  const subEl = document.querySelector('#view .hero-sub')
  if (subEl) subEl.textContent = `共 ${pl.tracks.length} 首${totalDurStr(base)}`

  if (!pl.tracks.length) {
    nextSongChunkToken()
    _listMountedOffset = 0
    document.querySelector('#view .list-toolbar')?.remove()
    const body = $('#listBody')
    const emptyHtml = `<div class="empty-state">
      <div class="empty-medallion">${ico('playlist', 'ic--lg')}</div>
      <div class="empty-title">这个歌单还没有歌曲</div>
      <div class="empty-desc">点击歌曲行右侧的加号按钮即可添加到此歌单</div>
    </div>`
    if (body) body.innerHTML = emptyHtml
    else render()
    return
  }

  const targetRow = rowEl || Array.from(document.querySelectorAll('#deskTrackList .track-row')).find((el) => el.dataset.path === rmPath)
  if (targetRow) {
    const idxNumEl = targetRow.querySelector('.idx-num')
    let nextNo = idxNumEl ? +idxNumEl.textContent : 1
    let sib = targetRow.nextElementSibling
    targetRow.remove()
    while (sib) {
      if (sib.classList && sib.classList.contains('track-row')) {
        const num = sib.querySelector('.idx-num')
        if (num) num.textContent = String(nextNo)
        nextNo++
      }
      sib = sib.nextElementSibling
    }
  }
  const listEl = document.getElementById('deskTrackList')
  if (listEl && !listEl.querySelector('.track-row') && !_pendingListRows.length) {
    const body = $('#listBody')
    if (body) body.innerHTML = '<div class="search-hint">没有符合筛选条件的歌曲</div>'
  }
}


export function updateListBody() {
  const box = $('#listBody')
  if (!box) { render(); return }
  box.innerHTML = renderCurrentListRowsHtml()
  $$('.sort-pill[data-sort]').forEach((el) => el.classList.toggle('on', el.dataset.sort === state.listSort))
  observeCovers(box)
  mountListRowsChunked()
}


export function bindListBodyEvents() {
  // 点击委托与封面视口懒加载已统一收口至 router.js 的 #view 委托与 observeCovers
}


export function viewPlaylist(id) {
  const pl = getPlaylists().find((p) => p.id === id)
  if (!pl) return viewEmpty('歌单不存在', '可能已被删除')
  const base = currentListBaseTracks()
  const hero = heroCardHtml({
    title: pl.name,
    sub: `共 ${pl.tracks.length} 首${totalDurStr(base)}`,
    firstTrack: base[0],
    actsHtml: `
      <button class="btn-sm primary" data-list-playall="1">${ico('play', 'ic--xs ic--solid')}<span>播放全部</span></button>
      <button class="btn-sm" data-list-shuffle="1">${ico('shuffle', 'ic--xs')}<span>随机播放</span></button>
      <button class="btn-sm" id="plRename">重命名</button>
      <button class="btn-sm" id="plDel">删除歌单</button>`,
  })
  if (!pl.tracks.length) {
    return hero + `<div class="empty-state">
      <div class="empty-medallion">${ico('playlist', 'ic--lg')}</div>
      <div class="empty-title">这个歌单还没有歌曲</div>
      <div class="empty-desc">点击歌曲行右侧的加号按钮即可添加到此歌单</div>
    </div>`
  }
  return hero + listToolbarHtml() + `<div id="listBody">${renderCurrentListRowsHtml()}</div>`
}


function syncHeartEl(el, on) {
  if (!el) return
  el.classList.toggle('on', !!on)
  const use = el.querySelector('use')
  if (use) use.setAttribute('href', on ? '#ico-heart-fill' : '#ico-heart')
}


export async function toggleFav(t) {
  if (!t || !t.path) return
  const set = favSet()
  const on = !set.has(t.path)
  const r = await window.api.fav({ filePath: t.path, on })
  if (!r || !r.ok) { toast('操作失败：' + ((r && r.reason) || '未知错误')); return }
  if (on) set.add(t.path); else set.delete(t.path)
  saveFavSet(set)

  const curTrack = typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
  const curPath = curTrack ? curTrack.path : ''
  let indicesShifted = false
  if (on && r.file && !getTrackByPath(r.file)) {
    state.tracks.push({ ...t, path: r.file })
    setTracks(state.tracks)
  } else if (!on) {
    const baseName = String(t.path).split(/[\\/]/).pop()
    const favSeg = '\\' + FAV_DIR + '\\'
    const rmIdx = state.tracks.findIndex((x) => x && x.path && x.path.includes(favSeg) && String(x.path).split(/[\\/]/).pop() === baseName)
    if (rmIdx >= 0) {
      const removedPath = state.tracks[rmIdx].path
      const nextTracks = state.tracks.filter((_, k) => k !== rmIdx)
      indicesShifted = rmIdx < nextTracks.length
      setTracks(nextTracks)
      state.cur = curPath ? getTrackIndex(curPath) : -1
      if (typeof pruneDeletedPathFromQueue === 'function') {
        pruneDeletedPathFromQueue(removedPath)
      }
    }
  }

  if (curPath && curPath === t.path) {
    syncHeartEl($('#pbFav'), on)
    syncHeartEl($('#lpFav'), on)
  }
  const idx = getTrackIndex(t.path)
  if (idx >= 0) {
    $$(`[data-fav="${idx}"]`).forEach((btn) => syncHeartEl(btn, on))
  }
  if (location.hash === '#/liked') {
    const list = favTracks()
    if (!list.length) render()
    else {
      const subEl = document.querySelector('.hero-sub')
      if (subEl) subEl.textContent = `共 ${list.length} 首${totalDurStr(list)} · ${state.root}\\${FAV_DIR}`
      updateListBody()
    }
  } else if (indicesShifted) {
    if ($('#listBody')) updateListBody()
    else if ($('#homeSearchBody')) updateHomeSearchBody()
    else if (document.querySelector('#view [data-i]')) render()
  }
}


export async function deletePlaylist(id) {
  const pl = getPlaylists().find((p) => p.id === id)
  if (!pl) return
  if (!(await askConfirm(`删除歌单「${pl.name}」？\n（只删歌单，不动音乐文件）`))) return
  const v = getPlaylists().filter((p) => p.id !== id)
  savePlaylists(v)
  renderSidebar()
  location.hash = '#/local'
  render()
}


/* ---------------- 我喜欢的音乐视图 ---------------- */
export function favTracks() {
  return state.tracks.filter((t) => t.path.includes('\\' + FAV_DIR + '\\'))
}

export function viewLiked() {
  const list = favTracks()
  const hero = heroCardHtml({
    title: '我喜欢的音乐',
    sub: `共 ${list.length} 首${totalDurStr(list)} · ${state.root}\\${FAV_DIR}`,
    firstTrack: list[0],
    actsHtml: `
      <button class="btn-sm primary" data-list-playall="1">${ico('play', 'ic--xs ic--solid')}<span>播放全部</span></button>
      <button class="btn-sm" data-list-shuffle="1">${ico('shuffle', 'ic--xs')}<span>随机播放</span></button>`,
  })
  if (!list.length) {
    if (state.libraryLoading) {
      return hero + `<div class="empty-state is-loading">
        <div class="empty-medallion">${ico('disc', 'ic--lg')}</div>
        <div class="empty-title">正在加载本地曲库…</div>
        <div class="empty-desc">正在后台扫描本地音乐目录，收藏曲目加载完成后会自动显示</div>
      </div>`
    }
    return hero + `<div class="empty-state">
      <div class="empty-medallion">${ico('heart', 'ic--lg')}</div>
      <div class="empty-title">还没有喜欢的歌曲</div>
      <div class="empty-desc">点击歌曲行右侧的红心收藏，文件会自动同步到「${FAV_DIR}」文件夹</div>
    </div>`
  }
  return hero + listToolbarHtml() + `<div id="listBody">${renderCurrentListRowsHtml()}</div>`
}


/* ---------------- 行模板（统一 SVG 动作按钮） ---------------- */
export function trackRowHtml(t, idx, no) {
  const isCur = state.cur === idx && idx >= 0
  const paused = !audio || audio.paused
  const eq = isCur ? `<span class="eq-bars${paused ? ' paused' : ''}"><i></i><i></i><i></i></span>` : ''
  const fav = isFav(t.path)
  return `
    <div class="track-row${isCur ? ' active' : ''}" data-i="${idx}" data-path="${esc(t.path)}">
      <div class="idx"><span class="idx-num tnum">${no != null ? no : idx + 1}</span><span class="idx-play">${ico('play', 'ic--xs ic--solid')}</span></div>
      <div class="cov cover-box" data-rowcov="${idx}"></div>
      <div class="tt">${eq}<span class="tt-text">${esc(cleanTitle(t.title))}</span>${t.hasLrc ? '<span class="badge">词</span>' : ''}${t.bitrate ? `<span class="badge kbps-badge tnum">${t.bitrate}k</span>` : ''}</div>
      <div class="ar">${esc(t.artist || '未知艺人')}</div>
      <div class="du tnum">${fmt(t.duration || 0)}</div>
      <div class="row-acts">
        <button class="act" data-qnext="${idx}" title="下一首播放">${ico('qnext', 'ic--sm')}</button>
        <button class="act${fav ? ' on' : ''}" data-fav="${idx}" title="喜欢">${ico(fav ? 'heart-fill' : 'heart', 'ic--sm')}</button>
        <button class="act" data-pladd="${idx}" title="加入歌单">${ico('plus', 'ic--sm')}</button>
        <button class="act del" data-del="${idx}" title="删除（移到回收站）">${ico('trash', 'ic--sm')}</button>
      </div>
    </div>`
}


export function viewRecent() {
  const list = getRecent()
  if (!list.length) return viewEmpty('最近播放', '播放过的歌会出现在这里（最多 30 首）')
  const base = currentListBaseTracks()
  const hero = heroCardHtml({
    title: '最近播放',
    sub: `最近 ${list.length} 首${totalDurStr(base)}`,
    firstTrack: base[0],
    actsHtml: `
      <button class="btn-sm primary" data-list-playall="1">${ico('play', 'ic--xs ic--solid')}<span>播放全部</span></button>
      <button class="btn-sm" data-list-shuffle="1">${ico('shuffle', 'ic--xs')}<span>随机播放</span></button>`,
  })
  return hero + listToolbarHtml() + `<div id="listBody">${renderCurrentListRowsHtml()}</div>`
}


export function viewLocal() {
  const list = state.tracks
  const hero = heroCardHtml({
    title: '本地音乐',
    sub: `共 ${list.length} 首${totalDurStr(list)} · 目录：${state.root || '未设置'}`,
    firstTrack: list[0],
    actsHtml: `
      <button class="btn-sm primary" data-list-playall="1">${ico('play', 'ic--xs ic--solid')}<span>播放全部</span></button>
      <button class="btn-sm" data-list-shuffle="1">${ico('shuffle', 'ic--xs')}<span>随机播放</span></button>
      <button id="btnRescan" class="btn-sm">${ico('refresh', 'ic--xs')}<span>刷新扫描</span></button>
      <button id="btnGoSettings" class="btn-sm">${ico('settings', 'ic--xs')}<span>目录与设置</span></button>`,
  })
  if (!list.length) {
    if (state.libraryLoading) {
      return hero + `<div class="empty-state is-loading">
        <div class="empty-medallion">${ico('disc', 'ic--lg')}</div>
        <div class="empty-title">正在扫描本地曲库…</div>
        <div class="empty-desc">正在后台扫描本地音乐目录，曲目加载完成后会自动显示</div>
      </div>`
    }
    return hero + `<div class="empty-state">
      <div class="empty-medallion">${ico('folder', 'ic--lg')}</div>
      <div class="empty-title">当前目录还没有音频文件</div>
      <div class="empty-desc">点击上方「目录与设置」切换音乐文件夹，或前往「批量导入」下载歌曲</div>
    </div>`
  }
  return hero + listToolbarHtml() + `<div id="listBody">${renderCurrentListRowsHtml()}</div>`
}


export function viewEmpty(title, desc) {
  return `<div class="page-head"><div><div class="page-title">${esc(title)}</div><div class="page-sub">${esc(desc)}</div></div></div>
    <div class="empty-state">
      <div class="empty-medallion">${ico('disc', 'ic--lg')}</div>
      <div class="empty-title">这里还是空的</div>
      <div class="empty-desc">${esc(desc)}</div>
    </div>`
}