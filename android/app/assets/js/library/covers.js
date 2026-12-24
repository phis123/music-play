/*
 * library/covers.js — 封面队列、JNI 取封面与懒加载观察器。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

const COVER_CACHE_MAX = 200;

function setCoverCache(key, val) {
  if (!key) return '';
  const safe = typeof safeCssUrl === 'function' ? safeCssUrl(val) : '';
  if (!safe) return '';
  if (S.covers.has(key)) S.covers.delete(key);
  else if (S.covers.size >= COVER_CACHE_MAX) {
    const oldest = S.covers.keys().next().value;
    if (oldest !== undefined) S.covers.delete(oldest);
  }
  S.covers.set(key, safe);
  return safe;
}

const COVER_MAX_INFLIGHT = 4;
const COVER_QUEUE_MAX = 64;

let _jniCoverQueue = [];
let _jniCoverRaf = 0;
let _coverSeq = 0;
const _coverQueuedKeys = new Set();
const _coverWaiters = new Map();
const _coverInFlight = new Map();
const _coverReqToKey = new Map();
const _elCoverKey = new WeakMap();
/** 本次会话内已确认取不到封面的曲目（不再反复排队；「重建歌手/封面」会清空） */
const _coverMiss = new Set();

function applyCoverBg(el, rawUrl, cacheKey) {
  const safe = typeof safeCssUrl === 'function' ? safeCssUrl(rawUrl) : '';
  if (safe) {
    el.style.backgroundImage = `url("${safe}")`;
    if (el.id === 'npCover') {
      document.documentElement.style.setProperty('--cover-url', `url("${safe}")`);
      if (typeof extractAmbientColor === 'function') extractAmbientColor(safe, cacheKey);
    }
  }
}

function paintCoverWaiters(waiters, key, data) {
  if (!waiters || !data) return;
  waiters.forEach((el) => {
    if (el && el.isConnected && _elCoverKey.get(el) === key) {
      applyCoverBg(el, data, key);
    }
  });
}

function pruneCoverWaiters(key) {
  const waiters = _coverWaiters.get(key);
  if (!waiters) return null;
  waiters.forEach((el) => {
    if (!el || !el.isConnected || _elCoverKey.get(el) !== key) {
      waiters.delete(el);
    }
  });
  if (!waiters.size) {
    _coverWaiters.delete(key);
    return null;
  }
  return waiters;
}

function resetCoverRequests() {
  if (_jniCoverRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(_jniCoverRaf);
  }
  _jniCoverRaf = 0;
  _jniCoverQueue = [];
  _coverQueuedKeys.clear();
  _coverWaiters.clear();
  _coverInFlight.clear();
  _coverReqToKey.clear();
}

window.__onCoverResp = function (reqId, dataUri) {
  const id = String(reqId || '');
  const key = _coverReqToKey.get(id);
  if (!key) return;
  _coverReqToKey.delete(id);
  if (_coverInFlight.get(key) === id) _coverInFlight.delete(key);
  const waiters = _coverWaiters.get(key);
  _coverWaiters.delete(key);
  const data = typeof dataUri === 'string' ? dataUri : '';
  const safe = data ? setCoverCache(key, data) : '';
  if (safe) {
    paintCoverWaiters(waiters, key, safe);
  } else {
    // 取不到或地址非法就先记下来，不写进 S.covers（避免空串把「以后可能成功」永久锁死）
    _coverMiss.add(key);
  }
  if (_jniCoverQueue.length && !_jniCoverRaf) {
    _jniCoverRaf = requestAnimationFrame(pumpJniCoverQueue);
  }
};

function pumpJniCoverQueue() {
  _jniCoverRaf = 0;
  const hasAsync = !!(A && typeof A.coverAsync === 'function');
  if (hasAsync) {
    while (_jniCoverQueue.length && _coverInFlight.size < COVER_MAX_INFLIGHT) {
      const key = _jniCoverQueue.pop();
      _coverQueuedKeys.delete(key);
      const waiters = pruneCoverWaiters(key);
      if (!waiters) continue;
      if (S.covers.has(key)) {
        const v = S.covers.get(key);
        setCoverCache(key, v);
        _coverWaiters.delete(key);
        if (v) paintCoverWaiters(waiters, key, v);
        continue;
      }
      if (_coverMiss.has(key)) {
        _coverWaiters.delete(key);
        continue;
      }
      if (_coverInFlight.has(key)) continue;
      const reqId = 'c' + (++_coverSeq);
      _coverInFlight.set(key, reqId);
      _coverReqToKey.set(reqId, key);
      try {
        A.coverAsync(reqId, key);
      } catch (e) {
        _coverInFlight.delete(key);
        _coverReqToKey.delete(reqId);
        _coverWaiters.delete(key);
      }
    }
    return;
  }

  let budget = 2; // 旧版壳无 coverAsync 时回退同步提取，每帧最多 2 张
  while (_jniCoverQueue.length && budget > 0) {
    const key = _jniCoverQueue.pop();
    _coverQueuedKeys.delete(key);
    const waiters = pruneCoverWaiters(key);
    if (!waiters) continue;
    _coverWaiters.delete(key);
    if (S.covers.has(key)) {
      const v = S.covers.get(key);
      setCoverCache(key, v);
      if (v) paintCoverWaiters(waiters, key, v);
      continue;
    }
    let data = '';
    try { data = A && A.cover ? A.cover(key) : ''; } catch (e) { data = ''; }
    const safe = data ? setCoverCache(key, data) : '';
    if (safe) {
      paintCoverWaiters(waiters, key, safe);
    } else {
      // 取不到或地址非法就先记下来，不写进 S.covers（避免空串把「以后可能成功」永久锁死）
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
  if (!key) return;
  _elCoverKey.set(el, key);
  if (S.covers.has(key)) {
    const v = S.covers.get(key);
    const safe = setCoverCache(key, v);
    if (safe) {
      applyCoverBg(el, safe, key);
      return;
    }
    S.covers.delete(key);
  }
  if (t.cover) {
    const safe = setCoverCache(key, t.cover);
    if (safe) {
      applyCoverBg(el, safe, key);
      return;
    }
  }
  if (_coverMiss.has(key)) return;
  let waiters = _coverWaiters.get(key);
  if (!waiters) {
    waiters = new Set();
    _coverWaiters.set(key, waiters);
  }
  waiters.add(el);
  if (_coverInFlight.has(key)) return;
  if (_coverQueuedKeys.has(key)) {
    const idx = _jniCoverQueue.indexOf(key);
    if (idx >= 0 && idx < _jniCoverQueue.length - 1) {
      _jniCoverQueue.splice(idx, 1);
      _jniCoverQueue.push(key);
    }
  } else {
    _coverQueuedKeys.add(key);
    _jniCoverQueue.push(key);
    if (_jniCoverQueue.length > COVER_QUEUE_MAX) {
      const dropped = _jniCoverQueue.shift();
      _coverQueuedKeys.delete(dropped);
      if (!_coverInFlight.has(dropped)) _coverWaiters.delete(dropped);
    }
  }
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