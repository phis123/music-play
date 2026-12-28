'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const JAVA_DIR = path.join(ROOT, 'android/app/java/com/phis/musicplay')

function readRepo(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

function loadEsmModule(relPath, deps, globals = {}) {
  let code = readRepo(relPath)
  code = code.replace(
    /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g,
    (_, specs, src) => {
      const mapped = specs
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.replace(/\s+as\s+/g, ': '))
        .join(', ')
      return `const { ${mapped} } = __require(${JSON.stringify(src)})`
    },
  )
  code = code.replace(/export\s+async\s+function\s+(\w+)/g, 'async function $1')
  code = code.replace(/export\s+function\s+(\w+)/g, 'function $1')
  code = code.replace(/export\s+(const|let|var)\s+/g, '$1 ')
  const exported = []
  const orig = readRepo(relPath)
  for (const m of orig.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)) exported.push(m[1])
  for (const m of orig.matchAll(/export\s+(?:const|let|var)\s+(\w+)/g)) exported.push(m[1])
  code += `\nmodule.exports = { ${[...new Set(exported)].join(', ')} }\n`

  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    __require: (id) => {
      if (!(id in deps)) throw new Error(`Missing mock dep "${id}" for ${relPath}`)
      return deps[id]
    },
    console,
    setTimeout,
    clearTimeout,
    performance: globalThis.performance,
    Math,
    Date,
    Intl,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    Promise,
    ...globals,
  }
  vm.runInNewContext(code, sandbox, { filename: relPath })
  return mod.exports
}

