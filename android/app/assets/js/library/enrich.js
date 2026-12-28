/*
 * library/enrich.js — 曲目补全（补标签/歌词/封面）与删除。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

/* ---------------- 本地扫描与曲目补全（带进度条、局部更新与错误反馈） ---------------- */
let enriching = false;

async function manualRescan() {
  grabBridge();
  const prevCount = S.tracks.length;
  startTask('scan', '正在扫描本地音乐…', '正在遍历 /sdcard/Music 与应用私有目录', 3, false);
  stepTask(1, '触发系统媒体库扫描 (MediaScanner)…');
  try {
    if (A && A.rescan) A.rescan();
  } catch (e) {
    recordTaskError('系统媒体库触发', e.message || String(e));
  }
  await new Promise((r) => setTimeout(r, 450));
  stepTask(2, '正在读取音频文件列表与缓存标签…');
  try {
    await loadLibraryAsync();
  } catch (e) {
    recordTaskError('读取本地音频列表', e.message || String(e));
  }
  // 检查权限与目录可读性诊断
  try {
    if (A && (typeof A.storageInfoAsync === 'function' || typeof A.storageInfo === 'function')) {
      const d = await getStorageInfoAsync();
      if (!d.allFiles) {
        recordTaskError('存储权限提醒', '尚未开启「所有文件访问权限」，Android 11+ 可能无法读写公共 Music 目录（可在「我的 → 存储权限」开启）');
      }
      if (!d.publicListable && d.privateAudio === 0) {
        recordTaskError('公共音乐目录不可读', '无法列出公共 Music 目录文件，请检查存储权限');
      }
    }
  } catch (e) { }
  const nowCount = S.tracks.length;
  const diff = nowCount - prevCount;
  const diffTxt = diff > 0 ? `新增 ${diff} 首` : diff < 0 ? `减少 ${Math.abs(diff)} 首` : '曲目数无变化';
  if (nowCount === 0 && !S.task.errors.length) {
    recordTaskError('扫描结果为空', '未在 /sdcard/Music 或 /sdcard/Music/music-play 发现音频文件');
  }
  finishTask(
    `本地音乐扫描完成（共 ${nowCount} 首）`,
    `${diffTxt}${S.task.errors.length ? ` · 发现 ${S.task.errors.length} 项提醒` : ' · 全部正常'}`,
    4500
  );
  render();
}

function updateTrackDomInPlace(t) {
  if (!t || !t.path) return;
  const idx = S.tracks.indexOf(t);
  if (idx < 0) return;
  document.querySelectorAll(`[data-song="${idx}"]`).forEach((row) => {
    const cov = row.querySelector('[data-cover]');
    if (cov) coverFor(t, cov);
    const sub = row.querySelector('.row-sub');
    if (sub) sub.textContent = `${t.artist || '未知艺人'} · ${fmt(t.duration)}${t.hasLrc ? ' · 词' : ''}`;
  });
}

async function addToPlaylist(t) {
  if (!t) return;
  openSheet('addpl', t);
}

function deleteTrack(t) {
  if (!t) return;
  openSheet('del', t);
}

let _enrichIoSeq = 0;
const _enrichSaveLrcPending = new Map();
const _enrichBitratePending = new Map();

window.__onSaveLyricResp = function (reqId, ok) {
  const key = String(reqId || '');
  const resolve = _enrichSaveLrcPending.get(key);
  if (!resolve) return;
  _enrichSaveLrcPending.delete(key);
  resolve(!!ok);
};

window.__onBitrateResp = function (reqId, kbps) {
  const key = String(reqId || '');
  const resolve = _enrichBitratePending.get(key);
  if (!resolve) return;
  _enrichBitratePending.delete(key);
  resolve(Number(kbps) || 0);
};

function saveLyricAsyncCompat(path, text) {
  if (A && typeof A.saveLyricAsync === 'function') {
    return new Promise((resolve) => {
      const reqId = 'sl' + (++_enrichIoSeq);
      const timer = setTimeout(() => {
        if (_enrichSaveLrcPending.delete(reqId)) resolve(false);
      }, 15000);
      _enrichSaveLrcPending.set(reqId, (ok) => { clearTimeout(timer); resolve(!!ok); });
      try { A.saveLyricAsync(reqId, path, text); } catch (e) {
        if (_enrichSaveLrcPending.delete(reqId)) { clearTimeout(timer); resolve(false); }
      }
    });
  }
  try { return Promise.resolve(!!(A && A.saveLyric && A.saveLyric(path, text))); } catch (e) { return Promise.resolve(false); }
}

