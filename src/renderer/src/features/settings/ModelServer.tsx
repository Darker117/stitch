// Settings → Model server (`@shared/serve`, main `services/serve`): Stitch as a local model server laid out like LM
// Studio's Model Server screen. One top row (Status, Server Settings, Keys, where it's reachable, Load Model), the text
// models loaded in memory (or loading — how far, Cancel; Eject), Supported endpoints as a bar that opens, and the server
// log filling the bottom; beside them, full height, the model picked (Info · Load · Inference — `server/load-options`)
// or "No model selected". Load Model (Ctrl + L) lists the models installed on this PC — llama.cpp GGUFs, LM Studio,
// Ollama, Strata, a server on this PC — and cloud models only when asked; picking one loads it and makes it Stitch's
// text model (`settings.defaultLlm` — the app's main switch; Settings → General, the palette and `model_server use`
// come here). Alt-click (or "Manually choose model load parameters") opens its load options first. A key is optional.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Dialog as D } from 'radix-ui'
import { ArrowLeft, Bot, Brain, ChevronDown, ChevronRight, CircleHelp, Copy, Download, Eye, FileText, Info, KeyRound, Link2, MoreHorizontal, Plus, Settings2, SlidersHorizontal, Trash2, Wrench, X } from 'lucide-react'
import type { LlamaStatus } from '@shared/ipc'
import type { LlmLoadState } from '@shared/llm-params'
import { SERVE_ENDPOINTS, SERVE_MODELS, SERVE_PORT, SERVE_UNLOAD_DEFAULT, type ServeCall, type ServeModel, type ServeStatus } from '@shared/serve'
import type { LlamaModelLoad } from '@shared/types'
import { invoke, on, errorText } from '@/lib/api'
import { ease } from '@/lib/motion'
import { cn, formatBytes } from '@/lib/utils'
import { Button, IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox, Segmented, Switch } from '@/components/ui/controls'
import { Kbd } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, Popover, Tooltip } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'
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

/** Every model the server knows, with what's loaded — read again every few seconds while the page shows. */
function useModels(): { models: ServeModel[] | null; read: () => void } {
  const [models, setModels] = useState<ServeModel[] | null>(null)
  const read = useCallback(() => void invoke('serve:models').then(setModels).catch(() => setModels((m) => m ?? [])), [])
  useEffect(() => {
    read()
    const t = setInterval(() => document.visibilityState === 'visible' && read(), 4000)
    return () => clearInterval(t)
  }, [read])
  return { models, read }
}

/** LM Studio loads in progress (its `llm:loadState` events; LM Studio says nothing about how far it is). */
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
  /** Stitch's id of the model (`<connectorId>::<model>`). */
  id: string
  model?: ServeModel
  name: string
  /** 0–1 when the engine says. */
  progress?: number
  since?: number
  parallel?: number
  /** Waiting for replies in flight before it switches. */
  waiting?: boolean
  cancel?: () => void
}

function loadingNow(llama: LlamaStatus | null, lm: LlmLoadState[], models: ServeModel[], own: Record<string, LlamaModelLoad | null> | undefined): Loading[] {
  const out: Loading[] = []
  const byId = (id: string): ServeModel | undefined => models.find((m) => m.id === id)
  const llamaId = (model: string): string => `${llama?.connectorId ?? 'llamacpp'}::${model}`
  if (llama?.state === 'starting' && llama.modelId) {
    const id = llamaId(llama.modelId)
    out.push({ key: 'llama', id, model: byId(id), name: llama.modelId, progress: llama.step?.progress, parallel: own?.[llama.modelId]?.parallel ?? undefined, cancel: () => void invoke('llama:stop') })
  } else if (llama?.pending) {
    const id = llamaId(llama.pending.model)
    out.push({ key: 'llama-next', id, model: byId(id), name: llama.pending.model, waiting: true, cancel: () => void invoke('llama:stop') })
  }
  for (const s of lm) {
    const id = `${s.connectorId}::${s.model}`
    out.push({ key: `lm:${id}`, id, model: byId(id), name: s.model, since: s.since })
  }
  return out
}

const copy = (text: string, what = 'Copied'): void => void navigator.clipboard.writeText(text).then(() => toast.success(what, text.length > 80 ? undefined : text))

/** The name a person reads: a GGUF's file name without its quantization, else the model's own name. */
function displayName(m: ServeModel): string {
  const own = m.name.slice(m.name.indexOf('·') + 1).trim() || m.name
  if (m.connectorKind !== 'llamacpp') return own
  return (m.model ?? own)
    .replace(/\.gguf$/i, '')
    .replace(new RegExp(`[-_. ]${(m.quant ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'), '')
    .replace(/[-_]+/g, ' ')
    .trim()
}

/** The format tag LM Studio's list shows: GGUF for llama.cpp's files, else where it runs. */
const formatTag = (m: ServeModel): string => (m.connectorKind === 'llamacpp' ? 'GGUF' : m.connectorKind === 'lmstudio' ? 'LM Studio' : m.connectorKind === 'ollama' ? 'Ollama' : m.connectorKind === 'strata' ? 'Strata' : m.local ? 'Server' : (m.runsOn ?? 'Cloud'))

// ─── Small pieces ────────────────────────────────────────────────────────────

/** A small copy button (14 px icon). */
function CopyBtn({ text, label = 'Copy', what }: { text: string; label?: string; what?: string }): React.JSX.Element {
  return (
    <Tooltip content={label}>
      <button
        aria-label={label}
        className="grid size-6 shrink-0 place-items-center rounded-md text-fg-3 transition-colors hover:bg-white/[0.06] hover:text-fg"
        onClick={(e) => {
          e.stopPropagation()
          copy(text, what)
        }}
      >
        <Copy className="size-3.5" />
      </button>
    </Tooltip>
  )
}

const Tag = ({ children, className }: { children: React.ReactNode; className?: string }): React.JSX.Element => (
  <span className={cn('inline-flex h-5 shrink-0 items-center rounded border border-line px-1.5 font-mono text-[10.5px] leading-none text-fg-2', className)}>{children}</span>
)

/** What a model can do, as LM Studio's little coloured squares. */
function Caps({ m, words }: { m: ServeModel; words?: boolean }): React.JSX.Element | null {
  const caps: { key: string; icon: React.ReactNode; tip: string; tone: string }[] = []
  if (m.tags?.includes('vision')) caps.push({ key: 'vision', icon: <Eye />, tip: 'Vision', tone: 'text-warning border-[color-mix(in_oklab,var(--warning)_45%,transparent)]' })
  if (m.tools) caps.push({ key: 'tools', icon: <Wrench />, tip: 'Tool use', tone: 'text-accent border-[color-mix(in_oklab,var(--accent)_45%,transparent)]' })
  if (m.tags?.includes('thinks')) caps.push({ key: 'thinks', icon: <Brain />, tip: 'Reasoning', tone: 'text-success border-[color-mix(in_oklab,var(--success)_45%,transparent)]' })
  if (!caps.length) return null
  return (
    <span className="flex shrink-0 items-center gap-1">
      {caps.map((c) => (
        <Tooltip key={c.key} content={c.tip}>
          <span className={cn('inline-flex h-5 items-center gap-1 rounded border px-1 text-[10.5px] [&>svg]:size-3', c.tone)}>
            {c.icon}
            {words && <span className="text-fg-2">{c.tip}</span>}
          </span>
        </Tooltip>
      ))}
    </span>
  )
}

function Stat({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <span className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line px-2 text-[11.5px] text-fg-3">
      {label} <span className="font-mono text-fg">{value}</span>
    </span>
  )
}

/** A request to try a model with from a terminal. */
function curlFor(id: string, base: string, keyed: boolean): string {
  const auth = keyed ? ` \\\n  -H "Authorization: Bearer $STITCH_KEY"` : ''
  return `curl ${base}/chat/completions${auth} \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ model: id, messages: [{ role: 'user', content: 'Hello!' }] })}'`
}

