// GPU layout: pick which GPUs Stitch uses (on this PC and on linked PCs) and which workload runs where.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Box, Check, Clapperboard, Cpu, ImageIcon, MessageSquareText, Mic2, Power, Server } from 'lucide-react'
import { SHARE_HINT, shortGpuName } from '@shared/gpus'
import type { DetectResult, GpuLive, VoiceEngineStatus } from '@shared/ipc'
import type { GpuSettings as Gpu, GpuTarget, GpuWorkload, NodeGpu } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { rise, spring, stagger } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useVoiceEngine } from '@/lib/voice'
import { Button, Chip } from '@/components/ui/button'
import { SliderField, SwitchRow } from '@/components/ui/controls'
import { Badge, SectionTitle, StatusDot } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useClusterLive, useLlama } from '@/stores/cluster'
import { useGen } from '@/stores/gen'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { GpuMemoryPanel } from './GpuMemory'
import { ComfyEnginePanel } from './ComfyEngine'
import { NodeModelNeeds, NodeModelsDialog } from './computers/NodeModels'
import { NodeVoicePanel, useVoiceNeeds, voiceGpuFit } from './computers/NodeVoice'
import { ComfyRow, comfyDot, comfyStateText } from './computers/ComfyRow'

type Work = GpuWorkload | 'text'

const WORKLOADS: { key: Work; label: string; hint: string; icon: React.ReactNode }[] = [
  { key: 'image', label: 'Images', hint: 'Krea 2, Qwen, Flux, character sheets', icon: <ImageIcon /> },
  { key: 'video', label: 'Video', hint: 'MiniMax H3 / FastH3 with audio', icon: <Clapperboard /> },
  { key: 'audio', label: 'Music & SFX', hint: 'ACE-Step, Stable Audio', icon: <AudioLines /> },
  { key: '3d', label: '3D models', hint: 'TRELLIS.2, Pixal3D, MSFlow, HY-Motion', icon: <Box /> },
  { key: 'voice', label: 'Voice engine', hint: 'Qwen3-TTS cloning & design', icon: <Mic2 /> },
  { key: 'text', label: 'Text · llama.cpp', hint: 'GPUs it may use — it takes what each model needs', icon: <MessageSquareText /> }
]

/** What the split across GPUs measured here, per job size: each way of running a clip → seconds a step (`gpu:splitStatus`). */
function SplitMeasured(): React.JSX.Element | null {
  const [status, setStatus] = useState<{ measured: Record<string, Record<string, number>> } | null>(null)
  useEffect(() => {
    void invoke('gpu:splitStatus').then(setStatus).catch(() => setStatus(null))
  }, [])
  // per job size ("~38000 rows"), smallest first; each line: every way it tried, fastest first
  const sizes = Object.entries(status?.measured ?? {})
    .filter(([, ways]) => Object.keys(ways).length)
    .sort((a, b) => Number(a[0].replace(/\D/g, '')) - Number(b[0].replace(/\D/g, '')))
  if (!sizes.length) return null
  const name = (n: string): string => short(n.replace(/@.*$/, ''))
  const way = (w: string): string => {
    const parts = w.split(' + ')
    return parts.length === 1 ? `${name(parts[0])} alone` : parts.map(name).join(' + ')
  }
  return (
    <div className="space-y-1 text-[12px] text-fg-3">
      <div className="label-caps">Measured on this PC</div>
      {sizes.map(([size, ways]) => {
        const best = Object.entries(ways).sort((a, b) => a[1] - b[1])[0]?.[0]
        return (
          <div key={size}>
            {Object.entries(ways)
              .sort((a, b) => a[1] - b[1])
              .map(([w, s]) => (
                <span key={w} className={cn('mr-3', w === best && 'text-fg-1')}>
                  {way(w)} {s >= 1e8 ? 'didn’t fit in memory' : `${s.toFixed(1)} s a step${w === best ? ' — used' : ''}`}
                </span>
              ))}
          </div>
        )
      })}
    </div>
  )
}

const short = shortGpuName

