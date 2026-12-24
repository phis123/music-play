'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const dns = require('node:dns')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const {
  APP_CODE_DIR,
  isInsideAppCode,
  isAudioExtension,
  authorizeDir,
  resetAuthorizedDirs,
  assertInsideLibrary,
  assertSafeWriteTarget,
  assertAudioFile,
  validateReplaceSourcePayload,
} = require('../lib/path-guard')
const {
  estimateFileGainDb,
  estimateFileGainDbSync,
  parseId3v2Tags,
  fallbackReadMp3Meta,
} = require('../lib/loudness')
const netapi = require('../netapi')
const {
  isAllowedCoverUrl,
  isAllowedAudioUrl,
  isAllowedNeteaseUrl,
  isBlockedIpAddress,
  upgradeNeteaseHttps,
  fetchBuffer,
  downloadTo,
  downloadVoice,
  trackUrl,
  sidecarLrcPath,
} = netapi
const weapi = require('../lib/weapi')
const {
  isBlockedIp,
  createSafeLookup,
} = require('../lib/net-guard')

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-play-sec-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function serve(t, handler) {
  const server = http.createServer(handler)
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`)
    })
  })
}

/** 构造带 ID3v2.3 (UTF-16LE BOM + UTF-8) 标签与有效 MPEG-1 Layer III 帧的合成 MP3 */
function buildSyntheticMp3({ title, artist, album, frameCount = 40 }) {
  const mkFrame = (id, encoding, textBuf) => {
    const body = Buffer.concat([Buffer.from([encoding]), textBuf])
    const hdr = Buffer.alloc(10)
    hdr.write(id, 0, 4, 'ascii')
    hdr.writeUInt32BE(body.length, 4)
    hdr.writeUInt16BE(0, 8)
    return Buffer.concat([hdr, body])
  }
  const utf16WithBom = (str) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(str, 'utf16le')])
  const frames = Buffer.concat([
    mkFrame('TIT2', 1, utf16WithBom(title)),
    mkFrame('TPE1', 1, utf16WithBom(artist)),
    mkFrame('TALB', 3, Buffer.from(album, 'utf8')),
  ])
  const sz = frames.length
  const id3Hdr = Buffer.from([
    0x49, 0x44, 0x33, // ID3
    3, 0,             // v2.3
    0,                // flags
    (sz >> 21) & 0x7f, (sz >> 14) & 0x7f, (sz >> 7) & 0x7f, sz & 0x7f,
  ])
  // MPEG-1 Layer III, 128 kbps (brIdx=9), 44100 Hz (srIdx=0), no padding => frameLen = floor(144*128000/44100) = 417 bytes
  const frameLen = 417
  const mpegFrame = Buffer.alloc(frameLen, 0x00)
  mpegFrame[0] = 0xff
  mpegFrame[1] = 0xfb // MPEG1, Layer III, no CRC
  mpegFrame[2] = 0x90 // 128kbps, 44100Hz, pad=0
  mpegFrame[3] = 0x00 // stereo
  const mpegChunks = []
  for (let i = 0; i < frameCount; i++) mpegChunks.push(mpegFrame)
  return Buffer.concat([id3Hdr, frames, ...mpegChunks])
}

test('P0-3：禁止访问应用代码目录（即使其父目录已授权），且仅允许常规音频文件', (t) => {
  const parentOfApp = path.dirname(APP_CODE_DIR)
  resetAuthorizedDirs()
  authorizeDir(parentOfApp)
  assert.equal(isInsideAppCode(path.join(APP_CODE_DIR, 'main.js')), true)
  assert.throws(
    () => assertInsideLibrary(path.join(APP_CODE_DIR, 'main.js'), parentOfApp),
    /PATH_OUTSIDE_LIBRARY/
  )
  assert.throws(
    () => assertInsideLibrary(APP_CODE_DIR, parentOfApp),
    /PATH_OUTSIDE_LIBRARY/
  )

  const dir = tmpDir(t)
  resetAuthorizedDirs()
  authorizeDir(dir)
  const audioFile = path.join(dir, 'track.flac')
  const jsFile = path.join(dir, 'preload.js')
  const subDir = path.join(dir, 'folder.mp3')
  fs.writeFileSync(audioFile, 'fake-flac')
  fs.writeFileSync(jsFile, 'console.log(1)')
  fs.mkdirSync(subDir)

  const realpathSync = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync
  assert.equal(isAudioExtension(audioFile), true)
  assert.equal(isAudioExtension(jsFile), false)
  assert.equal(assertAudioFile(audioFile), realpathSync(audioFile))
  // 拒绝非音频文件、目录与库根目录本身
  assert.throws(() => assertAudioFile(jsFile), /PATH_OUTSIDE_LIBRARY/)
  assert.throws(() => assertAudioFile(subDir), /PATH_OUTSIDE_LIBRARY/)
  assert.throws(() => assertAudioFile(dir), /PATH_OUTSIDE_LIBRARY/)

  // validateReplaceSourcePayload 必须拒绝非音频扩展名和目录
  assert.throws(
    () => validateReplaceSourcePayload({ voice: { mainTrackId: 1 }, targetPath: jsFile }, dir),
    /PATH_OUTSIDE_LIBRARY/
  )
  assert.throws(
    () => validateReplaceSourcePayload({ voice: { mainTrackId: 1 }, targetPath: subDir }, dir),
    /PATH_OUTSIDE_LIBRARY/
  )
  const ok = validateReplaceSourcePayload({ voice: { mainTrackId: 1 }, targetPath: audioFile }, dir)
  assert.equal(ok.targetPath, realpathSync(audioFile))
})

test('P0-4：sidecarLrcPath 对非 .mp3 音频生成旁挂 .lrc 且永不与原音频路径重合', () => {
  for (const ext of ['.mp3', '.flac', '.m4a', '.wav', '.ogg', '.aac', '.opus']) {
    const audio = path.resolve('/music/sub/月光' + ext)
    const lrc = sidecarLrcPath(audio)
    assert.ok(lrc.endsWith('.lrc'), `${ext} 应生成 .lrc`)
    assert.notEqual(lrc.toLowerCase(), audio.toLowerCase(), `${ext} 不得覆盖原音频文件`)
  }
  assert.throws(() => sidecarLrcPath('/music/song.lrc'), /LRC_PATH_COLLISION/)
})

test('P1-5：isAllowedCoverUrl 与 fetchBuffer 防 SSRF、强制 HTTPS、非图片 Content-Type 与超大响应', async (t) => {
  // 允许网易云图片域名（仅 HTTPS，含 NOS / 163yun / netease CDN）
  assert.equal(isAllowedCoverUrl('https://p2.music.126.net/abc/123.jpg?param=600y600'), true)
  assert.equal(isAllowedCoverUrl('https://p1.music.126.net/probe.jpg'), true)
  assert.equal(isAllowedCoverUrl('http://p1.music.126.net/x.jpg'), false)
  assert.equal(isAllowedCoverUrl('http://p1.music.126.net/probe.jpg'), false)
  assert.equal(isAllowedCoverUrl('https://music.163.com/cover.jpg'), true)
  assert.equal(isAllowedCoverUrl('https://nos.netease.com/music/cover.jpg'), true)
  assert.equal(isAllowedCoverUrl('https://nos-jd.163yun.com/music/cover.jpg'), true)

  // upgradeNeteaseHttps 仅将允许的网易云域名 http:// 升级为 https://
  assert.equal(
    upgradeNeteaseHttps('http://p1.music.126.net/probe.jpg?param=140y140'),
    'https://p1.music.126.net/probe.jpg?param=140y140'
  )
  assert.equal(
    upgradeNeteaseHttps('http://m7.music.126.net/track.mp3'),
    'https://m7.music.126.net/track.mp3'
  )
  assert.equal(
    upgradeNeteaseHttps('https://p2.music.126.net/already.jpg'),
    'https://p2.music.126.net/already.jpg'
  )
  assert.equal(
    upgradeNeteaseHttps('http://evil.example.com/probe.jpg'),
    'http://evil.example.com/probe.jpg'
  )
  assert.equal(upgradeNeteaseHttps(''), '')

  // 拒绝明文 http、回环/私网/元数据 IP、localhost、非白名单域名、非 https 协议、带凭证 URL
  for (const bad of [
    'http://p1.music.126.net/probe.jpg',
    'http://127.0.0.1:3300/search',
    'http://localhost:8080/a.jpg',
    'http://[::1]:3000/a.jpg',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/admin',
    'http://10.0.0.1/internal',
    'file:///C:/Windows/win.ini',
    'https://evil.example.com/cover.jpg',
    'https://user:pass@p1.music.126.net/a.jpg',
  ]) {
    assert.equal(isAllowedCoverUrl(bad), false, `应拒绝 ${bad}`)
    await assert.rejects(fetchBuffer(bad), /COVER_URL_BLOCKED/)
  }

  // 即便传入 _allowLoopbackForTest，也不允许对非回环主机发起明文 HTTP
  await assert.rejects(
    fetchBuffer('http://p1.music.126.net/probe.jpg', { _allowLoopbackForTest: true }),
    /COVER_URL_BLOCKED/
  )

  // 本地模拟测试：校验 Content-Type 必须是 image/*，且超过 maxBytes 立即拒绝
  const base = await serve(t, (req, res) => {
    if (req.url === '/html') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html>not an image</html>')
    } else if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': 2048 })
      res.end(Buffer.alloc(2048, 0xff))
    } else {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    }
  })

  await assert.rejects(
    fetchBuffer(`${base}/html`, { _allowLoopbackForTest: true }),
    /COVER_INVALID_TYPE/
  )
  await assert.rejects(
    fetchBuffer(`${base}/big`, { _allowLoopbackForTest: true, maxBytes: 512 }),
    /COVER_TOO_LARGE/
  )
  const img = await fetchBuffer(`${base}/ok`, { _allowLoopbackForTest: true, maxBytes: 512 })
  assert.deepEqual(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
})

test('SSRF DNS 校验：isBlockedIp 覆盖全部 IPv4/IPv6 保留与私网段，放行公网 IP', () => {
  for (const blocked of [
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.0.0.1',
    '192.168.0.1',
    '198.18.0.1',
    '198.19.255.254',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '[::1]',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '',
    'not-an-ip',
  ]) {
    assert.equal(isBlockedIp(blocked), true, `应拦截 IP ${blocked}`)
  }

  for (const allowed of [
    '1.1.1.1',
    '8.8.8.8',
    '59.111.181.38',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.0.1.1',
    '198.17.255.255',
    '198.20.0.1',
    '223.255.255.254',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(isBlockedIp(allowed), false, `应放行公网 IP ${allowed}`)
  }
})

test('SSRF DNS 绑定：fetchBuffer 与 downloadTo 拒绝白名单域名解析到回环/私网 IP 且零请求触达本地服务', async (t) => {
  const PROBE_HOST = 'rebind-probe.126.net'
  let loopbackHits = 0
  const server = http.createServer((_req, res) => {
    loopbackHits += 1
    res.writeHead(200, { 'content-type': 'image/jpeg' })
    res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  const origLookup = dns.lookup
  const origPromisesLookup = dns.promises.lookup
  let mockRecords = [{ address: '127.0.0.1', family: 4 }]

  t.after(() => {
    dns.lookup = origLookup
    dns.promises.lookup = origPromisesLookup
  })

  dns.lookup = (hostname, options, cb) => {
    const callback = typeof options === 'function' ? options : cb
    const opts = typeof options === 'function' ? {} : (options || {})
    if (hostname === PROBE_HOST) {
      if (opts.all) return process.nextTick(() => callback(null, mockRecords))
      return process.nextTick(() => callback(null, mockRecords[0].address, mockRecords[0].family))
    }
    return origLookup.call(dns, hostname, options, cb)
  }
  dns.promises.lookup = async (hostname, options) => {
    if (hostname === PROBE_HOST) {
      return options && options.all ? mockRecords : mockRecords[0]
    }
    return origPromisesLookup.call(dns.promises, hostname, options)
  }

  // 1. rebind-probe.126.net -> 127.0.0.1 必须被 fetchBuffer 拒绝，且 0 次触达本地 server
  const probeUrl = `https://${PROBE_HOST}:${port}/cover.jpg`
  await assert.rejects(fetchBuffer(probeUrl), /COVER_URL_BLOCKED/)
  assert.equal(loopbackHits, 0, 'fetchBuffer 绝不能向回环地址发起任何 HTTP 请求')

  // 2. ::1 / 169.254.169.254 / 10.0.0.1 / ::ffff:127.0.0.1 / 混合公网+私网记录全部在建连前拒绝
  const cases = [
    [{ address: '::1', family: 6 }],
    [{ address: '169.254.169.254', family: 4 }],
    [{ address: '10.0.0.1', family: 4 }],
    [{ address: '::ffff:127.0.0.1', family: 6 }],
    [{ address: '59.111.181.38', family: 4 }, { address: '127.0.0.1', family: 4 }],
  ]
  for (const records of cases) {
    mockRecords = records
    await assert.rejects(fetchBuffer(probeUrl), /COVER_URL_BLOCKED/)
  }
  assert.equal(loopbackHits, 0)

  // 3. downloadTo 同样拒绝回环 IP 字面量与解析到 127.0.0.1 的域名
  const dir = tmpDir(t)
  const outFile = path.join(dir, 'rebind.mp3')
  mockRecords = [{ address: '127.0.0.1', family: 4 }]
  await assert.rejects(downloadTo(`https://127.0.0.1:${port}/a.mp3`, outFile), /AUDIO_URL_BLOCKED/)
  await assert.rejects(downloadTo(`https://${PROBE_HOST}:${port}/a.mp3`, outFile), /AUDIO_URL_BLOCKED/)
  assert.equal(loopbackHits, 0, 'downloadTo 绝不能向回环地址发起任何 HTTP 请求')
  assert.equal(fs.existsSync(outFile), false)

  // 4. createSafeLookup 兼容 options.all === true 与单地址回调两种模式
  mockRecords = [
    { address: '59.111.181.38', family: 4 },
    { address: '2606:4700:4700::1111', family: 6 },
  ]
  const safeLookup = createSafeLookup({ code: 'COVER_URL_BLOCKED' })
  const allRes = await new Promise((resolve, reject) => {
    safeLookup(PROBE_HOST, { all: true }, (err, list) => (err ? reject(err) : resolve(list)))
  })
  assert.deepEqual(allRes, mockRecords)

  const singleRes = await new Promise((resolve, reject) => {
    safeLookup(PROBE_HOST, { family: 4 }, (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })))
  })
  assert.deepEqual(singleRes, { addr: '59.111.181.38', fam: 4 })
})