// ─── Top bar ─────────────────────────────────────────────────────────────────

function SettingRow({ label, help, children, dim }: { label: string; help: string; children: React.ReactNode; dim?: boolean }): React.JSX.Element {
  return (
    <div className={cn('flex items-center gap-2 px-3 py-2', dim && 'opacity-50')}>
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
      className="w-[min(380px,92vw)] p-0"
      trigger={
        <Button size="sm" icon={<Settings2 className="size-3.5" />}>
          Server Settings
        </Button>
      }
    >
      <div className="divide-y divide-line py-1">
        <SettingRow label="Server Port" help={`The port it answers on (${SERVE_PORT} unless you change it).`}>
          <Input
            value={port}
            inputMode="numeric"
            className="h-7 w-[84px] text-right font-mono text-[12px]"
            onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
            onBlur={() => {
              const n = Number(port)
              if (n >= 1024 && n < 65536 && n !== status.port) set({ port: n })
              else setPort(String(status.port))
            }}
          />
        </SettingRow>
        <div data-agent-block="credentials">
          <SettingRow label="Require Authentication" help="When enabled, only requests that include the Authorization header with a Bearer <key> value will be allowed.">
            <Switch size="sm" checked={status.requireKey} onChange={(v) => set({ requireKey: v })} />
          </SettingRow>
          <div className="-mt-1 flex items-center gap-2 px-3 pb-2 text-[11.5px] text-fg-3">
            Active API Keys: <span className="rounded border border-line px-1.5 font-mono text-fg-2">{status.keys.length}</span>
            <Button size="xs" className="ml-auto" onClick={onKeys}>
              Manage Tokens
            </Button>
          </div>
        </div>
        <SettingRow label="Serve on Local Network" help="Devices on your network (private and Tailscale addresses only) reach it too. Off = this PC only — rabbit OS3’s Local model works that way, its helper runs on this PC.">
          <Switch size="sm" checked={status.host === 'lan'} onChange={(v) => set({ host: v ? 'lan' : 'local' })} />
        </SettingRow>
        <SettingRow label="Enable CORS" help="Web pages may call it. Leave it off unless a page you trust needs it — any site you open could start renders otherwise.">
          <Switch size="sm" checked={status.cors} onChange={(v) => set({ cors: v })} />
        </SettingRow>
        <SettingRow label="Just-in-Time Model Loading" help="A call for a model that isn’t loaded loads it. Off = only models already loaded answer.">
          <Switch size="sm" checked={status.jit} onChange={(v) => set({ jit: v })} />
        </SettingRow>
        <div>
          <SettingRow label="Auto unload unused JIT loaded models" help="Models a call loaded let go after this long without a call (and picture models on Stitch’s ComfyUI, its llama.cpp engine), unless Stitch itself used them since.">
            <Switch size="sm" checked={status.unloadAfter > 0} onChange={(v) => set({ unloadAfter: v ? Number(idle) || SERVE_UNLOAD_DEFAULT : 0 })} />
          </SettingRow>
          <div className={cn('-mt-1 flex items-center gap-2 px-3 pb-2 text-[11.5px] text-fg-3', status.unloadAfter <= 0 && 'opacity-50')}>
            Max idle TTL
            <Input
              value={idle}
              inputMode="numeric"
              disabled={status.unloadAfter <= 0}
              className="ml-auto h-7 w-[72px] text-right font-mono text-[12px]"
              onChange={(e) => setIdle(e.target.value.replace(/\D/g, '').slice(0, 4))}
              onBlur={() => {
                const n = Number(idle)
                if (n >= 1 && n !== status.unloadAfter) set({ unloadAfter: n })
                else setIdle(String(status.unloadAfter || SERVE_UNLOAD_DEFAULT))
              }}
            />
            minutes
          </div>
        </div>
        <SettingRow label="Only Keep Last JIT Loaded Model" help="When a call loads a model, the one the call before loaded lets go. Models you loaded yourself stay.">
          <Switch size="sm" checked={status.onlyLast} onChange={(v) => set({ onlyLast: v })} />
        </SettingRow>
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
                  <Trash2 className="size-3.5" />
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
                  <Copy className="size-3.5" />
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


function TopBar({ status, onLoad, onKeys }: { status: ServeStatus; onLoad: () => void; onKeys: () => void }): React.JSX.Element {
  const update = useSettings((s) => s.update)
  const serve = useAppSettings().serve ?? {}
  const live = status.on && !!status.urls.length && !status.error
  // The address other apps use: the network one when it's served there, else this PC's.
  const main = status.host === 'lan' ? (status.urls.find((u) => /\/\/192\.168\.|\/\/10\.|\/\/172\./.test(u)) ?? status.urls[0]) : status.urls[0]
  const others = status.urls.filter((u) => u !== main)
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-[var(--panel)] px-2.5 py-2">
      <div className="flex h-7.5 items-center gap-2 rounded-lg border border-line pr-1.5 pl-2.5 text-[12px]">
        Status: <span className={cn(live ? 'text-success' : status.error ? 'text-danger' : 'text-fg-2')}>{live ? 'Running' : status.on ? (status.error ? 'Error' : 'Starting') : 'Stopped'}</span>
        <Switch size="sm" checked={status.on} onChange={(v) => void update({ serve: { ...serve, on: v, ...(serve.unloadAfter === undefined ? { unloadAfter: SERVE_UNLOAD_DEFAULT } : {}) } })} />
      </div>
      <ServerSettings status={status} onKeys={onKeys} />
      <Button size="sm" icon={<KeyRound className="size-3.5" />} onClick={onKeys}>
        Keys
      </Button>
      <span className="ml-auto flex min-w-0 items-center gap-1.5 text-[12px]">
        {live && main ? (
          <>
            <span className="text-success">Reachable at:</span>
            <span className="selectable truncate font-mono text-fg">{main.replace(/\/v1$/, '')}</span>
            <CopyBtn text={main} label="Copy the address" />
            {others.length > 0 && (
              <Menu
                align="end"
                trigger={
                  <button className="flex h-6 items-center gap-0.5 rounded-md px-1 text-[11px] text-fg-3 hover:text-fg" aria-label="Other addresses">
                    +{others.length}
                    <ChevronDown className="size-3" />
                  </button>
                }
              >
                {others.map((u) => (
                  <MenuItem key={u} icon={<Copy className="size-3.5" />} onSelect={() => copy(u)}>
                    {u}
                  </MenuItem>
                ))}
              </Menu>
            )}
          </>
        ) : (
          <span className={status.error ? 'text-danger' : 'text-fg-2'}>{status.error ?? 'Server not running'}</span>
        )}
      </span>
      <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} onClick={onLoad}>
        Load Model
      </Button>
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

function ModelCard({ id, m, name, loading, parallel, selected, onSelect, onEject, ejecting, base, keyed }: { id: string; m?: ServeModel; name: string; loading?: Loading; parallel?: number; selected: boolean; onSelect: () => void; onEject: () => void; ejecting: boolean; base: string; keyed: boolean }): React.JSX.Element {
  const secs = useElapsed(loading?.since)
  const asked = m?.apiId ?? name
  const pct = loading ? (loading.progress !== undefined ? `${(loading.progress * 100).toFixed(2)}%` : loading.waiting ? '' : secs !== undefined ? `${secs} s` : '') : ''
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.98 }}
      transition={{ duration: 0.22, ease }}
      onClick={onSelect}
      data-model={id}
      className={cn('relative cursor-pointer overflow-hidden rounded-xl border bg-[var(--panel)] transition-colors', selected ? 'border-[color-mix(in_oklab,var(--accent)_60%,transparent)]' : 'border-line hover:border-[color-mix(in_oklab,var(--accent)_30%,transparent)]')}
    >
      <div className="flex items-center gap-2 px-2.5 pt-2.5">
        <span className={cn('flex h-6 items-center gap-1.5 rounded-md border border-line px-2 font-mono text-[11px]', loading ? 'text-accent' : 'text-success')}>
          {loading ? (loading.waiting ? 'WAITING' : 'LOADING') : 'READY'}
          {pct && <span className="text-fg">{pct}</span>}
          {loading && <Loader size={12} />}
        </span>
        <ChevronRight className="ml-auto size-4 text-fg-3" />
      </div>
      <div className="flex flex-wrap items-center gap-2 px-2.5 pt-2 pb-3">
        <span className="flex h-7 min-w-0 items-center gap-2 rounded-md border border-line px-2 font-mono text-[12px]">
          <span className="text-fg-3">llm</span>
          <span className="truncate text-accent">{asked}</span>
        </span>
        {m?.mtp && <span className="font-mono text-[10.5px] text-fg-3">MTP</span>}
        {m && <Caps m={m} />}
        <CopyBtn text={asked} label="Copy the model identifier" what="Model identifier copied" />
        {!loading && (
          <span onClick={(e) => e.stopPropagation()}>
            <Menu
              trigger={
                <button className="flex h-6 items-center gap-1 rounded-md px-1.5 font-mono text-[11px] text-fg-3 hover:text-fg">
                  {'</>'} curl
                  <ChevronDown className="size-3" />
                </button>
              }
            >
              <MenuItem icon={<Copy className="size-3.5" />} onSelect={() => copy(curlFor(asked, base, keyed), 'curl copied')}>
                Copy a curl that calls it
              </MenuItem>
            </Menu>
          </span>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-2">
          {m?.size ? <Stat label="Size" value={formatBytes(m.size)} /> : null}
          {parallel ? <Stat label="Parallel" value={String(parallel)} /> : null}
          {loading ? (
            loading.cancel && (
              <Button
                size="sm"
                icon={<X className="size-3.5" />}
                onClick={(e) => {
                  e.stopPropagation()
                  loading.cancel?.()
                }}
              >
                Cancel
              </Button>
            )
          ) : (
            <Button
              size="sm"
              loading={ejecting}
              onClick={(e) => {
                e.stopPropagation()
                onEject()
              }}
            >
              Eject
            </Button>
          )}
        </span>
      </div>
      {loading && (
        <div className="absolute inset-x-0 bottom-0 h-[3px] overflow-hidden bg-white/[0.06]">
          {loading.progress !== undefined ? (
            <motion.div className="h-full bg-accent shadow-[0_0_8px_var(--glow)]" initial={false} animate={{ width: `${Math.max(1, loading.progress * 100)}%` }} transition={{ duration: 0.4, ease }} />
          ) : (
            <motion.div className="absolute inset-y-0 w-1/4 bg-accent shadow-[0_0_8px_var(--glow)]" animate={{ left: ['-25%', '100%'] }} transition={{ duration: 1.4, repeat: Infinity, ease: 'easeInOut' }} />
          )}
        </div>
      )}
    </motion.div>
  )
}

// ─── Supported endpoints ─────────────────────────────────────────────────────

const NAMES: { id: string; what: string }[] = [
  { id: SERVE_MODELS.text, what: 'Stitch’s text model. Any loaded model’s identifier works too.' },
  { id: SERVE_MODELS.image, what: 'The picture model Settings → Images → Chats & agents chose, else the best installed.' },
  { id: SERVE_MODELS.edit, what: 'Stitch’s image editor (Settings → Images → Image edits).' },
  { id: SERVE_MODELS.voice, what: 'Stitch’s default voice; voice:<a character> speaks as them.' },
  { id: SERVE_MODELS.hear, what: 'Stitch’s speech-to-text. whisper-1 works too.' }
]

function Endpoints(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'openai' | 'names'>('openai')
  return (
    <div className="shrink-0 rounded-xl border border-line bg-[var(--panel)]">
      <button className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left" onClick={() => setOpen((o) => !o)}>
        <span className="text-[12.5px]">Supported endpoints</span>
        <span className="ml-auto flex h-6 items-center gap-1.5 rounded-md border border-line px-2 text-[11px] text-fg-2">
          <span className="rounded border border-[color-mix(in_oklab,var(--accent)_50%,transparent)] px-1 text-[9.5px] font-semibold text-accent">v1</span>
          OpenAI-compatible
        </span>
        <ChevronRight className={cn('size-4 text-fg-3 transition-transform duration-300', open && 'rotate-90')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
            <div className="max-h-[200px] space-y-2.5 overflow-y-auto px-3.5 pb-3">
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
                      <span className="w-9 shrink-0 font-mono text-[10.5px] text-fg-3">{e.method}</span>
                      <span className="selectable font-mono text-fg">{e.path}</span>
                      <Tooltip content={e.what}>
                        <CircleHelp className="size-3.5 shrink-0 text-fg-3" />
                      </Tooltip>
                    </div>
                  ))
                : NAMES.map((n) => (
                    <div key={n.id} className="flex items-center gap-2 text-[12px]">
                      <span className="selectable w-[100px] shrink-0 font-mono">{n.id}</span>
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

// ─── Server logs ─────────────────────────────────────────────────────────────

const stamp = (t: number): string => {
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
const took = (ms: number): string => (ms >= 60_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`)

function lineText(c: ServeCall): string {
  if (c.event) return c.event.text
  const parts = [`${c.method} ${c.path} → ${c.status || '…'} in ${took(c.ms)}${c.client ? ` · ${c.client}` : ''}`]
  if (c.model || c.ran) parts.push(`${c.model ? `asked for ${c.model}` : 'no model named'}${c.ran ? ` · ran on ${c.ran}` : ''}`)
  if (c.sent) parts.push(`sent: ${c.sent}`)
  if (c.error) parts.push(c.error)
  return parts.join('\n')
}

function LogLine({ c }: { c: ServeCall }): React.JSX.Element {
  const level = c.event?.level ?? (c.status >= 500 ? 'error' : c.status >= 400 ? 'warn' : 'info')
  const tone = level === 'error' ? 'text-danger' : level === 'warn' ? 'text-warning' : 'text-success'
  const [first, ...rest] = lineText(c).split('\n')
  return (
    <div className="grid grid-cols-[auto_1fr] gap-x-2 py-px">
      <span className={tone}>
        {stamp(c.at)} [{level.toUpperCase()}]
      </span>
      <span className="min-w-0 break-words text-fg-2">
        {first}
        {rest.map((r, i) => (
          <span key={i} className={cn('block', /^sent:/.test(r) ? 'text-fg-3' : c.error && r === c.error ? 'text-danger' : '')}>
            {r}
          </span>
        ))}
      </span>
    </div>
  )
}

function ServerLogs({ calls }: { calls: ServeCall[] }): React.JSX.Element {
  const [open, setOpen] = useState(true)
  const box = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => [...calls].reverse(), [calls])
  useEffect(() => {
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines, open])
  return (
    <div className={cn('flex min-h-0 flex-col border-t border-line', open ? 'h-[38%] min-h-[180px] max-md:h-[320px]' : 'shrink-0')}>
      <div className="flex items-center gap-1 py-2">
        <span className="text-[13px] font-semibold">Server Logs</span>
        <span className="ml-auto" />
        <Menu
          align="end"
          trigger={
            <IconButton label="More" size="xs">
              <MoreHorizontal className="size-3.5" />
            </IconButton>
          }
        >
          <MenuItem icon={<Copy className="size-3.5" />} onSelect={() => copy(lines.map((c) => `${stamp(c.at)} ${lineText(c)}`).join('\n'), 'Log copied')}>
            Copy the log
          </MenuItem>
        </Menu>
        <IconButton label="Clear the log" size="xs" onClick={() => void invoke('serve:clearLog')}>
          <Trash2 className="size-3.5" />
        </IconButton>
        <IconButton label={open ? 'Fold the log' : 'Open the log'} size="xs" variant="secondary" onClick={() => setOpen((o) => !o)}>
          <ChevronDown className={cn('size-3.5 transition-transform duration-300', !open && 'rotate-180')} />
        </IconButton>
      </div>
      {open && (
        <div ref={box} className="selectable min-h-0 flex-1 overflow-y-auto pb-2 font-mono text-[11.5px] leading-relaxed">
          {lines.length ? lines.map((c, i) => <LogLine key={`${c.at}-${i}`} c={c} />) : <div className="text-fg-3">{stamp(Date.now())} [INFO] Nothing yet — each call an app makes shows here.</div>}
        </div>
      )}
    </div>
  )
}

// ─── The model picked ────────────────────────────────────────────────────────

function InfoRow({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-center gap-3 border-b border-line/60 px-3 py-2 last:border-b-0">
      <span className="w-[86px] shrink-0 text-[12px] text-fg-2">{label}</span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">{children}</span>
    </div>
  )
}

const Pill = ({ children }: { children: React.ReactNode }): React.JSX.Element => <span className="inline-flex h-5.5 max-w-full items-center truncate rounded-md border border-line bg-white/[0.03] px-2 font-mono text-[11px] text-fg-2">{children}</span>

function Field({ value }: { value: string }): React.JSX.Element {
  return (
    <div className="flex items-center gap-1 rounded-md border border-line bg-white/[0.02] py-0.5 pr-0.5 pl-2.5">
      <span className="selectable min-w-0 flex-1 truncate font-mono text-[11.5px]">{value}</span>
      <CopyBtn text={value} />
    </div>
  )
}

/** The side panel's Load tab: the model's load options, kept as they change; they apply the next time it loads. */
function LoadTab({ m, loaded, onReload }: { m: ServeModel; loaded: boolean; onReload: (load: LlamaModelLoad) => void }): React.JSX.Element {
  const engine = loadEngineOf(m)
  const kept = useKeptLoad(m)
  const [value, setValue] = useState<LlamaModelLoad>(kept ?? {})
  const [dirty, setDirty] = useState(false)
  const keptKey = JSON.stringify(kept ?? {})
  useEffect(() => setValue(kept ?? {}), [m.id, keptKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setDirty(false), [m.id])
  const { facts } = useLoadEstimate(m, value)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  if (!engine)
    return (
      <p className="px-3 py-3 text-[12px] leading-relaxed text-fg-2">
        {m.connectorKind === 'ollama' ? 'Ollama loads it with the first call that asks for it.' : m.connectorKind === 'strata' ? 'Strata loads it itself — its settings are under Settings → Text engine → Strata.' : `It runs on ${m.runsOn ?? 'its provider'} — there’s nothing for Stitch to load.`}
      </p>
    )
  return (
    <div className="px-3">
      {loaded && dirty && (
        <div className="mt-2 flex items-center gap-2 rounded-lg border border-[color-mix(in_oklab,var(--accent)_40%,transparent)] px-2.5 py-1.5 text-[11.5px] text-fg-2">
          Applies the next time it loads
          <Button size="xs" className="ml-auto" onClick={() => onReload(value)}>
            Reload
          </Button>
        </div>
      )}
      <LoadForm
        engine={engine}
        value={value}
        onChange={(v) => {
          setValue(v)
          setDirty(true)
          clearTimeout(timer.current)
          timer.current = setTimeout(() => void keepLoad(m, v), 500)
        }}
        facts={facts}
        maxCtx={m.contextLength}
        advanced
        sectioned
      />
    </div>
  )
}

/** The side panel's Inference tab: defaults for other apps' calls, kept as they change. */
function InferenceTab({ m }: { m: ServeModel }): React.JSX.Element {
  const own = useServeModel(m.id)
  const [value, setValue] = useState(own.inference ?? {})
  const ownKey = JSON.stringify(own.inference ?? {})
  useEffect(() => setValue(own.inference ?? {}), [m.id, ownKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <div className="px-3">
      <InferenceForm
        value={value}
        thinks={m.tags?.includes('thinks')}
        onChange={(v) => {
          setValue(v)
          clearTimeout(timer.current)
          timer.current = setTimeout(() => void keepServeModel(m.id, { inference: v }), 500)
        }}
      />
    </div>
  )
}

function SidePanel({ m, loaded, status, base, onEject, onLoad, onReload }: { m?: ServeModel; loaded: boolean; status: ServeStatus; base: string; onEject: (id: string) => void; onLoad: (m: ServeModel) => void; onReload: (m: ServeModel, load: LlamaModelLoad) => void }): React.JSX.Element {
  const [tab, setTab] = useState<'info' | 'load' | 'inference'>('info')
  if (!m) return <div className="grid h-full min-h-[240px] place-items-center font-mono text-[12px] text-fg-3">No model selected</div>
  const live = status.on && !!status.urls.length && !status.error
  const asked = m.apiId ?? m.id
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 px-3 pt-3">
        <Bot className="size-4 shrink-0 text-fg-2" />
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">{displayName(m)}</span>
        <Menu
          align="end"
          trigger={
            <IconButton label="More" size="xs">
              <MoreHorizontal className="size-3.5" />
            </IconButton>
          }
        >
          <MenuItem icon={<Copy className="size-3.5" />} onSelect={() => copy(asked, 'Model identifier copied')}>
            Copy its API identifier
          </MenuItem>
          {loaded ? (
            <MenuItem icon={<X className="size-3.5" />} onSelect={() => onEject(m.id)}>
              Eject
            </MenuItem>
          ) : loadEngineOf(m) ? (
            <MenuItem icon={<Download className="size-3.5" />} onSelect={() => onLoad(m)}>
              Load it
            </MenuItem>
          ) : null}
        </Menu>
      </div>
      <div className="px-3 pt-2.5 pb-2">
        <Segmented
          size="sm"
          value={tab}
          onChange={setTab}
          className="w-full"
          items={[
            { value: 'info', label: <span className="flex items-center gap-1.5"><FileText className="size-3.5" />Info</span> },
            { value: 'load', label: <span className="flex items-center gap-1.5"><Download className="size-3.5" />Load</span> },
            { value: 'inference', label: <span className="flex items-center gap-1.5"><SlidersHorizontal className="size-3.5" />Inference</span> }
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-4">
        {tab === 'info' && (
          <div className="space-y-3 px-3">
            <div className="flex items-center gap-1.5 pt-1 text-[13px] font-semibold">
              <Info className="size-3.5 text-fg-2" /> Model Information
            </div>
            <div className="rounded-xl border border-line bg-white/[0.02]">
              <InfoRow label="Model">
                <Pill>{m.publisher && !m.model?.includes('/') ? `${m.publisher}/${m.model}` : m.model}</Pill>
              </InfoRow>
              {m.connectorKind === 'llamacpp' && (
                <InfoRow label="File">
                  <Pill>{m.model}.gguf</Pill>
                </InfoRow>
              )}
              <InfoRow label="Format">
                <Pill>{formatTag(m)}</Pill>
              </InfoRow>
              {m.quant && (
                <InfoRow label="Quantization">
                  <Pill>{m.quant}</Pill>
                </InfoRow>
              )}
              {(m.arch || m.mtp) && (
                <InfoRow label="Arch">
                  {m.arch && <Pill>{m.arch}</Pill>}
                  {m.mtp && <Pill>MTP</Pill>}
                </InfoRow>
              )}
              {m.params && (
                <InfoRow label="Parameters">
                  <Pill>{m.params}</Pill>
                </InfoRow>
              )}
              {(m.tags?.length || m.tools) && (
                <InfoRow label="Capabilities">
                  <Caps m={m} words />
                </InfoRow>
              )}
              <InfoRow label="Domain">
                <Pill>llm</Pill>
              </InfoRow>
              {m.contextLength ? (
                <InfoRow label="Context">
                  <Pill>{m.contextLength.toLocaleString()}</Pill>
                </InfoRow>
              ) : null}
              {m.size ? (
                <InfoRow label="Size on disk">
                  <Pill>{formatBytes(m.size)}</Pill>
                </InfoRow>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5 pt-1 text-[13px] font-semibold">
              <Link2 className="size-3.5 text-fg-2" /> API Usage
            </div>
            <div className="space-y-1.5">
              <div className="text-[12px] text-fg-2">API Model Identifier</div>
              <Field value={asked} />
            </div>
            {live ? (
              <div className="space-y-1.5">
                <div className="text-[12px] text-fg-2">The local server is reachable at this address</div>
                <Field value={base} />
              </div>
            ) : (
              <div className="space-y-1">
                <div className="text-[12.5px] font-medium">The local server is not running</div>
                <div className="text-[12px] leading-relaxed text-fg-3">Start the server to be able to access the model through the API</div>
              </div>
            )}
          </div>
        )}
        {tab === 'load' && <LoadTab m={m} loaded={loaded} onReload={(load) => onReload(m, load)} />}
        {tab === 'inference' && <InferenceTab m={m} />}
      </div>
    </div>
  )
}

// ─── Load Model ──────────────────────────────────────────────────────────────

const MANUAL_KEY = 'stitch.serve.manualLoad'
const CLOUD_KEY = 'stitch.serve.cloud'
const RECENT_KEY = 'stitch.serve.recent'
const readFlag = (key: string): boolean => {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}
const writeFlag = (key: string, on: boolean): void => {
  try {
    localStorage.setItem(key, on ? '1' : '0')
  } catch {
    /* not kept */
  }
}
function readRecent(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '{}') as Record<string, number>
  } catch {
    return {}
  }
}
/** Remember when a model was last loaded from here (the list's Recency order). */
export function noteRecent(id: string): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify({ ...readRecent(), [id]: Date.now() }))
  } catch {
    /* not kept */
  }
}

type Sort = 'recency' | 'size' | 'downloaded'

function ModelRow({ m, active, onPick, onHover }: { m: ServeModel; active: boolean; onPick: (alt: boolean) => void; onHover: () => void }): React.JSX.Element {
  return (
    <button
      data-row={m.id}
      onClick={(e) => onPick(e.altKey)}
      onMouseMove={onHover}
      title={loadEngineOf(m) ? 'Alt-click for its load parameters' : undefined}
      className={cn('flex h-9 w-full items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] transition-colors', active ? 'bg-[color-mix(in_oklab,var(--accent)_32%,transparent)] text-fg' : 'text-fg-2')}
    >
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className={cn('min-w-0 truncate', active ? 'text-fg' : 'text-fg')}>{displayName(m)}</span>
        {m.quant && <Tag>{m.quant}</Tag>}
        {m.mtp && <Tag>MTP</Tag>}
        <Caps m={m} />
      </span>
      <span className="hidden w-[104px] shrink-0 truncate text-[11.5px] md:block">{m.publisher ?? ''}</span>
      <span className="hidden w-[64px] shrink-0 truncate font-mono text-[11px] md:block">{m.params ?? ''}</span>
      <span className="hidden w-[84px] shrink-0 md:block">{m.arch ? <Tag>{m.arch}</Tag> : null}</span>
      <span className="w-[72px] shrink-0">
        <Tag className={cn(m.connectorKind === 'llamacpp' && 'border-[color-mix(in_oklab,var(--accent)_55%,transparent)] bg-[color-mix(in_oklab,var(--accent)_22%,transparent)] text-fg')}>{formatTag(m)}</Tag>
      </span>
      <span className="w-[66px] shrink-0 text-right font-mono text-[11px]">{m.size ? formatBytes(m.size) : ''}</span>
      <ChevronRight className="size-4 shrink-0 text-fg-3" />
    </button>
  )
}

/** Load options before a model loads (Alt-click / manual), as in LM Studio. */
function LoadParams({ m, defaultId, draft, onDraft, advanced }: { m: ServeModel; defaultId: string; draft: LlamaModelLoad & { name?: string }; onDraft: (v: LlamaModelLoad & { name?: string }) => void; advanced: boolean }): React.JSX.Element {
  const engine = loadEngineOf(m)
  const { name, ...load } = draft
  const { plan, facts } = useLoadEstimate(m, load)
  return (
    <div className="space-y-2 px-5 pb-3">
      {engine === 'llamacpp' && <EstimateBar plan={plan} />}
      <div className="space-y-1 pt-1">
        <div className="text-[12.5px] font-medium">API Identifier</div>
        <div className="text-[11.5px] text-fg-3">Optionally provide an identifier for this model. This will be used in API requests. Leave blank to use the default identifier.</div>
        <Input value={name ?? defaultId} placeholder={defaultId} onChange={(e) => onDraft({ ...draft, name: e.target.value })} className="h-8 font-mono text-[12px]" />
      </div>
      {engine === 'llamacpp' && <TtlRow value={load} onChange={(v) => onDraft({ ...v, name })} />}
      {engine ? (
        <LoadForm engine={engine} value={load} onChange={(v) => onDraft({ ...v, name })} facts={facts} maxCtx={m.contextLength} advanced={advanced} />
      ) : (
        <p className="py-2 text-[12px] text-fg-3">It runs on {m.runsOn ?? 'its provider'} — there’s nothing for Stitch to load. Loading it makes it Stitch’s text model.</p>
      )}
    </div>
  )
}

function LoadPalette({ open, onOpenChange, models, onLoad }: { open: boolean; onOpenChange: (o: boolean) => void; models: ServeModel[]; onLoad: (m: ServeModel, load: LlamaModelLoad | undefined, remember: boolean) => void }): React.JSX.Element {
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<Sort>('recency')
  const [manual, setManual] = useState(() => readFlag(MANUAL_KEY))
  const [cloud, setCloud] = useState(() => readFlag(CLOUD_KEY))
  const [active, setActive] = useState(0)
  const [params, setParams] = useState<ServeModel>()
  const [advanced, setAdvanced] = useState(false)
  const [remember, setRemember] = useState(true)
  const [draft, setDraft] = useState<LlamaModelLoad & { name?: string }>({})
  const kept = useKeptLoad(params)
  const ownName = useServeModel(params?.id).name
  const listRef = useRef<HTMLDivElement>(null)

  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const match = (m: ServeModel): boolean => words.every((w) => `${displayName(m)} ${m.model ?? ''} ${m.apiId ?? ''} ${m.publisher ?? ''} ${m.arch ?? ''} ${m.quant ?? ''} ${m.runsOn ?? ''}`.toLowerCase().includes(w))
  const recent = useMemo(() => (open ? readRecent() : {}), [open])
  const order = (a: ServeModel, b: ServeModel): number =>
    (sort === 'size' ? (b.size ?? 0) - (a.size ?? 0) : sort === 'downloaded' ? (b.modified ?? 0) - (a.modified ?? 0) : (recent[b.id] ?? 0) - (recent[a.id] ?? 0)) || displayName(a).localeCompare(displayName(b))
  const text = models.filter((m) => m.type === 'text' && !m.auto && match(m))
  const mine = text.filter((m) => m.local).sort(order)
  const away = cloud ? text.filter((m) => !m.local).sort(order) : []
  const rows = [...mine, ...away]
  const ownCount = (m: ServeModel): number => models.filter((x) => x.type === 'text' && !x.auto && x.model === m.model).length
  const defaultId = (m: ServeModel): string => (ownCount(m) === 1 && m.model ? m.model : m.id)

  useEffect(() => {
    if (!open) {
      setParams(undefined)
      setQ('')
    }
  }, [open])
  useEffect(() => setActive(0), [q, sort, cloud])
  const keptKey = JSON.stringify(kept ?? {})
  useEffect(() => {
    if (params) setDraft({ ...(kept ?? {}), ...(ownName ? { name: ownName } : {}) })
  }, [params?.id, keptKey, ownName]) // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (m: ServeModel, alt: boolean): void => {
    if (alt || manual) setParams(m)
    else onLoad(m, undefined, true)
  }
  const go = (): void => {
    if (!params) return
    const { name, ...load } = draft
    const want = name?.trim() ?? ''
    const id = want && want !== defaultId(params) ? want : ''
    if (id !== (ownName ?? '')) void keepServeModel(params.id, { name: id || undefined })
    onLoad(params, loadEngineOf(params) ? load : undefined, remember)
  }
  const onKey = (e: React.KeyboardEvent): void => {
    if (params) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        go()
      }
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const n = Math.max(0, Math.min(rows.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1)))
      setActive(n)
      listRef.current?.querySelector(`[data-row="${CSS.escape(rows[n]?.id ?? '')}"]`)?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter' && rows[active]) {
      e.preventDefault()
      pick(rows[active], e.altKey)
    }
  }

  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open && (
          <D.Portal forceMount>
            <D.Overlay asChild forceMount>
              <motion.div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[3px]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }} />
            </D.Overlay>
            <D.Content asChild forceMount aria-describedby={undefined} onKeyDown={onKey}>
              <motion.div
                className="glass-strong fixed top-[9vh] left-1/2 z-50 flex max-h-[80vh] w-[min(780px,94vw)] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-line shadow-[0_30px_80px_-20px_rgb(0_0_0/0.8)] outline-none"
                initial={{ opacity: 0, y: -8, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.98 }}
                transition={{ duration: 0.2, ease }}
              >
                <D.Title className="sr-only">{params ? `Load ${displayName(params)}` : 'Load Model'}</D.Title>
                {params ? (
                  <>
                    <div className="relative flex items-center justify-center px-12 pt-3.5 pb-3">
                      <button aria-label="Back to the models" className="absolute left-3 grid size-7 place-items-center rounded-md text-fg-2 hover:bg-white/[0.06] hover:text-fg" onClick={() => setParams(undefined)}>
                        <ArrowLeft className="size-4" />
                      </button>
                      <span className="truncate text-[14.5px] font-semibold">{displayName(params)}</span>
                    </div>
                    <div className="min-h-0 flex-1 overflow-y-auto">
                      <LoadParams m={params} defaultId={defaultId(params)} draft={draft} onDraft={setDraft} advanced={advanced} />
                    </div>
                    <div className="flex flex-wrap items-center gap-3 border-t border-line px-5 py-3">
                      <span className="flex min-w-0 flex-col gap-1.5">
                        {loadEngineOf(params) && (
                          <label className="flex items-center gap-2 text-[12px]">
                            <Checkbox checked={remember} onChange={setRemember} label="Remember settings" />
                            <span className="truncate">
                              Remember settings for <span className="rounded bg-white/[0.06] px-1 font-mono text-fg-2">{params.model}</span>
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
                        <Button size="sm" onClick={() => setParams(undefined)}>
                          Cancel
                        </Button>
                        <Button size="sm" variant="primary" onClick={go}>
                          Load Model <span className="text-[10px] opacity-80">Ctrl + Enter</span>
                        </Button>
                      </span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                      <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type to filter models..." className="h-8 min-w-0 flex-1 bg-transparent px-1 text-[13.5px] outline-none placeholder:text-fg-3" />
                      <D.Close aria-label="Close" className="grid size-7 place-items-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg">
                        <X className="size-4" />
                      </D.Close>
                    </div>
                    <div className="flex items-center gap-2 px-3 pt-2 pb-1">
                      <span className="text-[12px] font-semibold text-fg-2">Your Models</span>
                      <Segmented
                        size="sm"
                        className="ml-auto"
                        value={sort}
                        onChange={setSort}
                        items={[
                          { value: 'recency', label: 'Recency ↓' },
                          { value: 'size', label: 'Size' },
                          { value: 'downloaded', label: 'Downloaded' }
                        ]}
                      />
                    </div>
                    <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
                      {mine.map((m) => (
                        <ModelRow key={m.id} m={m} active={rows[active]?.id === m.id} onHover={() => setActive(rows.indexOf(m))} onPick={(alt) => pick(m, alt)} />
                      ))}
                      {!mine.length && <p className="px-3 py-6 text-center text-[12px] text-fg-3">{words.length ? 'No installed model matches.' : 'No models installed on this PC yet — get one in Models → Text models.'}</p>}
                      {away.length > 0 && <div className="px-2.5 pt-3 pb-1 text-[11.5px] font-semibold text-fg-3">Cloud and other computers</div>}
                      {away.map((m) => (
                        <ModelRow key={m.id} m={m} active={rows[active]?.id === m.id} onHover={() => setActive(rows.indexOf(m))} onPick={(alt) => pick(m, alt)} />
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2 border-t border-line px-3 py-2.5 text-[12px]">
                      <label className="flex items-center gap-2">
                        <Switch
                          size="sm"
                          checked={manual}
                          onChange={(v) => {
                            setManual(v)
                            writeFlag(MANUAL_KEY, v)
                          }}
                        />
                        Manually choose model load parameters <span className="text-fg-3">(or hold <Kbd>Alt</Kbd>)</span>
                      </label>
                      <label className="flex items-center gap-2">
                        <Switch
                          size="sm"
                          checked={cloud}
                          onChange={(v) => {
                            setCloud(v)
                            writeFlag(CLOUD_KEY, v)
                          }}
                        />
                        Show cloud models
                      </label>
                    </div>
                  </>
                )}
              </motion.div>
            </D.Content>
          </D.Portal>
        )}
      </AnimatePresence>
    </D.Root>
  )
}

// ─── The page ────────────────────────────────────────────────────────────────

export function ModelServer(): React.JSX.Element {
  const status = useServe()
  const [params, setParams] = useSearchParams()
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const { models, read } = useModels()
  const llama = useLlama()
  const lmLoads = useLmLoads()
  const [picked, setPicked] = useState<string>()
  const [loadOpen, setLoadOpen] = useState(false)
  const [keysOpen, setKeysOpen] = useState(false)
  const [ejecting, setEjecting] = useState<string>()
  const list = useMemo(() => models ?? [], [models])
  const loading = useMemo(() => loadingNow(llama, lmLoads, list, settings.llama?.models), [llama, lmLoads, list, settings.llama?.models])
  // Loaded Models: the text models in memory, and the ones on their way in.
  const loadedModels = list.filter((m) => m.type === 'text' && !m.auto && m.loaded && !loading.some((l) => l.id === m.id))
  const base = status?.urls[0] ?? `http://127.0.0.1:${status?.port ?? SERVE_PORT}/v1`
  const keyed = status?.requireKey ?? false
  const selected = list.find((m) => m.id === picked && m.type === 'text') ?? loading.map((l) => l.model).find(Boolean) ?? loadedModels[0]

  // A load that finished or stopped, or the engine changing: read what's loaded again.
  const loadingKey = loading.map((l) => l.key).join()
  useEffect(read, [loadingKey, llama?.state, llama?.modelId, read])

  // `?load=1` (Settings → General's Switch, the command palette) and Ctrl + L open Load Model.
  useEffect(() => {
    if (params.get('load') !== '1') return
    setLoadOpen(true)
    const next = new URLSearchParams(params)
    next.delete('load')
    setParams(next, { replace: true })
  }, [params, setParams])
  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault()
        setLoadOpen(true)
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])

  const eject = (id: string): void => {
    setEjecting(id)
    void invoke('serve:eject', id)
      .catch((err) => toast.error('Couldn’t eject it', errorText(err)))
      .finally(() => {
        setEjecting(undefined)
        read()
      })
  }

  /** Load a text model (with load options: kept for it when `remember`, else for this load only) and make it Stitch's text model. */
  const load = (m: ServeModel, opts?: LlamaModelLoad, remember = true): void => {
    if (!m.connectorId || !m.model) return
    noteRecent(m.id)
    setPicked(m.id)
    setLoadOpen(false)
    void update({ defaultLlm: { connectorId: m.connectorId, model: m.model } }).then(() => read())
    const go =
      m.connectorKind === 'llamacpp'
        ? invoke('llama:load', { model: m.model, ...(opts?.ctx ? { ctx: opts.ctx } : {}), ...(opts ? { load: opts, remember } : {}) })
        : m.connectorKind === 'lmstudio'
          ? (remember && opts ? keepLoad(m, opts) : Promise.resolve()).then(() => invoke('llm:load', m.connectorId!, m.model!, opts ? toLmTarget(opts) : {}))
          : m.connectorKind === 'strata'
            ? invoke('strata:start', m.model)
            : null
    if (!go) {
      toast.success('Stitch’s text model', `${displayName(m)} — it loads with the first call.`)
      return
    }
    void go
      .catch((err) => {
        const msg = errorText(err)
        if (!/stopped/i.test(msg)) toast.error('Couldn’t load it', msg)
      })
      .finally(read)
  }

  if (!status)
    return (
      <div className="flex justify-center py-10">
        <Loader size={28} />
      </div>
    )
  const empty = !loading.length && !loadedModels.length
  return (
    <div className="flex h-full min-h-0 max-md:h-auto max-md:flex-col">
      <div className="flex min-w-0 flex-1 flex-col gap-3 px-4 pt-4 max-md:px-0 max-md:pt-0">
        <TopBar status={status} onLoad={() => setLoadOpen(true)} onKeys={() => setKeysOpen(true)} />
        <div className="flex min-h-[200px] flex-1 flex-col">
          <div className="pb-2 text-[13.5px] font-semibold">Loaded Models</div>
          {empty ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2.5 py-8 text-center">
              <span className="font-mono text-[12.5px] text-fg-2">Use Stitch from other apps or from your code.</span>
              <span className="text-[12px] text-fg-3">
                Press <Kbd>Ctrl</Kbd> + <Kbd>L</Kbd> to load a model
              </span>
            </div>
          ) : (
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pb-2">
              <AnimatePresence initial={false}>
                {loading.map((l) => (
                  <ModelCard key={l.key} id={l.id} m={l.model} name={l.name} loading={l} parallel={l.parallel} selected={selected?.id === l.id} onSelect={() => setPicked(l.id)} onEject={() => eject(l.id)} ejecting={ejecting === l.id} base={base} keyed={keyed} />
                ))}
                {loadedModels.map((m) => (
                  <ModelCard
                    key={m.id}
                    id={m.id}
                    m={m}
                    name={m.model ?? m.id}
                    parallel={m.connectorKind === 'llamacpp' ? (llama?.slots ?? undefined) : undefined}
                    selected={selected?.id === m.id}
                    onSelect={() => setPicked(m.id)}
                    onEject={() => eject(m.id)}
                    ejecting={ejecting === m.id}
                    base={base}
                    keyed={keyed}
                  />
                ))}
              </AnimatePresence>
            </div>
          )}
        </div>
        <Endpoints />
        <ServerLogs calls={status.calls} />
      </div>
      <aside className="w-[310px] shrink-0 border-l border-line max-md:w-full max-md:border-t max-md:border-l-0">
        <SidePanel
          m={selected}
          loaded={!!selected && (!!selected.loaded || loading.some((l) => l.id === selected.id))}
          status={status}
          base={base}
          onEject={eject}
          onLoad={(m) => load(m)}
          onReload={(m, opts) => load(m, opts, true)}
        />
      </aside>
      <LoadPalette open={loadOpen} onOpenChange={setLoadOpen} models={list} onLoad={load} />
      <KeysDialog open={keysOpen} onOpenChange={setKeysOpen} status={status} />
    </div>
  )
}
