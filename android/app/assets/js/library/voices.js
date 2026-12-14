/*
 * library/voices.js — 在线声源试听与下载。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

/* ---------------- 声音匹配 / 下载 ---------------- */
async function openVoices(songId) {
  const song = S.online.songs.find((x) => String(x.id) === String(songId));
  if (!song) return;
  S.voices = { song: song, list: [], loading: true, err: '', busy: {} };
  S.page = { name: 'voices', arg: songId };
  render();
  try {
    const fa = typeof firstArtistClean === 'function' ? firstArtistClean(song.artist) : (song.artist || '');
    const q = [song.name, fa].filter(Boolean).join(' ').trim();
    let list = await window.neta.searchVoices(q || song.name, 20);
    if (typeof scoreVoice === 'function' && Array.isArray(list) && list.length > 1) {
      list = list.map((v) => ({ v: v, sc: scoreVoice(song, v) })).sort((a, b) => {
        if (!a.sc.bad && b.sc.bad) return -1;
        if (a.sc.bad && !b.sc.bad) return 1;
        return b.sc.score - a.sc.score;
      }).map((x) => x.v);
    }
    S.voices.list = list;
    S.voices.loading = false;
  } catch (e) {
    S.voices.err = '匹配失败：' + (e.message || e);
    S.voices.loading = false;
  }
  render();
}

async function previewVoice(i) {
  const v = S.voices.list[i];
  if (!v) return;
  try {
    const u = await window.neta.songUrl(v.mainTrackId);
    if (!u || !u.url) { toast('试听地址不可用'); return; }
    if (A && typeof A.previewEx === 'function') A.previewEx(u.url, (v.title || '试听'), voiceArtist(v), v.cover || '');
    else A.preview(u.url, (v.title || '试听'), v.cover || '');
    let started = true;
    try { if (typeof A.isPlaying === 'function') started = !!A.isPlaying(); } catch (e2) { }
    if (started) enterPreviewMode(v.title, voiceArtist(v), v.cover, v.duration);
    else { S.playing = false; paintPlayIcon(); }
    toast(started ? ('试听中：' + (v.title || '')) : '试听没能开始，音源可能已失效');
  } catch (e) {
    toast('试听失败：' + (e.message || e));
  }
}

/** 串行下载队列：保证同一时刻只有一个原生 downloadAsync 在跑，绝不互相踩踏 __dlCtx / onDownloadDone */
let _dlQueueTail = Promise.resolve();
let _activeDownload = null;

function enqueueDownload(opts) {
  const run = () => new Promise((resolve) => {
    const slot = {
      ctx: opts.ctx || null,
      isBatch: !!opts.isBatch,
      item: opts.item || null,
      settled: false,
      finish: (ok, pathOrMsg) => {
        if (slot.settled) return;
        slot.settled = true;
        if (_activeDownload === slot) _activeDownload = null;
        resolve({ ok: !!ok, p: pathOrMsg });
      },
    };
    _activeDownload = slot;
    window.__dlCtx = slot.ctx;
    try {
      A.downloadAsync(opts.url, opts.fileName, opts.lrc || '');
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (typeof window.onDownloadDone === 'function') {
        try { window.onDownloadDone(false, msg); } catch (e2) { }
      }
      slot.finish(false, msg);
    }
  });
  const p = _dlQueueTail.then(run, run);
  _dlQueueTail = p.catch(() => { });
  return p;
}

/** 串行下载单曲并等待原生回调结束（不再临时劫持覆盖 window.onDownloadDone） */
function downloadOnce(url, name, lrc, ctx) {
  return enqueueDownload({
    url: url,
    fileName: name,
    lrc: lrc || '',
    ctx: ctx !== undefined ? ctx : (window.__dlCtx || null),
    isBatch: false,
    item: null,
  });
}

async function downloadVoice(i) {
  const v = S.voices.list[i];
  const song = S.voices.song;
  if (!v) return;
  S.voices.busy[v.mainTrackId] = '下载中';
  render();
  try {
    // 音频：来自匹配到的播客声音
    let firstUrl = '';
    try {
      const u = await window.neta.songUrl(v.mainTrackId);
      if (u && u.url) firstUrl = u.url;
    } catch (e) { }
    // 歌词：用【原歌曲】的，不用声音的
    let lrc = '';
    try {
      const ly = await window.neta.lyric(song.id);
      lrc = ly ? (window.neta.mergeLrc ? window.neta.mergeLrc(ly.lrc || '', ly.tlyric || '') : (ly.lrc || '')) : '';
    } catch (e) { }
    // 文件名与元数据：一律用原歌曲，声音不参与
    // 文件名：去非法字符、去首尾点空格、限长（部分机型对超长名会直接写失败）
    const safe = String(song.name || '未知歌曲').replace(/[\\/:*?"<>|]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 60) || '未知歌曲';
    const dlCtx = { song: song, voice: v, lrc: lrc };
    S.voices.activeKey = v.mainTrackId;
    S.voices.activeIdx = i;
    S.voices.busy[v.mainTrackId] = '0%';
    render();
    if (!A.downloadAsync) {
      // 兜底：老桥只有同步下载
      if (!firstUrl) throw new Error('拿不到音频地址（可能受版权限制）');
      const r2 = JSON.parse(A.download(firstUrl, safe + '.mp3', lrc));
      S.voices.busy[v.mainTrackId] = r2 && r2.ok ? '完成' : '失败';
      toast(r2 && r2.ok ? '已保存到 Music/' : '下载失败');
      loadLibrary();
      render();
      return;
    }
    let last = null;
    if (firstUrl) last = await downloadOnce(firstUrl, safe + '.mp3', lrc, dlCtx);
    // 失败就换地址重试：旧接口每次给的 CDN 节点不同，一首歌抽风换一个往往就好
    if (!last || !last.ok) {
      let u2 = null;
      try { u2 = await window.neta.songUrl(v.mainTrackId); } catch (e) { }
      if (u2 && u2.url && u2.url !== firstUrl) {
        S.voices.busy[v.mainTrackId] = '重试中';
        render();
        last = await downloadOnce(u2.url, safe + '.mp3', lrc, dlCtx);
      }
    }
    if ((!last || !last.ok) && window.neta.songUrlV1) {
      const u3 = await window.neta.songUrlV1(v.mainTrackId, 'exhigh');
      if (u3 && u3.url) {
        S.voices.busy[v.mainTrackId] = '重试中';
        render();
        last = await downloadOnce(u3.url, safe + '.mp3', lrc, dlCtx);
      }
    }
    if (!last || !last.ok) {
      throw new Error('下载失败：' + ((last && last.p) || '拿不到音频地址（可能受版权或会员限制）'));
    }
  } catch (e) {
    S.voices.busy[v.mainTrackId] = '失败';
    toast(e.message || '下载失败');
  }
  render();
}
