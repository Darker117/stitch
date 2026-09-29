// Settings → GPUs, voice row pinned to a linked PC's GPU: the voice engine on that PC — which engines are
// installed there (Install on <PC>), which weights it has (copy them from this PC over the network, or
// let it download them), whether its voice server runs on the chosen GPU (Start / Stop / Logs) and what
// fits that GPU. Voice requests from this PC go there (main: cluster/voice-remote.ts).
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, ArrowDownToLine, Check, ChevronDown, Copy, Cpu, Feather, Mic, Mic2, Play, ScrollText, Sparkles, Square, Trash2, Wand2 } from 'lucide-react'
import type { VoiceEngineId } from '@shared/ipc'
import { VOICE_ENGINE_NAMES, VOICE_LOCAL_ENGINES, voiceFit, type NodeVoiceStatus, type VoiceLocalEngine, type VoiceNeeds, type VoiceRemoteState } from '@shared/voice-node'
import { create } from 'zustand'
import { errorText, invoke, on } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { Badge, ProgressBar, ProgressRing, StatusDot } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem } from '@/components/ui/overlay'
import { toast } from '@/stores/toast'

// ─── Data ────────────────────────────────────────────────────────────────────

interface NodeVoiceStore {
  needs: VoiceNeeds | null
  local: Record<string, boolean>
  nodes: Record<string, { status: NodeVoiceStatus | null; copy?: VoiceRemoteState['copy'] }>
}

const useStore = create<NodeVoiceStore>(() => ({ needs: null, local: {}, nodes: {} }))
let followed = false

function follow(): void {
  if (followed) return
  followed = true
  on('voice:node', ({ nodeId, status, copy }) => useStore.setState((s) => ({ nodes: { ...s.nodes, [nodeId]: { status: status ?? s.nodes[nodeId]?.status ?? null, copy } } })))
}

/** GPU memory each voice model needs (measured when it has run somewhere, else estimated). */
export function useVoiceNeeds(): VoiceNeeds | null {
  const needs = useStore((s) => s.needs)
  useEffect(() => {
    void invoke('voice:needs')
      .then((n) => useStore.setState({ needs: n }))
      .catch(() => {})
  }, [])
  return needs
}

export function useNodeVoice(nodeId: string | undefined): { status: NodeVoiceStatus | null; copy?: VoiceRemoteState['copy']; reload: () => void } {
  const entry = useStore((s) => (nodeId ? s.nodes[nodeId] : undefined))
  const reload = (): void => {
    if (!nodeId) return
    void invoke('voice:nodeStatus', nodeId, true)
      .then((status) => useStore.setState((s) => ({ nodes: { ...s.nodes, [nodeId]: { ...s.nodes[nodeId], status } } })))
      .catch(() => {})
    void invoke('voice:localModels')
      .then((local) => useStore.setState({ local }))
      .catch(() => {})
  }
  useEffect(() => {
    follow()
    reload()
  }, [nodeId])
  return { status: entry?.status ?? null, copy: entry?.copy, reload }
}

// ─── Fit ─────────────────────────────────────────────────────────────────────

/** Can this GPU (of a linked PC) take the voice engine? Used by the voice row of the assignment table. */
export function voiceGpuFit(needs: VoiceNeeds | null, memTotal: number | undefined): { ok: boolean; reason?: string; note?: string } {
  const f = voiceFit(needs, memTotal)
  return { ok: f.ok, reason: f.ok ? undefined : f.reason, note: f.ok ? f.reason : undefined }
}

const gb = (n: number): string => `${(n / 1024 ** 3).toFixed(1)} GB`

// ─── Panel ───────────────────────────────────────────────────────────────────

const WEIGHTS: { id: string; label: string; engine: VoiceLocalEngine; size: string; icon: React.ReactNode }[] = [
  { id: 'base-1.7b', label: 'Voice cloning · 1.7B', engine: 'qwen3', size: '≈4 GB', icon: <Mic /> },
  { id: 'custom-1.7b', label: 'Preset speakers · 1.7B', engine: 'qwen3', size: '≈4 GB', icon: <Sparkles /> },
  { id: 'design-1.7b', label: 'Voice design · 1.7B', engine: 'qwen3', size: '≈4 GB', icon: <Wand2 /> },
  { id: 'base-0.6b', label: 'Voice cloning · 0.6B', engine: 'qwen3', size: '≈2 GB', icon: <Mic /> },
  { id: 'kokoro-82m', label: 'Kokoro 82M · all voices', engine: 'kokoro', size: '≈355 MB', icon: <Feather /> },
  { id: 'pocket-english', label: 'Pocket TTS · English', engine: 'pocket', size: '≈230 MB', icon: <Cpu /> }
]

