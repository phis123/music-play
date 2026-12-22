'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { performance } = require('node:perf_hooks')

const ROOT = path.resolve(__dirname, '..')
const DESK_IMPORT_JS = path.join(ROOT, 'renderer/js/library/import.js')
const ANDROID_NETA_JS = path.join(ROOT, 'android/app/assets/js/neta.js')
const ANDROID_MATCH_JS = path.join(ROOT, 'android/app/assets/js/library/match.js')
const ANDROID_VOICES_JS = path.join(ROOT, 'android/app/assets/js/library/voices.js')
const ANDROID_IMPORT_JS = path.join(ROOT, 'android/app/assets/js/views/import.js')
const ANDROID_NATIVE_CB_JS = path.join(ROOT, 'android/app/assets/js/native-callbacks.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function loadNetapiWithMockWeapi(t, postWeapiImpl) {
  const weapiPath = require.resolve('../lib/weapi')
  const netapiPath = require.resolve('../netapi')
  const origWeapi = require.cache[weapiPath]
  const origNetapi = require.cache[netapiPath]

  const realWeapi = require('../lib/weapi')
  require.cache[weapiPath] = {
    id: weapiPath,
    filename: weapiPath,
    loaded: true,
    exports: { ...realWeapi, postWeapi: postWeapiImpl },
  }
  delete require.cache[netapiPath]

  t.after(() => {
    if (origWeapi) require.cache[weapiPath] = origWeapi
    else delete require.cache[weapiPath]
    if (origNetapi) require.cache[netapiPath] = origNetapi
    else delete require.cache[netapiPath]
  })

  return require('../netapi')
}

