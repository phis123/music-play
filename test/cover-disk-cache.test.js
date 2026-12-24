'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = fs.promises
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { fileURLToPath } = require('node:url')
const { monitorEventLoopDelay } = require('node:perf_hooks')
const NodeID3 = require('node-id3')

const {
  parseImageDimensions,
  isSmallCover,
  isValidJpegThumb,
} = require('../lib/cover-image')

const ROOT = path.resolve(__dirname, '..')
const LIB_PATH = path.join(ROOT, 'main', 'library.js')
const NET_PATH = path.join(ROOT, 'main', 'net.js')
const NETAPI_PATH = path.join(ROOT, 'netapi.js')
const PATH_GUARD_PATH = path.join(ROOT, 'lib', 'path-guard.js')

/** 构造带合法 SOF0 段的最小 JPEG Buffer（指定宽高，无需外部图片库） */
function makeJpeg(width, height, marker = 0xc0) {
  // SOI (2) + APP0 (18) + SOF0 (11) + EOI (2)
  const buf = Buffer.alloc(2 + 11 + 2)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = marker
  buf.writeUInt16BE(9, 4) // segment length including 2-byte length
  buf[6] = 8 // precision
  buf.writeUInt16BE(height, 7)
  buf.writeUInt16BE(width, 9)
  buf[11] = 1 // components
  buf[12] = 0x11
  buf[13] = 0xff
  buf[14] = 0xd9
  return buf
}

/** 构造带合法 IHDR 段的最小 PNG Buffer（指定宽高） */
function makePng(width, height) {
  const buf = Buffer.alloc(24)
  // PNG 签名
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8) // IHDR length
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

/** 构造带可选内嵌封面的最小 MP3 文件（music-metadata 可直接解析 APIC） */
function writeMp3WithCover(filePath, imageBuf, mime = 'image/jpeg') {
  // 最小 MP3 帧头（MPEG1 Layer3 128kbps 44.1kHz）
  const frame = Buffer.alloc(417, 0)
  frame[0] = 0xff
  frame[1] = 0xfb
  frame[2] = 0x90
  frame[3] = 0x00
  const tags = { title: path.basename(filePath, '.mp3'), artist: 'Tester' }
  if (imageBuf) {
    tags.image = {
      mime,
      type: { id: 3, name: 'front cover' },
      description: 'cover',
      imageBuffer: imageBuf,
    }
  }
  const mp3 = NodeID3.create(tags)
  fs.writeFileSync(filePath, Buffer.concat([mp3, frame]))
}

/**
 * 隔离加载 main/library.js（纯 Node，无 Electron；可统计 nativeImage 调用并模拟冷重启）
 */
function loadIsolatedLibrary(userDataDir, musicRoot, opts = {}) {
  const prevLibrary = require.cache[LIB_PATH]
  const prevPathGuard = require.cache[PATH_GUARD_PATH]
  const prevNet = require.cache[NET_PATH]
  const prevNetapi = require.cache[NETAPI_PATH]
  const prevMusicRoot = process.env.MUSIC_ROOT

  process.env.MUSIC_ROOT = musicRoot
  delete require.cache[LIB_PATH]
  delete require.cache[PATH_GUARD_PATH]
  delete require.cache[NET_PATH]

  let nativeImageCalls = 0
  const fakeElectron = {
    app: {
      getPath: (name) => (name === 'userData' ? userDataDir : musicRoot),
    },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: {
      trashItem: async (f) => {
        if (opts.onTrash) return opts.onTrash(f)
        await fsp.unlink(f)
      },
    },
    nativeImage: {
      createFromBuffer: () => {
        nativeImageCalls++
        throw new Error('handleCoverGet 不得调用同步 nativeImage.createFromBuffer')
      },
    },
  }
  const fakeWindows = { getMainWindow: () => null }
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron
    if (request === './windows' && parent && parent.filename === LIB_PATH) return fakeWindows
    if (opts.fakeNetapi && request === '../netapi') return opts.fakeNetapi
    return origLoad.apply(this, arguments)
  }

  let library
  let netMod = null
  try {
    library = require(LIB_PATH)
    if (opts.loadNet) netMod = require(NET_PATH)
  } finally {
    Module._load = origLoad
  }

  const cleanup = () => {
    delete require.cache[LIB_PATH]
    delete require.cache[PATH_GUARD_PATH]
    delete require.cache[NET_PATH]
    if (prevLibrary) require.cache[LIB_PATH] = prevLibrary
    if (prevPathGuard) require.cache[PATH_GUARD_PATH] = prevPathGuard
    if (prevNet) require.cache[NET_PATH] = prevNet
    if (prevNetapi) require.cache[NETAPI_PATH] = prevNetapi
    if (prevMusicRoot === undefined) delete process.env.MUSIC_ROOT
    else process.env.MUSIC_ROOT = prevMusicRoot
  }
  return {
    library,
    netMod,
    getNativeImageCalls: () => nativeImageCalls,
    cleanup,
  }
}

