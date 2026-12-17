import { isCustomTheme } from '../core/theme.js'
/**
 * views/settings.js — 设置页视图（分组内嵌卡片 + 开关 + LUFS 响度进度条）
 */
import { esc, ico } from '../core/dom.js'
import { state } from '../core/state.js'
import { getPlayCounts, getTrackGainMap } from '../core/store.js'


export function viewSettings() {
  const gainMapCount = Object.keys(getTrackGainMap()).length
  const playCountsCount = Object.keys(getPlayCounts()).length
  const totalTracks = state.tracks.length
  const measuredLoudCount = state.tracks.filter((x) => !!(x && x.loudnessMeasured)).length
  const healthPct = totalTracks ? Math.round((measuredLoudCount / totalTracks) * 100) : 0
  const lrcColors = [
    ['#d91b48', '绯红'],
    ['#4da3ff', '极光冰蓝'],
    ['#10b981', '翡翠森林'],
    ['#f59e0b', '流光琥珀'],
    ['#a855f7', '霓虹紫晶'],
    ['#ffffff', '纯净高对比'],
  ]
  return `<div class="set-wrap">
    <div class="page-head">
      <div>
        <div class="page-title">设置</div>
        <div class="page-sub">统一管理曲库与下载目录、LUFS 音量平衡、随机播放算法、歌词外观与维护工具</div>
      </div>
    </div>

    <div class="set-card">
      <div class="set-card-head">
        <span class="set-card-ic">${ico('folder', 'ic--sm')}</span>
        <div>
          <div class="set-card-title">曲库与下载目录</div>
          <div class="set-card-desc">在线下载与批量导入的歌曲、旁挂双语歌词 (.lrc) 与封面将自动保存在此目录</div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">当前音乐目录（共 <span class="tnum">${totalTracks}</span> 首）</div>
          <div class="set-row-sub">${esc(state.root || '默认系统音乐目录')}</div>
        </div>
        <div class="set-row-ctrl">
          <button class="btn-sm primary" id="setPickRootBtn">${ico('folder', 'ic--xs')}<span>更改目录</span></button>
          <button class="btn-sm" id="setRescanBtn">${ico('refresh', 'ic--xs')}<span>重新扫描</span></button>
        </div>
      </div>
    </div>

    <div class="set-card">
      <div class="set-card-head">
        <span class="set-card-ic">${ico('wave', 'ic--sm')}</span>
        <div>
          <div class="set-card-title">音量平衡（Loudness Normalization）</div>
          <div class="set-card-desc">基于 ITU-R BS.1770-4 (LUFS) 真响度测算与防削波限幅器，支持 MP3 / FLAC / M4A / OGG / WAV 全格式</div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">自动音量平衡</div>
          <div class="set-row-sub">开启后将过响曲目平滑衰减、过轻音源自动放大并防破音（可在歌词页单曲调校中单独微调）</div>
        </div>
        <div class="set-row-ctrl">
          <label class="switch" title="自动音量平衡">
            <input type="checkbox" data-set-norm="toggle" ${state.normEnabled ? 'checked' : ''}>
            <span class="switch-track"></span>
          </label>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">目标响度基准</div>
          <div class="set-row-sub">标准模式对齐主流流媒体（-14 LUFS）；夜间模式更柔和护耳；增强模式适合偏轻音源</div>
        </div>
        <div class="set-row-ctrl">
          <div class="set-seg">
            <button data-set-preset="standard" class="${state.normPreset === 'standard' ? 'on' : ''}">标准 (-14)</button>
            <button data-set-preset="night" class="${state.normPreset === 'night' ? 'on' : ''}">轻柔 (-17)</button>
            <button data-set-preset="boost" class="${state.normPreset === 'boost' ? 'on' : ''}">增强 (-12)</button>
          </div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">曲库响度测算缓存</div>
          <div class="set-row-sub tnum" id="setLoudnessStatsText">已精确测算 ${measuredLoudCount} / ${totalTracks} 首曲目（${healthPct}%）</div>
          <div class="lufs-meter" style="--health-pct:${healthPct}%"><div class="lufs-meter-fill"></div></div>
        </div>
        <div class="set-row-ctrl">
          <button class="btn-sm primary" id="setAnalyzeLoudnessBtn">${ico('wave', 'ic--xs')}<span>分析未测曲目</span></button>
          <button class="btn-sm" id="setClearLoudnessBtn" ${measuredLoudCount ? '' : 'disabled'}>${ico('trash', 'ic--xs')}<span>清除缓存</span></button>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">单曲独立增益微调记录</div>
          <div class="set-row-sub">已为 <span class="tnum">${gainMapCount}</span> 首歌曲单独保存了音量微调偏好</div>
        </div>
        <div class="set-row-ctrl">
          <button class="btn-sm" id="setClearTrackGains" ${gainMapCount ? '' : 'disabled'}>清空单曲微调</button>
        </div>
      </div>
    </div>

    <div class="set-card">
      <div class="set-card-head">
        <span class="set-card-ic">${ico('shuffle', 'ic--sm')}</span>
        <div>
          <div class="set-card-title">随机播放策略</div>
          <div class="set-card-desc">控制切换至「随机播放」模式时的下一首抽取算法</div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">随机抽选模式</div>
          <div class="set-row-sub">
            ${state.randomStrategy === 'no-repeat'
              ? '不重复随机：当前队列所有歌曲全部听完一遍前绝不重复抽中同一首（推荐）'
              : state.randomStrategy === 'rare-first'
                ? '不常听优先：结合本地播放次数统计，优先随机抽选平时少听或未听过的歌曲'
                : '真随机：每次切歌完全独立随机抽取，可能短时间内再次抽中'}
          </div>
        </div>
        <div class="set-row-ctrl">
          <div class="set-seg">
            <button data-set-rand="no-repeat" class="${state.randomStrategy === 'no-repeat' ? 'on' : ''}">不重复随机</button>
            <button data-set-rand="rare-first" class="${state.randomStrategy === 'rare-first' ? 'on' : ''}">不常听随机</button>
            <button data-set-rand="true-random" class="${state.randomStrategy === 'true-random' ? 'on' : ''}">真随机</button>
          </div>
        </div>
      </div>
    </div>

    <div class="set-card">
      <div class="set-card-head">
        <span class="set-card-ic">${ico('palette', 'ic--sm')}</span>
        <div>
          <div class="set-card-title">歌词外观（字号与高亮色彩）</div>
          <div class="set-card-desc">调整沉浸歌词页双语歌词的字号大小与当前句高亮色彩</div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">歌词字号大小</div>
          <div class="set-row-sub">支持预设档位或滑块无级调节（14px ~ 28px）</div>
        </div>
        <div class="set-row-ctrl">
          <div class="set-seg">
            <button data-set-lrcsz="15" class="${state.lrcSize === 15 ? 'on' : ''}">小</button>
            <button data-set-lrcsz="18" class="${state.lrcSize === 18 ? 'on' : ''}">标准</button>
            <button data-set-lrcsz="21" class="${state.lrcSize === 21 ? 'on' : ''}">大</button>
            <button data-set-lrcsz="25" class="${state.lrcSize === 25 ? 'on' : ''}">特大</button>
          </div>
          <div class="set-range-wrap">
            <input type="range" id="setLrcSizeRange" min="14" max="28" step="1" value="${state.lrcSize}">
            <span class="set-val-badge tnum" id="setLrcSizeVal">${state.lrcSize}px</span>
          </div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">当前句高亮配色</div>
          <div class="set-row-sub">点击预设色圆点或右侧取色器自定义颜色</div>
        </div>
        <div class="set-row-ctrl">
          <div class="set-swatches">
            ${lrcColors.map(([c, name]) => `<span class="set-swatch${state.lrcColor.toLowerCase() === c ? ' on' : ''}" data-set-lrccolor="${c}" title="${name}" style="background:${c}"></span>`).join('')}
            <input type="color" id="setLrcColorPicker" value="${esc(state.lrcColor)}" title="自定义颜色" class="set-color-input">
          </div>
        </div>
      </div>
      <div class="set-preview-box">
        <div id="setLrcPreviewEn" style="font-size:${state.lrcSize + 2}px;color:${esc(state.lrcColor)};font-weight:700">Can we pretend we're not angels through a cable?</div>
        <div id="setLrcPreviewZh" style="font-size:${state.lrcSize}px;color:${esc(state.lrcColor)};font-weight:600;margin-top:4px;opacity:.88">我们能否假装自己不是隔着网线相望的天使？</div>
      </div>
    </div>

    <div class="set-card">
      <div class="set-card-head">
        <span class="set-card-ic">${ico('sliders', 'ic--sm')}</span>
        <div>
          <div class="set-card-title">界面外观与曲库维护</div>
          <div class="set-card-desc">将低频维护工具集中收纳，保持日常听歌界面干净清爽</div>
        </div>
      </div>
      <div class="set-row set-row--theme">
        <div class="set-row-head">
          <div class="set-row-main">
            <div class="set-row-label">界面外观</div>
            <div class="set-row-sub">${isCustomTheme(state.theme) ? '当前已启用角色主题，可在下方切换主题或晴/夜' : (state.theme === 'auto' || state.theme === 'system' ? '自动随系统深浅色切换' : '选择浅色、深色、额外主题或跟随系统')}</div>
          </div>
          <div class="set-row-ctrl">
            <div class="set-seg">
              <button data-set-theme="light" class="${state.theme === 'light' ? 'on' : ''}">浅色</button>
              <button data-set-theme="dark" class="${state.theme === 'dark' ? 'on' : ''}">深色</button>
              <button data-set-theme="theme" class="${isCustomTheme(state.theme) ? 'on' : ''}">主题</button>
              <button data-set-theme="auto" class="${state.theme === 'auto' || state.theme === 'system' ? 'on' : ''}">跟随系统</button>
            </div>
          </div>
        </div>
        ${isCustomTheme(state.theme) ? `
        <div class="theme-gallery">
          <div class="theme-card ${state.theme === 'ryo' || state.theme === 'ryo-dark' ? 'on' : ''}" data-set-theme="${(state.theme === 'ryo-dark' || state.theme === 'anon-dark') ? 'ryo-dark' : 'ryo'}">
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
              <button data-set-theme="ryo" class="${state.theme === 'ryo' ? 'on' : ''}">晴</button>
              <button data-set-theme="ryo-dark" class="${state.theme === 'ryo-dark' ? 'on' : ''}">夜</button>
            </div>
          </div>
          <div class="theme-card ${state.theme === 'anon' || state.theme === 'anon-dark' ? 'on' : ''}" data-set-theme="${(state.theme === 'ryo-dark' || state.theme === 'anon-dark') ? 'anon-dark' : 'anon'}">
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
              <button data-set-theme="anon" class="${state.theme === 'anon' ? 'on' : ''}">晴</button>
              <button data-set-theme="anon-dark" class="${state.theme === 'anon-dark' ? 'on' : ''}">夜</button>
            </div>
          </div>
        </div>` : ''}
      </div>
      <div class="set-row">
        <div class="set-row-main">
          <div class="set-row-label">曲库维护与整理</div>
          <div class="set-row-sub">检测疑似重复歌曲、缺失歌词、缺封面或异常短音频（已累计记录 <span class="tnum">${playCountsCount}</span> 首歌播放频次）</div>
        </div>
        <div class="set-row-ctrl">
          <button class="btn-sm primary" id="setOpenHealthBtn">${ico('health', 'ic--xs')}<span>打开曲库体检</span></button>
          <button class="btn-sm" id="setFixCoversBtn">${ico('sparkle', 'ic--xs')}<span>批量补高清封面</span></button>
          <button class="btn-sm" id="setClearStatsBtn">${ico('trash', 'ic--xs')}<span>清空搜索与播放统计</span></button>
        </div>
      </div>
    </div>
  </div>`
}