/** Where voices run on a PC whose cards are AMD's: on the card with AMD's PyTorch, else on the processor (and how it gets to the card). */
function AmdVoiceNote({ voice }: { voice: VoiceEngineStatus | null }): React.JSX.Element {
  const [asked, setAsked] = useState(false)
  const rest = 'Haru needs an NVIDIA card, and VoiceStudio runs on the processor here.'
  if (voice?.gpuMove) {
    const moving = voice.busy === 'installing'
    const move = (): void => {
      setAsked(true)
      void invoke('voice:moveToGpu')
        .catch((err) => toast.error('Couldn’t move the voice engine', errorText(err)))
        .finally(() => setAsked(false))
    }
    return (
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-[12px] text-fg-3">
        <span className="min-w-0 flex-1">
          {voice.gpuMove.failed
            ? `Voices still run on the processor: moving the voice engine to this card didn’t work (${voice.gpuMove.failed}).`
            : 'Voices still run on the processor: the voice engine was set up before Stitch ran it on AMD cards. Stitch moves it over by itself while it’s idle (about 4 GB), and the music tools with it.'}{' '}
          {rest}
        </span>
        <Button size="sm" loading={asked || moving} onClick={move}>
          {voice.gpuMove.failed ? 'Try again' : 'Move it now'}
        </Button>
      </div>
    )
  }
  if (voice?.gpuNote) {
    return (
      <p className="mt-3 text-[12px] text-warning">
        Voices run on the processor: PyTorch can’t run them on this card yet ({voice.gpuNote}). Updating the AMD graphics driver (AMD Software: Adrenalin Edition) usually fixes it. {rest}
      </p>
    )
  }
  return <p className="mt-3 text-[12px] text-fg-3">The voice engine and the music tools (stems, the singing voice) run on this card. {rest}</p>
}

/**
 * A Radeon that shares the PC's memory: what Stitch's ComfyUI can hold of it (AMD's runtime gives one program only part
 * of the card's own memory unless it's taken up front), the switch for taking it up front, and measuring again.
 */
function CardRoom({ note, canHold, on, onChange, onMeasured }: { note: string; canHold: boolean; on: boolean; onChange: (v: boolean) => void; onMeasured: () => void }): React.JSX.Element {
  const [measuring, setMeasuring] = useState(false)
  const measure = (): void => {
    setMeasuring(true)
    void invoke('comfyEngine:checkCard')
      .then(onMeasured)
      .catch((err) => toast.error('Couldn’t measure the card’s memory', errorText(err)))
      .finally(() => setMeasuring(false))
  }
  return (
    <div className="mt-4 space-y-3 border-t border-line pt-4">
      {canHold && <SwitchRow label="Keep models on the card" help="When a render starts, ComfyUI takes the card’s own memory in one go, so its models stay on the card instead of spilling into the PC’s memory. Free GPU memory gives it back." checked={on} onChange={onChange} />}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[12px] text-fg-3">
        <span className="min-w-0 flex-1">{note}</span>
        <Button size="sm" loading={measuring} onClick={measure}>
          Measure again
        </Button>
      </div>
    </div>
  )
}

/** A column of the assignment table: a GPU on this PC or on a linked PC. */
interface Col {
  key: string
  target: number | NodeGpu
  label: string
  /** PC name for linked GPUs. */
  pc?: string
  node?: string
}

const isNode = (t: GpuTarget): t is NodeGpu => typeof t === 'object' && t !== null
const same = (a: GpuTarget, b: GpuTarget): boolean => (isNode(a) && isNode(b) ? a.node === b.node && a.gpu === b.gpu : a === b)

