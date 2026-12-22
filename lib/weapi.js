'use strict'
/**
 * lib/weapi.js — 纯 Node 版网易云 weapi 直连实现（AES-128-CBC + RSA + gzip/deflate）。
 *
 * 与 Android 端 android/app/assets/js/neta.js 采用同一套加密参数与容错解析，
 * 零外部依赖，彻底替代已停更归档的 @neteasecloudmusicapienhanced/api 本地服务。
 */
const crypto = require('node:crypto')
const http = require('node:http')
const https = require('node:https')
const { promisify } = require('node:util')
const zlib = require('node:zlib')

const gunzipAsync = promisify(zlib.gunzip)
const inflateAsync = promisify(zlib.inflate)
const inflateRawAsync = promisify(zlib.inflateRaw)
const brotliDecompressAsync = promisify(zlib.brotliDecompress)

const PRESET_KEY = '0CoJUm6Qyw8W8jud'
const IV = '0102030405060708'
const PUBKEY = '010001'
const MODULUS =
  '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a8' +
  '76aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c' +
  '9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d5' +
  '46b8e289dc6935b3ece0462db0a22b8e7'

const RAND_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const UA_PC =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36'
const DEFAULT_BASE_URL = 'https://music.163.com/weapi'
const DEFAULT_COOKIE = 'os=pc; appver=8.9.70; osver=; deviceId=musicplay'
const DEFAULT_TIMEOUT_MS = 25000
/** 单次文本响应上限 16MB（与 Android 端 BridgeNet.MAX_HTTP_TEXT_BYTES 对齐） */
const MAX_HTTP_TEXT_BYTES = 16 * 1024 * 1024

function aesEncrypt(text, key, iv) {
  const cipher = crypto.createCipheriv(
    'aes-128-cbc',
    Buffer.from(String(key), 'utf8'),
    Buffer.from(String(iv), 'utf8'),
  )
  return Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]).toString('base64')
}

/** 原始 RSA（无填充）：密文 = reverse(secretKey) ^ e mod n（纯 BigInt，规避 OpenSSL 3 限制） */
function rsaEncrypt(text) {
  const rev = String(text).split('').reverse().join('')
  let hex = ''
  for (let i = 0; i < rev.length; i++) {
    hex += rev.charCodeAt(i).toString(16).padStart(2, '0')
  }
  const m = BigInt('0x' + (hex || '0'))
  const e = BigInt('0x' + PUBKEY)
  const n = BigInt('0x' + MODULUS)
  let c = 1n
  let base = m % n
  let exp = e
  while (exp > 0n) {
    if (exp & 1n) c = (c * base) % n
    base = (base * base) % n
    exp >>= 1n
  }
  return c.toString(16).padStart(256, '0')
}

function randomKey(len = 16) {
  const bytes = crypto.randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) {
    out += RAND_CHARS[bytes[i] % RAND_CHARS.length]
  }
  return out
}

function weapiBody(data) {
  const text = JSON.stringify(data || {})
  const secret = randomKey(16)
  const params = aesEncrypt(aesEncrypt(text, PRESET_KEY, IV), secret, IV)
  const encSecKey = rsaEncrypt(secret)
  return 'params=' + encodeURIComponent(params) + '&encSecKey=' + encodeURIComponent(encSecKey)
}

/** 容错解析：偶现「两个 JSON 粘在一起」的响应时提取第一个完整对象 */
function parseLoose(txt) {
  const s = String(txt == null ? '' : txt)
  try {
    return JSON.parse(s)
  } catch (e) {
    const i = s.indexOf('{')
    if (i >= 0) {
      let depth = 0
      let inStr = false
      let esc = false
      for (let j = i; j < s.length; j++) {
        const c = s.charAt(j)
        if (inStr) {
          if (esc) esc = false
          else if (c === '\\') esc = true
          else if (c === '"') inStr = false
          continue
        }
        if (c === '"') inStr = true
        else if (c === '{') depth++
        else if (c === '}') {
          depth--
          if (depth === 0) return JSON.parse(s.slice(i, j + 1))
        }
      }
    }
    throw e
  }
}

async function decodeBody(buf, encoding, maxOutputLength = MAX_HTTP_TEXT_BYTES) {
  const enc = String(encoding || '').toLowerCase().trim()
  const limit = (Number.isFinite(maxOutputLength) && maxOutputLength > 0) ? maxOutputLength : MAX_HTTP_TEXT_BYTES
  if (enc === 'gzip' || enc === 'x-gzip') return gunzipAsync(buf, { maxOutputLength: limit })
  if (enc === 'deflate') {
    try {
      return await inflateAsync(buf, { maxOutputLength: limit })
    } catch (err) {
      if (err && err.code === 'ERR_BUFFER_TOO_LARGE') throw err
      return inflateRawAsync(buf, { maxOutputLength: limit })
    }
  }
  if (enc === 'br') return brotliDecompressAsync(buf, { maxOutputLength: limit })
  return buf
}

/**
 * 向网易云 weapi 发送加密 POST 请求并返回解析后的 JSON 对象。
 * opts.baseUrl 仅用于单测本地回环 mock；opts.timeoutMs 默认 25000ms。
 */
function postWeapi(apiPath, data, opts = {}) {
  const baseUrl = String(opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const suffix = String(apiPath || '').startsWith('/') ? String(apiPath) : '/' + String(apiPath || '')
  const targetUrl = new URL(baseUrl + suffix)
  const timeoutMs = (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS
  const maxBytes = (Number.isFinite(opts.maxBytes) && opts.maxBytes > 0) ? opts.maxBytes : MAX_HTTP_TEXT_BYTES
  const bodyBuf = Buffer.from(weapiBody(data), 'utf8')
  const mod = targetUrl.protocol === 'https:' ? https : http

  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (err) => {
      if (settled) return
      settled = true
      try { req.destroy() } catch { }
      reject(err)
    }

    const req = mod.request({
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      path: targetUrl.pathname + targetUrl.search,
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': bodyBuf.length,
        Referer: 'https://music.163.com',
        'User-Agent': UA_PC,
        Cookie: opts.cookie || DEFAULT_COOKIE,
        'Accept-Encoding': 'gzip, deflate',
      },
    }, (res) => {
      const chunks = []
      let got = 0
      res.on('data', (chunk) => {
        got += chunk.length
        if (got > maxBytes) {
          fail(new Error('HTTP_TEXT_TOO_LARGE：响应体超过上限'))
          return
        }
        chunks.push(chunk)
      })
      res.on('error', fail)
      res.on('aborted', () => fail(new Error('网易云接口响应中断')))
      res.on('end', async () => {
        if (settled) return
        try {
          const raw = Buffer.concat(chunks)
          if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
            throw new Error('HTTP ' + res.statusCode)
          }
          const decoded = await decodeBody(raw, res.headers['content-encoding'], maxBytes)
          if (settled) return
          const parsed = parseLoose(decoded.toString('utf8'))
          settled = true
          resolve(parsed)
        } catch (err) {
          fail(err)
        }
      })
    })

    req.on('timeout', () => fail(new Error('网易云接口请求超时')))
    req.on('error', fail)
    req.write(bodyBuf)
    req.end()
  })
}

module.exports = {
  aesEncrypt,
  rsaEncrypt,
  randomKey,
  weapiBody,
  parseLoose,
  decodeBody,
  postWeapi,
  MAX_HTTP_TEXT_BYTES,
}
