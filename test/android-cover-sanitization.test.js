'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const ASSETS_JS = path.join(ROOT, 'android/app/assets/js')
const DOM_JS = fs.readFileSync(path.join(ASSETS_JS, 'core/dom.js'), 'utf8')
const COVERS_JS = fs.readFileSync(path.join(ASSETS_JS, 'library/covers.js'), 'utf8')
const ROUTER_JS = fs.readFileSync(path.join(ASSETS_JS, 'views/router.js'), 'utf8')
const IMPORT_JS = fs.readFileSync(path.join(ASSETS_JS, 'views/import.js'), 'utf8')
const AUDIO_STORE_JAVA = fs.readFileSync(
  path.join(ROOT, 'android/app/java/com/phis/musicplay/AudioStore.java'),
  'utf8'
)

function createCoverHarness(tracks = [], bridgeImpl = null) {
  const rafQueue = []
  let rafSeq = 0
  const cssVars = {}
  const ambientCalls = []

  const sandbox = {
    window: null,
    S: { covers: new Map(), tracks },
    A: bridgeImpl,
    document: {
      documentElement: {
        style: {
          setProperty(k, v) { cssVars[k] = v },
        },
      },
      querySelector() { return null },
      querySelectorAll() { return [] },
      getElementById() { return null },
    },
    addEventListener() {},
    setTimeout,
    clearTimeout,
    extractAmbientColor(url, key) { ambientCalls.push({ url, key }) },
    requestAnimationFrame(fn) {
      const id = ++rafSeq
      rafQueue.push({ id, fn })
      return id
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((r) => r.id === id)
      if (idx >= 0) rafQueue.splice(idx, 1)
    },
  }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(DOM_JS, sandbox, { filename: 'dom.js' })
  vm.runInContext(COVERS_JS, sandbox, { filename: 'covers.js' })
  vm.runInContext(ROUTER_JS, sandbox, { filename: 'router.js' })

  function makeElement(idx, id = '', connected = true) {
    return {
      id,
      isConnected: connected,
      dataset: { cover: String(idx) },
      style: { backgroundImage: '' },
    }
  }

  function makeRoot(els) {
    return {
      querySelectorAll(sel) {
        if (sel === '[data-cover]:not([data-cov-bound])') {
          return els.filter((el) => !el.dataset.covBound)
        }
        return []
      },
    }
  }

  function flushRaf() {
    const batch = rafQueue.splice(0, rafQueue.length)
    for (const item of batch) item.fn()
  }

  return { sandbox, makeElement, makeRoot, flushRaf, cssVars, ambientCalls }
}

test('safeCssUrl：放行合法 https/http/data:image，拦截非法协议/控制符/反斜杠，安全处理 null 与非字符串', () => {
  const { sandbox } = createCoverHarness()
  const { safeCssUrl } = sandbox

  assert.equal(safeCssUrl('https://p1.music.126.net/a.jpg'), 'https://p1.music.126.net/a.jpg')
  assert.equal(safeCssUrl('http://p1.music.126.net/a.jpg'), 'http://p1.music.126.net/a.jpg')
  assert.equal(safeCssUrl('data:image/jpeg;base64,/9j/4AAQ='), 'data:image/jpeg;base64,/9j/4AAQ=')
  assert.equal(safeCssUrl('DATA:IMAGE/PNG;BASE64,iVBORw0KGgo='), 'DATA:IMAGE/PNG;BASE64,iVBORw0KGgo=')

  // 危险协议与非法字符一律拒绝
  assert.equal(safeCssUrl('file:///data/local/tmp/secret.png'), '')
  assert.equal(safeCssUrl('javascript:alert(1)'), '')
  assert.equal(safeCssUrl('data:text/html;base64,PHNjcmlwdD4='), '')
  assert.equal(safeCssUrl('https://p1.music.126.net/a.jpg\nbody{}'), '')
  assert.equal(safeCssUrl('https://p1.music.126.net/a\\b.jpg'), '')

  // 引号、括号与空白必须百分号编码
  const encoded = safeCssUrl('https://p1.music.126.net/x.jpg"), url("file:///etc/hosts')
  assert.ok(encoded.startsWith('https://p1.music.126.net/x.jpg'))
  assert.equal(encoded.includes('"'), false)
  assert.equal(encoded.includes(')'), false)
  assert.equal(encoded.includes('('), false)
  assert.equal(encoded.includes(' '), false)

  // null / undefined / 非字符串 / 无原型对象不得抛异常且返回空串
  assert.equal(safeCssUrl(null), '')
  assert.equal(safeCssUrl(undefined), '')
  assert.equal(safeCssUrl(12345), '')
  assert.equal(safeCssUrl({ toString: () => 'https://p1.music.126.net/a.jpg' }), '')
  assert.equal(safeCssUrl(['https://p1.music.126.net/a.jpg']), '')
  assert.equal(safeCssUrl(Object.create(null)), '')
})

