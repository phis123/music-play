/**
 * views/sheet.js — 播放队列抽屉与换声源弹窗
 */
import { $, audio, cleanTitle, esc, fmt, fmtPlays, ico, MODE_ICONS, safeCssUrl } from '../core/dom.js'
import { getActiveTrack, state } from '../core/state.js'
import { toast } from '../core/ui.js'
import { cancelQueueChunks, getQueueChunkToken, nextQueueChunkToken } from '../core/nav.js'
import { coverCache } from '../library/cover.js'
import { stopPreview } from '../library/search.js'
import { firstArtistClean } from '../library/import.js'
import { playTrack, trackByPath } from '../player/queue.js'


/* ---------------- 评分纯函数（保持与单元测试契约一致） ---------------- */
export function normKeyRaw(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/^声音[:：]?\s*/, '')
    .replace(/^\d{1,3}\s*[-._、)\]]\s*/, '')
    .replace(/^\d{2}\s+(?=[a-z\u4e00-\u9fa5])/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

export function normKey(s) {
  const stripped = String(s || '')
    .replace(/^声音[:：]?\s*/, '')
    .replace(/^\d{1,3}\s*[-._、)\]]\s*/, '')
    .replace(/^\d{2}\s+(?=[a-z\u4e00-\u9fa5])/i, '')
    .replace(/\s+[【\[（(][^】\]）)]*[】\]）)]/g, ' ')
    .replace(/^[【\[（(][^】\]）)]*[】\]）)]\s*/g, ' ')
    .replace(/[（(][^）)]*(?:feat\.?|ver\.?|version|edit|mix|ost|op|ed|inst|off\s*vocal)[^）)]*[）)]/gi, ' ')
  const k = normKeyRaw(stripped)
  return k.length >= 2 ? k : normKeyRaw(s)
}

export function isVariantTitle(vt, sn, vMeta, sArtist) {
  const titleRe = /纯伴|伴奏|消音|纯音乐|inst(rumental)?\b|off\s*vocal|karaoke|钢琴版|吉他版|八音盒|铃声|片段|试听|翻唱|\bcover(ed)?\b|\bremix\b|\bedit\b|dj版|降调|升调|[×x]\s*0\.\d+|0\.\d+\s*[×x]|slowed|nightcore|倍速|the\s+first\s+take|\bacoustic\b|\bpiano\b|\blive\b|生演奏|歌ってみた|one\s+chorus|tv\s*size/i
  if (titleRe.test(String(vt || '')) && !titleRe.test(String(sn || ''))) return true
  const radioRe = /翻唱|伴奏|纯伴|消音|\bcover(ed)?\b|歌ってみた|生演奏|\bacoustic\b|\blive\b|the\s+first\s+take|钢琴版|吉他版|八音盒|tv\s*size|nightcore|slowed|倍速/i
  return !!(vMeta && radioRe.test(String(vMeta)) && !radioRe.test(String(sn || '')) && !radioRe.test(String(sArtist || '')))
}

function splitArtistTokens(a) {
  const out = []
  const seen = new Set()
  String(a || '').split(/[\/、,&]|feat\.?\s*/i).forEach((part) => {
    const clean = part.trim().replace(/\s*[（(【\[].*?[）)】\]]\s*/g, ' ').trim() || part.trim()
    const k = normKeyRaw(clean)
    if (k.length >= 2 && !seen.has(k)) { seen.add(k); out.push(k) }
  })
  return out
}

function extractFeatTokens(s) {
  const out = []
  const re = /(?:feat\.?|ft\.?)\s*([^)\]）】]+)/gi
  let m
  while ((m = re.exec(String(s || ''))) !== null) {
    String(m[1] || '').split(/[\/、,&]/).forEach((part) => {
      const k = normKeyRaw(part)
      if (k.length >= 2) out.push(k)
    })
  }
  return out
}

