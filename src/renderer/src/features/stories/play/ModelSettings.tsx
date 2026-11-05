// Text-model settings: every sampler the connector kind supports (the table in
// @shared/llm-params), the thinking toggle, and the context length — which on
// LM Studio is what the model gets loaded with, shown live ("Loaded in
// LM Studio · 16k context"). `ModelSettings` and `ContextSettings` are generic
// (chat can use them); `StoryModelSettings` is the play panel's AI models block,
// whose thinking lives in its own section (`StoryThinking.tsx`).
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Brain, ChevronDown, Dices, SlidersHorizontal, Users } from 'lucide-react'
import {
  CONTEXT_LOADS,
  LOAD_SUPPORT,
  PARAM_GROUP_LABEL,
  effortLabel,
  formatParam,
  isOff,
  paramFor,
  paramSpec,
  paramsFor,
  pickLoad,
  reasoningOptions,
  type LlmLoadOptions,
  type LlmLoadState,
  type LlmLoadTarget,
  type LlmParamKey,
  type LlmParamSpec,
  type LlmReasoning,
  type LlmSamplers
} from '@shared/llm-params'
import type { Adventure, AdventureSettings, LlmConnector, LlmKind, LlmModelInfo } from '@shared/types'
import { PhoneModelNote } from '@/components/offline'
import { Button } from '@/components/ui/button'
import { Segmented, Slider, SliderField, SwitchRow } from '@/components/ui/controls'
import { Input, Textarea } from '@/components/ui/input'
import { Badge, Spinner, StatusDot } from '@/components/ui/misc'
import { errorText, invoke, on } from '@/lib/api'
import { LLM_KIND_LABEL, contextWindow, modelLabel, type LlmChoice } from '@/lib/llm'
import { ease } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { useCollection } from '@/stores/db'
import { DEFAULT_CONTEXT, DEFAULT_RESPONSE, defaultSettings } from '../engine/defaults'
import { narratorThink } from '../engine/thinking'
import { INFO_FORMAT } from '@shared/story-text'
import { Accordion } from './bits'
import { ModelChooser } from './ModelChooser'
import { StoryThinkingSettings } from './StoryThinking'
import { PresetApply } from '../../chub/Presets'

export interface ModelParamValues extends LlmSamplers {
  temperature?: number
  topP?: number
  topK?: number
}

type SliderSpec = Pick<LlmParamSpec, 'label' | 'help' | 'min' | 'max' | 'step' | 'default' | 'off' | 'choices'>

const REASONING_LABEL: Record<LlmReasoning, string> = { off: 'Off', on: 'On', low: 'Low', medium: 'Medium', high: 'High' }

const kTokens = (n?: number): string => (!n ? '?' : n >= 1024 ? `${Math.round(n / 1024)}k` : String(n))

// ─── Hooks ───────────────────────────────────────────────────────────────────

/** The connector, its kind and the cached model info for a choice (reactive). */
export function useModelInfo(choice?: LlmChoice): { connector?: LlmConnector; kind?: LlmKind; info?: LlmModelInfo } {
  const all = useCollection('connectors')
  const connector = all.find((c): c is LlmConnector => c.category === 'llm' && c.id === choice?.connectorId)
  return { connector, kind: connector?.kind, info: connector?.models?.find((m) => m.id === choice?.model) }
}

const refreshed = new Set<string>()

/** LM Studio model lists cached before v1 lack max context and capabilities: refresh once per session. */
function useFreshModels(connector?: LlmConnector): void {
  useEffect(() => {
    if (connector?.kind !== 'lmstudio' || refreshed.has(connector.id)) return
    refreshed.add(connector.id)
    void invoke('llm:models', connector.id, true).catch(() => refreshed.delete(connector.id))
  }, [connector?.id, connector?.kind])
}

