'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = fs.promises
const Module = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { sortTracksByTitle } = require('../lib/library-scan')
const realpathSync = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync

const ROOT = path.resolve(__dirname, '..')
const LIB_PATH = path.join(ROOT, 'main', 'library.js')
const NET_PATH = path.join(ROOT, 'main', 'net.js')
const NETAPI_PATH = path.join(ROOT, 'netapi.js')
const PATH_GUARD_PATH = path.join(ROOT, 'lib', 'path-guard.js')

const WAV_HEADER = Buffer.from(
  'RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00',
  'binary'
)

function loadIsolatedMain(userDataDir, musicRoot, netapiStub = {}) {
  const saved = {
    lib: require.cache[LIB_PATH],
    net: require.cache[NET_PATH],
    netapi: require.cache[NETAPI_PATH],
    guard: require.cache[PATH_GUARD_PATH],
    musicRoot: process.env.MUSIC_ROOT,
  }
  process.env.MUSIC_ROOT = musicRoot
  delete require.cache[LIB_PATH]
  delete require.cache[NET_PATH]
  delete require.cache[NETAPI_PATH]
  delete require.cache[PATH_GUARD_PATH]

  const trashed = []
  const fakeElectron = {
    app: { getPath: (name) => (name === 'userData' ? userDataDir : musicRoot) },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: {
      trashItem: async (p) => {
        trashed.push(p)
        await fsp.unlink(p)
      },
    },
    nativeImage: null,
  }
  const fakeWindows = { getMainWindow: () => null }
  const fakeNetapi = {
    ensureServer: async () => {},
    searchSongs: async () => [],
    searchVoicesSmart: async () => [],
    playlistSongs: async () => ({}),
    songDetail: async () => ({}),
    trackUrl: async () => '',
    coverBuffer: async () => null,
    downloadVoice: async () => ({}),
    autoLyric: async () => ({ ok: false, reason: 'stub' }),
    ...netapiStub,
  }

  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron
    if (request === './windows' && parent && parent.filename === LIB_PATH) return fakeWindows
    if (request === '../netapi' && parent && (parent.filename === LIB_PATH || parent.filename === NET_PATH)) {
      return fakeNetapi
    }
    return origLoad.apply(this, arguments)
  }

  let library, net
  try {
    library = require(LIB_PATH)
    net = require(NET_PATH)
  } finally {
    Module._load = origLoad
  }

  const cleanup = () => {
    try { library.flushScanCacheSync() } catch {}
    delete require.cache[LIB_PATH]
    delete require.cache[NET_PATH]
    delete require.cache[NETAPI_PATH]
    delete require.cache[PATH_GUARD_PATH]
    if (saved.lib) require.cache[LIB_PATH] = saved.lib
    if (saved.net) require.cache[NET_PATH] = saved.net
    if (saved.netapi) require.cache[NETAPI_PATH] = saved.netapi
    if (saved.guard) require.cache[PATH_GUARD_PATH] = saved.guard
    if (saved.musicRoot === undefined) delete process.env.MUSIC_ROOT
    else process.env.MUSIC_ROOT = saved.musicRoot
  }

  return { library, net, trashed, cleanup }
}

