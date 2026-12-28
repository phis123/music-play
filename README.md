# music-play

**v1.0.22 · 正式版**

一个专注**双语歌词**的本地音乐播放器——原文一行、译文一行，跟着播放平滑滚动。支持 Windows 桌面端（Electron 45）与 Android 移动端（原生 Java + WebView）。

> 专注本地音频体验、全格式真响度音量平衡与双语 LRC 歌词同步渲染。

## 为什么自己写

现成播放器都做不好「上原文、下译文」：

| 播放器 | 问题 |
|---|---|
| AIMP（Android） | 4.25 版没有独立双语歌词面板 |
| 盐选音乐 | 同时间戳的两行会被合并成一行 |
| MusicBee / AIMP 桌面版 | 支持但要手写配置，不直观 |

根本原因：LRC 格式没有独立的「翻译」字段。要做双语，只能自己定规矩。

## 怎么做的

播放器把**同时间戳（±30ms）的相邻两行**自动识别为「原文 / 译文」，上下分层渲染：

```
I can't be helped because I love to play the victim
我无可救药，因为我沉溺于扮演受害者

<Dark angels will run with scissors,cutting off three of my fingers>
<堕落天使手持剪刀狂奔，剪断我的三根手指>
```

## 功能特性（v1.0.22）

- **本地曲库管理**：递归扫描音频目录，支持 `mp3 / flac / wav / m4a / ogg / aac / opus`，自动记忆自定义音乐目录；增量扫描缓存（`scan-cache.json`）+ 封面缩略图 LRU，数百首曲库秒开；支持侧车 `<base>.meta.json` 持久化元信息，跨重装/拷机不丢歌手与封面
- **播放控制与队列**：顺序循环 / 单曲循环 / 随机播放，内置可视化播放队列抽屉（当前曲目动态声波指示、插队「下一首播放」、移除与清空）；桌面端顶栏支持全局搜索（`Ctrl+K`）与三档响应式侧栏（`960px` 窄屏收起为 `68px` 图标栏），防碰撞三列播放栏与音量悬停桥接
- **三种随机播放策略**（可在设置页切换）：
  - **不重复随机**：整轮队列听完一遍前绝不重复抽中同一首（默认）
  - **不常听优先随机**：按本地播放次数为权重，优先抽到少听 / 没听过的歌
  - **真随机**：每次切歌完全独立随机
- **全格式真响度音量平衡（ITU-R BS.1770-4 LUFS）**：自动测算每首歌的综合响度并做峰值防削波补偿，消除不同音源「忽大忽小」
  - 全格式真实 PCM 解码（`MP3 / FLAC / M4A / AAC / OGG / Opus / WAV`）+ K 加权、400ms 重叠滑动块与 `-70 LUFS` / `-10 LU` 双重门控测算，兼容 ReplayGain 标签（修正 `-18 LUFS` 基准偏差）
  - **桌面端**：`OfflineAudioContext` 异步分块解码（不卡 UI）、`loudness-cache.json` 持久缓存，WebAudio `GainNode` + 透明防削波限幅器（`-1.0 dBFS / 20:1 / 1ms / 80ms`）+ 设置页 LUFS 仪表盘
  - **Android 端**：`MediaExtractor` + `MediaCodec` 后台解码（`>90s` 智能 5 窗抽样、按需播放抢占批量扫盘、`loudness-cache-v1.json` 持久缓存）；负增益纯走系统音量平滑衰减（0 DSP 染色），Android 9+ 正增益使用 `DynamicsProcessing` + 透明峰值限幅器，低版本安全回退 `LoudnessEnhancer`
  - **预设档位**：`标准 -14 LUFS / 轻柔夜间 -16.5 LUFS / 人声增强 -12 LUFS`，设置页支持「分析未测曲目」（可随时停止）与「清除响度缓存」
