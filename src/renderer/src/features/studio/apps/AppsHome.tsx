// Studio → Apps: the open-source Higgsfield apps from Comfy's challenge, built into Stitch (`@shared/studio-apps`,
// main `services/studio-apps`). A card each — what it rebuilds, what it does, where it stands on this PC — opening it
// inside Stitch at /studio/apps/:id. They keep themselves current unless switched off here.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { AppWindow, Brush, Clapperboard, Film, LayoutGrid, RefreshCw, Scissors, Sparkles, Wand2 } from 'lucide-react'
import { STUDIO_APPS, type StudioAppDef, type StudioAppStatus } from '@shared/studio-apps'
import { cn } from '@/lib/utils'
import { rise, spring, stagger } from '@/lib/motion'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { Page, PageHeader } from '@/components/shell/page'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/controls'
import { Badge, EmptyState, ProgressBar, StatusDot } from '@/components/ui/misc'
import { MeshArt } from '@/components/art'
import { StudioSwitch } from '@/features/music/StudioSwitch'
import { useStudioApps } from '@/stores/studio-apps'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { isPhone } from '@/lib/platform'

export const AREA_ICON: Record<StudioAppDef['area'], React.ReactNode> = {
  video: <Film />,
  image: <Sparkles />,
  canvas: <LayoutGrid />,
  edit: <Scissors />,
  vfx: <Brush />,
  studio: <Clapperboard />
}

/** One line on where an app stands. */
export function stateLine(s: StudioAppStatus | undefined): { text: string; dot: 'online' | 'offline' | 'busy' | 'warn' } {
  if (!s) return { text: 'Reading…', dot: 'offline' }
  if (s.state === 'running') return { text: 'Running', dot: 'online' }
  if (s.state === 'setting-up' || s.state === 'starting') return { text: s.stepLabel ?? (s.state === 'starting' ? 'Starting…' : 'Setting up…'), dot: 'busy' }
  if (s.state === 'error') return { text: s.error ?? 'Something went wrong', dot: 'warn' }
  if (['downloading', 'building', 'testing', 'checking'].includes(s.update.state)) return { text: `Updating to ${s.update.latest ?? 'the newest version'}…`, dot: 'busy' }
  if (s.ready) return { text: 'Ready', dot: 'offline' }
  return { text: s.installed ? 'Needs its node packs' : 'Sets itself up the first time you open it', dot: 'offline' }
}

export function StudioAppsHome(): React.JSX.Element {
  const status = useStudioApps()
  const navigate = useNavigate()
  const settings = useSettings((s) => s.settings)
  const [checking, setChecking] = useState(false)
  const auto = settings?.studioApps?.autoUpdate !== false

  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      await invoke('studioApps:checkUpdates', null)
      toast.success('Studio apps', 'Every app and node pack is checked — newer versions are in.')
    } catch (err) {
      toast.error('Couldn’t check for updates', errorText(err))
    } finally {
      setChecking(false)
    }
  }

  return (
    <Page>
      <PageHeader
        icon={<AppWindow />}
        title={
          <>
            Studio
            <StudioSwitch value="apps" className="ml-1.5" />
          </>
        }
        subtitle="The open-source Higgsfield apps — character swap, re-shoot, cinema studio, paint-to-edit, 120 one-click effects — running on your own GPU, inside Stitch."
        actions={
          !isPhone && (
            <>
              <label className="flex items-center gap-2 text-[12px] text-fg-2">
                <Switch size="sm" checked={auto} onChange={(v) => void useSettings.getState().update({ studioApps: { autoUpdate: v } })} />
                Keep them up to date
              </label>
              <Button variant="secondary" loading={checking} icon={<RefreshCw className="size-3.5" />} onClick={() => void check()}>
                Check now
              </Button>
            </>
          )
        }
      />
      {isPhone ? (
        <div className="px-4 pb-8">
          <EmptyState icon={<AppWindow />} title="On the PC" body="The studio apps run on your PC’s GPU and open inside Stitch there." />
        </div>
      ) : (
        <>
          {status?.comfy === 'missing' && (
            <div className="mx-8 mb-4 flex items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--warning)_40%,transparent)] bg-[color-mix(in_oklab,var(--warning)_8%,transparent)] px-4 py-3 text-[12.5px] max-md:mx-4">
              <Wand2 className="size-4 shrink-0 text-warning" />
              <span className="min-w-0 flex-1">Every app renders on Stitch’s ComfyUI — set it up first.</span>
              <Button size="sm" onClick={() => navigate('/settings?tab=gpus')}>
                Set up ComfyUI
              </Button>
            </div>
          )}
          <motion.div variants={stagger(0.04, 0.04)} initial="initial" animate="animate" className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4 px-8 pb-6 max-md:grid-cols-1 max-md:gap-3 max-md:px-4">
            {STUDIO_APPS.map((def) => (
              <AppCard key={def.id} def={def} s={status?.apps.find((a) => a.id === def.id)} onOpen={() => navigate(`/studio/apps/${def.id}`)} />
            ))}
          </motion.div>
          <p className="px-8 pb-10 text-[11.5px] leading-relaxed text-fg-3 max-md:px-4">
            Every app here runs open-weights models only. Tools from the challenge that rely on closed, paid APIs (Scenario’s Alter and Kinetic Film, BeatDesign’s BeatAPI generation, Seedance workflows) aren’t included. Each app keeps its own licence; models keep theirs (shown on each app’s Models list).
          </p>
        </>
      )}
    </Page>
  )
}

