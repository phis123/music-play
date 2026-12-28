'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const CSS_PATH = path.join(ROOT, 'renderer/css/app.css')

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

/**
 * 极简 DOM 模拟（零外部依赖，兼容 Node 20/22），用于验证分片挂载、取消令牌与定点 DOM 修补。
 */
function createFakeDom() {
  const toCamel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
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
      this.open = false
      this.scrollTop = 0
      this.style = {}
      this.innerHTMLSets = 0
      this.classList = new FakeClassList(this)
      this.listeners = new Map()
      this.dataset = new Proxy({}, {
        get: (_, prop) => this.attrs.get('data-' + toKebab(String(prop))),
        set: (_, prop, val) => { this.attrs.set('data-' + toKebab(String(prop)), String(val)); return true },
      })
    }
    get id() { return this.attrs.get('id') || '' }
    set id(v) { this.attrs.set('id', String(v)) }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    setAttribute(k, v) {
      this.attrs.set(k, String(v))
      if (k === 'class') this.classList._syncFromAttr(v)
    }
    appendChild(child) {
      child.parentNode = this
      this.children.push(child)
      return child
    }
    insertBefore(child, ref) {
      child.parentNode = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx < 0) this.children.push(child)
      else this.children.splice(idx, 0, child)
      return child
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    get nextElementSibling() {
      if (!this.parentNode) return null
      const idx = this.parentNode.children.indexOf(this)
      return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null
    }
    get textContent() {
      if (!this.children.length) return this._text
      return this._text + this.children.map((c) => c.textContent).join('')
    }
    set textContent(v) {
      this.children = []
      this._text = String(v == null ? '' : v)
    }
    get innerHTML() {
      return this._rawHtml || ''
    }
    set innerHTML(html) {
      this.innerHTMLSets++
      this._rawHtml = String(html || '')
      this.children = []
      this._text = ''
      parseHtmlInto(this, this._rawHtml, 'beforeend')
    }
    insertAdjacentHTML(pos, html) {
      parseHtmlInto(this, String(html || ''), pos)
    }
    showModal() { this.open = true }
    close() { this.open = false }
    scrollIntoView() { this._scrolledIntoView = true }
    getBoundingClientRect() { return { left: 10, top: 10, bottom: 40, right: 100 } }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, [])
      this.listeners.get(ev).push(fn)
    }
    dispatchEvent(ev) {
      const fns = this.listeners.get(ev.type) || []
      fns.forEach((fn) => fn(ev))
    }
    closest(sel) {
      let cur = this
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur
        cur = cur.parentNode
      }
      return null
    }
    querySelector(sel) { return queryAll(this, sel)[0] || null }
    querySelectorAll(sel) { return queryAll(this, sel) }
  }

  function matchesSimpleSelector(el, sel) {
    sel = sel.trim()
    if (!sel) return false
    const parts = sel.match(/#[-\w]+|\.[-\w]+|\[[^\]]+\]|^[a-zA-Z][-\w]*/g)
    if (!parts) return false
    for (const p of parts) {
      if (p.startsWith('#')) {
        if (el.id !== p.slice(1)) return false
      } else if (p.startsWith('.')) {
        if (!el.classList.contains(p.slice(1))) return false
      } else if (p.startsWith('[')) {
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

  function matchesDescendant(el, parts) {
    if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false
    let cur = el.parentNode
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSimpleSelector(cur, parts[i])) cur = cur.parentNode
      if (!cur) return false
      cur = cur.parentNode
    }
    return true
  }

  function queryAll(root, selector) {
    const parts = selector.trim().split(/\s+/).filter(Boolean)
    const out = []
    function walk(node) {
      for (const ch of node.children) {
        if (matchesDescendant(ch, parts)) out.push(ch)
        walk(ch)
      }
    }
    walk(root)
    return out
  }

  const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'use', 'path'])
  function parseHtmlInto(parent, html, pos) {
    const frag = new FakeElement('fragment')
    const stack = [frag]
    const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g
    let m
    while ((m = re.exec(html)) !== null) {
      if (m[5] !== undefined) {
        const txt = m[5]
        if (txt.trim()) stack[stack.length - 1]._text += txt
        continue
      }
      const isClose = m[1] === '/'
      const tag = m[2].toLowerCase()
      const attrStr = m[3] || ''
      const selfClose = m[4] === '/' || VOID_TAGS.has(tag)
      if (isClose) {
        while (stack.length > 1 && stack[stack.length - 1].tagName.toLowerCase() !== tag) stack.pop()
        if (stack.length > 1) stack.pop()
        continue
      }
      const el = new FakeElement(tag)
      const attrRe = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
      let am
      while ((am = attrRe.exec(attrStr)) !== null) {
        const k = am[1]
        const v = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : am[4] !== undefined ? am[4] : ''
        el.setAttribute(k, v)
      }
      stack[stack.length - 1].appendChild(el)
      if (!selfClose) stack.push(el)
    }
    if (pos === 'afterbegin') {
      const first = parent.children[0] || null
      for (const ch of frag.children) parent.insertBefore(ch, first)
    } else {
      for (const ch of frag.children) parent.appendChild(ch)
    }
  }

  const root = new FakeElement('html')
  const body = new FakeElement('body')
  root.appendChild(body)
  const document = {
    body,
    documentElement: root,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => queryAll(root, '#' + id)[0] || null,
    querySelector: (sel) => queryAll(root, sel)[0] || null,
    querySelectorAll: (sel) => queryAll(root, sel),
    addEventListener: () => {},
  }
  return { document, body, FakeElement }
}

