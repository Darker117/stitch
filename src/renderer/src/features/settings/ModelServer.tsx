// Settings → Model server (`@shared/serve`, main `services/serve`): Stitch as a local inference server laid out like a
// desktop model server — rabbit OS3 and anything that speaks OpenAI's API use its text models, pictures (painted and
// edited), voice and hearing. The top bar holds the switch, the server settings, its keys and where it answers; under
// it the models loaded now (Eject) and loading (with how far, Cancel), the endpoints and the server log; beside them the
// model picked (Info · Load · Inference — `server/load-options.tsx`); Load model opens the list of everything it serves
// with what's loaded and the GPU memory in use — and it's how Stitch's own text model is switched: a text model picked
// there becomes the one the whole app uses (`settings.defaultLlm`) and loads at once when it runs on this PC (Settings →
// General, the command palette and `model_server use` come here). Alt-click (or "Manually choose model load parameters")
// opens the model's load options first. A key is optional: off until the user asks for one.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, AudioLines, Bot, Brain, Check, ChevronDown, ChevronRight, CircleHelp, Copy, Ear, Eye, ImageIcon, KeyRound, Link2, MoreHorizontal, Plus, Settings2, Trash2, Wand2, Waypoints, X } from 'lucide-react'
import type { GpuHolder, GpuMemory, LlamaStatus } from '@shared/ipc'
import type { LlmLoadState } from '@shared/llm-params'
import type { LlamaModelLoad } from '@shared/types'
import { SERVE_ENDPOINTS, SERVE_MODELS, SERVE_PORT, SERVE_UNLOAD_DEFAULT, type ServeCall, type ServeModel, type ServeStatus } from '@shared/serve'
import { invoke, on, errorText } from '@/lib/api'
import { ease } from '@/lib/motion'
import { cn, formatBytes } from '@/lib/utils'
import { Button, IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox, Segmented, Switch } from '@/components/ui/controls'
import { Badge, Kbd, ProgressBar } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, Popover, Tooltip } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'
import { ImageUseButton } from '@/components/image-settings'
import { useAppSettings, useSettings } from '@/stores/settings'
import { useLlama } from '@/stores/cluster'
import { toast } from '@/stores/toast'
import { EstimateBar, InferenceForm, keepLoad, keepServeModel, LoadForm, loadEngineOf, toLmTarget, TtlRow, useKeptLoad, useLoadEstimate, useServeModel } from './server/load-options'

// ─── Data ────────────────────────────────────────────────────────────────────

function useServe(): ServeStatus | null {
  const [s, setS] = useState<ServeStatus | null>(null)
  useEffect(() => {
    let live = true
    void invoke('serve:status').then((v) => live && setS(v))
    const off = on('serve:status', setS)
    return () => {
      live = false
      off()
    }
  }, [])
  return s
}

function useModels(): { models: ServeModel[] | null; read: () => void } {
  const [models, setModels] = useState<ServeModel[] | null>(null)
  const read = useCallback(() => void invoke('serve:models').then(setModels).catch(() => setModels([])), [])
  useEffect(read, [read])
  return { models, read }
}

function useMemory(): { mem: GpuMemory | null; read: () => void } {
  const [mem, setMem] = useState<GpuMemory | null>(null)
  const read = useCallback(() => void invoke('gpu:memory').then(setMem).catch(() => undefined), [])
  useEffect(() => {
    read()
    const t = setInterval(() => document.visibilityState === 'visible' && read(), 6000)
    return () => clearInterval(t)
  }, [read])
  return { mem, read }
}

/** LM Studio loads in progress (from its `llm:loadState` events; LM Studio says nothing about how far it is). */
function useLmLoads(): LlmLoadState[] {
  const [loads, setLoads] = useState<Record<string, LlmLoadState>>({})
  useEffect(
    () =>
      on('llm:loadState', (s) =>
        setLoads((now) => {
          const k = `${s.connectorId}::${s.model}`
          const next = { ...now }
          if (s.state === 'loading') next[k] = s
          else delete next[k]
          return next
        })
      ),
    []
  )
  return useMemo(() => Object.values(loads), [loads])
}

/** A model on its way into memory: Stitch's llama.cpp engine (with how far it is) or LM Studio. */
interface Loading {
  key: string
  model?: ServeModel
  name: string
  /** 0–1 when the engine says. */
  progress?: number
  step?: string
  since?: number
  size?: number
  parallel?: number
  /** Waiting for replies in flight before it switches. */
  waiting?: boolean
  cancel?: () => void
}

function loadingNow(llama: LlamaStatus | null, lm: LlmLoadState[], models: ServeModel[], own: Record<string, LlamaModelLoad | null> | undefined): Loading[] {
  const out: Loading[] = []
  const of = (kind: string, model: string | undefined, connectorId?: string): ServeModel | undefined => models.find((m) => !m.auto && m.connectorKind === kind && m.model === model && (!connectorId || m.connectorId === connectorId))
  if (llama?.state === 'starting' && llama.modelId) {
    const m = of('llamacpp', llama.modelId)
    out.push({ key: 'llama', model: m, name: llama.modelId, progress: llama.step?.progress, step: llama.step?.label, size: m?.size, parallel: own?.[llama.modelId]?.parallel ?? undefined, cancel: () => void invoke('llama:stop') })
  } else if (llama?.pending) {
    const m = of('llamacpp', llama.pending.model)
    out.push({ key: 'llama-next', model: m, name: llama.pending.model, waiting: true, step: 'Switching once the replies in flight are done', size: m?.size, cancel: () => void invoke('llama:stop') })
  }
  for (const s of lm) {
    const m = of('lmstudio', s.model, s.connectorId)
    out.push({ key: `lm:${s.connectorId}:${s.model}`, model: m, name: s.model, since: s.since, step: `LM Studio is loading it${s.target?.contextLength ? ` with ${s.target.contextLength.toLocaleString()} tokens of context` : ''}` })
  }
  return out
}

const copy = (text: string, what = 'Copied'): void => void navigator.clipboard.writeText(text).then(() => toast.success(what, text.length > 80 ? undefined : text))

/** What a holder of GPU memory is: text, pictures or voice. */
const holderKind = (h: GpuHolder): ServeModel['type'] => (h.kind === 'comfy' ? 'image' : h.kind === 'voice' ? 'voice' : 'text')

/** The served model a holder of GPU memory has loaded, when it can be told. */
function modelOfHolder(h: GpuHolder, models: ServeModel[]): ServeModel | undefined {
  const real = models.filter((m) => !m.auto)
  if (h.kind === 'llama') return real.find((m) => m.connectorKind === 'llamacpp' && m.loaded)
  if (h.kind === 'strata') return real.find((m) => m.connectorKind === 'strata')
  if (h.kind === 'voice') return models.find((m) => m.id === SERVE_MODELS.voice)
  if (h.kind === 'lmstudio' || h.kind === 'ollama') {
    const id = h.id.slice(h.id.indexOf(':') + 1)
    const names = (h.detail ?? '').toLowerCase()
    return real.find((m) => m.connectorId === id && !!m.model && (names.includes(m.model.toLowerCase()) || names.includes(m.name.slice(m.name.indexOf('·') + 1).trim().toLowerCase())))
  }
  return undefined
}

/** The holder that has this model loaded (to eject it). */
function holderOf(m: ServeModel, holders: GpuHolder[], models: ServeModel[]): GpuHolder | undefined {
  const target = m.auto && m.stands ? (models.find((x) => x.id === m.stands) ?? m) : m
  if (target.type === 'image' || target.type === 'edit') return holders.find((h) => h.kind === 'comfy')
  return holders.find((h) => modelOfHolder(h, models)?.id === target.id)
}