/** The app's own picture from its GitHub README (made at build / update time), over Stitch's art; none = the art. */
function CardPicture({ def, thumb }: { def: StudioAppDef; thumb?: string }): React.JSX.Element {
  const [shown, setShown] = useState<string>()
  return (
    <div className="relative h-[92px] w-full shrink-0 overflow-hidden">
      <MeshArt seed={`studio-app-${def.id}`} icon={AREA_ICON[def.area]} className="absolute inset-0 size-full" />
      {thumb && (
        <img
          src={fileUrl(thumb)}
          alt=""
          draggable={false}
          loading="lazy"
          onLoad={() => setShown(thumb)}
          onError={() => setShown(undefined)}
          className={cn('absolute inset-0 size-full object-cover transition-[opacity,transform] duration-500 group-hover:scale-[1.03]', shown === thumb ? 'opacity-100' : 'opacity-0')}
        />
      )}
      {/* where the picture meets the card */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-black/35 to-transparent" />
    </div>
  )
}

function AppCard({ def, s, onOpen }: { def: StudioAppDef; s?: StudioAppStatus; onOpen: () => void }): React.JSX.Element {
  const line = stateLine(s)
  const updating = s && ['downloading', 'building', 'testing'].includes(s.update.state)
  return (
    <motion.button variants={rise} whileHover={{ y: -2 }} whileTap={{ scale: 0.985 }} transition={spring} onClick={onOpen} aria-label={`Open ${def.name}`} className="glass hairline group relative flex min-h-[236px] flex-col overflow-hidden rounded-2xl text-left">
      <CardPicture def={def} thumb={s?.thumb} />
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 p-4 pt-3">
        <div className="flex items-center gap-2">
          <span className="truncate text-[14px] font-semibold">{def.name}</span>
          <span className="truncate text-[11.5px] text-fg-3">by {def.by}</span>
          {s?.version && <Badge tone="outline" className="ml-auto shrink-0">{s.version}</Badge>}
        </div>
        <div className="label-caps text-fg-3">Rebuilds {def.rebuilds}</div>
        <p className="line-clamp-3 text-[12.5px] leading-relaxed text-fg-2">{def.blurb}</p>
        <div className="mt-auto flex items-center gap-2 pt-2 text-[11.5px] text-fg-3">
          <StatusDot state={line.dot} />
          <span className={cn('min-w-0 flex-1 truncate', line.dot === 'warn' && 'text-warning')}>{line.text}</span>
          {def.vramGb && <span className="shrink-0">{def.vramGb} GB+</span>}
        </div>
        {(s?.progress !== undefined || updating) && <ProgressBar value={s?.progress} className="mt-1" />}
      </div>
    </motion.button>
  )
}
