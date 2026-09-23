import {
  type AgentTranscription,
  TurnStatus,
  type TranscriptHelperItem,
  type UserTranscription,
} from 'agora-agent-client-toolkit'

type TranscriptItem = TranscriptHelperItem<
  Partial<UserTranscription | AgentTranscription>
>

/** Latest user utterance from the live transcript (including in-progress). */
export function getLatestUserUtterance(
  transcript: TranscriptItem[],
  localUid: string,
): TranscriptItem | null {
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item = transcript[i]
    if (String(item.uid) === String(localUid) && typeof item.text === 'string') {
      return item
    }
  }
  return null
}

/** What the agent is saying right now (in-progress agent turn), if any. */
export function getAgentInProgressText(
  transcript: TranscriptItem[],
  agentUid: string,
): string {
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item = transcript[i]
    if (String(item.uid) !== String(agentUid)) continue
    if (item.status === TurnStatus.IN_PROGRESS && typeof item.text === 'string') {
      return item.text.trim()
    }
    // The most recent agent item is finished — nothing in progress.
    return ''
  }
  return ''
}

/** ASR closed its segment for this utterance (Deepgram `is_final`). */
export function isAsrFinal(item: TranscriptItem | null): boolean | undefined {
  const meta = item?.metadata as Partial<UserTranscription> | null | undefined
  if (!meta || typeof meta.final !== 'boolean') return undefined
  return meta.final
}

/** Share of words the recognizer is no longer revising (0..1). */
export function stableWordRatio(item: TranscriptItem | null): number | undefined {
  const words = item?.metadata?.words
  if (!words || words.length === 0) return undefined
  const stable = words.filter((w) => w.stable).length
  return stable / words.length
}

/**
 * Wall-clock ms at which the last recognised word ended, when the item's
 * timestamps look like epoch ms. Returns null if they can't be trusted.
 */
export function lastWordEndEpochMs(item: TranscriptItem | null): number | null {
  const meta = item?.metadata
  if (!meta) return null
  const base = typeof meta.start_ms === 'number' ? meta.start_ms : null
  if (base == null || base < 1e12) return null
  const words = meta.words
  if (words && words.length > 0) {
    const last = words[words.length - 1]
    const start = last.start_ms > 1e12 ? last.start_ms : base + last.start_ms
    return start + (last.duration_ms || 0)
  }
  if (typeof meta.duration_ms === 'number') return base + meta.duration_ms
  return null
}

export type RecentTurn = { role: 'user' | 'assistant'; text: string }

/** Prior completed turns, role-tagged, for conversational context. */
export function getRecentTurnTexts(
  transcript: TranscriptItem[],
  localUid: string,
  limit = 6,
): RecentTurn[] {
  return transcript
    .filter(
      (item) =>
        item.status !== TurnStatus.IN_PROGRESS &&
        typeof item.text === 'string' &&
        item.text.trim().length > 0,
    )
    .slice(-limit)
    .map((item) => ({
      role: String(item.uid) === String(localUid) ? 'user' : 'assistant',
      text: String(item.text).trim(),
    }))
}