export function scoreVoiceCand(song, v) {
  const sName = String((song && song.name) || '')
  const sArtist = String((song && song.artist) || '')
  const vTitle = String((v && v.title) || '').replace(/^声音[:：]?\s*/, '').trim()
  const nsRaw = normKeyRaw(sName)
  const nsLoose = normKey(sName)
  const nvRaw = normKeyRaw(vTitle)
  const nvLoose = normKey(vTitle)
  const fa = normKeyRaw(firstArtistClean(sArtist))

  let tScore = 0
  if (!nsRaw && sName.trim()) {
    const sym = sName.trim()
    if (vTitle.includes(sym) || vTitle.includes('_') || vTitle.includes('-')) {
      tScore = (fa && nvRaw.includes(fa)) ? 60 : 40
    }
  } else {
    if (nsRaw && nvRaw === nsRaw) tScore = 72
    else if (nsRaw.length >= 4 && nvRaw.includes(nsRaw)) tScore = 64
    if (song && Array.isArray(song.alias)) {
      song.alias.forEach((al) => {
        const ka = normKeyRaw(al)
        if (ka && (nvRaw === ka || nvLoose === ka)) tScore = Math.max(tScore, 62)
      })
    }
    const candsS = [nsRaw, nsLoose]
    if (song && Array.isArray(song.alias)) {
      song.alias.forEach((al) => { const k = normKeyRaw(al); if (k) candsS.push(k) })
    }
    const candsV = [nvRaw, nvLoose]
    for (const ks of candsS) {
      for (const kv of candsV) {
        if (!ks || !kv) continue
        if (kv === ks) tScore = Math.max(tScore, 56)
        else if (kv.includes(ks)) tScore = Math.max(tScore, 48)
        else if (ks.includes(kv) && kv.length >= Math.max(2, Math.floor(ks.length * 0.45))) tScore = Math.max(tScore, 40)
      }
    }
  }
  const artistTokens = splitArtistTokens(sArtist)
  const vMetaHay = `${nvRaw} ${normKeyRaw((v && v.dj) || '')} ${normKeyRaw((v && v.radio) || '')}`
  let matchedArtists = 0
  artistTokens.forEach((tk) => {
    if (vMetaHay.includes(tk)) matchedArtists++
  })
  if (matchedArtists > 0) {
    tScore += Math.min(18, 10 + (matchedArtists - 1) * 6)
  }
  const sArtistNorm = normKeyRaw(sArtist)
  const sFeats = extractFeatTokens(sName)
  if (sArtist || sFeats.length) {
    const vFeats = extractFeatTokens(vTitle)
    const hasConflictFeat = vFeats.some((ft) => ft.length >= 2 && !nsRaw.includes(ft) && !sArtistNorm.includes(ft))
    if (hasConflictFeat) tScore -= 20
  }

  const a = Math.round(+((song && song.duration) || 0)), b = Math.round(+((v && v.duration) || 0))
  const gap = (a > 0 && b > 0) ? (b - a) : null
  let dScore = 0
  if (gap != null) {
    const ad = Math.abs(gap)
    if (ad <= 3) dScore = 50
    else if (ad <= 6) dScore = 38
    else if (ad <= 15) dScore = 15
    else if (ad > 28) dScore = -30
  }
  const isVar = isVariantTitle(vTitle, sName, `${(v && v.radio) || ''} ${(v && v.dj) || ''}`, sArtist)
  if (isVar) dScore -= 45

  const bad = tScore < 30 || isVar || (gap != null && Math.abs(gap) > 28)
  const why = tScore < 30 ? '标题可能不符' : isVar ? '疑似非原曲版本' : (gap != null && Math.abs(gap) > 28 ? `时长差 ${fmt(Math.abs(gap))}` : '')
  return { v, score: tScore + dScore, gap, bad, why }
}


