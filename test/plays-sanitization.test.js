'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const DOM_JS = path.join(ROOT, 'renderer/js/core/dom.js')
const SEARCH_JS = path.join(ROOT, 'renderer/js/library/search.js')
const SHEET_JS = path.join(ROOT, 'renderer/js/views/sheet.js')

const netapi = require('../netapi')
const { normVoice } = netapi

const MARKER = '<b data-probe="injected">inert</b>'

function loadDomHelpers() {
  const src = fs.readFileSync(DOM_JS, 'utf8')
    .replace(/\bexport\s+const\s+/g, 'var ')
    .replace(/\bexport\s+function\s+/g, 'function ')
  const ctx = {
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    console,
  }
  vm.createContext(ctx)
  vm.runInContext(src, ctx, { filename: 'dom.js' })
  return ctx
}

function loadVoiceListHtml({ dom, searchState }) {
  const raw = fs.readFileSync(SEARCH_JS, 'utf8')
  const start = raw.indexOf('export function voiceListHtml()')
  const end = raw.indexOf('export function viewHome()')
  assert.ok(start >= 0 && end > start, '未找到 renderer/js/library/search.js 中的 voiceListHtml')
  const slice = raw.slice(start, end).replace(/\bexport\s+function\s+/g, 'function ')
  const ctx = {
    search: searchState,
    esc: dom.esc,
    fmtDur: dom.fmtDur,
    fmtPlays: dom.fmtPlays,
    ico: dom.ico,
    safeCssUrl: dom.safeCssUrl,
    console,
  }
  vm.createContext(ctx)
  vm.runInContext(slice, ctx, { filename: 'search-voicelist.js' })
  return ctx.voiceListHtml
}

function loadSheetRenderer({ dom, state, dlg }) {
  const raw = fs.readFileSync(SHEET_JS, 'utf8')
  const start = raw.indexOf('export function sheetDialogHtml()')
  const end = raw.indexOf('export function closeSheetDialog()')
  assert.ok(start >= 0 && end > start, '未找到 renderer/js/views/sheet.js 中的 sheetDialogHtml/renderSheetDialog')
  const slice = raw.slice(start, end).replace(/\bexport\s+(async\s+)?function\s+/g, '$1function ')
  const ctx = {
    $: (sel) => (sel === '#sheetDlg' ? dlg : null),
    state,
    esc: dom.esc,
    fmt: dom.fmt,
    fmtPlays: dom.fmtPlays,
    cleanTitle: dom.cleanTitle,
    ico: dom.ico,
    MODE_ICONS: dom.MODE_ICONS || {},
    safeCssUrl: dom.safeCssUrl,
    trackByPath: () => null,
    cancelQueueChunks: () => {},
    getQueueChunkToken: () => 0,
    nextQueueChunkToken: () => 1,
    audio: null,
    document: { getElementById: () => null, querySelector: () => null },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    console,
  }
  vm.createContext(ctx)
  vm.runInContext(slice, ctx, { filename: 'sheet-dialog.js' })
  return { sheetDialogHtml: ctx.sheetDialogHtml, renderSheetDialog: ctx.renderSheetDialog }
}

test('normVoice：强制将 plays 转为有限非负数字，非法值回退为 0', () => {
  const mk = (baseInfo) => ({
    baseInfo: { id: 10001, name: 'Test', duration: 180000, mainTrackId: 20002, ...baseInfo },
  })

  // 非数字字符串（含 HTML 注入标记）
  assert.equal(normVoice(mk({ listenerCount: MARKER })).plays, 0)
  assert.equal(normVoice(mk({ adjustedPlayCount: MARKER })).plays, 0)
  assert.equal(normVoice(mk({ listenerCount: 'not-a-number' })).plays, 0)

  // NaN / Infinity / 负数 / 缺失值
  for (const bad of [NaN, Infinity, -Infinity, -1, -500, null, undefined, '']) {
    assert.equal(normVoice(mk({ listenerCount: bad })).plays, 0, `listenerCount=${String(bad)} 应回退为 0`)
  }

  // 零值（含 -0 与 '0'）
  assert.equal(Object.is(normVoice(mk({ listenerCount: 0 })).plays, 0), true)
  assert.equal(Object.is(normVoice(mk({ listenerCount: -0 })).plays, 0), true)
  assert.equal(Object.is(normVoice(mk({ listenerCount: '0' })).plays, 0), true)

  // 合法整数与数字字符串
  assert.equal(normVoice(mk({ listenerCount: 520 })).plays, 520)
  assert.equal(normVoice(mk({ listenerCount: 123456 })).plays, 123456)
  assert.equal(normVoice(mk({ listenerCount: '12500' })).plays, 12500)
  assert.equal(normVoice(mk({ listenerCount: undefined, adjustedPlayCount: '25000' })).plays, 25000)
  assert.equal(normVoice(mk({ listenerCount: null, adjustedPlayCount: 15000 })).plays, 15000)
})

