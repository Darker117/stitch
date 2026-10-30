import { useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { BookMarked, Bot, BrainCircuit, Cpu, FolderCog, Globe, History, ImageIcon, Info, Network, Palette, Server, SlidersHorizontal, Smartphone, Sparkles, Volume2, Workflow } from 'lucide-react'
import type { DetectResult } from '@shared/ipc'
import { invoke } from '@/lib/api'
import { LiquidGroup } from '@/components/ui/liquid'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { isPhone, useCompact } from '@/lib/platform'
import { Page } from '@/components/shell/page'
import { OfflineNote } from '@/components/offline'
import { useOffline } from '@/lib/offline'
import { LogoLockup } from '@/components/shell/logo'
import { ModelPicker } from '@/components/model-picker'
import { AudioDeviceFields } from '@/components/audio-devices'
import { NsfwModeField } from '@/components/nsfw'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Field, SectionTitle } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'
import { useCollection } from '@/stores/db'
import { useAppSettings, useSettings } from '@/stores/settings'
import { useUpdate } from '@/stores/update'
import { ModelStorageSettings } from '../models/StorageSettings'
import { AppearanceSettings } from './AppearanceSettings'
import { AutomationSettings } from './AutomationSettings'
import { ComputersSettings } from './ComputersSettings'
import { TextEngine } from './computers/TextEngine'
import { GpuSettings } from './GpuSettings'
import { PhoneSettings } from './PhoneSettings'
import { ProfileSettings } from './ProfileSettings'
import { UpdateSettings } from './UpdateSettings'
import { AgentsSettings } from './AgentsSettings'
import { ImagesSettings } from './ImagesSettings'
import { BackupsSettings } from './BackupsSettings'
import { SETTINGS_TAB_LIST, type SettingsTab } from './tabs'
import { MemorySettings } from './MemorySettings'
import { ModelServer } from './ModelServer'
import { ChubAccountPanel } from '../chub/Account'

type Tab = SettingsTab

const ICONS: Record<Tab, React.ReactNode> = {
  general: <SlidersHorizontal />,
  memory: <BookMarked />,
  appearance: <Palette />,
  sound: <Volume2 />,
  images: <ImageIcon />,
  backups: <History />,
  gpus: <Cpu />,
  computers: <Network />,
  engine: <BrainCircuit />,
  server: <Server />,
  agents: <Bot />,
  automations: <Workflow />,
  storage: <FolderCog />,
  chub: <Globe />,
  phone: <Smartphone />,
  updates: <Sparkles />,
  about: <Info />
}

/** The tabs (`./tabs.ts`, which agents read too) with their icons. */
const TABS = SETTINGS_TAB_LIST.map((t) => ({ ...t, icon: ICONS[t.value] }))

function PathRow({ label, help, value, placeholder, onPick, onClear }: { label: string; help?: string; value?: string; placeholder?: string; onPick: () => void; onClear?: () => void }): React.JSX.Element {
  return (
    <Field label={label} help={help}>
      <div className="flex gap-2">
        <Input readOnly value={value ?? ''} placeholder={placeholder} className="flex-1 font-mono text-[12px]" />
        <Button onClick={onPick}>Browse</Button>
        {onClear && value && (
          <Button variant="ghost" onClick={onClear}>
            Clear
          </Button>
        )}
      </div>
    </Field>
  )
}

/** "LM Studio · Hemmingway 1" for the chosen text model. */
function textModelName(llm: { connectorId: string; model: string } | undefined, connectors: ReturnType<typeof useCollection<'connectors'>>): string | undefined {
  if (!llm) return undefined
  const c = connectors.find((x) => x.id === llm.connectorId)
  if (!c || c.category !== 'llm') return llm.model
  return `${c.name} · ${c.models?.find((m) => m.id === llm.model)?.name ?? llm.model}`
}

