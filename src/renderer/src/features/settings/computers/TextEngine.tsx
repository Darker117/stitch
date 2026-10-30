// Settings → Text engine: Stitch's llama.cpp. Every GGUF on this PC is a model under "llama.cpp" in
// the pickers; a chat that asks for another one loads it on demand. Engine (models, placement
// plan, loading rules), Hardware (GPUs, priority, strategy, resource monitor) and Runtime (builds) —
// and Strata, the big local model (`../engine/Strata.tsx`).
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { BrainCircuit, ChevronRight, Download, FolderOpen, Layers, Play, RefreshCw, RotateCcw, ScrollText, Search, ShieldCheck, Square, Timer, Zap } from 'lucide-react'
import type { GgufFile } from '@shared/ipc'
import { llamaModelSig } from '@shared/llama'
import type { AppSettings } from '@shared/types'
import { errorText, invoke, on } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { isPhone } from '@/lib/platform'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, SwitchRow, Tabs } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { Badge, Field, ProgressBar, SectionTitle, Spinner, StatusDot } from '@/components/ui/misc'
import { Dialog, Select } from '@/components/ui/overlay'
import { useClusterLive, useLlama } from '@/stores/cluster'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { ctxLabel, PlanView, useCountdown, usePlan } from '../engine/common'
import { EngineHardware } from '../engine/EngineHardware'
import { EngineRuntime } from '../engine/EngineRuntime'
import { StrataPanel } from '../engine/Strata'

const CONTEXTS = [2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144]
const IDLE = [0, 5, 10, 15, 30, 60]
type Guard = NonNullable<AppSettings['llama']['guardrail']>
const GUARDS: { value: Guard; label: string; help: string }[] = [
  { value: 'strict', label: 'Strict', help: 'Loads only what fits the free VRAM plus most of the free RAM, with headroom left for everything else.' },
  { value: 'balanced', label: 'Balanced', help: 'Loads what fits the free VRAM plus the free RAM.' },
  { value: 'relaxed', label: 'Relaxed', help: 'Also counts RAM other apps could give back — Windows pages them out, which can make the PC sluggish.' },
  { value: 'off', label: 'Off', help: 'No checks. A model far too big for this PC can freeze it.' }
]

function HfDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }): React.JSX.Element {
  const [repo, setRepo] = useState('Qwen/Qwen2.5-1.5B-Instruct-GGUF')
  const [files, setFiles] = useState<{ path: string; size: number }[] | null>(null)
  const [busy, setBusy] = useState(false)
  const search = async (): Promise<void> => {
    setBusy(true)
    try {
      setFiles(await invoke('llama:hfFiles', repo))
    } catch (err) {
      toast.error('Hugging Face', errorText(err))
      setFiles(null)
    } finally {
      setBusy(false)
    }
  }
  const get = async (path: string): Promise<void> => {
    try {
      await invoke('llama:download', repo, path)
      toast.success('Downloading', `${path.split('/').pop()} — it appears in the model list when it's done.`)
      onOpenChange(false)
    } catch (err) {
      toast.error('Download', errorText(err))
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Get a model from Hugging Face" description="Any repo with GGUF files works. Smaller quantisations (Q4_K_M) load faster and fit more GPUs." width={560}>
      <div className="space-y-4 p-5 max-md:px-4">
        <div className="flex gap-2">
          <Input value={repo} onChange={(e) => setRepo(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void search()} placeholder="owner/repo-GGUF" className="flex-1 font-mono text-[12px]" icon={<Search className="size-3.5" />} />
          <Button loading={busy} onClick={() => void search()}>
            Find files
          </Button>
        </div>
        {files && (
          <div className="max-h-[46vh] space-y-1 overflow-y-auto">
            {files.length === 0 && <div className="py-6 text-center text-[12.5px] text-fg-3">No GGUF files in this repo.</div>}
            {files.map((f) => (
              <div key={f.path} className="flex items-center gap-3 rounded-lg px-2.5 py-2 hover:bg-white/[0.05]">
                <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{f.path}</span>
                <span className="text-[11.5px] text-fg-3 tabular-nums">{formatBytes(f.size)}</span>
                <Button size="sm" icon={<Download className="size-3.5" />} onClick={() => void get(f.path)} className="max-md:h-9">
                  Get
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  )
}

const stateLabel = (s: string | undefined): string =>
  s === 'running' ? 'Loaded' : s === 'installing' ? 'Installing llama.cpp' : s === 'starting' ? 'Loading' : s === 'error' ? 'Stopped with an error' : s === 'missing' ? 'Not installed yet' : 'No model loaded'

function EngineTab({ onLayers }: { onLayers: (n: number | undefined) => void }): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const llama = useLlama()
  const cfg = settings.llama
  const [models, setModels] = useState<GgufFile[]>([])
  const [hf, setHf] = useState(false)
  const [logs, setLogs] = useState<string[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const plan = usePlan(cfg.model, cfg.ctx, llama)
  const unloadIn = useCountdown(llama?.unloadAt)
  useEffect(() => onLayers(plan?.model?.layers), [plan?.model?.layers])

  const loadModels = (refresh = false): void => void invoke('llama:models', refresh).then(setModels)
  useEffect(() => {
    loadModels(true)
    // A finished GGUF download shows up in the list.
    return on('download:progress', (d) => d.status === 'done' && d.folder === 'llm' && loadModels(true))
  }, [])

  const running = llama?.state === 'running'
  const working = llama?.state === 'starting' || llama?.state === 'installing'
  const loadedPath = running || working ? llama?.model : undefined
  // Placement settings changed since this model loaded.
  const stale = running && !!llama?.sig && llama.sig !== llamaModelSig(cfg, llama.modelId)

  const load = async (model?: string, ctx?: number): Promise<void> => {
    setBusy(model ?? 'default')
    try {
      await invoke('llama:load', { model, ctx })
    } catch (err) {
      toast.error('Text engine', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const browse = async (): Promise<void> => {
    const [p] = await invoke('sys:pickFiles', { title: 'Choose a GGUF model', filters: [{ name: 'GGUF model', extensions: ['gguf'] }] })
    if (p) {
      await update({ llama: { model: p } })
      loadModels(true)
    }
  }

  const modelOptions = models.map((m) => ({ value: m.path, label: m.name, hint: `${formatBytes(m.size)} · ${m.where}` }))
  if (cfg.model && !models.some((m) => m.path === cfg.model)) modelOptions.unshift({ value: cfg.model, label: cfg.model.split(/[\\/]/).pop()!.replace(/\.gguf$/i, ''), hint: 'Chosen file' })
  const guard = GUARDS.find((g) => g.value === (cfg.guardrail ?? 'balanced'))!
  const sorted = useMemo(() => [...models].sort((a, b) => Number(b.path === loadedPath) - Number(a.path === loadedPath)), [models, loadedPath])

  return (
    <div className="space-y-7">
      <div className="glass hairline space-y-4 rounded-2xl p-4 max-md:p-3.5">
        <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
          <StatusDot state={running ? 'online' : working ? 'busy' : llama?.state === 'error' ? 'warn' : 'offline'} />
          <span className="font-medium">{stateLabel(llama?.state)}</span>
          {(running || working) && llama?.modelId && <span className="min-w-0 truncate text-fg-2">{llama.modelId}</span>}
          {(running || working) && llama?.ctx && <Badge tone="outline">{ctxLabel(llama.ctx)} context</Badge>}
          <AnimatePresence>
            {running && llama?.tokensPerSecond !== undefined && (
              <motion.span initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={spring}>
                <Badge tone="accent">
                  <Zap className="size-3" /> {llama.tokensPerSecond.toFixed(1)} tok/s
                </Badge>
              </motion.span>
            )}
          </AnimatePresence>
          <div className="ml-auto flex items-center gap-1.5 max-md:ml-0 max-md:w-full">
            <Button size="sm" variant="ghost" className="max-md:h-9" icon={<ScrollText className="size-3.5" />} onClick={async () => setLogs(await invoke('llama:logs'))}>
              Log
            </Button>
            <AnimatePresence>
              {stale && (
                <motion.span initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9 }} transition={spring}>
                  <Button size="sm" variant="secondary" className="max-md:h-9" loading={busy === llama?.model} icon={<RotateCcw className="size-3.5" />} onClick={() => void load(llama?.model, llama?.ctx)}>
                    Reload to apply
                  </Button>
                </motion.span>
              )}
            </AnimatePresence>
            {running || working ? (
              <Button size="sm" className="max-md:ml-auto max-md:h-9" icon={<Square className="size-3" />} onClick={() => void invoke('llama:stop')}>
                {running ? 'Unload' : 'Stop'}
              </Button>
            ) : (
              <Button size="sm" variant="primary" className="max-md:ml-auto max-md:h-9" loading={busy === 'default'} disabled={!cfg.model} icon={<Play className="size-3" />} onClick={() => void load()}>
                Load
              </Button>
            )}
          </div>
        </div>

        <AnimatePresence initial={false}>
          {(working && llama?.step) || (llama?.state === 'error' && llama.error) || llama?.pending || (running && unloadIn) ? (
            <motion.div key="step" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="space-y-2">
              {working && llama?.step && (
                <>
                  <div className="flex items-center gap-2 text-[12px] text-fg-2">
                    <Spinner className="size-3.5" /> {llama.step.label}
                    {llama.step.progress !== undefined && <span className="tabular-nums text-fg-3">{Math.round(llama.step.progress * 100)}%</span>}
                  </div>
                  <ProgressBar value={llama.step.progress} />
                </>
              )}
              {llama?.pending && (
                <div className="flex items-center gap-2 text-[12px] text-fg-2">
                  <Spinner className="size-3.5" /> Switching to {llama.pending.model} ({ctxLabel(llama.pending.ctx)}) after the reply in progress…
                </div>
              )}
              {running && unloadIn && !llama?.pending && (
                <div className="flex items-center gap-2 text-[11.5px] text-fg-3">
                  <Timer className="size-3.5" /> Unloads after {unloadIn} more without requests.
                </div>
              )}
              {llama?.state === 'error' && llama.error && <div className="rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2.5 text-[12px] text-danger">{llama.error}</div>}
            </motion.div>
          ) : null}
        </AnimatePresence>

        <Field label="Default model" help="Loaded by Load, and for chats that don’t pick a model. Every GGUF below is also a model under “llama.cpp” in the model pickers.">
          <div className="flex gap-2 max-md:flex-wrap">
            <Select value={cfg.model} onChange={(model) => void update({ llama: { model } })} options={modelOptions} placeholder={models.length ? 'Choose a GGUF…' : 'No GGUF models found yet'} className="flex-1 max-md:basis-full" />
            <IconButton label="Rescan" variant="secondary" className="size-9 max-md:size-10" onClick={() => loadModels(true)}>
              <RefreshCw className="size-3.5" />
            </IconButton>
            {!isPhone && (
              <Button icon={<FolderOpen className="size-3.5" />} className="max-md:h-10 max-md:flex-1" onClick={() => void browse()}>
                Browse
              </Button>
            )}
            <Button icon={<Download className="size-3.5" />} className="max-md:h-10 max-md:flex-1" onClick={() => setHf(true)}>
              Hugging Face
            </Button>
          </div>
        </Field>

        <Field label="Default context" help="Tokens the model keeps in mind. A chat that asks for more reloads the model with that much.">
          <Select value={String(cfg.ctx)} onChange={(v) => void update({ llama: { ctx: Number(v) } })} options={CONTEXTS.map((c) => ({ value: String(c), label: `${ctxLabel(c)} tokens` }))} className="w-48 max-md:w-full" />
        </Field>

        <div className="space-y-2">
          <div className="label-caps">Where it goes</div>
          {cfg.model ? <PlanView plan={plan} llama={llama} /> : <p className="text-[12px] text-fg-3">Pick a model to see how it splits across your GPUs.</p>}
        </div>
      </div>

      <div className="space-y-3">
        <SectionTitle icon={<Layers />}>Models on this PC</SectionTitle>
        {sorted.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-4 py-5 text-center text-[12.5px] text-fg-3">No GGUF models yet — get one from Hugging Face, or put .gguf files in LM Studio’s models folder.</div>
        ) : (
          <div className="max-h-[360px] space-y-1.5 overflow-y-auto pr-1 max-md:max-h-none">
            {sorted.map((m) => {
              const isLoaded = m.path === loadedPath
              return (
                <motion.div key={m.path} layout transition={spring} className={cn('flex items-center gap-3 rounded-xl border px-3 py-2.5 max-md:flex-wrap', isLoaded ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_7%,transparent)]' : 'border-line bg-white/[0.02]')}>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-[12.5px] font-medium">{m.name}</span>
                      {m.path === cfg.model && <Badge tone="outline">Default</Badge>}
                      {isLoaded && <Badge tone={running ? 'success' : 'accent'}>{running ? 'Loaded' : 'Loading'}</Badge>}
                    </div>
                    <div className="truncate text-[11px] text-fg-3 tabular-nums">
                      {formatBytes(m.size)} · {m.where}
                    </div>
                  </div>
                  {!isLoaded && (
                    <Button size="sm" variant="ghost" className="max-md:ml-auto max-md:h-9" loading={busy === m.path} disabled={working} icon={<Play className="size-3" />} onClick={() => void load(m.path, cfg.ctx)}>
                      Load
                    </Button>
                  )}
                </motion.div>
              )
            })}
          </div>
        )}
      </div>

      <div className="space-y-3">
        <SectionTitle icon={<ShieldCheck />}>Loading</SectionTitle>
        <div className="glass hairline space-y-5 rounded-2xl p-4 max-md:p-3.5">
          <SwitchRow label="Load models on request" help="A chat or story that picks another GGUF loads it just in time (the current one unloads after its reply). Off: only the loaded model answers." checked={cfg.autoLoad !== false} onChange={(autoLoad) => void update({ llama: { autoLoad } })} />
          <div className="flex items-start justify-between gap-4 max-md:flex-col max-md:gap-2">
            <div className="min-w-0">
              <div className="label-caps">Unload when idle</div>
              <div className="mt-1 text-[12px] leading-snug font-medium text-fg-2">Frees VRAM for images and video; the next request loads the model again.</div>
            </div>
            <Select value={String(cfg.idleUnload ?? 0)} onChange={(v) => void update({ llama: { idleUnload: Number(v) } })} options={IDLE.map((m) => ({ value: String(m), label: m ? `After ${m} min` : 'Never' }))} className="w-40 shrink-0 max-md:w-full" />
          </div>
          <SwitchRow label="Load with Stitch" help="Load the default model when Stitch opens (after linked PCs connect)." checked={cfg.autoStart} onChange={(autoStart) => void update({ llama: { autoStart } })} />
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3 max-md:flex-col max-md:items-start">
              <div className="label-caps">Guardrails</div>
              <Segmented value={guard.value} onChange={(guardrail) => void update({ llama: { guardrail } })} items={GUARDS.map((g) => ({ value: g.value, label: g.label }))} size="sm" />
            </div>
            <AnimatePresence mode="wait" initial={false}>
              <motion.p key={guard.value} initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }} className="text-[12px] leading-snug font-medium text-fg-2">
                {guard.help}
              </motion.p>
            </AnimatePresence>
          </div>
        </div>
      </div>

      <HfDialog open={hf} onOpenChange={setHf} />
      <Dialog open={!!logs} onOpenChange={(o) => !o && setLogs(null)} title="llama.cpp · log" width={860}>
        <pre className="selectable max-h-[60vh] overflow-auto p-5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2">{logs?.join('\n') || 'No output yet.'}</pre>
      </Dialog>
    </div>
  )
}

type Part = 'engine' | 'hardware' | 'runtime' | 'strata'

/** Settings → Text engine. */
export function TextEngine(): React.JSX.Element {
  // Keeps llama:status events flowing and linked PCs' hardware fresh while the page is open.
  useClusterLive()
  const [params, setParams] = useSearchParams()
  const part = (['engine', 'hardware', 'runtime', 'strata'] as Part[]).find((p) => p === params.get('part')) ?? 'engine'
  const [layers, setLayers] = useState<number | undefined>()
  return (
    <div className="space-y-6">
      {part !== 'strata' && <div className="relative overflow-hidden rounded-2xl border border-line bg-white/[0.02] p-5 max-md:p-4">
        <div className="pointer-events-none absolute -top-20 -right-12 size-64 rounded-full bg-[radial-gradient(circle,var(--accent),transparent_65%)] opacity-20 blur-2xl" />
        <div className="relative flex items-start gap-4 max-md:gap-3.5">
          <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-grad text-white shadow-[0_10px_30px_-10px_var(--accent)]">
            <BrainCircuit className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold">Text engine · llama.cpp</div>
            <p className="mt-1 text-[12.5px] leading-relaxed text-fg-2">
              Runs GGUF models on your GPUs — this PC’s first, linked PCs’ when a model needs more — and runs what doesn’t fit from RAM. Chats and stories load the model they pick on demand.
            </p>
          </div>
        </div>
      </div>}
      <Tabs
        value={part}
        onChange={(p) => setParams({ tab: 'engine', part: p }, { replace: true })}
        items={[
          { value: 'engine', label: 'Engine' },
          { value: 'hardware', label: 'Hardware' },
          { value: 'runtime', label: 'Runtime' },
          { value: 'strata', label: 'Strata' }
        ]}
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={part} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.24, ease }}>
          {part === 'engine' && <EngineTab onLayers={setLayers} />}
          {part === 'hardware' && <EngineHardware layers={layers} />}
          {part === 'runtime' && <EngineRuntime />}
          {part === 'strata' && <StrataPanel />}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

/** Settings → Computers: the text engine lives in its own section; this card links there. */
export function TextEngineLink(): React.JSX.Element {
  const llama = useLlama()
  const [, setParams] = useSearchParams()
  const running = llama?.state === 'running'
  return (
    <motion.button
      whileTap={{ scale: 0.99 }}
      onClick={() => setParams({ tab: 'engine', part: 'hardware' })}
      className="glass hairline flex w-full items-center gap-3 rounded-2xl p-4 text-left transition-[background] duration-200 hover:bg-white/[0.04] max-md:p-3.5"
    >
      <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-grad text-white">
        <BrainCircuit className="size-4.5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[13.5px] font-semibold">
          Text engine · llama.cpp
          {running && <Badge tone="success">{llama?.modelId ?? 'Loaded'}</Badge>}
        </div>
        <div className="mt-0.5 text-[12px] text-fg-3">Spreads text models over this PC’s GPUs and your linked PCs’ — GPUs, priority and strategy in Settings → Text engine.</div>
      </div>
      <ChevronRight className="size-4 shrink-0 text-fg-3" />
    </motion.button>
  )
}