- **沉浸式双语歌词页**：
  - 旁挂 `.lrc`（支持 `.双语 / .trans / .zh / .bilingual` 等后缀）与内嵌歌词自动识别；过滤仅含作词/作曲或「纯音乐，请欣赏」的无效占位词条
  - 桌面端 Apple Music 风格多层遮罩歌词页（左侧锚定迷你控制区 `#lpMiniPanel`、滚动区外「回到当前行」按钮 `#lpResume`）
  - 当前行高亮放大、自动居中；手动滑动时暂停自动跟随并浮现回跳胶囊；支持页内联搜索过滤与点击直达时间点
  - 随当前专辑封面实时演变的毛玻璃动态流体背景
- **双端统一视觉体系与角色主题画廊**：
  - 顶层支持「浅色 | 深色 | 主题 | 跟随系统」4 档分段栏，选中「主题」后展开可折叠角色主题画廊，支持『孤独摇滚』山田凉（`ryo / ryo-dark`）与『BanG Dream! It's MyGO!!!!!』千早爱音（`anon / anon-dark`）亮/夜双模式，并记忆上次角色主题且实时监听系统 `prefers-color-scheme: dark`
  - 双端集成透明立绘与 4 枚 Q 版 SD 导航图标（`ryo/*.webp`、`anon/*.webp`），桌面端 52 枚与移动端全套 `24×24` SVG 线性/实心图标，零 Emoji 按钮；桌面端半透明悬浮歌词（`float.html`）；手机端黑胶唱片播放页（68% 内圈大封面 + 动效唱针）+ 超长歌名无缝跑马灯 + 极简歌曲行与底部操作面板 `#sheetDlg`
- **Android 原生沉浸与通知栏 / 悬浮窗升级**：
  - 纯 SDK 34 Edge-to-Edge 透明状态栏与导航栏，`WindowInsets` 自动注入 `--safe-top / --safe-bottom` 并随主题动态同步深浅色图标
  - 通知栏与 MediaSession（Android 13+ / MagicOS / 旧版同步）五键联动：`[喜欢 | 上一首 | 播放/暂停 | 下一首 | 词]`
  - 桌面悬浮歌词支持三态循环（关 → 开 → 锁定穿透 `词🔒` → 关，`FLAG_NOT_TOUCHABLE`），未锁定时轻点弹出锁/关迷你条
- **安全与稳定性**：IPC 来源与 Frame 校验、曲库路径越界防护（含符号链接、应用代码目录隔离与大小写变体）、双端强制 HTTPS 与 DNS IP 绑定防 SSRF/重绑定、Android 播放 URL 与本地路径白名单、WebView 导航白名单与 CSP、播放次数数值强转与渲染转义；**251 项单元测试**（含 Android JVM 单测）+ 语法检查 + 共享资产守门 + GitHub Actions CI

## 更新记录

### v1.0.22
- **跨端播放队列可靠性与会话持久化加固**：
  - `lib/session.js` 显式追踪 `origQueue` 磁盘存在态，顺序模式保存与 fallback 清理必删重启遗留旧随机队列；双端 `restorePlayerSession` 优先按剪枝校正后的 `cursor` 恢复并校验 `originalQueue` 模式兼容性
  - `lib/queue-state.js` 与双端内联 fallback 的 `insertPlayNext` 改用索引算术，修复真随机重复曲目游标回跳
  - 桌面端新增独立 `activeTrack` 与 O(1) 多源 `resolveTrackByPath`（不污染 `state.tracks`），完整修复库外歌单/最近播放的播控、歌词、增益与切歌；`toggleFav` 取消收藏同步剪枝活跃队列
  - 双端点击曲目复用现有队列/洗牌牌堆（先 flush 列表过滤防抖）并结合 `queueGen` 防抖落盘，页面卸载/退后台同步 flush
