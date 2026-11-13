// Layout boxes (`@shared/layout`): draw where things and words go on a picture — each box an object, a character or text
// to render (with the words), what it is, and optionally its colours. `LayoutField` is the param control every recipe
// with a 'layout' param gets (a preview of the boxes + "Draw boxes"); the editor opens in a dialog: the canvas (drag on
// an empty spot to draw a box, drag a box to move it, its corners to resize; Delete removes the selected one) and the
// list of boxes with their words. For image editors the boxes are drawn over the picture being edited.
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Box as BoxIcon, LayoutDashboard, Plus, Trash2, Type, UserRound, X } from 'lucide-react'
import type { ID } from '@shared/types'
import { boxColor, MAX_BOXES, MAX_EDIT_BOXES, normalizeBoxes, type LayoutBox, type LayoutKind, type LayoutMode } from '@shared/layout'
import { fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useDoc } from '@/stores/db'
import { Button, IconButton } from './ui/button'
import { Input, Textarea } from './ui/input'
import { Segmented } from './ui/controls'
import { Dialog } from './ui/overlay'
import { NsfwBlur, useAssetIdNsfw } from './nsfw'

const KINDS: { value: LayoutKind; label: string; icon: React.ReactNode }[] = [
  { value: 'object', label: 'Thing', icon: <BoxIcon /> },
  { value: 'character', label: 'Person', icon: <UserRound /> },
  { value: 'text', label: 'Text', icon: <Type /> }
]

const HINT: Record<LayoutMode, string> = {
  moss: 'Each box says what goes there; the prompt still describes the whole picture.',
  ideogram: 'Each box says what goes there (and its colours, if you like); the prompt still describes the whole picture. Big things first, small ones after.',
  edit: 'Only what’s inside the boxes changes — say what each one becomes. Everything else stays exactly as it is.',
  prose: 'This model reads no boxes: each one is put in words in the prompt (where it is, what it holds, the exact words). Text comes out well; exact placement less so than on MOSS-Image or Ideogram 4.'
}

let seq = 0
const newId = (): string => `b${Date.now().toString(36)}${(++seq).toString(36)}`

/** w / h of the canvas: the picture boxes are drawn on, else the exact size, else the aspect ratio ("3:4"). */
export function layoutAspect(values: Record<string, unknown> | undefined, backdrop?: { width?: number; height?: number }): number {
  if (backdrop?.width && backdrop.height) return backdrop.width / backdrop.height
  const w = Number(values?.width)
  const h = Number(values?.height)
  if (w > 0 && h > 0) return w / h
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(values?.aspect ?? ''))
  return m ? Number(m[1]) / Number(m[2]) : 1
}

type Drag = { kind: 'draw'; x0: number; y0: number; id: string } | { kind: 'move'; id: string; dx: number; dy: number } | { kind: 'resize'; id: string; corner: 'nw' | 'ne' | 'sw' | 'se'; fx: number; fy: number }

