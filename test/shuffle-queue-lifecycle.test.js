'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.join(__dirname, '..')
const MusicPlayRandom = require('../lib/random')

function makeTracks(prefix, n) {
  return Array.from({ length: n }, (_, i) => ({
    path: `/${prefix}/track-${i}.mp3`,
    title: `Track ${prefix}-${i}`,
    artist: `Artist ${i}`,
    duration: 180 + i,
    _idx: i,
    loudnessMeasured: false,
  }))
}

function makeLocalStorage() {
  const map = new Map()
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) { map.set(k, String(v)) },
    removeItem(k) { map.delete(k) },
    clear() { map.clear() },
    _map: map,
  }
}

/**
 * 加载 Android 真实前端模块（state.js / random.js / queue.js / playback.js / store.js 部分）
 * 到独立的 vm 上下文中，验证真实生产代码的队列生命周期与随机牌组行为。
 */
function createAndroidHarness(tracks) {
  const storage = makeLocalStorage()
  const playedLog = []
  const prefetchedPaths = []
  let openSheetRefreshes = 0

  const sandbox = {
    window: null,
    globalThis: null,
    localStorage: storage,
    document: {
      documentElement: { style: { setProperty() {} } },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    $: () => ({
      style: { setProperty() {} },
      classList: { add() {}, remove() {}, toggle() {} },
      querySelector: () => null,
      textContent: '',
      value: '',
      innerHTML: '',
    }),
    paintNpFav: () => {},
    loadCover: () => {},
    coverFor: () => {},
    setCoverBg: () => {},
    extractAmbientColor: () => {},
    safeCssUrl: () => '',
    syncSystemBars: () => {},
    A: {
      playEx(p) { playedLog.push(p) },
      pause() {},
      isPlaying: () => false,
    },
    fmt: (s) => String(s || 0),
    toast: () => {},
    pushRecent: () => {},
    incPlayCount: () => {},
    getPlayCount: (p) => sandbox._playCounts.get(p) || 0,
    applyCurrentTrackGain: () => {},
    showMini: () => {},
    loadLyrics: () => {},
    paintPlayIcon: () => {},
    updatePlayingRowInPlace: () => {},
    syncLyric: () => {},
    sheetDlg: () => ({ open: true, innerHTML: '' }),
    sheetHtml: () => { openSheetRefreshes++; return '<div>sheet</div>' },
    trackByPath: (p) => sandbox.MP.state.tracks.find((t) => t.path === p) || null,
    prefetchNextTrackLoudnessMobile: () => {
      const st = sandbox.MP.state
      if (!st.queuePaths.length || st.cur < 0) return
      const nextIdx = (st.cur + 1) % st.queuePaths.length
      prefetchedPaths.push(st.queuePaths[nextIdx])
    },
    setTimeout,
    clearTimeout,
    console,
    Math,
    Set,
    Map,
    Array,
    Object,
    JSON,
    Number,
    String,
    Boolean,
    _playCounts: new Map(),
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.createContext(sandbox)
  for (const rel of [
    'android/app/assets/js/random.js',
    'android/app/assets/js/core/state.js',
    'android/app/assets/js/player/playback.js',
    'android/app/assets/js/player/queue.js',
  ]) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    vm.runInContext(code, sandbox, { filename: rel })
  }
  sandbox.MP.state.tracks = tracks
  return {
    ctx: sandbox,
    S: sandbox.MP.state,
    storage,
    playedLog,
    prefetchedPaths,
    getOpenSheetRefreshes: () => openSheetRefreshes,
  }
}

/**
 * 加载 Desktop 真实 renderer/js/player/queue.js（将 ES module 语法转为可注入依赖的函数），
 * 兼容 CI Node 20（package.json 未声明 type: module）。
 */
function createDesktopHarness(tracks) {
  const storage = makeLocalStorage()
  const playedLog = []
  const prefetchedPaths = []
  let patchQueueListCalls = 0
  let patchQueueModeCalls = 0
  let patchQueueActiveCalls = 0
  const playCounts = new Map()

  const state = {
    tracks: tracks.slice(),
    cur: -1,
    queuePaths: [],
    originalQueuePaths: [],
    qPos: -1,
    hist: [],
    mode: 'loop',
    vol: 1,
    muted: false,
    lines: [],
    activeIdx: -1,
    lastUserScrollAt: 0,
    offsetMs: 0,
    sheetKind: '',
    normEnabled: true,
    randomStrategy: 'no-repeat',
    shufflePlayed: new Set(),
    shownTracks: [],
    lpMiniOpen: false,
  }

  const audio = {
    src: '',
    volume: 1,
    muted: false,
    paused: false,
    currentTime: 0,
    duration: 200,
    play: () => Promise.resolve(),
    pause: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  const deps = {
    $: () => ({
      textContent: '',
      value: '',
      style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {} },
      querySelector: () => null,
      innerHTML: '',
    }),
    $$: () => [],
    ICON_PAUSE: '',
    ICON_PLAY: '',
    MODE_ICONS: { loop: '#l', shuffle: '#s', one: '#o' },
    audio,
    cleanTitle: (s) => String(s || ''),
    fmt: (s) => String(s || 0),
    safeCssUrl: () => '',
    toFileUrl: (p) => `file://${p}`,
    getTrackByPath: (p) => state.tracks.find((t) => t.path === p),
    getTrackIndex: (p) => state.tracks.findIndex((t) => t.path === p),
    state,
    getOffset: () => 0,
    getPlayCount: (p) => playCounts.get(p) || 0,
    getRecent: () => [],
    incPlayCount: () => {},
    isFav: () => false,
    pushRecent: (t) => { playedLog.push(t.path) },
    setOffset: () => {},
    toast: () => {},
    extractAmbientColor: () => {},
    loadCover: () => {},
    setCover: () => {},
    stopPreview: () => {},
    analyzeTrackLoudness: () => Promise.resolve(),
    applyCurrentTrackGain: () => {},
    prefetchNextTrackLoudness: () => {
      if (!state.queuePaths.length || state.qPos < 0) return
      const nextIdx = (state.qPos + 1) % state.queuePaths.length
      prefetchedPaths.push(state.queuePaths[nextIdx])
    },
    measureLeadSilence: () => Promise.resolve(null),
    renderLpMiniPanel: () => {},
    renderLyrics: () => {},
    syncLyrics: () => {},
    updateOffsetChip: () => {},
    patchQueueActive: () => { patchQueueActiveCalls++ },
    patchQueueCount: () => {},
    patchQueueInsert: () => { patchQueueListCalls++ },
    patchQueueList: () => { patchQueueListCalls++ },
    patchQueueMode: () => { patchQueueModeCalls++ },
  }

  let src = fs.readFileSync(path.join(ROOT, 'renderer/js/player/queue.js'), 'utf8')
  src = src.replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '')
  const exportedNames = []
  src = src.replace(/^export\s+(async\s+)?function\s+(\w+)/gm, (_, asyncKw, name) => {
    exportedNames.push(name)
    return `${asyncKw || ''}function ${name}`
  })
  src = src.replace(/^export\s+const\s+(\w+)/gm, (_, name) => {
    exportedNames.push(name)
    return `const ${name}`
  })

  const sandbox = {
    ...deps,
    localStorage: storage,
    MusicPlayRandom,
    window: { api: { lyrics: () => Promise.resolve(null), autoLyric: () => Promise.resolve(null) } },
    document: { documentElement: { style: { setProperty() {} } } },
    setTimeout: (fn, ms) => { if (ms === 2000) fn(); return 0 },
    clearTimeout: () => {},
    console,
    Math,
    Set,
    Map,
    Array,
    Object,
    JSON,
    Number,
    String,
    Boolean,
    Date,
    Promise,
  }
  vm.createContext(sandbox)
  const mod = vm.runInContext(`${src}\n;({ ${exportedNames.join(', ')} })`, sandbox, {
    filename: 'renderer/js/player/queue.js',
  })

  return {
    mod,
    state,
    storage,
    playedLog,
    prefetchedPaths,
    playCounts,
    getPatchQueueListCalls: () => patchQueueListCalls,
    getPatchQueueModeCalls: () => patchQueueModeCalls,
    getPatchQueueActiveCalls: () => patchQueueActiveCalls,
  }
}

