'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const MusicPlayRandom = require('../lib/random')

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

function makeTracks(n) {
  return Array.from({ length: n }, (_, i) => ({
    path: `/music/track-${String(i).padStart(4, '0')}.mp3`,
    title: `Track ${i}`,
    artist: `Artist ${i % 10}`,
    duration: 180 + (i % 60),
    loudnessMeasured: false,
  }))
}

function createFakeDom() {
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
      this.style = { setProperty: () => {} }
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
    get lastElementChild() {
      return this.children.length ? this.children[this.children.length - 1] : null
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
    get innerHTML() { return this._rawHtml || '' }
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
    scrollIntoView() {}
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
  const ctx = {
    console, Math, Date, Set, Map, Array, Object, String, Number, Promise,
    setTimeout, clearTimeout, performance, MusicPlayRandom,
    ...globals,
  }
  vm.createContext(ctx)
  const fn = vm.runInContext(wrapped, ctx, { filename: relPath })
  return fn(deps)
}

function createDesktopHarness(trackCount = 20) {
  const { document, body } = createFakeDom()
  const dlg = document.createElement('dialog')
  dlg.id = 'sheetDlg'
  body.appendChild(dlg)
  for (const id of ['pbTitle', 'pbArtist', 'lpTitle', 'lpArtist', 'pbDur', 'pbCur', 'pbCover', 'lpCover', 'lpSrc', 'pbPlay', 'pbSeek', 'pbQueueCount', 'lpHeadSub']) {
    const el = document.createElement('div')
    el.id = id
    body.appendChild(el)
  }

  const audio = {
    paused: false,
    currentTime: 0,
    duration: 180,
    volume: 1,
    muted: false,
    src: '',
    playCalls: 0,
    play() { this.playCalls++; this.paused = false; return Promise.resolve() },
    pause() { this.paused = true },
    addEventListener() {},
    removeEventListener() {},
  }

  const rafQueue = []
  const flushRaf = async () => {
    const cbs = rafQueue.splice(0, rafQueue.length)
    cbs.forEach((cb) => cb(performance.now()))
    await new Promise((r) => setImmediate(r))
  }

  const storage = new Map()
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  }

  const analyzedPaths = []
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    MusicPlayRandom,
    MusicPlayLufs: { measureLufsFromChannelsAsync: async () => null },
    OfflineAudioContext: class { constructor() {} decodeAudioData() { return Promise.resolve(null) } },
    api: {
      lyrics: async () => ({ source: 'none', lines: [] }),
      autoLyric: async () => ({ ok: false }),
      readAudioBytes: async (p) => { analyzedPaths.push(p); return null },
    },
  }

  const globals = {
    document,
    window: windowObj,
    localStorage,
    location: { hash: '#/local' },
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length },
    cancelAnimationFrame: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }

  const domMod = loadRendererModule('renderer/js/core/dom.js', {}, globals)
  domMod.audio = audio
  const stateMod = loadRendererModule('renderer/js/core/state.js', {}, globals)
  const navMod = loadRendererModule('renderer/js/core/nav.js', {}, globals)

  const playCounts = new Map()
  const storeStub = {
    getOffset: () => 0,
    getRecent: () => [],
    incPlayCount: (p) => playCounts.set(p, (playCounts.get(p) || 0) + 1),
    getPlayCount: (p) => playCounts.get(p) || 0,
    getUserTrackGain: () => 0,
    isFav: () => false,
    pushRecent: () => {},
    setOffset: () => {},
  }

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

  const audioMod = loadRendererModule('renderer/js/player/audio.js', {
    '../core/dom.js': domMod,
    '../core/state.js': stateMod,
    '../core/store.js': storeStub,
    '../core/task.js': { finishTask: () => {}, startTask: () => {}, stepTask: () => {} },
    '../core/ui.js': { toast: () => {} },
  }, globals)

  const pickNextShuffleIndex = () => {
    const idx = MusicPlayRandom.pickNextShuffleIndex({
      queuePaths: stateMod.state.queuePaths,
      qPos: stateMod.state.qPos,
      strategy: stateMod.state.randomStrategy || 'no-repeat',
      playedSet: stateMod.state.shufflePlayed,
      playCountOf: storeStub.getPlayCount,
      peekedPath: stateMod.state.nextShufflePath,
    })
    stateMod.state.nextShufflePath = ''
    return idx
  }

  const queueMod = loadRendererModule('renderer/js/player/queue.js', {
    '../core/dom.js': domMod,
    '../core/state.js': stateMod,
    '../core/store.js': storeStub,
    '../core/ui.js': { toast: () => {} },
    '../core/theme.js': { extractAmbientColor: () => {} },
    '../library/cover.js': { loadCover: () => {}, setCover: () => {} },
    '../library/search.js': { stopPreview: () => {} },
    './audio.js': audioMod,
    './lyrics.js': {
      measureLeadSilence: async () => null,
      renderLpMiniPanel: () => {},
      renderLyrics: () => {},
      syncLyrics: () => {},
      updateOffsetChip: () => {},
    },
    '../views/sheet.js': sheetMod,
    '../app.js': { pickNextShuffleIndex },
  }, globals)

  const tracks = makeTracks(trackCount)
  stateMod.setTracks(tracks)
  stateMod.state.queuePaths = tracks.map((t) => t.path)
  stateMod.state.cur = 0
  stateMod.state.qPos = 0

  return {
    document, dlg, audio, state: stateMod.state, tracks,
    queueMod, sheetMod, audioMod, analyzedPaths, playCounts,
    rafQueue, flushRaf,
  }
}

