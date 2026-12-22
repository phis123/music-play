'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  parseReplayGainTag,
  extractMp3GlobalGainsFromBuffer,
  computeEffectiveGainDb,
  measureLufsFromChannels,
  measureLufsFromChannelsAsync,
  computeGainFromLoudness,
  replayGainToLufs,
} = require('../lib/loudness')
const { pickNextShuffleIndex } = require('../lib/random')

test('parseReplayGainTag：支持数值、对象与带单位字符串解析并限幅在 [-15, 15]', () => {
  assert.equal(parseReplayGainTag(-4.26), -4.3)
  assert.equal(parseReplayGainTag({ dB: 3.14 }), 3.1)
  assert.equal(parseReplayGainTag('-6.80 dB'), -6.8)
  assert.equal(parseReplayGainTag('+5.2 dB'), 5.2)
  assert.equal(parseReplayGainTag(99), 15)
  assert.equal(parseReplayGainTag(-99), -15)
  assert.equal(parseReplayGainTag(null), null)
  assert.equal(parseReplayGainTag('invalid'), null)
})

test('computeEffectiveGainDb：支持全局开关、预设模式与单曲独立手动微调叠加', () => {
  // 开启标准模式：auto(-3.5) + manual(+1.5) = -2.0 dB
  assert.equal(
    computeEffectiveGainDb({ enabled: true, preset: 'standard', autoGainDb: -3.5, userTrackGainDb: 1.5 }),
    -2.0
  )
  // 夜间轻柔模式额外 -2.5 dB：auto(-2.0) + night(-2.5) + manual(0) = -4.5 dB
  assert.equal(
    computeEffectiveGainDb({ enabled: true, preset: 'night', autoGainDb: -2.0, userTrackGainDb: 0 }),
    -4.5
  )
  // 关闭全局自动平衡时：单曲独立增益微调仍生效
  assert.equal(
    computeEffectiveGainDb({ enabled: false, preset: 'standard', autoGainDb: -6.8, userTrackGainDb: 3.0 }),
    3.0
  )
})

test('extractMp3GlobalGainsFromBuffer：对空缓冲或非 MP3 数据安全返回空数组', () => {
  assert.deepEqual(extractMp3GlobalGainsFromBuffer(Buffer.alloc(0)), [])
  assert.deepEqual(extractMp3GlobalGainsFromBuffer(Buffer.alloc(128, 0)), [])
})

test('随机播放三种策略验证：通过 lib/random 真实实现校验 no-repeat 与 rare-first', () => {
  const queuePaths = ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3', 'e.mp3']
  const playCounts = { 'a.mp3': 20, 'b.mp3': 15, 'c.mp3': 12, 'd.mp3': 0, 'e.mp3': 1 }
  const shufflePlayed = new Set()
  let qPos = 0

  // 1) no-repeat：连续切 4 次，连同初始曲目必须覆盖全部 5 首且无一重复
  const visited = new Set([queuePaths[qPos]])
  for (let step = 0; step < 4; step++) {
    qPos = pickNextShuffleIndex({
      queuePaths,
      qPos,
      strategy: 'no-repeat',
      playedSet: shufflePlayed,
    })
    visited.add(queuePaths[qPos])
  }
  assert.equal(visited.size, 5)

  // 2) rare-first：重置后从 a.mp3 出发，前一次必抽中播放次数最少的 d.mp3 (0次) 或 e.mp3 (1次)
  shufflePlayed.clear()
  qPos = 0
  const firstRare = queuePaths[pickNextShuffleIndex({
    queuePaths,
    qPos,
    strategy: 'rare-first',
    playedSet: shufflePlayed,
    playCountOf: (p) => playCounts[p] || 0,
  })]
  assert.ok(firstRare === 'd.mp3' || firstRare === 'e.mp3', `expected d.mp3 or e.mp3, got ${firstRare}`)
})

function makeSineChannels({ sr = 48000, seconds = 2, amp = 1.0, freq = 1000, nch = 2 }) {
  const n = Math.floor(sr * seconds)
  const ch0 = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    ch0[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr)
  }
  if (nch === 1) return [ch0]
  return [ch0, ch0.slice()]
}