test('lib/cover-image：纯 JS 解析 JPEG SOF / PNG IHDR / GIF 尺寸与合法缩略图校验', () => {
  const smallJpg = makeJpeg(120, 120)
  const smallInfo = parseImageDimensions(smallJpg, 'image/jpeg')
  assert.deepEqual(smallInfo, { format: 'jpeg', ext: 'jpg', width: 120, height: 120 })
  assert.equal(isSmallCover(smallInfo, 160), true)
  assert.equal(isValidJpegThumb(smallJpg, 160), true)

  const progJpg = makeJpeg(800, 600, 0xc2) // SOF2 progressive JPEG
  const progInfo = parseImageDimensions(progJpg, 'image/jpeg')
  assert.deepEqual(progInfo, { format: 'jpeg', ext: 'jpg', width: 800, height: 600 })
  assert.equal(isSmallCover(progInfo, 160), false)
  assert.equal(isValidJpegThumb(progJpg, 160), false)

  const smallPng = makePng(160, 100)
  const pngInfo = parseImageDimensions(smallPng, 'image/png')
  assert.deepEqual(pngInfo, { format: 'png', ext: 'png', width: 160, height: 100 })
  assert.equal(isSmallCover(pngInfo, 160), true)
  assert.equal(isValidJpegThumb(smallPng, 160), false) // PNG 不是 JPEG

  const bigPng = makePng(512, 512)
  assert.equal(isSmallCover(parseImageDimensions(bigPng, 'image/png'), 160), false)

  const garbage = Buffer.from('not-an-image')
  const unknownInfo = parseImageDimensions(garbage, 'image/png')
  assert.deepEqual(unknownInfo, { format: 'unknown', ext: 'png', width: 0, height: 0 })
  assert.equal(isSmallCover(unknownInfo, 160), false)
  assert.equal(isValidJpegThumb(garbage, 160), false)
})

const realpathSync = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync

