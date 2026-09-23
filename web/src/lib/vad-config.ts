/**
 * Runtime‑tunable Jev VAD knobs. A tiny external store so the pure turn
 * machine, the mic gate and the React panel all read the same live values.
 * Persisted to localStorage; changes apply on the next event, mid‑call.
 */

export type VadConfig = {
  // ── Acoustic gate ──
  /** Sustained energy before opening the turn (ms). */
  speechHoldMs: number
  /** Gate = noiseFloor × factor while the agent is quiet. */
  snrGateFactorIdle: number
  /** Gate factor while the agent is speaking (TTS echo). */
  snrGateFactorAgent: number
  /** Ignore onsets this long after the agent starts talking (ms). */
  agentRefractoryMs: number
  /** Drop obvious single impulsive bursts locally. */
  impulsiveFilter: boolean

  // ── Turn timing ──
  /** No text this long after opening → false open (ms). */
  emptyTurnMs: number
  /** Coalesce transcript partials before judging (ms). */
  judgeDebounceMs: number
  /** Debounce while the agent is talking (barge‑in) — keep near 0. */
  bargeInDebounceMs: number
  /** Mic quiet required after a "complete" verdict (ms, scaled by confidence). */
  eosConfirmQuietMinMs: number
  eosConfirmQuietMaxMs: number
  /** Re‑check cadence when "not yet" (ms, scaled by distance to threshold). */
  eosWaitMinMs: number
  eosWaitMaxMs: number
  /** Hard silence caps (ms). */
  eosMaxSilenceMs: number
  eosMaxSilenceHoldingMs: number
  /** holding_floor at or above this → patient mode. */
  holdingFloorMin: number

  // ── Jev thresholds (sent with every judgeTurn request) ──
  eosThreshold: number
  /** turn_complete bar relaxes from eosThreshold down to this floor as mic silence grows. */
  eosThresholdFloor: number
  /** Silence (ms) at which the bar reaches the floor. */
  eosDecayMs: number
  addresseeThreshold: number
  bargeInThreshold: number
  /** Gate EoS on addressed_to_agent (side‑talk hold). */
  addresseeGate: boolean
  /** Require Jev taking_floor for barge‑in (off = any words interrupt). */
  semanticBargeIn: boolean
}

export const DEFAULT_CONFIG: VadConfig = {
  speechHoldMs: 110,
  snrGateFactorIdle: 3,
  snrGateFactorAgent: 5,
  agentRefractoryMs: 350,
  impulsiveFilter: true,

  emptyTurnMs: 4000,
  judgeDebounceMs: 150,
  bargeInDebounceMs: 0,
  eosConfirmQuietMinMs: 350,
  eosConfirmQuietMaxMs: 1000,
  eosWaitMinMs: 700,
  eosWaitMaxMs: 2500,
  eosMaxSilenceMs: 5000,
  eosMaxSilenceHoldingMs: 12000,
  holdingFloorMin: 0.5,

  eosThreshold: 0.72,
  eosThresholdFloor: 0.55,
  eosDecayMs: 3000,
  addresseeThreshold: 0.5,
  bargeInThreshold: 0.5,
  addresseeGate: true,
  semanticBargeIn: true,
}

type Meta = {
  label: string
  group: 'Gate' | 'Timing' | 'Judgment'
  min: number
  max: number
  step: number
  unit?: string
  hint: string
}

/** Slider metadata for numeric knobs (booleans render as toggles). */
export const CONFIG_META: Record<
  Exclude<keyof VadConfig, 'impulsiveFilter' | 'addresseeGate' | 'semanticBargeIn'>,
  Meta