test('ITU-R BS.1770-4：1kHz 立体声/单声道正弦波 LUFS 与 Peak 测算精度验证', async () => {
  const fullStereo = makeSineChannels({ sr: 48000, seconds: 2, amp: 1.0, nch: 2 })
  const r0 = measureLufsFromChannels(fullStereo, 48000)
  assert.ok(r0 && Math.abs(r0.lufs - 0.0) <= 0.25, `0 dBFS stereo expected ~0.0 LUFS, got ${r0 && r0.lufs}`)
  assert.ok(Math.abs(r0.peakDb - 0.0) <= 0.05, `peak expected 0.0 dBFS, got ${r0 && r0.peakDb}`)

  const ampMinus14 = Math.pow(10, -14 / 20)
  const ch14 = makeSineChannels({ sr: 48000, seconds: 2, amp: ampMinus14, nch: 2 })
  const r14 = measureLufsFromChannels(ch14, 48000)
  assert.ok(r14 && Math.abs(r14.lufs - (-14.0)) <= 0.25, `-14 dBFS stereo expected ~-14.0 LUFS, got ${r14 && r14.lufs}`)
  assert.ok(Math.abs(r14.peakDb - (-14.0)) <= 0.05, `peak expected -14.0 dBFS, got ${r14 && r14.peakDb}`)

  const ampMinus20 = Math.pow(10, -20 / 20)
  const ch20 = makeSineChannels({ sr: 44100, seconds: 2, amp: ampMinus20, nch: 2 })
  const r20Async = await measureLufsFromChannelsAsync(ch20, 44100, 16000)
  assert.ok(r20Async && Math.abs(r20Async.lufs - (-20.0)) <= 0.25, `async -20 dBFS expected ~-20.0 LUFS, got ${r20Async && r20Async.lufs}`)

  // 单声道按 2.0 声道等效能量加权（双扬声器回放），同幅度与立体声一致
  const mono14 = makeSineChannels({ sr: 48000, seconds: 2, amp: ampMinus14, nch: 1 })
  const rMono = measureLufsFromChannels(mono14, 48000)
  assert.ok(rMono && Math.abs(rMono.lufs - r14.lufs) <= 0.1, `mono (${rMono && rMono.lufs}) should match stereo (${r14.lufs})`)
})

test('ITU-R BS.1770-4：门控验证（大段静音不拉低响度）与多采样率一致性', () => {
  const sr = 48000
  const silent = new Float32Array(sr * 10)
  const tone = makeSineChannels({ sr, seconds: 4, amp: Math.pow(10, -14 / 20), nch: 1 })[0]
  const combined = new Float32Array(silent.length + tone.length)
  combined.set(silent, 0)
  combined.set(tone, silent.length)
  const rGated = measureLufsFromChannels([combined, combined], sr)
  assert.ok(rGated && Math.abs(rGated.lufs - (-14.0)) <= 0.3, `10s silence + 4s -14dBFS tone expected ~-14.0 LUFS, got ${rGated && rGated.lufs}`)

  const amp = Math.pow(10, -14 / 20)
  const lufs22 = measureLufsFromChannels(makeSineChannels({ sr: 22050, seconds: 2, amp, nch: 2 }), 22050).lufs
  const lufs44 = measureLufsFromChannels(makeSineChannels({ sr: 44100, seconds: 2, amp, nch: 2 }), 44100).lufs
  const lufs48 = measureLufsFromChannels(makeSineChannels({ sr: 48000, seconds: 2, amp, nch: 2 }), 48000).lufs
  assert.ok(Math.abs(lufs22 - lufs48) < 0.25 && Math.abs(lufs44 - lufs48) < 0.2, `sample-rate drift: 22k=${lufs22}, 44k=${lufs44}, 48k=${lufs48}`)

  // 纯静音必须返回 null
  assert.equal(measureLufsFromChannels([new Float32Array(sr), new Float32Array(sr)], sr), null)
})

