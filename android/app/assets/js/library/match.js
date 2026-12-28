/*
 * library/match.js — 本地检索与「歌名/时长」匹配打分（纯函数）。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

/* ---------------- 本地检索：标题/歌手/专辑/别名/文件名都认 ---------------- */
/** 去掉空白与标点后小写，给「rolling girl」→「rollinggirl」这种比较用 */
function idNorm(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[\s\-_—–·・.,，。:：;；!！?？'"“”‘’\/\\|~`+*#@&^%$=<>{}\[\]()（）【】「」]/g, '');
}
/** 曲目的别名/译名（已在 loadLibrary 注入到 t.alias，避免筛选热路径重复解析 localStorage） */
function trackAliases(t) {
  if (!t) return [];
  if (Array.isArray(t.alias) && t.alias.length) return t.alias;
  if (typeof t.alias === 'string' && t.alias) return t.alias.split('|');
  if (t._metaLoaded) return [];
  try {
    const meta = JSON.parse(localStorage.getItem('meta:' + t.path) || 'null');
    if (meta && meta.alias) return String(meta.alias).split('|');
  } catch (e) { }
  return [];
}

function invalidateTrackHay(t) {
  if (t) t._searchHay = '';
}

/** 一个曲目的可检索文本（预计算并缓存于 t._searchHay，筛选零 localStorage/正则开销） */
function trackHay(t) {
  if (!t) return '';
  if (t._searchHay) return t._searchHay;
  const base = String(t.path || '').split('/').pop().replace(/\.[^.]+$/, '');
  const hay = idNorm([t.title, t.artist, t.album, base, trackAliases(t).join(' ')].join(' '));
  t._searchHay = hay;
  return hay;
}
/** 本地检索：空关键词算命中 */

/** 本地检索：空关键词算命中 */
function matchTrack(t, kw) {
  const nq = idNorm(kw);
  if (!nq) return true;
  return trackHay(t).indexOf(nq) >= 0;
}

function filterLocalTracks(list, kw) {
  const src = Array.isArray(list) ? list : [];
  const nq = idNorm(kw);
  if (!nq) return src.slice();
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const t = src[i];
    if (t && trackHay(t).indexOf(nq) >= 0) out.push(t);
  }
  return out;
}

/* ---------------- 标题 / 时长比对（匹配纠错） ---------------- */
function firstArtistClean(a) {
  const raw = String(a || '').split(/[\/、,&]|feat\.?\s*/i).map((x) => x.trim()).filter(Boolean)[0] || '';
  return raw.replace(/\s*[（(【\[].*?[）)】\]]\s*/g, ' ').trim() || raw;
}

function unwrapSongQuotes(s) {
  return String(s == null ? '' : s).replace(/^[『「《【]+|[』」》】]+$/g, '').replace(/\s+/g, ' ').trim();
}

function looseSongName(s) {
  const raw = unwrapSongQuotes(s);
  const stripped = raw
    .replace(/\s+[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/^[（(【\[][^）)】\]]*[）)】\]]\s+/g, '')
    .replace(/[（(][^）)]*(?:feat\.?|ver\.?|version|edit|mix|ost|op|ed|inst|off\s*vocal)[^）)]*[）)]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length >= 2 ? stripped : raw;
}

function normNameRaw(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/^声音[:：]?\s*/, '')
    .replace(/^\d{1,3}\s*[-._、)\]]\s*/, '')
    .replace(/^\d{2}\s+(?=[a-z\u4e00-\u9fa5])/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function normName(s) {
  const stripped = String(s == null ? '' : s)
    .replace(/^声音[:：]?\s*/, '')
    .replace(/^\d{1,3}\s*[-._、)\]]\s*/, '')
    .replace(/^\d{2}\s+(?=[a-z\u4e00-\u9fa5])/i, '')
    .replace(/\s+[【\[（(][^】\]）)]*[】\]）)]/g, ' ')
    .replace(/^[【\[（(][^】\]）)]*[】\]）)]\s*/g, ' ')
    .replace(/[（(][^）)]*(?:feat\.?|ver\.?|version|edit|mix|ost|op|ed|inst|off\s*vocal)[^）)]*[）)]/gi, ' ');
  const k = normNameRaw(stripped);
  return k.length >= 2 ? k : normNameRaw(s);
}

function splitArtistTokens(a) {
  const out = [];
  const seen = new Set();
  String(a || '').split(/[\/、,&]|feat\.?\s*/i).forEach((part) => {
    const clean = part.trim().replace(/\s*[（(【\[].*?[）)】\]]\s*/g, ' ').trim() || part.trim();
    const k = normNameRaw(clean);
    if (k.length >= 2 && !seen.has(k)) { seen.add(k); out.push(k); }
  });
  return out;
}

function extractFeatTokens(s) {
  const out = [];
  const re = /(?:feat\.?|ft\.?)\s*([^)\]）】]+)/gi;
  let m;
  while ((m = re.exec(String(s || ''))) !== null) {
    String(m[1] || '').split(/[\/、,&]/).forEach((part) => {
      const k = normNameRaw(part);
      if (k.length >= 2) out.push(k);
    });
  }
  return out;
}

function durGap(songDur, voiceDur) {
  const a = Math.round(+(songDur || 0)), b = Math.round(+(voiceDur || 0));
  if (a <= 0 || b <= 0) return null;
  return b - a;
}

