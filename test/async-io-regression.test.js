'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { monitorEventLoopDelay } = require('node:perf_hooks')
const NodeID3 = require('node-id3')
const {
  authorizeDir,
  resetAuthorizedDirs,
  assertInsideLibrary,
  assertInsideLibraryAsync,
  assertSafeWriteTarget,
  assertSafeWriteTargetAsync,
} = require('../lib/path-guard')
const { decodeBody, MAX_HTTP_TEXT_BYTES } = require('../lib/weapi')

const REPO_ROOT = path.resolve(__dirname, '..')

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
}

function stripNamedFunction(src, fnName) {
  const sig = `function ${fnName}()`
  const start = src.indexOf(sig)
  assert.ok(start >= 0, `main/library.js 必须保留 ${fnName}（will-quit 同步落盘）`)
  const open = src.indexOf('{', start)
  assert.ok(open > start, `应能定位 ${fnName} 函数体起始括号`)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(0, start) + src.slice(i + 1)
    }
  }
  assert.fail(`应能定位 ${fnName} 结束边界`)
}

function stripAllowedWillQuitSyncFns(src) {
  return stripNamedFunction(
    stripNamedFunction(src, 'flushLoudnessCacheSync'),
    'flushScanCacheSync'
  )
}

test('回归守门：主进程异步热路径不得回退同步 fs.*Sync / zlib.*Sync / NodeID3.write', () => {
  const targets = [
    { rel: 'main/library.js', transform: stripAllowedWillQuitSyncFns },
    { rel: 'main/net.js' },
    { rel: 'main/diag.js' },
    { rel: 'lib/weapi.js' },
    { rel: 'netapi.js' },
  ]
  const forbidden = [
    { name: 'fs.*Sync', re: /\bfs\.[a-zA-Z0-9_]+Sync\b/g },
    { name: 'zlib.*Sync', re: /\bzlib\.[a-zA-Z0-9_]+Sync\b/g },
    { name: 'NodeID3.write', re: /\bNodeID3\.write\s*\(/g },
  ]

  for (const item of targets) {
    let code = fs.readFileSync(path.join(REPO_ROOT, item.rel), 'utf8')
    if (item.transform) code = item.transform(code)
    code = stripComments(code)
    for (const rule of forbidden) {
      const matches = code.match(rule.re)
      assert.equal(
        matches,
        null,
        `${item.rel} 不得包含同步调用 ${rule.name}，发现：${matches ? matches.join(', ') : ''}`
      )
    }
  }
})

test('handleLyricsGet：命中双语配对歌词立即短路，无配对时保持 7 候选优先级顺序', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-play-lrc-shortcircuit-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const audioPath = path.join(dir, 'track.mp3')
  fs.writeFileSync(audioPath, 'fake-mp3')

  // 用最小 electron 桩加载 main/library.js（测试结束后恢复 Module._load）
  const origLoad = Module._load
  const libModulePath = require.resolve('../main/library')
  const winModulePath = require.resolve('../main/windows')
  delete require.cache[libModulePath]
  delete require.cache[winModulePath]
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: { getPath: () => dir, getVersion: () => '0.0.0' },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        shell: { trashItem: async () => {} },
        nativeImage: { createFromBuffer: () => null },
      }
    }
    return origLoad.apply(this, arguments)
  }
  t.after(() => {
    Module._load = origLoad
    delete require.cache[libModulePath]
    delete require.cache[winModulePath]
  })

  const library = require('../main/library')
  resetAuthorizedDirs()
  authorizeDir(dir)

  // 场景 1：第 1 个候选 track.lrc 即有双语配对 -> 短路返回，不再读后续候选
  const pairedLrc = '[00:01.00]Hello\n[00:01.00]你好\n'
  const singleLrc = '[00:01.00]Only one line\n'
  fs.writeFileSync(path.join(dir, 'track.lrc'), pairedLrc, 'utf8')
  fs.writeFileSync(path.join(dir, 'track.双语.lrc'), pairedLrc, 'utf8')

  const accessed = []
  const origAccess = fs.promises.access
  fs.promises.access = async function (p, ...args) {
    accessed.push(path.basename(String(p)))
    return origAccess.call(this, p, ...args)
  }
  t.after(() => { fs.promises.access = origAccess })

  const r1 = await library.handleLyricsGet(audioPath)
  assert.equal(r1.source, 'lrc')
  assert.equal(r1.file, 'track.lrc')
  assert.ok(r1.paired > 0)
  assert.deepEqual(accessed, ['track.lrc'], '命中首个配对候选后应立即短路，不探测后续 6 个候选')

  // 场景 2：第 1 个无配对、第 2 个有配对 -> 命中第 2 个并短路（不探测第 3..7 个）
  accessed.length = 0
  fs.writeFileSync(path.join(dir, 'track.lrc'), singleLrc, 'utf8')
  const r2 = await library.handleLyricsGet(audioPath)
  assert.equal(r2.source, 'lrc')
  assert.equal(r2.file, 'track.双语.lrc')
  assert.ok(r2.paired > 0)
  assert.deepEqual(accessed, ['track.lrc', 'track.双语.lrc'])

  // 场景 3：全部无配对 -> 保持候选顺序，优先返回排在前面的 track.lrc
  accessed.length = 0
  fs.writeFileSync(path.join(dir, 'track.双语.lrc'), singleLrc, 'utf8')
  fs.writeFileSync(path.join(dir, 'track.trans.lrc'), singleLrc, 'utf8')
  const r3 = await library.handleLyricsGet(audioPath)
  assert.equal(r3.source, 'lrc')
  assert.equal(r3.file, 'track.lrc')
  assert.equal(r3.paired, 0)
})