- **Android 原生服务稳定性、流式试听与异步 JNI**：
  - `PlaybackService.onDestroy()` 保留 WebView listener 并在服务重启中排队恢复播放意图，已停态 `pause` 为空操作；`BridgeStateCoalescer` 新增 `onPaused()` 边沿事件，`PlayerEngine.pause()` 即时反映暂停意图，移除 `togglePlayPause()` 同步 `A.isPlaying()` 检查
  - `MainActivity` 改用 `singleTask`，播放/准备/后台任务活跃时根标签返回调用 `moveTaskToBack(true)` 并保持 WebView timer 活跃
  - Android 删除当前曲目时统一落到下一首存活曲目暂停就绪；统一 3 处在线试听入口并清理 `restoreSourceOriginal()` 的预览态
  - 在线试听升级为基于 `MediaDataSource` + `BridgeNet.openAllowedGet` 的进程内流式边下边播（完整保留 HTTPS / DNS-pinning / SSRF 防护与 64MB 上限）
  - 6 处同步 `loadLibrary()` 全迁至 `loadLibraryAsync()`；新增异步 `loadTrackLyricAsync` / `saveLyricAsync` / `bitrateAsync` JNI（保留旧同步接口兼容，`enrich.js` 保持串行 + `bgSleep(180)`）
  - `PlaybackService` 移除 1Hz MediaSession Binder 轮询改为事件驱动，复用 `PendingIntent` 并对元数据/通知做脏检查；`BridgeStorage` 缓存静态规范化允许根目录列表
- **桌面端启动扫描、封面流水线与双端渲染提速**：
  - `lib/library-scan.js` 改有界并发前序保序遍历；`main/library.js` 并行读取扫描与响度缓存，延迟导入 `music-metadata` 至缓存未命中时，拆高并发 stat 校验与 4 并发解析，进度 IPC 时间节流；封面磁盘淘汰维护内存账本并移出 `coverIoChain`（single-flight 守卫）
  - 桌面端封面队列支持正在播放高优插队、离屏取消与空闲缩放；双端批量导入维护 O(1) 增量统计缓存、rAF 合并表头与 dirty + idle 持久化
  - 桌面端队列抽屉新增 `_queueReindexToken` 取消重叠 rAF 并按位置寻址；双端新增 `filterLocalTracks` 循环外预编译查询；桌面端标题排序预缓存 `_cleanTitle` 且 Play All / Shuffle 复用当前列表
  - Android 首页路由清理 `_currentShownTracks`、Hero 暂停/继续直连 `togglePlayPause()`；`paintCovers(rootEl, fromChildIndex)` 增量绑定；队列面板与首页搜索接入分块挂载 + `content-visibility: auto`；队列高亮校验 `queueGen` 与已挂载前缀 `data-q-path`
- 严格保留网易云限流串行策略与 WebView 108 兼容性；全量 251/251 测试通过（含 Android JVM 单测）

### v1.0.21
- **Android 响度回调行分隔符转义（安全）**：`BridgeNet.safeJsQuote` 改为包级可见，`Mp3LoudnessEstimator` 全部 3 处 `onLoudnessReady` JS 回调统一转义 `\u2028` / `\u2029`
- **桌面端排序与分片挂载优化**：`lib/library-scan.js`、`renderer/js/core/state.js`、`renderer/js/views/lists.js` 复用模块级 `Intl.Collator`；`observeCovers(rootEl, fromChildIndex)` 支持增量扫描，列表与体检分片追加时不再重复扫描已挂载行
- **Android 侧车 `.meta.json` 解析缓存**：`AudioStore` 新增按 `(size|mtimeNs)` 校验的 `sidecarMetaCache`（LRU 上限 4096），避免每次扫库重读重解析未变更侧车；异常/畸形 JSON 不污染缓存，`clearTagCache` 同步清理
- **批量导入单遍统计与进度节流**：双端 `import.js` 新增单遍计数器（桌面 `computeDeskImportStats` / 移动 `computeMobileImportStats`）并在匹配循环内增量维护 `matchDone`；移动端 `scheduleUpdImpBar` 对高频 `onDownload` 回调做 100ms 前缘+尾缘节流，完成时直调 `updImpBar()` 即时刷盘
- **移动端播放队列弹层原地修补 DOM**：新增 `patchMobileQueueActive` / `patchMobileQueueMode` / `patchMobileQueueRemove`，切歌、`one -> loop` 模式切换与单行移出不再重建 `dlg.innerHTML`，涉及 `shuffle` 重排或清空末项时自动回退 `refreshOpenSheet()`
- 严格保留网易云 API 串行限流逻辑不变；新增 `test/stitch-perf-and-security.test.js` 与 `AudioStore` / `safeJsQuote` JVM 回归测试（全量 250/250 通过）

