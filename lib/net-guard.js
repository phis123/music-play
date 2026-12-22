'use strict'
/**
 * lib/net-guard.js — 出站网络请求 SSRF 防护（IP 段黑名单 + 单次 DNS 校验与 IP 绑定）。
 *
 * 仅使用 Node 内置模块（node:dns / node:net），零外部依赖。
 * 供 netapi.js 的 fetchBuffer / downloadTo 共用，阻止 allowlist 域名通过
 * 恶意 DNS 解析或 DNS rebinding 指向回环、链路本地或私网地址。
 */
const dns = require('node:dns')
const net = require('node:net')

/**
 * 解析 IPv4 字符串为 4 字节数组；非法返回 null。
 */
function parseIpv4(ip) {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const out = new Uint8Array(4)
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null
    const n = Number(parts[i])
    if (n < 0 || n > 255) return null
    out[i] = n
  }
  return out
}

/**
 * 判断 4 字节 IPv4 地址是否命中禁止访问的保留/私网/回环段：
 *   - 0.0.0.0/8       (本网络 / 未指定)
 *   - 10.0.0.0/8      (RFC1918 私网)
 *   - 100.64.0.0/10   (RFC6598 CGNAT 共享地址)
 *   - 127.0.0.0/8     (回环)
 *   - 169.254.0.0/16  (链路本地 / 云元数据)
 *   - 172.16.0.0/12   (RFC1918 私网)
 *   - 192.0.0.0/24    (IETF 协议保留)
 *   - 192.168.0.0/16  (RFC1918 私网)
 *   - 198.18.0.0/15   (基准测试保留)
 *   - 224.0.0.0/4     (组播)
 *   - 240.0.0.0/4     (保留 / 广播 255.255.255.255)
 */
function isBlockedIpv4Bytes(b) {
  if (!b || b.length !== 4) return true
  const b0 = b[0]
  const b1 = b[1]
  const b2 = b[2]
  if (b0 === 0) return true
  if (b0 === 10) return true
  if (b0 === 100 && (b1 & 0xc0) === 64) return true
  if (b0 === 127) return true
  if (b0 === 169 && b1 === 254) return true
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
  if (b0 === 192 && b1 === 0 && b2 === 0) return true
  if (b0 === 192 && b1 === 168) return true
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true
  if (b0 >= 224) return true // 224.0.0.0/4 + 240.0.0.0/4
  return false
}

/**
 * 解析 IPv6 字符串（含 :: 压缩与 ::ffff:a.b.c.d 混合写法）为 16 字节数组；非法返回 null。
 */
function parseIpv6(ip) {
  let s = ip.toLowerCase()
  const lastColon = s.lastIndexOf(':')
  if (lastColon >= 0 && s.indexOf('.', lastColon) >= 0) {
    const v4 = parseIpv4(s.slice(lastColon + 1))
    if (!v4) return null
    const hi = ((v4[0] << 8) | v4[1]).toString(16)
    const lo = ((v4[2] << 8) | v4[3]).toString(16)
    s = s.slice(0, lastColon + 1) + hi + ':' + lo
  }

  const halves = s.split('::')
  if (halves.length > 2) return null

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []

  let groups
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    groups = left.concat(new Array(missing).fill('0'), right)
  } else {
    if (left.length !== 8) return null
    groups = left
  }

  const bytes = new Uint8Array(16)
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null
    const val = parseInt(groups[i], 16)
    bytes[i * 2] = (val >> 8) & 0xff
    bytes[i * 2 + 1] = val & 0xff
  }
  return bytes
}

/**
 * 判断 16 字节 IPv6 地址是否命中禁止访问段：
 *   - ::              (未指定)
 *   - ::1             (回环)
 *   - fc00::/7        (唯一本地 ULA)
 *   - fe80::/10       (链路本地)
 *   - ff00::/8        (组播)
 *   - ::ffff:0:0/96   (IPv4 映射地址，按对应 IPv4 段校验)
 */
function isBlockedIpv6Bytes(b) {
  if (!b || b.length !== 16) return true
  let allZero = true
  for (let i = 0; i < 16; i++) {
    if (b[i] !== 0) { allZero = false; break }
  }
  if (allZero) return true // ::

  let isLoopback = b[15] === 1
  if (isLoopback) {
    for (let i = 0; i < 15; i++) {
      if (b[i] !== 0) { isLoopback = false; break }
    }
    if (isLoopback) return true // ::1
  }

  if ((b[0] & 0xfe) === 0xfc) return true // fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true // fe80::/10
  if (b[0] === 0xff) return true // ff00::/8

  // IPv4-mapped ::ffff:0:0/96
  let v4Mapped = b[10] === 0xff && b[11] === 0xff
  if (v4Mapped) {
    for (let i = 0; i < 10; i++) {
      if (b[i] !== 0) { v4Mapped = false; break }
    }
    if (v4Mapped) {
      return isBlockedIpv4Bytes(b.subarray(12, 16))
    }
  }
  return false
}

