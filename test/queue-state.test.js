'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const queueState = require('../lib/queue-state')

const ROOT = path.join(__dirname, '..')

function makeTracks(names) {
  return names.map((n, i) => ({
    path: `/music/${n}.mp3`,
    title: n,
    artist: 'Artist',
    duration: 180 + i,
  }))
}

/* ==================== 1. 纯函数单测：lib/queue-state.js ==================== */

test('导出接口：所有队列状态转换函数与常量可用', () => {
  assert.equal(queueState.DEFAULT_MAX_HIST, 200)
  for (const fn of [
    'clearQueue',
    'replaceQueue',
    'pushHistory',
    'insertPlayNext',
    'removeAt',
    'pruneQueue',
    'removePath',
    'resolveStep',
  ]) {
    assert.equal(typeof queueState[fn], 'function', `缺少导出 ${fn}`)
  }
})

test('pushHistory：仅保存非空路径字符串并遵守容量上限（200 / 300）', () => {
  let hist = []
  hist = queueState.pushHistory(hist, '/a.mp3', 3)
  hist = queueState.pushHistory(hist, 123, 3) // 非字符串忽略
  hist = queueState.pushHistory(hist, '', 3)  // 空串忽略
  hist = queueState.pushHistory(hist, '/b.mp3', 3)
  hist = queueState.pushHistory(hist, '/c.mp3', 3)
  hist = queueState.pushHistory(hist, '/d.mp3', 3)
  assert.deepEqual(hist, ['/b.mp3', '/c.mp3', '/d.mp3'])

  let deskHist = []
  for (let i = 0; i < 210; i++) deskHist = queueState.pushHistory(deskHist, `/t${i}.mp3`, 200)
  assert.equal(deskHist.length, 200)
  assert.equal(deskHist[0], '/t10.mp3')
  assert.equal(deskHist[199], '/t209.mp3')

  let mobHist = []
  for (let i = 0; i < 310; i++) mobHist = queueState.pushHistory(mobHist, `/m${i}.mp3`, 300)
  assert.equal(mobHist.length, 300)
  assert.equal(mobHist[0], '/m10.mp3')
  assert.equal(mobHist[299], '/m309.mp3')
})

test('随机播放移除下标 0 后，上一首仍精准回到真实上一曲路径而非错位邻居', () => {
  const q = ['/a.mp3', '/b.mp3', '/c.mp3', '/d.mp3']
  const valid = new Set(q)

  // 从 /b.mp3 (idx=1) 随机前进到 /d.mp3 (idx=3)
  const fwd = queueState.resolveStep({
    queuePaths: q,
    pos: 1,
    hist: [],
    mode: 'shuffle',
    delta: 1,
    isValidPath: (p) => valid.has(p),
    pickShuffleIndex: () => 3,
  })
  assert.equal(fwd.action, 'play')
  assert.equal(fwd.pos, 3)
  assert.equal(fwd.path, '/d.mp3')
  assert.deepEqual(fwd.hist, ['/b.mp3'])

  // 移除下标 0 (/a.mp3)：队列变为 [/b.mp3, /c.mp3, /d.mp3]，当前游标从 3 -> 2
  const rm = queueState.removeAt({
    queuePaths: q,
    pos: fwd.pos,
    hist: fwd.hist,
    index: 0,
  })
  assert.equal(rm.removed, true)
  assert.equal(rm.wasCurrent, false)
  assert.deepEqual(rm.queuePaths, ['/b.mp3', '/c.mp3', '/d.mp3'])
  assert.equal(rm.pos, 2)
  assert.deepEqual(rm.hist, ['/b.mp3'])

  // 点击上一首：应回到 /b.mp3 的新下标 0（旧实现按原始下标 1 会错播 /c.mp3）
  const back = queueState.resolveStep({
    queuePaths: rm.queuePaths,
    pos: rm.pos,
    hist: rm.hist,
    mode: 'shuffle',
    delta: -1,
    isValidPath: (p) => valid.has(p),
  })
  assert.equal(back.action, 'play')
  assert.equal(back.pos, 0)
  assert.equal(back.path, '/b.mp3')
  assert.deepEqual(back.hist, [])
})