/**
 * 轻量 ESM 加载器：将 renderer/js 下的真实源文件转译为可注入依赖的 CommonJS 函数，
 * 在 Node 20 与 Node 22 下均可零警告执行真实模块逻辑。
 */
function loadRendererModule(relPath, deps, globals) {
  let code = readRepoFile(relPath)
  const exportsList = []
  code = code.replace(/import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/g, (_, names, mod) => {
    const bindings = names.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
      const m = s.match(/^([$\w]+)\s+as\s+([$\w]+)$/)
      return m ? `${m[1]}: ${m[2]}` : s
    }).join(', ')
    return `const { ${bindings} } = __deps[${JSON.stringify(mod)}];`
  })
  code = code.replace(/\bexport\s+async\s+function\s+([$\w]+)/g, (_, name) => {
    exportsList.push(name); return `async function ${name}`
  })
  code = code.replace(/\bexport\s+function\s+([$\w]+)/g, (_, name) => {
    exportsList.push(name); return `function ${name}`
  })
  code = code.replace(/\bexport\s+(?:const|let|var)\s+([$\w]+)/g, (_, name) => {
    exportsList.push(name); return `let ${name}`
  })
  const exportObj = exportsList.map((n) => `${n}`).join(', ')
  const wrapped = `(function(__deps) {\n${code}\nreturn { ${exportObj} };\n})`
  const ctx = { console, Math, Date, Set, Map, Array, Object, String, Number, Promise, setTimeout, clearTimeout, performance, ...globals }
  vm.createContext(ctx)
  const fn = vm.runInContext(wrapped, ctx, { filename: relPath })
  return fn(deps)
}

function makeTracks(n) {
  const out = []
  for (let i = 0; i < n; i++) {
    out.push({
      path: `C:\\Music\\track_${i}.mp3`,
      title: i % 10 === 0 ? `Duplicate Song ${Math.floor(i / 20)}` : `Track Title ${i}`,
      artist: i % 4 === 0 ? '' : `Artist ${i % 50}`,
      duration: i % 25 === 0 ? 15 : 180 + (i % 120),
      bitrate: i % 5 === 0 ? 96 : 320,
      hasLrc: i % 3 === 0,
    })
  }
  return out
}

