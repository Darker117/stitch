// Essential Graphics, as in Premiere: Browse = FilmCraft's motion graphics templates (lower thirds, titles, credits,
// callouts, tickers) placed at the playhead; Edit = the selected graphic's layers (text, shapes) with the Align and
// Transform, Text (font, style, size, alignment, tracking, leading) and Appearance (fill, stroke, background, shadow)
// sections, plus a template's own controls. New Layer makes text or shapes on the selected graphic, or a new one.
import { useEffect, useState } from 'react'
import { AlignCenter, AlignLeft, AlignRight, Circle, Hexagon, LayoutTemplate, Plus, Square, Type } from 'lucide-react'
import { toTicks, type FilmClip } from '@shared/craft'
import { cn } from '@/lib/utils'
import { invoke } from '@/lib/api'
import { Segmented, Switch } from '@/components/ui/controls'
import { Menu, MenuItem, Select } from '@/components/ui/overlay'
import { EmptyState } from '@/components/ui/misc'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { clock } from '../clock'
import { useEngineList } from './catalog'
import { ColorSwatch, SliderRow } from './controls'
import { Group, SubLabel } from './Lumetri'
import { film, primaryClip, useFilm } from './store'

interface Layer {
  layer: number
  kind: 'text' | 'shape' | string
  name: string
  text?: string
  enabled: boolean
  effectIndex: number
  position: number[]
  scale: number
  quad?: number[][]
}

interface Template {
  id: string
  name: string
  category: string
  description?: string
  controls?: { id: string; kind: string; name: string }[]
}

export function GraphicsPanel(): React.JSX.Element {
  const [tab, setTab] = useState<'browse' | 'edit'>('edit')
  const doc = useFilm((s) => s.doc)
  const selection = useFilm((s) => s.selection)
  const picked = primaryClip(doc, selection)
  const graphic = picked?.clip.kind === 'graphic' ? picked.clip : undefined
  useEffect(() => {
    if (graphic) setTab('edit')
  }, [graphic?.id])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-center border-b border-line px-2 py-1.5">
        <Segmented
          size="sm"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'browse', label: 'Browse' },
            { value: 'edit', label: 'Edit' }
          ]}
        />
      </div>
      {tab === 'browse' ? <Browse /> : graphic ? <EditGraphic clip={graphic} /> : <NoGraphic />}
    </div>
  )
}

function NoGraphic(): React.JSX.Element {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
      <EmptyState icon={<Type />} title="No graphic selected" body="Select a title on the timeline, or make one at the playhead." />
      <NewLayerMenu />
    </div>
  )
}

function NewLayerMenu({ clip }: { clip?: FilmClip }): React.JSX.Element {
  const at = (): Record<string, unknown> => (clip ? { clip: clip.id } : { time: toTicks(clock.time), seconds: 5 })
  const sel = (r: Awaited<ReturnType<typeof film.run>>): number[] | undefined => {
    const c = (r?.results[0] as { clip?: number } | undefined)?.clip
    return c !== undefined ? [c] : undefined
  }
  return (
    <Menu
      trigger={
        <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" />}>
          New Layer
        </Button>
      }
    >
      <MenuItem icon={<Type />} onSelect={() => void film.run([{ id: 'graphics.newText', params: { text: 'Your Title', size: 120, ...at() } }], { select: sel })} hint="Ctrl+T">
        Text
      </MenuItem>
      <MenuItem icon={<Type />} onSelect={() => void film.run([{ id: 'graphics.newVerticalText', params: { text: 'Text', ...at() } }], { select: sel })}>
        Vertical Text
      </MenuItem>
      <MenuItem icon={<Square />} onSelect={() => void film.run([{ id: 'graphics.newRectangle', params: { ...at() } }], { select: sel })}>
        Rectangle
      </MenuItem>
      <MenuItem icon={<Circle />} onSelect={() => void film.run([{ id: 'graphics.newEllipse', params: { ...at() } }], { select: sel })}>
        Ellipse
      </MenuItem>
      <MenuItem icon={<Hexagon />} onSelect={() => void film.run([{ id: 'graphics.newPolygon', params: { ...at() } }], { select: sel })}>
        Polygon
      </MenuItem>
    </Menu>
  )
}

