'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { performance } = require('node:perf_hooks')

const ROOT = path.resolve(__dirname, '..')
const APP_JS = path.join(ROOT, 'renderer/js/app.js')
const QUEUE_JS = path.join(ROOT, 'renderer/js/player/queue.js')
const SEARCH_JS = path.join(ROOT, 'renderer/js/library/search.js')
const SCAN_JS = path.join(ROOT, 'renderer/js/library/scan.js')

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeEl(id = '') {
  const classes = new Set()
  const attrs = new Map()
  const styleProps = new Map()
  const el = {
    id,
    textContent: '',
    innerHTML: '',
    value: '',
    style: {
      setProperty: (k, v) => styleProps.set(k, v),
      getProperty: (k) => styleProps.get(k),
    },
    dataset: {},
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      toggle: (c, force) => (force == null ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
      contains: (c) => classes.has(c),
    },
    querySelector: () => ({ setAttribute: (k, v) => attrs.set(k, v) }),
    addEventListener: () => {},
    removeEventListener: () => {},
    _attrs: attrs,
  }
  return el
}

function loadAppInit(overrides = {}) {
  const raw = fs.readFileSync(APP_JS, 'utf8')
  const start = raw.indexOf('export function init()')
  const end = raw.indexOf('if (!globalThis.__MUSIC_PLAY_SKIP_AUTO_INIT__)')
  assert.ok(start >= 0 && end > start, '未找到 renderer/js/app.js 中的 export function init()')
  const slice = raw.slice(start, end).replace('export function init()', 'function init()')

  const calls = []
  const elements = new Map()
  const getEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, makeEl(sel))
    return elements.get(sel)
  }

  const state = {
    theme: 'auto',
    listFilter: '',
    floatOn: false,
    floatLocked: false,
    lpMiniOpen: false,
    root: '',
    tracks: [],
    libraryLoading: false,
    task: { active: false, kind: '', title: '', sub: '', done: 0, total: 0, ok: 0, fail: 0, errors: [], indet: false, stopLabel: '' },
    ...(overrides.state || {}),
  }

  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    location: { hash: '' },
    state,
    $: getEl,
    applyTheme: () => calls.push({ fn: 'applyTheme', t: performance.now() }),
    applyLyricsStyle: () => calls.push({ fn: 'applyLyricsStyle', t: performance.now() }),
    restoreImpState: () => calls.push({ fn: 'restoreImpState', t: performance.now() }),
    bindGlobal: () => calls.push({ fn: 'bindGlobal', t: performance.now() }),
    markNavTransition: () => {},
    bindScanProgress: () => calls.push({ fn: 'bindScanProgress', t: performance.now() }),
    dismissTask: () => {
      state.task = { active: false, kind: '', title: '', sub: '', done: 0, total: 0, ok: 0, fail: 0, errors: [], indet: false, stopLabel: '' }
      calls.push({ fn: 'dismissTask', t: performance.now() })
    },
    renderSidebar: () => calls.push({ fn: 'renderSidebar', t: performance.now(), loading: state.libraryLoading, tracks: state.tracks.length }),
    render: () => calls.push({ fn: 'render', t: performance.now(), loading: state.libraryLoading, tracks: state.tracks.length }),
    renderLpMiniPanel: () => {},
    pushFloat: () => calls.push({ fn: 'pushFloat', t: performance.now() }),
    setTracks: (list) => {
      state.tracks = Array.isArray(list) ? list : []
      calls.push({ fn: 'setTracks', t: performance.now(), count: state.tracks.length })
    },
    restorePlayerSession: overrides.restorePlayerSession || (async () => {
      calls.push({ fn: 'restorePlayerSession', t: performance.now() })
    }),
    window: {
      matchMedia: () => ({ addEventListener: () => {} }),
      addEventListener: () => {},
      api: overrides.api || {},
    },
  }
  vm.createContext(ctx)
  vm.runInContext(slice, ctx, { filename: 'app-init.js' })
  return { init: ctx.init, calls, state, elements }
}