test('Requirement 1: .track-row 与 .q-item 声明 content-visibility: auto 与 contain-intrinsic-size', () => {
  const css = readRepoFile('renderer/css/app.css')
  const trackRowBlock = css.match(/\.track-row\s*\{[^}]+\}/)
  const qItemBlock = css.match(/\.q-item\s*\{[^}]+\}/)
  assert.ok(trackRowBlock, '应存在 .track-row CSS 规则')
  assert.ok(qItemBlock, '应存在 .q-item CSS 规则')
  assert.match(trackRowBlock[0], /content-visibility:\s*auto\s*;/)
  assert.match(trackRowBlock[0], /contain-intrinsic-size:\s*auto\s+\d+px\s*;/)
  assert.match(qItemBlock[0], /content-visibility:\s*auto\s*;/)
  assert.match(qItemBlock[0], /contain-intrinsic-size:\s*auto\s+\d+px\s*;/)
})

test('Requirement 2 & 4: 队列抽屉分片挂载、关闭取消与模式/切歌/移除定点 DOM 修补', async () => {
  const { document, body } = createFakeDom()
  const dlg = document.createElement('dialog')
  dlg.id = 'sheetDlg'
  body.appendChild(dlg)
  const audio = { paused: false }
  const rafQueue = []
  const flushRaf = async () => {
    const cbs = rafQueue.splice(0, rafQueue.length)
    cbs.forEach((cb) => cb(performance.now()))
    await new Promise((r) => setImmediate(r))
  }

  const globals = {
    document,
    window: { innerWidth: 1280, innerHeight: 800 },
    location: { hash: '#/local' },
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length },
    cancelAnimationFrame: () => {},
  }
  const domMod = loadRendererModule('renderer/js/core/dom.js', {}, globals)
  domMod.audio = audio
  const stateMod = loadRendererModule('renderer/js/core/state.js', {}, globals)
  const navMod = loadRendererModule('renderer/js/core/nav.js', {}, globals)

  const tracks = makeTracks(200)
  stateMod.setTracks(tracks)
  stateMod.state.queuePaths = tracks.map((t) => t.path)
  stateMod.state.qPos = 1
  stateMod.state.mode = 'loop'
  stateMod.state.sheetKind = 'queue'

  const sheetMod = loadRendererModule('renderer/js/views/sheet.js', {
    '../core/dom.js': domMod,
    '../core/state.js': stateMod,
    '../core/ui.js': { toast: () => {} },
    '../core/nav.js': navMod,
    '../library/cover.js': { coverCache: new Map() },
    '../library/search.js': { stopPreview: () => {} },
    '../library/import.js': { firstArtistClean: (a) => a || '' },
    '../player/queue.js': { playTrack: () => {}, trackByPath: stateMod.getTrackByPath },
  }, globals)

  // 1) 打开队列抽屉：首批仅同步挂载 40 行，而非全部 200 行
  sheetMod.renderSheetDialog()
  const initialInnerHtmlSets = dlg.innerHTMLSets
  assert.equal(initialInnerHtmlSets, 1)
  assert.equal(dlg.querySelectorAll('.q-item').length, 40)
  assert.equal(dlg.querySelector('.sheet-title .tnum').textContent, '(200)')
  assert.equal(rafQueue.length, 1, '剩余行应排队等待下一动画帧')

  // 2) 模式切换定点修补：不重写 dlg.innerHTML
  stateMod.state.mode = 'shuffle'
  sheetMod.patchQueueMode()
  assert.equal(dlg.innerHTMLSets, initialInnerHtmlSets)
  assert.equal(dlg.querySelector('[data-q-mode] use').getAttribute('href'), '#ico-shuffle')
  assert.equal(dlg.querySelector('[data-q-mode] span').textContent, '随机播放')

  // 3) 切歌/跳转定点修补：移动 .cur 与 .eq-bars，不重写 dlg.innerHTML
  stateMod.state.qPos = 3
  sheetMod.patchQueueActive()
  assert.equal(dlg.innerHTMLSets, initialInnerHtmlSets)
  const curItems = dlg.querySelectorAll('.q-item.cur')
  assert.equal(curItems.length, 1)
  assert.equal(curItems[0].dataset.qJump, '3')
  assert.ok(curItems[0].querySelector('.eq-bars'))

  // 4) 分片挂载进行中移除第 2 项：删除节点、重排后续索引、不重写 dlg.innerHTML，且后续分片不跳行
  stateMod.state.queuePaths.splice(2, 1)
  stateMod.state.qPos = 2
  sheetMod.patchQueueRemove(2)
  assert.equal(dlg.innerHTMLSets, initialInnerHtmlSets)
  assert.equal(dlg.querySelector('.sheet-title .tnum').textContent, '(199)')
  assert.equal(dlg.querySelectorAll('.q-item').length, 39)
  assert.equal(dlg.querySelector('.q-item[data-q-jump="2"]').classList.contains('cur'), true)
  assert.equal(dlg.querySelector('.q-item[data-q-jump="2"] .q-item-title .tnum').textContent, '3.')

  // 放行动画帧，验证全部 199 项完整挂载且无跳行/重复
  for (let guard = 0; guard < 20 && rafQueue.length; guard++) await flushRaf()
  assert.equal(dlg.querySelectorAll('.q-item').length, 199)
  assert.equal(dlg.innerHTMLSets, initialInnerHtmlSets)

  // 5) 关闭抽屉立即取消未完成的分片循环
  stateMod.state.queuePaths = tracks.map((t) => t.path)
  sheetMod.renderSheetDialog()
  assert.equal(dlg.querySelectorAll('.q-item').length, 40)
  sheetMod.closeSheetDialog()
  while (rafQueue.length) await flushRaf()
  assert.equal(dlg.querySelectorAll('.q-item').length, 40, '关闭抽屉后不应继续追加行')
})