function Browse(): React.JSX.Element {
  const list = useEngineList<Template[]>('graphics.template.list')
  const [q, setQ] = useState('')
  const cats = [...new Set((list ?? []).map((t) => t.category))]
  const shown = (list ?? []).filter((t) => !q || `${t.name} ${t.category} ${t.description ?? ''}`.toLowerCase().includes(q.toLowerCase()))
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="p-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search templates" aria-label="Search templates" className="milled-field h-8 w-full rounded-lg px-2.5 text-[12px]" />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {cats.map((c) => (
          <div key={c}>
            <SubLabel>{c}</SubLabel>
            <div className="grid grid-cols-2 gap-2 pt-1">
              {shown
                .filter((t) => t.category === c)
                .map((t) => (
                  <TemplateCard key={t.id} t={t} />
                ))}
            </div>
          </div>
        ))}
        {list && !shown.length && <p className="p-4 text-center text-[12px] text-fg-3">No templates match.</p>}
      </div>
    </div>
  )
}

function TemplateCard({ t }: { t: Template }): React.JSX.Element {
  const timelineId = useFilm((s) => s.timelineId)
  const [thumb, setThumb] = useState<string | null>(null)
  useEffect(() => {
    if (!timelineId) return
    let live = true
    void invoke('film:run', timelineId, [{ id: 'graphics.template.thumbnail', params: { template: t.id, width: 240 } }]).then((r) => {
      const b64 = (r.results[0] as { pngBase64?: string } | undefined)?.pngBase64
      if (live && b64) setThumb(`data:image/png;base64,${b64}`)
    })
    return () => {
      live = false
    }
  }, [t.id, timelineId])
  return (
    <button
      title={t.description ?? t.name}
      onClick={() => void film.run([{ id: 'graphics.template.apply', params: { template: t.id, time: toTicks(clock.time) } }], { select: (r) => ((r.results[0] as { clip?: number })?.clip !== undefined ? [(r.results[0] as { clip: number }).clip] : undefined) })}
      className="group/t clay-btn flex flex-col overflow-hidden rounded-xl text-left"
    >
      <div className="aspect-video w-full bg-black/40">
        {thumb ? <img src={thumb} alt="" className="size-full object-cover" /> : <div className="grid size-full place-items-center text-fg-3"><LayoutTemplate className="size-5" /></div>}
      </div>
      <span className="truncate px-2 py-1.5 text-[11px] font-medium text-fg-2 group-hover/t:text-fg">{t.name}</span>
    </button>
  )
}