function loadPlayTrack(overrides = {}) {
  const raw = fs.readFileSync(QUEUE_JS, 'utf8')
  const start = raw.indexOf('let _playToken = 0')
  const end = raw.indexOf('export function renderActiveRowInView')
  assert.ok(start >= 0 && end > start, '未找到 renderer/js/player/queue.js 中的 playTrack 片段')
  const slice = raw.slice(start, end).replace(/\bexport\s+async\s+function\s+/g, 'async function ')

  const elements = new Map()
  const getEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, makeEl(sel))
    return elements.get(sel)
  }

  const state = {
    cur: -1,
    tracks: [],
    queuePaths: [],
    qPos: -1,
    vol: 1,
    muted: false,
    normEnabled: true,
    lpMiniOpen: false,
    sheetKind: '',
    lines: [],
    offsetMs: 0,
    lastUserScrollAt: 0,
    activeIdx: -1,
    ...(overrides.state || {}),
  }

  const audioListeners = new Map()
  const audio = {
    src: '',
    currentTime: 0,
    duration: 200,
    paused: true,
    play: async () => { audio.paused = false },
    addEventListener: (ev, fn) => audioListeners.set(ev, fn),
    removeEventListener: (ev, fn) => { if (audioListeners.get(ev) === fn) audioListeners.delete(ev) },
  }

  const gainAppliedFor = []
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    state,
    audio,
    $: getEl,
    document: {
      documentElement: { style: { setProperty: () => {} } },
    },
    window: { api: overrides.api || {} },
    cleanTitle: (t) => String(t || ''),
    fmt: (s) => `${Math.floor((s || 0) / 60)}:${String(Math.floor((s || 0) % 60)).padStart(2, '0')}`,
    safeCssUrl: (u) => u || '',
    toFileUrl: (p) => 'file:///' + p,
    captureVisibleQueue: () => {},
    pushRecent: () => {},
    stopPreview: () => {},
    incPlayCount: () => {},
    analyzeTrackLoudness: overrides.analyzeTrackLoudness || (async () => null),
    cancelPendingLoudness: overrides.cancelPendingLoudness || (() => {}),
    applyVolume: () => {},
    applyCurrentTrackGain: () => {
      const cur = state.tracks[state.cur]
      gainAppliedFor.push(cur ? { path: cur.path, gainDb: cur.gainDb ?? null, measured: !!cur.loudnessMeasured } : null)
    },
    renderLpMiniPanel: () => {},
    prefetchNextTrackLoudness: () => {},
    isFav: () => false,
    syncFavIcon: () => {},
    paintPlayMode: () => {},
    savePlayerSession: () => {},
    setCover: () => {},
    loadCover: overrides.loadCover || (() => {}),
    extractAmbientColor: () => {},
    renderSheetDialog: () => {},
    renderActiveRowInView: () => {},
    getOffset: () => null,
    setOffset: () => {},
    updateOffsetChip: () => {},
    measureLeadSilence: async () => null,
    syncLyrics: () => {},
    renderLyrics: () => {},
  }
  vm.createContext(ctx)
  vm.runInContext(slice, ctx, { filename: 'queue-playtrack.js' })
  return { playTrack: ctx.playTrack, state, elements, gainAppliedFor, audio }
}

