// The Studio's Effects tab: EffectCraft (ArtCraft's open-source After Effects) as the engine, arranged like After
// Effects in Stitch's own look — the Tools bar, Project / Effect Controls on the left, the Composition viewer, Effects
// & Presets / Character / Align / Info on the right, and the Timeline below. Each timeline has its own motion project;
// a composition renders into the library (ProRes 4444 with alpha) and drops onto the Edit tab's timeline above the
// picture with "Send to Edit" — Premiere's Dynamic Link, in one click. After Effects' keyboard shortcuts work here.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { motion as m } from 'motion/react'
import { Circle, Hand, MousePointer2, PenTool, RotateCw, Send, Settings2, Square, Star, Type, ZoomIn } from 'lucide-react'
import type { ID } from '@shared/types'
import type { MotionRenderProgress } from '@shared/craft'
import { invoke, on } from '@/lib/api'
import { cn } from '@/lib/utils'
import { rise, stagger } from '@/lib/motion'
import { LiquidGroup } from '@/components/ui/liquid'
import { Dialog, Select, Tooltip } from '@/components/ui/overlay'
import { Button } from '@/components/ui/button'
import { Field, Kbd, ProgressBar } from '@/components/ui/misc'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/controls'
import { toast } from '@/stores/toast'
import { clock } from '../clock'
import { isEditableTarget } from '../model'
import { useEditor } from '../store'
import { CompViewer } from './Viewer'
import { LayerTimeline } from './LayerTimeline'
import { AlignPanel, CharacterPanel, InfoPanel, MotionEffectControls, MotionEffectsPanel, MotionProject } from './Panels'
import { motion, motionClock, useMotion, type LeftTab, type MotionTool, type RightTab } from './store'

const TOOLS: { tool: MotionTool; label: string; key: string; icon: ReactNode }[] = [
  { tool: 'select', label: 'Selection Tool', key: 'V', icon: <MousePointer2 /> },
  { tool: 'hand', label: 'Hand Tool', key: 'H', icon: <Hand /> },
  { tool: 'zoom', label: 'Zoom Tool', key: 'Z', icon: <ZoomIn /> },
  { tool: 'rotate', label: 'Rotation Tool', key: 'W', icon: <RotateCw /> },
  { tool: 'rect', label: 'Rectangle Tool', key: 'Q', icon: <Square /> },
  { tool: 'ellipse', label: 'Ellipse Tool', key: 'Q', icon: <Circle /> },
  { tool: 'star', label: 'Star Tool', key: 'Q', icon: <Star /> },
  { tool: 'pen', label: 'Pen Tool', key: 'G', icon: <PenTool /> },
  { tool: 'type', label: 'Horizontal Type Tool', key: 'Ctrl+T', icon: <Type /> }
]

const LEFT: { value: LeftTab; label: string }[] = [
  { value: 'project', label: 'Project' },
  { value: 'effectControls', label: 'Effect Controls' }
]
const RIGHT: { value: RightTab; label: string }[] = [
  { value: 'effects', label: 'Effects & Presets' },
  { value: 'character', label: 'Character' },
  { value: 'align', label: 'Align' },
  { value: 'info', label: 'Info' }
]

export function MotionEditor({ timelineId, exportOpen, onExportClose }: { timelineId: ID; exportOpen: boolean; onExportClose: () => void }): React.JSX.Element {
  const left = useMotion((s) => s.left)
  const right = useMotion((s) => s.right)
  const [settings, setSettings] = useState(false)
  useEffect(() => {
    void motion.open(timelineId)
  }, [timelineId])
  useEffect(() => () => motion.close(), [])
  useMotionKeys(() => setSettings(true))
  const style = { '--ml': '300px', '--mr': '290px' } as CSSProperties
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" style={style}>
      <ToolsBar onSettings={() => setSettings(true)} />
      <m.div variants={stagger(0.05, 0.02)} initial="initial" animate="animate" className="flex min-h-0 flex-1 flex-col gap-2 px-2 pb-2">
        <div className="flex min-h-[220px] flex-[1.15] gap-2">
          <m.div variants={rise} className="flex w-[var(--ml)] shrink-0">
            <Group tabs={LEFT} value={left} onChange={(v) => motion.set({ left: v })}>
              {left === 'project' ? <MotionProject /> : <MotionEffectControls />}
            </Group>
          </m.div>
          <m.div variants={rise} className="flex min-w-0 flex-1">
            <CompViewer />
          </m.div>
          <m.div variants={rise} className="flex w-[var(--mr)] shrink-0">
            <Group tabs={RIGHT} value={right} onChange={(v) => motion.set({ right: v })}>
              {right === 'effects' ? <MotionEffectsPanel /> : right === 'character' ? <CharacterPanel /> : right === 'align' ? <AlignPanel /> : <InfoPanel />}
            </Group>
          </m.div>
        </div>
        <m.section variants={rise} className="flex min-h-[200px] flex-1 overflow-hidden rounded-[14px] border border-line bg-white/[0.02]">
          <LayerTimeline />
        </m.section>
      </m.div>
      <RenderDialog open={exportOpen} onClose={onExportClose} />
      <CompSettings open={settings} onClose={() => setSettings(false)} />
    </div>
  )
}