function loadDesktopImportSandbox(overrides = {}) {
  const raw = fs.readFileSync(DESK_IMPORT_JS, 'utf8')
  const stripped = raw
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '')
    .replace(/\bexport\s+(async\s+)?function\s+/g, '$1function ')
    .replace(/\bexport\s+(const|let|var)\s+/g, '$1 ')

  const state = {
    tracks: [],
    task: { active: false, errors: [] },
  }
  const tasks = { started: [], steps: [], errors: [], finished: [] }
  const ctx = {
    window: { api: {} },
    location: { hash: '' },
    document: {
      getElementById: () => null,
      querySelector: () => null,
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    state,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    Array,
    Math,
    Date,
    esc: (s) => String(s || ''),
    fmt: (s) => String(s || ''),
    normKey: (s) => String(s || '').toLowerCase().replace(/\s+/g, ''),
    cleanTitle: (s) => String(s || ''),
    scoreVoiceCand: (_song, v) => ({ bad: false, total: 100, gap: 0, v }),
    startTask: (...args) => {
      state.task = { active: true, errors: [] }
      tasks.started.push(args)
    },
    stepTask: (...args) => { tasks.steps.push(args) },
    recordTaskError: (name, reason) => {
      state.task.errors.push({ name, reason })
      tasks.errors.push({ name, reason })
    },
    finishTask: (...args) => {
      state.task.active = false
      tasks.finished.push(args)
    },
    waitNavYield: async () => {},
    render: () => {},
    toast: () => {},
    askText: async () => '',
    rescan: async () => {},
    ...overrides,
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(stripped, ctx, { filename: 'renderer-import.js' })
  const imp = vm.runInContext('imp', ctx)
  return { ctx, state, imp, tasks }
}

function loadAndroidImportSandbox(overrides = {}) {
  const store = new Map()
  const S = {
    tracks: [],
    covers: new Map(),
    page: { name: 'local' },
    voices: { song: null, list: [], loading: false, err: '', busy: {}, activeKey: '' },
    task: { active: false, errors: [] },
    _libDirty: false,
  }
  const tasks = { started: [], steps: [], errors: [], finished: [] }
  const bgSleepCalls = []
  const bgScheduleCalls = []

  const win = {
    MP: {},
    neta: {},
  }
  const ctx = {
    window: win,
    S,
    A: {
      downloadAsync: () => {},
      saveLyric: () => true,
      lrcExists: () => false,
      loadLyric: () => '',
    },
    document: {
      getElementById: () => null,
      querySelector: () => null,
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    Array,
    Math,
    Date,
    esc: (s) => String(s || ''),
    fmt: (s) => String(s || ''),
    normName: (s) => String(s || '').toLowerCase().replace(/\s+/g, ''),
    storageOK: () => true,
    askStorage: () => {},
    startTask: (...args) => {
      S.task = { active: true, errors: [] }
      tasks.started.push(args)
    },
    stepTask: (...args) => { tasks.steps.push(args) },
    recordTaskError: (name, reason) => {
      S.task.errors.push({ name, reason })
      tasks.errors.push({ name, reason })
    },
    finishTask: (...args) => {
      S.task.active = false
      tasks.finished.push(args)
    },
    waitNavYield: async () => {},
    bgSleep: async (ms) => {
      bgSleepCalls.push(ms)
      await sleep(ms)
    },
    bgSchedule: (fn, ms) => {
      bgScheduleCalls.push(ms)
      return setTimeout(fn, ms)
    },
    render: () => {},
    toast: () => {},
    loadLibrary: () => {},
    refreshLibrary: () => {},
    writeMetaSidecar: () => true,
    ...overrides,
  }
  win.bgSleep = ctx.bgSleep
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(ANDROID_MATCH_JS, 'utf8'), ctx, { filename: 'match.js' })
  vm.runInContext(fs.readFileSync(ANDROID_VOICES_JS, 'utf8'), ctx, { filename: 'voices.js' })
  vm.runInContext(fs.readFileSync(ANDROID_IMPORT_JS, 'utf8'), ctx, { filename: 'import.js' })
  vm.runInContext(fs.readFileSync(ANDROID_NATIVE_CB_JS, 'utf8'), ctx, { filename: 'native-callbacks.js' })
  const imp = vm.runInContext('imp', ctx)
  return { ctx, win, S, imp, tasks, bgSleepCalls, bgScheduleCalls }
}

test('Desktop playlistSongs: 并发 3 拉取 100 首分片，无 150ms 休眠，乱序返回仍保持原始曲序', async (t) => {
  const totalTracks = 600
  const trackIds = Array.from({ length: totalTracks }, (_, i) => ({ id: i + 1 }))
  let inFlight = 0
  let maxInFlight = 0
  let detailCalls = 0
  let sumChunkMs = 0
  // 故意让靠前分片比靠后分片更慢，验证输出严格按原分片顺序拼接
  const chunkDelays = [70, 20, 50, 15, 45, 10]

  const netapi = loadNetapiWithMockWeapi(t, async (apiPath, data) => {
    if (apiPath === '/v6/playlist/detail') {
      return { playlist: { name: 'Bench Playlist', coverImgUrl: '', trackIds, tracks: [] } }
    }
    if (apiPath === '/v3/song/detail') {
      const idx = detailCalls++
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      const s0 = performance.now()
      try {
        await sleep(chunkDelays[idx] ?? 20)
        const ids = JSON.parse(data.c).map((x) => x.id)
        return {
          songs: ids.map((id) => ({
            id,
            name: `Song ${id}`,
            ar: [{ name: 'Artist' }],
            al: { name: 'Album', picUrl: '' },
            dt: 200000,
          })),
        }
      } finally {
        sumChunkMs += performance.now() - s0
        inFlight--
      }
    }
    throw new Error('Unexpected apiPath: ' + apiPath)
  })

  const t0 = performance.now()
  const res = await netapi.playlistSongs(12345, 1000)
  const elapsed = performance.now() - t0

  assert.equal(detailCalls, 6)
  assert.equal(maxInFlight, 3, `期望并发 3，实测 ${maxInFlight}`)
  assert.equal(res.songs.length, totalTracks)
  assert.deepEqual(
    res.songs.map((s) => s.id),
    Array.from({ length: totalTracks }, (_, i) => i + 1),
    '乱序响应后曲目顺序必须与原始 trackIds 严格一致'
  )
  // 旧实现仅 5 次 150ms sleep 就要 750ms + sumChunkMs，新实现并发拉取应显著快于串行分片总耗时
  const speedup = sumChunkMs / elapsed
  assert.ok(speedup >= 1.6, `并发分片应显著快于串行总耗时（串行 ${sumChunkMs.toFixed(1)}ms vs 实测 ${elapsed.toFixed(1)}ms，${speedup.toFixed(2)}x）`)
  assert.ok(elapsed < 450, `并发分片耗时应远低于旧串行+休眠基线，实测 ${elapsed.toFixed(1)}ms`)
})

test('Android neta.playlistSongs: 并发 3 拉取分片，无 150ms 休眠，乱序返回仍保持原始曲序', async () => {
  const totalTracks = 600
  const trackIds = Array.from({ length: totalTracks }, (_, i) => ({ id: i + 1 }))
  let inFlight = 0
  let maxInFlight = 0
  let detailCalls = 0
  let sumChunkMs = 0
  const bgSleepCalls = []
  const chunkDelays = [70, 20, 50, 15, 45, 10]

  const ctx = {
    crypto: {
      getRandomValues: (arr) => arr.fill(65),
      subtle: {
        importKey: async () => ({}),
        encrypt: async (_alg, _key, buf) => buf,
      },
    },
    TextEncoder: globalThis.TextEncoder,
    URL,
    Uint8Array,
    BigInt,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    Array,
    Math,
    Date,
    console,
    bgSleep: async (ms) => {
      bgSleepCalls.push(ms)
      await sleep(ms)
    },
    Android: {
      httpPostAsync(reqId, url, body) {
        if (url.endsWith('/v6/playlist/detail')) {
          setTimeout(() => {
            ctx.__onHttpResp(reqId, true, JSON.stringify({
              playlist: { name: 'Mobile PL', trackIds, tracks: [] },
            }))
          }, 5)
          return
        }
        if (url.endsWith('/v3/song/detail')) {
          const idx = detailCalls++
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          const params = new URLSearchParams(body).get('params') || ''
          const innerB64 = Buffer.from(params, 'base64').toString('utf8')
          const payload = JSON.parse(Buffer.from(innerB64, 'base64').toString('utf8'))
          const ids = JSON.parse(payload.c).map((x) => x.id)
          const chunkIndex = Math.floor((ids[0] - 1) / 100)
          const s0 = performance.now()
          setTimeout(() => {
            sumChunkMs += performance.now() - s0
            inFlight--
            const songs = ids.map((id) => ({
              id,
              name: `MSong ${id}`,
              ar: [{ name: 'A' }],
              al: { name: 'Al', picUrl: '' },
              dt: 180000,
            }))
            ctx.__onHttpResp(reqId, true, JSON.stringify({ songs }))
          }, chunkDelays[chunkIndex] ?? 20)
          return
        }
        ctx.__onHttpResp(reqId, false, 'unexpected url ' + url)
      },
    },
  }
  ctx.window = ctx
  ctx.self = ctx
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(ANDROID_NETA_JS, 'utf8'), ctx, { filename: 'neta.js' })

  const t0 = performance.now()
  const res = await ctx.neta.playlistSongs(999, 1000)
  const elapsed = performance.now() - t0

  assert.equal(detailCalls, 6)
  assert.equal(maxInFlight, 3, `Android playlistSongs 期望并发 3，实测 ${maxInFlight}`)
  assert.equal(bgSleepCalls.length, 0, 'Android playlistSongs 不应再调用 150ms bgSleep')
  assert.equal(res.songs.length, totalTracks)
  assert.deepEqual(
    Array.from(res.songs.map((s) => s.id)),
    Array.from({ length: totalTracks }, (_, i) => i + 1),
    'Android 乱序响应后曲目顺序必须与原始 trackIds 严格一致'
  )
  const speedup = sumChunkMs / elapsed
  assert.ok(speedup >= 1.5, `Android 并发分片应显著快于串行总耗时（串行 ${sumChunkMs.toFixed(1)}ms vs 实测 ${elapsed.toFixed(1)}ms，${speedup.toFixed(2)}x）`)
  assert.ok(elapsed < 500, `Android 并发分片耗时应远低于旧基线，实测 ${elapsed.toFixed(1)}ms`)
})