function General(): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const connectors = useCollection('connectors')
  const voices = connectors.filter((c) => c.category === 'voice')
  // The phone without its PC keeps the plain picker (the Model server belongs to the PC).
  const offline = useOffline((s) => s.offline)
  const [, setParams] = useSearchParams()
  return (
    <div className="space-y-6">
      <ProfileSettings />
      <SectionTitle>General</SectionTitle>
      <Field label="Text model" help="What chats, stories, the Director and prompt enhancement use unless you pick another. Switch it in the Model server — it loads there, and you see what's loaded and can eject it.">
        {offline ? (
          <div>
            <ModelPicker value={settings.defaultLlm} onChange={(defaultLlm) => void update({ defaultLlm })} />
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="milled flex h-9 min-w-0 flex-1 items-center rounded-[10px] px-3 text-[13px]">
              <span className="truncate">{textModelName(settings.defaultLlm, connectors) ?? 'None yet'}</span>
            </span>
            <Button onClick={() => setParams({ tab: 'server', load: '1' })}>Switch model</Button>
          </div>
        )}
      </Field>
      <Field label="Default voice provider">
        <Select
          value={settings.defaultVoice?.connectorId ?? ''}
          onChange={(connectorId) => void update({ defaultVoice: { connectorId } })}
          options={voices.map((v) => ({ value: v.id, label: v.name }))}
          placeholder="Stitch Voice (local)"
        />
      </Field>
      <SectionTitle>NSFW pictures</SectionTitle>
      <Field label="Anything labelled NSFW" help="Everywhere in Stitch: stories tagged NSFW (or with adult tags) and everything made in them, characters from them or from NSFW Chub cards, Chub cards, Civitai pictures rated R and above, mature Workshop wallpapers — in lists, the queue, chats, viewers and avatars. Blurred ones show with a tap; inside a story (or a character's own page) its own pictures always show. The eye on the Stories page and the Models page's switch change this too.">
        <div>
          <NsfwModeField />
        </div>
      </Field>
    </div>
  )
}

function Sound(): React.JSX.Element {
  return (
    <div className="space-y-6">
      <SectionTitle>Sound</SectionTitle>
      <p className="-mt-3 max-w-[560px] text-[12.5px] leading-relaxed text-fg-3">
        The microphone and speaker Stitch uses — voice chat, recordings, voice previews, the music player and everything else that plays. Saved on this device, so your PC and phone each keep their own.
      </p>
      <div className="max-w-[480px]">
        <AudioDeviceFields />
      </div>
      {!isPhone && <VoiceStudioSettings />}
    </div>
  )
}

/** VoiceStudio (Generate → Voice): where its engine files go and when it lets go of the GPU. */
function VoiceStudioSettings(): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const [dir, setDir] = useState('')
  useEffect(() => {
    void invoke('voicestudio:status').then((s) => setDir(s.dir)).catch(() => {})
  }, [settings.voiceStudio?.dir])
  const stopAfter = settings.voiceStudio?.stopAfter ?? 20
  const save = (patch: NonNullable<typeof settings.voiceStudio>): void => void update({ voiceStudio: { ...settings.voiceStudio, ...patch } })
  return (
    <>
      <SectionTitle>VoiceStudio</SectionTitle>
      <div className="max-w-[560px] space-y-4">
        <Field label="Engine folder" help="Its app, Python runtime and voice models (≈ 12 GB), shared by every Stitch profile on this PC. A new folder is used by the next install — remove VoiceStudio (Generate → Voice → ⋯) and install it again to move it.">
          <div className="flex gap-2">
            <Input readOnly value={dir} className="font-mono text-[11.5px]" />
            <Button
              variant="secondary"
              onClick={async () => {
                const picked = await invoke('sys:pickFolder', { title: 'Folder for VoiceStudio', defaultPath: dir })
                if (picked) save({ dir: picked })
              }}
            >
              Change…
            </Button>
            {settings.voiceStudio?.dir && (
              <Button variant="ghost" onClick={() => save({ dir: '' })}>
                Default
              </Button>
            )}
          </div>
        </Field>
        <Field label="Stop when idle" help="Its backend stops — and gives its GPU memory back — when its page is closed and nothing has used it for this long. Never while one of its jobs (a dub, an audiobook) is running.">
          <Select
            value={String(stopAfter)}
            onChange={(v) => save({ stopAfter: Number(v) })}
            options={[
              { value: '10', label: 'After 10 minutes' },
              { value: '20', label: 'After 20 minutes' },
              { value: '60', label: 'After an hour' },
              { value: '0', label: 'Never' }
            ]}
          />
        </Field>
      </div>
    </>
  )
}

