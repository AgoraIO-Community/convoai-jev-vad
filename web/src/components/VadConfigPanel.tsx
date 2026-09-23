'use client'

import { Button } from '@/components/ui/button'
import { CONFIG_META, DEFAULT_CONFIG, type VadConfig, resetConfig, setConfig } from '@/lib/vad-config'

type Props = {
  config: VadConfig
  onClose?: () => void
}

type NumericKey = keyof typeof CONFIG_META
type BoolKey = 'impulsiveFilter' | 'addresseeGate' | 'semanticBargeIn'

const GROUPS: { name: (typeof CONFIG_META)[NumericKey]['group']; blurb: string; toggles: BoolKey[] }[] = [
  {
    name: 'Gate',
    blurb: 'Acoustic gate that opens the turn (manualSOS). Applies to the next onset.',
    toggles: ['impulsiveFilter'],
  },
  {
    name: 'Timing',
    blurb: 'Silence confirmation, re-check cadence and hard caps. Applies to the next judgment.',
    toggles: [],
  },
  {
    name: 'Judgment',
    blurb: 'Thresholds sent with every judgment. Change mid-turn and the next verdict uses them.',
    toggles: ['addresseeGate', 'semanticBargeIn'],
  },
]

const TOGGLE_META: Record<BoolKey, { label: string; hint: string }> = {
  impulsiveFilter: {
    label: 'drop impulsive bursts',
    hint: 'Locally drop single click/thump-shaped onsets before opening.',
  },
  addresseeGate: { label: 'side-talk hold', hint: 'Withhold EoS when addressed_to_agent is below its threshold.' },
  semanticBargeIn: {
    label: 'semantic barge-in',
    hint: 'Require taking_floor to interrupt. Off = any transcribed words interrupt.',
  },
}

function fmt(v: number, unit?: string, step?: number): string {
  const s = step != null && step < 1 ? v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '') : String(Math.round(v))
  return unit ? `${s} ${unit}` : s
}

function Slider({ k, value }: { k: NumericKey; value: number }) {
  const m = CONFIG_META[k]
  const changed = value !== DEFAULT_CONFIG[k]
  return (
    <label className="block" title={m.hint}>
      <div className="flex items-baseline justify-between gap-2">
        <span className={`truncate text-[11px] ${changed ? 'text-foreground' : 'text-muted-foreground'}`}>
          {m.label}
        </span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-foreground">
          {fmt(value, m.unit, m.step)}
          {changed ? (
            <button
              type="button"
              className="ml-1 text-muted-foreground hover:text-foreground"
              onClick={(e) => {
                e.preventDefault()
                setConfig({ [k]: DEFAULT_CONFIG[k] } as Partial<VadConfig>)
              }}
              title={`reset to ${fmt(DEFAULT_CONFIG[k], m.unit, m.step)}`}
            >
              ↺
            </button>
          ) : null}
        </span>
      </div>
      <input
        type="range"
        min={m.min}
        max={m.max}
        step={m.step}
        value={value}
        onChange={(e) => setConfig({ [k]: Number(e.target.value) } as Partial<VadConfig>)}
        className="mt-1 h-1.5 w-full cursor-pointer appearance-none rounded-full bg-muted accent-[hsl(var(--primary))]"
        aria-label={m.label}
      />
    </label>
  )
}

function Toggle({ k, value }: { k: BoolKey; value: boolean }) {
  const m = TOGGLE_META[k]
  return (
    <div className="flex items-center justify-between gap-3" title={m.hint}>
      <span className="text-[11px] text-muted-foreground">{m.label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={value}
        aria-label={m.label}
        onClick={() => setConfig({ [k]: !value } as Partial<VadConfig>)}
        className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${value ? 'bg-primary' : 'bg-muted'}`}
      >
        <span
          className={`absolute top-0.5 h-3 w-3 rounded-full bg-background transition-transform ${
            value ? 'translate-x-3.5' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>
  )
}

export function VadConfigPanel({ config, onClose }: Props) {
  const keys = Object.keys(CONFIG_META) as NumericKey[]
  const dirty = (Object.keys(DEFAULT_CONFIG) as (keyof VadConfig)[]).some((k) => config[k] !== DEFAULT_CONFIG[k])

  return (
    <div className="flex h-full flex-col rounded-xl border border-border/80 bg-card/95 backdrop-blur-md">
      <div className="flex items-center justify-between gap-2 border-b border-border/80 px-4 py-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
            Jev VAD · live tuning
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">Changes apply immediately and persist in this browser.</p>
        </div>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={!dirty}
            onClick={() => resetConfig()}
            title="Reset all to defaults"
          >
            Reset
          </Button>
          {onClose ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={onClose}
              aria-label="Close tuning panel"
            >
              ✕
            </Button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {GROUPS.map((g) => (
          <section key={g.name} className="mb-5 last:mb-0">
            <h3 className="text-xs font-semibold text-foreground">{g.name}</h3>
            <p className="mb-2 text-[11px] text-muted-foreground">{g.blurb}</p>
            <div className="space-y-3">
              {keys
                .filter((k) => CONFIG_META[k].group === g.name)
                .map((k) => (
                  <Slider key={k} k={k} value={config[k]} />
                ))}
              {g.toggles.map((k) => (
                <Toggle key={k} k={k} value={config[k]} />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
}
