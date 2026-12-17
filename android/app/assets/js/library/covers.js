/*
 * library/covers.js — 封面队列、JNI 取封面与懒加载观察器。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

const COVER_CACHE_MAX = 200;

function setCoverCache(key, val) {
  if (!key) return;
  if (S.covers.has(key)) S.covers.delete(key);
  else if (S.covers.size >= COVER_CACHE_MAX) {
    const oldest = S.covers.keys().next().value;
    if (oldest !== undefined) S.covers.delete(oldest);
  }
  S.covers.set(key, val);
}

let _jniCoverQueue = [];
let _jniCoverRaf = 0;
/** 本次会话内已确认取不到封面的曲目（不再反复排队；「重建歌手/封面」会清空） */
const _coverMiss = new Set();

function applyCoverBg(el, rawUrl, cacheKey) {
  const safe = typeof safeCssUrl === 'function' ? safeCssUrl(rawUrl) : String(rawUrl || '');
  if (safe) {
    el.style.backgroundImage = `url("${safe}")`;
    if (el.id === 'npCover') {
      document.documentElement.style.setProperty('--cover-url', `url("${safe}")`);
      if (typeof extractAmbientColor === 'function') extractAmbientColor(rawUrl, cacheKey);
    }
  }
}

function pumpJniCoverQueue() {
  _jniCoverRaf = 0;
  let budget = 2; // 每帧最多提取 2 张内嵌封面，防止低频 SoC 卡顿
  while (_jniCoverQueue.length && budget > 0) {
    const item = _jniCoverQueue.shift();
    if (!item || !item.el || !item.el.isConnected) continue;
    const t = item.t;
    const key = t.path;
    if (S.covers.has(key)) {
      const v = S.covers.get(key);
      setCoverCache(key, v);
      if (v) applyCoverBg(item.el, v, key);
      continue;
    }
    let data = '';
    try { data = A && A.cover ? A.cover(key) : ''; } catch (e) { data = ''; }
    if (data) {
      setCoverCache(key, data);
      applyCoverBg(item.el, data, key);
    } else {
      // 取不到就先记下来，不写进 S.covers（避免空串把「以后可能成功」永久锁死）
      _coverMiss.add(key);
    }
    budget--;
  }
  if (_jniCoverQueue.length) {
    _jniCoverRaf = requestAnimationFrame(pumpJniCoverQueue);
  }
}

function coverFor(t, el) {
  if (!t || !el) return;
  const key = t.path;
  if (S.covers.has(key)) {
    const v = S.covers.get(key);
    setCoverCache(key, v);
    if (v) applyCoverBg(el, v, key);
    return;
  }
  if (t.cover) {
    setCoverCache(key, t.cover);
    applyCoverBg(el, t.cover, key);
    return;
  }
  if (_coverMiss.has(key)) return;
  _jniCoverQueue.push({ t, el });
  if (!_jniCoverRaf) _jniCoverRaf = requestAnimationFrame(pumpJniCoverQueue);
}

let _coverIo = null;

function ensureCoverObserver() {
  if (_coverIo || typeof IntersectionObserver !== 'function') return _coverIo;
  _coverIo = new IntersectionObserver((entries) => {
    for (const ent of entries) {
      if (!ent.isIntersecting) continue;
      const el = ent.target;
      _coverIo.unobserve(el);
      const t = S.tracks[+el.dataset.cover];
      if (t) coverFor(t, el);
    }
  }, { rootMargin: '260px 0px' });
  return _coverIo;
}