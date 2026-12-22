/**
 * ITU-R BS.1770-4 (K-weighted Gated LUFS) 响度测算与峰值防削波增益计算
 * 桌面渲染层 / Node 主进程与单测 / Android WebView 共用同一份 UMD 实现
 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.MusicPlayLufs = factory()
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  const DEFAULT_TARGET_LUFS = -14.0
  const PRESET_OFFSETS = { standard: 0, night: -2.5, boost: 2.0 }
  const MIN_AUTO_GAIN_DB = -14.0
  const MAX_AUTO_GAIN_DB = 9.0
  const MIN_TOTAL_GAIN_DB = -15.0
  const MAX_TOTAL_GAIN_DB = 15.0
  const LIMITER_CEILING_DB = -1.0
  const MAX_LIMITER_DRIVE_DB = 2.0

  // 绝对门限 -70.0 LUFS 对应的线性加权能量阈值 10^((-70 + 0.691) / 10)
  const ABS_GATE_POWER = Math.pow(10, (-70.0 + 0.691) / 10.0)

  function round1(v) {
    return Math.round(v * 10) / 10
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v
  }

  /**
   * 按任意采样率通过双线性变换生成 ITU-R BS.1770-4 两级 K-weighting Biquad 系数
   * @param {number} sampleRate
   */
  function designKWeightingCoeffs(sampleRate) {
    const fs = (Number.isFinite(sampleRate) && sampleRate >= 8000) ? Number(sampleRate) : 48000

    // Stage 1: High-shelf pre-filter (head acoustics model)
    const db = 3.999843853973347
    const f0Shelf = 1681.974450955533
    const qShelf = 0.7071752369554196
    const k1 = Math.tan(Math.PI * f0Shelf / fs)
    const vh = Math.pow(10, db / 20)
    const vb = Math.pow(vh, 0.4996667741545416)
    const a0Shelf = 1 + k1 / qShelf + k1 * k1
    const s1 = {
      b0: (vh + (vb * k1) / qShelf + k1 * k1) / a0Shelf,
      b1: (2 * (k1 * k1 - vh)) / a0Shelf,
      b2: (vh - (vb * k1) / qShelf + k1 * k1) / a0Shelf,
      a1: (2 * (k1 * k1 - 1)) / a0Shelf,
      a2: (1 - k1 / qShelf + k1 * k1) / a0Shelf,
    }

    // Stage 2: RLB high-pass weighting filter
    const f0Hp = 38.13547087602444
    const qHp = 0.5003270373238773
    const k2 = Math.tan(Math.PI * f0Hp / fs)
    const a0Hp = 1 + k2 / qHp + k2 * k2
    const s2 = {
      b0: 1 / a0Hp,
      b1: -2 / a0Hp,
      b2: 1 / a0Hp,
      a1: (2 * (k2 * k2 - 1)) / a0Hp,
      a2: (1 - k2 / qHp + k2 * k2) / a0Hp,
    }

    return { sampleRate: fs, s1, s2 }
  }

  function channelWeightsFor(nch) {
    if (nch === 1) return [2.0]
    if (nch === 2) return [1.0, 1.0]
    const w = new Array(nch)
    for (let ch = 0; ch < nch; ch++) {
      if (ch <= 2) w[ch] = 1.0
      else if (ch === 3 && nch >= 6) w[ch] = 0.0 // LFE
      else w[ch] = 1.41
    }
    return w
  }

  function createMeasurementState(channels, sampleRate) {
    if (!Array.isArray(channels) || !channels.length) return null
    const nch = channels.length
    let nFrames = Infinity
    for (let ch = 0; ch < nch; ch++) {
      const arr = channels[ch]
      if (!arr || typeof arr.length !== 'number' || arr.length <= 0) return null
      if (arr.length < nFrames) nFrames = arr.length
    }
    if (!Number.isFinite(nFrames) || nFrames <= 0) return null

    const fs = (Number.isFinite(sampleRate) && sampleRate >= 8000) ? Number(sampleRate) : 48000
    const coeffs = designKWeightingCoeffs(fs)
    const hop = Math.max(1, Math.round(fs * 0.1))
    const weights = channelWeightsFor(nch)

    // 每声道两级 Direct Form II Transposed 状态：z1a, z1b, z2a, z2b
    const z1a = new Float64Array(nch)
    const z1b = new Float64Array(nch)
    const z2a = new Float64Array(nch)
    const z2b = new Float64Array(nch)

    return {
      channels,
      nch,
      nFrames,
      fs,
      coeffs,
      hop,
      weights,
      z1a,
      z1b,
      z2a,
      z2b,
      subEnergies: [],
      blockSum: 0,
      blockCount: 0,
      totalWeightedEnergy: 0,
      totalFrames: 0,
      maxAbs: 0,
    }
  }

  function processFrameRange(st, startFrame, endFrame) {
    const {
      channels, nch, coeffs, hop, weights,
      z1a, z1b, z2a, z2b, subEnergies,
    } = st
    const { s1, s2 } = coeffs
    const s1b0 = s1.b0, s1b1 = s1.b1, s1b2 = s1.b2, s1a1 = s1.a1, s1a2 = s1.a2
    const s2b0 = s2.b0, s2b1 = s2.b1, s2b2 = s2.b2, s2a1 = s2.a1, s2a2 = s2.a2

    let blockSum = st.blockSum
    let blockCount = st.blockCount
    let totalWeightedEnergy = st.totalWeightedEnergy
    let maxAbs = st.maxAbs

    if (nch === 2) {
      const ch0 = channels[0]
      const ch1 = channels[1]
      let z1a0 = z1a[0], z1b0 = z1b[0], z2a0 = z2a[0], z2b0 = z2b[0]
      let z1a1 = z1a[1], z1b1 = z1b[1], z2a1 = z2a[1], z2b1 = z2b[1]

      for (let i = startFrame; i < endFrame; i++) {
        const x0 = ch0[i]
        const ax0 = x0 < 0 ? -x0 : x0
        if (ax0 > maxAbs) maxAbs = ax0

        // Channel 0 Stage 1 & Stage 2 DF-II-T
        const y10 = s1b0 * x0 + z1a0
        z1a0 = s1b1 * x0 - s1a1 * y10 + z1b0
        z1b0 = s1b2 * x0 - s1a2 * y10
        const y20 = s2b0 * y10 + z2a0
        z2a0 = s2b1 * y10 - s2a1 * y20 + z2b0
        z2b0 = s2b2 * y10 - s2a2 * y20

        const x1 = ch1[i]
        const ax1 = x1 < 0 ? -x1 : x1
        if (ax1 > maxAbs) maxAbs = ax1

        // Channel 1 Stage 1 & Stage 2 DF-II-T
        const y11 = s1b0 * x1 + z1a1
        z1a1 = s1b1 * x1 - s1a1 * y11 + z1b1
        z1b1 = s1b2 * x1 - s1a2 * y11
        const y21 = s2b0 * y11 + z2a1
        z2a1 = s2b1 * y11 - s2a1 * y21 + z2b1
        z2b1 = s2b2 * y11 - s2a2 * y21

        const framePower = y20 * y20 + y21 * y21
        blockSum += framePower
        blockCount++
        totalWeightedEnergy += framePower

        if (blockCount === hop) {
          subEnergies.push(blockSum / hop)
          blockSum = 0
          blockCount = 0
        }
      }

      z1a[0] = z1a0; z1b[0] = z1b0; z2a[0] = z2a0; z2b[0] = z2b0
      z1a[1] = z1a1; z1b[1] = z1b1; z2a[1] = z2a1; z2b[1] = z2b1
    } else if (nch === 1) {
      const ch0 = channels[0]
      let z1a0 = z1a[0], z1b0 = z1b[0], z2a0 = z2a[0], z2b0 = z2b[0]

      for (let i = startFrame; i < endFrame; i++) {
        const x0 = ch0[i]
        const ax0 = x0 < 0 ? -x0 : x0
        if (ax0 > maxAbs) maxAbs = ax0

        // Channel 0 Stage 1 & Stage 2 DF-II-T
        const y10 = s1b0 * x0 + z1a0
        z1a0 = s1b1 * x0 - s1a1 * y10 + z1b0
        z1b0 = s1b2 * x0 - s1a2 * y10
        const y20 = s2b0 * y10 + z2a0
        z2a0 = s2b1 * y10 - s2a1 * y20 + z2b0
        z2b0 = s2b2 * y10 - s2a2 * y20

        const framePower = 2.0 * y20 * y20
        blockSum += framePower
        blockCount++
        totalWeightedEnergy += framePower

        if (blockCount === hop) {
          subEnergies.push(blockSum / hop)
          blockSum = 0
          blockCount = 0
        }
      }

      z1a[0] = z1a0; z1b[0] = z1b0; z2a[0] = z2a0; z2b[0] = z2b0
    } else {
      for (let i = startFrame; i < endFrame; i++) {
        let framePower = 0
        for (let ch = 0; ch < nch; ch++) {
          const x = channels[ch][i]
          const ax = x < 0 ? -x : x
          if (ax > maxAbs) maxAbs = ax
          const w = weights[ch]
          if (w === 0) continue

          // Stage 1 DF-II-T
          const y1 = s1b0 * x + z1a[ch]
          z1a[ch] = s1b1 * x - s1a1 * y1 + z1b[ch]
          z1b[ch] = s1b2 * x - s1a2 * y1

          // Stage 2 DF-II-T
          const y2 = s2b0 * y1 + z2a[ch]
          z2a[ch] = s2b1 * y1 - s2a1 * y2 + z2b[ch]
          z2b[ch] = s2b2 * y1 - s2a2 * y2

          framePower += w * y2 * y2
        }

        blockSum += framePower
        blockCount++
        totalWeightedEnergy += framePower

        if (blockCount === hop) {
          subEnergies.push(blockSum / hop)
          blockSum = 0
          blockCount = 0
        }
      }
    }

    st.blockSum = blockSum
    st.blockCount = blockCount
    st.totalWeightedEnergy = totalWeightedEnergy
    st.totalFrames += (endFrame - startFrame)
    st.maxAbs = maxAbs
  }

  function finalizeMeasurement(st) {
    if (!st || st.totalFrames <= 0) return null
    const sub = st.subEnergies
    const peakDb = st.maxAbs > 1e-6 ? 20 * Math.log10(st.maxAbs) : -120.0

    let meanPower = 0
    if (sub.length >= 4) {
      const blocks = []
      let absSum = 0
      let absCnt = 0
      for (let j = 0; j <= sub.length - 4; j++) {
        const z = 0.25 * (sub[j] + sub[j + 1] + sub[j + 2] + sub[j + 3])
        if (z > ABS_GATE_POWER) {
          blocks.push(z)
          absSum += z
          absCnt++
        }
      }
      if (absCnt === 0) return null
      const zAbs = absSum / absCnt
      const relThreshold = Math.pow(10, ((-0.691 + 10 * Math.log10(zAbs)) - 10.0 + 0.691) / 10.0)
      let relSum = 0
      let relCnt = 0
      for (let k = 0; k < blocks.length; k++) {
        if (blocks[k] > relThreshold) {
          relSum += blocks[k]
          relCnt++
        }
      }
      if (relCnt === 0) return null
      meanPower = relSum / relCnt
    } else {
      const fallbackPower = st.totalWeightedEnergy / st.totalFrames
      if (!(fallbackPower > ABS_GATE_POWER)) return null
      meanPower = fallbackPower
    }

    if (!(meanPower > 0) || !Number.isFinite(meanPower)) return null
    const lufs = -0.691 + 10 * Math.log10(meanPower)
    if (!Number.isFinite(lufs)) return null

    return {
      lufs: round1(lufs),
      peakDb: round1(peakDb),
    }
  }

  /**
   * 同步测算解码后多声道 Float32 PCM 的综合响度（LUFS）与采样峰值（dBFS）
   */
  function measureLufsFromChannels(channels, sampleRate) {
    const st = createMeasurementState(channels, sampleRate)
    if (!st) return null
    processFrameRange(st, 0, st.nFrames)
    return finalizeMeasurement(st)
  }

  /**
   * 分块异步测算多声道 Float32 PCM 的综合响度与采样峰值，每块之间让出事件循环
   */
  async function measureLufsFromChannelsAsync(channels, sampleRate, chunkFrames) {
    const st = createMeasurementState(channels, sampleRate)
    if (!st) return null
    const step = (Number.isFinite(chunkFrames) && chunkFrames > 0) ? Math.floor(chunkFrames) : 661500
    for (let pos = 0; pos < st.nFrames; pos += step) {
      const end = Math.min(st.nFrames, pos + step)
      processFrameRange(st, pos, end)
      if (end < st.nFrames) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }
    return finalizeMeasurement(st)
  }

  /**
   * 将 ReplayGain 增益（基准 -18 LUFS）换算为真实曲目响度 LUFS
   */
  function replayGainToLufs(rgGainDb) {
    const v = Number(rgGainDb)
    if (!Number.isFinite(v)) return null
    return round1(-18.0 - v)
  }

  /**
   * 统一计算均衡目标增益（含预设、峰值防削波保护与单曲手动微调）
   */
  function computeGainFromLoudness({
    enabled = true,
    preset = 'standard',
    lufs = null,
    peakDb = null,
    autoGainDb = null,
    userTrackGainDb = 0,
  } = {}) {
    const hasLufs = lufs !== null && lufs !== undefined && Number.isFinite(Number(lufs))
    const hasAuto = autoGainDb !== null && autoGainDb !== undefined && Number.isFinite(Number(autoGainDb))
    const hasPeak = peakDb !== null && peakDb !== undefined && Number.isFinite(Number(peakDb))
    const lufsVal = hasLufs ? Number(lufs) : null
    const peakVal = hasPeak ? Number(peakDb) : null
    const manualRaw = Number(userTrackGainDb)
    const manualDb = Number.isFinite(manualRaw) ? round1(manualRaw) : 0
    const presetOff = Object.prototype.hasOwnProperty.call(PRESET_OFFSETS, preset)
      ? PRESET_OFFSETS[preset]
      : 0

    let autoDb = 0
    if (hasLufs) {
      const targetLufs = DEFAULT_TARGET_LUFS + presetOff
      let raw = clamp(targetLufs - lufsVal, MIN_AUTO_GAIN_DB, MAX_AUTO_GAIN_DB)
      if (raw > 0 && hasPeak) {
        const maxSafe = Math.max(0, LIMITER_CEILING_DB - peakVal) + MAX_LIMITER_DRIVE_DB
        raw = Math.min(raw, maxSafe)
      }
      autoDb = round1(raw)
    } else if (hasAuto) {
      let raw = clamp(Number(autoGainDb) + presetOff, MIN_AUTO_GAIN_DB, MAX_AUTO_GAIN_DB)
      if (raw > 0 && hasPeak) {
        const maxSafe = Math.max(0, LIMITER_CEILING_DB - peakVal) + MAX_LIMITER_DRIVE_DB
        raw = Math.min(raw, maxSafe)
      }
      autoDb = round1(raw)
    }

    const totalRaw = enabled ? (autoDb + manualDb) : manualDb
    const totalDb = round1(clamp(totalRaw, MIN_TOTAL_GAIN_DB, MAX_TOTAL_GAIN_DB))

    return {
      autoDb,
      manualDb,
      totalDb,
      lufs: hasLufs ? round1(lufsVal) : null,
      peakDb: hasPeak ? round1(peakVal) : null,
      measured: hasLufs || hasAuto,
    }
  }

  return {
    DEFAULT_TARGET_LUFS,
    PRESET_OFFSETS,
    MIN_AUTO_GAIN_DB,
    MAX_AUTO_GAIN_DB,
    MIN_TOTAL_GAIN_DB,
    MAX_TOTAL_GAIN_DB,
    LIMITER_CEILING_DB,
    MAX_LIMITER_DRIVE_DB,
    designKWeightingCoeffs,
    measureLufsFromChannels,
    measureLufsFromChannelsAsync,
    computeGainFromLoudness,
    replayGainToLufs,
  }
}))