test('Android 生命周期：Shuffle All 单次洗牌、index 0 起播、首次 Next 到 index 1、切队列清空历史', () => {
  const tracksA = makeTracks('A', 6)
  const tracksB = makeTracks('B', 4)
  const h = createAndroidHarness(tracksA.concat(tracksB))
  const { ctx, S, playedLog, prefetchedPaths } = h

  // 1. playShuffleAll：不双重洗牌，queuePaths 确定性且 cur === 0
  S.tracks = tracksA
  ctx.playShuffleAll()
  assert.equal(S.mode, 'shuffle')
  assert.equal(S.cur, 0)
  assert.equal(S.queuePaths.length, 6)
  assert.deepEqual([...S.originalQueuePaths], tracksA.map((t) => t.path))
  assert.deepEqual([...S.queuePaths].sort(), tracksA.map((t) => t.path).sort())
  assert.equal(playedLog[0], S.queuePaths[0])
  assert.equal(prefetchedPaths[prefetchedPaths.length - 1], S.queuePaths[1], '响度预取应命中随机牌组下一首')

  const expectedDeck = [...S.queuePaths]
  // 2. 首次 Next 精准跳到 index 1，Prev 回到 index 0
  ctx.queueNext(1, false)
  assert.equal(S.cur, 1)
  assert.equal(playedLog[playedLog.length - 1], expectedDeck[1])
  ctx.queueNext(-1, false)
  assert.equal(S.cur, 0)
  assert.equal(playedLog[playedLog.length - 1], expectedDeck[0])

  // 3. 人工注入残留 hist / shufflePlayed，切换队列必须彻底清空
  S.hist = [0, 5]
  S.shufflePlayed.add(tracksA[0].path)
  S.tracks = tracksA.concat(tracksB)
  ctx.playAt(tracksB, 2)
  assert.deepEqual([...S.hist], [], '替换队列后必须清空 hist')
  assert.equal(S.shufflePlayed.size, 0, '替换队列后必须清空 shufflePlayed')
  assert.equal(S.cur, 0)
  assert.equal(S.queuePaths[0], tracksB[2].path, 'shuffle 模式下点击曲目应固定在下标 0')
  assert.deepEqual([...S.originalQueuePaths], tracksB.map((t) => t.path))

  // 4. 在新队列按 Prev 不会跳回旧队列下标
  ctx.queueNext(-1, false)
  assert.equal(S.cur, 3)
  assert.ok(tracksB.some((t) => t.path === S.queuePaths[S.cur]))
})

