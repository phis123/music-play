/**
 * library/cover.js — 封面 LRU 缓存（COVER_CACHE_MAX=2000）、视口懒加载、去重取图队列与离屏缩放回写
 */
import { safeCssUrl } from '../core/dom.js'
import { state } from '../core/state.js'


/* ---------------- 封面加载队列（限并发 + 请求去重） ---------------- */
export const coverQ = []

export let coverBusy = 0

export const coverCache = new Map()

export const COVER_CACHE_MAX = 2000

const COVER_THUMB_MAX_DIM = 160
const DOWNSCALE_CONCURRENCY = 2
const _inflightCovers = new Map()
const _downscaleQ = []
const _inflightDownscale = new Set()
let _downscaleBusy = 0
let _downscaleTimer = null
const _visibleWaiters = new Map()
const _elToPath = new WeakMap()

/** 写入封面缓存并做 LRU 淘汰，避免几千首曲库把渲染进程内存吃满 */
export function cacheCover(path, url) {
  if (!path) return url
  if (coverCache.has(path)) coverCache.delete(path)
  coverCache.set(path, url)
  if (coverCache.size > COVER_CACHE_MAX) {
    const first = coverCache.keys().next().value
    if (first !== undefined) coverCache.delete(first)
  }
  return url
}

/** 判断主进程返回的 file:// URL 是否为尚未缩略的大尺寸内嵌封面原图 */
export function isRawCoverCacheUrl(url) {
  return typeof url === 'string' &&
    url.startsWith('file://') &&
    /\/cover-cache\/[^/]+\.raw\.[a-z0-9]+$/i.test(url)
}

/** 使用 createImageBitmap + OffscreenCanvas 在渲染进程离屏缩放到 160px JPEG */
export async function downscaleCoverBlob(blob, maxDim = COVER_THUMB_MAX_DIM) {
  if (
    !blob ||
    typeof createImageBitmap !== 'function' ||
    typeof OffscreenCanvas !== 'function'
  ) {
    return null
  }
  const bmp = await createImageBitmap(blob)
  try {
    const srcW = bmp.width || 0
    const srcH = bmp.height || 0
    if (srcW <= 0 || srcH <= 0) return null
    let dstW = srcW
    let dstH = srcH
    if (srcW > maxDim || srcH > maxDim) {
      const scale = maxDim / Math.max(srcW, srcH)
      dstW = Math.max(1, Math.round(srcW * scale))
      dstH = Math.max(1, Math.round(srcH * scale))
    }
    const canvas = new OffscreenCanvas(dstW, dstH)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bmp, 0, 0, dstW, dstH)
    const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 })
    const ab = await outBlob.arrayBuffer()
    return new Uint8Array(ab)
  } finally {
    if (typeof bmp.close === 'function') bmp.close()
  }
}

export async function downscaleCoverUrl(url, maxDim = COVER_THUMB_MAX_DIM) {
  if (typeof fetch !== 'function') return null
  const res = await fetch(url)
  if (!res || !res.ok) return null
  const blob = await res.blob()
  return downscaleCoverBlob(blob, maxDim)
}

function pumpDownscale() {
  if (_downscaleTimer) { clearTimeout(_downscaleTimer); _downscaleTimer = null }
  if ((coverBusy > 0 || coverQ.length > 0) && _downscaleQ.length) {
    _downscaleTimer = setTimeout(() => {
      _downscaleTimer = null
      pumpDownscale()
    }, 80)
    return
  }
  while (_downscaleBusy < DOWNSCALE_CONCURRENCY && _downscaleQ.length) {
    const item = _downscaleQ.shift()
    if (!item) continue
    _downscaleBusy++
    ;(async () => {
      try {
        const api = typeof window !== 'undefined' ? window.api : null
        if (!api || typeof api.saveCoverThumb !== 'function') return
        let bytes = null
        if (typeof api.readRawCover === 'function') {
          const raw = await api.readRawCover(item.path)
          if (!raw || !raw.bytes || !raw.bytes.length) return
          const blob = new Blob([raw.bytes], { type: raw.mime || 'image/jpeg' })
          bytes = await downscaleCoverBlob(blob, COVER_THUMB_MAX_DIM)
        } else {
          bytes = await downscaleCoverUrl(item.url, COVER_THUMB_MAX_DIM)
        }
        if (!bytes || !bytes.length) return
        const r = await api.saveCoverThumb({ filePath: item.path, bytes })
        if (r && r.ok && r.url && coverCache.get(item.path) === item.url) {
          cacheCover(item.path, r.url)
        }
      } catch { /* 离屏缩放或持久化失败时保持原 file:// 缓存地址即可 */ }
    })().finally(() => {
      _inflightDownscale.delete(item.path)
      _downscaleBusy--
      pumpDownscale()
    })
  }
}

function scheduleDownscale(path, url) {
  if (!path || !isRawCoverCacheUrl(url) || _inflightDownscale.has(path)) return
  const api = typeof window !== 'undefined' ? window.api : null
  if (!api || typeof api.saveCoverThumb !== 'function') return
  _inflightDownscale.add(path)
  _downscaleQ.push({ path, url })
  pumpDownscale()
}

function unobserveEl(el) {
  if (_coverIo && el && typeof _coverIo.unobserve === 'function') {
    try { _coverIo.unobserve(el) } catch { }
  }
}

