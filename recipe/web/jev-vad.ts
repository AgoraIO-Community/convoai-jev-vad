/**
 * Jev VAD — client side (framework-free).
 *
 * Replaces Agora's server-side turn detection with a small client controller:
 *
 *   1. A cheap acoustic gate opens the turn the instant the mic rises above
 *      the noise floor → `manualSOS`. Nothing smart happens here on purpose:
 *      opening a turn is harmless, missing the first word is not.
 *   2. Every transcript update is judged by Jev (via your /judgeTurn route).
 *      `turn_complete` ≥ bar → wait for a short mic-quiet confirmation → `manualEOS`.
 *      The bar relaxes with measured silence so a "probably done" sentence
 *      closes after a natural pause instead of a hard timeout.
 *   3. While the agent talks, the first transcribed words are judged with
 *      `taking_floor`; only a real interruption calls `interrupt()`.
 *      Coughs never reach this step — the STT emits nothing for them.
 *
 * Requires the agent to be started with manual SoS/EoS and interruption
 * disabled (see README). Uses `agora-agent-client-toolkit` ≥ 2.10.
 *
 *   const vad = new JevVad({ agentUid, localUid, micTrack })
 *   vad.start()
 *   ...
 *   vad.stop()
 */

import {
  type AgentTranscription,
  AgoraVoiceAI,
  AgoraVoiceAIEvents,
  type TranscriptHelperItem,
  TurnStatus,
  type UserTranscription,
} from 'agora-agent-client-toolkit'

type Item = TranscriptHelperItem<Partial<UserTranscription | AgentTranscription>>

export type JevVadOptions = {
  agentUid: string
  localUid: string
  /** MediaStreamTrack of the published microphone (localAudioTrack.getMediaStreamTrack()). */
  micTrack: MediaStreamTrack
  /** Your backend route that wraps Jev. */
  judgeUrl?: string
  /** Sustained energy before opening the turn (ms). */
  speechHoldMs?: number
  /** Mic RMS must exceed noiseFloor × factor to count as voice. */
  gateFactor?: number
  /** Stricter factor while the agent speaks (rejects TTS echo). */
  gateFactorAgentSpeaking?: number
  /** Coalesce transcript partials before judging (ms). 0 while the agent talks. */
  judgeDebounceMs?: number
  /** turn_complete needed at 0 ms of silence… */
  eosThreshold?: number
  /** …relaxing linearly to this floor… */
  eosThresholdFloor?: number
  /** …by this much mic silence (ms). */
  eosDecayMs?: number
  /** Mic quiet required after a "complete" verdict before manualEOS (ms). */
  confirmQuietMs?: number
  /** Re-judge cadence while "not complete" (ms of silence). */
  recheckMs?: number
  /** Close the turn regardless after this much silence (ms). */
  maxSilenceMs?: number
  /** Opened turn with no words for this long → treat as a false open (stay open, no EoS). */
  emptyTurnMs?: number
  /** Optional status callback for UI. */
  onStatus?: (status: string, detail?: unknown) => void
}

type Verdict = {
  turn_complete: number
  taking_floor: number | null
  should_end: boolean
  should_interrupt: boolean
}

const DEFAULTS = {
  judgeUrl: '/api/judgeTurn',
  speechHoldMs: 110,
  gateFactor: 3,
  gateFactorAgentSpeaking: 5,
  judgeDebounceMs: 150,
  eosThreshold: 0.72,
  eosThresholdFloor: 0.55,
  eosDecayMs: 3000,
  confirmQuietMs: 400,
  recheckMs: 900,
  maxSilenceMs: 5000,
  emptyTurnMs: 4000,
} as const

const BUSY = new Set(['speaking', 'thinking'])

export class JevVad {
  private readonly o: Required<Omit<JevVadOptions, 'onStatus'>> & Pick<JevVadOptions, 'onStatus'>
  private readonly ai = AgoraVoiceAI.getInstance()

  // ── mic gate ──
  private audioCtx: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private micTimer: ReturnType<typeof setInterval> | null = null
  private noiseFloor = 0.003
  private activeSince = 0
  private lastActiveAt = 0

  // ── turn state ──
  private agentState = 'unknown'
  private turnOpen = false
  private bargeIn = false
  private interrupted = false
  private text = ''
  private baseline: { turnId: number; text: string } | null = null
  private transcript: Item[] = []
  private seq = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private inflight: AbortController | null = null

  constructor(opts: JevVadOptions) {
    this.o = { ...DEFAULTS, ...opts }
  }

  start(): void {
    this.ai.on(AgoraVoiceAIEvents.AGENT_STATE_CHANGED, this.onAgentState)
    this.ai.on(AgoraVoiceAIEvents.TRANSCRIPT_UPDATED, this.onTranscript)
    this.ai.on(AgoraVoiceAIEvents.USER_MANUAL_EOS, this.onServerEos)
    this.ai.on(AgoraVoiceAIEvents.AGENT_MANUAL_EOS, this.onServerEos)
    this.startMic()
    this.status('listening for speech')
  }