function ToolsBar({ onSettings }: { onSettings: () => void }): React.JSX.Element {
  const tool = useMotion((s) => s.tool)
  const doc = useMotion((s) => s.doc)
  const [sending, setSending] = useState(false)
  const comps = doc?.items.filter((i) => i.type === 'Composition') ?? []
  const send = async (): Promise<void> => {
    const id = useMotion.getState().timelineId
    if (!id) return
    setSending(true)
    try {
      await invoke('motion:render', id, { format: 'prores', alpha: true, place: true, at: clock.time })
      toast.success('Sent to Edit', 'Rendered with transparency and placed above the picture at the playhead.')
    } catch (err) {
      toast.error('Couldn’t render the composition', String((err as Error)?.message ?? err))
    } finally {
      setSending(false)
    }
  }
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 px-3">
      <LiquidGroup active={tool} round={8} surface="clay" lift role="toolbar" aria-label="Tools" className="milled flex items-center gap-0.5 rounded-xl p-1">
        {TOOLS.map((t) => (
          <Tooltip key={t.tool} content={<span className="flex items-center gap-2">{t.label} <Kbd>{t.key}</Kbd></span>}>
            <button aria-label={t.label} aria-pressed={tool === t.tool} data-liquid={t.tool} onClick={() => motion.set({ tool: t.tool })} className={cn('relative grid size-7 place-items-center rounded-lg [&>svg]:size-3.5', tool === t.tool ? 'glow-accent' : 'text-fg-3 hover:text-fg-2')}>
              {t.icon}
            </button>
          </Tooltip>
        ))}
      </LiquidGroup>
      <div className="flex-1" />
      {comps.length > 1 && (
        <Select size="sm" value={String(doc?.activeComp ?? '')} onChange={(v) => void motion.run([{ id: 'comp.open', params: { comp: Number(v) } }])} options={comps.map((c) => ({ value: String(c.id), label: c.name }))} className="w-[160px]" />
      )}
      <Button size="sm" variant="ghost" icon={<Settings2 className="size-3.5" />} onClick={onSettings}>
        Composition Settings
      </Button>
      <Button size="sm" variant="secondary" loading={sending} icon={<Send className="size-3.5" />} onClick={() => void send()} disabled={!doc?.comp}>
        Send to Edit
      </Button>
    </div>
  )
}

function Group<T extends string>({ tabs, value, onChange, children }: { tabs: { value: T; label: string }[]; value: T; onChange: (v: T) => void; children: ReactNode }): React.JSX.Element {
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-line bg-white/[0.02]">
      <header className="flex h-9 shrink-0 items-center border-b border-line px-1.5">
        <LiquidGroup active={value} round={7} surface="bg-white/[0.07]" rim="stroke-[color-mix(in_oklab,var(--accent)_40%,transparent)]" className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {tabs.map((t) => (
            <button key={t.value} role="tab" aria-selected={value === t.value} data-liquid={t.value} onClick={() => onChange(t.value)} className={cn('relative h-6.5 shrink-0 rounded-md px-2 text-[11.5px] font-semibold whitespace-nowrap', value === t.value ? 'glow-accent' : 'text-fg-3 hover:text-fg-2')}>
              {t.label}
            </button>
          ))}
        </LiquidGroup>
      </header>
      {children}
    </section>
  )
}