function jobValue(job: NodeVoiceStatus['job']): number | undefined {
  if (!job) return undefined
  if (job.steps) return Math.min(0.98, ((job.step ?? 1) - 1 + (job.progress ?? 0.35)) / job.steps)
  return job.progress
}

export function NodeVoicePanel({ nodeId, nodeName, gpu, gpuName, memTotal, online }: { nodeId: string; nodeName: string; gpu: number; gpuName?: string; memTotal?: number; online: boolean }): React.JSX.Element {
  const { status, copy, reload } = useNodeVoice(nodeId)
  const needs = useVoiceNeeds()
  const local = useStore((s) => s.local)
  const [busy, setBusy] = useState<string | null>(null)
  const [logs, setLogs] = useState<string[] | null>(null)
  const [confirm, setConfirm] = useState<VoiceLocalEngine | null>(null)
  const fit = useMemo(() => voiceFit(needs, memTotal), [needs, memTotal])
  const srv = status?.servers.find((s) => s.gpu === gpu)
  const installed = VOICE_LOCAL_ENGINES.filter((e) => status?.engines[e]?.installed)
  const job = status?.job
  const where = `${nodeName} · GPU ${gpu}${gpuName ? ` · ${gpuName.replace(/NVIDIA GeForce /i, '').replace(/NVIDIA /i, '')}` : ''}`

  const act = async (key: string, fn: () => Promise<unknown>, ok?: string): Promise<void> => {
    setBusy(key)
    try {
      await fn()
      if (ok) toast.success(ok)
    } catch (err) {
      toast.error('Voice on ' + nodeName, errorText(err))
    } finally {
      setBusy(null)
      reload()
    }
  }

  const state: { label: string; tone: 'online' | 'offline' | 'busy' | 'warn' } = !online
    ? { label: 'Offline — voice runs on this PC meanwhile', tone: 'offline' }
    : !status
      ? { label: 'Checking…', tone: 'offline' }
      : job?.kind === 'install' || job?.kind === 'remove'
        ? { label: job.label, tone: 'busy' }
        : srv?.state === 'starting'
          ? { label: `Starting on GPU ${gpu}`, tone: 'busy' }
          : srv?.state === 'running'
            ? { label: srv.busy === 'generating' ? `Generating on GPU ${gpu}` : srv.busy ? `${srv.busy === 'downloading' ? 'Downloading' : 'Loading'} a model on GPU ${gpu}` : `Running on GPU ${gpu}`, tone: srv.busy ? 'busy' : 'online' }
            : srv?.state === 'crashed' || srv?.state === 'error'
              ? { label: srv.error ?? 'Stopped unexpectedly', tone: 'warn' }
              : installed.length
                ? { label: 'Ready · starts on first use', tone: 'offline' }
                : { label: 'Not installed', tone: 'offline' }

  const weights = WEIGHTS.filter((w) => installed.includes(w.engine))

  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease }} className="mt-4 space-y-3.5 rounded-2xl border border-line bg-white/[0.02] p-4 max-md:p-3.5">
      <div className="flex items-start gap-3 max-md:flex-wrap">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-grad-soft text-fg [&>svg]:size-4">
          <Mic2 />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold">Voice engine on {where}</div>
          <p className="mt-0.5 text-[12px] leading-relaxed text-fg-2">Speech, cloning, voice design and story narration from this PC run there; the audio comes back into your library.</p>
          <div className="mt-2 flex items-center gap-2 text-[12px] text-fg-2">
            <StatusDot state={state.tone} />
            <span className="min-w-0 truncate">{state.label}</span>
            {srv?.state === 'running' && srv.loaded?.length ? <span className="text-fg-3">· {srv.loaded.length} loaded{srv.vram ? ` · ${formatBytes(srv.vram)}` : ''}</span> : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 max-md:w-full max-md:justify-end">
          <Button size="sm" variant="ghost" className="max-md:h-9" icon={<ScrollText className="size-3.5" />} disabled={!online} onClick={() => void invoke('voice:nodeLogs', nodeId).then(setLogs)}>
            Logs
          </Button>
          {srv?.state === 'running' || srv?.state === 'starting' ? (
            <Button size="sm" className="max-md:h-9" icon={<Square className="size-3" />} loading={busy === 'stop'} disabled={!online} onClick={() => void act('stop', () => invoke('voice:nodeStop', nodeId))}>
              Stop
            </Button>
          ) : (
            <Button size="sm" className="max-md:h-9" icon={<Play className="size-3" />} loading={busy === 'start'} disabled={!online || !installed.length || !!job} onClick={() => void act('start', () => invoke('voice:nodeStart', nodeId, gpu))}>
              Start
            </Button>
          )}
        </div>
      </div>

      {/* What fits this GPU */}
      {needs && memTotal ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-3">
          <span className="label-caps mr-1">{gb(memTotal)} GPU</span>
          {needs.models
            .filter((m) => needs.inUse.includes(m.engine))
            .map((m) => {
              const ok = m.cpu || m.bytes <= memTotal
              return (
                <Badge key={m.label} tone={ok ? 'outline' : 'warning'}>
                  {ok ? <Check className="size-3" strokeWidth={3} /> : <AlertTriangle className="size-3" />}
                  {m.label}
                  {!m.cpu && <span className="text-fg-3">≈{gb(m.bytes)}{m.measured ? '' : '*'}</span>}
                </Badge>
              )
            })}
          {fit.tooBig.length > 0 && <span className="basis-full pt-0.5">Requests that need a model too big for this GPU run on this PC instead. * estimated until it has run once.</span>}
        </div>
      ) : null}

      {/* Engines on the node */}
      <div className="grid grid-cols-3 gap-2 max-md:grid-cols-1">
        {VOICE_LOCAL_ENGINES.map((e) => {
          const on = !!status?.engines[e]?.installed
          const mine = job && job.engine === e && (job.kind === 'install' || job.kind === 'remove') ? job : undefined
          return (
            <div key={e} className={cn('relative flex items-center gap-2.5 overflow-hidden rounded-xl border px-3 py-2.5', on ? 'border-line bg-white/[0.035]' : 'border-dashed border-line-strong bg-white/[0.015]')}>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px] font-medium">{VOICE_ENGINE_NAMES[e]}</div>
                <div className={cn('truncate text-[11px]', mine ? 'text-accent' : 'text-fg-3')}>{mine ? mine.label : on ? `Installed on ${nodeName}${e === 'pocket' ? ' · its CPU' : ''}` : `Not installed there${e === 'pocket' ? ' · runs on its CPU' : ''}`}</div>
              </div>
              {on ? (
                <Menu
                  align="end"
                  trigger={
                    <IconButton label={`${VOICE_ENGINE_NAMES[e]} on ${nodeName}`} size="xs" className="max-md:size-8" disabled={!online || !!job}>
                      <ChevronDown className="size-3" />
                    </IconButton>
                  }
                >
                  <MenuItem icon={<Trash2 />} danger onSelect={() => setConfirm(e)}>
                    Remove from {nodeName}…
                  </MenuItem>
                </Menu>
              ) : mine ? (
                <ProgressRing value={jobValue(mine)} size={22} />
              ) : (
                <Button
                  size="xs"
                  variant="secondary"
                  className="max-md:h-8 max-md:px-2.5"
                  icon={<ArrowDownToLine className="size-3" />}
                  disabled={!online || !!job || status?.canInstall === false}
                  loading={busy === `install:${e}`}
                  onClick={() => void act(`install:${e}`, () => invoke('voice:nodeInstall', nodeId, e as VoiceEngineId), `${VOICE_ENGINE_NAMES[e]} is installed on ${nodeName}`)}
                >
                  Install
                </Button>
              )}
              {mine && jobValue(mine) !== undefined && <motion.div className="absolute inset-x-0 bottom-0 h-[2px] origin-left bg-grad" animate={{ scaleX: jobValue(mine) }} transition={{ duration: 0.4, ease }} />}
            </div>
          )
        })}
      </div>
      {status && !installed.length && !job && (
        <p className="text-[11.5px] text-fg-3">
          {status.canInstall === false
            ? `${nodeName} needs uv (or Stability Matrix) before Stitch can set up its voice engine.`
            : `The first engine also sets up ${nodeName}'s Python + PyTorch runtime (≈3 GB with CUDA), downloaded there.`}
        </p>
      )}

      {/* Weights */}
      <AnimatePresence initial={false}>
        {weights.length > 0 && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="label-caps mb-2">Weights on {nodeName}</div>
            <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
              {weights.map((w) => {
                const have = !!status?.models[w.id]
                const copying = copy?.model === w.id ? copy : undefined
                const downloading = !copying && (job?.kind === 'download' || job?.kind === 'receive') && job.model === w.id ? job : undefined
                const loading = !copying && !downloading && srv?.detail === w.id && srv.busy ? srv : undefined
                const value = copying ? (copying.total ? copying.done / copying.total : undefined) : downloading?.progress
                return (
                  <div key={w.id} className={cn('relative flex items-center gap-2.5 overflow-hidden rounded-xl border px-3 py-2', have ? 'border-line bg-white/[0.035]' : 'border-dashed border-line-strong bg-white/[0.015]')}>
                    <div className={cn('grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5', have ? 'bg-grad-soft text-fg' : 'bg-white/[0.05] text-fg-3')}>{w.icon}</div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 truncate text-[12px] font-medium">
                        {w.label} <span className="text-[10.5px] font-normal text-fg-3">{w.size}</span>
                      </div>
                      <div className="truncate text-[11px] text-fg-3">
                        {copying
                          ? `Copying from this PC · ${formatBytes(copying.done)} of ${formatBytes(copying.total)}${copying.speed ? ` · ${formatBytes(copying.speed)}/s` : ''}`
                          : downloading
                            ? downloading.label
                            : loading
                              ? loading.busy === 'downloading'
                                ? `Downloading on ${nodeName}…`
                                : 'Loading into VRAM…'
                              : have
                                ? `On ${nodeName}`
                                : local[w.id]
                                  ? 'This PC has it — copy over the network'
                                  : `Downloads on ${nodeName} on first use`}
                      </div>
                    </div>
                    {have ? (
                      <Badge tone="success">
                        <Check className="size-3" strokeWidth={3} /> There
                      </Badge>
                    ) : copying || downloading ? (
                      <ProgressRing value={value} size={22} />
                    ) : (
                      <div className="flex shrink-0 gap-1">
                        {local[w.id] && (
                          <Button size="xs" variant="secondary" icon={<Copy className="size-3" />} disabled={!online || !!copy} loading={busy === `copy:${w.id}`} onClick={() => void act(`copy:${w.id}`, () => invoke('voice:nodeWeights', nodeId, w.id, 'copy'), `${w.label} copied to ${nodeName}`)}>
                            Copy
                          </Button>
                        )}
                        <Button size="xs" variant="ghost" icon={<ArrowDownToLine className="size-3" />} disabled={!online || !!job} loading={busy === `dl:${w.id}`} onClick={() => void act(`dl:${w.id}`, () => invoke('voice:nodeWeights', nodeId, w.id, 'download'), `${w.label} downloaded on ${nodeName}`)}>
                          {local[w.id] ? 'Download there' : 'Download'}
                        </Button>
                      </div>
                    )}
                    {value !== undefined && <motion.div className="absolute inset-x-0 bottom-0 h-[2px] origin-left bg-grad" animate={{ scaleX: value }} transition={{ duration: 0.4, ease }} />}
                  </div>
                )
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {status?.error && !job && (
        <div className="flex items-start gap-2 rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2 text-[11.5px] text-fg-2">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-danger" />
          <span className="selectable min-w-0 flex-1 break-words">{status.error}</span>
        </div>
      )}
      {job && (job.kind === 'install' || job.kind === 'remove') && <ProgressBar value={jobValue(job)} />}

      <Dialog open={!!logs} onOpenChange={(o) => !o && setLogs(null)} title={`Voice engine on ${nodeName} · log`} width={820}>
        <pre className="selectable max-h-[60vh] overflow-auto p-5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2">{logs?.join('\n') || 'No output yet.'}</pre>
      </Dialog>
      <Dialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)} title={`Remove ${confirm ? VOICE_ENGINE_NAMES[confirm] : ''} from ${nodeName}?`} width={440}>
        <div className="space-y-4 p-5">
          <p className="text-[12.5px] leading-relaxed text-fg-2">Its packages and downloaded weights are deleted on {nodeName}. Voice requests that need it then run on this PC, if it has the engine.</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              icon={<Trash2 className="size-3.5" />}
              onClick={() => {
                const e = confirm!
                setConfirm(null)
                void act(`remove:${e}`, () => invoke('voice:nodeRemove', nodeId, e as VoiceEngineId), `${VOICE_ENGINE_NAMES[e]} removed from ${nodeName}`)
              }}
            >
              Remove
            </Button>
          </div>
        </div>
      </Dialog>
    </motion.div>
  )
}