const TYPE_LABEL: Record<ServeModel['type'], string> = { text: 'llm', image: 'image', edit: 'edit', voice: 'voice', hear: 'hearing', embedding: 'embed' }
const TYPE_ICON: Record<ServeModel['type'], React.ReactNode> = { text: <Bot />, image: <ImageIcon />, edit: <Wand2 />, voice: <AudioLines />, hear: <Ear />, embedding: <Waypoints /> }

function TypeChip({ type, className }: { type: ServeModel['type']; className?: string }): React.JSX.Element {
  return <span className={cn('milled inline-flex h-6 shrink-0 items-center rounded-md px-2 font-mono text-[11px] text-fg-2', className)}>{TYPE_LABEL[type]}</span>
}

/** Small lit chips for what a model can do. */
function Caps({ m }: { m: ServeModel }): React.JSX.Element | null {
  const caps: { key: string; icon: React.ReactNode; tip: string }[] = []
  if (m.tags?.includes('vision')) caps.push({ key: 'vision', icon: <Eye />, tip: 'Reads pictures' })
  if (m.tags?.includes('thinks')) caps.push({ key: 'thinks', icon: <Brain />, tip: 'Thinks before answering' })
  if (m.tags?.includes('references') || m.type === 'edit') caps.push({ key: 'refs', icon: <ImageIcon />, tip: m.type === 'edit' ? 'Changes the pictures it’s sent' : 'Takes reference pictures' })
  if (!caps.length) return null
  return (
    <span className="flex items-center gap-1">
      {caps.map((c) => (
        <Tooltip key={c.key} content={c.tip}>
          <span className="clay-pressed glow-accent grid size-6 place-items-center rounded-md [&>svg]:size-3.5">{c.icon}</span>
        </Tooltip>
      ))}
    </span>
  )
}

/** A request to try a model with from a terminal. */
function curlFor(m: ServeModel, base: string, keyed: boolean): string {
  const auth = keyed ? ` \\\n  -H "Authorization: Bearer $STITCH_KEY"` : ''
  const json = (path: string, body: unknown): string => `curl ${base}${path}${auth} \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body)}'`
  switch (m.type) {
    case 'image':
      return json('/images/generations', { model: m.id, prompt: 'a lighthouse at dusk', size: '1024x1024' })
    case 'edit':
      return `curl ${base}/images/edits${auth} \\\n  -F model=${m.id} \\\n  -F prompt="make it night" \\\n  -F "image[]=@picture.png"`
    case 'voice':
      return `${json('/audio/speech', { model: m.id, input: 'Hello from Stitch.' })} \\\n  -o hello.wav`
    case 'hear':
      return `curl ${base}/audio/transcriptions${auth} \\\n  -F model=${m.id} \\\n  -F file=@recording.wav`
    case 'embedding':
      return json('/embeddings', { model: m.id, input: 'Hello' })
    default:
      return json('/chat/completions', { model: m.id, messages: [{ role: 'user', content: 'Hello!' }] })
  }
}

// ─── Top bar ─────────────────────────────────────────────────────────────────

function SettingRow({ label, help, children }: { label: string; help: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 border-b border-line px-3 py-2.5 last:border-b-0">
      <span className="text-[12.5px]">{label}</span>
      <Tooltip content={<span className="block max-w-[260px] leading-snug">{help}</span>}>
        <CircleHelp className="size-3.5 shrink-0 text-fg-3" />
      </Tooltip>
      <span className="ml-auto flex items-center gap-2">{children}</span>
    </div>
  )
}

function ServerSettings({ status, onKeys }: { status: ServeStatus; onKeys: () => void }): React.JSX.Element {
  const serve = useAppSettings().serve ?? {}
  const update = useSettings((s) => s.update)
  const set = (patch: typeof serve): void => void update({ serve: { ...serve, ...patch } })
  const [port, setPort] = useState(String(status.port))
  const [idle, setIdle] = useState(String(status.unloadAfter || SERVE_UNLOAD_DEFAULT))
  useEffect(() => setPort(String(status.port)), [status.port])
  useEffect(() => setIdle(String(status.unloadAfter || SERVE_UNLOAD_DEFAULT)), [status.unloadAfter])
  return (
    <Popover
      align="start"
      className="w-[min(420px,92vw)] p-0"
      trigger={
        <Button size="sm" icon={<Settings2 className="size-3.5" />}>
          Server settings
        </Button>
      }
    >
      <div className="py-1" data-agent-block="credentials">
        <SettingRow label="Port" help={`The port it answers on (${SERVE_PORT} unless you change it).`}>
          <Input
            value={port}
            inputMode="numeric"
            className="h-7.5 w-[92px] text-right font-mono text-[12px]"
            onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
            onBlur={() => {
              const n = Number(port)
              if (n >= 1024 && n < 65536 && n !== status.port) set({ port: n })
              else setPort(String(status.port))
            }}
          />
        </SettingRow>
        <div className="border-b border-line">
          <SettingRow label="Require a key" help="When it’s on, only calls that send one of the server’s keys (Authorization: Bearer <key>) are answered. Off (the default) = apps on this PC — and on your network, when it’s served there — call it without one.">
            <Switch size="sm" checked={status.requireKey} onChange={(v) => set({ requireKey: v })} />
          </SettingRow>
          <div className="-mt-1 flex items-center gap-2 px-3 pb-2.5 text-[11.5px] text-fg-3">
            Keys made: <span className="milled rounded px-1.5 font-mono text-fg-2">{status.keys.length}</span>
            <Button size="xs" className="ml-auto" onClick={onKeys}>
              Manage keys
            </Button>
          </div>
        </div>
        <SettingRow label="Serve on my network" help="Devices on your network (private and Tailscale addresses only) reach it too. Off = this PC only — rabbit OS3’s Local model works that way, its helper runs on this PC.">
          <Switch size="sm" checked={status.host === 'lan'} onChange={(v) => set({ host: v ? 'lan' : 'local' })} />
        </SettingRow>
        <SettingRow label="Let web pages call it" help="CORS for any site. Leave it off unless a page you trust needs it — any site you open could start renders otherwise.">
          <Switch size="sm" checked={status.cors} onChange={(v) => set({ cors: v })} />
        </SettingRow>
        <div>
          <SettingRow label="Unload unused models" help="Picture models on Stitch’s ComfyUI and its llama.cpp engine let go after this long without a call, unless Stitch itself used them since. LM Studio and Ollama keep their own idle settings.">
            <Switch size="sm" checked={status.unloadAfter > 0} onChange={(v) => set({ unloadAfter: v ? Number(idle) || SERVE_UNLOAD_DEFAULT : 0 })} />
          </SettingRow>
          {status.unloadAfter > 0 && (
            <div className="-mt-1 flex items-center gap-2 px-3 pb-2.5 text-[11.5px] text-fg-3">
              Idle for
              <Input
                value={idle}
                inputMode="numeric"
                className="ml-auto h-7 w-[72px] text-right font-mono text-[12px]"
                onChange={(e) => setIdle(e.target.value.replace(/\D/g, '').slice(0, 4))}
                onBlur={() => {
                  const n = Number(idle)
                  if (n >= 1 && n !== status.unloadAfter) set({ unloadAfter: n })
                  else setIdle(String(status.unloadAfter))
                }}
              />
              minutes
            </div>
          )}
        </div>
      </div>
    </Popover>
  )
}

const when = (t: number): string => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