/** Live load state on LM Studio: polls while shown and follows `llm:loadState` events (turns load models too). */
export function useLoadState(choice: LlmChoice | undefined, kind: LlmKind | undefined): { state?: LlmLoadState; apply: (t: LlmLoadTarget) => Promise<void> } {
  const [state, setState] = useState<LlmLoadState>()
  const active = kind === 'lmstudio' && !!choice
  const cid = choice?.connectorId
  const model = choice?.model
  useEffect(() => {
    setState(undefined)
    if (!active || !cid || !model) return
    let alive = true
    const poll = (): void => {
      invoke('llm:loadState', cid, model)
        .then((s) => alive && setState(s))
        .catch(() => {})
    }
    poll()
    // Loads Stitch starts arrive as events; the poll only notices changes made in LM Studio itself.
    const timer = setInterval(() => document.visibilityState === 'visible' && poll(), 10000)
    const off = on('llm:loadState', (s) => {
      if (s.connectorId === cid && s.model === model) setState(s)
    })
    return () => {
      alive = false
      clearInterval(timer)
      off()
    }
  }, [active, cid, model])
  const apply = useCallback(
    async (target: LlmLoadTarget) => {
      if (!cid || !model) return
      setState((s) => ({ ...(s ?? { connectorId: cid, model }), state: 'loading', target, since: Date.now() }))
      try {
        setState(await invoke('llm:load', cid, model, target))
      } catch (err) {
        setState((s) => ({ ...(s ?? { connectorId: cid, model }), state: 'error', error: errorText(err), target }))
      }
    },
    [cid, model]
  )
  return { state, apply }
}

/** Does the loaded instance serve `t`? `exact` = same context, not just enough. */
function serves(s: LlmLoadState | undefined, t: LlmLoadTarget, exact: boolean): boolean {
  if (s?.state !== 'loaded') return false
  if (t.contextLength !== undefined && s.contextLength !== undefined && (exact ? s.contextLength !== t.contextLength : s.contextLength < t.contextLength)) return false
  const o = s.options ?? {}
  if (t.flashAttention !== undefined && o.flashAttention !== undefined && o.flashAttention !== t.flashAttention) return false
  if (t.offloadKvCache !== undefined && o.offloadKvCache !== undefined && o.offloadKvCache !== t.offloadKvCache) return false
  if (t.evalBatchSize !== undefined && o.evalBatchSize !== undefined && o.evalBatchSize !== t.evalBatchSize) return false
  return true
}

function useSeconds(since: number | undefined): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!since) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [since])
  return since ? Math.max(0, Math.round((now - since) / 1000)) : 0
}

// ─── Rows ────────────────────────────────────────────────────────────────────

function RowHead({ label, help }: { label: ReactNode; help?: ReactNode }): React.JSX.Element {
  return (
    <div>
      <div className="label-caps">{label}</div>
      {help && <div className="mt-1 text-[12px] font-medium text-fg-2">{help}</div>}
    </div>
  )
}

function ResetButton({ onClick, children }: { onClick: () => void; children: ReactNode }): React.JSX.Element {
  return (
    <motion.button
      initial={{ opacity: 0, x: 4 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 4 }}
      transition={{ duration: 0.18, ease }}
      className="text-[11px] font-semibold tracking-wide text-accent uppercase hover:brightness-125 max-md:-my-1.5 max-md:py-1.5"
      onClick={onClick}
    >
      {children}
    </motion.button>
  )
}

/**
 * Slider with an "unset" state: unset means the server's own default (nothing
 * is sent). `required` rows always hold a value; their reset goes to `fallback`.
 */
function ParamSlider({ spec, value, onChange, required, fallback }: { spec: SliderSpec; value: number | undefined; onChange: (v: number | undefined) => void; required?: boolean; fallback?: number }): React.JSX.Element {
  const unset = value === undefined
  const base = fallback ?? spec.default
  const shown = Math.min(spec.max, Math.max(spec.min, value ?? base))
  const canReset = required ? value !== base : !unset
  return (
    <div className="flex flex-col gap-2">
      <RowHead label={spec.label} help={spec.help} />
      <div className="flex min-h-5 items-center justify-between text-[12.5px]">
        <span className={cn('font-semibold tabular-nums transition-colors', unset && 'text-fg-3')}>{unset ? 'Default' : formatParam(spec, shown)}</span>
        <AnimatePresence initial={false}>
          {canReset && (
            <ResetButton key="reset" onClick={() => onChange(required ? base : undefined)}>
              {required ? `Reset (${formatParam(spec, base)})` : 'Reset'}
            </ResetButton>
          )}
        </AnimatePresence>
      </div>
      <Slider value={shown} onChange={onChange} min={spec.min} max={spec.max} step={spec.step} className={cn('transition-opacity duration-300', unset && 'opacity-45 hover:opacity-80')} />
    </div>
  )
}