function EditGraphic({ clip }: { clip: FilmClip }): React.JSX.Element {
  const timelineId = useFilm((s) => s.timelineId)
  const rev = useFilm((s) => s.doc?.rev ?? 0)
  const [layers, setLayers] = useState<Layer[]>([])
  const [layer, setLayer] = useState(0)
  const fonts = useEngineList<{ family: string; styles: string[] }[]>('fonts.list', { system: true })
  useEffect(() => {
    if (!timelineId) return
    let live = true
    void invoke('film:run', timelineId, [{ id: 'graphics.list', params: { clip: clip.id } }]).then((r) => {
      const l = (r.results[0] as { layers?: Layer[] } | undefined)?.layers ?? []
      if (live) setLayers(l)
    })
    return () => {
      live = false
    }
  }, [clip.id, timelineId, rev])
  const cur = layers.find((l) => l.layer === layer) ?? layers[0]
  const fx = cur ? clip.effects[cur.effectIndex] : undefined
  const v = (p: string): unknown => fx?.params[p]?.value
  const setProps = (props: Record<string, unknown>, g?: 'begin' | 'merge'): void => {
    if (!cur) return
    void film.run([{ id: 'graphics.set', params: { clip: clip.id, layer: cur.layer, props, ...(g === 'begin' ? { begin: true } : g === 'merge' ? { merge: true } : {}) } }], { quiet: true })
  }
  const font = String(v('font') ?? 'Inter')
  const styles = fonts?.find((f) => f.family === font)?.styles ?? ['Regular', 'Bold']
  const align = Number(v('align') ?? 0)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-6">
      <div className="flex items-center gap-2 border-b border-line px-2.5 py-2">
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold">{clip.name}</span>
        <NewLayerMenu clip={clip} />
      </div>
      <div className="flex flex-col gap-0.5 p-2">
        {layers.map((l) => (
          <button
            key={l.layer}
            aria-pressed={cur?.layer === l.layer}
            onClick={() => setLayer(l.layer)}
            className={cn('flex h-8 items-center gap-2 rounded-lg px-2 text-left text-[12px]', cur?.layer === l.layer ? 'clay-btn glow-accent' : 'text-fg-2 hover:bg-white/[0.04]')}
          >
            {l.kind === 'text' ? <Type className="size-3.5" /> : <Square className="size-3.5" />}
            <span className="truncate">{l.name || l.text || `Layer ${l.layer + 1}`}</span>
          </button>
        ))}
      </div>
      {cur && fx && (
        <>
          {cur.kind === 'text' && (
            <div className="px-3 pb-2">
              <Textarea
                aria-label="Text"
                defaultValue={String(v('text') ?? cur.text ?? '')}
                key={`${clip.id}:${cur.layer}:${rev}`}
                onBlur={(e) => e.target.value !== String(v('text') ?? '') && void film.run([{ id: 'graphics.setText', params: { clip: clip.id, layer: cur.layer, text: e.target.value } }], { quiet: true })}
                className="min-h-[56px] text-[13px]"
              />
            </div>
          )}
          <Group title="Align and Transform" defaultOpen>
            <div className="grid grid-cols-6 gap-1 py-1">
              {(['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom'] as const).map((a) => (
                <button key={a} aria-label={`Align ${a}`} title={`Align ${a}`} onClick={() => void film.run([{ id: `graphics.alignFrame.${a}`, params: { clip: clip.id, layers: [cur.layer] } }])} className="clay-btn grid h-7 place-items-center rounded-md text-fg-2 hover:text-fg">
                  <AlignGlyph a={a} />
                </button>
              ))}
            </div>
            <SliderRow label="Position X" value={Number((v('position') as number[] | undefined)?.[0] ?? cur.position[0])} min={-2000} max={4000} step={1} decimals={0} onChange={(x, f) => setProps({ position: [x, Number((v('position') as number[] | undefined)?.[1] ?? cur.position[1])] }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ position: [x, Number((v('position') as number[] | undefined)?.[1] ?? cur.position[1])] })} />
            <SliderRow label="Position Y" value={Number((v('position') as number[] | undefined)?.[1] ?? cur.position[1])} min={-2000} max={4000} step={1} decimals={0} onChange={(y, f) => setProps({ position: [Number((v('position') as number[] | undefined)?.[0] ?? cur.position[0]), y] }, f ? 'begin' : 'merge')} onCommit={(y) => setProps({ position: [Number((v('position') as number[] | undefined)?.[0] ?? cur.position[0]), y] })} />
            <SliderRow label="Scale" value={Number(v('scale') ?? 100)} min={0} max={400} step={0.5} unit="%" defaultValue={100} onChange={(x, f) => setProps({ scale: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ scale: x })} />
            <SliderRow label="Rotation" value={Number(v('rotation') ?? 0)} min={-180} max={180} step={0.5} unit="°" defaultValue={0} onChange={(x, f) => setProps({ rotation: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ rotation: x })} />
            <SliderRow label="Opacity" value={Number(v('opacity') ?? 100)} min={0} max={100} step={0.5} unit="%" defaultValue={100} onChange={(x, f) => setProps({ opacity: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ opacity: x })} />
          </Group>
          {cur.kind === 'text' && (
            <Group title="Text" defaultOpen>
              <div className="flex gap-1.5 py-1">
                <Select size="sm" value={font} onChange={(f) => setProps({ font: f })} options={(fonts ?? [{ family: font, styles: [] }]).map((f) => ({ value: f.family, label: <span style={{ fontFamily: f.family }}>{f.family}</span> }))} className="min-w-0 flex-1" />
                <Select size="sm" value={String(v('font_style') ?? 'Regular')} onChange={(st) => setProps({ font_style: st })} options={styles.map((s) => ({ value: s, label: s }))} className="w-[96px]" />
              </div>
              <SliderRow label="Font Size" value={Number(v('size') ?? 100)} min={1} max={600} step={1} decimals={0} onChange={(x, f) => setProps({ size: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ size: x })} />
              <div className="flex items-center gap-1 py-1">
                {[
                  { i: 0, icon: <AlignLeft /> , name: 'left' },
                  { i: 1, icon: <AlignCenter />, name: 'center' },
                  { i: 2, icon: <AlignRight />, name: 'right' }
                ].map((a) => (
                  <button key={a.i} aria-label={`Align text ${a.name}`} aria-pressed={align === a.i} data-on={align === a.i || undefined} onClick={() => setProps({ align: a.name })} className={cn('clay-ghost grid size-7 place-items-center rounded-md [&>svg]:size-3.5', align === a.i ? 'glow-accent' : 'text-fg-3 hover:text-fg')}>
                    {a.icon}
                  </button>
                ))}
              </div>
              <SliderRow label="Tracking" value={Number(v('tracking') ?? 0)} min={-200} max={1000} step={1} decimals={0} defaultValue={0} onChange={(x, f) => setProps({ tracking: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ tracking: x })} />
              <SliderRow label="Leading" value={Number(v('leading') ?? 0)} min={-200} max={400} step={1} decimals={0} defaultValue={0} onChange={(x, f) => setProps({ leading: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ leading: x })} />
            </Group>
          )}
          <Group title="Appearance" defaultOpen>
            <AppearanceRow label="Fill" on={v('fill') !== false} color={v('fill_color')} onToggle={(on) => setProps({ fill: on })} onColor={(c) => setProps({ fill_color: c })} />
            <AppearanceRow label="Stroke" on={!!v('stroke')} color={v('stroke_color')} onToggle={(on) => setProps({ stroke: on })} onColor={(c) => setProps({ stroke_color: c })}>
              <SliderRow label="Stroke Width" value={Number(v('stroke_width') ?? 4)} min={0} max={100} step={0.5} onChange={(x, f) => setProps({ stroke_width: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ stroke_width: x })} />
            </AppearanceRow>
            <AppearanceRow label="Background" on={!!v('background')} color={v('background_color')} onToggle={(on) => setProps({ background: on })} onColor={(c) => setProps({ background_color: c })}>
              <SliderRow label="Opacity" value={Number(v('background_opacity') ?? 75)} min={0} max={100} step={0.5} unit="%" onChange={(x, f) => setProps({ background_opacity: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ background_opacity: x })} />
              <SliderRow label="Size" value={Number(v('background_size') ?? 12)} min={0} max={200} step={0.5} onChange={(x, f) => setProps({ background_size: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ background_size: x })} />
              <SliderRow label="Corner Radius" value={Number(v('background_radius') ?? 0)} min={0} max={200} step={0.5} onChange={(x, f) => setProps({ background_radius: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ background_radius: x })} />
            </AppearanceRow>
            <AppearanceRow label="Shadow" on={!!v('shadow')} color={v('shadow_color')} onToggle={(on) => setProps({ shadow: on })} onColor={(c) => setProps({ shadow_color: c })}>
              <SliderRow label="Opacity" value={Number(v('shadow_opacity') ?? 75)} min={0} max={100} step={0.5} unit="%" onChange={(x, f) => setProps({ shadow_opacity: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ shadow_opacity: x })} />
              <SliderRow label="Angle" value={Number(v('shadow_angle') ?? 135)} min={0} max={360} step={1} decimals={0} unit="°" onChange={(x, f) => setProps({ shadow_angle: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ shadow_angle: x })} />
              <SliderRow label="Distance" value={Number(v('shadow_distance') ?? 10)} min={0} max={200} step={0.5} onChange={(x, f) => setProps({ shadow_distance: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ shadow_distance: x })} />
              <SliderRow label="Blur" value={Number(v('shadow_blur') ?? 40)} min={0} max={300} step={0.5} onChange={(x, f) => setProps({ shadow_blur: x }, f ? 'begin' : 'merge')} onCommit={(x) => setProps({ shadow_blur: x })} />
            </AppearanceRow>
          </Group>
          <Group title="Responsive Design – Time">
            <SliderRow label="Intro (frames)" value={0} min={0} max={240} step={1} decimals={0} onChange={() => undefined} onCommit={(x) => void film.run([{ id: 'graphics.setResponsiveTime', params: { clip: clip.id, introFrames: x } }], { quiet: true })} />
            <SliderRow label="Outro (frames)" value={0} min={0} max={240} step={1} decimals={0} onChange={() => undefined} onCommit={(x) => void film.run([{ id: 'graphics.setResponsiveTime', params: { clip: clip.id, outroFrames: x } }], { quiet: true })} />
            <div className="flex items-center justify-between py-1.5">
              <span className="text-[11.5px] text-fg-2">Roll</span>
              <Select
                size="sm"
                value="off"
                onChange={(m) => void film.run([{ id: 'graphics.setRoll', params: { clip: clip.id, mode: m, startOffScreen: true, endOffScreen: true } }])}
                options={[
                  { value: 'off', label: 'Still' },
                  { value: 'roll', label: 'Roll' },
                  { value: 'crawlLeft', label: 'Crawl Left' },
                  { value: 'crawlRight', label: 'Crawl Right' }
                ]}
                className="w-[120px]"
              />
            </div>
          </Group>
        </>
      )}
    </div>
  )
}

