/**
 * 内置网易云 API（纯 Node weapi 直连 music.163.com，零外部服务与第三方依赖）。
 * 与 Android 端 android/app/assets/js/neta.js 同源，不再启动本地 Express 子服务。
 */
const path = require('path')
const fs = require('fs')
const fsp = fs.promises
const net = require('net')
const dns = require('dns')
const http = require('http')
const https = require('https')
const weapi = require('./lib/weapi')
const postWeapi = (...args) => weapi.postWeapi(...args)
const { assertInsideLibrary, assertSafeWriteTarget } = require('./lib/path-guard')
// Electron 只在应用内可用；测试时用 plain node 直接 require 本模块，
// 此时 require('electron') 不存在（或只返回二进制路径字符串，无 app 对象），
// 用一个最小的 app 桩代替，让 log() 等用到 app.getPath 的地方不至于在加载期
// 乃至测试中抛错。在真正的 Electron 运行时走的仍是原来的 electron.app，行为不变。
let app = null
try {
  const electron = require('electron')
  app = electron && electron.app
} catch { /* plain node：无 Electron，用下面的桩 */ }
if (!app || typeof app.getPath !== 'function') {
  app = { getPath: () => require('os').tmpdir() }
}

const BOOT_START_PORT = 3300
const BOOT_MAX_PORT_TRIES = 100

// 诊断日志（应用自带目录，不写系统 TEMP）
function log(msg) {
  try {
    const f = path.join(app.getPath('userData'), 'netease.log')
    fs.appendFileSync(f, `[${new Date().toISOString()}] ${msg}\n`)
  } catch { /* 忽略 */ }
}

function findFreePort(start = BOOT_START_PORT, tried = 0) {
  return new Promise((resolve, reject) => {
    if (tried >= BOOT_MAX_PORT_TRIES) {
      reject(new Error(`没有空闲端口（已尝试 ${BOOT_MAX_PORT_TRIES} 个，从 ${start - tried} 起）`))
      return
    }
    const srv = net.createServer()
    srv.once('error', () => {
      // 端口被占用：探测下一个端口；tried 计数由上限兜底，不再无上限递归
      findFreePort(start + 1, tried + 1).then(resolve, reject)
    })
    srv.once('listening', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
    srv.listen(start, '127.0.0.1')
  })
}

/** 直连模式下无需启动本地 HTTP 子服务，保留无副作用异步签名以兼容既有调用方 */
async function ensureServer() {
  return 0
}

/* ---------------- 归一化 ---------------- */
function isAllowedNeteaseHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false
  const bare = host.replace(/^\[|\]$/g, '')
  if (net.isIP(bare) !== 0) return false
  return (
    host === '163.com' ||
    host.endsWith('.163.com') ||
    host === '126.net' ||
    host.endsWith('.126.net') ||
    host === '127.net' ||
    host.endsWith('.127.net') ||
    host === '163yun.com' ||
    host.endsWith('.163yun.com') ||
    host === 'netease.com' ||
    host.endsWith('.netease.com')
  )
}

function isLoopbackHost(hostname) {
  const bare = String(hostname || '').toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  return bare === '127.0.0.1' || bare === '::1' || bare === 'localhost'
}

/** 将允许的网易云域名上的 http:// 链接升级为 https:// */
function upgradeNeteaseHttps(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return ''
  let u
  try { u = new URL(urlStr) } catch { return urlStr }
  if (u.protocol === 'http:' && !u.username && !u.password && isAllowedNeteaseHost(u.hostname)) {
    u.protocol = 'https:'
    return u.toString()
  }
  return urlStr
}

function normSong(s) {
  const ar = (s.ar || s.artists || []).map((a) => a && a.name).filter(Boolean).join(' / ')
  const al = s.al || s.album || {}
  return {
    id: s.id,
    name: s.name || '',
    artist: ar || (al.artist && al.artist.name) || '',
    album: al.name || '',
    duration: Math.round((s.dt || s.duration || 0) / 1000),
    cover: upgradeNeteaseHttps(al.picUrl || al.blurPicUrl || ''),
    fee: s.fee == null ? 0 : s.fee,
    alias: [].concat(s.alia || [], s.tns || [], s.alias || []).filter((v, i, a) => v && a.indexOf(v) === i),
  }
}

function normVoice(r) {
  const bi = r.baseInfo || {}
  const ms = bi.mainSong || {}
  const ui = r.uiElement || {}
  const radio = bi.radio || {}
  const dj = bi.dj || (radio && radio.dj) || {}
  const rawTitle = (ui.mainTitle && ui.mainTitle.title) || ms.name || bi.name || ''
  const rawPlays = Number(bi.listenerCount ?? bi.adjustedPlayCount)
  const plays = Number.isFinite(rawPlays) && rawPlays > 0 ? rawPlays : 0
  return {
    cover: thumb(upgradeNeteaseHttps(bi.coverUrl || (radio && radio.picUrl) || (ui.image && ui.image.imageUrl) || '')),
    voiceId: r.resourceId || bi.id || ms.id,
    title: String(rawTitle).replace(/^声音[:：]?\s*/, '').trim(),
    sub: (ui.subTitle && ui.subTitle.title) || ui.subTitle || '',
    radio: radio.name || '',
    dj: dj.nickname || '',
    duration: Math.round((bi.duration || ms.duration || 0) / 1000),
    plays,
    mainTrackId: bi.mainTrackId || ms.id || 0,
  }
}

/* ---------------- 补封面（搜索接口不返回 picUrl） ---------------- */
function thumb(url, size = 140) {
  if (!url) return ''
  return url.includes('?') ? url : `${url}?param=${size}y${size}`
}

