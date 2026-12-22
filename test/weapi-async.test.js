'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const zlib = require('node:zlib')
const { decodeBody, postWeapi, MAX_HTTP_TEXT_BYTES } = require('../lib/weapi')

function serve(t, handler) {
  const server = http.createServer(handler)
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`)
    })
  })
}

test('decodeBody：异步解压 gzip / x-gzip / deflate / raw deflate / br 与原文透传', async () => {
  const payload = Buffer.from(JSON.stringify({ code: 200, text: '双语歌词测试'.repeat(200) }), 'utf8')

  const gz = zlib.gzipSync(payload)
  assert.deepEqual(await decodeBody(gz, 'gzip'), payload)
  assert.deepEqual(await decodeBody(gz, 'x-gzip'), payload)

  const df = zlib.deflateSync(payload)
  assert.deepEqual(await decodeBody(df, 'deflate'), payload)

  const dfRaw = zlib.deflateRawSync(payload)
  assert.deepEqual(await decodeBody(dfRaw, 'deflate'), payload)

  const br = zlib.brotliCompressSync(payload)
  assert.deepEqual(await decodeBody(br, 'br'), payload)

  assert.deepEqual(await decodeBody(payload, ''), payload)
  assert.deepEqual(await decodeBody(payload, 'identity'), payload)
})

test('decodeBody：强制执行 maxOutputLength（含默认 MAX_HTTP_TEXT_BYTES）防止解压炸弹', async () => {
  const limit = 1024
  const big = Buffer.alloc(limit * 4, 0x61)

  await assert.rejects(
    () => decodeBody(zlib.gzipSync(big), 'gzip', limit),
    (err) => err && err.code === 'ERR_BUFFER_TOO_LARGE'
  )
  await assert.rejects(
    () => decodeBody(zlib.deflateSync(big), 'deflate', limit),
    (err) => err && err.code === 'ERR_BUFFER_TOO_LARGE'
  )
  await assert.rejects(
    () => decodeBody(zlib.deflateRawSync(big), 'deflate', limit),
    (err) => err && err.code === 'ERR_BUFFER_TOO_LARGE'
  )
  await assert.rejects(
    () => decodeBody(zlib.brotliCompressSync(big), 'br', limit),
    (err) => err && err.code === 'ERR_BUFFER_TOO_LARGE'
  )

  // 验证默认上限即 MAX_HTTP_TEXT_BYTES（16MB）：超过 16MB 的高压缩比零缓冲被拒绝
  const overMax = Buffer.alloc(MAX_HTTP_TEXT_BYTES + 1024, 0x41)
  const overMaxGz = zlib.gzipSync(overMax)
  assert.ok(overMaxGz.length < 100 * 1024, '高压缩比测试载荷应远小于 16MB')
  await assert.rejects(
    () => decodeBody(overMaxGz, 'gzip'),
    (err) => err && err.code === 'ERR_BUFFER_TOO_LARGE'
  )
})

test('postWeapi：端到端异步解压 gzip / deflate / raw deflate / br 并拦截解压超限', async (t) => {
  const sample = { code: 200, songs: [{ id: 42, name: 'Euphoria' }] }
  const jsonBuf = Buffer.from(JSON.stringify(sample), 'utf8')
  const bombBuf = zlib.gzipSync(Buffer.alloc(MAX_HTTP_TEXT_BYTES + 4096, 0x20))

  const baseUrl = await serve(t, (req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/gzip') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        res.end(zlib.gzipSync(jsonBuf))
      } else if (req.url === '/deflate') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' })
        res.end(zlib.deflateSync(jsonBuf))
      } else if (req.url === '/deflate-raw') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' })
        res.end(zlib.deflateRawSync(jsonBuf))
      } else if (req.url === '/br') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br' })
        res.end(zlib.brotliCompressSync(jsonBuf))
      } else if (req.url === '/bomb') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        res.end(bombBuf)
      } else {
        res.writeHead(404)
        res.end()
      }
    })
  })

  for (const ep of ['/gzip', '/deflate', '/deflate-raw', '/br']) {
    const res = await postWeapi(ep, { q: 'test' }, { baseUrl })
    assert.deepEqual(res, sample, `${ep} 应正常异步解压并解析 JSON`)
  }

  await assert.rejects(
    () => postWeapi('/bomb', { q: 'test' }, { baseUrl }),
    (err) => err && err.code === 'ERR_BUFFER_TOO_LARGE'
  )
})
