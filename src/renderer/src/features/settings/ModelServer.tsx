// Settings → Model server (`@shared/serve`, main `services/serve`): Stitch as a local inference server laid out like a
// desktop model server — rabbit OS3 and anything that speaks OpenAI's API use its text models, pictures (painted and
// edited), voice and hearing. The top bar holds the switch, the server settings, its keys and where it answers; under
// it the models loaded now (Eject), the endpoints and the server log; beside them the model picked (Info · Load · Use);
// Load model opens the list of everything it serves with what's loaded and the GPU memory in use — and it's how Stitch's
// own text model is switched: a text model picked there becomes the one the whole app uses (`settings.defaultLlm`) and
// loads at once when it runs on this PC (Settings → General, the command palette and `model_server use` come here).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Bot, Brain, Check, ChevronDown, ChevronRight, CircleHelp, Copy, Ear, Eye, ImageIcon, KeyRound, Link2, MoreHorizontal, Plus, Settings2, Trash2, Wand2, Waypoints } from 'lucide-react'
import type { GpuHolder, GpuMemory } from '@shared/ipc'
import { SERVE_ENDPOINTS, SERVE_MODELS, SERVE_PORT, SERVE_UNLOAD_DEFAULT, type ServeCall, type ServeModel, type ServeStatus } from '@shared/serve'
import { invoke, on, errorText } from '@/lib/api'
import { ease } from '@/lib/motion'
import { cn, formatBytes } from '@/lib/utils'
import { Button, IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Segmented, Switch } from '@/components/ui/controls'
import { Badge } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, Popover, Tooltip } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'
import { ImageUseButton } from '@/components/image-settings'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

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
          <SettingRow label="Require a key" help="Every call needs one of the server’s keys. Off = any app on this PC (and on your network, when it’s served there) can render on your GPUs.">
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

