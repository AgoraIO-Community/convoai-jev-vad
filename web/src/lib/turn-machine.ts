/**
 * Jev VAD turn state machine — pure, framework-free.
 *
 * "Open fast, decide late": the acoustic gate opens the Agora turn immediately;
 * the streaming transcript plus Jev's text judgments decide when to hand the
 * floor to the agent (manualEOS), when a barge-in is real (interrupt), and when
 * to hold (side-talk, backchannels, empty turns).
 *
 * The machine never touches timers, network or the SDK. `dispatch` returns the
 * next state and a list of effects for the host (hook) to execute.
 */

import type { VadConfig } from './vad-config'

export type TurnPhase =
  | 'idle' // agent not connected / no agent state yet
  | 'armed' // waiting for a mic onset
  | 'opening' // manualSOS sent, awaiting server ack
  | 'open_empty' // turn open, no user text yet
  | 'open_text' // text arrived, debounce before judging
  | 'judging' // Jev call in flight
  | 'waiting' // Jev: not complete → re-check after silence
  | 'confirming' // Jev: complete → confirming mic quiet
  | 'hold' // Jev: not addressed / backchannel → no EoS
  | 'ending' // manualEOS sent
  | 'error'

export type HoldReason = 'side-talk' | 'backchannel' | 'false-open'

export type JudgeVerdict = {
  turn_complete: number
  holding_floor: number
  addressed_to_agent: number
  taking_floor: number | null
  should_end: boolean
  should_interrupt: boolean
  thresholds: {
    turn_complete: number
    addressed_to_agent: number
    taking_floor: number
  }
}

export type JudgeRequest = {
  seq: number
  text: string
  silenceMs: number | undefined
  trajectory: { text: string; msAgo: number }[]
  turnElapsedMs: number
  asrFinal: boolean | undefined
  stableWordRatio: number | undefined
  agentState: string | null
  bargeIn: boolean
  /** Silence-relaxed turn_complete bar for this request (see effectiveEosThreshold). */
  eosThreshold: number
}

export type TimerName = 'debounce' | 'recheck' | 'confirm' | 'emptyReap'

export type Effect =
  | { type: 'manualSOS' }
  | { type: 'manualEOS' }
  | { type: 'interrupt' }
  | { type: 'judge'; request: JudgeRequest }
  | { type: 'abortJudge' }
  | { type: 'schedule'; timer: TimerName; ms: number }
  | { type: 'cancelTimers' }
  | { type: 'micArm' }
  | { type: 'micDisarm' }
  | { type: 'micMode'; mode: 'idle' | 'agentSpeaking' }

export type TextSnapshot = {
  turnId: string | number | null
  text: string
  final: boolean | undefined
  stableWordRatio: number | undefined
}

export type Event =
  | { type: 'connected' }
  | { type: 'disconnected' }
  | { type: 'agentState'; state: string | null }
  | { type: 'onset'; now: number; bargeIn: boolean; summary: string }
  | { type: 'sosResult'; ok: boolean; error?: string; now: number }
  | { type: 'text'; now: number; quietMs: number; snapshot: TextSnapshot }
  | { type: 'timer'; timer: TimerName; now: number; quietMs: number }
  | { type: 'judgeResult'; seq: number; now: number; quietMs: number; verdict: JudgeVerdict }
  | { type: 'judgeError'; seq: number; message: string }
  | { type: 'eosResult'; ok: boolean; error?: string }
  | { type: 'serverEos'; reason: string }

export type TurnContext = {
  phase: TurnPhase
  message: string
  holdReason: HoldReason | null
  agentState: string | null
  connected: boolean
  turnOpen: boolean
  /** Latest user utterance seen at any time (baseline for the next turn). */
  lastSeen: TextSnapshot
  /** Utterance that existed when the turn opened — belongs to a previous turn. */
  baseline: TextSnapshot
  /** Current turn text being judged. */
  text: string
  turnId: string | number | null
  asrFinal: boolean | undefined
  stableWordRatio: number | undefined
  turnOpenedAt: number
  textChangedAt: number
  partials: { text: string; at: number }[]
  seq: number
  verdict: JudgeVerdict | null
  /** Turn was opened while the agent was talking. */
  bargeIn: boolean
  interrupted: boolean
  falseOpen: boolean
  /** Pending confirm/recheck parameters. */
  pendingQuietMs: number
  pendingWaitMs: number
}