test('paintCovers 二次缓存渲染回归：file:// 被拦截且不入缓存，含引号载荷被编码，合法 https:// 正常渲染', () => {
  const tracks = [
    { path: '/sdcard/Music/ok.mp3', cover: 'https://p1.music.126.net/valid.jpg' },
    { path: '/sdcard/Music/file-attack.mp3', cover: 'file:///data/local/tmp/secret.png' },
    { path: '/sdcard/Music/css-inject.mp3', cover: 'https://p1.music.126.net/a.jpg"), url("file:///etc/hosts' },
  ]
  const { sandbox, makeElement, makeRoot } = createCoverHarness(tracks)

  const firstEls = [makeElement(0), makeElement(1), makeElement(2)]
  sandbox.paintCovers(makeRoot(firstEls))

  assert.equal(firstEls[0].style.backgroundImage, 'url("https://p1.music.126.net/valid.jpg")')
  assert.equal(firstEls[1].style.backgroundImage, '')
  assert.equal(firstEls[2].style.backgroundImage.includes('"), url("'), false)
  assert.ok(firstEls[2].style.backgroundImage.includes('%22%29,%20url%28%22'))

  // 非法 file:// 不得进入 S.covers；含引号 URL 缓存的是已净化值
  assert.equal(sandbox.S.covers.get(tracks[0].path), 'https://p1.music.126.net/valid.jpg')
  assert.equal(sandbox.S.covers.has(tracks[1].path), false)
  assert.equal(sandbox.S.covers.get(tracks[2].path).includes('"'), false)

  // 二次渲染命中 S.covers 缓存分支：必须保持同等净化保障
  const secondEls = [makeElement(0), makeElement(1), makeElement(2)]
  sandbox.paintCovers(makeRoot(secondEls))

  assert.equal(secondEls[0].style.backgroundImage, 'url("https://p1.music.126.net/valid.jpg")')
  assert.equal(secondEls[1].style.backgroundImage, '')
  assert.equal(secondEls[2].style.backgroundImage.includes('"), url("'), false)
  assert.equal(secondEls[2].style.backgroundImage, firstEls[2].style.backgroundImage)
})

test('纵深防御：即使 S.covers 被外部写入未净化值，paintCovers 与 setCoverCache 仍拦截 file:// 并编码引号', () => {
  const tracks = [
    { path: '/sdcard/Music/poisoned-file.mp3' },
    { path: '/sdcard/Music/poisoned-quote.mp3' },
  ]
  const { sandbox, makeElement, makeRoot } = createCoverHarness(tracks)

  // setCoverCache 直接拒绝非法/空/非字符串值
  assert.equal(sandbox.setCoverCache('/sdcard/Music/a.mp3', 'file:///etc/passwd'), '')
  assert.equal(sandbox.setCoverCache('/sdcard/Music/a.mp3', ''), '')
  assert.equal(sandbox.setCoverCache('/sdcard/Music/a.mp3', null), '')
  assert.equal(sandbox.S.covers.has('/sdcard/Music/a.mp3'), false)

  // 模拟 S.covers 被绕过直接污染
  sandbox.S.covers.set(tracks[0].path, 'file:///sdcard/secret.jpg')
  sandbox.S.covers.set(tracks[1].path, 'https://p1.music.126.net/q.jpg"), url("javascript:alert(1)')

  const els = [makeElement(0), makeElement(1)]
  sandbox.paintCovers(makeRoot(els))

  assert.equal(els[0].style.backgroundImage, '')
  assert.equal(els[1].style.backgroundImage.includes('"), url("'), false)
  assert.ok(els[1].style.backgroundImage.startsWith('url("https://p1.music.126.net/q.jpg%22%29'))
})