test('Requirement 3 & 5: 体检页分析结果缓存、分片挂载、切换标签定点更新且取消旧分片', async () => {
  const { document, body } = createFakeDom()
  const view = document.createElement('div')
  view.id = 'view'
  body.appendChild(view)
  const rafQueue = []
  const flushRaf = async () => {
    const cbs = rafQueue.splice(0, rafQueue.length)
    cbs.forEach((cb) => cb(performance.now()))
    await new Promise((r) => setImmediate(r))
  }
  const globals = {
    document,
    window: { api: {} },
    location: { hash: '#/health' },
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length },
    cancelAnimationFrame: () => {},
  }
  const domMod = loadRendererModule('renderer/js/core/dom.js', {}, globals)
  const stateMod = loadRendererModule('renderer/js/core/state.js', {}, globals)
  const navMod = loadRendererModule('renderer/js/core/nav.js', {}, globals)
  const sheetMod = loadRendererModule('renderer/js/views/sheet.js', {
    '../core/dom.js': domMod,
    '../core/state.js': stateMod,
    '../core/ui.js': { toast: () => {} },
    '../core/nav.js': navMod,
    '../library/cover.js': { coverCache: new Map() },
    '../library/search.js': { stopPreview: () => {} },
    '../library/import.js': { firstArtistClean: (a) => a || '' },
    '../player/queue.js': { playTrack: () => {}, trackByPath: stateMod.getTrackByPath },
  }, globals)

  let renderCalls = 0
  const healthMod = loadRendererModule('renderer/js/library/health.js', {
    '../core/dom.js': domMod,
    '../core/state.js': stateMod,
    '../core/task.js': { finishTask: () => {}, recordTaskError: () => {}, startTask: () => {}, stepTask: () => {} },
    '../core/nav.js': navMod,
    './cover.js': { coverCache: new Map(), observeCovers: () => {} },
    './scan.js': { rescan: async () => {} },
    '../views/lists.js': {
      trackRowHtml: (t, idx, no) => `<div class="track-row" data-i="${idx}" data-path="${t.path}"><div class="idx"><span class="idx-num">${no}</span></div></div>`,
    },
    '../views/sheet.js': sheetMod,
    '../views/router.js': { render: () => { renderCalls++ } },
  }, globals)

  const tracks = makeTracks(500)
  stateMod.setTracks(tracks)
  stateMod.state.healthTab = 'lrc'

  // 1) analyzeLibraryHealth 按 state.tracks 引用与长度缓存
  const h1 = healthMod.analyzeLibraryHealth()
  const h2 = healthMod.analyzeLibraryHealth()
  assert.strictEqual(h1, h2, '相同 tracks 引用与长度应直接复用缓存结果')
  assert.ok(h1.noLrc.length > 100)

  // 长度变化或 setTracks 新引用应失效缓存
  stateMod.setTracks(tracks.slice(0, 400))
  const h3 = healthMod.analyzeLibraryHealth()
  assert.notStrictEqual(h3, h1, 'tracks 变化后应重新分析')
  stateMod.setTracks(tracks)

  // 2) viewHealth 仅同步渲染首批 40 行
  view.innerHTML = healthMod.viewHealth()
  const viewSetsBeforeSwitch = view.innerHTMLSets
  assert.equal(view.querySelectorAll('#healthTrackList .track-row').length, 40)
  healthMod.mountHealthRowsChunked()
  assert.equal(rafQueue.length, 1)

  // 3) 切换体检标签：不调用 render()，不重写 #view.innerHTML，取消旧分片并仅替换 #healthListBody
  stateMod.state.healthTab = 'meta'
  healthMod.updateHealthTabBody()
  assert.equal(renderCalls, 0, '切换体检标签不应调用全量 render()')
  assert.equal(view.innerHTMLSets, viewSetsBeforeSwitch, '不应重写 #view.innerHTML')
  assert.equal(view.querySelector('.health-stat[data-health-tab="meta"]').classList.contains('on'), true)
  assert.equal(view.querySelector('.health-stat[data-health-tab="lrc"]').classList.contains('on'), false)
  assert.equal(view.querySelectorAll('#healthTrackList .track-row').length, 40)

  // 放行动画帧，仅挂载 meta 标签的剩余行（不混入已取消的 lrc 行）
  const expectedMetaCount = healthMod.analyzeLibraryHealth().noMeta.length
  for (let guard = 0; guard < 30 && rafQueue.length; guard++) await flushRaf()
  assert.equal(view.querySelectorAll('#healthTrackList .track-row').length, expectedMetaCount)

  // 4) 路由切换 markNavTransition 取消进行中的健康列表分片
  stateMod.state.healthTab = 'lrc'
  healthMod.updateHealthTabBody()
  assert.equal(view.querySelectorAll('#healthTrackList .track-row').length, 40)
  navMod.markNavTransition()
  while (rafQueue.length) await flushRaf()
  assert.equal(view.querySelectorAll('#healthTrackList .track-row').length, 40)
})

