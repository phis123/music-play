/*
 * player/source.js — 播放页「更换声源」。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

/* ---------------- 播放页直接「更换声源」 ---------------- */
function readCachedTrackMeta(path) {
  try { return JSON.parse(localStorage.getItem('meta:' + path) || 'null') || {}; } catch (e) { return {}; }
}

async function resolveAuthoritativeDuration(t) {
  if (!t) return { dur: 0, source: 'file' };
  const nativeMetaDur = Math.round(+(t.metaDuration || 0));
  if (nativeMetaDur > 0) return { dur: nativeMetaDur, source: 'meta' };
  const oldMeta = readCachedTrackMeta(t.path);
  const cachedDur = Math.round(+(oldMeta.duration || 0));
  if (cachedDur > 0) return { dur: cachedDur, source: 'meta' };

  if (window.neta) {
    try {
      const sid = +(t.songId || oldMeta.songId || 0);
      if (sid > 0 && typeof window.neta.songDetail === 'function') {
        const list = await window.neta.songDetail(sid);
        const hit = Array.isArray(list) ? list[0] : null;
        const sd = Math.round(+((hit && hit.duration) || 0));
        if (sd > 0) {
          t.metaDuration = sd;
          return { dur: sd, source: 'online' };
        }
      }
      if (t.title && t.artist && typeof window.neta.searchSongs === 'function') {
        const q = [t.title, firstArtistClean(t.artist)].filter(Boolean).join(' ').trim();
        const songs = await window.neta.searchSongs(q, 5);
        const nsRaw = normNameRaw(t.title), ns = normName(t.title);
        const fa = normNameRaw(firstArtistClean(t.artist));
        const match = (songs || []).find((s) => {
          const snRaw = normNameRaw(s && s.name), sn = normName(s && s.name);
          const saRaw = normNameRaw((s && s.artist) || '');
          const titleOk = (nsRaw && snRaw === nsRaw) || (ns && sn && sn === ns);
          const artistOk = !fa || fa.length < 2 || saRaw.indexOf(fa) >= 0 || fa.indexOf(saRaw) >= 0;
          return titleOk && artistOk && +((s && s.duration) || 0) > 0;
        });
        if (match) {
          const md = Math.round(+match.duration);
          t.metaDuration = md;
          return { dur: md, source: 'online' };
        }
      }
    } catch (e) { }
  }
  return { dur: Math.round(+(t.duration || 0)), source: 'file' };
}

async function openSourceSwitcher(targetTrack) {
  const curPath = S.queuePaths[S.cur];
  const t = targetTrack || (curPath ? trackByPath(curPath) : null);
  if (!t) { toast('请先播放一首本地歌曲'); return; }
  const fa = typeof firstArtistClean === 'function' ? firstArtistClean(t.artist) : String(t.artist || '');
  const kw = [t.title, fa].filter(Boolean).join(' ').trim();
  S.srcSwitch = {
    track: t,
    kw: kw,
    refDur: 0,
    refDurSource: 'file',
    loading: true,
    cands: [],
    err: '',
    prevId: '',
    busyId: '',
    savedPos: S.pos || 0,
  };
  openSheet('source');
  await searchSourceCands(kw);
}

