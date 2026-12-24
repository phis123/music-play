'use strict'
/**
 * lib/cover-image.js — 纯 JS 图片头解析（JPEG SOF / PNG IHDR / GIF / WebP）
 *
 * 用于主进程在不调用同步 nativeImage 解码的前提下，判断内嵌封面尺寸与格式：
 * - 小图（<= 160x160）：直接原子写入磁盘封面缓存，无需渲染进程缩放；
 * - 大图（> 160x160）或未知尺寸：以 .raw.<ext> 写入磁盘缓存，由渲染进程离屏缩放一次后回写 160px JPEG。
 * - 同时用于校验渲染进程通过 cover:saveThumb 回写的缩略图确为合法且 <= 160x160 的 JPEG。
 */

const MAX_THUMB_DIM = 160

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase()
  if (m.includes('png')) return 'png'
  if (m.includes('webp')) return 'webp'
  if (m.includes('gif')) return 'gif'
  if (m.includes('bmp')) return 'bmp'
  return 'jpg'
}

/**
 * 解析 PNG IHDR（固定 8 字节签名 + 4 字节长度 + "IHDR" + 4 字节宽 + 4 字节高）
 */
function parsePngDimensions(buf) {
  if (buf.length < 24) return null
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47 ||
    buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    return null
  }
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
    return { format: 'png', ext: 'png', width: 0, height: 0 }
  }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return { format: 'png', ext: 'png', width, height }
}

/**
 * 解析 JPEG SOF 段（SOF0..SOF15，排除 DHT 0xC4 / JPG 0xC8 / DAC 0xCC）
 */
function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let offset = 2
  while (offset + 1 < buf.length) {
    // 跳过填充 0xFF 字节
    while (offset < buf.length && buf[offset] !== 0xff) offset++
    while (offset < buf.length && buf[offset] === 0xff) offset++
    if (offset >= buf.length) break
    const marker = buf[offset++]
    // 无长度字段的独立标记（RST0..7, SOI, EOI, TEM）
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (marker === 0xd9 || marker === 0xda) break // EOI / SOS：扫描数据开始，不再含 SOF
    if (offset + 2 > buf.length) break
    const segLen = buf.readUInt16BE(offset)
    if (segLen < 2 || offset + segLen > buf.length) break
    const isSof = (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    )
    if (isSof && segLen >= 7) {
      const height = buf.readUInt16BE(offset + 3)
      const width = buf.readUInt16BE(offset + 5)
      return { format: 'jpeg', ext: 'jpg', width, height }
    }
    offset += segLen
  }
  return { format: 'jpeg', ext: 'jpg', width: 0, height: 0 }
}

/**
 * 解析 GIF87a / GIF89a 逻辑屏宽高
 */
function parseGifDimensions(buf) {
  if (buf.length < 10) return null
  const hdr = buf.subarray(0, 6).toString('ascii')
  if (hdr !== 'GIF87a' && hdr !== 'GIF89a') return null
  return {
    format: 'gif',
    ext: 'gif',
    width: buf.readUInt16LE(6),
    height: buf.readUInt16LE(8),
  }
}

/**
 * 解析 WebP（VP8X / VP8L / VP8 ）宽高
 */
function parseWebpDimensions(buf) {
  if (buf.length < 16) return null
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return null
  }
  const chunk = buf.subarray(12, 16).toString('ascii')
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
    return { format: 'webp', ext: 'webp', width, height }
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return { format: 'webp', ext: 'webp', width, height }
  }
  if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff
    const height = buf.readUInt16LE(28) & 0x3fff
    return { format: 'webp', ext: 'webp', width, height }
  }
  return { format: 'webp', ext: 'webp', width: 0, height: 0 }
}

/**
 * 检查图片 Buffer 的格式与像素尺寸（纯 JS，零原生依赖）。
 * 无法识别格式时退回到 mimeHint 推断扩展名，宽高返回 0。
 */
function parseImageDimensions(rawBuf, mimeHint) {
  if (!rawBuf || !rawBuf.length) return null
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf)
  const parsed =
    parseJpegDimensions(buf) ||
    parsePngDimensions(buf) ||
    parseGifDimensions(buf) ||
    parseWebpDimensions(buf)
  if (parsed) return parsed
  return {
    format: 'unknown',
    ext: extFromMime(mimeHint),
    width: 0,
    height: 0,
  }
}

function isSmallCover(info, maxDim = MAX_THUMB_DIM) {
  return !!(
    info &&
    info.width > 0 &&
    info.height > 0 &&
    info.width <= maxDim &&
    info.height <= maxDim
  )
}

function isValidJpegThumb(rawBuf, maxDim = MAX_THUMB_DIM) {
  if (!rawBuf || !rawBuf.length) return false
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf)
  const info = parseJpegDimensions(buf)
  if (!info || info.format !== 'jpeg') return false
  return isSmallCover(info, maxDim)
}

module.exports = {
  MAX_THUMB_DIM,
  parseImageDimensions,
  isSmallCover,
  isValidJpegThumb,
}
