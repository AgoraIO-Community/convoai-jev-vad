'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import {
  getAgentInProgressText,
  getLatestUserUtterance,
  getRecentTurnTexts,
  isAsrFinal,
  lastWordEndEpochMs,
  stableWordRatio,
} from '@/lib/jev-eos'
import { type MicEnergyHandle, watchMicEnergy } from '@/lib/mic-energy'
import {
  type Effect,
  type Event,
  type HoldReason,
  type JudgeVerdict,
  type TimerName,
  type TurnContext,
  type TurnPhase,
  dispatch,
  initialContext,
  isAgentBusy,
} from '@/lib/turn-machine'
import { type VadConfig, getConfig, subscribeConfig } from '@/lib/vad-config'
import { type ClientLogEntry, type JevUsage, interruptAgent, judgeTurn, postClientLog } from '@/services/api'
import {
  type AgentState,
  type AgentTranscription,
  AgoraVoiceAI,
  type TranscriptHelperItem,
  type UserTranscription,
} from 'agora-agent-client-toolkit'

export type JevCost = {
  calls: number
  inputTokens: number
  outputTokens: number
  lastLatencyMs: number | null
  lastTokens: number | null
}

export type TurnView = {
  phase: TurnPhase
  message: string
  holdReason: HoldReason | null
  turnOpen: boolean
  verdict: JudgeVerdict | null
  bargeIn: boolean
  interrupted: boolean
}

type ManualEventPayload = { success?: boolean; errorMessage?: string | null }

type TranscriptItem = TranscriptHelperItem<Partial<UserTranscription | AgentTranscription>>

type Params = {
  agentUID: string
  /** V3 agent session ID from /startAgent, used for the REST interrupt. */
  agentId?: string
  localUid: string
  agentState: AgentState | null
  isAgentConnected: boolean
  micTrack: MediaStreamTrack | null
  transcript: TranscriptItem[]
}

type DebugEntry = { at: number; kind: string; detail: unknown }

declare global {
  interface Window {
    __jevvad?: {
      sos: () => Promise<string>
      eos: () => Promise<string>
      interrupt: () => Promise<void>
      state: () => TurnContext
      log: DebugEntry[]
    }
  }
}

function toView(ctx: TurnContext): TurnView {
  return {
    phase: ctx.phase,
    message: ctx.message,
    holdReason: ctx.holdReason,
    turnOpen: ctx.turnOpen,
    verdict: ctx.verdict,
    bargeIn: ctx.bargeIn,
    interrupted: ctx.interrupted,
  }
}

/**
 * Hosts the pure turn machine: owns timers, the mic gate, the Jev call and the
 * Agora manualSOS / manualEOS / interrupt side effects.
 */
