// Model server → a text model's load options and inference defaults, laid out like a desktop model server's load panel:
// the same form opens from Load model (Alt-click, or "Manually choose model load parameters") and as the side panel's
// Load tab. Stitch's llama.cpp engine takes every option (`settings.llama.models[id]`, llama-server's flags — main
// `services/llama`); LM Studio only what its REST load takes (context length, evaluation batch, flash attention, KV
// cache on the GPU — `settings.lmstudioLoad`). Inference = defaults for calls other apps make that leave them open
// (`settings.serve.models[id].inference`, main `services/serve withInference`).
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Brain, ChevronDown, CircleHelp, Cpu, Layers, MessageSquareText, MoreVertical, Plus, SlidersHorizontal, Braces, Trash2, Settings2, X } from 'lucide-react'
import type { LlamaPlan } from '@shared/llama'
import type { ServeInference, ServeModel } from '@shared/serve'
import type { LlamaModelLoad } from '@shared/types'
import { invoke } from '@/lib/api'
import { ease } from '@/lib/motion'
import { cn, formatBytes } from '@/lib/utils'
import { Input, Textarea } from '@/components/ui/input'
import { Checkbox, Slider, Switch } from '@/components/ui/controls'
import { Badge } from '@/components/ui/misc'
import { Menu, MenuItem, Select, Tooltip } from '@/components/ui/overlay'
import { Button, IconButton } from '@/components/ui/button'
import { useAppSettings, useSettings } from '@/stores/settings'
import { fromLmTarget, lmKey, type LoadEngine } from './load-keep'

export { cleanLoad, keepLoad, keepServeModel, loadEngineOf, toLmTarget, type LoadEngine } from './load-keep'

// ─── What a model can load with ──────────────────────────────────────────────

/** The load options kept for a model (llama.cpp's own, or LM Studio's in the same shape). */
export function useKeptLoad(m: ServeModel | undefined): LlamaModelLoad | undefined {
  const s = useAppSettings()
  if (!m?.model) return undefined
  if (m.connectorKind === 'llamacpp') return s.llama?.models?.[m.model] ?? undefined
  const t = s.lmstudioLoad?.[lmKey(m)]
  return t ? fromLmTarget(t) : undefined
}

/** The server's own settings for a text model: its API identifier, its inference defaults. */
export function useServeModel(id: string | undefined): { name?: string; inference?: ServeInference } {
  const s = useAppSettings().serve?.models
  return (id && s?.[id]) || {}
}

// ─── Small controls ──────────────────────────────────────────────────────────

/** A number field that keeps what's typed until it's done (blur / Enter); empty = unset. */
export function NumberBox({ value, onChange, placeholder, min, max, step, className, disabled }: { value: number | undefined; onChange: (v: number | undefined) => void; placeholder?: string; min?: number; max?: number; step?: number; className?: string; disabled?: boolean }): React.JSX.Element {
  const [text, setText] = useState(value === undefined ? '' : String(value))
  useEffect(() => setText(value === undefined ? '' : String(value)), [value])
  const commit = (): void => {
    const t = text.trim()
    if (!t) return onChange(undefined)
    let n = Number(t)
    if (!Number.isFinite(n)) return setText(value === undefined ? '' : String(value))
    if (min !== undefined) n = Math.max(min, n)
    if (max !== undefined) n = Math.min(max, n)
    if (step && step >= 1) n = Math.round(n)
    onChange(n)
    setText(String(n))
  }
  return (
    <Input
      value={text}
      disabled={disabled}
      inputMode="decimal"
      placeholder={placeholder}
      className={cn('h-7.5 w-[84px] text-right font-mono text-[12px]', className)}
      onChange={(e) => setText(e.target.value.replace(/[^\d.\-e]/gi, ''))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) commit()
      }}
    />
  )
}

function Help({ text }: { text: string }): React.JSX.Element {
  return (
    <Tooltip content={<span className="block max-w-[280px] leading-snug">{text}</span>}>
      <CircleHelp className="size-3.5 shrink-0 text-fg-3" />
    </Tooltip>
  )
}

