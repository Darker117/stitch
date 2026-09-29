// Inpaint mask: paint over the init image what should be redrawn. Saved as a white-on-black PNG asset
// (tagged "mask") that the recipes load as the mask.
import { useEffect, useRef, useState } from 'react'
import { Brush, Eraser, FlipHorizontal2, PaintbrushVertical, Trash2, Undo2 } from 'lucide-react'
import type { ID } from '@shared/types'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Segmented, Slider } from '@/components/ui/controls'
import { Spinner } from '@/components/ui/misc'
import { Dialog, Tooltip } from '@/components/ui/overlay'
import { useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'

/** Masks are painted at most this big (the recipe scales them to the picture anyway). */
const MAX_SIDE = 1536

/** Strokes are drawn in the theme's accent; only their coverage (alpha) becomes the mask. */
function accent(): string {
  return getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || 'white'
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not load the picture'))
    img.src = src
  })
}

/** The mask's field: a preview of the painted area over the picture, and the painter. */
export function MaskField({ imageId, value, onChange }: { imageId: ID | undefined; value: ID | undefined; onChange: (id: ID | undefined) => void }): React.JSX.Element {
  const image = useDoc('assets', imageId)
  const mask = useDoc('assets', value)
  const [open, setOpen] = useState(false)
  if (!image) return <div className="rounded-xl border border-dashed border-line px-3 py-2.5 text-[12px] text-fg-3">Add an init image first.</div>
  const maskUrl = mask ? fileUrl(mask.path) : undefined
  return (
    <>
      <div className="flex items-center gap-3">
        <button onClick={() => setOpen(true)} className="group relative size-16 shrink-0 overflow-hidden rounded-xl ring-1 ring-line transition hover:ring-line-strong max-md:size-18">
          <img src={fileUrl(image.path)} crossOrigin="anonymous" className="size-full object-cover" />
          {maskUrl && (
            <div
              className="absolute inset-0 bg-[var(--accent)] opacity-70"
              style={{ maskImage: `url("${maskUrl}")`, WebkitMaskImage: `url("${maskUrl}")`, maskMode: 'luminance', maskSize: '100% 100%', WebkitMaskSize: '100% 100%' }}
            />
          )}
        </button>
        <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
          <Button size="sm" variant="secondary" icon={<PaintbrushVertical className="size-3.5" />} onClick={() => setOpen(true)} className="max-md:h-9">
            {value ? 'Edit mask' : 'Paint mask'}
          </Button>
          {value && (
            <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} onClick={() => onChange(undefined)} className="max-md:h-9">
              Clear
            </Button>
          )}
        </div>
      </div>
      <Dialog open={open} onOpenChange={setOpen} title="Inpaint mask" description="Paint what to redraw. Everything else stays as it is." width={760}>
        {open && <Painter src={fileUrl(image.path)} maskSrc={maskUrl} onCancel={() => setOpen(false)} onDone={(id) => (onChange(id), setOpen(false))} />}
      </Dialog>
    </>
  )
}