/** Render Queue in one dialog: format, transparency, into the library — and onto the Edit timeline. */
function RenderDialog({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const doc = useMotion((s) => s.doc)
  const timelineId = useMotion((s) => s.timelineId)
  const [format, setFormat] = useState<'prores' | 'webm' | 'h264' | 'hevc' | 'gif'>('prores')
  const [alpha, setAlpha] = useState(true)
  const [place, setPlace] = useState(true)
  const [name, setName] = useState('')
  const [prog, setProg] = useState<MotionRenderProgress | null>(null)
  useEffect(() => {
    if (open) {
      setName(doc?.comp?.name ?? 'Motion')
      setProg(null)
    }
  }, [open])
  useEffect(() => on('motion:render', (p) => p.timelineId === timelineId && setProg(p)), [timelineId])
  const canAlpha = format === 'prores' || format === 'webm'
  const go = async (): Promise<void> => {
    if (!timelineId) return
    try {
      await invoke('motion:render', timelineId, { format, alpha: canAlpha && alpha, name: name.trim() || doc?.comp?.name, place, at: clock.time })
      toast.success(place ? 'Rendered and placed on the Edit timeline' : 'Rendered to your library', name)
      onClose()
    } catch (err) {
      toast.error('Render failed', String((err as Error)?.message ?? err))
    }
  }
  const running = prog?.state === 'running'
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !running && onClose()}
      title="Render Queue"
      description="EffectCraft renders the composition with its own encoders; the file lands in your library."
      width={520}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={running}>
            Cancel
          </Button>
          <Button variant="primary" loading={running} onClick={() => void go()}>
            Render
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Output Module">
          <Select
            value={format}
            onChange={(v) => setFormat(v as typeof format)}
            options={[
              { value: 'prores', label: 'QuickTime · ProRes 4444', hint: 'alpha' },
              { value: 'webm', label: 'WebM · VP9', hint: 'alpha' },
              { value: 'h264', label: 'H.264' },
              { value: 'hevc', label: 'HEVC (H.265)' },
              { value: 'gif', label: 'Animated GIF' }
            ]}
          />
        </Field>
        <label className={cn('flex items-center justify-between gap-3 text-[12.5px]', !canAlpha && 'opacity-45')}>
          <span className="text-fg-2">Channels: RGB + Alpha (keep transparency)</span>
          <Switch checked={canAlpha && alpha} onChange={setAlpha} disabled={!canAlpha} />
        </label>
        <label className="flex items-center justify-between gap-3 text-[12.5px]">
          <span className="text-fg-2">Place it on the Edit timeline at the playhead</span>
          <Switch checked={place} onChange={setPlace} />
        </label>
        {running && <ProgressBar />}
        {prog?.state === 'error' && <span className="text-[11.5px] text-danger">{prog.error}</span>}
      </div>
    </Dialog>
  )
}

function CompSettings({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const comp = useMotion((s) => s.doc?.comp)
  const [v, setV] = useState({ name: '', width: 1920, height: 1080, fps: 24, duration: 5, background: '#000000' })
  useEffect(() => {
    if (open && comp) setV({ name: comp.name, width: comp.width, height: comp.height, fps: comp.fps, duration: comp.duration, background: '#000000' })
  }, [open])
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Composition Settings"
      width={460}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              void motion.run([{ id: 'comp.settings', params: { name: v.name, width: v.width, height: v.height, frameRate: v.fps, duration: v.duration, background: v.background } }])
              onClose()
            }}
          >
            OK
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-4 p-5">
        <div className="col-span-2">
          <Field label="Composition Name">
            <Input value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
          </Field>
        </div>
        <Field label="Width">
          <Input type="number" value={v.width} onChange={(e) => setV({ ...v, width: Number(e.target.value) || v.width })} suffix="px" />
        </Field>
        <Field label="Height">
          <Input type="number" value={v.height} onChange={(e) => setV({ ...v, height: Number(e.target.value) || v.height })} suffix="px" />
        </Field>
        <Field label="Frame Rate">
          <Input type="number" value={v.fps} onChange={(e) => setV({ ...v, fps: Number(e.target.value) || v.fps })} suffix="fps" />
        </Field>
        <Field label="Duration">
          <Input type="number" step={0.5} value={v.duration} onChange={(e) => setV({ ...v, duration: Number(e.target.value) || v.duration })} suffix="s" />
        </Field>
      </div>
    </Dialog>
  )
}

