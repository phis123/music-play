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

test('Android 播放 URL 与本地路径安全防线：Bridge/PlaybackService/PlayerEngine 均接入白名单与目录边界校验', () => {
  const bridge = fs.readFileSync(path.join(JAVA_DIR, 'Bridge.java'), 'utf8')
  const service = fs.readFileSync(path.join(JAVA_DIR, 'PlaybackService.java'), 'utf8')
  const engine = fs.readFileSync(path.join(JAVA_DIR, 'PlayerEngine.java'), 'utf8')
  const net = fs.readFileSync(path.join(JAVA_DIR, 'BridgeNet.java'), 'utf8')

  assert.equal(fs.existsSync(path.join(JAVA_DIR, 'PlaybackPathGuard.java')), true)
  assert.match(bridge, /storage\.resolveAllowedPlaybackFile\s*\(\s*path\s*\)/)
  assert.match(bridge, /BridgeNet\.isAllowedHttpUrlSyntax\s*\(\s*url\s*\)/)
  assert.match(bridge, /net\.resolvePlaybackUrlAsync\s*\(/)
  assert.match(service, /coverOf\s*\([\s\S]*?BridgeStorage\.resolveAllowedPlaybackFile\s*\(\s*this\s*,\s*path\s*\)/)
  assert.match(service, /playUrl\s*\([\s\S]*?BridgeStorage\.resolveAllowedPlaybackFile\s*\(\s*this\s*,/)
  assert.match(engine, /validateDataSource\s*\(\s*url\s*\)/)
  assert.match(engine, /BridgeNet\.validateUrl\s*\(/)
  assert.match(engine, /BridgeStorage\.resolveAllowedPlaybackFile\s*\(/)
  assert.match(net, /resolveAllowedPlaybackUrl\s*\(/)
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