function createAndroidHarness(trackCount = 20) {
  const storage = new Map()
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    length: 0,
    key: () => null,
  }

  const playedByNative = []
  const analyzedByNative = []
  const timers = []

  const A = {
    playEx: (p) => playedByNative.push(p),
    pause: () => {},
    setPlaybackGainDb: () => {},
    loudnessInfo: () => '{}',
    analyzeLoudnessAsync: (p) => analyzedByNative.push(p),
    favList: () => '[]',
    favSet: () => {},
    playlists: () => '[]',
    savePlaylists: () => {},
  }

  const sandbox = {
    console, Math, Date, Set, Map, Array, Object, String, Number, JSON,
    localStorage,
    A,
    document: { getElementById: () => null, querySelector: () => null },
    setTimeout: (fn) => { timers.push(fn); return timers.length },
    clearTimeout: () => {},
    toast: () => {},
    showMini: () => {},
    loadLyrics: () => {},
    paintPlayIcon: () => {},
    savePlayerSession: () => {},
    updatePlayingRowInPlace: () => {},
    openSheet: () => {},
    closeSheet: () => {},
    sheetDlg: () => null,
    sheetHtml: () => '',
    render: () => {},
    diagLog: () => {},
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox

  vm.createContext(sandbox)
  for (const rel of [
    'android/app/assets/js/random.js',
    'android/app/assets/js/core/state.js',
    'android/app/assets/js/core/store.js',
    'android/app/assets/js/player/queue.js',
    'android/app/assets/js/events/player.js',
    'android/app/assets/js/events/settings.js',
  ]) {
    vm.runInContext(readRepoFile(rel), sandbox, { filename: rel })
  }

  const tracks = makeTracks(trackCount)
  const byPath = new Map(tracks.map((t) => [t.path, t]))
  const S = sandbox.MP.state
  sandbox.trackByPath = (p) => byPath.get(p)
  S.tracks = tracks
  S.queuePaths = tracks.map((t) => t.path)
  S.cur = 0

  return {
    sandbox,
    S,
    tracks,
    playedByNative,
    analyzedByNative,
    flushTimers: () => {
      const fns = timers.splice(0, timers.length)
      fns.forEach((fn) => fn())
    },
  }
}