function Canvas({ boxes, setBoxes, selected, onSelect, aspect, backdrop, max }: { boxes: LayoutBox[]; setBoxes: (fn: (b: LayoutBox[]) => LayoutBox[]) => void; selected: string | null; onSelect: (id: string | null) => void; aspect: number; backdrop?: ID; max: number }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const asset = useDoc('assets', backdrop)
  const nsfw = useAssetIdNsfw(backdrop)
  const at = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const r = ref.current!.getBoundingClientRect()
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }
  }
  const patch = (id: string, p: Partial<LayoutBox>): void => setBoxes((list) => list.map((b) => (b.id === id ? { ...b, ...p } : b)))

  const down = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-box],[data-handle]')
    const p = at(e)
    try {
      ref.current!.setPointerCapture(e.pointerId)
    } catch {
      // a pointer the browser no longer tracks: the drag still follows while it's over the canvas
    }
    if (target?.dataset.handle) {
      const id = target.dataset.box!
      const b = boxes.find((x) => x.id === id)!
      const corner = target.dataset.handle as 'nw' | 'ne' | 'sw' | 'se'
      // the corner that stays put
      drag.current = { kind: 'resize', id, corner, fx: corner.includes('w') ? b.x + b.w : b.x, fy: corner.includes('n') ? b.y + b.h : b.y }
      onSelect(id)
    } else if (target?.dataset.box) {
      const b = boxes.find((x) => x.id === target.dataset.box)!
      drag.current = { kind: 'move', id: b.id, dx: p.x - b.x, dy: p.y - b.y }
      onSelect(b.id)
    } else if (boxes.length < max) {
      const id = newId()
      drag.current = { kind: 'draw', x0: p.x, y0: p.y, id }
      setBoxes((list) => [...list, { id, x: p.x, y: p.y, w: 0, h: 0, kind: 'object', desc: '' }])
      onSelect(id)
    } else onSelect(null)
    e.preventDefault()
  }
  const move = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = drag.current
    if (!d) return
    const p = at(e)
    if (d.kind === 'draw') patch(d.id, { x: Math.min(d.x0, p.x), y: Math.min(d.y0, p.y), w: Math.abs(p.x - d.x0), h: Math.abs(p.y - d.y0) })
    else if (d.kind === 'resize') patch(d.id, { x: Math.min(d.fx, p.x), y: Math.min(d.fy, p.y), w: Math.max(0.01, Math.abs(p.x - d.fx)), h: Math.max(0.01, Math.abs(p.y - d.fy)) })
    else {
      const b = boxes.find((x) => x.id === d.id)
      if (b) patch(d.id, { x: Math.min(1 - b.w, Math.max(0, p.x - d.dx)), y: Math.min(1 - b.h, Math.max(0, p.y - d.dy)) })
    }
  }
  const up = (): void => {
    const d = drag.current
    drag.current = null
    // a click without a drag draws nothing
    if (d?.kind === 'draw') setBoxes((list) => list.filter((b) => b.id !== d.id || (b.w > 0.02 && b.h > 0.02)))
  }

  return (
    <div className="flex w-full items-center justify-center">
      <div
        ref={ref}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        role="application"
        aria-label="Layout canvas: drag to draw a box"
        className="milled relative max-h-[56vh] w-full touch-none overflow-hidden rounded-xl select-none max-md:max-h-[44vh]"
        style={{ aspectRatio: String(aspect), maxWidth: `calc(56vh * ${aspect})`, cursor: boxes.length < max ? 'crosshair' : 'default' }}
      >
        {asset ? (
          <NsfwBlur state={nsfw} className="absolute inset-0">
            <img src={fileUrl(asset.path)} alt="" draggable={false} className="pointer-events-none absolute inset-0 size-full object-fill" />
          </NsfwBlur>
        ) : (
          <div className="pointer-events-none absolute inset-0 [background-image:linear-gradient(to_right,var(--line)_1px,transparent_1px),linear-gradient(to_bottom,var(--line)_1px,transparent_1px)] [background-size:33.333%_33.333%] opacity-70" />
        )}
        {boxes.map((b, i) => {
          const c = boxColor(i)
          const on = b.id === selected
          return (
            <div
              key={b.id}
              data-box={b.id}
              className={cn('absolute cursor-move rounded-[3px]', on ? 'z-10' : '')}
              style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%`, boxShadow: `inset 0 0 0 ${on ? 2.5 : 1.5}px ${c}${on ? `, 0 0 18px -4px ${c}` : ''}`, background: `color-mix(in oklab, ${c} ${on ? 16 : 10}%, transparent)` }}
            >
              <span data-box={b.id} className="pointer-events-none absolute top-0.5 left-0.5 flex max-w-[calc(100%-4px)] items-center gap-1 rounded-[4px] px-1 py-px text-[10px] leading-tight font-semibold text-black" style={{ background: c }}>
                {i + 1}
                {b.kind === 'text' && b.text ? <span className="truncate font-normal">“{b.text}”</span> : b.desc ? <span className="truncate font-normal">{b.desc}</span> : null}
              </span>
              {on &&
                (['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                  <span
                    key={corner}
                    data-box={b.id}
                    data-handle={corner}
                    className={cn('absolute size-3 rounded-full border-2 border-white max-md:size-4.5', corner.includes('n') ? '-top-1.5' : '-bottom-1.5', corner.includes('w') ? '-left-1.5' : '-right-1.5', corner === 'nw' || corner === 'se' ? 'cursor-nwse-resize' : 'cursor-nesw-resize')}
                    style={{ background: c }}
                  />
                ))}
            </div>
          )
        })}
        {!boxes.length && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center">
            <span className="glass rounded-full px-3 py-1.5 text-[11.5px] text-fg-2">Drag to draw a box</span>
          </div>
        )}
      </div>
    </div>
  )
}

function Palette({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {value.map((c, i) => (
        <span key={`${c}${i}`} className="group relative">
          <label className="block size-6 cursor-pointer rounded-md ring-1 ring-white/20" style={{ background: c }} title={c}>
            <input type="color" value={c} onChange={(e) => onChange(value.map((x, j) => (j === i ? e.target.value.toUpperCase() : x)))} className="sr-only" aria-label={`Colour ${i + 1}`} />
          </label>
          <button onClick={() => onChange(value.filter((_, j) => j !== i))} aria-label={`Remove colour ${i + 1}`} className="absolute -top-1.5 -right-1.5 hidden size-3.5 place-items-center rounded-full bg-black/80 text-white group-hover:grid">
            <X className="size-2.5" />
          </button>
        </span>
      ))}
      {value.length < 5 && (
        <label className="milled grid size-6 cursor-pointer place-items-center rounded-md text-fg-3 hover:text-fg" title="Add a colour">
          <Plus className="size-3" />
          <input type="color" value="#FFFFFF" onChange={(e) => onChange([...value, e.target.value.toUpperCase()])} className="sr-only" aria-label="Add a colour" />
        </label>
      )}
    </div>
  )
}

function BoxRow({ b, i, on, onSelect, onChange, onRemove, mode }: { b: LayoutBox; i: number; on: boolean; onSelect: () => void; onChange: (p: Partial<LayoutBox>) => void; onRemove: () => void; mode: LayoutMode }): React.JSX.Element {
  const desc = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (on && !b.desc && !b.text) desc.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on])
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={spring}
      onPointerDown={onSelect}
      className={cn('flex flex-col gap-2 rounded-xl p-2.5 transition-colors', on ? 'glass-strong' : 'bg-white/[0.02] hover:bg-white/[0.04]')}
      style={on ? { boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${boxColor(i)} 55%, transparent)` } : undefined}
    >
      <div className="flex items-center gap-2">
        <span className="grid size-5.5 shrink-0 place-items-center rounded-md text-[11px] font-bold text-black" style={{ background: boxColor(i) }}>
          {i + 1}
        </span>
        <Segmented size="sm" value={b.kind} onChange={(kind) => onChange({ kind, ...(kind === 'text' && b.text === undefined ? { text: '' } : {}) })} items={KINDS} className="min-w-0 flex-1 [&>button]:flex-1 [&>button]:justify-center" />
        <IconButton label={`Remove box ${i + 1}`} size="xs" onClick={onRemove}>
          <Trash2 className="size-3.5" />
        </IconButton>
      </div>
      {b.kind === 'text' && <Input value={b.text ?? ''} onChange={(e) => onChange({ text: e.target.value })} placeholder="The words to write" aria-label={`Box ${i + 1}: words to write`} />}
      <Textarea
        ref={desc}
        value={b.desc}
        onChange={(e) => onChange({ desc: e.target.value })}
        minRows={1}
        maxRows={5}
        placeholder={mode === 'edit' ? (b.kind === 'text' ? 'How it looks (font, size, colour)' : 'What this part becomes') : b.kind === 'text' ? 'How it looks — big cream serif capitals…' : b.kind === 'character' ? 'Who they are and what they do' : 'What goes here'}
        aria-label={`Box ${i + 1}: description`}
      />
      {mode !== 'edit' && (
        <div className="flex items-center gap-2">
          <span className="text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">Colours</span>
          <Palette value={b.palette ?? []} onChange={(palette) => onChange({ palette: palette.length ? palette : undefined })} />
        </div>
      )}
    </motion.div>
  )
}

/** The editor: canvas + the boxes' words. */
export function LayoutEditor({ value, onChange, aspect, backdrop, mode }: { value: LayoutBox[]; onChange: (v: LayoutBox[]) => void; aspect: number; backdrop?: ID; mode: LayoutMode }): React.JSX.Element {
  const compact = useCompact()
  const [selected, setSelected] = useState<string | null>(value[0]?.id ?? null)
  const latest = useRef(value)
  latest.current = value
  // several changes can land between renders (a draw, then its first drag): each builds on the one before
  const setBoxes = (fn: (b: LayoutBox[]) => LayoutBox[]): void => {
    latest.current = fn(latest.current)
    onChange(latest.current)
  }
  const max = mode === 'edit' ? MAX_EDIT_BOXES : MAX_BOXES
  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement
      if (!selected || t.closest('input,textarea,[contenteditable]')) return
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        setBoxes((list) => list.filter((b) => b.id !== selected))
        setSelected(null)
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])
  return (
    <div className={cn('grid gap-4', compact ? 'grid-cols-1' : 'grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]')}>
      <div className="flex min-w-0 flex-col gap-2">
        <Canvas boxes={value} setBoxes={setBoxes} selected={selected} onSelect={setSelected} aspect={aspect} backdrop={backdrop} max={max} />
        <p className="text-[11px] leading-snug text-fg-3">{HINT[mode]}</p>
      </div>
      <div className="flex min-h-0 min-w-0 flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="label-caps">
            {value.length ? `${value.length} ${value.length === 1 ? 'box' : 'boxes'}` : 'No boxes yet'}
            {value.length >= max ? ` · the most ${mode === 'edit' ? 'an edit takes' : 'it takes'}` : ''}
          </span>
          {value.length > 0 && (
            <button onClick={() => (onChange([]), setSelected(null))} className="text-[11px] font-semibold text-fg-3 transition hover:text-danger">
              Clear all
            </button>
          )}
        </div>
        <div className="flex max-h-[52vh] flex-col gap-2 overflow-y-auto pr-1 max-md:max-h-none">
          <AnimatePresence initial={false}>
            {value.map((b, i) => (
              <BoxRow
                key={b.id}
                b={b}
                i={i}
                mode={mode}
                on={b.id === selected}
                onSelect={() => setSelected(b.id)}
                onChange={(p) => setBoxes((list) => list.map((x) => (x.id === b.id ? { ...x, ...p } : x)))}
                onRemove={() => (setBoxes((list) => list.filter((x) => x.id !== b.id)), setSelected(null))}
              />
            ))}
          </AnimatePresence>
          {!value.length && <p className="text-[12px] leading-relaxed text-fg-3">Drag on the picture to draw a box, then say what goes in it — a thing, a person, or words to write.</p>}
        </div>
      </div>
    </div>
  )
}