function Reset({ on, onReset }: { on: boolean; onReset: () => void }): React.JSX.Element | null {
  if (!on) return null
  return (
    <Tooltip content="Back to the default">
      <button className="grid size-6 place-items-center rounded-md text-fg-3 transition-colors hover:text-fg" onClick={onReset} aria-label="Back to the default">
        <Trash2 className="size-3.5" />
      </button>
    </Tooltip>
  )
}

/** One setting: label, help, a reset while it's set, the control on the right, an optional slider under it. */
function Row({ label, help, tag, set, onReset, children, under, className }: { label: string; help: string; tag?: string; set?: boolean; onReset?: () => void; children?: React.ReactNode; under?: React.ReactNode; className?: string }): React.JSX.Element {
  return (
    <div className={cn('relative space-y-1.5 py-2', className)}>
      {/* A setting that differs from the default gets a lit bar on its left. */}
      {set && <span className="absolute top-2 bottom-2 -left-2.5 w-[2px] rounded-full bg-accent shadow-[0_0_6px_var(--glow)]" />}
      <div className="flex min-h-7.5 items-center gap-2">
        <span className="min-w-0 truncate text-[12.5px]" title={label}>
          {label}
        </span>
        {tag && <Badge tone="outline">{tag}</Badge>}
        <Help text={help} />
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {onReset && <Reset on={!!set} onReset={onReset} />}
          {children}
        </span>
      </div>
      {under}
    </div>
  )
}

