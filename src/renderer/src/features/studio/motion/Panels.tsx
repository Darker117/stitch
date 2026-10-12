// The Effects tab's panels, as in After Effects: Project (compositions, footage, solids; new composition, footage from
// the library), Effect Controls (the selected layer's effects, every parameter), Effects & Presets (EffectCraft's
// effects by category + text animation presets; double-click applies to the selected layers), Character (font, size,
// fill, stroke, tracking, leading of text layers), Align (centre, fit, flip, reset) and Info.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { AlignCenterHorizontal, ChevronRight, Clapperboard, Film, Folder, Image as ImageIcon, Layers, Plus, RefreshCw, Search, Sparkles, Square, Trash2, Type } from 'lucide-react'
import type { MotionEffectInfo, MotionProp } from '@shared/craft'
import { invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { EmptyState, Spinner } from '@/components/ui/misc'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/overlay'
import { Textarea } from '@/components/ui/input'
import { ColorSwatch, ScrubNumber, SliderRow, toHex } from '../film/controls'
import { Group } from '../film/Lumetri'
import { AssetsPanel } from '../AssetsPanel'
import { timecode } from '../model'
import { motion, motionClock, propAt, useMotion } from './store'

const ITEM_ICON: Record<string, ReactNode> = { Composition: <Clapperboard />, Footage: <Film />, Solid: <Square />, Folder: <Folder />, Image: <ImageIcon /> }

export function MotionProject(): React.JSX.Element {
  const doc = useMotion((s) => s.doc)
  const [lib, setLib] = useState(false)
  if (!doc) return <div className="flex-1" />
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 p-2">
        <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" />} onClick={() => void motion.run([{ id: 'comp.new', params: { name: `Comp ${doc.items.filter((i) => i.type === 'Composition').length + 1}`, width: doc.comp?.width ?? 1920, height: doc.comp?.height ?? 1080, frameRate: doc.comp?.fps ?? 24, duration: 5 } }])}>
          New Composition
        </Button>
        <Button size="sm" variant={lib ? 'primary' : 'ghost'} onClick={() => setLib(!lib)}>
          Library
        </Button>
      </div>
      {lib ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <p className="px-3 pb-1 text-[11px] text-fg-3">Double-click a picture or clip to add it to the composition.</p>
          <AssetsPanel />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {doc.items.map((it) => (
            <button
              key={it.id}
              onDoubleClick={() => it.type === 'Composition' && void motion.run([{ id: 'comp.open', params: { comp: it.id } }])}
              onClick={() => it.type !== 'Composition' && doc.comp && void motion.run([{ id: 'layer.addItem', params: { item: it.id, time: motionClock.time } }])}
              className={cn('flex h-8 w-full items-center gap-2 px-3 text-left text-[12px] hover:bg-white/[0.04]', it.id === doc.activeComp && 'text-accent')}
              title={it.type === 'Composition' ? 'Double-click to open' : 'Click to add to the composition'}
            >
              <span className="grid size-4 shrink-0 place-items-center text-fg-3 [&>svg]:size-3.5">{ITEM_ICON[it.type] ?? <Layers />}</span>
              <span className="min-w-0 flex-1 truncate">{it.name}</span>
              {it.size && <span className="font-mono text-[10.5px] text-fg-3">{it.size[0]}×{it.size[1]}</span>}
              {it.duration !== undefined && <span className="font-mono text-[10.5px] text-fg-3">{timecode(it.duration, Math.round(it.fps ?? 24))}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Effect Controls: the selected layer's effects with every parameter. */
export function MotionEffectControls(): React.JSX.Element {
  const selection = useMotion((s) => s.selection)
  const trees = useMotion((s) => s.trees)
  const doc = useMotion((s) => s.doc)
  const id = selection[0]
  const layer = doc?.comp?.layers.find((l) => l.id === id)
  const effects = propAt(trees[id]?.properties, 'effects')
  if (!layer)
    return (
      <div className="grid flex-1 place-items-center p-4">
        <EmptyState icon={<Sparkles />} title="No layer selected" body="Select a layer to see its effects." />
      </div>
    )
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-6">
      <div className="flex h-8 items-center gap-1.5 border-b border-line px-2.5 text-[11px]">
        <span className="text-fg-3">{doc?.comp?.name} ·</span>
        <span className="truncate font-medium text-fg-2">{layer.name}</span>
      </div>
      {!effects?.children?.length && <p className="p-4 text-center text-[12px] text-fg-3">No effects yet — double-click one in Effects & Presets.</p>}
      {effects?.children?.map((fx) => (
        <Group key={fx.path} title={fx.name} defaultOpen>
          <div className="-mt-1 mb-1 flex justify-end">
            <button onClick={() => void motion.run([{ id: 'layer.select', params: { layers: [id] } }, { id: 'prop.select', params: { layer: id, path: fx.path } }, { id: 'edit.clear', params: {} }])} className="flex items-center gap-1 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase hover:text-danger">
              <Trash2 className="size-3" /> Remove
            </button>
          </div>
          {(fx.children ?? []).map((p) => (
            <ParamField key={p.path} layer={id} p={p} />
          ))}
        </Group>
      ))}
    </div>
  )
}

function ParamField({ layer, p }: { layer: number; p: MotionProp }): React.JSX.Element | null {
  const animated = !!p.keys?.length
  const set = (value: unknown, merge = false): void => void motion.run([...(animated ? [{ id: 'time.set', params: { time: motionClock.time } }] : []), { id: 'prop.set', params: { layer, path: p.path, value, ...(merge ? { merge: true } : {}) } }], { quiet: true })
  if (p.children?.length) return <div className="pl-2">{p.children.map((c) => <ParamField key={c.path} layer={layer} p={c} />)}</div>
  const v = p.value
  if (p.type === 'scalar') return <SliderRow label={p.name} value={Number(v) || 0} min={Math.min(0, Number(v) || 0)} max={Math.max(100, (Number(v) || 0) * 2)} step={0.1} onChange={(x, first) => set(x, !first)} onCommit={(x) => set(x)} />
  if (p.type === 'color')
    return (
      <div className="flex items-center justify-between py-1">
        <span className="text-[11.5px] text-fg-2">{p.name}</span>
        <ColorSwatch label={p.name} value={toHex(v)} onChange={(hex) => set(hex)} />
      </div>
    )
  if (p.type === 'bool')
    return (
      <label className="flex items-center justify-between py-1 text-[11.5px] text-fg-2">
        {p.name}
        <input type="checkbox" checked={!!v} onChange={(e) => set(e.target.checked)} className="accent-[var(--accent)]" />
      </label>
    )
  if ((p.type === 'vec2' || p.type === 'vec3') && Array.isArray(v))
    return (
      <div className="flex items-center justify-between py-1">
        <span className="text-[11.5px] text-fg-2">{p.name}</span>
        <span className="flex gap-0.5">
          {v.map((x, i) => (
            <ScrubNumber key={i} label={`${p.name} ${'XYZ'[i]}`} value={Number(x) || 0} step={1} onChange={(y, first) => set(v.map((z, j) => (j === i ? y : z)), !first)} onCommit={(y) => set(v.map((z, j) => (j === i ? y : z)))} />
          ))}
        </span>
      </div>
    )
  if (p.type === 'enum')
    return (
      <div className="flex items-center justify-between py-1">
        <span className="text-[11.5px] text-fg-2">{p.name}</span>
        <ScrubNumber label={p.name} value={Number(v) || 0} step={1} decimals={0} onChange={(y, first) => set(y, !first)} onCommit={(y) => set(y)} />
      </div>
    )
  return null
}

/** Effects & Presets: every EffectCraft effect by category, and text animation presets. */
export function MotionEffectsPanel(): React.JSX.Element {
  const timelineId = useMotion((s) => s.timelineId)
  const [list, setList] = useState<MotionEffectInfo[] | null>(null)
  const [q, setQ] = useState('')
  const [open, setOpen] = useState<Set<string>>(new Set(['Animation Presets']))
  useEffect(() => {
    if (!timelineId) return
    let live = true
    void invoke('motion:effects', timelineId).then((l) => live && setList(l)).catch(() => live && setList([]))
    return () => {
      live = false
    }
  }, [timelineId])
  const cats = useMemo(() => {
    const m = new Map<string, MotionEffectInfo[]>()
    for (const e of list ?? []) {
      if (q && !`${e.name} ${e.category}`.toLowerCase().includes(q.toLowerCase())) continue
      if (!m.has(e.category)) m.set(e.category, [])
      m.get(e.category)!.push(e)
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [list, q])
  const apply = (effect: string): void => {
    const sel = useMotion.getState().selection
    if (!sel.length) return
    void motion.run(sel.map((layer) => ({ id: 'tool:add_effect', params: { layer, effect } })))
  }
  const preset = (p: string): void => {
    const sel = useMotion.getState().selection
    if (!sel.length) return
    void motion.run(sel.map((layer) => ({ id: 'layer.applyTextPreset', params: { layer, preset: p } })))
  }
  const toggle = (k: string): void => setOpen((s) => (s.has(k) ? new Set([...s].filter((x) => x !== k)) : new Set([...s, k])))
  const TEXT_PRESETS = ['typewriter', 'fadeUpCharacters', 'bounceInWords', 'trackingIn', 'scramble', 'blurIn', 'jitter', 'dropInLines']
  if (!list) return <div className="grid flex-1 place-items-center"><Spinner className="size-6" /></div>
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-3" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search effects" aria-label="Search effects" className="milled-field h-7.5 w-full rounded-lg pr-2 pl-7 text-[12px]" />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-4 text-[12px]">
        {!q && (
          <div>
            <Folder1 name="Animation Presets · Text" open={open.has('Animation Presets')} onToggle={() => toggle('Animation Presets')} />
            {open.has('Animation Presets') &&
              TEXT_PRESETS.map((p) => (
                <button key={p} onDoubleClick={() => preset(p)} className="flex h-7 w-full items-center gap-1.5 pr-2 pl-9 text-left hover:bg-white/[0.04]" title="Double-click to apply to the selected text layers">
                  <Type className="size-3.5 text-fg-3" />
                  {p.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase())}
                </button>
              ))}
          </div>
        )}
        {cats.map(([c, items]) => (
          <div key={c}>
            <Folder1 name={c} open={!!q || open.has(c)} onToggle={() => toggle(c)} />
            {(q || open.has(c)) &&
              items.map((e) => (
                <button key={e.id} onDoubleClick={() => apply(e.id)} className="flex h-7 w-full items-center gap-1.5 pr-2 pl-9 text-left hover:bg-white/[0.04]" title="Double-click to apply to the selected layers">
                  <span className="grid h-4 w-5 shrink-0 place-items-center rounded-[4px] bg-[color-mix(in_oklab,var(--accent)_30%,transparent)] text-[8.5px] font-bold">fx</span>
                  <span className="truncate">{e.name}</span>
                  {e.gpu && <span className="ml-auto text-[9px] font-semibold tracking-wide text-fg-3 uppercase">GPU</span>}
                </button>
              ))}
          </div>
        ))}
      </div>
    </div>
  )
}

function Folder1({ name, open, onToggle }: { name: string; open: boolean; onToggle: () => void }): React.JSX.Element {
  return (
    <button onClick={onToggle} aria-expanded={open} className="flex h-7 w-full items-center gap-1.5 pl-2 text-left text-fg-2 hover:bg-white/[0.03] hover:text-fg">
      <ChevronRight className={cn('size-3 transition-transform duration-200', open && 'rotate-90')} />
      <Folder className="size-3.5 text-fg-3" />
      <span className="truncate">{name}</span>
    </button>
  )
}

interface TextStyle {
  font: string
  style: string
  size: number
  fill: number[]
  stroke: number[]
  strokeWidth: number
  tracking: number
  leading: number
  applyFill: boolean
  applyStroke: boolean
  text: string
}

/** The text layer's TextDocument, read with the After Effects object model (`run_script`). */
async function readStyle(timelineId: string, index: number): Promise<TextStyle | null> {
  const code = `var t = app.project.activeItem.layer(${index}).property("ADBE Text Properties").property("ADBE Text Document").value; JSON.stringify({font: t.fontFamily || t.font, style: t.fontStyle, size: t.fontSize, fill: t.fillColor, stroke: t.strokeColor, strokeWidth: t.strokeWidth, tracking: t.tracking, leading: t.leading, applyFill: t.applyFill, applyStroke: t.applyStroke, text: t.text})`
  const r = await invoke('motion:run', timelineId, [{ id: 'tool:run_script', params: { code, name: 'character' } }]).catch(() => null)
  const out = r?.results[0] as { ok?: boolean; result?: string } | undefined
  try {
    return out?.ok && out.result ? (JSON.parse(out.result) as TextStyle) : null
  } catch {
    return null
  }
}

const hexOf = (c: number[] | undefined): string => toHex([...(c ?? [1, 1, 1]), 1])

/** Character: the selected text layer's type, as it is. */
export function CharacterPanel(): React.JSX.Element {
  const selection = useMotion((s) => s.selection)
  const doc = useMotion((s) => s.doc)
  const timelineId = useMotion((s) => s.timelineId)
  const layer = doc?.comp?.layers.find((l) => l.id === selection[0])
  const [fonts, setFonts] = useState<{ family: string; styles: string[] }[]>([])
  const [st, setSt] = useState<TextStyle | null>(null)
  useEffect(() => {
    if (!timelineId) return
    void invoke('motion:run', timelineId, [{ id: 'tool:list_fonts', params: {} }]).then((r) => {
      const f = r.results[0] as { families?: { family: string; styles: string[] }[] } | { family: string; styles: string[] }[] | undefined
      setFonts(Array.isArray(f) ? f : (f?.families ?? []))
    })
  }, [timelineId])
  useEffect(() => {
    if (!timelineId || !layer || layer.type !== 'Text') return setSt(null)
    let live = true
    void readStyle(timelineId, layer.index).then((x) => live && setSt(x))
    return () => {
      live = false
    }
  }, [timelineId, layer?.id, layer?.index, doc?.rev])
  if (!layer || layer.type !== 'Text')
    return (
      <div className="grid flex-1 place-items-center p-4">
        <EmptyState icon={<Type />} title="Select a text layer" body="Its font, size, colour and spacing show here." />
      </div>
    )
  const set = (p: Record<string, unknown>): void => void motion.run([{ id: 'layer.setText', params: { layer: layer.id, ...p } }], { quiet: true })
  const family = st?.font ?? 'Inter'
  const styles = fonts.find((f) => f.family === family)?.styles ?? ['Regular', 'Bold']
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3">
      <Textarea aria-label="Text" defaultValue={st?.text ?? ''} key={`${layer.id}:${doc?.rev}:${st?.text ?? ''}`} onBlur={(e) => st && e.target.value !== st.text && set({ text: e.target.value })} className="mb-2 min-h-[52px]" />
      <div className="flex gap-1.5 py-1">
        <Select size="sm" value={family} onChange={(f) => set({ font: f })} options={(fonts.some((f) => f.family === family) ? fonts : [{ family, styles: [] }, ...fonts]).map((f) => ({ value: f.family, label: <span style={{ fontFamily: f.family }}>{f.family}</span> }))} className="min-w-0 flex-1" />
        <Select size="sm" value={st?.style ?? 'Regular'} onChange={(x) => set({ style: x })} options={styles.map((x) => ({ value: x, label: x }))} className="w-[96px]" />
      </div>
      {st && (
        <>
          <SliderRow label="Size" value={st.size} min={4} max={600} step={1} decimals={0} unit="px" onChange={() => undefined} onCommit={(v) => set({ size: v })} />
          <SliderRow label="Tracking" value={st.tracking} min={-200} max={1000} step={1} decimals={0} defaultValue={0} onChange={() => undefined} onCommit={(v) => set({ tracking: v })} />
          <SliderRow label="Leading" value={st.leading} min={0} max={800} step={1} decimals={0} onChange={() => undefined} onCommit={(v) => set({ leading: v })} />
          <div className="flex items-center justify-between py-1.5">
            <span className="text-[11.5px] text-fg-2">Fill</span>
            <ColorSwatch label="Fill colour" value={hexOf(st.fill)} onChange={(c) => set({ fill: c, applyFill: true })} />
          </div>
          <div className="flex items-center justify-between py-1.5">
            <span className="text-[11.5px] text-fg-2">Stroke</span>
            <ColorSwatch label="Stroke colour" value={hexOf(st.stroke)} onChange={(c) => set({ stroke: c, applyStroke: true })} />
          </div>
          <SliderRow label="Stroke Width" value={st.applyStroke ? st.strokeWidth : 0} min={0} max={60} step={0.5} onChange={() => undefined} onCommit={(v) => set({ strokeWidth: v, applyStroke: v > 0 })} />
        </>
      )}
    </div>
  )
}

/** Align: the selected layers to the composition. */
export function AlignPanel(): React.JSX.Element {
  const selection = useMotion((s) => s.selection)
  const op = (o: string): void => void motion.run([{ id: 'layer.transform', params: { layers: selection, op: o } }])
  const ops: { op: string; label: string }[] = [
    { op: 'center', label: 'Center in View' },
    { op: 'fit', label: 'Fit to Comp' },
    { op: 'fitWidth', label: 'Fit to Comp Width' },
    { op: 'fitHeight', label: 'Fit to Comp Height' },
    { op: 'flipH', label: 'Flip Horizontal' },
    { op: 'flipV', label: 'Flip Vertical' },
    { op: 'reset', label: 'Reset Transform' }
  ]
  if (!selection.length)
    return (
      <div className="grid flex-1 place-items-center p-4">
        <EmptyState icon={<AlignCenterHorizontal />} title="Select layers" body="Centre, fit or flip them in the composition." />
      </div>
    )
  return (
    <div className="grid grid-cols-2 gap-2 p-3">
      {ops.map((o) => (
        <button key={o.op} onClick={() => op(o.op)} className="clay-btn h-9 rounded-lg px-2 text-[11.5px] font-medium text-fg-2 hover:text-fg">
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function InfoPanel(): React.JSX.Element {
  const doc = useMotion((s) => s.doc)
  const comp = doc?.comp
  return (
    <div className="flex flex-col gap-1.5 p-3 text-[12px]">
      {comp && (
        <>
          <Info label="Composition" value={comp.name} />
          <Info label="Size" value={`${comp.width} × ${comp.height}`} />
          <Info label="Frame rate" value={`${comp.fps} fps`} />
          <Info label="Duration" value={timecode(comp.duration, Math.round(comp.fps))} />
          <Info label="Layers" value={String(comp.layers.length)} />
        </>
      )}
      <div className="label-caps pt-3 text-fg-3">History</div>
      {(doc?.undo ?? []).slice(-12).map((u, i) => (
        <span key={i} className="truncate text-[11.5px] text-fg-2">
          {u}
        </span>
      ))}
      <button onClick={() => void motion.reload()} className="mt-2 flex items-center gap-1 self-start text-[11px] text-fg-3 hover:text-fg">
        <RefreshCw className="size-3" /> Refresh
      </button>
    </div>
  )
}

function Info({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-fg-3">{label}</span>
      <span className="truncate font-medium">{value}</span>
    </div>
  )
}