test('Android 生命周期：开关随机恢复原序、回绕防首尾撞车、Play Next 与会话兼容恢复', () => {
  const tracks = makeTracks('M', 5)
  const h = createAndroidHarness(tracks)
  const { ctx, S, storage } = h

  // 顺序起播第 2 首
  ctx.playAt(tracks, 2)
  assert.equal(S.mode, 'loop')
  assert.equal(S.cur, 2)
  assert.deepEqual([...S.queuePaths], tracks.map((t) => t.path))

  // 切入随机：当前曲目固定在下标 0
  ctx.setPlayMode('shuffle')
  assert.equal(S.cur, 0)
  assert.equal(S.queuePaths[0], tracks[2].path)
  assert.deepEqual([...S.originalQueuePaths], tracks.map((t) => t.path))

  // Play Next 插入一首已在队列中的曲目：插到 cur+1 并在下次 Next 立即播放
  const target = tracks[4]
  ctx.playNextInsert(target)
  assert.equal(S.queuePaths[1], target.path)
  ctx.queueNext(1, false)
  assert.equal(S.cur, 1)
  assert.equal(S.queuePaths[S.cur], target.path)

  // 回绕到下一轮：新首项不能等于上一轮尾曲
  S.cur = S.queuePaths.length - 1
  const tailPath = S.queuePaths[S.cur]
  ctx.queueNext(1, true)
  assert.equal(S.cur, 0)
  assert.notEqual(S.queuePaths[0], tailPath, '跨轮回绕首项不能与上一轮尾曲相同')

  // 关闭随机：恢复原始顺序并对齐当前曲目
  const curPlayingPath = S.queuePaths[S.cur]
  ctx.setPlayMode('loop')
  assert.deepEqual([...S.queuePaths], tracks.map((t) => t.path))
  assert.equal(S.queuePaths[S.cur], curPlayingPath)

  // 会话恢复兼容：旧格式（无 origQ）与新格式（含 origQ）都能干净恢复
  storage.setItem('player:session', JSON.stringify({
    q: [tracks[3].path, tracks[1].path],
    cur: 1,
    path: tracks[1].path,
  }))
  S._sessionRestored = false
  S.queuePaths = []
  S.originalQueuePaths = []
  S.hist = [9]
  ctx.restorePlayerSession()
  assert.deepEqual([...S.queuePaths], [tracks[3].path, tracks[1].path])
  assert.deepEqual([...S.originalQueuePaths], [tracks[3].path, tracks[1].path])
  assert.equal(S.cur, 1)
  assert.deepEqual([...S.hist], [])
})