### v1.0.20
- **双端播放队列与会话持久化重构（PR #36 / #37 / #38 / #39 / #40 + 摘取 #41 `patchQueueInsert`）**：
  - 确定性随机洗牌牌组（`buildShuffleOrder` + `originalQueuePaths`）：切到随机时一次性洗成真实播放队列，所见即所得、切回顺序无损还原、线性 `qPos ± 1` 天然支持插队与响度预取，并消除 Android 双重预洗牌
  - 新增共享 UMD 队列状态机（`lib/queue-state.js`）：删歌/重扫双表剪枝、单趟有界跳过失效路径防停播
  - 新增共享 UMD 紧凑会话存储（`lib/session.js`）：公共前缀 + 复目录表压缩、取消 500 首截断、拆分 `:queue / :session / :pos / :origQueue`、超限居中窗口降级与兼容旧版 v1 格式
  - 双端播放错误有界自动跳歌（最多连跳 5 首，单曲循环不死循环，隔离试听与服务未就绪）；Android 删歌/跳转统一走 `playQueueIndex`（修复暂停态删当前歌误播）；桌面端队列抽屉插队增量 DOM 修补（`patchQueueInsert`）
- **安全与稳定性加固（PR #28 / #29 / #30）**：
  - Android `BridgeNet` 下载文件名净化与规范目录 containment（修复 CWE-22）
  - Android 封面 URL 缓存 / 渲染 / 侧车 `meta.json` 三层强制 `safeCssUrl` 校验
  - Android 试听音频改经 `BridgeNet`（DNS IP 绑定 + 每跳重定向与 64MB 大小校验）写入私有临时文件后以 `FileDescriptor` 交付 `MediaPlayer`
- **桌面端 & Android 性能优化（PR #31 / #32 / #33 / #34 / #35）**：
  - Electron 新增 `music-audio://` 流式特权协议、共享响度与前奏静音解码并移除 250ms 起播等待
  - 单曲增删/下载/补封面增量维护状态与 `scan-cache.json`，避免全库重扫（5000 首单删提速 218×）
  - 异步磁盘封面缩略图缓存 + 受控 `cover:readRaw` IPC 离屏缩略（规避 Electron `webSecurity` 下 `fetch('file://')` 失效）
  - Android Bridge 状态回调合并与隐藏播放页暂停 GPU 图层；热路径歌词索引、增益防抖、负缓存、响度日志批量刷盘（补齐 `size + lastModified` 校验防换源命中旧响度）与异步诊断日志队列

### v1.0.19
- **全链路安全加固（PR #18 / #19 / #21 / #22 / #23）**：
  - 双端强制 HTTPS（网易云 CDN 自动升级 HTTPS、拒绝明文 HTTP、收紧 `AndroidManifest.xml` 与桌面/移动端 CSP）
  - 新增 `lib/net-guard.js` 覆盖 IPv4/IPv6 保留与私网段黑名单 + 单次 DNS 校验绑定；Android `BridgeNet` 使用 `PinnedSSLSocketFactory` 绑定校验后 IP 并保留 TLS SNI 与主机名校验
  - Android `Bridge` / `PlaybackService` / `PlayerEngine` 全面接入 `PlaybackPathGuard` 与重定向逻辑 URL 校验；修复播放次数（`normVoice` / `fmtPlays`）数值强转与渲染层 `esc()` 转义