async function fillCovers(songs) {
  const need = songs.filter((s) => !s.cover && s.id).map((s) => s.id)
  if (!need.length) return songs
  try {
    const d = await postWeapi('/v3/song/detail', {
      c: JSON.stringify(need.slice(0, 100).map((id) => ({ id }))),
    })
    const list = (d && d.songs) || []
    const map = new Map()
    for (const raw of list) {
      const al = raw.al || raw.album || {}
      map.set(raw.id, upgradeNeteaseHttps(al.picUrl || al.blurPicUrl || ''))
    }
    for (const s of songs) {
      if (!s.cover) s.cover = thumb(map.get(s.id) || '')
    }
  } catch { /* 补封面失败不影响搜索 */ }
  return songs
}

/* ---------------- 搜索 ---------------- */
async function searchSongs(keywords, limit = 30) {
  const d = await postWeapi('/cloudsearch/pc', {
    s: keywords,
    type: 1,
    limit,
    offset: 0,
    total: true,
  })
  const r = (d && d.result) || {}
  const songs = r.songs || []
  return fillCovers(songs.map(normSong))
}

async function searchVoices(keywords, limit = 30) {
  const d = await postWeapi('/search/voice/get', {
    keyword: keywords,
    scene: 'normal',
    limit,
    offset: 0,
  })
  const res = (d && d.data && (d.data.resources || d.data.list)) || []
  return res.map(normVoice).filter((v) => v.voiceId && v.mainTrackId)
}

/* ---------------- 试听 / 下载 ---------------- */
async function trackInfo(trackId) {
  const d = await postWeapi('/song/enhance/player/url', {
    ids: '[' + trackId + ']',
    br: 320000,
  })
  const arr = (d && d.data) || []
  let first = Array.isArray(arr) ? arr[0] : null
  if (!first || !first.url) {
    try {
      const d1 = await postWeapi('/song/enhance/player/url/v1', {
        ids: '[' + trackId + ']',
        level: 'exhigh',
        encodeType: 'aac',
      })
      const arr1 = (d1 && d1.data) || []
      if (Array.isArray(arr1) && arr1[0] && arr1[0].url) first = arr1[0]
    } catch { /* v1 兜底失败保留原始结果 */ }
  }
  const url = upgradeNeteaseHttps((first && first.url) || '')
  if (url && !isAllowedAudioUrl(url)) {
    throw Object.assign(new Error('AUDIO_URL_BLOCKED：不允许的音频地址'), { code: 'AUDIO_URL_BLOCKED' })
  }
  return { url, br: (first && first.br) || 0, size: (first && first.size) || 0 }
}

async function trackUrl(trackId) {
  const info = await trackInfo(trackId)
  if (info.url && !isAllowedAudioUrl(info.url)) {
    throw Object.assign(new Error('AUDIO_URL_BLOCKED：不允许的音频地址'), { code: 'AUDIO_URL_BLOCKED' })
  }
  return info.url || ''
}


/* ---------------- 双语歌词合并 ---------------- */
function parseTime(line) {
  const m = line.match(/^\s*\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/)
  if (!m) return null
  return (+m[1]) * 60000 + (+m[2]) * 1000 + (m[3] ? +m[3].padEnd(2, '0').slice(0, 2) * 10 : 0)
}

/** 把翻译按时间戳并进原文：同一时间戳输出「原文行 + 翻译行」 */
function mergeLrc(main, trans) {
  const tmap = new Map()
  for (const line of String(trans || '').split(/\r?\n/)) {
    const t = parseTime(line)
    if (t == null) continue
    const body = line.replace(/^\s*\[[^\]]*\]\s*/, '').trim()
    if (body) tmap.set(t, body)
  }
  if (!tmap.size) return String(main || '')
  const out = []
  for (const line of String(main || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const t = parseTime(line)
    if (t == null) { out.push(line); continue }
    const tag = line.match(/^\s*(\[[^\]]*\])/)[1]
    const body = line.replace(/^\s*\[[^\]]*\]\s*/, '').trim()
    if (!body) { out.push(line); continue }
    out.push(`${tag}${body}`)
    const tr = tmap.get(t)
    if (tr && tr !== body) out.push(`${tag}${tr}`)
  }
  return out.join('\n')
}

async function lyric(songId) {
  const d = await postWeapi('/song/lyric', {
    id: songId,
    lv: -1,
    kv: -1,
    tv: -1,
    rv: -1,
    cp: false,
    cs: false,
    lrcType: 1,
  })
  const main = (d && d.lrc && d.lrc.lyric) || ''
  const trans = (d && d.tlyric && d.tlyric.lyric) || ''
  return mergeLrc(main, trans)
}

function sanitize(name) {
  return String(name).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80)
}

/* ---------------- 高清封面 ---------------- */
function hiResCover(url, size = 600) {
  if (!url) return ''
  const base = String(url).split('?')[0]
  return `${base}?param=${size}y${size}`
}

const MAX_COVER_BYTES = 15 * 1024 * 1024

/**
 * 网易云资源 URL 白名单校验（防 SSRF + 强制 HTTPS，封面与音频共用）：
 * - 仅允许 https，禁止携带 userinfo；
 * - 拒绝 IP 字面量（回环/私网/链路本地）与 localhost/.local；
 * - 仅允许网易云图片/音乐域名（*.music.126.net / *.126.net / *.163.com / *.127.net / *.163yun.com / *.netease.com）。
 */
function isAllowedNeteaseUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return false
  let u
  try { u = new URL(urlStr) } catch { return false }
  if (u.protocol !== 'https:') return false
  if (u.username || u.password) return false
  return isAllowedNeteaseHost(u.hostname)
}

function isAllowedCoverUrl(urlStr) {
  return isAllowedNeteaseUrl(urlStr)
}

