// Settings → Text engine → Strata: the big local model (`@shared/strata`, main `services/strata`). Status and the load
// step by step, the installed models, the install (Strata's own setup, run by Stitch: what fits this PC, the download,
// or model files the user already has), and how it shares the GPUs with everything else.
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Check, Cpu, Download, ExternalLink, FolderOpen, Gauge, HardDrive, Layers, Play, RefreshCw, ScrollText, Share2, Square, Zap } from 'lucide-react'
import { STRATA_HOME, strataOf, type StrataCatalog, type StrataInstallRequest, type StrataPlace, type StrataPlan, type StrataStatus } from '@shared/strata'
import { errorText, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { isPhone } from '@/lib/platform'
import { Button, IconButton } from '@/components/ui/button'
import { Checkbox, Segmented, SwitchRow } from '@/components/ui/controls'
import { Badge, Field, ProgressBar, SectionTitle, Spinner, StatusDot } from '@/components/ui/misc'
import { Dialog, Select } from '@/components/ui/overlay'
import { useAppSettings, useSettings } from '@/stores/settings'
import { useStrata } from '@/stores/strata'
import { StrataLoadSteps } from '@/components/shell/strata-loading'
import { toast } from '@/stores/toast'

const IDLE = [0, 5, 10, 15, 30, 60]
const FAMILY_LABEL: Record<string, string> = { qwen: 'Qwen3.8', swift: 'Swift 1.5', coder: 'Coder', unsloth: 'Unsloth', nvfp4: 'NVFP4' }
const RESERVE = [0, 1, 2, 3, 4, 6]
const gb = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(bytes >= 10 * 2 ** 30 ? 0 : 1)} GB`
const ctxLabel = (n: number): string => (n >= 1024 ? `${Math.round(n / 1024)}K` : String(n))

const stateLabel = (s: StrataStatus | null): string => {
  if (!s) return 'Checking…'
  if (s.load) return s.load.reason === 'request' ? 'Loading the model for a request' : 'Loading the model'
  switch (s.state) {
    case 'running':
      return s.loaded === false ? 'Running · model unloaded (it loads with the next request)' : s.busy ? `Answering${s.phase ? ` · ${s.phase}` : ''}` : 'Ready'
    case 'starting':
      return 'Starting'
    case 'stopping':
      return 'Stopping'
    case 'error':
      return 'Stopped with an error'
    case 'stopped':
      return 'Not running'
    default:
      return 'Not set up'
  }
}

function InstallProgress({ s }: { s: StrataStatus }): React.JSX.Element | null {
  const i = s.install
  const [logOpen, setLogOpen] = useState(false)
  if (!i) return null
  const running = i.running
  return (
    <div className={cn('glass hairline space-y-3 rounded-2xl p-4 max-md:p-3.5', i.result === 'failed' && 'border-danger/30')}>
      <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
        {running ? <Spinner className="size-3.5" /> : i.result === 'installed' ? <Check className="size-3.5 text-success" /> : <span className="size-2 rounded-full bg-danger" />}
        <span className="font-medium">{running ? `Installing ${i.title}` : i.result === 'installed' ? `${i.title} is installed` : i.result === 'stopped' ? 'The install was stopped — Install again carries on where it stopped' : `Installing ${i.title} failed`}</span>
        <div className="ml-auto flex gap-1.5">
          <Button size="sm" variant="ghost" icon={<ScrollText className="size-3.5" />} onClick={() => setLogOpen((o) => !o)}>
            {logOpen ? 'Hide output' : 'Output'}
          </Button>
          {running && (
            <Button size="sm" icon={<Square className="size-3" />} onClick={() => void invoke('strata:cancelInstall').catch((err) => toast.error('Strata', errorText(err)))}>
              Stop
            </Button>
          )}
        </div>
      </div>
      {running && i.step && <div className="text-[12px] text-fg-2">Step {i.step}</div>}
      {running && i.download && (
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ProgressBar value={i.download.percent / 100} className="flex-1" />
            <span className="text-[11.5px] text-fg-3 tabular-nums">
              {i.download.doneGb.toFixed(1)} / {i.download.totalGb.toFixed(1)} GB · {i.download.percent}%
            </span>
          </div>
          <div className="truncate font-mono text-[11px] text-fg-3">{i.download.file}</div>
        </div>
      )}
      {i.error && !running && <div className="rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2.5 text-[12px] text-danger">{i.error}</div>}
      <AnimatePresence initial={false}>
        {logOpen && (
          <motion.pre initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22, ease }} className="selectable max-h-56 overflow-auto rounded-xl bg-black/25 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2">
            {i.lines.join('\n') || '…'}
          </motion.pre>
        )}
      </AnimatePresence>
    </div>
  )
}

/** Install a model: what fits this PC (Strata's own tables), where it goes, the download or the user's own files. */
export function StrataInstallDialog({ open, onOpenChange, status }: { open: boolean; onOpenChange: (o: boolean) => void; status: StrataStatus | null }): React.JSX.Element {
  const [cat, setCat] = useState<StrataCatalog | null>(null)
  const [catErr, setCatErr] = useState<string>()
  const [places, setPlaces] = useState<StrataPlace[]>([])
  const [family, setFamily] = useState('')
  const [model, setModel] = useState('')
  const [context, setContext] = useState<number | undefined>()
  const [images, setImages] = useState<'no' | 'gpu' | 'cpu'>('no')
  const [gpus, setGpus] = useState<number[]>([])
  const [source, setSource] = useState<'download' | 'files'>('download')
  const [ggufDir, setGgufDir] = useState<string>()
  const [place, setPlace] = useState<string>()
  const [plan, setPlan] = useState<StrataPlan | null>(null)
  const [planErr, setPlanErr] = useState<string>()
  const [busy, setBusy] = useState(false)
  const needsPlace = !status?.dir

  useEffect(() => {
    if (!open) return
    setCatErr(undefined)
    void invoke('strata:catalog')
      .then((c) => {
        setCat(c)
        const r = c.recommendation
        setFamily((f) => f || r.family || c.families[0]?.family || '')
        setModel((m) => m || r.model || '')
        setContext((x) => x ?? r.context)
        const usable = c.pc.gpus.filter((g) => g.usable).sort((a, b) => b.vramGb - a.vramGb)
        setGpus((g) => (g.length ? g : usable[0] ? [usable[0].index] : []))
      })
      .catch((err) => setCatErr(errorText(err)))
    if (needsPlace)
      void invoke('strata:places').then((p) => {
        setPlaces(p)
        setPlace((x) => x ?? p.find((q) => q.freeGb >= 90)?.dir ?? p[0]?.dir)
      })
  }, [open, needsPlace])

  const fam = cat?.families.find((f) => f.family === family)
  const size = fam?.sizes.find((s) => s.model === model)
  useEffect(() => {
    if (fam && !fam.sizes.some((s) => s.model === model)) setModel(fam.sizes[0]?.model ?? '')
  }, [family])
  useEffect(() => {
    if (size && !size.images) setImages('no')
  }, [model])

  const req: StrataInstallRequest & { place?: string } = useMemo(
    () => ({ family, model, ...(context ? { context } : {}), images, ...(gpus.length ? { gpus } : {}), ...(source === 'files' && ggufDir ? { ggufDir } : {}), ...(needsPlace && place ? { place } : {}) }),
    [family, model, context, images, gpus, source, ggufDir, place, needsPlace]
  )
  useEffect(() => {
    if (!open || !family || !model) return
    setPlanErr(undefined)
    const t = setTimeout(() => {
      void invoke('strata:plan', req)
        .then(setPlan)
        .catch((err) => {
          setPlan(null)
          setPlanErr(errorText(err))
        })
    }, 250)
    return () => clearTimeout(t)
  }, [open, req])

  const pickFiles = async (): Promise<void> => {
    const dir = await invoke('sys:pickFolder', { title: 'The folder with your Strata model files (every .gguf part)' })
    if (!dir) return
    setGgufDir(dir)
    const guess = await invoke('strata:guessFiles', dir).catch(() => null)
    if (!guess) toast.info('Strata', 'Stitch couldn’t tell the model from the file names — pick the model and size above.')
    else {
      setFamily(guess.family)
      setModel(guess.model)
    }
  }

  const go = async (): Promise<void> => {
    setBusy(true)
    try {
      await invoke('strata:install', req)
      toast.success('Strata', plan?.downloadGb ? `Installing ${plan.title} — about ${Math.round(plan.downloadGb)} GB to download. You can keep using Stitch.` : `Setting up ${plan?.title ?? 'Strata'}…`)
      onOpenChange(false)
    } catch (err) {
      toast.error('Strata', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const fitTone = (fit?: string): string => (!fit ? 'text-fg-3' : /^fits|experimental: fits/.test(fit) ? 'text-success' : /does not fit/.test(fit) ? 'text-danger' : 'text-warning')

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Install a Strata model"
      description="Strata’s own setup runs in the background: the engine for your graphics card, its Python packages, then the model. Finished steps are kept — an install that stops carries on next time."
      width={640}
      footer={
        <div className="flex w-full items-center gap-2 max-md:flex-col-reverse max-md:items-stretch">
          <span className="min-w-0 flex-1 text-[11.5px] text-fg-3">{plan ? (plan.downloadGb ? `About ${Math.round(plan.downloadGb)} GB from Hugging Face · ${plan.diskNeededGb} GB of disk` : `Your files are used where they are · ~${plan.diskNeededGb} GB more for its preparation`) : ''}</span>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!plan || !!plan.diskShort || (source === 'files' && !ggufDir)} icon={<Download className="size-3.5" />} onClick={() => void go()}>
            {plan?.alreadyInstalled ? 'Install again' : source === 'files' ? 'Set it up' : 'Download and install'}
          </Button>
        </div>
      }
    >
      <div className="space-y-5 p-5 max-md:px-4">
        {!cat && !catErr && (
          <div className="flex items-center gap-2 py-6 text-[12.5px] text-fg-2">
            <Spinner className="size-4" /> Checking this PC’s graphics cards, RAM and disks…
          </div>
        )}
        {catErr && <div className="rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2.5 text-[12px] text-danger">{catErr}</div>}
        {cat && (
          <>
            <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-fg-2">
              <Badge tone="outline">
                <Cpu className="size-3" /> {cat.pc.ramGb ? `${Math.round(cat.pc.ramGb)} GB RAM` : 'RAM unknown'}
              </Badge>
              {cat.pc.gpus.map((g) => (
                <Badge key={g.index} tone={g.usable ? 'outline' : 'warning'}>
                  GPU {g.index} · {g.name.replace(/NVIDIA GeForce /i, '')} · {Math.round(g.vramGb)} GB
                </Badge>
              ))}
            </div>
            <div className={cn('rounded-xl border px-3 py-2.5 text-[12px] leading-snug', cat.recommendation.model ? 'border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_7%,transparent)]' : 'border-warning/30 bg-warning/[0.07] text-warning')}>
              {cat.recommendation.model ? (
                <>
                  <b>Recommended here: {cat.recommendation.title}</b> — {cat.recommendation.why}
                  {cat.recommendation.notes?.map((n) => (
                    <div key={n} className="mt-1 text-fg-3">
                      {n}
                    </div>
                  ))}
                </>
              ) : (
                <>Strata doesn’t fit this PC: {cat.recommendation.why}</>
              )}
            </div>

            <Field label="Model">
              <Segmented value={family} onChange={setFamily} items={cat.families.map((f) => ({ value: f.family, label: FAMILY_LABEL[f.family] ?? f.title.replace(/^Qwen3\.8-Flash-Next\s*/, '').replace(/[()]/g, '') }))} size="sm" />
              {fam?.about && <p className="mt-2 text-[12px] text-fg-3">{fam.about.charAt(0).toUpperCase() + fam.about.slice(1)}.</p>}
            </Field>

            <div className="space-y-1.5">
              {fam?.sizes.map((s) => (
                <button
                  key={s.model}
                  onClick={() => setModel(s.model)}
                  data-on={s.model === model ? 'true' : undefined}
                  className={cn('clay-btn flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left', s.model === model && 'outline-1 -outline-offset-1 outline-[color-mix(in_oklab,var(--accent)_42%,transparent)] outline-solid')}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-[12.5px] font-semibold">
                      {s.model}
                      {s.installed && <Badge tone="success">Installed</Badge>}
                      {s.experimental && <Badge tone="warning">Experimental</Badge>}
                      {cat.recommendation.model === s.model && cat.recommendation.family === family && <Badge tone="accent">Recommended</Badge>}
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-fg-3">{s.about}</div>
                  </div>
                  <div className="shrink-0 text-right text-[11.5px] tabular-nums">
                    <div className="text-fg-2">{Math.round(s.downloadGb)} GB · needs {s.ramGb} GB RAM</div>
                    {s.fit && <div className={fitTone(s.fit)}>{s.fit}</div>}
                  </div>
                </button>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
              <Field label="Context" help="How much text it keeps in mind. More needs more VRAM (fewer experts fit on the GPU).">
                <Select value={String(context ?? '')} onChange={(v) => setContext(Number(v))} options={cat.contexts.map((c) => ({ value: String(c), label: `${ctxLabel(c)} tokens${c === cat.recommendation.context ? ' · recommended' : ''}` }))} />
              </Field>
              <Field label="Pictures" help="Let it read pictures (about 0.9 GB more download).">
                <Segmented
                  value={images}
                  onChange={setImages}
                  items={[
                    { value: 'no', label: 'No' },
                    ...(size?.images !== false ? [{ value: 'gpu' as const, label: 'On the GPU' }, { value: 'cpu' as const, label: 'On the CPU' }] : [])
                  ]}
                  size="sm"
                />
              </Field>
            </div>

            {cat.pc.gpus.filter((g) => g.usable).length > 1 && (
              <Field label="Graphics cards" help="Several cards share the model — more of its experts stay on a GPU, so it answers faster.">
                <div className="flex flex-wrap gap-3">
                  {cat.pc.gpus
                    .filter((g) => g.usable)
                    .map((g) => (
                      <label key={g.index} className="flex items-center gap-2 text-[12.5px]">
                        <Checkbox checked={gpus.includes(g.index)} onChange={(on) => setGpus((list) => (on ? [...list, g.index].sort() : list.filter((x) => x !== g.index)))} />
                        GPU {g.index} · {g.name.replace(/NVIDIA GeForce /i, '')} ({Math.round(g.vramGb)} GB)
                      </label>
                    ))}
                </div>
              </Field>
            )}

            <Field label="Model files">
              <Segmented
                value={source}
                onChange={setSource}
                items={[
                  { value: 'download', label: 'Download them' },
                  { value: 'files', label: 'I have them' }
                ]}
                size="sm"
              />
              <AnimatePresence initial={false}>
                {source === 'files' && (
                  <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto', transitionEnd: { overflow: 'visible' } }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22, ease }} className="overflow-hidden">
                    <div className="mt-2.5 flex items-center gap-2">
                      <span className={cn('min-w-0 flex-1 truncate font-mono text-[11.5px]', ggufDir ? 'text-fg-2' : 'text-fg-3')}>{ggufDir ?? 'The folder with every .gguf part of the model'}</span>
                      <Button size="sm" icon={<FolderOpen className="size-3.5" />} onClick={() => void pickFiles()}>
                        Choose…
                      </Button>
                    </div>
                    <p className="mt-1.5 text-[11.5px] text-fg-3">They stay where they are. Pick the matching model and size above (Stitch reads it from the file names when it can).</p>
                  </motion.div>
                )}
              </AnimatePresence>
            </Field>

            {needsPlace && (
              <Field label="Where Strata goes" help="Its engine and Python (a few GB) in …\Strata, the model next to it in …\Strata-data. An SSD loads it much faster.">
                <Select value={place ?? ''} onChange={setPlace} options={places.map((p) => ({ value: p.dir, label: `${p.dir}`, hint: `${p.freeGb} GB free${p.exists ? ' · a Strata is there' : ''}` }))} />
              </Field>
            )}

            {planErr && <div className="rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2.5 text-[12px] text-danger">{planErr}</div>}
            {plan && (
              <div className="space-y-1 rounded-xl bg-black/20 px-3 py-2.5 text-[12px] text-fg-2">
                <div className="flex items-center gap-2">
                  <HardDrive className="size-3.5 text-fg-3" /> Model files in <span className="font-mono text-[11.5px]">{plan.dataFolder}</span>
                  {plan.diskFreeGb !== undefined && <span className="text-fg-3">· {Math.round(plan.diskFreeGb)} GB free</span>}
                </div>
                {plan.ram && <div className={cn(/^fits/.test(plan.ram) ? 'text-fg-3' : 'text-warning')}>RAM: {plan.ram}</div>}
                {plan.diskShort && <div className="text-danger">{plan.diskShort}</div>}
                {plan.note && <div className="text-fg-3">{plan.note}</div>}
                {plan.license && <div className="text-fg-3">License: {plan.license}</div>}
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}

/** Settings → Text engine → Strata. */
export function StrataPanel(): React.JSX.Element {
  const s = useStrata(true)
  const navigate = useNavigate()
  const settings = useAppSettings()
  const update = useSettings((x) => x.update)
  const cfg = strataOf(settings)
  const [busy, setBusy] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  const [logs, setLogs] = useState<{ which: string; lines: string[] } | null>(null)
  const running = s?.state === 'running'
  const loading = !!s?.load || s?.state === 'starting'

  const act = async (key: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(key)
    try {
      const r = (await fn()) as { note?: string } | undefined
      if (r && typeof r === 'object' && r.note) toast.info('Strata', r.note)
    } catch (err) {
      toast.error('Strata', errorText(err))
    } finally {
      setBusy(null)
    }
  }
  const useFolder = async (): Promise<void> => {
    const dir = await invoke('sys:pickFolder', { title: 'Your Strata folder (it has START-HERE.bat and setup.py)' })
    if (dir) await act('folder', () => invoke('strata:useFolder', dir))
  }
  const showLog = async (which: 'server' | 'engine' | 'setup'): Promise<void> => setLogs({ which, lines: await invoke('strata:logs', which) })

  const models = s?.models ?? []
  const defaultId = s?.defaultModel
  const canUpdate = !!s?.own && !!s.bundled && !!s.version && s.bundled !== s.version

  return (
    <div className="space-y-7">
      <div className="relative overflow-hidden rounded-2xl border border-line bg-white/[0.02] p-5 max-md:p-4">
        <div className="pointer-events-none absolute -top-24 -right-16 size-72 rounded-full bg-[radial-gradient(circle,var(--accent-2),transparent_65%)] opacity-20 blur-2xl" />
        <div className="relative flex items-start gap-4 max-md:gap-3.5">
          <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-grad text-white shadow-[0_10px_30px_-10px_var(--accent)]">
            <Layers className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold">Strata · Qwen3.8-Flash-Next</div>
            <p className="mt-1 text-[12.5px] leading-relaxed text-fg-2">
              A 125-billion-parameter model on your own PC: its 24,576 experts are shared between the graphics card, the RAM and the processor. It chats, writes, uses tools and thinks at the level you pick — in chats, stories, agents and everywhere else in Stitch. For high-end PCs: an NVIDIA RTX 20-series or newer with 12 GB of VRAM or more, 32 GB of RAM or more, and about 80 GB of disk.
            </p>
            <p className="mt-1.5 text-[11.5px] text-fg-3">
              Strata is free and open source (MIT) by Niko1221 and the Strata contributors —{' '}
              <button className="text-accent hover:underline" onClick={() => void invoke('sys:openExternal', STRATA_HOME)}>
                github.com/Niko1221/Strata
              </button>
              .
            </p>
          </div>
        </div>
      </div>

      {/* Status */}
      <div className="glass hairline space-y-4 rounded-2xl p-4 max-md:p-3.5">
        <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
          <StatusDot state={loading ? 'busy' : running ? (s?.loaded === false ? 'offline' : 'online') : s?.state === 'error' ? 'warn' : 'offline'} />
          <span className="font-medium">{stateLabel(s)}</span>
          {running && (s?.modelId ? models.find((m) => m.id === s.modelId)?.title : s?.modelName) && <span className="min-w-0 truncate text-fg-2">{s?.modelId ? models.find((m) => m.id === s.modelId)?.title : s?.modelName}</span>}
          {running && s?.context && <Badge tone="outline">{ctxLabel(s.context)} context</Badge>}
          {running && s?.images && <Badge tone="outline">Reads pictures</Badge>}
          {running && s?.external && <Badge tone="warning">Started outside Stitch</Badge>}
          <AnimatePresence>
            {running && s?.busy && s.tokensPerSecond !== undefined && (
              <motion.span initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={spring}>
                <Badge tone="accent">
                  <Zap className="size-3" /> {s.tokensPerSecond.toFixed(1)} tok/s
                </Badge>
              </motion.span>
            )}
          </AnimatePresence>
          <div className="ml-auto flex flex-wrap items-center gap-1.5 max-md:ml-0 max-md:w-full">
            {s?.dir && (
              <Button size="sm" variant="ghost" icon={<ScrollText className="size-3.5" />} onClick={() => void showLog(s.external ? 'engine' : 'server')}>
                Log
              </Button>
            )}
            {running && !isPhone && (
              <Button size="sm" variant="ghost" icon={<ExternalLink className="size-3.5" />} onClick={() => navigate('/strata')}>
                Strata’s app
              </Button>
            )}
            {running && s?.loaded !== false && !loading && (
              <Button size="sm" loading={busy === 'unload'} icon={<Square className="size-3" />} onClick={() => void act('unload', () => invoke('strata:unload'))}>
                Unload
              </Button>
            )}
            {running && s?.loaded === false && !loading && (
              <Button size="sm" variant="secondary" loading={busy === 'load'} icon={<Play className="size-3" />} onClick={() => void act('load', () => invoke('strata:load'))}>
                Load
              </Button>
            )}
            {running || loading ? (
              <Button size="sm" loading={busy === 'stop'} icon={<Square className="size-3" />} onClick={() => void act('stop', () => invoke('strata:stop'))}>
                {s?.external ? 'Unload' : 'Stop'}
              </Button>
            ) : (
              s?.dir && (
                <Button size="sm" variant="primary" loading={busy === 'start'} disabled={!models.some((m) => m.ready)} icon={<Play className="size-3" />} onClick={() => void act('start', () => invoke('strata:start'))}>
                  Start
                </Button>
              )
            )}
          </div>
        </div>

        <AnimatePresence initial={false}>
          {s?.load ? (
            <motion.div key="load" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="milled rounded-xl p-3.5">
              <StrataLoadSteps load={s.load} />
            </motion.div>
          ) : s?.state === 'starting' && s.step ? (
            <motion.div key="step" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex items-center gap-2 text-[12px] text-fg-2">
              <Spinner className="size-3.5" /> {s.step}
            </motion.div>
          ) : null}
        </AnimatePresence>
        {s?.state === 'error' && s.error && <div className="rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2.5 text-[12px] text-danger">{s.error}</div>}
        {running && s?.gpus?.length ? (
          <div className="flex flex-wrap gap-3">
            {s.gpus.map((g) => (
              <div key={g.index} className="min-w-[160px] flex-1">
                <div className="flex justify-between text-[11px] text-fg-3 tabular-nums">
                  <span>GPU {g.index}</span>
                  <span>
                    {gb(g.used)} / {gb(g.total)}
                  </span>
                </div>
                <ProgressBar value={g.total ? g.used / g.total : 0} className="mt-1" />
              </div>
            ))}
          </div>
        ) : null}

        {!s?.dir && s && (
          <div className="space-y-3">
            <p className="text-[12.5px] leading-relaxed text-fg-2">Strata isn’t set up on this PC yet. Install it here — Stitch carries Strata’s code and runs its setup for you — or point Stitch at a Strata you already have.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" icon={<Download className="size-3.5" />} disabled={!s.bundled} onClick={() => setInstalling(true)}>
                Install Strata
              </Button>
              {!isPhone && (
                <Button icon={<FolderOpen className="size-3.5" />} loading={busy === 'folder'} onClick={() => void useFolder()}>
                  Use my Strata folder
                </Button>
              )}
            </div>
            {!s.bundled && <p className="text-[11.5px] text-warning">This build of Stitch doesn’t carry Strata (npm run strata) — point it at a Strata folder instead.</p>}
          </div>
        )}
      </div>

      {s && <InstallProgress s={s} />}

      {/* Models */}
      {s?.dir && (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <SectionTitle icon={<Gauge />}>Installed models</SectionTitle>
            <div className="ml-auto flex gap-1.5">
              <IconButton label="Look again" variant="ghost" onClick={() => void act('refresh', () => invoke('strata:status', true))}>
                <RefreshCw className="size-3.5" />
              </IconButton>
              <Button size="sm" icon={<Download className="size-3.5" />} disabled={!!s.install?.running} onClick={() => setInstalling(true)}>
                Add a model
              </Button>
            </div>
          </div>
          {models.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line px-4 py-5 text-center text-[12.5px] text-fg-3">No model installed yet — Add a model downloads one (or uses model files you have).</div>
          ) : (
            <div className="space-y-1.5">
              {models.map((m) => {
                const isRunning = running && s.modelId === m.id
                return (
                  <motion.div key={m.id} layout transition={spring} className={cn('flex items-center gap-3 rounded-xl border px-3 py-2.5 max-md:flex-wrap', isRunning ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_7%,transparent)]' : 'border-line bg-white/[0.02]')}>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-[12.5px] font-medium">{m.title}</span>
                        {m.id === defaultId && <Badge tone="outline">Default</Badge>}
                        {isRunning && <Badge tone="success">Running</Badge>}
                        {!m.ready && <Badge tone="warning">Files missing</Badge>}
                      </div>
                      <div className="truncate text-[11px] text-fg-3 tabular-nums">
                        {[m.context ? `${ctxLabel(m.context)} context` : '', m.images ? 'reads pictures' : '', m.gpus?.length ? `GPU${m.gpus.length > 1 ? 's' : ''} ${m.gpus.join(' + ')}` : '', m.name].filter(Boolean).join(' · ')}
                      </div>
                      {m.missing && <div className="truncate text-[11px] text-warning">Missing: {m.missing.join(', ')}</div>}
                    </div>
                    {m.id !== defaultId && (
                      <Button size="sm" variant="ghost" onClick={() => void update({ strata: { model: m.id } })}>
                        Make default
                      </Button>
                    )}
                    {!isRunning && m.ready && !s.external && (
                      <Button size="sm" variant="ghost" loading={busy === `start:${m.id}`} disabled={loading} icon={<Play className="size-3" />} onClick={() => void act(`start:${m.id}`, () => invoke('strata:start', m.id))}>
                        {running ? 'Switch to it' : 'Start'}
                      </Button>
                    )}
                  </motion.div>
                )
              })}
            </div>
          )}
          <p className="text-[11.5px] text-fg-3">Every model here is a choice under “Strata” in the model pickers. A chat that picks one starts Strata if it isn’t running.</p>
        </div>
      )}

      {/* Sharing */}
      {s?.dir && (
        <div className="space-y-3">
          <SectionTitle icon={<Share2 />}>Sharing the GPUs</SectionTitle>
          <div className="glass hairline space-y-5 rounded-2xl p-4 max-md:p-3.5">
            <SwitchRow label="Start when a chat uses it" help="A chat, story or agent that picks a Strata model starts it (loading takes a minute or more). Off: only a Strata you started answers." checked={cfg.startOnUse} onChange={(startOnUse) => void update({ strata: { startOnUse } })} />
            <SwitchRow
              label="Give way to pictures and other models"
              help="Strata fills its graphics cards. While it’s idle, renders, the llama.cpp engine and LM Studio get them: Stitch unloads it, and its next request loads it again around them. It never unloads in the middle of a reply."
              checked={cfg.giveWay}
              onChange={(giveWay) => void update({ strata: { giveWay } })}
            />
            <div className="flex items-start justify-between gap-4 max-md:flex-col max-md:gap-2">
              <div className="min-w-0">
                <div className="label-caps">Leave room on the GPUs</div>
                <div className="mt-1 text-[12px] leading-snug font-medium text-fg-2">VRAM Strata keeps free on each card when Stitch starts it — for the voice engine and small models next to it. Less room for its experts means a little slower answers.</div>
              </div>
              <Select value={String(cfg.reserveGb ?? 0)} onChange={(v) => void update({ strata: { reserveGb: Number(v) } })} options={RESERVE.map((g) => ({ value: String(g), label: g ? `${g} GB` : 'Strata’s default' }))} className="w-44 shrink-0 max-md:w-full" />
            </div>
            <div className="flex items-start justify-between gap-4 max-md:flex-col max-md:gap-2">
              <div className="min-w-0">
                <div className="label-caps">Unload when idle</div>
                <div className="mt-1 text-[12px] leading-snug font-medium text-fg-2">Frees its VRAM and RAM after a while without requests; the next request loads it again.</div>
              </div>
              <Select value={String(cfg.idleUnload)} onChange={(v) => void update({ strata: { idleUnload: Number(v) } })} options={IDLE.map((m) => ({ value: String(m), label: m ? `After ${m} min` : 'Never' }))} className="w-44 shrink-0 max-md:w-full" />
            </div>
            <SwitchRow label="Keep running after Stitch quits" help="A Strata Stitch started stays up when you close Stitch (the next start uses it again). Off: it stops with Stitch." checked={cfg.keepRunning} onChange={(keepRunning) => void update({ strata: { keepRunning } })} />
          </div>
        </div>
      )}

      {/* Folder */}
      {s?.dir && (
        <div className="space-y-3">
          <SectionTitle icon={<FolderOpen />}>Strata folder</SectionTitle>
          <div className="glass hairline space-y-3 rounded-2xl p-4 max-md:p-3.5">
            <div className="flex items-center gap-2 max-md:flex-wrap">
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg-2">{s.dir}</span>
              {s.own && <Badge tone="accent">Stitch’s copy</Badge>}
            </div>
            <div className="text-[11.5px] text-fg-3">{[s.version ? `Strata ${s.version}` : '', s.engine ? `engine ${s.engine}` : 'engine not installed yet', s.bundled ? `this Stitch carries ${s.bundled}` : ''].filter(Boolean).join(' · ')}</div>
            <div className="flex flex-wrap gap-2">
              {!isPhone && (
                <Button size="sm" icon={<FolderOpen className="size-3.5" />} onClick={() => void invoke('strata:openFolder')}>
                  Open folder
                </Button>
              )}
              {!isPhone && (
                <Button size="sm" variant="ghost" loading={busy === 'folder'} onClick={() => void useFolder()}>
                  Use another folder
                </Button>
              )}
              {canUpdate && (
                <Button size="sm" variant="secondary" loading={busy === 'update'} disabled={!!s.install?.running} icon={<RefreshCw className="size-3.5" />} onClick={() => void act('update', () => invoke('strata:update'))}>
                  Update to {s.bundled}
                </Button>
              )}
              <Button size="sm" variant="ghost" icon={<ScrollText className="size-3.5" />} onClick={() => void showLog('setup')}>
                Install output
              </Button>
              <Button size="sm" variant="ghost" loading={busy === 'forget'} onClick={() => void act('forget', () => invoke('strata:forget'))}>
                Stop using it
              </Button>
            </div>
          </div>
        </div>
      )}

      <StrataInstallDialog open={installing} onOpenChange={setInstalling} status={s} />
      <Dialog open={!!logs} onOpenChange={(o) => !o && setLogs(null)} title={`Strata · ${logs?.which === 'setup' ? 'install output' : logs?.which === 'engine' ? 'engine log' : 'server log'}`} width={860}>
        <pre className="selectable max-h-[60vh] overflow-auto p-5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2">{logs?.lines.join('\n') || 'Nothing yet.'}</pre>
      </Dialog>
    </div>
  )
}
