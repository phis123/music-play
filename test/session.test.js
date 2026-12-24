'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const sessionMod = require('../lib/session')

const ROOT = path.resolve(__dirname, '..')
const DESK_QUEUE_JS = path.join(ROOT, 'renderer/js/player/queue.js')
const DESK_APP_JS = path.join(ROOT, 'renderer/js/app.js')
const MOB_SESSION_JS = path.join(ROOT, 'android/app/assets/js/session.js')
const MOB_PLAYBACK_JS = path.join(ROOT, 'android/app/assets/js/player/playback.js')
const MOB_QUEUE_JS = path.join(ROOT, 'android/app/assets/js/player/queue.js')
const MOB_EVENTS_JS = path.join(ROOT, 'android/app/assets/js/events/player.js')

/** 内存 localStorage 桩：记录读写计数，并支持按字节上限模拟 QuotaExceededError */
function makeStorage(opts = {}) {
  const map = new Map()
  const writes = []
  const removes = []
  const quotaBytes = opts.quotaBytes || Infinity

  const storage = {
    get length() { return map.size },
    key(i) { return Array.from(map.keys())[i] ?? null },
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) {
      const val = String(v)
      if (Number.isFinite(quotaBytes)) {
        let total = sessionMod.byteLength(k) + sessionMod.byteLength(val)
        for (const [ek, ev] of map.entries()) {
          if (ek === k) continue
          total += sessionMod.byteLength(ek) + sessionMod.byteLength(ev)
        }
        if (total > quotaBytes) {
          const err = new Error('QuotaExceededError')
          err.name = 'QuotaExceededError'
          throw err
        }
      }
      writes.push({ key: k, bytes: sessionMod.byteLength(val) })
      map.set(k, val)
    },
    removeItem(k) {
      removes.push(k)
      map.delete(k)
    },
    clear() { map.clear() },
    _map: map,
    _writes: writes,
    _removes: removes,
    writeCount(key) { return writes.filter((w) => w.key === key).length },
  }
  return storage
}