  stop(): void {
    this.ai.off(AgoraVoiceAIEvents.AGENT_STATE_CHANGED, this.onAgentState)
    this.ai.off(AgoraVoiceAIEvents.TRANSCRIPT_UPDATED, this.onTranscript)
    this.ai.off(AgoraVoiceAIEvents.USER_MANUAL_EOS, this.onServerEos)
    this.ai.off(AgoraVoiceAIEvents.AGENT_MANUAL_EOS, this.onServerEos)
    this.stopMic()
    this.resetTurn()
  }

  // ─── 1. Acoustic gate → manualSOS ──────────────────────────────────────────

  private startMic(): void {
    const ctx = new AudioContext()
    const source = ctx.createMediaStreamSource(new MediaStream([this.o.micTrack]))
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    source.connect(analyser)
    this.audioCtx = ctx
    this.analyser = analyser
    const buf = new Float32Array(analyser.fftSize)

    this.micTimer = setInterval(() => {
      analyser.getFloatTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
      const rms = Math.sqrt(sum / buf.length)
      const now = performance.now()

      const factor = this.agentBusy() ? this.o.gateFactorAgentSpeaking : this.o.gateFactor
      const voice = rms >= this.noiseFloor * factor
      if (!voice) {
        // Track the room's noise floor slowly, only from quiet frames.
        this.noiseFloor = this.noiseFloor * 0.98 + rms * 0.02
        this.activeSince = 0
        return
      }
      this.lastActiveAt = now
      if (!this.activeSince) this.activeSince = now
      if (!this.turnOpen && now - this.activeSince >= this.o.speechHoldMs) {
        void this.openTurn()
      }
    }, 20)
  }

  private stopMic(): void {
    if (this.micTimer) clearInterval(this.micTimer)
    this.micTimer = null
    this.analyser?.disconnect()
    void this.audioCtx?.close()
    this.audioCtx = null
    this.analyser = null
  }

  /** Mic silence since the last frame above the gate (ms). */
  private quietFor(): number {
    return this.lastActiveAt ? performance.now() - this.lastActiveAt : 0
  }

  private async openTurn(): Promise<void> {
    this.turnOpen = true
    this.bargeIn = this.agentBusy()
    this.interrupted = false
    this.text = ''
    this.seq += 1
    // Whatever user utterance already exists belongs to the previous turn.
    const prev = latestUserItem(this.transcript, this.o.localUid)
    this.baseline = prev ? { turnId: prev.turn_id, text: (prev.text ?? '').trim() } : null
    this.status(this.bargeIn ? 'onset while agent talks → manualSOS' : 'onset → manualSOS')
    try {
      await this.ai.manualSOS(this.o.agentUid)
    } catch (err) {
      this.status('manualSOS failed', err)
      this.resetTurn()
      return
    }
    // No words after a while → a false open (cough, door). Stay open; never EoS an empty turn.
    this.schedule(() => {
      if (this.turnOpen && !this.text) this.status('no words — false open, still listening')
    }, this.o.emptyTurnMs)
  }

  // ─── 2./3. Transcript → Jev → manualEOS / interrupt ────────────────────────

  private onTranscript = (items: Item[]): void => {
    this.transcript = items
    if (!this.turnOpen) return
    const latest = latestUserItem(items, this.o.localUid)
    if (!latest || typeof latest.text !== 'string') return
    const text = latest.text.trim()
    if (text.length < 2) return
    if (this.baseline && latest.turn_id === this.baseline.turnId && text === this.baseline.text) return
    if (text === this.text) return

    this.text = text
    this.seq += 1
    this.status(text)
    // While the agent talks, judge every partial immediately and never cancel
    // an in-flight judgment: a verdict on a prefix is still a valid verdict.
    const barge = this.bargeInPending()
    if (!barge) this.inflight?.abort()
    this.schedule(() => void this.judge(undefined), barge ? 0 : this.o.judgeDebounceMs)
  }

  private onAgentState = (_agentUid: string, event: { state: string }): void => {
    const was = this.agentState
    this.agentState = event.state
    // Words held as a backchannel while the agent talked are still the user's
    // open turn once the agent goes quiet — judge them as a normal turn.
    if (this.turnOpen && this.text && BUSY.has(was) && !BUSY.has(event.state)) {
      this.seq += 1
      this.schedule(() => void this.judge(undefined), this.o.judgeDebounceMs)
    }
  }

  private onServerEos = (): void => {
    if (this.turnOpen) {
      this.status('turn closed by server')
      this.resetTurn()
    }
  }