test('insertPlayNext 重排后，随机播放上一首仍准确回到原路径的新槽位', () => {
  const q = ['/a.mp3', '/b.mp3', '/c.mp3', '/d.mp3']
  const valid = new Set(q)

  // 从 /a.mp3 (idx=0) 随机切到 /d.mp3 (idx=3)
  const fwd = queueState.resolveStep({
    queuePaths: q,
    pos: 0,
    hist: [],
    mode: 'shuffle',
    delta: 1,
    isValidPath: (p) => valid.has(p),
    pickShuffleIndex: () => 3,
  })
  assert.equal(fwd.pos, 3)
  assert.deepEqual(fwd.hist, ['/a.mp3'])

  // 把 /a.mp3 设为下一首播放：队列变为 [/b.mp3, /c.mp3, /d.mp3, /a.mp3]，当前 /d.mp3 游标 2
  const ins = queueState.insertPlayNext({
    queuePaths: q,
    pos: fwd.pos,
    hist: fwd.hist,
    path: '/a.mp3',
  })
  assert.equal(ins.action, 'inserted')
  assert.deepEqual(ins.queuePaths, ['/b.mp3', '/c.mp3', '/d.mp3', '/a.mp3'])
  assert.equal(ins.pos, 2)
  assert.deepEqual(ins.hist, ['/a.mp3'])

  // 按上一首：精准跳到 /a.mp3 的新槽位 3
  const back = queueState.resolveStep({
    queuePaths: ins.queuePaths,
    pos: ins.pos,
    hist: ins.hist,
    mode: 'shuffle',
    delta: -1,
    isValidPath: (p) => valid.has(p),
  })
  assert.equal(back.action, 'play')
  assert.equal(back.pos, 3)
  assert.equal(back.path, '/a.mp3')
})

test('随机回退跳过已被移除或已从曲库删除的历史路径，找到下一条有效历史', () => {
  const q = ['/a.mp3', '/b.mp3', '/c.mp3', '/d.mp3']
  const valid = new Set(['/a.mp3', '/d.mp3']) // /b.mp3 已从曲库删除，/x.mp3 不在队列中

  const back = queueState.resolveStep({
    queuePaths: q,
    pos: 3,
    hist: ['/a.mp3', '/b.mp3', '/x.mp3'],
    mode: 'shuffle',
    delta: -1,
    isValidPath: (p) => valid.has(p),
  })
  assert.equal(back.action, 'play')
  assert.equal(back.pos, 0)
  assert.equal(back.path, '/a.mp3')
  assert.deepEqual(back.hist, [])
})

test('clearQueue 与 replaceQueue 清空随机历史栈', () => {
  const cleared = queueState.clearQueue()
  assert.deepEqual(cleared, { queuePaths: [], pos: -1, hist: [] })

  const replaced = queueState.replaceQueue(['/x.mp3', '/y.mp3'], 1)
  assert.deepEqual(replaced, { queuePaths: ['/x.mp3', '/y.mp3'], pos: 1, hist: [] })

  const emptyReplaced = queueState.replaceQueue([], 0)
  assert.deepEqual(emptyReplaced, { queuePaths: [], pos: -1, hist: [] })
})

