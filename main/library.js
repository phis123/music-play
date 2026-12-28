'use strict'
/**
 * main/library.js — 曲库域：扫描（含增量缓存与代际取消）、封面、收藏、删除、用户配置
 *
 * 安全边界：所有路径操作一律经过 lib/path-guard.js 的 assertInsideLibrary /
 * assertSafeWriteTarget（此处包装成带 userDataDir 的版本），不新增任何绕过入口。
 * library:scan 的 dir 必须已在授权集合内（新目录唯一入口是 dialog:pickFolder）。
 */
const { app, dialog, shell } = require('electron')
const crypto = require('crypto')
const path = require('path')
const fs = require('fs')
const fsp = fs.promises
const { parseLrc } = require('../lib/lrc')
const { parseReplayGainTag, fallbackReadMp3Meta, computeGainFromLoudness, replayGainToLufs } = require('../lib/loudness')
const { MAX_THUMB_DIM, parseImageDimensions, isSmallCover, isValidJpegThumb } = require('../lib/cover-image')
const {
  authorizeDir,
  authorizeDirAsync,
  assertInsideLibrary: _assertInsideLib,
  assertInsideLibraryAsync: _assertInsideLibAsync,
  isInsideLibraryAsync,
  assertSafeWriteTarget: _assertSafeWrite,
  assertSafeWriteTargetAsync: _assertSafeWriteAsync,
  assertAudioFileAsync: _assertAudioFileAsync,
} = require('../lib/path-guard')
const { pathToFileURL } = require('url')
const netapi = require('../netapi')
const windows = require('./windows')

// ---------- 路径校验包装 ----------
const assertInsideLibrary = (filePath, opts = {}) => _assertInsideLib(filePath, {
  ...opts,
  userDataDir: opts && opts.allowUserData ? app.getPath('userData') : '',
})
const assertInsideLibraryAsync = (filePath, opts = {}) => _assertInsideLibAsync(filePath, {
  ...opts,
  userDataDir: opts && opts.allowUserData ? app.getPath('userData') : '',
})
const assertSafeWriteTarget = (filePath, opts = {}) => _assertSafeWrite(filePath, {
  ...opts,
  userDataDir: opts && opts.allowUserData ? app.getPath('userData') : '',
})
const assertSafeWriteTargetAsync = (filePath, opts = {}) => _assertSafeWriteAsync(filePath, {
  ...opts,
  userDataDir: opts && opts.allowUserData ? app.getPath('userData') : '',
})
const assertAudioFileAsync = (filePath, opts = {}, fileOpts = {}) => _assertAudioFileAsync(filePath, {
  ...opts,
  userDataDir: opts && opts.allowUserData ? app.getPath('userData') : '',
}, fileOpts)

async function pathExists(p) {
  try {
    await fsp.access(p)
    return true
  } catch {
    return false
  }
}

const fileUrl = (p) => pathToFileURL(path.resolve(String(p))).href

// 曲库扫描核心逻辑已下沉到 ./lib/library-scan.js（纯函数 + 注入 readdir），此处只保留
// 常量来源与 fs 接线，保证 `library:scan` 对外行为不变。
const {
  DEFAULT_AUDIO_EXTS,
  MAX_SCAN_DEPTH,
  DEFAULT_SCAN_MAX_TRACKS,
  collectAudioFiles,
  applyTruncation,
  mergeScanGen,
  acceptScanCancel,
  sortTracksByTitle,
} = require('../lib/library-scan')
const AUDIO_EXT = new Set(DEFAULT_AUDIO_EXTS)

// ---------- 曲库扫描性能（P1-4）：有限并发 + 增量缓存 + 进度/取消 ----------
// SCAN_CONCURRENCY = 4：music-metadata 的 parseFile 以磁盘 I/O + 标签解码为主，
// 4 路并行已能填满磁盘顺序读的空闲；再高（8+）在机械硬盘 / 低配机上只会加剧
// 随机 I/O 与内存占用（每路各持一份解析缓冲），收益递减且可能拖慢前台播放。
// 如需调优只改这一个常量。
const SCAN_CONCURRENCY = 4
const STAT_CONCURRENCY = 16
const SCAN_PROGRESS_INTERVAL_MS = 80
const SCAN_MAX_TRACKS = DEFAULT_SCAN_MAX_TRACKS
const SCAN_CACHE_FILE = 'scan-cache.json'
const SCAN_CACHE_VERSION = 3
const LOUDNESS_CACHE_FILE = 'loudness-cache.json'
const LOUDNESS_JOURNAL_FILE = 'loudness-cache.ndjson'
const LOUDNESS_CACHE_VERSION = 1
const LOUDNESS_JOURNAL_COMPACT_THRESHOLD = 500
const { MAX_AUDIO_DECODE_BYTES } = require('./audio-protocol')
// 由渲染层“取消”按钮经 'library:scan-cancel' 置位；扫描在每批处理间隙检查。
let scanCancelRequested = false
/** 每次扫描的代际号：并发/重叠扫描时旧扫描不会误清新扫描的取消标志 */
let scanGen = 0

function loudnessCachePath() {
  return path.join(app.getPath('userData'), LOUDNESS_CACHE_FILE)
}
function loudnessJournalPath() {
  return path.join(app.getPath('userData'), LOUDNESS_JOURNAL_FILE)
}
function loudnessKey(filePath) {
  const abs = path.resolve(String(filePath || ''))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}
let loudnessCacheMap = null
let loudnessCacheLoadPromise = null
let loudnessJournalCount = 0
let loudnessCacheGen = 0
let loudnessIoChain = Promise.resolve()

function enqueueLoudnessIo(task) {
  const next = loudnessIoChain.then(task, task)
  loudnessIoChain = next.catch(() => {})
  return next
}

async function loadLoudnessCache() {
  if (loudnessCacheMap) return loudnessCacheMap
  if (loudnessCacheLoadPromise) return loudnessCacheLoadPromise
  const gen = loudnessCacheGen
  loudnessCacheLoadPromise = (async () => {
    let map = {}
    let replayed = 0
    try {
      const raw = JSON.parse(await fsp.readFile(loudnessCachePath(), 'utf8'))
      if (raw && raw.version === LOUDNESS_CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
        map = raw.entries
      }
    } catch { /* 首次运行或损坏时初始化空缓存 */ }
    try {
      const journalRaw = await fsp.readFile(loudnessJournalPath(), 'utf8')
      const lines = journalRaw.split(/\r?\n/)
      for (const line of lines) {
        if (!line) continue
        try {
          const rec = JSON.parse(line)
          if (!rec || typeof rec !== 'object' || typeof rec.k !== 'string' || !rec.k) continue
          if (rec.op === 'set' && rec.v && typeof rec.v === 'object') {
            if (Number.isFinite(rec.v.lufs) && Number.isFinite(rec.v.gainDb)) {
              map[rec.k] = rec.v
              replayed++
            }
          } else if (rec.op === 'del') {
            delete map[rec.k]
            replayed++
          }
        } catch { /* 静默丢弃崩溃时截断或损坏的日志行 */ }
      }
    } catch { /* 无侧车日志或读取失败时保持基础快照 */ }
    if (gen === loudnessCacheGen) {
      loudnessCacheMap = map
      loudnessJournalCount = replayed
    }
    return loudnessCacheMap || map
  })().finally(() => {
    loudnessCacheLoadPromise = null
  })
  return loudnessCacheLoadPromise
}