function Storage(): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const [detect, setDetect] = useState<DetectResult | null>(null)
  useEffect(() => {
    void invoke('sys:detect').then(setDetect)
  }, [])
  const pickFolder = async (title: string, defaultPath?: string): Promise<string | null> => invoke('sys:pickFolder', { title, defaultPath })
  return (
    <div className="space-y-6 max-md:[overflow-wrap:anywhere]">
      <SectionTitle>Models & storage</SectionTitle>
      {detect?.stabilityMatrix && (
        <div className="rounded-xl border border-success/20 bg-success/[0.06] p-3.5 text-[12.5px] text-fg-2">
          <b className="text-success">Stability Matrix detected.</b> ComfyUI at <span className="font-mono text-[11.5px]">{detect.stabilityMatrix.comfyDir ?? '—'}</span>, shared models in <span className="font-mono text-[11.5px]">{detect.stabilityMatrix.modelsDir}</span>.
        </div>
      )}
      <PathRow
        label="Models folder (optional)"
        help="Point Stitch at another folder of models (Stability Matrix-style or ComfyUI-style layout). Stitch adds it to the ComfyUI instances it runs, uses it to check which recipes are installed, and downloads new models into it."
        value={settings.modelsDir}
        placeholder={detect?.stabilityMatrix?.modelsDir ?? 'Using ComfyUI’s own folders'}
        onPick={async () => {
          const p = await pickFolder('Choose your models folder', settings.modelsDir ?? detect?.stabilityMatrix?.modelsDir)
          if (p) await update({ modelsDir: p })
        }}
        onClear={() => void update({ modelsDir: '' })}
      />
      <ModelStorageSettings />
      <PathRow
        label="ComfyUI folder"
        help="Only for a ComfyUI of your own (Stitch brings its own — Settings → GPUs → ComfyUI). Detected from Stability Matrix automatically."
        value={settings.comfyDir}
        placeholder={detect?.stabilityMatrix?.comfyDir ?? 'Not found'}
        onPick={async () => {
          const p = await pickFolder('Choose the ComfyUI folder (contains main.py)', settings.comfyDir ?? detect?.stabilityMatrix?.comfyDir)
          if (p) await update({ comfyDir: p })
        }}
        onClear={() => void update({ comfyDir: '' })}
      />
      <PathRow
        label="Library folder"
        help="Where your generations, voice lines and exports are saved."
        value={settings.libraryDir}
        onPick={async () => {
          const p = await pickFolder('Choose the library folder', settings.libraryDir)
          if (p) await update({ libraryDir: p })
        }}
      />
      <Field label="ffmpeg" help={detect?.ffmpeg ? `Found: ${detect.ffmpeg}` : 'Needed for video posters and Studio export. Install with: winget install Gyan.FFmpeg'}>
        <div className="flex gap-2">
          <Input readOnly value={settings.ffmpegPath ?? detect?.ffmpeg ?? ''} placeholder="Not found" className="flex-1 font-mono text-[12px]" />
          <Button
            onClick={async () => {
              const [p] = await invoke('sys:pickFiles', { title: 'Locate ffmpeg.exe', filters: [{ name: 'ffmpeg', extensions: ['exe'] }] })
              if (p) await update({ ffmpegPath: p })
            }}
          >
            Browse
          </Button>
        </div>
      </Field>
      <div>
        <Button variant="ghost" onClick={() => invoke('sys:openPath', settings.libraryDir)}>
          Open library folder
        </Button>
      </div>
    </div>
  )
}

function About({ onUpdates }: { onUpdates: () => void }): React.JSX.Element {
  const update = useUpdate((s) => s.state)
  const init = useUpdate((s) => s.init)
  useEffect(() => {
    void init()
  }, [init])
  return (
    <div className="flex flex-col items-center gap-4 py-10 text-center">
      <LogoLockup height={88} className="text-fg" />
      <div className="flex items-center gap-2 text-[12.5px] text-fg-3">
        Version {update?.current ?? '—'}
        <span className="text-fg-3/50">·</span>
        <button onClick={onUpdates} className="font-medium text-fg-2 transition hover:text-fg">
          Check for updates
        </button>
      </div>
      <p className="max-w-md text-[13px] text-fg-2">A local studio for consistent characters, scenes, video, music and voices — stitched into stories you can play.</p>
    </div>
  )
}