function TopBar({ status, onLoad, onKeys, current }: { status: ServeStatus; onLoad: () => void; onKeys: () => void; current?: ServeModel }): React.JSX.Element {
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

function LoadedModels({ holders, models, picked, onPick, onEject, ejecting, base, keyed, ready }: { holders: GpuHolder[]; models: ServeModel[]; picked?: string; onPick: (id: string) => void; onEject: (h: GpuHolder) => void; ejecting?: string; base: string; keyed: boolean; ready: boolean }): React.JSX.Element {
  return (
    <div className="space-y-2">
      <div className="text-[14px] font-semibold">Loaded models</div>
      {!ready ? (
        <div className="flex justify-center py-5">
          <Loader size={22} />
        </div>
      ) : holders.length ? (
        holders.map((h) => {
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
      ) : (
        <div className="milled rounded-2xl px-4 py-5 text-center text-[12px] text-fg-3">Nothing is loaded — a call loads what it needs, or pick one with Load model.</div>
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

function ModelPanel({ m, models, holders, base, keyed, onEject, onLoad, onUse, inUse, busy }: { m?: ServeModel; models: ServeModel[]; holders: GpuHolder[]; base: string; keyed: boolean; onEject: (h: GpuHolder) => void; onLoad: (m: ServeModel) => void; onUse: (m: ServeModel) => void; inUse: (m: ServeModel) => boolean; busy?: string }): React.JSX.Element {
  const [tab, setTab] = useState<'info' | 'load' | 'use'>('info')
  if (!m)
    return (
      <div className="glass hairline rounded-2xl p-4 text-[12px] text-fg-3">
        <Loader size={20} />
      </div>
    )
  const runs = m.auto && m.stands ? models.find((x) => x.id === m.stands) : undefined
  const holder = holderOf(m, holders, models)
  const target = runs ?? m
  const loadable = target.type === 'text' && (target.connectorKind === 'llamacpp' || target.connectorKind === 'lmstudio')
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
          <MenuItem icon={<Copy />} onSelect={() => copy(m.id, 'Model name copied')}>
            Copy its model name
          </MenuItem>
          <MenuItem icon={<Copy />} onSelect={() => copy(curlFor(m, base, keyed), 'curl copied')}>
            Copy a curl that calls it
          </MenuItem>
        </Menu>
      </div>
      <Segmented
        size="sm"
        value={tab}
        onChange={setTab}
        className="w-full"
        items={[
          { value: 'info', label: 'Info' },
          { value: 'load', label: 'Load' },
          { value: 'use', label: 'Use' }
        ]}
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={`${m.id}-${tab}`} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }} className="space-y-3">
          {tab === 'info' && (
            <>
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
                {target.files?.length ? (
                  <InfoRow label="Files">
                    {target.files.map((f) => (
                      <Pill key={f}>{f}</Pill>
                    ))}
                  </InfoRow>
                ) : null}
                <InfoRow label="Loaded">
                  <Pill>{holder ? `Yes${holder.bytes ? ` · ${formatBytes(holder.bytes)}` : ''}` : 'Not now'}</Pill>
                </InfoRow>
              </div>
              <div className="flex items-center gap-1.5 pt-1 text-[13px] font-semibold">
                <Link2 className="size-3.5 text-fg-3" /> API usage
              </div>
              <CopyField label="Model name to ask for" value={m.id} />
              <CopyField label="Reachable at" value={base} />
            </>
          )}
          {tab === 'load' && (
            <div className="space-y-3 text-[12px] leading-relaxed text-fg-2">
              <p>
                {target.type === 'text'
                  ? target.connectorKind === 'llamacpp'
                    ? 'Stitch’s llama.cpp engine loads it when a call asks for it, one model at a time. Load it now so the first call doesn’t wait.'
                    : target.connectorKind === 'lmstudio'
                      ? 'LM Studio loads it when a call asks for it, with the context the call needs. Load it now so the first call doesn’t wait.'
                      : target.connectorKind === 'ollama'
                        ? 'Ollama loads it when a call asks for it.'
                        : 'It runs on its provider’s servers — nothing to load here.'
                  : target.type === 'image' || target.type === 'edit'
                    ? 'It loads on Stitch’s ComfyUI with the first call and stays there for the next one; Eject frees ComfyUI’s models.'
                    : 'It loads with the first call.'}
              </p>
              {target.type === 'text' && target.connectorId && (
                <p className="text-[12px] text-fg-3">{inUse(target) ? 'Stitch uses this model for chats, stories, the Director and everything else that doesn’t pick its own.' : 'Use it everywhere in Stitch: chats, stories, the Director and everything else that doesn’t pick its own.'}</p>
              )}
              <div className="flex flex-wrap gap-2">
                {target.type === 'text' && target.connectorId && !inUse(target) && (
                  <Button size="sm" variant="primary" icon={<Check className="size-3.5" />} onClick={() => onUse(target)}>
                    Use it everywhere
                  </Button>
                )}
                {loadable && !holder && (
                  <Button size="sm" loading={busy === `load:${target.id}`} onClick={() => onLoad(target)}>
                    Load it now
                  </Button>
                )}
                {holder && (
                  <Button size="sm" loading={busy === holder.id} onClick={() => onEject(holder)}>
                    Eject {holder.kind === 'comfy' ? 'ComfyUI’s models' : ''}
                  </Button>
                )}
              </div>
              {status(holder)}
            </div>
          )}
          {tab === 'use' && (
            <div className="space-y-3">
              {(m.type === 'image' || m.type === 'edit') && (
                <div className="space-y-1.5">
                  <div className="text-[12px] text-fg-3">{m.type === 'edit' ? 'The image editor and its settings' : 'The picture model and its settings'}</div>
                  <ImageUseButton use={m.type === 'edit' ? 'edits' : 'chat'} className="w-full" />
                </div>
              )}
              <div className="space-y-1.5">
                <div className="flex items-center text-[12px] text-fg-3">
                  Try it from a terminal
                  <IconButton label="Copy the curl" size="xs" className="ml-auto" onClick={() => copy(curlFor(m, base, keyed), 'curl copied')}>
                    <Copy />
                  </IconButton>
                </div>
                <pre className="selectable milled overflow-x-auto rounded-xl p-3 font-mono text-[11px] leading-relaxed text-fg-2">{curlFor(m, base, keyed)}</pre>
              </div>
              <div className="milled space-y-1 rounded-xl p-3 text-[11.5px] leading-relaxed text-fg-2">
                <div className="font-semibold text-fg">In rabbit OS3</div>
                api keys → add a model → provider <b className="text-fg">Local model</b> → device: this PC · endpoint <span className="font-mono text-fg">{base}</span> · api key: {keyed ? 'one from Keys' : 'none'} · model: <span className="font-mono text-fg">{m.id}</span>
              </div>
            </div>
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

const status = (h: GpuHolder | undefined): React.ReactNode => (h?.busy ? <p className="text-[11.5px] text-warning">It’s working right now — Eject lets go once that’s done.</p> : null)

// ─── Load model ──────────────────────────────────────────────────────────────

function LoadModelDialog({ open, onOpenChange, models, mem, onPick, onEject, ejecting, inUse }: { open: boolean; onOpenChange: (o: boolean) => void; models: ServeModel[]; mem: GpuMemory | null; onPick: (m: ServeModel) => void; onEject: (h: GpuHolder) => void; ejecting?: string; inUse: (m: ServeModel) => boolean }): React.JSX.Element {
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<'kind' | 'name'>('kind')
  const holders = mem?.holders ?? []
  const used = (mem?.gpus ?? []).reduce((n, g) => n + g.used, 0)
  const total = (mem?.gpus ?? []).reduce((n, g) => n + g.total, 0)
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const match = (s: string): boolean => words.every((w) => s.toLowerCase().includes(w))
  const order: ServeModel['type'][] = ['text', 'image', 'edit', 'voice', 'hear', 'embedding']
  const list = models
    .filter((m) => !m.auto && match(`${m.name} ${m.id} ${m.runsOn ?? ''} ${m.format ?? ''} ${TYPE_LABEL[m.type]}`))
    .sort((a, b) => (sort === 'kind' ? order.indexOf(a.type) - order.indexOf(b.type) : 0) || a.name.localeCompare(b.name))
  return (
    <Dialog open={open} onOpenChange={onOpenChange} width={820} hideClose title="Load model" description="Pick a text model to switch Stitch to it — everywhere in the app and for other apps — and it loads now when it runs on this PC. Pictures, voice and hearing open their details.">
      <div className="space-y-3 p-5">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type to filter models…" autoFocus />
        <div className="flex items-center gap-2 text-[12px]">
          <span className="font-semibold">Loaded now ({holders.length})</span>
          {total > 0 && (
            <span className="ml-auto text-fg-3">
              GPU memory in use: <span className="font-mono text-accent">{formatBytes(used)}</span> / {formatBytes(total)}
            </span>
          )}
        </div>
        <div className="space-y-1">
          {holders.length ? (
            holders.map((h) => {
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
            })
          ) : (
            <p className="px-1 text-[12px] text-fg-3">Nothing loaded.</p>
          )}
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
              { value: 'name', label: 'Name' }
            ]}
          />
        </div>
        <div className="milled max-h-[46vh] overflow-y-auto rounded-xl p-1">
          {list.length ? (
            list.map((m) => (
              <button key={m.id} onClick={() => onPick(m)} className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-white/[0.05]">
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-semibold">{m.name.slice(m.name.indexOf('·') + 1).trim() || m.name}</span>
                    {m.type === 'text' && inUse(m) && <Badge tone="accent">In use</Badge>}
                    <Caps m={m} />
                  </span>
                  <span className="block truncate font-mono text-[11px] text-fg-3">{m.id}</span>
                </span>
                {m.runsOn && <span className="hidden w-[150px] truncate text-[11.5px] text-fg-3 md:block">{m.runsOn}</span>}
                <TypeChip type={m.type} />
                {m.format && <Pill>{m.format}</Pill>}
                <ChevronRight className="size-4 shrink-0 text-fg-3" />
              </button>
            ))
          ) : (
            <p className="px-3 py-6 text-center text-[12px] text-fg-3">No model matches.</p>
          )}
        </div>
      </div>
    </Dialog>
  )
}

// ─── The page ────────────────────────────────────────────────────────────────

export function ModelServer(): React.JSX.Element {
  const status = useServe()
  const [params, setParams] = useSearchParams()
  const def = useAppSettings().defaultLlm
  const update = useSettings((s) => s.update)
  const { models, read } = useModels()
  const { mem, read: readMem } = useMemory()
  const [picked, setPicked] = useState<string>()
  const [loadOpen, setLoadOpen] = useState(false)
  const [keysOpen, setKeysOpen] = useState(false)
  const [busy, setBusy] = useState<string>()
  const holders = mem?.holders ?? []
  const list = models ?? []
  // The model shown beside: the one picked, else what's loaded, else the default text model.
  const shown = list.find((m) => m.id === picked) ?? holders.map((h) => modelOfHolder(h, list)).find(Boolean) ?? list[0]
  const base = status?.urls[0] ?? `http://127.0.0.1:${status?.port ?? SERVE_PORT}/v1`
  const keyed = status?.requireKey ?? true
  const inUse = useCallback((m: ServeModel): boolean => !!def && m.connectorId === def.connectorId && m.model === def.model, [def])
  const current = list.find((m) => m.type === 'text' && !m.auto && inUse(m)) ?? list.find((m) => m.id === SERVE_MODELS.text)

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
  const load = (m: ServeModel): void => {
    if (!m.connectorId || !m.model) return
    setBusy(`load:${m.id}`)
    const go = m.connectorKind === 'llamacpp' ? invoke('llama:load', { model: m.model }) : invoke('llm:load', m.connectorId, m.model, {})
    void go
      .then(() => toast.success('Loading', m.name))
      .catch((err) => toast.error('Couldn’t load it', errorText(err)))
      .finally(() => {
        setBusy(undefined)
        readMem()
        read()
      })
  }

  /** Make it Stitch's text model (and load it when it runs on this PC). */
  const use = (m: ServeModel): void => {
    if (!m.connectorId || !m.model) return
    void update({ defaultLlm: { connectorId: m.connectorId, model: m.model } }).then(() => {
      toast.success('Stitch’s text model', m.name)
      read()
    })
    if (m.connectorKind === 'llamacpp' || m.connectorKind === 'lmstudio') load(m)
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
      <TopBar status={status} onLoad={() => setLoadOpen(true)} onKeys={() => setKeysOpen(true)} current={current} />
      <div className="grid grid-cols-[minmax(0,1fr)_320px] items-start gap-4 max-xl:grid-cols-1">
        <div className="min-w-0 space-y-4">
          <LoadedModels holders={holders} models={list} picked={shown?.id} onPick={setPicked} onEject={eject} ejecting={busy} base={base} keyed={keyed} ready={!!mem && !!models} />
          <Endpoints />
          <ServerLog calls={status.calls} />
        </div>
        <div className="xl:sticky xl:top-0">
          <ModelPanel m={shown} models={list} holders={holders} base={base} keyed={keyed} onEject={eject} onLoad={load} onUse={use} inUse={inUse} busy={busy} />
        </div>
      </div>
      <LoadModelDialog
        open={loadOpen}
        onOpenChange={setLoadOpen}
        models={list}
        mem={mem}
        ejecting={busy}
        onEject={eject}
        inUse={inUse}
        onPick={(m) => {
          setPicked(m.id)
          setLoadOpen(false)
          if (m.type === 'text') use(m)
        }}
      />
      <KeysDialog open={keysOpen} onOpenChange={setKeysOpen} status={status} />
    </div>
  )
}