function makeEl() {
  const classes = new Set()
  return {
    textContent: '',
    innerHTML: '',
    value: '',
    dataset: {},
    style: { setProperty() {}, width: '' },
    setAttribute() {},
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, f) => (f == null ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (f ? classes.add(c) : classes.delete(c))),
      contains: (c) => classes.has(c),
    },
    querySelector: () => ({ setAttribute() {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
  }
}

/* ==================== 1. 共享编解码器单测 ==================== */

test('lib/session.js：公共前缀与复目录表无损压缩（POSIX / Windows / Unicode / 散落路径）', () => {
  // 空与单曲
  assert.deepEqual(sessionMod.decodeQueue(sessionMod.encodeQueue([])), [])
  assert.deepEqual(sessionMod.decodeQueue(sessionMod.encodeQueue(['/music/only.mp3'])), ['/music/only.mp3'])

  // 2,000 首跨专辑目录（POSIX）
  const posix2k = Array.from({ length: 2000 }, (_, i) => {
    const album = String(Math.floor(i / 20)).padStart(3, '0')
    return `/storage/emulated/0/Music/Library/Artist_${album}/Album_${album}/Track_${String(i).padStart(4, '0')}.flac`
  })
  const encodedPosix = sessionMod.encodeQueue(posix2k)
  assert.equal(encodedPosix.p, '/storage/emulated/0/Music/Library/Artist_0')
  assert.ok(encodedPosix.d.length === 100, `应将 100 个复目录收入表 d，实测 ${encodedPosix.d.length}`)
  assert.deepEqual(sessionMod.decodeQueue(encodedPosix), posix2k)

  const rawBytes = sessionMod.byteLength(JSON.stringify(posix2k))
  const compBytes = sessionMod.byteLength(JSON.stringify(encodedPosix))
  assert.ok(compBytes < rawBytes * 0.4, `压缩后体积 (${compBytes}) 应远小于原始体积 (${rawBytes})`)

  // Windows 反斜杠与 Unicode / 代理对（emoji）
  const winUnicode = [
    'E:\\音乐曲库\\🎵收藏\\周杰伦\\01 - 晴天.mp3',
    'E:\\音乐曲库\\🎵收藏\\周杰伦\\02 - 七里香.mp3',
    'E:\\音乐曲库\\🎵收藏\\林俊杰\\01 - 江南.flac',
    'E:\\音乐曲库\\🎵收藏\\唯一目录\\独苗.wav',
  ]
  const encodedWin = sessionMod.encodeQueue(winUnicode)
  assert.deepEqual(sessionMod.decodeQueue(encodedWin), winUnicode)
  // 只出现一次的目录不进表 d
  assert.equal(encodedWin.d.length, 1)

  // 异常输入兜底
  assert.deepEqual(sessionMod.decodeQueue(null), [])
  assert.deepEqual(sessionMod.decodeQueue({}), [])
  assert.deepEqual(sessionMod.decodeQueue({ v: 2, p: '/a/', d: ['b/'], f: ['1.mp3', [99, 'bad'], [0, '2.mp3']] }), ['/a/1.mp3', '/a/b/2.mp3'])
})

test('lib/session.js：2,000 首队列切歌仅写轻量游标、不重写队列键；posOnly 仅写进度键', () => {
  const storage = makeStorage()
  const store = sessionMod.createSessionStore({ storage, prefix: 'desk' })
  const queue = Array.from({ length: 2000 }, (_, i) => `/music/album/track_${String(i).padStart(4, '0')}.mp3`)

  // 首次写入：queue / session / pos 各写 1 次
  const r1 = store.save({ queuePaths: queue, cur: 1200, path: queue[1200], mode: 'loop', pos: 42 })
  assert.equal(r1.queueWritten, true)
  assert.equal(r1.sessionWritten, true)
  assert.equal(r1.posWritten, true)
  assert.equal(storage.writeCount('desk:queue'), 1)
  assert.equal(storage.writeCount('desk:session'), 1)
  assert.equal(storage.writeCount('desk:pos'), 1)

  // 切到下一首/上一首（队列成员不变）：严禁重写 desk:queue
  const r2 = store.save({ queuePaths: queue, cur: 1201, path: queue[1201], mode: 'loop', pos: 0 })
  assert.equal(r2.queueWritten, false)
  assert.equal(r2.sessionWritten, true)
  assert.equal(storage.writeCount('desk:queue'), 1)
  assert.equal(storage.writeCount('desk:session'), 2)

  // 定时保存进度（posOnly）：只写 desk:pos，且相同 (path, sec) 去重
  const r3 = store.save({ queuePaths: queue, cur: 1201, path: queue[1201], pos: 15, posOnly: true })
  assert.equal(r3.queueWritten, false)
  assert.equal(r3.sessionWritten, false)
  assert.equal(r3.posWritten, true)
  assert.equal(storage.writeCount('desk:queue'), 1)
  assert.equal(storage.writeCount('desk:session'), 2)

  const r4 = store.save({ queuePaths: queue, cur: 1201, path: queue[1201], pos: 15, posOnly: true })
  assert.equal(r4.posWritten, false)

  // 新实例重启恢复：完整还原 2,000 首且命中 1201
  const store2 = sessionMod.createSessionStore({ storage, prefix: 'desk' })
  const loaded = store2.load()
  assert.equal(loaded.version, 2)
  assert.equal(loaded.queue.length, 2000)
  assert.equal(loaded.cur, 1201)
  assert.equal(loaded.path, queue[1201])
  assert.equal(loaded.posObj.pos, 15)
})

test('lib/session.js：字节预算超限与模拟 QuotaExceededError 时居中窗口降级保留第 12000 首', () => {
  // 构造 15,000 首高度分散路径
  const scattered = Array.from({ length: 15000 }, (_, i) => {
    const seg = ((i * 2654435761) >>> 0).toString(36)
    return `/vol_${seg.slice(0, 2)}/dir_${seg}/sub_${i}/song_${String(i).padStart(5, '0')}_long_filename_payload.flac`
  })
  const targetIdx = 12000
  const targetPath = scattered[targetIdx]

  // 场景 A：字节预算超限（maxQueueBytes = 20 KB）
  const storageCap = makeStorage()
  const storeCap = sessionMod.createSessionStore({
    storage: storageCap,
    prefix: 'desk',
    maxQueueBytes: 20 * 1024,
  })
  const resCap = storeCap.save({ queuePaths: scattered, cur: targetIdx, path: targetPath, mode: 'loop', pos: 88 })
  assert.equal(resCap.ok, true)
  assert.equal(resCap.windowed, true)
  assert.ok(sessionMod.byteLength(storageCap.getItem('desk:queue')) <= 20 * 1024)

  const loadedCap = sessionMod.createSessionStore({ storage: storageCap, prefix: 'desk' }).load()
  assert.ok(loadedCap.queue.length > 1 && loadedCap.queue.length < scattered.length)
  assert.equal(loadedCap.queue[loadedCap.cur], targetPath, '字节预算降级后 cur 必须精准指向第 12000 首')
  assert.equal(loadedCap.path, targetPath)
  assert.equal(loadedCap.posObj.pos, 88)

  // 窗口内切歌不重写 desk:queue
  const writesBefore = storageCap.writeCount('desk:queue')
  storeCap.save({ queuePaths: scattered, cur: targetIdx + 1, path: scattered[targetIdx + 1], mode: 'loop', pos: 0 })
  assert.equal(storageCap.writeCount('desk:queue'), writesBefore)

  // 场景 B：模拟 localStorage QuotaExceededError（总配额仅 24 KB）
  const storageQuota = makeStorage({ quotaBytes: 24 * 1024 })
  const storeQuota = sessionMod.createSessionStore({
    storage: storageQuota,
    prefix: 'player',
  })
  const resQuota = storeQuota.save({ queuePaths: scattered, cur: targetIdx, path: targetPath, pos: 66 })
  assert.equal(resQuota.ok, true)
  assert.equal(resQuota.windowed, true)

  const loadedQuota = sessionMod.createSessionStore({ storage: storageQuota, prefix: 'player' }).load()
  assert.ok(loadedQuota.queue.length > 1 && loadedQuota.queue.length < scattered.length)
  assert.equal(loadedQuota.queue[loadedQuota.cur], targetPath, '配额异常降级后 cur 必须精准指向第 12000 首')
  assert.equal(loadedQuota.path, targetPath)
  assert.equal(loadedQuota.posObj.pos, 66)
})

test('lib/session.js：兼容旧版 v1（桌面端 queue/qPos 与 Android q/cur）会话载荷', () => {
  const sDesk = makeStorage()
  sDesk.setItem('desk:session', JSON.stringify({
    queue: ['/m/a.mp3', '/m/b.mp3', '/m/c.mp3'],
    qPos: 2,
    path: '/m/c.mp3',
    mode: 'shuffle',
  }))
  sDesk.setItem('desk:pos', JSON.stringify({ path: '/m/c.mp3', pos: 77 }))
  const dLoaded = sessionMod.createSessionStore({ storage: sDesk, prefix: 'desk' }).load()
  assert.equal(dLoaded.version, 1)
  assert.deepEqual(dLoaded.queue, ['/m/a.mp3', '/m/b.mp3', '/m/c.mp3'])
  assert.equal(dLoaded.cur, 2)
  assert.equal(dLoaded.mode, 'shuffle')
  assert.equal(dLoaded.posObj.pos, 77)

  const sMob = makeStorage()
  sMob.setItem('player:session', JSON.stringify({
    q: ['/s/1.mp3', '/s/2.mp3'],
    cur: 1,
    path: '/s/2.mp3',
  }))
  sMob.setItem('player:pos', JSON.stringify({ path: '/s/2.mp3', pos: 33 }))
  const mLoaded = sessionMod.createSessionStore({ storage: sMob, prefix: 'player' }).load()
  assert.equal(mLoaded.version, 1)
  assert.deepEqual(mLoaded.queue, ['/s/1.mp3', '/s/2.mp3'])
  assert.equal(mLoaded.cur, 1)
  assert.equal(mLoaded.posObj.pos, 33)
})

/* ==================== 2. 桌面端集成测试 ==================== */

function createDesktopEnv(tracks, storage) {
  const raw = fs.readFileSync(DESK_QUEUE_JS, 'utf8')
  // 去掉 ESM import/export 以便在 vm 里直接执行真实源码
  const transformed = raw
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '')
    .replace(/\bexport\s+async\s+function\s+/g, 'async function ')
    .replace(/\bexport\s+function\s+/g, 'function ')
    .replace(/\bexport\s+const\s+/g, 'const ')

  const byPath = new Map(tracks.map((t) => [t.path, t]))
  const elements = new Map()
  const getEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, makeEl())
    return elements.get(sel)
  }

  const state = {
    tracks,
    shownTracks: tracks.slice(0, 50),
    queuePaths: [],
    qPos: -1,
    cur: -1,
    mode: 'loop',
    hist: [],
    vol: 1,
    muted: false,
    normEnabled: false,
    lines: [],
    offsetMs: 0,
    lastUserScrollAt: 0,
    activeIdx: -2,
    sheetKind: '',
  }
  const audio = {
    src: '',
    currentTime: 0,
    duration: 200,
    paused: true,
    volume: 1,
    muted: false,
    play: () => Promise.resolve(),
    pause() { this.paused = true },
    addEventListener() {},
    removeEventListener() {},
  }

  const ctx = {
    console,
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
    Math,
    Number,
    Array,
    Map,
    Set,
    JSON,
    Promise,
    localStorage: storage,
    state,
    audio,
    $: getEl,
    $$: () => [],
    ICON_PAUSE: 'pause',
    ICON_PLAY: 'play',
    MODE_ICONS: { loop: '#r', shuffle: '#s', one: '#o' },
    cleanTitle: (s) => s || '',
    fmt: (n) => String(n || 0),
    safeCssUrl: () => '',
    toFileUrl: (p) => 'file://' + p,
    getTrackByPath: (p) => byPath.get(p) || null,
    getTrackIndex: (p) => tracks.findIndex((t) => t.path === p),
    getOffset: () => 0,
    getRecent: () => [],
    incPlayCount() {},
    isFav: () => false,
    pushRecent() {},
    setOffset() {},
    toast() {},
    extractAmbientColor() {},
    loadCover() {},
    setCover() {},
    stopPreview() {},
    analyzeTrackLoudness: () => Promise.resolve(),
    applyCurrentTrackGain() {},
    prefetchNextTrackLoudness() {},
    measureLeadSilence: () => Promise.resolve(null),
    renderLpMiniPanel() {},
    renderLyrics() {},
    syncLyrics() {},
    updateOffsetChip() {},
    patchQueueActive() {},
    patchQueueMode() {},
    pickNextShuffleIndex: () => 0,
    document: { documentElement: { style: { setProperty() {} } } },
    window: {
      api: {
        lyrics: () => Promise.resolve({ source: 'none', lines: [] }),
        autoLyric: () => Promise.resolve({ ok: false }),
      },
    },
  }
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'lib/session.js'), 'utf8'), ctx, { filename: 'lib/session.js' })
  vm.runInContext(transformed, ctx, { filename: 'renderer/js/player/queue.js' })
  return { ctx, state, audio }
}