function KeysDialog({ open, onOpenChange, status }: { open: boolean; onOpenChange: (o: boolean) => void; status: ServeStatus }): React.JSX.Element {
  const [name, setName] = useState('rabbit OS3')
  const [made, setMade] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const make = async (): Promise<void> => {
    setBusy(true)
    try {
      setMade((await invoke('serve:newKey', name)).secret)
    } catch (err) {
      toast.error('Couldn’t make a key', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const close = (o: boolean): void => {
    onOpenChange(o)
    if (!o) {
      setMade(null)
      setName('rabbit OS3')
    }
  }
  return (
    <Dialog open={open} onOpenChange={close} title="Keys" description="One key per app, pasted into its API key field. Stitch keeps only a fingerprint of each, so a key shows once — when it’s made." width={520}>
      <div className="space-y-3 p-5" data-agent-block="credentials">
        <div className="space-y-1.5">
          {status.keys.length ? (
            status.keys.map((k) => (
              <div key={k.id} className="milled flex items-center gap-3 rounded-xl px-3 py-2">
                <KeyRound className="size-3.5 shrink-0 text-fg-3" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-semibold">{k.name}</div>
                  <div className="truncate text-[11px] text-fg-3">
                    <span className="font-mono">{k.preview}</span> · made {when(k.createdAt)}
                    {k.lastUsedAt ? ` · last used ${when(k.lastUsedAt)}` : ' · not used yet'}
                  </div>
                </div>
                <IconButton label={`Revoke ${k.name}`} size="sm" onClick={() => void invoke('serve:dropKey', k.id).then(() => toast.success('Key revoked', `${k.name} can’t call Stitch any more.`))}>
                  <Trash2 />
                </IconButton>
              </div>
            ))
          ) : (
            <p className="text-[12px] text-fg-3">No keys yet.</p>
          )}
        </div>
        <AnimatePresence mode="wait" initial={false}>
          {made ? (
            <motion.div key="made" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="space-y-2">
              <div className="label-caps">Your new key — copy it now</div>
              <div className="milled flex items-center gap-2 rounded-lg py-1 pr-1 pl-3">
                <span className="selectable min-w-0 flex-1 truncate font-mono text-[12px]">{made}</span>
                <IconButton label="Copy the key" size="sm" onClick={() => copy(made, 'Key copied')}>
                  <Copy />
                </IconButton>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setMade(null)}>
                Make another
              </Button>
            </motion.div>
          ) : (
            <motion.div key="new" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <div className="label-caps mb-1.5">A key for</div>
                <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="rabbit OS3" onKeyDown={(e) => e.key === 'Enter' && name.trim() && void make()} />
              </div>
              <Button variant="primary" icon={<Plus className="size-3.5" />} loading={busy} disabled={!name.trim()} onClick={() => void make()}>
                Make a key
              </Button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Dialog>
  )
}

function TopBar({ status, onLoad, onKeys, current, loading }: { status: ServeStatus; onLoad: () => void; onKeys: () => void; current?: ServeModel; loading?: Loading }): React.JSX.Element {
  const update = useSettings((s) => s.update)
  const serve = useAppSettings().serve ?? {}
  const live = status.on && !!status.urls.length && !status.error
  return (
    <div className="glass hairline space-y-3 rounded-2xl p-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="milled flex h-8 items-center gap-2.5 rounded-lg pr-1.5 pl-3 text-[12.5px]">
          Status: <span className={cn('font-semibold', live ? 'text-fg' : status.error ? 'text-danger' : 'text-fg-2')}>{live ? (status.busy ? `Answering ${status.busy}` : 'Running') : status.on ? (status.error ? 'Couldn’t start' : 'Starting…') : 'Off'}</span>
          <Switch size="sm" checked={status.on} onChange={(v) => void update({ serve: { ...serve, on: v, ...(serve.unloadAfter === undefined ? { unloadAfter: SERVE_UNLOAD_DEFAULT } : {}) } })} />
        </div>
        <ServerSettings status={status} onKeys={onKeys} />
        <Button size="sm" icon={<KeyRound className="size-3.5" />} onClick={onKeys}>
          Keys
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn('text-[12.5px] font-medium', live ? 'text-success' : 'text-fg-3')}>Reachable at:</span>
        {live ? (
          status.urls.map((u) => (
            <span key={u} className="milled flex h-8 items-center gap-1 rounded-lg pr-1 pl-3">
              <span className="selectable font-mono text-[12px]">{u}</span>
              <IconButton label="Copy address" size="xs" onClick={() => copy(u)}>
                <Copy />
              </IconButton>
            </span>
          ))
        ) : (
          <span className="text-[12px] text-fg-3">{status.error ?? 'Turn it on to give other apps an address.'}</span>
        )}
        <button onClick={onLoad} className="milled ml-auto flex h-8 max-w-[300px] items-center gap-2 rounded-lg px-3 text-left text-[12px] transition-colors hover:text-fg" title="Switch Stitch’s text model">
          <Bot className="size-3.5 shrink-0 text-fg-3" />
          <span className="text-fg-3">Text model:</span>
          <span className="truncate font-semibold text-fg">{current ? current.name.slice(current.name.indexOf('·') + 1).trim() || current.name : 'none yet'}</span>
          {loading && (
            <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] text-accent">
              <Loader size={12} />
              {loading.progress !== undefined ? `${(loading.progress * 100).toFixed(0)}%` : 'loading'}
            </span>
          )}
          <ChevronDown className="size-3.5 shrink-0 text-fg-3" />
        </button>
        <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} onClick={onLoad}>
          Load model
        </Button>
      </div>
      {live && status.requireKey && !status.keys.length && <p className="text-[11.5px] text-warning">Calls need a key and there isn’t one yet — make one under Keys.</p>}
    </div>
  )
}

// ─── Loaded models ───────────────────────────────────────────────────────────

/** Seconds since `since`, ticking. */
function useElapsed(since: number | undefined): number | undefined {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!since) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [since])
  return since ? Math.max(0, Math.round((now - since) / 1000)) : undefined
}

function LoadingCard({ l, on, onPick }: { l: Loading; on: boolean; onPick: (id: string) => void }): React.JSX.Element {
  const secs = useElapsed(l.since)
  const pct = l.progress !== undefined ? `${(l.progress * 100).toFixed(2)}%` : secs !== undefined ? `${secs} s` : ''
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.98 }}
      transition={{ duration: 0.25, ease }}
      onClick={() => l.model && onPick(l.model.id)}
      className={cn('glass hairline space-y-2.5 rounded-2xl p-3', l.model && 'cursor-pointer', on && 'ring-1 ring-[color-mix(in_oklab,var(--accent)_55%,transparent)]')}
    >
      <div className="flex items-center gap-2">
        <span className="milled flex h-6 items-center gap-1.5 rounded-md px-2 font-mono text-[11px] text-accent">
          {l.waiting ? 'WAITING' : 'LOADING'} {pct}
          <Loader size={12} />
        </span>
        {l.step && <span className="truncate text-[11.5px] text-fg-3">{l.step}</span>}
        {l.model && <ChevronRight className="ml-auto size-4 shrink-0 text-fg-3" />}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 max-w-full space-y-1">
          <span className="milled flex h-7 min-w-0 items-center gap-2 rounded-lg px-2.5">
            <span className="font-mono text-[11px] text-fg-3">llm</span>
            <span className="truncate font-mono text-[12px] text-accent">{l.model?.alias ?? l.name}</span>
          </span>
          <ProgressBar value={l.waiting ? undefined : l.progress} />
        </div>
        {l.model && <Caps m={l.model} />}
        {l.model && (
          <IconButton
            label="Copy its model name"
            size="sm"
            onClick={(e) => {
              e.stopPropagation()
              copy(l.model!.alias ?? l.model!.id, 'Model name copied')
            }}
          >
            <Copy />
          </IconButton>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-2">
          {l.size ? (
            <span className="milled flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] text-fg-3">
              Size <span className="font-mono text-fg">{formatBytes(l.size)}</span>
            </span>
          ) : null}
          {l.parallel ? (
            <span className="milled flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] text-fg-3">
              Parallel <span className="font-mono text-fg">{l.parallel}</span>
            </span>
          ) : null}
          {l.cancel && (
            <Button
              size="sm"
              icon={<X className="size-3.5" />}
              onClick={(e) => {
                e.stopPropagation()
                l.cancel?.()
              }}
            >
              Cancel
            </Button>
          )}
        </span>
      </div>
    </motion.div>
  )
}

