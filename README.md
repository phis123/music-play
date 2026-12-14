# music-play

**v1.0.15 · 正式版**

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

## 功能特性（v1.0.15）

- **本地曲库管理**：递归扫描音频目录，支持 `mp3 / flac / wav / m4a / ogg / aac / opus`，自动记忆自定义音乐目录；增量扫描缓存（`scan-cache.json`）+ 封面缩略图 LRU，数百首曲库秒开；支持侧车 `<base>.meta.json` 持久化元信息，跨重装/拷机不丢歌手与封面
- **播放控制与队列**：顺序循环 / 单曲循环 / 随机播放，内置可视化播放队列抽屉（当前曲目动态声波指示、插队「下一首播放」、移除与清空）
- **三种随机播放策略**（可在设置页切换）：
  - **不重复随机**：整轮队列听完一遍前绝不重复抽中同一首（默认）
  - **不常听优先随机**：按本地播放次数为权重，优先抽到少听 / 没听过的歌
  - **真随机**：每次切歌完全独立随机
- **全格式真响度音量平衡（ITU-R BS.1770-4 LUFS）**：自动测算每首歌的综合响度并做峰值防削波补偿，消除不同音源「忽大忽小」
  - 全格式真实 PCM 解码（`MP3 / FLAC / M4A / AAC / OGG / Opus / WAV`）+ K 加权、400ms 重叠滑动块与 `-70 LUFS` / `-10 LU` 双重门控测算，兼容 ReplayGain 标签（修正 `-18 LUFS` 基准偏差）
  - **桌面端**：`OfflineAudioContext` 异步分块解码（不卡 UI）、`loudness-cache.json` 持久缓存，WebAudio `GainNode` + 透明防削波限幅器（`-1.0 dBFS / 20:1 / 1ms / 80ms`）
  - **Android 端**：`MediaExtractor` + `MediaCodec` 后台解码（`>90s` 智能 5 窗抽样、按需播放抢占批量扫盘、`loudness-cache-v1.json` 持久缓存）；负增益纯走系统音量平滑衰减（0 DSP 染色），Android 9+ 正增益使用 `DynamicsProcessing` + 透明峰值限幅器，低版本安全回退 `LoudnessEnhancer`
  - **预设档位**：`标准 -14 LUFS / 轻柔夜间 -16.5 LUFS / 人声增强 -12 LUFS`，设置页支持「分析未测曲目」（可随时停止）与「清除响度缓存」
- **沉浸式双语歌词页**：
  - 旁挂 `.lrc`（支持 `.双语 / .trans / .zh / .bilingual` 等后缀）与内嵌歌词自动识别；过滤仅含作词/作曲或「纯音乐，请欣赏」的无效占位词条
  - 当前行高亮放大、自动居中；手动滑动时暂停自动跟随并浮现「回到当前播放行」胶囊
  - 歌词页内联搜索过滤与点击任意歌词行直达对应时间点；歌词字号（14–28px）与高亮配色（6 套预设 + 自定义）可调
  - 随当前专辑封面实时演变的毛玻璃动态流体背景
- **移动端自适应 UI v2**：
  - 统一 24×24 SVG 线性/实心图标体系，手机端、平板竖屏、平板横屏自动切换导航与双栏布局
  - 手机端播放页底栏采用两行排布，歌名与多歌手支持最多 2 行完整展示，不再被操作按钮挤压截断
- **播放页「⚙ 播放设置」小面板（对单首歌独立调）**：
  - 单曲音量平衡微调（−12 ~ +12 dB，面板直接显示真实响度 LUFS 与合成增益）
  - 单曲歌词延迟微调（−5.0s ~ +5.0s，按曲目路径持久化）
  - 悬浮歌词设计：字号、底衬透明度、配色、锁定触摸穿透
- **独立「设置」主界面 & 批量导入校准**：
  - 下载 / 曲库目录、歌词外观、随机策略、音量平衡、外观主题、曲库体检、诊断日志导出集中收纳
  - 批量导入支持「仅校准元数据」，用原歌单权威信息匹配时长门控并联动清理/核对历史误配歌词
- **播放页声源切换与曲库体检**：一键试听、对比时长并无缝替换当前曲目音频源；体检面板检测缺词、缺封面、疑似重复与异常短音频
- **桌面悬浮歌词与系统集成**：透明穿透、多配色与字号调节、系统媒体快捷键与通知栏控制、深色 / 浅色 / 跟随系统三态外观
- **安全与稳定性**：IPC 来源与 Frame 校验、曲库路径越界防护（含符号链接、应用代码目录隔离与大小写变体）、下载/换源白名单校验、WebView 导航白名单与 CSP；**115 项单元测试** + 语法检查 + 共享资产守门 + GitHub Actions CI

## 更新记录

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
| Windows 10/11 x64 | `music-play-Setup-1.0.15.exe` | 单文件安装程序（默认安装到 `E:\music-play`，覆盖升级保留全部曲库与配置） |
| Android 7.0+ | `music-play-1.0.15.apk` | 正式签名包（`versionCode 115`，minSdk 24 / targetSdk 34，与 v1.0.9+ 同签名可直接覆盖升级） |
| 源码 | `music-play-src-1.0.15.zip` | 桌面端 + Android 端完整源码（`v1.0.15`） |

Android 首次使用请允许「所有文件访问权限」（用于删除 / 写入 `Music/` 目录）与「显示在其他应用上层」（悬浮歌词）；Android 13+ 还需允许通知权限以显示播放控制。

## 运行（开发）

```bash
pnpm install
node node_modules/electron/install.js   # pnpm v10+ 手动拉取 Electron 二进制
pnpm start
```

单元测试与守门检查：

```bash
npm test                 # node --test，115 项全绿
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
lib/                 公共模块：lufs 真响度 / loudness 兼容层 / lrc 解析 / random 随机 / path-guard / ipc-guard / library-scan
netapi.js            内置网易云接口封装（搜索、歌词、音频地址、下载）
assets/              应用图标与内置资源
android/app/         Android 客户端源码（Java 前台播放服务 + WebView 自适应 UI v2）
test/                node --test 单元测试（115 项）
tools/               打包与守门脚本（build-apk.mjs / lint-syntax.mjs / verify-assets.mjs / music-play.iss）
docs/                构建指南、架构文档与阶段验证报告
```

## License

MIT
