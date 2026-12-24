/**
 * library/health.js — 曲库体检（重复/缺歌词/缺标签/异常短音频）与一键修复
 */
import { $, $$, cleanTitle, esc, ico } from '../core/dom.js'
import { getTrackIndex, patchTrackFields, state } from '../core/state.js'
import { finishTask, recordTaskError, startTask, stepTask } from '../core/task.js'
import { getSongChunkToken, nextSongChunkToken, waitNavYield } from '../core/nav.js'
import { coverCache, observeCovers, refreshVisibleCovers } from './cover.js'
import { trackRowHtml } from '../views/lists.js'
import { normKey } from '../views/sheet.js'
import { render } from '../views/router.js'


const HEALTH_FIRST_CHUNK = 40
const HEALTH_NEXT_CHUNK = 50
const HEALTH_FRAME_BUDGET_MS = 12
const HEALTH_DESC_MAP = {
  dup: '同名或高度相似的本地音频文件，可对比时长/码率后清理多余副本',
  lrc: '尚未匹配到旁挂 .lrc 歌词的曲目，可点右上角「一键补齐缺失歌词与封面」',
  meta: '缺少歌手标签或码率低于 128kbps 的曲目，可播放后点「换源」替换为高音质版本',
  short: '时长不足 25 秒的音频（可能是试听片段或损坏文件），可播放后点「换源」重下',
}

let _healthCacheRef = null
let _healthCacheLen = -1
let _healthCacheVal = null
let _pendingHealthRows = []

export function invalidateHealthCache() {
  _healthCacheRef = null
  _healthCacheLen = -1
  _healthCacheVal = null
}

export function analyzeLibraryHealth() {
  const arr = state.tracks
  if (_healthCacheVal && arr === _healthCacheRef && arr.length === _healthCacheLen) {
    return _healthCacheVal
  }
  const byKey = new Map()
  const dupSet = new Set()
  const noLrc = []
  const noMeta = []
  const shortClips = []
  for (const t of arr) {
    const k = normKey(cleanTitle(t.title))
    if (k) {
      if (!byKey.has(k)) byKey.set(k, [])
      byKey.get(k).push(t)
    }
    if (!t.hasLrc) noLrc.push(t)
    if (!t.artist || (t.bitrate && t.bitrate < 128)) noMeta.push(t)
    const d = +(t.duration || 0)
    if (d > 0 && d < 25) shortClips.push(t)
  }
  const dups = []
  for (const [, group] of byKey) {
    if (group.length > 1) {
      group.forEach((x) => { if (!dupSet.has(x.path)) { dupSet.add(x.path); dups.push(x) } })
    }
  }
  const res = { dups, noLrc, noMeta, shortClips }
  _healthCacheRef = arr
  _healthCacheLen = arr.length
  _healthCacheVal = res
  return res
}


function getHealthTabList(h, tab) {
  return tab === 'dup' ? h.dups : tab === 'lrc' ? h.noLrc : tab === 'meta' ? h.noMeta : h.shortClips
}


function renderHealthSliceHtml(slice, startOffset) {
  return slice.map((t, k) => trackRowHtml(t, getTrackIndex(t.path), startOffset + k + 1)).join('')
}


function renderHealthListBodyHtml(curList) {
  _pendingHealthRows = curList || []
  if (!_pendingHealthRows.length) {
    return `<div class="empty-state">
      <div class="empty-medallion">${ico('check', 'ic--lg')}</div>
      <div class="empty-title">这一项没有发现问题</div>
      <div class="empty-desc">曲库状态非常健康</div>
    </div>`
  }
  const firstSlice = _pendingHealthRows.slice(0, HEALTH_FIRST_CHUNK)
  return `<div class="tracklist" id="healthTrackList">${renderHealthSliceHtml(firstSlice, 0)}</div>`
}


export async function mountHealthRowsChunked() {
  const token = nextSongChunkToken()
  const list = _pendingHealthRows
  if (!list || list.length <= HEALTH_FIRST_CHUNK) return
  await new Promise((resolve) => requestAnimationFrame(resolve))
  if (token !== getSongChunkToken()) return
  let offset = HEALTH_FIRST_CHUNK
  let deadline = performance.now() + HEALTH_FRAME_BUDGET_MS
  while (offset < list.length) {
    if (token !== getSongChunkToken()) return
    const box = document.getElementById('healthTrackList')
    if (!box) return
    const slice = list.slice(offset, offset + HEALTH_NEXT_CHUNK)
    if (!slice.length) break
    const prevCount = box.children ? box.children.length : 0
    box.insertAdjacentHTML('beforeend', renderHealthSliceHtml(slice, offset))
    observeCovers(box, prevCount)
    offset += slice.length
    if (offset < list.length && performance.now() >= deadline) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      deadline = performance.now() + HEALTH_FRAME_BUDGET_MS
    }
  }
}


export function updateHealthTabBody() {
  const body = $('#healthListBody')
  if (!body) { render(); return }
  const h = analyzeLibraryHealth()
  const tab = state.healthTab || 'dup'
  const curList = getHealthTabList(h, tab)
  $$('.health-stat[data-health-tab]').forEach((el) => {
    el.classList.toggle('on', el.dataset.healthTab === tab)
  })
  const descEl = $('#healthTabDesc')
  if (descEl) descEl.textContent = HEALTH_DESC_MAP[tab] || ''
  body.innerHTML = renderHealthListBodyHtml(curList)
  observeCovers(body)
  mountHealthRowsChunked()
}


