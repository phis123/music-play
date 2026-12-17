/*
 * core/theme.js — 主题与封面氛围色。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

/* ---------------- 主题与封面氛围色引擎 ---------------- */
const THEME_LABELS = {
  light: '浅色',
  dark: '深色',
  ryo: '山田凉',
  'ryo-dark': '山田凉·夜',
  anon: '千早爱音',
  'anon-dark': '千早爱音·夜',
  auto: '跟随系统',
};

const CUSTOM_THEMES = new Set(['ryo', 'ryo-dark', 'anon', 'anon-dark']);
function isCustomTheme(mode) { return CUSTOM_THEMES.has(mode); }
function getLastCustomTheme() {
  try {
    const v = localStorage.getItem('lastCustomTheme');
    if (isCustomTheme(v)) return v;
  } catch (e) { }
  return 'ryo';
}

function resolveTheme(mode) {
  if (mode === 'dark' || mode === 'light' || isCustomTheme(mode)) return mode;
  try {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch (e) { return 'light'; }
}

function syncSystemBars() {
  const npEl = document.getElementById('np');
  const isNpOpen = !!(npEl && !npEl.classList.contains('hidden'));
  const eff = document.documentElement.dataset.theme || resolveTheme(S.theme);
  const darkBg = isNpOpen || eff === 'dark' || eff === 'ryo-dark' || eff === 'anon-dark';
  try {
    if (window.Android && typeof window.Android.setSystemBars === 'function') {
      window.Android.setSystemBars(darkBg);
    } else if (window.AndroidUi && typeof window.AndroidUi.setDarkBars === 'function') {
      window.AndroidUi.setDarkBars(darkBg);
    }
  } catch (e) { }
}

function applyTheme(mode) {
  if (mode === 'theme') mode = getLastCustomTheme();
  if (mode === 'system') mode = 'auto';
  if (mode) S.theme = mode;
  if (isCustomTheme(S.theme)) {
    try { localStorage.setItem('lastCustomTheme', S.theme); } catch (e) { }
  }
  try { localStorage.setItem('theme', S.theme); } catch (e) { }
  const eff = resolveTheme(S.theme);
  document.documentElement.dataset.theme = eff;
  const meta = document.getElementById('metaThemeColor');
  if (meta) {
    const colorMap = { dark: '#0d0e12', light: '#f5f5f8', ryo: '#EFF5FC', 'ryo-dark': '#0D1522', anon: '#FDF4F7', 'anon-dark': '#161014' };
    meta.setAttribute('content', colorMap[eff] || '#f5f5f8');
  }
  syncSystemBars();
  const lbl = document.getElementById('railThemeLabel');
  if (lbl) {
    lbl.textContent = '外观：' + (THEME_LABELS[S.theme] || '浅色');
  }
}

try {
  const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  if (mq && typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', function () {
      if (S.theme === 'auto' || S.theme === 'system') applyTheme('auto');
    });
  }
} catch (e) { }

function cycleTheme() {
  const order = ['light', 'dark', 'ryo', 'ryo-dark', 'anon', 'anon-dark', 'auto'];
  const idx = order.indexOf(S.theme);
  const next = order[(idx + 1) % order.length];
  applyTheme(next);
  if (S.page.name === 'me' || S.tab === 'me' || S.page.name === 'settings' || S.page.name === 'home') render();
  toast('已切换外观：' + (THEME_LABELS[next] || next));
}

const _ambientCache = new Map();
const _AMBIENT_MAX = 100;

function _setAmbientCache(key, rgb) {
  if (!key) return;
  if (_ambientCache.has(key)) _ambientCache.delete(key);
  else if (_ambientCache.size >= _AMBIENT_MAX) {
    const oldest = _ambientCache.keys().next().value;
    if (oldest !== undefined) _ambientCache.delete(oldest);
  }
  _ambientCache.set(key, rgb);
}

function extractAmbientColor(url, cacheKey) {
  if (!url) {
    document.documentElement.style.setProperty('--ambient-rgb', '217, 27, 72');
    return;
  }
  const key = cacheKey || (url.length > 256 ? (url.slice(0, 96) + '#' + url.length) : url);
  if (_ambientCache.has(key)) {
    const rgb = _ambientCache.get(key);
    _setAmbientCache(key, rgb);
    document.documentElement.style.setProperty('--ambient-rgb', rgb);
    return;
  }
  try {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      try {
        const c = document.createElement('canvas');
        c.width = 16; c.height = 16;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        let rSum = 0, gSum = 0, bSum = 0, wSum = 0;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
          if (a < 128) continue;
          const max = Math.max(r, g, b), min = Math.min(r, g, b);
          const lum = (max + min) / 2;
          if (lum < 22 || lum > 238) continue;
          const sat = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
          const w = 1 + sat * 3;
          rSum += r * w; gSum += g * w; bSum += b * w; wSum += w;
        }
        let rgb = '217, 27, 72';
        if (wSum > 0) {
          const rr = Math.round(rSum / wSum), gg = Math.round(gSum / wSum), bb = Math.round(bSum / wSum);
          rgb = `${rr}, ${gg}, ${bb}`;
        }
        _setAmbientCache(key, rgb);
        document.documentElement.style.setProperty('--ambient-rgb', rgb);
      } catch (e) { }
    };
    img.src = url;
  } catch (e) { }
}