function getBitrateAsyncCompat(path) {
  if (A && typeof A.bitrateAsync === 'function') {
    return new Promise((resolve) => {
      const reqId = 'br' + (++_enrichIoSeq);
      const timer = setTimeout(() => {
        if (_enrichBitratePending.delete(reqId)) resolve(0);
      }, 10000);
      _enrichBitratePending.set(reqId, (kbps) => { clearTimeout(timer); resolve(Number(kbps) || 0); });
      try { A.bitrateAsync(reqId, path); } catch (e) {
        if (_enrichBitratePending.delete(reqId)) { clearTimeout(timer); resolve(0); }
      }
    });
  }
  try { return Promise.resolve(A && A.bitrate ? A.bitrate(path) : 0); } catch (e) { return Promise.resolve(0); }
}

/** 判断 LRC 是否包含除词曲信息/纯音乐提示以外的有效歌词正文 */
function isMeaningfulLrc(txt) {
  if (!txt || String(txt).trim().length <= 30) return false;
  const rawLines = String(txt).split(/\r?\n/);
  const metaOrInstRe = /^(?:作[词詞]|作曲|编[曲]?|編曲|制作人?|混音|母带|录音|演唱|歌手|纯音乐[，,]?\s*请欣赏|此歌曲为没有填词的纯音乐)/i;
  let bodyLines = 0;
  let bodyChars = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const body = rawLines[i].replace(/^\s*(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]\s*)+/g, '').trim();
    if (!body || /^\[[^\]]+\]$/.test(body)) continue;
    if (metaOrInstRe.test(body)) continue;
    bodyLines++;
    bodyChars += body.length;
  }
  return bodyLines >= 1 && bodyChars >= 8;
}

/** 从本地 .lrc 提取作词/作曲/语种线索，辅助无歌手同名曲目消歧（如《月光》作词:廉 + 日文假名） */
function extractLrcHints(t) {
  const hints = { credits: [], hasKana: false, hasHangul: false, hasHan: false, hasText: false };
  if (!t || !t.hasLrc || !t.path || !A) return hints;
  try {
    const lrcPath = t.path.replace(/\.[^.]+$/, '') + '.lrc';
    let txt = A.readText ? A.readText(lrcPath) : null;
    if (!txt && A.loadLyric) txt = A.loadLyric(t.path);
    if (!txt && A.loadLyricByBase) txt = A.loadLyricByBase(t.path);
    if (!txt) return hints;
    hints.hasText = true;
    const head = String(txt).slice(0, 3000);
    hints.hasKana = /[\u3040-\u30ff]/.test(head);
    hints.hasHangul = /[\uac00-\ud7af]/.test(head);
    hints.hasHan = /[\u4e00-\u9fff]/.test(head);
    const seen = new Set();
    const lines = head.split(/\r?\n/).slice(0, 18);
    for (let i = 0; i < lines.length; i++) {
      const body = lines[i].replace(/^\s*(?:\[\d{1,2}:\d{1,2}(?:[.:]\d{1,3})?\]\s*)+/, '').trim();
      const m = body.match(/^(?:作[词詞]|作曲|编[曲]?|編曲|演唱|歌手|词[曲]?|lyric(?:s|ist)?|compos(?:er|ed)|artist)\s*[:：]\s*(.+)$/i);
      if (!m) continue;
      const parts = m[1].split(/[\/、,&，;；]/).map((s) => s.trim()).filter((s) => s.length >= 1 && s.length <= 24);
      for (let j = 0; j < parts.length; j++) {
        const key = parts[j].toLowerCase();
        if (!seen.has(key)) { seen.add(key); hints.credits.push(parts[j]); }
      }
    }
  } catch (e) { }
  return hints;
}