export function sheetDialogHtml() {
  if (state.sheetKind === 'queue') {
    const modeIcon = state.mode === 'shuffle' ? 'shuffle' : state.mode === 'one' ? 'repeat-one' : 'repeat'
    const modeText = state.mode === 'shuffle' ? '随机播放' : state.mode === 'one' ? '单曲循环' : '顺序循环'
    const paused = !audio || audio.paused
    const firstSlice = state.queuePaths.slice(0, QUEUE_FIRST_CHUNK)
    _queueMountedOffset = firstSlice.length
    const items = firstSlice.map((p, i) => queueItemHtml(p, i, paused)).join('')
    return `<div class="sheet-panel">
      <div class="sheet-head-row">
        <div class="sheet-title">播放队列 <span class="tnum">(${state.queuePaths.length})</span></div>
        <div class="sheet-head-acts">
          <button class="sheet-sub-btn" data-q-mode="1">${ico(modeIcon, 'ic--xs')}<span>${modeText}</span></button>
          <button class="sheet-sub-btn danger" data-q-clear="1">清空</button>
          <button class="sheet-close-btn" data-sheet-close="1" title="关闭">${ico('close', 'ic--sm')}</button>
        </div>
      </div>
      <div class="q-list" id="qListBox">
        ${items || '<div class="search-hint">播放队列为空</div>'}
      </div>
    </div>`
  }
  if (state.sheetKind === 'source') {
    const sw = state.srcSwitch
    const t = sw.track || {}
    const curDur = fmt(t.duration || 0)
    const listHtml = sw.loading
      ? '<div class="search-hint">正在搜索匹配播客声源…</div>'
      : sw.err
        ? `<div class="search-hint" style="color:var(--accent)">${esc(sw.err)}</div>`
        : !sw.cands.length
          ? '<div class="search-hint">未找到可用声源，可修改上方关键词重试</div>'
          : sw.cands.map((c, i) => {
              const v = c.v
              const isPv = sw.prevId && String(sw.prevId) === String(v.mainTrackId)
              const busy = sw.busyId && String(sw.busyId) === String(v.mainTrackId)
              const gapAbs = c.gap == null ? 999 : Math.abs(c.gap)
              const tagHtml = c.bad
                ? `<span class="src-tag warn">${esc(c.why || '时长不符')}</span>`
                : gapAbs <= 3
                  ? '<span class="src-tag">时长一致 · 推荐</span>'
                  : `<span class="src-tag tnum">差 ${(c.gap > 0 ? '+' : '-') + fmt(gapAbs)}</span>`
              const safeCov = safeCssUrl(v.cover)
              return `<div class="src-item${i === 0 && !c.bad ? ' best' : ''}">
                <div class="src-cover cover-box"${safeCov ? ` style="background-image:url('${esc(safeCov)}')"` : ''}></div>
                <div class="src-main">
                  <div class="src-title">${esc(String(v.title || '未命名声源').replace(/^声音[:：]?\s*/, ''))}</div>
                  <div class="src-sub">
                    <span>${esc([v.dj ? 'by ' + v.dj : '', v.radio || '未知电台'].filter(Boolean).join(' · '))}</span>
                    <span class="tnum">· ${fmt(v.duration)}</span>
                    <span class="tnum">· ${esc(fmtPlays(v.plays))}播放</span>
                    ${tagHtml}
                  </div>
                </div>
                <div class="src-acts">
                  <button class="src-pv${isPv ? ' on' : ''}" data-src-pv="${i}">${ico(isPv ? 'pause' : 'play', 'ic--xs ic--solid')}<span>${isPv ? '停止' : '试听'}</span></button>
                  <button class="src-use" data-src-use="${i}" ${busy ? 'disabled' : ''}>${busy ? '替换中…' : '选用替换'}</button>
                </div>
              </div>`
            }).join('')
    const refDur = +(sw.refDur || t.metaDuration || 0)
    const fileDur = +(t.duration || 0)
    const durDesc = (refDur > 0 && fileDur > 0 && Math.abs(Math.round(refDur) - Math.round(fileDur)) > 3)
      ? `原曲 ${fmt(refDur)} · 当前文件 ${curDur}`
      : `当前时长 ${curDur}`
    return `<div class="sheet-panel">
      <div class="sheet-head-row">
        <div>
          <div class="sheet-title">更换声源</div>
          <div class="sheet-sub">${esc(cleanTitle(t.title || '未知歌曲'))} — ${esc(t.artist || '未知艺人')}（${durDesc}）</div>
        </div>
        <div class="sheet-head-acts">
          ${sw.prevId ? '<button class="sheet-sub-btn" data-src-restore="1">恢复原曲</button>' : ''}
          <button class="sheet-close-btn" data-sheet-close="1" title="关闭">${ico('close', 'ic--sm')}</button>
        </div>
      </div>
      <div class="src-search">
        <input id="srcKwInput" type="search" value="${esc(sw.kw || '')}" placeholder="输入歌名 / 歌手重新搜索声源">
        <button class="ask-btn" id="srcKwGo">搜索</button>
      </div>
      <div id="srcDlBox" class="imp-q" style="${sw.busyId || sw.dlErr ? 'margin:0 0 8px' : 'display:none'}">
        <div class="imp-q-track"><div class="imp-q-bar" id="srcDlBar" style="width:${sw.dlPct || 40}%"></div></div>
        <div class="imp-q-text" id="srcDlText" style="${sw.dlErr ? 'color:var(--accent)' : ''}">${esc(sw.dlErr || sw.dlText || '正在下载高音质声源并替换本地音频…')}</div>
      </div>
      <div class="src-list">${listHtml}</div>
      <div class="sheet-foot">
        <button class="ask-btn ghost" data-sheet-close="1">关闭</button>
      </div>
    </div>`
  }
  if (state.sheetKind === 'taskerr') {
    const errs = (state.task && state.task.errors) || []
    const rows = errs.map((er, i) => `
      <div class="err-item">
        <div class="err-item-t"><span class="tnum">${i + 1}.</span> ${esc(er.name)}</div>
        <div class="err-item-s">${esc(er.reason)}</div>
      </div>`).join('')
    return `<div class="sheet-panel">
      <div class="sheet-head-row">
        <div>
          <div class="sheet-title">任务报错与异常详情 <span class="tnum">(${errs.length})</span></div>
          <div class="sheet-sub">${esc(state.task.title || '')}</div>
        </div>
        <button class="sheet-close-btn" data-sheet-close="1" title="关闭">${ico('close', 'ic--sm')}</button>
      </div>
      <div class="err-list">${rows || '<div class="search-hint">暂无报错记录</div>'}</div>
      <div class="sheet-foot">
        <button class="ask-btn ghost" data-sheet-close="1">关闭</button>
      </div>
    </div>`
  }
  return ''
}


