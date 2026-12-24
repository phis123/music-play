'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const JAVA_DIR = path.join(ROOT, 'android/app/java/com/phis/musicplay')
const ASSETS_DIR = path.join(ROOT, 'android/app/assets')

test('架构红线：PlayerBridge.java 已彻底清除且不再被 MainActivity/Bridge 引用', () => {
  assert.equal(fs.existsSync(path.join(JAVA_DIR, 'PlayerBridge.java')), false)
  const mainAct = fs.readFileSync(path.join(JAVA_DIR, 'MainActivity.java'), 'utf8')
  const bridge = fs.readFileSync(path.join(JAVA_DIR, 'Bridge.java'), 'utf8')
  assert.doesNotMatch(mainAct, /PlayerBridge/)
  assert.doesNotMatch(bridge, /PlayerBridge/)
})

test('Bridge 契约：64 个 @JavascriptInterface 保持完整，下载上限与模块化委托就位', () => {
  const bridge = fs.readFileSync(path.join(JAVA_DIR, 'Bridge.java'), 'utf8')
  const ifaceCount = (bridge.match(/^\s*@JavascriptInterface\b/gm) || []).length
  assert.ok(ifaceCount >= 64, `Bridge @JavascriptInterface 数量应保持 >= 64，实测 ${ifaceCount}`)

  assert.equal(fs.existsSync(path.join(JAVA_DIR, 'BridgeStorage.java')), true)
  assert.equal(fs.existsSync(path.join(JAVA_DIR, 'BridgeNet.java')), true)
  assert.equal(fs.existsSync(path.join(JAVA_DIR, 'Mp3LoudnessEstimator.java')), true)

  const bridgeNet = fs.readFileSync(path.join(JAVA_DIR, 'BridgeNet.java'), 'utf8')
  assert.match(bridgeNet, /MAX_DOWNLOAD_BYTES\s*=\s*200L\s*\*\s*1024\s*\*\s*1024/)
})

test('Android 安全防线：index.html 具备 CSP、DiagReceiver 具备 DUMP 权限、nowplaying 歌手名已转义', () => {
  const html = fs.readFileSync(path.join(ASSETS_DIR, 'index.html'), 'utf8')
  assert.match(html, /http-equiv="Content-Security-Policy"/i)
  assert.match(html, /script-src\s+'self'/i)
  assert.match(html, /object-src\s+'none'/i)

  const manifest = fs.readFileSync(path.join(ROOT, 'android/app/AndroidManifest.xml'), 'utf8')
  assert.match(manifest, /android:name="\.DiagReceiver"[\s\S]*?android:permission="android\.permission\.DUMP"/)

  const npJs = fs.readFileSync(path.join(ASSETS_DIR, 'js/views/nowplaying.js'), 'utf8')
  assert.match(npJs, /\$\{esc\(v\.song\.artist \|\| ''\)\}/)
})

test('HTTPS 传输安全防线：禁止明文 HTTP（Manifest / CSP / BridgeNet / neta.js）', () => {
  const manifest = fs.readFileSync(path.join(ROOT, 'android/app/AndroidManifest.xml'), 'utf8')
  assert.match(manifest, /android:usesCleartextTraffic="false"/)
  assert.doesNotMatch(manifest, /android:usesCleartextTraffic="true"/)

  for (const rel of ['renderer/index.html', 'renderer/float.html', 'android/app/assets/index.html']) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)
    assert.ok(cspMatch, `${rel} 应包含 Content-Security-Policy meta 标签`)
    assert.doesNotMatch(cspMatch[1], /\bhttp:/i, `${rel} CSP 不得允许明文 http:`)
  }

  const bridgeNet = fs.readFileSync(path.join(JAVA_DIR, 'BridgeNet.java'), 'utf8')
  const validateBlock = bridgeNet.match(/static\s+ValidatedTarget\s+validateUrl\s*\(\s*String\s+urlStr\s*,\s*HostResolver\s+resolver\s*\)\s*throws\s+IOException\s*\{[\s\S]*?^\s{4}\}/m)
  assert.ok(validateBlock, 'BridgeNet.java 应定义 validateUrl')
  assert.match(validateBlock[0], /"https"\.equals\(proto\)/)
  assert.match(validateBlock[0], /if\s*\(\s*!https\s*\)/)
  assert.doesNotMatch(validateBlock[0], /"http"\.equals\(proto\)/)

  const vm = require('node:vm')
  const netaSrc = fs.readFileSync(path.join(ASSETS_DIR, 'js/neta.js'), 'utf8')
  const sandbox = { URL, TextEncoder, BigInt, crypto: globalThis.crypto, globalThis: null }
  sandbox.globalThis = sandbox
  vm.runInNewContext(netaSrc, sandbox)
  assert.equal(typeof sandbox.neta.upgradeNeteaseHttps, 'function')
  assert.equal(
    sandbox.neta.upgradeNeteaseHttps('http://p1.music.126.net/cover.jpg'),
    'https://p1.music.126.net/cover.jpg'
  )
  assert.equal(
    sandbox.neta.upgradeNeteaseHttps('http://m8.music.126.net/audio.mp3'),
    'https://m8.music.126.net/audio.mp3'
  )
  assert.equal(
    sandbox.neta.upgradeNeteaseHttps('http://evil.example.com/a.jpg'),
    'http://evil.example.com/a.jpg'
  )
})

