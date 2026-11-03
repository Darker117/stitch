// /studio/apps/:id — one studio app inside Stitch: its own page on loopback in a sandboxed frame once it runs (main
// lets this window's frames show only the studio apps' origins besides ComfyUI's — `services/studio-apps
// isStudioAppOrigin`). Before that: what it does, Open (it sets itself up the first time: its code, its Python, its
// ComfyUI node packs), its models (the ones this PC has, the recommended download), its updates.
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { ArrowLeft, ExternalLink, FolderOpen, HardDriveDownload, History, MoreHorizontal, Play, RefreshCw, ScrollText, Square, Undo2 } from 'lucide-react'
import { studioApp, type StudioAppStatus } from '@shared/studio-apps'
import { errorText, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Button, IconButton } from '@/components/ui/button'
import { Badge, EmptyState, ProgressBar, StatusDot } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { MeshArt } from '@/components/art'
import { useStudioApp } from '@/stores/studio-apps'
import { toast } from '@/stores/toast'
import { isPhone } from '@/lib/platform'
import { useDecorRest } from '@/lib/idle'
import type { StudioAppId } from '@shared/studio-apps'
import { AREA_ICON, stateLine } from './AppsHome'
import { StudioModelsDialog, useModelSummary } from './ModelsDialog'
import { loadStitchFont, studioAppCss } from './theme'