const QUEUE_FIRST_CHUNK = 40
const QUEUE_NEXT_CHUNK = 50
const QUEUE_FRAME_BUDGET_MS = 12
let _queueMountedOffset = 0
let _queueReindexToken = 0

function cancelQueueReindex() {
  _queueReindexToken++
}

function queueItemHtml(p, i, paused) {
  const t = trackByPath(p)
  if (!t) return ''
  const isCur = i === state.qPos
  const eq = isCur ? `<span class="eq-bars${paused ? ' paused' : ''}"><i></i><i></i><i></i></span>` : ''
  return `<div class="q-item${isCur ? ' cur' : ''}" data-q-jump="${i}">
    <div class="q-item-main">
      <div class="q-item-title">${eq}<span class="tnum">${i + 1}.</span> ${esc(cleanTitle(t.title))}</div>
      <div class="q-item-sub">${esc(t.artist || '未知艺人')} · <span class="tnum">${fmt(t.duration || 0)}</span></div>
    </div>
    <button class="q-item-rm" data-q-rm="${i}" title="从队列移除">${ico('close', 'ic--xs')}</button>
  </div>`
}


export async function mountQueueRowsChunked(opts = {}) {
  const token = nextQueueChunkToken()
  if (state.sheetKind !== 'queue') return
  if (state.queuePaths.length <= _queueMountedOffset) return
  let scrolledToCur = !opts.scrollToCur || (state.qPos >= 0 && state.qPos < _queueMountedOffset)
  await new Promise((resolve) => requestAnimationFrame(resolve))
  if (token !== getQueueChunkToken() || state.sheetKind !== 'queue') return
  let deadline = performance.now() + QUEUE_FRAME_BUDGET_MS
  while (_queueMountedOffset < state.queuePaths.length) {
    if (token !== getQueueChunkToken() || state.sheetKind !== 'queue') return
    const box = document.getElementById('qListBox')
    if (!box) return
    const start = _queueMountedOffset
    const end = Math.min(start + QUEUE_NEXT_CHUNK, state.queuePaths.length)
    const paused = !audio || audio.paused
    let html = ''
    for (let i = start; i < end; i++) {
      html += queueItemHtml(state.queuePaths[i], i, paused)
    }
    if (html) box.insertAdjacentHTML('beforeend', html)
    _queueMountedOffset = end
    if (!scrolledToCur && state.qPos >= 0 && _queueMountedOffset > state.qPos) {
      scrolledToCur = true
      const curEl = box.querySelector('.q-item.cur')
      if (curEl && curEl.scrollIntoView) curEl.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
    if (_queueMountedOffset < state.queuePaths.length && performance.now() >= deadline) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      deadline = performance.now() + QUEUE_FRAME_BUDGET_MS
    }
  }
}