function Section({ title, icon, children, open: start = true }: { title: string; icon?: React.ReactNode; children: React.ReactNode; open?: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(start)
  return (
    <div className="border-b border-line last:border-b-0">
      <button className="flex w-full items-center gap-2 py-2.5 text-left text-[13px] font-semibold" onClick={() => setOpen((o) => !o)}>
        {icon && <span className="text-fg-2 [&>svg]:size-3.5">{icon}</span>}
        {title}
        <ChevronDown className={cn('ml-auto size-4 text-fg-3 transition-transform duration-300', !open && '-rotate-90')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }} exit={{ height: 0, opacity: 0, overflow: 'hidden' }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
            <div className="divide-y divide-line/60 pb-2">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

const KV_TYPES = [
  { value: 'f16', label: 'F16 (full)' },
  { value: 'q8_0', label: 'Q8_0' },
  { value: 'q4_0', label: 'Q4_0' }
]
const TRISTATE = [
  { value: 'auto', label: 'Auto' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' }
]

// ─── The load form ───────────────────────────────────────────────────────────

/** What a model's file says (from the llama.cpp plan): layers, trained context, experts, MTP heads. */
export interface ModelFacts {
  layers?: number
  trainedCtx?: number
  experts?: number
  mtp?: boolean
}

/**
 * Every load option for a model on its engine. `value` = what's set (unset fields show the default as a placeholder);
 * `advanced` shows the rest of them. `defaults` = what an unset field means (the engine's settings).
 */
export function LoadForm({ engine, value, onChange, facts, maxCtx, advanced, sectioned }: { engine: LoadEngine; value: LlamaModelLoad; onChange: (v: LlamaModelLoad) => void; facts?: ModelFacts; maxCtx?: number; advanced: boolean; sectioned?: boolean }): React.JSX.Element {
  const llama = useAppSettings().llama
  const set = <K extends keyof LlamaModelLoad>(k: K, v: LlamaModelLoad[K]): void => onChange({ ...value, [k]: v })
  const clear = (...keys: (keyof LlamaModelLoad)[]): void => {
    const next = { ...value }
    for (const k of keys) delete next[k]
    onChange(next)
  }
  const isLlama = engine === 'llamacpp'
  const top = maxCtx ?? facts?.trainedCtx ?? 131072
  const ctx = value.ctx ?? (isLlama ? Math.min(llama?.ctx ?? 8192, top) : undefined)
  const layers = facts?.layers ?? 0
  const threads = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 8 : 8
  const ngl = value.gpuLayers === 'all' ? layers : typeof value.gpuLayers === 'number' ? value.gpuLayers : undefined

  const contextRows = (
    <>
      <Row label="Context Length" help="How many tokens the model holds at once — the prompt, the chat so far and the reply. More takes more memory. A call that needs more still reloads it bigger." set={value.ctx !== undefined} onReset={() => clear('ctx')} under={
        <div className="space-y-1">
          <Slider value={Math.min(ctx ?? 4096, top)} min={512} max={Math.max(1024, top)} step={512} onChange={(v) => set('ctx', v)} />
          {top ? <div className="text-[11px] text-fg-3">Model supports up to <span className="milled rounded px-1 font-mono text-fg-2">{top.toLocaleString()}</span> tokens</div> : null}
        </div>
      }>
        <NumberBox value={value.ctx} placeholder={ctx ? String(ctx) : 'Auto'} min={512} max={top} step={1} onChange={(v) => (v === undefined ? clear('ctx') : set('ctx', v))} />
      </Row>
      {isLlama && (
        <Row label="GPU Offload" help="Layers on the GPUs. Auto lets llama.cpp put as many as fit there and run the rest from RAM; fewer leaves room for other models." set={value.gpuLayers !== undefined} onReset={() => clear('gpuLayers')} under={layers ? <Slider value={ngl ?? layers} min={0} max={layers} step={1} onChange={(v) => set('gpuLayers', v >= layers ? 'all' : v)} /> : undefined}>
          <NumberBox value={ngl} placeholder={value.gpuLayers === undefined ? 'Auto' : 'All'} min={0} max={layers || 999} step={1} onChange={(v) => (v === undefined ? clear('gpuLayers') : set('gpuLayers', layers && v >= layers ? 'all' : v))} />
          {layers ? <span className="font-mono text-[11px] text-fg-3">/ {layers}</span> : null}
        </Row>
      )}
    </>
  )

  const advancedRows = (
    <>
      {isLlama && (
        <Row label="CPU Thread Pool Size" help="Threads llama.cpp uses for what runs on the CPU. Unset = llama.cpp decides." set={value.threads !== undefined} onReset={() => clear('threads')} under={<Slider value={value.threads ?? threads} min={1} max={threads} step={1} onChange={(v) => set('threads', v)} />}>
          <NumberBox value={value.threads} placeholder="Auto" min={1} max={threads} step={1} onChange={(v) => (v === undefined ? clear('threads') : set('threads', v))} />
        </Row>
      )}
      <Row label="Evaluation Batch Size" help="How many prompt tokens are read in one go. Bigger reads long prompts faster and takes more memory." set={value.batch !== undefined} onReset={() => clear('batch')}>
        <NumberBox value={value.batch} placeholder="2048" min={32} max={65536} step={1} onChange={(v) => (v === undefined ? clear('batch') : set('batch', v))} />
      </Row>
      {isLlama && (
        <>
          <Row label="Physical Batch Size" help="The batch the GPU works on at once (llama.cpp's micro-batch)." set={value.ubatch !== undefined} onReset={() => clear('ubatch')}>
            <NumberBox value={value.ubatch} placeholder="512" min={32} max={65536} step={1} onChange={(v) => (v === undefined ? clear('ubatch') : set('ubatch', v))} />
          </Row>
          <Row label="Max Concurrent Predictions" tag="Experimental" help="Replies it writes at once (llama-server's slots). They share the context length." set={value.parallel !== undefined} onReset={() => clear('parallel')}>
            <NumberBox value={value.parallel} placeholder="Auto" min={1} max={32} step={1} onChange={(v) => (v === undefined ? clear('parallel') : set('parallel', v))} />
          </Row>
          <Row label="Unified KV Cache" tag="Experimental" help="One cache shared by every slot instead of one each — the context goes where it's needed." set={value.kvUnified !== undefined} onReset={() => clear('kvUnified')}>
            <Switch size="sm" checked={value.kvUnified ?? true} onChange={(v) => set('kvUnified', v)} />
          </Row>
          <Row label="Context Checkpoints" help="Snapshots kept per slot so a long chat on a hybrid or sliding-window model doesn't reread everything after an edit." set={value.ctxCheckpoints !== undefined} onReset={() => clear('ctxCheckpoints')}>
            <NumberBox value={value.ctxCheckpoints} placeholder="32" min={0} max={256} step={1} onChange={(v) => (v === undefined ? clear('ctxCheckpoints') : set('ctxCheckpoints', v))} />
          </Row>
          <Row label="RoPE Frequency Base" help="Positional scaling, read from the model. Change it only for a model made to run longer than it was trained." set={value.ropeBase !== undefined}>
            <Checkbox checked={value.ropeBase === undefined} onChange={(v) => (v ? clear('ropeBase') : set('ropeBase', 10000))} label="Automatic" />
            {value.ropeBase === undefined ? <span className="w-[96px] text-right text-[12px] text-fg-3">Auto</span> : <NumberBox value={value.ropeBase} min={1} onChange={(v) => (v === undefined ? clear('ropeBase') : set('ropeBase', v))} />}
          </Row>
          <Row label="RoPE Frequency Scale" help="Context scaling factor: 0.5 stretches the context to twice what it was trained on." set={value.ropeScale !== undefined}>
            <Checkbox checked={value.ropeScale === undefined} onChange={(v) => (v ? clear('ropeScale') : set('ropeScale', 1))} label="Automatic" />
            {value.ropeScale === undefined ? <span className="w-[96px] text-right text-[12px] text-fg-3">Auto</span> : <NumberBox value={value.ropeScale} min={0.01} max={8} onChange={(v) => (v === undefined ? clear('ropeScale') : set('ropeScale', v))} />}
          </Row>
        </>
      )}
      <Row label="Offload KV Cache to GPU Memory" help="The context's cache on the GPU (fast). Off keeps it in RAM — slower, and it frees VRAM for more layers." set={value.kvOffload !== undefined} onReset={() => clear('kvOffload')}>
        <Switch size="sm" checked={value.kvOffload ?? (isLlama ? llama?.kvOffload !== false : true)} onChange={(v) => set('kvOffload', v)} />
      </Row>
      {isLlama && (
        <>
          <Row label="Keep Model in Memory" help="Lock the model in RAM so Windows never pages it out." set={value.mlock !== undefined} onReset={() => clear('mlock')}>
            <Switch size="sm" checked={value.mlock ?? !!llama?.mlock} onChange={(v) => set('mlock', v)} />
          </Row>
          <Row label="Try mmap()" help="Map the file instead of reading it in: loads faster and shares pages with the system. Off reads it whole." set={value.mmap !== undefined} onReset={() => clear('mmap')}>
            <Switch size="sm" checked={value.mmap ?? true} onChange={(v) => set('mmap', v)} />
          </Row>
          <Row label="On-Demand Tensor Loading" help="Big per-layer tables read from the disk as they're needed instead of kept in memory (Auto = only ones over 4 GB)." set={value.lazy !== undefined} onReset={() => clear('lazy')}>
            <Select size="sm" className="w-[110px]" value={value.lazy ?? 'auto'} onChange={(v) => set('lazy', v as LlamaModelLoad['lazy'])} options={TRISTATE} />
          </Row>
          <Row label="Seed" help="A fixed seed makes replies repeatable when a call doesn't send its own. Random = a new one each time." set={value.seed !== undefined}>
            <Checkbox checked={value.seed === undefined} onChange={(v) => (v ? clear('seed') : set('seed', 42))} label="Random seed" />
            <span className="text-[11.5px] text-fg-3">Random seed</span>
            {value.seed !== undefined && <NumberBox value={value.seed} min={0} step={1} onChange={(v) => (v === undefined ? clear('seed') : set('seed', v))} />}
          </Row>
          {facts?.experts ? (
            <Row label="MoE Weights in RAM" help="Mixture-of-experts layers whose experts stay in RAM (-1 = all of them): the GPU keeps the rest, so a big MoE model fits." set={value.moeCpu !== undefined} onReset={() => clear('moeCpu')}>
              <NumberBox value={value.moeCpu} placeholder="Auto" min={-1} max={layers || 999} step={1} onChange={(v) => (v === undefined ? clear('moeCpu') : set('moeCpu', v))} />
            </Row>
          ) : null}
          <Row
            label="Speculative Decoding"
            help="Write several tokens a step and keep the ones the model agrees with: faster replies, the same words. MTP uses the model's own prediction heads; n-gram looks back through the context."
            set={value.spec !== undefined}
            onReset={() => clear('spec', 'draftMax', 'draftMin', 'draftPMin')}
            under={
              value.spec && value.spec !== 'none' ? (
                <div className="milled ml-3 space-y-1 rounded-lg px-3 py-1">
                  <Row label="Max Draft Tokens" help="Most tokens drafted a step." set={value.draftMax !== undefined} onReset={() => clear('draftMax')}>
                    <NumberBox value={value.draftMax} placeholder="3" min={1} max={64} step={1} onChange={(v) => (v === undefined ? clear('draftMax') : set('draftMax', v))} />
                  </Row>
                  <Row label="Min Draft Tokens" help="Fewest tokens drafted a step." set={value.draftMin !== undefined} onReset={() => clear('draftMin')}>
                    <NumberBox value={value.draftMin} placeholder="0" min={0} max={64} step={1} onChange={(v) => (v === undefined ? clear('draftMin') : set('draftMin', v))} />
                  </Row>
                  <Row label="Draft Probability" help="A drafted token is kept only when it's at least this likely." set={value.draftPMin !== undefined} onReset={() => clear('draftPMin')}>
                    <NumberBox value={value.draftPMin} placeholder="0" min={0} max={1} onChange={(v) => (v === undefined ? clear('draftPMin') : set('draftPMin', v))} />
                  </Row>
                </div>
              ) : undefined
            }
          >
            <Select
              size="sm"
              className="w-[110px]"
              value={value.spec ?? 'none'}
              onChange={(v) => set('spec', v as LlamaModelLoad['spec'])}
              options={[{ value: 'none', label: 'Off' }, ...(facts?.mtp ? [{ value: 'draft-mtp', label: 'MTP' }] : []), { value: 'ngram-mod', label: 'N-gram' }]}
            />
          </Row>
        </>
      )}
      <Row label="Flash Attention" help="A faster attention kernel that also uses less memory. A quantized cache needs it." set={value.flashAttn !== undefined} onReset={() => clear('flashAttn')}>
        <Select size="sm" className="w-[110px]" value={value.flashAttn ?? (isLlama ? (llama?.flashAttn ?? 'auto') : 'auto')} onChange={(v) => set('flashAttn', v as LlamaModelLoad['flashAttn'])} options={TRISTATE} />
      </Row>
      {isLlama && (
        <>
          <Row label="K Cache Quantization Type" tag="Experimental" help="Store the context's keys at lower precision: about half (Q8) or a quarter (Q4) of the memory." set={value.kvType !== undefined} onReset={() => clear('kvType')}>
            <Select size="sm" className="w-[110px]" value={value.kvType ?? llama?.kvType ?? 'f16'} onChange={(v) => set('kvType', v as LlamaModelLoad['kvType'])} options={KV_TYPES} />
          </Row>
          <Row label="V Cache Quantization Type" tag="Experimental" help="The same for the context's values (needs flash attention)." set={value.kvTypeV !== undefined} onReset={() => clear('kvTypeV')}>
            <Select size="sm" className="w-[110px]" value={value.kvTypeV ?? value.kvType ?? llama?.kvType ?? 'f16'} onChange={(v) => set('kvTypeV', v as LlamaModelLoad['kvTypeV'])} options={KV_TYPES} />
          </Row>
        </>
      )}
      {!isLlama && <p className="py-2 text-[11.5px] leading-relaxed text-fg-3">LM Studio takes these from Stitch; the rest (GPU offload, threads, its cache types) are set in LM Studio itself.</p>}
    </>
  )

  if (sectioned)
    return (
      <div>
        <Section title="Context and Offload" icon={<Settings2 />}>
          {contextRows}
        </Section>
        <Section title="Advanced" icon={<Layers />}>
          {advancedRows}
        </Section>
      </div>
    )
  return (
    <div className="divide-y divide-line/60">
      {contextRows}
      {advanced && advancedRows}
    </div>
  )
}

/** Idle unload (llama.cpp's per-model idle minutes). */
export function TtlRow({ value, onChange }: { value: LlamaModelLoad; onChange: (v: LlamaModelLoad) => void }): React.JSX.Element {
  const on = value.idleUnload !== undefined && value.idleUnload > 0
  return (
    <Row label="Auto Unload If Idle (TTL)" help="If set, the model will be automatically unloaded after being idle for the specified amount of time." under={<div className="text-[11.5px] text-fg-3">If set, the model will be automatically unloaded after being idle for the specified amount of time.</div>}>
      <Checkbox checked={on} onChange={(v) => onChange(v ? { ...value, idleUnload: 60 } : Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'idleUnload')))} label="Auto unload if idle" />
      {on && (
        <>
          <NumberBox value={value.idleUnload} min={1} max={10080} step={1} className="w-[72px]" onChange={(v) => onChange({ ...value, idleUnload: v ?? 60 })} />
          <span className="text-[11.5px] text-fg-3">min</span>
        </>
      )}
    </Row>
  )
}

/** "GPU 16.4 GB · Total 24.2 GB" for a llama.cpp model with these options (the engine's own plan). */
export function useLoadEstimate(m: ServeModel | undefined, load: LlamaModelLoad): { plan?: LlamaPlan; facts?: ModelFacts } {
  const [plan, setPlan] = useState<LlamaPlan>()
  const key = JSON.stringify(load)
  const seq = useRef(0)
  useEffect(() => {
    if (m?.connectorKind !== 'llamacpp' || !m.model) return
    const n = ++seq.current
    const t = setTimeout(() => {
      void invoke('llama:plan', { model: m.model, ...(load.ctx ? { ctx: load.ctx } : {}), load })
        .then((p) => n === seq.current && setPlan(p))
        .catch(() => undefined)
    }, 250)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m?.id, key])
  const facts = useMemo<ModelFacts | undefined>(() => (plan?.model ? { layers: plan.model.layers, trainedCtx: plan.model.trainedCtx, experts: plan.model.experts, mtp: plan.model.mtp } : undefined), [plan])
  return { plan, facts }
}

export function EstimateBar({ plan }: { plan?: LlamaPlan }): React.JSX.Element | null {
  if (!plan) return null
  // What isn't left in RAM is on the GPUs (the devices' own figures count shared buffers twice).
  const gpu = Math.max(0, plan.need.total - plan.cpu)
  return (
    <div className="milled flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl px-3 py-2 text-[12px]">
      <span className="font-semibold">Estimated Memory Usage</span>
      <Badge tone="outline">Beta</Badge>
      <span className="ml-auto flex items-center gap-1.5 text-fg-2">
        GPU <span className="rounded-md border border-line px-1.5 py-0.5 font-mono text-[11.5px] text-fg">{formatBytes(gpu)}</span>
      </span>
      <span className="flex items-center gap-1.5 text-fg-2">
        Total <span className="rounded-md border border-line px-1.5 py-0.5 font-mono text-[11.5px] text-fg">{formatBytes(plan.need.total)}</span>
      </span>
      {plan.blocked ? <span className="w-full text-[11.5px] text-danger">{plan.blocked}</span> : plan.fit === 'partial' ? <span className="w-full text-[11.5px] text-warning">{plan.summary}</span> : null}
    </div>
  )
}

// ─── Inference defaults ──────────────────────────────────────────────────────

/** A setting that's on only while ticked (it fills calls that leave it open). */
function Opt({ label, help, on, onToggle, children }: { label: string; help: string; on: boolean; onToggle: (v: boolean) => void; children?: React.ReactNode }): React.JSX.Element {
  return (
    <Row label={label} help={help}>
      <Checkbox checked={on} onChange={onToggle} label={label} />
      <span className={cn(!on && 'pointer-events-none opacity-45')}>{children}</span>
    </Row>
  )
}

function StopStrings({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }): React.JSX.Element {
  const [text, setText] = useState('')
  return (
    <div className="space-y-1.5">
      <Input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Enter a string and press ⏎"
        className="h-7.5 text-[12px]"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && text && !value.includes(text)) {
            onChange([...value, text])
            setText('')
          }
        }}
      />
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {value.map((s) => (
            <span key={s} className="milled flex h-6 items-center gap-1 rounded-md pr-1 pl-2 font-mono text-[11px]">
              {JSON.stringify(s).slice(1, -1)}
              <button aria-label={`Remove ${s}`} className="text-fg-3 hover:text-fg" onClick={() => onChange(value.filter((x) => x !== s))}>
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

/** Inference presets (settings.serve.presets): pick one to apply it, save the current settings under a name. */
function Presets({ value, onChange }: { value: ServeInference; onChange: (v: ServeInference) => void }): React.JSX.Element {
  const all = useAppSettings().serve?.presets ?? {}
  const names = Object.keys(all).filter((n) => all[n])
  const [picked, setPicked] = useState<string>()
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')
  const save = async (): Promise<void> => {
    const n = name.trim()
    if (!n) return
    const update = useSettings.getState().update
    await update({ serve: { presets: { [n]: null } } } as never)
    await update({ serve: { presets: { [n]: value } } } as never)
    setPicked(n)
    setNaming(false)
    setName('')
  }
  const drop = async (n: string): Promise<void> => {
    await useSettings.getState().update({ serve: { presets: { [n]: null } } } as never)
    if (picked === n) setPicked(undefined)
  }
  return (
    <Section title="Preset" icon={<Layers />}>
      <div className="space-y-2 py-2">
        <Select
          size="sm"
          value={picked}
          placeholder="Select a Preset..."
          onChange={(n) => {
            setPicked(n)
            const p = all[n]
            if (p) onChange({ ...p })
          }}
          options={names.length ? names.map((n) => ({ value: n, label: n })) : [{ value: '__none', label: 'No presets yet', disabled: true }]}
        />
        <div className="flex items-center gap-2">
          {naming ? (
            <Input
              autoFocus
              value={name}
              placeholder="Preset name"
              className="h-7.5 flex-1 text-[12px]"
              onChange={(e) => setName(e.target.value)}
              onBlur={() => !name.trim() && setNaming(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void save()
                if (e.key === 'Escape') setNaming(false)
              }}
            />
          ) : (
            <Button size="sm" className="flex-1" icon={<Plus className="size-3.5" />} onClick={() => setNaming(true)}>
              Save Preset As...
            </Button>
          )}
          <Menu
            align="end"
            trigger={
              <IconButton label="Preset actions" size="sm">
                <MoreVertical />
              </IconButton>
            }
          >
            {picked ? (
              <MenuItem icon={<Trash2 />} onSelect={() => void drop(picked)}>
                Delete “{picked}”
              </MenuItem>
            ) : (
              <MenuItem disabled>Pick a preset first</MenuItem>
            )}
          </Menu>
        </div>
      </div>
    </Section>
  )
}

/** A text model's defaults for other apps' calls (LM Studio's Inference tab). */
export function InferenceForm({ value, onChange, thinks }: { value: ServeInference; onChange: (v: ServeInference) => void; thinks?: boolean }): React.JSX.Element {
  const set = <K extends keyof ServeInference>(k: K, v: ServeInference[K] | undefined): void => {
    const next = { ...value }
    if (v === undefined) delete next[k]
    else next[k] = v
    onChange(next)
  }
  const num = (k: 'temperature' | 'maxTokens' | 'topK' | 'repeatPenalty' | 'presencePenalty' | 'topP' | 'minP', fallback: number): { on: boolean; onToggle: (v: boolean) => void } => ({ on: value[k] !== undefined, onToggle: (v) => set(k, v ? fallback : undefined) })
  const [system, setSystem] = useState(value.system ?? '')
  useEffect(() => setSystem(value.system ?? ''), [value.system])
  return (
    <div>
      <Presets value={value} onChange={onChange} />
      <Section title="System Prompt" icon={<MessageSquareText />}>
        <div className="pt-1 text-[12px] text-fg-2">System Prompt</div>
        <div className="space-y-1 py-2">
          <Textarea value={system} onChange={(e) => setSystem(e.target.value)} onBlur={() => set('system', system.trim() ? system : undefined)} placeholder="Example, “Only answer in rhymes”" className="min-h-[150px] text-[12px]" />
          <div className="text-right text-[11px] text-fg-3">Token count: {system.trim() ? `~${Math.ceil(system.length / 4)}` : 'N/A'}</div>
        </div>
      </Section>
      {thinks && (
        <Section title="Reasoning" icon={<Brain />}>
          <Row
            label="Enable Thinking"
            help="Controls thinking for chat templates that support enable_thinking."
            set={value.thinking !== undefined}
            onReset={() => set('thinking', undefined)}
            under={<div className="text-[11.5px] text-fg-3">Controls thinking for chat templates that support enable_thinking.</div>}
          >
            <Switch size="sm" checked={value.thinking !== 'off'} onChange={(v) => set('thinking', v ? 'on' : 'off')} />
          </Row>
        </Section>
      )}
      <Section title="Settings" icon={<SlidersHorizontal />}>
        <Opt label="Temperature" help="Higher is more surprising, lower more focused." {...num('temperature', 0.8)}>
          <NumberBox value={value.temperature} placeholder="0.8" min={0} max={2} onChange={(v) => set('temperature', v)} />
        </Opt>
        <Opt label="Limit Response Length" help="The longest reply, in tokens." {...num('maxTokens', 2048)}>
          <NumberBox value={value.maxTokens} placeholder="2048" min={16} max={262144} step={1} onChange={(v) => set('maxTokens', v)} />
        </Opt>
        <Row label="Stop Strings" help="The reply ends where one of these would come next." under={<StopStrings value={value.stop ?? []} onChange={(v) => set('stop', v.length ? v : undefined)} />} />
      </Section>
      <Section title="Sampling" icon={<Cpu />}>
        <Opt label="Top K Sampling" help="Only sample from the K most likely tokens." {...num('topK', 40)}>
          <NumberBox value={value.topK} placeholder="40" min={0} max={500} step={1} onChange={(v) => set('topK', v)} />
        </Opt>
        <Opt label="Repeat Penalty" help="Discourages reusing recent words (1 = off)." {...num('repeatPenalty', 1.1)}>
          <NumberBox value={value.repeatPenalty} placeholder="1.1" min={1} max={2} onChange={(v) => set('repeatPenalty', v)} />
        </Opt>
        <Opt label="Presence Penalty" help="Nudges the model toward new words once something has appeared at all." {...num('presencePenalty', 0)}>
          <NumberBox value={value.presencePenalty} placeholder="0" min={-2} max={2} onChange={(v) => set('presencePenalty', v)} />
        </Opt>
        <Opt label="Top P Sampling" help="Minimum cumulative probability for the possible next tokens. Acts like temperature." {...num('topP', 0.95)}>
          <NumberBox value={value.topP} placeholder="0.95" min={0.01} max={1} onChange={(v) => set('topP', v)} />
        </Opt>
        <Opt label="Min P Sampling" help="Drop tokens less likely than this share of the top one." {...num('minP', 0.05)}>
          <NumberBox value={value.minP} placeholder="0.05" min={0} max={1} onChange={(v) => set('minP', v)} />
        </Opt>
      </Section>
      <Section title="Structured Output" icon={<Braces />}>
        <Row label="Structured Output" help="Answer with a JSON object unless the call asks for something else." set={!!value.json} onReset={() => set('json', undefined)}>
          <Switch size="sm" checked={!!value.json} onChange={(v) => set('json', v || undefined)} />
        </Row>
      </Section>
    </div>
  )
}