export function viewHealth() {
  const h = analyzeLibraryHealth()
  const tab = state.healthTab || 'dup'
  const cards = [
    ['dup', '疑似重复', h.dups.length],
    ['lrc', '缺少歌词', h.noLrc.length],
    ['meta', '缺歌手/低码率', h.noMeta.length],
    ['short', '异常短音频(<25s)', h.shortClips.length],
  ]
  const curList = getHealthTabList(h, tab)
  return `<div class="health-wrap">
    <div class="page-head">
      <div>
        <div class="page-title">曲库体检</div>
        <div class="page-sub">共扫描 <span class="tnum">${state.tracks.length}</span> 首本地音频 · ${esc(state.root)}</div>
      </div>
      <div class="page-actions">
        <button id="btnHealthFixAll" class="btn-sm primary">${ico('sparkle', 'ic--xs')}<span>一键补齐缺失歌词与封面</span></button>
      </div>
    </div>
    <div class="health-grid">
      ${cards.map(([k, lbl, cnt]) => `
        <div class="health-stat${tab === k ? ' on' : ''}" data-health-tab="${k}">
          <div class="health-stat-num tnum">${cnt}</div>
          <div class="health-stat-label">${lbl}</div>
        </div>`).join('')}
    </div>
    <div class="page-sub" id="healthTabDesc" style="margin-bottom:12px">${HEALTH_DESC_MAP[tab] || ''}</div>
    <div id="healthListBody">${renderHealthListBodyHtml(curList)}</div>
  </div>`
}


export function refreshHealthViewInPlace(updatedCoverPaths) {
  const viewEl = $('#view')
  const savedScroll = viewEl ? viewEl.scrollTop : 0
  const body = $('#healthListBody')
  if (body) {
    const h = analyzeLibraryHealth()
    const counts = {
      dup: h.dups.length,
      lrc: h.noLrc.length,
      meta: h.noMeta.length,
      short: h.shortClips.length,
    }
    $$('.health-stat[data-health-tab]').forEach((el) => {
      const k = el.dataset.healthTab
      const numEl = el.querySelector('.health-stat-num')
      if (numEl && Object.prototype.hasOwnProperty.call(counts, k)) {
        numEl.textContent = String(counts[k])
      }
    })
    const subCount = document.querySelector('.health-wrap .page-head .page-sub .tnum')
    if (subCount) subCount.textContent = String(state.tracks.length)
    updateHealthTabBody()
  }
  if (updatedCoverPaths && updatedCoverPaths.size) {
    refreshVisibleCovers(updatedCoverPaths)
  }
  if (viewEl) viewEl.scrollTop = savedScroll
}


export async function healthFixAll() {
  const btn = $('#btnHealthFixAll')
  if (btn) { btn.disabled = true; btn.textContent = '正在补齐…' }
  const total = state.tracks.length
  if (!total) {
    if (btn) { btn.disabled = false; btn.innerHTML = `${ico('sparkle', 'ic--xs')}<span>一键补齐缺失歌词与封面</span>` }
    return
  }
  window.__deskHealthStop = false
  startTask('healthfix', '正在补齐缺失歌词与高清封面…', `共扫描 ${total} 首曲目`, total, false, '停止')
  let lrcDone = 0, covDone = 0, step = 0
  const updatedCoverPaths = new Set()
  for (const t of state.tracks.slice()) {
    if (window.__deskHealthStop) break
    await waitNavYield()
    step++
    stepTask(step, `正在处理 (${step}/${total})：${cleanTitle(t.title)}`)
    if (!t.hasLrc) {
      try {
        const r = await window.api.autoLyric({ title: cleanTitle(t.title), artist: t.artist, filePath: t.path })
        if (r && r.ok) {
          patchTrackFields(t.path, { hasLrc: true })
          lrcDone++
        } else {
          recordTaskError(cleanTitle(t.title), '歌词补齐失败：' + ((r && r.reason) || '未搜到匹配歌词'))
        }
      } catch (e) {
        recordTaskError(cleanTitle(t.title), '歌词接口错误：' + (e.message || e))
      }
    }
    try {
      const cr = await window.api.coverFix([t])
      if (cr && cr.done > 0) {
        covDone += cr.done
        coverCache.delete(t.path)
        updatedCoverPaths.add(t.path)
      } else if (cr && Array.isArray(cr.errors) && cr.errors.length) {
        cr.errors.forEach((er) => recordTaskError(er.name, er.reason))
      }
    } catch (e) {
      recordTaskError(cleanTitle(t.title), '封面补齐错误：' + (e.message || e))
    }
  }
  invalidateHealthCache()
  finishTask(
    window.__deskHealthStop ? '曲库修复已停止' : '曲库体检修复完成',
    `新补齐歌词 ${lrcDone} 首，高清封面 ${covDone} 张${state.task.errors.length ? ` · 异常/未匹配 ${state.task.errors.length} 项` : ''}`,
    5500
  )
  const endBtn = $('#btnHealthFixAll')
  if (endBtn) {
    endBtn.disabled = false
    endBtn.innerHTML = `${ico('sparkle', 'ic--xs')}<span>一键补齐缺失歌词与封面</span>`
  }
  refreshHealthViewInPlace(updatedCoverPaths)
}