  private async judge(silenceMs: number | undefined): Promise<void> {
    if (!this.turnOpen || !this.text) return
    const seq = this.seq
    const bargeIn = this.bargeInPending()
    const controller = new AbortController()
    this.inflight = controller

    let v: Verdict
    try {
      const res = await fetch(this.o.judgeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          transcript: this.text,
          recent_turns: recentTurns(this.transcript, this.o.localUid),
          silence_ms: silenceMs && silenceMs > 0 ? Math.round(silenceMs) : undefined,
          agent_state: bargeIn ? this.agentState : undefined,
          assistant_current_speech: bargeIn ? agentInProgressText(this.transcript, this.o.agentUid) : undefined,
          eos_threshold: this.effectiveEosThreshold(silenceMs),
        }),
      })
      if (!res.ok) throw new Error(`judgeTurn HTTP ${res.status}`)
      v = (await res.json()) as Verdict
    } catch (err) {
      if (controller.signal.aborted) return
      this.status('judge failed — retrying after silence', err)
      this.schedule(() => void this.judge(this.quietFor()), this.o.recheckMs)
      return
    }
    if (!this.turnOpen) return

    // Stage 2 of barge-in. A stale verdict (text grew meanwhile) still counts here.
    if (this.bargeInPending()) {
      if (v.should_interrupt) {
        this.interrupted = true
        this.status(`interrupting agent: "${this.text}"`)
        void this.ai.interrupt(this.o.agentUid).catch((err) => this.status('interrupt failed', err))
      } else if (seq === this.seq) {
        this.status(`backchannel "${this.text}" — agent keeps talking`)
        return
      }
    }
    if (seq !== this.seq) return // superseded by newer text

    const quiet = this.quietFor()
    if (v.turn_complete >= this.effectiveEosThreshold(quiet)) {
      this.status(`complete (${v.turn_complete.toFixed(2)}) — confirming quiet`)
      this.confirmThenEos()
      return
    }
    if (quiet >= this.o.maxSilenceMs && !this.agentBusy()) {
      void this.eos(`quiet ${Math.round(quiet)}ms — closing (timeout)`)
      return
    }
    this.status(`not done (${v.turn_complete.toFixed(2)}) — re-check after ${this.o.recheckMs}ms quiet`)
    this.scheduleRecheck()
  }

  /** The bar Jev's turn_complete must clear: relaxes as measured silence grows. */
  private effectiveEosThreshold(quietMs: number | undefined): number {
    const { eosThreshold: hi, eosThresholdFloor: lo, eosDecayMs } = this.o
    if (!quietMs || quietMs <= 0) return hi
    const t = Math.min(1, quietMs / eosDecayMs)
    return hi - (hi - Math.min(lo, hi)) * t
  }

  private confirmThenEos(): void {
    const need = this.o.confirmQuietMs
    const quiet = this.quietFor()
    if (quiet >= need) {
      void this.eos(`complete after ${Math.round(quiet)}ms quiet → manualEOS`)
      return
    }
    this.schedule(() => this.confirmThenEos(), need - quiet + 40)
  }

  private scheduleRecheck(): void {
    const wait = this.o.recheckMs
    this.schedule(() => {
      const quiet = this.quietFor()
      if (quiet < wait) {
        this.scheduleRecheck() // user made sound since — wait again
        return
      }
      void this.judge(quiet)
    }, wait)
  }

  private async eos(reason: string): Promise<void> {
    if (!this.turnOpen) return
    this.status(reason)
    this.clearTimer()
    this.inflight?.abort()
    const agentUid = this.o.agentUid
    this.resetTurn()
    try {
      await this.ai.manualEOS(agentUid)
    } catch (err) {
      this.status('manualEOS failed', err)
    }
  }

  // ─── helpers ───────────────────────────────────────────────────────────────

  private agentBusy(): boolean {
    return BUSY.has(this.agentState)
  }

  private bargeInPending(): boolean {
    return this.turnOpen && this.bargeIn && !this.interrupted && this.agentBusy()
  }

  private resetTurn(): void {
    this.clearTimer()
    this.inflight?.abort()
    this.inflight = null
    this.turnOpen = false
    this.bargeIn = false
    this.interrupted = false
    this.text = ''
    this.baseline = null
    this.activeSince = 0
  }

  private schedule(fn: () => void, ms: number): void {
    this.clearTimer()
    this.timer = setTimeout(fn, ms)
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private status(s: string, detail?: unknown): void {
    this.o.onStatus?.(s, detail)
  }
}

// ─── transcript helpers ───────────────────────────────────────────────────────

function latestUserItem(items: Item[], localUid: string): Item | null {
  for (let i = items.length - 1; i >= 0; i--) {
    if (String(items[i].uid) === String(localUid)) return items[i]
  }
  return null
}

function agentInProgressText(items: Item[], agentUid: string): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (String(it.uid) !== String(agentUid)) continue
    return it.status === TurnStatus.IN_PROGRESS && typeof it.text === 'string' ? it.text.trim() : ''
  }
  return ''
}

function recentTurns(items: Item[], localUid: string): { role: 'user' | 'assistant'; text: string }[] {
  return items
    .filter((it) => it.status !== TurnStatus.IN_PROGRESS && typeof it.text === 'string' && it.text.trim())
    .slice(-6)
    .map((it) => ({
      role: String(it.uid) === String(localUid) ? ('user' as const) : ('assistant' as const),
      text: (it.text as string).trim(),
    }))
}