async function writeLoudnessSnapshot(entries) {
  const target = loudnessCachePath()
  const journal = loudnessJournalPath()
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(tmp, JSON.stringify({
      version: LOUDNESS_CACHE_VERSION,
      updatedAt: Date.now(),
      entries,
    }), 'utf8')
    await fsp.rename(tmp, target)
    try { await fsp.unlink(journal) } catch { /* 忽略 ENOENT */ }
    loudnessJournalCount = 0
  } catch {
    try { await fsp.unlink(tmp) } catch { /* 忽略 */ }
  }
}

function appendLoudnessJournal(records) {
  if (!Array.isArray(records) || records.length === 0) return Promise.resolve()
  const gen = loudnessCacheGen
  let payload = ''
  for (const rec of records) {
    payload += JSON.stringify(rec) + '\n'
  }
  return enqueueLoudnessIo(async () => {
    if (gen !== loudnessCacheGen || !loudnessCacheMap) return
    const journal = loudnessJournalPath()
    try {
      await fsp.appendFile(journal, payload, 'utf8')
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        try {
          await fsp.mkdir(path.dirname(journal), { recursive: true })
          await fsp.appendFile(journal, payload, 'utf8')
        } catch { return }
      } else {
        return
      }
    }
    loudnessJournalCount += records.length
    if (loudnessJournalCount >= LOUDNESS_JOURNAL_COMPACT_THRESHOLD) {
      await writeLoudnessSnapshot(loudnessCacheMap)
    }
  })
}

function flushLoudnessCacheSync() {
  if (!loudnessCacheMap) return
  const journal = loudnessJournalPath()
  if (loudnessJournalCount === 0 && !fs.existsSync(journal)) return
  const target = loudnessCachePath()
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify({
      version: LOUDNESS_CACHE_VERSION,
      updatedAt: Date.now(),
      entries: loudnessCacheMap,
    }), 'utf8')
    fs.renameSync(tmp, target)
    try { if (fs.existsSync(journal)) fs.unlinkSync(journal) } catch { /* 忽略 */ }
    loudnessJournalCount = 0
  } catch {
    try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
  }
}

function flushScanCacheSync() {
  if (scanCacheFlushTimer) {
    clearTimeout(scanCacheFlushTimer)
    scanCacheFlushTimer = null
  }
  if (!scanCacheDirty || !scanCacheMap) return
  const target = scanCachePath()
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify({
      version: SCAN_CACHE_VERSION,
      updatedAt: Date.now(),
      entries: scanCacheMap,
    }), 'utf8')
    fs.renameSync(tmp, target)
    scanCacheDirty = false
  } catch {
    try { fs.unlinkSync(tmp) } catch { /* 忽略 */ }
  }
}

function invalidateLoudness(filePath) {
  if (!filePath) return
  const k = loudnessKey(filePath)
  if (loudnessCacheMap) {
    if (Object.prototype.hasOwnProperty.call(loudnessCacheMap, k)) {
      delete loudnessCacheMap[k]
      appendLoudnessJournal([{ op: 'del', k }]).catch(() => {})
    }
    return
  }
  loadLoudnessCache().then((map) => {
    if (Object.prototype.hasOwnProperty.call(map, k)) {
      delete map[k]
      appendLoudnessJournal([{ op: 'del', k }]).catch(() => {})
    }
  }).catch(() => {})
}

let scanCacheMap = null
let scanCacheDirty = false
let scanCacheFlushTimer = null
const SCAN_CACHE_FLUSH_DELAY_MS = 1500

function scanCachePath() {
  return path.join(app.getPath('userData'), SCAN_CACHE_FILE)
}
// 增量缓存：{ [绝对路径]: { size, mtimeMs, title, artist, album, duration, bitrate, hasLrc, gainDb } }
// 首次加载后常驻内存；读写失败一律降级为空缓存 / 跳过写盘，绝不因此让扫描失败。
async function loadScanCache() {
  if (scanCacheMap) return scanCacheMap
  try {
    const raw = JSON.parse(await fsp.readFile(scanCachePath(), 'utf8'))
    if (raw && raw.version === SCAN_CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
      scanCacheMap = raw.entries
      return scanCacheMap
    }
  } catch { /* 缓存损坏或不存在：全量扫描 */ }
  scanCacheMap = {}
  return scanCacheMap
}
async function saveScanCache(entries) {
  scanCacheMap = entries
  scanCacheDirty = false
  if (scanCacheFlushTimer) {
    clearTimeout(scanCacheFlushTimer)
    scanCacheFlushTimer = null
  }
  const target = scanCachePath()
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(tmp, JSON.stringify({ version: SCAN_CACHE_VERSION, updatedAt: Date.now(), entries }), 'utf8')
    await fsp.rename(tmp, target)
  } catch {
    try { await fsp.unlink(tmp) } catch { /* 忽略 */ }
  }
}

function markScanCacheDirty() {
  scanCacheDirty = true
  if (scanCacheFlushTimer) clearTimeout(scanCacheFlushTimer)
  scanCacheFlushTimer = setTimeout(() => {
    scanCacheFlushTimer = null
    flushScanCache().catch(() => {})
  }, SCAN_CACHE_FLUSH_DELAY_MS)
  if (typeof scanCacheFlushTimer.unref === 'function') scanCacheFlushTimer.unref()
}

async function flushScanCache() {
  if (scanCacheFlushTimer) {
    clearTimeout(scanCacheFlushTimer)
    scanCacheFlushTimer = null
  }
  if (!scanCacheDirty || !scanCacheMap) return
  await saveScanCache(scanCacheMap)
}

function readCachedLoudness(f, stat, loudCache) {
  if (!stat || !loudCache) return { lufs: null, peakDb: null, gainDb: null, loudnessMeasured: false }
  const entry = loudCache[loudnessKey(f)]
  if (
    entry &&
    entry.size === stat.size &&
    entry.mtimeMs === stat.mtimeMs &&
    Number.isFinite(entry.lufs) &&
    Number.isFinite(entry.gainDb)
  ) {
    return {
      lufs: entry.lufs,
      peakDb: Number.isFinite(entry.peakDb) ? entry.peakDb : null,
      gainDb: entry.gainDb,
      loudnessMeasured: true,
    }
  }
  return { lufs: null, peakDb: null, gainDb: null, loudnessMeasured: false }
}

async function hasSidecarLrcFor(f, lrcSets) {
  const set = lrcSets && lrcSets.get(path.dirname(f))
  if (set) return set.has(path.basename(f, path.extname(f)).toLowerCase())
  const lrcPath = path.join(path.dirname(f), path.basename(f, path.extname(f)) + '.lrc')
  return pathExists(lrcPath)
}

/**
 * 单曲元数据解析（handleScan 与增量单曲下载共用同一套 music-metadata / MP3 兜底 /
 * 文件名猜标签 / .lrc 侧车检测 / loudnessCache & ReplayGain 逻辑）。
 */
