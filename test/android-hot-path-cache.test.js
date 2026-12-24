'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const ASSETS = path.join(ROOT, 'android/app/assets')

function createWebViewHarness(options = {}) {
  const storeMap = new Map(Object.entries(options.initialStorage || {}))
  const storageStats = {
    getItem: 0,
    setItem: 0,
    removeItem: 0,
    getItemByKey: {},
    setItemByKey: {},
  }
  const bridgeStats = {
    loudnessInfo: 0,
    analyzeLoudnessAsync: 0,
    loudnessStats: 0,
    setPlaybackGainDb: 0,
    lastGainDb: null,
  }
  const docListeners = {}
  const winListeners = {}

  const domElements = {
    mobMiniGainVal: { textContent: '' },
    mobMiniGainInfo: { textContent: '' },
    npGainChip: { textContent: '', style: {} },
    mobLoudnessStatsText: { textContent: '' },
    mobLoudnessMeterBar: { style: { width: '0%' } },
  }
  const clearLoudBtn = { disabled: true }

  const tracks = options.tracks || [
    { path: '/sdcard/Music/unmeasured.mp3', loudnessMeasured: false },
  ]

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    window: null,
    document: {
      visibilityState: 'visible',
      addEventListener(ev, fn) {
        ;(docListeners[ev] = docListeners[ev] || []).push(fn)
      },
      getElementById(id) {
        return domElements[id] || null
      },
      querySelector(sel) {
        if (sel === '[data-set-clearloud]') return clearLoudBtn
        return null
      },
      querySelectorAll() {
        return []
      },
    },
    localStorage: {
      get length() { return storeMap.size },
      key(i) { return Array.from(storeMap.keys())[i] ?? null },
      getItem(k) {
        storageStats.getItem++
        storageStats.getItemByKey[k] = (storageStats.getItemByKey[k] || 0) + 1
        return storeMap.has(k) ? storeMap.get(k) : null
      },
      setItem(k, v) {
        storageStats.setItem++
        storageStats.setItemByKey[k] = (storageStats.setItemByKey[k] || 0) + 1
        storeMap.set(k, String(v))
      },
      removeItem(k) {
        storageStats.removeItem++
        storeMap.delete(k)
      },
    },
    A: {
      loudnessInfo(p) {
        bridgeStats.loudnessInfo++
        if (options.loudnessInfoImpl) return options.loudnessInfoImpl(p)
        return JSON.stringify({ measured: false })
      },
      analyzeLoudnessAsync() {
        bridgeStats.analyzeLoudnessAsync++
      },
      loudnessStats() {
        bridgeStats.loudnessStats++
        return JSON.stringify({ cached: 0, scanning: false })
      },
      setPlaybackGainDb(db) {
        bridgeStats.setPlaybackGainDb++
        bridgeStats.lastGainDb = db
      },
      clearLoudnessCache() {},
    },
    S: {
      previewPath: '',
      normEnabled: options.normEnabled !== undefined ? options.normEnabled : true,
      normPreset: 'standard',
      queuePaths: tracks.map((t) => t.path),
      cur: 0,
      tracks,
      page: { name: 'settings' },
      sheet: { kind: '' },
      task: { active: false, kind: '' },
    },
    trackByPath(p) {
      return sandbox.S.tracks.find((t) => t.path === p) || null
    },
    applyLyricsStyle() {},
    setOffset() {},
    pushOverlayStyle() {},
    refreshOpenSheet() {},
    render() {},
    toast() {},
    stepTask() {},
    finishTask() {},
  }
  sandbox.window = sandbox
  sandbox.addEventListener = (ev, fn) => {
    ;(winListeners[ev] = winListeners[ev] || []).push(fn)
  }

  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(path.join(ASSETS, 'js/core/store.js'), 'utf8'), sandbox, { filename: 'store.js' })
  vm.runInContext(fs.readFileSync(path.join(ASSETS, 'js/native-callbacks.js'), 'utf8'), sandbox, { filename: 'native-callbacks.js' })
  vm.runInContext(fs.readFileSync(path.join(ASSETS, 'js/events/settings.js'), 'utf8'), sandbox, { filename: 'settings.js' })
  sandbox.bindInputAndKeyEvents()

  function fireDoc(ev, payload) {
    for (const fn of docListeners[ev] || []) fn(payload)
  }
  function fireWin(ev, payload) {
    for (const fn of winListeners[ev] || []) fn(payload)
  }

  return {
    sandbox,
    storeMap,
    storageStats,
    bridgeStats,
    domElements,
    clearLoudBtn,
    fireDoc,
    fireWin,
  }
}