function createFakeRendererDom() {
  const toKebab = (s) => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())

  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set() }
    _syncFromAttr(val) {
      this.set = new Set(String(val || '').trim().split(/\s+/).filter(Boolean))
    }
    _syncToAttr() {
      const s = Array.from(this.set).join(' ')
      if (s) this.el.attrs.set('class', s)
      else this.el.attrs.delete('class')
    }
    add(...cls) { cls.forEach((c) => c && this.set.add(c)); this._syncToAttr() }
    remove(...cls) { cls.forEach((c) => this.set.delete(c)); this._syncToAttr() }
    contains(c) { return this.set.has(c) }
    toggle(c, force) {
      const on = force === undefined ? !this.set.has(c) : !!force
      if (on) this.set.add(c); else this.set.delete(c)
      this._syncToAttr()
      return on
    }
  }

  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase()
      this.attrs = new Map()
      this.children = []
      this.parentNode = null
      this._text = ''
      this.scrollTop = 0
      this.value = ''
      this.disabled = false
      this.open = false
      this.style = { setProperty() {} }
      this.classList = new FakeClassList(this)
      this.listeners = new Map()
      this.dataset = new Proxy({}, {
        get: (_, prop) => this.attrs.get('data-' + toKebab(String(prop))),
        set: (_, prop, val) => { this.attrs.set('data-' + toKebab(String(prop)), String(val)); return true },
        deleteProperty: (_, prop) => { this.attrs.delete('data-' + toKebab(String(prop))); return true },
      })
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === doc.body) return true
        cur = cur.parentNode
      }
      return false
    }
    get id() { return this.attrs.get('id') || '' }
    set id(v) { this.attrs.set('id', String(v)) }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.classList._syncFromAttr(v)
      if (k === 'value') this.value = String(v)
    }
    removeAttribute(k) {
      this.attrs.delete(k)
      if (k === 'class') this.classList._syncFromAttr('')
    }
    appendChild(child) {
      child.parentNode = this
      this.children.push(child)
      return child
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    get textContent() {
      if (!this.children.length) return this._text
      return this._text + this.children.map((c) => c.textContent).join('')
    }
    set textContent(v) {
      this.children = []
      this._text = String(v == null ? '' : v)
    }
    get innerHTML() { return this._rawHtml || '' }
    set innerHTML(html) {
      this._rawHtml = String(html || '')
      this.children = []
      this._text = ''
      parseHtmlInto(this, this._rawHtml)
    }
    insertAdjacentHTML(_pos, html) { parseHtmlInto(this, String(html || '')) }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, [])
      this.listeners.get(ev).push(fn)
    }
    removeEventListener(ev, fn) {
      const arr = this.listeners.get(ev)
      if (!arr) return
      const i = arr.indexOf(fn)
      if (i >= 0) arr.splice(i, 1)
    }
    querySelector(sel) { return queryAll(this, sel)[0] || null }
    querySelectorAll(sel) { return queryAll(this, sel) }
    pause() {}
    play() { return Promise.resolve() }
    load() {}
    showModal() { this.open = true }
    close() { this.open = false }
  }

  function matchesSimple(el, sel) {
    sel = sel.trim()
    if (!sel) return false
    const notMatch = sel.match(/:not\(([^)]+)\)/)
    if (notMatch) {
      const inner = notMatch[1]
      const rest = sel.replace(notMatch[0], '')
      if (matchesSimple(el, inner)) return false
      return rest ? matchesSimple(el, rest) : true
    }
    const parts = sel.match(/#[-\w]+|\.[-\w]+|\[[^\]]+\]|^[a-zA-Z][-\w]*/g)
    if (!parts) return false
    for (const p of parts) {
      if (p.startsWith('#')) { if (el.id !== p.slice(1)) return false }
      else if (p.startsWith('.')) { if (!el.classList.contains(p.slice(1))) return false }
      else if (p.startsWith('[')) {
        const m = p.match(/^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/)
        if (!m) return false
        const val = el.getAttribute(m[1])
        if (m[2] === undefined) { if (val === null) return false }
        else if (val !== m[2]) return false
      } else {
        if (el.tagName !== p.toUpperCase()) return false
      }
    }
    return true
  }

  function matchesChain(el, parts) {
    if (!matchesSimple(el, parts[parts.length - 1])) return false
    let idx = parts.length - 2
    let cur = el.parentNode
    while (idx >= 0 && cur) {
      if (matchesSimple(cur, parts[idx])) idx--
      cur = cur.parentNode
    }
    return idx < 0
  }

  function queryAll(root, selector) {
    const groups = String(selector).split(',').map((s) => s.trim().split(/\s+/).filter(Boolean))
    const out = []
    const walk = (node) => {
      for (const ch of node.children) {
        if (groups.some((parts) => matchesChain(ch, parts))) out.push(ch)
        walk(ch)
      }
    }
    walk(root)
    return out
  }

  function parseHtmlInto(parent, html) {
    const voidTags = new Set(['input', 'img', 'br', 'hr', 'source', 'meta', 'link', 'use'])
    const tokenRe = /<(\/?)([a-zA-Z][-\w]*)([^>]*?)(\/?)>|([^<]+)/g
    const stack = [parent]
    let m
    while ((m = tokenRe.exec(html))) {
      if (m[5] !== undefined) {
        const txt = m[5]
        if (txt) stack[stack.length - 1]._text += txt
        continue
      }
      const closing = m[1] === '/'
      const tag = m[2].toLowerCase()
      const attrStr = m[3] || ''
      const selfClose = m[4] === '/' || voidTags.has(tag)
      if (closing) {
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName.toLowerCase() === tag) { stack.length = i; break }
        }
        continue
      }
      const el = new FakeElement(tag)
      const attrRe = /([a-zA-Z_:][-\w:.]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
      let am
      while ((am = attrRe.exec(attrStr))) {
        el.setAttribute(am[1], am[2] ?? am[3] ?? am[4] ?? '')
      }
      stack[stack.length - 1].appendChild(el)
      if (!selfClose) stack.push(el)
    }
  }

  const doc = {
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    getElementById(id) { return queryAll(doc.body, '#' + id)[0] || null },
    querySelector(sel) { return queryAll(doc.body, sel)[0] || null },
    querySelectorAll(sel) { return queryAll(doc.body, sel) },
    addEventListener() {},
  }

  for (const [id, tag] of [
    ['view', 'div'],
    ['plList', 'div'],
    ['audio', 'audio'],
    ['toast', 'div'],
    ['taskBar', 'div'],
    ['tbTitle', 'div'],
    ['tbSub', 'div'],
    ['tbFill', 'div'],
    ['tbErrBtn', 'button'],
    ['tbStop', 'button'],
    ['tbClose', 'button'],
    ['pbCover', 'div'],
    ['lpCover', 'div'],
  ]) {
    const el = new FakeElement(tag)
    el.id = id
    doc.body.appendChild(el)
  }

  const askDlg = new FakeElement('dialog')
  askDlg.id = 'askDlg'
  askDlg.innerHTML = '<div class="ask-title"></div><div class="ask-msg"></div><input class="ask-input"><button class="ask-btn">确定</button>'
  askDlg.showModal = function () {
    this.open = true
    this.returnValue = 'ok'
    queueMicrotask(() => {
      const fns = (this.listeners.get('close') || []).slice()
      fns.forEach((fn) => fn())
    })
  }
  doc.body.appendChild(askDlg)

  return doc
}