- **双端性能深度优化（PR #13–#17 / #20 / #24–#27）**：
  - 单遍遍历顺带收集 `.lrc` 侧车、扫描缓存脏标记与响度 NDJSON 追加日志（Android 切换 `ConcurrentHashMap`）、LUFS 立体声/单声道标量快路径
  - 桌面端主进程 I/O、`zlib` 解压与 `node-id3` 写入全面异步化（修复 Windows 8.3 短路径不一致）；JS 有界并发与 Android 批量下载预取流水线
  - Android 新增 `coverAsync` 异步封面解码、`listAudioAsync` / `storageInfoAsync` 异步曲库桥与 `mob:playCounts` O(1) 内存缓存
  - 桌面端解耦冷启动首屏渲染与扫库/会话恢复；列表/队列/体检页支持局部 DOM 修补、分片挂载与 CSS `content-visibility: auto`

### v1.0.18
- **桌面端去依赖直连重构**：移除已归档废弃的 `@neteasecloudmusicapienhanced/api` 及本地 Express 子服务，新增零外部依赖纯 Node 协议模块 `lib/weapi.js`（与 Android 端 `neta.js` 同源 `AES-128-CBC + RSA`，自动解压 `gzip / deflate / br`、16MB 响应上限与 25s 超时保护）
- **接口可用性与歌单完整度提升**：`netapi.js` 全部 6 组接口切至直连 `music.163.com/weapi`；音频直链新增 `/song/enhance/player/url/v1` 自动兜底；`playlistSongs` 改为 `/v6/playlist/detail` 拉取完整 `trackIds` 后每 100 首分批查询，消除桌面端大歌单截断问题

### v1.0.17
- **新增『BanG Dream! It's MyGO!!!!!』千早爱音主题（`anon` / `anon-dark`）**：双端同步集成官方透明立绘 `anon-bg.webp` 与 4 枚 Q 版 SD 导航图标（`anon-home / local / import / me.webp`）
- **重构双端外观选择器**：顶层收拢为「浅色 | 深色 | 主题 | 跟随系统」4 档分段栏，山田凉与千早爱音（含各自晴/夜切换）收进仅在选中「主题」时展开的可折叠主题画廊；统一移动端设置页、「我的」页（修复残留 3×2 卡片）与桌面端设置页；`core/theme.js` 新增上次角色主题记忆与系统深色模式实时监听

### v1.0.16
- **桌面端 UI 与交互重构**：新增亮/暗/山田凉 Design Token（`renderer/css/tokens.css`）与 52 枚 24×24 SVG 图标（全面清除 Emoji 按钮）；`main/windows.js` 暗色冷启动防白屏；顶栏全局搜索（`Ctrl+K`）、三档响应式侧栏（`960px` 收起为 `68px` 图标栏）、仪表盘首页、Apple Music 风格沉浸歌词页（`#lpMiniPanel` 左侧锚定 + `#lpResume` 置于滚动区外）、防碰撞三列播放栏与音量悬停桥接、半透明悬浮歌词（`float.html`）、分组设置卡片与 LUFS 仪表盘
- **手机端 UI 与交互重构**：新增零 `color-mix()`、完整兼容 WebView 108 的 `android/app/assets/css/tokens.css` 与统一 SVG 图标；`48×48` 封面 + Fav / `···` 极简歌曲行与底部操作面板 `#sheetDlg`；黑胶唱片播放页（68% 内圈大封面 + 动效唱针 + 氛围背景）、超长歌名无缝跑马灯滚动、38×38 纯图标换源键、平衡四栏底栏与 4 主题快速切换
- **Android 原生沉浸、通知栏与悬浮歌词升级**：`MainActivity` & `Bridge` 实现纯 SDK 34 Edge-to-Edge 透明状态栏/导航栏 + `WindowInsets` `--safe-top / --safe-bottom` 注入 + 状态栏图标深浅色动态同步；`PlaybackService` 与 5 枚 `ic_notif_*.xml` 矢量图标支持 Android 13+/MagicOS MediaSession 与旧版通知栏 `[喜欢 | 上一首 | 播放/暂停 | 下一首 | 词]` 五键联动；`LyricsOverlay` 新增「锁定穿透（`FLAG_NOT_TOUCHABLE`）」三态循环、未锁定时轻点弹出锁/关迷你条及设置页双向同步
- **『孤独摇滚』山田凉主题（`ryo` / `ryo-dark`）**：双端同步集成官方透明立绘 `ryo-bg.webp` 与 4 枚 Q 版 SD 导航图标（`ryo-home / local / import / me.webp`）