test('Desktop matchAllImport: 4 并发 worker 提速 >= 3x 且支持暂停干净退出', async () => {
  const TRACKS = 16
  const LATENCY_MS = 40
  let inFlight = 0
  let maxInFlight = 0
  let sumTaskMs = 0

  const { ctx, imp, tasks } = loadDesktopImportSandbox()
  ctx.window.api.searchVoices = async ({ name }) => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    const s0 = performance.now()
    try {
      await sleep(LATENCY_MS)
      return [{ voiceId: name, mainTrackId: name, title: name, duration: 200 }]
    } finally {
      sumTaskMs += performance.now() - s0
      inFlight--
    }
  }
  imp.items = Array.from({ length: TRACKS }, (_, i) => ({
    _idx: i,
    song: { id: i + 1, name: `Track ${i}`, artist: 'Artist', duration: 200 },
    voices: [],
    pick: 0,
    skip: false,
    done: false,
    suspect: false,
    suspectWhy: '',
    err: '',
  }))

  const t0 = performance.now()
  await ctx.matchAllImport(false)
  const concurrentMs = performance.now() - t0
  // 用实际测得的单任务耗时总和作为串行基线，避免 Windows 15.6ms 定时器粒度导致名义基线失真
  const speedup = sumTaskMs / concurrentMs

  assert.equal(maxInFlight, 4, `Desktop matchAllImport 期望并发 4，实测 ${maxInFlight}`)
  assert.equal(imp.matching, false)
  assert.equal(imp.matchDone, TRACKS)
  assert.ok(imp.items.every((x) => x._matchedOnce && x.voices.length === 1 && !x.matching))
  assert.ok(speedup >= 3.0, `Desktop 匹配提速应 >= 3x（串行累计 ${sumTaskMs.toFixed(1)}ms vs 实测 ${concurrentMs.toFixed(1)}ms，${speedup.toFixed(2)}x）`)

  // 验证暂停干净退出
  let completedBeforeStop = 0
  ctx.window.api.searchVoices = async ({ name }) => {
    await sleep(15)
    completedBeforeStop++
    if (completedBeforeStop >= 2) ctx.window.__deskImpMatchStop = true
    return [{ voiceId: name, mainTrackId: name, title: name, duration: 200 }]
  }
  imp.items = Array.from({ length: 16 }, (_, i) => ({
    _idx: i,
    song: { id: i + 1, name: `StopTrack ${i}`, artist: 'Artist', duration: 200 },
    voices: [],
    pick: 0,
    skip: false,
    done: false,
    suspect: false,
    suspectWhy: '',
    err: '',
  }))
  tasks.finished.length = 0
  await ctx.matchAllImport(false)
  assert.equal(imp.matching, false)
  assert.ok(imp.matchDone < 16, `暂停后不应继续匹配完整列表，实测完成 ${imp.matchDone}/16`)
  assert.ok(imp.items.every((x) => !x.matching), '暂停后不应有残留 matching=true 状态')
  assert.equal(tasks.finished[tasks.finished.length - 1][0], '声源匹配已暂停')
})