function Painter({ src, maskSrc, onCancel, onDone }: { src: string; maskSrc?: string; onCancel: () => void; onDone: (id: ID | undefined) => void }): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [tool, setTool] = useState<'brush' | 'eraser'>('brush')
  const [brush, setBrush] = useState(0.06)
  const [cursor, setCursor] = useState<{ x: number; y: number; r: number } | null>(null)
  const [saving, setSaving] = useState(false)
  const [painted, setPainted] = useState(false)
  const history = useRef<ImageData[]>([])
  const last = useRef<{ x: number; y: number } | null>(null)

  // The picture's shape sets the canvas; an existing mask is loaded to keep editing it.
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const img = await loadImage(src)
        const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight))
        const w = Math.max(1, Math.round(img.naturalWidth * k))
        const h = Math.max(1, Math.round(img.naturalHeight * k))
        if (!alive) return
        setSize({ w, h })
        requestAnimationFrame(async () => {
          const c = canvas.current
          if (!c || !maskSrc) return
          const m = await loadImage(maskSrc).catch(() => null)
          if (!m || !alive) return
          // White = painted: the mask's brightness becomes stroke coverage, tinted like fresh strokes.
          const tmp = document.createElement('canvas')
          tmp.width = w
          tmp.height = h
          const t = tmp.getContext('2d')!
          t.drawImage(m, 0, 0, w, h)
          const data = t.getImageData(0, 0, w, h)
          for (let i = 0; i < data.data.length; i += 4) {
            data.data[i + 3] = data.data[i]
            data.data[i] = data.data[i + 1] = data.data[i + 2] = 255
          }
          t.putImageData(data, 0, 0)
          const ctx = c.getContext('2d')!
          ctx.drawImage(tmp, 0, 0)
          ctx.globalCompositeOperation = 'source-in'
          ctx.fillStyle = accent()
          ctx.fillRect(0, 0, w, h)
          ctx.globalCompositeOperation = 'source-over'
          setPainted(true)
        })
      } catch (err) {
        toast.error('Could not open the picture', errorText(err))
      }
    })()
    return () => {
      alive = false
    }
  }, [src, maskSrc])

  const point = (e: React.PointerEvent): { x: number; y: number; scale: number } => {
    const c = canvas.current!
    const r = c.getBoundingClientRect()
    const scale = c.width / r.width
    return { x: (e.clientX - r.left) * scale, y: (e.clientY - r.top) * scale, scale }
  }
  const radius = (): number => Math.max(2, Math.round(Math.min(size?.w ?? 512, size?.h ?? 512) * brush))

  const color = useRef(accent())
  const stroke = (from: { x: number; y: number }, to: { x: number; y: number }): void => {
    const ctx = canvas.current!.getContext('2d')!
    ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over'
    ctx.strokeStyle = color.current
    ctx.fillStyle = color.current
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.lineWidth = radius() * 2
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(to.x, to.y)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(to.x, to.y, radius(), 0, Math.PI * 2)
    ctx.fill()
  }

  const snapshot = (): void => {
    const c = canvas.current
    if (!c) return
    history.current.push(c.getContext('2d')!.getImageData(0, 0, c.width, c.height))
    if (history.current.length > 25) history.current.shift()
  }

  const undo = (): void => {
    const c = canvas.current
    const prev = history.current.pop()
    if (c && prev) c.getContext('2d')!.putImageData(prev, 0, 0)
  }

  const invert = (): void => {
    const c = canvas.current
    if (!c) return
    snapshot()
    const ctx = c.getContext('2d')!
    const data = ctx.getImageData(0, 0, c.width, c.height)
    for (let i = 3; i < data.data.length; i += 4) data.data[i] = 255 - data.data[i]
    ctx.putImageData(data, 0, 0)
    // Re-tint: pixels that were empty had no colour.
    ctx.globalCompositeOperation = 'source-in'
    ctx.fillStyle = color.current
    ctx.fillRect(0, 0, c.width, c.height)
    ctx.globalCompositeOperation = 'source-over'
    setPainted(true)
  }

  const clear = (): void => {
    const c = canvas.current
    if (!c) return
    snapshot()
    c.getContext('2d')!.clearRect(0, 0, c.width, c.height)
  }

  const save = async (): Promise<void> => {
    const c = canvas.current
    if (!c) return
    setSaving(true)
    try {
      // Stroke coverage → white on black.
      const outC = document.createElement('canvas')
      outC.width = c.width
      outC.height = c.height
      const o = outC.getContext('2d')!
      const data = c.getContext('2d')!.getImageData(0, 0, c.width, c.height)
      let any = false
      for (let i = 0; i < data.data.length; i += 4) {
        const a = data.data[i + 3]
        if (a > 8) any = true
        data.data[i] = data.data[i + 1] = data.data[i + 2] = a
        data.data[i + 3] = 255
      }
      if (!any) return onDone(undefined)
      o.putImageData(data, 0, 0)
      const blob = await new Promise<Blob | null>((r) => outC.toBlob(r, 'image/png'))
      if (!blob) throw new Error('Could not encode the mask')
      const bytes = new Uint8Array(await blob.arrayBuffer())
      // A library asset like other inputs (voice samples…), so "Reuse settings" still finds it after a restart.
      const asset = await invoke('assets:saveBytes', bytes, 'image', 'png', { name: 'Inpaint mask', source: 'edited', tags: ['mask'] })
      onDone(asset.id)
    } catch (err) {
      toast.error('Could not save the mask', errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 max-md:px-3">
        <Segmented
          size="sm"
          value={tool}
          onChange={setTool}
          items={[
            { value: 'brush', label: 'Brush', icon: <Brush /> },
            { value: 'eraser', label: 'Eraser', icon: <Eraser /> }
          ]}
        />
        <div className="flex min-w-[140px] flex-1 items-center gap-2.5 max-md:order-last max-md:w-full">
          <span className="label-caps shrink-0">Size</span>
          <Slider value={brush} min={0.01} max={0.2} step={0.005} onChange={setBrush} />
        </div>
        <div className="flex items-center gap-1">
          <Tooltip content="Undo">
            <button onClick={undo} className="grid size-8 place-items-center rounded-lg text-fg-3 transition hover:bg-white/10 hover:text-fg max-md:size-9">
              <Undo2 className="size-4" />
            </button>
          </Tooltip>
          <Tooltip content="Invert">
            <button onClick={invert} className="grid size-8 place-items-center rounded-lg text-fg-3 transition hover:bg-white/10 hover:text-fg max-md:size-9">
              <FlipHorizontal2 className="size-4" />
            </button>
          </Tooltip>
          <Tooltip content="Clear">
            <button onClick={clear} className="grid size-8 place-items-center rounded-lg text-fg-3 transition hover:bg-white/10 hover:text-fg max-md:size-9">
              <Trash2 className="size-4" />
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="grid place-items-center bg-black/30 p-4 max-md:p-2">
        {size ? (
          <div className="relative max-h-[58vh] max-w-full" style={{ aspectRatio: `${size.w} / ${size.h}`, height: `min(58vh, calc((100vw - 48px) * ${size.h / size.w}))` }}>
            <img src={src} crossOrigin="anonymous" className="absolute inset-0 size-full rounded-lg object-fill select-none" draggable={false} />
            <canvas
              ref={canvas}
              width={size.w}
              height={size.h}
              className="absolute inset-0 size-full cursor-none touch-none rounded-lg opacity-65"
              onPointerDown={(e) => {
                try {
                  e.currentTarget.setPointerCapture(e.pointerId)
                } catch {
                  /* synthetic or already-released pointer: strokes still follow moves over the canvas */
                }
                snapshot()
                const p = point(e)
                last.current = p
                stroke(p, p)
                setPainted(true)
              }}
              onPointerMove={(e) => {
                const p = point(e)
                const r = e.currentTarget.getBoundingClientRect()
                setCursor({ x: e.clientX - r.left, y: e.clientY - r.top, r: radius() / p.scale })
                if (last.current) {
                  stroke(last.current, p)
                  last.current = p
                }
              }}
              onPointerUp={() => (last.current = null)}
              onPointerCancel={() => (last.current = null)}
              onPointerLeave={() => setCursor(null)}
            />
            {cursor && (
              <div
                className={cn('pointer-events-none absolute rounded-full border-2 shadow-[0_0_0_1px_rgb(0_0_0/0.35)]', tool === 'brush' ? 'border-white/90' : 'border-dashed border-white/70')}
                style={{ left: cursor.x - cursor.r, top: cursor.y - cursor.r, width: cursor.r * 2, height: cursor.r * 2 }}
              />
            )}
          </div>
        ) : (
          <div className="grid h-60 place-items-center">
            <Spinner className="size-10" label="Loading" />
          </div>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-line px-4 py-3 max-md:px-3">
        <span className="text-[11.5px] text-fg-3 max-md:hidden">{painted ? 'Painted areas are redrawn; the rest stays.' : 'Paint over the part to change.'}</span>
        <div className="flex gap-2 max-md:w-full">
          <Button variant="ghost" onClick={onCancel} className="max-md:h-11 max-md:flex-1">
            Cancel
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void save()} className="max-md:h-11 max-md:flex-1">
            Use mask
          </Button>
        </div>
      </div>
    </div>
  )
}