### v1.0.15
- **修复「仅校准元数据」残留历史误配歌词**：Android 原生层新增 `deletePrivateLyric` 清理私有目录 `files/lyrics/` 缓存，校准时检测到歌手纠偏、歌单 ID 变更或旧私有歌词未按当前 `songId` 核对时自动清洗并重拉正确歌词；新增 `isMeaningfulLrc()` 过滤纯音乐占位提示，避免把纯音乐误标为有歌词
- **修复「更换声源」原曲基准、TTL 缓存与变体过滤**：`AudioStore` 与 `scan.js` 透传侧车权威原曲时长 `metaDuration`，换源/重匹优先核对原曲时长、修正 `durGap` 四舍五入差 1 秒问题并显示「原曲 / 当前文件」双时长；Android `voiceSearchCached` 增加 10 分钟 TTL 与换源/重匹强制刷新（避免新上传播客被旧缓存遮蔽）；Android `match.js`、PC `sheet.js` 与 `netapi.js` 三端同步扩展变体过滤（联动检测标题及电台/主播名中的 `From THE FIRST TAKE / Live / Acoustic / Piano / 翻唱 / 纯伴 / Edit` 等，新增多合作艺人加分与冲突 `feat.` 扣分），单次搜源拉满 20 条
- **优化手机端播放页底栏与换源列表排版**：窄屏下歌名与多歌手独立占满首行且支持 2 行折行完整显示，喜欢 / 换源 / 加歌单 / 调音按钮置于次行均匀分布；换源列表候选标题支持 2 行折行显示完整歌名与版本信息

### v1.0.14
- **全面重构双端音量平衡系统**：废弃仅依赖 MP3 `global_gain` 抽样的旧估算，升级为全格式 **ITU-R BS.1770-4 (K-weighted Gated LUFS)** 真响度测算 + 峰值防削波保护（支持 MP3/FLAC/M4A/AAC/OGG/Opus/WAV）
- 桌面端改为 `OfflineAudioContext` 分块异步解码 + `loudness-cache.json` 退出同步落盘 + 透明限幅器（不再压闷）；Android 端改为 `MediaExtractor` + `MediaCodec` 后台解码、负增益纯系统衰减、Android 9+ `DynamicsProcessing` 透明限幅，并修复切歌前 200ms 沿用旧增益与试听增益泄漏问题
- 双端设置页新增「分析未测曲目」（支持随时中止）与「清除响度缓存」，单曲面板直接展示真实 LUFS 读数

### v1.0.13
- **安全与数据完整性加固（4 项 P0 + P1/P2 收口）**：Android Release 禁用外部 `files/dev/` 覆盖、`AudioStore` 规范目录边界、桌面端禁止访问应用代码目录与非 `.mp3` 换源 `.lrc` 误覆盖修复、网络/封面域名白名单与原子下载
- **修复同名曲目元数据错配**：侧车 `<base>.meta.json` 持久存储、15 秒硬时长门控、批量导入新增「仅校准元数据」、桌面端 ID3v2 + MPEG 帧兜底解析恢复 `MpegContentError` 曲目
- **双端性能与续航优化**：Android 闲置停止 200ms 轮询、全异步网络请求与 GPU 动画；桌面端惰性启动网易云 API、160px 封面缩略图、O(1) 曲库索引与懒加载

### v1.0.8 – v1.0.12
- 桌面端迁移至 **Electron 45.2.1**（Chromium 134+），主进程拆分为 `main/` 域模块与统一 IPC 注册表，渲染层与 Android 端拆分模块化（`core / library / player / views / events`）
- 抽离 UMD 共享算法模块（`lib/random.js`、`lib/lrc.js`）与 `verify-assets` / `lint:syntax` 守门
- Android UI v2 全面重构（全套自定义 24×24 SVG 图标、手机与平板横竖屏适配）