/** A small picture of the boxes (the field's face). */
function Preview({ boxes, aspect, backdrop }: { boxes: LayoutBox[]; aspect: number; backdrop?: ID }): React.JSX.Element {
  const asset = useDoc('assets', backdrop)
  const nsfw = useAssetIdNsfw(backdrop)
  return (
    <span className="milled relative block h-14 shrink-0 overflow-hidden rounded-lg" style={{ aspectRatio: String(Math.min(2.4, Math.max(0.42, aspect))) }}>
      {asset && (
        <NsfwBlur state={nsfw} className="absolute inset-0">
          <img src={fileUrl(asset.path)} alt="" draggable={false} className="absolute inset-0 size-full object-cover opacity-70" />
        </NsfwBlur>
      )}
      {boxes.map((b, i) => (
        <span key={b.id} className="absolute rounded-[2px]" style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%`, boxShadow: `inset 0 0 0 1px ${boxColor(i)}`, background: `color-mix(in oklab, ${boxColor(i)} 18%, transparent)` }} />
      ))}
      {!boxes.length && <LayoutDashboard className="absolute top-1/2 left-1/2 size-4 -translate-x-1/2 -translate-y-1/2 text-fg-3" />}
    </span>
  )
}

/**
 * The param control: a preview + "Draw boxes"; the editor in a dialog. `values` = every param (the aspect, the exact
 * size, and for editors the pictures the boxes go on — `sourceKey`).
 */
export function LayoutField({ value, onChange, mode, values, sourceKey, label = 'Layout boxes', help }: { value: unknown; onChange: (v: LayoutBox[]) => void; mode: LayoutMode; values?: Record<string, unknown>; sourceKey?: string; label?: string; help?: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const boxes = useMemo(() => normalizeBoxes(value), [value])
  const src = sourceKey ? values?.[sourceKey] : undefined
  const backdrop = Array.isArray(src) ? (src.find((x) => typeof x === 'string') as ID | undefined) : typeof src === 'string' ? src : undefined
  const asset = useDoc('assets', backdrop)
  const aspect = layoutAspect(values, asset ?? undefined)
  const needsPicture = mode === 'edit' && !backdrop
  const said = boxes.filter((b) => b.desc.trim() || b.text?.trim()).length
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-3">
        <Preview boxes={boxes} aspect={aspect} backdrop={backdrop} />
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-medium text-fg-2">{label}</div>
          <div className="text-[11px] leading-snug text-fg-3">
            {needsPicture ? 'Add the picture to edit first.' : boxes.length ? `${boxes.length} ${boxes.length === 1 ? 'box' : 'boxes'}${said < boxes.length ? ` · ${boxes.length - said} without words (left out)` : ''}` : (help ?? 'Draw where things go.')}
          </div>
        </div>
        <Button size="sm" variant="secondary" disabled={needsPicture} icon={<LayoutDashboard className="size-3.5" />} onClick={() => setOpen(true)}>
          {boxes.length ? 'Edit boxes' : 'Draw boxes'}
        </Button>
      </div>
      <LayoutDialog open={open} onOpenChange={setOpen} value={boxes} onChange={onChange} mode={mode} aspect={aspect} backdrop={backdrop} />
    </div>
  )
}

/**
 * The layout editor in its dialog (Cancel / Use): the boxes drawn over the picture to edit or on the canvas's shape.
 * Generate's `LayoutField` and the Infinite Canvas's Layout pill open it.
 */
export function LayoutDialog({ open, onOpenChange, value, onChange, mode, aspect, backdrop }: { open: boolean; onOpenChange: (v: boolean) => void; value: LayoutBox[]; onChange: (v: LayoutBox[]) => void; mode: LayoutMode; aspect: number; backdrop?: ID }): React.JSX.Element {
  const [draft, setDraft] = useState<LayoutBox[]>(value)
  useEffect(() => {
    if (open) setDraft(value)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      width={980}
      title={mode === 'edit' ? 'Boxes to change' : 'Layout'}
      description={mode === 'edit' ? 'Draw a box around each part to change and say what it becomes.' : 'Draw where things and words go, and say what each box holds.'}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => (onChange(draft.filter((b) => b.w > 0.005 && b.h > 0.005)), onOpenChange(false))}>
            Use {draft.length ? `${draft.length} ${draft.length === 1 ? 'box' : 'boxes'}` : 'no boxes'}
          </Button>
        </>
      }
    >
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.2, ease }} className="px-5 pb-4">
        {open && <LayoutEditor value={draft} onChange={setDraft} aspect={aspect} backdrop={backdrop} mode={mode} />}
      </motion.div>
    </Dialog>
  )
}