test('Android matchImport: 4 并发 worker、移除 120ms sleep、提速 >= 3x 且支持暂停', async () => {
  const TRACKS = 16
  const LATENCY_MS = 40
  let inFlight = 0
  let maxInFlight = 0
  let sumTaskMs = 0

  const { ctx, win, imp, tasks, bgSleepCalls } = loadAndroidImportSandbox()
  win.neta.searchVoices = async (kw) => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    const s0 = performance.now()
    try {
      await sleep(LATENCY_MS)
      // 返回 >= 4 条高置信候选以命中 voiceSearchSmart 提前退出（每次只发 1 次请求）
      return [1, 2, 3, 4].map((k) => ({
        voiceId: `${kw}-${k}`,
        mainTrackId: `${kw}-${k}`,
        title: kw.replace(/\s+Artist$/, ''),
        radio: '原版电台',
        dj: 'Artist',
        duration: 200,
      }))
    } finally {
      sumTaskMs += performance.now() - s0
      inFlight--
    }
  }
  imp.items = Array.from({ length: TRACKS }, (_, i) => ({
    _idx: i,
    song: { id: i + 1, name: `MobileTrack${i}`, artist: 'Artist', duration: 200 },
    cands: [],
    voice: null,
    skip: false,
    done: false,
    err: '',
  }))

  const t0 = performance.now()
  await ctx.matchImport(false)
  const concurrentMs = performance.now() - t0
  const speedup = sumTaskMs / concurrentMs

  assert.equal(maxInFlight, 4, `Android matchImport 期望并发 4，实测 ${maxInFlight}`)
  assert.equal(bgSleepCalls.length, 0, 'Android matchImport 不应再调用 bgSleep(120)')
  assert.equal(imp.matching, false)
  assert.equal(imp.matchDone, TRACKS)
  assert.ok(imp.items.every((x) => x._matchedOnce && x.voice && !x.matching))
  assert.ok(speedup >= 3.0, `Android 匹配提速应 >= 3x（串行累计 ${sumTaskMs.toFixed(1)}ms vs 实测 ${concurrentMs.toFixed(1)}ms，${speedup.toFixed(2)}x）`)

  // 验证暂停
  let doneBeforeStop = 0
  win.neta.searchVoices = async (kw) => {
    await sleep(15)
    doneBeforeStop++
    if (doneBeforeStop >= 2) win.__impMatchStop = true
    return [1, 2, 3, 4].map((k) => ({
      voiceId: `${kw}-${k}`,
      mainTrackId: `${kw}-${k}`,
      title: kw.replace(/\s+Artist$/, ''),
      radio: '原版电台',
      dj: 'Artist',
      duration: 200,
    }))
  }
  imp.items = Array.from({ length: 16 }, (_, i) => ({
    _idx: i,
    song: { id: i + 100, name: `StopMobile${i}`, artist: 'Artist', duration: 200 },
    cands: [],
    voice: null,
    skip: false,
    done: false,
    err: '',
  }))
  tasks.finished.length = 0
  await ctx.matchImport(false)
  assert.equal(imp.matching, false)
  assert.ok(imp.matchDone < 16, `Android 暂停后不应跑完 16 首，实测 ${imp.matchDone}`)
  assert.ok(imp.items.every((x) => !x.matching))
  assert.equal(tasks.finished[tasks.finished.length - 1][0], '声源匹配已暂停')
})