test('Desktop: Play-Next 在三种随机策略下均优先播放，支持多首插队与 shufflePlayed 记录', () => {
  for (const strategy of MusicPlayRandom.SHUFFLE_STRATEGIES) {
    const h = createDesktopHarness(20)
    h.state.mode = 'shuffle'
    h.state.randomStrategy = strategy
    h.state.shufflePlayed = new Set()

    // 插入两首（含重复去重）
    h.queueMod.playNextInsert(h.tracks[15])
    h.queueMod.playNextInsert(h.tracks[8])
    h.queueMod.playNextInsert(h.tracks[15])
    assert.deepEqual([...h.state.upNext], [h.tracks[15].path, h.tracks[8].path])

    // 第一次前进（手动 Next）应命中 track-0015
    h.queueMod.stepQueue(1, false)
    assert.equal(h.state.queuePaths[h.state.qPos], h.tracks[15].path, `${strategy}: 应播放首个 Play-Next`)
    if (strategy !== 'true-random') {
      assert.ok(h.state.shufflePlayed.has(h.tracks[15].path), `${strategy}: Play-Next 应写入 shufflePlayed`)
    }

    // 第二次前进（autoEnded=true）应命中 track-0008
    h.queueMod.stepQueue(1, true)
    assert.equal(h.state.queuePaths[h.state.qPos], h.tracks[8].path, `${strategy}: 应按顺序播放第二个 Play-Next`)
    assert.equal(h.state.upNext.length, 0)

    // 返回上一首仍保留 shuffle back-history
    h.queueMod.stepQueue(-1, false)
    assert.equal(h.state.queuePaths[h.state.qPos], h.tracks[15].path, `${strategy}: 上一首应沿 hist 回退`)

    // 回到 track-0008 后，upNext 已空，继续前进恢复随机且不立刻重复已播曲目
    h.state.qPos = h.state.queuePaths.indexOf(h.tracks[8].path)
    h.queueMod.stepQueue(1, false)
    const afterPath = h.state.queuePaths[h.state.qPos]
    assert.notEqual(afterPath, h.tracks[8].path)
    if (strategy !== 'true-random') {
      assert.notEqual(afterPath, h.tracks[15].path, `${strategy}: 同轮内不应立刻重播刚播过的 Play-Next`)
    }
  }
})

test('Desktop: 单曲循环 autoEnded 保持重播当前曲目，手动下一首消费 upNext', () => {
  const h = createDesktopHarness(10)
  h.state.mode = 'one'
  h.queueMod.playNextInsert(h.tracks[5])
  assert.deepEqual([...h.state.upNext], [h.tracks[5].path])

  // 自然播完：单曲循环重播当前，不消费 upNext
  h.queueMod.stepQueue(1, true)
  assert.equal(h.state.queuePaths[h.state.qPos], h.tracks[0].path)
  assert.deepEqual([...h.state.upNext], [h.tracks[5].path])

  // 手动下一首：消费 upNext
  h.queueMod.stepQueue(1, false)
  assert.equal(h.state.queuePaths[h.state.qPos], h.tracks[5].path)
  assert.equal(h.state.upNext.length, 0)
})

test('Desktop: 响度预取在 Play-Next 与随机模式下精准对齐实际下一首', () => {
  const h = createDesktopHarness(20)
  h.state.mode = 'shuffle'
  h.state.normEnabled = true
  h.state.randomStrategy = 'no-repeat'

  // 1) upNext 非空：预取直接分析 upNext 队首
  h.queueMod.playNextInsert(h.tracks[15])
  assert.equal(h.analyzedPaths[h.analyzedPaths.length - 1], h.tracks[15].path)

  // 消费 Play-Next 后 upNext 清空
  h.queueMod.stepQueue(1, false)
  assert.equal(h.state.queuePaths[h.state.qPos], h.tracks[15].path)
  h.analyzedPaths.length = 0

  // 2) upNext 为空且处于随机模式：预取窥视下一首随机曲目（不改 shufflePlayed），随后 stepQueue(1) 命中同一首
  const playedSnapshot = new Set(h.state.shufflePlayed)
  h.audioMod.prefetchNextTrackLoudness()
  const prefetched = h.analyzedPaths[0]
  assert.ok(prefetched && prefetched !== h.tracks[15].path)
  assert.equal(h.state.nextShufflePath, prefetched)
  assert.deepEqual([...h.state.shufflePlayed], [...playedSnapshot], '预取窥视不得提前修改 shufflePlayed')

  h.queueMod.stepQueue(1, false)
  assert.equal(h.state.queuePaths[h.state.qPos], prefetched, '实际切歌应命中预取的随机曲目')
  assert.equal(h.state.nextShufflePath, '')
})