test('Desktop 生命周期：与 Android 保持一致的牌组生成、开关随机、Play Next、策略切换、回绕与会话恢复', async () => {
  const tracksA = makeTracks('D', 6).map((t) => ({ ...t, loudnessMeasured: true }))
  const tracksB = makeTracks('E', 4).map((t) => ({ ...t, loudnessMeasured: true }))
  const h = createDesktopHarness(tracksA.concat(tracksB))
  const { mod, state, storage, prefetchedPaths } = h

  // 1. 模拟 data-list-shuffle：先设 shuffle(skipRebuild) 再 replaceQueue(randomStart)
  mod.setPlayMode('shuffle', { skipRebuild: true })
  mod.replaceQueue(tracksA.map((t) => t.path), { randomStart: true })
  assert.equal(state.qPos, 0)
  assert.equal(state.queuePaths.length, 6)
  assert.deepEqual([...state.originalQueuePaths], tracksA.map((t) => t.path))
  assert.deepEqual([...state.queuePaths].sort(), tracksA.map((t) => t.path).sort())

  const deck = [...state.queuePaths]
  // 首次 Next 到 index 1，响度预取对应 index 2
  mod.stepQueue(1, false)
  assert.equal(state.qPos, 1)
  assert.equal(state.queuePaths[state.qPos], deck[1])
  assert.equal(prefetchedPaths[prefetchedPaths.length - 1], deck[2])

  // Prev 回到 index 0
  mod.stepQueue(-1, false)
  assert.equal(state.qPos, 0)
  assert.equal(state.queuePaths[state.qPos], deck[0])

  // 2. 切换随机策略（rare-first）：保留当前曲目在下标 0 并按新策略重建牌组
  const curBeforeStrat = state.queuePaths[state.qPos]
  state.randomStrategy = 'rare-first'
  tracksA.forEach((t, idx) => h.playCounts.set(t.path, idx * 10))
  state.sheetKind = 'queue'
  mod.rebuildShuffleDeckForCurrentTrack()
  assert.equal(state.qPos, 0)
  assert.equal(state.queuePaths[0], curBeforeStrat)
  assert.ok(h.getPatchQueueListCalls() >= 1, '队列抽屉打开时应定点刷新列表而不重建对话框')

  // 3. Play Next 在随机模式下插入当前曲目之后并同步 originalQueuePaths（新曲目）
  const externalTrack = tracksB[0]
  mod.playNextInsert(externalTrack)
  assert.equal(state.queuePaths[1], externalTrack.path)
  assert.ok(state.originalQueuePaths.includes(externalTrack.path))
  mod.stepQueue(1, false)
  assert.equal(state.queuePaths[state.qPos], externalTrack.path)

  // 4. 切回顺序循环：恢复原序（包含新插入的 externalTrack），当前曲目保持高亮
  const activeBeforeOff = state.queuePaths[state.qPos]
  mod.setPlayMode('loop')
  assert.equal(state.queuePaths[state.qPos], activeBeforeOff)
  assert.deepEqual([...state.queuePaths], [...state.originalQueuePaths])

  // 5. 替换队列清空 hist 和 shufflePlayed
  state.hist = [0, 3]
  state.shufflePlayed.add(tracksA[0].path)
  mod.setPlayMode('shuffle', { skipRebuild: true })
  mod.replaceQueue(tracksB.map((t) => t.path), { startIndex: 1 })
  assert.deepEqual([...state.hist], [])
  assert.equal(state.shufflePlayed.size, 0)
  assert.equal(state.qPos, 0)
  assert.equal(state.queuePaths[0], tracksB[1].path)

  // 6. 跨轮回绕：新首项 != 上一轮尾曲
  state.qPos = state.queuePaths.length - 1
  const tail = state.queuePaths[state.qPos]
  mod.stepQueue(1, true)
  assert.equal(state.qPos, 0)
  assert.notEqual(state.queuePaths[0], tail)

  // 7. 会话保存含 originalQueue，旧格式恢复也兼容
  mod.savePlayerSession(false)
  const saved = JSON.parse(storage.getItem('desk:session'))
  assert.ok(Array.isArray(saved.originalQueue))
  assert.deepEqual(saved.originalQueue, [...state.originalQueuePaths])

  // 旧格式（无 originalQueue）
  storage.setItem('desk:session', JSON.stringify({
    queue: [tracksB[2].path, tracksB[0].path],
    qPos: 1,
    path: tracksB[0].path,
    mode: 'shuffle',
  }))
  state.cur = -1
  state.queuePaths = []
  state.originalQueuePaths = []
  await mod.restorePlayerSession()
  assert.deepEqual([...state.queuePaths], [tracksB[2].path, tracksB[0].path])
  assert.deepEqual([...state.originalQueuePaths], [tracksB[2].path, tracksB[0].path])
  assert.equal(state.qPos, 1)
  assert.equal(state.mode, 'shuffle')
})