test('Desktop downloadVoiceOnce: coverBuffer 与 lyric 与 downloadTo 并行重叠，且失败不产生未处理拒绝', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-play-overlap-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const STEP_MS = 80
  const audioPayload = Buffer.alloc(2048, 0xaa)
  let audioStart = 0
  let audioEnd = 0
  let lyricStart = 0
  let lyricEnd = 0

  const server = http.createServer((req, res) => {
    if (req.url === '/audio.mp3') {
      audioStart = performance.now()
      setTimeout(() => {
        audioEnd = performance.now()
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audioPayload.length })
        res.end(audioPayload)
      }, STEP_MS)
      return
    }
    if (req.url === '/fail.mp3') {
      setTimeout(() => {
        res.writeHead(500)
        res.end('server error')
      }, 20)
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => new Promise((r) => server.close(r)))
  const baseUrl = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
  })

  let failMode = false
  const netapi = loadNetapiWithMockWeapi(t, async (apiPath) => {
    if (apiPath === '/song/enhance/player/url') {
      return {
        data: [{
          url: failMode ? `${baseUrl}/fail.mp3` : `${baseUrl}/audio.mp3`,
          br: 320000,
          size: audioPayload.length,
        }],
      }
    }
    if (apiPath === '/song/lyric') {
      lyricStart = performance.now()
      await sleep(STEP_MS)
      lyricEnd = performance.now()
      if (failMode) throw new Error('lyric fail')
      return { lrc: { lyric: '[00:01.00]Hello world\n' }, tlyric: { lyric: '[00:01.00]你好世界\n' } }
    }
    return {}
  })

  const t0 = performance.now()
  const res = await netapi.downloadVoice({
    voice: { mainTrackId: 5001, title: 'Overlap Song' },
    song: { id: 9001, name: 'Overlap Song', artist: 'Singer', album: 'Alb', cover: '' },
    dir,
    _allowLoopbackForTest: true,
  })
  const elapsed = performance.now() - t0

  assert.ok(fs.existsSync(res.file), '音频文件应落盘')
  assert.ok(fs.existsSync(res.lrcFile), '歌词文件应落盘')
  assert.ok(lyricStart < audioEnd, `lyric (${lyricStart.toFixed(1)}) 应在 audio (${audioEnd.toFixed(1)}) 结束前并行启动`)
  assert.ok(audioStart < lyricEnd, `audio (${audioStart.toFixed(1)}) 应与 lyric (${lyricEnd.toFixed(1)}) 重叠执行`)
  const actualAudioMs = audioEnd - audioStart
  const actualLyricMs = lyricEnd - lyricStart
  const serialMinMs = actualAudioMs + actualLyricMs
  // 串行仅音频+歌词就需要 >= actualAudioMs + actualLyricMs，重叠后应显著低于串行下界
  assert.ok(elapsed < serialMinMs * 0.9, `音频与歌词并行重叠后耗时应显著低于串行（串行至少 ${serialMinMs.toFixed(1)}ms，实测 ${elapsed.toFixed(1)}ms）`)

  // 失败场景：downloadTo 500 + lyric 抛错，不能触发 unhandledRejection
  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  failMode = true
  await assert.rejects(
    netapi.downloadVoice({
      voice: { mainTrackId: 5002, title: 'Fail Song' },
      song: { id: 9002, name: 'Fail Song', artist: 'Singer', cover: '' },
      dir,
      _allowLoopbackForTest: true,
    }),
    /HTTP 500/
  )
  await sleep(STEP_MS + 20)
  assert.equal(unhandled.length, 0, 'downloadTo 失败时并行 lyric/cover Promise 不得产生 unhandledRejection')
})