function isAllowedAudioUrl(urlStr) {
  return isAllowedNeteaseUrl(urlStr)
}

function parseIpv6Bytes(ip) {
  const clean = String(ip || '').split('%')[0].toLowerCase()
  if (!net.isIPv6(clean)) return null
  let addr = clean
  const lastColon = addr.lastIndexOf(':')
  const tail = lastColon >= 0 ? addr.slice(lastColon + 1) : ''
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) return null
    const octets = tail.split('.').map(Number)
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    addr = addr.slice(0, lastColon + 1) + hi + ':' + lo
  }
  const halves = addr.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null
  const groups = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left
  if (groups.length !== 8) return null
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 8; i++) {
    const v = parseInt(groups[i], 16)
    if (!Number.isFinite(v) || v < 0 || v > 0xffff) return null
    bytes[i * 2] = (v >> 8) & 0xff
    bytes[i * 2 + 1] = v & 0xff
  }
  return bytes
}

/**
 * 校验解析后的 IP 地址是否为回环、私网、链路本地、CGNAT、组播、保留或 IPv6 ULA 地址
 * （对齐 Android BridgeNet.java:L91-L128）。
 */
function isBlockedIpAddress(ip) {
  if (typeof ip !== 'string' || !ip) return true
  const clean = ip.split('%')[0].trim()
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [b0, b1, b2] = parts
    // 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10 (CGNAT), 127.0.0.0/8 (loopback)
    if (b0 === 0 || b0 === 10 || b0 === 127) return true
    if (b0 === 100 && (b1 & 0xc0) === 64) return true
    // 169.254.0.0/16 (link-local), 172.16.0.0/12 (private)
    if (b0 === 169 && b1 === 254) return true
    if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
    // 192.0.0.0/24, 192.168.0.0/16 (private), 198.18.0.0/15 (benchmarking)
    if (b0 === 192 && b1 === 0 && b2 === 0) return true
    if (b0 === 192 && b1 === 168) return true
    if (b0 === 198 && (b1 === 18 || b1 === 19)) return true
    // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
    if (b0 >= 224) return true
    return false
  }
  const raw = parseIpv6Bytes(clean)
  if (!raw) return true
  // :: (unspecified) or ::1 (loopback)
  let allZeroPrefix = true
  for (let i = 0; i < 15; i++) {
    if (raw[i] !== 0) { allZeroPrefix = false; break }
  }
  if (allZeroPrefix && (raw[15] === 0 || raw[15] === 1)) return true
  // IPv4-mapped ::ffff:a.b.c.d
  let v4Mapped = true
  for (let i = 0; i < 10; i++) {
    if (raw[i] !== 0) { v4Mapped = false; break }
  }
  if (v4Mapped && raw[10] === 0xff && raw[11] === 0xff) {
    return isBlockedIpAddress(`${raw[12]}.${raw[13]}.${raw[14]}.${raw[15]}`)
  }
  const b0 = raw[0]
  const b1 = raw[1]
  // fc00::/7 (Unique Local)
  if ((b0 & 0xfe) === 0xfc) return true
  // fe80::/10 (Link-Local) & fec0::/10 (Site-Local)
  if (b0 === 0xfe && ((b1 & 0xc0) === 0x80 || (b1 & 0xc0) === 0xc0)) return true
  // ff00::/8 (Multicast)
  if (b0 === 0xff) return true
  return false
}

/**
 * 构造建连前 DNS 解析校验包装器，拒绝解析到回环/私网/链路本地/ULA 等危险地址的域名，
 * 防止 DNS 重绑定或内网域名绕过白名单。
 */
function createSafeLookup(baseLookup = dns.lookup, errorCode = 'AUDIO_URL_BLOCKED') {
  return function safeLookup(hostname, options, callback) {
    let opts = options
    let cb = callback
    if (typeof opts === 'function') {
      cb = opts
      opts = {}
    }
    const wantAll = Boolean(opts && opts.all)
    baseLookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return cb(err)
      const list = Array.isArray(addresses) ? addresses : []
      if (!list.length) {
        return cb(Object.assign(new Error(`${errorCode}：域名解析结果为空`), { code: errorCode }))
      }
      for (const item of list) {
        if (!item || isBlockedIpAddress(item.address)) {
          return cb(Object.assign(
            new Error(`${errorCode}：禁止访问内网或回环地址 (${hostname})`),
            { code: errorCode }
          ))
        }
      }
      if (wantAll) return cb(null, list)
      return cb(null, list[0].address, list[0].family)
    })
  }
}

/** 取歌曲封面图片（尽量高清）；没有 cover 或 cover 不在白名单时按歌名再搜一次 */
async function coverBuffer(song) {
  let url = (song && song.cover && isAllowedCoverUrl(song.cover)) ? hiResCover(song.cover) : ''
  if (!url && song && song.name) {
    try {
      const list = await searchSongs([song.name, song.artist].filter(Boolean).join(' '), 3)
      const hit = list.find((x) => x.cover && isAllowedCoverUrl(x.cover)) || list[0]
      if (hit && hit.cover && isAllowedCoverUrl(hit.cover)) url = hiResCover(hit.cover)
    } catch { }
  }
  if (!url) return null
  try { return await fetchBuffer(url) } catch { return null }
}