function LoadedModels({ holders, loading, models, picked, onPick, onEject, ejecting, base, keyed, ready }: { holders: GpuHolder[]; loading: Loading[]; models: ServeModel[]; picked?: string; onPick: (id: string) => void; onEject: (h: GpuHolder) => void; ejecting?: string; base: string; keyed: boolean; ready: boolean }): React.JSX.Element {
  // A model being loaded shows as its loading card, not as the engine holding memory.
  const shown = loading.some((l) => l.key === 'llama') ? holders.filter((h) => h.kind !== 'llama') : holders
  return (
    <div className="space-y-2">
      <div className="text-[14px] font-semibold">Loaded models</div>
      <AnimatePresence initial={false}>
        {loading.map((l) => (
          <LoadingCard key={l.key} l={l} on={!!l.model && l.model.id === picked} onPick={onPick} />
        ))}
      </AnimatePresence>
      {!ready ? (
        <div className="flex justify-center py-5">
          <Loader size={22} />
        </div>
      ) : shown.length ? (
        shown.map((h) => {
          const m = modelOfHolder(h, models)
          const on = !!m && m.id === picked
          return (
            <div key={h.id} onClick={() => m && onPick(m.id)} className={cn('glass hairline space-y-2.5 rounded-2xl p-3 transition-shadow', m && 'cursor-pointer', on && 'ring-1 ring-[color-mix(in_oklab,var(--accent)_55%,transparent)]')}>
              <div className="flex items-center gap-2">
                <Badge tone={h.busy ? 'warning' : 'success'}>{h.busy ? 'WORKING' : 'READY'}</Badge>
                <span className="truncate text-[11.5px] text-fg-3">
                  {h.label}
                  {h.pc ? ` · ${h.pc}` : ''}
                </span>
                {m && <ChevronRight className="ml-auto size-4 text-fg-3" />}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="milled flex h-7 min-w-0 max-w-full items-center gap-2 rounded-lg px-2.5">
                  <span className="font-mono text-[11px] text-fg-3">{TYPE_LABEL[holderKind(h)]}</span>
                  <span className="truncate font-mono text-[12px] text-accent">{m?.model ?? m?.id ?? h.detail ?? h.label}</span>
                </span>
                {m && <Caps m={m} />}
                {m && (
                  <IconButton
                    label="Copy its model name"
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation()
                      copy(m.id, 'Model name copied')
                    }}
                  >
                    <Copy />
                  </IconButton>
                )}
                {m && (
                  <span onClick={(e) => e.stopPropagation()}>
                    <Menu
                      trigger={
                        <Button size="sm" variant="ghost" iconRight={<ChevronDown className="size-3" />}>
                          {'<>'} curl
                        </Button>
                      }
                    >
                      <MenuItem icon={<Copy />} onSelect={() => copy(curlFor(m, base, keyed), 'curl copied')}>
                        Copy a curl that calls it
                      </MenuItem>
                      <MenuItem icon={<Link2 />} onSelect={() => copy(base)}>
                        Copy the address
                      </MenuItem>
                    </Menu>
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {h.bytes ? (
                  <span className="milled flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] text-fg-3">
                    Size <span className="font-mono text-fg">{formatBytes(h.bytes)}</span>
                  </span>
                ) : null}
                {m?.contextLength ? (
                  <span className="milled flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] text-fg-3">
                    Context <span className="font-mono text-fg">{m.contextLength.toLocaleString()}</span>
                  </span>
                ) : null}
                <Button
                  size="sm"
                  className="ml-auto"
                  loading={ejecting === h.id}
                  onClick={(e) => {
                    e.stopPropagation()
                    onEject(h)
                  }}
                >
                  Eject
                </Button>
              </div>
            </div>
          )
        })
      ) : loading.length ? null : (
        <div className="milled rounded-2xl px-4 py-5 text-center text-[12px] text-fg-3">
          Nothing is loaded — a call loads what it needs, or pick one with Load model (<Kbd>Alt</Kbd>-click for its load options).
        </div>
      )}
    </div>
  )
}

// ─── Endpoints ───────────────────────────────────────────────────────────────

const NAMES: { id: string; what: string }[] = [
  { id: SERVE_MODELS.text, what: 'Stitch’s default text model (Settings → General). Any OpenAI model name works too.' },
  { id: SERVE_MODELS.image, what: 'The picture model Settings → Images → Chats & agents chose, else the best installed.' },
  { id: SERVE_MODELS.edit, what: 'Stitch’s image editor (Settings → Images → Image edits).' },
  { id: SERVE_MODELS.voice, what: 'Stitch’s default voice; voice:<a character> speaks as them.' },
  { id: SERVE_MODELS.hear, what: 'Stitch’s speech-to-text. whisper-1 works too.' }
]