async function searchSourceCands(kw) {
  const sw = S.srcSwitch;
  const t = sw.track;
  if (!t) return;
  kw = String(kw || '').trim();
  sw.kw = kw;
  sw.loading = true;
  sw.err = '';
  refreshOpenSheet();
  try {
    if (!window.neta) throw new Error('离线模式不可用');
    if (!(sw.refDur > 0)) {
      const ref = await resolveAuthoritativeDuration(t);
      sw.refDur = ref.dur;
      sw.refDurSource = ref.source;
    }
    let raw = await voiceSearchCached(kw || t.title, 20, true);
    const seen = new Set((raw || []).map((v) => String(v.mainTrackId)));
    const targetDur = +(sw.refDur || t.duration || 0);
    const songObj = {
      name: t.title || kw,
      artist: t.artist || '',
      alias: typeof trackAliases === 'function' ? trackAliases(t) : [],
      duration: targetDur,
    };
    const countGood = () => (raw || []).filter((v) => !scoreVoice(songObj, v).bad).length;
    const extraQueries = [];
    if (t.title && t.title !== kw) extraQueries.push(t.title);
    if (typeof looseSongName === 'function' && t.title) {
      const loose = looseSongName(t.title);
      if (loose && loose !== t.title && loose !== kw) extraQueries.push(loose);
    }
    for (const eq of extraQueries) {
      if (countGood() >= 5) break;
      try {
        const more = await voiceSearchCached(eq, 20, true);
        (more || []).forEach((v) => {
          if (!seen.has(String(v.mainTrackId))) { raw.push(v); seen.add(String(v.mainTrackId)); }
        });
      } catch (e) { }
    }
    const scored = (raw || []).map((v) => {
      const s = scoreVoice(songObj, v);
      return { v: v, score: s.score, gap: s.gap, bad: s.bad, badKind: s.badKind, why: s.why };
    }).sort((a, b) => {
      if (!a.bad && b.bad) return -1;
      if (a.bad && !b.bad) return 1;
      return b.score - a.score;
    });
    sw.cands = scored;
    sw.loading = false;
  } catch (e) {
    sw.loading = false;
    sw.err = '搜索声源失败：' + (e.message || e);
  }
  refreshOpenSheet();
}

async function previewSourceCand(idx) {
  const sw = S.srcSwitch;
  const item = sw.cands[idx];
  if (!item || !item.v) return;
  const v = item.v;
  const id = String(v.mainTrackId);
  if (sw.prevId === id && S.playing) {
    restoreSourceOriginal();
    return;
  }
  try {
    sw.prevId = id;
    refreshOpenSheet();
    toast('正在获取试听：' + (v.title || ''));
    let u = await window.neta.songUrl(v.mainTrackId);
    if ((!u || !u.url) && window.neta.songUrlV1) {
      u = await window.neta.songUrlV1(v.mainTrackId, 'exhigh');
    }
    if (!u || !u.url) {
      sw.prevId = '';
      refreshOpenSheet();
      toast('该声源暂不可试听');
      return;
    }
    const started = typeof startOnlinePreview === 'function'
      ? startOnlinePreview({ url: u.url, title: v.title || '声源试听', artist: voiceArtist(v), cover: v.cover || '', duration: v.duration })
      : false;
    if (!started) {
      sw.prevId = '';
      toast('该声源暂不可试听');
    }
    refreshOpenSheet();
  } catch (e) {
    sw.prevId = '';
    refreshOpenSheet();
    toast('试听失败：' + (e.message || e));
  }
}

function restoreSourceOriginal() {
  const sw = S.srcSwitch;
  sw.prevId = '';
  if (typeof exitPreviewMode === 'function') exitPreviewMode();
  else S.previewPath = null;
  const t = sw.track;
  if (t && A) {
    A.playEx(t.path, t.title || '', t.artist || '', t.cover || '');
    if (sw.savedPos > 2) {
      setTimeout(() => { try { A.seek(Math.round(sw.savedPos * 1000)); } catch (e) { } }, 220);
    }
    S.playing = true;
    if (typeof showMini === 'function') showMini(t);
    if (typeof loadLyrics === 'function') loadLyrics(t);
    paintPlayIcon();
  }
  refreshOpenSheet();
}