test('removePath 与 pruneQueue：剪枝已删路径、保持游标对齐并清理历史', () => {
  const r1 = queueState.removePath({
    queuePaths: ['/a.mp3', '/b.mp3', '/c.mp3'],
    pos: 2,
    hist: ['/a.mp3', '/b.mp3'],
    path: '/a.mp3',
  })
  assert.equal(r1.changed, true)
  assert.equal(r1.wasCurrent, false)
  assert.deepEqual(r1.queuePaths, ['/b.mp3', '/c.mp3'])
  assert.equal(r1.pos, 1) // 仍指向 /c.mp3
  assert.deepEqual(r1.hist, ['/b.mp3'])

  // 删除正在播放的曲目
  const r2 = queueState.removePath({
    queuePaths: ['/b.mp3', '/c.mp3'],
    pos: 1,
    hist: ['/b.mp3', '/c.mp3'],
    path: '/c.mp3',
  })
  assert.equal(r2.changed, true)
  assert.equal(r2.wasCurrent, true)
  assert.deepEqual(r2.queuePaths, ['/b.mp3'])
  assert.equal(r2.pos, -1)
  assert.deepEqual(r2.hist, ['/b.mp3'])

  // 批量重扫剪枝
  const valid = new Set(['/b.mp3', '/d.mp3'])
  const p = queueState.pruneQueue({
    queuePaths: ['/a.mp3', '/b.mp3', '/c.mp3', '/d.mp3'],
    pos: 3,
    hist: ['/a.mp3', '/b.mp3', '/c.mp3'],
    isValidPath: (x) => valid.has(x),
  })
  assert.equal(p.changed, true)
  assert.equal(p.removedCount, 2)
  assert.equal(p.wasCurrent, false)
  assert.deepEqual(p.queuePaths, ['/b.mp3', '/d.mp3'])
  assert.equal(p.pos, 1) // 仍指向 /d.mp3
  assert.deepEqual(p.hist, ['/b.mp3'])
})

test('resolveStep 单趟跳过缺失曲目，全员缺失时最多检查 N 次并干净返回 empty', () => {
  // 顺序自动切歌跳过多个缺失曲目
  const q = ['/a.mp3', '/missing1.mp3', '/missing2.mp3', '/d.mp3']
  const valid = new Set(['/a.mp3', '/d.mp3'])
  const seq = queueState.resolveStep({
    queuePaths: q,
    pos: 0,
    hist: [],
    mode: 'loop',
    delta: 1,
    autoEnded: true,
    isValidPath: (p) => valid.has(p),
  })
  assert.equal(seq.action, 'play')
  assert.equal(seq.pos, 3)
  assert.equal(seq.path, '/d.mp3')

  // 随机自动切歌命中缺失候选时顺延到下一个有效曲目
  const shuf = queueState.resolveStep({
    queuePaths: q,
    pos: 0,
    hist: [],
    mode: 'shuffle',
    delta: 1,
    autoEnded: true,
    isValidPath: (p) => valid.has(p),
    pickShuffleIndex: () => 1, // /missing1.mp3
  })
  assert.equal(shuf.action, 'play')
  assert.equal(shuf.pos, 3)
  assert.equal(shuf.path, '/d.mp3')
  assert.deepEqual(shuf.hist, ['/a.mp3'])

  // 全部曲目缺失时单趟终止（不抛错、不死循环）
  let checks = 0
  const allMissing = queueState.resolveStep({
    queuePaths: ['/m1.mp3', '/m2.mp3', '/m3.mp3', '/m4.mp3'],
    pos: 1,
    hist: ['/m1.mp3'],
    mode: 'shuffle',
    delta: 1,
    autoEnded: true,
    isValidPath: () => { checks++; return false },
    pickShuffleIndex: () => 2,
  })
  assert.deepEqual(allMissing, { action: 'empty', pos: -1, path: null, hist: [] })
  assert.equal(checks, 4)
})

/* ==================== 2. Android 端模块联调验证 ==================== */