async function fetchBuffer(url, opts = {}) {
  const maxBytes = (Number.isFinite(opts.maxBytes) && opts.maxBytes > 0) ? opts.maxBytes : MAX_COVER_BYTES
  const allowLoopback = Boolean(opts && opts._allowLoopbackForTest)
  if (!allowLoopback && !isAllowedCoverUrl(url)) {
    throw Object.assign(new Error('COVER_URL_BLOCKED：不允许的封面地址'), { code: 'COVER_URL_BLOCKED' })
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      try { req.destroy() } catch { }
      reject(err)
    }
    let u
    try { u = new URL(url) } catch (e) { return reject(e) }
    const isHttps = u.protocol === 'https:'
    const isTestLoopback = allowLoopback && u.protocol === 'http:' && isLoopbackHost(u.hostname)
    if (!isHttps && !isTestLoopback) {
      return reject(Object.assign(new Error('COVER_URL_BLOCKED：仅允许 HTTPS 封面地址'), { code: 'COVER_URL_BLOCKED' }))
    }
    const mod = isHttps ? https : http
    const reqOpts = { timeout: 30000 }
    if (!allowLoopback) {
      reqOpts.lookup = createSafeLookup(opts._lookupForTest || dns.lookup, 'COVER_URL_BLOCKED')
    }
    const req = mod.get(url, reqOpts, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        return fail(new Error('HTTP ' + res.statusCode))
      }
      const ct = String(res.headers['content-type'] || '').toLowerCase().split(';')[0].trim()
      if (!ct || !ct.startsWith('image/')) {
        res.resume()
        return fail(Object.assign(new Error('COVER_INVALID_TYPE：响应不是图片 (' + (ct || 'unknown') + ')'), { code: 'COVER_INVALID_TYPE' }))
      }
      const cl = Number(res.headers['content-length'] || 0)
      if (cl > maxBytes) {
        res.resume()
        return fail(Object.assign(new Error('COVER_TOO_LARGE：封面体积超过上限'), { code: 'COVER_TOO_LARGE' }))
      }
      const chunks = []
      let got = 0
      res.on('data', (c) => {
        got += c.length
        if (got > maxBytes) {
          return fail(Object.assign(new Error('COVER_TOO_LARGE：封面体积超过上限'), { code: 'COVER_TOO_LARGE' }))
        }
        chunks.push(c)
      })
      res.on('error', fail)
      res.on('aborted', () => fail(new Error('封面下载中断')))
      res.on('end', () => {
        if (settled) return
        settled = true
        resolve(Buffer.concat(chunks))
      })
    })
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', fail)
  })
}

/** 计算与音频同名的旁挂 .lrc 路径；严格禁止与原音频路径重合（防覆盖非 .mp3 音频文件） */
function sidecarLrcPath(audioFile) {
  const abs = path.resolve(String(audioFile || ''))
  const lrc = abs.replace(/\.[^.]+$/, '') + '.lrc'
  if (lrc.toLowerCase() === abs.toLowerCase()) {
    throw Object.assign(new Error('LRC_PATH_COLLISION：歌词路径与音频路径重合'), { code: 'LRC_PATH_COLLISION' })
  }
  return lrc
}

// 单曲音频下载上限：200MB。选值理由：单曲即使是无损 FLAC（约 5MB/分钟，
// 一首 10 分钟长曲约 50MB）也远低于此值；200MB 只是防无界下载的安全网，
// 不是“预期大小”。超过即拒绝，避免错误响应/无限流把磁盘写满。
// （核实报告第 5 节：原代码无任何大小限制，fetchBuffer 同样无上限——
// 本次只约束 downloadTo，fetchBuffer 的封面图片不在本次范围。）
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024

// 音频下载只接受的 Content-Type：audio/* 与 application/octet-stream。
// 明确拒绝错误页面：text/html / application/json（与 Android
// downloadAsync 的拒绝清单一致，Bridge.java:296）。
// Content-Type 缺失时放行——部分 CDN 不返回标准类型，此时仍由大小上限
// 与 got/total 完整性校验兜底；但 text/html / json 一律不放过。
function checkAudioContentType(ct) {
  const t = String(ct || '').toLowerCase().split(';')[0].trim()
  if (!t) return // 缺失：无法判断，放行，靠大小与完整性校验兜底
  if (t.includes('text/html') || t.includes('json')) {
    throw new Error('服务器返回的不是音频（' + t + '），可能需要会员或已下架')
  }
  if (t.startsWith('audio/') || t === 'application/octet-stream') return
  throw new Error('服务器返回的不是音频（Content-Type: ' + t + '）')
}

// 进程内下载锁：按最终目标文件路径复用进行中的下载，避免两次
// downloadVoice 共用同一个 .downloading 交错写入（核实报告第 5 节
// “并发冲突”潜在项）。key 用 path.resolve 归一化；失败或成功后
// 从 map 移除，下次调用可重新下载。只防同一进程内并发，不防多进程。
const inflightDownloads = new Map()