function loadHomeDashboard(stateOverrides = {}) {
  const raw = fs.readFileSync(SEARCH_JS, 'utf8')
  const start = raw.indexOf('function greetingText()')
  const end = raw.indexOf('export function viewSearchBody()')
  assert.ok(start >= 0 && end > start, '未找到 renderer/js/library/search.js 中的 homeDashboardHtml 片段')
  const slice = raw.slice(start, end)
  const state = {
    tracks: [],
    cur: -1,
    normEnabled: true,
    normPreset: 'standard',
    libraryLoading: false,
    ...stateOverrides,
  }
  const ctx = {
    Date,
    state,
    ico: (name) => `<svg data-ico="${name}"></svg>`,
    esc: (s) => String(s || ''),
    cleanTitle: (s) => String(s || ''),
    getRecent: () => [],
    getPlaylists: () => [],
    getTrackByPath: () => null,
    getTrackIndex: () => -1,
    trackRowHtml: (t) => `<div class="track-row">${t.title}</div>`,
  }
  vm.createContext(ctx)
  vm.runInContext(slice, ctx, { filename: 'home-dashboard.js' })
  return { homeDashboardHtml: ctx.homeDashboardHtml, state }
}

test('冷启动首屏渲染：renderSidebar() 与 render() 在所有启动 IPC/scan/session 之前执行且耗时 <50ms', async () => {
  const floatDef = deferred()
  const infoDef = deferred()
  const scanDef = deferred()
  const restoreDef = deferred()
  const floatListeners = []
  let floatStartedAt = null
  let infoStartedAt = null

  const { init, calls, state } = loadAppInit({
    api: {
      floatIsOpen: () => { floatStartedAt = performance.now(); calls.push({ fn: 'floatIsOpen:start', t: floatStartedAt }); return floatDef.promise },
      info: () => { infoStartedAt = performance.now(); calls.push({ fn: 'info:start', t: infoStartedAt }); return infoDef.promise },
      scan: (root) => { calls.push({ fn: 'scan:start', t: performance.now(), root }); return scanDef.promise },
      onFloatOpened: (cb) => floatListeners.push(['open', cb]),
      onFloatClosed: (cb) => floatListeners.push(['close', cb]),
      onFloatLocked: (cb) => floatListeners.push(['lock', cb]),
    },
    restorePlayerSession: () => {
      calls.push({ fn: 'restorePlayerSession:start', t: performance.now() })
      return restoreDef.promise
    },
  })

  const t0 = performance.now()
  const donePromise = init()
  const afterSyncMs = performance.now() - t0

  // 1. 首屏 renderSidebar() 与 render() 在任何异步 IPC settle 之前就已完成，且 <50ms
  const firstSidebar = calls.find((c) => c.fn === 'renderSidebar')
  const firstRender = calls.find((c) => c.fn === 'render')
  assert.ok(firstSidebar, 'init() 应立即调用 renderSidebar()')
  assert.ok(firstRender, 'init() 应立即调用 render()')
  assert.equal(firstRender.loading, true, '首次 render() 时 state.libraryLoading 应为 true')
  assert.ok(afterSyncMs < 50, `首次渲染耗时应 <50ms，实际 ${afterSyncMs.toFixed(2)}ms`)

  // 2. float 监听器已同步挂载，且 floatIsOpen() 与 info() 并发启动（均在彼此 settle 前发起）
  assert.equal(floatListeners.length, 3, '应立即挂载 onFloatOpened/Closed/Locked')
  assert.ok(floatStartedAt != null && infoStartedAt != null, 'floatIsOpen() 与 info() 应并发启动')
  assert.equal(calls.some((c) => c.fn === 'scan:start'), false, 'info() 未返回前不应启动 scan()')

  // 3. info() 返回后异步触发 scan()，期间首屏早已完成
  infoDef.resolve({ root: '/music', electron: '45.2.1', chrome: '134.0.0.0' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(calls.some((c) => c.fn === 'scan:start'), true, 'info() 返回后应异步启动 scan()')
  assert.equal(state.libraryLoading, true, 'scan() 未结束前 libraryLoading 仍应为 true')

  // 4. scan() 完成后更新 tracks、清除 loading、立即 re-render，且不等待 restorePlayerSession()
  state.task = { active: true, kind: 'scan', title: '扫描中', sub: '', done: 1, total: 2, ok: 0, fail: 0, errors: [], indet: false, stopLabel: '取消' }
  scanDef.resolve({ root: '/music', tracks: [{ path: '/music/a.mp3', title: 'Track A' }] })
  floatDef.resolve(false)
  await donePromise

  assert.equal(state.libraryLoading, false, 'scan() 完成后应清除 libraryLoading')
  assert.equal(state.tracks.length, 1, '应更新 state.tracks')
  assert.equal(calls.some((c) => c.fn === 'dismissTask'), true, '启动扫描完成后应关闭扫描任务横幅')
  const renderCalls = calls.filter((c) => c.fn === 'render')
  assert.equal(renderCalls.length, 2, '应在首屏与扫描完成后各渲染一次')
  assert.equal(renderCalls[1].loading, false)
  assert.equal(renderCalls[1].tracks, 1)
  assert.equal(calls.some((c) => c.fn === 'restorePlayerSession:start'), true, 'scan() 后应异步触发 restorePlayerSession()')
  // restoreDef 尚未 resolve，但 init() 的 libraryReady 已经完成重渲染，未被 restorePlayerSession 阻塞
  restoreDef.resolve()
})

test('homeDashboardHtml：libraryLoading=true 时显示加载态而不闪烁「曲库还是空的」引导', () => {
  const { homeDashboardHtml, state } = loadHomeDashboard({ libraryLoading: true, tracks: [] })
  const loadingHtml = homeDashboardHtml()
  assert.ok(loadingHtml.includes('正在加载本地曲库'), '加载中应显示非阻塞加载提示')
  assert.equal(loadingHtml.includes('曲库还是空的'), false, '加载中不应闪烁空曲库引导')

  state.libraryLoading = false
  const emptyHtml = homeDashboardHtml()
  assert.ok(emptyHtml.includes('曲库还是空的'), '扫描完成且确无曲目时应显示空曲库引导')

  state.tracks = [{ path: '/music/a.mp3', title: 'Song A', artist: 'Artist A' }]
  const populatedHtml = homeDashboardHtml()
  assert.ok(populatedHtml.includes('Song A'), '曲库加载后应渲染曲目')
})

test('会话恢复（autoPlay:false）：不等待 250ms 响度超时或慢速 lyrics/autoLyric 即更新播放栏', async () => {
  const loudnessDef = deferred()
  const lyricsDef = deferred()
  const autoLyricDef = deferred()

  const track1 = { path: '/music/t1.mp3', title: 'Restored Song', artist: 'Singer 1', duration: 180, loudnessMeasured: false }
  const { playTrack, state, elements } = loadPlayTrack({
    state: { tracks: [track1], normEnabled: true },
    analyzeTrackLoudness: () => loudnessDef.promise,
    api: {
      lyrics: () => lyricsDef.promise,
      autoLyric: () => autoLyricDef.promise,
    },
  })

  const t0 = performance.now()
  await playTrack(track1, 0, { autoPlay: false, restoreSec: 30 })
  const elapsed = performance.now() - t0

  assert.ok(elapsed < 100, `autoPlay:false 不应阻塞在 250ms 响度或网络歌词上，实际耗时 ${elapsed.toFixed(2)}ms`)
  assert.equal(elements.get('#pbTitle').textContent, 'Restored Song', '播放栏标题应立即更新')
  assert.equal(elements.get('#lpSrc').textContent, '正在加载歌词…')

  // 后台歌词返回后正常更新
  lyricsDef.resolve({ source: 'none', lines: [] })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(elements.get('#lpSrc').textContent, '正在搜索歌词…')

  autoLyricDef.resolve({ ok: true, lines: [{ t: 1000, text: 'Online lyric' }] })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(state.lines.length, 1)
  assert.equal(state.lines[0].text, 'Online lyric')
  assert.equal(elements.get('#lpSrc').textContent, '网易云（已存盘）')
  loudnessDef.resolve(null)
})

test('后台会话恢复期间切歌：过期曲目的响度与歌词回调被 _playToken 丢弃，绝不污染当前曲目', async () => {
  const loudness1 = deferred()
  const lyrics1 = deferred()
  const autoLyric1 = deferred()

  const track1 = { path: '/music/t1.mp3', title: 'Track 1', artist: 'A1', duration: 200, loudnessMeasured: false }
  const track2 = { path: '/music/t2.mp3', title: 'Track 2', artist: 'A2', duration: 180, loudnessMeasured: true, lufs: -14, gainDb: -1.5 }

  const { playTrack, state, elements, gainAppliedFor } = loadPlayTrack({
    state: { tracks: [track1, track2], normEnabled: true },
    analyzeTrackLoudness: (t) => (t === track1 ? loudness1.promise : Promise.resolve(null)),
    api: {
      lyrics: (p) => (p === track1.path
        ? lyrics1.promise
        : Promise.resolve({ source: 'lrc', lines: [{ t: 500, text: 'Track 2 LRC' }] })),
      autoLyric: () => autoLyric1.promise,
    },
  })

  // 1. 恢复 Track 1（后台响度与歌词均未返回）
  await playTrack(track1, 0, { autoPlay: false })
  // 2. 用户立即切到 Track 2
  await playTrack(track2, 1, { autoPlay: true })
  await new Promise((r) => setTimeout(r, 10))

  assert.equal(state.cur, 1)
  assert.equal(state.lines[0].text, 'Track 2 LRC')
  assert.equal(elements.get('#lpSrc').textContent, '旁挂 LRC')
  const gainCountBeforeStale = gainAppliedFor.length

  // 3. Track 1 的过期响度与过期歌词此时陆续返回
  track1.loudnessMeasured = true
  track1.gainDb = 6.0
  loudness1.resolve({ lufs: -20, peakDb: -2, gainDb: 6.0 })
  lyrics1.resolve({ source: 'none', lines: [] })
  autoLyric1.resolve({ ok: true, lines: [{ t: 1000, text: 'STALE Track 1 lyric' }] })
  await new Promise((r) => setTimeout(r, 20))

  // 断言 Track 2 的歌词、来源标签、增益完全未被 Track 1 污染
  assert.equal(state.lines.length, 1)
  assert.equal(state.lines[0].text, 'Track 2 LRC')
  assert.equal(elements.get('#lpSrc').textContent, '旁挂 LRC')
  assert.equal(gainAppliedFor.length, gainCountBeforeStale, '过期曲目的响度回调不应再次触发 applyCurrentTrackGain()')
})

test('未缓存曲目播放（normEnabled=true, autoPlay=true）：<20ms 立即赋值 audio.src 并触发 audio.play()，后台完成后平滑应用增益', async () => {
  const loudnessDef = deferred()
  const cancelledFor = []
  let playCalls = 0
  let srcAssignedAt = null
  let playCalledAt = null

  const track1 = { path: '/music/uncached.flac', title: 'Uncached Lossless', artist: 'A1', duration: 240, loudnessMeasured: false }
  const { playTrack, audio, gainAppliedFor } = loadPlayTrack({
    state: { tracks: [track1], normEnabled: true },
    analyzeTrackLoudness: () => loudnessDef.promise,
    cancelPendingLoudness: (p) => cancelledFor.push(p),
    api: {
      lyrics: async () => ({ source: 'none', lines: [] }),
      autoLyric: async () => ({ ok: false }),
    },
  })

  const origPlay = audio.play
  audio.play = async () => {
    playCalls++
    playCalledAt = performance.now()
    return origPlay()
  }
  let rawSrc = ''
  Object.defineProperty(audio, 'src', {
    get: () => rawSrc,
    set: (v) => {
      rawSrc = v
      srcAssignedAt = performance.now()
    },
  })

  const t0 = performance.now()
  await playTrack(track1, 0, { autoPlay: true })
  const elapsed = performance.now() - t0

  assert.ok(elapsed < 20, `未缓存曲目开播不应等待响度分析，期望 <20ms，实际 ${elapsed.toFixed(2)}ms`)
  assert.ok(srcAssignedAt != null && (srcAssignedAt - t0) < 20, 'audio.src 应在 <20ms 内赋值')
  assert.ok(playCalledAt != null && (playCalledAt - t0) < 20, 'audio.play() 应在 <20ms 内调用')
  assert.equal(playCalls, 1)
  assert.ok(audio.src.includes('uncached.flac'))
  assert.deepEqual(cancelledFor, [track1.path])

  // 后台响度测算完成后，应为当前曲目重新应用增益
  const gainBefore = gainAppliedFor.length
  track1.loudnessMeasured = true
  track1.gainDb = -4.2
  loudnessDef.resolve({ lufs: -9.8, peakDb: -0.5, gainDb: -4.2 })
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(gainAppliedFor.length > gainBefore, '后台响度完成后应触发 applyCurrentTrackGain()')
  assert.equal(gainAppliedFor[gainAppliedFor.length - 1].gainDb, -4.2)
})

test('回归守门：app.js 的 init() 不得在首次 renderSidebar()/render() 前 await scan() 或 autoLyric()', () => {
  const src = fs.readFileSync(APP_JS, 'utf8')
  const initStart = src.indexOf('export function init()')
  assert.ok(initStart >= 0, 'init() 应存在')
  const initBody = src.slice(initStart)
  const renderSidebarPos = initBody.indexOf('renderSidebar()')
  const renderPos = initBody.indexOf('render()', renderSidebarPos)
  const scanPos = initBody.indexOf('window.api.scan(')
  const floatPos = initBody.indexOf('window.api.floatIsOpen(')
  const infoPos = initBody.indexOf('window.api.info(')

  assert.ok(renderSidebarPos > 0 && renderPos > renderSidebarPos, 'init() 应先调用 renderSidebar() 再调用 render()')
  assert.ok(renderPos < floatPos && renderPos < infoPos && renderPos < scanPos,
    '首次 render() 必须出现在 floatIsOpen()/info()/scan() 之前')
  assert.equal(initBody.slice(0, renderPos).includes('await '), false,
    '首次 render() 之前不得出现任何 await')
})

test('bindScanProgress：启动扫描收到 library:scan-progress 时激活进度条反馈', () => {
  const raw = fs.readFileSync(SCAN_JS, 'utf8')
  const start = raw.indexOf('export let _scanProgressBound')
  const end = raw.indexOf('export async function rescan')
  assert.ok(start >= 0 && end > start)
  const slice = raw.slice(start, end)
    .replace(/\bexport\s+let\s+/g, 'let ')
    .replace(/\bexport\s+function\s+/g, 'function ')

  let progressCb = null
  const events = []
  const state = {
    libraryLoading: true,
    task: { active: false, kind: '', title: '', sub: '', done: 0, total: 0, indet: false },
  }
  const ctx = {
    state,
    window: { api: { onScanProgress: (cb) => { progressCb = cb } } },
    startTask: (kind, title, sub, total, indet) => {
      state.task = { active: true, kind, title, sub, done: 0, total, indet }
      events.push(['startTask', kind, total])
    },
    stepTask: (done, sub) => {
      state.task.done = done
      state.task.sub = sub
      events.push(['stepTask', done, sub])
    },
  }
  vm.createContext(ctx)
  vm.runInContext(slice, ctx, { filename: 'scan-progress.js' })
  ctx.bindScanProgress()
  assert.equal(typeof progressCb, 'function')

  progressCb({ phase: 'parse', done: 5, total: 100 })
  assert.equal(state.task.active, true)
  assert.equal(state.task.kind, 'scan')
  assert.equal(state.task.done, 5)
  assert.equal(state.task.total, 100)
  assert.equal(events[0][0], 'startTask')
  assert.equal(events[1][0], 'stepTask')
})