export function patchQueueMode() {
  if (state.sheetKind !== 'queue') return
  const btn = document.querySelector('#sheetDlg [data-q-mode]')
  if (!btn) return
  const modeText = state.mode === 'shuffle' ? '随机播放' : state.mode === 'one' ? '单曲循环' : '顺序循环'
  const href = MODE_ICONS[state.mode] || MODE_ICONS.loop
  const use = btn.querySelector('use')
  if (use) use.setAttribute('href', href)
  const span = btn.querySelector('span')
  if (span) span.textContent = modeText
}


export function patchQueueCount() {
  if (state.sheetKind !== 'queue') return
  const cnt = document.querySelector('#sheetDlg .sheet-title .tnum')
  if (cnt) cnt.textContent = `(${state.queuePaths.length})`
}


export function patchQueueList(opts = {}) {
  if (state.sheetKind !== 'queue') return
  cancelQueueChunks()
  cancelQueueReindex()
  patchQueueMode()
  patchQueueCount()
  const box = document.getElementById('qListBox')
  if (!box) return
  const paused = !audio || audio.paused
  const firstSlice = state.queuePaths.slice(0, QUEUE_FIRST_CHUNK)
  _queueMountedOffset = firstSlice.length
  box.innerHTML = firstSlice.map((p, i) => queueItemHtml(p, i, paused)).join('') || '<div class="search-hint">播放队列为空</div>'
  if (state.queuePaths.length > QUEUE_FIRST_CHUNK) {
    mountQueueRowsChunked(opts)
  } else if (opts.scrollToCur) {
    const curEl = box.querySelector('.q-item.cur')
    if (curEl && curEl.scrollIntoView) curEl.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }
}