### v1.0.7
- 新增「诊断与日志导出」（无需 root/电脑，一键打包 `session.log` / 崩溃堆栈 / 诊断快照）
- 加固 `library:scan` 授权校验、`lib:fav` 符号链接防护、构建口令改由 DPAPI 注入，修复 Android 试听退出状态

### v1.0.6
- 重构 Android 播放内核与焦点状态机，修复在线试听暂停后无法恢复与封面/歌手错位问题

### v1.0.1
- 修复安卓端内嵌标签兜底扫描、取消一键补齐 60 首上限、新增「重建歌手 / 封面」

## 下载

| 平台 | 文件 | 说明 |
|---|---|---|
| Windows 10/11 x64 | `music-play-Setup-1.0.22.exe` | 单文件安装程序（默认安装到 `E:\music-play`，覆盖升级保留全部曲库与配置） |
| Android 7.0+ | `music-play-1.0.22.apk` | 正式签名包（`versionCode 122`，minSdk 24 / targetSdk 34，与 v1.0.9+ 同签名可直接覆盖升级） |
| 源码 | `music-play-src-1.0.22.zip` | 桌面端 + Android 端完整源码（`v1.0.22`） |

Android 首次使用请允许「所有文件访问权限」（用于删除 / 写入 `Music/` 目录）与「显示在其他应用上层」（悬浮歌词）；Android 13+ 还需允许通知权限以显示播放控制。

## 运行（开发）

```bash
pnpm install
node node_modules/electron/install.js   # pnpm v10+ 手动拉取 Electron 二进制
pnpm start
```

单元测试与守门检查：

```bash
npm test                 # node --test，251 项全绿
npm run lint:syntax      # 全部 JS/MJS 语法校验
npm run verify:assets    # 校验双端 UMD 同步副本逐字节一致与页面引用
```

打包（Windows 安装包 / Android APK）见 [docs/BUILD.md](docs/BUILD.md)，其中记录了 `aapt2` 在 Windows 上把 assets 路径写成反斜杠导致「整页无样式」的陷阱与规避方式。

## 技术栈

| 层 | 选型 | 理由 |
|---|---|---|
| 桌面端 UI / 运行时 | Electron 45 + 原生 ESM HTML / CSS / JS | 零框架开销，大曲库分片挂载与懒加载不掉帧 |
| 移动端 | Android 原生壳（MediaPlayer / PlayerEngine 前台服务 + WebView） | 后台播放、MediaSession、通知栏与悬浮窗稳定可控 |
| 音频标签 | music-metadata / node-id3 + 纯 JS ID3v2 兜底 | 读写 ID3 封面与标签，自愈异常 MPEG 帧 MP3 |
| 歌词引擎 | 共享 UMD 双语 LRC 解析器（`lib/lrc.js`） | 同时间戳 ±30ms 双语配对、逐曲偏移记忆、二分游标同步 |
| 音量平衡 | 共享 ITU-R BS.1770-4 LUFS（`lib/lufs.js`）+ WebAudio / `MediaCodec` + `DynamicsProcessing` | 全格式真响度测算 + 峰值防削波，毫秒级缓存命中 |

## 目录结构

```
main.js              桌面端主进程薄入口：生命周期与模块装配
preload.js           contextBridge 安全桥
main/                桌面端主进程分域模块：ipc-registry / library / net / windows / diag
renderer/            桌面端 UI：index.html / float.html / css / js（core / library / player / views）
lib/                 公共模块：weapi 直连 / lufs 真响度 / loudness 兼容层 / lrc 解析 / random 随机 / path-guard / ipc-guard / library-scan
netapi.js            内置网易云接口封装（搜索、歌词、音频地址、下载）
assets/              应用图标与内置资源
android/app/         Android 客户端源码（Java 前台播放服务 + WebView 自适应 UI v2）
test/                node --test 单元测试（117 项）
tools/               打包与守门脚本（build-apk.mjs / lint-syntax.mjs / verify-assets.mjs / music-play.iss）
docs/                构建指南、架构文档与阶段验证报告
```

## License

MIT