/** 严格评估补齐候选曲目：硬时长门控（>15s 必拒）+ 标题/歌手/LRC 语种与词曲线索打分 */
function scoreEnrichCandidate(t, cand, lrcHints) {
  if (!cand || !cand.name) return { score: -999, bad: true, reason: '候选无效' };
  const sTitle = String(t.title || '').trim();
  const cName = String(cand.name || '').trim();
  const ntRaw = normNameRaw(sTitle), nt = normName(sTitle);
  const ncRaw = normNameRaw(cName), nc = normName(cName);
  const aliases = Array.isArray(cand.alias) ? cand.alias : [];

  let tScore = 0;
  if (ntRaw && ncRaw && ntRaw === ncRaw) tScore = 60;
  else if (nt && nc && nt === nc) tScore = 55;
  else if (aliases.some((al) => { const na = normNameRaw(al); return na && (na === ntRaw || na === nt); })) tScore = 50;
  else if (ntRaw && ncRaw && (ncRaw.indexOf(ntRaw) >= 0 || ntRaw.indexOf(ncRaw) >= 0)) tScore = 36;
  else if (nt && nc && (nc.indexOf(nt) >= 0 || nt.indexOf(nc) >= 0)) tScore = 32;
  if (tScore === 0) return { score: -100, bad: true, reason: '标题不匹配' };

  // 硬时长门控：本地曲目与候选都有时长时，误差超过 15 秒直接否决（杜绝胡彦斌 274s 误配神椿 201s）
  const localDur = +(t.duration || 0);
  const candDur = +(cand.duration || 0);
  let dScore = 0;
  let gap = null;
  if (localDur > 0 && candDur > 0) {
    gap = Math.abs(candDur - localDur);
    if (gap > 15) return { score: -80, bad: true, gap: gap, reason: '时长相差 ' + Math.round(gap) + 's' };
    if (gap <= 3) dScore = 60;
    else if (gap <= 6) dScore = 44;
    else if (gap <= 10) dScore = 26;
    else dScore = 10;
  }

  // 已有歌手时必须核对歌手一致性，禁止换歌手
  let aScore = 0;
  const localArtist = String(t.artist || '').trim();
  const candArtist = String(cand.artist || '').trim();
  if (localArtist) {
    const naLocal = normNameRaw(firstArtistClean(localArtist)) || normNameRaw(localArtist);
    const naCand = normNameRaw(candArtist);
    if (naLocal && naCand && (naCand.indexOf(naLocal) >= 0 || naLocal.indexOf(naCand) >= 0)) {
      aScore = 40;
    } else {
      return { score: -70, bad: true, gap: gap, reason: '歌手不一致' };
    }
  }

  // 本地 .lrc 线索加权（假名/韩文/词曲作者）
  let lrcBonus = 0;
  if (lrcHints && lrcHints.hasText) {
    const metaBlob = [cand.name, cand.artist, cand.album].concat(aliases).join(' ');
    const candHasKana = /[\u3040-\u30ff]/.test(metaBlob);
    const candHasHangul = /[\uac00-\ud7af]/.test(metaBlob);
    if (lrcHints.hasKana) {
      if (candHasKana) lrcBonus += 14;
      else if (/国语|电视剧|秦时明月|中国|动画《[^》]*》主题曲/.test(metaBlob) && !localArtist) lrcBonus -= 18;
    }
    if (lrcHints.hasHangul && candHasHangul) lrcBonus += 14;
    if (lrcHints.credits && lrcHints.credits.length) {
      const nBlob = normNameRaw(metaBlob);
      for (let i = 0; i < lrcHints.credits.length; i++) {
        const cr = normNameRaw(lrcHints.credits[i]);
        if (cr && cr.length >= 2 && nBlob.indexOf(cr) >= 0) { lrcBonus += 20; break; }
      }
    }
  }

  const total = tScore + dScore + aScore + lrcBonus;
  // 无歌手且无时长校验时，短通用名（≤3 字）宁缺毋滥
  if (!localArtist && gap === null && ntRaw.length <= 3) {
    return { score: total, bad: true, gap: null, reason: '缺少歌手与时长依据，无法安全消歧' };
  }
  const minThreshold = localDur > 0 && candDur > 0 ? 78 : 85;
  return { score: total, bad: total < minThreshold, gap: gap, reason: total < minThreshold ? '置信度不足' : '' };
}