test('桌面端集成：2,000 首队列在下标 1200 保存与恢复、切歌不重写 desk:queue、清空/删最后一项彻底清键', async () => {
  const tracks = Array.from({ length: 2000 }, (_, i) => ({
    path: `/home/user/Music/Album_${Math.floor(i / 25)}/Track_${String(i).padStart(4, '0')}.mp3`,
    title: `Track ${i}`,
    artist: 'Artist',
    duration: 210,
  }))
  const storage = makeStorage()

  // 1. 保存 2,000 首队列，当前停在下标 1200、进度 95s
  const env1 = createDesktopEnv(tracks, storage)
  env1.state.queuePaths = tracks.map((t) => t.path)
  env1.state.qPos = 1200
  env1.state.cur = 1200
  env1.audio.currentTime = 95
  env1.ctx.savePlayerSession()

  assert.equal(storage.writeCount('desk:queue'), 1)
  assert.ok(storage.getItem('desk:session'))
  assert.ok(storage.getItem('desk:queue'))
  assert.ok(storage.getItem('desk:pos'))

  // 2. 切到下一首 / 上一首：只更新 desk:session，不重写 desk:queue
  env1.ctx.stepQueue(1)
  assert.equal(env1.state.qPos, 1201)
  assert.equal(storage.writeCount('desk:queue'), 1, '切到下一首不应重写 desk:queue')
  env1.ctx.stepQueue(-1)
  assert.equal(env1.state.qPos, 1200)
  assert.equal(storage.writeCount('desk:queue'), 1, '切回上一首不应重写 desk:queue')
  env1.audio.currentTime = 95
  env1.ctx.savePlayerSession(true)

  // 3. 模拟重启：全新桌面端实例恢复
  const env2 = createDesktopEnv(tracks, storage)
  await env2.ctx.restorePlayerSession()
  assert.equal(env2.state.queuePaths.length, 2000, '桌面端应 100% 恢复全部 2,000 首')
  assert.equal(env2.state.qPos, 1200, '桌面端应精准恢复到第 1200 首')
  assert.equal(env2.state.cur, 1200)
  assert.equal(JSON.parse(storage.getItem('desk:pos')).pos, 95, '恢复水合时不应把 desk:pos 覆写成 0')

  // 4. 模拟 data-q-clear：清空队列后必须立刻删除 desk:session / desk:queue / desk:pos
  env2.state.queuePaths = []
  env2.state.qPos = -1
  env2.state.cur = -1
  env2.audio.pause()
  env2.ctx.savePlayerSession()
  assert.equal(storage.getItem('desk:session'), null)
  assert.equal(storage.getItem('desk:queue'), null)
  assert.equal(storage.getItem('desk:pos'), null)

  // 清空后重启应保持空队列
  const env3 = createDesktopEnv(tracks, storage)
  await env3.ctx.restorePlayerSession()
  assert.equal(env3.state.queuePaths.length, 0)
  assert.equal(env3.state.cur, -1)

  // 5. 模拟 data-q-rm 删除最后 1 首：同样删除全部持久化键
  env3.state.queuePaths = [tracks[5].path]
  env3.state.qPos = 0
  env3.state.cur = 5
  env3.ctx.savePlayerSession()
  assert.ok(storage.getItem('desk:session'))
  env3.state.queuePaths.splice(0, 1)
  env3.state.qPos = -1
  env3.state.cur = -1
  env3.ctx.savePlayerSession()
  assert.equal(storage.getItem('desk:session'), null)
  assert.equal(storage.getItem('desk:queue'), null)
  assert.equal(storage.getItem('desk:pos'), null)
})

