/**
 * 5,000 首曲库桌面端 DOM 修补与分片挂载基准测试（真实无头 Chromium 帧耗时对比）
 *
 * 用法：
 *   node tools/bench-dom-patching.mjs [--screenshots /tmp]
 *
 * 通过本地 HTTP 服务同时提供 `main`（before）与当前工作区（after）的 renderer/ 资源，
 * 在真实 Chromium 中测量 5,000 首曲库下的主线程单帧耗时（click -> 下一帧 Paint），
 * 并可选输出截图用于视觉核验。
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CHROME_BIN = process.env.CHROME_BIN || '/usr/bin/google-chrome'
const TRACK_COUNT = 5000

const args = process.argv.slice(2)
const ssIdx = args.indexOf('--screenshots')
const SCREENSHOT_DIR = ssIdx >= 0 ? args[ssIdx + 1] : ''

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
}

function readGitMain(rel) {
  return execFileSync('git', ['show', `main:${rel}`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 })
}

const MOCK_API_JS = `
(function() {
  const N = ${TRACK_COUNT};
  const tracks = [];
  for (let i = 0; i < N; i++) {
    tracks.push({
      path: 'C:\\\\Music\\\\track_' + i + '.mp3',
      title: (i % 10 === 0 ? 'Duplicate Song ' + Math.floor(i / 20) : 'Track Title ' + i),
      artist: (i % 4 === 0 ? '' : 'Artist ' + (i % 80)),
      duration: (i % 25 === 0 ? 15 : 180 + (i % 120)),
      bitrate: (i % 5 === 0 ? 96 : 320),
      hasLrc: (i % 3 === 0),
      loudnessMeasured: true,
      lufs: -14,
      peakDb: -1,
      gainDb: 0,
    });
  }
  try {
    localStorage.clear();
    localStorage.setItem('playlists', JSON.stringify([
      {
        id: 'pl1',
        name: '大歌单测试',
        tracks: tracks.slice(0, 2000).map((t) => ({ path: t.path, title: t.title, artist: t.artist, duration: t.duration })),
      },
    ]));
    localStorage.setItem('desk:session', JSON.stringify({
      queue: tracks.slice(0, 500).map((t) => t.path),
      qPos: 0,
      path: tracks[0].path,
      mode: 'loop',
    }));
  } catch {}
  HTMLMediaElement.prototype.play = function() { return Promise.resolve(); };
  HTMLMediaElement.prototype.pause = function() {};
  window.__benchTracks = tracks;
  window.api = {
    info: async () => ({ root: 'C:\\\\Music', electron: '45.2.1', chrome: '134.0.0.0' }),
    scan: async () => ({ root: 'C:\\\\Music', tracks }),
    floatIsOpen: async () => false,
    cover: async () => '',
    lyrics: async () => ({ source: 'none', lines: [] }),
    autoLyric: async () => ({ ok: false }),
    onPlayerCmd: () => {},
    onFloatOpened: () => {},
    onFloatClosed: () => {},
    onFloatLocked: () => {},
    winMin: () => {},
    winMax: () => {},
    winClose: () => {},
  };
  window.__measureFrame = (fn) => new Promise((resolve) => {
    requestAnimationFrame(() => {
      const t0 = performance.now();
      fn();
      const syncMs = performance.now() - t0;
      requestAnimationFrame(() => {
        const frameMs = performance.now() - t0;
        resolve({ syncMs, frameMs });
      });
    });
  });
})();
`

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0]
      if (urlPath === '/mock-api.js') {
        res.writeHead(200, { 'Content-Type': MIME['.js'] })
        res.end(MOCK_API_JS)
        return
      }
      const m = urlPath.match(/^\/(before|after)\/(.+)$/)
      if (!m) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const mode = m[1]
      const rel = m[2]
      try {
        let buf = mode === 'before'
          ? readGitMain(rel)
          : fs.readFileSync(path.join(ROOT, rel))
        const ext = path.extname(rel).toLowerCase()
        if (rel === 'renderer/index.html') {
          buf = Buffer.from(
            buf.toString('utf8').replace(
              '<script src="../lib/random.js"></script>',
              '<script src="/mock-api.js"></script>\n<script src="../lib/random.js"></script>'
            )
          )
        }
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
        res.end(buf)
      } catch {
        res.writeHead(404)
        res.end('Not found')
      }
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, port: addr.port })
    })
  })
}

async function waitForDevTools(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`)
      const list = await r.json()
      const page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl)
      if (page) return page.webSocketDebuggerUrl
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('Timed out waiting for Chromium DevTools')
}

function createCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let id = 0
    const pending = new Map()
    const waiters = new Map()
    ws.addEventListener('open', () => {
      const send = (method, params = {}) => new Promise((res, rej) => {
        const reqId = ++id
        pending.set(reqId, { res, rej })
        ws.send(JSON.stringify({ id: reqId, method, params }))
      })
      const waitForEvent = (method, timeoutMs = 15000) => new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Timeout waiting for ${method}`)), timeoutMs)
        if (!waiters.has(method)) waiters.set(method, [])
        waiters.get(method).push((params) => { clearTimeout(timer); res(params) })
      })
      resolve({ send, waitForEvent, close: () => ws.close() })
    })
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
        else res(msg.result)
      } else if (msg.method && waiters.has(msg.method)) {
        const list = waiters.get(msg.method)
        waiters.delete(msg.method)
        list.forEach((fn) => fn(msg.params))
      }
    })
    ws.addEventListener('error', reject)
  })
}

async function evalInPage(cdp, expr) {
  const r = await cdp.send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  })
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails))
  }
  return r.result ? r.result.value : undefined
}

async function runScenario(cdp, baseUrl, label, captureScreenshots) {
  const loaded = cdp.waitForEvent('Page.loadEventFired')
  await cdp.send('Page.navigate', { url: `${baseUrl}/renderer/index.html#/local` })
  await loaded
  await evalInPage(cdp, `new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (document.querySelectorAll('#deskTrackList .track-row').length >= 40) resolve(true);
      else if (Date.now() - start > 15000) reject(new Error('timeout waiting for #deskTrackList, hash=' + location.hash + ', viewLen=' + (document.getElementById('view')?.innerHTML.length || 0)));
      else setTimeout(check, 30);
    };
    check();
  })`)
  // Populate full 5,000-track queue by clicking Play All
  const playAll = await evalInPage(cdp, `window.__measureFrame(() => {
    document.querySelector('[data-list-playall]').click();
  })`)
  await new Promise((r) => setTimeout(r, 100))

  // 1) Open queue drawer with 5,000 tracks
  const queueOpen = await evalInPage(cdp, `(() => {
    let syncRows = 0;
    return window.__measureFrame(() => {
      document.getElementById('pbQueue').click();
      syncRows = document.querySelectorAll('#qListBox .q-item').length;
    }).then((m) => ({ ...m, syncRows }));
  })()`)
  if (captureScreenshots && SCREENSHOT_DIR) {
    await new Promise((r) => setTimeout(r, 150))
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(SCREENSHOT_DIR, `music-play-${label}-queue.png`), Buffer.from(shot.data, 'base64'))
  }

  // 2) Toggle play mode while queue drawer is open
  const queueMode = await evalInPage(cdp, `window.__measureFrame(() => {
    document.querySelector('#sheetDlg [data-q-mode]').click();
  })`)

  // 3) Jump to another queue item
  const queueJump = await evalInPage(cdp, `window.__measureFrame(() => {
    document.querySelector('#qListBox .q-item[data-q-jump="5"]').click();
  })`)

  // 4) Remove a queue item
  const queueRm = await evalInPage(cdp, `window.__measureFrame(() => {
    document.querySelector('#qListBox .q-item[data-q-jump="5"] [data-q-rm]').click();
  })`)

  // Close queue drawer
  await evalInPage(cdp, `document.querySelector('#sheetDlg [data-sheet-close]').click()`)
  await new Promise((r) => setTimeout(r, 50))

  // 5) Navigate to #/health and switch tabs (lrc -> meta)
  await evalInPage(cdp, `location.hash = '#/health'`)
  await evalInPage(cdp, `new Promise((resolve) => {
    const check = () => {
      if (document.querySelector('.health-stat[data-health-tab="lrc"]')) resolve(true);
      else setTimeout(check, 20);
    };
    check();
  })`)
  const healthTabLrc = await evalInPage(cdp, `window.__measureFrame(() => {
    document.querySelector('.health-stat[data-health-tab="lrc"]').click();
  })`)
  const healthTabMeta = await evalInPage(cdp, `window.__measureFrame(() => {
    document.querySelector('.health-stat[data-health-tab="meta"]').click();
  })`)
  if (captureScreenshots && SCREENSHOT_DIR) {
    await new Promise((r) => setTimeout(r, 150))
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(SCREENSHOT_DIR, `music-play-${label}-health.png`), Buffer.from(shot.data, 'base64'))
  }

  // 6) Playlist add from #/local
  await evalInPage(cdp, `location.hash = '#/local'`)
  await evalInPage(cdp, `new Promise((resolve) => {
    const check = () => {
      if (document.querySelector('#deskTrackList .track-row [data-pladd]')) resolve(true);
      else setTimeout(check, 20);
    };
    check();
  })`)
  const plAdd = await evalInPage(cdp, `window.__measureFrame(() => {
    document.querySelector('#deskTrackList .track-row [data-pladd]').click();
    const btn = document.querySelector('#addMenu button[data-pl="pl1"]');
    if (btn) btn.click();
  })`)

  // 7) Playlist remove inside #/playlist/pl1
  await evalInPage(cdp, `location.hash = '#/playlist/pl1'`)
  await evalInPage(cdp, `new Promise((resolve) => {
    const check = () => {
      if (document.querySelector('#deskTrackList .track-row [data-plrm-path]')) resolve(true);
      else setTimeout(check, 20);
    };
    check();
  })`)
  const plRm = await evalInPage(cdp, `window.__measureFrame(() => {
    document.querySelector('#deskTrackList .track-row [data-plrm-path]').click();
  })`)
  if (captureScreenshots && SCREENSHOT_DIR) {
    await new Promise((r) => setTimeout(r, 150))
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(SCREENSHOT_DIR, `music-play-${label}-playlist.png`), Buffer.from(shot.data, 'base64'))
  }

  const fmtM = (m) => ({ syncMs: +m.syncMs.toFixed(1), frameMs: +m.frameMs.toFixed(1) })
  return {
    playAll: fmtM(playAll),
    queueOpen: { ...fmtM(queueOpen), syncRows: queueOpen.syncRows },
    queueMode: fmtM(queueMode),
    queueJump: fmtM(queueJump),
    queueRm: fmtM(queueRm),
    healthTabLrc: fmtM(healthTabLrc),
    healthTabMeta: fmtM(healthTabMeta),
    plAdd: fmtM(plAdd),
    plRm: fmtM(plRm),
  }
}

async function main() {
  const { server, port } = await startServer()
  const debugPort = 9222 + Math.floor(Math.random() * 500)
  const chrome = spawn(CHROME_BIN, [
    '--headless',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--window-size=1280,840',
    `--remote-debugging-port=${debugPort}`,
    'about:blank',
  ], { stdio: 'ignore' })

  try {
    const wsUrl = await waitForDevTools(debugPort)
    const cdp = await createCdpClient(wsUrl)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 840, deviceScaleFactor: 1, mobile: false,
    })

    const before = await runScenario(cdp, `http://127.0.0.1:${port}/before`, 'before', false)
    const after = await runScenario(cdp, `http://127.0.0.1:${port}/after`, 'after', true)

    console.log(`\n=== 5,000-Track Chromium Benchmark (sync JS ms / frame-to-frame ms) ===`)
    const rows = [
      ['Queue drawer open (5,000 items)', before.queueOpen, after.queueOpen],
      ['Queue mode toggle (open)', before.queueMode, after.queueMode],
      ['Queue jump click (open)', before.queueJump, after.queueJump],
      ['Queue remove item (open)', before.queueRm, after.queueRm],
      ['Health tab switch -> lrc', before.healthTabLrc, after.healthTabLrc],
      ['Health tab switch -> meta', before.healthTabMeta, after.healthTabMeta],
      ['Playlist add from #/local', before.plAdd, after.plAdd],
      ['Playlist remove in #/playlist/*', before.plRm, after.plRm],
    ]
    for (const [name, b, a] of rows) {
      const speedup = a.frameMs > 0 ? (b.frameMs / a.frameMs).toFixed(1) + 'x' : 'n/a'
      console.log(
        `${name.padEnd(34)} | before: ${String(b.syncMs).padStart(6)} / ${String(b.frameMs).padStart(6)} ms` +
        ` | after: ${String(a.syncMs).padStart(5)} / ${String(a.frameMs).padStart(5)} ms | ${speedup}`
      )
    }
    console.log(`\nQueue initial sync rows: before=${before.queueOpen.syncRows}, after=${after.queueOpen.syncRows}`)
    cdp.close()
  } finally {
    chrome.kill('SIGKILL')
    server.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