// ─── Tunables (live values come from vad-config; see CONFIG_META) ────

export const MIN_TRANSCRIPT_CHARS = 2
export const MAX_PARTIALS = 8

export function eosConfirmQuietFor(complete: number, cfg: VadConfig): number {
  const unsure = Math.min(1, Math.max(0, 1 - complete))
  return Math.round(cfg.eosConfirmQuietMinMs + (cfg.eosConfirmQuietMaxMs - cfg.eosConfirmQuietMinMs) * unsure * 2)
}

/**
 * The turn_complete bar Jev's score must clear. Starts at eosThreshold and
 * relaxes linearly to eosThresholdFloor as measured mic silence approaches
 * eosDecayMs: a grammatically complete sentence that Jev scores "probably
 * done" closes after a natural pause instead of waiting for the hard cap.
 */
export function effectiveEosThreshold(quietMs: number | undefined, cfg: VadConfig): number {
  const floor = Math.min(cfg.eosThresholdFloor, cfg.eosThreshold)
  if (!quietMs || quietMs <= 0 || cfg.eosDecayMs <= 0) return cfg.eosThreshold
  const t = Math.min(1, quietMs / cfg.eosDecayMs)
  return Math.round((cfg.eosThreshold - (cfg.eosThreshold - floor) * t) * 1000) / 1000
}

export function eosWaitFor(complete: number, threshold: number, cfg: VadConfig): number {
  const distance = Math.min(1, Math.max(0, (threshold - complete) / threshold))
  return Math.round(cfg.eosWaitMinMs + (cfg.eosWaitMaxMs - cfg.eosWaitMinMs) * distance)
}

export function isAgentReadyForUser(state: string | null): boolean {
  return state === 'listening' || state === 'idle' || state === 'silent'
}

export function isAgentBusy(state: string | null): boolean {
  return state === 'speaking' || state === 'thinking'
}

const EMPTY_SNAPSHOT: TextSnapshot = {
  turnId: null,
  text: '',
  final: undefined,
  stableWordRatio: undefined,
}

export function initialContext(): TurnContext {
  return {
    phase: 'idle',
    message: 'Waiting for the agent',
    holdReason: null,
    agentState: null,
    connected: false,
    turnOpen: false,
    lastSeen: EMPTY_SNAPSHOT,
    baseline: EMPTY_SNAPSHOT,
    text: '',
    turnId: null,
    asrFinal: undefined,
    stableWordRatio: undefined,
    turnOpenedAt: 0,
    textChangedAt: 0,
    partials: [],
    seq: 0,
    verdict: null,
    bargeIn: false,
    interrupted: false,
    falseOpen: false,
    pendingQuietMs: 0,
    pendingWaitMs: 0,
  }
}

type Step = { ctx: TurnContext; effects: Effect[] }

const step = (ctx: TurnContext, effects: Effect[] = []): Step => ({ ctx, effects })

/** Back to listening for the next onset (turn closed, rejected, or reset). */
function rearm(ctx: TurnContext, message: string, extra: Effect[] = []): Step {
  const ready = ctx.connected && ctx.agentState != null
  return step(
    {
      ...ctx,
      phase: ready ? 'armed' : 'idle',
      message,
      holdReason: null,
      turnOpen: false,
      text: '',
      turnId: null,
      asrFinal: undefined,
      stableWordRatio: undefined,
      partials: [],
      verdict: null,
      bargeIn: false,
      interrupted: false,
      falseOpen: false,
      pendingQuietMs: 0,
      pendingWaitMs: 0,
    },
    [{ type: 'cancelTimers' }, { type: 'abortJudge' }, { type: 'micArm' }, ...extra],
  )
}

function fireEos(ctx: TurnContext, message: string): Step {
  return step({ ...ctx, phase: 'ending', message, holdReason: null }, [
    { type: 'cancelTimers' },
    { type: 'abortJudge' },
    { type: 'manualEOS' },
  ])
}

/** Turn opened during agent speech and the agent has not been cut off yet. */
const bargeInPending = (ctx: TurnContext) => ctx.bargeIn && !ctx.interrupted && isAgentBusy(ctx.agentState)

