'use strict'
// 纯 Node weapi 直连回归测试：
// 1) 验证 ensureServer() 不再启动本地 HTTP 子服务、不监听任何端口（即使 net.createServer 报错也能返回 0）；
// 2) 验证 package.json 与 netapi.js 已彻底移除 @neteasecloudmusicapienhanced/api 依赖；
// 3) 验证 lib/weapi.js 的 AES/RSA 表单生成、容错 JSON 解析、gzip 解压与超时错误处理。
const net = require('node:net')
const http = require('node:http')
const zlib = require('node:zlib')
const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')
const assert = require('node:assert/strict')

const origCreateServer = net.createServer
const netapi = require('../netapi')
const weapi = require('../lib/weapi')

test('直连模式：getPort() 恒为 0，且 ensureServer() 不监听任何本地端口', async () => {
  assert.equal(netapi.getPort(), 0)
  net.createServer = function failIfCalled() {
    const srv = new EventEmitter()
    srv.listen = () => { throw new Error('直连模式不应调用 net.createServer') }
    srv.close = (cb) => { if (typeof cb === 'function') cb() }
    return srv
  }
  try {
    const port = await netapi.ensureServer()
    assert.equal(port, 0)
    assert.equal(netapi.getPort(), 0)
  } finally {
    net.createServer = origCreateServer
  }
})

test('依赖清理：package.json 与 netapi.js 不再引用 @neteasecloudmusicapienhanced/api', () => {
  const root = path.resolve(__dirname, '..')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies && pkg.dependencies['@neteasecloudmusicapienhanced/api'], undefined)
  const netapiSrc = fs.readFileSync(path.join(root, 'netapi.js'), 'utf8')
  assert.doesNotMatch(netapiSrc, /@neteasecloudmusicapienhanced\/api/)
  assert.doesNotMatch(netapiSrc, /serveNcmApi/)
})

test('lib/weapi.js：weapiBody / aesEncrypt / rsaEncrypt / parseLoose 协议与容错验证', () => {
  const enc = weapi.aesEncrypt('{"test":1}', '0CoJUm6Qyw8W8jud', '0102030405060708')
  assert.ok(typeof enc === 'string' && enc.length > 0)

  const rsa = weapi.rsaEncrypt('abcdefghijklmnop')
  assert.match(rsa, /^[0-9a-f]{256}$/)

  const body = weapi.weapiBody({ s: 'Aimer', type: 1 })
  assert.match(body, /^params=[^&]+&encSecKey=[0-9a-f]{256}$/)

  assert.deepEqual(weapi.parseLoose('{"code":200,"ok":true}'), { code: 200, ok: true })
  assert.deepEqual(weapi.parseLoose('{"code":200,"nested":{"a":"}"}}{"extra":1}'), { code: 200, nested: { a: '}' } })
  assert.throws(() => weapi.parseLoose('not-json'))
})

test('lib/weapi.js：postWeapi 支持明文 JSON、gzip 压缩响应与超时错误', async () => {
  let lastReq = null
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      lastReq = {
        method: req.method,
        url: req.url,
        referer: req.headers.referer,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      if (req.url === '/weapi/plain') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 200, kind: 'plain' }))
      } else if (req.url === '/weapi/gzip') {
        const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ code: 200, kind: 'gzip' }), 'utf8'))
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
        res.end(gz)
      } else if (req.url === '/weapi/slow') {
        setTimeout(() => {
          try {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end('{"code":200}')
          } catch { }
        }, 400)
      } else {
        res.writeHead(500)
        res.end('err')
      }
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}/weapi`
  try {
    const rPlain = await weapi.postWeapi('/plain', { hello: 'world' }, { baseUrl })
    assert.deepEqual(rPlain, { code: 200, kind: 'plain' })
    assert.equal(lastReq.method, 'POST')
    assert.equal(lastReq.referer, 'https://music.163.com')
    assert.match(lastReq.body, /^params=[^&]+&encSecKey=[0-9a-f]{256}$/)

    const rGzip = await weapi.postWeapi('/gzip', { a: 1 }, { baseUrl })
    assert.deepEqual(rGzip, { code: 200, kind: 'gzip' })

    await assert.rejects(
      weapi.postWeapi('/slow', { a: 1 }, { baseUrl, timeoutMs: 80 }),
      /超时/,
    )
    await assert.rejects(
      weapi.postWeapi('/missing', { a: 1 }, { baseUrl }),
      /HTTP 500/,
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
