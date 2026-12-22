'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const COVERS_JS = fs.readFileSync(
  path.join(ROOT, 'android/app/assets/js/library/covers.js'),
  'utf8'
)

function createHarness(bridgeImpl) {
  const rafQueue = []
  let rafSeq = 0
  const ambientCalls = []
  const cssVars = {}

  const sandbox = {
    window: {},
    S: { covers: new Map(), tracks: [] },
    A: bridgeImpl,
    document: {
      documentElement: {
        style: {
          setProperty(k, v) { cssVars[k] = v },
        },
      },
    },
    safeCssUrl(u) { return String(u || '') },
    extractAmbientColor(url, key) { ambientCalls.push({ url, key }) },
    requestAnimationFrame(fn) {
      const id = ++rafSeq
      rafQueue.push({ id, fn })
      return id
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((r) => r.id === id)
      if (idx >= 0) rafQueue.splice(idx, 1)
    },
  }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(COVERS_JS, sandbox, { filename: 'covers.js' })

  function flushRaf() {
    const batch = rafQueue.splice(0, rafQueue.length)
    for (const item of batch) item.fn()
  }

  function makeEl(id = '', connected = true) {
    return {
      id,
      isConnected: connected,
      style: { backgroundImage: '' },
    }
  }

  return { sandbox, flushRaf, makeEl, ambientCalls, cssVars, rafQueue }
}

test('coverFor 使用 A.coverAsync 且完全不调用同步 A.cover，并合并重复路径请求', () => {
  let syncCalls = 0
  const asyncCalls = []
  const { sandbox, flushRaf, makeEl, ambientCalls, cssVars } = createHarness({
    cover() {
      syncCalls++
      return 'data:image/jpeg;base64,SYNC'
    },
    coverAsync(reqId, trackPath) {
      asyncCalls.push({ reqId, trackPath })
    },
  })

  const track = { path: '/sdcard/Music/songA.mp3' }
  const miniEl = makeEl('miniCover', true)
  const npEl = makeEl('npCover', true)

  sandbox.coverFor(track, miniEl)
  sandbox.coverFor(track, npEl)
  flushRaf()

  assert.equal(syncCalls, 0, '存在 A.coverAsync 时不应调用同步 A.cover')
  assert.equal(asyncCalls.length, 1, '同路径并发请求应合并为一次原生调用')
  assert.equal(asyncCalls[0].trackPath, track.path)

  // 请求进行中再加入第三个 DOM 节点，也应复用同一个在途请求
  const rowEl = makeEl('', true)
  sandbox.coverFor(track, rowEl)
  flushRaf()
  assert.equal(asyncCalls.length, 1, '在途期间新增等待元素不应重复发起原生调用')

  const dataUri = 'data:image/jpeg;base64,AAA='
  sandbox.window.__onCoverResp(asyncCalls[0].reqId, dataUri)

  assert.equal(sandbox.S.covers.get(track.path), dataUri)
  assert.equal(miniEl.style.backgroundImage, `url("${dataUri}")`)
  assert.equal(npEl.style.backgroundImage, `url("${dataUri}")`)
  assert.equal(rowEl.style.backgroundImage, `url("${dataUri}")`)
  assert.equal(cssVars['--cover-url'], `url("${dataUri}")`)
  assert.deepEqual(ambientCalls, [{ url: dataUri, key: track.path }])
})

test('并发在途数受 COVER_MAX_INFLIGHT 限制，完成后自动继续泵出队列', () => {
  const asyncCalls = []
  const { sandbox, flushRaf, makeEl } = createHarness({
    coverAsync(reqId, trackPath) {
      asyncCalls.push({ reqId, trackPath })
    },
  })

  const els = []
  for (let i = 0; i < 8; i++) {
    const el = makeEl(`row-${i}`, true)
    els.push(el)
    sandbox.coverFor({ path: `/sdcard/Music/track-${i}.mp3` }, el)
  }

  flushRaf()
  assert.equal(asyncCalls.length, 4, '单次在途并发应被限制在 4 以内')

  // 完成第一批 4 个请求后，再刷新 RAF 应继续泵出剩余 4 个
  for (let i = 0; i < 4; i++) {
    sandbox.window.__onCoverResp(asyncCalls[i].reqId, `data:image/jpeg;base64,IMG${i}`)
  }
  flushRaf()
  assert.equal(asyncCalls.length, 8, '释放并发槽位后应自动派发队列中的剩余请求')

  for (let i = 4; i < 8; i++) {
    sandbox.window.__onCoverResp(asyncCalls[i].reqId, `data:image/jpeg;base64,IMG${i}`)
  }
  assert.equal(sandbox.S.covers.size, 8)
})