test('20 次快速拖动 #mobMiniGainRange 仅触发至多 1 次防抖写盘且零重复 A.loudnessInfo 调用', async () => {
  const h = createWebViewHarness({
    initialStorage: {
      'mob:trackGainMap': JSON.stringify({ '/sdcard/Music/other.mp3': 1.5 }),
    },
  })

  // 首次同步探测未测曲目（例如切歌时触发的首次 getCurrentTrackEffectiveGain）
  h.sandbox.applyCurrentTrackGain()
  assert.equal(h.bridgeStats.loudnessInfo, 1, '首次未测曲目应只探测 1 次 A.loudnessInfo')
  assert.equal(h.bridgeStats.analyzeLoudnessAsync, 1, '应入队 1 次异步响度分析')

  // 连续触发 20 次快速 slider input 事件
  for (let i = 1; i <= 20; i++) {
    const val = -5 + i * 0.5
    h.fireDoc('input', { target: { id: 'mobMiniGainRange', value: String(val) } })
  }

  // 拖动期间零同步 localStorage.setItem，零重复 A.loudnessInfo
  assert.equal(h.storageStats.setItemByKey['mob:trackGainMap'] || 0, 0, '拖动过程不得逐帧写 localStorage')
  assert.equal(h.storageStats.getItemByKey['mob:trackGainMap'] || 0, 1, 'mob:trackGainMap 应只解析一次')
  assert.equal(h.bridgeStats.loudnessInfo, 1, '连续拖动期间对未测曲目不得重复调用 A.loudnessInfo')
  assert.equal(h.bridgeStats.analyzeLoudnessAsync, 1, '连续拖动期间不得重复触发 analyzeLoudnessAsync')
  assert.equal(h.sandbox.getUserTrackGain('/sdcard/Music/unmeasured.mp3'), 5, '内存缓存应立即反映最新增益')
  assert.equal(h.domElements.mobMiniGainVal.textContent, '+5.0dB')

  // 等待防抖 trailing flush 落盘（留足 Windows 15.625ms 定时器量化余量）
  await new Promise((r) => setTimeout(r, 260))
  assert.equal(h.storageStats.setItemByKey['mob:trackGainMap'], 1, '20 次快速拖动后应仅合并为 1 次 localStorage.setItem')
  const persisted = JSON.parse(h.storeMap.get('mob:trackGainMap'))
  assert.deepEqual(persisted, {
    '/sdcard/Music/other.mp3': 1.5,
    '/sdcard/Music/unmeasured.mp3': 5,
  })
})