export function patchQueueActive() {
  if (state.sheetKind !== 'queue') return
  const box = document.getElementById('qListBox')
  if (!box) return
  const paused = !audio || audio.paused
  const kids = box.children
  const curEl = (state.qPos >= 0 && kids && kids[state.qPos] && kids[state.qPos].classList && kids[state.qPos].classList.contains('q-item'))
    ? kids[state.qPos]
    : (state.qPos >= 0 ? box.querySelector(`.q-item[data-q-jump="${state.qPos}"]`) : null)
  box.querySelectorAll('.q-item.cur').forEach((el) => {
    if (el !== curEl) {
      el.classList.remove('cur')
      el.querySelector('.eq-bars')?.remove()
    }
  })
  if (!curEl) return
  curEl.classList.add('cur')
  const titleEl = curEl.querySelector('.q-item-title')
  if (titleEl) {
    const oldEq = titleEl.querySelector('.eq-bars')
    if (!oldEq) {
      titleEl.insertAdjacentHTML('afterbegin', `<span class="eq-bars${paused ? ' paused' : ''}"><i></i><i></i><i></i></span>`)
    } else {
      oldEq.classList.toggle('paused', paused)
    }
  }
}


function reindexQueueSiblings(startSib, startIdx, token, reindexToken) {
  let sib = startSib
  let idx = startIdx
  let count = 0
  while (sib) {
    if (sib.classList && sib.classList.contains('q-item')) {
      sib.dataset.qJump = String(idx)
      const rmBtn = sib.lastElementChild
      if (rmBtn && rmBtn.dataset && rmBtn.dataset.qRm !== undefined) rmBtn.dataset.qRm = String(idx)
      else {
        const fb = sib.querySelector('[data-q-rm]')
        if (fb) fb.dataset.qRm = String(idx)
      }
      const numEl = sib.querySelector('.q-item-title .tnum')
      if (numEl) numEl.textContent = `${idx + 1}.`
      idx++
      count++
      if (count >= 60 && sib.nextElementSibling) {
        const nextSib = sib.nextElementSibling
        requestAnimationFrame(() => {
          if (token !== getQueueChunkToken() || reindexToken !== _queueReindexToken || state.sheetKind !== 'queue') return
          reindexQueueSiblings(nextSib, idx, token, reindexToken)
        })
        return
      }
    }
    sib = sib.nextElementSibling
  }
}


export function patchQueueRemove(rmIdx) {
  if (state.sheetKind !== 'queue') return
  patchQueueCount()
  const box = document.getElementById('qListBox')
  if (!box) return
  if (!state.queuePaths.length) {
    cancelQueueChunks()
    cancelQueueReindex()
    _queueMountedOffset = 0
    box.innerHTML = '<div class="search-hint">播放队列为空</div>'
    return
  }
  const reindexToken = ++_queueReindexToken
  if (rmIdx >= 0 && rmIdx < _queueMountedOffset) {
    _queueMountedOffset = Math.max(0, _queueMountedOffset - 1)
  }
  const row = (rmIdx >= 0 && box.children && box.children[rmIdx]) || box.querySelector(`.q-item[data-q-jump="${rmIdx}"]`)
  if (row) {
    const firstSib = row.nextElementSibling
    row.remove()
    if (firstSib) reindexQueueSiblings(firstSib, rmIdx, getQueueChunkToken(), reindexToken)
  }
  patchQueueActive()
}


export function patchQueueInsert(path, oldIdx, insertIdx) {
  if (state.sheetKind !== 'queue') return
  patchQueueCount()
  const box = document.getElementById('qListBox')
  if (!box) return
  const hint = box.querySelector('.search-hint')
  if (hint) hint.remove()

  const token = getQueueChunkToken()
  const reindexToken = ++_queueReindexToken
  const wasMounted = oldIdx >= 0 && oldIdx < _queueMountedOffset
  let movedRow = null
  if (wasMounted) {
    movedRow = (box.children && box.children[oldIdx]) || box.querySelector(`.q-item[data-q-jump="${oldIdx}"]`)
    if (movedRow) {
      movedRow.remove()
      _queueMountedOffset = Math.max(0, _queueMountedOffset - 1)
    }
  }

  let reindexFrom = -1
  if (insertIdx >= 0 && insertIdx <= _queueMountedOffset) {
    let row = movedRow
    if (!row) {
      const tmp = document.createElement('div')
      tmp.innerHTML = queueItemHtml(path, insertIdx, !audio || audio.paused)
      row = tmp.querySelector('.q-item')
    }
    if (row) {
      const refNode = box.children[insertIdx] || null
      box.insertBefore(row, refNode)
      _queueMountedOffset++
      reindexFrom = wasMounted ? Math.min(oldIdx, insertIdx) : insertIdx
    }
  } else if (wasMounted) {
    reindexFrom = oldIdx
  }

  if (reindexFrom >= 0) {
    const startSib = box.children[reindexFrom] || null
    if (startSib) reindexQueueSiblings(startSib, reindexFrom, token, reindexToken)
  }
  patchQueueActive()
}