test('P2-12：曲库根为盘符根/系统根时 _isInside 放行根下音频文件', () => {
  const driveRoot = process.platform === 'win32' ? 'E:\\' : '/'
  const child = path.join(driveRoot, 'song.mp3')
  assert.equal(assertInsideLibrary(child, driveRoot).toLowerCase(), path.resolve(child).toLowerCase())
})

test('MpegContentError 兜底：纯 JS 解析 ID3v2.3 标签 + MPEG 帧估算时长/码率，及异步响度一致性', async (t) => {
  const dir = tmpDir(t)
  const mp3Buf = buildSyntheticMp3({
    title: '月光',
    artist: '神椿市協奏中。',
    album: '月光',
    frameCount: 60,
  })
  const parsed = parseId3v2Tags(mp3Buf)
  assert.equal(parsed.title, '月光')
  assert.equal(parsed.artist, '神椿市協奏中。')
  assert.equal(parsed.album, '月光')
  assert.ok(parsed.headerBytes > 10)

  const mp3Path = path.join(dir, '月光.mp3')
  fs.writeFileSync(mp3Path, mp3Buf)
  const meta = await fallbackReadMp3Meta(mp3Path)
  assert.ok(meta, '应成功兜底解析 MP3 元数据')
  assert.equal(meta.title, '月光')
  assert.equal(meta.artist, '神椿市協奏中。')
  assert.equal(meta.album, '月光')
  assert.equal(meta.bitrate, 128)
  // 60 frames * 417 bytes * 8 / 128000 bps ≈ 1.56s
  assert.ok(meta.duration > 1.4 && meta.duration < 1.8, `期望时长约 1.56s，实际 ${meta.duration}`)

  const syncGain = estimateFileGainDbSync(mp3Path)
  const asyncGain = await estimateFileGainDb(mp3Path)
  assert.equal(asyncGain, syncGain)
})