// ─── Keyboard (After Effects' defaults) ─────────────────────────────────────

function useMotionKeys(openSettings: () => void): void {
  const ref = useRef(openSettings)
  ref.current = openSettings
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (useEditor.getState().tab !== 'effects') return
      if (isEditableTarget(e.target) || e.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return
      const s = useMotion.getState()
      if (!s.doc) return
      const mod = e.ctrlKey || e.metaKey
      const k = e.key.toLowerCase()
      const sel = s.selection
      let handled = true
      if (mod) {
        if (k === 'z') e.shiftKey ? motion.redo() : motion.undo()
        else if (k === 'd' && e.shiftKey) void motion.run([{ id: 'edit.splitLayer', params: { layers: sel } }])
        else if (k === 'd') void motion.run([{ id: 'edit.duplicate', params: { layers: sel } }])
        else if (k === 'y' && !e.altKey) void motion.run([{ id: 'layer.newSolid', params: { color: '#202020' } }])
        else if (k === 'k') ref.current()
        else if (k === 't') motion.set({ tool: 'type' })
        else if (k === 'a') motion.select(s.doc.comp?.layers.map((l) => l.id) ?? [])
        else handled = false
      } else if (e.altKey) {
        if (e.key === '[') void motion.run([{ id: 'layer.timing', params: { layers: sel, in: motionClock.time } }])
        else if (e.key === ']') void motion.run([{ id: 'layer.timing', params: { layers: sel, out: motionClock.time } }])
        else handled = false
      } else {
        switch (e.key) {
          case ' ':
            motionClock.toggle()
            break
          case 'Home':
            motionClock.pause()
            motionClock.seek(0)
            break
          case 'End':
            motionClock.pause()
            motionClock.seek(motionClock.end)
            break
          case 'PageUp':
            motionClock.step(e.shiftKey ? -10 : -1)
            break
          case 'PageDown':
            motionClock.step(e.shiftKey ? 10 : 1)
            break
          case 'Delete':
          case 'Backspace':
            if (sel.length) void motion.run([{ id: 'edit.clear', params: { layers: sel } }])
            break
          case '[':
            if (sel.length) void motion.run([{ id: 'layer.timing', params: { layers: sel, op: 'moveInToTime', start: motionClock.time } }])
            break
          case ']':
            if (sel.length) void motion.run([{ id: 'layer.timing', params: { layers: sel, op: 'moveOutToTime', start: motionClock.time } }])
            break
          case 'Escape':
            motion.select([])
            break
          default: {
            // P S R T A: one Transform property; U: what's animated.
            const reveal: Record<string, string> = { p: 'transform/position', s: 'transform/scale', r: 'transform/rotation', t: 'transform/opacity', a: 'transform/anchor', u: 'animated' }
            if (reveal[k] && sel.length) motion.reveal(reveal[k])
            else if (k === 'v') motion.set({ tool: 'select' })
            else if (k === 'h') motion.set({ tool: 'hand' })
            else if (k === 'z') motion.set({ tool: 'zoom' })
            else if (k === 'w') motion.set({ tool: 'rotate' })
            else if (k === 'q') motion.set({ tool: s.tool === 'rect' ? 'ellipse' : s.tool === 'ellipse' ? 'star' : 'rect' })
            else if (k === 'g') motion.set({ tool: 'pen' })
            else if (k === 'j' || k === 'k') void goKey(k === 'j' ? 'time.previousKey' : 'time.nextKey')
            else handled = false
          }
        }
      }
      if (handled) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

/** J / K: the previous / next keyframe or marker — the engine finds it, the current time follows. */
async function goKey(id: 'time.previousKey' | 'time.nextKey'): Promise<void> {
  const r = await motion.run([{ id: 'time.set', params: { time: motionClock.time } }, { id }], { quiet: true })
  const t = useMotion.getState().doc?.time
  if (r && t !== undefined) {
    motionClock.pause()
    motionClock.seek(t)
  }
}
