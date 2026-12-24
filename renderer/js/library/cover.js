/**
 * library/cover.js — 封面 LRU 缓存（COVER_CACHE_MAX=240）、视口懒加载与去重取图队列
 */
import { safeCssUrl } from '../core/dom.js'
import { state } from '../core/state.js'


/* ---------------- 封面加载队列（限并发 + 请求去重） ---------------- */
export const coverQ = []

export let coverBusy = 0

export const coverCache = new Map()

export const COVER_CACHE_MAX = 240

const _inflightCovers = new Map()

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


export function pumpCover() {
  while (coverBusy < 3 && coverQ.length) {
    const job = coverQ.shift()
    if (!job || (job.el && !job.el.isConnected)) continue
    if (coverCache.has(job.path)) {
      job.apply(coverCache.get(job.path))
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
    const finish = () => { coverBusy--; pumpCover() }
    window.api.cover(job.path).then((url) => {
      cacheCover(job.path, url)
      _inflightCovers.delete(job.path)
      for (const w of waiters) {
        if (!w.el || w.el.isConnected) w.apply(url)
      }
    }).catch(() => {
      _inflightCovers.delete(job.path)
    }).finally(finish)
  }
}

export function loadCover(path, apply, el) {
  if (!path) { apply(''); return }
  if (coverCache.has(path)) {
    const hit = coverCache.get(path)
    cacheCover(path, hit)
    apply(hit)
    return
  }
  coverQ.push({ path, apply, el: el || null })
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

function ensureCoverObserver() {
  if (_coverIo || typeof IntersectionObserver !== 'function') return _coverIo
  const scrollRoot = document.getElementById('view') || null
  _coverIo = new IntersectionObserver((entries) => {
    for (const ent of entries) {
      if (!ent.isIntersecting) continue
      const el = ent.target
      _coverIo.unobserve(el)
      const t = state.tracks[+el.dataset.rowcov]
      if (t) loadCover(t.path, (url) => setCover(el, url), el)
    }
  }, { root: scrollRoot, rootMargin: '260px 0px' })
  return _coverIo
}

export function observeCovers(rootEl) {
  const scope = rootEl || document
  const io = ensureCoverObserver()
  scope.querySelectorAll('[data-rowcov]:not([data-cov-bound])').forEach((el) => {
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
  })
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
