'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { pickNextShuffleIndex } = require('../lib/random')

const ROOT = path.resolve(__dirname, '..')
const STORE_JS = path.join(ROOT, 'android/app/assets/js/core/store.js')
const SETTINGS_EVENTS_JS = path.join(ROOT, 'android/app/assets/js/events/settings.js')

function createMockLocalStorage(initial = {}, opts = {}) {
  const map = new Map(Object.entries(initial))
  const stats = { getItem: 0, setItem: 0, removeItem: 0, getItemByKey: {} }
  const storage = {
    get length() { return map.size },
    key(i) { return Array.from(map.keys())[i] ?? null },
    getItem(k) {
      stats.getItem++
      stats.getItemByKey[k] = (stats.getItemByKey[k] || 0) + 1
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      stats.setItem++
      if (opts.throwOnSet) throw new Error('QuotaExceededError')
      map.set(k, String(v))
    },
    removeItem(k) {
      stats.removeItem++
      if (opts.throwOnRemove) throw new Error('StorageError')
      map.delete(k)
    },
  }
  return { storage, map, stats }
}

function loadAndroidStore(initialStorage = {}, opts = {}) {
  const mock = createMockLocalStorage(initialStorage, opts)
  const ctx = {
    window: {},
    localStorage: mock.storage,
    console,
    setTimeout,
    clearTimeout,
  }
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(STORE_JS, 'utf8'), ctx, { filename: 'android/store.js' })
  return { ctx, ...mock }
}

