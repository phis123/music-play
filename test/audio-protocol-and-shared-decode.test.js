'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { Readable } = require('node:stream')

const {
  APP_CODE_DIR,
  authorizeDir,
  resetAuthorizedDirs,
} = require('../lib/path-guard')
const lufsLib = require('../lib/lufs')
const {
  AUDIO_PROTOCOL_SCHEME,
  MAX_AUDIO_DECODE_BYTES,
  parseAudioProtocolUrl,
  registerPrivilegedAudioScheme,
  createAudioProtocolHandler,
  registerAudioProtocolHandler,
} = require('../main/audio-protocol')

const ROOT = path.resolve(__dirname, '..')
const AUDIO_JS = path.join(ROOT, 'renderer/js/player/audio.js')
const LYRICS_JS = path.join(ROOT, 'renderer/js/player/lyrics.js')
const INDEX_HTML = path.join(ROOT, 'renderer/index.html')
const PROTOCOL_JS = path.join(ROOT, 'main/audio-protocol.js')
const MAIN_JS = path.join(ROOT, 'main.js')

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-play-proto-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function stripEsmModuleSyntax(src) {
  return src
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '')
    .replace(/\bexport\s+async\s+function\s+/g, 'async function ')
    .replace(/\bexport\s+function\s+/g, 'function ')
    .replace(/\bexport\s+(let|const|var)\s+/g, '$1 ')
}

function loadAudioAndLyricsHarness(overrides = {}) {
  const audioRaw = stripEsmModuleSyntax(fs.readFileSync(AUDIO_JS, 'utf8'))
  const lyricsRaw = stripEsmModuleSyntax(fs.readFileSync(LYRICS_JS, 'utf8'))
  // 只截取 measureLeadSilence 及前置常量，避免拉入 DOM 渲染依赖
  const mStart = lyricsRaw.indexOf('const LEAD_SILENCE_MAX_BYTES')
  const mEnd = lyricsRaw.indexOf('function lineTime(')
  assert.ok(mStart >= 0 && mEnd > mStart, '应能定位 lyrics.js 中的 measureLeadSilence 片段')
  const lyricsSlice = lyricsRaw.slice(mStart, mEnd)

  const state = {
    cur: 0,
    tracks: [],
    queuePaths: [],
    qPos: -1,
    normEnabled: true,
    normPreset: 'standard',
    ...(overrides.state || {}),
  }

  let oacConstructCount = 0
  let acConstructCount = 0
  let decodeCloseCount = 0
  const decodeCalls = []
  const decodeFn = overrides.decodeAudioData || (async (ab) => {
    decodeCalls.push(ab)
    const sr = 44100
    const len = sr * 2
    const ch0 = new Float32Array(len)
    const ch1 = new Float32Array(len)
    // 前 500ms 静音，之后 1kHz 正弦波
    const silenceSamples = Math.floor(sr * 0.5)
    for (let i = silenceSamples; i < len; i++) {
      const s = 0.25 * Math.sin((2 * Math.PI * 1000 * i) / sr)
      ch0[i] = s
      ch1[i] = s
    }
    return {
      sampleRate: sr,
      numberOfChannels: 2,
      length: len,
      getChannelData: (c) => (c === 0 ? ch0 : ch1),
    }
  })

  class FakeOfflineAudioContext {
    constructor() {
      oacConstructCount++
    }
    decodeAudioData(ab) {
      return decodeFn(ab)
    }
    close() {
      decodeCloseCount++
      return Promise.resolve()
    }
  }

  class FakeAudioContext {
    constructor() {
      acConstructCount++
      this.state = 'running'
      this.currentTime = 0
      this.destination = {}
    }
    createMediaElementSource() { return { connect() {} } }
    createGain() { return { gain: { value: 1, setTargetAtTime() {} }, connect() {} } }
    createDynamicsCompressor() {
      return {
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 1 },
        attack: { value: 0 },
        release: { value: 0 },
        connect() {},
      }
    }
    decodeAudioData(ab) { return decodeFn(ab) }
    close() {
      decodeCloseCount++
      return Promise.resolve()
    }
  }

  const savedLoudness = []
  let readAudioBytesCalls = 0
  const api = {
    readAudioBytes: async () => {
      readAudioBytesCalls++
      throw new Error('IPC audio:readBytes must not be called on loudness path')
    },
    saveLoudness: async (payload) => {
      savedLoudness.push(payload)
      return { ok: true }
    },
    ...(overrides.api || {}),
  }

  const tasks = []
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    Uint8Array,
    Float32Array,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    Math,
    Number,
    String,
    Array,
    encodeURIComponent,
    fetch: overrides.fetch,
    state,
    audio: { paused: false },
    $: () => null,
    document: { getElementById: () => null },
    cleanTitle: (s) => String(s || ''),
    toAudioProtocolUrl: (p) => `${AUDIO_PROTOCOL_SCHEME}://local?path=${encodeURIComponent(String(p || ''))}`,
    getTrackByPath: (p) => state.tracks.find((x) => x && x.path === p) || null,
    getUserTrackGain: () => 0,
    startTask: (...a) => tasks.push(['start', ...a]),
    stepTask: (...a) => tasks.push(['step', ...a]),
    finishTask: (...a) => tasks.push(['finish', ...a]),
    toast: () => {},
    window: {
      OfflineAudioContext: FakeOfflineAudioContext,
      AudioContext: FakeAudioContext,
      MusicPlayLufs: lufsLib,
      api,
    },
  }

  vm.createContext(ctx)
  vm.runInContext(audioRaw + '\n' + lyricsSlice, ctx, { filename: 'audio-and-lyrics.js' })

  return {
    ctx,
    state,
    savedLoudness,
    decodeCalls,
    tasks,
    getReadAudioBytesCalls: () => readAudioBytesCalls,
    getOacConstructCount: () => oacConstructCount,
    getAcConstructCount: () => acConstructCount,
    getDecodeCloseCount: () => decodeCloseCount,
  }
}