export function pumpCover() {
  while (coverBusy < 3 && coverQ.length) {
    const job = coverQ.shift()
    if (!job || (job.el && !job.el.isConnected)) continue
    if (coverCache.has(job.path)) {
      job.apply(coverCache.get(job.path))
      unobserveEl(job.el)
      continue
    }
    const pending = _inflightCovers.get(job.path)
    if (pending) {
      pending.push(job)
      continue
    }
    const waiters = [job]
    _inflightCovers.set(job.path, waiters)
    coverBusy++
    const finish = () => {
      coverBusy--
      pumpCover()
      if (coverBusy === 0 && coverQ.length === 0 && _downscaleQ.length) {
        pumpDownscale()
      }
    }
    window.api.cover(job.path).then((url) => {
      cacheCover(job.path, url)
      _inflightCovers.delete(job.path)
      for (const w of waiters) {
        if (!w.el || w.el.isConnected) w.apply(url)
        unobserveEl(w.el)
      }
      if (isRawCoverCacheUrl(url)) scheduleDownscale(job.path, url)
    }).catch(() => {
      _inflightCovers.delete(job.path)
    }).finally(finish)
  }
}

export function loadCover(path, apply, el, opts) {
  if (!path) { apply(''); return }
  if (coverCache.has(path)) {
    const hit = coverCache.get(path)
    cacheCover(path, hit)
    apply(hit)
    unobserveEl(el)
    return
  }
  const job = { path, apply, el: el || null, high: !!(opts && opts.priority === 'high') }
  if (job.high) {
    coverQ.unshift(job)
  } else {
    coverQ.push(job)
  }
  pumpCover()
}

export const setCover = (el, url) => {
  if (!el) return
  const safe = safeCssUrl(url)
  if (safe) {
    el.style.backgroundImage = `url("${safe}")`
    el.style.backgroundSize = 'cover'
    el.style.backgroundPosition = 'center'
    el.classList.add('has-cover')
  } else {
    el.style.backgroundImage = ''
    el.classList.remove('has-cover')
  }
}

/* ---------------- 视口懒加载（IntersectionObserver） ---------------- */
let _coverIo = null

function removeQueuedJobForEl(path, el) {
  const set = _visibleWaiters.get(path)
  if (set) {
    set.delete(el)
    if (!set.size) _visibleWaiters.delete(path)
  }
  for (let i = coverQ.length - 1; i >= 0; i--) {
    if (coverQ[i].el === el) coverQ.splice(i, 1)
  }
}

function ensureCoverObserver() {
  if (_coverIo || typeof IntersectionObserver !== 'function') return _coverIo
  const scrollRoot = document.getElementById('view') || null
  _coverIo = new IntersectionObserver((entries) => {
    for (const ent of entries) {
      const el = ent.target
      const t = state.tracks[+el.dataset.rowcov]
      if (!t || !t.path) {
        unobserveEl(el)
        continue
      }
      if (!ent.isIntersecting) {
        removeQueuedJobForEl(t.path, el)
        continue
      }
      if (coverCache.has(t.path)) {
        const hit = coverCache.get(t.path)
        cacheCover(t.path, hit)
        setCover(el, hit)
        unobserveEl(el)
        continue
      }
      let set = _visibleWaiters.get(t.path)
      if (!set) { set = new Set(); _visibleWaiters.set(t.path, set) }
      if (set.has(el)) continue
      set.add(el)
      _elToPath.set(el, t.path)
      loadCover(t.path, (url) => {
        setCover(el, url)
        const s = _visibleWaiters.get(t.path)
        if (s) { s.delete(el); if (!s.size) _visibleWaiters.delete(t.path) }
      }, el)
    }
  }, { root: scrollRoot, rootMargin: '260px 0px' })
  return _coverIo
}

function bindCoverElement(el, io) {
  if (!el || (el.dataset && el.dataset.covBound)) return
  el.dataset.covBound = '1'
  const t = state.tracks[+el.dataset.rowcov]
  if (!t) return
  if (coverCache.has(t.path)) {
    const hit = coverCache.get(t.path)
    cacheCover(t.path, hit)
    setCover(el, hit)
    return
  }
  if (io) io.observe(el)
  else loadCover(t.path, (url) => setCover(el, url), el)
}

export function observeCovers(rootEl, fromChildIndex) {
  const scope = rootEl || document
  const io = ensureCoverObserver()
  if (Number.isInteger(fromChildIndex) && fromChildIndex >= 0 && scope && scope.children) {
    for (let i = fromChildIndex; i < scope.children.length; i++) {
      const child = scope.children[i]
      if (!child) continue
      if (child.dataset && child.dataset.rowcov != null) {
        bindCoverElement(child, io)
      }
      if (typeof child.querySelectorAll === 'function') {
        child.querySelectorAll('[data-rowcov]:not([data-cov-bound])').forEach((el) => bindCoverElement(el, io))
      }
    }
    return
  }
  scope.querySelectorAll('[data-rowcov]:not([data-cov-bound])').forEach((el) => bindCoverElement(el, io))
}

export function refreshVisibleCovers(paths) {
  const set = paths instanceof Set ? paths : (Array.isArray(paths) ? new Set(paths) : null)
  document.querySelectorAll('[data-rowcov]').forEach((el) => {
    const t = state.tracks[+el.dataset.rowcov]
    if (!t || !t.path) return
    if (set && !set.has(t.path)) return
    delete el.dataset.covBound
  })
  observeCovers(document)
  const curTrack = state.cur >= 0 ? state.tracks[state.cur] : null
  if (curTrack && (!set || set.has(curTrack.path))) {
    const pb = document.getElementById('pbCover')
    const lp = document.getElementById('lpCover')
    if (pb || lp) {
      loadCover(curTrack.path, (url) => {
        if (pb) setCover(pb, url)
        if (lp) setCover(lp, url)
      })
    }
  }
}
