/**
 * player/audio.js — WebAudio 音量平衡管线（ITU-R BS.1770-4 LUFS 测算 + 透明防削波限幅器）
 */
import { $, audio, cleanTitle } from '../core/dom.js'
import { getTrackByPath, state } from '../core/state.js'
import { getPlayCount, getUserTrackGain } from '../core/store.js'
import { finishTask, startTask, stepTask } from '../core/task.js'
import { toast } from '../core/ui.js'


/* ---------------- 音量平衡 WebAudio 管线 + 真实 LUFS 测算 ---------------- */
export let _audioCtx = null

export let _gainNode = null

export let _compNode = null

let _decodeCtx = null
const _inFlightLoudness = new Map()
let _bulkScanRunning = false
let _bulkScanStop = false


function getDecodeContext() {
  if (!_decodeCtx) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext
    if (OAC) {
      _decodeCtx = new OAC(1, 1, 44100)
    } else if (ensureWebAudioGraph() && _audioCtx) {
      _decodeCtx = _audioCtx
    }
  }
  return _decodeCtx
}


export function ensureWebAudioGraph() {
  if (_audioCtx && _gainNode) return true
  try {
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC || !audio) return false
    _audioCtx = new AC()
    const src = _audioCtx.createMediaElementSource(audio)
    _gainNode = _audioCtx.createGain()
    _compNode = _audioCtx.createDynamicsCompressor()
    // 透明防削波安全限幅器：正常响度 0 dB 压缩，仅拦截瞬态过零削波峰值
    _compNode.threshold.value = -1.0
    _compNode.knee.value = 1.5
    _compNode.ratio.value = 20.0
    _compNode.attack.value = 0.001
    _compNode.release.value = 0.08
    src.connect(_gainNode)
    _gainNode.connect(_compNode)
    _compNode.connect(_audioCtx.destination)
    return true
  } catch (e) {
    console.warn('WebAudio 管线初始化失败:', e)
    return false
  }
}


export function updateLoudnessSettingsCounter() {
  const el = document.getElementById('setLoudnessStatsText')
  if (!el) return
  const total = state.tracks.length
  const measured = state.tracks.filter((x) => !!(x && x.loudnessMeasured)).length
  el.textContent = `已精确测算 ${measured} / ${total} 首曲目（未测曲目将在播放时自动测算并落盘缓存）`
  const clearBtn = document.getElementById('setClearLoudnessBtn')
  if (clearBtn) clearBtn.disabled = measured === 0
}


export function formatGainInfoText({ autoDb, totalDb, lufs, measured }) {
  if (measured && lufs != null && Number.isFinite(Number(lufs))) {
    return `响度 ${Number(lufs).toFixed(1)} LUFS · 自动 ${autoDb >= 0 ? '+' : ''}${autoDb.toFixed(1)}dB · 合成 ${totalDb >= 0 ? '+' : ''}${totalDb.toFixed(1)}dB`
  }
  if (measured) {
    return `自动 ${autoDb >= 0 ? '+' : ''}${autoDb.toFixed(1)}dB · 合成 ${totalDb >= 0 ? '+' : ''}${totalDb.toFixed(1)}dB`
  }
  return `未测算 · 合成 ${totalDb >= 0 ? '+' : ''}${totalDb.toFixed(1)}dB`
}