function SeedRow({ spec, value, onChange }: { spec: LlmParamSpec; value: number | undefined; onChange: (v: number | undefined) => void }): React.JSX.Element {
  const [text, setText] = useState(value === undefined ? '' : String(value))
  useEffect(() => setText(value === undefined ? '' : String(value)), [value])
  const commit = (t: string): void => {
    const n = parseInt(t, 10)
    const next = Number.isFinite(n) ? Math.min(Math.max(0, n), spec.max) : undefined
    if (next !== value) onChange(next)
  }
  return (
    <div className="flex flex-col gap-2">
      <RowHead label={spec.label} help={spec.help} />
      <div className="flex items-center gap-2">
        <Input
          inputMode="numeric"
          aria-label="Seed"
          value={text}
          placeholder="Random"
          onChange={(e) => setText(e.target.value.replace(/\D/g, '').slice(0, 10))}
          onBlur={() => commit(text)}
          onKeyDown={(e) => e.key === 'Enter' && commit(text)}
          className="min-w-0 flex-1 tabular-nums"
        />
        <Button size="sm" variant="secondary" icon={<Dices />} onClick={() => onChange(Math.floor(Math.random() * spec.max))} className="max-md:h-9">
          Roll
        </Button>
        {value !== undefined && (
          <Button size="sm" variant="ghost" onClick={() => onChange(undefined)} className="max-md:h-9">
            Random
          </Button>
        )}
      </div>
    </div>
  )
}

function ChoiceRow({ spec, value, onChange }: { spec: LlmParamSpec; value: number | undefined; onChange: (v: number | undefined) => void }): React.JSX.Element {
  const off = spec.off ?? spec.default
  return (
    <div className="flex flex-col gap-2">
      <RowHead label={spec.label} help={spec.help} />
      <Segmented
        size="sm"
        className="w-full [&>button]:flex-1 [&>button]:justify-center"
        value={String(value ?? off)}
        onChange={(v) => onChange(Number(v) === off ? undefined : Number(v))}
        items={(spec.choices ?? []).map((c) => ({ value: String(c.value), label: c.label }))}
      />
    </div>
  )
}

/** Height reveal for rows that only matter while another sampler is on. */
function Reveal({ show, children }: { show: boolean; children: ReactNode }): React.JSX.Element {
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  )
}

// ─── Samplers ────────────────────────────────────────────────────────────────

/**
 * Every sampler the connector kind (and model) accepts: the common ones up top,
 * the rest under "Advanced samplers", plus Thinking when the model can switch it.
 * Values left unset are not sent — the server's default applies.
 */