export function StudioAppView(): React.JSX.Element {
  const { id } = useParams()
  const def = studioApp(id ?? '')
  const s = useStudioApp(id)
  const navigate = useNavigate()
  const [frameKey, setFrameKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [models, setModels] = useState(false)
  const [log, setLog] = useState(false)
  const running = s?.state === 'running' && !!s.url
  const working = s?.state === 'setting-up' || s?.state === 'starting'
  const summary = useModelSummary(def?.id, !running)

  // on screen: the app isn't stopped for being idle
  useEffect(() => {
    if (!def || isPhone) return
    void invoke('studioApps:viewing', def.id, true).catch(() => undefined)
    return () => void invoke('studioApps:viewing', def.id, false).catch(() => undefined)
  }, [def])

  if (!def) return <EmptyState icon={<ArrowLeft />} title="No such app" body="It may have been renamed." action={<Button onClick={() => navigate('/studio/apps')}>All apps</Button>} />

  const open = async (): Promise<void> => {
    setBusy(true)
    try {
      await invoke('studioApps:start', def.id)
    } catch (err) {
      toast.error(def.name, errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const call = async (what: () => Promise<unknown>, done?: string): Promise<void> => {
    try {
      await what()
      if (done) toast.success(def.name, done)
    } catch (err) {
      toast.error(def.name, errorText(err))
    }
  }
  const updating = s && ['checking', 'downloading', 'building', 'testing'].includes(s.update.state)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <IconButton label="All apps" variant="ghost" onClick={() => navigate('/studio/apps')}>
          <ArrowLeft className="size-4" />
        </IconButton>
        <MeshArt seed={`studio-app-${def.id}`} icon={AREA_ICON[def.area]} className="size-7 shrink-0 rounded-lg" glyphClassName="[&_svg]:size-3.5" />
        <span className="text-[13px] font-semibold">{def.name}</span>
        <StatusDot state={stateLine(s).dot} />
        {s?.version && <span className="text-[11.5px] text-fg-3">{s.version}</span>}
        {updating && <Badge tone="accent">updating to {s?.update.latest}</Badge>}
        {s?.update.state === 'ready' && s.update.updatedAt && Date.now() - s.update.updatedAt < 86_400_000 && <Badge tone="success">updated</Badge>}
        {s?.comfyTooOld && <Badge tone="warning">needs ComfyUI {def.comfy}+</Badge>}
        <div className="ml-auto flex items-center gap-1.5">
          {!isPhone && (
            <Button size="sm" variant="ghost" icon={<HardDriveDownload className="size-3.5" />} onClick={() => setModels(true)}>
              Models{summary && summary.missing ? ` · ${summary.missing} to get` : ''}
            </Button>
          )}
          {running && (
            <IconButton label={`Reload ${def.name}`} variant="ghost" onClick={() => setFrameKey((k) => k + 1)}>
              <RefreshCw className="size-3.5" />
            </IconButton>
          )}
          {running && def.runtime !== 'comfy' && (
            <IconButton label={`Stop ${def.name}`} variant="ghost" onClick={() => void call(() => invoke('studioApps:stop', def.id))}>
              <Square className="size-3.5" />
            </IconButton>
          )}
          <Menu
            trigger={
              <IconButton label="More" variant="ghost">
                <MoreHorizontal className="size-4" />
              </IconButton>
            }
          >
            <MenuItem icon={<RefreshCw />} onSelect={() => void call(() => invoke('studioApps:checkUpdates', def.id), 'Checked — it’s on the newest version.')}>
              Check for updates
            </MenuItem>
            <MenuItem icon={<Undo2 />} onSelect={() => void call(() => invoke('studioApps:rollback', def.id), 'Back to the version before.')}>
              Use the version before
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={<ScrollText />} onSelect={() => setLog(true)}>
              Its log
            </MenuItem>
            <MenuItem icon={<FolderOpen />} onSelect={() => void call(() => invoke('studioApps:openFolder', def.id, 'code'))}>
              Open its code folder
            </MenuItem>
            <MenuItem icon={<History />} onSelect={() => void call(() => invoke('studioApps:openFolder', def.id, 'data'))}>
              Open its data folder
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={<ExternalLink />} onSelect={() => void invoke('sys:openExternal', `https://github.com/${def.repo}`)}>
              Source on GitHub ({def.license})
            </MenuItem>
          </Menu>
        </div>
      </div>
      {isPhone ? (
        <div className="grid flex-1 place-items-center p-6">
          <EmptyState icon={AREA_ICON[def.area]} title="On the PC" body={`${def.name} runs on your PC’s GPU and opens inside Stitch there.`} />
        </div>
      ) : running ? (
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <AppFrame key={`${s?.url}-${frameKey}`} id={def.id} name={def.name} url={s!.url!} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[720px] space-y-4 px-6 py-8 max-md:px-4">
            <MeshArt seed={`studio-app-${def.id}`} icon={AREA_ICON[def.area]} live className="h-40 w-full rounded-2xl" />
            <div>
              <div className="flex items-baseline gap-2">
                <h1 className="display text-[24px]">{def.name}</h1>
                <span className="text-[12px] text-fg-3">by {def.by} · rebuilds Higgsfield’s {def.rebuilds}</span>
              </div>
              <div className="mt-3 space-y-2.5 text-[13px] leading-relaxed text-fg-2">
                {def.about.map((p, i) => (
                  <p key={i}>{p}</p>
                ))}
              </div>
            </div>
            <Starter def={def} s={s} busy={busy || working} onOpen={() => void open()} onModels={() => setModels(true)} summary={summary} />
            {!!def.notes?.length && (
              <ul className="space-y-1.5 text-[12px] leading-relaxed text-fg-3">
                {def.notes.map((n, i) => (
                  <li key={i}>• {n}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      <StudioModelsDialog app={def.id} open={models} onOpenChange={setModels} />
      <Dialog open={log} onOpenChange={setLog} title={`${def.name} — log`} width={760}>
        <pre className="milled max-h-[60vh] overflow-auto rounded-xl p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2">{s?.log.join('\n') || 'Nothing yet.'}</pre>
      </Dialog>
    </div>
  )
}

/**
 * The app's page, in Stitch's look: its view proxy serves Stitch's theme inside every page (`view-proxy.ts`); this
 * keeps that theme current — on load, and whenever Stitch's theme changes (accents, wallpaper, button opacity) — and
 * tells the page when Stitch is idle so its decoration rests. Clear behind, so Stitch's own surface is the page.
 */
function AppFrame({ id, name, url }: { id: StudioAppId; name: string; url: string }): React.JSX.Element {
  const ref = useRef<HTMLIFrameElement>(null)
  const origin = new URL(url).origin
  const idle = useDecorRest()
  const [shown, setShown] = useState(false)

  useEffect(() => {
    ref.current?.contentWindow?.postMessage({ type: 'stitch:idle', idle }, origin)
  }, [idle, origin, shown])

  useEffect(() => {
    let last = ''
    let alive = true
    const push = (): void => {
      if (!alive) return
      const css = studioAppCss(id)
      if (css !== last) {
        last = css
        void invoke('studioApps:theme', id, css).catch(() => undefined)
      }
      ref.current?.contentWindow?.postMessage({ type: 'stitch:theme', css }, origin)
    }
    void loadStitchFont().then(push)
    let t = 0
    const obs = new MutationObserver(() => {
      window.clearTimeout(t)
      t = window.setTimeout(push, 250)
    })
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-bg', 'data-clay', 'data-see'] })
    const onMsg = (e: MessageEvent): void => {
      if (e.origin !== origin || (e.data as { type?: string })?.type !== 'stitch:app-ready') return
      push()
      setShown(true)
    }
    window.addEventListener('message', onMsg)
    const frame = ref.current
    frame?.addEventListener('load', push)
    return () => {
      alive = false
      obs.disconnect()
      window.clearTimeout(t)
      window.removeEventListener('message', onMsg)
      frame?.removeEventListener('load', push)
    }
  }, [id, origin])

  return (
    <iframe
      ref={ref}
      title={name}
      src={url}
      className={cn('absolute inset-0 size-full border-0 bg-transparent transition-opacity duration-300', shown ? 'opacity-100' : 'opacity-0')}
      // the page shows once it has Stitch's look (its bridge says so); a page without one shows after a moment anyway
      onLoad={() => window.setTimeout(() => setShown(true), 600)}
      sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals allow-popups allow-pointer-lock"
      allow="clipboard-write; fullscreen"
      referrerPolicy="no-referrer"
    />
  )
}

function Starter({ def, s, busy, onOpen, onModels, summary }: { def: NonNullable<ReturnType<typeof studioApp>>; s?: StudioAppStatus; busy: boolean; onOpen: () => void; onModels: () => void; summary?: { have: number; total: number; missing: number; gb: number } }): React.JSX.Element {
  const line = stateLine(s)
  return (
    <div className="glass hairline space-y-3 rounded-2xl p-4">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold">{s?.ready ? `${def.name} is ready` : busy ? line.text : `Open ${def.name}`}</div>
          <p className="text-[12px] leading-relaxed text-fg-3">
            {s?.ready
              ? 'It starts on Stitch’s ComfyUI and opens right here.'
              : 'The first time, Stitch unpacks it, gives it its own Python environment and puts its ComfyUI node packs in place — a few minutes, no models yet.'}
          </p>
        </div>
        <Button variant="primary" loading={busy} icon={<Play className="size-3.5" />} onClick={onOpen}>
          {s?.ready ? 'Open' : 'Set up and open'}
        </Button>
      </div>
      {busy && s?.stepLabel && (
        <div className="space-y-1.5">
          <div className="text-[11.5px] text-fg-3">{s.stepLabel}</div>
          <ProgressBar value={s.progress} />
        </div>
      )}
      {s?.state === 'error' && s.error && <div className="rounded-xl bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-danger">{s.error}</div>}
      {!!s?.packsFailed.length && <div className="text-[12px] text-warning">ComfyUI couldn’t load: {s.packsFailed.join(', ')} — the log on the ComfyUI page says why.</div>}
      {s?.comfyTooOld && (
        <div className="flex items-center gap-2 text-[12px] text-warning">
          <span className="flex-1">It needs ComfyUI {def.comfy} or newer; this one is {s.comfyTooOld}.</span>
          <Button size="sm" onClick={() => void invoke('comfyEngine:update', null).then(() => toast.success('ComfyUI', 'Updating — it switches once renders are done.')).catch((err) => toast.error('ComfyUI', errorText(err)))}>
            Update ComfyUI
          </Button>
        </div>
      )}
      {summary && summary.total > 0 && (
        <button onClick={onModels} className={cn('milled flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[12px]', summary.missing ? 'text-fg-2' : 'text-fg-3')}>
          <HardDriveDownload className="size-4 shrink-0" />
          <span className="flex-1">
            {summary.missing
              ? `Models: ${summary.have} of ${summary.total} recommended files are on this PC — ${summary.missing} to download${summary.gb ? ` (≈${summary.gb.toFixed(1)} GB)` : ''}.`
              : `Models: all ${summary.total} recommended files are on this PC.`}
          </span>
          <span className="text-accent">{summary.missing ? 'Get them' : 'See all'}</span>
        </button>
      )}
    </div>
  )
}
