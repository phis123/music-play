'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = fs.promises
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const LIB_PATH = path.join(ROOT, 'main', 'library.js')
const WINDOWS_PATH = path.join(ROOT, 'main', 'windows.js')
const PATH_GUARD_PATH = path.join(ROOT, 'lib', 'path-guard.js')
const ANDROID_ESTIMATOR_PATH = path.join(ROOT, 'android/app/java/com/phis/musicplay/Mp3LoudnessEstimator.java')

/**
 * 在纯 Node 环境下隔离加载 main/library.js（不依赖 node_modules/electron，模拟全新进程启动）。
 * 返回 { library, cleanup }；调用 cleanup() 可还原 require.cache、Module._load 与环境变量。
 */
function loadIsolatedLibrary(userDataDir, musicRoot) {
  const prevLibrary = require.cache[LIB_PATH]
  const prevPathGuard = require.cache[PATH_GUARD_PATH]
  const prevMusicRoot = process.env.MUSIC_ROOT

  process.env.MUSIC_ROOT = musicRoot
  delete require.cache[LIB_PATH]
  delete require.cache[PATH_GUARD_PATH]

  const fakeElectron = {
    app: {
      getPath: (name) => (name === 'userData' ? userDataDir : musicRoot),
    },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { trashItem: async () => {} },
    nativeImage: null,
  }
  const fakeWindows = { getMainWindow: () => null }
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron
    if (request === './windows' && parent && parent.filename === LIB_PATH) return fakeWindows
    return origLoad.apply(this, arguments)
  }

  let library
  try {
    library = require(LIB_PATH)
  } finally {
    Module._load = origLoad
  }

  const cleanup = () => {
    delete require.cache[LIB_PATH]
    delete require.cache[PATH_GUARD_PATH]
    if (prevLibrary) require.cache[LIB_PATH] = prevLibrary
    if (prevPathGuard) require.cache[PATH_GUARD_PATH] = prevPathGuard
    if (prevMusicRoot === undefined) delete process.env.MUSIC_ROOT
    else process.env.MUSIC_ROOT = prevMusicRoot
  }
  return { library, cleanup }
}

/** 创建一组最小合法音频文件（带内容，确保 assertAudioFile 放行；文件名无横线以保证标题唯一） */
function createDummyTracks(dir, count, ext = '.wav') {
  const paths = []
  const payload = Buffer.from('RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00', 'binary')
  for (let i = 0; i < count; i++) {
    const p = path.join(dir, `track_${String(i).padStart(4, '0')}${ext}`)
    fs.writeFileSync(p, payload)
    paths.push(p)
  }
  return paths
}

test('桌面扫描缓存：1000 首曲库零变更二次扫描 0 次写盘、0 次磁盘重载，变更后准确标脏', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-scan-dirty-'))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })

  const tracks = createDummyTracks(musicRoot, 1000, '.wav')
  const { library, cleanup } = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => {
    cleanup()
    fs.rmSync(base, { recursive: true, force: true })
  })

  const origReadFile = fsp.readFile
  const origWriteFile = fsp.writeFile
  const origRename = fsp.rename

  let scanCacheReads = 0
  let scanCacheWrites = 0
  fsp.readFile = async function (p, ...rest) {
    if (String(p).includes('scan-cache.json')) scanCacheReads++
    return origReadFile.call(this, p, ...rest)
  }
  fsp.writeFile = async function (p, ...rest) {
    if (String(p).includes('scan-cache.json')) scanCacheWrites++
    return origWriteFile.call(this, p, ...rest)
  }
  fsp.rename = async function (src, dst, ...rest) {
    if (String(dst).includes('scan-cache.json')) scanCacheWrites++
    return origRename.call(this, src, dst, ...rest)
  }

  try {
    // 第 1 次扫描：全量未命中，必须写盘 1 次（writeFile + rename）
    const first = await library.handleScan(null, musicRoot)
    assert.equal(first.tracks.length, 1000)
    assert.ok(scanCacheWrites > 0, '首次扫描应写出 scan-cache.json')
    assert.equal(fs.existsSync(path.join(userData, 'scan-cache.json')), true)

    // 第 2 次扫描：零变更 → 0 次磁盘重载、0 次写盘，返回完全一致的元数据
    scanCacheReads = 0
    scanCacheWrites = 0
    const second = await library.handleScan(null, musicRoot)
    assert.equal(scanCacheReads, 0, '热启动后零变更扫描不应从磁盘重载 scan-cache.json')
    assert.equal(scanCacheWrites, 0, '零变更扫描不应重写 scan-cache.json')
    assert.deepEqual(second.tracks, first.tracks)

    // 变更 1：新增侧车 .lrc → hasLrc 变化必须标脏写盘
    scanCacheWrites = 0
    const lrcPath = tracks[0].replace(/\.wav$/, '.lrc')
    fs.writeFileSync(lrcPath, '[00:01.00]hello\n', 'utf8')
    const afterLrc = await library.handleScan(null, musicRoot)
    assert.ok(scanCacheWrites > 0, 'hasLrc 变化应触发 scan-cache.json 写盘')
    assert.equal(afterLrc.tracks.find((x) => x.path === tracks[0]).hasLrc, true)

    // 变更 2：再次零变更扫描 → 仍为 0 次写盘
    scanCacheWrites = 0
    await library.handleScan(null, musicRoot)
    assert.equal(scanCacheWrites, 0, 'hasLrc 更新后的零变更扫描应跳过写盘')

    // 变更 3：删除 1 首曲目 → 移除键必须标脏写盘
    scanCacheWrites = 0
    fs.unlinkSync(tracks[tracks.length - 1])
    const afterDel = await library.handleScan(null, musicRoot)
    assert.equal(afterDel.tracks.length, 999)
    assert.ok(scanCacheWrites > 0, '删除曲目后应触发 scan-cache.json 写盘以清理旧键')
  } finally {
    fsp.readFile = origReadFile
    fsp.writeFile = origWriteFile
    fsp.rename = origRename
  }
})