test('桌面端集成：恢复 3 首自定义歌单队列时（state.shownTracks 有 50 首）必须保留 3 首而不被覆盖', async () => {
  const tracks = Array.from({ length: 50 }, (_, i) => ({
    path: `/home/user/Music/song_${i}.mp3`,
    title: `Song ${i}`,
    artist: 'Artist',
    duration: 180,
  }))
  const storage = makeStorage()

  // 保存 3 首自定义队列
  const env1 = createDesktopEnv(tracks, storage)
  const custom3 = [tracks[3].path, tracks[17].path, tracks[42].path]
  env1.state.queuePaths = custom3.slice()
  env1.state.qPos = 1
  env1.state.cur = 17
  env1.ctx.savePlayerSession()

  // 重启时默认视图 state.shownTracks 含 50 首曲目
  const env2 = createDesktopEnv(tracks, storage)
  assert.equal(env2.state.shownTracks.length, 50)
  await env2.ctx.restorePlayerSession()

  assert.equal(env2.state.queuePaths.length, 3, '自定义 3 首队列不得被 state.shownTracks 覆盖')
  assert.deepEqual([...env2.state.queuePaths], custom3)
  assert.equal(env2.state.qPos, 1)
  assert.equal(env2.state.cur, 17)
})

test('桌面端回归守门：renderer/js/app.js 的 data-q-clear 与 data-q-rm 末项均触发 savePlayerSession', () => {
  const appSrc = fs.readFileSync(DESK_APP_JS, 'utf8')
  assert.match(appSrc, /data-q-clear[\s\S]*?(?:state\.queuePaths\s*=\s*\[\]|clearQueueState\(\))[\s\S]*?savePlayerSession\(\)/)
  assert.match(appSrc, /data-q-rm[\s\S]*?!state\.queuePaths\.length[\s\S]*?savePlayerSession\(\)/)
})