async function parseTrackFile(f, opts = {}) {
  let stat = null
  try { stat = await fsp.stat(f) } catch { /* 取不到 stat 时按缓存未命中处理 */ }
  const hasLrc = await hasSidecarLrcFor(f, opts.lrcSets)
  const loudCache = opts.loudCache || await loadLoudnessCache()
  const scanCache = opts.useScanCache === false ? null : (opts.scanCache || null)
  // 缓存命中：(path, size, mtimeMs) 全一致才复用；若之前因 MpegContentError 存成 duration=0 且无歌手的 MP3，则重走兜底解析自愈。
  const cached = stat && scanCache && scanCache[f] && scanCache[f].size === stat.size && scanCache[f].mtimeMs === stat.mtimeMs ? scanCache[f] : null
  const needsMp3Heal = !!(cached && !cached.artist && !(cached.duration > 0) && path.extname(f).toLowerCase() === '.mp3')
  if (cached && !needsMp3Heal) {
    const c = cached
    const loud = readCachedLoudness(f, stat, loudCache)
    const cacheEntry = { size: stat.size, mtimeMs: stat.mtimeMs, title: c.title, artist: c.artist, album: c.album, duration: c.duration, bitrate: c.bitrate, hasLrc }
    return {
      track: { path: f, title: c.title, artist: c.artist, album: c.album, duration: c.duration, bitrate: c.bitrate, hasLrc, ...loud },
      cacheEntry,
      dirty: c.hasLrc !== hasLrc,
    }
  }
  const mm = opts.mm !== undefined ? opts.mm : await mmModule().catch(() => null)
  const baseName = path.basename(f, path.extname(f))
  let title = baseName
  let artist = '', album = '', duration = 0, bitrate = 0, tagGain = null, tagPeakRatio = null
  let mmFailed = false
  if (mm) {
    try {
      const meta = await mm.parseFile(f, { duration: true, skipCovers: true })
      title = meta.common.title || title
      artist = meta.common.artist || ''
      album = meta.common.album || ''
      duration = meta.format.duration || 0
      bitrate = Math.round((meta.format.bitrate || 0) / 1000)
      if (meta.common.replaygain_track_gain) tagGain = meta.common.replaygain_track_gain
      if (meta.common.replaygain_track_peak != null) {
        const pkRaw = typeof meta.common.replaygain_track_peak === 'object'
          ? meta.common.replaygain_track_peak.ratio
          : meta.common.replaygain_track_peak
        const pkNum = Number(pkRaw)
        if (Number.isFinite(pkNum) && pkNum > 0) tagPeakRatio = pkNum
      }
    } catch {
      mmFailed = true
    }
  }
  // music-metadata 遇到部分播客 MP3 会抛 MpegContentError 导致整条标签与时长丢失：用纯 JS ID3v2 + MPEG 帧兜底恢复
  if ((mmFailed || (!artist && !(duration > 0))) && path.extname(f).toLowerCase() === '.mp3') {
    const fb = await fallbackReadMp3Meta(f)
    if (fb) {
      if (fb.title && title === baseName) title = fb.title
      if (fb.artist && !artist) artist = fb.artist
      if (fb.album && !album) album = fb.album
      if (fb.duration > 0 && !(duration > 0)) duration = fb.duration
      if (fb.bitrate > 0 && !(bitrate > 0)) bitrate = fb.bitrate
    }
  }
  // 没有标签时用文件名兜底
  if (!artist || title === baseName) {
    const g = parseName(baseName)
    if (g.artist) {
      if (title === baseName) title = g.title
      if (!artist) artist = g.artist
    }
  }
  let loud = readCachedLoudness(f, stat, loudCache)
  if (!loud.loudnessMeasured && tagGain != null) {
    const rg = parseReplayGainTag(tagGain)
    if (rg !== null) {
      const lufs = replayGainToLufs(rg)
      const peakDb = tagPeakRatio ? Math.round(20 * Math.log10(tagPeakRatio) * 10) / 10 : null
      const computed = computeGainFromLoudness({ enabled: true, preset: 'standard', lufs, peakDb })
      loud = { lufs, peakDb, gainDb: computed.autoDb, loudnessMeasured: true }
      if (stat) {
        const k = loudnessKey(f)
        const entry = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          lufs,
          peakDb,
          gainDb: computed.autoDb,
        }
        loudCache[k] = entry
        if (Array.isArray(opts.loudJournalBatch)) {
          opts.loudJournalBatch.push({ op: 'set', k, v: entry })
        } else {
          await appendLoudnessJournal([{ op: 'set', k, v: entry }])
        }
      }
    }
  }
  const cacheEntry = stat ? { size: stat.size, mtimeMs: stat.mtimeMs, title, artist, album, duration, bitrate, hasLrc } : null
  return {
    track: { path: f, title, artist, album, duration, bitrate, hasLrc, ...loud },
    cacheEntry,
    dirty: true,
  }
}

async function parseAndUpsertTrack(filePath) {
  if (!filePath) return null
  const { track, cacheEntry } = await parseTrackFile(filePath, { useScanCache: false })
  if (cacheEntry) {
    const cache = await loadScanCache()
    cache[filePath] = cacheEntry
    markScanCacheDirty()
  }
  return track
}

async function removeScanCacheEntry(filePath) {
  if (!filePath) return false
  const cache = await loadScanCache()
  if (Object.prototype.hasOwnProperty.call(cache, filePath)) {
    delete cache[filePath]
    markScanCacheDirty()
    return true
  }
  return false
}

async function markScanCacheHasLrc(filePath, hasLrc = true) {
  if (!filePath) return false
  const cache = await loadScanCache()
  if (Object.prototype.hasOwnProperty.call(cache, filePath)) {
    const next = !!hasLrc
    if (cache[filePath].hasLrc !== next) {
      cache[filePath] = { ...cache[filePath], hasLrc: next }
      markScanCacheDirty()
    }
    return true
  }
  return false
}

// 有限并发任务队列（手写，不引入新依赖）：limit 个 worker 各自取下一个任务，
// 绝不无上限 Promise.all。shouldStop 由调用方提供，在取下一个任务前检查。
async function runLimited(items, limit, worker, shouldStop) {
  let next = 0
  const runners = Array.from({ length: Math.max(0, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      if (shouldStop && shouldStop()) return
      const item = items[next++]
      try { await worker(item) } catch { /* 单个任务失败不中断整批 */ }
    }
  })
  await Promise.all(runners)
}

// 默认曲库：优先 MUSIC_ROOT 环境变量，否则用系统音乐目录。
// （历史遗留的作者本机绝对路径已移除，避免新安装默认指向不存在的个人目录。）
const DEFAULT_ROOT = process.env.MUSIC_ROOT ||
  (app && typeof app.getPath === 'function' ? app.getPath('music') : path.join(require('os').homedir(), 'Music'))

let root = DEFAULT_ROOT

// 默认曲库根即授权目录；配置里的 root 在 loadUserConfig 采用时再追加授权（实现在 ./lib/path-guard.js）。
authorizeDir(root)

function cfgPath() {
  return path.join(app.getPath('userData'), 'user-config.json')
}
async function hasAudioFiles(dir) {
  try {
    const names = await fsp.readdir(dir)
    return names.some((n) => AUDIO_EXT.has(path.extname(n).toLowerCase()))
  } catch {
    return false
  }
}

async function loadUserConfig() {
  try {
    const f = cfgPath()
    if (await pathExists(f)) {
      const cfg = JSON.parse(await fsp.readFile(f, 'utf8'))
      if (cfg && cfg.root && (await pathExists(cfg.root))) {
        // 如果之前误存了空的默认 Music 目录，而应用旁边的 resources 目录有歌，则优先自动切回有歌目录
        const siblingRes = path.resolve(__dirname, '..', '..')
        if (cfg.root === DEFAULT_ROOT && !(await hasAudioFiles(cfg.root)) && (await hasAudioFiles(siblingRes))) {
          root = siblingRes
          await authorizeDirAsync(siblingRes)
          return { ...cfg, root: siblingRes }
        }
        root = cfg.root
        await authorizeDirAsync(cfg.root)
        return cfg
      }
    }
    const siblingRes = path.resolve(__dirname, '..', '..')
    if (!(await hasAudioFiles(root)) && (await hasAudioFiles(siblingRes))) {
      root = siblingRes
      await authorizeDirAsync(siblingRes)
    }
  } catch { }
  return {}
}
async function saveUserConfig(patch) {
  try {
    const cur = await loadUserConfig()
    const next = { ...cur, ...patch }
    await fsp.mkdir(path.dirname(cfgPath()), { recursive: true })
    await fsp.writeFile(cfgPath(), JSON.stringify(next, null, 2), 'utf8')
  } catch { }
}