function Endpoints(): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const [tab, setTab] = useState<'openai' | 'names'>('openai')
  return (
    <div className="glass hairline rounded-2xl">
      <button className="flex w-full items-center gap-2 px-4 py-3 text-left" onClick={() => setOpen((o) => !o)}>
        <span className="text-[13px] font-semibold">Supported endpoints</span>
        <ChevronDown className={cn('ml-auto size-4 text-fg-3 transition-transform duration-300', !open && '-rotate-90')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="space-y-3 border-t border-line px-4 pt-3 pb-4">
              <Segmented
                size="sm"
                value={tab}
                onChange={setTab}
                items={[
                  { value: 'openai', label: 'OpenAI-compatible' },
                  { value: 'names', label: 'Stitch’s model names' }
                ]}
              />
              {tab === 'openai'
                ? SERVE_ENDPOINTS.map((e) => (
                    <div key={e.path} className="flex items-center gap-2 text-[12px]">
                      <span className={cn('w-9 shrink-0 font-mono text-[10.5px] font-semibold', e.method === 'GET' ? 'text-success' : 'text-accent')}>{e.method}</span>
                      <span className="selectable font-mono">{e.path}</span>
                      <Tooltip content={e.what}>
                        <CircleHelp className="size-3.5 shrink-0 text-fg-3" />
                      </Tooltip>
                    </div>
                  ))
                : NAMES.map((n) => (
                    <div key={n.id} className="flex items-center gap-2 text-[12px]">
                      <span className="selectable w-[110px] shrink-0 font-mono">{n.id}</span>
                      <span className="truncate text-fg-3">{n.what}</span>
                    </div>
                  ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// ─── Server log ──────────────────────────────────────────────────────────────

const stamp = (t: number): string => {
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
const took = (ms: number): string => (ms >= 60_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`)

function LogLine({ c }: { c: ServeCall }): React.JSX.Element {
  const level = c.event?.level ?? (c.status >= 500 ? 'error' : c.status >= 400 ? 'warn' : 'info')
  const tone = level === 'error' ? 'text-danger' : level === 'warn' ? 'text-warning' : 'text-accent'
  return (
    <div className="grid grid-cols-[auto_1fr] gap-x-3 py-0.5">
      <span className="text-fg-3">
        {stamp(c.at)} <span className={tone}>[{level.toUpperCase()}]</span>
      </span>
      <span className="min-w-0 break-words text-fg-2">
        {c.event ? (
          c.event.text
        ) : (
          <>
            <span className="text-fg">
              {c.method} {c.path}
            </span>{' '}
            → {c.status || '…'} in {took(c.ms)}
            {c.client ? ` · ${c.client}` : ''}
            {c.model || c.ran ? (
              <span className="block">
                {c.model ? `asked for ${c.model}` : 'no model named'}
                {c.ran ? ` · ran on ${c.ran}` : ''}
              </span>
            ) : null}
            {c.sent ? <span className="block text-fg-3">sent: {c.sent}</span> : null}
            {c.error ? <span className="block text-danger">{c.error}</span> : null}
          </>
        )}
      </span>
    </div>
  )
}

function ServerLog({ calls }: { calls: ServeCall[] }): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const box = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => [...calls].reverse(), [calls])
  useEffect(() => {
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines, open])
  return (
    <div className="glass hairline rounded-2xl">
      <div className="flex items-center gap-1 px-4 py-2.5">
        <span className="text-[13px] font-semibold">Server log</span>
        <span className="ml-auto" />
        <IconButton label="Clear the log" size="sm" onClick={() => void invoke('serve:clearLog')}>
          <Trash2 />
        </IconButton>
        <IconButton label={open ? 'Fold the log' : 'Open the log'} size="sm" onClick={() => setOpen((o) => !o)}>
          <ChevronDown className={cn('transition-transform duration-300', !open && '-rotate-90')} />
        </IconButton>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div ref={box} className="selectable milled mx-2 mb-2 h-[280px] overflow-y-auto rounded-xl px-3 py-2 font-mono text-[11.5px] leading-relaxed">
              {lines.length ? lines.map((c, i) => <LogLine key={`${c.at}-${i}`} c={c} />) : <div className="py-8 text-center text-fg-3">No calls yet — each call an app makes shows here, with what it sent and what ran it.</div>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// ─── The model picked ────────────────────────────────────────────────────────

function InfoRow({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 py-1.5">
      <span className="w-[92px] shrink-0 text-[12px] text-fg-3">{label}</span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">{children}</span>
    </div>
  )
}

const Pill = ({ children }: { children: React.ReactNode }): React.JSX.Element => <span className="milled inline-flex h-6 max-w-full items-center truncate rounded-md px-2 font-mono text-[11px] text-fg-2">{children}</span>

function CopyField({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="space-y-1">
      <div className="text-[12px] text-fg-3">{label}</div>
      <div className="milled flex items-center gap-2 rounded-lg py-1 pr-1 pl-3">
        <span className="selectable min-w-0 flex-1 truncate font-mono text-[12px]">{value}</span>
        <IconButton label={`Copy ${label.toLowerCase()}`} size="xs" onClick={() => copy(value)}>
          <Copy />
        </IconButton>
      </div>
    </div>
  )
}

/** A model's load options and API identifier, edited in the side panel's Load tab (kept as they change). */
function LoadTab({ target, holder, loading, inUse, onUse, onLoad, onEject, busy }: { target: ServeModel; holder?: GpuHolder; loading?: Loading; inUse: boolean; onUse: (m: ServeModel) => void; onLoad: (m: ServeModel, load?: LlamaModelLoad) => void; onEject: (h: GpuHolder) => void; busy?: string }): React.JSX.Element {
  const engine = loadEngineOf(target)
  const kept = useKeptLoad(target)
  const [value, setValue] = useState<LlamaModelLoad>(kept ?? {})
  const keptKey = JSON.stringify(kept ?? {})
  useEffect(() => setValue(kept ?? {}), [target.id, keptKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const { plan, facts } = useLoadEstimate(target, value)
  const lm = useLmMax(target)
  // Kept a moment after the last change (one settings write per pause).
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const change = (v: LlamaModelLoad): void => {
    setValue(v)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => void keepLoad(target, v), 500)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const note =
    target.type === 'text'
      ? target.connectorKind === 'llamacpp'
        ? 'Stitch’s llama.cpp engine loads it with these when a call asks for it, one model at a time. Changes apply the next time it loads.'
        : target.connectorKind === 'lmstudio'
          ? 'LM Studio loads it with these when Stitch loads it — a call that needs more context still reloads it bigger.'
          : target.connectorKind === 'ollama'
            ? 'Ollama loads it when a call asks for it.'
            : 'It runs on its provider’s servers — nothing to load here.'
      : target.type === 'image' || target.type === 'edit'
        ? 'It loads on Stitch’s ComfyUI with the first call and stays there for the next one; Eject frees ComfyUI’s models.'
        : 'It loads with the first call.'
  return (
    <div className="space-y-3">
      <p className="text-[12px] leading-relaxed text-fg-2">{note}</p>
      <div className="flex flex-wrap gap-2">
        {target.type === 'text' && target.connectorId && !inUse && (
          <Button size="sm" variant="primary" icon={<Check className="size-3.5" />} onClick={() => onUse(target)}>
            Use it everywhere
          </Button>
        )}
        {engine && !holder && !loading && (
          <Button size="sm" loading={busy === `load:${target.id}`} onClick={() => onLoad(target, value)}>
            Load it now
          </Button>
        )}
        {engine && holder && !loading && (
          <Button size="sm" onClick={() => onLoad(target, value)}>
            Reload with these
          </Button>
        )}
        {holder && (
          <Button size="sm" loading={busy === holder.id} onClick={() => onEject(holder)}>
            Eject {holder.kind === 'comfy' ? 'ComfyUI’s models' : ''}
          </Button>
        )}
        {loading?.cancel && (
          <Button size="sm" icon={<X className="size-3.5" />} onClick={loading.cancel}>
            Cancel loading
          </Button>
        )}
      </div>
      {holder?.busy ? <p className="text-[11.5px] text-warning">It’s working right now — Eject lets go once that’s done.</p> : null}
      {engine && (
        <>
          {engine === 'llamacpp' && <EstimateBar plan={plan} />}
          {engine === 'llamacpp' && <TtlRow value={value} onChange={change} />}
          <LoadForm engine={engine} value={value} onChange={change} facts={facts} maxCtx={lm} advanced sectioned />
        </>
      )}
    </div>
  )
}

/** LM Studio's own most context for a model (read from its load state). */
function useLmMax(m: ServeModel | undefined): number | undefined {
  const [max, setMax] = useState<number>()
  useEffect(() => {
    setMax(undefined)
    if (m?.connectorKind !== 'lmstudio' || !m.connectorId || !m.model) return
    let live = true
    void invoke('llm:loadState', m.connectorId, m.model)
      .then((s) => live && setMax(s.maxContextLength))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [m?.connectorId, m?.connectorKind, m?.model])
  return max ?? m?.contextLength
}

/** A text model's defaults for other apps' calls, kept as they change. */
function InferenceTab({ target }: { target: ServeModel }): React.JSX.Element {
  const own = useServeModel(target.id)
  const [value, setValue] = useState(own.inference ?? {})
  const ownKey = JSON.stringify(own.inference ?? {})
  useEffect(() => setValue(own.inference ?? {}), [target.id, ownKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <InferenceForm
      value={value}
      thinks={target.tags?.includes('thinks')}
      onChange={(v) => {
        setValue(v)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => void keepServeModel(target.id, { inference: v }), 500)
      }}
    />
  )
}

function ModelPanel({ m, models, holders, loading, base, keyed, onEject, onLoad, onUse, inUse, busy }: { m?: ServeModel; models: ServeModel[]; holders: GpuHolder[]; loading: Loading[]; base: string; keyed: boolean; onEject: (h: GpuHolder) => void; onLoad: (m: ServeModel, load?: LlamaModelLoad) => void; onUse: (m: ServeModel) => void; inUse: (m: ServeModel) => boolean; busy?: string }): React.JSX.Element {
  const [tab, setTab] = useState<'info' | 'load' | 'inference'>('info')
  if (!m)
    return (
      <div className="glass hairline rounded-2xl p-4 text-[12px] text-fg-3">
        <Loader size={20} />
      </div>
    )
  const runs = m.auto && m.stands ? models.find((x) => x.id === m.stands) : undefined
  const holder = holderOf(m, holders, models)
  const target = runs ?? m
  const load = loading.find((l) => l.model?.id === target.id)
  const asked = target.alias ?? m.alias ?? m.id
  const text = target.type === 'text' && !!target.connectorId
  const tabs = [
    { value: 'info' as const, label: 'Info' },
    { value: 'load' as const, label: 'Load' },
    ...(text ? [{ value: 'inference' as const, label: 'Inference' }] : [])
  ]
  const shownTab = tab === 'inference' && !text ? 'info' : tab
  return (
    <div className="glass hairline space-y-3 rounded-2xl p-4">
      <div className="flex items-center gap-2">
        <span className="clay-pressed glow-accent grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5">{TYPE_ICON[m.type]}</span>
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">{m.name}</span>
        {target.type === 'text' && inUse(target) && <Badge tone="accent">In use</Badge>}
        <Menu
          align="end"
          trigger={
            <IconButton label="More" size="sm">
              <MoreHorizontal />
            </IconButton>
          }
        >
          <MenuItem icon={<Copy />} onSelect={() => copy(asked, 'Model name copied')}>
            Copy its model name
          </MenuItem>
          <MenuItem icon={<Copy />} onSelect={() => copy(curlFor({ ...m, id: asked }, base, keyed), 'curl copied')}>
            Copy a curl that calls it
          </MenuItem>
        </Menu>
      </div>
      <Segmented size="sm" value={shownTab} onChange={setTab} className="w-full" items={tabs} />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={`${m.id}-${shownTab}`} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }} className="space-y-3">
          {shownTab === 'info' && (
            <>
              <div className="flex items-center gap-1.5 text-[13px] font-semibold">Model information</div>
              <div className="milled rounded-xl px-3 py-1.5">
                <InfoRow label="Model">
                  <Pill>{target.model ?? target.id}</Pill>
                </InfoRow>
                {m.auto && runs && (
                  <InfoRow label="Stands for">
                    <Pill>{runs.name}</Pill>
                  </InfoRow>
                )}
                <InfoRow label="Kind">
                  <TypeChip type={m.type} className="h-6" />
                </InfoRow>
                {target.runsOn && (
                  <InfoRow label="Runs on">
                    <Pill>{target.runsOn}</Pill>
                  </InfoRow>
                )}
                {target.format && (
                  <InfoRow label="Format">
                    <Pill>{target.format}</Pill>
                  </InfoRow>
                )}
                {target.contextLength ? (
                  <InfoRow label="Context">
                    <Pill>{target.contextLength.toLocaleString()} tokens</Pill>
                  </InfoRow>
                ) : null}
                {target.tags?.length || target.type === 'edit' ? (
                  <InfoRow label="Can">
                    <Caps m={target} />
                  </InfoRow>
                ) : null}
                {target.size ? (
                  <InfoRow label="Size on disk">
                    <Pill>{formatBytes(target.size)}</Pill>
                  </InfoRow>
                ) : null}
                {target.files?.length ? (
                  <InfoRow label="Files">
                    {target.files.map((f) => (
                      <Pill key={f}>{f}</Pill>
                    ))}
                  </InfoRow>
                ) : null}
                <InfoRow label="Loaded">
                  <Pill>{load ? (load.progress !== undefined ? `Loading · ${(load.progress * 100).toFixed(0)}%` : 'Loading…') : holder ? `Yes${holder.bytes ? ` · ${formatBytes(holder.bytes)}` : ''}` : 'Not now'}</Pill>
                </InfoRow>
              </div>
              <div className="flex items-center gap-1.5 pt-1 text-[13px] font-semibold">
                <Link2 className="size-3.5 text-fg-3" /> API usage
              </div>
              {text && !m.auto ? <ApiName m={target} /> : <CopyField label="API model identifier" value={asked} />}
              <CopyField label="Reachable at" value={base} />
              {(m.type === 'image' || m.type === 'edit') && (
                <div className="space-y-1.5">
                  <div className="text-[12px] text-fg-3">{m.type === 'edit' ? 'The image editor and its settings' : 'The picture model and its settings'}</div>
                  <ImageUseButton use={m.type === 'edit' ? 'edits' : 'chat'} className="w-full" />
                </div>
              )}
              <div className="space-y-1.5">
                <div className="flex items-center text-[12px] text-fg-3">
                  Try it from a terminal
                  <IconButton label="Copy the curl" size="xs" className="ml-auto" onClick={() => copy(curlFor({ ...m, id: asked }, base, keyed), 'curl copied')}>
                    <Copy />
                  </IconButton>
                </div>
                <pre className="selectable milled overflow-x-auto rounded-xl p-3 font-mono text-[11px] leading-relaxed text-fg-2">{curlFor({ ...m, id: asked }, base, keyed)}</pre>
              </div>
              <div className="milled space-y-1 rounded-xl p-3 text-[11.5px] leading-relaxed text-fg-2">
                <div className="font-semibold text-fg">In rabbit OS3</div>
                api keys → add a model → provider <b className="text-fg">Local model</b> → device: this PC · endpoint <span className="font-mono text-fg">{base}</span> · api key: {keyed ? 'one from Keys' : 'none needed'} · model: <span className="font-mono text-fg">{asked}</span>
              </div>
            </>
          )}
          {shownTab === 'load' && <LoadTab target={target} holder={holder} loading={load} inUse={target.type === 'text' && inUse(target)} onUse={onUse} onLoad={onLoad} onEject={onEject} busy={busy} />}
          {shownTab === 'inference' && text && <InferenceTab target={target} />}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

/** The name apps ask for a text model by (its API identifier), editable. */
function ApiName({ m }: { m: ServeModel }): React.JSX.Element {
  const own = useServeModel(m.id)
  const [name, setName] = useState(own.name ?? '')
  useEffect(() => setName(own.name ?? ''), [own.name, m.id])
  const commit = (): void => {
    if (name.trim() !== (own.name ?? '')) void keepServeModel(m.id, { name: name.trim() || undefined }).then(() => toast.success('API identifier', name.trim() || m.id))
  }
  return (
    <div className="space-y-1">
      <div className="text-[12px] text-fg-3">API model identifier</div>
      <div className="milled flex items-center gap-1 rounded-lg py-0.5 pr-1 pl-0.5">
        <Input value={name} placeholder={m.id} onChange={(e) => setName(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} className="h-7 min-w-0 flex-1 border-0 bg-transparent font-mono text-[12px] shadow-none" />
        <IconButton label="Copy the model name" size="xs" onClick={() => copy(name.trim() || m.id)}>
          <Copy />
        </IconButton>
      </div>
    </div>
  )
}

// ─── Load model ──────────────────────────────────────────────────────────────

const MANUAL_KEY = 'stitch.serve.manualLoad'
const readManual = (): boolean => {
  try {
    return localStorage.getItem(MANUAL_KEY) === '1'
  } catch {
    return false
  }
}

/** A model's load options before it loads (Alt-click / manual): the same form as the side panel's Load tab. */
function LoadParams({ m, value, onChange, advanced, plan, facts, maxCtx }: { m: ServeModel; value: LlamaModelLoad & { name?: string }; onChange: (v: LlamaModelLoad & { name?: string }) => void; advanced: boolean; plan?: import('@shared/llama').LlamaPlan; facts?: import('./server/load-options').ModelFacts; maxCtx?: number }): React.JSX.Element {
  const engine = loadEngineOf(m)
  return (
    <div className="space-y-3 p-5">
      {engine === 'llamacpp' && <EstimateBar plan={plan} />}
      <div className="space-y-1">
        <div className="text-[12.5px] font-semibold">API identifier</div>
        <div className="text-[11.5px] text-fg-3">Optionally the name apps ask for this model by. Leave it blank to use the default one.</div>
        <Input value={value.name ?? ''} placeholder={m.id} onChange={(e) => onChange({ ...value, name: e.target.value })} className="font-mono text-[12px]" />
      </div>
      {engine === 'llamacpp' && <TtlRow value={value} onChange={(v) => onChange({ ...v, name: value.name })} />}
      {engine ? (
        <LoadForm engine={engine} value={value} onChange={(v) => onChange({ ...v, name: value.name })} facts={facts} maxCtx={maxCtx} advanced={advanced} />
      ) : (
        <p className="text-[12px] text-fg-3">It runs on {m.runsOn ?? 'its provider'} — there’s nothing for Stitch to load.</p>
      )}
    </div>
  )
}

function LoadModelDialog({ open, onOpenChange, models, mem, loading, onPick, onLoadWith, onEject, ejecting, inUse }: { open: boolean; onOpenChange: (o: boolean) => void; models: ServeModel[]; mem: GpuMemory | null; loading: Loading[]; onPick: (m: ServeModel) => void; onLoadWith: (m: ServeModel, load: LlamaModelLoad | undefined, remember: boolean) => void; onEject: (h: GpuHolder) => void; ejecting?: string; inUse: (m: ServeModel) => boolean }): React.JSX.Element {
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<'kind' | 'name' | 'size'>('kind')
  const [manual, setManual] = useState(readManual)
  const [params, setParams] = useState<ServeModel>()
  const [advanced, setAdvanced] = useState(false)
  const [remember, setRemember] = useState(true)
  const [draft, setDraft] = useState<LlamaModelLoad & { name?: string }>({})
  const kept = useKeptLoad(params)
  const ownName = useServeModel(params?.id).name
  const { plan, facts } = useLoadEstimate(params, draft)
  const lmMax = useLmMax(params)
  const holders = mem?.holders ?? []
  const used = (mem?.gpus ?? []).reduce((n, g) => n + g.used, 0)
  const total = (mem?.gpus ?? []).reduce((n, g) => n + g.total, 0)
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const match = (s: string): boolean => words.every((w) => s.toLowerCase().includes(w))
  const order: ServeModel['type'][] = ['text', 'image', 'edit', 'voice', 'hear', 'embedding']
  const list = models
    .filter((m) => !m.auto && match(`${m.name} ${m.id} ${m.alias ?? ''} ${m.runsOn ?? ''} ${m.format ?? ''} ${TYPE_LABEL[m.type]}`))
    .sort((a, b) => (sort === 'kind' ? order.indexOf(a.type) - order.indexOf(b.type) : sort === 'size' ? (b.size ?? 0) - (a.size ?? 0) : 0) || a.name.localeCompare(b.name))

  useEffect(() => {
    if (!open) setParams(undefined)
  }, [open])
  const openParams = (m: ServeModel): void => {
    setDraft({ ...(kept ?? {}), name: undefined })
    setParams(m)
  }
  // The kept options and name arrive once the model is picked.
  const keptKey = JSON.stringify(kept ?? {})
  useEffect(() => {
    if (params) setDraft({ ...(kept ?? {}), ...(ownName ? { name: ownName } : {}) })
  }, [params?.id, keptKey, ownName]) // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (m: ServeModel, alt: boolean): void => {
    if ((alt || manual) && m.type === 'text') openParams(m)
    else onPick(m)
  }
  const go = (): void => {
    if (!params) return
    const { name, ...load } = draft
    if ((name?.trim() ?? '') !== (ownName ?? '')) void keepServeModel(params.id, { name: name?.trim() || undefined })
    onLoadWith(params, loadEngineOf(params) ? load : undefined, remember)
    setParams(undefined)
  }
  useEffect(() => {
    if (!open || !params) return
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        go()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const short = (m: ServeModel): string => m.name.slice(m.name.indexOf('·') + 1).trim() || m.name

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      width={params ? 680 : 820}
      hideClose
      title={
        params ? (
          <span className="flex items-center gap-2">
            <IconButton label="Back to the models" size="sm" onClick={() => setParams(undefined)}>
              <ArrowLeft />
            </IconButton>
            <span className="truncate">{short(params)}</span>
          </span>
        ) : (
          'Load model'
        )
      }
      description={params ? `How ${params.runsOn ?? 'it'} loads it${params.connectorKind === 'llamacpp' ? ' — every llama.cpp option' : ''}. Loading it makes it Stitch’s text model too.` : 'Pick a text model to switch Stitch to it — everywhere in the app and for other apps — and it loads now when it runs on this PC. Pictures, voice and hearing open their details.'}
      footer={
        params ? (
          <div className="flex w-full flex-wrap items-center gap-3">
            <span className="flex min-w-0 flex-col gap-1.5">
              {loadEngineOf(params) && (
                <label className="flex items-center gap-2 text-[12px]">
                  <Checkbox checked={remember} onChange={setRemember} label="Remember settings" />
                  <span className="truncate">
                    Remember settings for <span className="font-mono text-fg-2">{params.model}</span>
                  </span>
                </label>
              )}
              {loadEngineOf(params) && (
                <label className="flex items-center gap-2 text-[12px]">
                  <Switch size="sm" checked={advanced} onChange={setAdvanced} />
                  Show advanced settings
                </label>
              )}
            </span>
            <span className="ml-auto flex items-center gap-2">
              <Button variant="ghost" onClick={() => setParams(undefined)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={go}>
                Load model <Kbd>Ctrl ⏎</Kbd>
              </Button>
            </span>
          </div>
        ) : (
          <label className="mr-auto flex items-center gap-2 text-[12px] text-fg-2">
            <Switch
              size="sm"
              checked={manual}
              onChange={(v) => {
                setManual(v)
                try {
                  localStorage.setItem(MANUAL_KEY, v ? '1' : '0')
                } catch {
                  /* not kept */
                }
              }}
            />
            Manually choose model load parameters (or hold <Kbd>Alt</Kbd>)
          </label>
        )
      }
    >
      <AnimatePresence mode="wait" initial={false}>
        {params ? (
          <motion.div key="params" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }} transition={{ duration: 0.22, ease }}>
            <LoadParams m={params} value={draft} onChange={setDraft} advanced={advanced} plan={plan} facts={facts} maxCtx={lmMax} />
          </motion.div>
        ) : (
          <motion.div key="list" initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.22, ease }} className="space-y-3 p-5">
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type to filter models…" autoFocus />
            <div className="flex items-center gap-2 text-[12px]">
              <span className="font-semibold">Loaded now ({holders.length + loading.length})</span>
              {total > 0 && (
                <span className="ml-auto text-fg-3">
                  GPU memory in use: <span className="font-mono text-accent">{formatBytes(used)}</span> / {formatBytes(total)}
                </span>
              )}
            </div>
            <div className="space-y-1">
              {loading.map((l) => (
                <div key={l.key} className="flex items-center gap-2 rounded-xl bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] px-3 py-2">
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="block truncate font-mono text-[12px]">{l.name}</span>
                    <ProgressBar value={l.waiting ? undefined : l.progress} />
                  </span>
                  <span className="flex items-center gap-1 font-mono text-[11px] text-accent">
                    <Loader size={12} />
                    {l.progress !== undefined ? `${(l.progress * 100).toFixed(0)}%` : l.waiting ? 'waiting' : 'loading'}
                  </span>
                  {l.cancel && (
                    <Button size="xs" onClick={l.cancel}>
                      Cancel
                    </Button>
                  )}
                </div>
              ))}
              {holders
                .filter((h) => !(h.kind === 'llama' && loading.some((l) => l.key === 'llama')))
                .map((h) => {
                  const m = modelOfHolder(h, models)
                  return (
                    <div key={h.id} className="flex items-center gap-2 rounded-xl bg-[color-mix(in_oklab,var(--accent)_16%,transparent)] px-3 py-2">
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{m?.model ?? h.detail ?? h.label}</span>
                      <TypeChip type={holderKind(h)} />
                      {h.bytes ? <span className="font-mono text-[11px] text-fg-3">{formatBytes(h.bytes)}</span> : null}
                      <Button size="xs" loading={ejecting === h.id} onClick={() => onEject(h)}>
                        Eject
                      </Button>
                    </div>
                  )
                })}
              {!holders.length && !loading.length && <p className="px-1 text-[12px] text-fg-3">Nothing loaded.</p>}
            </div>
            <div className="flex items-center gap-2 pt-1 text-[12px]">
              <span className="font-semibold">Models it serves</span>
              <Segmented
                size="sm"
                className="ml-auto"
                value={sort}
                onChange={setSort}
                items={[
                  { value: 'kind', label: 'Kind' },
                  { value: 'name', label: 'Name' },
                  { value: 'size', label: 'Size' }
                ]}
              />
            </div>
            <div className="milled max-h-[46vh] overflow-y-auto rounded-xl p-1">
              {list.length ? (
                list.map((m) => (
                  <button
                    key={m.id}
                    onClick={(e) => pick(m, e.altKey)}
                    title={m.type === 'text' && loadEngineOf(m) ? 'Alt-click for its load options' : undefined}
                    className="group/row flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[color-mix(in_oklab,var(--accent)_22%,transparent)]"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-[12.5px] font-semibold">{short(m)}</span>
                        {m.type === 'text' && inUse(m) && <Badge tone="accent">In use</Badge>}
                        <Caps m={m} />
                      </span>
                      <span className="block truncate font-mono text-[11px] text-fg-3">{m.alias ?? m.id}</span>
                    </span>
                    {m.runsOn && <span className="hidden w-[150px] truncate text-[11.5px] text-fg-3 md:block">{m.runsOn}</span>}
                    <TypeChip type={m.type} />
                    {m.format && <Pill>{m.format}</Pill>}
                    {m.size ? <span className="hidden w-[70px] text-right font-mono text-[11px] text-fg-3 md:block">{formatBytes(m.size)}</span> : null}
                    <ChevronRight className="size-4 shrink-0 text-fg-3" />
                  </button>
                ))
              ) : (
                <p className="px-3 py-6 text-center text-[12px] text-fg-3">No model matches.</p>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </Dialog>
  )
}

// ─── The page ────────────────────────────────────────────────────────────────

export function ModelServer(): React.JSX.Element {
  const status = useServe()
  const [params, setParams] = useSearchParams()
  const settings = useAppSettings()
  const def = settings.defaultLlm
  const update = useSettings((s) => s.update)
  const { models, read } = useModels()
  const { mem, read: readMem } = useMemory()
  const llama = useLlama()
  const lmLoads = useLmLoads()
  const [picked, setPicked] = useState<string>()
  const [loadOpen, setLoadOpen] = useState(false)
  const [keysOpen, setKeysOpen] = useState(false)
  const [busy, setBusy] = useState<string>()
  const holders = mem?.holders ?? []
  const list = models ?? []
  const loading = useMemo(() => loadingNow(llama, lmLoads, list, settings.llama?.models), [llama, lmLoads, list, settings.llama?.models])
  // The model shown beside: the one picked, else what's loading or loaded, else the default text model.
  const shown = list.find((m) => m.id === picked) ?? loading.map((l) => l.model).find(Boolean) ?? holders.map((h) => modelOfHolder(h, list)).find(Boolean) ?? list[0]
  const base = status?.urls[0] ?? `http://127.0.0.1:${status?.port ?? SERVE_PORT}/v1`
  const keyed = status?.requireKey ?? false
  const inUse = useCallback((m: ServeModel): boolean => !!def && m.connectorId === def.connectorId && m.model === def.model, [def])
  const current = list.find((m) => m.type === 'text' && !m.auto && inUse(m)) ?? list.find((m) => m.id === SERVE_MODELS.text)

  // A load that finished or stopped: read what's loaded again.
  const loadingKey = loading.map((l) => l.key).join()
  useEffect(() => {
    if (!loadingKey) {
      readMem()
      read()
    }
  }, [loadingKey, readMem, read])

  // `?load=1` (Settings → General's Switch, the command palette): open the picker.
  useEffect(() => {
    if (params.get('load') !== '1') return
    setLoadOpen(true)
    const next = new URLSearchParams(params)
    next.delete('load')
    setParams(next, { replace: true })
  }, [params, setParams])

  const eject = (h: GpuHolder): void => {
    setBusy(h.id)
    void invoke('gpu:free', [h.id])
      .then((r) => {
        const res = r.results[0]
        if (res && !res.ok) toast.error(`${h.label} stayed loaded`, res.error)
        else toast.success(`${h.label} let go`, res?.note)
      })
      .catch((err) => toast.error('Couldn’t eject it', errorText(err)))
      .finally(() => {
        setBusy(undefined)
        readMem()
        read()
      })
  }
  /** Load a text model now (with load options: kept for it when `remember`, else for this load only). The loading card shows how far it is. */
  const load = (m: ServeModel, opts?: LlamaModelLoad, remember = true): void => {
    if (!m.connectorId || !m.model) return
    setBusy(`load:${m.id}`)
    const go =
      m.connectorKind === 'llamacpp'
        ? invoke('llama:load', { model: m.model, ...(opts?.ctx ? { ctx: opts.ctx } : {}), ...(opts ? { load: opts, remember } : {}) })
        : (remember && opts ? keepLoad(m, opts) : Promise.resolve()).then(() => invoke('llm:load', m.connectorId!, m.model!, opts ? toLmTarget(opts) : {}))
    // A load can take minutes: the button lets go at once and the card follows it.
    setTimeout(() => setBusy((b) => (b === `load:${m.id}` ? undefined : b)), 800)
    void go
      .then(() => toast.success('Loaded', m.name))
      .catch((err) => {
        const msg = errorText(err)
        if (!/stopped/i.test(msg)) toast.error('Couldn’t load it', msg)
      })
      .finally(() => {
        readMem()
        read()
      })
  }

  /** Make it Stitch's text model (and load it when it runs on this PC). */
  const use = (m: ServeModel, opts?: LlamaModelLoad, remember = true): void => {
    if (!m.connectorId || !m.model) return
    void update({ defaultLlm: { connectorId: m.connectorId, model: m.model } }).then(() => {
      toast.success('Stitch’s text model', m.name)
      read()
    })
    if (loadEngineOf(m)) load(m, opts, remember)
  }

  if (!status)
    return (
      <div className="flex justify-center py-10">
        <Loader size={28} />
      </div>
    )
  return (
    <div className="space-y-4">
      <div>
        <div className="display text-[20px]">Model server</div>
        <p className="mt-1 text-[12.5px] leading-relaxed text-fg-2">Other apps use Stitch’s models like any local model server — rabbit OS3, chat apps, scripts, anything that speaks OpenAI’s API: its text models, and its pictures, voice and speech-to-text too.</p>
      </div>
      <TopBar status={status} onLoad={() => setLoadOpen(true)} onKeys={() => setKeysOpen(true)} current={current} loading={loading.find((l) => l.model && current && (l.model.id === current.id || l.model.id === current.stands))} />
      <div className="grid grid-cols-[minmax(0,1fr)_340px] items-start gap-4 max-xl:grid-cols-1">
        <div className="min-w-0 space-y-4">
          <LoadedModels holders={holders} loading={loading} models={list} picked={shown?.id} onPick={setPicked} onEject={eject} ejecting={busy} base={base} keyed={keyed} ready={!!mem && !!models} />
          <Endpoints />
          <ServerLog calls={status.calls} />
        </div>
        <div className="xl:sticky xl:top-0">
          <ModelPanel m={shown} models={list} holders={holders} loading={loading} base={base} keyed={keyed} onEject={eject} onLoad={(m, o) => load(m, o)} onUse={(m) => use(m)} inUse={inUse} busy={busy} />
        </div>
      </div>
      <LoadModelDialog
        open={loadOpen}
        onOpenChange={setLoadOpen}
        models={list}
        mem={mem}
        loading={loading}
        ejecting={busy}
        onEject={eject}
        inUse={inUse}
        onPick={(m) => {
          setPicked(m.id)
          setLoadOpen(false)
          if (m.type === 'text') use(m)
        }}
        onLoadWith={(m, opts, remember) => {
          setPicked(m.id)
          setLoadOpen(false)
          use(m, opts, remember)
        }}
      />
      <KeysDialog open={keysOpen} onOpenChange={setKeysOpen} status={status} />
    </div>
  )
}