/* ==================== 3. Android 集成测试 ==================== */

function createAndroidEnv(tracks, storage) {
  const byPath = new Map(tracks.map((t, idx) => [t.path, { ...t, _idx: idx }]))
  const elements = new Map()
  const getEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, makeEl())
    return elements.get(sel)
  }

  const S = {
    tracks: Array.from(byPath.values()),
    queuePaths: [],
    cur: -1,
    pos: 0,
    dur: 0,
    playing: false,
    mode: 'loop',
    shuffle: false,
    hist: [],
    favs: new Set(),
    covers: new Map(),
    shufflePlayed: new Set(),
    _sessionRestored: false,
    _restoredNeedsPlay: false,
    sheet: null,
    srcSwitch: {},
  }

  const ctx = {
    console,
    setTimeout: () => 0,
    clearTimeout() {},
    Date,
    Math,
    Number,
    Array,
    Map,
    Set,
    JSON,
    localStorage: storage,
    S,
    A: {
      isPlaying: () => false,
      playEx() {},
      pause() {},
      setNotificationLike() {},
    },
    $: getEl,
    document: {
      getElementById: (id) => getEl('#' + id),
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      documentElement: { style: { setProperty() {} } },
    },
    trackByPath: (p) => byPath.get(p) || null,
    fmt: (n) => String(n || 0),
    loadLyrics() {},
    syncLyric() {},
    coverFor() {},
    extractAmbientColor() {},
    applyCurrentTrackGain() {},
    prefetchNextTrackLoudnessMobile() {},
    pushRecent() {},
    incPlayCount() {},
    getPlayCount: () => 0,
    toast() {},
    sheetDlg: () => null,
    openSheet() {},
    closeSheet() {},
    render() {},
    diag() {},
    window: {},
  }
  ctx.globalThis = ctx
  ctx.window = ctx
  vm.createContext(ctx)
  // 按 index.html 顺序加载真实 Android 副本
  vm.runInContext(fs.readFileSync(MOB_SESSION_JS, 'utf8'), ctx, { filename: 'android/session.js' })
  vm.runInContext(fs.readFileSync(MOB_QUEUE_JS, 'utf8'), ctx, { filename: 'android/player/queue.js' })
  vm.runInContext(fs.readFileSync(MOB_PLAYBACK_JS, 'utf8'), ctx, { filename: 'android/player/playback.js' })
  vm.runInContext(fs.readFileSync(MOB_EVENTS_JS, 'utf8'), ctx, { filename: 'android/events/player.js' })
  return { ctx, S }
}