function scoreVoice(song, v) {
  const sName = String((song && song.name) || '');
  const sArtist = String((song && song.artist) || '');
  const vTitle = String((v && v.title) || '').replace(/^声音[:：]?\s*/, '').trim();
  const nsRaw = normNameRaw(sName), ns = normName(sName);
  const nvRaw = normNameRaw(vTitle), nv = normName(vTitle);
  const fa = normNameRaw(firstArtistClean(sArtist));
  let tScore = 0, tKind = 'none';
  if (!nsRaw && sName.trim()) {
    const sym = sName.trim();
    if (vTitle.indexOf(sym) >= 0 || vTitle.indexOf('_') >= 0 || vTitle.indexOf('-') >= 0) {
      tScore = (fa && nvRaw.indexOf(fa) >= 0) ? 60 : 40;
      tKind = 'exact';
    }
  } else {
    if (nsRaw && nvRaw === nsRaw) {
      tScore = 72; tKind = 'exact';
    } else if (nsRaw.length >= 4 && nvRaw.indexOf(nsRaw) >= 0) {
      tScore = 64; tKind = 'exact';
    }
    if (song && Array.isArray(song.alias)) {
      song.alias.forEach((al) => {
        const ka = normNameRaw(al);
        if (ka && (nvRaw === ka || nv === ka) && tScore < 62) {
          tScore = 62; tKind = 'exact';
        }
      });
    }
    const candsS = [nsRaw, ns];
    if (song && Array.isArray(song.alias)) {
      song.alias.forEach((al) => { const k = normNameRaw(al); if (k) candsS.push(k); });
    }
    const candsV = [nvRaw, nv];
    for (const ks of candsS) {
      for (const kv of candsV) {
        if (!ks || !kv) continue;
        if (kv === ks) { if (tScore < 56) { tScore = 56; tKind = 'exact'; } }
        else if (kv.indexOf(ks) >= 0) { if (tScore < 46) { tScore = 46; tKind = 'contains'; } }
        else if (ks.indexOf(kv) >= 0 && kv.length >= Math.max(2, Math.floor(ks.length * 0.45))) {
          if (tScore < 40) { tScore = 40; tKind = 'contains'; }
        }
      }
    }
    if (tKind === 'none' && ns && nv) {
      let k = 0;
      while (k < ns.length && k < nv.length && ns[k] === nv[k]) k++;
      const ratio = k / Math.max(ns.length, 1);
      tScore = Math.round(30 * ratio);
      if (ratio >= 0.6) tKind = 'prefix';
    }
  }
  const artistTokens = splitArtistTokens(sArtist);
  const vMetaHay = nvRaw + ' ' + normNameRaw(v && v.dj ? v.dj : '') + ' ' + normNameRaw(v && v.radio ? v.radio : '');
  let matchedArtists = 0;
  artistTokens.forEach((tk) => {
    if (vMetaHay.indexOf(tk) >= 0) matchedArtists++;
  });
  if (matchedArtists > 0) {
    tScore += Math.min(18, 10 + (matchedArtists - 1) * 6);
  }
  const sArtistNorm = normNameRaw(sArtist);
  const sFeats = extractFeatTokens(sName);
  if (sArtist || sFeats.length) {
    const vFeats = extractFeatTokens(vTitle);
    const hasConflictFeat = vFeats.some((ft) => ft.length >= 2 && nsRaw.indexOf(ft) < 0 && sArtistNorm.indexOf(ft) < 0);
    if (hasConflictFeat) tScore -= 20;
  }
  const g = durGap(song.duration, v.duration);
  let score = tScore;
  let bad = false, badKind = '';
  if (tKind === 'none') { bad = true; badKind = 'title'; }
  if (g === null) {
    score += 8;
  } else {
    const ag = Math.abs(g);
    if (ag <= 3) score += 55;
    else if (ag <= 10) score += 34;
    else if (ag <= 20) score += 12;
    else if (ag <= 30) score -= 10;
    else score -= 70;
    if (ag > 30) { bad = true; if (!badKind) badKind = 'dur'; }
  }
  const varTitleRe = /纯伴|伴奏|消音|纯音乐|inst(rumental)?\b|off\s*vocal|karaoke|钢琴版|吉他版|八音盒|铃声|片段|试听|翻唱|\bcover(ed)?\b|\bremix\b|\bedit\b|dj版|降调|升调|[×x]\s*0\.\d+|0\.\d+\s*[×x]|slowed|nightcore|倍速|the\s+first\s+take|\bacoustic\b|\bpiano\b|\blive\b|生演奏|歌ってみた|one\s+chorus|tv\s*size/i;
  const varRadioRe = /翻唱|伴奏|纯伴|消音|\bcover(ed)?\b|歌ってみた|生演奏|\bacoustic\b|\blive\b|the\s+first\s+take|钢琴版|吉他版|八音盒|tv\s*size|nightcore|slowed|倍速/i;
  const vRadioDj = String((v && v.radio) || '') + ' ' + String((v && v.dj) || '');
  const isTitleVar = varTitleRe.test(vTitle) && !varTitleRe.test(sName);
  const isRadioVar = varRadioRe.test(vRadioDj) && !varRadioRe.test(sName) && !varRadioRe.test(sArtist);
  if (isTitleVar || isRadioVar) {
    score -= 45; bad = true; if (!badKind) badKind = 'variant';
  }
  const why = badKind === 'title' ? '标题对不上' : badKind === 'dur' ? '时长差 ' + fmt(Math.abs(g)) : badKind === 'variant' ? '疑似非原曲版本' : '';
  return { score: score, gap: g, bad: bad, badKind: badKind, why: why, tKind: tKind };
}

function pickVoice(song, cands) {
  let best = null;
  const scored = [];
  (cands || []).forEach(function (v) {
    const s = scoreVoice(song, v);
    const one = { v: v, score: s.score, gap: s.gap, bad: s.bad, badKind: s.badKind, why: s.why };
    scored.push(one);
    if (!best || (!one.bad && best.bad) || (one.bad === best.bad && one.score > best.score)) best = one;
  });
  return { best: best && !best.bad ? best : null, top: best, scored: scored };
}
