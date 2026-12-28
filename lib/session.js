/**
 * 播放会话持久化编解码与存储模块（UMD）——桌面渲染层 / Android assets / Node 单测共用同一份实现
 *
 * 解决的问题：
 *   1. 移除桌面端/Android 硬编码的 500 首截断，采用「公共前缀 + 复目录表」无损压缩，
 *      让数千至上万首曲目的播放队列也能轻松落入 localStorage 预算。
 *   2. 拆分队列成员（`<prefix>:queue`）与轻量游标元数据（`<prefix>:session`）、
 *      播放进度（`<prefix>:pos`），切歌与定时进度保存不再反复序列化整条队列。
 *   3. 清空队列或删掉最后一首时立即删除全部持久化键，避免重启复活旧队列。
 *   4. 当极端大队列超出安全字节预算或触发 localStorage QuotaExceededError 时，
 *      自动降级为围绕当前曲目下标的居中窗口并同步校正保存后的下标，确保恢复仍命中当前曲目。
 *   5. 读取时同时兼容旧版（v1，内联 `queue`/`q` 数组）与新版（v2）格式，平滑升级。
 *
 * 加载方式：UMD。Node 下 `require('../lib/session')`；浏览器用普通 <script>
 * 引入后得到 `window.MusicPlaySession`（Android 侧是 assets/js/session.js 的逐字节同步副本）。
 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.MusicPlaySession = factory()
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  /** 单条压缩队列的默认安全字节预算（1 MiB，留足余量给曲库元数据/歌单/最近播放等其他键） */
  const DEFAULT_MAX_QUEUE_BYTES = 1024 * 1024

  const _encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

  /** 计算字符串的 UTF-8 字节长度 */
  function byteLength(str) {
    if (!str) return 0
    if (_encoder) return _encoder.encode(str).length
    // 兜底：无 TextEncoder 时的准确 UTF-8 长度估算
    let bytes = 0
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i)
      if (c < 0x80) bytes += 1
      else if (c < 0x800) bytes += 2
      else if (c >= 0xd800 && c <= 0xdbff) {
        bytes += 4
        i++
      } else bytes += 3
    }
    return bytes
  }

  /** 计算字符串数组的最长公共前缀（不截断 UTF-16 代理对） */
  function longestCommonPrefix(paths) {
    if (!Array.isArray(paths) || paths.length < 2) return ''
    const first = paths[0]
    let len = first.length
    for (let i = 1; i < paths.length && len > 0; i++) {
      const s = paths[i]
      if (s.length < len) len = s.length
      let k = 0
      while (k < len && first.charCodeAt(k) === s.charCodeAt(k)) k++
      len = k
    }
    if (len > 0) {
      const lastCode = first.charCodeAt(len - 1)
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) len--
    }
    return len > 0 ? first.slice(0, len) : ''
  }

  /** 将相对路径按最后一个 `/` 或 `\` 拆分为 [dirWithSep, fileName] */
  function splitDirFile(rel) {
    const slash = rel.lastIndexOf('/')
    const bslash = rel.lastIndexOf('\\')
    const cut = slash > bslash ? slash : bslash
    if (cut < 0) return ['', rel]
    return [rel.slice(0, cut + 1), rel.slice(cut + 1)]
  }

  /**
   * 编码曲目路径数组为紧凑对象：
   *   { v: 2, p: commonPrefix, d: repeatedDirs, f: Array<string | [dirIdx, fileName]> }
   * 仅把出现 >= 2 次的相对目录收入目录表 d，避免散落路径产生冗余表项。
   */
  function encodeQueue(paths) {
    if (!Array.isArray(paths) || !paths.length) {
      return { v: 2, p: '', d: [], f: [] }
    }
    const clean = []
    for (let i = 0; i < paths.length; i++) {
      if (typeof paths[i] === 'string') clean.push(paths[i])
    }
    if (!clean.length) return { v: 2, p: '', d: [], f: [] }
    if (clean.length === 1) return { v: 2, p: '', d: [], f: [clean[0]] }

    const prefix = longestCommonPrefix(clean)
    const pLen = prefix.length
    const dirCounts = new Map()
    const parts = new Array(clean.length)

    for (let i = 0; i < clean.length; i++) {
      const rel = pLen ? clean[i].slice(pLen) : clean[i]
      const pair = splitDirFile(rel)
      parts[i] = pair
      const dir = pair[0]
      if (dir) dirCounts.set(dir, (dirCounts.get(dir) || 0) + 1)
    }

    const dirs = []
    const dirIndex = new Map()
    for (const [dir, count] of dirCounts.entries()) {
      if (count >= 2) {
        dirIndex.set(dir, dirs.length)
        dirs.push(dir)
      }
    }

    const items = new Array(clean.length)
    for (let i = 0; i < clean.length; i++) {
      const dir = parts[i][0]
      const file = parts[i][1]
      const idx = dir ? dirIndex.get(dir) : undefined
      if (idx !== undefined) {
        items[i] = [idx, file]
      } else {
        items[i] = dir ? dir + file : file
      }
    }

    return { v: 2, p: prefix, d: dirs, f: items }
  }

  /** 解码压缩队列对象（兼容纯数组兜底），异常数据安全返回 [] */
  function decodeQueue(payload) {
    if (!payload) return []
    if (Array.isArray(payload)) {
      return payload.filter((x) => typeof x === 'string')
    }
    if (typeof payload !== 'object' || !Array.isArray(payload.f)) return []
    const prefix = typeof payload.p === 'string' ? payload.p : ''
    const dirs = Array.isArray(payload.d) ? payload.d : []
    const f = payload.f
    const out = []
    for (let i = 0; i < f.length; i++) {
      const entry = f[i]
      if (typeof entry === 'string') {
        out.push(prefix + entry)
      } else if (
        Array.isArray(entry) &&
        entry.length >= 2 &&
        Number.isInteger(entry[0]) &&
        entry[0] >= 0 &&
        entry[0] < dirs.length &&
        typeof entry[1] === 'string'
      ) {
        out.push(prefix + dirs[entry[0]] + entry[1])
      }
    }
    return out
  }

  /**
   * 计算围绕 curIdx 的居中窗口：
   * 返回 { items, start, cur }，保证 items[cur] === queuePaths[curIdx]。
   */
  function sliceCenteredWindow(queuePaths, curIdx, winSize) {
    const n = Array.isArray(queuePaths) ? queuePaths.length : 0
    if (!n) return { items: [], start: 0, cur: -1 }
    const safeCur = Number.isInteger(curIdx)
      ? Math.min(Math.max(0, curIdx), n - 1)
      : 0
    const size = Math.max(1, Math.min(n, Math.floor(winSize || 1)))
    if (size >= n) {
      return { items: queuePaths, start: 0, cur: safeCur }
    }
    const half = Math.floor(size / 2)
    let start = Math.max(0, safeCur - half)
    let end = start + size
    if (end > n) {
      end = n
      start = Math.max(0, end - size)
    }
    return {
      items: queuePaths.slice(start, end),
      start,
      cur: safeCur - start,
    }
  }

  /** 快速逐元素比较两个字符串数组是否完全相同 */
  function arraysEqual(a, b) {
    if (a === b) return true
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  function safeParse(raw) {
    if (!raw || typeof raw !== 'string') return null
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  }

  function defaultStorage() {
    try {
      return typeof localStorage !== 'undefined' ? localStorage : null
    } catch {
      return null
    }
  }

  /**
   * 创建带队列变更检测、压缩编码、超限居中窗口降级与清空清理的会话存储实例。
   *
   * @param {object} [options]
   * @param {Storage} [options.storage] 默认全局 localStorage
   * @param {string} [options.prefix] 键前缀，桌面端 'desk'，Android 'player'
   * @param {number} [options.maxQueueBytes] 压缩队列最大字节预算（默认 1 MiB）
   */
  function createSessionStore(options) {
    const opts = options || {}
    const prefix = opts.prefix || 'desk'
    const keys = {
      session: prefix + ':session',
      queue: prefix + ':queue',
      origQueue: prefix + ':origQueue',
      pos: prefix + ':pos',
    }
    const maxQueueBytes =
      typeof opts.maxQueueBytes === 'number' && opts.maxQueueBytes > 0
        ? opts.maxQueueBytes
        : DEFAULT_MAX_QUEUE_BYTES

    const getStorage = () => opts.storage || defaultStorage()

    // 内存缓存：记录上次成功落盘的完整队列快照与实际落盘窗口范围
    let lastSavedQueue = null
    let lastSavedOrigQueue = null
    let lastSavedQueueGen = null
    let origQueueKnownAbsent = false
    let savedWindowStart = 0
    let savedWindowLen = 0
    let lastPosPath = ''
    let lastPosSec = -1

    function clear() {
      const storage = getStorage()
      lastSavedQueue = null
      lastSavedOrigQueue = null
      lastSavedQueueGen = null
      origQueueKnownAbsent = true
      savedWindowStart = 0
      savedWindowLen = 0
      lastPosPath = ''
      lastPosSec = -1
      if (!storage) return
      try { storage.removeItem(keys.session) } catch { }
      try { storage.removeItem(keys.queue) } catch { }
      try { storage.removeItem(keys.origQueue) } catch { }
      try { storage.removeItem(keys.pos) } catch { }
    }

    function primeSavedQueue(queuePaths, queueGen) {
      if (Array.isArray(queuePaths) && queuePaths.length) {
        lastSavedQueue = queuePaths.slice()
        savedWindowStart = 0
        savedWindowLen = queuePaths.length
        lastSavedQueueGen = Number.isInteger(queueGen) ? queueGen : null
      } else {
        lastSavedQueue = null
        savedWindowStart = 0
        savedWindowLen = 0
        lastSavedQueueGen = null
      }
    }

    function primeSavedOrigQueue(origQueue) {
      if (Array.isArray(origQueue) && origQueue.length) {
        lastSavedOrigQueue = origQueue.slice()
        origQueueKnownAbsent = false
      } else {
        lastSavedOrigQueue = null
        origQueueKnownAbsent = true
      }
    }

    /**
     * 尝试把队列写入 keys.queue：先尝试全量压缩，若超字节预算或 setItem 抛错（配额满），
     * 则按围绕 curIdx 的居中窗口逐步折半重试，直到成功落盘或窗口缩至 1 仍失败。
     */
    function persistQueueWithFallback(storage, queuePaths, curIdx) {
      const n = queuePaths.length
      const fullJson = JSON.stringify(encodeQueue(queuePaths))
      const fullBytes = byteLength(fullJson)

      if (fullBytes <= maxQueueBytes) {
        try {
          storage.setItem(keys.queue, fullJson)
          return { ok: true, start: 0, len: n, cur: curIdx, windowed: false }
        } catch {
          // 触发 QuotaExceededError：落入下方居中窗口降级
        }
      }

      // 估算起始窗口大小：预算超限时按比例估算（留 10% 余量），配额异常时直接折半
      let winSize = fullBytes > maxQueueBytes
        ? Math.max(1, Math.min(n - 1, Math.floor(n * (maxQueueBytes / fullBytes) * 0.9)))
        : Math.max(1, Math.floor(n / 2))

      while (winSize >= 1) {
        const win = sliceCenteredWindow(queuePaths, curIdx, winSize)
        const json = JSON.stringify(encodeQueue(win.items))
        if (byteLength(json) <= maxQueueBytes) {
          try {
            storage.setItem(keys.queue, json)
            return {
              ok: true,
              start: win.start,
              len: win.items.length,
              cur: win.cur,
              windowed: win.items.length < n,
            }
          } catch {
            // 仍触发配额异常，继续缩窗
          }
        }
        if (winSize === 1) break
        winSize = Math.max(1, Math.floor(winSize / 2))
      }

      return { ok: false, start: 0, len: 0, cur: curIdx, windowed: false }
    }

    function save(params) {
      const storage = getStorage()
      if (!storage || !params) return { ok: false }

      const queuePaths = Array.isArray(params.queuePaths) ? params.queuePaths : []
      const posOnly = !!params.posOnly

      // 队列为空：非 posOnly 调用立即清除所有持久化键
      if (!queuePaths.length) {
        if (!posOnly) clear()
        return { ok: true, cleared: !posOnly }
      }

      let curIdx = Number.isInteger(params.cur) ? params.cur : -1
      if (curIdx < 0 || curIdx >= queuePaths.length) {
        curIdx = params.path ? queuePaths.indexOf(params.path) : -1
      }
      if (curIdx < 0) curIdx = 0

      const curPath = (typeof params.path === 'string' && params.path)
        ? params.path
        : (queuePaths[curIdx] || '')
      if (!curPath) {
        if (!posOnly) clear()
        return { ok: true, cleared: !posOnly }
      }

      const sec = Number.isFinite(params.pos) ? Math.max(0, Math.floor(params.pos)) : 0
      let queueWritten = false
      let sessionWritten = false
      let posWritten = false
      let windowed = false

      if (!posOnly) {
        const hasGen = Number.isInteger(params.queueGen)
        const sameQueue = (hasGen && lastSavedQueueGen !== null && lastSavedQueueGen === params.queueGen && lastSavedQueue !== null && lastSavedQueue.length === queuePaths.length)
          ? true
          : arraysEqual(lastSavedQueue, queuePaths)
        const insideSavedWindow =
          sameQueue &&
          savedWindowLen > 0 &&
          curIdx >= savedWindowStart &&
          curIdx < savedWindowStart + savedWindowLen

        let savedCur = curIdx - savedWindowStart
        if (!sameQueue || !insideSavedWindow) {
          const res = persistQueueWithFallback(storage, queuePaths, curIdx)
          if (res.ok) {
            lastSavedQueue = queuePaths.slice()
            lastSavedQueueGen = hasGen ? params.queueGen : null
            savedWindowStart = res.start
            savedWindowLen = res.len
            savedCur = res.cur
            queueWritten = true
            windowed = res.windowed
          } else {
            // 队列写入彻底失败时重置缓存，避免后续误判为已落盘
            lastSavedQueue = null
            lastSavedQueueGen = null
            savedWindowStart = 0
            savedWindowLen = 0
            savedCur = 0
          }
        } else {
          if (hasGen) lastSavedQueueGen = params.queueGen
          windowed = savedWindowLen < queuePaths.length
        }

        const origQueue = Array.isArray(params.originalQueue) ? params.originalQueue : null
        const needOrigKey = !!(origQueue && origQueue.length && !arraysEqual(origQueue, queuePaths))
        if (needOrigKey) {
          if (!arraysEqual(lastSavedOrigQueue, origQueue) || origQueueKnownAbsent) {
            const origJson = JSON.stringify(encodeQueue(origQueue))
            if (byteLength(origJson) <= maxQueueBytes) {
              try {
                storage.setItem(keys.origQueue, origJson)
                lastSavedOrigQueue = origQueue.slice()
                origQueueKnownAbsent = false
              } catch {
                lastSavedOrigQueue = null
                origQueueKnownAbsent = false
              }
            } else {
              try { storage.removeItem(keys.origQueue) } catch { }
              lastSavedOrigQueue = null
              origQueueKnownAbsent = true
            }
          }
        } else if (lastSavedOrigQueue !== null || !origQueueKnownAbsent) {
          try { storage.removeItem(keys.origQueue) } catch { }
          lastSavedOrigQueue = null
          origQueueKnownAbsent = true
        }

        const cursorObj = {
          v: 2,
          cur: savedCur,
          path: curPath,
        }
        if (typeof params.mode === 'string' && params.mode) {
          cursorObj.mode = params.mode
        }
        try {
          storage.setItem(keys.session, JSON.stringify(cursorObj))
          sessionWritten = true
        } catch { }
      }

      // 位置写入：posOnly 模式下若 (path, sec) 未变化则跳过
      if (!posOnly || curPath !== lastPosPath || sec !== lastPosSec) {
        try {
          storage.setItem(keys.pos, JSON.stringify({ path: curPath, pos: sec }))
          lastPosPath = curPath
          lastPosSec = sec
          posWritten = true
        } catch { }
      }

      return { ok: true, queueWritten, sessionWritten, posWritten, windowed }
    }

    function load() {
      const storage = getStorage()
      if (!storage) return null
      const rawSess = safeParse(storage.getItem(keys.session))
      if (!rawSess || typeof rawSess !== 'object') return null

      let version = 1
      let queue = []
      let originalQueue = []
      let cur = 0
      const path = typeof rawSess.path === 'string' ? rawSess.path : ''
      const mode = typeof rawSess.mode === 'string' ? rawSess.mode : ''

      if (rawSess.v === 2) {
        version = 2
        const rawQueue = safeParse(storage.getItem(keys.queue))
        queue = decodeQueue(rawQueue)
        const rawOrigStr = storage.getItem(keys.origQueue)
        const rawOrig = safeParse(rawOrigStr)
        if (rawOrig) originalQueue = decodeQueue(rawOrig)
        origQueueKnownAbsent = !rawOrigStr
        cur = Number.isInteger(rawSess.cur) ? rawSess.cur : 0
      } else {
        origQueueKnownAbsent = !storage.getItem(keys.origQueue)
        // 兼容旧版 v1：桌面端 { queue, qPos, path, mode } / Android { q, cur, path }
        version = 1
        if (Array.isArray(rawSess.queue)) {
          queue = rawSess.queue.filter((x) => typeof x === 'string')
        } else if (Array.isArray(rawSess.q)) {
          queue = rawSess.q.filter((x) => typeof x === 'string')
        }
        if (Array.isArray(rawSess.originalQueue)) {
          originalQueue = rawSess.originalQueue.filter((x) => typeof x === 'string')
        } else if (Array.isArray(rawSess.origQ)) {
          originalQueue = rawSess.origQ.filter((x) => typeof x === 'string')
        }
        if (Number.isInteger(rawSess.cur)) cur = rawSess.cur
        else if (Number.isInteger(rawSess.qPos)) cur = rawSess.qPos
      }

      if (!queue.length) return null

      const rawPos = safeParse(storage.getItem(keys.pos))
      const posObj = rawPos && typeof rawPos === 'object'
        ? {
            path: typeof rawPos.path === 'string' ? rawPos.path : '',
            pos: Number.isFinite(rawPos.pos) && rawPos.pos > 0 ? rawPos.pos : 0,
          }
        : null

      return { version, queue, originalQueue, cur, path, mode, posObj }
    }

    return {
      keys,
      save,
      load,
      clear,
      primeSavedQueue,
      primeSavedOrigQueue,
    }
  }

  return {
    DEFAULT_MAX_QUEUE_BYTES,
    byteLength,
    longestCommonPrefix,
    encodeQueue,
    decodeQueue,
    sliceCenteredWindow,
    createSessionStore,
  }
}))