test('music-audio:// 协议：特权注册、URL 解析与授权音频流式传输', async (t) => {
  const registeredSchemes = []
  let mountedScheme = null
  let mountedHandler = null
  const mockProtocol = {
    registerSchemesAsPrivileged: (list) => registeredSchemes.push(...list),
    handle: (scheme, fn) => { mountedScheme = scheme; mountedHandler = fn },
  }

  registerPrivilegedAudioScheme(mockProtocol)
  assert.equal(registeredSchemes.length, 1)
  assert.equal(registeredSchemes[0].scheme, 'music-audio')
  assert.equal(registeredSchemes[0].privileges.secure, true)
  assert.equal(registeredSchemes[0].privileges.supportFetchAPI, true)
  assert.equal(registeredSchemes[0].privileges.stream, true)

  const winSample = 'C:\\Music\\Album #1\\Song [Live] 100%.mp3'
  const encodedUrl = `music-audio://local?path=${encodeURIComponent(winSample)}`
  assert.equal(parseAudioProtocolUrl(encodedUrl), winSample)
  assert.equal(parseAudioProtocolUrl('http://local?path=/a.mp3'), null)
  assert.equal(parseAudioProtocolUrl('music-audio://evil?path=/a.mp3'), null)
  assert.equal(parseAudioProtocolUrl('music-audio://local'), null)

  const libDir = tmpDir(t)
  resetAuthorizedDirs()
  authorizeDir(libDir)
  const audioFile = path.join(libDir, 'demo.mp3')
  const payload = Buffer.from('ID3-streamed-audio-bytes-0123456789')
  fs.writeFileSync(audioFile, payload)

  let streamCalls = 0
  registerAudioProtocolHandler(mockProtocol, {
    createReadStream: (p) => {
      streamCalls++
      return fs.createReadStream(p)
    },
  })
  assert.equal(mountedScheme, 'music-audio')
  assert.equal(typeof mountedHandler, 'function')

  const res = await mountedHandler({
    method: 'GET',
    url: `music-audio://local?path=${encodeURIComponent(audioFile)}`,
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'audio/mpeg')
  assert.equal(res.headers.get('content-length'), String(payload.length))
  assert.equal(streamCalls, 1)
  const got = Buffer.from(await res.arrayBuffer())
  assert.deepEqual(got, payload)
})

test('music-audio:// 协议安全边界：拒绝库外路径、应用代码目录、非音频文件、目录与超大文件且 0 次读盘', async (t) => {
  const libDir = tmpDir(t)
  const outsideDir = tmpDir(t)
  resetAuthorizedDirs()
  authorizeDir(libDir)

  const outsideAudio = path.join(outsideDir, 'secret.mp3')
  const nonAudio = path.join(libDir, 'notes.txt')
  const dirNamedMp3 = path.join(libDir, 'folder.mp3')
  const validSmall = path.join(libDir, 'oversize.flac')
  fs.writeFileSync(outsideAudio, 'outside-secret')
  fs.writeFileSync(nonAudio, 'plain text')
  fs.mkdirSync(dirNamedMp3)
  fs.writeFileSync(validSmall, 'fake-flac-data')

  let streamCalls = 0
  const handler = createAudioProtocolHandler({
    maxBytes: 1024,
    createReadStream: (p) => {
      streamCalls++
      return fs.createReadStream(p)
    },
  })

  // 1. 非法方法 / 缺失 path
  assert.equal((await handler({ method: 'POST', url: `music-audio://local?path=${encodeURIComponent(validSmall)}` })).status, 405)
  assert.equal((await handler({ method: 'GET', url: 'music-audio://local' })).status, 400)

  // 2. 库外音频文件 -> 403
  assert.equal((await handler({ method: 'GET', url: `music-audio://local?path=${encodeURIComponent(outsideAudio)}` })).status, 403)

  // 3. 应用代码目录 -> 403
  assert.equal((await handler({ method: 'GET', url: `music-audio://local?path=${encodeURIComponent(path.join(APP_CODE_DIR, 'main.js'))}` })).status, 403)

  // 4. 非音频扩展名与目录 -> 403
  assert.equal((await handler({ method: 'GET', url: `music-audio://local?path=${encodeURIComponent(nonAudio)}` })).status, 403)
  assert.equal((await handler({ method: 'GET', url: `music-audio://local?path=${encodeURIComponent(dirNamedMp3)}` })).status, 403)

  // 5. 超过 MAX_AUDIO_DECODE_BYTES -> 413（使用模拟 stat 返回超大 size，不写大文件）
  const oversizeHandler = createAudioProtocolHandler({
    maxBytes: MAX_AUDIO_DECODE_BYTES,
    stat: async () => ({ isFile: () => true, size: MAX_AUDIO_DECODE_BYTES + 1 }),
    createReadStream: () => {
      streamCalls++
      throw new Error('oversize file must never be opened')
    },
  })
  assert.equal(
    (await oversizeHandler({ method: 'GET', url: `music-audio://local?path=${encodeURIComponent(validSmall)}` })).status,
    413
  )

  assert.equal(streamCalls, 0, '任何被拒绝的协议请求都不得调用 createReadStream 读取文件内容')
})

test('music-audio:// 协议：AbortSignal 触发时销毁底层可读流', async (t) => {
  const libDir = tmpDir(t)
  resetAuthorizedDirs()
  authorizeDir(libDir)
  const audioFile = path.join(libDir, 'abortable.mp3')
  fs.writeFileSync(audioFile, Buffer.alloc(64, 0xaa))

  let destroyed = false
  const fakeStream = new Readable({
    read() {},
    destroy(err, cb) {
      destroyed = true
      cb(err)
    },
  })
  const handler = createAudioProtocolHandler({
    createReadStream: () => fakeStream,
  })
  const ac = new AbortController()
  const res = await handler({
    method: 'GET',
    url: `music-audio://local?path=${encodeURIComponent(audioFile)}`,
    signal: ac.signal,
  })
  assert.equal(res.status, 200)
  ac.abort()
  assert.equal(destroyed, true, 'AbortSignal 取消时应销毁底层 fs.ReadStream')
})

test('共享解码：未缓存 MP3/AAC 曲目同时测响度与歌词前导静音仅发起 1 次 fetch 与 1 次 decodeAudioData，且 0 次调用 audio:readBytes IPC', async () => {
  const fetchUrls = []
  const decodeGate = deferred()
  let decodeCount = 0

  const trackMp3 = { path: '/music/song.mp3', title: 'Song MP3', loudnessMeasured: false }
  const trackAac = { path: '/music/song.aac', title: 'Song AAC', loudnessMeasured: false }

  const harness = loadAudioAndLyricsHarness({
    state: { tracks: [trackMp3, trackAac], cur: 0 },
    fetch: async (url) => {
      fetchUrls.push(url)
      return {
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(16),
      }
    },
    decodeAudioData: async () => {
      decodeCount++
      await decodeGate.promise
      const sr = 44100
      const len = sr * 2
      const ch0 = new Float32Array(len)
      const ch1 = new Float32Array(len)
      // 前 600ms 静音，之后 1kHz 音频
      const sil = Math.floor(sr * 0.6)
      for (let i = sil; i < len; i++) {
        const v = 0.2 * Math.sin((2 * Math.PI * 1000 * i) / sr)
        ch0[i] = v
        ch1[i] = v
      }
      return {
        sampleRate: sr,
        numberOfChannels: 2,
        length: len,
        getChannelData: (c) => (c === 0 ? ch0 : ch1),
      }
    },
  })

  // 场景 A：响度测算进行中时，歌词模块并发调用 measureLeadSilence
  const loudnessP = harness.ctx.analyzeTrackLoudness(trackMp3)
  const leadP = harness.ctx.measureLeadSilence(trackMp3.path)
  decodeGate.resolve()

  const [loudRes, leadMs] = await Promise.all([loudnessP, leadP])
  assert.ok(loudRes && Number.isFinite(loudRes.lufs), '应算出有效 LUFS')
  assert.equal(trackMp3.loudnessMeasured, true)
  assert.equal(leadMs, 600, '应从共享解码 PCM 准确测得 600ms 前导静音')
  assert.equal(fetchUrls.length, 1, 'MP3 响度与歌词前导静音应合并为 1 次 fetch')
  assert.equal(decodeCount, 1, 'MP3 响度与歌词前导静音应合并为 1 次 decodeAudioData')
  assert.equal(fetchUrls[0], `music-audio://local?path=${encodeURIComponent(trackMp3.path)}`)
  assert.equal(harness.getReadAudioBytesCalls(), 0, '响度路径不得调用 window.api.readAudioBytes IPC')

  // 场景 B：AAC 响度先完成，之后歌词模块再调用 measureLeadSilence（命中共享缓存，零额外 fetch/decode）
  const aacRes = await harness.ctx.analyzeTrackLoudness(trackAac)
  assert.ok(aacRes && Number.isFinite(aacRes.lufs))
  const aacLead = await harness.ctx.measureLeadSilence(trackAac.path)
  assert.equal(aacLead, 600)
  assert.equal(fetchUrls.length, 2, 'AAC 完成后再测前导静音不应触发第二次 fetch')
  assert.equal(decodeCount, 2, 'AAC 完成后再测前导静音不应触发第二次 decodeAudioData')
})

test('独立 measureLeadSilence：走 music-audio:// 协议并复用共享 decodeContext，不新建 AudioContext 且不关闭共享上下文', async () => {
  const fetchUrls = []
  let decodeCount = 0
  const harness = loadAudioAndLyricsHarness({
    fetch: async (url) => {
      fetchUrls.push(url)
      return {
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(8192),
      }
    },
    decodeAudioData: async () => {
      decodeCount++
      const sr = 44100
      const ch0 = new Float32Array(sr)
      for (let i = Math.floor(sr * 0.25); i < sr; i++) ch0[i] = 0.5
      return {
        sampleRate: sr,
        numberOfChannels: 1,
        length: sr,
        getChannelData: () => ch0,
      }
    },
  })

  const lead1 = await harness.ctx.measureLeadSilence('/music/solo1.mp3')
  const lead2 = await harness.ctx.measureLeadSilence('/music/solo2.aac')
  const flacLead = await harness.ctx.measureLeadSilence('/music/lossless.flac')

  assert.equal(lead1, 250)
  assert.equal(lead2, 250)
  assert.equal(flacLead, null, '无损格式应直接跳过前导静音测算')
  assert.equal(fetchUrls.length, 2)
  assert.ok(fetchUrls.every((u) => u.startsWith('music-audio://local?path=')))
  assert.equal(decodeCount, 2)
  assert.equal(harness.getOacConstructCount(), 1, '应复用同一个共享 OfflineAudioContext')
  assert.equal(harness.getAcConstructCount(), 0, '独立 measureLeadSilence 不得每次新建 AudioContext')
  assert.equal(harness.getDecodeCloseCount(), 0, '不得关闭共享 decodeContext')
})

test('快速切歌取消在途 fetch，且批量响度扫描并发上限为 1', async () => {
  const signalsByUrl = new Map()
  let activeBulk = 0
  let maxActiveBulk = 0

  const track1 = { path: '/music/skip1.mp3', title: 'Skip 1', loudnessMeasured: false }
  const track2 = { path: '/music/skip2.mp3', title: 'Skip 2', loudnessMeasured: false }
  const bulkTracks = [
    { path: '/music/bulk1.flac', title: 'Bulk 1', loudnessMeasured: false },
    { path: '/music/bulk2.flac', title: 'Bulk 2', loudnessMeasured: false },
    { path: '/music/bulk3.flac', title: 'Bulk 3', loudnessMeasured: false },
  ]

  const harness = loadAudioAndLyricsHarness({
    state: { tracks: [track1, track2, ...bulkTracks], cur: 0 },
    fetch: (url, opts) => {
      const sig = opts && opts.signal
      signalsByUrl.set(url, sig)
      if (url.includes('skip1')) {
        return new Promise((_res, rej) => {
          sig?.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            rej(err)
          })
        })
      }
      if (url.includes('bulk')) {
        activeBulk++
        if (activeBulk > maxActiveBulk) maxActiveBulk = activeBulk
        return new Promise((resolve) => {
          setTimeout(() => {
            activeBulk--
            resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) })
          }, 10)
        })
      }
      return Promise.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) })
    },
  })

  // 1. 快速切歌：取消 track1 的在途 fetch
  const p1 = harness.ctx.analyzeTrackLoudness(track1)
  harness.ctx.cancelPendingLoudness(track2.path)
  const r1 = await p1
  assert.equal(r1, null)
  assert.equal(track1.loudnessMeasured, false)
  const sig1 = signalsByUrl.get(`music-audio://local?path=${encodeURIComponent(track1.path)}`)
  assert.ok(sig1 && sig1.aborted, '切歌时必须通过 AbortController 中止被替代曲目的 fetch')

  // 2. 批量扫描：最多同时 1 个在途解码
  track1.loudnessMeasured = true
  track2.loudnessMeasured = true
  await harness.ctx.analyzeAllUncachedLoudness()
  assert.equal(maxActiveBulk, 1, `批量响度扫描并发度应为 1，实际达到 ${maxActiveBulk}`)
  assert.equal(bulkTracks.every((t) => t.loudnessMeasured), true)
})

