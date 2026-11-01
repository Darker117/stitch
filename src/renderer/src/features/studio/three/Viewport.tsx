// The 3D studio's viewport: the model on the page's own backdrop (a transparent canvas over a soft stage light), a
// floating toolbar for the view (Textured · Clay · Normals · Wire, lighting, grid, shadow, wireframe, turntable, views)
// and whatever the page lays over it (a render in progress). The viewer rests while the window is idle.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { create } from 'zustand'
import { AnimatePresence, motion } from 'motion/react'
import { Box, Camera, Check, Grid3x3, Lightbulb, Maximize2, RotateCw, Scan, SunDim } from 'lucide-react'
import type { Asset } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { fileUrl, invoke, errorText } from '@/lib/api'
import { useIdle } from '@/lib/idle'
import { toast } from '@/stores/toast'
import { IconButton } from '@/components/ui/button'
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { Segmented } from '@/components/ui/controls'
import { Loader } from '@/components/ui/loader'
import { loadModel, Viewer, type Lighting, type ViewMode } from './engine/viewer'
import { useThree } from './store'

/** The viewer of the model on screen, for the inspector (stats, export, rig, animate). `rev` moves when the model does. */
export const useViewer = create<{ viewer: Viewer | null; rev: number; assetId?: string; splat: boolean; bump: () => void }>((set) => ({
  viewer: null,
  rev: 0,
  splat: false,
  bump: () => set((s) => ({ rev: s.rev + 1 }))
}))

const MODES: { value: ViewMode; label: string }[] = [
  { value: 'textured', label: 'Textured' },
  { value: 'clay', label: 'Clay' },
  { value: 'normals', label: 'Normals' },
  { value: 'wireframe', label: 'Wire' }
]
const LIGHTS: { value: Lighting; label: string; hint: string }[] = [
  { value: 'studio', label: 'Studio', hint: 'Key, fill and rim' },
  { value: 'soft', label: 'Soft', hint: 'Even, shows the colours as baked' },
  { value: 'dramatic', label: 'Dramatic', hint: 'Hard key and a bright rim' },
  { value: 'night', label: 'Night', hint: 'Cool moonlight' }
]

/** A CSS colour (oklch, color-mix…) as rgb() three.js can read. */
function cssColour(expr: string): string {
  const el = document.createElement('span')
  el.style.color = expr
  el.style.display = 'none'
  document.body.appendChild(el)
  const c = getComputedStyle(el).color
  el.remove()
  return c || '#ffffff'
}

const extOf = (p: string): string => (p.split('.').pop() ?? 'glb').toLowerCase()