test('桌面响度日志：500 次连续 handleSaveLoudness 写入量为 O(N) 且模拟重启后 500 条全部准确回读', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-loud-bench-'))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })

  const tracks = createDummyTracks(musicRoot, 500, '.wav')
  const firstBoot = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => {
    firstBoot.cleanup()
    fs.rmSync(base, { recursive: true, force: true })
  })

  const origAppendFile = fsp.appendFile
  const origWriteFile = fsp.writeFile
  let appendCalls = 0
  let appendBytes = 0
  let snapshotWrites = 0
  let snapshotBytes = 0

  fsp.appendFile = async function (p, data, ...rest) {
    if (String(p).includes('loudness-cache.ndjson')) {
      appendCalls++
      appendBytes += Buffer.byteLength(String(data), 'utf8')
    }
    return origAppendFile.call(this, p, data, ...rest)
  }
  fsp.writeFile = async function (p, data, ...rest) {
    if (String(p).includes('loudness-cache.json')) {
      snapshotWrites++
      snapshotBytes += Buffer.byteLength(String(data), 'utf8')
    }
    return origWriteFile.call(this, p, data, ...rest)
  }

  try {
    for (let i = 0; i < 500; i++) {
      const gain = Math.round((-5 + (i % 100) * 0.1) * 10) / 10
      const res = await firstBoot.library.handleSaveLoudness({
        filePath: tracks[i],
        lufs: -14.0 - gain,
        peakDb: -1.2,
        gainDb: gain,
      })
      assert.equal(res.ok, true)
    }

    assert.equal(appendCalls, 500, '每首曲目应追加 1 条 NDJSON 记录')
    assert.equal(snapshotWrites, 1, '达到 500 条阈值时应仅压缩 1 次到 loudness-cache.json')
    const totalBytes = appendBytes + snapshotBytes
    // O(N) 预期约 ~150KB-250KB；若退化为 O(N^2) 每首全量重写则会超过 15MB
    assert.ok(totalBytes < 1_000_000, `500 条写入总量应为 O(N) (<1MB)，实测 ${totalBytes} 字节`)
    assert.equal(fs.existsSync(path.join(userData, 'loudness-cache.json')), true)
    assert.equal(fs.existsSync(path.join(userData, 'loudness-cache.ndjson')), false, '压缩后应清理侧车日志')
  } finally {
    fsp.appendFile = origAppendFile
    fsp.writeFile = origWriteFile
  }

  // 模拟进程重启：重新加载 main/library.js 并验证 500 条增益全部准确回读
  firstBoot.cleanup()
  const secondBoot = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => secondBoot.cleanup())

  for (let i = 0; i < 500; i++) {
    const expectedGain = Math.round((-5 + (i % 100) * 0.1) * 10) / 10
    const actual = await secondBoot.library.handleAudioGain(tracks[i])
    assert.equal(actual, expectedGain, `重启后第 ${i} 首增益应准确回读`)
  }
})