/* ------------------------------------------------------------------ */
/* 1. Security #1: Mp3LoudnessEstimator JS callback escaping contract */
/* ------------------------------------------------------------------ */
test('Security #1 契约：Mp3LoudnessEstimator JS 回调统一使用 BridgeNet.safeJsQuote', () => {
  const src = readRepo('android/app/java/com/phis/musicplay/Mp3LoudnessEstimator.java')
  const bridgeNet = readRepo('android/app/java/com/phis/musicplay/BridgeNet.java')
  assert.match(bridgeNet, /\bstatic\s+String\s+safeJsQuote\s*\(\s*String\s+s\s*\)/)
  assert.equal((src.match(/BridgeNet\.safeJsQuote\s*\(/g) || []).length, 3)
  assert.equal(/jsEval\.eval\s*\([\s\S]*?JSONObject\.quote\s*\(/.test(src), false)
})

/* ------------------------------------------------------------------ */
/* 2. Perf #1: Intl.Collator equivalence across desktop sorting paths */
/* ------------------------------------------------------------------ */
test('Perf #1: 复用 Intl.Collator 排序结果与 localeCompare 完全一致', () => {
  const { sortTracksByTitle } = require('../lib/library-scan.js')
  const samples = [
    { title: '月光', artist: '神椿市演奏中', path: '/1.mp3', duration: 200 },
    { title: 'Alphabet', artist: 'Zed', path: '/2.mp3', duration: 180 },
    { title: '残響散歌', artist: 'Aimer', path: '/3.mp3', duration: 185 },
    { title: '01 Intro', artist: '张三', path: '/4.mp3', duration: 90 },
    { title: '阿刁', artist: '张韶涵', path: '/5.mp3', duration: 240 },
    { title: '', artist: '', path: '/6.mp3', duration: 100 },
  ]

  const expectedZh = samples.slice().sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh')).map((x) => x.path)
  const actualScan = sortTracksByTitle(samples.slice()).map((x) => x.path)
  assert.deepEqual(actualScan, expectedZh)

  const stateMod = loadEsmModule('renderer/js/core/state.js', {}, {
    location: { hash: '#/local' },
    document: { getElementById: () => null },
  })
  const actualState = samples.slice().sort(stateMod.compareTrackTitle).map((x) => x.path)
  assert.deepEqual(actualState, expectedZh)

  const domStub = {
    $: () => null,
    $$: () => [],
    esc: (s) => String(s ?? ''),
    fmt: (s) => String(s ?? ''),
    ico: () => '',
    cleanTitle: (s) => String(s || ''),
    matchKw: () => true,
  }
  const listsMod = loadEsmModule('renderer/js/views/lists.js', {
    '../core/dom.js': domStub,
    '../core/state.js': stateMod,
    '../core/store.js': {
      FAV_DIR: 'fav',
      favSet: () => new Set(),
      getPlaylists: () => [],
      getRecent: () => [],
      isFav: () => false,
      saveFavSet: () => {},
      savePlaylists: () => {},
    },
    '../core/ui.js': { askConfirm: async () => true, askText: async () => '', toast: () => {} },
    '../core/nav.js': { getSongChunkToken: () => 0, nextSongChunkToken: () => 1 },
    '../library/cover.js': { observeCovers: () => {} },
    '../library/search.js': { matchLocalTrack: () => true, filterLocalTracks: (l) => l.slice(), updateHomeSearchBody: () => {} },
    '../player/queue.js': { pruneDeletedPathFromQueue: () => {} },
    './router.js': { render: () => {} },
  }, {
    location: { hash: '#/local' },
    document: { getElementById: () => null, querySelector: () => null },
  })

  stateMod.state.listFilter = ''
  stateMod.state.listSort = 'title'
  const expectedTitleCn = samples.slice().sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN')).map((x) => x.path)
  assert.deepEqual(listsMod.filterAndSortTracks(samples).map((x) => x.path), expectedTitleCn)

  stateMod.state.listSort = 'artist'
  const expectedArtistCn = samples.slice().sort((a, b) => String(a.artist || '').localeCompare(String(b.artist || ''), 'zh-CN')).map((x) => x.path)
  assert.deepEqual(listsMod.filterAndSortTracks(samples).map((x) => x.path), expectedArtistCn)
})

/* ------------------------------------------------------------------ */
/* 3. Perf #4: Incremental observeCovers on chunked mounting          */
/* ------------------------------------------------------------------ */
test('Perf #4: observeCovers(box, fromChildIndex) 仅扫描新增子节点且不重复绑定', () => {
  const observed = []
  let ioInstance = null
  let boxQsaCalls = 0

  function makeRow(idx) {
    const covEl = {
      dataset: { rowcov: String(idx) },
      style: {},
      classList: { add() {}, remove() {} },
      innerHTML: '',
      querySelectorAll: () => [],
    }
    return {
      dataset: {},
      querySelectorAll(sel) {
        if (sel === '[data-rowcov]:not([data-cov-bound])') {
          return covEl.dataset.covBound ? [] : [covEl]
        }
        return []
      },
      _covEl: covEl,
    }
  }

  const rows = [makeRow(0), makeRow(1)]
  const box = {
    children: rows,
    querySelectorAll(sel) {
      boxQsaCalls++
      if (sel === '[data-rowcov]:not([data-cov-bound])') {
        return rows.map((r) => r._covEl).filter((el) => !el.dataset.covBound)
      }
      return []
    },
  }

  class FakeIO {
    constructor(cb) { this.cb = cb; ioInstance = this }
    observe(el) { observed.push(el) }
    unobserve() {}
  }

  const state = {
    cur: -1,
    tracks: [0, 1, 2, 3].map((i) => ({ path: `/m/${i}.mp3`, title: `S${i}` })),
  }

  const coverMod = loadEsmModule('renderer/js/library/cover.js', {
    '../core/dom.js': { ico: () => '' },
    '../core/state.js': { state },
  }, {
    IntersectionObserver: FakeIO,
    document: {
      getElementById: () => null,
      querySelectorAll: (sel) => {
        if (sel === '[data-rowcov]') return rows.map((r) => r._covEl)
        if (sel === '[data-rowcov]:not([data-cov-bound])') return rows.map((r) => r._covEl).filter((el) => !el.dataset.covBound)
        return []
      },
    },
    window: { api: { cover: async () => '' } },
  })

  // Initial full-scope scan binds rows 0..1
  coverMod.observeCovers(box)
  assert.equal(observed.length, 2)
  assert.equal(boxQsaCalls, 1)

  // Append chunk rows 2..3 and call incremental observeCovers(box, 2)
  rows.push(makeRow(2), makeRow(3))
  coverMod.observeCovers(box, 2)
  assert.equal(boxQsaCalls, 1, '增量 observeCovers 不应再次对整个 box 调 querySelectorAll')
  assert.equal(observed.length, 4)
  assert.equal(observed[2], rows[2]._covEl)
  assert.equal(observed[3], rows[3]._covEl)

  // refreshVisibleCovers resets specified track and re-observes it
  coverMod.refreshVisibleCovers(['/m/0.mp3'])
  assert.equal(observed.length, 5)
  assert.equal(observed[4], rows[0]._covEl)
})

/* ------------------------------------------------------------------ */
/* 4. Perf #7: Android AudioStore .meta.json sidecar cache (JVM test) */
/* ------------------------------------------------------------------ */
test('Perf #7 Android JVM 单测：AudioStore.loadSidecarMeta 缓存命中、变更失效、异常不污染与清理', (t) => {
  const javacCheck = spawnSync('javac', ['-version'], { encoding: 'utf8' })
  if (javacCheck.error || javacCheck.status !== 0) {
    t.skip('当前环境未安装 JDK (javac)，跳过 JVM 单测')
    return
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-audiostore-meta-'))
  const writeStub = (rel, content) => {
    const full = path.join(workDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
    return full
  }

  try {
    const stubs = [
      writeStub('src/android/content/ContentResolver.java', `package android.content;
import android.database.Cursor;
import android.net.Uri;
public class ContentResolver {
  public Cursor query(Uri u, String[] p, String s, String[] a, String o) { return null; }
}`),
      writeStub('src/android/content/Context.java', `package android.content;
import java.io.File;
public class Context {
  private File filesDir;
  public void setFilesDir(File d) { this.filesDir = d; }
  public File getFilesDir() { return filesDir; }
  public File getExternalFilesDir(String type) { return filesDir; }
  public ContentResolver getContentResolver() { return new ContentResolver(); }
}`),
      writeStub('src/android/database/Cursor.java', `package android.database;
public interface Cursor {
  int getColumnIndex(String n);
  boolean moveToNext();
  String getString(int i);
  long getLong(int i);
  void close();
}`),
      writeStub('src/android/media/MediaMetadataRetriever.java', `package android.media;
public class MediaMetadataRetriever {
  public static final int METADATA_KEY_TITLE = 1;
  public static final int METADATA_KEY_ARTIST = 2;
  public static final int METADATA_KEY_ALBUM = 3;
  public static final int METADATA_KEY_DURATION = 4;
  public void setDataSource(String p) {}
  public String extractMetadata(int k) { return null; }
  public void release() {}
}`),
      writeStub('src/android/media/MediaScannerConnection.java', `package android.media;
import android.content.Context;
public class MediaScannerConnection {
  public static void scanFile(Context c, String[] p, String[] m, Object cb) {}
}`),
      writeStub('src/android/net/Uri.java', `package android.net; public class Uri {}`),
      writeStub('src/android/os/Environment.java', `package android.os;
import java.io.File;
public class Environment {
  public static final String DIRECTORY_MUSIC = "Music";
  public static File getExternalStoragePublicDirectory(String t) { return new File(System.getProperty("java.io.tmpdir")); }
}`),
      writeStub('src/android/provider/MediaStore.java', `package android.provider;
import android.net.Uri;
public final class MediaStore {
  public static final class Audio {
    public static final class Media {
      public static final Uri EXTERNAL_CONTENT_URI = new Uri();
      public static final String _ID = "_id";
      public static final String TITLE = "title";
      public static final String ARTIST = "artist";
      public static final String ALBUM = "album";
      public static final String DURATION = "duration";
      public static final String DATA = "_data";
      public static final String SIZE = "_size";
    }
  }
}`),
      writeStub('src/org/json/JSONArray.java', `package org.json;
import java.util.*;
public class JSONArray {
  private final List<Object> items = new ArrayList<>();
  public JSONArray() {}
  public JSONArray(String s) {}
  public int length() { return items.size(); }
  public Object opt(int i) { return i >= 0 && i < items.size() ? items.get(i) : null; }
  public JSONObject optJSONObject(int i) { Object v = opt(i); return v instanceof JSONObject ? (JSONObject) v : null; }
  public JSONArray put(Object v) { items.add(v); return this; }
}`),
      writeStub('src/org/json/JSONObject.java', String.raw`package org.json;
import java.util.*;
import java.util.regex.*;
public class JSONObject {
  public static final Object NULL = new Object();
  private final Map<String, Object> map = new LinkedHashMap<>();
  public JSONObject() {}
  public JSONObject(String raw) {
    if (raw == null) throw new RuntimeException("null");
    String s = raw.trim();
    if (!s.startsWith("{") || !s.endsWith("}")) throw new RuntimeException("invalid json");
    String body = s.substring(1, s.length() - 1).trim();
    if (body.isEmpty()) return;
    Matcher m = Pattern.compile("\"([^\"]+)\"\\s*:\\s*(\"([^\"]*)\"|(-?\\d+(?:\\.\\d+)?))").matcher(body);
    int matchedCount = 0;
    while (m.find()) {
      matchedCount++;
      String k = m.group(1);
      if (m.group(3) != null) map.put(k, m.group(3));
      else map.put(k, Double.parseDouble(m.group(4)));
    }
    if (matchedCount == 0) throw new RuntimeException("invalid json fields");
  }
  public JSONObject put(String k, Object v) { map.put(k, v); return this; }
  public JSONObject put(String k, int v) { map.put(k, v); return this; }
  public JSONObject put(String k, long v) { map.put(k, v); return this; }
  public JSONObject put(String k, double v) { map.put(k, v); return this; }
  public JSONObject put(String k, boolean v) { map.put(k, v); return this; }
  public boolean has(String k) { return map.containsKey(k); }
  public Object opt(String k) { return map.get(k); }
  public String optString(String k, String d) { Object v = map.get(k); return v == null ? d : String.valueOf(v); }
  public boolean optBoolean(String k, boolean d) { Object v = map.get(k); return v instanceof Boolean ? (Boolean) v : d; }
  public double optDouble(String k, double d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).doubleValue() : d; }
  public long optLong(String k, long d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).longValue() : d; }
  public JSONObject getJSONObject(String k) { return (JSONObject) map.get(k); }
  public static String quote(String d) { return d == null ? "\"\"" : "\"" + d.replace("\\", "\\\\").replace("\"", "\\\"") + "\""; }
  public String toString() { return map.toString(); }
  public String toString(int indent) { return toString(); }
}`),
      writeStub('src/com/phis/musicplay/SidecarMetaCacheTest.java', `package com.phis.musicplay;
import java.io.*;
import org.json.JSONObject;
public class SidecarMetaCacheTest {
  static void writeUtf8(File f, String s) throws Exception {
    FileOutputStream fos = new FileOutputStream(f);
    try { fos.write(s.getBytes("UTF-8")); } finally { fos.close(); }
  }
  static void check(boolean c, String m) { if (!c) throw new AssertionError(m); }
  public static void main(String[] args) throws Exception {
    File dir = new File(args[0]);
    File mf = new File(dir, "song.meta.json");
    AudioStore.clearSidecarMetaCache();

    writeUtf8(mf, "{\\"title\\":\\"Original\\",\\"artist\\":\\"A1\\"}");
    mf.setLastModified(1700000000000L);

    JSONObject m1 = AudioStore.loadSidecarMeta(mf);
    check(m1 != null && "Original".equals(m1.optString("title", "")), "first read failed");
    int[] s1 = AudioStore.getSidecarMetaCacheStats();
    check(s1[0] == 0 && s1[1] == 1, "expected hit=0,miss=1 got " + s1[0] + "," + s1[1]);

    JSONObject m2 = AudioStore.loadSidecarMeta(mf);
    JSONObject m3 = AudioStore.loadSidecarMeta(mf);
    check(m2 == m1 && m3 == m1, "cache hit must reuse parsed JSONObject");
    int[] s2 = AudioStore.getSidecarMetaCacheStats();
    check(s2[0] == 2 && s2[1] == 1, "expected hit=2,miss=1 got " + s2[0] + "," + s2[1]);

    // Modify content + mtime -> must invalidate immediately
    writeUtf8(mf, "{\\"title\\":\\"Updated\\",\\"artist\\":\\"A2\\"}");
    mf.setLastModified(1700000010000L);
    JSONObject m4 = AudioStore.loadSidecarMeta(mf);
    check(m4 != null && "Updated".equals(m4.optString("title", "")), "updated read failed");
    int[] s3 = AudioStore.getSidecarMetaCacheStats();
    check(s3[0] == 2 && s3[1] == 2, "expected hit=2,miss=2 got " + s3[0] + "," + s3[1]);

    // Malformed JSON -> return null without poisoning cache
    writeUtf8(mf, "not-json!!!");
    mf.setLastModified(1700000020000L);
    check(AudioStore.loadSidecarMeta(mf) == null, "malformed json must return null");
    writeUtf8(mf, "{\\"title\\":\\"Recovered\\"}");
    mf.setLastModified(1700000030000L);
    JSONObject m5 = AudioStore.loadSidecarMeta(mf);
    check(m5 != null && "Recovered".equals(m5.optString("title", "")), "recovery read failed");

    // clearSidecarMetaCache resets map & counters
    AudioStore.clearSidecarMetaCache();
    int[] s4 = AudioStore.getSidecarMetaCacheStats();
    check(s4[0] == 0 && s4[1] == 0, "clear must reset stats");

    System.out.println("SidecarMetaCacheTest OK");
  }
}`),
    ]

    const classesDir = path.join(workDir, 'classes')
    fs.mkdirSync(classesDir, { recursive: true })
    const compile = spawnSync(
      'javac',
      ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-d', classesDir, ...stubs, path.join(JAVA_DIR, 'AudioStore.java')],
      { encoding: 'utf8' },
    )
    assert.equal(compile.status, 0, `javac 失败:\n${compile.stderr}\n${compile.stdout}`)

    const dataDir = path.join(workDir, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    const run = spawnSync('java', ['-cp', classesDir, 'com.phis.musicplay.SidecarMetaCacheTest', dataDir], { encoding: 'utf8' })
    assert.equal(run.status, 0, `SidecarMetaCacheTest 失败:\n${run.stderr}\n${run.stdout}`)
    assert.match(run.stdout, /SidecarMetaCacheTest OK/)
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* 5. Perf #2: Import single-pass stats & Android updImpBar throttle  */
/* ------------------------------------------------------------------ */
test('Perf #2: 桌面端与移动端批量导入单遍统计准确，移动端 scheduleUpdImpBar 100ms 节流并支持即时刷盘', () => {
  // Desktop computeDeskImportStats
  const deskImp = loadEsmModule('renderer/js/library/import.js', {
    '../core/dom.js': { $: () => null, esc: (s) => String(s ?? ''), fmt: () => '', fmtPlays: (n) => String(n || 0), ico: () => '', safeCssUrl: (s) => s, cleanTitle: (s) => s },
    '../core/state.js': { state: { tracks: [], task: { errors: [] } } },
    '../core/ui.js': { askText: async () => '', toast: () => {} },
    '../core/task.js': { finishTask: () => {}, recordTaskError: () => {}, startTask: () => {}, stepTask: () => {} },
    '../core/nav.js': { cancelImpChunks: () => {}, setImpChunkRaf: () => {}, waitNavYield: async () => {} },
    './scan.js': { rescan: async () => {} },
    '../views/sheet.js': { normKey: (s) => s, scoreVoiceCand: () => ({ bad: false, gap: 0 }) },
    '../views/router.js': { render: () => {} },
  }, {
    location: { hash: '#/import' },
    document: { getElementById: () => null, querySelector: () => null },
    window: {},
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  })
  const deskItems = [
    { pick: 0, voices: [{}], skip: false, done: false, suspect: false, _matchedOnce: true }, // usable + matched
    { pick: -1, voices: [], skip: false, done: false, suspect: false, _matchedOnce: true }, // pending + matched
    { pick: 0, voices: [{}], skip: false, done: false, suspect: true, _matchedOnce: true }, // pending + matched
    { pick: 0, voices: [{}], skip: false, done: true, suspect: false, _matchedOnce: true }, // done + matched
    { pick: -1, voices: [], skip: true, done: false, suspect: false, err: 'boom', _matchedOnce: false }, // err
  ]
  assert.deepEqual(JSON.parse(JSON.stringify(deskImp.computeDeskImportStats(deskItems))), {
    total: 5,
    usable: 1,
    suspect: 3,
    done: 1,
    err: 1,
    matched: 4,
  })

  // Android computeMobileImportStats + scheduleUpdImpBar throttle
  let now = 1000
  const timers = []
  let nextTimerId = 1
  const txtEl = { textContent: '' }
  const barEl = { style: { width: '' } }
  const writes = []
  Object.defineProperty(txtEl, 'textContent', {
    get() { return this._v || '' },
    set(v) { this._v = v; writes.push(v) },
  })
  const sandbox = {
    window: { __impCurrent: { song: { name: 'Test' }, prog: '10%' } },
    document: {
      getElementById: (id) => (id === 'impqbar' ? barEl : id === 'impqtext' ? txtEl : null),
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    Date: { now: () => now },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++
      timers.push({ id, fn, at: now + ms, cancelled: false })
      return id
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id)
      if (t) t.cancelled = true
    },
    S: { page: { name: 'local' } },
  }
  sandbox.window.MP = {}
  const ctx = vm.createContext(sandbox)
  vm.runInContext(readRepo('android/app/assets/js/views/import.js'), ctx, { filename: 'android/views/import.js' })

  const mobItems = [
    { voice: { id: 1 }, skip: false, done: false, _matchedOnce: true },
    { voice: null, skip: false, done: false, _matchedOnce: true },
    { voice: { id: 2 }, skip: true, done: false, cands: [{}] },
    { voice: { id: 3 }, skip: false, done: true, err: 'e', _matchedOnce: true },
  ]
  assert.deepEqual(
    JSON.parse(JSON.stringify(sandbox.computeMobileImportStats(mobItems))),
    { total: 4, usable: 1, miss: 2, done: 1, err: 1, matched: 4, okCnt: 3 },
  )

  vm.runInContext('imp.totalCount = 4; imp.doneCount = 1;', ctx)

  // First tick leads immediately
  sandbox.scheduleUpdImpBar()
  assert.equal(writes.length, 1)

  // Rapid burst within 100ms coalesces to a single trailing timer
  now = 1020
  sandbox.window.__impCurrent.prog = '20%'
  sandbox.scheduleUpdImpBar()
  now = 1050
  sandbox.window.__impCurrent.prog = '50%'
  sandbox.scheduleUpdImpBar()
  assert.equal(writes.length, 1, '100ms 内连续进度回调应合并节流')

  // Fire trailing timer at 1100ms
  const pending = timers.filter((t) => !t.cancelled)
  assert.equal(pending.length, 1)
  now = pending[0].at
  pending[0].fn()
  assert.equal(writes.length, 2)
  assert.match(writes[1], /50%/)

  // Direct updImpBar() cancels pending timer and flushes immediately
  now = 1120
  sandbox.window.__impCurrent.prog = '60%'
  sandbox.scheduleUpdImpBar()
  assert.equal(writes.length, 2)
  sandbox.window.__impCurrent.prog = '100%'
  sandbox.updImpBar()
  assert.equal(writes.length, 3)
  assert.match(writes[2], /100%/)
})

/* ------------------------------------------------------------------ */
/* 6. Perf #5: Android queue sheet incremental DOM patching           */
/* ------------------------------------------------------------------ */
test('Perf #5: 移动端播放队列切歌/移出/one->loop 原地修补 DOM，shuffle 与清空优雅回退全量重绘', () => {
  const tracks = [0, 1, 2, 3].map((i) => ({
    path: `/m/${i}.mp3`,
    title: `Song ${i}`,
    artist: `Artist ${i}`,
    duration: 180 + i,
  }))
  const trackMap = new Map(tracks.map((t) => [t.path, t]))

  let modeText = '单曲循环'
  let titleText = '播放队列 · 4'
  let rows = []
  let dlgInnerHTMLSets = 0

  function makeQRow(i, isCur, paused) {
    const idxEl = { textContent: isCur ? '' : String(i + 1), innerHTML: isCur ? `<span class="eq-bars${paused ? ' paused' : ''}"></span>` : '' }
    const rmBtn = { dataset: { qRm: String(i) } }
    const row = {
      dataset: { qJump: String(i) },
      classList: {
        _set: new Set(isCur ? ['q-item', 'cur'] : ['q-item']),
        add(c) { this._set.add(c) },
        remove(c) { this._set.delete(c) },
        contains(c) { return this._set.has(c) },
      },
      querySelector(sel) {
        if (sel === '.q-item-idx') return idxEl
        if (sel === '[data-q-rm]') return rmBtn
        return null
      },
      remove() {
        const idx = rows.indexOf(row)
        if (idx >= 0) rows.splice(idx, 1)
      },
      _idxEl: idxEl,
      _rmBtn: rmBtn,
    }
    return row
  }

  const modeBtn = {
    _inner: modeText,
    get innerHTML() { return this._inner },
    set innerHTML(v) { this._inner = v; modeText = v },
  }
  const titleEl = {
    get textContent() { return titleText },
    set textContent(v) { titleText = v },
  }
  const qListBox = {
    querySelectorAll(sel) {
      if (sel === '.q-item') return rows.slice()
      if (sel === '.q-item.cur') return rows.filter((r) => r.classList.contains('cur'))
      return []
    },
  }
  const dlg = {
    open: true,
    get innerHTML() { return '' },
    set innerHTML(_v) {
      dlgInnerHTMLSets++
      rows = sandbox.S.queuePaths.map((_, i) => makeQRow(i, i === sandbox.S.cur, !sandbox.S.playing))
      titleText = `播放队列 · ${sandbox.S.queuePaths.length}`
    },
    querySelector(sel) {
      if (sel === '[data-q-mode]') return modeBtn
      if (sel === '.sheet-title') return titleEl
      return null
    },
  }

  const sandbox = {
    window: { MP: {} },
    A: { playEx() {}, pause() {} },
    S: {
      tracks,
      queuePaths: tracks.map((t) => t.path),
      originalQueuePaths: tracks.map((t) => t.path),
      cur: 0,
      hist: [],
      mode: 'one',
      shuffle: false,
      playing: true,
      pos: 0,
      sheet: { kind: 'queue', arg: null },
      shufflePlayed: new Set(),
      _restoredNeedsPlay: false,
      _errorSkipping: false,
      _consecutiveErrors: 0,
    },
    document: {
      getElementById(id) {
        if (id === 'sheetDlg') return dlg
        if (id === 'qListBox') return qListBox
        return null
      },
      querySelector: () => null,
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    trackByPath: (p) => trackMap.get(p) || null,
    pushRecent: () => {},
    incPlayCount: () => {},
    getPlayCount: () => 0,
    applyCurrentTrackGain: () => {},
    prefetchNextTrackLoudnessMobile: () => {},
    showMini: () => {},
    loadLyrics: () => {},
    paintPlayIcon: () => {},
    savePlayerSession: () => {},
    updatePlayingRowInPlace: () => {},
    toast: () => {},
    ico: (n) => `<svg data-i="${n}"></svg>`,
    esc: (s) => String(s ?? ''),
    fmt: (s) => String(s ?? ''),
    closeSheet: () => {},
    render: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: (cb) => cb(),
    MusicPlayQueueState: require('../lib/queue-state.js'),
  }
  sandbox.sheetDlg = () => dlg
  sandbox.sheetHtml = () => '<div class="sheet"></div>'

  vm.runInNewContext(readRepo('android/app/assets/js/player/queue.js'), sandbox, { filename: 'android/player/queue.js' })
  vm.runInNewContext(readRepo('android/app/assets/js/events/player.js'), sandbox, { filename: 'android/events/player.js' })

  // Seed initial queue DOM
  rows = sandbox.S.queuePaths.map((_, i) => makeQRow(i, i === 0, false))

  // 1) playQueueIndex(2): zero dlg.innerHTML rebuilds
  assert.equal(sandbox.playQueueIndex(2), true)
  assert.equal(dlgInnerHTMLSets, 0)
  assert.equal(rows[0].classList.contains('cur'), false)
  assert.equal(rows[0]._idxEl.textContent, '1')
  assert.equal(rows[2].classList.contains('cur'), true)
  assert.match(rows[2]._idxEl.innerHTML, /eq-bars/)

  // 2) toggleShuffle one -> loop: zero dlg.innerHTML rebuilds
  sandbox.toggleShuffle()
  assert.equal(sandbox.S.mode, 'loop')
  assert.equal(dlgInnerHTMLSets, 0)
  assert.match(modeText, /顺序循环/)

  // 3) Remove non-current row 1: zero rebuilds, re-indexed 0..2, active shifts 2 -> 1
  const makeRmEvent = (idx) => ({
    stopPropagation() {},
    target: {
      classList: { contains: () => false },
      closest: (sel) => (sel === '[data-q-rm]' ? { dataset: { qRm: String(idx) } } : null),
    },
  })
  sandbox.handleSheetQueueSourceClick(makeRmEvent(1))
  assert.equal(dlgInnerHTMLSets, 0)
  assert.equal(rows.length, 3)
  assert.equal(titleText, '播放队列 · 3')
  assert.deepEqual(rows.map((r) => r.dataset.qJump), ['0', '1', '2'])
  assert.deepEqual(rows.map((r) => r._rmBtn.dataset.qRm), ['0', '1', '2'])
  assert.equal(sandbox.S.cur, 1)
  assert.equal(rows[1].classList.contains('cur'), true)

  // 4) Remove current row 1 while playing: zero rebuilds
  sandbox.handleSheetQueueSourceClick(makeRmEvent(1))
  assert.equal(dlgInnerHTMLSets, 0)
  assert.equal(rows.length, 2)
  assert.equal(titleText, '播放队列 · 2')
  assert.equal(rows[1].classList.contains('cur'), true)

  // 5) Remove current row 1 while paused: zero rebuilds, .eq-bars.paused updated
  sandbox.S.playing = false
  sandbox.handleSheetQueueSourceClick(makeRmEvent(1))
  assert.equal(dlgInnerHTMLSets, 0)
  assert.equal(rows.length, 1)
  assert.match(rows[0]._idxEl.innerHTML, /eq-bars paused/)

  // 6) loop -> shuffle rebuilds order -> falls back to refreshOpenSheet()
  sandbox.toggleShuffle()
  assert.equal(dlgInnerHTMLSets, 1)

  // 7) Remove last remaining row -> falls back to empty-state refreshOpenSheet()
  sandbox.handleSheetQueueSourceClick(makeRmEvent(0))
  assert.equal(dlgInnerHTMLSets, 2)
  assert.equal(sandbox.S.queuePaths.length, 0)

  // 8) Shuffle wraparound (same length, different order / queueGen) forces rebuild in patchMobileQueueActive
  sandbox.S.queuePaths = [tracks[2].path, tracks[0].path, tracks[1].path]
  sandbox.S.cur = 0
  sandbox.S.queueGen = 10
  qListBox.dataset = { qGen: '9' }
  rows = [
    Object.assign(makeQRow(0, true, false), { dataset: { qJump: '0', qPath: tracks[0].path } }),
    Object.assign(makeQRow(1, false, false), { dataset: { qJump: '1', qPath: tracks[1].path } }),
    Object.assign(makeQRow(2, false, false), { dataset: { qJump: '2', qPath: tracks[2].path } }),
  ]
  assert.equal(sandbox.patchMobileQueueActive(), false)

  // 9) Chunked mount prefix matches -> patches in place without rebuild
  qListBox.dataset = { qGen: '10' }
  rows = [
    Object.assign(makeQRow(0, false, false), { dataset: { qJump: '0', qPath: tracks[2].path } }),
    Object.assign(makeQRow(1, false, false), { dataset: { qJump: '1', qPath: tracks[0].path } }),
  ]
  sandbox.S.cur = 1
  assert.equal(sandbox.patchMobileQueueActive(), true)
  assert.equal(rows[1].classList.contains('cur'), true)
})

test('回归守门：lib/session.js 顺序模式必删遗留 origQueue，lib/queue-state.js 真随机重复曲目不回跳游标', () => {
  const { createSessionStore } = require('../lib/session.js')
  const { insertPlayNext } = require('../lib/queue-state.js')

  const map = new Map()
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
  const store1 = createSessionStore({ prefix: 't', storage })
  store1.save({ queuePaths: ['/b.mp3', '/a.mp3'], originalQueue: ['/a.mp3', '/b.mp3'], cur: 0, path: '/b.mp3', mode: 'shuffle', pos: 0 })
  assert.ok(storage.getItem('t:origQueue'), '随机模式应写入 origQueue')

  // 模拟重启（新建 store 实例）在顺序模式下保存相同队列 -> 必须删除遗留 origQueue
  const store2 = createSessionStore({ prefix: 't', storage })
  assert.ok(store2.load())
  store2.save({ queuePaths: ['/b.mp3', '/a.mp3'], originalQueue: ['/b.mp3', '/a.mp3'], cur: 0, path: '/b.mp3', mode: 'loop', pos: 0 })
  assert.equal(storage.getItem('t:origQueue'), null, '顺序模式保存必须清理重启遗留的 origQueue')

  // 真随机允许重复曲目：当前游标指向第二个 '/a.mp3' (index 3)，插队 '/b.mp3' (index 0) 不得把游标回跳到 index 0
  const dupRes = insertPlayNext({
    queuePaths: ['/b.mp3', '/a.mp3', '/c.mp3', '/a.mp3', '/d.mp3'],
    pos: 3,
    hist: [],
    path: '/b.mp3',
  })
  assert.equal(dupRes.action, 'inserted')
  assert.equal(dupRes.pos, 2)
  assert.equal(dupRes.queuePaths[dupRes.pos], '/a.mp3')
  assert.equal(dupRes.queuePaths[dupRes.pos + 1], '/b.mp3')
})