export function renderSheetDialog(opts = {}) {
  const dlg = $('#sheetDlg')
  if (!dlg || !state.sheetKind) return
  cancelQueueChunks()
  cancelQueueReindex()
  dlg.classList.toggle('is-drawer', state.sheetKind === 'queue')
  dlg.classList.toggle('is-modal', state.sheetKind !== 'queue')
  dlg.innerHTML = sheetDialogHtml()
  if (!dlg.open) dlg.showModal()
  if (state.sheetKind === 'queue' && state.queuePaths.length > QUEUE_FIRST_CHUNK) {
    mountQueueRowsChunked(opts)
  }
}


export function closeSheetDialog() {
  cancelQueueChunks()
  cancelQueueReindex()
  const dlg = $('#sheetDlg')
  if (state.sheetKind === 'source' && state.srcSwitch.prevId) {
    restoreSourceOriginal()
  }
  state.sheetKind = ''
  if (dlg && dlg.open) dlg.close()
}


export function openQueueDialog() {
  state.sheetKind = 'queue'
  renderSheetDialog({ scrollToCur: true })
  setTimeout(() => {
    const curEl = document.querySelector('#qListBox .q-item.cur')
    if (curEl && curEl.scrollIntoView) curEl.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, 50)
}


export async function openSourceDialog() {
  const t = typeof getActiveTrack === 'function' ? getActiveTrack() : state.tracks[state.cur]
  if (!t) { toast('请先播放一首本地歌曲'); return }
  const fa = firstArtistClean(t.artist)
  const kw = [cleanTitle(t.title), fa].filter(Boolean).join(' ').trim()
  state.srcSwitch = {
    track: t,
    kw,
    refDur: 0,
    refDurSource: 'file',
    loading: true,
    cands: [],
    err: '',
    prevId: '',
    busyId: '',
    savedTime: audio.currentTime || 0,
    wasPlaying: !audio.paused,
  }
  state.sheetKind = 'source'
  renderSheetDialog()
  await searchSourceDialogCands(kw, true)
}


export async function searchSourceDialogCands(kw, initialSmart) {
  const sw = state.srcSwitch
  const t = sw.track
  if (!t) return
  kw = String(kw || '').trim()
  sw.kw = kw
  sw.loading = true
  sw.err = ''
  renderSheetDialog()
  try {
    if (!(sw.refDur > 0)) {
      let refDur = 0
      let refSrc = 'file'
      if (+(t.metaDuration || 0) > 0) {
        refDur = Math.round(+t.metaDuration)
        refSrc = 'meta'
      } else if (cleanTitle(t.title) && t.artist && window.api && typeof window.api.searchSongs === 'function') {
        try {
          const fa = firstArtistClean(t.artist)
          const songs = await window.api.searchSongs([cleanTitle(t.title), fa].filter(Boolean).join(' ').trim())
          const nsRaw = normKeyRaw(cleanTitle(t.title)), ns = normKey(cleanTitle(t.title))
          const faNorm = normKeyRaw(fa)
          const hit = (songs || []).find((s) => {
            const snRaw = normKeyRaw(s && s.name), sn = normKey(s && s.name)
            const saRaw = normKeyRaw((s && s.artist) || '')
            const titleOk = (nsRaw && snRaw === nsRaw) || (ns && sn && sn === ns)
            const artistOk = !faNorm || faNorm.length < 2 || saRaw.includes(faNorm) || faNorm.includes(saRaw)
            return titleOk && artistOk && +((s && s.duration) || 0) > 0
          })
          if (hit) {
            refDur = Math.round(+hit.duration)
            refSrc = 'online'
          }
        } catch { }
      }
      sw.refDur = refDur > 0 ? refDur : Math.round(+(t.duration || 0))
      sw.refDurSource = refDur > 0 ? refSrc : 'file'
    }
    let raw = []
    if (initialSmart) {
      raw = await window.api.searchVoices({ name: cleanTitle(t.title), artist: t.artist, duration: sw.refDur })
    } else {
      raw = await window.api.searchVoices(kw || cleanTitle(t.title))
    }
    const songObj = {
      name: cleanTitle(t.title) || kw,
      artist: t.artist || '',
      alias: Array.isArray(t.alias) ? t.alias : [],
      duration: sw.refDur || 0,
    }
    sw.cands = (raw || []).map((v) => scoreVoiceCand(songObj, v)).sort((a, b) => {
      if (!a.bad && b.bad) return -1
      if (a.bad && !b.bad) return 1
      return b.score - a.score
    })
    sw.loading = false
  } catch (e) {
    sw.loading = false
    sw.err = '搜索声源失败：' + (e.message || e)
  }
  renderSheetDialog()
}


export async function previewSourceDialogCand(idx) {
  const sw = state.srcSwitch
  const item = sw.cands[idx]
  if (!item || !item.v) return
  const v = item.v
  const id = String(v.mainTrackId)
  if (sw.prevId === id) {
    restoreSourceOriginal()
    return
  }
  try {
    sw.prevId = id
    renderSheetDialog()
    toast('正在获取试听：' + (v.title || ''))
    const url = await window.api.preview(v.mainTrackId)
    if (!url) {
      sw.prevId = ''
      renderSheetDialog()
      toast('该声源暂不可试听')
      return
    }
    if (!audio.paused) audio.pause()
    const pa = $('#previewAudio')
    pa.src = url
    await pa.play()
    renderSheetDialog()
  } catch (e) {
    sw.prevId = ''
    renderSheetDialog()
    toast('试听失败：' + (e.message || e))
  }
}


export function restoreSourceOriginal() {
  const sw = state.srcSwitch
  sw.prevId = ''
  stopPreview()
  if (sw.wasPlaying) audio.play().catch(() => {})
  if (state.sheetKind === 'source') renderSheetDialog()
}


export async function applySourceDialogCand(idx) {
  const sw = state.srcSwitch
  const item = sw.cands[idx]
  const t = sw.track
  if (!item || !item.v || !t) return
  const v = item.v
  sw.busyId = String(v.mainTrackId)
  sw.dlPct = 45
  sw.dlText = `正在下载声源《${v.title || ''}》并替换本地音频…`
  sw.dlErr = ''
  renderSheetDialog()
  try {
    stopPreview()
    audio.pause()
    const r = await window.api.replaceSource({
      targetPath: t.path,
      voice: v,
      song: { name: cleanTitle(t.title), artist: t.artist, album: t.album, cover: '' },
    })
    t.duration = v.duration || t.duration
    if (r && r.br) t.bitrate = Math.round(r.br / 1000)
    t.lufs = null
    t.peakDb = null
    t.gainDb = null
    t.loudnessMeasured = false
    coverCache.delete(t.path)
    sw.busyId = ''
    sw.prevId = ''
    sw.dlErr = ''
    state.sheetKind = ''
    $('#sheetDlg')?.close()
    await playTrack(t, state.cur, { keepQueue: true, bustCache: true, restoreSec: sw.savedTime })
    toast('已更换声源：' + (v.title || ''))
  } catch (e) {
    sw.busyId = ''
    sw.dlErr = '更换声源失败：' + (e.message || e)
    renderSheetDialog()
    toast(sw.dlErr)
  }
}