test('SSRF 防护：isAllowedAudioUrl / isBlockedIpAddress / downloadTo 拦截非白名单与危险 IP', async (t) => {
  // 允许合法网易云音频 CDN 域名（强制 HTTPS）
  for (const ok of [
    'https://m7.music.126.net/20260101/abc/track.mp3',
    'https://m801.music.126.net/20260101/abc/track.flac',
    'https://music.163.com/song/media/outer/url?id=123.mp3',
    'https://nos.netease.com/music/audio.mp3',
    'https://nos-jd.163yun.com/music/audio.mp3',
    'https://cdn.127.net/audio.mp3',
  ]) {
    assert.equal(isAllowedAudioUrl(ok), true, `应允许 ${ok}`)
    assert.equal(isAllowedNeteaseUrl(ok), true, `应允许 ${ok}`)
  }
  assert.equal(isAllowedAudioUrl('http://m801.music.126.net/20260101/abc/track.flac'), false)
  assert.equal(
    upgradeNeteaseHttps('http://m801.music.126.net/20260101/abc/track.flac'),
    'https://m801.music.126.net/20260101/abc/track.flac'
  )

  // 拒绝回环、私网、云元数据、localhost、file://、带 userinfo 与任意外域
  const dir = tmpDir(t)
  for (const bad of [
    'http://127.0.0.1:3300/audio.mp3',
    'http://localhost:8080/audio.mp3',
    'http://[::1]:3000/audio.mp3',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/internal.mp3',
    'http://172.16.0.1/internal.mp3',
    'http://192.168.1.1/admin.mp3',
    'file:///etc/passwd',
    'file:///C:/Windows/win.ini',
    'https://user:pass@m7.music.126.net/audio.mp3',
    'https://evil.example.com/audio.mp3',
  ]) {
    assert.equal(isAllowedAudioUrl(bad), false, `应拒绝 ${bad}`)
    const target = path.join(dir, 'blocked.mp3')
    await assert.rejects(
      downloadTo(bad, target),
      (err) => err && err.code === 'AUDIO_URL_BLOCKED',
      `downloadTo 应以 AUDIO_URL_BLOCKED 拒绝 ${bad}`
    )
    assert.equal(fs.existsSync(target), false, '被拦截的下载不得创建目标文件')
  }

  // IP 地址段校验（对齐 Android BridgeNet.java）
  for (const blockedIp of [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.168.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '240.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
  ]) {
    assert.equal(isBlockedIpAddress(blockedIp), true, `应拦截 IP ${blockedIp}`)
  }
  for (const publicIp of [
    '1.1.1.1',
    '8.8.8.8',
    '59.111.181.38',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(isBlockedIpAddress(publicIp), false, `应放行公网 IP ${publicIp}`)
  }

  // DNS 解析到危险 IP（防 DNS 重绑定）：即使域名在白名单内也必须在建连前拦截
  for (const resolved of [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '169.254.169.254', family: 4 }],
    [{ address: '10.0.0.5', family: 4 }],
    [{ address: '100.64.1.2', family: 4 }],
    [{ address: '::1', family: 6 }],
    [{ address: 'fc00::1', family: 6 }],
    [{ address: '::ffff:127.0.0.1', family: 6 }],
    [{ address: '59.111.181.38', family: 4 }, { address: '127.0.0.1', family: 4 }],
  ]) {
    const fakeLookup = (_host, _opts, cb) => cb(null, resolved)
    const target = path.join(dir, 'dns-blocked.mp3')
    await assert.rejects(
      downloadTo('https://m7.music.126.net/song.mp3', target, { _lookupForTest: fakeLookup }),
      (err) => err && err.code === 'AUDIO_URL_BLOCKED'
    )
    assert.equal(fs.existsSync(target), false)
  }

  // 3xx 重定向直接拒绝，不跟随跳转到任意目标
  const redirBase = await serve(t, (_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
    res.end()
  })
  await assert.rejects(
    downloadTo(`${redirBase}/redirect`, path.join(dir, 'redir.mp3'), { _allowLoopbackForTest: true }),
    /HTTP 302/
  )
})

