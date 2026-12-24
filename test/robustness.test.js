'use strict'
// 健壮性回归：针对外部审计清单里「缺少自动化测试」的几类边界
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { parseLrc } = require('../lib/lrc')
const { estimateFileGainDbSync, computeEffectiveGainDb } = require('../lib/loudness')
const { assertInsideLibrary, authorizeDir } = require('../lib/path-guard')

test('损坏/伪造的音频文件：响度测算不抛异常且返回 0dB 兜底', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-bad-'))
  try {
    const cases = [
      ['empty.mp3', Buffer.alloc(0)],
      ['short.mp3', Buffer.from('ID3')],
      ['garbage.mp3', Buffer.alloc(4096, 0xAB)],
      ['fake.mp3', Buffer.from('this is not audio at all'.repeat(100))],
    ]
    for (const [name, buf] of cases) {
      const f = path.join(dir, name)
      fs.writeFileSync(f, buf)
      const g = estimateFileGainDbSync(f)
      assert.equal(typeof g, 'number')
      assert.ok(Number.isFinite(g), name + ' 应返回有限数值')
      assert.ok(Math.abs(g) <= 8.5, name + ' 应被限幅在 ±8.5dB')
    }
    // 不存在的文件也不能抛
    assert.equal(typeof estimateFileGainDbSync(path.join(dir, 'nope.mp3')), 'number')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('错误 LRC / 异常时间戳：不抛异常，且非法行被丢弃', () => {
  assert.deepEqual(parseLrc(''), [])
  assert.deepEqual(parseLrc('[00:99.999]越界秒'), [{ t: 99999, text: '越界秒', pair: null }])
  assert.deepEqual(parseLrc('[abc:def]坏时间戳'), [])
  assert.deepEqual(parseLrc('[00:01.00][00:02.00][00:03.00]三时间戳').map(l => l.t), [1000, 2000, 3000])
  // 只有标签没有正文 → 丢弃
  assert.deepEqual(parseLrc('[00:01.00]\n[00:02.00]   '), [])
  // 乱序输入 → 输出按时间升序
  const out = parseLrc('[00:05.00]E\n[00:01.00]A\n[00:03.00]C')
  assert.deepEqual(out.map(l => l.text), ['A', 'C', 'E'])
})

test('路径校验：库外路径一律拒绝，库内路径放行（含 ../ 与符号链接变体）', () => {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-lib-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-out-'))
  try {
    authorizeDir(lib)
    const inside = path.join(lib, 'a.mp3')
    fs.writeFileSync(inside, 'x')
    const realpathSync = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync
    assert.equal(assertInsideLibrary(inside), realpathSync(inside))
    assert.throws(() => assertInsideLibrary(path.join(lib, '..', path.basename(outside), 'x.mp3')))
    assert.throws(() => assertInsideLibrary(path.join(outside, 'x.mp3')))
    // 指向库外的符号链接必须被拒绝（Windows 上创建失败则跳过该断言）
    // 注意：目标文件必须真实存在，否则 realpath 失败会退化成「看起来在库内」
    try {
      const target = path.join(outside, 'x.mp3')
      fs.writeFileSync(target, 'outside')
      const link = path.join(lib, 'link.mp3')
      fs.symlinkSync(target, link)
      assert.throws(() => assertInsideLibrary(link))
    } catch (e) {
      if (e && e.code !== 'EPERM' && e.code !== 'EACCES') throw e
    }
  } finally {
    fs.rmSync(lib, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('音量平衡：极端参数仍被限幅在 ±15dB，且手动微调可覆盖预设', () => {
  assert.equal(computeEffectiveGainDb({ enabled: true, preset: 'standard', autoGainDb: -40, userTrackGainDb: 0 }), -15)
  assert.equal(computeEffectiveGainDb({ enabled: true, preset: 'boost', autoGainDb: 40, userTrackGainDb: 12 }), 15)
  assert.equal(computeEffectiveGainDb({ enabled: false, preset: 'night', autoGainDb: -8, userTrackGainDb: -12 }), -12)
})

function createDesktopPlaybackHarness(tracks, opts = {}) {
  const vm = require('node:vm')
  const ROOT = path.resolve(__dirname, '..')
  const appRaw = fs.readFileSync(path.join(ROOT, 'renderer/js/app.js'), 'utf8')
  const queueRaw = fs.readFileSync(path.join(ROOT, 'renderer/js/player/queue.js'), 'utf8')

  const bindStart = appRaw.indexOf('export function bindGlobal()')
  const bindEnd = appRaw.indexOf('/* ---------------- 启动 ---------------- */')
  assert.ok(bindStart >= 0 && bindEnd > bindStart, '未找到 renderer/js/app.js 中的 bindGlobal()')
  const bindSlice = appRaw.slice(bindStart, bindEnd).replace('export function bindGlobal()', 'function bindGlobal()')

  const stepStart = queueRaw.indexOf('export function stepQueue(')
  const stepEnd = queueRaw.indexOf('export function play(')
  assert.ok(stepStart >= 0 && stepEnd > stepStart, '未找到 renderer/js/player/queue.js 中的 stepQueue()')
  const stepSlice = queueRaw.slice(stepStart, stepEnd).replace('export function stepQueue(', 'function stepQueue(')

  const ptStart = queueRaw.indexOf('let _playToken = 0')
  const ptEnd = queueRaw.indexOf('export function renderActiveRowInView')
  assert.ok(ptStart >= 0 && ptEnd > ptStart, '未找到 renderer/js/player/queue.js 中的 playTrack()')
  const ptSlice = queueRaw.slice(ptStart, ptEnd).replace(/\bexport\s+async\s+function\s+/g, 'async function ')

  const makeClassList = () => {
    const set = new Set()
    return {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      toggle: (c, force) => (force == null ? (set.has(c) ? set.delete(c) : set.add(c)) : (force ? set.add(c) : set.delete(c))),
      contains: (c) => set.has(c),
    }
  }
  const makeEl = () => ({
    textContent: '',
    innerHTML: '',
    value: '',
    dataset: {},
    style: { setProperty: () => {} },
    classList: makeClassList(),
    querySelector: () => ({ setAttribute: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  })
  const elements = new Map()
  const $ = (sel) => {
    if (!elements.has(sel)) elements.set(sel, makeEl())
    return elements.get(sel)
  }

  const audioListeners = new Map()
  const audio = {
    src: '',
    paused: true,
    volume: 1,
    muted: false,
    currentTime: 0,
    duration: 200,
    pauseCalls: 0,
    playCalls: 0,
    play() {
      audio.playCalls++
      audio.paused = false
      return Promise.resolve()
    },
    pause() {
      audio.pauseCalls++
      audio.paused = true
    },
    addEventListener(ev, fn) {
      if (!audioListeners.has(ev)) audioListeners.set(ev, [])
      audioListeners.get(ev).push(fn)
    },
    removeEventListener(ev, fn) {
      const list = audioListeners.get(ev)
      if (!list) return
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    emit(ev) {
      for (const fn of (audioListeners.get(ev) || []).slice()) fn()
    },
  }

  const state = {
    tracks: tracks.slice(),
    queuePaths: tracks.map((t) => t.path),
    qPos: 0,
    cur: 0,
    mode: opts.mode || 'loop',
    hist: [],
    vol: 1,
    muted: false,
    normEnabled: false,
    lpMiniOpen: false,
    sheetKind: '',
    lines: [],
    offsetMs: 0,
    lastUserScrollAt: 0,
    activeIdx: -1,
    task: { active: false, kind: '' },
  }

  const toasts = []
  const playIcons = []
  const bodyClassList = makeClassList()

  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Promise,
    state,
    audio,
    $,
    $$: () => [],
    document: {
      body: { classList: bodyClassList },
      documentElement: { style: { setProperty: () => {} } },
      activeElement: null,
      addEventListener: () => {},
    },
    window: { api: { onPlayerCmd: () => {}, lyrics: async () => ({ lines: [] }), autoLyric: async () => ({ ok: false }) } },
    location: { hash: '#/home' },
    search: { kw: '' },
    trackByPath: (p) => state.tracks.find((t) => t.path === p),
    pickNextShuffleIndex: () => (state.qPos + 1) % state.queuePaths.length,
    captureVisibleQueue: () => {},
    pushRecent: () => {},
    stopPreview: () => {},
    incPlayCount: () => {},
    toFileUrl: (p) => 'file://' + p,
    applyVolume: () => {},
    applyCurrentTrackGain: () => {},
    prefetchNextTrackLoudness: () => {},
    isFav: () => false,
    syncFavIcon: () => {},
    cleanTitle: (s) => s || '',
    fmt: (s) => String(s || 0),
    paintPlayMode: () => {},
    savePlayerSession: () => {},
    setCover: () => {},
    loadCover: () => {},
    safeCssUrl: (u) => u || '',
    extractAmbientColor: () => {},
    patchQueueActive: () => {},
    renderActiveRowInView: () => {},
    getOffset: () => 0,
    setOffset: () => {},
    updateOffsetChip: () => {},
    renderLyrics: () => {},
    syncLyrics: () => {},
    maybeAutoSavePosition: () => {},
    measureLeadSilence: async () => null,
    renderLpMiniPanel: () => {},
    setPlayIcon: (playing) => { playIcons.push(!!playing) },
    toast: (msg) => { toasts.push(String(msg)) },
    // Unused bindGlobal callbacks
    askText: async () => '',
    getPlaylists: () => [],
    savePlaylists: () => {},
    renderSidebar: () => {},
    setTracks: () => {},
    render: () => {},
    openTaskErrorDialog: () => {},
    dismissTask: () => {},
    stopLoudnessScan: () => {},
    cycleTheme: () => {},
    cyclePlayMode: () => {},
    openQueueDialog: () => {},
    openSourceDialog: () => {},
    play: () => {},
    toggleFav: () => {},
    openAddMenu: () => {},
    closeSheetDialog: () => {},
    patchQueueRemove: () => {},
    previewSourceDialogCand: () => {},
    applySourceDialogCand: () => {},
    restoreSourceOriginal: () => {},
    searchSourceDialogCands: () => {},
    openLyrics: () => {},
    closeLyrics: () => {},
    pushFloat: () => {},
    pushFloatStyle: () => {},
    toggleLpMiniPanel: () => {},
    getUserTrackGain: () => 0,
    setUserTrackGain: () => {},
    nudgeOffset: () => {},
    formatGainInfoText: () => '',
    doSearch: () => {},
    updateHomeSearchBody: () => {},
  }
  vm.createContext(ctx)
  vm.runInContext(stepSlice + '\n' + ptSlice + '\n' + bindSlice, ctx, { filename: 'desktop-error-skip.js' })
  ctx.bindGlobal()
  return { ctx, state, audio, toasts, playIcons, bodyClassList }
}

test('桌面端音频错误恢复：单曲不可读自动跳下一首、单曲循环不死循环、连续错误上限停止与计数重置', async () => {
  const mkTracks = (n) => Array.from({ length: n }, (_, i) => ({
    path: `/music/t${i}.mp3`,
    title: `Track ${i}`,
    artist: 'Artist',
    duration: 180,
  }))

  // 1) 单曲不可读自动跳过，且 playing 后重置连续错误计数
  {
    const h = createDesktopPlaybackHarness(mkTracks(4))
    await h.ctx.playTrack(h.state.tracks[0], 0, { keepQueue: true })
    assert.equal(h.audio.src, 'file:///music/t0.mp3')
    h.audio.emit('error')
    assert.equal(h.state.qPos, 1, '首曲错误后应自动跳到下一首')
    assert.equal(h.audio.src, 'file:///music/t1.mp3')
    assert.equal(h.state._consecutiveErrors, 1)
    assert.equal(h.toasts.length, 0)

    // 播放成功（playing）应清零连续错误计数
    h.audio.emit('playing')
    assert.equal(h.state._consecutiveErrors, 0)
  }

  // 2) 单曲循环模式（mode = 'one'）出错时传 autoEnded=false，跳过坏轨而不死循环重播
  {
    const h = createDesktopPlaybackHarness(mkTracks(3), { mode: 'one' })
    await h.ctx.playTrack(h.state.tracks[0], 0, { keepQueue: true })
    h.audio.emit('error')
    assert.equal(h.state.qPos, 1, '单曲循环出错应前进到下一首而不是重播当前坏轨')
    assert.equal(h.audio.src, 'file:///music/t1.mp3')
  }

  // 3) 连续错误达到上限 Math.min(5, queuePaths.length - 1) 时停止播放并弹 toast
  {
    // 3 首队列：上限为 Math.min(5, 2) = 2，第 3 次连续错误应停止
    const h3 = createDesktopPlaybackHarness(mkTracks(3))
    await h3.ctx.playTrack(h3.state.tracks[0], 0, { keepQueue: true })
    h3.bodyClassList.add('mp-playing')
    h3.audio.emit('error') // 1 <= 2 -> skip to 1
    assert.equal(h3.state.qPos, 1)
    h3.audio.emit('error') // 2 <= 2 -> skip to 2
    assert.equal(h3.state.qPos, 2)
    h3.audio.emit('error') // 3 > 2 -> halt
    assert.equal(h3.state.qPos, 2, '达到上限后不应再继续跳歌')
    assert.equal(h3.audio.paused, true)
    assert.equal(h3.playIcons[h3.playIcons.length - 1], false)
    assert.equal(h3.bodyClassList.contains('mp-playing'), false)
    assert.ok(h3.toasts.length >= 1, '达到连续错误上限应弹出提示')

    // 8 首队列：上限为 Math.min(5, 7) = 5，前 5 次跳过、第 6 次停止
    const h8 = createDesktopPlaybackHarness(mkTracks(8))
    await h8.ctx.playTrack(h8.state.tracks[0], 0, { keepQueue: true })
    for (let k = 1; k <= 5; k++) {
      h8.audio.emit('error')
      assert.equal(h8.state.qPos, k)
      assert.equal(h8.toasts.length, 0)
    }
    h8.audio.emit('error')
    assert.equal(h8.state.qPos, 5, '超过 5 次连续错误上限应停止')
    assert.equal(h8.playIcons[h8.playIcons.length - 1], false)
    assert.ok(h8.toasts.length >= 1)
  }

  // 4) 单首队列出错直接停止并弹 toast；手动 playTrack 重置计数
  {
    const h1 = createDesktopPlaybackHarness(mkTracks(1))
    await h1.ctx.playTrack(h1.state.tracks[0], 0, { keepQueue: true })
    h1.bodyClassList.add('mp-playing')
    h1.audio.emit('error')
    assert.equal(h1.playIcons[h1.playIcons.length - 1], false)
    assert.equal(h1.bodyClassList.contains('mp-playing'), false)
    assert.ok(h1.toasts.length >= 1)

    const hManual = createDesktopPlaybackHarness(mkTracks(4))
    await hManual.ctx.playTrack(hManual.state.tracks[0], 0, { keepQueue: true })
    hManual.audio.emit('error')
    assert.equal(hManual.state._consecutiveErrors, 1)
    await hManual.ctx.playTrack(hManual.state.tracks[2], 2, { keepQueue: true })
    assert.equal(hManual.state._consecutiveErrors, 0, '手动 playTrack 应重置连续错误计数')
  }

  // 5) 忽略空 audio.src 与会话恢复（autoPlay: false）期间的 error 事件
  {
    const h = createDesktopPlaybackHarness(mkTracks(3))
    h.audio.src = ''
    h.audio.paused = false
    h.audio.emit('error')
    assert.equal(h.state.qPos, 0, '空 audio.src 不应触发跳歌')
    assert.equal(h.toasts.length, 0)

    h.audio.paused = true
    await h.ctx.playTrack(h.state.tracks[0], 0, { autoPlay: false, keepQueue: true })
    assert.equal(h.audio.paused, true)
    h.audio.emit('error')
    assert.equal(h.state.qPos, 0, 'paused 会话恢复加载出错不应触发自动跳歌')
    assert.equal(h.toasts.length, 0)
  }
})