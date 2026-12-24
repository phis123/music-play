/*
 * views/settings.js — 设置页（旗舰重构：分组内嵌卡片 + 纯 CSS Switch + LUFS 校准进度条 + 统一 SVG）。
 * 依赖：window.MP（本文件自行初始化）；无打包器，按 index.html 顺序加载。
 */
'use strict';
window.MP = window.MP || {};

function viewSettings() {
  const curRoot = (function () { try { return (A && A.rootDir) ? A.rootDir() : '/storage/emulated/0/Music/music-play'; } catch (e) { return '/storage/emulated/0/Music/music-play'; } })();
  const gainMapCount = Object.keys(getTrackGainMap()).length;
  const playCountsCount = Object.keys(getPlayCounts()).length;
  let cachedLoudCount = S.tracks.filter((x) => !!(x && x.loudnessMeasured)).length;
  try {
    if (A && typeof A.loudnessStats === 'function') {
      const st = JSON.parse(A.loudnessStats() || '{}');
      cachedLoudCount = Math.min(S.tracks.length, Math.max(cachedLoudCount, Number(st.cached) || 0));
    }
  } catch (e) { }
  const loudPct = S.tracks.length ? Math.round((cachedLoudCount / S.tracks.length) * 100) : 0;
  const lrcColors = [
    ['#d91b48', '绯红'],
    ['#4da3ff', '极光蓝'],
    ['#10b981', '翡翠绿'],
    ['#f59e0b', '琥珀金'],
    ['#a855f7', '暮光紫'],
    ['#ffffff', '纯净白'],
  ];
  const hasPerm = storageOK();
  const overlayOn = (function () {
    try { return !!(A && typeof A.overlayShown === 'function' && A.overlayShown()); } catch (e) { return !!S.overlayShown; }
  })();
  const overlayLocked = overlayOn && (function () {
    try {
      if (A && typeof A.isOverlayLocked === 'function') return !!A.isOverlayLocked();
      if (A && typeof A.overlayLocked === 'function') return !!A.overlayLocked();
    } catch (e) { }
    return !!S.overlayLocked;
  })();
  S.overlayShown = overlayOn;
  S.overlayLocked = overlayLocked;
  return `<div class="page-shell">${backBar('设置')}<div class="set-wrap">
    <div class="set-group">
      <div class="set-group-label">曲库与存储</div>
      <div class="set-card">
        <div class="set-card-head">
          <span class="set-ico tone-red">${ico('folder')}</span>
          <div class="set-card-meta">
            <div class="set-card-title">曲库与下载目录</div>
            <div class="set-card-desc">管理本地扫描路径、下载保存位置与系统存储权限</div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">当前目录（已扫 ${S.tracks.length} 首）</div>
            <div class="set-row-sub">${esc(curRoot)}</div>
          </div>
          <div class="set-row-ctrl">
            <button class="hero-btn pri" type="button" data-set-dir="picker">${ico('folder', 'ico-xs')}<span>调整目录</span></button>
            <button class="hero-btn" type="button" data-rescan="1">${ico('refresh', 'ico-xs')}<span>重新扫描</span></button>
            <button class="hero-btn${hasPerm ? '' : ' danger'}" type="button" data-storage="1">${ico(hasPerm ? 'shield' : 'alert', 'ico-xs')}<span>${hasPerm ? '存储权限正常' : '开启存储权限'}</span></button>
          </div>
        </div>
      </div>
    </div>

    <div class="set-group">
      <div class="set-group-label">声音与响度平衡</div>
      <div class="set-card">
        <div class="set-card-head">
          <span class="set-ico tone-blue">${ico('wave')}</span>
          <div class="set-card-meta">
            <div class="set-card-title">LUFS 音量平衡</div>
            <div class="set-card-desc">基于 ITU-R BS.1770-4 (LUFS) 真响度测算 + 原生 DynamicsProcessing 透明限幅</div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">全局自动音量平衡</div>
            <div class="set-row-sub">自动衰减过响音源、适度提升偏轻音源，支持单曲独立微调</div>
          </div>
          <div class="set-row-ctrl">
            <label class="switch" aria-label="全局自动音量平衡">
              <input type="checkbox" data-set-norm-switch="1" ${S.normEnabled ? 'checked' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">目标响度基准</div>
            <div class="set-row-sub">标准 (-14 LUFS) 对齐流媒体；夜间更柔和；人声增强适合偏轻播客</div>
          </div>
          <div class="set-row-ctrl">
            <div class="set-seg">
              <button type="button" data-set-preset="standard" class="${S.normPreset === 'standard' ? 'on' : ''}">标准</button>
              <button type="button" data-set-preset="night" class="${S.normPreset === 'night' ? 'on' : ''}">夜间</button>
              <button type="button" data-set-preset="boost" class="${S.normPreset === 'boost' ? 'on' : ''}">增强</button>
            </div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">曲库响度校准进度（${loudPct}%）</div>
            <div class="set-row-sub" id="mobLoudnessStatsText">已精确测算 ${cachedLoudCount} / ${S.tracks.length} 首（支持 MP3/FLAC/M4A/OGG/WAV）</div>
            <div class="lufs-meter-wrap"><div class="lufs-meter-bar" id="mobLoudnessMeterBar" style="width:${loudPct}%"></div></div>
          </div>
          <div class="set-row-ctrl">
            <button class="hero-btn pri" type="button" data-set-analyzeloud="1">${ico('wave', 'ico-xs')}<span>分析未测曲目</span></button>
            <button class="hero-btn" type="button" data-set-clearloud="1" ${cachedLoudCount ? '' : 'disabled'}>${ico('del', 'ico-xs')}<span>清除缓存</span></button>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">单曲独立微调记录</div>
            <div class="set-row-sub">已为 ${gainMapCount} 首歌保存独立增益偏移</div>
          </div>
          <div class="set-row-ctrl">
            <button class="hero-btn" type="button" data-set-cleargains="1" ${gainMapCount ? '' : 'disabled'}>${ico('del', 'ico-xs')}<span>清空单曲微调</span></button>
          </div>
        </div>
      </div>
    </div>

    <div class="set-group">
      <div class="set-group-label">播放与歌词外观</div>
      <div class="set-card">
        <div class="set-card-head">
          <span class="set-ico tone-green">${ico('shuffle')}</span>
          <div class="set-card-meta">
            <div class="set-card-title">随机播放策略</div>
            <div class="set-card-desc">选择「随机播放」模式下的下一首抽选算法</div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">抽选算法</div>
            <div class="set-row-sub">${
              S.randomStrategy === 'no-repeat'
                ? '不重复随机：整轮播完前绝不重复抽中同一首歌（推荐）'
                : S.randomStrategy === 'rare-first'
                  ? '不常听优先：结合播放次数统计，优先抽选少听或未听过的歌曲'
                  : '真随机：每次切歌独立随机抽取'
            }</div>
          </div>
          <div class="set-row-ctrl">
            <div class="set-seg">
              <button type="button" data-set-rand="no-repeat" class="${S.randomStrategy === 'no-repeat' ? 'on' : ''}">不重复</button>
              <button type="button" data-set-rand="rare-first" class="${S.randomStrategy === 'rare-first' ? 'on' : ''}">不常听优先</button>
              <button type="button" data-set-rand="true-random" class="${S.randomStrategy === 'true-random' ? 'on' : ''}">真随机</button>
            </div>
          </div>
        </div>
      </div>

      <div class="set-card">
        <div class="set-card-head">
          <span class="set-ico tone-amber">${ico('palette')}</span>
          <div class="set-card-meta">
            <div class="set-card-title">桌面歌词与外观</div>
            <div class="set-card-desc">管理桌面悬浮歌词、锁定触摸穿透以及双语歌词字号与高亮色</div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">桌面悬浮歌词</div>
            <div class="set-row-sub">切到后台或其他应用时悬浮显示当前歌词，也可通过通知栏「词」三态切换</div>
          </div>
          <div class="set-row-ctrl">
            <label class="switch" aria-label="桌面悬浮歌词">
              <input type="checkbox" data-set-overlay-switch="1" ${overlayOn ? 'checked' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
        </div>
        <div class="set-row" style="${overlayOn ? '' : 'opacity:.55'}">
          <div class="set-row-main">
            <div class="set-row-label">锁定桌面歌词穿透</div>
            <div class="set-row-sub">${overlayOn ? '开启后点击歌词直接穿透到底层应用，可在通知栏「词🔒」或此处解锁' : '请先开启桌面悬浮歌词'}</div>
          </div>
          <div class="set-row-ctrl">
            <label class="switch" aria-label="锁定桌面歌词穿透">
              <input type="checkbox" data-set-overlay-lock-switch="1" ${overlayLocked ? 'checked' : ''} ${overlayOn ? '' : 'disabled'}>
              <span class="switch-track"></span>
            </label>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">歌词字号（当前 ${S.lrcSize}px）</div>
            <div class="set-row-sub">支持预设档位或 14px ~ 28px 连续调节</div>
          </div>
          <div class="set-row-ctrl">
            <div class="set-seg">
              <button type="button" data-set-lrcsz="15" class="${S.lrcSize === 15 ? 'on' : ''}">小</button>
              <button type="button" data-set-lrcsz="18" class="${S.lrcSize === 18 ? 'on' : ''}">标准</button>
              <button type="button" data-set-lrcsz="21" class="${S.lrcSize === 21 ? 'on' : ''}">大</button>
              <button type="button" data-set-lrcsz="24" class="${S.lrcSize === 24 ? 'on' : ''}">特大</button>
            </div>
            <input type="range" id="mobLrcSizeRange" class="set-range" min="14" max="28" step="1" value="${S.lrcSize}">
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">当前句高亮色</div>
            <div class="set-row-sub">点选配色即时生效</div>
          </div>
          <div class="set-row-ctrl">
            <div class="set-swatches">
              ${lrcColors.map(([c, name]) => `<span class="set-swatch${S.lrcColor.toLowerCase() === c ? ' on' : ''}" data-set-lrccolor="${c}" title="${name}" style="background:${c}"></span>`).join('')}
            </div>
          </div>
        </div>
        <div class="set-preview-box">
          <div id="mobLrcPrevEn" style="font-size:${S.lrcSize + 2}px;color:${esc(S.lrcColor)};font-weight:800">Can we pretend we're not angels through a cable?</div>
          <div id="mobLrcPrevZh" style="font-size:${S.lrcSize - 1}px;color:${esc(S.lrcColor)};font-weight:600;margin-top:4px;opacity:.9">我们能否假装自己不是隔着网线相望的天使？</div>
        </div>
      </div>
    </div>

    <div class="set-group">
      <div class="set-group-label">外观与曲库维护</div>
      <div class="set-card">
        <div class="set-card-head">
          <span class="set-ico tone-slate">${ico('sliders')}</span>
          <div class="set-card-meta">
            <div class="set-card-title">界面外观与维护</div>
            <div class="set-card-desc">主题切换、曲库体检、封面歌词补齐与缓存清理</div>
          </div>
        </div>
        <div class="set-row set-row--theme">
          <div class="set-row-main">
            <div class="set-row-label">界面外观</div>
            <div class="set-row-sub">${isCustomTheme(S.theme) ? ('当前主题：' + esc(THEME_LABELS[S.theme] || S.theme)) : (S.theme === 'auto' || S.theme === 'system' ? '自动随系统深浅色切换' : '浅色 / 深色 / 主题 / 跟随系统')}</div>
          </div>
          <div class="set-row-ctrl">
            <div class="set-seg set-seg--4">
              <button type="button" data-theme-set="light" class="${S.theme === 'light' ? 'on' : ''}">浅色</button>
              <button type="button" data-theme-set="dark" class="${S.theme === 'dark' ? 'on' : ''}">深色</button>
              <button type="button" data-theme-set="theme" class="${isCustomTheme(S.theme) ? 'on' : ''}">主题</button>
              <button type="button" data-theme-set="auto" class="${S.theme === 'auto' || S.theme === 'system' ? 'on' : ''}">跟随系统</button>
            </div>
          </div>
          ${isCustomTheme(S.theme) ? `
          <div class="theme-gallery">
            <div class="theme-card ${S.theme === 'ryo' || S.theme === 'ryo-dark' ? 'on' : ''}" data-theme-set="${(S.theme === 'ryo-dark' || S.theme === 'anon-dark') ? 'ryo-dark' : 'ryo'}">
              <img class="theme-card-ico" src="img/ryo/ryo-home.webp" alt="山田凉">
              <div class="theme-card-meta">
                <div class="theme-card-name">山田凉</div>
                <div class="theme-card-sub">
                  <span class="theme-dot" style="background:#3B5E98"></span>
                  <span class="theme-dot" style="background:#E8C547"></span>
                  <span>孤独摇滚</span>
                </div>
              </div>
              <div class="theme-card-modes">
                <button type="button" data-theme-set="ryo" class="${S.theme === 'ryo' ? 'on' : ''}">晴</button>
                <button type="button" data-theme-set="ryo-dark" class="${S.theme === 'ryo-dark' ? 'on' : ''}">夜</button>
              </div>
            </div>
            <div class="theme-card ${S.theme === 'anon' || S.theme === 'anon-dark' ? 'on' : ''}" data-theme-set="${(S.theme === 'ryo-dark' || S.theme === 'anon-dark') ? 'anon-dark' : 'anon'}">
              <img class="theme-card-ico" src="img/anon/anon-home.webp" alt="千早爱音">
              <div class="theme-card-meta">
                <div class="theme-card-name">千早爱音</div>
                <div class="theme-card-sub">
                  <span class="theme-dot" style="background:#E86F91"></span>
                  <span class="theme-dot" style="background:#7B92B2"></span>
                  <span>MyGO!!!!!</span>
                </div>
              </div>
              <div class="theme-card-modes">
                <button type="button" data-theme-set="anon" class="${S.theme === 'anon' ? 'on' : ''}">晴</button>
                <button type="button" data-theme-set="anon-dark" class="${S.theme === 'anon-dark' ? 'on' : ''}">夜</button>
              </div>
            </div>
          </div>` : ''}
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">曲库体检与元信息补齐</div>
            <div class="set-row-sub">已记录 ${playCountsCount} 首歌的播放频次</div>
          </div>
          <div class="set-row-ctrl">
            <button class="hero-btn pri" type="button" data-go="health">${ico('health', 'ico-xs')}<span>曲库体检</span></button>
            <button class="hero-btn" type="button" data-enrich-now="1">${ico('sparkle', 'ico-xs')}<span>补齐封面歌词</span></button>
            <button class="hero-btn" type="button" data-set-clearstats="1">${ico('del', 'ico-xs')}<span>清空统计</span></button>
          </div>
        </div>
      </div>
    </div>

    <div class="set-group">
      <div class="set-group-label">诊断与日志</div>
      <div class="set-card">
        <div class="set-card-head">
          <span class="set-ico tone-slate">${ico('diag')}</span>
          <div class="set-card-meta">
            <div class="set-card-title">诊断与日志导出</div>
            <div class="set-card-desc">一键打包会话日志、崩溃堆栈、屏幕与权限快照，便于排查异常</div>
          </div>
        </div>
        <div class="set-row">
          <div class="set-row-main">
            <div class="set-row-label">现场诊断包</div>
            <div class="set-row-sub" id="diagPathTip">${esc(S.diagLastPath ? ('上次导出：' + S.diagLastPath) : '导出后将在 App 外部目录生成 zip')}</div>
          </div>
          <div class="set-row-ctrl">
            <button class="hero-btn pri" type="button" data-diag="export">${ico('download', 'ico-xs')}<span>导出诊断包</span></button>
            <button class="hero-btn" type="button" data-diag="snapshot">${ico('eye', 'ico-xs')}<span>查看快照</span></button>
            <button class="hero-btn" type="button" data-diag="clear">${ico('del', 'ico-xs')}<span>清空日志</span></button>
          </div>
        </div>
      </div>
    </div>
  </div></div>`;
}