function requestJudge(ctx: TurnContext, now: number, silenceMs: number | undefined, cfg: VadConfig): Step {
  // Last verdict said the user is asking for time → keep the full bar.
  const holding = (ctx.verdict?.holding_floor ?? 0) >= cfg.holdingFloorMin
  const request: JudgeRequest = {
    seq: ctx.seq,
    text: ctx.text,
    silenceMs: silenceMs && silenceMs > 0 ? Math.round(silenceMs) : undefined,
    trajectory: ctx.partials.map((p) => ({ text: p.text, msAgo: Math.round(now - p.at) })),
    turnElapsedMs: Math.round(now - ctx.turnOpenedAt),
    asrFinal: ctx.asrFinal,
    stableWordRatio: ctx.stableWordRatio,
    agentState: ctx.agentState,
    bargeIn: bargeInPending(ctx),
    eosThreshold: holding ? cfg.eosThreshold : effectiveEosThreshold(silenceMs, cfg),
  }
  return step(
    {
      ...ctx,
      phase: 'judging',
      message: silenceMs ? `${ctx.text}  (quiet ${Math.round(silenceMs)}ms)` : ctx.text,
    },
    [{ type: 'judge', request }],
  )
}

/** Jev said complete: fire once the mic has been quiet long enough. */
function confirmThenFire(ctx: TurnContext, quietMs: number, viaSilence: boolean): Step {
  const need = ctx.pendingQuietMs
  if (quietMs >= need) {
    return fireEos(
      ctx,
      viaSilence
        ? `Complete after ${Math.round(quietMs)}ms quiet → manualEOS`
        : `Turn complete (quiet ${Math.round(quietMs)}ms) → manualEOS`,
    )
  }
  return step(
    {
      ...ctx,
      phase: 'confirming',
      message: `Sounds complete — confirming ${need}ms of quiet (${Math.round(quietMs)}ms so far)`,
    },
    [{ type: 'schedule', timer: 'confirm', ms: need - quietMs + 40 }],
  )
}

const isOpenPhase = (p: TurnPhase) =>
  p === 'open_empty' || p === 'open_text' || p === 'judging' || p === 'waiting' || p === 'confirming' || p === 'hold'

