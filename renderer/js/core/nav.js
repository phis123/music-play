/**
 * core/nav.js — 路由切换的让出调度（避免切换时阻塞帧）
 * 本文件由 renderer/js/app.js 阶段4 模块化拆分而来：函数体逐字保留，仅新增 import/export。
 */


/* ---------------- 换页主线程让出 + 全局任务进度与报错中心 (0.4.3) ---------------- */
export let _navYieldUntil = 0

let _impChunkRaf = 0
let _songChunkToken = 0
let _queueChunkToken = 0

/** 取消「批量导入分片渲染」占用的 rAF（切页时调用，避免旧列表继续往新视图里追加） */
export function cancelImpChunks() {
  if (_impChunkRaf) { cancelAnimationFrame(_impChunkRaf); _impChunkRaf = 0 }
}
/** 记录/清空分片渲染的 rAF 句柄（跨模块只能通过访问器读，不能直接写 import 绑定） */
export function setImpChunkRaf(id) { _impChunkRaf = id }

/** 列表分片渲染代际号：切页/重新筛选时递增以取消旧的分片循环 */
export function nextSongChunkToken() { return ++_songChunkToken }
export function getSongChunkToken() { return _songChunkToken }

/** 播放队列抽屉分片渲染代际号：关闭/重绘/切页时递增以取消旧的分片循环 */
export function nextQueueChunkToken() { return ++_queueChunkToken }
export function getQueueChunkToken() { return _queueChunkToken }
export function cancelQueueChunks() { _queueChunkToken++ }

export function markNavTransition() {
  _navYieldUntil = Date.now() + 240
  _songChunkToken++
  _queueChunkToken++
  cancelImpChunks()
}

export async function waitNavYield() {
  const rem = _navYieldUntil - Date.now()
  if (rem > 0) await new Promise((r) => setTimeout(r, rem))
}