function getRoot() {
  return root
}

// music-metadata v10+ 是纯 ESM，只能动态 import
let _mm = null
async function mmModule() {
  if (!_mm) _mm = await import('music-metadata')
  return _mm
}

// 无标签时从文件名猜 标题/歌手：\"001-月光-胡彦斌\" → 月光 / 胡彦斌
function parseName(base) {
  let s = base.replace(/^\d{1,3}\s*[-_.、)\]]\s*/, '')          // 去掉序号
  s = s.replace(/\s*[\[【（(][^\]】）)]*[\]】）)]\s*$/, '').trim() // 去掉结尾方括号标签
  const m = s.match(/^(.*?)\s+-\s+(.+)$/)                        // 优先「 - 」分隔
  if (m && !/\s/.test(m[2]) && m[2].length <= 20) return { title: m[1].trim(), artist: m[2].trim() }
  const one = s.match(/^([^-]{1,60})-([^-]{1,20})$/)              // 无空格单横线
  if (one && one[2].trim().length <= 12) return { title: one[1].trim(), artist: one[2].trim() }
  return { title: s || base, artist: '' }
}

// 目录遍历的判定逻辑在 lib/library-scan.js，这里只把 fs 接进去：
// readdir 用 fsp.readdir，路径拼接用 path.join，深度/上限/扩展名与原实现一致，
// 同一次遍历顺带收集 .lrc 侧车集合，避免对每个含音频目录重复 readdir。
function collectAudio(dir) {
  const normalizedDir = path.dirname(path.join(dir, '_'))
  return collectAudioFiles(normalizedDir, {
    exts: AUDIO_EXT,
    max: SCAN_MAX_TRACKS,
    maxDepth: MAX_SCAN_DEPTH,
    collectLrc: true,
    readdir: (d, opts) => fsp.readdir(d, opts),
    join: (d, name) => path.join(d, name),
  })
}

// ---------- 封面（LRU 内存缓存 + 异步磁盘缩略图缓存 + 负命中索引） ----------
const MAX_COVER_CACHE = 2000
const COVER_CACHE_DIR = 'cover-cache'
const COVER_INDEX_FILE = 'index.json'
const COVER_INDEX_JOURNAL_FILE = 'index.ndjson'
const COVER_INDEX_VERSION = 1
const COVER_INDEX_COMPACT_THRESHOLD = 300
const MAX_DISK_COVER_ENTRIES = 5000
const MAX_DISK_COVER_BYTES = 64 * 1024 * 1024
const COVER_PRUNE_INTERVAL = 50
const MAX_THUMB_BYTES = 512 * 1024

const coverCache = new Map()
const _inflightCoverGets = new Map()
let coverIndexMap = null
let coverIndexLoadPromise = null
let coverIndexJournalCount = 0
let coverIndexGen = 0
let coverIoChain = Promise.resolve()
let coverWriteCounter = 0
let coverTmpSeq = 0
let coverDiskFiles = null
let coverDiskTotalBytes = 0
let coverDiskInitPromise = null
let coverPruneInFlight = null

function coverKey(filePath) {
  const abs = path.resolve(String(filePath || ''))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function coverCacheDir() {
  return path.join(app.getPath('userData'), COVER_CACHE_DIR)
}

function coverIndexPath() {
  return path.join(coverCacheDir(), COVER_INDEX_FILE)
}

function coverIndexJournalPath() {
  return path.join(coverCacheDir(), COVER_INDEX_JOURNAL_FILE)
}

function coverContentHash(normPath, size, mtimeMs) {
  return crypto
    .createHash('sha256')
    .update(`${normPath}|${size}|${mtimeMs}`)
    .digest('hex')
    .slice(0, 32)
}

function enqueueCoverIo(task) {
  const next = coverIoChain.then(task, task)
  coverIoChain = next.catch(() => {})
  return next
}

async function writeFileAtomic(target, data) {
  const dir = path.dirname(target)
  const tmp = `${target}.${process.pid}.${Date.now()}.${++coverTmpSeq}.tmp`
  try {
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(tmp, data)
    await fsp.rename(tmp, target)
    return true
  } catch {
    try { await fsp.unlink(tmp) } catch { /* 忽略 */ }
    return false
  }
}

async function loadCoverIndex() {
  if (coverIndexMap) return coverIndexMap
  if (coverIndexLoadPromise) return coverIndexLoadPromise
  const gen = coverIndexGen
  coverIndexLoadPromise = (async () => {
    let map = {}
    let replayed = 0
    try {
      const raw = JSON.parse(await fsp.readFile(coverIndexPath(), 'utf8'))
      if (raw && raw.version === COVER_INDEX_VERSION && raw.entries && typeof raw.entries === 'object') {
        map = raw.entries
      }
    } catch { /* 首次运行或索引损坏时初始化空索引 */ }
    try {
      const journalRaw = await fsp.readFile(coverIndexJournalPath(), 'utf8')
      const lines = journalRaw.split(/\r?\n/)
      for (const line of lines) {
        if (!line) continue
        try {
          const rec = JSON.parse(line)
          if (!rec || typeof rec !== 'object' || typeof rec.k !== 'string' || !rec.k) continue
          if (rec.op === 'set' && rec.v && typeof rec.v === 'object') {
            if (Number.isFinite(rec.v.size) && Number.isFinite(rec.v.mtimeMs) && typeof rec.v.hasCover === 'boolean') {
              map[rec.k] = rec.v
              replayed++
            }
          } else if (rec.op === 'del') {
            delete map[rec.k]
            replayed++
          }
        } catch { /* 静默丢弃截断或损坏的日志行 */ }
      }
    } catch { /* 无侧车日志时保持基础快照 */ }
    if (gen === coverIndexGen) {
      coverIndexMap = map
      coverIndexJournalCount = replayed
    }
    return coverIndexMap || map
  })().finally(() => {
    coverIndexLoadPromise = null
  })
  return coverIndexLoadPromise
}

async function writeCoverIndexSnapshot(entries) {
  const target = coverIndexPath()
  const journal = coverIndexJournalPath()
  const ok = await writeFileAtomic(target, JSON.stringify({
    version: COVER_INDEX_VERSION,
    updatedAt: Date.now(),
    entries,
  }))
  if (ok) {
    try { await fsp.unlink(journal) } catch { /* 忽略 ENOENT */ }
    coverIndexJournalCount = 0
  }
}

function appendCoverIndexJournal(records) {
  if (!Array.isArray(records) || records.length === 0) return Promise.resolve()
  const gen = coverIndexGen
  let payload = ''
  for (const rec of records) {
    payload += JSON.stringify(rec) + '\n'
  }
  return enqueueCoverIo(async () => {
    if (gen !== coverIndexGen || !coverIndexMap) return
    const journal = coverIndexJournalPath()
    try {
      await fsp.appendFile(journal, payload, 'utf8')
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        try {
          await fsp.mkdir(path.dirname(journal), { recursive: true })
          await fsp.appendFile(journal, payload, 'utf8')
        } catch { return }
      } else {
        return
      }
    }
    coverIndexJournalCount += records.length
    if (coverIndexJournalCount >= COVER_INDEX_COMPACT_THRESHOLD) {
      await writeCoverIndexSnapshot(coverIndexMap)
    }
  })
}