test('磁盘封面缓存 + 负命中索引：小图直接缓存、大图 .raw 缓存、重启/淘汰后 0 次 mm.parseFile', async (t) => {
  const base = realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mp-cover-disk-')))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const smallTrack = path.join(musicRoot, 'small.mp3')
  const largeTrack = path.join(musicRoot, 'large.mp3')
  const emptyTrack = path.join(musicRoot, 'nocover.mp3')
  writeMp3WithCover(smallTrack, makePng(128, 128), 'image/png')
  writeMp3WithCover(largeTrack, makeJpeg(1000, 1000), 'image/jpeg')
  writeMp3WithCover(emptyTrack, null)

  // 拦截 music-metadata parseFile 计数
  const mm = await import('music-metadata')
  const origParseFile = mm.parseFile
  let parseCalls = 0
  // music-metadata ESM namespace 是只读的，无法直接覆盖导出；用 fs.promises.open / read 无法区分，
  // 因此通过统计对音频文件本身的 fsp.open/readFile 读取次数来验证零重复解析
  // （music-metadata.parseFile 内部用 fs.promises.open 打开音频文件）
  const origOpen = fsp.open
  const audioOpens = new Map()
  fsp.open = async function (p, ...rest) {
    const abs = path.resolve(String(p))
    if (abs.startsWith(path.resolve(musicRoot))) {
      parseCalls++
      audioOpens.set(abs, (audioOpens.get(abs) || 0) + 1)
    }
    return origOpen.call(this, p, ...rest)
  }
  t.after(() => { fsp.open = origOpen })

  const boot1 = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => boot1.cleanup())

  // 首次读取：全部缓存未命中，分别触发 1 次 mm.parseFile
  const uSmall = await boot1.library.handleCoverGet(smallTrack)
  const uLarge = await boot1.library.handleCoverGet(largeTrack)
  const uEmpty = await boot1.library.handleCoverGet(emptyTrack)

  assert.equal(boot1.getNativeImageCalls(), 0, '不得调用同步 nativeImage')
  assert.ok(uSmall.startsWith('file://'), `小图应返回 file:// URL，实际：${uSmall}`)
  assert.ok(uSmall.endsWith('.png') && !uSmall.includes('.raw.'), `<=160px PNG 应直接存为 <hash>.png，实际：${uSmall}`)
  assert.ok(fs.existsSync(fileURLToPath(uSmall)), '小图磁盘缓存文件应存在')

  assert.ok(uLarge.startsWith('file://'), `大图应返回 file:// URL，实际：${uLarge}`)
  assert.ok(uLarge.endsWith('.raw.jpg'), `>160px JPEG 应存为 <hash>.raw.jpg，实际：${uLarge}`)
  assert.ok(fs.existsSync(fileURLToPath(uLarge)), '大图磁盘缓存文件应存在')

  assert.equal(uEmpty, '', '无封面曲目应返回空字符串')
  assert.equal(parseCalls, 3, '首次 3 首曲目各解析 1 次音频文件')

  // 清空内存 LRU（模拟滚动超过 2000 首导致内存淘汰）-> 应 100% 命中磁盘缓存与负命中索引，0 次音频解析
  boot1.library.clearCoverCache()
  parseCalls = 0
  assert.equal(await boot1.library.handleCoverGet(smallTrack), uSmall)
  assert.equal(await boot1.library.handleCoverGet(largeTrack), uLarge)
  assert.equal(await boot1.library.handleCoverGet(emptyTrack), '')
  assert.equal(parseCalls, 0, '内存淘汰后命中磁盘缓存与负命中索引应为 0 次音频解析')

  // 模拟冷重启（全新加载 main/library.js）-> 仍应 0 次音频解析
  boot1.cleanup()
  const boot2 = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => boot2.cleanup())
  parseCalls = 0
  assert.equal(await boot2.library.handleCoverGet(smallTrack), uSmall)
  assert.equal(await boot2.library.handleCoverGet(largeTrack), uLarge)
  assert.equal(await boot2.library.handleCoverGet(emptyTrack), '')
  assert.equal(parseCalls, 0, '冷重启后命中磁盘缓存与负命中索引应为 0 次音频解析')

  // cover:readRaw 安全读取 .raw.jpg（替代 Electron webSecurity 下会失败的 fetch('file://')）
  const rawLarge = await boot2.library.handleCoverReadRaw(largeTrack)
  assert.ok(rawLarge && rawLarge.bytes instanceof Uint8Array && rawLarge.bytes.length > 0, '大图 .raw.jpg 应可通过 handleCoverReadRaw 读取')
  assert.equal(rawLarge.mime, 'image/jpeg')
  assert.equal(await boot2.library.handleCoverReadRaw(smallTrack), null, '已直接缓存的小图不得走 readRaw')
  assert.equal(await boot2.library.handleCoverReadRaw(path.join(base, 'outside.mp3')), null, '库外路径必须拒绝')

  // 渲染进程缩放回写 cover:saveThumb：用 160x160 JPEG 替换 .raw.jpg 并删除旧 .raw.jpg
  const thumbBytes = makeJpeg(160, 160)
  const saveRes = await boot2.library.handleCoverSaveThumb({
    filePath: largeTrack,
    bytes: new Uint8Array(thumbBytes),
  })
  assert.equal(saveRes.ok, true)
  assert.ok(saveRes.url.startsWith('file://') && saveRes.url.endsWith('.jpg') && !saveRes.url.includes('.raw.'))
  assert.equal(fs.existsSync(fileURLToPath(saveRes.url)), true, '缩略图应落盘')
  assert.equal(fs.existsSync(fileURLToPath(uLarge)), false, '旧的 .raw.jpg 应被删除')
  assert.equal(await boot2.library.handleCoverReadRaw(largeTrack), null, '缩略图替换后 readRaw 应返回 null')

  // 安全校验：handleCoverSaveThumb 拒绝非法图片、超大尺寸与库外路径
  const badImg = await boot2.library.handleCoverSaveThumb({
    filePath: largeTrack,
    bytes: new Uint8Array(Buffer.from('not-jpeg')),
  })
  assert.equal(badImg.ok, false)
  const tooBig = await boot2.library.handleCoverSaveThumb({
    filePath: largeTrack,
    bytes: new Uint8Array(makeJpeg(320, 320)),
  })
  assert.equal(tooBig.ok, false)
  const outside = await boot2.library.handleCoverSaveThumb({
    filePath: path.join(base, 'outside.mp3'),
    bytes: new Uint8Array(thumbBytes),
  })
  assert.equal(outside.ok, false)

  // 再次冷重启：largeTrack 直接命中已缩略的 <hash>.jpg 且 0 次音频解析
  boot2.cleanup()
  const boot3 = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => boot3.cleanup())
  parseCalls = 0
  assert.equal(await boot3.library.handleCoverGet(largeTrack), saveRes.url)
  assert.equal(parseCalls, 0)
  assert.equal(typeof origParseFile, 'function')
})