export function GpuSettings(): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const comfy = useGen((s) => s.comfy)
  const cluster = useClusterLive()
  const llama = useLlama()
  const [gpus, setGpus] = useState<DetectResult['gpus']>([])
  const [draft, setDraft] = useState<Gpu>(settings.gpu)
  // Text engine GPUs that are turned off (settings.llama.off); every other GPU may hold layers.
  const [text, setText] = useState<string[]>(settings.llama.off ?? [])
  const [applying, setApplying] = useState(false)
  const [logs, setLogs] = useState<{ id: string; lines: string[] } | null>(null)
  const [modelsFor, setModelsFor] = useState<{ id: string; name: string } | null>(null)
  const compact = useCompact()
  const voiceNeeds = useVoiceNeeds()
  const voice = useVoiceEngine()

  useEffect(() => {
    void invoke('gpu:list').then(setGpus)
  }, [])
  useEffect(() => setDraft(settings.gpu), [settings.gpu])
  useEffect(() => setText(settings.llama.off ?? []), [settings.llama.off])

  const enabled = draft.enabled.length ? draft.enabled : gpus.slice(0, 1).map((g) => g.index)
  const remote = draft.remote ?? []
  // Linked PCs with their shared GPUs (last known hardware, even while offline).
  const nodes = (cluster?.role === 'main' ? cluster.nodes : []).map((n) => ({ ...n, gpus: (n.hardware?.gpus ?? []).filter((g) => g.shared !== false) }))
  const nodeGpu = (r: NodeGpu): GpuLive | undefined => nodes.find((n) => n.id === r.node)?.gpus.find((g) => g.index === r.gpu)
  /** A linked PC's GPU may take the voice engine when a voice model this PC uses fits it. */
  const voiceFits = (t: GpuTarget): boolean => !isNode(t) || voiceGpuFit(voiceNeeds, nodeGpu(t)?.memTotal).ok
  /**
   * The voice engine's PyTorch is for one vendor's cards: NVIDIA's (CUDA), or AMD's own build on AMD cards — there it
   * runs on the processor while its Python still has the processor's build (set up before Stitch ran voices on AMD
   * cards) or the card failed its check.
   */
  const localVoice = (t: GpuTarget): boolean => {
    if (isNode(t)) return true
    const vendor = gpus.find((x) => x.index === t)?.vendor ?? 'nvidia'
    return vendor === 'nvidia' || (vendor === 'amd' && (!voice?.torch || voice.torch === 'rocm') && !voice?.gpuNote)
  }
  const cols: Col[] = [
    ...enabled.map((g) => ({ key: `local:${g}`, target: g, label: short(gpus.find((x) => x.index === g)?.name ?? `GPU ${g}`) })),
    ...remote
      .filter((r) => nodes.some((n) => n.id === r.node))
      .map((r) => ({ key: `${r.node}:${r.gpu}`, target: r, label: short(nodeGpu(r)?.name ?? `GPU ${r.gpu}`), pc: nodes.find((n) => n.id === r.node)?.name, node: r.node }))
  ]
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.gpu) || JSON.stringify(text) !== JSON.stringify(settings.llama.off ?? [])
  const managed = comfy.filter((c) => c.managed)

  const assign = (w: GpuWorkload, v: GpuTarget): void => setDraft((d) => ({ ...d, assign: { ...d.assign, [w]: v } }))
  const toggleText = (key: string): void => setText((t) => (t.includes(key) ? t.filter((k) => k !== key) : [...t, key]))
  const toggleGpu = (i: number): void =>
    setDraft((d) => {
      const cur = d.enabled.length ? d.enabled : gpus.slice(0, 1).map((g) => g.index)
      const next = cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i].sort()
      return { ...d, enabled: next.length ? next : cur }
    })
  const toggleRemote = (r: NodeGpu): void =>
    setDraft((d) => {
      const cur = d.remote ?? []
      const has = cur.some((x) => same(x, r))
      // Pinned workloads fall back to automatic when their GPU leaves the pool.
      const assignNext = has ? (Object.fromEntries(Object.entries(d.assign).map(([k, v]) => [k, same(v, r) ? 'auto' : v])) as Gpu['assign']) : d.assign
      return { ...d, remote: has ? cur.filter((x) => !same(x, r)) : [...cur, r], assign: assignNext }
    })

  const apply = async (): Promise<void> => {
    setApplying(true)
    try {
      const borrowed = (draft.borrowGb ?? null) !== (settings.gpu.borrowGb ?? null)
      const kept = (draft.keepOnCard !== false) !== (settings.gpu.keepOnCard !== false)
      await update({ gpu: { ...draft, enabled }, llama: { off: text } })
      await invoke('gpu:apply')
      if (borrowed || kept) void invoke('gpu:list').then(setGpus)
      toast.success(draft.managed || remote.length ? 'GPU layout applied' : 'Using your own ComfyUI', draft.managed || remote.length ? 'Stitch is starting ComfyUI on the selected GPUs.' : undefined)
      if (llama?.state === 'running' && JSON.stringify(text) !== JSON.stringify(settings.llama.off ?? [])) toast.info('Text engine', 'The new GPUs apply the next time a model loads.')
      else if (llama?.state === 'running' && borrowed) toast.info('Text engine', 'The new memory limit applies the next time a model loads.')
    } catch (err) {
      toast.error('Could not apply', errorText(err))
    } finally {
      setApplying(false)
    }
  }

  // Mirror of main/services/gpu.ts for the live preview.
  const plan = useMemo(() => {
    const pinned = (w: GpuWorkload): GpuTarget => {
      const a = draft.assign[w]
      return cols.some((c) => same(c.target, a)) && !(w === 'voice' && (isNode(a) ? !voiceFits(a) : !localVoice(a))) ? a : 'auto'
    }
    return cols.map((c) => ({
      key: c.key,
      work: WORKLOADS.filter((w) => {
        if (w.key === 'text') return !text.includes(c.key)
        // Voice never lands on a linked PC by itself: only when pinned to one of its GPUs.
        if (w.key === 'voice' && c.node) return same(pinned('voice'), c.target)
        const a = pinned(w.key)
        return a === 'auto' || same(a, c.target)
      }).map((w) => w.key)
    }))
  }, [cols.map((c) => c.key).join(), draft.assign, text, voiceNeeds])

  const chips = (key: string): React.ReactNode => (
    <AnimatePresence>
      {plan
        .find((p) => p.key === key)
        ?.work.map((w) => {
          const meta = WORKLOADS.find((x) => x.key === w)!
          return (
            <motion.span key={w} layout initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }} transition={spring}>
              <Badge className="[&>svg]:size-3">
                {meta.icon} {w === 'text' ? 'Text' : meta.label}
              </Badge>
            </motion.span>
          )
        })}
    </AnimatePresence>
  )

  // A card that shares the PC's memory: how much it may borrow on top of its own (settings.gpu.borrowGb; not set =
  // none for a card with real memory set aside, everything for a small share — `@shared/gpus borrowFor`).
  const GB = 1024
  const shares = gpus
    .filter((g) => g.integrated && (g.sharedMB ?? 0) >= GB)
    .map((g) => {
      const own = (g.ownMB ?? g.memoryMB) / GB
      const most = Math.floor((g.sharedMB ?? 0) / GB)
      const auto = own >= 12 ? 0 : most
      return { g, own, most, auto, borrow: Math.min(most, Math.max(0, draft.borrowGb ?? auto)) }
    })
  const gb = (n: number): string => `${Math.round(n * 10) / 10} GB`
  const setBorrow = (v: number, auto: number): void =>
    setDraft((d) => {
      const { borrowGb: _was, ...rest } = d
      // Back at what Stitch would pick by itself: the setting is cleared (null overwrites a saved figure).
      return v === auto ? (settings.gpu.borrowGb === undefined ? rest : { ...rest, borrowGb: null }) : { ...rest, borrowGb: v }
    })

  const card = (opts: { key: string; on: boolean; title: string; index: number; mem: number; memText?: string; onClick: () => void; live?: (typeof comfy)[number]; offline?: boolean }): React.JSX.Element => (
    <motion.button
      key={opts.key}
      variants={rise}
      whileTap={{ scale: 0.985 }}
      onClick={opts.onClick}
      className={cn(
        'relative overflow-hidden rounded-2xl border p-4 text-left transition-[border-color,background] duration-300',
        opts.on ? 'border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_7%,transparent)]' : 'border-line bg-white/[0.02] hover:bg-white/[0.04]',
        opts.offline && 'opacity-60'
      )}
    >
      {opts.on && <div className="pointer-events-none absolute -top-16 -right-16 size-40 rounded-full bg-grad opacity-20 blur-2xl" />}
      <div className="relative flex items-start justify-between gap-3">
        <div>
          <div className="font-mono text-[10px] tracking-[0.18em] text-fg-3">GPU {opts.index}</div>
          <div className="mt-1 text-[16px] font-semibold tracking-tight">{opts.title}</div>
          <div className="mt-0.5 text-[12px] text-fg-3">{opts.memText ?? `${formatBytes(opts.mem)} VRAM`}</div>
        </div>
        <span className={cn('grid size-6 place-items-center rounded-full border transition-all duration-300', opts.on ? 'border-transparent bg-grad text-white' : 'border-line-strong')}>{opts.on && <Check className="size-3.5" strokeWidth={3} />}</span>
      </div>
      <div className="relative mt-3 flex min-h-6 flex-wrap gap-1.5">{opts.on && chips(opts.key)}</div>
      {opts.live && (
        <div className="relative mt-3 flex items-center gap-2 text-[11.5px] text-fg-3">
          <StatusDot state={comfyDot(opts.live)} />
          ComfyUI {comfyStateText(opts.live)}
          {opts.live.vramFree !== undefined && opts.live.online && <span>· {formatBytes(opts.live.vramFree)} free</span>}
        </div>
      )}
    </motion.button>
  )

  const options = (w: Work): Col[] => (w === 'voice' ? cols.filter((c) => (c.node ? voiceFits(c.target) : localVoice(c.target))) : cols)

  return (
    <div className="space-y-8">
      {settings.cluster?.role === 'node' && settings.cluster.managedBy && (
        <div className="flex items-start gap-3 rounded-2xl border border-line bg-white/[0.02] p-3.5 text-[12px] leading-relaxed text-fg-2">
          <Server className="mt-0.5 size-4 shrink-0 text-accent" />
          <span>
            <b className="text-fg">{settings.cluster.managedBy.name}</b> sets this PC’s GPU layout — which GPUs Stitch uses here and which work each one takes. Change it on {settings.cluster.managedBy.name}, in Settings → GPUs; changes made here are replaced when it sends its layout again. Turn content sync off in Settings → Computers to set it here.
          </span>
        </div>
      )}

      <GpuMemoryPanel />

      <ComfyEnginePanel />

      <div>
        <SectionTitle icon={<Cpu />}>Graphics cards</SectionTitle>
        <p className="mt-1 text-[12.5px] text-fg-3">Choose which GPUs Stitch may use. Each selected GPU gets its own ComfyUI so image and video jobs can run at the same time.</p>
        <motion.div variants={stagger(0.05)} initial="initial" animate="animate" className="mt-4 grid grid-cols-2 gap-3 max-md:grid-cols-1 max-md:gap-2.5">
          {gpus.map((g) =>
            card({
              key: `local:${g.index}`,
              on: enabled.includes(g.index),
              title: short(g.name),
              index: g.index,
              mem: g.memoryMB * 1024 * 1024,
              memText: (() => {
                const s = shares.find((x) => x.g.index === g.index)
                return s ? `${gb(s.own)} of its own${s.borrow ? ` + ${gb(s.borrow)} borrowed` : ''}` : undefined
              })(),
              onClick: () => toggleGpu(g.index),
              live: comfy.find((c) => c.managed && !c.node && c.connectorId === `comfy-gpu${g.index}`)
            })
          )}
          {!gpus.length && (
            <div className="col-span-2 rounded-2xl border border-line p-4 text-[12.5px] text-fg-3 max-md:col-span-1">
              No graphics card that can run models was found — an NVIDIA card, an AMD Radeon RX 6000 or newer, or Ryzen AI graphics. ComfyUI runs on the processor; the text engine may still use other cards through Vulkan.
            </div>
          )}
        </motion.div>
        {gpus
          .filter((g) => g.integrated && (g.ownMB ?? g.memoryMB) < 12 * 1024)
          .map((g) => (
            <div key={`share:${g.index}`} className="mt-3 rounded-2xl border border-line p-3 text-[12px] text-warning">
              {short(g.name)} has {Math.max(1, Math.round((g.ownMB ?? g.memoryMB) / 1024))} GB set aside. {SHARE_HINT}
            </div>
          ))}
        {shares.map((s) => (
          <div key={`borrow:${s.g.index}`} data-borrow className="mt-3 rounded-2xl border border-line p-4">
            <SliderField
              label={`Memory for models on ${short(s.g.name)}`}
              help={`${short(s.g.name)} shares the PC’s memory: ${gb(s.own)} are set aside for it, and Windows lets it borrow up to ${gb(s.most)} more. Let models borrow and they can use up to ${gb(s.own + s.most)} — Windows and every other program have that much less while they do, so leave room for them. ComfyUI restarts to take a new limit; the text engine uses it the next time a model loads.`}
              value={s.borrow}
              min={0}
              max={s.most}
              step={1}
              defaultValue={s.auto}
              format={(v) => (v > 0 ? `${gb(s.own + v)} · ${gb(v)} borrowed` : `${gb(s.own)} · its own memory only`)}
              onChange={(v) => setBorrow(v, s.auto)}
            />
            {s.g.comfyNote && <CardRoom note={s.g.comfyNote} canHold={!!s.g.comfyHold} on={draft.keepOnCard !== false} onChange={(v) =>
                  setDraft((d) => {
                    const { keepOnCard: _was, ...rest } = d
                    return v && settings.gpu.keepOnCard === undefined ? rest : { ...rest, keepOnCard: v }
                  })
                } onMeasured={() => void invoke('gpu:list').then(setGpus)} />}
          </div>
        ))}
        {nodes.map((n) => (
          <div key={n.id} className="mt-5">
            <div className="flex items-center gap-2 text-[12px] text-fg-2">
              <Server className="size-3.5 text-fg-3" />
              <span className="font-medium">On {n.name}</span>
              <StatusDot state={n.state === 'online' ? 'online' : n.state === 'connecting' ? 'busy' : 'offline'} />
              <span className="text-fg-3">{n.state === 'online' ? 'linked' : n.state}</span>
            </div>
            <motion.div variants={stagger(0.05)} initial="initial" animate="animate" className="mt-2.5 grid grid-cols-2 gap-3 max-md:grid-cols-1 max-md:gap-2.5">
              {n.gpus.map((g) =>
                card({
                  key: `${n.id}:${g.index}`,
                  on: remote.some((r) => r.node === n.id && r.gpu === g.index),
                  title: short(g.name),
                  index: g.index,
                  mem: g.memTotal,
                  offline: n.state !== 'online',
                  onClick: () => toggleRemote({ node: n.id, gpu: g.index }),
                  live: comfy.find((c) => c.node?.id === n.id && c.node.gpu === g.index)
                })
              )}
              {!n.gpus.length && <div className="col-span-2 rounded-2xl border border-dashed border-line p-4 text-[12.5px] text-fg-3 max-md:col-span-1">{n.state === 'online' ? 'This PC shares no GPUs.' : 'Hardware shows up once it connects.'}</div>}
            </motion.div>
          </div>
        ))}
      </div>

      <div>
        <SectionTitle>Workload assignment</SectionTitle>
        <p className="mt-1 text-[12.5px] text-fg-3">Pin each part of Stitch to a GPU — on this PC or a linked one — or let it balance automatically across the selected ones.</p>
        {compact ? (
          // Phone: one card per workload with GPU pills instead of the radio table.
          <div className="mt-4 space-y-2.5">
            {WORKLOADS.map((w) => {
              const cur = w.key === 'text' ? undefined : draft.assign[w.key]
              const opts = options(w.key)
              const pinned = cur !== undefined && opts.some((c) => same(c.target, cur))
              return (
                <div key={w.key} className="space-y-3 rounded-2xl border border-line bg-white/[0.02] p-3.5">
                  <div className="flex items-center gap-3">
                    <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-white/[0.04] text-fg-2 [&>svg]:size-4">{w.icon}</span>
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium">{w.label}</div>
                      <div className="text-[11.5px] text-fg-3">{w.hint}</div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {w.key !== 'text' && (
                      <Chip active={!pinned} onClick={() => assign(w.key as GpuWorkload, 'auto')} className="h-9">
                        Auto
                      </Chip>
                    )}
                    {opts.map((c) => {
                      const active = w.key === 'text' ? !text.includes(c.key) : pinned && same(c.target, cur!)
                      return (
                        <Chip key={c.key} active={active} icon={active && w.key === 'text' ? <Check /> : undefined} onClick={() => (w.key === 'text' ? toggleText(c.key) : assign(w.key as GpuWorkload, c.target))} className="h-9">
                          {c.label}
                          {c.pc && <span className="text-fg-3">· {c.pc}</span>}
                        </Chip>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto rounded-2xl border border-line">
            <div className="min-w-fit">
              <div className="grid border-b border-line bg-white/[0.03] text-[11px] font-semibold tracking-wide text-fg-3 uppercase" style={{ gridTemplateColumns: `minmax(210px,1.6fr) repeat(${cols.length + 1}, minmax(88px,1fr))` }}>
                <div className="px-4 py-2.5">Workload</div>
                <div className="px-2 py-2.5 text-center">Auto</div>
                {cols.map((c) => (
                  <div key={c.key} className="min-w-0 px-2 py-2 text-center">
                    <div className="truncate">{c.label}</div>
                    {c.pc && <div className="truncate text-[10px] font-medium tracking-normal normal-case text-fg-3/80">{c.pc}</div>}
                  </div>
                ))}
              </div>
              {WORKLOADS.map((w) => (
                <div key={w.key} className="grid items-center border-b border-line last:border-b-0" style={{ gridTemplateColumns: `minmax(210px,1.6fr) repeat(${cols.length + 1}, minmax(88px,1fr))` }}>
                  <div className="flex items-center gap-3 px-4 py-3">
                    <span className="grid size-8 place-items-center rounded-lg border border-line bg-white/[0.04] text-fg-2 [&>svg]:size-4">{w.icon}</span>
                    <div>
                      <div className="text-[13px] font-medium">{w.label}</div>
                      <div className="text-[11px] text-fg-3">{w.hint}</div>
                    </div>
                  </div>
                  {w.key === 'text' ? (
                    <>
                      <div className="py-3 text-center text-[11px] text-fg-3">{cols.some((c) => !text.includes(c.key)) ? '' : 'CPU'}</div>
                      {cols.map((c) => {
                        const on = !text.includes(c.key)
                        return (
                          <div key={c.key} className="flex justify-center py-3">
                            <button onClick={() => toggleText(c.key)} className={cn('relative grid size-6 place-items-center rounded-md border transition-all duration-300', on ? 'border-transparent bg-grad' : 'border-line-strong hover:border-white/30')} aria-label={`${c.label} holds text layers`}>
                              {on && <Check className="relative size-3.5 text-white" strokeWidth={3} />}
                            </button>
                          </div>
                        )
                      })}
                    </>
                  ) : (
                    (['auto', ...cols] as ('auto' | Col)[]).map((opt) => {
                      const cur = draft.assign[w.key as GpuWorkload]
                      const valid = options(w.key)
                      const key = opt === 'auto' ? 'auto' : opt.key
                      if (opt !== 'auto' && !valid.includes(opt)) {
                        return (
                          <div key={key} className="py-3 text-center text-[12px] text-fg-3/60" title={voiceGpuFit(voiceNeeds, isNode(opt.target) ? nodeGpu(opt.target)?.memTotal : undefined).reason ?? 'Not enough GPU memory for the voice engine'}>
                            —
                          </div>
                        )
                      }
                      const pinned = valid.some((c) => same(c.target, cur))
                      const active = opt === 'auto' ? !pinned : same(opt.target, cur)
                      return (
                        <div key={key} className="flex justify-center py-3">
                          <button onClick={() => assign(w.key as GpuWorkload, opt === 'auto' ? 'auto' : opt.target)} className={cn('relative grid size-6 place-items-center rounded-full border transition-colors duration-300', active ? 'border-transparent' : 'border-line-strong hover:border-white/30')}>
                            {active && <motion.span layoutId={`gpu-${w.key}`} className="absolute inset-0 rounded-full bg-grad" transition={spring} />}
                            {active && <Check className="relative size-3.5 text-white" strokeWidth={3} />}
                          </button>
                        </div>
                      )
                    })
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        {/* Work that goes to a linked PC: are that work's models there? */}
        {nodes
          .filter((n) => n.state === 'online')
          .map((n) => {
            const keys = new Set(cols.filter((c) => c.node === n.id).map((c) => c.key))
            const kinds = new Map<string, boolean>()
            for (const p of plan) {
              if (!keys.has(p.key)) continue
              for (const w of p.work) {
                if (w !== 'image' && w !== 'video' && w !== 'audio') continue
                const a = draft.assign[w]
                kinds.set(w, (kinds.get(w) ?? false) || (isNode(a) && a.node === n.id && cols.some((c) => same(c.target, a))))
              }
            }
            return kinds.size ? <NodeModelNeeds key={n.id} nodeId={n.id} nodeName={n.name} kinds={[...kinds].map(([kind, pinned]) => ({ kind, pinned }))} onManage={() => setModelsFor({ id: n.id, name: n.name })} /> : null
          })}
        {gpus.length > 0 && gpus.every((g) => g.vendor === 'amd') && <AmdVoiceNote voice={voice} />}
        {/* Voice pinned to a linked PC's GPU: its voice engine there (install, weights, start / stop). */}
        {(() => {
          const v = draft.assign.voice
          const col = isNode(v) ? cols.find((c) => same(c.target, v)) : undefined
          const n = col && nodes.find((x) => x.id === col.node)
          if (!col || !n || !isNode(v)) return null
          if (!voiceFits(v)) {
            return (
              <p className="mt-3 text-[12px] text-warning">
                Voice stays on this PC — {col.label} on {n.name}: {voiceGpuFit(voiceNeeds, nodeGpu(v)?.memTotal).reason}.
              </p>
            )
          }
          return <NodeVoicePanel key={col.key} nodeId={n.id} nodeName={n.name} gpu={v.gpu} gpuName={nodeGpu(v)?.name} memTotal={nodeGpu(v)?.memTotal} online={n.state === 'online'} />
        })()}
      </div>

      <div className="space-y-4 rounded-2xl border border-line p-4">
        <SwitchRow
          label="Stitch runs ComfyUI"
          help={draft.managed ? 'Stitch launches one ComfyUI per selected GPU (ports 8190+) and routes jobs by the table above. Linked PCs run theirs the same way.' : 'Stitch uses a ComfyUI you start yourself (e.g. on port 8188). GPU pinning then only applies to the voice engine and linked PCs.'}
          checked={draft.managed}
          onChange={(v) => setDraft((d) => ({ ...d, managed: v }))}
        />
        {draft.managed && enabled.length > 1 && (
          <>
            <SwitchRow
              label="Use every GPU for a clip"
              help="A video clip borrows this PC's other GPUs while they're free, and each works on its share of every frame at once. Stitch times what's fastest here — the GPUs together, or the fastest one alone (a much slower card or a narrow PCIe slot can make splitting slower) — and keeps to that. Jobs for a borrowed GPU wait until the clip is done."
              checked={draft.videoSplit !== 'off'}
              onChange={(v) => setDraft((d) => ({ ...d, videoSplit: v ? 'auto' : 'off' }))}
            />
            {draft.videoSplit !== 'off' && <SplitMeasured />}
          </>
        )}
        <div className="flex items-center justify-end gap-2 pt-1 max-md:justify-between">
          {dirty && <span className="text-[12px] text-fg-3">Unsaved changes</span>}
          <Button variant="primary" className="max-md:ml-auto" loading={applying} icon={<Power className="size-3.5" />} onClick={() => void apply()}>
            Apply layout
          </Button>
        </div>
      </div>

      {managed.length > 0 && (
        <div>
          <SectionTitle>Managed ComfyUI instances</SectionTitle>
          <div className="mt-3 space-y-2">
            {managed.map((c) => (
              <ComfyRow key={c.connectorId} c={c} onLogs={(lines) => setLogs({ id: c.name, lines })} />
            ))}
          </div>
        </div>
      )}

      <NodeModelsDialog node={modelsFor} onClose={() => setModelsFor(null)} />
      <Dialog open={!!logs} onOpenChange={(o) => !o && setLogs(null)} title={`${logs?.id ?? ''} · log`} width={820}>
        <pre className="selectable max-h-[60vh] overflow-auto p-5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2">{logs?.lines.join('\n') || 'No output yet.'}</pre>
      </Dialog>
    </div>
  )
}