function trackCoverDiskWrite(fileName, size, mtimeMs = Date.now()) {
  if (!coverDiskFiles || !fileName) return
  const prev = coverDiskFiles.get(fileName)
  if (prev) coverDiskTotalBytes -= prev.size
  coverDiskFiles.set(fileName, { size, mtimeMs })
  coverDiskTotalBytes += size
}

function trackCoverDiskDelete(fileName) {
  if (!coverDiskFiles || !fileName) return
  const prev = coverDiskFiles.get(fileName)
  if (prev) {
    coverDiskTotalBytes = Math.max(0, coverDiskTotalBytes - prev.size)
    coverDiskFiles.delete(fileName)
  }
}

async function ensureCoverDiskInventory() {
  if (coverDiskFiles) return coverDiskFiles
  if (coverDiskInitPromise) return coverDiskInitPromise
  const dir = coverCacheDir()
  coverDiskInitPromise = (async () => {
    const map = new Map()
    let total = 0
    let names = []
    try { names = await fsp.readdir(dir) } catch { names = [] }
    const candidates = names.filter((n) => n !== COVER_INDEX_FILE && n !== COVER_INDEX_JOURNAL_FILE && !n.endsWith('.tmp'))
    await runLimited(candidates, STAT_CONCURRENCY, async (name) => {
      const full = path.join(dir, name)
      try {
        const st = await fsp.stat(full)
        if (!st.isFile()) return
        map.set(name, { size: st.size, mtimeMs: st.mtimeMs })
        total += st.size
      } catch { /* 忽略并发删除的文件 */ }
    })
    coverDiskFiles = map
    coverDiskTotalBytes = total
    return coverDiskFiles
  })().finally(() => {
    coverDiskInitPromise = null
  })
  return coverDiskInitPromise
}