function downloadTo(url, filePath, onProgress, opts) {
  if (typeof onProgress === 'object' && onProgress !== null && opts === undefined) {
    opts = onProgress
    onProgress = undefined
  }
  const options = opts && typeof opts === 'object' ? opts : {}
  const allowLoopback = Boolean(options._allowLoopbackForTest)
  let u
  try {
    u = new URL(String(url || ''))
  } catch {
    return Promise.reject(Object.assign(new Error('AUDIO_URL_BLOCKED：无效的音频地址'), { code: 'AUDIO_URL_BLOCKED' }))
  }
  const isHttps = u.protocol === 'https:'
  const isTestLoopback = allowLoopback && u.protocol === 'http:' && isLoopbackHost(u.hostname)
  if (!isHttps && !isTestLoopback) {
    return Promise.reject(Object.assign(new Error('AUDIO_URL_BLOCKED：仅允许 HTTPS 协议下载'), { code: 'AUDIO_URL_BLOCKED' }))
  }
  if (!allowLoopback && !isAllowedAudioUrl(url)) {
    return Promise.reject(Object.assign(new Error('AUDIO_URL_BLOCKED：不允许的音频地址'), { code: 'AUDIO_URL_BLOCKED' }))
  }
  return new Promise((resolve, reject) => {
    const mod = isHttps ? https : http
    const reqOpts = { timeout: 60000 }
    if (!allowLoopback) {
      reqOpts.lookup = createSafeLookup(options._lookupForTest || dns.lookup, 'AUDIO_URL_BLOCKED')
    }
    let out = null
    let settled = false
    // P1-3：Windows 下必须等待 WriteStream 真正关闭文件句柄（'close' 事件）后再删除临时文件，
    // 否则 out.destroy() 刚触发时尚未释放底层 fd，同步 unlinkSync 可能因 EBUSY/EPERM 失败残留 .downloading。
    const closeAndCleanup = (done) => {
      const unlinkTemp = () => {
        fs.unlink(filePath, () => {
          try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath) } catch { /* 忽略 */ }
          done()
        })
      }
      if (!out) {
        unlinkTemp()
        return
      }
      let cleaned = false
      const onStreamClosed = () => {
        if (cleaned) return
        cleaned = true
        unlinkTemp()
      }
      if (out.closed || out.destroyed) {
        // 若流已处于 closed 状态直接删；若仅 destroyed 但尚未触发 close，仍等待 close 或超时兜底
        if (out.closed) {
          onStreamClosed()
          return
        }
      }
      out.once('close', onStreamClosed)
      try { out.destroy() } catch { onStreamClosed() }
      setTimeout(onStreamClosed, 250).unref?.()
    }
    const fail = (err) => {
      if (settled) return
      settled = true
      // 先断开网络请求，停止继续收数据
      try { req.destroy() } catch { /* 尚未建立或已关闭时忽略 */ }
      closeAndCleanup(() => reject(err))
    }
    const req = mod.get(url, reqOpts, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        return fail(new Error('HTTP ' + res.statusCode))
      }
      const total = Number(res.headers['content-length'] || 0)
      // 大小上限：content-length 超限直接拒绝，不建文件、不写盘
      if (total > MAX_DOWNLOAD_BYTES) {
        return fail(new Error('文件过大：' + total + ' 字节，超过上限 ' + MAX_DOWNLOAD_BYTES + ' 字节'))
      }
      // 内容类型校验：错误页面（HTML/JSON）即使返回 200 也不当音频保存
      try { checkAudioContentType(res.headers['content-type']) } catch (e) { return fail(e) }
      let got = 0
      out = fs.createWriteStream(filePath)
      res.on('data', (c) => {
        got += c.length
        // 流式累计超限即 abort：content-length 缺失或撒谎时仍能兜底
        if (got > MAX_DOWNLOAD_BYTES) {
          return fail(new Error('文件过大：已下载 ' + got + ' 字节，超过上限 ' + MAX_DOWNLOAD_BYTES + ' 字节'))
        }
        if (onProgress && total) onProgress(got / total)
      })
      res.on('error', fail)
      res.on('aborted', () => fail(new Error('下载不完整（aborted）：连接被提前关闭')))
      res.on('close', () => {
        if (!settled && !res.complete) {
          fail(new Error('下载不完整（aborted）：响应未完整结束'))
        }
      })
      res.pipe(out)
      out.on('finish', () => {
        if (settled) return
        // 完整性校验：服务端给了 content-length 时，实收字节必须一致
        if (total > 0 && got !== total) {
          out.close(() => fail(new Error('下载不完整：已下载 ' + got + ' / ' + total + ' 字节')))
          return
        }
        settled = true
        out.close(() => resolve({ bytes: got }))
      })
      out.on('error', fail)
    })
    req.on('timeout', () => req.destroy(new Error('下载超时')))
    req.on('error', fail)
  })
}

async function downloadVoice({ voice, song, dir, targetPath, overwritePath }) {
  // P0-1 纵深防御：统一下载目标参数为 targetPath（兼容旧调用方 overwritePath，但严禁两者不一致），
  // 且只要指定了覆盖目标路径，必须在 netapi 层再次执行曲库边界校验，绝不允许未校验路径写入磁盘。
  if (targetPath !== undefined && overwritePath !== undefined && targetPath !== overwritePath) {
    throw Object.assign(new Error('PATH_OUTSIDE_LIBRARY：targetPath 与 overwritePath 不一致'), { code: 'PATH_OUTSIDE_LIBRARY' })
  }
  const rawTarget = targetPath !== undefined ? targetPath : overwritePath
  const baseDir = dir || path.join(app.getPath('music'), 'music-play')
  let checkedTarget = ''
  if (rawTarget !== undefined && rawTarget !== null) {
    checkedTarget = dir ? assertInsideLibrary(rawTarget, dir) : assertInsideLibrary(rawTarget)
  }
  const target = checkedTarget ? path.dirname(checkedTarget) : baseDir

  let file = checkedTarget
  if (!file) {
    const base = sanitize(song && song.name ? song.name : voice.title || 'voice')
    file = path.join(target, `${base}.mp3`)
    let n = 1
    while (fs.existsSync(file)) { file = path.join(target, `${base} (${n++}).mp3`) }
  }

  const key = path.resolve(file)
  const existing = inflightDownloads.get(key)
  if (existing) return existing
  const p = downloadVoiceOnce({ voice, song, target, file })
    .finally(() => { if (inflightDownloads.get(key) === p) inflightDownloads.delete(key) })
  inflightDownloads.set(key, p)
  return p
}