test('SSRF 防护端到端：downloadVoice 与 trackUrl 拦截回环地址且零请求触达监听器', async (t) => {
  const libDir = tmpDir(t)
  const receivedRequests = []
  const canary = Buffer.alloc(2048, 0x41)
  const base = await serve(t, (req, res) => {
    receivedRequests.push(req.url)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': canary.length,
    })
    res.end(canary)
  })
  const probeUrl = `${base}/ssrf-probe`

  const origPostWeapi = weapi.postWeapi
  t.after(() => { weapi.postWeapi = origPostWeapi })
  weapi.postWeapi = async () => ({
    data: [{ url: probeUrl, br: 128000, size: 2048 }],
  })

  await assert.rejects(
    downloadVoice({
      voice: { mainTrackId: 999999, title: 'ssrf-test' },
      song: { name: 'ssrf-test' },
      dir: libDir,
    }),
    (err) => err && err.code === 'AUDIO_URL_BLOCKED'
  )

  await assert.rejects(
    trackUrl(999999),
    (err) => err && err.code === 'AUDIO_URL_BLOCKED'
  )

  assert.equal(receivedRequests.length, 0, '任何被拦截的音频地址都不得发出回环请求')
  assert.deepEqual(fs.readdirSync(libDir), [], '被拦截的下载不得在曲库目录写入文件')

  // 确认合法的空 URL（如 VIP 限制）仍按既有行为返回空串/提示，不误报 AUDIO_URL_BLOCKED
  weapi.postWeapi = async () => ({ data: [{ url: null, br: 0, size: 0 }] })
  assert.equal(await trackUrl(999999), '')

  // 确认合法网易云音频 URL 仍可正常返回
  const validUrl = 'https://m7.music.126.net/20260101/test/song.mp3'
  weapi.postWeapi = async () => ({ data: [{ url: validUrl, br: 320000, size: 4096 }] })
  assert.equal(await trackUrl(999999), validUrl)
})