/* ============================================================================
 * 1. Main-process incremental scanCacheMap & will-quit persistence
 * ========================================================================== */

test('主进程增量缓存：handleDelete / handleDownload / handleLyricsAuto 更新 scanCacheMap 且重启后 100% 命中', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-inc-main-'))
  const userData = path.join(base, 'userdata')
  const musicRoot = path.join(base, 'music')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(musicRoot, { recursive: true })

  const p1 = path.join(musicRoot, 'A - Alpha.wav')
  const p2 = path.join(musicRoot, 'B - Beta.wav')
  const p3 = path.join(musicRoot, 'C - Gamma.wav')
  fs.writeFileSync(p1, WAV_HEADER)
  fs.writeFileSync(p2, WAV_HEADER)
  fs.writeFileSync(p3, WAV_HEADER)

  const newDlPath = path.join(musicRoot, 'D - Delta.wav')
  const boot1 = loadIsolatedMain(userData, musicRoot, {
    downloadVoice: async () => {
      fs.writeFileSync(newDlPath, WAV_HEADER)
      return { file: newDlPath, lrcFile: null, dir: musicRoot, br: 320000, size: WAV_HEADER.length }
    },
    autoLyric: async () => ({
      ok: true,
      text: '[00:01.00]Hello\n[00:01.00]你好\n[00:02.00]World\n[00:02.00]世界\n',
      song: 'Beta',
      artist: 'B',
      lines: 4,
    }),
  })
  t.after(() => {
    boot1.cleanup()
    fs.rmSync(base, { recursive: true, force: true })
  })

  // 初始全量扫描建立 scan-cache.json
  const scan1 = await boot1.library.handleScan(null, musicRoot)
  assert.equal(scan1.tracks.length, 3)

  // 统计增量变更热路径是否触发立即写盘
  const origWriteFile = fsp.writeFile
  let immediateScanCacheWrites = 0
  fsp.writeFile = async function (p, ...rest) {
    if (String(p).includes('scan-cache.json')) immediateScanCacheWrites++
    return origWriteFile.call(this, p, ...rest)
  }

  try {
    // 1) handleDelete：删除 p1，返回 { ok: true, removed, path }，且不立即同步重写 scan-cache.json
    const expectedDeletedPath = realpathSync(p1)
    const delRes = await boot1.library.handleDelete(p1)
    assert.equal(delRes.ok, true)
    assert.equal(delRes.removed, 1)
    assert.equal(delRes.path, expectedDeletedPath)
    assert.equal(immediateScanCacheWrites, 0, '单曲删除热路径不应立即全量重写 scan-cache.json')

    // 2) handleDownload：下载新曲目 newDlPath，返回 { ...res, track } 并写入内存 scanCacheMap
    const dlRes = await boot1.net.handleDownload({
      voice: { voiceId: 'v1', mainTrackId: 't1', title: 'Delta' },
      song: { name: 'Delta', artist: 'D' },
    })
    assert.equal(dlRes.file, newDlPath)
    assert.ok(dlRes.track, 'handleDownload 应返回解析后的单曲元数据 track')
    assert.equal(dlRes.track.path, newDlPath)
    assert.equal(dlRes.track.title, 'D')
    assert.equal(dlRes.track.artist, 'Delta')
    assert.equal(immediateScanCacheWrites, 0, '单曲下载热路径应走延迟落盘，不立即重写 scan-cache.json')

    // 3) handleLyricsAuto：为 p2 写入旁挂 .lrc 并标记 scanCacheMap 中 hasLrc = true
    const lrcRes = await boot1.net.handleLyricsAuto({ title: 'B', artist: 'Beta', filePath: p2 })
    assert.equal(lrcRes.ok, true)
    assert.equal(fs.existsSync(p2.replace(/\.wav$/, '.lrc')), true)
    assert.equal(immediateScanCacheWrites, 0, '自动抓词热路径应走延迟落盘')
  } finally {
    fsp.writeFile = origWriteFile
  }

  // 4) 模拟 app will-quit 同步落盘
  boot1.library.flushScanCacheSync()
  boot1.cleanup()

  // 验证落盘后的 scan-cache.json 精确反映删除、新增与 hasLrc 变更
  const persisted = JSON.parse(fs.readFileSync(path.join(userData, 'scan-cache.json'), 'utf8'))
  assert.equal(Object.prototype.hasOwnProperty.call(persisted.entries, p1), false, '已删除曲目应从 scan-cache.json 移除')
  assert.equal(Object.prototype.hasOwnProperty.call(persisted.entries, newDlPath), true, '新下载曲目应写入 scan-cache.json')
  assert.equal(persisted.entries[p2].hasLrc, true, '自动抓词后的曲目应标记 hasLrc=true')

  // 5) 模拟重启后再次扫描：应 100% 命中缓存且 0 次重写 scan-cache.json
  const boot2 = loadIsolatedMain(userData, musicRoot)
  t.after(() => boot2.cleanup())

  let restartWrites = 0
  fsp.writeFile = async function (p, ...rest) {
    if (String(p).includes('scan-cache.json')) restartWrites++
    return origWriteFile.call(this, p, ...rest)
  }
  try {
    const scan2 = await boot2.library.handleScan(null, musicRoot)
    assert.equal(scan2.tracks.length, 3)
    assert.equal(scan2.tracks.some((x) => x.path === p1), false)
    assert.equal(scan2.tracks.some((x) => x.path === newDlPath), true)
    assert.equal(scan2.tracks.find((x) => x.path === p2).hasLrc, true)
    assert.equal(restartWrites, 0, '重启后首次扫描应 100% 命中持久化后的 scan-cache.json，0 次写盘')
  } finally {
    fsp.writeFile = origWriteFile
  }
})