test('Desktop importAll: 3 并发 worker 提速 2x-3x 且支持停止', async () => {
  const TRACKS = 9
  const DL_MS = 40
  let inFlight = 0
  let maxInFlight = 0
  let sumTaskMs = 0
  let rescanCalls = 0

  const { ctx, imp, tasks } = loadDesktopImportSandbox({
    rescan: async () => { rescanCalls++ },
  })
  ctx.window.api.downloadVoice = async () => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    const s0 = performance.now()
    try {
      await sleep(DL_MS)
      return { file: '/tmp/a.mp3' }
    } finally {
      sumTaskMs += performance.now() - s0
      inFlight--
    }
  }
  imp.items = Array.from({ length: TRACKS }, (_, i) => ({
    _idx: i,
    song: { id: i + 1, name: `DlSong ${i}`, artist: 'A', duration: 200 },
    voices: [{ voiceId: i + 1, mainTrackId: i + 1, title: `DlSong ${i}`, duration: 200 }],
    pick: 0,
    skip: false,
    done: false,
    suspect: false,
    err: '',
  }))

  const t0 = performance.now()
  await ctx.importAll()
  const concurrentMs = performance.now() - t0
  const speedup = sumTaskMs / concurrentMs

  assert.equal(maxInFlight, 3, `Desktop importAll 期望并发 3，实测 ${maxInFlight}`)
  assert.equal(imp.busy, false)
  assert.equal(imp.done, TRACKS)
  assert.equal(rescanCalls, 1)
  assert.ok(speedup >= 2.2, `Desktop 批量下载提速应达 2x-3x（串行累计 ${sumTaskMs.toFixed(1)}ms vs 实测 ${concurrentMs.toFixed(1)}ms，${speedup.toFixed(2)}x）`)

  // 验证停止行为
  let started = 0
  ctx.window.api.downloadVoice = async () => {
    started++
    await sleep(20)
    if (started >= 2) ctx.window.__deskImpStop = true
    return { file: '/tmp/a.mp3' }
  }
  imp.items = Array.from({ length: 9 }, (_, i) => ({
    _idx: i,
    song: { id: i + 100, name: `StopDl ${i}`, artist: 'A', duration: 200 },
    voices: [{ voiceId: i + 100, mainTrackId: i + 100, title: `StopDl ${i}`, duration: 200 }],
    pick: 0,
    skip: false,
    done: false,
    suspect: false,
    err: '',
  }))
  tasks.finished.length = 0
  await ctx.importAll()
  assert.equal(imp.busy, false)
  assert.ok(imp.done < 9, `停止后不应下载全部 9 首，实测 ${imp.done}`)
  assert.equal(tasks.finished[tasks.finished.length - 1][0], '批量下载已停止')
})

