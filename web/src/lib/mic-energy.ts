/**
 * Client-side acoustic gate for the Jev VAD VAD ("open fast, decide late").
 *
 * This is deliberately dumb. It does NOT decide whether a sound is speech; the
 * streaming STT is a far better speech/non-speech classifier (a cough yields
 * no text). The gate only decides *when to look*: track the room noise floor,
 * gate on SNR (not absolute level), and once energy has been sustained for
 * `speechHoldMs`, nominate an onset — unless the window is an obviously
 * impulsive burst (click / thump / single cough spike), which we drop locally.
 *
 * The onset opens the Agora turn (manualSOS) immediately. Audio before
 * manualSOS never reaches the STT, so every ms spent here clips the user's
 * first word: keep the hold short.
 */

import type { VadConfig } from './vad-config'

export type MicOnsetFeatures = {
  /** Length of the analysed onset window. */
  durationMs: number
  /** Running noise-floor RMS estimate (linear, 0..1). */
  noiseFloorRms: number
  meanRms: number
  peakRms: number
  /** 20*log10(meanRms / noiseFloorRms). */
  snrDb: number
  /** Fraction of frames in the window above the gate (1 = no dips). */
  continuity: number
  /** Envelope coefficient of variation (std/mean). Speech is modulated. */
  envelopeCv: number
  /** Where the peak sits in the window, 0 = start, 1 = end. */
  peakPosition: number
  /** mean(last third) / mean(first third). Coughs decay fast (<0.5). */
  decayRatio: number
  /** Local maxima in the smoothed envelope (syllable-like pulses). */
  syllablePeaks: number
  /** Mean zero-crossing rate (crossings per sample). */
  zcr: number
  /** Energy share in 300–3400 Hz. */
  speechBandRatio: number
  /** 0 = harmonic/tonal, 1 = white-noise-like. */
  spectralFlatness: number
}

export type MicGateMode = 'idle' | 'agentSpeaking'

export type MicOnset = {
  features: MicOnsetFeatures
  mode: MicGateMode
  /** True when the local impulsive-burst filter would have rejected this. */
  impulsive: boolean
}

export type MicEnergyHandle = {
  stop: () => void
  /** Re-enable onset nomination (call after a turn closes or a reject). */
  arm: () => void
  /** Disable onset nomination (turn is open; nothing to nominate). */
  disarm: () => void
  /**
   * "agentSpeaking" raises the SNR gate (TTS echo residue sits close to the
   * floor) and adds a short refractory window when entered.
   */
  setMode: (mode: MicGateMode) => void
  /**
   * ms since the mic last had energy above the gate. Tracked even while
   * disarmed, so "mmm…" thinking sounds the ASR never transcribes still count
   * as the user holding the floor.
   */
  quietForMs: () => number
  /** Current noise floor / level for diagnostics. */
  levels: () => { rms: number; noiseFloorRms: number; snrDb: number }
}

/** Absolute floor so a dead-silent room can't nominate on -60 dB rustle. */
const ABS_MIN_RMS = 0.006
/** Short dips between syllables should not reset the streak. */
const DIP_GRACE_MS = 60

/** Live knobs: hold, gate factors, refractory, impulsive filter (see vad-config). */
export type MicGateConfig = Pick<
  VadConfig,
  'speechHoldMs' | 'snrGateFactorIdle' | 'snrGateFactorAgent' | 'agentRefractoryMs' | 'impulsiveFilter'
>

const FFT_SIZE = 1024

type Frame = {
  t: number
  rms: number
  zcr: number
  pSpeech: number
  pTotal: number
  flatness: number
}

/** Obvious single impulsive burst: peaks early, dies out, gappy. */
export function isImpulsiveBurst(f: MicOnsetFeatures): boolean {
  return f.peakPosition < 0.35 && f.decayRatio < 0.3 && f.continuity < 0.6
}