function seeded(seed) {
  let s = seed >>> 0
  return function () {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

test('Android store：getPlayCounts/getPlayCount 仅首次解析 mob:playCounts，并返回浅拷贝', () => {
  const { ctx, stats } = loadAndroidStore({
    'mob:playCounts': JSON.stringify({ '/a.mp3': 3, '/b.mp3': 7 }),
  })

  assert.equal(ctx.getPlayCount('/a.mp3'), 3)
  assert.equal(ctx.getPlayCount('/b.mp3'), 7)
  assert.equal(ctx.getPlayCount('/missing.mp3'), 0)
  assert.equal(ctx.getPlayCount(''), 0)
  assert.equal(ctx.getPlayCount(null), 0)
  assert.equal(stats.getItemByKey['mob:playCounts'], 1)

  const copy = ctx.getPlayCounts()
  assert.deepEqual({ ...copy }, { '/a.mp3': 3, '/b.mp3': 7 })
  copy['/a.mp3'] = 999
  copy['/injected.mp3'] = 42

  assert.equal(ctx.getPlayCount('/a.mp3'), 3)
  assert.equal(ctx.getPlayCount('/injected.mp3'), 0)
  assert.deepEqual({ ...ctx.getPlayCounts() }, { '/a.mp3': 3, '/b.mp3': 7 })
  assert.equal(stats.getItemByKey['mob:playCounts'], 1)
})

test('Android store：incPlayCount 写通缓存与 localStorage，clearPlayCounts 同步清空两者', () => {
  const { ctx, map, stats } = loadAndroidStore({
    'mob:playCounts': JSON.stringify({ '/a.mp3': 2 }),
  })

  ctx.incPlayCount('')
  assert.equal(stats.setItem, 0)

  ctx.incPlayCount('/a.mp3')
  ctx.incPlayCount('/b.mp3')
  assert.equal(ctx.getPlayCount('/a.mp3'), 3)
  assert.equal(ctx.getPlayCount('/b.mp3'), 1)
  assert.deepEqual(JSON.parse(map.get('mob:playCounts')), { '/a.mp3': 3, '/b.mp3': 1 })
  assert.equal(stats.getItemByKey['mob:playCounts'], 1)

  assert.equal(typeof ctx.window.MP.store.clearPlayCounts, 'function')
  ctx.window.MP.store.clearPlayCounts()
  assert.equal(map.has('mob:playCounts'), false)
  assert.equal(ctx.getPlayCount('/a.mp3'), 0)
  assert.deepEqual({ ...ctx.getPlayCounts() }, {})
  assert.equal(stats.removeItem, 1)
  assert.equal(stats.getItemByKey['mob:playCounts'], 1)
})

test('Android store：边界值（缺失、损坏 JSON、非对象 JSON、配额溢出）均安全兜底', () => {
  for (const raw of [undefined, '', '{invalid', 'null', '123', '"hello"', '[1,2,3]', 'true']) {
    const initial = raw === undefined ? {} : { 'mob:playCounts': raw }
    const { ctx } = loadAndroidStore(initial)
    assert.deepEqual({ ...ctx.getPlayCounts() }, {})
    assert.equal(ctx.getPlayCount('/x.mp3'), 0)
    ctx.incPlayCount('/x.mp3')
    assert.equal(ctx.getPlayCount('/x.mp3'), 1)
  }

  const { ctx } = loadAndroidStore(
    { 'mob:playCounts': JSON.stringify({ '/a.mp3': 1 }) },
    { throwOnSet: true, throwOnRemove: true },
  )
  assert.doesNotThrow(() => ctx.incPlayCount('/a.mp3'))
  assert.equal(ctx.getPlayCount('/a.mp3'), 2)
  assert.doesNotThrow(() => ctx.clearPlayCounts())
  assert.equal(ctx.getPlayCount('/a.mp3'), 0)
})

test('Android events/settings.js：清空统计调用 clearPlayCounts 而非直调 localStorage.removeItem', () => {
  const src = fs.readFileSync(SETTINGS_EVENTS_JS, 'utf8')
  assert.match(src, /clearPlayCounts\s*\(\s*\)/)
  assert.doesNotMatch(src, /localStorage\.removeItem\(\s*['"]mob:playCounts['"]\s*\)/)
})

test('回归：rare-first 随机切歌 500 首时仅读一次 mob:playCounts 且选曲结果与未缓存一致', () => {
  const trackCount = 500
  const queuePaths = Array.from({ length: trackCount }, (_, i) => `/storage/emulated/0/Music/track-${i}.mp3`)
  const rawCounts = {}
  for (let i = 0; i < trackCount; i++) {
    rawCounts[queuePaths[i]] = (i * 7 + 3) % 25
  }

  const { ctx, stats } = loadAndroidStore({
    'mob:playCounts': JSON.stringify(rawCounts),
  })

  const referencePlayCountOf = (p) => +(rawCounts[p] || 0)

  const cachedPlayed = new Set()
  const uncachedPlayed = new Set()
  const rngCached = seeded(20261221)
  const rngUncached = seeded(20261221)

  let cachedPos = 0
  let uncachedPos = 0

  for (let step = 0; step < 5; step++) {
    const idxCached = pickNextShuffleIndex({
      queuePaths,
      qPos: cachedPos,
      strategy: 'rare-first',
      playedSet: cachedPlayed,
      playCountOf: ctx.getPlayCount,
      random: rngCached,
    })
    const idxUncached = pickNextShuffleIndex({
      queuePaths,
      qPos: uncachedPos,
      strategy: 'rare-first',
      playedSet: uncachedPlayed,
      playCountOf: referencePlayCountOf,
      random: rngUncached,
    })

    assert.equal(idxCached, idxUncached, `第 ${step + 1} 次 rare-first 选曲结果应与未缓存实现一致`)
    cachedPos = idxCached
    uncachedPos = idxUncached
    ctx.incPlayCount(queuePaths[cachedPos])
    rawCounts[queuePaths[uncachedPos]] = (rawCounts[queuePaths[uncachedPos]] || 0) + 1
  }

  assert.ok(
    (stats.getItemByKey['mob:playCounts'] || 0) <= 1,
    `500 首曲库 rare-first 切歌应至多读取 1 次 mob:playCounts，实测 ${stats.getItemByKey['mob:playCounts']}`,
  )
  assert.equal(stats.getItemByKey['mob:playCounts'], 1)
})