export function Viewport({ asset, children, className, onLoaded }: { asset: Asset | undefined; children?: ReactNode; className?: string; onLoaded?: (viewer: Viewer) => void }): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [viewer, setViewer] = useState<Viewer | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const view = useThree((s) => s.view)
  const setView = useThree((s) => s.setView)
  const idle = useIdle()
  // a splat is drawn as it was captured: no surface to shade, light, wire or shadow
  const splat = useViewer((s) => s.splat && s.assetId === asset?.id)

  // one renderer for the viewport's life
  useEffect(() => {
    const v = new Viewer(canvas.current!)
    let last = ''
    const theme = (): void => {
      const accent = cssColour('var(--accent)')
      const line = cssColour('var(--fg-3)')
      if (`${accent}|${line}` === last) return
      last = `${accent}|${line}`
      v.setTheme(accent, line)
    }
    theme()
    const mo = new MutationObserver(theme)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] })
    const ro = new ResizeObserver(([e]) => v.resize(e.contentRect.width, e.contentRect.height))
    ro.observe(box.current!)
    setViewer(v)
    useViewer.setState({ viewer: v })
    return () => {
      mo.disconnect()
      ro.disconnect()
      if (useViewer.getState().viewer === v) useViewer.setState({ viewer: null, assetId: undefined, splat: false })
      v.dispose()
    }
  }, [])

  useEffect(() => viewer?.setPaused(idle), [viewer, idle])

  // the model
  const path = asset?.path
  const id = asset?.id
  useEffect(() => {
    if (!viewer) return
    if (!path || !id) {
      viewer.setModel(null)
      useViewer.setState({ assetId: undefined, splat: false })
      useViewer.getState().bump()
      return
    }
    let live = true
    setLoading(true)
    setError(null)
    loadModel(fileUrl(path), extOf(path))
      .then(async (m) => {
        if (!live) {
          m.splat?.dispose()
          return
        }
        viewer.setModel(m)
        useViewer.setState({ assetId: id, splat: !!m.splat })
        useViewer.getState().bump()
        onLoaded?.(viewer)
        // the library's poster, the first time this model is shown
        const a = asset
        if (a && !a.thumbPath) {
          await new Promise((r) => setTimeout(r, 120))
          if (!live) return
          const png = await viewer.poster(512)
          await invoke('assets:setPoster', a.id, png).catch(() => undefined)
        }
      })
      .catch((err) => live && setError(errorText(err)))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, path, id])

  // the view settings
  useEffect(() => {
    if (!viewer) return
    viewer.setMode(view.mode)
    viewer.setWireOverlay(view.wire)
    viewer.setGrid(view.grid)
    viewer.setShadow(view.shadow)
    viewer.setTurntable(view.turntable)
    viewer.setLighting(view.lighting)
  }, [viewer, view])

  const snapshot = async (): Promise<void> => {
    if (!viewer) return
    try {
      const png = await viewer.snapshot()
      await invoke('assets:saveBytes', png, 'image', 'png', { name: `${asset?.name ?? '3D model'} view`, source: 'edited', origin: { type: 'three', id: 'studio', sub: 'picture' } })
      toast.success('View saved to your library')
    } catch (err) {
      toast.error('Couldn’t save the view', errorText(err))
    }
  }

  return (
    <div ref={box} className={cn('three-stage relative isolate overflow-hidden', className)}>
      {/* the stage light: a soft glow in the theme's colours behind the transparent canvas */}
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(ellipse_70%_55%_at_50%_58%,color-mix(in_oklab,var(--accent)_10%,transparent),transparent_70%),radial-gradient(ellipse_120%_90%_at_50%_100%,rgb(255_255_255/0.035),transparent_60%)]" />
      <canvas ref={canvas} className={cn('block size-full touch-none outline-none', !asset && 'pointer-events-none')} aria-label="3D view: drag to orbit, right-drag to pan, scroll to zoom" />

      {asset && (
        <div className="absolute top-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 max-md:top-2 max-md:scale-[0.92]" data-agent-label="3D view">
          <div className="glass flex items-center gap-1 rounded-2xl p-1 shadow-[0_8px_24px_-10px_rgb(0_0_0/0.6)]">
            {!splat && (
              <>
                <Segmented size="sm" value={view.mode} onChange={(mode) => setView({ mode })} items={MODES} />
                <span className="mx-0.5 h-5 w-px bg-line" />
                <Menu
                  trigger={
                    <IconButton label="Lighting" size="sm">
                      <Lightbulb className="size-3.5" />
                    </IconButton>
                  }
                >
                  <MenuLabel>Lighting</MenuLabel>
                  {LIGHTS.map((l) => (
                    <MenuItem key={l.value} onSelect={() => setView({ lighting: l.value })} description={l.hint} right={view.lighting === l.value ? <Check className="size-3.5 text-accent" /> : undefined}>
                      {l.label}
                    </MenuItem>
                  ))}
                </Menu>
              </>
            )}
            <IconButton label="Grid" size="sm" active={view.grid} onClick={() => setView({ grid: !view.grid })}>
              <Grid3x3 className="size-3.5" />
            </IconButton>
            {!splat && (
              <>
                <IconButton label="Shadow" size="sm" active={view.shadow} onClick={() => setView({ shadow: !view.shadow })}>
                  <SunDim className="size-3.5" />
                </IconButton>
                <IconButton label="Wireframe over the model" size="sm" active={view.wire} onClick={() => setView({ wire: !view.wire })}>
                  <Scan className="size-3.5" />
                </IconButton>
              </>
            )}
            <IconButton label="Turntable" size="sm" active={view.turntable} onClick={() => setView({ turntable: !view.turntable })}>
              <RotateCw className="size-3.5" />
            </IconButton>
            <Menu
              trigger={
                <IconButton label="Views" size="sm">
                  <Maximize2 className="size-3.5" />
                </IconButton>
              }
            >
              <MenuLabel>Look from</MenuLabel>
              <MenuItem onSelect={() => viewer?.view('three')}>Three-quarter</MenuItem>
              <MenuItem onSelect={() => viewer?.view('front')}>Front</MenuItem>
              <MenuItem onSelect={() => viewer?.view('back')}>Back</MenuItem>
              <MenuItem onSelect={() => viewer?.view('left')}>Left</MenuItem>
              <MenuItem onSelect={() => viewer?.view('right')}>Right</MenuItem>
              <MenuItem onSelect={() => viewer?.view('top')}>Top</MenuItem>
              <MenuSeparator />
              <MenuItem onSelect={() => viewer?.frame()}>Frame the model</MenuItem>
            </Menu>
            <IconButton label="Save this view to the library" size="sm" onClick={() => void snapshot()}>
              <Camera className="size-3.5" />
            </IconButton>
          </div>
        </div>
      )}

      <AnimatePresence>
        {loading && (
          <motion.div key="load" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="pointer-events-none absolute inset-0 grid place-items-center">
            <Loader size={44} />
          </motion.div>
        )}
      </AnimatePresence>
      {error && (
        <div className="absolute inset-0 grid place-items-center p-6">
          <div className="glass max-w-sm rounded-2xl p-4 text-center text-[12.5px] text-fg-2">
            <Box className="mx-auto mb-2 size-5 text-fg-3" />
            Couldn’t open this model: {error}
          </div>
        </div>
      )}
      {children}
    </div>
  )
}