test('边界用例：非法侧车 t.cover 不污染 S.covers，回退内嵌封面提取并保留 _coverMiss 行为', () => {
  const asyncCalls = []
  const tracks = [
    { path: '/sdcard/Music/bad-sidecar-has-embedded.mp3', cover: 'file:///etc/passwd' },
    { path: '/sdcard/Music/bad-sidecar-no-embedded.mp3', cover: 'javascript:alert(1)' },
  ]
  const { sandbox, makeElement, flushRaf } = createCoverHarness(tracks, {
    coverAsync(reqId, trackPath) {
      asyncCalls.push({ reqId, trackPath })
    },
  })

  const el0 = makeElement(0)
  const el1 = makeElement(1)
  sandbox.coverFor(tracks[0], el0)
  sandbox.coverFor(tracks[1], el1)
  flushRaf()

  // 两条均应跳过非法 t.cover 并回退触发 JNI coverAsync
  assert.equal(sandbox.S.covers.has(tracks[0].path), false)
  assert.equal(sandbox.S.covers.has(tracks[1].path), false)
  assert.equal(asyncCalls.length, 2)

  // 第一首内嵌封面提取成功 -> 正常缓存并渲染
  const req0 = asyncCalls.find((c) => c.trackPath === tracks[0].path)
  const embedded = 'data:image/jpeg;base64,EMBEDDED=='
  sandbox.window.__onCoverResp(req0.reqId, embedded)
  assert.equal(sandbox.S.covers.get(tracks[0].path), embedded)
  assert.equal(el0.style.backgroundImage, `url("${embedded}")`)

  // 第二首无内嵌封面 -> 不写入空串到 S.covers，记录 _coverMiss，再次请求不再重复调用 JNI
  const req1 = asyncCalls.find((c) => c.trackPath === tracks[1].path)
  sandbox.window.__onCoverResp(req1.reqId, '')
  assert.equal(sandbox.S.covers.has(tracks[1].path), false)
  assert.equal(el1.style.backgroundImage, '')

  sandbox.coverFor(tracks[1], el1)
  flushRaf()
  assert.equal(asyncCalls.length, 2, '已记入 _coverMiss 的曲目不应重复发起原生解码')
})

test('契约守门：import.js 写入封面缓存前经 safeCssUrl 校验，AudioStore.applySidecarMeta 校验侧车 cover', () => {
  assert.match(
    IMPORT_JS,
    /const\s+safeCover\s*=\s*typeof\s+safeCssUrl\s*===\s*'function'\s*\?\s*safeCssUrl\(metaObj\.cover\)\s*:\s*''/,
    'import.js 写入封面缓存前应调用 safeCssUrl(metaObj.cover)'
  )
  assert.match(
    AUDIO_STORE_JAVA,
    /sanitizeSidecarCover\s*\(\s*meta\.optString\s*\(\s*"cover"\s*,\s*""\s*\)\s*\)/,
    'AudioStore.applySidecarMeta 必须调用 sanitizeSidecarCover 校验侧车封面'
  )
  assert.match(
    AUDIO_STORE_JAVA,
    /static\s+String\s+sanitizeSidecarCover\s*\(\s*String\s+raw\s*\)/,
    'AudioStore.java 应定义 sanitizeSidecarCover 校验方法'
  )
})
