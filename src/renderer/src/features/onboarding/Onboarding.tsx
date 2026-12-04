// First start: the setup intro. Your PC (GPUs, RAM, the drive Stitch keeps its engines and models on), what you want
// to make (`@shared/setup` packs: pictures + style presets, video, music, 3D, the voice studio, a text model sized to
// the PC), then everything installs — Stitch's own ComfyUI, llama.cpp, the models — while you start using Stitch.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, ArrowRight, AudioLines, Box, Brain, Check, Clapperboard, Cpu, Eye, HardDrive, ImageIcon, MessageSquareText, Mic2, Sparkles } from 'lucide-react'
import type { DetectResult } from '@shared/ipc'
import type { CatalogEntry, DownloadState, LlmConnector } from '@shared/types'
import { COMFY_ENGINE_GB } from '@shared/comfy-engine'
import { SHARE_HINT, shortGpuName } from '@shared/gpus'
import { BUILTIN_STYLES } from '@shared/image-styles'
import { FIT_LABEL, recommendedTextModel, SETUP_PACKS, SETUP_TEXT_MODELS, textModelFit, type SetupHardware, type SetupPackId } from '@shared/setup'
import { VOICESTUDIO_NEED_BYTES } from '@shared/voicestudio'
import { SUNSET } from '@shared/theme'
import { errorText, invoke } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { ease, rise, spring, stagger } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useVoiceEngine } from '@/lib/voice'
import { LogoLockup } from '@/components/shell/logo'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/controls'
import { Orb } from '@/components/ui/orb'
import { Badge, ProgressBar, Spinner, StatusDot } from '@/components/ui/misc'
import { EnginePlacePicker } from '@/features/settings/ComfyEngine'
import { useCivitai } from '@/features/models/store'
import { useVoiceStudio, watchVoiceStudio } from '@/features/voicestudio/store'
import { useCluster } from '@/stores/cluster'
import { useComfyEngine } from '@/stores/comfy-engine'
import { useCollection } from '@/stores/db'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

const STEPS = ['welcome', 'pc', 'packs', 'text', 'setup'] as const
type Step = (typeof STEPS)[number]
const GB = 1e9

const PACK_ICON: Record<SetupPackId, React.ReactNode> = {
  images: <ImageIcon />,
  video: <Clapperboard />,
  music: <AudioLines />,
  '3d': <Box />,
  voice: <Mic2 />,
  text: <MessageSquareText />
}

/** Rough sizes of what isn't a catalog entry. */
const VOICE_ENGINE_BYTES = 4.5 * GB
const LLAMA_BYTES = 0.6 * GB

function Row({ ok, busy, title, body }: { ok: boolean; busy?: boolean; title: string; body: string }): React.JSX.Element {
  return (
    <motion.div variants={rise} className="flex items-start gap-3 rounded-xl border border-line bg-white/[0.03] p-3.5">
      <div className="mt-0.5">{busy ? <Spinner className="size-4 text-fg-3" /> : <StatusDot state={ok ? 'online' : 'offline'} />}</div>
      <div className="min-w-0">
        <div className="text-[13px] font-semibold">{title}</div>
        <div className="mt-0.5 text-[12px] text-fg-3 [overflow-wrap:anywhere]">{body}</div>
      </div>
    </motion.div>
  )
}

/** A tickable card (packs, text models). */
function Pick({ on, onClick, icon, title, meta, children, disabled }: { on: boolean; onClick: () => void; icon?: React.ReactNode; title: React.ReactNode; meta?: React.ReactNode; children?: React.ReactNode; disabled?: boolean }): React.JSX.Element {
  return (
    <motion.div
      variants={rise}
      role="checkbox"
      aria-checked={on}
      aria-disabled={disabled}
      tabIndex={0}
      onClick={() => !disabled && onClick()}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && !disabled) {
          e.preventDefault()
          onClick()
        }
      }}
      className={cn(
        'relative cursor-default overflow-hidden rounded-xl border p-3.5 text-left transition-[border-color,background] duration-300 outline-none focus-visible:border-[color-mix(in_oklab,var(--accent)_60%,transparent)]',
        on ? 'border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_7%,transparent)]' : 'border-line hover:bg-white/[0.04]',
        disabled && 'opacity-50'
      )}
    >
      <div className="flex items-start gap-3">
        {icon && <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-white/[0.04] [&>svg]:size-4', on ? 'text-accent' : 'text-fg-3')}>{icon}</span>}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] font-semibold">{title}</div>
          {meta && <div className="mt-0.5 text-[11.5px] text-fg-3">{meta}</div>}
        </div>
        <span className={cn('grid size-5 shrink-0 place-items-center rounded-full border transition-all duration-300', on ? 'border-transparent bg-grad text-white' : 'border-line-strong')}>{on && <Check className="size-3" strokeWidth={3} />}</span>
      </div>
      {children}
    </motion.div>
  )
}

