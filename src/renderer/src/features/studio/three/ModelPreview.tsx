// A 3D model to orbit outside the 3D studio (the library lightbox, the mind's sculpted self): the studio's viewer,
// turntable on, no toolbar. `mode` = how it's shaded (clay for a sculpture); `interactive: false` = a thumbnail that
// only turns. Loaded lazily, so three.js only arrives when a model is opened.
import { useEffect, useRef, useState } from 'react'
import type { Asset } from '@shared/types'
import { fileUrl, errorText } from '@/lib/api'
import { useIdle } from '@/lib/idle'
import { Loader } from '@/components/ui/loader'
import { loadModel, Viewer, type ViewMode } from './engine/viewer'

export default function ModelPreview({ asset, className, mode, interactive = true }: { asset: Asset; className?: string; mode?: ViewMode; interactive?: boolean }): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [viewer, setViewer] = useState<Viewer | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | string>('loading')
  const idle = useIdle()
  useEffect(() => {
    const v = new Viewer(canvas.current!)
    const box = canvas.current!.parentElement!
    const ro = new ResizeObserver(([e]) => v.resize(e.contentRect.width, e.contentRect.height))
    ro.observe(box)
    v.setTurntable(true)
    setViewer(v)
    return () => {
      ro.disconnect()
      v.dispose()
    }
  }, [])
  useEffect(() => viewer?.setPaused(idle), [viewer, idle])
  useEffect(() => {
    if (viewer) viewer.controls.enabled = interactive
  }, [viewer, interactive])
  useEffect(() => {
    if (viewer && mode && state === 'ready') viewer.setMode(mode)
  }, [viewer, mode, state])
  useEffect(() => {
    if (!viewer) return
    let live = true
    setState('loading')
    loadModel(fileUrl(asset.path), (asset.path.split('.').pop() ?? 'glb').toLowerCase())
      .then((m) => {
        if (!live) return
        viewer.setModel(m)
        if (m.clips[0]) viewer.play(m.clips[0])
        setState('ready')
      })
      .catch((err) => live && setState(errorText(err)))
    return () => {
      live = false
    }
  }, [viewer, asset.path])
  return (
    <div className={className} style={{ position: 'relative' }}>
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_70%_55%_at_50%_58%,color-mix(in_oklab,var(--accent)_10%,transparent),transparent_70%)]" />
      <canvas ref={canvas} className={`relative block size-full touch-none ${interactive ? '' : 'pointer-events-none'}`} aria-label={interactive ? '3D model: drag to orbit, scroll to zoom' : '3D model'} />
      {state === 'loading' && (
        <div className="absolute inset-0 grid place-items-center">
          <Loader size={36} />
        </div>
      )}
      {state !== 'loading' && state !== 'ready' && <div className="absolute inset-0 grid place-items-center p-4 text-center text-[12px] text-fg-2">Couldn’t open this model: {state}</div>}
    </div>
  )
}