export async function analyzeTrackLoudness(t) {
  if (!t || !t.path) return null
  if (t.loudnessMeasured && Number.isFinite(Number(t.gainDb))) {
    return { lufs: t.lufs ?? null, peakDb: t.peakDb ?? null, gainDb: t.gainDb }
  }
  const existing = _inFlightLoudness.get(t.path)
  if (existing) return existing

  const task = (async () => {
    try {
      if (!window.api || typeof window.api.readAudioBytes !== 'function') return null
      const Lufs = window.MusicPlayLufs
      if (!Lufs || typeof Lufs.measureLufsFromChannelsAsync !== 'function') return null
      const ctx = getDecodeContext()
      if (!ctx) return null

      const bytes = await window.api.readAudioBytes(t.path)
      if (!bytes || !bytes.byteLength) return null
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
      const audioBuf = await ctx.decodeAudioData(ab)
      if (!audioBuf || !audioBuf.numberOfChannels || !audioBuf.length) return null

      const channels = []
      for (let c = 0; c < audioBuf.numberOfChannels; c++) {
        channels.push(audioBuf.getChannelData(c))
      }
      const res = await Lufs.measureLufsFromChannelsAsync(channels, audioBuf.sampleRate)
      if (!res || !Number.isFinite(res.lufs)) return null

      const calc = Lufs.computeGainFromLoudness({
        enabled: true,
        preset: 'standard',
        lufs: res.lufs,
        peakDb: res.peakDb,
      })
      t.lufs = res.lufs
      t.peakDb = res.peakDb
      t.gainDb = calc.autoDb
      t.loudnessMeasured = true

      window.api.saveLoudness?.({
        filePath: t.path,
        lufs: res.lufs,
        peakDb: res.peakDb,
        gainDb: calc.autoDb,
      }).catch(() => {})

      updateLoudnessSettingsCounter()
      if (state.tracks[state.cur] === t) {
        applyCurrentTrackGain()
      }
      return { lufs: res.lufs, peakDb: res.peakDb, gainDb: calc.autoDb }
    } catch (e) {
      console.warn('LUFS 测算失败:', t.path, e)
      return null
    } finally {
      _inFlightLoudness.delete(t.path)
    }
  })()

  _inFlightLoudness.set(t.path, task)
  return task
}


export function peekNextTrackPath() {
  if (!state.queuePaths.length) return ''
  if (typeof MusicPlayRandom !== 'undefined' && typeof MusicPlayRandom.peekNextQueuePath === 'function') {
    const res = MusicPlayRandom.peekNextQueuePath({
      queuePaths: state.queuePaths,
      qPos: state.qPos,
      mode: state.mode,
      upNext: state.upNext,
      nextShufflePath: state.nextShufflePath,
      strategy: state.randomStrategy || 'no-repeat',
      playedSet: state.shufflePlayed,
      playCountOf: getPlayCount,
    })
    state.nextShufflePath = res.nextShufflePath || ''
    return res.path || ''
  }
  if (state.qPos < 0) return ''
  const nextIdx = (state.qPos + 1) % state.queuePaths.length
  return state.queuePaths[nextIdx] || ''
}


export function prefetchNextTrackLoudness() {
  if (!state.normEnabled || _bulkScanRunning) return
  if (!state.queuePaths.length || state.qPos < 0) return
  const nextPath = peekNextTrackPath()
  if (!nextPath) return
  const nextTrack = getTrackByPath(nextPath)
  if (nextTrack && !nextTrack.loudnessMeasured && !_inFlightLoudness.has(nextPath)) {
    analyzeTrackLoudness(nextTrack).catch(() => {})
  }
}


export function stopLoudnessScan() {
  _bulkScanStop = true
}


export async function analyzeAllUncachedLoudness() {
  if (_bulkScanRunning) {
    toast('响度分析任务正在进行中')
    return
  }
  const pending = state.tracks.filter((t) => t && t.path && !t.loudnessMeasured)
  if (!pending.length) {
    toast('全部曲目已完成响度测算')
    return
  }
  _bulkScanRunning = true
  _bulkScanStop = false
  let done = 0
  let ok = 0
  let idx = 0
  startTask('loudness', '正在分析曲库响度', `准备测算 ${pending.length} 首音频…`, pending.length, false, '停止分析')

  const worker = async () => {
    while (idx < pending.length && !_bulkScanStop) {
      const t = pending[idx++]
      const res = await analyzeTrackLoudness(t)
      done++
      if (res) ok++
      stepTask(done, `${cleanTitle(t.title)} (${done}/${pending.length})`)
    }
  }

  try {
    const workers = Array.from({ length: Math.min(2, pending.length) }, () => worker())
    await Promise.all(workers)
    const summary = _bulkScanStop
      ? `已停止：本次完成 ${ok}/${done} 首`
      : `已完成：成功测算 ${ok}/${pending.length} 首曲目`
    finishTask(_bulkScanStop ? '响度分析已停止' : '响度分析完成', summary)
    updateLoudnessSettingsCounter()
  } finally {
    _bulkScanRunning = false
  }
}