/* ============================================================================
 * 2. Renderer state helpers & 4 mutation flows (zero window.api.scan calls)
 * ========================================================================== */

test('渲染层增量状态与 4 条变更链路：零 scan 调用、保留 _searchHay 与 scrollTop、DOM 索引完全对齐', async (t) => {
  const doc = createFakeRendererDom()
  const storeMap = new Map()
  const localStorageStub = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => { storeMap.set(k, String(v)) },
    removeItem: (k) => { storeMap.delete(k) },
    clear: () => { storeMap.clear() },
  }

  let scanCalls = 0
  const coverLoads = []
  const fakeWindow = {
    api: {
      scan: async () => { scanCalls++; return { root: '/music', tracks: [] } },
      remove: async (p) => ({ ok: true, removed: 1, path: p }),
      downloadVoice: async () => ({
        file: '/music/B_new.mp3',
        br: 320000,
        track: { path: '/music/B_new.mp3', title: '晴天', artist: '周杰伦', album: '叶惠美', duration: 269, bitrate: 320, hasLrc: true },
      }),
      coverFix: async (arr) => ({ done: arr.length, skipped: 0, total: arr.length, errors: [] }),
      autoLyric: async () => ({ ok: true, lines: [{ t: 1, text: 'line' }], paired: 0 }),
      cover: async (p) => { coverLoads.push(p); return `file://${p}.jpg` },
    },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
  }

  const savedGlobals = {
    document: global.document,
    window: global.window,
    localStorage: global.localStorage,
    location: global.location,
    requestAnimationFrame: global.requestAnimationFrame,
    IntersectionObserver: global.IntersectionObserver,
    __MUSIC_PLAY_SKIP_AUTO_INIT__: globalThis.__MUSIC_PLAY_SKIP_AUTO_INIT__,
  }
  globalThis.__MUSIC_PLAY_SKIP_AUTO_INIT__ = true
  global.document = doc
  global.window = fakeWindow
  global.localStorage = localStorageStub
  global.location = { hash: '#/local' }
  global.requestAnimationFrame = (fn) => setTimeout(fn, 0)
  global.IntersectionObserver = undefined

  let dismissTaskFn = null
  t.after(() => {
    try { if (dismissTaskFn) dismissTaskFn() } catch {}
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete global[k]
      else global[k] = v
    }
  })

  const stateMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/core/state.js')).href)
  const storeMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/core/store.js')).href)
  const taskMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/core/task.js')).href)
  dismissTaskFn = taskMod.dismissTask
  const scanMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/library/scan.js')).href)
  const searchMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/library/search.js')).href)
  const healthMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/library/health.js')).href)
  const listsMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/views/lists.js')).href)
  const routerMod = await import(pathToFileURL(path.join(ROOT, 'renderer/js/views/router.js')).href)

  const { state, setTracks, getTrackIndex, removeTrackByPath, upsertTrackSorted, patchTrackFields } = stateMod

  // --- 2a. state.js 纯状态增量单测 ---
  const tA = { path: '/music/a.mp3', title: '爱你', artist: '王心凌', duration: 210, bitrate: 320, hasLrc: false }
  const tB = { path: '/music/b.mp3', title: '稻香', artist: '周杰伦', duration: 223, bitrate: 320, hasLrc: false }
  const tC = { path: '/music/c.mp3', title: '夜曲', artist: '周杰伦', duration: 226, bitrate: 320, hasLrc: true }
  const initial = [tA, tB, tC]
  sortTracksByTitle(initial)
  setTracks(initial)

  // 预热 _searchHay
  assert.equal(searchMod.matchLocalTrack(tA, '王心凌'), true)
  assert.equal(searchMod.matchLocalTrack(tB, '周杰伦'), true)
  assert.equal(searchMod.matchLocalTrack(tC, '夜曲'), true)
  const hayB = tB._searchHay
  const hayC = tC._searchHay

  // patchTrackFields(hasLrc) 保留 _searchHay
  patchTrackFields(tB.path, { hasLrc: true })
  assert.equal(tB.hasLrc, true)
  assert.equal(tB._searchHay, hayB)

  // upsertTrackSorted 按 'zh' locale 排序插入，保留已有引用与 _searchHay，并维护 cur
  state.cur = getTrackIndex(tC.path)
  const tNew = { path: '/music/new.mp3', title: '晴天', artist: '周杰伦', duration: 269, bitrate: 320, hasLrc: true }
  upsertTrackSorted(tNew)
  const expectedOrder = [tA, tB, tC, tNew].slice()
  sortTracksByTitle(expectedOrder)
  assert.deepEqual(state.tracks.map((x) => x.path), expectedOrder.map((x) => x.path))
  assert.equal(state.tracks[state.cur], tC, 'upsertTrackSorted 应通过 curPath 保持 state.cur 指向原播放曲目')
  assert.equal(getTrackIndex(tNew.path), state.tracks.indexOf(tNew))
  assert.equal(tB._searchHay, hayB)
  assert.equal(tC._searchHay, hayC)

  // removeTrackByPath 维护 cur、queuePaths、qPos 与 _trackIndexByPath
  state.queuePaths = [tA.path, tB.path, tNew.path, tC.path]
  state.qPos = 3 // tC
  removeTrackByPath(tNew.path)
  assert.equal(getTrackIndex(tNew.path), -1)
  assert.equal(state.tracks[state.cur], tC)
  assert.deepEqual(state.queuePaths, [tA.path, tB.path, tC.path])
  assert.equal(state.qPos, 2)
  assert.equal(state.queuePaths[state.qPos], tC.path)

  // --- 2b. deleteTrack 集成测试 ---
  state.root = '/music'
  tA.hasLrc = false
  tB.hasLrc = false
  setTracks([tA, tB, tC])
  state.cur = 2 // tC
  state.queuePaths = [tA.path, tB.path, tC.path]
  state.qPos = 2
  storeMod.saveFavSet(new Set([tA.path, tC.path]))
  storeMod.saveRecent([tA, tC])
  storeMod.savePlaylists([{ id: 'pl1', name: '测试歌单', tracks: [tA, tB, tC] }])
  storeMod.incPlayCount(tC.path)

  global.location.hash = '#/local'
  routerMod.render()
  const viewEl = doc.getElementById('view')
  viewEl.scrollTop = 420
  const filterInput = doc.getElementById('listFilterInput')
  filterInput.value = ''

  // #askDlg 已在 FakeDOM 中配置 showModal 自动确认 returnValue='ok'
  scanCalls = 0
  await scanMod.deleteTrack(tA)
  assert.equal(scanCalls, 0, 'deleteTrack 不得调用 window.api.scan')
  assert.equal(state.tracks.length, 2)
  assert.equal(state.tracks[0], tB, '存活曲目对象引用应保持不变')
  assert.equal(tB._searchHay, hayB, '存活曲目 _searchHay 应保持不变')
  assert.equal(state.cur, 1, '删除前置曲目后 state.cur 应前移并仍指向 tC')
  assert.equal(state.tracks[state.cur], tC)
  assert.deepEqual(state.queuePaths, [tB.path, tC.path])
  assert.equal(state.qPos, 1)
  assert.equal(storeMod.favSet().has(tA.path), false)
  assert.equal(storeMod.getRecent().some((x) => x.path === tA.path), false)
  assert.equal(storeMod.getPlaylists()[0].tracks.some((x) => x.path === tA.path), false)
  assert.equal(viewEl.scrollTop, 420, 'deleteTrack 应保留 #view.scrollTop')

  // 验证 DOM 行属性 data-i / data-fav / data-del / data-pladd / data-qnext / data-rowcov 与 state.tracks 对齐
  const rows = doc.querySelectorAll('#deskTrackList .track-row')
  assert.equal(rows.length, 2)
  rows.forEach((row, i) => {
    assert.equal(+row.dataset.i, i)
    assert.equal(row.dataset.path, state.tracks[i].path)
    assert.equal(+row.querySelector('[data-fav]').dataset.fav, i)
    assert.equal(+row.querySelector('[data-del]').dataset.del, i)
    assert.equal(+row.querySelector('[data-pladd]').dataset.pladd, i)
    assert.equal(+row.querySelector('[data-qnext]').dataset.qnext, i)
    assert.equal(+row.querySelector('[data-rowcov]').dataset.rowcov, i)
  })

  // --- 2c. doDownload 集成测试 ---
  global.location.hash = '#/home'
  searchMod.search.kw = '周杰伦'
  searchMod.search.tab = 'voice'
  searchMod.search.voices = [{ voiceId: 'v1', mainTrackId: 't1', title: '晴天', radio: '电台', duration: 269, plays: 100 }]
  routerMod.render()
  const searchInputBefore = doc.getElementById('searchInput')
  searchInputBefore.value = '周杰伦'
  viewEl.scrollTop = 310

  scanCalls = 0
  await searchMod.doDownload(0)
  assert.equal(scanCalls, 0, 'doDownload 返回 track 时不得调用 window.api.scan')
  assert.equal(state.tracks.length, 3)
  assert.equal(searchMod.search.downloading.v1, '已保存 320k')
  assert.equal(doc.getElementById('searchInput'), searchInputBefore, 'doDownload 不应重建 #searchInput')
  assert.equal(viewEl.scrollTop, 310, 'doDownload 应保留 #view.scrollTop')
  assert.equal(tB._searchHay, hayB, 'doDownload 应保留已有曲目 _searchHay')
  // 验证排序与 sortTracksByTitle 一致
  const sortedCopy = state.tracks.slice()
  sortTracksByTitle(sortedCopy)
  assert.deepEqual(state.tracks.map((x) => x.path), sortedCopy.map((x) => x.path))

  // --- 2c-fallback. doDownload 当 r.track 缺失时安全回退到 rescan(false) ---
  const origDl = fakeWindow.api.downloadVoice
  fakeWindow.api.downloadVoice = async () => ({ file: '/music/fallback.mp3', br: 128000 })
  scanCalls = 0
  const savedTracksBeforeFallback = state.tracks.slice()
  fakeWindow.api.scan = async () => { scanCalls++; return { root: '/music', tracks: savedTracksBeforeFallback } }
  await searchMod.doDownload(0)
  assert.equal(scanCalls, 1, 'r.track 缺失时 doDownload 应回退调用一次 rescan(false)')
  fakeWindow.api.downloadVoice = origDl
  fakeWindow.api.scan = async () => { scanCalls++; return { root: '/music', tracks: [] } }

  // --- 2d. fixCovers 集成测试 ---
  global.location.hash = '#/local'
  routerMod.render()
  viewEl.scrollTop = 250
  coverLoads.length = 0
  scanCalls = 0
  await scanMod.fixCovers()
  assert.equal(scanCalls, 0, 'fixCovers 不得调用 window.api.scan')
  assert.equal(viewEl.scrollTop, 250, 'fixCovers 应保留 #view.scrollTop')
  assert.ok(coverLoads.length > 0, 'fixCovers 应刷新可见封面元素')

  // --- 2e. healthFixAll 集成测试 ---
  global.location.hash = '#/health'
  state.healthTab = 'lrc'
  tB.hasLrc = false
  healthMod.invalidateHealthCache()
  routerMod.render()
  viewEl.scrollTop = 180
  scanCalls = 0
  await healthMod.healthFixAll()
  assert.equal(scanCalls, 0, 'healthFixAll 不得调用 window.api.scan')
  assert.equal(tB.hasLrc, true, 'healthFixAll 应原地更新 t.hasLrc')
  assert.equal(tB._searchHay, hayB, 'healthFixAll 应保留 _searchHay')
  assert.equal(viewEl.scrollTop, 180, 'healthFixAll 应保留 #view.scrollTop')
  const lrcStatNum = doc.querySelector('.health-stat[data-health-tab="lrc"] .health-stat-num')
  assert.equal(lrcStatNum.textContent, '0', 'healthFixAll 应原地刷新体检缺歌词计数')
})