export function ModelSettings({
  kind,
  model,
  values,
  onChange,
  required = [],
  defaults = {},
  reasoning,
  onReasoning,
  onResetAll,
  thinkingHelp = 'Let the model reason before it answers. Off is faster.'
}: {
  kind: LlmKind
  model?: LlmModelInfo
  values: ModelParamValues
  onChange: (key: LlmParamKey, value: number | undefined) => void
  /** Keys that always hold a value; their reset goes to `defaults[key]` instead of "server default". */
  required?: LlmParamKey[]
  defaults?: Partial<Record<LlmParamKey, number>>
  reasoning?: LlmReasoning
  onReasoning?: (r: LlmReasoning | undefined) => void
  onResetAll?: () => void
  thinkingHelp?: string
}): React.JSX.Element {
  const specs = paramsFor(kind, model).map((s) => paramFor(s, kind))
  const common = specs.filter((s) => s.group === 'common')
  const advanced = specs.filter((s) => s.group !== 'common')
  const groups = [...new Set(advanced.map((s) => s.group))].map((g) => [g, advanced.filter((s) => s.group === g)] as const)
  const setCount = advanced.filter((s) => values[s.key] !== undefined).length
  const [open, setOpen] = useState(setCount > 0)
  const think = onReasoning ? reasoningOptions(kind, model) : []
  const changed = specs.some((s) => (required.includes(s.key) ? values[s.key] !== (defaults[s.key] ?? s.default) : values[s.key] !== undefined)) || reasoning !== undefined
  const shown = (s: LlmParamSpec): boolean => !s.needs || !isOff(paramSpec(s.needs), values[s.needs])

  const row = (s: LlmParamSpec): React.JSX.Element => {
    const set = (v: number | undefined): void => onChange(s.key, v)
    if (s.control === 'seed') return <SeedRow key={s.key} spec={s} value={values[s.key]} onChange={set} />
    if (s.control === 'choice') return <ChoiceRow key={s.key} spec={s} value={values[s.key]} onChange={set} />
    return <ParamSlider key={s.key} spec={s} value={values[s.key]} onChange={set} required={required.includes(s.key)} fallback={defaults[s.key]} />
  }

  return (
    <div className="flex flex-col gap-5">
      {think.length >= 2 && onReasoning && (
        <div className="flex flex-col gap-2">
          <RowHead label="Thinking" help={`${thinkingHelp}${model?.reasoning?.default ? ` Auto = the model's default (${REASONING_LABEL[model.reasoning.default].toLowerCase()}).` : ''}`} />
          <Segmented
            caps
            size="sm"
            className="w-full [&>button]:flex-1 [&>button]:justify-center"
            value={reasoning ?? 'auto'}
            onChange={(v) => onReasoning(v === 'auto' ? undefined : (v as LlmReasoning))}
            items={[{ value: 'auto', label: 'Auto' }, ...think.map((o) => ({ value: o, label: REASONING_LABEL[o] }))]}
          />
        </div>
      )}
      {common.map(row)}
      {advanced.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-line bg-white/[0.02]">
          <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex h-10 w-full items-center gap-2 px-3 text-left transition-colors hover:bg-white/[0.03] max-md:h-11">
            <SlidersHorizontal className="size-3.5 text-fg-3" />
            <span className="flex-1 text-[11.5px] font-bold tracking-[0.06em] uppercase">Advanced samplers</span>
            {setCount > 0 && <Badge tone="accent">{setCount} set</Badge>}
            <motion.span animate={{ rotate: open ? 180 : 0 }} transition={{ duration: 0.3, ease }} className="text-fg-3">
              <ChevronDown className="size-4" />
            </motion.span>
          </button>
          <AnimatePresence initial={false}>
            {open && (
              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }}>
                <div className="flex flex-col gap-6 border-t border-line px-3 pt-4 pb-5">
                  {groups.map(([g, list]) => (
                    <div key={g} className="flex flex-col gap-4">
                      <div className="text-[10.5px] font-bold tracking-[0.1em] text-fg-3 uppercase">{PARAM_GROUP_LABEL[g]}</div>
                      {list.map((s) =>
                        s.needs ? (
                          <Reveal key={s.key} show={shown(s)}>
                            {row(s)}
                          </Reveal>
                        ) : (
                          row(s)
                        )
                      )}
                    </div>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
      {onResetAll && (
        <AnimatePresence initial={false}>
          {changed && (
            <motion.div key="reset-all" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={{ duration: 0.2, ease }} className="-mt-1 self-start">
              <Button size="sm" variant="ghost" onClick={onResetAll} className="tracking-wide uppercase">
                Reset all to defaults
              </Button>
            </motion.div>
          )}
        </AnimatePresence>
      )}
    </div>
  )
}

// ─── Context + loading ───────────────────────────────────────────────────────

const CONTEXT_HELP: Partial<Record<LlmKind, string>> = {
  lmstudio: 'How much of the story the AI sees at once. LM Studio loads the model with this context.',
  ollama: 'How much of the story the AI sees at once. Ollama runs the model with this context.',
  llamacpp: "How much of the story the AI sees at once. Stitch's llama.cpp engine reloads with at least this context.",
  device: 'How much of the story the AI sees at once. The phone loads the model with this context.'
}

function LoadStatus({ state, target, onApply }: { state?: LlmLoadState; target: LlmLoadTarget; onApply: () => void }): React.JSX.Element | null {
  const secs = useSeconds(state?.state === 'loading' ? state.since : undefined)
  if (!state || (state.state === 'unsupported' && !state.error)) return null
  const want = kTokens(target.contextLength)
  let icon: ReactNode = <StatusDot state="offline" />
  let text: string
  let action: string | undefined
  let tone = 'text-fg-2'
  switch (state.state) {
    case 'loading':
      icon = <Spinner className="size-3.5 text-accent" />
      text = `Loading in LM Studio… ${kTokens(state.target?.contextLength ?? target.contextLength)} context${secs >= 2 ? ` · ${secs}s` : ''}`
      break
    case 'loaded':
      if (serves(state, target, true)) {
        icon = <StatusDot state="online" />
        text = `Loaded in LM Studio · ${kTokens(state.contextLength)} context`
      } else if (serves(state, target, false)) {
        icon = <StatusDot state="online" />
        text = `Loaded in LM Studio with ${kTokens(state.contextLength)} context (using ${want})`
        action = `Reload at ${want}`
      } else {
        icon = <StatusDot state="warn" />
        text = `Loaded with ${kTokens(state.contextLength)} context — reloads with ${want} on your next turn`
        action = 'Apply now'
      }
      break
    case 'unloaded':
      text = `Not loaded — LM Studio loads it with ${want} context on your next turn`
      action = 'Load now'
      break
    case 'error':
      icon = <StatusDot state="warn" />
      text = state.error ?? "LM Studio couldn't load the model."
      tone = 'text-danger'
      action = 'Retry'
      break
    default:
      text = state.error ?? 'LM Studio is not reachable.'
  }
  return (
    <motion.div layout transition={{ duration: 0.25, ease }} className="-mt-1 flex items-start gap-2.5 rounded-xl border border-line bg-white/[0.03] px-3 py-2.5">
      <span className="grid h-4.5 w-3.5 shrink-0 place-items-center">{icon}</span>
      <AnimatePresence mode="wait" initial={false}>
        <motion.p key={`${state.state}-${action ?? ''}`} initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }} transition={{ duration: 0.18, ease }} className={cn('min-w-0 flex-1 text-[12px] leading-snug font-medium', tone)}>
          {text}
        </motion.p>
      </AnimatePresence>
      {action && (
        <Button size="xs" variant="secondary" onClick={onApply} className="-my-0.5 shrink-0 max-md:h-8 max-md:px-2.5">
          {action}
        </Button>
      )}
    </motion.div>
  )
}

const BATCH: SliderSpec = { label: 'Batch size', help: 'Prompt tokens read per step. Bigger reads long stories faster but uses more VRAM.', min: 32, max: 4096, step: 32, default: 512 }

function LoadOptionsRows({ kind, state, load, onLoad }: { kind: LlmKind; state?: LlmLoadState; load?: LlmLoadOptions; onLoad: (o: LlmLoadOptions | undefined) => void }): React.JSX.Element | null {
  const keys = LOAD_SUPPORT[kind] ?? []
  const [open, setOpen] = useState(!!pickLoad(load))
  if (!keys.length) return null
  const loaded = state?.state === 'loaded' ? state.options : undefined
  const set = (p: Partial<LlmLoadOptions>): void => onLoad(pickLoad({ ...load, ...p }))
  const toggle = (k: 'flashAttention' | 'offloadKvCache', label: string, help: string): React.JSX.Element => (
    <div className="flex flex-col gap-1.5">
      <SwitchRow label={label} help={help} checked={load?.[k] ?? loaded?.[k] ?? true} onChange={(v) => set({ [k]: v })} />
      {load?.[k] !== undefined && (
        <div className="self-start">
          <ResetButton onClick={() => set({ [k]: undefined })}>Use {kind === 'lmstudio' ? "LM Studio's" : 'the'} default</ResetButton>
        </div>
      )}
    </div>
  )
  return (
    <div className="overflow-hidden rounded-xl border border-line bg-white/[0.02]">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex h-10 w-full items-center gap-2 px-3 text-left transition-colors hover:bg-white/[0.03] max-md:h-11">
        <span className="flex-1 text-[11.5px] font-bold tracking-[0.06em] uppercase">Load settings</span>
        {pickLoad(load) && <Badge tone="accent">Custom</Badge>}
        <motion.span animate={{ rotate: open ? 180 : 0 }} transition={{ duration: 0.3, ease }} className="text-fg-3">
          <ChevronDown className="size-4" />
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }}>
            <div className="flex flex-col gap-5 border-t border-line px-3 pt-4 pb-5">
              {keys.includes('flashAttention') && toggle('flashAttention', 'Flash attention', 'Faster and lighter on VRAM on most GPUs.')}
              {keys.includes('offloadKvCache') && toggle('offloadKvCache', 'Context on GPU', 'Keep the KV cache in VRAM — much faster. Off fits a longer context by using system RAM.')}
              {keys.includes('evalBatchSize') && (
                <ParamSlider spec={{ ...BATCH, default: loaded?.evalBatchSize ?? BATCH.default }} value={load?.evalBatchSize} onChange={(v) => set({ evalBatchSize: v })} />
              )}
              {kind === 'lmstudio' && <p className="-mt-1 text-[11.5px] leading-snug text-fg-3">GPU offload and everything else follow the model's defaults in LM Studio. Changes reload the model.</p>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/**
 * Context length (its maximum is the model's own, not what's loaded right now)
 * plus, on LM Studio, the live load state and load settings. Changes are applied
 * to an already-loaded model after a short pause; otherwise on the next request.
 */
export function ContextSettings({
  choice,
  kind,
  model,
  value,
  onChange,
  fallback = DEFAULT_CONTEXT,
  load,
  onLoad
}: {
  choice?: LlmChoice
  kind?: LlmKind
  model?: LlmModelInfo
  value: number
  onChange: (v: number) => void
  fallback?: number
  load?: LlmLoadOptions
  onLoad?: (o: LlmLoadOptions | undefined) => void
}): React.JSX.Element {
  const { state, apply } = useLoadState(choice, kind)
  const max = Math.max(2048, state?.maxContextLength ?? model?.contextLength ?? 131072)
  const ctx = Math.min(value, max)
  const target: LlmLoadTarget = { contextLength: ctx, ...pickLoad(load) }
  const stateRef = useRef(state)
  stateRef.current = state
  const targetRef = useRef(target)
  targetRef.current = target
  // Only changes the user makes here are pushed to an already-loaded model — never on open.
  const dirty = useRef(false)
  const key = JSON.stringify(target)
  useEffect(() => {
    if (!dirty.current || kind !== 'lmstudio') return
    const t = setTimeout(() => {
      dirty.current = false
      const s = stateRef.current
      if (s?.state === 'loaded' && !serves(s, targetRef.current, true)) void apply(targetRef.current)
    }, 1500)
    return () => clearTimeout(t)
  }, [key, kind, apply])
  const help = (kind && CONTEXT_HELP[kind]) ?? 'How much of the story the AI can see at once.'
  return (
    <>
      <SliderField
        label="Context length"
        help={help}
        value={ctx}
        onChange={(v) => {
          dirty.current = true
          onChange(v)
        }}
        min={1024}
        max={max}
        step={256}
        defaultValue={Math.min(fallback, max)}
        format={(v) => `${v.toLocaleString()} tokens`}
      />
      {kind === 'lmstudio' && <LoadStatus state={state} target={target} onApply={() => void apply(target)} />}
      {kind && onLoad && CONTEXT_LOADS.includes(kind) && (
        <LoadOptionsRows
          kind={kind}
          state={state}
          load={load}
          onLoad={(o) => {
            dirty.current = true
            onLoad(o)
          }}
        />
      )}
    </>
  )
}

// ─── Story panel ─────────────────────────────────────────────────────────────

const STORY = defaultSettings()
const REQUIRED: LlmParamKey[] = ['temperature', 'topP', 'topK']
const STORY_DEFAULTS: Partial<Record<LlmParamKey, number>> = { temperature: STORY.temperature, topP: STORY.topP, topK: STORY.topK }

/** Play panel → Gameplay → AI models: story generator, memory system and model settings. */
/**
 * The INFO box (`@shared/story-text`): the narrator opens every reply with it, carried over from the last one — and
 * what it shows, for this story (unset = the default format).
 */
export function InfoBoxSettings({ adv, set }: { adv: Adventure; set: (p: Partial<AdventureSettings>) => void }): React.JSX.Element {
  const s = adv.settings
  const on = s.infoPanel !== false
  return (
    <>
      <SwitchRow
        label="INFO box"
        help="Every reply opens with the INFO box — turn, date, place, time and weather, then your alias, ability, health, occupation, inventory and relationships — carried over from the last one. Its pencil edits it; the next box carries your changes over. Off: the narrator writes only the story."
        checked={on}
        onChange={(v) => set({ infoPanel: v })}
      />
      <AnimatePresence initial={false}>
        {on && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div className="flex flex-col gap-1.5 pt-1">
              <span className="label-caps">Who keeps it</span>
              <Segmented
                size="sm"
                className="w-full [&>button]:flex-1 [&>button]:justify-center"
                value={s.infoBy ?? 'narrator'}
                onChange={(v) => set({ infoBy: v === 'narrator' ? undefined : v })}
                items={[
                  { value: 'narrator', label: 'The narrator' },
                  { value: 'stitch', label: 'Stitch' }
                ]}
              />
              <p className="text-[12px] leading-snug font-medium text-fg-2">
                {s.infoBy === 'stitch'
                  ? 'The narrator writes only the story. After each passage Stitch has the story model update the box in a short call of its own — the turn counted exactly, no field ever dropped — and the next turn waits for it.'
                  : 'The narrator writes the box at the top of every reply, carrying the last one over — no extra call. A small model can slip now and then; edit the box to fix it.'}
              </p>
            </div>
            <div className="flex flex-col gap-1.5 pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="label-caps">What it shows</span>
                {s.infoFormat !== undefined && (
                  <Button size="sm" variant="ghost" onClick={() => set({ infoFormat: undefined })}>
                    Reset
                  </Button>
                )}
              </div>
              <Textarea
                value={s.infoFormat ?? INFO_FORMAT}
                onChange={(e) => set({ infoFormat: e.target.value === INFO_FORMAT ? undefined : e.target.value })}
                rows={7}
                aria-label="What the INFO box shows"
                className="font-mono text-[12px] leading-relaxed"
              />
              <p className="text-[11.5px] text-fg-3">One field per line. {'{turn}'} is the turn number Stitch counts.</p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}

export function StoryModelSettings({ adv, set, model, onModel }: { adv: Adventure; set: (p: Partial<AdventureSettings>) => void; model?: LlmChoice; onModel: (c: LlmChoice) => void }): React.JSX.Element {
  const s = adv.settings
  const [changing, setChanging] = useState(false)
  const { connector: conn, kind, info } = useModelInfo(model)
  useFreshModels(conn)
  const values: ModelParamValues = { ...s.samplers, temperature: s.temperature, topP: s.topP, topK: s.topK }
  const onParam = (key: LlmParamKey, v: number | undefined): void => {
    if (key === 'temperature' || key === 'topP' || key === 'topK') {
      set({ [key]: v ?? STORY_DEFAULTS[key] })
      return
    }
    const next: LlmSamplers = { ...s.samplers, [key]: v }
    if (v === undefined) delete next[key]
    set({ samplers: Object.keys(next).length ? next : undefined })
  }
  // The narrator's thinking on this model and context: what it adds on top of each reply, its budget and the cap.
  const plan = narratorThink(s, kind, info, { contextLength: Math.min(s.contextLength, contextWindow(model) ?? Infinity) })
  const thinks = plan.runs !== undefined && plan.runs !== 'off' && plan.room > 0
  return (
    <>
      <div className="rounded-2xl border border-line bg-white/[0.03] p-4">
        <div className="label-caps">Story generator</div>
        <div className="mt-2 flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="truncate font-serif text-[17px] font-semibold">{modelLabel(model)}</div>
            <div className="truncate text-[11.5px] text-fg-3">
              {conn ? `${conn.name}${LLM_KIND_LABEL[conn.kind] !== conn.name ? ` · ${LLM_KIND_LABEL[conn.kind]}` : ''}` : 'Pick a model to play'}
              {info?.contextLength ? ` · ${kTokens(info.contextLength)} context` : ''}
              {plan.support.levels.length ? ' · thinking' : ''}
              {info?.vision ? ' · vision' : ''}
            </div>
          </div>
          <Button size="sm" variant={changing ? 'secondary' : 'glass'} onClick={() => setChanging((c) => !c)}>
            {changing ? 'Close' : 'Change'}
          </Button>
        </div>
        <PhoneModelNote className="mt-3" />
        <AnimatePresence initial={false}>
          {changing && (
            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
              <div className="pt-4">
                <ModelChooser current={model} onUse={onModel} onDone={() => setChanging(false)} />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <Accordion title="Memory system" icon={<Brain />} defaultOpen>
        <ContextSettings choice={model} kind={kind} model={info} value={s.contextLength} onChange={(v) => set({ contextLength: v })} load={s.load} onLoad={(load) => set({ load })} />
        <SwitchRow label="Memory" help="Every few turns, remember the scenes played, where things stand, the people in them and the goal (side panel → Memory). The AI reads them every turn." checked={s.memoryBank} onChange={(v) => set({ memoryBank: v })} />
        <SwitchRow label="Auto summarization" help="Also fold older passages into the Story Summary as they leave the context." checked={s.autoSummarize} onChange={(v) => set({ autoSummarize: v })} />
      </Accordion>

      <Accordion title="Storytelling" icon={<Users />} defaultOpen>
        <SwitchRow
          label="Living world"
          help="After each passage the story model notes what the other characters want and will do next, so they act on their own instead of waiting on you. A new scene opens on the place, this story’s own rules are read again every turn, and slips (a closing “What do you do?”, lists of options, leaked notes) are taken out. One short call per passage, while you read."
          checked={s.livingWorld !== false}
          onChange={(v) => set({ livingWorld: v })}
        />
        <SwitchRow
          label="Suggested replies"
          help={
            s.livingWorld !== false
              ? 'Up to three things you could do or say next, as chips over the turn box — a tap sends one. They come with the living world’s read, at no extra cost.'
              : 'Up to three things you could do or say next, as chips over the turn box — a tap sends one. Without the living world this is one short call per passage.'
          }
          checked={s.suggestReplies ?? s.livingWorld !== false}
          onChange={(v) => set({ suggestReplies: v })}
        />
        <InfoBoxSettings adv={adv} set={set} />
      </Accordion>

      <Accordion title="Model settings" icon={<SlidersHorizontal />} aside={kind ? <Badge>{LLM_KIND_LABEL[kind]}</Badge> : undefined}>
        <PresetApply onApply={set} />
        <SliderField
          label="Response length"
          help={`Maximum length of each AI reply${thinks ? ` (+ up to ${plan.room.toLocaleString()} thinking tokens at ${effortLabel(plan.runs!)})` : ''}.`}
          value={s.responseLength}
          onChange={(v) => set({ responseLength: v })}
          min={32}
          max={4096}
          step={8}
          defaultValue={DEFAULT_RESPONSE}
          format={(v) => `${v} tokens`}
        />
        <ModelSettings
          // No model yet: just temperature / top P / top K (the 'device' table). Thinking has its own section.
          kind={kind ?? 'device'}
          model={info}
          values={values}
          onChange={onParam}
          required={REQUIRED}
          defaults={STORY_DEFAULTS}
          onResetAll={() => set({ temperature: STORY.temperature, topP: STORY.topP, topK: STORY.topK, samplers: undefined })}
        />
      </Accordion>

      <StoryThinkingSettings settings={s} set={set} kind={kind} info={info} plan={plan} />
    </>
  )
}