test('Android 集成：2,000 首队列在下标 1200 保存与恢复、切歌不重写 player:queue、清空/删最后一项彻底清键', () => {
  const tracks = Array.from({ length: 2000 }, (_, i) => ({
    path: `/storage/emulated/0/Music/Album_${Math.floor(i / 25)}/Song_${String(i).padStart(4, '0')}.flac`,
    title: `Song ${i}`,
    artist: 'Artist',
    duration: 240,
  }))
  const storage = makeStorage()

  // 1. 保存 2,000 首队列，当前停在下标 1200、进度 123s
  const env1 = createAndroidEnv(tracks, storage)
  env1.S.queuePaths = tracks.map((t) => t.path)
  env1.S.cur = 1200
  env1.S.pos = 123
  env1.ctx.savePlayerSession()

  assert.equal(storage.writeCount('player:queue'), 1)
  assert.ok(storage.getItem('player:session'))
  assert.ok(storage.getItem('player:queue'))
  assert.ok(storage.getItem('player:pos'))

  // 2. 切歌（queueNext）：只更新 player:session，不重写 player:queue
  env1.ctx.queueNext(1)
  assert.equal(env1.S.cur, 1201)
  assert.equal(storage.writeCount('player:queue'), 1, 'Android 切歌不应重写 player:queue')
  env1.ctx.queueNext(-1)
  assert.equal(env1.S.cur, 1200)
  assert.equal(storage.writeCount('player:queue'), 1)
  env1.S.pos = 123
  env1.ctx.savePlayerSession(true)

  // 3. 模拟重启恢复
  const env2 = createAndroidEnv(tracks, storage)
  env2.ctx.restorePlayerSession()
  assert.equal(env2.S.queuePaths.length, 2000, 'Android 应 100% 恢复全部 2,000 首')
  assert.equal(env2.S.cur, 1200, 'Android 应精准恢复到第 1200 首')
  assert.equal(env2.S.pos, 123)

  // 4. 通过真实 events/player.js 处理 data-q-clear
  const clearEvent = {
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === '[data-q-clear]' ? {} : null),
      classList: { contains: () => false },
    },
  }
  env2.ctx.handleSheetQueueSourceClick(clearEvent)
  assert.equal(env2.S.queuePaths.length, 0)
  assert.equal(storage.getItem('player:session'), null)
  assert.equal(storage.getItem('player:queue'), null)
  assert.equal(storage.getItem('player:pos'), null)

  // 清空后重启应为空队列
  const env3 = createAndroidEnv(tracks, storage)
  env3.ctx.restorePlayerSession()
  assert.equal(env3.S.queuePaths.length, 0)
  assert.equal(env3.S.cur, -1)

  // 5. 通过真实 events/player.js 处理 data-q-rm 删除最后 1 首
  env3.S.queuePaths = [tracks[9].path]
  env3.S.cur = 0
  env3.ctx.savePlayerSession()
  assert.ok(storage.getItem('player:session'))

  const rmEvent = {
    stopPropagation() {},
    target: {
      closest: (sel) => (sel === '[data-q-rm]' ? { dataset: { qRm: '0' } } : null),
      classList: { contains: () => false },
    },
  }
  env3.ctx.handleSheetQueueSourceClick(rmEvent)
  assert.equal(env3.S.queuePaths.length, 0)
  assert.equal(storage.getItem('player:session'), null)
  assert.equal(storage.getItem('player:queue'), null)
  assert.equal(storage.getItem('player:pos'), null)
})
