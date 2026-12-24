/*
 * core/dom.js — DOM 查询与格式化/提示等无状态工具。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

const $ = (s) => document.querySelector(s);

/* ---------------- 工具 ---------------- */
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** 校验并净化 CSS url(...) 用的封面地址（仅放行 https/http/data:image，拒绝控制符/反斜杠，转义引号/括号/空白） */
function safeCssUrl(u) {
  if (typeof u !== 'string') return '';
  const s = u.trim();
  if (!s) return '';
  if (!/^(?:https?:\/\/|data:image\/[a-z0-9.+-]+;base64,)/i.test(s)) return '';
  if (/[\u0000-\u001f\\]/.test(s)) return '';
  return s.replace(/['"()\s]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

/** 安全生成背景图 style 属性：空地址省略属性，非空经 safeCssUrl + esc 双重防注入 */
function bgCoverStyle(u) {
  const safe = safeCssUrl(u);
  return safe ? ` style="background-image:url('${esc(safe)}')"` : '';
}

/** 音频路径对应的侧车元数据文件路径：<base>.meta.json */
function metaSidecarPath(audioPath) {
  const p = String(audioPath || '');
  if (!p) return '';
  const stripped = p.replace(/\.[^./\\]+$/, '');
  return (stripped && stripped !== p) ? (stripped + '.meta.json') : (p + '.meta.json');
}

/** 写入侧车 <base>.meta.json（原生桥不支持或权限受限时静默降级，不阻断主流程） */
function writeMetaSidecar(audioPath, metaObj) {
  try {
    if (!audioPath || !metaObj || !A || typeof A.writeText !== 'function') return false;
    const mp = metaSidecarPath(audioPath);
    if (!mp) return false;
    return !!A.writeText(mp, JSON.stringify(metaObj));
  } catch (e) {
    return false;
  }
}

const ico = (name, cls, fill) =>
  `<svg class="ico${cls ? ' ' + cls : ''}" viewBox="0 0 24 24"${fill ? ` fill="${fill}"` : ''} aria-hidden="true"><use href="#ico-${name}"/></svg>`;

function toast(m) { if (A) A.toast(m); }

/* ---------------- 存储权限（Android 11+ 删/写共享存储必需） ---------------- */
function storageOK() {
  try { return (A && A.hasAllFiles) ? !!A.hasAllFiles() : true; } catch (e) { return true; }
}

function askStorage() { openSheet('storage'); }

const mbStr = (got, total) => (got / 1048576).toFixed(1) + 'M' + (total > 0 ? '/' + (total / 1048576).toFixed(1) + 'M' : '');

/* ---------------- 仿网易云平滑跑马灯（仅溢出时激活，换曲自动重置） ---------------- */
function measureMarquee(el) {
  if (!el) return;
  const text = el.dataset.mqText != null ? el.dataset.mqText : (el.textContent || '');
  el.classList.remove('mq-host', 'is-marquee');
  el.style.removeProperty('--mq-dist');
  el.style.removeProperty('--mq-dur');
  el.style.removeProperty('--mq-gap');
  el.textContent = text;
  const cw = el.clientWidth;
  if (cw <= 0) return;
  const sw = el.scrollWidth;
  if (sw > cw + 2) {
    const gap = 44;
    const dist = sw + gap;
    const dur = Math.max(7.5, dist / 38 / 0.85);
    el.style.setProperty('--mq-gap', gap + 'px');
    el.style.setProperty('--mq-dist', dist + 'px');
    el.style.setProperty('--mq-dur', dur.toFixed(2) + 's');
    el.innerHTML = '<span class="mq-track"><span>' + esc(text) + '</span><span class="mq-gap" aria-hidden="true"></span><span aria-hidden="true">' + esc(text) + '</span></span>';
    el.classList.add('mq-host', 'is-marquee');
  }
}

function setMarqueeText(el, text) {
  if (!el) return;
  const t = String(text == null ? '' : text);
  el.dataset.mqText = t;
  el.classList.remove('mq-host', 'is-marquee');
  el.textContent = t;
  requestAnimationFrame(() => measureMarquee(el));
}

let _mqResizeTimer = 0;
function refreshMarquees() {
  requestAnimationFrame(() => {
    ['#npTitle', '#npArtist', '#miniTitle', '#miniArtist'].forEach((sel) => {
      const el = document.querySelector(sel);
      if (el) measureMarquee(el);
    });
  });
}
window.addEventListener('resize', () => {
  clearTimeout(_mqResizeTimer);
  _mqResizeTimer = setTimeout(refreshMarquees, 120);
});

window.MP.dom = { $: $, fmt: fmt, esc: esc, safeCssUrl: safeCssUrl, bgCoverStyle: bgCoverStyle, metaSidecarPath: metaSidecarPath, writeMetaSidecar: writeMetaSidecar, ico: ico, toast: toast, setMarqueeText: setMarqueeText, refreshMarquees: refreshMarquees };
