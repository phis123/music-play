'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const MATCH_JS = path.join(ROOT, 'android/app/assets/js/library/match.js')
const SHEET_JS = path.join(ROOT, 'renderer/js/views/sheet.js')

const fmtStub = (s) => {
  s = Math.max(0, Math.floor(s || 0))
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}

function loadMatchSandbox() {
  const ctx = { window: {}, fmt: fmtStub, console }
  vm.createContext(ctx)
  vm.runInContext(fs.readFileSync(MATCH_JS, 'utf8'), ctx, { filename: 'match.js' })
  return ctx
}

function loadPcSheetScoring() {
  const raw = fs.readFileSync(SHEET_JS, 'utf8')
  const start = raw.indexOf('export function normKeyRaw')
  const end = raw.indexOf('export function sheetDialogHtml')
  assert.ok(start >= 0 && end > start, '未找到 renderer/js/views/sheet.js 评分函数片段')
  const slice = raw.slice(start, end).replace(/\bexport\s+function\s+/g, 'function ')
  const ctx = {
    fmt: fmtStub,
    firstArtistClean: (a) => String(a || '').split(/[\/、,&]|feat\.?\s*/i).map((x) => x.trim()).filter(Boolean)[0] || '',
    console,
  }
  vm.createContext(ctx)
  vm.runInContext(slice, ctx, { filename: 'sheet-scoring.js' })
  return ctx
}

const EUPHORIA_SONG_AUTH = {
  name: 'Euphoria (feat. Tsugumi Nagahara)',
  artist: 'PIKASONIC / Tsugumi Nagahara / Tatsunoshin',
  duration: 208,
}

const EUPHORIA_CANDS = [
  { mainTrackId: 101, title: 'Euphoria (feat. Inori)', radio: 'pick up', duration: 195 },
  { mainTrackId: 102, title: '【纯伴】Euphoria', radio: 'BTS防弹少年团的音乐电台', duration: 206 },
  { mainTrackId: 103, title: 'Euphoria(Edit.)', radio: 'Kpopの纪录', duration: 208 },
  { mainTrackId: 104, title: 'Euphoria (feat. Tsugumi Nagahara)', radio: '摸你狗头', duration: 208 },
]

test('durGap：整数四舍五入后计算差值，消除 208 - 195.2 少 1 秒问题', () => {
  const { durGap } = loadMatchSandbox()
  assert.equal(durGap(195.2, 208), 13)
  assert.equal(durGap(208, 195.2), -13)
  assert.equal(durGap(208, 208), 0)
  assert.equal(durGap(0, 208), null)
})

test('Android match.js：Euphoria 权威时长 208s 下原版播客「摸你狗头」必排第一且变体标 bad', () => {
  const { scoreVoice, pickVoice } = loadMatchSandbox()
  const picked = pickVoice(EUPHORIA_SONG_AUTH, EUPHORIA_CANDS)
  assert.ok(picked.best, '应选出非 bad 最优声源')
  assert.equal(picked.best.v.mainTrackId, 104)
  assert.equal(picked.best.bad, false)
  assert.equal(picked.best.gap, 0)

  const byId = new Map(picked.scored.map((x) => [x.v.mainTrackId, x]))
  assert.equal(byId.get(102).bad, true)
  assert.equal(byId.get(102).badKind, 'variant')
  assert.equal(byId.get(103).bad, true)
  assert.equal(byId.get(103).badKind, 'variant')
  assert.equal(byId.get(101).gap, -13)
  assert.ok(byId.get(104).score > byId.get(101).score + 50)

  // 无权威时长退化为错误文件时长 195.2s 时：原版「摸你狗头」仍应高于错误 feat 与变体
  const fallbackSong = { ...EUPHORIA_SONG_AUTH, duration: 195.2 }
  const fallbackSorted = EUPHORIA_CANDS
    .map((v) => ({ v, ...scoreVoice(fallbackSong, v) }))
    .sort((a, b) => (!a.bad && b.bad ? -1 : a.bad && !b.bad ? 1 : b.score - a.score))
  assert.equal(fallbackSorted[0].v.mainTrackId, 104)
  assert.equal(fallbackSorted[0].gap, 13)
  assert.ok(fallbackSorted[1].v.mainTrackId === 101)
  assert.equal(fallbackSorted[2].bad, true)
  assert.equal(fallbackSorted[3].bad, true)
})