async function downloadVoiceOnce({ voice, song, target, file }) {
  await ensureServer()
  await fsp.mkdir(target, { recursive: true })

  const info = await trackInfo(voice.mainTrackId)
  const url = info.url
  if (!url) throw new Error('拿不到音频地址（可能是 VIP 限制）')
  if (!isAllowedAudioUrl(url)) {
    throw Object.assign(new Error('AUDIO_URL_BLOCKED：不允许的音频地址'), { code: 'AUDIO_URL_BLOCKED' })
  }

  const tmpFile = file + '.downloading'
  assertSafeWriteTarget(file, target)
  assertSafeWriteTarget(tmpFile, target)
  try {
    const dl = await downloadTo(url, tmpFile)
    if (!dl || dl.bytes < 1024) {
      throw new Error('下载内容为空或过小（' + (dl ? dl.bytes : 0) + ' 字节），已中止写入')
    }
  } catch (e) {
    // 纵深清理：downloadTo 失败时本应已删临时文件，这里再兜底一次
    try { await fsp.unlink(tmpFile) } catch { /* 不存在或已清理时忽略 */ }
    throw e
  }
  try {
    await fsp.rename(tmpFile, file)
  } catch {
    try {
      await fsp.copyFile(tmpFile, file)
    } finally {
      try { await fsp.unlink(tmpFile) } catch { }
    }
  }

  // 写标签：标题 / 作者 / 封面（用歌曲的）
  try {
    const NodeID3 = require('node-id3')
    const tags = {}
    if (song && song.name) tags.title = song.name
    const ar = song && song.artist ? String(song.artist).split('/')[0].trim() : ''
    if (ar) tags.artist = ar
    if (song && song.album) tags.album = song.album
    const imgBuf = await coverBuffer(song && song.cover ? song : { name: (song && song.name) || voice.title, artist: song && song.artist, cover: (song && song.cover) || voice.cover })
    if (imgBuf && imgBuf.length) {
      try {
        const jpgSide = assertSafeWriteTarget(file.replace(/\.[^.]+$/, '') + '.jpg', target)
        fs.writeFileSync(jpgSide, imgBuf)
      } catch { }
    }
    if (imgBuf && imgBuf.length) {
      tags.image = { mime: 'image/jpeg', type: { id: 3, name: 'front cover' }, description: 'cover', imageBuffer: imgBuf }
    }
    if (Object.keys(tags).length) NodeID3.write(tags, file)
  } catch (e) {
    log('写标签失败: ' + (e && e.message))
  }

  // 同步歌词（含翻译）
  let lrcFile = ''
  try {
    const text = song && song.id ? await lyric(song.id) : ''
    if (text && text.trim()) {
      const candidateLrc = sidecarLrcPath(file)
      lrcFile = assertSafeWriteTarget(candidateLrc, target)
      await fsp.writeFile(lrcFile, text, 'utf8')
    }
  } catch { /* 歌词失败不影响下载 */ }

  return { file, lrcFile, dir: target, br: info.br, size: info.size }
}

/* ---------------- 自动补词 ---------------- */
function simplify(s) {
  return String(s || '').toLowerCase()
    .replace(/[『』《》「」【】\[\]（）()<>\"'’,，、.。!！?？~〜\-_/\\|·:：;；\s]/g, '')
}

async function autoLyric({ title, artist }) {
  await ensureServer()
  const kw = [title, artist].filter(Boolean).join(' ')
  if (!kw.trim()) return { ok: false, reason: '没有歌名' }
  const songs = await searchSongs(kw, 10)
  if (!songs.length) return { ok: false, reason: '搜不到这首歌' }

  const want = simplify(title)
  const scored = songs.map((s) => {
    const n = simplify(s.name)
    let score = 0
    if (n === want) score += 100
    else if (n.includes(want) || want.includes(n)) score += 60
    if (artist && simplify(s.artist).includes(simplify(artist).split('/')[0])) score += 20
    return { s, score }
  }).sort((a, b) => b.score - a.score)

  for (const { s } of scored.slice(0, 3)) {
    const text = await lyric(s.id)
    const n = (text.match(/^\[\d/gm) || []).length
    if (n >= 4) return { ok: true, text, song: s.name, artist: s.artist, lines: n }
  }
  return { ok: false, reason: '这些结果都没歌词' }
}


/* ---------------- 声音搜索：多查询兜底与智能评分 ---------------- */
function firstArtist(a) {
  const raw = String(a || '').split(/[\/、,&]|feat\.?\s*/i).map((x) => x.trim()).filter(Boolean)[0] || ''
  // 去掉歌手后面的括号别名（如 "void (Mournfinale)" -> "void"），避免括号拖累搜索
  const stripped = raw.replace(/\s*[（(【\[].*?[）)】\]]\s*/g, ' ').trim()
  return stripped || raw
}

function unwrapQuotes(n) {
  return String(n || '').replace(/^[『「《【]+|[』」》】]+$/g, '').replace(/\s+/g, ' ').trim()
}

function looseName(n) {
  const raw = unwrapQuotes(n)
  // 仅剥离有空格分隔或位于末尾的括号附加说明（如 "(feat. Salita)"、"(vivid/stasis edit)"），保留词内括号如 "AI[UE]OON"
  const stripped = raw
    .replace(/\s+[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/^[（(【\[][^）)】\]]*[）)】\]]\s+/g, '')
    .replace(/[（(][^）)]*(?:feat\.?|ver\.?|version|edit|mix|ost|op|ed|inst|off\s*vocal)[^）)]*[）)]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  return stripped.length >= 2 ? stripped : raw
}

function normKeyRaw(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/^声音[:：]?\s*/, '')
    .replace(/^\d{1,3}\s*[-._、)\]]\s*/, '')
    .replace(/^\d{2}\s+(?=[a-z\u4e00-\u9fa5])/i, '')
    .replace(/[\s\-_—–·・.,，。:：;；!！?？'"“”‘’\/\\|~`+*#@&^%$=<>{}「」『』【】\[\]（）()]/g, '')
}

function normKeyLoose(s) {
  const stripped = String(s || '')
    .replace(/^声音[:：]?\s*/, '')
    .replace(/^\d{1,3}\s*[-._、)\]]\s*/, '')
    .replace(/^\d{2}\s+(?=[a-z\u4e00-\u9fa5])/i, '')
    .replace(/\s+[（(【\[][^）)】\]]*[）)】\]]/g, ' ')
    .replace(/^[（(【\[][^）)】\]]*[）)】\]]\s*/g, ' ')
  const k = normKeyRaw(stripped)
  return k.length >= 2 ? k : normKeyRaw(s)
}