test('fmtPlays：强制数值转换并拒绝非有限值、负数与任意字符串', () => {
  const { fmtPlays } = loadDomHelpers()

  // 非数字字符串（含 HTML 注入标记）
  assert.equal(fmtPlays(MARKER), '0')
  assert.equal(fmtPlays('<img src=x onerror=alert(1)>'), '0')
  assert.equal(fmtPlays('abc'), '0')

  // NaN / Infinity / 负数 / 缺失值
  for (const bad of [NaN, Infinity, -Infinity, -1, -99999, null, undefined, '']) {
    assert.equal(fmtPlays(bad), '0', `fmtPlays(${String(bad)}) 应返回 '0'`)
  }

  // 零与合法数值/数字字符串保持既有格式
  assert.equal(fmtPlays(0), '0')
  assert.equal(fmtPlays(-0), '0')
  assert.equal(fmtPlays('0'), '0')
  assert.equal(fmtPlays(520), '520')
  assert.equal(fmtPlays(520.9), '520')
  assert.equal(fmtPlays('9999'), '9999')
  assert.equal(fmtPlays(10000), '1.0万')
  assert.equal(fmtPlays('12500'), '1.3万')
  assert.equal(fmtPlays('15000'), '1.5万')
  assert.equal(fmtPlays('25000'), '2.5万')
  assert.equal(fmtPlays(123456), '12.3万')
})

test('端到端防注入：searchVoicesSmart -> fmtPlays -> voiceListHtml 与 renderSheetDialog 不得输出未转义标记', async (t) => {
  const weapiPath = require.resolve('../lib/weapi')
  const netapiPath = require.resolve('../netapi')
  const origWeapi = require.cache[weapiPath]
  const origNetapi = require.cache[netapiPath]

  t.after(() => {
    if (origWeapi) require.cache[weapiPath] = origWeapi
    else delete require.cache[weapiPath]
    if (origNetapi) require.cache[netapiPath] = origNetapi
    else delete require.cache[netapiPath]
  })

  require.cache[weapiPath] = {
    id: weapiPath,
    filename: weapiPath,
    loaded: true,
    exports: {
      postWeapi: async () => ({
        data: {
          resources: [
            {
              baseInfo: {
                id: 10001,
                name: 'Test',
                duration: 180000,
                listenerCount: MARKER,
                mainTrackId: 20002,
              },
            },
          ],
        },
      }),
    },
  }
  delete require.cache[netapiPath]
  const mockedNetapi = require('../netapi')

  const voices = await mockedNetapi.searchVoicesSmart({ name: 'Test', artist: '', duration: 180 })
  assert.equal(voices.length, 1)
  assert.equal(voices[0].plays, 0)

  const dom = loadDomHelpers()
  assert.equal(dom.fmtPlays(MARKER), '0')

  const voiceListHtml = loadVoiceListHtml({
    dom,
    searchState: { voices, downloading: {}, playingVoiceId: null },
  })
  const searchHtml = voiceListHtml()
  assert.equal(searchHtml.includes(MARKER), false, 'voiceListHtml 不得包含原始注入标记')
  assert.ok(searchHtml.includes('>0</span>播放'))

  const fakeDlg = {
    open: false,
    innerHTML: '',
    classList: { toggle: () => {} },
    showModal() { this.open = true },
  }
  const { renderSheetDialog } = loadSheetRenderer({
    dom,
    state: {
      sheetKind: 'source',
      srcSwitch: {
        track: { title: 'Test', artist: 'Artist', duration: 180 },
        loading: false,
        err: '',
        cands: [{ v: voices[0], gap: 0, bad: false }],
      },
    },
    dlg: fakeDlg,
  })
  renderSheetDialog()
  assert.equal(fakeDlg.innerHTML.includes(MARKER), false, 'renderSheetDialog 不得包含原始注入标记')
  assert.ok(fakeDlg.innerHTML.includes('· 0播放'))
})

test('纵深防御：即使 fmtPlays 返回特殊字符，voiceListHtml 与 sheetDialogHtml 也会经 esc() 转义', () => {
  const dom = loadDomHelpers()
  const maliciousDom = { ...dom, fmtPlays: () => MARKER }
  const voice = {
    voiceId: 10001,
    mainTrackId: 20002,
    title: 'Test',
    radio: 'Radio',
    dj: 'DJ',
    duration: 180,
    plays: MARKER,
    cover: '',
  }

  const voiceListHtml = loadVoiceListHtml({
    dom: maliciousDom,
    searchState: { voices: [voice], downloading: {}, playingVoiceId: null },
  })
  const searchHtml = voiceListHtml()
  assert.equal(searchHtml.includes(MARKER), false, 'voiceListHtml 必须对 fmtPlays 结果执行 esc()')
  assert.ok(searchHtml.includes(dom.esc(MARKER)))

  const fakeDlg = {
    open: false,
    innerHTML: '',
    classList: { toggle: () => {} },
    showModal() { this.open = true },
  }
  const { sheetDialogHtml } = loadSheetRenderer({
    dom: maliciousDom,
    state: {
      sheetKind: 'source',
      srcSwitch: {
        track: { title: 'Test', artist: 'Artist', duration: 180 },
        loading: false,
        err: '',
        cands: [{ v: voice, gap: 0, bad: false }],
      },
    },
    dlg: fakeDlg,
  })
  const dialogHtml = sheetDialogHtml()
  assert.equal(dialogHtml.includes(MARKER), false, 'sheetDialogHtml 必须对 fmtPlays 结果执行 esc()')
  assert.ok(dialogHtml.includes(dom.esc(MARKER)))
})