test('事件循环延迟回归：异步路径校验 + 16MB 解压 + 10MB MP3 标签写入不阻塞主线程', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-play-eld-bench-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  resetAuthorizedDirs()
  authorizeDir(dir)

  // 1) 目录路径校验样本（200 个文件）
  const files = []
  for (let i = 0; i < 200; i++) {
    const fp = path.join(dir, `track-${i}.mp3`)
    fs.writeFileSync(fp, 'x')
    files.push(fp)
  }

  // 2) 16MB 压缩载荷（略低于上限以便成功解压）
  const rawPayload = Buffer.alloc(MAX_HTTP_TEXT_BYTES - 1024, 0x61)
  const gzPayload = zlib.gzipSync(rawPayload)

  // 3) 10MB 合成 MP3（用于 NodeID3 写入）
  const mp3SyncPath = path.join(dir, 'big-sync.mp3')
  const mp3AsyncPath = path.join(dir, 'big-async.mp3')
  const bigMp3 = Buffer.alloc(10 * 1024 * 1024, 0x00)
  bigMp3[0] = 0xff
  bigMp3[1] = 0xfb
  fs.writeFileSync(mp3SyncPath, bigMp3)
  fs.writeFileSync(mp3AsyncPath, bigMp3)
  const tags = { title: 'Bench Song', artist: 'Bench Artist', album: 'Bench Album' }

  // --- 同步基线测量（必须在 enable 后进入事件循环回调中执行，否则首轮阻塞不会被采样） ---
  const syncHist = monitorEventLoopDelay({ resolution: 1 })
  syncHist.enable()
  await new Promise((resolve) => {
    setTimeout(() => {
      for (const fp of files) {
        assertInsideLibrary(fp, dir)
        assertSafeWriteTarget(fp + '.lrc', dir)
      }
      const syncDecoded = zlib.gunzipSync(gzPayload, { maxOutputLength: MAX_HTTP_TEXT_BYTES })
      assert.equal(syncDecoded.length, rawPayload.length)
      NodeID3.write(tags, mp3SyncPath)
      resolve()
    }, 5)
  })
  await new Promise((r) => setTimeout(r, 20))
  syncHist.disable()
  const syncMaxMs = syncHist.max / 1e6

  // --- 异步实现测量 ---
  const asyncHist = monitorEventLoopDelay({ resolution: 1 })
  asyncHist.enable()
  let timerTicks = 0
  const ticker = setInterval(() => { timerTicks++ }, 2)
  try {
    await new Promise((r) => setTimeout(r, 5))
    for (const fp of files) {
      await assertInsideLibraryAsync(fp, dir)
      await assertSafeWriteTargetAsync(fp + '.lrc', dir)
    }
    const [asyncDecoded] = await Promise.all([
      decodeBody(gzPayload, 'gzip'),
      NodeID3.Promise.write(tags, mp3AsyncPath),
    ])
    assert.equal(asyncDecoded.length, rawPayload.length)
  } finally {
    clearInterval(ticker)
  }
  await new Promise((r) => setTimeout(r, 20))
  asyncHist.disable()
  const asyncMaxMs = asyncHist.max / 1e6

  // 验证异步写出的 MP3 确实包含 ID3v2 头
  const writtenHead = fs.readFileSync(mp3AsyncPath).subarray(0, 3).toString('ascii')
  assert.equal(writtenHead, 'ID3')

  t.diagnostic(`event-loop max delay: sync=${syncMaxMs.toFixed(2)}ms, async=${asyncMaxMs.toFixed(2)}ms, timerTicks=${timerTicks}`)
  assert.ok(timerTicks > 0, `异步执行期间定时器应正常触发，实际 timerTicks=${timerTicks}`)
  assert.ok(
    asyncMaxMs < syncMaxMs,
    `异步峰值事件循环延迟 (${asyncMaxMs.toFixed(2)}ms) 应低于同步基线 (${syncMaxMs.toFixed(2)}ms)`
  )
})