async function pruneCoverDiskCache(maxEntries = MAX_DISK_COVER_ENTRIES, maxBytes = MAX_DISK_COVER_BYTES) {
  if (coverPruneInFlight) return coverPruneInFlight
  coverPruneInFlight = (async () => {
    const dir = coverCacheDir()
    const inv = await ensureCoverDiskInventory()
    if (inv.size <= maxEntries && coverDiskTotalBytes <= maxBytes) return
    const files = []
    for (const [name, meta] of inv.entries()) {
      files.push({ name, full: path.join(dir, name), size: meta.size, mtimeMs: meta.mtimeMs })
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const targetEntries = Math.floor(maxEntries * 0.9)
    const targetBytes = Math.floor(maxBytes * 0.9)
    const toRemove = []
    let remainingCount = files.length
    let remainingBytes = coverDiskTotalBytes
    for (const f of files) {
      if (remainingCount <= targetEntries && remainingBytes <= targetBytes) break
      toRemove.push(f)
      remainingCount--
      remainingBytes -= f.size
    }
    if (!toRemove.length) return
    const removedNames = new Set()
    await runLimited(toRemove, 8, async (f) => {
      try { await fsp.unlink(f.full) } catch { /* 忽略 */ }
      removedNames.add(f.name)
      trackCoverDiskDelete(f.name)
    })
    if (removedNames.size > 0 && coverIndexMap) {
      await enqueueCoverIo(async () => {
        if (!coverIndexMap) return
        let changed = false
        for (const [k, entry] of Object.entries(coverIndexMap)) {
          if (entry && entry.file && removedNames.has(entry.file)) {
            delete coverIndexMap[k]
            coverCache.delete(k)
            changed = true
          }
        }
        if (changed) {
          await writeCoverIndexSnapshot(coverIndexMap)
        }
      })
    }
  })().finally(() => {
    coverPruneInFlight = null
  })
  return coverPruneInFlight
}

function setCoverCache(filePath, v) {
  const k = coverKey(filePath)
  if (coverCache.has(k)) coverCache.delete(k)
  else if (coverCache.size >= MAX_COVER_CACHE) {
    const oldest = coverCache.keys().next().value
    if (oldest !== undefined) coverCache.delete(oldest)
  }
  coverCache.set(k, v)
}

/** 曲目被替换/修复封面/删除后异步失效内存与磁盘缓存及负命中记录（net:replaceSource、lib:coverFix、lib:delete 共用） */
function invalidateCover(filePath) {
  if (!filePath) return Promise.resolve()
  const k = coverKey(filePath)
  coverCache.delete(k)
  coverCache.delete(filePath)
  const gen = coverIndexGen
  return loadCoverIndex().then((index) => {
    if (gen !== coverIndexGen) return
    const entry = index[k]
    if (!entry) return
    delete index[k]
    const fileToRemove = entry.file ? path.join(coverCacheDir(), entry.file) : ''
    const fileName = entry.file || ''
    return enqueueCoverIo(async () => {
      if (fileToRemove) {
        try { await fsp.unlink(fileToRemove) } catch { /* 忽略 ENOENT */ }
        trackCoverDiskDelete(fileName)
      }
    }).then(() => appendCoverIndexJournal([{ op: 'del', k }]))
  }).catch(() => {})
}

function clearCoverCache() {
  coverCache.clear()
}

// ---------- 曲库扫描 ----------
async function handleScan(event, dir) {
  if (!dir) await loadUserConfig()
  const target = dir || root
  // dir 必须存在且为目录，否则拒绝并保留旧 root（不持久化、不改 root）
  let st = null
  try { st = await fsp.stat(target) } catch { st = null }
  if (!st || !st.isDirectory()) {
    return { root, tracks: [], error: 'PATH_INVALID：目录不存在或不是目录' }
  }
  // 安全：渲染层传来的 dir 不可信，只允许扫描「已授权目录」。
  // 新目录的唯一入口是 dialog:pickFolder（用户显式选择后 authorizeDir）。
  if (dir) {
    let authorized = await isInsideLibraryAsync(target)
    if (!authorized) {
      // 兼容：配置里记录的 root 在 loadUserConfig 时已授权，但 dir 往往带尾分隔符/大小写差异
      try {
        const cfg = await loadUserConfig()
        const cfgRoot = cfg && cfg.root
        if (cfgRoot && path.resolve(cfgRoot) === path.resolve(target)) authorized = true
      } catch { /* 忽略 */ }
    }
    if (!authorized) {
      return { root, tracks: [], error: 'PATH_NOT_AUTHORIZED：目录未经用户选择授权，请使用「选择目录」' }
    }
  }
  root = target
  await authorizeDirAsync(target)
  if (dir) await saveUserConfig({ root: target })
  const myGen = ++scanGen
  scanCancelRequested = false
  const sender = event && event.sender
  const sendProgress = (p) => {
    try { if (sender && !sender.isDestroyed()) sender.send('library:scan-progress', p) } catch { /* 渲染进程已关不影响扫描 */ }
  }
  // 并行执行目录遍历 + 读取扫描缓存 + 响度缓存；music-metadata 仅在缓存未命中时延迟导入
  const [scanned, cache, loudCache] = await Promise.all([
    collectAudio(target),
    loadScanCache(),
    loadLoudnessCache(),
  ])
  const { tracks: limited, truncated, total } = applyTruncation(scanned.paths, {
    max: SCAN_MAX_TRACKS,
    total: scanned.total,
  })
  const lrcSets = scanned.lrcSets || new Map()
  const loudJournalBatch = []
  let scanDirty = false
  const tracks = []
  const newCache = {}
  const missList = []
  let done = 0
  let lastSentAt = 0
  const emitProgress = (force = false) => {
    if (scanGen !== myGen) return
    const now = Date.now()
    if (!force && done < limited.length && (now - lastSentAt) < SCAN_PROGRESS_INTERVAL_MS) return
    lastSentAt = now
    sendProgress({ phase: 'parse', done, total: limited.length, totalFiles: total, cancelled: scanCancelRequested })
  }

  // Phase A：高并发 stat + 缓存校验（命中项直接返回，未命中项进入 missList）
  await runLimited(limited, STAT_CONCURRENCY, async (f) => {
    let stat = null
    try { stat = await fsp.stat(f) } catch { stat = null }
    const hasLrc = await hasSidecarLrcFor(f, lrcSets)
    const cached = stat && cache && cache[f] && cache[f].size === stat.size && cache[f].mtimeMs === stat.mtimeMs ? cache[f] : null
    const needsMp3Heal = !!(cached && !cached.artist && !(cached.duration > 0) && path.extname(f).toLowerCase() === '.mp3')
    if (cached && !needsMp3Heal) {
      const loud = readCachedLoudness(f, stat, loudCache)
      const cacheEntry = { size: stat.size, mtimeMs: stat.mtimeMs, title: cached.title, artist: cached.artist, album: cached.album, duration: cached.duration, bitrate: cached.bitrate, hasLrc }
      if (cached.hasLrc !== hasLrc) scanDirty = true
      newCache[f] = cacheEntry
      tracks.push({ path: f, title: cached.title, artist: cached.artist, album: cached.album, duration: cached.duration, bitrate: cached.bitrate, hasLrc, ...loud })
      done++
      emitProgress(false)
    } else {
      missList.push(f)
    }
  }, () => scanCancelRequested || scanGen !== myGen)

  // Phase B：仅在有未命中曲目时延迟导入 music-metadata，保持解析并发 4
  if (missList.length > 0 && !scanCancelRequested && scanGen === myGen) {
    const mm = await mmModule().catch(() => null)
    await runLimited(missList, SCAN_CONCURRENCY, async (f) => {
      const res = await parseTrackFile(f, {
        mm,
        lrcSets,
        scanCache: cache,
        loudCache,
        loudJournalBatch,
        useScanCache: true,
      })
      if (res.dirty) scanDirty = true
      if (res.cacheEntry) newCache[f] = res.cacheEntry
      if (res.track) tracks.push(res.track)
      done++
      emitProgress(false)
    }, () => scanCancelRequested || scanGen !== myGen)
  }
  if (scanGen === myGen) emitProgress(true)
  const stillCurrent = mergeScanGen(scanGen, myGen)
  // 检测已删除的曲目键（若旧缓存里有任意键未出现在 newCache 中，标记脏以写盘清理）
  if (stillCurrent && !scanDirty) {
    for (const k of Object.keys(cache)) {
      if (!Object.prototype.hasOwnProperty.call(newCache, k)) {
        scanDirty = true
        break
      }
    }
  }
  // 只保留本次扫描到的文件条目（已删除文件的旧缓存随之丢弃，避免缓存文件无界增长）；
  // 零变更扫描跳过写盘；取消时只保存已处理部分的条目，未处理文件下次重新解析。
  if (stillCurrent && (scanDirty || scanCacheDirty)) await saveScanCache(newCache)
  if (loudJournalBatch.length > 0) await appendLoudnessJournal(loudJournalBatch)
  sortTracksByTitle(tracks)
  return { root: target, tracks, total, truncated, cancelled: scanCancelRequested || !stillCurrent }
}

/** library:scan-cancel：只取消当前代际；不传则视为取消最新一次扫描 */
function handleScanCancel(gen) {
  if (acceptScanCancel(gen, scanGen)) scanCancelRequested = true
}

// ---------- 歌词（本地侧车 .lrc / 内嵌） ----------
async function handleLyricsGet(filePath) {
  // 越界路径按“无歌词”处理，不泄露路径信息
  try { filePath = await assertInsideLibraryAsync(filePath) } catch { return { source: 'none', lines: [], paired: 0 } }
  const dir = path.dirname(filePath)
  const base = path.basename(filePath, path.extname(filePath))
  // 多个歌词候选：同名 .lrc 优先，其次常见的双语/翻译后缀
  const names = [
    `${base}.lrc`, `${base}.双语.lrc`, `${base}.双行.lrc`, `${base}.trans.lrc`,
    `${base}.zh.lrc`, `${base}.ja.lrc`, `${base}.bilingual.lrc`,
  ]
  let fallback = null
  for (const n of names) {
    const fp = path.join(dir, n)
    if (!(await pathExists(fp))) continue
    if (!(await isInsideLibraryAsync(fp))) continue // 侧车 .lrc 是库外符号链接时不跟随读取
    try {
      const text = (await fsp.readFile(fp, 'utf8')).replace(/^\uFEFF/, '')
      const lines = parseLrc(text)
      if (lines.length) {
        const paired = lines.filter((l) => l.pair).length
        // 有「原文/译文配对」的立即短路返回；否则按候选顺序保留第一个能解析的
        if (paired > 0) return { source: 'lrc', file: n, lines, paired }
        if (!fallback) fallback = { file: n, lines, paired: 0 }
      }
    } catch { /* 跳过损坏文件 */ }
  }
  if (fallback) return { source: 'lrc', file: fallback.file, lines: fallback.lines, paired: fallback.paired }
  try {
    const mm = await mmModule()
    const meta = await mm.parseFile(filePath, { skipCovers: true })
    const embedded = (meta.common.lyrics || []).find(Boolean)
    if (embedded) {
      const lines = parseLrc(embedded)
      if (lines.length) return { source: 'embedded', lines, paired: lines.filter((l) => l.pair).length }
    }
  } catch { /* ignore */ }
  return { source: 'none', lines: [], paired: 0 }
}

// ---------- 封面取用（零同步 nativeImage + 磁盘缩略图缓存 + 负命中索引） ----------
async function handleCoverGet(filePath) {
  // 越界路径按“无封面”处理，不泄露路径信息
  try { filePath = await assertInsideLibraryAsync(filePath) } catch { return '' }
  const k = coverKey(filePath)
  if (coverCache.has(k)) {
    const hit = coverCache.get(k)
    setCoverCache(filePath, hit)
    return hit
  }
  const inflight = _inflightCoverGets.get(k)
  if (inflight) return inflight
  const task = (async () => {
    // 优先用侧车高清封面（下载时写的 .jpg）
    const sideCover = filePath.replace(/\.[^.]+$/, '') + '.jpg'
    if ((await pathExists(sideCover)) && (await isInsideLibraryAsync(sideCover))) { // 侧车封面是库外符号链接时不跟随读取
      const u = fileUrl(sideCover)
      setCoverCache(filePath, u)
      return u
    }
    let stat = null
    try { stat = await fsp.stat(filePath) } catch { return '' }
    if (!stat || !stat.isFile()) return ''

    const index = await loadCoverIndex()
    const cachedEntry = index[k]
    if (cachedEntry && cachedEntry.size === stat.size && cachedEntry.mtimeMs === stat.mtimeMs) {
      if (cachedEntry.hasCover === false) {
        setCoverCache(filePath, '')
        return ''
      }
      if (cachedEntry.hasCover === true && cachedEntry.file) {
        const diskPath = path.join(coverCacheDir(), cachedEntry.file)
        if (await pathExists(diskPath)) {
          const u = fileUrl(diskPath)
          setCoverCache(filePath, u)
          return u
        }
      }
    }

    // 索引缺失但磁盘上已存在同内容哈希缩略图时直接复用，避免重复 mm.parseFile
    const hash = coverContentHash(k, stat.size, stat.mtimeMs)
    const dir = coverCacheDir()
    for (const candidate of [`${hash}.jpg`, `${hash}.png`, `${hash}.webp`, `${hash}.gif`]) {
      const candidatePath = path.join(dir, candidate)
      if (await pathExists(candidatePath)) {
        const entry = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          hasCover: true,
          file: candidate,
          needsResize: false,
          updatedAt: Date.now(),
        }
        index[k] = entry
        await appendCoverIndexJournal([{ op: 'set', k, v: entry }])
        const u = fileUrl(candidatePath)
        setCoverCache(filePath, u)
        return u
      }
    }

    let url = ''
    let parsedOk = false
    let picBuf = null
    let picFormat = ''
    try {
      const mm = await mmModule()
      const meta = await mm.parseFile(filePath, { duration: false, skipCovers: false })
      parsedOk = true
      const pic = (meta.common.picture || [])[0]
      if (pic && pic.data && pic.data.length) {
        picBuf = Buffer.isBuffer(pic.data) ? pic.data : Buffer.from(pic.data)
        picFormat = pic.format || 'image/jpeg'
      }
    } catch { /* 解析失败时不落负命中，防止瞬时故障永久遮蔽封面 */ }

    const prevFile = cachedEntry && cachedEntry.file ? cachedEntry.file : ''

    if (picBuf && picBuf.length) {
      const info = parseImageDimensions(picBuf, picFormat)
      const ext = (info && info.ext) || 'jpg'
      const small = isSmallCover(info, MAX_THUMB_DIM)
      const fileName = small ? `${hash}.${ext}` : `${hash}.raw.${ext}`
      const targetPath = path.join(dir, fileName)
      const written = await writeFileAtomic(targetPath, picBuf)
      if (written) {
        trackCoverDiskWrite(fileName, picBuf.length)
        const entry = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          hasCover: true,
          file: fileName,
          needsResize: !small,
          updatedAt: Date.now(),
        }
        index[k] = entry
        await appendCoverIndexJournal([{ op: 'set', k, v: entry }])
        if (prevFile && prevFile !== fileName) {
          enqueueCoverIo(async () => {
            try { await fsp.unlink(path.join(dir, prevFile)) } catch { /* 忽略 */ }
            trackCoverDiskDelete(prevFile)
          }).catch(() => {})
        }
        coverWriteCounter++
        if (coverWriteCounter % COVER_PRUNE_INTERVAL === 0) {
          pruneCoverDiskCache().catch(() => {})
        }
        url = fileUrl(targetPath)
      }
    } else if (parsedOk) {
      const entry = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        hasCover: false,
        updatedAt: Date.now(),
      }
      index[k] = entry
      await appendCoverIndexJournal([{ op: 'set', k, v: entry }])
      if (prevFile) {
        enqueueCoverIo(async () => {
          try { await fsp.unlink(path.join(dir, prevFile)) } catch { /* 忽略 */ }
        }).catch(() => {})
      }
    }

    setCoverCache(filePath, url)
    return url
  })().finally(() => {
    _inflightCoverGets.delete(k)
  })
  _inflightCoverGets.set(k, task)
  return task
}