async function enrichTracks(manual) {
  if (enriching) {
    if (manual) toast('正在后台匹配封面与歌词，请稍候…');
    return;
  }
  if (!window.neta) {
    if (manual) {
      startTask('enrich', '匹配封面与歌词失败', '当前处于离线模式或网络组件未就绪', 1, false);
      recordTaskError('网络模块', 'window.neta 不可用');
      finishTask('匹配封面与歌词失败', '请检查网络连接');
    }
    return;
  }
  const todo = S.tracks.filter((t) => {
    if (manual) {
      return !t.hasLrc || !t.artist || (!t.cover && !S.covers.get(t.path));
    }
    if (t._enriched) return false;
    const cached = localStorage.getItem('meta:' + t.path);
    if (cached) {
      try {
        const m = JSON.parse(cached);
        if (!t.artist && m.artist) t.artist = m.artist;
        if (!t.cover && m.cover) t.cover = m.cover;
        t.hasLrc = t.hasLrc || !!m.hasLrc;
        if ((!t.alias || !t.alias.length) && m.alias) t.alias = String(m.alias).split('|').filter(Boolean);
        if (m.title && (!t.title || t.title.length > 40)) t.title = m.title;
        if (m.v >= 2) { t._enriched = true; return false; }
      } catch (e) { }
      return true;
    }
    return true;
  }).slice(0, manual ? Infinity : 12);

  if (!todo.length) {
    if (manual) {
      startTask('enrich', '封面与歌词检查完成', '所有本地曲目均已有封面、歌手与歌词', 1, false);
      finishTask('无需补齐', '所有曲目均已有完整封面与歌词', 3200);
    }
    return;
  }

  enriching = true;
  window.__enrichStop = false;
  startTask('enrich', '正在匹配封面与歌词', `准备处理 ${todo.length} 首曲目…`, todo.length, false, '停止');
  let done = 0, okCnt = 0;
  try {
    for (const t of todo) {
      if (window.__enrichStop) break;
      await waitNavYield();
      done++;
      stepTask(done, `正在匹配 (${done}/${todo.length})：${t.title || '未知'}`);
      try {
        const lrcHints = extractLrcHints(t);
        const q = (t.title + ' ' + (t.artist || '')).trim();
        const rawList = await window.neta.searchSongs(q, 20);
        const merged = [];
        const seenIds = new Set();
        const pushCands = (arr) => {
          (arr || []).forEach((x) => {
            if (x && x.id != null && !seenIds.has(String(x.id))) {
              seenIds.add(String(x.id));
              merged.push(x);
            }
          });
        };
        pushCands(rawList);
        // 无歌手但本地 .lrc 有词曲作者线索时，追加一次「歌名 + 词曲作者」检索提升命中率
        if (!t.artist && lrcHints.credits.length) {
          try {
            const q2 = (t.title + ' ' + lrcHints.credits[0]).trim();
            if (q2 !== q) pushCands(await window.neta.searchSongs(q2, 12));
          } catch (e2) { }
        }
        let best = null;
        for (let ci = 0; ci < merged.length; ci++) {
          const sc = scoreEnrichCandidate(t, merged[ci], lrcHints);
          if (!sc.bad && (!best || sc.score > best.score)) {
            best = { song: merged[ci], score: sc.score, gap: sc.gap };
          }
        }
        const hit = best ? best.song : null;
        if (!hit) {
          t._enriched = true;
          recordTaskError(t.title || t.path, `未找到高置信匹配（已按时长/语种门控跳过，防误配；建议用原分享链接「仅校准元数据」）`);
          continue;
        }
        if (!t.artist) t.artist = hit.artist || '';
        if (!t.album && hit.album) t.album = hit.album;
        if (hit.cover) {
          t.cover = hit.cover;
          setCoverCache(t.path, hit.cover);
        }
        let hasLrc = t.hasLrc;
        let lrcErr = '';
        if (!hasLrc) {
          try {
            const ly = await window.neta.lyric(hit.id);
            const mergedLrc = ly ? (window.neta.mergeLrc ? window.neta.mergeLrc(ly.lrc || '', ly.tlyric || '') : (ly.lrc || '')) : '';
            if (isMeaningfulLrc(mergedLrc) && A && (A.saveLyricAsync || A.saveLyric)) {
              hasLrc = await saveLyricAsyncCompat(t.path, mergedLrc);
              t.hasLrc = hasLrc;
              if (!hasLrc) lrcErr = '写入本地 .lrc 失败（请检查存储权限）';
            } else {
              lrcErr = '网易云该曲目暂无有效歌词';
            }
          } catch (e2) {
            lrcErr = '拉取歌词失败：' + (e2.message || e2);
          }
        }
        try { t.kbps = await getBitrateAsyncCompat(t.path); } catch (e) { }
        t._enriched = true;
        t._metaSource = 'enriched';
        if (!t.alias || !t.alias.length) t.alias = hit.alias || [];
        localStorage.setItem('meta:' + t.path, JSON.stringify({
          artist: t.artist,
          album: t.album || hit.album || '',
          cover: t.cover,
          hasLrc: hasLrc,
          alias: (t.alias || []).join('|'),
          title: t.title || hit.name || '',
          songId: hit.id || 0,
          duration: hit.duration || Math.round(t.duration || 0),
          source: 'enriched',
          v: 3,
        }));
        invalidateTrackHay(t);
        if (lrcErr && manual) {
          recordTaskError(t.title, lrcErr);
        } else {
          okCnt++;
        }
        updateTrackDomInPlace(t);
        if (S.page.name === 'health') render();
        await bgSleep(180);
      } catch (e) {
        t._enriched = true;
        recordTaskError(t.title || t.path, '网络或接口异常：' + (e.message || e));
      }
    }
  } finally {
    enriching = false;
    const stopMsg = window.__enrichStop ? '（已手动停止）' : '';
    finishTask(
      `封面与歌词匹配完成${stopMsg}`,
      `成功更新 ${okCnt} 首${S.task.errors.length ? ` · 跳过/异常 ${S.task.errors.length} 首` : ''}`,
      5000
    );
  }
}

const enrichMissing = () => enrichTracks(true);