test('PC renderer/js/views/sheet.js：scoreVoiceCand 与变体过滤与 Android 端一致', () => {
  const { scoreVoiceCand, isVariantTitle } = loadPcSheetScoring()
  assert.equal(isVariantTitle('【纯伴】Euphoria', 'Euphoria (feat. Tsugumi Nagahara)'), true)
  assert.equal(isVariantTitle('Euphoria(Edit.)', 'Euphoria (feat. Tsugumi Nagahara)'), true)
  assert.equal(isVariantTitle('Euphoria (feat. Tsugumi Nagahara)', 'Euphoria (feat. Tsugumi Nagahara)'), false)

  const sorted = EUPHORIA_CANDS
    .map((v) => scoreVoiceCand(EUPHORIA_SONG_AUTH, v))
    .sort((a, b) => (!a.bad && b.bad ? -1 : a.bad && !b.bad ? 1 : b.score - a.score))
  assert.equal(sorted[0].v.mainTrackId, 104)
  assert.equal(sorted[0].gap, 0)
  assert.equal(sorted[0].bad, false)
  assert.equal(sorted.find((x) => x.v.mainTrackId === 101).gap, -13)
  assert.equal(sorted.find((x) => x.v.mainTrackId === 102).bad, true)
  assert.equal(sorted.find((x) => x.v.mainTrackId === 103).bad, true)
})

function loadNetapiScoring() {
  const raw = fs.readFileSync(path.join(ROOT, 'netapi.js'), 'utf8')
  const start = raw.indexOf('function firstArtist(a)')
  const end = raw.indexOf('/* ---------------- 歌单曲目 ---------------- */')
  assert.ok(start >= 0 && end > start, '未找到 netapi.js 声音打分与排序片段')
  const slice = raw.slice(start, end)
  const ctx = { searchVoices: async () => [], console }
  vm.createContext(ctx)
  vm.runInContext(slice, ctx, { filename: 'netapi-voice-scoring.js' })
  return ctx
}

const SANXIANG_SONG = {
  name: '残響散歌',
  artist: 'Aimer',
  duration: 185,
}

const SANXIANG_CANDS = [
  { mainTrackId: 201, title: 'Aimer - 残響散歌 - From THE FIRST TAKE', radio: '私人', duration: 185, plays: 50000 },
  { mainTrackId: 202, title: '01. 残響散歌Aimer「鬼滅の刃 遊郭編」OP', radio: 'nayuta Acoustic Live vol.12 生演奏ライブ', duration: 184, plays: 20000 },
  { mainTrackId: 203, title: '2022-05-29 残響散歌-Aimer', radio: '【角卷绵芽】わためぇ Night Fever 翻唱剪辑', duration: 184, plays: 30000 },
  { mainTrackId: 204, title: '残響散歌（Aimer）-Piano', radio: '偏个人向', duration: 185, plays: 15000 },
  { mainTrackId: 205, title: '残響散歌 - Aimer', radio: '摸你狗头', duration: 185, plays: 100 },
]