test('接线守门：Android 已消除 playShuffleAll / data-plshuffle / data-list-shuffle 的双重洗牌', () => {
  const androidQueue = fs.readFileSync(path.join(ROOT, 'android/app/assets/js/player/queue.js'), 'utf8')
  const androidLibrary = fs.readFileSync(path.join(ROOT, 'android/app/assets/js/events/library.js'), 'utf8')
  const androidSettings = fs.readFileSync(path.join(ROOT, 'android/app/assets/js/events/settings.js'), 'utf8')

  assert.doesNotMatch(androidQueue, /\bshuffled\s*\(/, 'Android queue.js 不应保留预洗牌 shuffled()')
  assert.doesNotMatch(androidLibrary, /\bshuffled\s*\(/, 'Android events/library.js 不应预洗牌')
  assert.doesNotMatch(androidSettings, /\bshuffled\s*\(/, 'Android events/settings.js 不应预洗牌')
})

test('patchQueueInsert（摘自 PR #41）：在已打开队列抽屉中增量移动/插入行而不重建 #qListBox.innerHTML', () => {
  const sheetSrc = fs.readFileSync(path.join(ROOT, 'renderer/js/views/sheet.js'), 'utf8')
  const start = sheetSrc.indexOf('export function patchQueueInsert(')
  const end = sheetSrc.indexOf('export function renderSheetDialog(', start)
  assert.ok(start >= 0 && end > start, 'sheet.js 应导出 patchQueueInsert')
  const fnSrc = sheetSrc.slice(start, end).replace('export function patchQueueInsert', 'function patchQueueInsert')

  const makeRow = (idx, pathStr) => {
    const attrs = new Map([['data-q-jump', String(idx)], ['data-path', pathStr]])
    const el = {
      tagName: 'DIV',
      attrs,
      parentNode: null,
      children: [],
      removed: false,
      getAttribute: (k) => attrs.get(k) || null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      remove() {
        this.removed = true
        if (!this.parentNode) return
        const i = this.parentNode.children.indexOf(this)
        if (i >= 0) this.parentNode.children.splice(i, 1)
        this.parentNode = null
      },
      querySelector: () => null,
    }
    return el
  }

  let boxInnerSets = 0
  const rows = [makeRow(0, '/a.mp3'), makeRow(1, '/b.mp3'), makeRow(2, '/c.mp3')]
  const box = {
    children: rows,
    querySelector(sel) {
      const m = sel.match(/\[data-q-jump="(\d+)"\]/)
      if (m) return this.children.find((c) => c.getAttribute('data-q-jump') === m[1]) || null
      return null
    },
    insertBefore(node, ref) {
      node.parentNode = this
      const i = ref ? this.children.indexOf(ref) : -1
      if (i < 0) this.children.push(node)
      else this.children.splice(i, 0, node)
    },
    set innerHTML(_) { boxInnerSets++ },
    get innerHTML() { return '' },
  }
  rows.forEach((r) => { r.parentNode = box })

  let reindexCall = null
  const sandbox = {
    state: { sheetKind: 'queue', queuePaths: ['/a.mp3', '/c.mp3', '/b.mp3'], qPos: 0 },
    audio: { paused: false },
    _queueMountedOffset: 3,
    _queueReindexToken: 0,
    document: { getElementById: (id) => (id === 'qListBox' ? box : null), createElement: () => ({ innerHTML: '', querySelector: () => makeRow(99, '/new.mp3') }) },
    patchQueueCount: () => {},
    patchQueueActive: () => {},
    getQueueChunkToken: () => 1,
    queueItemHtml: (p, i) => `<div class="q-item" data-q-jump="${i}" data-path="${p}"></div>`,
    reindexQueueSiblings: (startSib, fromIdx) => { reindexCall = { startPath: startSib.getAttribute('data-path'), fromIdx } },
  }
  vm.createContext(sandbox)
  vm.runInContext(fnSrc + '\nthis._fn = patchQueueInsert', sandbox)
  sandbox._fn('/c.mp3', 2, 1)

  assert.equal(boxInnerSets, 0, '不得重写 #qListBox.innerHTML')
  assert.deepEqual(box.children.map((r) => r.getAttribute('data-path')), ['/a.mp3', '/c.mp3', '/b.mp3'])
  assert.deepEqual(reindexCall, { startPath: '/c.mp3', fromIdx: 1 })
})