test('Android WebView 108 兼容性：mobile.css 不使用 Chromium 111+ 才支持的 color-mix()', () => {
  const css = fs.readFileSync(path.join(ASSETS_DIR, 'css/mobile.css'), 'utf8')
  assert.doesNotMatch(css, /color-mix\s*\(/i)
})

test('版本三处同步：package.json / AndroidManifest.xml / PlaybackService.buildTagText 一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const manifest = fs.readFileSync(path.join(ROOT, 'android/app/AndroidManifest.xml'), 'utf8')
  const svc = fs.readFileSync(path.join(JAVA_DIR, 'PlaybackService.java'), 'utf8')
  const mName = manifest.match(/android:versionName="([^"]+)"/)
  assert.ok(mName && mName[1] === pkg.version, `Manifest versionName (${mName && mName[1]}) != package.json (${pkg.version})`)
  assert.ok(svc.includes(`-v${pkg.version}"`), `PlaybackService.buildTagText 未同步到 v${pkg.version}`)
})

test('私有歌词清理与元数据校准防回归：Bridge/BridgeStorage/import.js 契约就位', () => {
  const bridge = fs.readFileSync(path.join(JAVA_DIR, 'Bridge.java'), 'utf8')
  const storage = fs.readFileSync(path.join(JAVA_DIR, 'BridgeStorage.java'), 'utf8')
  const importJs = fs.readFileSync(path.join(ASSETS_DIR, 'js/views/import.js'), 'utf8')
  const enrichJs = fs.readFileSync(path.join(ASSETS_DIR, 'js/library/enrich.js'), 'utf8')
  assert.match(bridge, /@JavascriptInterface[\s\S]*?boolean\s+deletePrivateLyric\s*\(\s*String\s+audioPath\s*\)/)
  assert.match(storage, /boolean\s+deletePrivateLyric\s*\(\s*String\s+audioPath\s*\)/)
  assert.match(importJs, /deletePrivateLyric/)
  assert.match(importJs, /lrcSongId/)
  assert.match(enrichJs, /function\s+isMeaningfulLrc\s*\(/)
})

test('异步封面解码防回归：Bridge 同时保留 cover 与 coverAsync，destroy 关闭线程池，JS 回调与重置就位', () => {
  const bridge = fs.readFileSync(path.join(JAVA_DIR, 'Bridge.java'), 'utf8')
  const storage = fs.readFileSync(path.join(JAVA_DIR, 'BridgeStorage.java'), 'utf8')
  const coversJs = fs.readFileSync(path.join(ASSETS_DIR, 'js/library/covers.js'), 'utf8')
  const scanJs = fs.readFileSync(path.join(ASSETS_DIR, 'js/library/scan.js'), 'utf8')

  assert.match(bridge, /@JavascriptInterface[\s\S]*?public\s+String\s+cover\s*\(\s*String\s+path\s*\)/)
  assert.match(bridge, /@JavascriptInterface[\s\S]*?public\s+void\s+coverAsync\s*\(\s*String\s+reqId\s*,\s*String\s+path\s*\)/)
  assert.match(bridge, /void\s+destroy\s*\(\s*\)\s*\{[\s\S]*?storage\.shutdown\s*\(\s*\)/)

  assert.match(storage, /void\s+coverAsync\s*\(/)
  assert.match(storage, /void\s+shutdown\s*\(\s*\)/)
  assert.match(storage, /window\.__onCoverResp/)
  assert.match(storage, /setDaemon\s*\(\s*true\s*\)/)

  assert.match(coversJs, /A\.coverAsync\s*\(/)
  assert.match(coversJs, /window\.__onCoverResp\s*=/)
  assert.match(coversJs, /function\s+resetCoverRequests\s*\(\s*\)/)
  assert.match(scanJs, /resetCoverRequests\s*\(\s*\)/)
})

test('异步曲库桥与递归计数防回归：Bridge/BridgeStorage/AudioStore 契约就位', () => {
  const bridge = fs.readFileSync(path.join(JAVA_DIR, 'Bridge.java'), 'utf8')
  const storage = fs.readFileSync(path.join(JAVA_DIR, 'BridgeStorage.java'), 'utf8')
  const audioStore = fs.readFileSync(path.join(JAVA_DIR, 'AudioStore.java'), 'utf8')

  assert.match(bridge, /@JavascriptInterface\s+public\s+String\s+listAudio\s*\(\s*\)/)
  assert.match(bridge, /@JavascriptInterface\s+public\s+void\s+listAudioAsync\s*\(\s*String\s+reqId\s*\)/)
  assert.match(bridge, /@JavascriptInterface\s+public\s+String\s+storageInfo\s*\(\s*\)/)
  assert.match(bridge, /@JavascriptInterface\s+public\s+void\s+storageInfoAsync\s*\(\s*String\s+reqId\s*\)/)
  assert.match(bridge, /void\s+destroy\s*\(\s*\)\s*\{[\s\S]*?storage\.shutdown\s*\(\s*\)/)

  assert.match(storage, /void\s+listAudioAsync\s*\(\s*final\s+String\s+reqId\s*\)/)
  assert.match(storage, /void\s+storageInfoAsync\s*\(\s*final\s+String\s+reqId\s*\)/)
  assert.match(storage, /void\s+shutdown\s*\(\s*\)/)
  assert.match(storage, /setDaemon\s*\(\s*true\s*\)/)
  assert.match(storage, /AudioStore\.deduplicateRoots\s*\(/)
  assert.match(storage, /AudioStore\.isAudio\s*\(/)
  assert.match(storage, /depth\s*>\s*3/)

  // storageInfo() 不得再调用 pickWritableDir（避免 .wtest 写盘探针）
  const siBody = storage.slice(storage.indexOf('String storageInfo()'), storage.indexOf('boolean hasAllFiles()'))
  assert.doesNotMatch(siBody, /pickWritableDir/)

  // AudioStore.buildFromFile：tagsOf 已命中并缓存 0 时长时跳过二次 durationOf()
  assert.match(audioStore, /durMs\s*>\s*0\s*\?\s*durMs\s*\/\s*1000\.0\s*:\s*\(tags\s*!=\s*null\s*\?\s*0\s*:\s*durationOf\(path\)\)/)
})

test('WebView 行为回归：异步加载、过期响应丢弃、嵌套目录恢复跳过与单曲下载/手动重扫去重', async () => {
  const vm = require('node:vm')

  function createHarness(mockAndroid) {
    const store = new Map()
    const logs = []
    let renderCalls = 0
    const sandbox = {
      console,
      setTimeout,
      clearTimeout,
      Promise,
      Date,
      Math,
      JSON,
      Map,
      Set,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Error,
      RegExp,
      window: null,
      document: {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      localStorage: {
        get length() { return store.size },
        key(i) { return [...store.keys()][i] || null },
        getItem(k) { return store.has(k) ? store.get(k) : null },
        setItem(k, v) { store.set(k, String(v)) },
        removeItem(k) { store.delete(k) },
      },
      A: mockAndroid,
      S: {
        tracks: [],
        favs: new Set(),
        covers: new Map(),
        _libDirty: false,
        page: { name: 'home' },
        voices: { busy: {}, activeKey: '' },
        task: { errors: [] },
        queuePaths: [],
        cur: -1,
        lyrics: [],
      },
      imp: { busy: false, doneCount: 0, totalCount: 0, items: [] },
      _coverMiss: new Set(),
      grabBridge() { return !!sandbox.A },
      restorePlayerSession() {},
      render() { renderCalls++ },
      diagLog(tag, msg) { logs.push([tag, msg]) },
      toast() {},
      startTask(_k, _t, _s) { sandbox.S.task = { errors: [] } },
      stepTask() {},
      recordTaskError(a, b) { sandbox.S.task.errors.push([a, b]) },
      finishTask() {},
      bgSchedule(fn, ms) { setTimeout(fn, ms) },
    }
    sandbox.window = sandbox
    vm.createContext(sandbox)

    const scanSrc = fs.readFileSync(path.join(ASSETS_DIR, 'js/library/scan.js'), 'utf8')
    const cbSrc = fs.readFileSync(path.join(ASSETS_DIR, 'js/native-callbacks.js'), 'utf8')
    const enrichSrc = fs.readFileSync(path.join(ASSETS_DIR, 'js/library/enrich.js'), 'utf8')
    vm.runInContext(scanSrc, sandbox, { filename: 'scan.js' })
    vm.runInContext(cbSrc, sandbox, { filename: 'native-callbacks.js' })
    vm.runInContext(enrichSrc, sandbox, { filename: 'enrich.js' })
    return { sandbox, getRenderCalls: () => renderCalls, logs }
  }

  // 1) 嵌套目录计数一致时 maybeRefreshLibraryOnResume 跳过全量扫描，计数变化时触发异步刷新
  const nestedTracks = [
    { id: 1, title: 'Root Song', artist: 'A1', path: '/sdcard/Music/root.mp3', duration: 200 },
    { id: 2, title: 'Sub1 Song', artist: 'A2', path: '/sdcard/Music/music-play/sub1/s1.flac', duration: 210 },
    { id: 3, title: 'Sub2 Song', artist: 'A3', path: '/sdcard/Music/music-play/sub1/sub2/s2.wma', duration: 220 },
    { id: 4, title: 'Priv Song', artist: 'A4', path: '/sdcard/Android/data/com.phis.musicplay/files/music/sub/p1.ape', duration: 230 },
  ]
  const counts = { listSync: 0, listAsync: 0, infoSync: 0, infoAsync: 0 }
  let currentPublicAudio = 3
  let currentPrivateAudio = 1
  const pendingListCallbacks = []

  const mockA = {
    listAudio() { counts.listSync++; return JSON.stringify(nestedTracks) },
    listAudioAsync(reqId) {
      counts.listAsync++
      pendingListCallbacks.push(reqId)
    },
    storageInfo() {
      counts.infoSync++
      return JSON.stringify({ publicAudio: currentPublicAudio, privateAudio: currentPrivateAudio, publicListable: true, allFiles: true })
    },
    storageInfoAsync(reqId) {
      counts.infoAsync++
      setTimeout(() => {
        h.sandbox.__onStorageInfoResp(reqId, true, JSON.stringify({
          publicAudio: currentPublicAudio,
          privateAudio: currentPrivateAudio,
          publicListable: true,
          allFiles: true,
        }))
      }, 5)
    },
    mediaStoreOk() { return true },
    rootDir() { return '/sdcard/Music/music-play' },
    rescan() { return 4 },
  }
  const h = createHarness(mockA)

  // 发起两次重叠的 loadLibraryAsync，先完成较新的，再回推过期的 reqId -> 必须丢弃过期响应
  const pOld = h.sandbox.loadLibraryAsync()
  const pNew = h.sandbox.loadLibraryAsync()
  assert.equal(counts.listSync, 0, '异步路径不应调用同步 listAudio()')
  assert.equal(counts.listAsync, 2)
  const [reqOld, reqNew] = pendingListCallbacks.splice(0, 2)
  h.sandbox.__onListAudioResp(reqNew, true, JSON.stringify(nestedTracks))
  await pNew
  assert.equal(h.sandbox.S.tracks.length, 4)
  h.sandbox.__onListAudioResp(reqOld, true, JSON.stringify([nestedTracks[0]]))
  await pOld
  assert.equal(h.sandbox.S.tracks.length, 4, '过期异步响应不得覆盖已完成的较新曲库')

  // 切回前台且嵌套曲库计数未变（3 + 1 === 4）：跳过全量扫描
  const beforeResumeScans = counts.listAsync
  h.sandbox.maybeRefreshLibraryOnResume()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(counts.infoAsync, 1)
  assert.equal(counts.infoSync, 0)
  assert.equal(counts.listAsync, beforeResumeScans, '嵌套目录文件数未变化时应跳过全量扫描')

  // 2) 单曲非批量下载完成：仅触发 1 次异步扫描（不再 fall-through 调用同步 loadLibrary）
  counts.listSync = 0
  counts.listAsync = 0
  h.sandbox.onDownloadDone(true, '/sdcard/Music/music-play/new.mp3')
  assert.equal(counts.listSync, 0, '单曲下载回调不应再调用同步 listAudio()')
  assert.equal(counts.listAsync, 1, '单曲下载回调应只触发 1 次异步刷新')
  const dlReq = pendingListCallbacks.shift()
  h.sandbox.__onListAudioResp(dlReq, true, JSON.stringify(nestedTracks))
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(counts.listAsync, 1)

  // 3) 手动重扫 manualRescan：仅触发 1 次异步扫描 + 1 次异步 storageInfo
  counts.listSync = 0
  counts.listAsync = 0
  counts.infoSync = 0
  counts.infoAsync = 0
  const rescanPromise = h.sandbox.manualRescan()
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(counts.listSync, 0, 'manualRescan 不应调用同步 listAudio()')
  assert.equal(counts.listAsync, 1, 'manualRescan 应只触发 1 次异步扫描')
  const rescanReq = pendingListCallbacks.shift()
  h.sandbox.__onListAudioResp(rescanReq, true, JSON.stringify(nestedTracks))
  await rescanPromise
  assert.equal(counts.listAsync, 1)
  assert.equal(counts.infoSync, 0, 'manualRescan 不应调用同步 storageInfo()')
  assert.equal(counts.infoAsync, 1)
})

test('Android SSRF 防重绑定契约：BridgeNet.validateUrl 返回已校验 IP 且 configureConn 绑定 IP 并保留 TLS SNI 与域名校验', () => {
  const bridgeNet = fs.readFileSync(path.join(JAVA_DIR, 'BridgeNet.java'), 'utf8')
  // 1. validateUrl 返回包含 URL 与 InetAddress[] 的 ValidatedTarget
  assert.match(bridgeNet, /static\s+final\s+class\s+ValidatedTarget\b/)
  assert.match(bridgeNet, /static\s+ValidatedTarget\s+validateUrl\s*\(\s*String\s+urlStr\s*\)/)
  // 2. configureConn 构造绑定 IP 的 pinnedUrl 并设置原始 Host 头，避免二次 DNS 解析
  assert.match(bridgeNet, /buildPinnedUrl\s*\(\s*target\s*,\s*pinned\s*\)/)
  assert.match(bridgeNet, /c\.setRequestProperty\s*\(\s*"Host"\s*,\s*formatHostHeader\s*\(/)
  // 3. HTTPS 连接使用自定义 PinnedSSLSocketFactory（保留 SNI）+ 默认 HostnameVerifier（校验原始域名）
  assert.match(bridgeNet, /class\s+PinnedSSLSocketFactory\s+extends\s+SSLSocketFactory/)
  assert.match(bridgeNet, /new\s+SNIHostName\s*\(\s*originalHost\s*\)/)
  assert.match(bridgeNet, /httpsConn\.setSSLSocketFactory\s*\(\s*new\s+PinnedSSLSocketFactory\s*\(/)
  assert.match(bridgeNet, /HttpsURLConnection\.getDefaultHostnameVerifier\s*\(\s*\)\.verify\s*\(\s*target\.host\s*,\s*session\s*\)/)
  // 4. 重定向解析基于原始 target.url，避免相对路径丢失原始域名
  assert.match(bridgeNet, /new\s+URL\s*\(\s*target\.url\s*,\s*loc\.trim\s*\(\s*\)\s*\)/)
})

test('Android 播放 URL 与本地路径安全防线：Bridge/PlaybackService/PlayerEngine 均接入白名单、BridgeNet 试听落盘与目录边界校验', () => {
  const bridge = fs.readFileSync(path.join(JAVA_DIR, 'Bridge.java'), 'utf8')
  const service = fs.readFileSync(path.join(JAVA_DIR, 'PlaybackService.java'), 'utf8')
  const engine = fs.readFileSync(path.join(JAVA_DIR, 'PlayerEngine.java'), 'utf8')
  const net = fs.readFileSync(path.join(JAVA_DIR, 'BridgeNet.java'), 'utf8')

  assert.equal(fs.existsSync(path.join(JAVA_DIR, 'PlaybackPathGuard.java')), true)
  assert.match(bridge, /storage\.resolveAllowedPlaybackFile\s*\(\s*path\s*\)/)
  assert.match(bridge, /BridgeNet\.isAllowedHttpUrlSyntax\s*\(\s*url\s*\)/)
  assert.doesNotMatch(bridge, /resolvePlaybackUrlAsync\s*\(/)
  assert.match(service, /coverOf\s*\([\s\S]*?BridgeStorage\.resolveAllowedPlaybackFile\s*\(\s*this\s*,\s*path\s*\)/)
  assert.match(service, /playUrl\s*\([\s\S]*?BridgeStorage\.resolveAllowedPlaybackFile\s*\(\s*this\s*,/)
  assert.match(service, /reopenLast\s*\([\s\S]*?BridgeNet\.isAllowedHttpUrlSyntax\s*\(/)
  assert.match(engine, /bindDataSource\s*\(\s*url\s*,\s*myGen\s*\)/)
  assert.match(engine, /BridgeNet\.fetchPreviewToTempFile\s*\(/)
  assert.match(engine, /BridgeNet\.bindPreviewFile\s*\(/)
  assert.match(engine, /mp\.setDataSource\s*\(\s*fd\s*\)/)
  assert.doesNotMatch(engine, /BridgeNet\.validateUrl\s*\([^)]*\)\.url\.toString\s*\(\s*\)/)
  assert.match(engine, /BridgeStorage\.resolveAllowedPlaybackFile\s*\(/)
  assert.match(net, /fetchPreviewToTempFile\s*\(/)
  assert.match(net, /openAllowedGet\s*\(/)
  assert.doesNotMatch(net, /resolveAllowedPlaybackUrl\s*\(/)
})

test('Android JVM 单测：BridgeNet.validateUrl 与 PlaybackPathGuard 拦截 SSRF/私网/越界路径/逃逸符号链接', (t) => {
  const javacCheck = spawnSync('javac', ['-version'], { encoding: 'utf8' })
  if (javacCheck.error || javacCheck.status !== 0) {
    t.skip('当前环境未安装 JDK (javac)，跳过 JVM 单测')
    return
  }

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-jvm-test-'))
  try {
    const stubsRoot = path.join(ROOT, 'android/test/stubs')
    const stubFiles = [
      'android/content/Context.java',
      'android/app/Activity.java',
      'android/media/MediaScannerConnection.java',
      'android/os/Environment.java',
      'org/json/JSONObject.java',
      'com/phis/musicplay/AudioStore.java',
    ].map((rel) => path.join(stubsRoot, rel))

    const sources = [
      ...stubFiles,
      path.join(JAVA_DIR, 'PlaybackPathGuard.java'),
      path.join(JAVA_DIR, 'BridgeNet.java'),
      path.join(ROOT, 'android/test/java/com/phis/musicplay/PlaybackSecurityTest.java'),
    ]

    const compile = spawnSync(
      'javac',
      ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-d', outDir, ...sources],
      { encoding: 'utf8' },
    )
    assert.equal(compile.status, 0, `javac 编译失败:\n${compile.stderr}\n${compile.stdout}`)

    const run = spawnSync(
      'java',
      ['-cp', outDir, 'com.phis.musicplay.PlaybackSecurityTest'],
      { encoding: 'utf8' },
    )
    assert.equal(run.status, 0, `PlaybackSecurityTest 失败:\n${run.stderr}\n${run.stdout}`)
    assert.match(run.stdout, /PlaybackSecurityTest OK/)
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})