test('三端联动：《残響散歌》中 First Take / 生演奏电台 / 翻唱电台 / Piano 全标 bad，摸你狗头排第一', () => {
  // 1) Android match.js
  const { scoreVoice, pickVoice } = loadMatchSandbox()
  const aPicked = pickVoice(SANXIANG_SONG, SANXIANG_CANDS)
  assert.ok(aPicked.best)
  assert.equal(aPicked.best.v.mainTrackId, 205)
  const aById = new Map(aPicked.scored.map((x) => [x.v.mainTrackId, x]))
  for (const id of [201, 202, 203, 204]) {
    assert.equal(aById.get(id).bad, true, `Android match.js 应拦截变体 ${id}`)
    assert.equal(aById.get(id).badKind, 'variant')
  }
  assert.equal(scoreVoice(SANXIANG_SONG, SANXIANG_CANDS[4]).bad, false)

  // 2) PC renderer/js/views/sheet.js
  const { scoreVoiceCand } = loadPcSheetScoring()
  const pSorted = SANXIANG_CANDS
    .map((v) => scoreVoiceCand(SANXIANG_SONG, v))
    .sort((a, b) => (!a.bad && b.bad ? -1 : a.bad && !b.bad ? 1 : b.score - a.score))
  assert.equal(pSorted[0].v.mainTrackId, 205)
  assert.equal(pSorted[0].bad, false)
  for (const id of [201, 202, 203, 204]) {
    assert.equal(pSorted.find((x) => x.v.mainTrackId === id).bad, true, `PC sheet.js 应拦截变体 ${id}`)
  }

  // 3) PC netapi.js
  const { rankVoices, scoreCandidate, unwrapQuotes, looseName, firstArtist } = loadNetapiScoring()
  const ranked = rankVoices(SANXIANG_CANDS, unwrapQuotes('残響散歌'), looseName('残響散歌'), firstArtist('Aimer'), 185, 'Aimer')
  assert.equal(ranked[0].mainTrackId, 205)
  for (const cand of SANXIANG_CANDS.slice(0, 4)) {
    const sc = scoreCandidate(cand, '残響散歌', '残響散歌', 'Aimer', 185, 'Aimer')
    assert.equal(sc.bad, true, `netapi.js 应拦截变体 ${cand.mainTrackId}`)
  }
})

test('权威时长传递、TTL 缓存、强制刷新与 20 条拉满契约到位', () => {
  const audioStore = fs.readFileSync(path.join(ROOT, 'android/app/java/com/phis/musicplay/AudioStore.java'), 'utf8')
  const scanJs = fs.readFileSync(path.join(ROOT, 'android/app/assets/js/library/scan.js'), 'utf8')
  const sourceJs = fs.readFileSync(path.join(ROOT, 'android/app/assets/js/player/source.js'), 'utf8')
  const sheetsJs = fs.readFileSync(path.join(ROOT, 'android/app/assets/js/views/sheets.js'), 'utf8')
  const importJs = fs.readFileSync(path.join(ROOT, 'android/app/assets/js/views/import.js'), 'utf8')
  const voicesJs = fs.readFileSync(path.join(ROOT, 'android/app/assets/js/library/voices.js'), 'utf8')
  const css = fs.readFileSync(path.join(ROOT, 'android/app/assets/css/mobile.css'), 'utf8')

  assert.match(audioStore, /o\.put\("metaDuration",\s*md\)/)
  assert.match(scanJs, /t\.metaDuration\s*=/)
  assert.match(scanJs, /t\.songId\s*=/)
  assert.match(sourceJs, /async function resolveAuthoritativeDuration/)
  assert.match(sourceJs, /sw\.refDur/)
  assert.match(sourceJs, /voiceSearchCached\([^)]*20,\s*true\)/)
  assert.match(sheetsJs, /原曲 \$\{fmt\(refDur\)\} · 当前文件/)
  assert.match(importJs, /VOICE_CACHE_TTL_MS\s*=/)
  assert.match(importJs, /Date\.now\(\)\s*-\s*o\.t\)\s*<\s*VOICE_CACHE_TTL_MS/)
  assert.match(importJs, /async function voiceSearchCached\(kw,\s*n,\s*forceFresh\)/)
  assert.match(importJs, /voiceSearchSmart\(it\.song,\s*20,\s*!!rematchPending\)/)
  assert.match(voicesJs, /firstArtistClean/)
  assert.match(voicesJs, /scoreVoice/)
  assert.match(css, /\.src-title\s*\{[^}]*-webkit-line-clamp:\s*2/)
})
