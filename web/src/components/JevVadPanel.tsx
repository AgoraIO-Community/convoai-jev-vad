'use client'

import type { JevCost, TurnView } from '@/hooks/useTurnController'
import type { TurnPhase } from '@/lib/turn-machine'

export type { JevCost } from '@/hooks/useTurnController'

type JevVadPanelProps = {
  view: TurnView
  cost?: JevCost
  agentState?: string | null
}

const PHASE_LABEL: Record<TurnPhase, string> = {
  idle: 'Waiting for the agent',
  armed: 'Listening for speech',
  opening: 'Opening turn…',
  open_empty: 'Turn open — waiting for words',
  open_text: 'Hearing you…',
  judging: "Checking if you're done…",
  waiting: 'Still your turn',
  confirming: 'Sounds complete — confirming',
  hold: 'Holding',
  ending: 'Handing over…',
  error: 'VAD error',
}

const HOLD_LABEL: Record<NonNullable<TurnView['holdReason']>, string> = {
  'side-talk': 'Not talking to the agent — holding',
  backchannel: 'Backchannel — agent keeps talking',
  'false-open': 'No words yet — still listening',
}

function Bar({
  label,
  value,
  threshold,
  invert,
  active,
}: {
  label: string
  value: number | null | undefined
  threshold?: number
  /** Passing means value is BELOW threshold (e.g. addressed → side-talk). */
  invert?: boolean
  active?: boolean
}) {
  const pct = value == null ? 0 : Math.round(value * 100)
  const thr = threshold == null ? null : Math.round(threshold * 100)
  const passed = value != null && threshold != null ? (invert ? value < threshold : value >= threshold) : false
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[11px] text-muted-foreground">{label}</span>
        <span
          className={`font-mono text-[11px] tabular-nums ${
            value == null ? 'text-muted-foreground/60' : passed ? 'text-primary' : 'text-foreground'
          } ${active ? 'animate-pulse' : ''}`}
        >
          {value == null ? '—' : `${pct}%`}
        </span>
      </div>
      <div className="relative mt-1 h-1 overflow-visible rounded-full bg-muted">
        <div
          className={`h-full rounded-full transition-[width,background-color] duration-500 ease-out ${
            passed ? 'bg-primary' : 'bg-primary/50'
          }`}
          style={{ width: `${pct}%` }}
        />
        {thr != null ? (
          <div
            className="absolute -top-[2px] h-[8px] w-[2px] rounded bg-foreground/60"
            style={{ left: `calc(${thr}% - 1px)` }}
            title={`threshold ${thr}%`}
          />
        ) : null}
      </div>
    </div>
  )
}

export function JevVadPanel({ view, cost, agentState }: JevVadPanelProps) {
  const totalTokens = (cost?.inputTokens ?? 0) + (cost?.outputTokens ?? 0)
  const agentBusy = agentState === 'speaking' || agentState === 'thinking'
  const v = view.verdict
  const judging = view.phase === 'judging'

  let label = PHASE_LABEL[view.phase]
  if (view.phase === 'hold' && view.holdReason) label = HOLD_LABEL[view.holdReason]
  else if (view.phase === 'armed' && agentBusy) label = 'Agent talking — speak to interrupt'
  else if (view.phase === 'open_empty' && view.bargeIn) label = 'Listening under the agent…'

  const holdingActive = (v?.holding_floor ?? 0) >= 0.5 && view.turnOpen

  return (
    <div className="rounded-xl border border-border/80 bg-card/70 px-4 py-3 backdrop-blur-md" aria-live="polite">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
            Jev VAD · manual turns
          </p>
          <p className="mt-1 truncate text-sm font-medium text-foreground">{label}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium ${
              view.turnOpen ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                view.turnOpen ? 'animate-pulse bg-primary' : 'bg-muted-foreground/50'
              }`}
            />
            {view.turnOpen ? 'turn open' : 'turn closed'}
          </span>
          {holdingActive ? (
            <span className="inline-flex items-center rounded-md bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-400">
              thinking · patient
            </span>
          ) : null}
          {view.interrupted ? (
            <span className="inline-flex items-center rounded-md bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-400">
              interrupted
            </span>
          ) : null}
        </div>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
        <Bar label="complete" value={v?.turn_complete} threshold={v?.thresholds.turn_complete} active={judging} />
        <Bar
          label="to agent"
          value={v?.addressed_to_agent}
          threshold={v?.thresholds.addressed_to_agent}
          active={judging}
        />
        <Bar label="holding floor" value={v?.holding_floor} threshold={0.5} active={judging} />
        <Bar label="interrupting" value={v?.taking_floor} threshold={v?.thresholds.taking_floor} active={judging} />
      </div>

      <div className="mt-2 flex items-center gap-3">
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={view.message}>
          {view.message}
        </p>
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
          agent: {agentState ?? '—'} · {view.phase}
        </span>
      </div>

      {cost && cost.calls > 0 ? (
        <p className="mt-2 flex flex-wrap gap-x-3 font-mono text-[11px] tabular-nums text-muted-foreground">
          <span>
            cost: {cost.calls} call{cost.calls === 1 ? '' : 's'} · {totalTokens.toLocaleString()} tok (
            {cost.inputTokens.toLocaleString()} in / {cost.outputTokens.toLocaleString()} out)
          </span>
          {cost.lastTokens != null || cost.lastLatencyMs != null ? (
            <span>
              last:{cost.lastTokens != null ? ` ${cost.lastTokens} tok` : ''}
              {cost.lastLatencyMs != null ? ` · ${cost.lastLatencyMs}ms` : ''}
            </span>
          ) : null}
        </p>
      ) : null}
    </div>
  )
}