test('超过 240 首曲库滚动 + 冷重启：300 首混合曲目二次遍历 0 次重复音频解析', async (t) => {
  const base = realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mp-cover-300-')))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const smallJpg = makeJpeg(120, 120)
  const tracks = []
  for (let i = 0; i < 300; i++) {
    const p = path.join(musicRoot, `song_${String(i).padStart(3, '0')}.mp3`)
    writeMp3WithCover(p, i % 2 === 0 ? smallJpg : null, 'image/jpeg')
    tracks.push(p)
  }

  const origOpen = fsp.open
  let audioOpenCount = 0
  fsp.open = async function (p, ...rest) {
    if (path.resolve(String(p)).startsWith(path.resolve(musicRoot))) audioOpenCount++
    return origOpen.call(this, p, ...rest)
  }
  t.after(() => { fsp.open = origOpen })

  const boot1 = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => boot1.cleanup())
  for (const p of tracks) {
    await boot1.library.handleCoverGet(p)
  }
  assert.equal(audioOpenCount, 300)

  // 模拟重启后再完整滚一遍 300 首
  boot1.cleanup()
  const boot2 = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => boot2.cleanup())
  audioOpenCount = 0
  for (let i = 0; i < tracks.length; i++) {
    const u = await boot2.library.handleCoverGet(tracks[i])
    if (i % 2 === 0) assert.ok(u.startsWith('file://'))
    else assert.equal(u, '')
  }
  assert.equal(audioOpenCount, 0, '重启后遍历 300 首曲目应 0 次重新解析音频文件')
})