test('关闭音量平衡时未测曲目拖动同样零重复 A.loudnessInfo，change 与 pagehide 立即刷盘', () => {
  const h = createWebViewHarness({ normEnabled: false })

  // 20 次拖动（未先调用 applyCurrentTrackGain）：仅首 tick 探测 1 次 loudnessInfo，后续 19 次为 0
  for (let i = 1; i <= 20; i++) {
    h.fireDoc('input', { target: { id: 'mobMiniGainRange', value: String(-4 + i * 0.25) } })
  }
  assert.equal(h.bridgeStats.loudnessInfo, 1, 'normEnabled=false 时也仅探测 1 次 A.loudnessInfo')
  assert.equal(h.storageStats.setItemByKey['mob:trackGainMap'] || 0, 0, 'change 前尚未落盘')

  // slider change 立即 flush
  h.fireDoc('change', { target: { id: 'mobMiniGainRange', value: '1.5' } })
  assert.equal(h.storageStats.setItemByKey['mob:trackGainMap'], 1, 'change 事件应立即刷盘')
  assert.equal(JSON.parse(h.storeMap.get('mob:trackGainMap'))['/sdcard/Music/unmeasured.mp3'], 1.5)

  // 再次拖动后触发 pagehide，也应立即刷盘
  h.fireDoc('input', { target: { id: 'mobMiniGainRange', value: '3.0' } })
  assert.equal(h.storageStats.setItemByKey['mob:trackGainMap'], 1)
  h.fireWin('pagehide', {})
  assert.equal(h.storageStats.setItemByKey['mob:trackGainMap'], 2, 'pagehide 应立即刷盘未落盘修改')
  assert.equal(JSON.parse(h.storeMap.get('mob:trackGainMap'))['/sdcard/Music/unmeasured.mp3'], 3)

  // clearAllUserTrackGains 取消待写定时器并清空缓存与 localStorage
  h.fireDoc('input', { target: { id: 'mobMiniGainRange', value: '4.5' } })
  h.sandbox.clearAllUserTrackGains()
  assert.equal(h.storeMap.has('mob:trackGainMap'), false)
  assert.equal(h.sandbox.getUserTrackGain('/sdcard/Music/unmeasured.mp3'), 0)

  // getTrackGainMap 返回浅拷贝，外部修改不污染缓存
  h.sandbox.setUserTrackGain('/sdcard/Music/unmeasured.mp3', 2.0, { immediate: true })
  const snap = h.sandbox.getTrackGainMap()
  snap['/sdcard/Music/unmeasured.mp3'] = 99
  assert.equal(h.sandbox.getUserTrackGain('/sdcard/Music/unmeasured.mp3'), 2)
})

test('window.onLoudnessReady 更新设置页响度进度条且零次调用同步 A.loudnessStats()', async () => {
  const tracks = Array.from({ length: 20 }, (_, i) => ({
    path: `/sdcard/Music/song-${i}.mp3`,
    loudnessMeasured: false,
  }))
  const h = createWebViewHarness({ tracks })

  // 批量回调 20 次 onLoudnessReady（模拟批量扫盘）
  for (let i = 0; i < 20; i++) {
    h.sandbox.onLoudnessReady(tracks[i].path, -14.2, -1.0, 0.2, i + 1)
  }

  assert.equal(h.bridgeStats.loudnessStats, 0, 'onLoudnessReady 不得调用同步 A.loudnessStats()')
  assert.equal(h.clearLoudBtn.disabled, false, '首帧更新应启用清除缓存按钮')

  // 等待节流尾部更新落到最终计数 20/20
  await new Promise((r) => setTimeout(r, 180))
  assert.equal(h.bridgeStats.loudnessStats, 0, '节流刷新后仍应为 0 次 A.loudnessStats()')
  assert.equal(
    h.domElements.mobLoudnessStatsText.textContent,
    '已精确测算 20 / 20 首（支持 MP3/FLAC/M4A/OGG/WAV）',
  )
  assert.equal(h.domElements.mobLoudnessMeterBar.style.width, '100%')

  // 验证 4 参数兼容调用（无 cachedCount）+ onLoudnessScanDone 立即刷新
  const tracks2 = [
    { path: '/sdcard/Music/a.mp3', loudnessMeasured: false },
    { path: '/sdcard/Music/b.mp3', loudnessMeasured: false },
  ]
  const h2 = createWebViewHarness({ tracks: tracks2 })
  h2.sandbox.onLoudnessReady('/sdcard/Music/a.mp3', -13.0, -0.5, -1.0)
  h2.sandbox.onLoudnessReady('/sdcard/Music/b.mp3', -15.0, -1.2, 1.0)
  h2.sandbox.onLoudnessScanDone(2, 2, 2, 0)
  assert.equal(h2.bridgeStats.loudnessStats, 0)
  assert.equal(
    h2.domElements.mobLoudnessStatsText.textContent,
    '已精确测算 2 / 2 首（支持 MP3/FLAC/M4A/OGG/WAV）',
  )
  assert.equal(h2.domElements.mobLoudnessMeterBar.style.width, '100%')
})