test('Desktop: 队列变更（移除/替换/模式切换）正确失效 upNext 与 nextShufflePath', () => {
  const h = createDesktopHarness(10)
  h.state.mode = 'shuffle'
  h.queueMod.playNextInsert(h.tracks[6])
  h.state.nextShufflePath = h.tracks[4].path

  // removeUpNextPath 模拟移除操作后，upNext 不再包含已移除曲目
  h.queueMod.removeUpNextPath(h.tracks[6].path)
  assert.equal(h.state.upNext.length, 0)

  // 切换播放模式清空 nextShufflePath
  h.queueMod.setPlayMode('loop')
  assert.equal(h.state.nextShufflePath, '')

  // 替换队列（captureVisibleQueue）清空 upNext 与 nextShufflePath
  h.state.mode = 'shuffle'
  h.queueMod.playNextInsert(h.tracks[7])
  h.state.nextShufflePath = h.tracks[3].path
  h.state.shownTracks = h.tracks.slice(0, 5)
  h.queueMod.captureVisibleQueue(h.tracks[1].path)
  assert.deepEqual([...h.state.upNext], [])
  assert.equal(h.state.nextShufflePath, '')
})

test('Desktop: 队列抽屉打开时触发 Play-Next 原地增量修补（不重建 innerHTML，兼容 2000+ 大队列）', async () => {
  const h = createDesktopHarness(2050)
  h.state.mode = 'shuffle'
  h.state.sheetKind = 'queue'
  h.sheetMod.renderSheetDialog()
  const initialSets = h.dlg.innerHTMLSets
  assert.equal(initialSets, 1)
  assert.equal(h.dlg.querySelectorAll('.q-item').length, 40)
  assert.equal(h.dlg.querySelector('.sheet-title .tnum').textContent, '(2050)')

  // 1) 将尚未挂载的远处曲目（index 1800）设为下一首播放 -> 插入到 index 1
  h.queueMod.playNextInsert(h.tracks[1800])
  assert.equal(h.dlg.innerHTMLSets, initialSets, '不应重写 #sheetDlg.innerHTML')
  assert.equal(h.dlg.open, true, '不应关闭队列抽屉')
  assert.equal(h.dlg.querySelector('.sheet-title .tnum').textContent, '(2050)')
  const row1 = h.dlg.querySelector('.q-item[data-q-jump="1"]')
  assert.ok(row1)
  assert.equal(row1.querySelector('.q-item-title .tnum').textContent, '2.')
  assert.ok(row1.querySelector('.q-item-title').textContent.includes('Track 1800'))

  // 2) 将已挂载的曲目（当前 index 10 -> 对应 track 9）移到 index 1
  h.queueMod.playNextInsert(h.tracks[9])
  assert.equal(h.dlg.innerHTMLSets, initialSets, '移动已挂载行不应重写 innerHTML')
  const newRow1 = h.dlg.querySelector('.q-item[data-q-jump="1"]')
  const newRow2 = h.dlg.querySelector('.q-item[data-q-jump="2"]')
  assert.equal(newRow1.querySelector('.q-item-title .tnum').textContent, '2.')
  assert.ok(newRow1.querySelector('.q-item-title').textContent.includes('Track 9'))
  assert.equal(newRow2.querySelector('.q-item-title .tnum').textContent, '3.')
  assert.ok(newRow2.querySelector('.q-item-title').textContent.includes('Track 1800'))

  // 3) 插入原本不在 queuePaths 中的新曲目 -> 总数 +1
  const extra = { path: '/music/extra-track.mp3', title: 'Extra Track', artist: 'Bonus', duration: 200 }
  h.state.tracks.push(extra)
  h.queueMod.playNextInsert(extra)
  assert.equal(h.dlg.innerHTMLSets, initialSets)
  assert.equal(h.dlg.querySelector('.sheet-title .tnum').textContent, '(2051)')
  const extraRow = h.dlg.querySelector('.q-item[data-q-jump="1"]')
  assert.equal(extraRow.querySelector('.q-item-title .tnum').textContent, '2.')
  assert.ok(extraRow.querySelector('.q-item-title').textContent.includes('Extra Track'))
})

