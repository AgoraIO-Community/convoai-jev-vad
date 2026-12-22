import type { RecentTurn } from '@/lib/jev-eos'
import type { JudgeVerdict } from '@/lib/turn-machine'

const API_BASE_URL = '/api'

export interface GetConfigResponse {
  app_id: string
  token: string
  uid: string
  channel_name: string
  agent_uid: string
}

export async function getConfig(options?: { channel?: string; uid?: string | number }): Promise<GetConfigResponse> {
  const params = new URLSearchParams()
  if (options?.channel !== undefined && options.channel !== '') {
    params.set('channel', options.channel)
  }
  if (options?.uid !== undefined && options.uid !== '') {
    params.set('uid', String(options.uid))
  }

  const query = params.toString()
  const response = await fetch(`${API_BASE_URL}/get_config${query ? `?${query}` : ''}`, {
    method: 'GET',
  })

  if (!response.ok) {
    const error = await response.json()
    throw new Error(error.detail || `HTTP ${response.status}`)
  }

  const result = await response.json()
  if (result.code !== 0 || !result.data) {
    throw new Error(result.msg || 'Failed to get configuration')
  }
  return result.data
}

export async function startAgent(channelName: string, rtcUid: number, userUid: number): Promise<string> {
  const payload = { channelName, rtcUid, userUid }

  const response = await fetch(`${API_BASE_URL}/startAgent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    const error = await response.json()
    throw new Error(error.detail || `HTTP ${response.status}`)
  }

  const result = await response.json()
  if (result.code !== 0 || !result.data?.agent_id) {
    throw new Error(result.msg || 'Failed to start agent')
  }
  return result.data.agent_id
}

export async function stopAgent(agentId: string): Promise<void> {
  if (!agentId) return

  const response = await fetch(`${API_BASE_URL}/stopAgent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId }),
  })

  if (!response.ok) {
    const error = await response.json()
    throw new Error(error.detail || `HTTP ${response.status}`)
  }
}

/**
 * Interrupt the agent through the backend (V3 `POST /sessions/{id}:interrupt`).
 * Works on any backend instance: the server falls back to the session ID when it
 * did not start the session itself.
 */
export async function interruptAgent(agentId: string): Promise<void> {
  if (!agentId) throw new Error('agentId is required')

  const response = await fetch(`${API_BASE_URL}/interruptAgent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId }),
  })

  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new Error((error as { detail?: string }).detail || `HTTP ${response.status}`)
  }
}

export type JevUsage = {
  input_tokens: number | null
  output_tokens: number | null
  total_tokens: number | null
  latency_ms: number
  model: string | null
}

export type JudgeTurnResponse = JudgeVerdict & {
  reason?: string
  usage?: JevUsage
}

export type JudgeTurnInput = {
  transcript: string
  recentTurns?: RecentTurn[]
  /** Mic silence since the last recognised word (soft-VAD re-check). */
  silenceMs?: number
  /** How this turn's transcript grew: earlier partials with age in ms. */
  trajectory?: { text: string; msAgo: number }[]
  turnElapsedMs?: number
  asrFinal?: boolean
  stableWordRatio?: number
  /** "speaking"/"thinking" enables the taking_floor (barge-in) judgment. */
  agentState?: string | null
  assistantCurrentSpeech?: string
  /** Live threshold overrides from the in-call config panel. */
  thresholds?: { turn_complete: number; addressed_to_agent: number; taking_floor: number }
  signal?: AbortSignal
}

/** One round-trip: turn_complete, holding_floor, addressed_to_agent, taking_floor. */
export async function judgeTurn(input: JudgeTurnInput): Promise<JudgeTurnResponse> {
  const response = await fetch(`${API_BASE_URL}/judgeTurn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      transcript: input.transcript,
      recent_turns: input.recentTurns ?? [],
      silence_ms: input.silenceMs,
      trajectory: input.trajectory?.map((t) => ({ text: t.text, ms_ago: t.msAgo })),
      turn_elapsed_ms: input.turnElapsedMs,
      asr_final: input.asrFinal,
      stable_word_ratio: input.stableWordRatio,
      agent_state: input.agentState ?? undefined,
      assistant_current_speech: input.assistantCurrentSpeech,
      thresholds: input.thresholds,
    }),
    signal: input.signal,
  })

  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new Error((error as { detail?: string }).detail || `HTTP ${response.status}`)
  }

  const result = await response.json()
  if (result.code !== 0 || !result.data) {
    throw new Error(result.msg || 'Failed to judge turn')
  }
  return result.data as JudgeTurnResponse
}

export type ClientLogEntry = { at: number; kind: string; detail: unknown }

/** Fire-and-forget: mirror client turn events into the backend log. */
export function postClientLog(entries: ClientLogEntry[]): void {
  if (!entries.length) return
  void fetch(`${API_BASE_URL}/clientLog`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
    keepalive: true,
  }).catch(() => {})
}