test('桌面响度日志：截断末尾行容错恢复、invalidateLoudness 墓碑持久化、退出同步压缩与彻底清除', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-loud-crash-'))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })

  const tracks = createDummyTracks(musicRoot, 4, '.wav')
  const boot1 = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => {
    boot1.cleanup()
    fs.rmSync(base, { recursive: true, force: true })
  })

  // 写入 3 条记录（未达 500 阈值，仅落在 loudness-cache.ndjson）
  for (let i = 0; i < 3; i++) {
    const r = await boot1.library.handleSaveLoudness({
      filePath: tracks[i],
      lufs: -16 + i,
      peakDb: -1.0,
      gainDb: 2 - i,
    })
    assert.equal(r.ok, true)
  }
  const journalPath = path.join(userData, 'loudness-cache.ndjson')
  const snapshotPath = path.join(userData, 'loudness-cache.json')
  assert.equal(fs.existsSync(journalPath), true, '未达阈值应存在侧车日志')
  assert.equal(fs.existsSync(snapshotPath), false, '未达阈值不应重写主快照')

  // 使第 1 首失效（写入 del 墓碑记录；handleSaveLoudness 按 canonicalize 后的路径落盘，Windows 8.3 短路径需对齐）
  const realpathSync = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync
  boot1.library.invalidateLoudness(realpathSync(tracks[1]))
  // 再写入第 4 首以确保异步 io 队列落盘
  await boot1.library.handleSaveLoudness({
    filePath: tracks[3],
    lufs: -12,
    peakDb: -0.5,
    gainDb: -2,
  })

  // 模拟崩溃：往日志末尾追加半截损坏 JSON 行
  fs.appendFileSync(journalPath, '{"op":"set","k":"broken-half-line","v":{"lufs":', 'utf8')

  // 模拟重启：应无异常加载前面全部有效条目，并丢弃截断行与已删除项
  boot1.cleanup()
  const boot2 = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => boot2.cleanup())

  assert.equal(await boot2.library.handleAudioGain(tracks[0]), 2)
  assert.equal(await boot2.library.handleAudioGain(tracks[1]), null, '已 invalidate 的曲目重启后仍应为空')
  assert.equal(await boot2.library.handleAudioGain(tracks[2]), 0)
  assert.equal(await boot2.library.handleAudioGain(tracks[3]), -2)

  // 退出同步压缩：flushLoudnessCacheSync 应将日志压缩到主快照并移除日志
  boot2.library.flushLoudnessCacheSync()
  assert.equal(fs.existsSync(snapshotPath), true)
  assert.equal(fs.existsSync(journalPath), false)

  // 再追加一条产生新日志，然后调用 handleClearLoudnessCache 应同时删除两个文件
  await boot2.library.handleSaveLoudness({
    filePath: tracks[1],
    lufs: -14,
    peakDb: -1.0,
    gainDb: 0,
  })
  assert.equal(fs.existsSync(snapshotPath), true)
  assert.equal(fs.existsSync(journalPath), true)

  const cleared = await boot2.library.handleClearLoudnessCache()
  assert.equal(cleared.ok, true)
  assert.equal(fs.existsSync(snapshotPath), false, '清除后不应残留 loudness-cache.json')
  assert.equal(fs.existsSync(journalPath), false, '清除后不应残留 loudness-cache.ndjson')
  assert.equal(await boot2.library.handleAudioGain(tracks[0]), null)
})

test('Android Mp3LoudnessEstimator 契约守门：ConcurrentHashMap 无锁读、NDJSON 追加日志、移除每 5 首全量重写', () => {
  const src = fs.readFileSync(ANDROID_ESTIMATOR_PATH, 'utf8')
  assert.match(src, /final class Mp3LoudnessEstimator\b/)
  assert.match(src, /ConcurrentHashMap<String,\s*Result>/)
  assert.match(src, /loudness-cache-v1\.ndjson/)
  assert.doesNotMatch(src, /unsavedAdds\s*>=\s*5/, '不应再每 5 首重写全量 JSON')
  assert.doesNotMatch(src, /private\s+final\s+Object\s+cacheLock\b/, '不应再用全局 cacheLock 阻塞 lookupCached')
  // lookupCached 中不应加锁
  const lookupMatch = src.match(/private\s+Result\s+lookupCached\s*\([\s\S]*?\n    \}/)
  assert.ok(lookupMatch, '应存在 lookupCached 方法')
  assert.doesNotMatch(lookupMatch[0], /synchronized\s*\(/, 'lookupCached 不应持有任何同步锁')
})
