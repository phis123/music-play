/**
 * 单曲删除基准测试：对比全量 rescan（handleScan）与增量变更（handleDelete + removeTrackByPath）
 * 在 N = 500 / 2,000 / 5,000 首曲库下的耗时、stat/readdir 次数与 scan-cache.json 写入量。
 *
 * 用法：
 *   node tools/bench-mutation-rescan.mjs
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import Module from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LIB_PATH = path.join(ROOT, 'main', 'library.js')
const PATH_GUARD_PATH = path.join(ROOT, 'lib', 'path-guard.js')

const WAV_HEADER = Buffer.from(
  'RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00',
  'binary'
)

function loadLibrary(userDataDir, musicRoot) {
  process.env.MUSIC_ROOT = musicRoot
  delete require.cache[LIB_PATH]
  delete require.cache[PATH_GUARD_PATH]
  const fakeElectron = {
    app: { getPath: (name) => (name === 'userData' ? userDataDir : musicRoot) },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { trashItem: async (p) => { await fsp.unlink(p) } },
    nativeImage: null,
  }
  const fakeWindows = { getMainWindow: () => null }
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron
    if (request === './windows' && parent && parent.filename === LIB_PATH) return fakeWindows
    return origLoad.apply(this, arguments)
  }
  try {
    return require(LIB_PATH)
  } finally {
    Module._load = origLoad
  }
}

async function benchSize(N, stateMod) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `mp-bench-${N}-`))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })

  const paths = []
  for (let i = 0; i < N; i++) {
    const p = path.join(musicRoot, `track_${String(i).padStart(5, '0')}.wav`)
    fs.writeFileSync(p, WAV_HEADER)
    paths.push(p)
  }

  const library = loadLibrary(userData, musicRoot)
  // 预热首次扫描，建立 scan-cache.json
  const initScan = await library.handleScan(null, musicRoot)
  stateMod.setTracks(initScan.tracks.slice())

  const origStat = fsp.stat
  const origReaddir = fsp.readdir
  const origWriteFile = fsp.writeFile
  let stats = 0
  let readdirs = 0
  let cacheWrites = 0
  let cacheBytes = 0

  fsp.stat = async function (...args) { stats++; return origStat.apply(this, args) }
  fsp.readdir = async function (...args) { readdirs++; return origReaddir.apply(this, args) }
  fsp.writeFile = async function (p, data, ...rest) {
    if (String(p).includes('scan-cache.json')) {
      cacheWrites++
      cacheBytes += Buffer.byteLength(String(data), 'utf8')
    }
    return origWriteFile.call(this, p, data, ...rest)
  }

  try {
    // Before: 删除 1 首后触发完整 handleScan + setTracks
    const victimBefore = paths[N - 1]
    stats = 0; readdirs = 0; cacheWrites = 0; cacheBytes = 0
    const t0 = performance.now()
    await library.handleDelete(victimBefore)
    const rescanned = await library.handleScan(null, musicRoot)
    stateMod.setTracks(rescanned.tracks)
    const beforeMs = performance.now() - t0
    const beforeStats = { stats, readdirs, cacheWrites, cacheKiB: +(cacheBytes / 1024).toFixed(1) }

    // After: 删除 1 首后仅走 handleDelete + removeTrackByPath（零 handleScan）
    const victimAfter = paths[N - 2]
    stats = 0; readdirs = 0; cacheWrites = 0; cacheBytes = 0
    const t1 = performance.now()
    const delRes = await library.handleDelete(victimAfter)
    if (delRes && delRes.ok) stateMod.removeTrackByPath(victimAfter)
    const afterMs = performance.now() - t1
    const afterStats = { stats, readdirs, cacheWrites, cacheKiB: +(cacheBytes / 1024).toFixed(1) }

    library.flushScanCacheSync()
    const speedup = beforeMs / Math.max(afterMs, 0.001)
    return { N, beforeMs, afterMs, speedup, beforeStats, afterStats }
  } finally {
    fsp.stat = origStat
    fsp.readdir = origReaddir
    fsp.writeFile = origWriteFile
    fs.rmSync(base, { recursive: true, force: true })
  }
}

const stateMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/core/state.js')).href)

console.log('=== Single-Track Deletion Benchmark (Full Rescan vs Incremental Mutation) ===')
for (const N of [500, 2000, 5000]) {
  const r = await benchSize(N, stateMod)
  console.log(
    `N=${String(r.N).padStart(4)} | before=${r.beforeMs.toFixed(2)}ms (stats=${r.beforeStats.stats}, readdirs=${r.beforeStats.readdirs}, cacheWrites=${r.beforeStats.cacheWrites}, ${r.beforeStats.cacheKiB} KiB)` +
    ` | after=${r.afterMs.toFixed(3)}ms (stats=${r.afterStats.stats}, readdirs=${r.afterStats.readdirs}, cacheWrites=${r.afterStats.cacheWrites}, ${r.afterStats.cacheKiB} KiB)` +
    ` | speedup=${r.speedup.toFixed(1)}x`
  )
}