function AppearanceRow({ label, on, color, onToggle, onColor, children }: { label: string; on: boolean; color: unknown; onToggle: (on: boolean) => void; onColor: (hex: string) => void; children?: React.ReactNode }): React.JSX.Element {
  const hex = Array.isArray(color)
    ? `#${(color as number[])
        .slice(0, 3)
        .map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0'))
        .join('')}`
    : typeof color === 'string'
      ? color
      : '#ffffff'
  return (
    <div className="py-1">
      <div className="flex items-center gap-2">
        <Switch size="sm" checked={on} onChange={onToggle} />
        <ColorSwatch label={`${label} colour`} value={hex} onChange={onColor} />
        <span className={cn('text-[11.5px]', on ? 'text-fg-2' : 'text-fg-3')}>{label}</span>
      </div>
      {on && children && <div className="pl-2">{children}</div>}
    </div>
  )
}

function AlignGlyph({ a }: { a: string }): React.JSX.Element {
  const paths: Record<string, string> = {
    left: 'M4 4v16M8 8h10M8 16h6',
    hcenter: 'M12 4v16M6 8h12M8 16h8',
    right: 'M20 4v16M6 8h10M10 16h6',
    top: 'M4 4h16M8 8v10M16 8v6',
    vcenter: 'M4 12h16M8 6v12M16 8v8',
    bottom: 'M4 20h16M8 6v10M16 10v6'
  }
  return (
    <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
      <path d={paths[a]} />
    </svg>
  )
}
