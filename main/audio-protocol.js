'use strict'
/**
 * main/audio-protocol.js — 受路径边界保护的本地音频流式自定义协议（music-audio://）
 *
 * 目的：替代经 IPC `fsp.readFile` 整文件拷贝（最高 120 MB）到渲染层的做法，
 * 直接通过 `fs.createReadStream` 将授权曲库内的音频文件流式传输给渲染层解码，
 * 同时完整保留 `lib/path-guard.js` 的目录白名单、应用代码目录隔离、音频扩展名校验与大小上限。
 */
const fs = require('fs')
const fsp = fs.promises
const path = require('path')
const { Readable } = require('stream')
const { assertAudioFileAsync } = require('../lib/path-guard')

const AUDIO_PROTOCOL_SCHEME = 'music-audio'
const AUDIO_PROTOCOL_HOST = 'local'
const MAX_AUDIO_DECODE_BYTES = 120 * 1024 * 1024

const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.webm': 'audio/webm',
  '.wma': 'audio/x-ms-wma',
  '.ape': 'audio/x-ape',
}

function getAudioMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase()
  return AUDIO_MIME_BY_EXT[ext] || 'application/octet-stream'
}

/**
 * 解析 `music-audio://local?path=<encodedPath>` 请求 URL，提取原始文件路径。
 * 非法协议、非法 host 或缺失 path 时返回 null。
 */
function parseAudioProtocolUrl(requestUrl) {
  try {
    const u = new URL(String(requestUrl || ''))
    if (u.protocol !== `${AUDIO_PROTOCOL_SCHEME}:`) return null
    if (u.hostname !== AUDIO_PROTOCOL_HOST) return null
    const filePath = u.searchParams.get('path')
    if (!filePath || typeof filePath !== 'string') return null
    return filePath
  } catch {
    return null
  }
}

/**
 * 必须在 `app.whenReady()` 之前调用，将 `music-audio` 注册为特权流式协议。
 */
function registerPrivilegedAudioScheme(protocolObj) {
  const proto = protocolObj || require('electron').protocol
  proto.registerSchemesAsPrivileged([
    {
      scheme: AUDIO_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ])
}

/**
 * 构造 `protocol.handle('music-audio', ...)` 处理函数。
 * 所有校验（方法、URL、路径边界、扩展名、文件类型与体积上限）均在打开文件流前完成。
 */
function createAudioProtocolHandler(deps = {}) {
  const maxBytes = Number.isFinite(deps.maxBytes) ? deps.maxBytes : MAX_AUDIO_DECODE_BYTES
  const assertAudioFile = deps.assertAudioFile || assertAudioFileAsync
  const stat = deps.stat || fsp.stat
  const createReadStream = deps.createReadStream || fs.createReadStream

  return async function handleAudioProtocolRequest(request) {
    const method = String((request && request.method) || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    const filePath = parseAudioProtocolUrl(request && request.url)
    if (!filePath) {
      return new Response('Bad Request', { status: 400 })
    }

    let checked
    try {
      checked = await assertAudioFile(filePath)
    } catch {
      return new Response('Forbidden', { status: 403 })
    }

    let st
    try {
      st = await stat(checked)
    } catch {
      return new Response('Not Found', { status: 404 })
    }

    if (!st || !st.isFile() || st.size <= 0) {
      return new Response('Not Found', { status: 404 })
    }
    if (st.size > maxBytes) {
      return new Response('Payload Too Large', { status: 413 })
    }

    const headers = {
      'Content-Type': getAudioMimeType(checked),
      'Content-Length': String(st.size),
      'Cache-Control': 'no-store',
    }

    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers })
    }

    const signal = request && request.signal
    if (signal && signal.aborted) {
      return new Response(null, { status: 499 })
    }

    const nodeStream = createReadStream(checked)
    if (signal && typeof signal.addEventListener === 'function') {
      const onAbort = () => {
        try { nodeStream.destroy() } catch { }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => {
        try { signal.removeEventListener('abort', onAbort) } catch { }
      }
      nodeStream.once('close', cleanup)
      nodeStream.once('end', cleanup)
      nodeStream.once('error', cleanup)
    }

    const webStream = Readable.toWeb(nodeStream)
    return new Response(webStream, { status: 200, headers })
  }
}

/**
 * 在 `app.whenReady()` 后挂载 `music-audio://` 协议处理器。
 */
function registerAudioProtocolHandler(protocolObj, deps) {
  const proto = protocolObj || require('electron').protocol
  proto.handle(AUDIO_PROTOCOL_SCHEME, createAudioProtocolHandler(deps))
}

module.exports = {
  AUDIO_PROTOCOL_SCHEME,
  AUDIO_PROTOCOL_HOST,
  MAX_AUDIO_DECODE_BYTES,
  getAudioMimeType,
  parseAudioProtocolUrl,
  registerPrivilegedAudioScheme,
  createAudioProtocolHandler,
  registerAudioProtocolHandler,
}