test('Android nextImportDownload + onDownloadDone: 单飞原生下载 + 预取 2 首 + 移除 140ms 延迟 + 停止立即丢弃预取', async () => {
  const URL_MS = 35
  const LRC_MS = 35
  const DL_MS = 70
  let activeNativeDl = 0
  let maxNativeDl = 0
  let maxPrefetchSize = 0
  const timeline = []
  const doneTimes = []
  const startTimes = []

  const { ctx, win, imp, bgScheduleCalls } = loadAndroidImportSandbox()

  win.neta.songUrl = async (trackId) => {
    timeline.push({ ev: 'url:start', id: trackId, t: performance.now() })
    await sleep(URL_MS)
    timeline.push({ ev: 'url:end', id: trackId, t: performance.now() })
    return { url: `https://cdn.example/${trackId}.mp3` }
  }
  win.neta.lyric = async (songId) => {
    timeline.push({ ev: 'lrc:start', id: songId, t: performance.now() })
    await sleep(LRC_MS)
    timeline.push({ ev: 'lrc:end', id: songId, t: performance.now() })
    return { lrc: `[00:01.00]Line ${songId}\n`, tlyric: '' }
  }
  win.neta.mergeLrc = (a) => a

  let finishResolve = null
  const donePromise = new Promise((r) => { finishResolve = r })
  const origFinishTask = ctx.finishTask
  ctx.finishTask = (...args) => {
    origFinishTask(...args)
    if (finishResolve) finishResolve(args)
  }

  ctx.A.downloadAsync = (url, fileName) => {
    if (win.__impPrefetch) maxPrefetchSize = Math.max(maxPrefetchSize, win.__impPrefetch.size)
    activeNativeDl++
    maxNativeDl = Math.max(maxNativeDl, activeNativeDl)
    startTimes.push(performance.now())
    timeline.push({ ev: 'dl:start', fileName, t: performance.now() })
    setTimeout(() => {
      activeNativeDl--
      const doneAt = performance.now()
      doneTimes.push(doneAt)
      timeline.push({ ev: 'dl:end', fileName, t: doneAt })
      win.onDownloadDone(true, '/storage/emulated/0/Music/' + fileName)
    }, DL_MS)
  }

  imp.items = Array.from({ length: 5 }, (_, i) => ({
    _idx: i,
    song: { id: i + 1, name: `PipeTrack${i}`, artist: 'A', duration: 200 },
    voice: { voiceId: i + 1, mainTrackId: i + 1, title: `PipeTrack${i}`, duration: 200 },
    cands: [],
    skip: false,
    done: false,
    err: '',
  }))

  ctx.importDownloadAll()
  await donePromise

  assert.equal(maxNativeDl, 1, 'Android 原生 A.downloadAsync 必须严格保持单飞（并发 1）')
  assert.ok(maxPrefetchSize >= 1 && maxPrefetchSize <= 2, `Android 预取窗口应限制在 1-2 首，实测 ${maxPrefetchSize}`)
  assert.equal(bgScheduleCalls.length, 0, 'Android onDownloadDone 不应再调用 140ms bgSchedule')
  assert.equal(imp.doneCount, 5)
  assert.equal(imp.busy, false)

  // 验证第 2 首的 songUrl 在第 1 首原生下载结束前就已启动
  const dl1End = timeline.find((e) => e.ev === 'dl:end' && e.fileName === 'PipeTrack0.mp3').t
  const url2Start = timeline.find((e) => e.ev === 'url:start' && e.id === 2).t
  assert.ok(url2Start < dl1End, '下一首的 songUrl 必须在当前曲目下载完成前并行预取')

  // 验证相邻曲目间断（onDownloadDone -> 下一次 A.downloadAsync）显著缩短（无 140ms + 35ms + 35ms = 210ms 串行空窗）
  const gaps = []
  for (let i = 1; i < startTimes.length; i++) {
    gaps.push(startTimes[i] - doneTimes[i - 1])
  }
  const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length
  assert.ok(avgGap < 50, `曲目间启动间隙应趋近 0ms（旧基线 >= 210ms），实测均值 ${avgGap.toFixed(1)}ms`)

  // 验证触发 __impStop 时立即丢弃预取项，不再启动额外原生下载
  let stopFinishResolve = null
  const stopDonePromise = new Promise((r) => { stopFinishResolve = r })
  ctx.finishTask = (...args) => {
    origFinishTask(...args)
    if (stopFinishResolve) stopFinishResolve(args)
  }

  let nativeCallsAfterStop = 0
  ctx.A.downloadAsync = (url, fileName) => {
    nativeCallsAfterStop++
    // 第 1 首下载中途触发停止并清理预取
    setTimeout(() => {
      win.__impStop = true
      ctx.clearImportPrefetch()
      assert.equal(win.__impPrefetch.size, 0, '停止时应立即清空预取表')
    }, 20)
    setTimeout(() => {
      win.onDownloadDone(true, '/storage/emulated/0/Music/' + fileName)
    }, 80)
  }
  imp.items = Array.from({ length: 4 }, (_, i) => ({
    _idx: i,
    song: { id: i + 10, name: `StopPipe${i}`, artist: 'A', duration: 200 },
    voice: { voiceId: i + 10, mainTrackId: i + 10, title: `StopPipe${i}`, duration: 200 },
    cands: [],
    skip: false,
    done: false,
    err: '',
  }))
  ctx.importDownloadAll()
  await stopDonePromise
  await sleep(60)
  assert.equal(nativeCallsAfterStop, 1, '触发 __impStop 后不得再启动任何预取曲目的原生传输')
  assert.equal(imp.busy, false)
})