export function getCurrentTrackEffectiveGain() {
  const t = state.tracks[state.cur]
  if (!t) return { autoDb: 0, manualDb: 0, totalDb: 0, lufs: null, peakDb: null, measured: false }
  const manualDb = getUserTrackGain(t.path)
  const measured = !!(t.loudnessMeasured || (t.lufs != null && Number.isFinite(Number(t.lufs))))
  if (window.MusicPlayLufs && typeof window.MusicPlayLufs.computeGainFromLoudness === 'function') {
    return window.MusicPlayLufs.computeGainFromLoudness({
      enabled: state.normEnabled,
      preset: state.normPreset,
      lufs: measured ? t.lufs : null,
      peakDb: measured ? t.peakDb : null,
      autoGainDb: (measured && Number.isFinite(Number(t.gainDb))) ? Number(t.gainDb) : null,
      userTrackGainDb: manualDb,
    })
  }
  const autoDb = (measured && Number.isFinite(Number(t.gainDb))) ? Number(t.gainDb) : 0
  if (!state.normEnabled) {
    const tot = Math.max(-15, Math.min(15, Math.round(manualDb * 10) / 10))
    return { autoDb, manualDb, totalDb: tot, lufs: t.lufs ?? null, peakDb: t.peakDb ?? null, measured }
  }
  const presetOff = state.normPreset === 'night' ? -2.5 : state.normPreset === 'boost' ? 2.0 : 0
  const tot = Math.max(-15, Math.min(15, Math.round((autoDb + presetOff + manualDb) * 10) / 10))
  return { autoDb, manualDb, totalDb: tot, lufs: t.lufs ?? null, peakDb: t.peakDb ?? null, measured }
}


export function applyCurrentTrackGain() {
  const g = getCurrentTrackEffectiveGain()
  const { autoDb, manualDb, totalDb, measured } = g
  const linear = Math.pow(10, totalDb / 20)
  if (ensureWebAudioGraph() && _gainNode) {
    if (_audioCtx && _audioCtx.state === 'suspended' && !audio.paused) {
      _audioCtx.resume().catch(() => {})
    }
    try {
      _gainNode.gain.setTargetAtTime(linear, _audioCtx.currentTime, 0.025)
    } catch {
      _gainNode.gain.value = linear
    }
  }
  const t = state.tracks[state.cur]
  if (state.normEnabled && t && t.path && !measured && !_inFlightLoudness.has(t.path)) {
    analyzeTrackLoudness(t).catch(() => {})
  }
  const inFlight = !!(t && _inFlightLoudness.has(t.path))
  const badge = $('#lpGainBadge')
  if (badge) {
    const sign = totalDb > 0 ? '+' : ''
    if (state.normEnabled) {
      badge.textContent = measured
        ? `均衡 ${sign}${totalDb.toFixed(1)}dB`
        : (inFlight ? '均衡 测算中' : '均衡 待测')
    } else if (manualDb !== 0) {
      badge.textContent = `均衡 ${sign}${totalDb.toFixed(1)}dB`
    } else {
      badge.textContent = '均衡 关闭'
    }
    badge.style.color = manualDb !== 0 ? 'var(--red)' : ''
  }
  if (t && $('#pbArtist')) {
    let eqTxt = ''
    if (state.normEnabled) {
      if (measured && Math.abs(totalDb) >= 0.1) eqTxt = ` · 均衡 ${totalDb > 0 ? '+' : ''}${totalDb.toFixed(1)}dB`
      else if (!measured && manualDb !== 0) eqTxt = ` · 均衡 ${totalDb > 0 ? '+' : ''}${totalDb.toFixed(1)}dB`
    } else if (manualDb !== 0) {
      eqTxt = ` · 均衡 ${totalDb > 0 ? '+' : ''}${totalDb.toFixed(1)}dB`
    }
    $('#pbArtist').textContent = (t.artist || '未知艺人') + (t.bitrate ? ` · ${t.bitrate}k` : '') + eqTxt
  }
  const infoEl = $('#lpMiniGainInfo')
  if (infoEl) infoEl.textContent = formatGainInfoText(g)
  return g
}