/* ============================================================================
 * 3. Regression guard: prevent re-introducing rescan / window.api.scan
 * ========================================================================== */

test('回归守门：4 条变更处理器不得重新引入全量 rescan / window.api.scan，且 will-quit 必须刷新扫描缓存', () => {
  const scanSrc = fs.readFileSync(path.join(ROOT, 'renderer/js/library/scan.js'), 'utf8')
  const searchSrc = fs.readFileSync(path.join(ROOT, 'renderer/js/library/search.js'), 'utf8')
  const healthSrc = fs.readFileSync(path.join(ROOT, 'renderer/js/library/health.js'), 'utf8')
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')

  const extractFn = (src, name) => {
    const start = src.indexOf(`export async function ${name}(`)
    assert.ok(start >= 0, `未找到函数 ${name}`)
    const nextExport = src.indexOf('\nexport ', start + 1)
    return nextExport >= 0 ? src.slice(start, nextExport) : src.slice(start)
  }

  const deleteTrackBody = extractFn(scanSrc, 'deleteTrack')
  const fixCoversBody = extractFn(scanSrc, 'fixCovers')
  const doDownloadBody = extractFn(searchSrc, 'doDownload')
  const healthFixAllBody = extractFn(healthSrc, 'healthFixAll')

  assert.equal(/\brescan\s*\(/.test(deleteTrackBody), false, 'deleteTrack 不得调用 rescan()')
  assert.equal(/window\.api\.scan\s*\(/.test(deleteTrackBody), false, 'deleteTrack 不得调用 window.api.scan()')

  assert.equal(/\brescan\s*\(/.test(fixCoversBody), false, 'fixCovers 不得调用 rescan()')
  assert.equal(/window\.api\.scan\s*\(/.test(fixCoversBody), false, 'fixCovers 不得调用 window.api.scan()')

  assert.equal(/\brescan\s*\(/.test(healthFixAllBody), false, 'healthFixAll 不得调用 rescan()')
  assert.equal(/window\.api\.scan\s*\(/.test(healthFixAllBody), false, 'healthFixAll 不得调用 window.api.scan()')

  assert.equal(/window\.api\.scan\s*\(/.test(doDownloadBody), false, 'doDownload 不得直接调用 window.api.scan()')
  assert.ok(/upsertTrackSorted\s*\(/.test(doDownloadBody), 'doDownload 应使用 upsertTrackSorted() 增量插入')

  assert.ok(/flushScanCacheSync\s*\(/.test(mainSrc), 'main.js will-quit 应调用 library.flushScanCacheSync()')
})