/**
 * cover:saveThumb — 接收渲染进程离屏缩放到 <=160x160 的 JPEG 缩略图并原子持久化到磁盘缓存，
 * 替换对应的 .raw.<ext> 原图以释放磁盘空间。
 */
async function handleCoverSaveThumb(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, reason: 'INVALID_PAYLOAD' }
  try {
    const checked = await assertAudioFileAsync(payload.filePath)
    const rawBytes = payload.bytes
    let buf = null
    if (Buffer.isBuffer(rawBytes)) buf = rawBytes
    else if (ArrayBuffer.isView(rawBytes)) buf = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
    else if (rawBytes instanceof ArrayBuffer) buf = Buffer.from(rawBytes)
    if (!buf || buf.length === 0 || buf.length > MAX_THUMB_BYTES) {
      return { ok: false, reason: 'INVALID_THUMB_SIZE' }
    }
    if (!isValidJpegThumb(buf, MAX_THUMB_DIM)) {
      return { ok: false, reason: 'INVALID_THUMB_IMAGE' }
    }
    const stat = await fsp.stat(checked)
    if (!stat || !stat.isFile()) return { ok: false, reason: 'FILE_NOT_FOUND' }

    const k = coverKey(checked)
    const hash = coverContentHash(k, stat.size, stat.mtimeMs)
    const dir = coverCacheDir()
    const fileName = `${hash}.jpg`
    const targetPath = path.join(dir, fileName)
    const written = await writeFileAtomic(targetPath, buf)
    if (!written) return { ok: false, reason: 'WRITE_FAILED' }
    trackCoverDiskWrite(fileName, buf.length)

    const index = await loadCoverIndex()
    const prevFile = index[k] && index[k].file ? index[k].file : ''
    const entry = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      hasCover: true,
      file: fileName,
      needsResize: false,
      updatedAt: Date.now(),
    }
    index[k] = entry
    await appendCoverIndexJournal([{ op: 'set', k, v: entry }])
    if (prevFile && prevFile !== fileName) {
      await enqueueCoverIo(async () => {
        try { await fsp.unlink(path.join(dir, prevFile)) } catch { /* 忽略 ENOENT */ }
        trackCoverDiskDelete(prevFile)
      })
    }
    const u = fileUrl(targetPath)
    setCoverCache(checked, u)
    return { ok: true, url: u }
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) }
  }
}

const MAX_RAW_COVER_BYTES = 16 * 1024 * 1024
const RAW_COVER_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
}

/**
 * cover:readRaw — 供渲染进程在 Electron webSecurity 下安全读取已缓存的大图原图字节（避免 fetch('file://') 失败）。
 * 仅允许读取当前曲目在 coverCacheDir 内登记的 .raw.<ext> 文件，上限 16MB。
 */
async function handleCoverReadRaw(filePath) {
  try {
    const checked = await assertAudioFileAsync(filePath)
    const index = await loadCoverIndex()
    const entry = index[coverKey(checked)]
    if (!entry || !entry.hasCover || !entry.file) return null
    const m = /^[^\\/]+\.raw\.(jpg|jpeg|png|webp|gif)$/i.exec(entry.file)
    if (!m) return null
    const dir = path.resolve(coverCacheDir())
    const target = path.resolve(dir, entry.file)
    if (path.dirname(target) !== dir) return null
    const stat = await fsp.stat(target)
    if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > MAX_RAW_COVER_BYTES) return null
    const buf = await fsp.readFile(target)
    const ext = m[1].toLowerCase()
    return { bytes: new Uint8Array(buf), mime: RAW_COVER_MIME[ext] || 'image/jpeg' }
  } catch {
    return null
  }
}

// ---------- 目录选择 / 增益 ----------
async function handlePickFolder() {
  const r = await dialog.showOpenDialog(windows.getMainWindow(), { properties: ['openDirectory'] })
  if (r.canceled) return null
  await authorizeDirAsync(r.filePaths[0])
  return r.filePaths[0]
}

async function handleAudioGain(filePath) {
  try {
    const checked = await assertInsideLibraryAsync(filePath)
    const st = await fsp.stat(checked)
    const loudCache = await loadLoudnessCache()
    const entry = loudCache[loudnessKey(checked)]
    if (entry && entry.size === st.size && entry.mtimeMs === st.mtimeMs && Number.isFinite(entry.gainDb)) {
      return entry.gainDb
    }
    return null
  } catch {
    return null
  }
}

