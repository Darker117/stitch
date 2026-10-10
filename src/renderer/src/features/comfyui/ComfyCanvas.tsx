// The real ComfyUI, in the page: the frontend of a ComfyUI Stitch runs (Stitch's own on this PC first), in a
// sandboxed iframe on its own origin — ComfyUI's menus, ComfyUI Manager and every extension work as they do in a browser,
// and nothing in it can reach Stitch. Main reads and drives the canvas for the page's buttons and agents
// (`services/comfy/canvas.ts`) and moves the files of runs made here into the library when they finish.
import { useEffect, useMemo } from 'react'
import { useNavigate } from 'react-router'
import { Play, Settings2, Workflow } from 'lucide-react'
import type { ComfyStatus } from '@shared/ipc'
import { errorText, invoke, on } from '@/lib/api'
import { cn } from '@/lib/utils'
import { MeshArt } from '@/components/art'
import { Button } from '@/components/ui/button'
import { EmptyState, Spinner } from '@/components/ui/misc'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { useComfyPage } from './store'

/** This PC's ComfyUIs first (Stitch's own before ones started elsewhere), then linked PCs'. */
const rank = (c: ComfyStatus): number => (c.node ? 2 : c.managed ? 0 : 1)

/** The ComfyUIs the page can show and the one it shows. */
export function useCanvasInstance(): { list: ComfyStatus[]; chosen?: ComfyStatus } {
  const comfy = useGen((s) => s.comfy)
  const want = useComfyPage((s) => s.connectorId)
  return useMemo(() => {
    const list = [...comfy].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    const chosen = list.find((c) => c.connectorId === want) ?? list.find((c) => c.online && !c.node) ?? list.find((c) => c.online) ?? list.find((c) => c.managed && !c.node) ?? list[0]
    return { list, chosen }
  }, [comfy, want])
}

/** The URL the canvas loads: always 127.0.0.1 (never the dev server's own site). */
export function canvasUrl(c: ComfyStatus): string {
  try {
    const u = new URL(c.url)
    if (u.hostname === 'localhost') u.hostname = '127.0.0.1'
    return `${u.origin}/`
  } catch {
    return c.url
  }
}

export function ComfyCanvas({ className }: { className?: string }): React.JSX.Element {
  const { chosen } = useCanvasInstance()
  const navigate = useNavigate()
  const online = !!chosen?.online
  const id = chosen?.connectorId

  // Main learns which canvas is open (to bring its runs into the library); agents read `mounted`.
  useEffect(() => {
    if (!id || !online) return
    useComfyPage.getState().set({ mounted: id, ready: false })
    return () => {
      useComfyPage.getState().set({ mounted: undefined, ready: false })
      void invoke('comfy:canvasOpen', null).catch(() => {})
    }
  }, [id, online])

  // Extension installs (the Workflow Builder's, with the user's yes): say how they went.
  useEffect(
    () =>
      on('comfy:extensionInstall', (j) => {
        if (j.state === 'installing' && j.log.length <= 1) toast.info('Installing a ComfyUI extension', `${j.pack} — ComfyUI restarts when it’s in.`)
        if (j.state === 'done') toast.success('Extension installed', j.restartByUser ? `${j.pack} — restart this ComfyUI to load it.` : `${j.pack}${j.newClasses?.length ? ` adds ${j.newClasses.length} node${j.newClasses.length === 1 ? '' : 's'}` : ''}.`)
        if (j.state === 'failed') toast.error('The extension didn’t install', j.error ?? j.pack)
      }),
    []
  )

  useEffect(
    () =>
      on('comfy:canvasAdopted', (e) => {
        if (e.connectorId !== useComfyPage.getState().mounted) return
        toast.success('Saved to your library', `${e.assetIds.length} file${e.assetIds.length === 1 ? '' : 's'} from ComfyUI — find ${e.assetIds.length === 1 ? 'it' : 'them'} in Assets.`)
      }),
    []
  )

  if (!chosen)
    return (
      <div className={cn('grid place-items-center', className)}>
        <EmptyState
          icon={<Workflow />}
          title="No ComfyUI set up yet"
          body="Stitch runs the ComfyUI from Stability Matrix on your GPUs. Set it up under Settings → GPUs, then come back here."
          action={
            <Button variant="primary" icon={<Settings2 className="size-3.5" />} onClick={() => navigate('/settings?tab=gpus')}>
              Open Settings → GPUs
            </Button>
          }
        />
      </div>
    )

  if (!online) return <NotRunning c={chosen} className={className} />

  return (
    <div className={cn('relative overflow-hidden bg-[#202020]', className)}>
      <iframe
        key={id}
        title={`ComfyUI — ${chosen.name}`}
        src={canvasUrl(chosen)}
        className="absolute inset-0 size-full border-0"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-pointer-lock"
        allow="clipboard-write; fullscreen"
        referrerPolicy="no-referrer"
        onLoad={() => {
          useComfyPage.getState().set({ ready: true })
          void invoke('comfy:canvasOpen', id!).catch(() => {})
        }}
      />
    </div>
  )
}

function NotRunning({ c, className }: { c: ComfyStatus; className?: string }): React.JSX.Element {
  const starting = c.processState === 'starting'
  const canStart = c.managed && !c.nodeOwned && (c.processState === 'stopped' || c.processState === 'crashed')
  const start = async (): Promise<void> => {
    try {
      await invoke('comfy:launch', c.connectorId)
    } catch (err) {
      toast.error('ComfyUI didn’t start', errorText(err))
    }
  }
  return (
    <div className={cn('relative grid place-items-center overflow-hidden', className)}>
      <MeshArt seed="comfyui-canvas" className="absolute inset-0 opacity-60" />
      <div className="glass-strong relative mx-4 flex max-w-md flex-col items-center gap-3 rounded-2xl border border-line px-6 py-6 text-center">
        {starting ? <Spinner className="size-10" label="Starting" /> : <Workflow className="size-6 text-fg-2" />}
        <div className="text-[15px] font-semibold text-fg">{starting ? `Starting ${c.name}…` : `${c.name} isn’t running`}</div>
        <p className="text-[12.5px] leading-relaxed text-fg-3">
          {starting
            ? 'ComfyUI loads its nodes and extensions first — the canvas opens here as soon as it’s up.'
            : c.processState === 'crashed'
              ? c.error || 'It stopped with an error.'
              : c.managed
                ? 'Start it to build and run workflows here.'
                : 'Stitch didn’t start this one — start it where it runs (Stability Matrix), or pick another ComfyUI above.'}
        </p>
        {c.processState === 'crashed' && c.log?.length ? <pre className="milled max-h-28 w-full overflow-auto rounded-lg p-2 text-left font-mono text-[10.5px] text-fg-3">{c.log.slice(-6).join('\n')}</pre> : null}
        {canStart && (
          <Button variant="primary" icon={<Play className="size-3.5" />} onClick={() => void start()}>
            {c.processState === 'crashed' ? 'Try again' : 'Start ComfyUI'}
          </Button>
        )}
      </div>
    </div>
  )
}