const slide = { initial: { opacity: 0, x: 20 }, animate: { opacity: 1, x: 0 }, exit: { opacity: 0, x: -20 }, transition: { duration: 0.35, ease } }

export function Onboarding(): React.JSX.Element | null {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const connectors = useCollection('connectors')
  const engine = useComfyEngine()
  const compact = useCompact()
  const [step, setStep] = useState<Step>('welcome')
  const [detect, setDetect] = useState<DetectResult | null>(null)
  const [ram, setRam] = useState(0)
  const [catalog, setCatalog] = useState<CatalogEntry[]>([])
  const [place, setPlace] = useState<string>()
  const [allGpus, setAllGpus] = useState(true)
  const [useMine, setUseMine] = useState(false)
  const [packs, setPacks] = useState<Set<SetupPackId> | null>(null)
  const [styles, setStyles] = useState<Set<string>>(new Set())
  const [studio, setStudio] = useState(true)
  const [storyVoices, setStoryVoices] = useState(true)
  const [text, setText] = useState<string>()
  const [started, setStarted] = useState(false)
  const [localGgufs, setLocalGgufs] = useState(0)
  const body = useRef<HTMLDivElement>(null)
  // Each step starts at its top (the text models' list scrolls).
  useEffect(() => {
    if (body.current) body.current.scrollTop = 0
  }, [step])

  useEffect(() => {
    void invoke('sys:detect').then(setDetect)
    void invoke('llama:hardware')
      .then((h) => setRam(h.ram.total))
      .catch(() => {})
    void invoke('models:catalog')
      .then(setCatalog)
      .catch(() => {})
    void invoke('llama:models')
      .then((m) => setLocalGgufs(m.length))
      .catch(() => {})
  }, [])

  const hw: SetupHardware = useMemo(() => {
    const g = detect?.gpus ?? []
    const mem = g.map((x) => x.memoryMB / 1024)
    return { vramMaxGb: Math.max(0, ...mem), vramTotalGb: mem.reduce((a, b) => a + b, 0), ramGb: ram / 1024 ** 3, gpus: g.length }
  }, [detect, ram])

  // Defaults once the hardware is known: packs that fit, the text model for this PC.
  useEffect(() => {
    if (!detect || packs) return
    setPacks(new Set(SETUP_PACKS.filter((p) => p.defaultOn && hw.vramMaxGb >= (p.minVramGb ?? 0)).map((p) => p.id)))
    if (!text) setText(recommendedTextModel(hw).id)
  }, [detect, ram])

  if (settings.onboardingDone) return null

  const llms = connectors.filter((c): c is LlmConnector => c.category === 'llm' && !!c.models?.length && c.id !== 'llamacpp')
  const haveText = llms.length > 0 || localGgufs > 0
  const sm = detect?.stabilityMatrix?.comfyDir
  const on = (id: SetupPackId): boolean => !!packs?.has(id)
  const toggle = (id: SetupPackId): void =>
    setPacks((s) => {
      const n = new Set(s ?? [])
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  // Files several entries share (H3's encoder and VAEs) count once.
  const filesBytes = (entryIds: string[]): number => {
    const seen = new Map<string, number>()
    for (const id of entryIds) for (const f of catalog.find((e) => e.id === id)?.files ?? []) seen.set(`${f.folder}/${f.name}`, f.size)
    return [...seen.values()].reduce((a, b) => a + b, 0)
  }
  const extraBytes = (id: SetupPackId): number => {
    if (id === 'voice') return (studio ? VOICESTUDIO_NEED_BYTES : 0) + (storyVoices ? VOICE_ENGINE_BYTES : 0)
    const m = id === 'text' ? SETUP_TEXT_MODELS.find((x) => x.id === text) : undefined
    return m ? m.size + (m.mmproj?.size ?? 0) : 0
  }
  const packBytes = (id: SetupPackId): number => filesBytes(SETUP_PACKS.find((x) => x.id === id)!.entries(hw)) + extraBytes(id)
  const comfyBytes = useMine || engine?.installed ? 0 : (hw.gpus ? (engine?.backend === 'rocm' ? COMFY_ENGINE_GB.rocm : COMFY_ENGINE_GB.cuda) : COMFY_ENGINE_GB.cpu) * GB
  const chosen = SETUP_PACKS.filter((p) => packs?.has(p.id))
  const total = comfyBytes + LLAMA_BYTES + filesBytes(chosen.flatMap((p) => p.entries(hw))) + chosen.reduce((n, p) => n + extraBytes(p.id), 0)
  const next = (): void => setStep(STEPS[Math.min(STEPS.length - 1, STEPS.indexOf(step) + 1)])
  const back = (): void => setStep(STEPS[Math.max(0, STEPS.indexOf(step) - 1)])
  // The drive picked: Stitch's folder there (~/.stitch on the system drive keeps models where they were).
  const root = place && !/[\\/]\.stitch[\\/]comfyui$/i.test(place) ? place.replace(/[\\/]ComfyUI$/i, '') : undefined

  const start = async (): Promise<void> => {
    setStarted(true)
    try {
      const gpus = detect?.gpus ?? []
      const enabled = allGpus ? gpus.map((g) => g.index) : gpus.slice(0, 1).map((g) => g.index)
      // Heaviest work (video) on the biggest card, everything else on the other.
      const byVram = [...gpus].filter((g) => enabled.includes(g.index)).sort((a, b) => b.memoryMB - a.memoryMB || b.index - a.index)
      const video = byVram[0]?.index
      const other = byVram[1]?.index ?? video
      if (root) await invoke('setup:folders', { ...(!detect?.stabilityMatrix?.modelsDir && !settings.modelsDir ? { modelsDir: `${root}\\Models` } : {}), ...(on('voice') && studio ? { voiceStudioDir: `${root}\\VoiceStudio` } : {}) })
      await update({
        gpu: { managed: true, enabled, assign: { video: video ?? 'auto', image: other ?? 'auto', audio: other ?? 'auto', voice: other ?? 'auto', '3d': video ?? 'auto' } },
        comfyAutoLaunch: true,
        comfyEngine: { autoStart: true, ...(useMine ? { use: 'external' as const } : { install: true, use: 'bundled' as const }) },
        ...(on('text') && text && text !== 'none' && text !== 'existing' ? { defaultLlm: { connectorId: 'llamacpp', model: SETUP_TEXT_MODELS.find((m) => m.id === text)!.file } } : {})
      })
      // Stitch's ComfyUI (its Python and PyTorch) or the user's own, run the way Settings → GPUs says.
      if (useMine || engine?.installed) void invoke('gpu:apply')
      else void invoke('comfyEngine:install', place ? { dir: place } : null).catch((err) => toast.error('ComfyUI setup stopped', errorText(err)))
      void invoke('llama:install').catch(() => {})
      useCivitai.getState().initDownloads()
      watchVoiceStudio()
      for (const p of SETUP_PACKS) {
        if (!on(p.id)) continue
        for (const entryId of p.entries(hw)) void invoke('models:install', { entryId }).catch((err) => toast.error(`Couldn’t download ${p.title.toLowerCase()}`, errorText(err)))
      }
      if (on('images')) for (const id of styles) void invoke('styles:install', id).catch((err) => toast.error('Couldn’t download a style', errorText(err)))
      if (on('voice') && studio) void invoke('voicestudio:install').catch((err) => toast.error('Voice studio setup stopped', errorText(err)))
      if (on('voice') && storyVoices) {
        // Kokoro first (small, and the voice voice chat answers with in real time), then Qwen3-TTS (clones, designs).
        void invoke('voice:installEngine', 'kokoro').catch((err) => toast.error('Kokoro setup stopped', errorText(err)))
        void invoke('voice:installEngine', 'qwen3').catch((err) => toast.error('Voice engine setup stopped', errorText(err)))
      }
      const m = SETUP_TEXT_MODELS.find((x) => x.id === text)
      if (on('text') && m) {
        void invoke('llama:download', m.repo, m.file).catch((err) => toast.error('Couldn’t download the text model', errorText(err)))
        if (m.mmproj) void invoke('llama:download', m.repo, m.mmproj.file).catch(() => {})
      }
    } catch (err) {
      toast.error('Setup didn’t start', errorText(err))
      setStarted(false)
    }
  }

  const finish = async (): Promise<void> => {
    await update({ onboardingDone: true, ...(started ? {} : { theme: { accent: SUNSET.accent, accent2: SUNSET.accent2 } }) })
  }

  const nav = (label = 'Continue', disabled = false): React.JSX.Element => (
    <div className="mt-6 flex items-center justify-between gap-2 max-md:mt-auto max-md:pt-6">
      <Button variant="ghost" icon={<ArrowLeft className="size-4" />} onClick={back}>
        Back
      </Button>
      <Button variant="primary" disabled={disabled} iconRight={<ArrowRight className="size-4" />} onClick={next} className="max-md:h-12 max-md:rounded-xl max-md:text-[14px]">
        {label}
      </Button>
    </div>
  )

  return (
    <motion.div
      className="fixed inset-0 z-[80] grid place-items-center bg-black/60 backdrop-blur-xl max-md:place-items-stretch max-md:px-2 max-md:pt-[calc(var(--sat,0px)+8px)] max-md:pb-[calc(var(--sab,0px)+8px)]"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.5, ease }}
    >
      <div className="drag absolute inset-x-0 top-0 h-10 max-md:hidden" />
      <motion.div
        initial={{ opacity: 0, y: 20, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ ...spring, delay: 0.1 }}
        className="glass-strong relative flex max-h-[calc(100vh-72px)] w-[680px] flex-col overflow-hidden rounded-[26px] shadow-[var(--shadow-pop)] max-md:max-h-none max-md:min-h-0 max-md:w-full max-md:rounded-[24px]"
      >
        <div className="pointer-events-none absolute -top-32 left-1/2 size-80 -translate-x-1/2 rounded-full bg-grad opacity-20 blur-3xl" />
        <div className="relative flex shrink-0 items-center gap-3 px-7 pt-6 max-md:px-5 max-md:pt-5">
          <div className="flex flex-1 gap-1.5">
            {STEPS.map((s, i) => (
              <div key={s} className="h-1 flex-1 overflow-hidden rounded-full bg-white/10">
                <motion.div className="h-full bg-grad" initial={false} animate={{ width: STEPS.indexOf(step) >= i ? '100%' : '0%' }} transition={{ duration: 0.5, ease }} />
              </div>
            ))}
          </div>
          {/* Any step: straight into Stitch, nothing installed (Settings → GPUs and Models have all of it later). */}
          {!started && (
            <button className="-my-1 shrink-0 rounded-md px-1.5 py-1 text-[11.5px] text-fg-3 transition-colors hover:text-fg" onClick={() => void finish()}>
              Skip setup
            </button>
          )}
        </div>
        <div ref={body} className="relative min-h-[440px] overflow-y-auto px-7 pt-6 pb-7 max-md:flex max-md:min-h-0 max-md:flex-1 max-md:flex-col max-md:px-5 max-md:pt-5 max-md:pb-5">
          <AnimatePresence mode="wait">
            {step === 'welcome' && (
              <motion.div key="w" {...slide} className="flex flex-col items-center pt-4 text-center max-md:flex-1 max-md:pt-0">
                <div className="flex w-full flex-col items-center max-md:flex-1 max-md:justify-center">
                  <Orb size={compact ? 108 : 120} />
                  <div className="label-caps mt-3">Welcome to</div>
                  <LogoLockup height={compact ? 40 : 46} className="mt-3 text-fg" />
                  <p className="mt-3 max-w-md text-[13.5px] leading-relaxed text-fg-2 max-md:px-1">
                    Lock characters, direct scenes with native sound, voice every line and play stories that illustrate themselves — all on your own GPUs. Let’s get your PC ready.
                  </p>
                </div>
                <Button variant="primary" size="lg" className="mt-8 max-md:h-12 max-md:w-full" iconRight={<ArrowRight className="size-4" />} onClick={next}>
                  Get started
                </Button>
              </motion.div>
            )}

            {step === 'pc' && (
              <motion.div key="pc" {...slide} className="max-md:flex max-md:flex-1 max-md:flex-col">
                <h2 className="display flex items-center gap-2 text-[22px] max-md:text-[20px]">
                  <Cpu className="size-5 text-accent" /> Your PC
                </h2>
                <p className="mt-1.5 text-[12.5px] text-fg-3">Stitch brings its own ComfyUI and text engine — nothing else to install.</p>
                <motion.div variants={stagger(0.05)} initial="initial" animate="animate" className="mt-5 space-y-2">
                  <Row
                    ok={!!detect?.gpus.length}
                    busy={!detect}
                    title={detect?.gpus.length ? `${detect.gpus.length} ${detect.gpus.every((g) => g.vendor === 'amd') ? 'AMD' : 'NVIDIA'} GPU${detect.gpus.length === 1 ? '' : 's'}` : 'No GPU for local models found'}
                    body={detect?.gpus.map((g) => `${shortGpuName(g.name)} (${Math.round(g.memoryMB / 1024)} GB)`).join(' · ') || (detect ? 'Pictures and clips will run on the CPU — slowly. Online models work as usual.' : '—')}
                  />
                  {detect?.gpus.some((g) => g.integrated && (g.ownMB ?? g.memoryMB) < 12 * 1024) && <Row ok={false} busy={false} title="Its graphics have little memory set aside" body={SHARE_HINT} />}
                  <Row ok={hw.ramGb >= 16} busy={!ram} title={`${Math.round(hw.ramGb)} GB of memory`} body={hw.ramGb >= 32 ? 'Plenty for bigger text models.' : hw.ramGb >= 16 ? 'Enough for everything here.' : 'Tight — pick smaller models.'} />
                </motion.div>
                <div className="label-caps mt-6 mb-2 flex items-center gap-1.5">
                  <HardDrive className="size-3" /> Where Stitch keeps its engines and models
                </div>
                <EnginePlacePicker value={place} onChange={setPlace} needGb={Math.ceil(total / GB)} />
                {root && <p className="mt-1.5 text-[11.5px] text-fg-3">ComfyUI in {root}\ComfyUI, models in {detect?.stabilityMatrix?.modelsDir ?? settings.modelsDir ?? `${root}\\Models`}.</p>}
                {(detect?.gpus.length ?? 0) > 1 && (
                  <label className="mt-4 flex items-center justify-between gap-4 rounded-xl border border-line p-3.5">
                    <div>
                      <div className="text-[13px] font-semibold">Use all my GPUs</div>
                      <div className="text-[12px] text-fg-3">One ComfyUI per GPU — video on the biggest card, pictures and voice on the other.</div>
                    </div>
                    <Switch checked={allGpus} onChange={setAllGpus} />
                  </label>
                )}
                {sm && (
                  <label className="mt-2 flex items-center justify-between gap-4 rounded-xl border border-line p-3.5">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold">Use my Stability Matrix ComfyUI instead</div>
                      <div className="truncate text-[12px] text-fg-3" title={sm}>
                        {sm}
                      </div>
                    </div>
                    <Switch checked={useMine} onChange={setUseMine} />
                  </label>
                )}
                {nav()}
              </motion.div>
            )}

            {step === 'packs' && (
              <motion.div key="packs" {...slide} className="max-md:flex max-md:flex-1 max-md:flex-col">
                <h2 className="display flex items-center gap-2 text-[22px] max-md:text-[20px]">
                  <Sparkles className="size-5 text-accent" /> What do you want to make?
                </h2>
                <p className="mt-1.5 text-[12.5px] text-fg-3">Pick what to download now — everything else can be added later from Models.</p>
                <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="mt-5 grid grid-cols-2 gap-2 max-md:grid-cols-1">
                  {SETUP_PACKS.filter((p) => p.id !== 'text').map((p) => {
                    const short = (p.minVramGb ?? 0) > hw.vramMaxGb
                    return (
                      <Pick key={p.id} on={on(p.id)} onClick={() => toggle(p.id)} icon={PACK_ICON[p.id]} title={p.title} meta={`${formatBytes(packBytes(p.id))}${short ? ` · wants ${p.minVramGb} GB of VRAM` : ''}`}>
                        <p className="mt-2 text-[12px] leading-snug text-fg-2">{p.blurb}</p>
                        {p.id === 'images' && on('images') && (
                          <div className="mt-2.5 flex flex-wrap gap-1.5" onClick={(e) => e.stopPropagation()}>
                            <span className="label-caps w-full">Style presets</span>
                            {BUILTIN_STYLES.map((s) => (
                              <button
                                key={s.id}
                                onClick={() =>
                                  setStyles((cur) => {
                                    const n = new Set(cur)
                                    if (n.has(s.id)) n.delete(s.id)
                                    else n.add(s.id)
                                    return n
                                  })
                                }
                                className={cn('rounded-full border px-2.5 py-1 text-[11.5px] transition-colors', styles.has(s.id) ? 'border-transparent bg-grad text-white' : 'border-line text-fg-2 hover:bg-white/[0.05]')}
                              >
                                {s.name}
                              </button>
                            ))}
                          </div>
                        )}
                        {p.id === 'voice' && on('voice') && (
                          <div className="mt-2.5 space-y-1.5" onClick={(e) => e.stopPropagation()}>
                            <label className="flex items-center justify-between gap-3 text-[12px] text-fg-2">
                              Voice studio (clone, design, dub)
                              <Switch size="sm" checked={studio} onChange={setStudio} />
                            </label>
                            <label className="flex items-center justify-between gap-3 text-[12px] text-fg-2">
                              Voices for stories and clips
                              <Switch size="sm" checked={storyVoices} onChange={setStoryVoices} />
                            </label>
                          </div>
                        )}
                      </Pick>
                    )
                  })}
                </motion.div>
                {nav()}
              </motion.div>
            )}

            {step === 'text' && (
              <motion.div key="text" {...slide} className="max-md:flex max-md:flex-1 max-md:flex-col">
                <h2 className="display flex items-center gap-2 text-[22px] max-md:text-[20px]">
                  <MessageSquareText className="size-5 text-accent" /> Your text model
                </h2>
                <p className="mt-1.5 text-[12.5px] text-fg-3">It writes your stories, chats and runs the agents — on this PC, through Stitch’s own llama.cpp. Online models (OpenAI, Claude, Gemini…) can be added any time under Connectors.</p>
                <motion.div variants={stagger(0.03)} initial="initial" animate="animate" className="mt-5 space-y-2">
                  {[...SETUP_TEXT_MODELS]
                    .sort((a, b) => (b.id === recommendedTextModel(hw).id ? 1 : 0) - (a.id === recommendedTextModel(hw).id ? 1 : 0))
                    .map((m) => {
                      const fit = textModelFit(m, hw)
                      const rec = m.id === recommendedTextModel(hw).id
                      return (
                        <Pick
                          key={m.id}
                          on={on('text') && text === m.id}
                          onClick={() => {
                            setText(m.id)
                            setPacks((s) => new Set([...(s ?? []), 'text']))
                          }}
                          title={
                            <>
                              {m.name}
                              {rec && <Badge tone="accent">Recommended</Badge>}
                              <Badge tone={fit === 'gpu' ? 'success' : fit === 'split' ? 'outline' : 'warning'}>{FIT_LABEL[fit]}</Badge>
                            </>
                          }
                          meta={
                            <span className="flex flex-wrap items-center gap-x-2.5">
                              <span>{m.params}</span>
                              <span>{formatBytes(m.size + (m.mmproj?.size ?? 0))}</span>
                              {m.mmproj && (
                                <span className="flex items-center gap-1">
                                  <Eye className="size-3" /> sees pictures
                                </span>
                              )}
                              {m.thinks && (
                                <span className="flex items-center gap-1">
                                  <Brain className="size-3" /> thinks
                                </span>
                              )}
                              {m.licence && <span className="text-warning">{m.licence}</span>}
                            </span>
                          }
                        >
                          <p className="mt-1.5 text-[12px] leading-snug text-fg-2">{m.blurb}</p>
                        </Pick>
                      )
                    })}
                  {haveText && (
                    <Pick
                      on={on('text') && text === 'existing'}
                      onClick={() => {
                        setText('existing')
                        setPacks((s) => new Set([...(s ?? []), 'text']))
                      }}
                      title="Use a model I already have"
                      meta={llms.length ? `${llms.map((c) => c.name).join(', ')} — found on this PC` : `${localGgufs} model file${localGgufs === 1 ? '' : 's'} on this PC`}
                    />
                  )}
                  <Pick
                    on={!on('text')}
                    onClick={() =>
                      setPacks((s) => {
                        const n = new Set(s ?? [])
                        n.delete('text')
                        return n
                      })
                    }
                    title="None for now"
                    meta="I’ll use an online model or add one later"
                  />
                </motion.div>
                {nav()}
              </motion.div>
            )}

            {step === 'setup' && (
              <motion.div key="setup" {...slide} className="max-md:flex max-md:flex-1 max-md:flex-col">
                <h2 className="display flex items-center gap-2 text-[22px] max-md:text-[20px]">
                  <Sparkles className="size-5 text-accent" /> {started ? 'Setting up' : 'Ready to set up'}
                </h2>
                <p className="mt-1.5 text-[12.5px] text-fg-3">
                  {started ? 'This carries on in the background — start creating whenever you like.' : `About ${Math.max(1, Math.round(total / GB))} GB to download, once. Not now? Skip — Settings → GPUs sets up ComfyUI and Models has every download, whenever you want.`}
                </p>
                <SetupProgress catalog={catalog} started={started} useMine={useMine} hw={hw} packs={packs ?? new Set()} styles={styles} studio={studio} storyVoices={storyVoices} text={text} />
                <div className="mt-6 flex items-center justify-between gap-2 max-md:mt-auto max-md:pt-6">
                  {!started ? (
                    <Button variant="ghost" icon={<ArrowLeft className="size-4" />} onClick={back}>
                      Back
                    </Button>
                  ) : (
                    <span />
                  )}
                  {!started ? (
                    <div className="flex items-center gap-2">
                      {/* Nothing installs: Settings → GPUs sets up ComfyUI, Models has every download, whenever they want. */}
                      <Button variant="ghost" onClick={() => void finish()} className="max-md:h-12 max-md:rounded-xl">
                        Skip for now
                      </Button>
                      <Button variant="primary" iconRight={<ArrowRight className="size-4" />} onClick={() => void start()} className="max-md:h-12 max-md:rounded-xl max-md:text-[14px]">
                        Set up
                      </Button>
                    </div>
                  ) : (
                    <Button variant="primary" icon={<Clapperboard className="size-4" />} onClick={() => void finish()} className="max-md:h-12 max-md:rounded-xl max-md:text-[14px]">
                      Start creating
                    </Button>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </motion.div>
    </motion.div>
  )
}

interface ProgressItem {
  key: string
  title: string
  state: 'waiting' | 'working' | 'done' | 'error'
  detail: string
  progress?: number
}

/** Every install the setup started, live: ComfyUI, llama.cpp, the packs' downloads, the voice studio, the text model. */
function SetupProgress({
  catalog,
  started,
  useMine,
  hw,
  packs,
  styles,
  studio,
  storyVoices,
  text
}: {
  catalog: CatalogEntry[]
  started: boolean
  useMine: boolean
  hw: SetupHardware
  packs: Set<SetupPackId>
  styles: Set<string>
  studio: boolean
  storyVoices: boolean
  text?: string
}): React.JSX.Element {
  const engine = useComfyEngine()
  const llama = useCluster((s) => s.llama)
  const downloads = useCivitai((s) => s.downloads)
  const vs = useVoiceStudio((s) => s.status)
  const voice = useVoiceEngine()
  useEffect(() => {
    void useCluster.getState().refresh().catch(() => {})
    useCivitai.getState().initDownloads()
    watchVoiceStudio()
  }, [])

  const group = (prefix: string, pred?: (d: DownloadState) => boolean): ProgressItem['state'] | { received: number; total: number; error?: string; state: ProgressItem['state'] } => {
    const list = Object.values(downloads).filter((d) => (pred ? pred(d) : d.group === prefix))
    if (!list.length) return 'waiting'
    const received = list.reduce((n, d) => n + (d.status === 'done' ? d.total : d.received), 0)
    const total = list.reduce((n, d) => n + d.total, 0)
    const err = list.find((d) => d.status === 'error')
    const active = list.some((d) => d.status === 'downloading' || d.status === 'queued')
    return { received, total, error: err?.error, state: err && !active ? 'error' : active ? 'working' : 'done' }
  }
  const dlItem = (key: string, title: string, g: ReturnType<typeof group>, bytes?: number): ProgressItem =>
    typeof g === 'string'
      ? { key, title, state: started ? 'working' : 'waiting', detail: started ? 'Starting…' : bytes ? formatBytes(bytes) : 'Download' }
      : { key, title, state: g.state, detail: g.state === 'error' ? (g.error ?? 'Failed') : g.state === 'done' ? `${formatBytes(g.total)} · ready` : `${formatBytes(g.received)} of ${formatBytes(g.total)}`, progress: g.total ? g.received / g.total : undefined }

  const items: ProgressItem[] = []
  if (!useMine)
    items.push(
      engine?.installed
        ? { key: 'comfy', title: 'ComfyUI', state: 'done', detail: `${engine.installed.version} · ready` }
        : engine?.busy === 'installing'
          ? { key: 'comfy', title: 'ComfyUI', state: 'working', detail: engine.activity?.label ?? 'Setting up…', progress: engine.activity ? (engine.activity.step - 1 + (engine.activity.progress ?? 0.4)) / engine.activity.steps : undefined }
          : { key: 'comfy', title: 'ComfyUI', state: engine?.error && started ? 'error' : 'waiting', detail: engine?.error && started ? engine.error : 'Python, PyTorch and ComfyUI for your GPU' }
    )
  items.push(
    llama?.installed
      ? { key: 'llama', title: 'Text engine · llama.cpp', state: 'done', detail: `${llama.installed.tag} · ready` }
      : llama?.state === 'installing'
        ? { key: 'llama', title: 'Text engine · llama.cpp', state: 'working', detail: llama.step?.label ?? 'Installing…', progress: llama.step?.progress }
        : { key: 'llama', title: 'Text engine · llama.cpp', state: started ? 'working' : 'waiting', detail: 'Runs your text model' }
  )
  for (const p of SETUP_PACKS) {
    if (!packs.has(p.id) || p.id === 'voice' || p.id === 'text') continue
    for (const e of p.entries(hw)) {
      const entry = catalog.find((x) => x.id === e)
      items.push(dlItem(`entry:${e}`, `${p.title} · ${entry?.name ?? e}`, group(`entry:${e}`), entry?.files.reduce((n, f) => n + f.size, 0)))
    }
  }
  if (packs.has('images')) for (const s of styles) items.push(dlItem(`style:${s}`, `Style · ${BUILTIN_STYLES.find((x) => x.id === s)?.name ?? s}`, group(`style:${s}`)))
  if (packs.has('voice') && studio)
    items.push(
      vs?.installed
        ? { key: 'vs', title: 'Voice studio', state: 'done', detail: `${vs.version ?? ''} · ready` }
        : vs?.install
          ? { key: 'vs', title: 'Voice studio', state: 'working', detail: vs.install.label ?? 'Installing…', progress: vs.install.total ? (vs.install.done ?? 0) / vs.install.total : undefined }
          : { key: 'vs', title: 'Voice studio', state: vs?.error && started ? 'error' : started ? 'working' : 'waiting', detail: vs?.error && started ? vs.error : 'VoiceStudio, built into Stitch' }
    )
  if (packs.has('voice') && storyVoices) {
    const qwen = voice?.engines?.find((e) => e.id === 'qwen3')
    const kokoro = voice?.engines?.find((e) => e.id === 'kokoro')
    items.push(
      qwen?.installed && kokoro?.installed
        ? { key: 'voice', title: 'Voices for stories and voice chat', state: 'done', detail: 'Kokoro and Qwen3-TTS · ready' }
        : voice?.busy === 'installing' && (voice.installing === 'qwen3' || voice.installing === 'kokoro')
          ? { key: 'voice', title: 'Voices for stories', state: 'working', detail: voice.activity?.label ?? 'Installing…', progress: voice.activity?.steps ? ((voice.activity.step ?? 1) - 1 + (voice.activity.progress ?? 0.4)) / voice.activity.steps : undefined }
          : { key: 'voice', title: 'Voices for stories', state: started ? 'working' : 'waiting', detail: 'Kokoro for voice chat, Qwen3-TTS to clone and design character voices' }
    )
  }
  const m = SETUP_TEXT_MODELS.find((x) => x.id === text)
  if (packs.has('text') && m) items.push(dlItem('text', `Text model · ${m.name}`, group('', (d) => d.folder === 'llm' && (d.name === m.file || d.name === m.mmproj?.file)), m.size + (m.mmproj?.size ?? 0)))

  return (
    <motion.div variants={stagger(0.03)} initial="initial" animate="animate" className="mt-5 space-y-2">
      {items.map((it) => (
        <motion.div key={it.key} variants={rise} className="rounded-xl border border-line bg-white/[0.03] p-3">
          <div className="flex items-center gap-2.5">
            {it.state === 'working' ? <Spinner className="size-3.5" /> : it.state === 'done' ? <Check className="size-3.5 text-accent" strokeWidth={3} /> : <StatusDot state={it.state === 'error' ? 'warn' : 'offline'} />}
            <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{it.title}</span>
            <span className={cn('shrink-0 truncate text-[11.5px] text-fg-3 max-md:max-w-[45%]', it.state === 'error' && 'text-danger')}>{it.detail}</span>
          </div>
          {it.state === 'working' && <ProgressBar className="mt-2" value={it.progress} />}
        </motion.div>
      ))}
    </motion.div>
  )
}
