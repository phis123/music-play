'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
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
const {
  isAllowedCoverUrl,
  upgradeNeteaseHttps,
  fetchBuffer,
  sidecarLrcPath,
} = require('../netapi')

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

  assert.equal(isAudioExtension(audioFile), true)
  assert.equal(isAudioExtension(jsFile), false)
  assert.equal(assertAudioFile(audioFile), fs.realpathSync(audioFile))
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
  assert.equal(ok.targetPath, fs.realpathSync(audioFile))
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