export function SettingsPage(): React.JSX.Element {
  const [params, setParams] = useSearchParams()
  const updateReady = useUpdate((s) => s.state?.status === 'downloaded' || s.state?.status === 'available')
  const offline = useOffline((s) => s.offline)
  const tabs = offline ? TABS.filter((t) => !t.pc) : TABS
  const tab = (tabs.find((t) => t.value === params.get('tab'))?.value ?? 'general') as Tab
  const compact = useCompact()
  const rail = useRef<HTMLDivElement>(null)
  // Phone: the tab row scrolls sideways — keep the active pill in view.
  useEffect(() => {
    if (!compact) return
    const el = rail.current?.querySelector<HTMLElement>(`[data-tab="${tab}"]`)
    el?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
  }, [tab, compact])
  return (
    <Page scroll={false} className="flex max-md:flex-col">
      <nav className="w-[220px] shrink-0 border-r border-line p-4 max-md:w-full max-md:border-r-0 max-md:border-b max-md:px-0 max-md:pt-5 max-md:pb-3">
        <div className="display px-2 pb-4 text-[20px] max-md:px-4 max-md:pb-3 max-md:text-[23px]">Settings</div>
        {/* The current section's highlight travels like a drop down the list (across the pill row on phones). */}
        <LiquidGroup
          boxRef={rail}
          active={tab}
          axis={compact ? 'x' : 'y'}
          round={compact ? 999 : 8}
          surface={compact ? 'bg-[color-mix(in_oklab,var(--accent)_14%,transparent)]' : 'bg-white/[0.07]'}
          rim={compact ? 'stroke-[color-mix(in_oklab,var(--accent)_45%,transparent)]' : 'stroke-line'}
          deps={[compact, tabs.length]}
          className="max-md:flex max-md:gap-1.5 max-md:overflow-x-auto max-md:px-4 max-md:[scrollbar-width:none]"
        >
          {tabs.map((t) => (
            <button
              key={t.value}
              data-tab={t.value}
              data-liquid={t.value}
              aria-current={tab === t.value ? 'page' : undefined}
              onClick={() => setParams({ tab: t.value }, { replace: compact })}
              className={cn(
                'relative flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium transition-colors',
                'max-md:h-10 max-md:w-auto max-md:shrink-0 max-md:gap-2 max-md:rounded-full max-md:border max-md:px-3.5 max-md:whitespace-nowrap',
                tab === t.value ? 'text-fg max-md:border-transparent' : 'text-fg-2 hover:text-fg max-md:border-line max-md:bg-white/[0.03]'
              )}
            >
              <span className="relative [&>svg]:size-4">{t.icon}</span>
              <span className="relative">{t.label}</span>
              {t.value === 'updates' && updateReady && <span className="relative ml-auto size-1.5 rounded-full bg-accent shadow-[0_0_8px_var(--accent)]" />}
            </button>
          ))}
        </LiquidGroup>
        {offline && <p className="mt-3 px-2.5 text-[11.5px] leading-snug text-fg-3 max-md:mt-2.5 max-md:px-4">GPUs, Computers, Text engine, Agents, Automations, Models & storage, Chub.ai and Updates belong to your PC — they’re back when it is.</p>}
      </nav>
      <div className={cn('min-w-0 flex-1 max-md:min-h-0', tab === 'server' ? 'overflow-hidden max-md:overflow-y-auto' : 'overflow-y-auto')}>
        <AnimatePresence mode="wait">
          <motion.div key={tab} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.28, ease }} className={cn(tab === 'server' ? 'h-full max-md:h-auto max-md:px-4 max-md:pt-5 max-md:pb-10' : 'mx-auto max-w-[860px] px-10 py-8 max-md:px-4 max-md:pt-5 max-md:pb-10')}>
            <OfflineNote className="mb-5 w-fit max-w-full">Offline — changes apply here and sync later</OfflineNote>
            {tab === 'general' && <General />}
            {tab === 'memory' && <MemorySettings />}
            {tab === 'appearance' && <AppearanceSettings />}
            {tab === 'sound' && <Sound />}
            {tab === 'images' && <ImagesSettings />}
            {tab === 'gpus' && <GpuSettings />}
            {tab === 'computers' && <ComputersSettings />}
            {tab === 'engine' && <TextEngine />}
            {tab === 'server' && <ModelServer />}
            {tab === 'agents' && <AgentsSettings />}
            {tab === 'automations' && <AutomationSettings />}
            {tab === 'storage' && <Storage />}
            {tab === 'backups' && <BackupsSettings />}
            {tab === 'chub' && <ChubAccountPanel />}
            {tab === 'phone' && <PhoneSettings />}
            {tab === 'updates' && <UpdateSettings />}
            {tab === 'about' && <About onUpdates={() => setParams({ tab: 'updates' })} />}
          </motion.div>
        </AnimatePresence>
      </div>
    </Page>
  )
}
