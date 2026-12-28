/**
 * 播放队列状态转换控制器（纯函数）——桌面渲染层 / Android assets / Node 单测共用同一份实现
 *
 * 背景：桌面端与 Android 端此前在 hist 中保存原始数组下标，且在删歌/重扫后不清理
 * queuePaths，导致随机播放下移除或插队后「上一首」错位，或自动切歌遇到已删文件时停播。
 * 本模块把队列历史（路径栈）、插队、移除、剪枝与切歌步进统一抽成无 DOM 依赖的纯函数：
 *
 *   - clearQueue()
 *   - replaceQueue(paths, startPos)
 *   - pushHistory(hist, path, maxHist)
 *   - insertPlayNext({ queuePaths, pos, hist, path })
 *   - removeAt({ queuePaths, pos, hist, index })
 *   - pruneQueue({ queuePaths, pos, hist, isValidPath })
 *   - removePath({ queuePaths, pos, hist, path })
 *   - resolveStep({ queuePaths, pos, hist, mode, delta, autoEnded, maxHist, isValidPath, pickShuffleIndex })
 *
 * 加载方式：UMD。Node 下 `require('../lib/queue-state')`；浏览器里用普通 <script>
 * 引入后得到 `window.MusicPlayQueueState`（Android 侧是 assets/js/queue-state.js 的逐字节副本）。
 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.MusicPlayQueueState = factory()
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  const DEFAULT_MAX_HIST = 200

  function normalizeQueue(queuePaths) {
    if (!Array.isArray(queuePaths)) return []
    const out = []
    for (let i = 0; i < queuePaths.length; i++) {
      const p = queuePaths[i]
      if (typeof p === 'string' && p) out.push(p)
    }
    return out
  }

  function normalizeHist(hist) {
    if (!Array.isArray(hist)) return []
    const out = []
    for (let i = 0; i < hist.length; i++) {
      const p = hist[i]
      if (typeof p === 'string' && p) out.push(p)
    }
    return out
  }

  function normalizeMaxHist(maxHist) {
    return Number.isInteger(maxHist) && maxHist > 0 ? maxHist : DEFAULT_MAX_HIST
  }

  /** 清空队列并同时清空随机历史栈 */
  function clearQueue() {
    return { queuePaths: [], pos: -1, hist: [] }
  }

  /** 用新的曲目路径列表替换队列，同时清空随机历史栈 */
  function replaceQueue(paths, startPos) {
    const nextQueue = normalizeQueue(paths)
    if (!nextQueue.length) return { queuePaths: [], pos: -1, hist: [] }
    let nextPos = Number.isInteger(startPos) ? startPos : 0
    if (nextPos < 0 || nextPos >= nextQueue.length) nextPos = 0
    return { queuePaths: nextQueue, pos: nextPos, hist: [] }
  }

  /** 向路径历史栈压入一条非空路径字符串，保持最大容量上限 */
  function pushHistory(hist, path, maxHist) {
    const nextHist = normalizeHist(hist)
    if (typeof path !== 'string' || !path) return nextHist
    const cap = normalizeMaxHist(maxHist)
    nextHist.push(path)
    if (nextHist.length > cap) {
      nextHist.splice(0, nextHist.length - cap)
    }
    return nextHist
  }

  /**
   * 设为「下一首播放」：
   * - 队列为空或无有效游标时建立单曲队列并返回 action='play'
   * - 目标就是当前播放曲目时返回 action='already-playing'
   * - 否则将目标移至当前游标之后一位，保持游标仍指向原当前曲目，并保留路径历史
   */
  function insertPlayNext(options) {
    const opts = options || {}
    const queuePaths = normalizeQueue(opts.queuePaths)
    const pos = Number.isInteger(opts.pos) ? opts.pos : -1
    const hist = normalizeHist(opts.hist)
    const path = typeof opts.path === 'string' ? opts.path : ''

    if (!path) {
      return { changed: false, action: 'noop', queuePaths, pos, hist }
    }
    if (!queuePaths.length || pos < 0 || pos >= queuePaths.length) {
      return { changed: true, action: 'play', queuePaths: [path], pos: 0, hist: [] }
    }
    const curPath = queuePaths[pos]
    if (curPath === path) {
      return { changed: false, action: 'already-playing', queuePaths, pos, hist }
    }

    const nextQueue = queuePaths.slice()
    const existIdx = nextQueue.indexOf(path)
    let nextPos = pos
    if (existIdx >= 0) {
      nextQueue.splice(existIdx, 1)
      nextPos = existIdx < pos ? pos - 1 : pos
    }
    nextQueue.splice(nextPos + 1, 0, path)
    return { changed: true, action: 'inserted', queuePaths: nextQueue, pos: nextPos, hist }
  }

  /**
   * 按下标从队列中移除一项，调整当前游标，并清理不再存在于队列中的历史路径
   */
  function removeAt(options) {
    const opts = options || {}
    const queuePaths = normalizeQueue(opts.queuePaths)
    const pos = Number.isInteger(opts.pos) ? opts.pos : -1
    const hist = normalizeHist(opts.hist)
    const index = Number.isInteger(opts.index) ? opts.index : -1

    if (index < 0 || index >= queuePaths.length) {
      return { removed: false, wasCurrent: false, removedPath: null, queuePaths, pos, hist }
    }

    const removedPath = queuePaths[index]
    const wasCurrent = index === pos
    const nextQueue = queuePaths.slice()
    nextQueue.splice(index, 1)

    if (!nextQueue.length) {
      return { removed: true, wasCurrent, removedPath, queuePaths: [], pos: -1, hist: [] }
    }

    let nextPos = pos
    if (wasCurrent) {
      nextPos = Math.min(index, nextQueue.length - 1)
    } else if (index < pos) {
      nextPos = pos - 1
    }

    const stillInQueue = nextQueue.indexOf(removedPath) >= 0
    const nextHist = stillInQueue ? hist : hist.filter((p) => p !== removedPath)

    return {
      removed: true,
      wasCurrent,
      removedPath,
      queuePaths: nextQueue,
      pos: nextPos,
      hist: nextHist,
    }
  }

  /**
   * 根据有效路径断言（O(1) 曲库索引查表）剪枝队列与历史栈，并保持当前游标对齐：
   * - 当前曲目仍有效：游标精确左移已删除前缀数量，继续指向同一路径
   * - 当前曲目被剪枝或队列为空：游标置 -1，并标记 wasCurrent=true
   */
  function pruneQueue(options) {
    const opts = options || {}
    const queuePaths = normalizeQueue(opts.queuePaths)
    const pos = Number.isInteger(opts.pos) ? opts.pos : -1
    const hist = normalizeHist(opts.hist)
    const isValidPath = typeof opts.isValidPath === 'function'
      ? opts.isValidPath
      : function () { return true }

    const nextQueue = []
    const validSet = new Set()
    let removedBeforePos = 0
    let removedCount = 0
    let wasCurrent = false

    for (let i = 0; i < queuePaths.length; i++) {
      const p = queuePaths[i]
      if (isValidPath(p)) {
        nextQueue.push(p)
        validSet.add(p)
      } else {
        removedCount++
        if (i === pos) wasCurrent = true
        else if (pos >= 0 && i < pos) removedBeforePos++
      }
    }

    let nextPos = -1
    if (nextQueue.length && pos >= 0 && pos < queuePaths.length && !wasCurrent) {
      nextPos = pos - removedBeforePos
    }

    const nextHist = nextQueue.length
      ? hist.filter((p) => validSet.has(p))
      : []

    const changed = removedCount > 0 || nextPos !== pos || nextHist.length !== hist.length

    return {
      changed,
      removedCount,
      wasCurrent,
      queuePaths: nextQueue,
      pos: nextPos,
      hist: nextHist,
    }
  }

  /** 删除指定路径（deleteTrack / deleteTrackNow 共用） */
  function removePath(options) {
    const opts = options || {}
    const targetPath = typeof opts.path === 'string' ? opts.path : ''
    if (!targetPath) {
      return {
        changed: false,
        removedCount: 0,
        wasCurrent: false,
        queuePaths: normalizeQueue(opts.queuePaths),
        pos: Number.isInteger(opts.pos) ? opts.pos : -1,
        hist: normalizeHist(opts.hist),
      }
    }
    return pruneQueue({
      queuePaths: opts.queuePaths,
      pos: opts.pos,
      hist: opts.hist,
      isValidPath: function (p) { return p !== targetPath },
    })
  }

  /**
   * 统一计算「上一首 / 下一首 / 播完自动切歌」的下一步结果。
   * 跳过缺失曲目时严格限制为单趟扫描（最多检查 queuePaths.length 次），绝不死循环。
   *
   * @returns {{action: 'play'|'repeat-one'|'empty', pos: number, path: string|null, hist: string[]}}
   */
  function resolveStep(options) {
    const opts = options || {}
    const queuePaths = normalizeQueue(opts.queuePaths)
    const n = queuePaths.length
    if (!n) return { action: 'empty', pos: -1, path: null, hist: [] }

    const pos = Number.isInteger(opts.pos) ? opts.pos : -1
    const mode = opts.mode || 'loop'
    const delta = typeof opts.delta === 'number' && opts.delta < 0 ? -1 : 1
    const autoEnded = Boolean(opts.autoEnded)
    const maxHist = normalizeMaxHist(opts.maxHist)
    const isValidPath = typeof opts.isValidPath === 'function'
      ? opts.isValidPath
      : function () { return true }
    const pickShuffleIndex = typeof opts.pickShuffleIndex === 'function'
      ? opts.pickShuffleIndex
      : null

    const nextHist = normalizeHist(opts.hist)

    // 1. 单曲循环（播完自动触发）：若当前曲目仍有效则重播当前曲目，否则降级为单趟跳过
    if (autoEnded && mode === 'one' && pos >= 0 && pos < n) {
      const curPath = queuePaths[pos]
      if (isValidPath(curPath)) {
        return { action: 'repeat-one', pos, path: curPath, hist: nextHist }
      }
    }

    // 2. 随机模式回退：按路径出栈，直到命中既在当前队列中又存在于曲库的有效路径
    if (mode === 'shuffle' && delta < 0) {
      while (nextHist.length) {
        const prevPath = nextHist.pop()
        const idx = queuePaths.indexOf(prevPath)
        if (idx >= 0 && isValidPath(prevPath)) {
          return { action: 'play', pos: idx, path: prevPath, hist: nextHist }
        }
      }
      // 历史栈已耗尽或全部失效：退化为带单趟跳过保护的顺序回退
    }

    // 3. 随机模式前进：先按随机策略选候选项，若缺失则单趟顺序探测至多 n 次
    if (mode === 'shuffle' && delta > 0) {
      let cand = pickShuffleIndex ? pickShuffleIndex(pos, queuePaths) : 0
      if (!Number.isInteger(cand) || cand < 0 || cand >= n) {
        cand = pos >= 0 && pos < n ? (pos + 1) % n : 0
      }

      let found = -1
      let selfFallback = -1
      for (let tried = 0; tried < n; tried++) {
        const idx = (cand + tried) % n
        if (!isValidPath(queuePaths[idx])) continue
        if (idx !== pos || n === 1) {
          found = idx
          break
        }
        selfFallback = idx
      }
      if (found < 0) found = selfFallback
      if (found < 0) {
        return { action: 'empty', pos: -1, path: null, hist: [] }
      }

      const curPath = (pos >= 0 && pos < n) ? queuePaths[pos] : null
      const pushedHist = (curPath && found !== pos && isValidPath(curPath))
        ? pushHistory(nextHist, curPath, maxHist)
        : nextHist

      return { action: 'play', pos: found, path: queuePaths[found], hist: pushedHist }
    }

    // 4. 顺序切歌 / 历史耗尽回退：单趟环绕探测，最多检查 n 次
    const start = (pos < 0 || pos >= n)
      ? (delta < 0 ? n - 1 : 0)
      : ((pos + delta) % n + n) % n

    for (let tried = 0; tried < n; tried++) {
      const idx = ((start + tried * delta) % n + n) % n
      const p = queuePaths[idx]
      if (isValidPath(p)) {
        return { action: 'play', pos: idx, path: p, hist: nextHist }
      }
    }

    return { action: 'empty', pos: -1, path: null, hist: [] }
  }

  return {
    DEFAULT_MAX_HIST,
    clearQueue,
    replaceQueue,
    pushHistory,
    insertPlayNext,
    removeAt,
    pruneQueue,
    removePath,
    resolveStep,
  }
}))