/**
 * 判断任意 IP 字符串（IPv4 或 IPv6，允许方括号与 %zone 后缀）是否属于禁止访问地址。
 * 非法或无法解析的输入按 fail-closed 原则返回 true（拒绝）。
 */
function isBlockedIp(ip) {
  if (typeof ip !== 'string' || !ip) return true
  let bare = ip.trim()
  if (bare.startsWith('[') && bare.endsWith(']')) {
    bare = bare.slice(1, -1)
  }
  const zoneIdx = bare.indexOf('%')
  if (zoneIdx >= 0) {
    bare = bare.slice(0, zoneIdx)
  }
  const kind = net.isIP(bare)
  if (kind === 4) {
    return isBlockedIpv4Bytes(parseIpv4(bare))
  }
  if (kind === 6) {
    return isBlockedIpv6Bytes(parseIpv6(bare))
  }
  return true
}

function makeBlockedError(code, message, detail) {
  const full = detail ? `${message} (${detail})` : message
  return Object.assign(new Error(full), { code })
}

/**
 * 构造供 http.get / https.get 使用的自定义 lookup 函数：
 * - 单次调用 dns.lookup(hostname, { all: true })；
 * - 若返回的任一 IP 命中黑名单则立即拒绝，避免连接私网/回环地址或发生 DNS rebinding TOCTOU；
 * - 兼容 Node 20+ autoSelectFamily（options.all === true 返回数组，否则返回单地址 + family）。
 */
function createSafeLookup(opts = {}) {
  const code = opts.code || 'URL_BLOCKED'
  const message = opts.message || `${code}：目标地址解析到禁止访问的内网或环回 IP`

  return function safeLookup(hostname, options, callback) {
    let cb = callback
    let reqOpts = options
    if (typeof reqOpts === 'function') {
      cb = reqOpts
      reqOpts = {}
    }
    reqOpts = reqOpts || {}

    const hostStr = String(hostname || '').trim()
    const bare = hostStr.replace(/^\[|\]$/g, '').split('%')[0]
    const literalFamily = net.isIP(bare)
    if (literalFamily !== 0) {
      if (isBlockedIp(bare)) {
        return cb(makeBlockedError(code, message, bare))
      }
      if (reqOpts.all) {
        return cb(null, [{ address: bare, family: literalFamily }])
      }
      return cb(null, bare, literalFamily)
    }

    const lookupOpts = { all: true }
    if (reqOpts.family) lookupOpts.family = reqOpts.family
    if (reqOpts.hints) lookupOpts.hints = reqOpts.hints
    if (typeof reqOpts.verbatim === 'boolean') lookupOpts.verbatim = reqOpts.verbatim

    const lookupFn = typeof opts.lookup === 'function' ? opts.lookup : null
    const doLookup = lookupFn || ((h, o, c) => dns.lookup(h, o, c))
    // 通过 dns 模块对象调用（不解构），保证单测对 dns.lookup 的打桩能够生效，同时支持 opts.lookup 注入
    doLookup(hostStr, lookupOpts, (err, addresses, family) => {
      if (err) return cb(err)
      const list = Array.isArray(addresses)
        ? addresses
        : (addresses ? [{ address: addresses, family: family || net.isIP(addresses) }] : [])

      if (!list.length) {
        return cb(makeBlockedError(code, message, hostStr))
      }

      const validated = []
      for (const entry of list) {
        const addr = entry && entry.address
        if (!addr || isBlockedIp(addr)) {
          return cb(makeBlockedError(code, message, `${hostStr} -> ${addr || 'unknown'}`))
        }
        const fam = (entry && entry.family) || net.isIP(addr.replace(/^\[|\]$/g, '').split('%')[0])
        validated.push({ address: addr, family: fam })
      }

      if (reqOpts.all) {
        return cb(null, validated)
      }
      return cb(null, validated[0].address, validated[0].family)
    })
  }
}

module.exports = {
  isBlockedIp,
  createSafeLookup,
}