export function watchMicEnergy(
  track: MediaStreamTrack,
  onOnset: (onset: MicOnset) => void,
  getConfig: () => MicGateConfig,
): MicEnergyHandle {
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const ctx = new AudioCtx()
  const stream = new MediaStream([track])
  const source = ctx.createMediaStreamSource(stream)
  const analyser = ctx.createAnalyser()
  analyser.fftSize = FFT_SIZE
  analyser.smoothingTimeConstant = 0
  source.connect(analyser)

  const time = new Float32Array(analyser.fftSize)
  const freq = new Float32Array(analyser.frequencyBinCount)
  const binHz = ctx.sampleRate / analyser.fftSize

  let noiseFloor = 0.01
  let armed = true
  let stopped = false
  let raf = 0
  let mode: MicGateMode = 'idle'
  let refractoryUntil = 0

  let aboveSince: number | null = null
  let lastAbove = 0
  let lastVoiceAt = performance.now()
  let lastRms = 0
  let frames: Frame[] = []

  const reset = () => {
    aboveSince = null
    frames = []
  }

  const gateFactor = () => {
    const cfg = getConfig()
    return mode === 'agentSpeaking' ? cfg.snrGateFactorAgent : cfg.snrGateFactorIdle
  }

  const analyseFrame = (now: number): Frame => {
    analyser.getFloatTimeDomainData(time)
    analyser.getFloatFrequencyData(freq)

    let sum = 0
    let crossings = 0
    for (let i = 0; i < time.length; i += 1) {
      const v = time[i]
      sum += v * v
      if (i > 0 && v >= 0 !== time[i - 1] >= 0) crossings += 1
    }
    const rms = Math.sqrt(sum / time.length)
    const zcr = crossings / time.length

    let pTotal = 0
    let pSpeech = 0
    let logSum = 0
    let n = 0
    for (let i = 1; i < freq.length; i += 1) {
      const hz = i * binHz
      if (hz > 8000) break
      const db = freq[i]
      if (!Number.isFinite(db)) continue
      const p = 10 ** (db / 10)
      pTotal += p
      logSum += Math.log(p + 1e-12)
      n += 1
      if (hz >= 300 && hz <= 3400) pSpeech += p
    }
    const flatness = n > 0 && pTotal > 0 ? Math.exp(logSum / n) / (pTotal / n) : 1

    return {
      t: now,
      rms,
      zcr,
      pSpeech,
      pTotal,
      flatness: Math.min(1, Math.max(0, flatness)),
    }
  }

  const summarise = (win: Frame[], floor: number): MicOnsetFeatures => {
    const n = win.length
    const rmsArr = win.map((f) => f.rms)
    const durationMs = win[n - 1].t - win[0].t || 1
    const meanRms = rmsArr.reduce((a, b) => a + b, 0) / n
    let peakRms = 0
    let peakIdx = 0
    rmsArr.forEach((r, i) => {
      if (r > peakRms) {
        peakRms = r
        peakIdx = i
      }
    })
    const variance = rmsArr.reduce((a, r) => a + (r - meanRms) ** 2, 0) / n
    const envelopeCv = meanRms > 0 ? Math.sqrt(variance) / meanRms : 0

    const gate = Math.max(ABS_MIN_RMS, floor * gateFactor())
    const continuity = rmsArr.filter((r) => r >= gate).length / n

    const third = Math.max(1, Math.floor(n / 3))
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length
    const first = mean(rmsArr.slice(0, third))
    const last = mean(rmsArr.slice(n - third))
    const decayRatio = first > 0 ? last / first : 1

    const smooth = rmsArr.map((_, i) => {
      const a = rmsArr[Math.max(0, i - 1)]
      const b = rmsArr[i]
      const c = rmsArr[Math.min(n - 1, i + 1)]
      return (a + b + c) / 3
    })
    let syllablePeaks = 0
    let lastPeak = -10
    for (let i = 1; i < n - 1; i += 1) {
      if (smooth[i] > smooth[i - 1] && smooth[i] >= smooth[i + 1] && smooth[i] > peakRms * 0.35 && i - lastPeak >= 2) {
        syllablePeaks += 1
        lastPeak = i
      }
    }

    const totalP = win.reduce((a, f) => a + f.pTotal, 0) || 1
    const speechBandRatio = win.reduce((a, f) => a + f.pSpeech, 0) / totalP
    const spectralFlatness = mean(win.map((f) => f.flatness))
    const zcr = mean(win.map((f) => f.zcr))
    const snrDb = 20 * Math.log10(Math.max(meanRms, 1e-6) / Math.max(floor, 1e-6))

    return {
      durationMs,
      noiseFloorRms: floor,
      meanRms,
      peakRms,
      snrDb,
      continuity,
      envelopeCv,
      peakPosition: n > 1 ? peakIdx / (n - 1) : 0,
      decayRatio,
      syllablePeaks,
      zcr,
      speechBandRatio,
      spectralFlatness,
    }
  }

  const tick = () => {
    if (stopped) return
    const now = performance.now()
    const frame = analyseFrame(now)
    const { rms } = frame
    lastRms = rms

    // Noise floor: fast attack downward, very slow upward. Never learn the
    // floor upward while disarmed (turn open → the user is probably talking).
    if (rms < noiseFloor) {
      noiseFloor = noiseFloor * 0.7 + rms * 0.3
    } else if (armed && aboveSince == null) {
      noiseFloor += (rms - noiseFloor) * 0.002
    }
    noiseFloor = Math.max(noiseFloor, 0.0005)

    const gate = Math.max(ABS_MIN_RMS, noiseFloor * gateFactor())
    if (rms >= gate) lastVoiceAt = now

    if (!armed || now < refractoryUntil) {
      raf = requestAnimationFrame(tick)
      return
    }

    if (rms >= gate) {
      if (aboveSince == null) aboveSince = now
      lastAbove = now
      frames.push(frame)
    } else if (aboveSince != null) {
      if (now - lastAbove <= DIP_GRACE_MS) {
        frames.push(frame) // brief dip inside a streak — keep it
      } else {
        reset()
      }
    }

    const cfg = getConfig()
    if (aboveSince != null && now - aboveSince >= cfg.speechHoldMs && frames.length >= 3) {
      const features = summarise(frames, noiseFloor)
      const impulsive = cfg.impulsiveFilter && isImpulsiveBurst(features)
      reset()
      if (impulsive) {
        // Drop locally; keep scanning. Nothing was clipped — the sound
        // already died out.
        raf = requestAnimationFrame(tick)
        return
      }
      armed = false
      onOnset({ features, mode, impulsive })
    }

    raf = requestAnimationFrame(tick)
  }

  void ctx.resume().then(() => {
    if (!stopped) raf = requestAnimationFrame(tick)
  })

  return {
    arm: () => {
      armed = true
      reset()
    },
    disarm: () => {
      armed = false
      reset()
    },
    setMode: (next) => {
      if (next === mode) return
      mode = next
      if (next === 'agentSpeaking') {
        refractoryUntil = performance.now() + getConfig().agentRefractoryMs
        reset()
      }
    },
    quietForMs: () => performance.now() - lastVoiceAt,
    levels: () => ({
      rms: lastRms,
      noiseFloorRms: noiseFloor,
      snrDb: 20 * Math.log10(Math.max(lastRms, 1e-6) / Math.max(noiseFloor, 1e-6)),
    }),
    stop: () => {
      stopped = true
      cancelAnimationFrame(raf)
      try {
        source.disconnect()
      } catch {}
      void ctx.close().catch(() => {})
    },
  }
}