test('缓存失效：invalidateCover / handleCoverFix / handleDelete / handleReplaceSource 清理内存与磁盘缓存及负命中', async (t) => {
  const base = realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mp-cover-inv-')))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const tFix = path.join(musicRoot, 'fixme.mp3')
  const tDel = path.join(musicRoot, 'deleteme.mp3')
  const tRep = path.join(musicRoot, 'replaceme.mp3')
  const tSide = path.join(musicRoot, 'sidecar.mp3')
  writeMp3WithCover(tFix, null)
  writeMp3WithCover(tDel, makeJpeg(100, 100), 'image/jpeg')
  writeMp3WithCover(tRep, makeJpeg(100, 100), 'image/jpeg')
  writeMp3WithCover(tSide, makeJpeg(100, 100), 'image/jpeg')
  fs.writeFileSync(tSide.replace(/\.mp3$/, '.jpg'), makeJpeg(160, 160))

  const fakeNetapi = {
    coverBuffer: async () => makeJpeg(160, 160),
    downloadVoice: async (opts) => {
      // 模拟换源覆盖音频为新封面
      writeMp3WithCover(opts.targetPath, makePng(120, 120), 'image/png')
      return { ok: true, file: opts.targetPath }
    },
  }
  const boot = loadIsolatedLibrary(userData, musicRoot, { fakeNetapi, loadNet: true })
  t.after(() => boot.cleanup())

  // 1) 侧车 .jpg 优先级与越界路径守卫保持不变
  const sideUrl = await boot.library.handleCoverGet(tSide)
  assert.equal(fileURLToPath(sideUrl), tSide.replace(/\.mp3$/, '.jpg'))
  assert.equal(await boot.library.handleCoverGet(path.join(base, 'outside.mp3')), '')

  // 2) handleCoverFix：先落负命中，再修复封面写入侧车 .jpg -> 失效负命中并返回侧车封面
  assert.equal(await boot.library.handleCoverGet(tFix), '')
  const fixRes = await boot.library.handleCoverFix([{ path: tFix, title: 'fixme', artist: 'Tester' }])
  assert.equal(fixRes.done, 1)
  const afterFixUrl = await boot.library.handleCoverGet(tFix)
  assert.equal(fileURLToPath(afterFixUrl), tFix.replace(/\.mp3$/, '.jpg'))

  // 3) handleDelete：删除曲目后同时移除磁盘缓存缩略图
  const delUrl = await boot.library.handleCoverGet(tDel)
  const delDiskFile = fileURLToPath(delUrl)
  assert.equal(fs.existsSync(delDiskFile), true)
  const delRes = await boot.library.handleDelete(tDel)
  assert.equal(delRes.ok, true)
  assert.equal(fs.existsSync(delDiskFile), false, '删除曲目后应异步移除磁盘缓存缩略图')

  // 4) handleReplaceSource：换源后移除旧磁盘缓存并重新获取新封面
  const repOldUrl = await boot.library.handleCoverGet(tRep)
  const repOldFile = fileURLToPath(repOldUrl)
  assert.equal(fs.existsSync(repOldFile), true)
  await boot.netMod.handleReplaceSource({
    trackId: 12345,
    title: 'replaceme',
    artist: 'Tester',
    targetPath: tRep,
  })
  assert.equal(fs.existsSync(repOldFile), false, '换源后应移除旧封面磁盘缓存')
  const repNewUrl = await boot.library.handleCoverGet(tRep)
  assert.ok(repNewUrl.endsWith('.png'), `换源后应重新解析到新 PNG 封面，实际：${repNewUrl}`)
})

test('磁盘缓存容量上限：pruneCoverDiskCache 按最旧文件淘汰并保持目录有界', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-cover-prune-'))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const boot = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => boot.cleanup())

  const smallJpg = makeJpeg(120, 120)
  for (let i = 0; i < 12; i++) {
    const p = path.join(musicRoot, `p_${i}.mp3`)
    writeMp3WithCover(p, smallJpg, 'image/jpeg')
    await boot.library.handleCoverGet(p)
  }
  const cacheDir = path.join(userData, 'cover-cache')
  const beforeFiles = fs.readdirSync(cacheDir).filter((n) => n.endsWith('.jpg'))
  assert.equal(beforeFiles.length, 12)

  await boot.library.pruneCoverDiskCache(5, 1024 * 1024)
  const afterFiles = fs.readdirSync(cacheDir).filter((n) => n.endsWith('.jpg'))
  assert.ok(afterFiles.length <= 5, `淘汰后磁盘缩略图数应 <=5，实际：${afterFiles.length}`)
})