export function useTurnController({
  agentUID,
  agentId,
  localUid,
  agentState,
  isAgentConnected,
  micTrack,
  transcript,
}: Params) {
  const ctxRef = useRef<TurnContext>(initialContext())
  const [view, setView] = useState<TurnView>(() => toView(ctxRef.current))
  const [cost, setCost] = useState<JevCost>({
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    lastLatencyMs: null,
    lastTokens: null,
  })

  const [config, setConfigState] = useState<VadConfig>(() => getConfig())
  useEffect(() => subscribeConfig(setConfigState), [])

  const micRef = useRef<MicEnergyHandle | null>(null)
  const timersRef = useRef<Map<TimerName, ReturnType<typeof setTimeout>>>(new Map())
  const judgeAbortRef = useRef<AbortController | null>(null)
  const transcriptRef = useRef<TranscriptItem[]>(transcript)
  const debugLogRef = useRef<DebugEntry[]>([])
  const agentUIDRef = useRef(agentUID)
  const agentIdRef = useRef(agentId)
  const localUidRef = useRef(localUid)
  agentUIDRef.current = agentUID
  agentIdRef.current = agentId
  localUidRef.current = localUid

  // Barge-in. Interruption is off on the server, so this explicit interrupt is
  // the only way to cut the agent off. Send it both ways at once: the V3 REST
  // interrupt through the backend (works on any backend instance) and the
  // toolkit's RTM interrupt (shorter path). A second interrupt is a no-op when
  // the agent is already silent, so this succeeds if either path succeeds.
  const interruptNow = useCallback(async (): Promise<void> => {
    const id = agentIdRef.current
    const [rest, rtm] = await Promise.allSettled([
      id ? interruptAgent(id) : Promise.reject(new Error('no agent session ID')),
      AgoraVoiceAI.getInstance().interrupt(agentUIDRef.current),
    ])
    if (rest.status === 'rejected' && rtm.status === 'rejected') {
      const reason = (r: unknown) => (r instanceof Error ? r.message : String(r))
      throw new Error(`interrupt failed: REST ${reason(rest.reason)}; RTM ${reason(rtm.reason)}`)
    }
    if (rest.status === 'rejected') console.warn('[JevVAD] REST interrupt failed; RTM interrupt sent:', rest.reason)
  }, [])

  const addUsage = useCallback((usage?: JevUsage) => {
    if (!usage) return
    setCost((c) => ({
      calls: c.calls + 1,
      inputTokens: c.inputTokens + (usage.input_tokens ?? 0),
      outputTokens: c.outputTokens + (usage.output_tokens ?? 0),
      lastLatencyMs: usage.latency_ms,
      lastTokens: usage.total_tokens,
    }))
  }, [])

  // Client timeline is mirrored to the backend log (batched) so a session can
  // be analysed from one file; verdicts are skipped — the server logs those.
  const pendingLogRef = useRef<ClientLogEntry[]>([])
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flushLog = useCallback(() => {
    flushTimerRef.current = null
    const batch = pendingLogRef.current
    pendingLogRef.current = []
    postClientLog(batch)
  }, [])

  const debug = useCallback(
    (kind: string, detail: unknown) => {
      const entry = { at: Date.now(), kind, detail }
      debugLogRef.current.push(entry)
      if (debugLogRef.current.length > 300) debugLogRef.current.shift()
      if (kind === 'verdict') return
      pendingLogRef.current.push(entry)
      if (pendingLogRef.current.length >= 25) flushLog()
      else if (!flushTimerRef.current) flushTimerRef.current = setTimeout(flushLog, 1500)
    },
    [flushLog],
  )

  /** Mic silence; falls back to ASR word timing, then transcript age. */
  const quietFor = useCallback((): number => {
    const mic = micRef.current?.quietForMs()
    if (mic != null) return mic
    const latest = getLatestUserUtterance(transcriptRef.current, localUidRef.current)
    const lastWord = lastWordEndEpochMs(latest)
    if (lastWord != null) return Math.max(0, Date.now() - lastWord)
    return Math.max(0, performance.now() - ctxRef.current.textChangedAt)
  }, [])

  // send/run are mutually recursive: effects may produce new events.
  const sendRef = useRef<(ev: Event) => void>(() => {})

  const clearTimers = useCallback(() => {
    for (const t of timersRef.current.values()) clearTimeout(t)
    timersRef.current.clear()
  }, [])

  const run = useCallback(
    (effects: Effect[]) => {
      const send = (ev: Event) => sendRef.current(ev)
      for (const fx of effects) {
        switch (fx.type) {
          case 'cancelTimers':
            clearTimers()
            break
          case 'abortJudge':
            judgeAbortRef.current?.abort()
            judgeAbortRef.current = null
            break
          case 'micArm':
            micRef.current?.arm()
            break
          case 'micDisarm':
            micRef.current?.disarm()
            break
          case 'micMode':
            micRef.current?.setMode(fx.mode)
            break
          case 'schedule': {
            const prev = timersRef.current.get(fx.timer)
            if (prev) clearTimeout(prev)
            const handle = setTimeout(
              () => {
                timersRef.current.delete(fx.timer)
                send({ type: 'timer', timer: fx.timer, now: performance.now(), quietMs: quietFor() })
              },
              Math.max(30, fx.ms),
            )
            timersRef.current.set(fx.timer, handle)
            break
          }
          case 'manualSOS': {
            debug('manualSOS', null)
            void AgoraVoiceAI.getInstance()
              .manualSOS(agentUIDRef.current)
              .then(() => send({ type: 'sosResult', ok: true, now: performance.now() }))
              .catch((err: unknown) =>
                send({
                  type: 'sosResult',
                  ok: false,
                  now: performance.now(),
                  error: err instanceof Error ? err.message : 'manualSOS failed',
                }),
              )
            break
          }
          case 'manualEOS': {
            debug('manualEOS', { text: ctxRef.current.text })
            void AgoraVoiceAI.getInstance()
              .manualEOS(agentUIDRef.current)
              .then(() => send({ type: 'eosResult', ok: true }))
              .catch((err: unknown) =>
                send({
                  type: 'eosResult',
                  ok: false,
                  error: err instanceof Error ? err.message : 'manualEOS failed',
                }),
              )
            break
          }
          case 'interrupt': {
            debug('interrupt', { text: ctxRef.current.text })
            void interruptNow().catch((err: unknown) => console.warn('[JevVAD] interrupt failed:', err))
            break
          }
          case 'judge': {
            const req = fx.request
            // During barge-in, let an in-flight judgment finish: the machine
            // honours a stale "interrupt" verdict, so cancelling it would
            // only add latency.
            if (!req.bargeIn) judgeAbortRef.current?.abort()
            const controller = new AbortController()
            judgeAbortRef.current = controller
            const tr = transcriptRef.current
            const cfg = getConfig()
            void judgeTurn({
              transcript: req.text,
              recentTurns: getRecentTurnTexts(tr, localUidRef.current),
              silenceMs: req.silenceMs,
              trajectory: req.trajectory,
              turnElapsedMs: req.turnElapsedMs,
              asrFinal: req.asrFinal,
              stableWordRatio: req.stableWordRatio,
              agentState: req.bargeIn ? req.agentState : undefined,
              assistantCurrentSpeech: req.bargeIn ? getAgentInProgressText(tr, agentUIDRef.current) : undefined,
              thresholds: {
                turn_complete: req.eosThreshold,
                addressed_to_agent: cfg.addresseeThreshold,
                taking_floor: cfg.bargeInThreshold,
              },
              signal: controller.signal,
            })
              .then((res) => {
                if (controller.signal.aborted) return
                addUsage(res.usage)
                debug('verdict', { text: req.text, ...res, usage: undefined })
                send({
                  type: 'judgeResult',
                  seq: req.seq,
                  now: performance.now(),
                  quietMs: quietFor(),
                  verdict: res,
                })
              })
              .catch((err: unknown) => {
                if (controller.signal.aborted) return
                console.error('[JevVAD] judge failed:', err)
                send({
                  type: 'judgeError',
                  seq: req.seq,
                  message: err instanceof Error ? err.message : 'judge failed',
                })
              })
              .finally(() => {
                if (judgeAbortRef.current === controller) judgeAbortRef.current = null
              })
            break
          }
        }
      }
    },
    [addUsage, clearTimers, debug, interruptNow, quietFor],
  )

  const send = useCallback(
    (ev: Event) => {
      const before = ctxRef.current
      const { ctx, effects } = dispatch(before, ev, getConfig())
      ctxRef.current = ctx
      if (ctx.phase !== before.phase || ctx.message !== before.message) {
        debug('phase', { from: before.phase, to: ctx.phase, ev: ev.type, message: ctx.message })
      }
      if (ctx !== before) setView(toView(ctx))
      if (effects.length) run(effects)
    },
    [debug, run],
  )
  sendRef.current = send

  // ── Inputs → events ──────────────────────────────────────────────────────

  useEffect(() => {
    send({ type: isAgentConnected ? 'connected' : 'disconnected' })
  }, [isAgentConnected, send])

  useEffect(() => {
    debug('agentState', agentState)
    send({ type: 'agentState', state: agentState })
  }, [agentState, send, debug])

  useEffect(() => {
    transcriptRef.current = transcript
    const latest = getLatestUserUtterance(transcript, localUid)
    if (!latest) return
    send({
      type: 'text',
      now: performance.now(),
      quietMs: quietFor(),
      snapshot: {
        turnId: latest.turn_id ?? null,
        text: typeof latest.text === 'string' ? latest.text : '',
        final: isAsrFinal(latest),
        stableWordRatio: stableWordRatio(latest),
      },
    })
  }, [transcript, localUid, send, quietFor])

  // Mic gate lives for the whole session (noise floor persists across turns).
  useEffect(() => {
    if (!micTrack || !isAgentConnected) return
    const watcher = watchMicEnergy(
      micTrack,
      (onset) => {
        const f = onset.features
        const bargeIn = isAgentBusy(ctxRef.current.agentState)
        debug('onset', { bargeIn, ...f })
        send({
          type: 'onset',
          now: performance.now(),
          bargeIn,
          summary: `snr=${f.snrDb.toFixed(1)}dB cont=${f.continuity.toFixed(2)} decay=${f.decayRatio.toFixed(2)} band=${Math.round(f.speechBandRatio * 100)}%`,
        })
      },
      getConfig,
    )
    micRef.current = watcher
    watcher.setMode(isAgentBusy(ctxRef.current.agentState) ? 'agentSpeaking' : 'idle')
    if (ctxRef.current.phase === 'armed') watcher.arm()
    else watcher.disarm()
    return () => {
      micRef.current = null
      watcher.stop()
    }
  }, [micTrack, isAgentConnected, send, debug])

  useEffect(() => {
    return () => {
      clearTimers()
      judgeAbortRef.current?.abort()
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current)
      flushLog()
    }
  }, [clearTimers, flushLog])

  // ── Server acks (called by the component's AgoraVoiceAI handlers) ────────

  const onUserManualSos = useCallback(
    (payload: ManualEventPayload | undefined) => {
      const ok = payload?.success !== false
      debug('USER_MANUAL_SOS', payload)
      // The publish promise already opened the turn; only a rejection matters
      // unless we are still waiting for the ack.
      if (!ok || ctxRef.current.phase === 'opening') {
        send({
          type: 'sosResult',
          ok,
          now: performance.now(),
          error: payload?.errorMessage || undefined,
        })
      }
    },
    [send, debug],
  )

  const onUserManualEos = useCallback(
    (payload: ManualEventPayload | undefined) => {
      const ok = payload?.success !== false
      debug('USER_MANUAL_EOS', payload)
      if (!ok || ctxRef.current.phase === 'ending') {
        send({ type: 'eosResult', ok, error: payload?.errorMessage || undefined })
      }
    },
    [send, debug],
  )

  const onAgentManualEos = useCallback(
    (payload: { reason?: string; maxDurationMs?: number | null; turnId?: number | null } | undefined) => {
      debug('AGENT_MANUAL_EOS', payload)
      send({ type: 'serverEos', reason: payload?.reason ?? 'unknown' })
    },
    [send, debug],
  )

  // ── Debug hook (used by the spike harness / DevTools) ────────────────────
  useEffect(() => {
    window.__jevvad = {
      sos: () => AgoraVoiceAI.getInstance().manualSOS(agentUIDRef.current),
      eos: () => AgoraVoiceAI.getInstance().manualEOS(agentUIDRef.current),
      interrupt: interruptNow,
      state: () => ctxRef.current,
      log: debugLogRef.current,
    }
    return () => {
      window.__jevvad = undefined
    }
  }, [interruptNow])

  return { view, cost, config, onUserManualSos, onUserManualEos, onAgentManualEos }
}