> = {
  speechHoldMs: {
    label: 'hold',
    group: 'Gate',
    min: 40,
    max: 400,
    step: 10,
    unit: 'ms',
    hint: 'Energy sustained before manualSOS. Lower = less clipping, more false opens.',
  },
  snrGateFactorIdle: {
    label: 'gate ×floor',
    group: 'Gate',
    min: 1.5,
    max: 8,
    step: 0.5,
    hint: 'How far above the noise floor counts as voice while the agent is quiet.',
  },
  snrGateFactorAgent: {
    label: 'gate ×floor (agent talking)',
    group: 'Gate',
    min: 2,
    max: 12,
    step: 0.5,
    hint: 'Stricter gate while the agent speaks, to reject TTS echo.',
  },
  agentRefractoryMs: {
    label: 'agent refractory',
    group: 'Gate',
    min: 0,
    max: 1500,
    step: 50,
    unit: 'ms',
    hint: 'Ignore onsets right after the agent starts talking.',
  },

  emptyTurnMs: {
    label: 'empty turn',
    group: 'Timing',
    min: 1000,
    max: 10000,
    step: 250,
    unit: 'ms',
    hint: 'No text this long after opening → false open (turn stays open, no EoS).',
  },
  judgeDebounceMs: {
    label: 'judge debounce',
    group: 'Timing',
    min: 0,
    max: 800,
    step: 25,
    unit: 'ms',
    hint: 'Coalesce transcript partials before asking Jev. Higher = fewer calls.',
  },
  bargeInDebounceMs: {
    label: 'barge-in debounce',
    group: 'Timing',
    min: 0,
    max: 400,
    step: 25,
    unit: 'ms',
    hint: 'Debounce while the agent is talking. 0 = judge every partial immediately; in-flight judgments are never cancelled during barge-in.',
  },
  eosConfirmQuietMinMs: {
    label: 'confirm quiet min',
    group: 'Timing',
    min: 0,
    max: 1500,
    step: 50,
    unit: 'ms',
    hint: "Mic quiet required after a confident 'complete'.",
  },
  eosConfirmQuietMaxMs: {
    label: 'confirm quiet max',
    group: 'Timing',
    min: 200,
    max: 3000,
    step: 50,
    unit: 'ms',
    hint: 'Mic quiet required after a barely‑complete verdict.',
  },
  eosWaitMinMs: {
    label: 're-check min',
    group: 'Timing',
    min: 200,
    max: 3000,
    step: 50,
    unit: 'ms',
    hint: 'Silence before re‑judging when Jev was nearly convinced.',
  },
  eosWaitMaxMs: {
    label: 're-check max',
    group: 'Timing',
    min: 500,
    max: 6000,
    step: 100,
    unit: 'ms',
    hint: 'Silence before re‑judging when Jev was far from convinced.',
  },
  eosMaxSilenceMs: {
    label: 'silence cap',
    group: 'Timing',
    min: 1000,
    max: 15000,
    step: 250,
    unit: 'ms',
    hint: 'Close the turn regardless after this much mic silence.',
  },
  eosMaxSilenceHoldingMs: {
    label: 'silence cap (thinking)',
    group: 'Timing',
    min: 2000,
    max: 30000,
    step: 500,
    unit: 'ms',
    hint: 'Cap when the user asked for time in words.',
  },
  holdingFloorMin: {
    label: 'holding floor ≥',
    group: 'Timing',
    min: 0.1,
    max: 0.9,
    step: 0.05,
    hint: 'holding_floor score that switches to patient mode.',
  },

  eosThreshold: {
    label: 'complete ≥',
    group: 'Judgment',
    min: 0.3,
    max: 0.95,
    step: 0.01,
    hint: 'turn_complete needed to hand over the floor with no silence yet.',
  },
  eosThresholdFloor: {
    label: 'complete ≥ (after silence)',
    group: 'Judgment',
    min: 0.2,
    max: 0.95,
    step: 0.01,
    hint: "The bar relaxes linearly to this value as mic silence grows. Set equal to 'complete ≥' to disable.",
  },
  eosDecayMs: {
    label: 'relax over',
    group: 'Judgment',
    min: 500,
    max: 8000,
    step: 250,
    unit: 'ms',
    hint: 'Mic silence at which the bar reaches its floor.',
  },
  addresseeThreshold: {
    label: 'to agent ≥',
    group: 'Judgment',
    min: 0.05,
    max: 0.95,
    step: 0.05,
    hint: 'addressed_to_agent below this → side‑talk, hold.',
  },
  bargeInThreshold: {
    label: 'interrupting ≥',
    group: 'Judgment',
    min: 0.1,
    max: 0.95,
    step: 0.05,
    hint: 'taking_floor needed to cut the agent off.',
  },
}

const STORAGE_KEY = 'jevvad.config.v1'

type Listener = (cfg: VadConfig) => void

let current: VadConfig = { ...DEFAULT_CONFIG }
const listeners = new Set<Listener>()
let loaded = false

function load(): void {
  if (loaded || typeof window === 'undefined') return
  loaded = true
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Partial<VadConfig>
    current = sanitize({ ...DEFAULT_CONFIG, ...parsed })
  } catch {
    // ignore corrupt storage
  }
}

function sanitize(cfg: VadConfig): VadConfig {
  const out = { ...cfg }
  for (const key of Object.keys(CONFIG_META) as (keyof typeof CONFIG_META)[]) {
    const m = CONFIG_META[key]
    const v = Number(out[key])
    out[key] = Number.isFinite(v) ? Math.min(m.max, Math.max(m.min, v)) : DEFAULT_CONFIG[key]
  }
  if (out.eosConfirmQuietMaxMs < out.eosConfirmQuietMinMs) out.eosConfirmQuietMaxMs = out.eosConfirmQuietMinMs
  if (out.eosWaitMaxMs < out.eosWaitMinMs) out.eosWaitMaxMs = out.eosWaitMinMs
  if (out.eosMaxSilenceHoldingMs < out.eosMaxSilenceMs) out.eosMaxSilenceHoldingMs = out.eosMaxSilenceMs
  if (out.eosThresholdFloor > out.eosThreshold) out.eosThresholdFloor = out.eosThreshold
  return out
}

export function getConfig(): VadConfig {
  load()
  return current
}

export function setConfig(patch: Partial<VadConfig>): VadConfig {
  load()
  current = sanitize({ ...current, ...patch })
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current))
  } catch {}
  for (const l of listeners) l(current)
  return current
}

export function resetConfig(): VadConfig {
  return setConfig({ ...DEFAULT_CONFIG })
}

export function subscribeConfig(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