async function handleReadAudioBytes(filePath) {
  const checked = await assertAudioFileAsync(filePath)
  const st = await fsp.stat(checked)
  if (!st.isFile() || st.size <= 0 || st.size > MAX_AUDIO_DECODE_BYTES) return null
  const buf = await fsp.readFile(checked)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

async function handleSaveLoudness(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, reason: 'INVALID_PAYLOAD' }
  try {
    const checked = await assertAudioFileAsync(payload.filePath)
    const lufs = Number(payload.lufs)
    const peakDb = payload.peakDb == null ? null : Number(payload.peakDb)
    const gainDb = Number(payload.gainDb)
    if (!Number.isFinite(lufs) || lufs < -70 || lufs > 10) return { ok: false, reason: 'INVALID_LUFS' }
    if (peakDb !== null && (!Number.isFinite(peakDb) || peakDb < -120 || peakDb > 24)) return { ok: false, reason: 'INVALID_PEAK' }
    if (!Number.isFinite(gainDb) || gainDb < -15 || gainDb > 15) return { ok: false, reason: 'INVALID_GAIN' }
    const st = await fsp.stat(checked)
    const loudCache = await loadLoudnessCache()
    const k = loudnessKey(checked)
    const entry = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      lufs: Math.round(lufs * 10) / 10,
      peakDb: peakDb === null ? null : Math.round(peakDb * 10) / 10,
      gainDb: Math.round(gainDb * 10) / 10,
    }
    loudCache[k] = entry
    await appendLoudnessJournal([{ op: 'set', k, v: entry }])
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) }
  }
}

async function handleClearLoudnessCache() {
  loudnessCacheGen++
  loudnessCacheLoadPromise = null
  loudnessCacheMap = {}
  loudnessJournalCount = 0
  await enqueueLoudnessIo(async () => {
    try {
      await fsp.unlink(loudnessCachePath())
    } catch { /* 忽略 */ }
    try {
      await fsp.unlink(loudnessJournalPath())
    } catch { /* 忽略 */ }
  })
  return { ok: true }
}

// ---------- 收藏（复制到「我喜欢的音乐」文件夹） ----------
const FAV_DIR_NAME = '我喜欢的音乐'
async function handleFav(payload) {
  try {
    const { filePath, on } = (payload && typeof payload === 'object') ? payload : {}
    // 收藏是“复制源文件进收藏目录”：源文件必须是曲库内的常规音频文件
    const checkedSrc = await assertAudioFileAsync(filePath)
    const dir = path.join(root, FAV_DIR_NAME)
    await fsp.mkdir(dir, { recursive: true })
    // 收藏目录本身若是指向库外的符号链接/junction，一律拒绝，避免复制或删除落到库外
    if (!(await isInsideLibraryAsync(dir))) return { ok: false, reason: 'FAV_DIR_OUTSIDE_LIBRARY：收藏目录不在曲库内' }
    const dst = path.join(dir, path.basename(checkedSrc))
    const srcLrc = checkedSrc.replace(/\.[^.]+$/, '.lrc')
    const dstLrc = dst.replace(/\.[^.]+$/, '.lrc')
    // 派生目标做符号链接防护（已存在且指向库外则拒绝）
    let safeDst = dst
    let safeDstLrc = dstLrc
    try { safeDst = await assertSafeWriteTargetAsync(dst) } catch { return { ok: false, reason: 'FAV_DST_UNSAFE：收藏目标路径不安全' } }
    try { safeDstLrc = await assertSafeWriteTargetAsync(dstLrc) } catch { safeDstLrc = '' }
    if (on) {
      if (!(await pathExists(safeDst))) await fsp.copyFile(checkedSrc, safeDst)
      if (safeDstLrc && (await pathExists(srcLrc)) && (await isInsideLibraryAsync(srcLrc)) && !(await pathExists(safeDstLrc))) {
        await fsp.copyFile(srcLrc, safeDstLrc)
      }
      return { ok: true, file: safeDst }
    }
    if ((await pathExists(safeDst)) && (await isInsideLibraryAsync(safeDst))) await fsp.unlink(safeDst)
    if (safeDstLrc && (await pathExists(safeDstLrc)) && (await isInsideLibraryAsync(safeDstLrc))) await fsp.unlink(safeDstLrc)
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: String(e.message || e) }
  }
}

async function handleCoverFix(tracks) {
  const list = Array.isArray(tracks) ? tracks.slice(0, 60) : []
  let done = 0, skipped = 0
  const errors = []
  for (const t of list) {
    // 越界曲目、非音频文件或派生 .jpg 为符号链接时不写盘，记入 errors（不中断其余曲目）
    let side = ''
    let trackPath = ''
    try {
      trackPath = await assertAudioFileAsync(t && t.path)
      side = await assertSafeWriteTargetAsync(trackPath.replace(/\.[^.]+$/, '') + '.jpg')
    } catch {
      errors.push({ name: (t && (t.title || t.path)) || '未知项', reason: 'PATH_OUTSIDE_LIBRARY：路径不在曲库授权目录内或不是音频文件' })
      continue
    }
    if (await pathExists(side)) { skipped++; continue }
    try {
      const buf = await netapi.coverBuffer({ name: t.title, artist: t.artist, cover: t.cover })
      if (buf && buf.length) {
        await fsp.writeFile(side, buf)
        await invalidateCover(t.path)
        await invalidateCover(trackPath)
        done++
      } else {
        errors.push({ name: t.title || t.path, reason: '未在网易云搜到匹配的高清封面' })
      }
    } catch (e) {
      errors.push({ name: t.title || t.path, reason: String(e.message || e) })
    }
  }
  return { done, skipped, total: list.length, errors }
}

// 删除文件：扩展名白名单 + 只能删库内常规音频文件 + 回收站失败不回退直接删除
async function handleDelete(filePath) {
  try {
    const checked = await assertAudioFileAsync(filePath)
    const base = checked.replace(/\.[^.]+$/, '')
    const targets = [checked, base + '.lrc', base + '.jpg']
    let removed = 0
    let trashFailed = false
    for (const f of targets) {
      if (!(await pathExists(f))) continue
      if (!(await isInsideLibraryAsync(f))) continue // 派生文件是库外符号链接时不删
      try { await shell.trashItem(f); removed++ }
      catch { trashFailed = true /* 回收站失败不再回退直接删除，返回失败让用户知晓 */ }
    }
    await invalidateCover(filePath)
    await invalidateCover(checked)
    invalidateLoudness(filePath)
    invalidateLoudness(checked)
    if (trashFailed) return { ok: false, reason: 'TRASH_FAILED：移入回收站失败，文件未删除', removed }
    await removeScanCacheEntry(checked)
    if (filePath && filePath !== checked) await removeScanCacheEntry(filePath)
    return { ok: true, removed, path: checked }
  } catch (e) {
    return { ok: false, reason: String(e.message || e) }
  }
}

module.exports = {
  // 配置与根目录
  loadUserConfig,
  saveUserConfig,
  getRoot,
  // 路径校验（供 net.js 复用同一套 userDataDir 语义）
  assertInsideLibrary,
  assertInsideLibraryAsync,
  assertSafeWriteTarget,
  assertSafeWriteTargetAsync,
  // 封面、响度与扫描缓存增量维护
  MAX_COVER_CACHE,
  invalidateCover,
  clearCoverCache,
  pruneCoverDiskCache,
  invalidateLoudness,
  flushLoudnessCacheSync,
  flushScanCache,
  flushScanCacheSync,
  parseTrackFile,
  parseAndUpsertTrack,
  removeScanCacheEntry,
  markScanCacheHasLrc,
  // IPC 业务实现
  handleScan,
  handleScanCancel,
  handleLyricsGet,
  handleCoverGet,
  handleCoverReadRaw,
  handleCoverSaveThumb,
  handlePickFolder,
  handleAudioGain,
  handleReadAudioBytes,
  handleSaveLoudness,
  handleClearLoudnessCache,
  handleFav,
  handleCoverFix,
  handleDelete,
}