const VAR_TITLE_RE = /纯伴|伴奏|消音|纯音乐|inst(rumental)?\b|off\s*vocal|karaoke|钢琴版|吉他版|八音盒|铃声|片段|试听|翻唱|\bcover(ed)?\b|\bremix\b|\bedit\b|dj版|降调|升调|[×x]\s*0\.\d+|0\.\d+\s*[×x]|slowed|nightcore|倍速|the\s+first\s+take|\bacoustic\b|\bpiano\b|\blive\b|生演奏|歌ってみた|one\s+chorus|tv\s*size/i
const VAR_RADIO_RE = /翻唱|伴奏|纯伴|消音|\bcover(ed)?\b|歌ってみた|生演奏|\bacoustic\b|\blive\b|the\s+first\s+take|钢琴版|吉他版|八音盒|tv\s*size|nightcore|slowed|倍速/i

function isVariantVoice(vOrTitle, songName, songArtist) {
  const sn = String(songName || '')
  const vt = (vOrTitle && typeof vOrTitle === 'object') ? String(vOrTitle.title || '') : String(vOrTitle || '')
  if (VAR_TITLE_RE.test(vt) && !VAR_TITLE_RE.test(sn)) return true
  if (vOrTitle && typeof vOrTitle === 'object') {
    const vMeta = `${vOrTitle.radio || ''} ${vOrTitle.dj || ''}`
    const sa = String(songArtist || '')
    if (VAR_RADIO_RE.test(vMeta) && !VAR_RADIO_RE.test(sn) && !VAR_RADIO_RE.test(sa)) return true
  }
  return false
}

function splitArtistTokens(a) {
  const out = []
  const seen = new Set()
  String(a || '').split(/[\/、,&]|feat\.?\s*/i).forEach((part) => {
    const clean = part.trim().replace(/\s*[（(【\[].*?[）)】\]]\s*/g, ' ').trim() || part.trim()
    const k = normKeyRaw(clean)
    if (k.length >= 2 && !seen.has(k)) { seen.add(k); out.push(k) }
  })
  return out
}

function extractFeatTokens(s) {
  const out = []
  const re = /(?:feat\.?|ft\.?)\s*([^)\]）】]+)/gi
  let m
  while ((m = re.exec(String(s || ''))) !== null) {
    String(m[1] || '').split(/[\/、,&]/).forEach((part) => {
      const k = normKeyRaw(part)
      if (k.length >= 2) out.push(k)
    })
  }
  return out
}

function scoreCandidate(v, rawName, cleanName, fa, duration, fullArtist) {
  const sArtist = String(fullArtist || fa || '')
  const vt = String(v.title || '').replace(/^声音[:：]?\s*/, '').trim()
  const krSong = normKeyRaw(rawName)
  const klSong = normKeyLoose(cleanName)
  const krVoice = normKeyRaw(vt)
  const klVoice = normKeyLoose(vt)
  const kArtist = normKeyRaw(fa)

  let tScore = 0
  // 特殊符号歌名（如 "-" 或 "_"）
  if (!krSong && rawName.trim()) {
    const sym = rawName.trim()
    if (vt.includes(sym) || vt.includes('_') || vt.includes('-')) {
      tScore = (kArtist && krVoice.includes(kArtist)) ? 60 : 35
    }
  } else {
    if (krSong && krVoice === krSong) tScore = 72
    else if (krSong.length >= 4 && krVoice.includes(krSong)) tScore = 64
    const pairs = [
      [krSong, krVoice],
      [klSong, klVoice],
      [krSong, klVoice],
      [klSong, krVoice],
    ]
    for (const [ks, kv] of pairs) {
      if (!ks || !kv) continue
      if (kv === ks) {
        tScore = Math.max(tScore, 56)
      } else if (kv.includes(ks)) {
        tScore = Math.max(tScore, 48)
      } else if (ks.includes(kv) && kv.length >= Math.max(3, Math.floor(ks.length * 0.5))) {
        tScore = Math.max(tScore, 40)
      }
    }
  }

  const artistTokens = splitArtistTokens(sArtist)
  const vMetaHay = `${krVoice} ${normKeyRaw(v.dj || '')} ${normKeyRaw(v.radio || '')}`
  let matchedArtists = 0
  artistTokens.forEach((tk) => {
    if (vMetaHay.includes(tk)) matchedArtists++
  })
  if (matchedArtists > 0) {
    tScore += Math.min(18, 10 + (matchedArtists - 1) * 6)
  }
  const sArtistNorm = normKeyRaw(sArtist)
  const sFeats = extractFeatTokens(rawName)
  if (sArtist || sFeats.length) {
    const vFeats = extractFeatTokens(vt)
    const hasConflictFeat = vFeats.some((ft) => ft.length >= 2 && !krSong.includes(ft) && !sArtistNorm.includes(ft))
    if (hasConflictFeat) tScore -= 20
  }

  let dScore = 0
  const vDur = Math.round(+(v.duration || 0))
  const sDur = Math.round(+(duration || 0))
  const gap = (sDur > 0 && vDur > 0) ? Math.abs(vDur - sDur) : null
  if (gap != null) {
    if (gap <= 2) dScore = 55
    else if (gap <= 5) dScore = 44
    else if (gap <= 10) dScore = 26
    else if (gap <= 20) dScore = 8
    else if (gap <= 30) dScore = -12
    else dScore = -45
  }

  const isVar = isVariantVoice(v, rawName, sArtist)
  const penalty = isVar ? 45 : 0
  const bad = tScore < 30 || isVar || (gap != null && gap > 28)

  const strong = (tScore >= 45) && !bad && (gap == null || gap <= 6)
  return {
    total: tScore + dScore - penalty,
    tScore,
    gap: gap == null ? 9999 : gap,
    bad,
    strong,
  }
}