function createAndroidHarness(initialTracks) {
  let libraryTracks = initialTracks.slice()
  const played = []
  let pauseCalls = 0
  const store = new Map()

  const sandbox = {
    window: {},
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Number,
    String,
    Boolean,
    Object,
    Promise,
    setTimeout: () => 0,
    clearTimeout: () => {},
    localStorage: {
      get length() { return store.size },
      key: (i) => Array.from(store.keys())[i] || null,
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    A: {
      listAudio: () => JSON.stringify(libraryTracks),
      playEx: (p) => { played.push(p) },
      pause: () => { pauseCalls++ },
      removeFile: (p) => {
        libraryTracks = libraryTracks.filter((t) => t.path !== p)
        return JSON.stringify({ ok: true })
      },
    },
    S: {
      tracks: [],
      favs: new Set(),
      playlists: [],
      cur: -1,
      queuePaths: [],
      hist: [],
      mode: 'shuffle',
      shuffle: true,
      randomStrategy: 'no-repeat',
      shufflePlayed: new Set(),
      playing: false,
      _restoredNeedsPlay: false,
      _libDirty: false,
      sheet: { kind: '', arg: null },
      srcSwitch: { prevId: '' },
    },
    pushRecent: () => {},
    incPlayCount: () => {},
    getPlayCount: () => 0,
    getRecentPaths: () => [],
    applyCurrentTrackGain: () => {},
    prefetchNextTrackLoudnessMobile: () => {},
    showMini: () => {},
    loadLyrics: () => {},
    paintPlayIcon: () => {},
    savePlayerSession: () => {},
    updatePlayingRowInPlace: () => {},
    saveFavs: () => {},
    savePlaylists: () => {},
    storageOK: () => true,
    askStorage: () => {},
    toast: () => {},
    render: () => {},
    closeSheet: () => {},
    sheetDlg: () => null,
    sheetHtml: () => '',
    diagLog: () => {},
    trackHay: () => '',
    grabBridge: () => {},
    restorePlayerSession: () => {},
    checkMediaStoreHint: () => {},
    openSheet: () => {},
    sheetOk: () => {},
    sheetPickPlaylist: () => {},
    restoreSourceOriginal: () => {},
    previewSourceCand: () => {},
    applySourceCand: () => {},
    searchSourceCands: () => {},
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox

  const ctx = vm.createContext(sandbox)
  for (const rel of [
    'android/app/assets/js/random.js',
    'android/app/assets/js/queue-state.js',
    'android/app/assets/js/library/scan.js',
    'android/app/assets/js/player/queue.js',
    'android/app/assets/js/events/player.js',
    'android/app/assets/js/views/sheets.js',
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel })
  }

  ctx.loadLibrary()

  return {
    ctx,
    get played() { return played },
    get pauseCalls() { return pauseCalls },
    setLibraryTracks(next) { libraryTracks = next.slice() },
  }
}

test('Android 联调：确定性随机牌组下移除下标 0 与 playNextInsert 保持上一首准确，deleteTrackNow 与重扫自动剪枝，queueNext 跳过缺失曲目', () => {
  const tracks = makeTracks(['s0', 's1', 's2', 's3'])
  const h = createAndroidHarness(tracks)
  const { ctx } = h

  // 播放列表 s0..s3，从 s1 (idx=1) 开始；shuffle 模式下构建确定性牌组并将 s1 固定在下标 0
  ctx.playAt(tracks, 1)
  assert.equal(ctx.S.queuePaths[0], '/music/s1.mp3')
  assert.equal(ctx.S.cur, 0)
  const deck = Array.from(ctx.S.queuePaths)
  assert.equal(deck.length, 4)

  // queueNext(1) 线性前进到牌组下标 1
  ctx.queueNext(1, false)
  assert.equal(ctx.S.cur, 1)
  assert.equal(ctx.S.queuePaths[ctx.S.cur], deck[1])

  // 通过 [data-q-rm="0"] 移除下标 0 (s1)，queuePaths 与 originalQueuePaths 同步剪枝，游标对齐到下标 0 (原 deck[1])
  const fakeClickRm0 = {
    stopPropagation() {},
    target: {
      closest(sel) {
        return sel === '[data-q-rm]' ? { dataset: { qRm: '0' } } : null
      },
    },
  }
  ctx.handleSheetQueueSourceClick(fakeClickRm0)
  assert.deepEqual(Array.from(ctx.S.queuePaths), deck.slice(1))
  assert.equal(ctx.S.originalQueuePaths.includes('/music/s1.mp3'), false)
  assert.equal(ctx.S.cur, 0)
  assert.equal(ctx.S.queuePaths[ctx.S.cur], deck[1])

  // 前进到 deck[2] 后再按上一首，必须确定性回到 deck[1]
  ctx.queueNext(1, false)
  assert.equal(ctx.S.cur, 1)
  assert.equal(ctx.S.queuePaths[ctx.S.cur], deck[2])
  ctx.queueNext(-1, false)
  assert.equal(ctx.S.cur, 0)
  assert.equal(ctx.S.queuePaths[ctx.S.cur], deck[1])

  // playNextInsert 把 deck[3] 插到当前曲目之后 (下标 1)，queueNext(1) 立即播放它
  const targetTrack = tracks.find((x) => x.path === deck[3])
  ctx.playNextInsert(targetTrack)
  assert.deepEqual(Array.from(ctx.S.queuePaths), [deck[1], deck[3], deck[2]])
  assert.equal(ctx.S.cur, 0)
  ctx.queueNext(1, false)
  assert.equal(ctx.S.cur, 1)
  assert.equal(ctx.S.queuePaths[ctx.S.cur], deck[3])

  // deleteTrackNow 删除队列中的 deck[2] (下标 2)，队列与 originalQueuePaths 立即剪枝
  const delTrack = tracks.find((x) => x.path === deck[2])
  ctx.deleteTrackNow(delTrack)
  assert.deepEqual(Array.from(ctx.S.queuePaths), [deck[1], deck[3]])
  assert.equal(ctx.S.originalQueuePaths.includes(deck[2]), false)
  assert.equal(ctx.S.cur, 1)

  // 模拟外部删歌未重扫时 queueNext 自动跳过缺失曲目
  ctx.S.mode = 'loop'
  ctx.S.queuePaths = ['/music/s3.mp3', '/music/ghost.mp3', '/music/s1.mp3']
  ctx.S.cur = 0
  ctx.queueNext(1, true)
  assert.equal(ctx.S.cur, 2)
  assert.equal(ctx.S.queuePaths[ctx.S.cur], '/music/s1.mp3')

  // 全部曲目缺失时 queueNext 干净重置播放状态而不报错
  ctx.S.queuePaths = ['/music/ghost1.mp3', '/music/ghost2.mp3']
  ctx.S.cur = 0
  ctx.S.playing = true
  ctx.queueNext(1, true)
  assert.deepEqual(Array.from(ctx.S.queuePaths), [])
  assert.equal(ctx.S.cur, -1)
  assert.equal(ctx.S.playing, false)
  assert.ok(h.pauseCalls >= 1)
})

/* ==================== 3. Desktop 端模块联调验证 ==================== */

function loadDesktopModules(initialTracks) {
  let libraryTracks = initialTracks.slice()
  let pauseCalls = 0
  let removeAttrCalls = 0
  let nextShuffleIdx = 3

  const state = {
    tracks: initialTracks.slice(),
    cur: -1,
    queuePaths: [],
    qPos: -1,
    hist: [],
    mode: 'shuffle',
    vol: 1,
    muted: false,
    lines: [],
    activeIdx: -1,
    lastUserScrollAt: 0,
    offsetMs: 0,
    sheetKind: '',
    shownTracks: [],
    normEnabled: false,
    lpMiniOpen: false,
    root: '/music',
    libraryLoading: false,
    task: { active: false, kind: '', errors: [] },
  }

  let indexMap = new Map()
  const rebuildIndex = () => {
    indexMap = new Map()
    state.tracks.forEach((t, i) => { if (t && t.path) indexMap.set(t.path, i) })
  }
  rebuildIndex()

  const setTracks = (list) => {
    state.tracks = Array.isArray(list) ? list : []
    rebuildIndex()
  }
  const getTrackIndex = (p) => (indexMap.has(p) ? indexMap.get(p) : -1)
  const getTrackByPath = (p) => {
    const idx = getTrackIndex(p)
    return idx >= 0 ? state.tracks[idx] : undefined
  }

  const audio = {
    paused: false,
    currentTime: 0,
    duration: 180,
    src: '',
    play: () => Promise.resolve(),
    pause: () => { pauseCalls++; audio.paused = true },
    removeAttribute: () => { removeAttrCalls++; audio.src = '' },
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  const fakeEl = () => ({
    textContent: '',
    value: '0',
    innerHTML: '',
    classList: { toggle() {}, add() {}, remove() {} },
    style: { setProperty() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    setAttribute() {},
  })

  const windowObj = {
    api: {
      lyrics: async () => ({ source: 'none', lines: [] }),
      autoLyric: async () => ({ ok: false }),
      remove: async (p) => {
        libraryTracks = libraryTracks.filter((t) => t.path !== p)
        return { ok: true }
      },
      scan: async () => ({ tracks: libraryTracks.slice(), root: '/music' }),
    },
  }

  function evalEsm(rel, mocks) {
    let src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    src = src.replace(/^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*$/gm, (_, names, spec) => {
      const cleaned = names.replace(/\s+as\s+/g, ': ')
      return `const {${cleaned}} = __mocks[${JSON.stringify(spec)}];`
    })
    const exported = []
    src = src.replace(/^export\s+async\s+function\s+(\w+)/gm, (_, name) => {
      exported.push(name)
      return `async function ${name}`
    })
    src = src.replace(/^export\s+function\s+(\w+)/gm, (_, name) => {
      exported.push(name)
      return `function ${name}`
    })
    src = src.replace(/^export\s+(const|let)\s+(\w+)/gm, (_, kw, name) => {
      exported.push(name)
      return `${kw} ${name}`
    })
    const footer = `\nreturn { ${exported.join(', ')} };`
    const fn = new Function(
      '__mocks',
      'MusicPlayQueueState',
      'window',
      'document',
      'localStorage',
      'location',
      src + footer,
    )
    const ls = new Map()
    return fn(
      mocks,
      queueState,
      windowObj,
      { documentElement: { style: { setProperty() {} } }, querySelector: () => null },
      {
        getItem: (k) => (ls.has(k) ? ls.get(k) : null),
        setItem: (k, v) => ls.set(k, String(v)),
      },
      { hash: '#/local' },
    )
  }

  const domMock = {
    $: () => fakeEl(),
    $$: () => [],
    ICON_PAUSE: '',
    ICON_PLAY: '',
    MODE_ICONS: { loop: '#r', shuffle: '#s', one: '#o' },
    audio,
    cleanTitle: (s) => s || '',
    fmt: () => '0:00',
    safeCssUrl: (u) => u || '',
    toFileUrl: (p) => 'file://' + p,
  }
  const stateMock = {
    state,
    setTracks,
    getTrackByPath,
    getTrackIndex,
    removeTrackByPath: (p) => {
      const i = state.tracks.findIndex((x) => x.path === p)
      if (i >= 0) state.tracks.splice(i, 1)
      setTracks(state.tracks)
    },
  }
  const storeMock = {
    FAV_DIR: '收藏',
    getPlayCount: () => 0,
    getOffset: () => 0,
    getRecent: () => [],
    incPlayCount: () => {},
    isFav: () => false,
    pushRecent: () => {},
    setOffset: () => {},
    favSet: () => new Set(),
    getPlaylists: () => [],
    saveFavSet: () => {},
    savePlaylists: () => {},
    saveRecent: () => {},
  }

  const queueMod = evalEsm('renderer/js/player/queue.js', {
    '../core/dom.js': domMock,
    '../core/state.js': stateMock,
    '../core/store.js': storeMock,
    '../core/ui.js': { toast: () => {} },
    '../core/theme.js': { extractAmbientColor: () => {} },
    '../library/cover.js': { loadCover: () => {}, setCover: () => {} },
    '../library/search.js': { stopPreview: () => {} },
    './audio.js': { analyzeTrackLoudness: async () => {}, applyCurrentTrackGain: () => {}, cancelPendingLoudness: () => {}, prefetchNextTrackLoudness: () => {} },
    './lyrics.js': { measureLeadSilence: async () => null, renderLpMiniPanel: () => {}, renderLyrics: () => {}, syncLyrics: () => {}, updateOffsetChip: () => {} },
    '../views/sheet.js': { patchQueueActive: () => {}, patchQueueCount: () => {}, patchQueueInsert: () => {}, patchQueueList: () => {}, patchQueueMode: () => {} },
    '../app.js': { pickNextShuffleIndex: () => nextShuffleIdx },
  })

  const scanMod = evalEsm('renderer/js/library/scan.js', {
    '../core/dom.js': domMock,
    '../core/state.js': stateMock,
    '../core/store.js': storeMock,
    '../core/ui.js': { askConfirm: async () => true, toast: () => {} },
    '../core/task.js': { finishTask: () => {}, recordTaskError: () => {}, startTask: () => {}, stepTask: () => {} },
    '../core/nav.js': { waitNavYield: async () => {} },
    './cover.js': { coverCache: new Map(), refreshVisibleCovers: () => {} },
    './health.js': { invalidateHealthCache: () => {}, refreshHealthViewInPlace: () => {} },
    './search.js': { updateHomeSearchBody: () => {} },
    '../player/queue.js': queueMod,
    '../views/lists.js': { currentListBaseTracks: () => state.tracks, favTracks: () => [], renderSidebar: () => {}, totalDurStr: () => '', updateListBody: () => {} },
    '../views/router.js': { render: () => {} },
  })

  return {
    state,
    queueMod,
    scanMod,
    setNextShuffleIdx: (v) => { nextShuffleIdx = v },
    setLibraryTracks: (next) => { libraryTracks = next.slice() },
    get pauseCalls() { return pauseCalls },
    get removeAttrCalls() { return removeAttrCalls },
  }
}

test('Desktop 联调：确定性牌组下 removeQueueItemAt(0) 与 playNextInsert 保持上一首准确，deleteTrack/rescan 剪枝，stepQueue 跳过缺失曲目', async () => {
  const tracks = makeTracks(['d0', 'd1', 'd2', 'd3'])
  const d = loadDesktopModules(tracks)

  // 初始化队列并从 d1 (idx=1) 线性前进到 d2 (idx=2)
  d.queueMod.replaceQueueState(tracks.map((t) => t.path), 1)
  d.queueMod.stepQueue(1, false)
  assert.equal(d.state.qPos, 2)
  assert.equal(d.state.queuePaths[d.state.qPos], '/music/d2.mp3')

  // 移除下标 0 (d0)，queuePaths 与 originalQueuePaths 同步剪枝，游标调整到 1 (d2)，上一首回到 d1 (下标 0)
  const rm = d.queueMod.removeQueueItemAt(0)
  assert.equal(rm.removed, true)
  assert.equal(d.state.qPos, 1)
  assert.deepEqual(d.state.originalQueuePaths, ['/music/d1.mp3', '/music/d2.mp3', '/music/d3.mp3'])
  d.queueMod.stepQueue(-1, false)
  assert.equal(d.state.qPos, 0)
  assert.equal(d.state.queuePaths[d.state.qPos], '/music/d1.mp3')

  // playNextInsert(d3) 插到 d1 之后 (下标 1)，stepQueue(1) 立即播 d3
  d.queueMod.playNextInsert(tracks[3])
  assert.deepEqual(d.state.queuePaths, ['/music/d1.mp3', '/music/d3.mp3', '/music/d2.mp3'])
  assert.equal(d.state.qPos, 0)
  d.queueMod.stepQueue(1, false)
  assert.equal(d.state.qPos, 1)
  assert.equal(d.state.queuePaths[d.state.qPos], '/music/d3.mp3')

  // deleteTrack 删除 d2 (下标 2)，队列与 originalQueuePaths 立即剪枝
  await d.scanMod.deleteTrack(tracks[2])
  assert.deepEqual(d.state.queuePaths, ['/music/d1.mp3', '/music/d3.mp3'])
  assert.deepEqual(d.state.originalQueuePaths, ['/music/d1.mp3', '/music/d3.mp3'])
  assert.equal(d.state.qPos, 1)

  // 外部删除文件后 rescan 同步剪枝队列并保持当前曲目 d3 游标对齐 (1 -> 0)
  d.setLibraryTracks([tracks[3]]) // 仅保留 d3
  await d.scanMod.rescan(false)
  assert.deepEqual(d.state.queuePaths, ['/music/d3.mp3'])
  assert.deepEqual(d.state.originalQueuePaths, ['/music/d3.mp3'])
  assert.equal(d.state.qPos, 0)

  // stepQueue 遇到缺失曲目跳过不中断
  d.state.mode = 'loop'
  d.state.queuePaths = ['/music/d3.mp3', '/music/missing.mp3', '/music/d3.mp3']
  d.state.qPos = 0
  d.queueMod.stepQueue(1, true)
  assert.equal(d.state.qPos, 2)

  // 全部队列曲目均已失效时干净重置播放状态
  d.state.queuePaths = ['/music/missingA.mp3', '/music/missingB.mp3']
  d.state.qPos = 0
  d.queueMod.stepQueue(1, true)
  assert.deepEqual(d.state.queuePaths, [])
  assert.equal(d.state.qPos, -1)
  assert.equal(d.state.cur, -1)
  assert.ok(d.pauseCalls >= 1)
  assert.ok(d.removeAttrCalls >= 1)
})

/* ==================== 4. 资产同步与接线守门 ==================== */

test('Android 同步副本 assets/js/queue-state.js 与 lib/queue-state.js 逐字节一致', () => {
  const libBuf = fs.readFileSync(path.join(ROOT, 'lib', 'queue-state.js'))
  const androidBuf = fs.readFileSync(path.join(ROOT, 'android', 'app', 'assets', 'js', 'queue-state.js'))
  assert.equal(Buffer.compare(libBuf, androidBuf), 0, 'queue-state.js 必须逐字节一致')
})

test('接线守门：双端页面先加载 queue-state.js，双端队列模块不再压入原始数组下标', () => {
  const desktopHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8')
  const androidHtml = fs.readFileSync(path.join(ROOT, 'android', 'app', 'assets', 'index.html'), 'utf8')
  const deskQueue = fs.readFileSync(path.join(ROOT, 'renderer', 'js', 'player', 'queue.js'), 'utf8')
  const mobQueue = fs.readFileSync(path.join(ROOT, 'android', 'app', 'assets', 'js', 'player', 'queue.js'), 'utf8')

  const deskQsIdx = desktopHtml.indexOf('<script src="../lib/queue-state.js">')
  const deskAppIdx = desktopHtml.indexOf('<script type="module" src="js/app.js">')
  assert.ok(deskQsIdx > 0 && deskQsIdx < deskAppIdx, 'renderer/index.html 应在 app.js 之前加载 ../lib/queue-state.js')

  const mobQsIdx = androidHtml.indexOf('<script src="js/queue-state.js">')
  const mobQueueIdx = androidHtml.indexOf('<script src="js/player/queue.js">')
  assert.ok(mobQsIdx > 0 && mobQsIdx < mobQueueIdx, 'android/app/assets/index.html 应在 player/queue.js 之前加载 js/queue-state.js')

  assert.match(deskQueue, /MusicPlayQueueState/)
  assert.match(mobQueue, /MusicPlayQueueState/)
  assert.doesNotMatch(deskQueue, /state\.hist\.push\(\s*state\.qPos\s*\)/)
  assert.doesNotMatch(mobQueue, /S\.hist\.push\(\s*S\.cur\s*\)/)
})