export function dispatch(ctx: TurnContext, ev: Event, cfg: VadConfig): Step {
  switch (ev.type) {
    case 'connected':
      return rearm({ ...ctx, connected: true }, 'Listening for speech')

    case 'disconnected':
      return rearm({ ...ctx, connected: false, agentState: null }, 'Agent disconnected')

    case 'agentState': {
      const next = { ...ctx, agentState: ev.state }
      const effects: Effect[] = [{ type: 'micMode', mode: isAgentBusy(ev.state) ? 'agentSpeaking' : 'idle' }]
      if (next.phase === 'idle' && next.connected && ev.state != null) {
        return step({ ...next, phase: 'armed', message: 'Listening for speech' }, [...effects, { type: 'micArm' }])
      }
      // Words held as a backchannel while the agent talked ("pretty good")
      // are still the user's open turn once the agent goes quiet — judge
      // them as a normal turn instead of leaving them stranded.
      if (
        next.phase === 'hold' &&
        next.holdReason === 'backchannel' &&
        next.text &&
        isAgentReadyForUser(ev.state) &&
        !isAgentReadyForUser(ctx.agentState)
      ) {
        return step(
          {
            ...next,
            phase: 'open_text',
            holdReason: null,
            seq: next.seq + 1,
            verdict: null,
            message: `Agent finished — judging “${next.text}”`,
          },
          [...effects, { type: 'cancelTimers' }, { type: 'schedule', timer: 'debounce', ms: cfg.judgeDebounceMs }],
        )
      }
      return step(next, effects)
    }

    case 'onset': {
      if (ctx.phase !== 'armed') return step(ctx, [{ type: 'micArm' }])
      if (ctx.agentState == null) return step(ctx, [{ type: 'micArm' }])
      return step(
        {
          ...ctx,
          phase: 'opening',
          message: ev.bargeIn
            ? `Onset while agent talks → manualSOS (${ev.summary})`
            : `Onset → manualSOS (${ev.summary})`,
          bargeIn: ev.bargeIn,
          interrupted: false,
          falseOpen: false,
          baseline: ctx.lastSeen,
          text: '',
          turnId: null,
          partials: [],
          verdict: null,
          turnOpenedAt: ev.now,
          textChangedAt: ev.now,
          seq: ctx.seq + 1,
        },
        [{ type: 'micDisarm' }, { type: 'manualSOS' }],
      )
    }

    case 'sosResult': {
      if (!ev.ok) {
        return rearm(ctx, ev.error || 'Manual SoS rejected')
      }
      // Publish-ok and server-ack both arrive here; only the first opens.
      if (ctx.phase !== 'opening') return step(ctx)
      return step(
        {
          ...ctx,
          phase: 'open_empty',
          turnOpen: true,
          message: ctx.bargeIn ? 'Turn open during agent speech — waiting for words' : 'Turn open — speak',
        },
        [{ type: 'schedule', timer: 'emptyReap', ms: cfg.emptyTurnMs }],
      )
    }

    case 'text': {
      const snap = ev.snapshot
      const text = snap.text.trim()
      const next = { ...ctx, lastSeen: { ...snap, text } }

      // Closed or opening: just remember it as the future baseline.
      if (!isOpenPhase(next.phase)) return step(next)
      if (!text || text.length < MIN_TRANSCRIPT_CHARS) return step(next)
      // Previous turn's utterance that was already there at SoS time.
      if (snap.turnId === next.baseline.turnId && text === next.baseline.text) {
        return step(next)
      }
      const sameText = text === next.text
      if (sameText) {
        // Only finality changed — remember it, no re-judge.
        return step({ ...next, asrFinal: snap.final, stableWordRatio: snap.stableWordRatio })
      }

      const partials = [...next.partials, { text, at: ev.now }].slice(-MAX_PARTIALS)
      // While the agent is talking, every partial is a chance to interrupt:
      // no debounce, and never cancel a judgment already in flight — a
      // verdict on a prefix of the current text is still a valid verdict.
      const barge = bargeInPending(next)
      return step(
        {
          ...next,
          phase: 'open_text',
          holdReason: null,
          falseOpen: false,
          text,
          turnId: snap.turnId,
          asrFinal: snap.final,
          stableWordRatio: snap.stableWordRatio,
          textChangedAt: ev.now,
          partials,
          seq: next.seq + 1,
          verdict: null,
          message: text,
        },
        [
          { type: 'cancelTimers' },
          ...(barge ? [] : [{ type: 'abortJudge' } as Effect]),
          {
            type: 'schedule',
            timer: 'debounce',
            ms: barge ? cfg.bargeInDebounceMs : cfg.judgeDebounceMs,
          },
        ],
      )
    }

    case 'timer': {
      if (!isOpenPhase(ctx.phase)) return step(ctx)
      switch (ev.timer) {
        case 'debounce':
          if (ctx.phase !== 'open_text') return step(ctx)
          return requestJudge(ctx, ev.now, undefined, cfg)

        case 'emptyReap':
          if (ctx.phase !== 'open_empty') return step(ctx)
          return step({
            ...ctx,
            phase: 'hold',
            holdReason: 'false-open',
            falseOpen: true,
            message: ctx.bargeIn
              ? 'No words — not an interruption (agent keeps talking)'
              : 'No words — false open, still listening',
          })

        case 'confirm':
          if (ctx.phase !== 'confirming') return step(ctx)
          return confirmThenFire(ctx, ev.quietMs, true)

        case 'recheck': {
          if (ctx.phase !== 'waiting') return step(ctx)
          const wait = ctx.pendingWaitMs
          if (ev.quietMs < wait) {
            // Mic was active since we scheduled — user still vocalising.
            return step(ctx, [{ type: 'schedule', timer: 'recheck', ms: wait - ev.quietMs + 40 }])
          }
          return requestJudge(ctx, ev.now, ev.quietMs, cfg)
        }
      }
      return step(ctx)
    }

    case 'judgeResult': {
      const v = ev.verdict
      const stale = ev.seq !== ctx.seq || ctx.phase !== 'judging'
      if (stale) {
        // A verdict on an earlier prefix of the current barge-in text
        // still counts for the interrupt decision — act on it now
        // instead of waiting for the newer judgment to come back.
        if (isOpenPhase(ctx.phase) && bargeInPending(ctx) && (v.should_interrupt || !cfg.semanticBargeIn)) {
          return step({ ...ctx, interrupted: true, message: `Interrupting agent: “${ctx.text}”` }, [
            { type: 'interrupt' },
          ])
        }
        return step(ctx)
      }
      const next: TurnContext = { ...ctx, verdict: v }
      const effects: Effect[] = []
      const agentBusy = isAgentBusy(next.agentState)

      // Stage 2 of barge-in: real words while the agent talks. Only a
      // deliberate floor grab cuts it off — backchannels never do.
      if (next.bargeIn && !next.interrupted && agentBusy) {
        if (v.should_interrupt || !cfg.semanticBargeIn) {
          effects.push({ type: 'interrupt' })
          next.interrupted = true
          next.message = `Interrupting agent: “${next.text}”`
        } else {
          return step(
            {
              ...next,
              phase: 'hold',
              holdReason: 'backchannel',
              message: `Backchannel “${next.text}” — agent keeps talking`,
            },
            effects,
          )
        }
      }

      if (cfg.addresseeGate && v.addressed_to_agent < v.thresholds.addressed_to_agent) {
        return step(
          {
            ...next,
            phase: 'hold',
            holdReason: 'side-talk',
            message: `Not talking to the agent (${Math.round(v.addressed_to_agent * 100)}%) — holding`,
          },
          effects,
        )
      }

      // Jev's turn_complete decides; the bar it must clear relaxes with
      // the silence measured *now* (the request carried the bar as of
      // when it was sent, so re-derive it from the fresher quietMs).
      // No relaxation while the user is asking for time in words —
      // "hold on a second" + 2s of quiet must not hand over the floor.
      const holding = v.holding_floor >= cfg.holdingFloorMin
      const bar = holding ? cfg.eosThreshold : effectiveEosThreshold(ev.quietMs, cfg)
      const addressedOk = !cfg.addresseeGate || v.addressed_to_agent >= v.thresholds.addressed_to_agent
      if (v.turn_complete >= bar && addressedOk) {
        const withNeed = { ...next, pendingQuietMs: eosConfirmQuietFor(v.turn_complete, cfg) }
        const r = confirmThenFire(withNeed, ev.quietMs, false)
        return step(r.ctx, [...effects, ...r.effects])
      }

      // Not done. Hard cap on mic silence — generous if the user asked for time.
      const cap = holding ? cfg.eosMaxSilenceHoldingMs : cfg.eosMaxSilenceMs
      if (ev.quietMs >= cap && !agentBusy) {
        const r = fireEos(next, `Quiet ${Math.round(ev.quietMs)}ms — closing turn (timeout)`)
        return step(r.ctx, [...effects, ...r.effects])
      }
      const wait = Math.min(eosWaitFor(v.turn_complete, bar, cfg), Math.max(200, cap - ev.quietMs))
      const prefix = effects.some((e) => e.type === 'interrupt') ? 'Agent interrupted · ' : ''
      return step(
        {
          ...next,
          phase: 'waiting',
          pendingWaitMs: wait,
          message: holding
            ? `${prefix}User is thinking — patient mode (re-check after ${wait}ms quiet)`
            : `${prefix}Still speaking / incomplete — re-check after ${wait}ms quiet`,
        },
        [...effects, { type: 'schedule', timer: 'recheck', ms: wait }],
      )
    }

    case 'judgeError': {
      if (ev.seq !== ctx.seq || ctx.phase !== 'judging') return step(ctx)
      // Stay open; a later transcript update or silence re-check retries.
      return step(
        { ...ctx, phase: 'waiting', pendingWaitMs: cfg.eosWaitMinMs, message: `Judgment failed: ${ev.message}` },
        [{ type: 'schedule', timer: 'recheck', ms: cfg.eosWaitMinMs }],
      )
    }

    case 'eosResult':
      return rearm(ctx, ev.ok ? 'Turn handed to agent' : ev.error || 'Manual EoS rejected')

    case 'serverEos':
      return rearm(ctx, `Server closed turn: ${ev.reason}`)
  }
}