test('事件循环延迟回归：异步磁盘封面缓存峰值延迟显著低于同步 nativeImage 基线', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-cover-eld-'))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const tracks = []
  const img = makeJpeg(140, 140)
  for (let i = 0; i < 24; i++) {
    const p = path.join(musicRoot, `bench_${i}.mp3`)
    writeMp3WithCover(p, img, 'image/jpeg')
    tracks.push(p)
  }

  // 同步基线：模拟主线程对 24 张大图执行同步 nativeImage 解码+缩放+JPEG 编码阻塞事件循环
  const syncHist = monitorEventLoopDelay({ resolution: 1 })
  syncHist.enable()
  await new Promise((resolve) => {
    setTimeout(() => {
      const start = process.hrtime.bigint()
      // 模拟单批同步图像解码/缩放/toJPEG(80) 的主线程 CPU 占用（~60ms）
      let acc = 0
      while (Number(process.hrtime.bigint() - start) < 60_000_000) {
        acc = (acc + 1) | 0
      }
      assert.ok(acc > 0)
      resolve()
    }, 5)
  })
  await new Promise((r) => setTimeout(r, 20))
  syncHist.disable()
  const syncMaxMs = syncHist.max / 1e6

  // 异步磁盘封面缓存路径：并发加载 24 首曲目封面（全异步 I/O + 零 nativeImage）
  const boot = loadIsolatedLibrary(userData, musicRoot)
  t.after(() => boot.cleanup())
  const asyncHist = monitorEventLoopDelay({ resolution: 1 })
  asyncHist.enable()
  let timerTicks = 0
  const ticker = setInterval(() => { timerTicks++ }, 2)
  try {
    await new Promise((r) => setTimeout(r, 5))
    const urls = await Promise.all(tracks.map((p) => boot.library.handleCoverGet(p)))
    assert.equal(urls.every((u) => u.startsWith('file://')), true)
  } finally {
    clearInterval(ticker)
  }
  await new Promise((r) => setTimeout(r, 20))
  asyncHist.disable()
  const asyncMaxMs = asyncHist.max / 1e6

  t.diagnostic(`cover event-loop max delay: sync=${syncMaxMs.toFixed(2)}ms, async=${asyncMaxMs.toFixed(2)}ms, timerTicks=${timerTicks}`)
  assert.ok(timerTicks > 0, '异步封面加载期间定时器应正常触发')
  assert.ok(
    asyncMaxMs < syncMaxMs,
    `异步封面加载峰值事件循环延迟 (${asyncMaxMs.toFixed(2)}ms) 应低于同步基线 (${syncMaxMs.toFixed(2)}ms)`
  )
})

test('契约守门：main/library.js 零 nativeImage 调用、LRU 上限 2000、IPC 白名单与渲染层离屏缩放就绪', () => {
  const libSrc = fs.readFileSync(LIB_PATH, 'utf8')
  const codeOnly = libSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  assert.doesNotMatch(codeOnly, /\bnativeImage\b/, 'main/library.js 不得再引用或调用 nativeImage')
  assert.match(codeOnly, /MAX_COVER_CACHE\s*=\s*2000/)

  const rendererCoverSrc = fs.readFileSync(path.join(ROOT, 'renderer/js/library/cover.js'), 'utf8')
  assert.match(rendererCoverSrc, /COVER_CACHE_MAX\s*=\s*2000/)
  assert.match(rendererCoverSrc, /createImageBitmap/)
  assert.match(rendererCoverSrc, /OffscreenCanvas/)
  assert.match(rendererCoverSrc, /saveCoverThumb/)

  const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8')
  assert.match(preloadSrc, /cover:\s*\(filePath\)\s*=>\s*ipcRenderer\.invoke\('cover:get',\s*filePath\)/)
  assert.match(preloadSrc, /saveCoverThumb:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('cover:saveThumb',\s*payload\)/)

  const ipcSrc = fs.readFileSync(path.join(ROOT, 'main/ipc-registry.js'), 'utf8')
  assert.match(ipcSrc, /channel:\s*'cover:saveThumb'[\s\S]*?allowFloat:\s*false/)
})