test('Requirement 6: 歌单添加仅更新侧栏计数，歌单内移除定点删行与更新 hero 计数（均不调 render）', () => {
  const { document, body } = createFakeDom()
  const plList = document.createElement('div')
  plList.id = 'plList'
  const view = document.createElement('div')
  view.id = 'view'
  body.appendChild(plList)
  body.appendChild(view)

  const globals = {
    document,
    window: { innerWidth: 1280, innerHeight: 800, api: {} },
    location: { hash: '#/local' },
    requestAnimationFrame: (cb) => cb(0),
    cancelAnimationFrame: () => {},
  }
  const domMod = loadRendererModule('renderer/js/core/dom.js', {}, globals)
  const stateMod = loadRendererModule('renderer/js/core/state.js', {}, globals)
  const navMod = loadRendererModule('renderer/js/core/nav.js', {}, globals)

  const tracks = makeTracks(5)
  stateMod.setTracks(tracks)
  let playlists = [{ id: 'pl1', name: '收藏', tracks: tracks.slice(0, 3).map((t) => ({ path: t.path, title: t.title, artist: t.artist, duration: t.duration })) }]
  let renderCalls = 0

  const listsMod = loadRendererModule('renderer/js/views/lists.js', {
    '../core/dom.js': domMod,
    '../core/state.js': stateMod,
    '../core/store.js': {
      FAV_DIR: '我喜欢的音乐',
      favSet: () => new Set(),
      getPlaylists: () => playlists,
      getRecent: () => [],
      isFav: () => false,
      saveFavSet: () => {},
      savePlaylists: (v) => { playlists = v },
    },
    '../core/ui.js': { askConfirm: async () => true, askText: async () => '', toast: () => {} },
    '../core/nav.js': navMod,
    '../library/cover.js': { observeCovers: () => {} },
    '../library/search.js': { matchLocalTrack: () => true, filterLocalTracks: (l) => l.slice(), updateHomeSearchBody: () => {} },
    '../player/queue.js': { pruneDeletedPathFromQueue: () => {} },
    './router.js': { render: () => { renderCalls++ } },
  }, globals)

  listsMod.renderSidebar()
  assert.equal(plList.querySelector('.pl-n').textContent, '3')

  // 1) 在 #/local 通过 openAddMenu 添加歌曲到歌单：仅更新侧栏计数，不调用 render()
  const anchor = document.createElement('button')
  listsMod.openAddMenu(tracks[3], anchor)
  const menu = document.getElementById('addMenu')
  assert.ok(menu)
  const plBtn = menu.querySelector('button[data-pl="pl1"]')
  menu.dispatchEvent({ type: 'click', target: plBtn, stopPropagation: () => {} })
  assert.equal(renderCalls, 0, '从 #/local 加入歌单不应触发全量 render()')
  assert.equal(plList.querySelector('.pl-n').textContent, '4')

  // 2) 在 #/playlist/pl1 内移除一首歌：定点删行、重排编号、更新 hero-sub，不调用 render()
  globals.location.hash = '#/playlist/pl1'
  view.innerHTML = listsMod.viewPlaylist('pl1')
  const viewSets = view.innerHTMLSets
  assert.equal(view.querySelectorAll('#deskTrackList .track-row').length, 4)

  const rmPath = playlists[0].tracks[1].path
  playlists[0].tracks = playlists[0].tracks.filter((x) => x.path !== rmPath)
  listsMod.patchSidebarPlaylistCount('pl1', playlists[0].tracks.length)
  const rowEl = view.querySelectorAll('#deskTrackList .track-row')[1]
  listsMod.removePlaylistTrackInView(playlists[0], rmPath, rowEl)

  assert.equal(renderCalls, 0, '歌单内移出单曲不应触发全量 render()')
  assert.equal(view.innerHTMLSets, viewSets, '不应重写 #view.innerHTML')
  assert.equal(plList.querySelector('.pl-n').textContent, '3')
  assert.match(view.querySelector('.hero-sub').textContent, /^共 3 首/)
  const remainingRows = view.querySelectorAll('#deskTrackList .track-row')
  assert.equal(remainingRows.length, 3)
  assert.deepEqual(remainingRows.map((r) => r.querySelector('.idx-num').textContent), ['1', '2', '3'])
})

test('接线守门: queue.js、app.js、router.js 已消除冗余全量重建调用', () => {
  const queueSrc = readRepoFile('renderer/js/player/queue.js')
  const appSrc = readRepoFile('renderer/js/app.js')
  const routerSrc = readRepoFile('renderer/js/views/router.js')

  assert.equal(queueSrc.includes('renderSheetDialog('), false, 'queue.js 不应再调用 renderSheetDialog()')
  assert.match(queueSrc, /patchQueueMode\(\)/)
  assert.match(queueSrc, /patchQueueActive\(\)/)

  assert.equal(appSrc.includes('renderSheetDialog('), false, 'app.js 队列交互不应再调用 renderSheetDialog()')
  assert.match(appSrc, /patchQueueActive\(\)/)
  assert.match(appSrc, /patchQueueRemove\(/)

  assert.match(routerSrc, /updateHealthTabBody\(\)/)
  assert.match(routerSrc, /mountHealthRowsChunked\(\)/)
  assert.match(routerSrc, /removePlaylistTrackInView\(/)
})