/**
 * 依次尝试多种关键词：
 * 1) 「原歌名 精简首位歌手」
 * 2) 「原歌名」（防止歌手名不匹配或只返回 ×0.75/片段版）
 * 3) 「去括号后缀歌名 精简首位歌手」与「去括号后缀歌名」
 * 4) 符号歌名（如 "-"）兜底搜歌手名
 * 只有当已经找到「标题命中 + 时长误差 ≤ 6s + 非片段/变速版」的高置信结果时才提前结束请求。
 */
async function searchVoicesSmart(name, artist, duration = 0, limit = 20) {
  const raw = unwrapQuotes(name)
  const clean = looseName(name)
  const fa = firstArtist(artist)

  const queries = []
  const addQ = (q) => {
    const s = String(q || '').replace(/\s+/g, ' ').trim()
    if (s && !queries.includes(s)) queries.push(s)
  }

  if (raw && normKeyRaw(raw).length >= 1) {
    if (fa) addQ(`${raw} ${fa}`)
    addQ(raw)
  }
  if (clean && clean !== raw) {
    if (fa) addQ(`${clean} ${fa}`)
    addQ(clean)
  }
  if (!normKeyRaw(raw) && fa) {
    addQ(`${raw} ${fa}`)
    addQ(fa)
  }

  const seen = new Set()
  const out = []
  for (const kw of queries) {
    let list = []
    try { list = await searchVoices(kw, limit) } catch { list = [] }
    for (const v of list) {
      const key = `${v.voiceId || ''}:${v.mainTrackId || ''}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push(v)
      }
    }
    // 只有当已经拿到「标题匹配 + 时长一致(≤6s) + 非变速/片段」的优质声源时才提前收工
    const hasStrong = out.some((v) => scoreCandidate(v, raw, clean, fa, duration, artist).strong)
    if (hasStrong && out.length >= 4) break
  }

  return rankVoices(out, raw, clean, fa, duration, artist)
}

/**
 * 排序：非 bad 优先 > 综合评分（标题命中 + 时长接近 + 歌手匹配 - 片段/倍速扣分）> 时长差 > 播放量
 * 保留全部候选（不再丢弃低分项），方便用户在「换源」界面人工挑选
 */
function rankVoices(list, raw, clean, fa, duration, fullArtist) {
  const scored = list.map((v) => {
    const sc = scoreCandidate(v, raw, clean, fa, duration, fullArtist)
    return { v, sc }
  })
  scored.sort((a, b) => {
    if (!a.sc.bad && b.sc.bad) return -1
    if (a.sc.bad && !b.sc.bad) return 1
    if (b.sc.total !== a.sc.total) return b.sc.total - a.sc.total
    if (a.sc.gap !== b.sc.gap) return a.sc.gap - b.sc.gap
    return (b.v.plays || 0) - (a.v.plays || 0)
  })
  return scored.map((x) => x.v)
}
/* ---------------- 歌单曲目 ---------------- */
async function playlistSongs(id, max = 1000) {
  const d = await postWeapi('/v6/playlist/detail', { id, n: 1000, s: 8 })
  const pl = (d && d.playlist) || {}
  const name = pl.name || ''
  const cover = upgradeNeteaseHttps(pl.coverImgUrl || '')
  const ids = (pl.trackIds || []).map((x) => x && x.id).filter(Boolean)
  const limit = Math.min(max || 1000, ids.length)
  if (!limit) {
    return { name, cover, songs: (pl.tracks || []).map(normSong) }
  }
  const out = []
  for (let i = 0; i < limit; i += 100) {
    const chunk = ids.slice(i, Math.min(i + 100, limit))
    try {
      const r = await postWeapi('/v3/song/detail', {
        c: JSON.stringify(chunk.map((x) => ({ id: x }))),
      })
      for (const s of (r && r.songs) || []) out.push(normSong(s))
    } catch { }
    if (i + 100 < limit) {
      await new Promise((res) => setTimeout(res, 150))
    }
  }
  return { name, cover, songs: out.length ? out : (pl.tracks || []).map(normSong) }
}

async function songDetail(id) {
  const d = await postWeapi('/v3/song/detail', {
    c: JSON.stringify([{ id }]),
  })
  return ((d && d.songs) || []).map(normSong)
}

module.exports = {
  autoLyric,
  ensureServer,
  searchSongs,
  searchVoices,
  searchVoicesSmart,
  playlistSongs,
  songDetail,
  trackUrl,
  trackInfo,
  coverBuffer,
  hiResCover,
  lyric,
  downloadVoice,
  // 以下仅为可测试性导出（第 8 项自动化测试用），不改任何行为：
  // downloadTo / mergeLrc / parseTime / sanitize / findFreePort 原先未导出，
  // plain node 测试无法直接调用。
  downloadTo,
  mergeLrc,
  normVoice,
  parseTime,
  sanitize,
  findFreePort,
  isAllowedNeteaseUrl,
  isAllowedCoverUrl,
  isAllowedAudioUrl,
  isBlockedIpAddress,
  upgradeNeteaseHttps,
  fetchBuffer,
  sidecarLrcPath,
  MAX_COVER_BYTES,
  getPort: () => 0,
}