async function applySourceCand(idx) {
  const sw = S.srcSwitch;
  const item = sw.cands[idx];
  const t = sw.track;
  if (!item || !item.v || !t) return;
  if (!storageOK()) { closeSheet(); askStorage(); return; }
  const v = item.v;
  sw.busyId = String(v.mainTrackId);
  sw.dlPct = 5;
  sw.dlText = '正在获取高音质下载地址…';
  sw.dlErr = '';
  refreshOpenSheet();
  try {
    let u = await window.neta.songUrl(v.mainTrackId);
    if ((!u || !u.url) && window.neta.songUrlV1) {
      u = await window.neta.songUrlV1(v.mainTrackId, 'exhigh');
    }
    if (!u || !u.url) throw new Error('拿不到该声源的音频地址（可能受版权或网络限制）');
    sw.dlPct = 12;
    sw.dlText = '正在下载替换音频文件…';
    refreshOpenSheet();
    const oldPath = t.path;
    const fileName = String(oldPath).split('/').pop() || (String(t.title || '未知歌曲').replace(/[\\/:*?"<>|]/g, '_') + '.mp3');
    let oldMeta = {};
    try { oldMeta = JSON.parse(localStorage.getItem('meta:' + oldPath) || '{}') || {}; } catch (e) { oldMeta = {}; }
    const authDur = +(sw.refDurSource && sw.refDurSource !== 'file' ? sw.refDur : 0)
      || +(t.metaDuration || oldMeta.duration || 0)
      || +(v.duration || t.duration || 0);
    const dlCtx = {
      song: {
        id: t.songId || oldMeta.songId || 0,
        name: t.title || oldMeta.title || '',
        artist: t.artist || oldMeta.artist || '',
        album: t.album || oldMeta.album || '',
        cover: t.cover || oldMeta.cover || v.cover || '',
        duration: authDur,
        alias: t.alias || (oldMeta.alias ? String(oldMeta.alias).split('|') : []),
      },
      voice: v,
      lrc: '',
    };
    const res = await downloadOnce(u.url, fileName, '', dlCtx);
    if (!res || !res.ok) throw new Error((res && res.p) || '下载替换失败');
    const newPath = (res.p && res.p.indexOf('/') >= 0) ? res.p : oldPath;
    const updatedMeta = {
      artist: t.artist || oldMeta.artist || '',
      album: t.album || oldMeta.album || '',
      cover: t.cover || oldMeta.cover || v.cover || '',
      hasLrc: !!(t.hasLrc || oldMeta.hasLrc),
      title: t.title || oldMeta.title || '',
      alias: Array.isArray(t.alias) ? t.alias.join('|') : (oldMeta.alias || ''),
      songId: t.songId || oldMeta.songId || 0,
      lrcSongId: oldMeta.lrcSongId || 0,
      duration: authDur,
      voiceId: v.voiceId || v.mainTrackId,
      mainTrackId: v.mainTrackId,
      voiceTitle: v.title || '',
      source: oldMeta.source || 'import',
      v: 3,
    };
    try {
      localStorage.setItem('meta:' + newPath, JSON.stringify(updatedMeta));
      if (newPath !== oldPath) localStorage.setItem('meta:' + oldPath, JSON.stringify(updatedMeta));
    } catch (e) { }
    if (typeof writeMetaSidecar === 'function') writeMetaSidecar(newPath, updatedMeta);
    S._libDirty = true;
    t.duration = v.duration || t.duration;
    if (authDur > 0) t.metaDuration = authDur;
    if (newPath !== oldPath) {
      S.queuePaths = S.queuePaths.map((p) => p === oldPath ? newPath : p);
      if (Array.isArray(S.hist)) S.hist = S.hist.map((p) => p === oldPath ? newPath : p);
      if (Array.isArray(S.originalQueuePaths) && S.originalQueuePaths.length) {
        S.originalQueuePaths = S.originalQueuePaths.map((p) => p === oldPath ? newPath : p);
      }
      if (S.favs.has(oldPath)) { S.favs.delete(oldPath); S.favs.add(newPath); saveFavs(); }
      S.playlists.forEach((pl) => { pl.tracks = pl.tracks.map((p) => p === oldPath ? newPath : p); });
      savePlaylists();
      t.path = newPath;
    }
    if (typeof loadLibraryAsync === 'function') await loadLibraryAsync();
    else loadLibrary();
    const fresh = trackByPath(newPath) || t;
    fresh.duration = v.duration || fresh.duration;
    if (authDur > 0) fresh.metaDuration = authDur;
    fresh.lufs = null;
    fresh.peakDb = null;
    fresh.gainDb = null;
    fresh.loudnessMeasured = false;
    sw.busyId = '';
    sw.prevId = '';
    sw.dlPct = 100;
    sw.dlErr = '';
    closeSheet();
    S.playing = true;
    applyCurrentTrackGain();
    if (A) A.playEx(fresh.path, fresh.title || '', fresh.artist || '', fresh.cover || '');
    prefetchNextTrackLoudnessMobile();
    showMini(fresh);
    loadLyrics(fresh);
    paintPlayIcon();
    render();
    toast('已更换声源：' + (v.title || ''));
  } catch (e) {
    sw.busyId = '';
    sw.dlErr = '更换声源失败：' + (e.message || e);
    refreshOpenSheet();
    toast(sw.dlErr);
  }
}