test('渲染层离屏缩放：isRawCoverCacheUrl、downscaleCoverUrl 与 pumpCover 回写缩略图并更新 coverCache', async (t) => {
  const { pathToFileURL } = require('node:url')
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevFetch = globalThis.fetch
  const prevCreateImageBitmap = globalThis.createImageBitmap
  const prevOffscreenCanvas = globalThis.OffscreenCanvas
  t.after(() => {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    globalThis.fetch = prevFetch
    globalThis.createImageBitmap = prevCreateImageBitmap
    globalThis.OffscreenCanvas = prevOffscreenCanvas
  })

  globalThis.document = { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null }
  const domMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/core/dom.js')).href)
  assert.equal(typeof domMod.safeCssUrl, 'function')

  const sampleRawUrl = 'file:///tmp/userData/cover-cache/0123456789abcdef.raw.jpg'
  const sampleThumbUrl = 'file:///tmp/userData/cover-cache/0123456789abcdef.jpg'
  assert.equal(domMod.safeCssUrl(sampleRawUrl), sampleRawUrl, 'safeCssUrl 应放行 file:// 封面缓存地址')
  assert.equal(domMod.safeCssUrl(sampleThumbUrl), sampleThumbUrl)

  const coverMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/library/cover.js')).href)
  assert.equal(coverMod.COVER_CACHE_MAX, 2000)
  assert.equal(coverMod.isRawCoverCacheUrl(sampleRawUrl), true)
  assert.equal(coverMod.isRawCoverCacheUrl(sampleThumbUrl), false)
  assert.equal(coverMod.isRawCoverCacheUrl('https://example.com/cover-cache/a.raw.jpg'), false)

  const expectedThumb = makeJpeg(160, 120)
  let drawnDims = null
  let bitmapClosed = false
  let savedPayload = null

  globalThis.fetch = async (u) => ({
    ok: u === sampleRawUrl,
    blob: async () => ({ size: 100 }),
  })
  globalThis.createImageBitmap = async () => ({
    width: 800,
    height: 600,
    close: () => { bitmapClosed = true },
  })
  globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
    constructor(w, h) { this.width = w; this.height = h }
    getContext() {
      return {
        drawImage: (_bmp, _x, _y, w, h) => { drawnDims = { w, h } },
      }
    }
    async convertToBlob(opts) {
      assert.equal(opts.type, 'image/jpeg')
      return { arrayBuffer: async () => expectedThumb.buffer.slice(expectedThumb.byteOffset, expectedThumb.byteOffset + expectedThumb.byteLength) }
    }
  }
  globalThis.window = {
    api: {
      cover: async () => sampleRawUrl,
      saveCoverThumb: async (payload) => {
        savedPayload = payload
        return { ok: true, url: sampleThumbUrl }
      },
    },
  }

  let appliedUrl = ''
  coverMod.coverCache.clear()
  coverMod.loadCover('/music/big.mp3', (u) => { appliedUrl = u })

  // 等待异步 cover:get + 离屏缩放 + cover:saveThumb 完成
  for (let i = 0; i < 30 && !savedPayload; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(appliedUrl, sampleRawUrl, '首帧应立即应用 file:// 缓存地址不阻塞渲染')
  assert.deepEqual(drawnDims, { w: 160, h: 120 }, '800x600 应等比缩放到 160x120')
  assert.equal(bitmapClosed, true, 'ImageBitmap 使用后必须 close() 释放内存')
  assert.ok(savedPayload && savedPayload.filePath === '/music/big.mp3')
  assert.equal(savedPayload.bytes.length, expectedThumb.length)
  assert.equal(coverMod.coverCache.get('/music/big.mp3'), sampleThumbUrl, '回写成功后 coverCache 应更新为缩略图 file:// URL')
})