test('静态回归守门：CSP 允许 music-audio:、audio.js 无 bytes.buffer.slice/readAudioBytes、protocol 无同步 fs 或 readFile', () => {
  const html = fs.readFileSync(INDEX_HTML, 'utf8')
  assert.match(html, /connect-src[^;"]*music-audio:/, 'renderer/index.html CSP connect-src 必须允许 music-audio:')

  const audioSrc = fs.readFileSync(AUDIO_JS, 'utf8')
  assert.equal(audioSrc.includes('readAudioBytes'), false, 'renderer/js/player/audio.js 不得再调用 readAudioBytes IPC')
  assert.equal(audioSrc.includes('bytes.buffer.slice'), false, 'renderer/js/player/audio.js 不得再通过 bytes.buffer.slice 克隆缓冲')

  const protoSrc = fs.readFileSync(PROTOCOL_JS, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  assert.equal(/\bfs\.[a-zA-Z0-9_]+Sync\b/.test(protoSrc), false, 'main/audio-protocol.js 不得使用同步 fs.*Sync')
  assert.equal(/\breadFile\b/.test(protoSrc), false, 'main/audio-protocol.js 不得使用 readFile 整文件读入内存')
  assert.ok(protoSrc.includes('createReadStream'), 'main/audio-protocol.js 必须使用 createReadStream 流式读取')

  const mainSrc = fs.readFileSync(MAIN_JS, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
  const schemePos = mainSrc.indexOf('registerPrivilegedAudioScheme')
  const readyPos = mainSrc.indexOf('app.whenReady()')
  const handlerPos = mainSrc.indexOf('registerAudioProtocolHandler')
  assert.ok(schemePos > 0 && readyPos > schemePos, 'registerPrivilegedAudioScheme 必须在 app.whenReady() 之前调用')
  assert.ok(handlerPos > readyPos, 'registerAudioProtocolHandler 必须在 app.whenReady() 回调中挂载')
})