test('ITU-R BS.1770-4：单声道/立体声/6声道(含LFE)同步与非对齐分块异步完全一致', async () => {
  const sr = 44100
  const nFrames = sr * 2 + 137 // 非整秒长度，确保尾部剩余帧与非对齐分块
  const chunkFrames = 17321 // 质数分块，不整除 hop(4410) 与 nFrames

  // 1) 单声道（nch === 1 快速路径）
  const mono = new Float32Array(nFrames)
  for (let i = 0; i < nFrames; i++) {
    const t = i / sr
    mono[i] = 0.25 * Math.sin(2 * Math.PI * 520 * t) + 0.1 * Math.sin(2 * Math.PI * 1800 * t)
  }
  const monoSync = measureLufsFromChannels([mono], sr)
  const monoAsync = await measureLufsFromChannelsAsync([mono], sr, chunkFrames)
  assert.ok(monoSync !== null)
  assert.deepEqual(monoAsync, monoSync)

  // 2) 非对称立体声（nch === 2 快速路径，验证左右声道滤波状态独立持久化）
  const left = new Float32Array(nFrames)
  const right = new Float32Array(nFrames)
  for (let i = 0; i < nFrames; i++) {
    const t = i / sr
    left[i] = 0.3 * Math.sin(2 * Math.PI * 440 * t) + 0.08 * Math.sin(2 * Math.PI * 3000 * t)
    right[i] = 0.18 * Math.sin(2 * Math.PI * 660 * t + 0.7) + 0.14 * Math.sin(2 * Math.PI * 1500 * t)
  }
  const stereoSync = measureLufsFromChannels([left, right], sr)
  const stereoAsync = await measureLufsFromChannelsAsync([left, right], sr, chunkFrames)
  assert.ok(stereoSync !== null)
  assert.deepEqual(stereoAsync, stereoSync)

  // 3) 6 声道含 LFE（nch > 2 通用路径；ch=3 为 LFE 权重 0.0，不计入 LUFS 但计入峰值）
  const center = new Float32Array(nFrames)
  const lfe = new Float32Array(nFrames)
  const ls = new Float32Array(nFrames)
  const rs = new Float32Array(nFrames)
  for (let i = 0; i < nFrames; i++) {
    const t = i / sr
    center[i] = 0.12 * Math.sin(2 * Math.PI * 1000 * t)
    lfe[i] = 0.9 * Math.sin(2 * Math.PI * 60 * t) // 强 LFE 信号
    ls[i] = 0.1 * Math.sin(2 * Math.PI * 800 * t)
    rs[i] = 0.1 * Math.sin(2 * Math.PI * 1200 * t)
  }
  const ch6 = [left, right, center, lfe, ls, rs]
  const multiSync = measureLufsFromChannels(ch6, sr)
  const multiAsync = await measureLufsFromChannelsAsync(ch6, sr, chunkFrames)
  assert.ok(multiSync !== null)
  assert.deepEqual(multiAsync, multiSync)

  // LFE 通道置零后 LUFS 必须完全不变，而峰值应随强 LFE 移除而下降
  const ch6SilentLfe = [left, right, center, new Float32Array(nFrames), ls, rs]
  const multiNoLfe = measureLufsFromChannels(ch6SilentLfe, sr)
  assert.equal(multiNoLfe.lufs, multiSync.lufs)
  assert.ok(multiSync.peakDb > multiNoLfe.peakDb, `LFE peak (${multiSync.peakDb}) should exceed non-LFE peak (${multiNoLfe.peakDb})`)
})

test('computeGainFromLoudness & replayGainToLufs：峰值防削波保护、预设与手动叠加', () => {
  // 极响曲目 -3.1 LUFS / +1.0 dBFS -> -10.9 dB
  const loudTrack = computeGainFromLoudness({ enabled: true, preset: 'standard', lufs: -3.1, peakDb: 1.0 })
  assert.equal(loudTrack.autoDb, -10.9)
  assert.equal(loudTrack.totalDb, -10.9)
  assert.equal(loudTrack.measured, true)

  // 偏轻高动态余量 -20.0 LUFS / -6.9 dBFS -> 完整 +6.0 dB（上限 -1 - (-6.9) + 2 = 7.9 > 6.0）
  const quietHighHeadroom = computeGainFromLoudness({ enabled: true, preset: 'standard', lufs: -20.0, peakDb: -6.9 })
  assert.equal(quietHighHeadroom.autoDb, 6.0)
  assert.equal(quietHighHeadroom.totalDb, 6.0)

  // 偏轻低动态余量 -18.0 LUFS / -0.5 dBFS -> 受峰值保护限制在 +2.0 dB（防止抽吸失真）
  const quietLowHeadroom = computeGainFromLoudness({ enabled: true, preset: 'standard', lufs: -18.0, peakDb: -0.5 })
  assert.equal(quietLowHeadroom.autoDb, 2.0)

  // 预设 night (-2.5) / boost (+2.0) 与单曲微调、总开关关闭
  assert.equal(computeGainFromLoudness({ enabled: true, preset: 'night', lufs: -14.0, peakDb: -1.0 }).totalDb, -2.5)
  assert.equal(computeGainFromLoudness({ enabled: true, preset: 'boost', lufs: -20.0, peakDb: -10.0, userTrackGainDb: 1.0 }).totalDb, 9.0)
  assert.equal(computeGainFromLoudness({ enabled: false, preset: 'standard', lufs: -5.0, peakDb: 0.0, userTrackGainDb: 2.5 }).totalDb, 2.5)

  // ReplayGain (-18 LUFS 基准) -> 真实 LUFS
  assert.equal(replayGainToLufs(-6.0), -12.0)
  assert.equal(computeGainFromLoudness({ enabled: true, preset: 'standard', lufs: replayGainToLufs(-6.0) }).autoDb, -2.0)
})