test('Android: Play-Next 在三种随机策略、响度预取对齐与队列变更清理下均正确工作', () => {
  for (const strategy of MusicPlayRandom.SHUFFLE_STRATEGIES) {
    const h = createAndroidHarness(20)
    h.S.mode = 'shuffle'
    h.S.shuffle = true
    h.S.randomStrategy = strategy
    h.S.shufflePlayed = new Set()
    h.S.normEnabled = true

    // 1) 插入 track-0015 与 track-0008
    h.sandbox.playNextInsert(h.tracks[15])
    h.sandbox.playNextInsert(h.tracks[8])
    assert.deepEqual([...h.S.upNext], [h.tracks[8].path, h.tracks[15].path])

    // 响度预取应命中队首 track-0008
    h.flushTimers()
    assert.equal(h.analyzedByNative[h.analyzedByNative.length - 1], h.tracks[8].path)

    // 2) queueNext(1) 依次播放 track-0008 -> track-0015
    h.sandbox.queueNext(1, false)
    assert.equal(h.S.queuePaths[h.S.cur], h.tracks[8].path, `${strategy}: Android 应播放首个 Play-Next`)
    if (strategy !== 'true-random') {
      assert.ok(h.S.shufflePlayed.has(h.tracks[8].path))
    }

    h.sandbox.queueNext(1, true)
    assert.equal(h.S.queuePaths[h.S.cur], h.tracks[15].path, `${strategy}: Android 应播放第二个 Play-Next`)
    assert.equal(h.S.upNext.length, 0)

    // 3) upNext 为空后，prefetchNextTrackLoudnessMobile 窥视下一首随机曲目，queueNext(1) 命中同一首
    h.analyzedByNative.length = 0
    const playedBefore = new Set(h.S.shufflePlayed)
    h.sandbox.prefetchNextTrackLoudnessMobile()
    h.flushTimers()
    const prefetched = h.analyzedByNative[0]
    assert.ok(prefetched && prefetched !== h.tracks[15].path)
    assert.equal(h.S.nextShufflePath, prefetched)
    assert.deepEqual([...h.S.shufflePlayed], [...playedBefore])

    h.sandbox.queueNext(1, false)
    assert.equal(h.S.queuePaths[h.S.cur], prefetched, `${strategy}: Android 切歌应命中预取曲目`)
    assert.notEqual(h.S.nextShufflePath, prefetched, `${strategy}: 切歌后应为新曲目预选新的下一首`)
    const nextPeek = h.S.nextShufflePath
    h.sandbox.queueNext(1, false)
    assert.equal(h.S.queuePaths[h.S.cur], nextPeek, `${strategy}: 连续切歌应持续命中预取曲目`)
  }

  // 4) Android 队列变更清理：playAt、setPlayMode、data-q-rm、data-q-clear、data-set-rand
  const h = createAndroidHarness(10)
  h.S.mode = 'shuffle'
  h.S.shuffle = true
  h.sandbox.playNextInsert(h.tracks[5])
  h.S.nextShufflePath = h.tracks[3].path

  // data-q-rm 移除 Play-Next 曲目
  const rmIdx = h.S.queuePaths.indexOf(h.tracks[5].path)
  h.sandbox.handleSheetQueueSourceClick({
    stopPropagation: () => {},
    target: { closest: (sel) => (sel === '[data-q-rm]' ? { dataset: { qRm: String(rmIdx) } } : null) },
  })
  assert.equal(h.S.upNext.length, 0, '移除队列项应同步清除 upNext 中对应路径')

  // data-set-rand 切换随机策略清空 nextShufflePath
  h.S.nextShufflePath = h.tracks[4].path
  h.sandbox.handleSettingsClick({
    stopPropagation: () => {},
    target: { closest: (sel) => (sel === '[data-set-rand]' ? { dataset: { setRand: 'rare-first' } } : null) },
  })
  assert.equal(h.S.nextShufflePath, '')

  // playAt 替换队列清空 upNext 并失效旧队列的 nextShufflePath
  h.sandbox.playNextInsert(h.tracks[6])
  h.S.nextShufflePath = h.tracks[8].path
  h.sandbox.playAt(h.tracks.slice(0, 4), 0)
  assert.deepEqual([...h.S.upNext], [])
  assert.notEqual(h.S.nextShufflePath, h.tracks[8].path, '替换队列后不得保留旧队列的 nextShufflePath')
  if (h.S.nextShufflePath) {
    assert.ok(h.S.queuePaths.includes(h.S.nextShufflePath), '新预选曲目必须属于新队列')
  }

  // data-q-clear 清空队列
  h.sandbox.playNextInsert(h.tracks[2])
  h.S.nextShufflePath = h.tracks[3].path
  h.sandbox.handleSheetQueueSourceClick({
    stopPropagation: () => {},
    target: { closest: (sel) => (sel === '[data-q-clear]' ? {} : null) },
  })
  assert.deepEqual([...h.S.upNext], [])
  assert.equal(h.S.nextShufflePath, '')
})