test('断连 DOM 元素跳过绘制，快速切歌时旧曲目晚到回调不覆盖新曲目封面', () => {
  const asyncCalls = []
  const { sandbox, flushRaf, makeEl } = createHarness({
    coverAsync(reqId, trackPath) {
      asyncCalls.push({ reqId, trackPath })
    },
  })

  // 1. 断连元素在派发前直接跳过，不触发原生解码
  const detachedBefore = makeEl('detached1', false)
  sandbox.coverFor({ path: '/sdcard/Music/detached-before.mp3' }, detachedBefore)
  flushRaf()
  assert.equal(asyncCalls.length, 0)

  // 2. 派发后断连的元素在回调时跳过绘制，但结果仍写入 S.covers
  const rowEl = makeEl('row2', true)
  sandbox.coverFor({ path: '/sdcard/Music/detached-after.mp3' }, rowEl)
  flushRaf()
  assert.equal(asyncCalls.length, 1)
  rowEl.isConnected = false
  sandbox.window.__onCoverResp(asyncCalls[0].reqId, 'data:image/jpeg;base64,LATE')
  assert.equal(rowEl.style.backgroundImage, '')
  assert.equal(sandbox.S.covers.get('/sdcard/Music/detached-after.mp3'), 'data:image/jpeg;base64,LATE')

  // 3. 快速切歌：miniCover 先请求 A，尚未返回就切到 B，A 晚到不得覆盖 B
  const miniEl = makeEl('miniCover', true)
  sandbox.coverFor({ path: '/sdcard/Music/song-1.mp3' }, miniEl)
  flushRaf()
  const reqA = asyncCalls[1]
  sandbox.coverFor({ path: '/sdcard/Music/song-2.mp3' }, miniEl)
  flushRaf()
  const reqB = asyncCalls[2]

  sandbox.window.__onCoverResp(reqB.reqId, 'data:image/jpeg;base64,BBB')
  assert.equal(miniEl.style.backgroundImage, 'url("data:image/jpeg;base64,BBB")')
  sandbox.window.__onCoverResp(reqA.reqId, 'data:image/jpeg;base64,AAA')
  assert.equal(miniEl.style.backgroundImage, 'url("data:image/jpeg;base64,BBB")')
})

test('空结果写入 _coverMiss 不污染 S.covers，resetCoverRequests 清空在途表并忽略过期回调', () => {
  const asyncCalls = []
  const { sandbox, flushRaf, makeEl } = createHarness({
    coverAsync(reqId, trackPath) {
      asyncCalls.push({ reqId, trackPath })
    },
  })

  const missEl = makeEl('miss', true)
  sandbox.coverFor({ path: '/sdcard/Music/no-cover.mp3' }, missEl)
  flushRaf()
  assert.equal(asyncCalls.length, 1)

  sandbox.window.__onCoverResp(asyncCalls[0].reqId, '')
  assert.equal(sandbox.S.covers.has('/sdcard/Music/no-cover.mp3'), false)

  // 再次请求已标记缺失的曲目，不再派发原生调用
  sandbox.coverFor({ path: '/sdcard/Music/no-cover.mp3' }, missEl)
  flushRaf()
  assert.equal(asyncCalls.length, 1)

  // 发起新请求后调用 resetCoverRequests，过期回调应被丢弃
  const staleEl = makeEl('stale', true)
  sandbox.coverFor({ path: '/sdcard/Music/stale.mp3' }, staleEl)
  flushRaf()
  assert.equal(asyncCalls.length, 2)

  sandbox.resetCoverRequests()
  sandbox.window.__onCoverResp(asyncCalls[1].reqId, 'data:image/jpeg;base64,STALE')
  assert.equal(staleEl.style.backgroundImage, '')
  assert.equal(sandbox.S.covers.has('/sdcard/Music/stale.mp3'), false)
})

test('性能对比：异步 coverAsync 下 pumpJniCoverQueue 不阻塞 JS 帧（远低于 16.6ms 预算）', () => {
  // 模拟同步 A.cover 阻塞 25ms（单帧 2 张即 50ms 掉帧）
  const busyWait = (ms) => {
    const end = performance.now() + ms
    while (performance.now() < end) { /* simulate blocking JNI decode */ }
  }

  const syncHarness = createHarness({
    cover() {
      busyWait(20)
      return 'data:image/jpeg;base64,SYNC'
    },
  })
  for (let i = 0; i < 2; i++) {
    syncHarness.sandbox.coverFor(
      { path: `/sdcard/Music/sync-${i}.mp3` },
      syncHarness.makeEl(`s-${i}`, true)
    )
  }
  const tSync0 = performance.now()
  syncHarness.flushRaf()
  const syncElapsedMs = performance.now() - tSync0

  const asyncHarness = createHarness({
    coverAsync(reqId, trackPath) {
      // 非阻塞投递到原生后台线程池
      void reqId
      void trackPath
    },
  })
  for (let i = 0; i < 10; i++) {
    asyncHarness.sandbox.coverFor(
      { path: `/sdcard/Music/async-${i}.mp3` },
      asyncHarness.makeEl(`a-${i}`, true)
    )
  }
  const tAsync0 = performance.now()
  asyncHarness.flushRaf()
  const asyncElapsedMs = performance.now() - tAsync0

  assert.ok(syncElapsedMs >= 35, `同步基线应体现阻塞耗时，实测 ${syncElapsedMs.toFixed(2)}ms`)
  assert.ok(asyncElapsedMs < 16.6, `异步派发应远低于 16.6ms 帧预算，实测 ${asyncElapsedMs.toFixed(2)}ms`)
})
