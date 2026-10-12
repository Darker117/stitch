// The Studio's Edit tab: FilmCraft (ArtCraft's open-source Premiere) as the engine, arranged like Premiere Pro in
// Stitch's own look. Workspaces (Editing, Color, Effects, Audio, Graphics, Captions) rearrange the same panels: the
// upper-left group (Source · Effect Controls · Audio Clip Mixer), the Program monitor, a workspace panel on the right
// (Lumetri Color · Essential Graphics · Essential Sound · Text · Audio Track Mixer), the lower-left group (Project ·
// Library · Effects · Markers · History) and the Timeline with its tools. Gutters resize; the layout is kept per PC.
// Premiere's keyboard shortcuts work while the tab is open.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { motion } from 'motion/react'
import { AudioLines, Captions, Clapperboard, Film, Palette, SlidersHorizontal, Sparkles, Type } from 'lucide-react'
import { toTicks } from '@shared/craft'
import type { ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { rise, stagger } from '@/lib/motion'
import { LiquidGroup } from '@/components/ui/liquid'
import { clock } from '../clock'
import { isEditableTarget } from '../model'
import { useEditor } from '../store'
import { EffectControls } from './EffectControls'
import { FilmDialogs } from './Dialogs'
import { GraphicsPanel } from './Graphics'
import { LumetriPanel } from './Lumetri'
import { FilmProgram } from './Program'
import { EffectsPanel, HistoryPanel, LibraryPanel, MarkersPanel, ProjectPanel } from './Project'
import { ClipMixer, EssentialSound, TrackMixer } from './Sound'
import { SourceMonitor, placeFromSource } from './Source'
import { TextPanel } from './Text'
import { FilmTimeline, TOOL_KEYS, TimelineMenus, openGain, openSpeed, timelineFit } from './Timeline'
import { film, findClip, useFilm, type FilmWorkspace, type LowerTab, type SideTab, type UpperTab } from './store'

const WORKSPACES: { value: FilmWorkspace; label: string; icon: ReactNode }[] = [
  { value: 'editing', label: 'Editing', icon: <Film /> },
  { value: 'color', label: 'Color', icon: <Palette /> },
  { value: 'effects', label: 'Effects', icon: <Sparkles /> },
  { value: 'audio', label: 'Audio', icon: <AudioLines /> },
  { value: 'graphics', label: 'Graphics', icon: <Type /> },
  { value: 'captions', label: 'Captions', icon: <Captions /> }
]

const UPPER: { value: UpperTab; label: string }[] = [
  { value: 'source', label: 'Source' },
  { value: 'effectControls', label: 'Effect Controls' },
  { value: 'clipMixer', label: 'Audio Clip Mixer' }
]
const LOWER: { value: LowerTab; label: string }[] = [
  { value: 'project', label: 'Project' },
  { value: 'library', label: 'Library' },
  { value: 'effects', label: 'Effects' },
  { value: 'markers', label: 'Markers' },
  { value: 'history', label: 'History' }
]
// Short names so the narrow column holds them all (each panel's own header says it in full).
const SIDE: { value: SideTab; label: string }[] = [
  { value: 'lumetri', label: 'Lumetri' },
  { value: 'graphics', label: 'Graphics' },
  { value: 'sound', label: 'Sound' },
  { value: 'text', label: 'Text' },
  { value: 'mixer', label: 'Mixer' }
]

interface Layout {
  left: number
  top: number
  side: number
}
const LAYOUT_KEY = 'stitch.studio.film.layout'
const DEFAULT: Layout = { left: 0.36, top: 0.5, side: 300 }

function loadLayout(): Layout {
  try {
    return { ...DEFAULT, ...(JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') as Partial<Layout>) }
  } catch {
    return DEFAULT
  }
}

export function FilmEditor({ timelineId, exportOpen, onExportClose }: { timelineId: ID; exportOpen: boolean; onExportClose: () => void }): React.JSX.Element {
  const upper = useFilm((s) => s.upper)
  const lower = useFilm((s) => s.lower)
  const side = useFilm((s) => s.side)
  const rootRef = useRef<HTMLDivElement>(null)
  const midRef = useRef<HTMLDivElement>(null)
  const layout = useRef<Layout>(loadLayout())
  const base = useRef<Layout>(layout.current)
  const [resizing, setResizing] = useState(false)

  useEffect(() => {
    void film.open(timelineId)
  }, [timelineId])
  useEffect(() => () => film.close(), [])
  useFilmKeys()

  const vars = (l: Layout): CSSProperties => ({ '--fl': `${l.left * 100}%`, '--ft': `${l.top * 100}%`, '--fs': `${l.side}px` }) as CSSProperties
  const apply = useCallback((l: Layout) => {
    layout.current = l
    const el = rootRef.current
    if (el) for (const [k, v] of Object.entries(vars(l) as Record<string, string>)) el.style.setProperty(k, v)
  }, [])
  const begin = (): void => {
    base.current = layout.current
    setResizing(true)
  }
  const end = (): void => {
    setResizing(false)
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout.current))
    } catch {
      // private window
    }
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <WorkspaceBar />
      <motion.div ref={rootRef} variants={stagger(0.05, 0.02)} initial="initial" animate="animate" className={cn('flex min-h-0 flex-1 px-2 pb-2', resizing && 'select-none')} style={vars(layout.current)}>
        <div ref={midRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Upper row: panel group · Program · workspace panel */}
          <div className="flex min-h-[200px] shrink-0" style={{ height: 'var(--ft)' }}>
            <motion.div variants={rise} className="flex min-w-0 shrink-0" style={{ width: 'calc(var(--fl) - 4px)' }}>
              <PanelGroup tabs={UPPER} value={upper} onChange={(v) => film.set({ upper: v })}>
                {upper === 'source' ? <SourceMonitor /> : upper === 'effectControls' ? <EffectControls /> : <ClipMixer />}
              </PanelGroup>
            </motion.div>
            <Gutter
              dir="x"
              onStart={begin}
              onDrag={(d) => {
                const w = midRef.current!.getBoundingClientRect().width
                apply({ ...layout.current, left: Math.min(0.6, Math.max(0.2, base.current.left + d / Math.max(1, w))) })
              }}
              onEnd={end}
            />
            <motion.div variants={rise} className="flex min-w-0 flex-1">
              <FilmProgram />
            </motion.div>
            <div className={cn('flex shrink-0 overflow-hidden', !resizing && 'transition-[width] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]')} style={{ width: side ? 'calc(var(--fs) + 8px)' : 0 }}>
              <Gutter dir="x" onStart={begin} onDrag={(d) => apply({ ...layout.current, side: Math.min(460, Math.max(250, base.current.side - d)) })} onEnd={end} />
              <motion.div variants={rise} className="flex min-w-0 shrink-0" style={{ width: 'var(--fs)' }}>
                <PanelGroup tabs={SIDE} value={side ?? 'lumetri'} onChange={(v) => film.set({ side: v })} onClose={() => film.set({ side: null })}>
                  {side === 'lumetri' ? <LumetriPanel /> : side === 'graphics' ? <GraphicsPanel /> : side === 'sound' ? <EssentialSound /> : side === 'text' ? <TextPanel /> : side === 'mixer' ? <TrackMixer /> : null}
                </PanelGroup>
              </motion.div>
            </div>
          </div>
          <Gutter
            dir="y"
            onStart={begin}
            onDrag={(d) => {
              const h = midRef.current!.getBoundingClientRect().height
              apply({ ...layout.current, top: Math.min(0.72, Math.max(0.28, base.current.top + d / Math.max(1, h))) })
            }}
            onEnd={end}
          />
          {/* Lower row: panel group · Timeline */}
          <div className="flex min-h-0 flex-1">
            <motion.div variants={rise} className="flex min-w-0 shrink-0" style={{ width: 'calc(var(--fl) * 0.78 - 4px)' }}>
              <PanelGroup tabs={LOWER} value={lower} onChange={(v) => film.set({ lower: v })}>
                {lower === 'project' ? <ProjectPanel /> : lower === 'library' ? <LibraryPanel /> : lower === 'effects' ? <EffectsPanel /> : lower === 'markers' ? <MarkersPanel /> : <HistoryPanel />}
              </PanelGroup>
            </motion.div>
            <div className="w-2 shrink-0" />
            <motion.section variants={rise} className="flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-[14px] border border-line bg-white/[0.02]">
              <FilmTimeline />
            </motion.section>
          </div>
        </div>
      </motion.div>
      <TimelineMenus />
      <FilmDialogs exportOpen={exportOpen} onExportClose={onExportClose} />
    </div>
  )
}

function WorkspaceBar(): React.JSX.Element {
  const ws = useFilm((s) => s.workspace)
  const side = useFilm((s) => s.side)
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 px-3">
      <LiquidGroup active={ws} round={8} surface="clay" lift className="milled flex items-center gap-0.5 rounded-xl p-1">
        {WORKSPACES.map((w) => (
          <button
            key={w.value}
            role="tab"
            aria-selected={ws === w.value}
            data-liquid={w.value}
            onClick={() => film.setWorkspace(w.value)}
            className={cn('relative flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-semibold transition-colors [&>svg]:size-3.5', ws === w.value ? 'glow-accent' : 'text-fg-3 hover:text-fg-2')}
          >
            {w.icon}
            {w.label}
          </button>
        ))}
      </LiquidGroup>
      <div className="flex-1" />
      {!side && (
        <button onClick={() => film.set({ side: 'lumetri' })} className="clay-ghost flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium text-fg-3 hover:text-fg">
          <SlidersHorizontal className="size-3.5" /> Panels
        </button>
      )}
      <span className="flex items-center gap-1.5 text-[11px] text-fg-3" title="The Edit tab runs on FilmCraft, ArtCraft's open-source editor">
        <Clapperboard className="size-3.5" /> FilmCraft
      </span>
    </div>
  )
}

/** A Premiere panel group: tabs along its top, one panel showing. */
function PanelGroup<T extends string>({ tabs, value, onChange, onClose, children }: { tabs: { value: T; label: string }[]; value: T; onChange: (v: T) => void; onClose?: () => void; children: ReactNode }): React.JSX.Element {
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-line bg-white/[0.02]">
      <header className="flex h-9 shrink-0 items-center border-b border-line pr-1 pl-1.5">
        <LiquidGroup active={value} round={7} surface="bg-white/[0.07]" rim="stroke-[color-mix(in_oklab,var(--accent)_40%,transparent)]" className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {tabs.map((t) => (
            <button
              key={t.value}
              role="tab"
              aria-selected={value === t.value}
              data-liquid={t.value}
              onClick={() => onChange(t.value)}
              className={cn('relative h-6.5 shrink-0 rounded-md px-2 text-[11.5px] font-semibold whitespace-nowrap transition-colors', value === t.value ? 'glow-accent' : 'text-fg-3 hover:text-fg-2')}
            >
              {t.label}
            </button>
          ))}
        </LiquidGroup>
        <div className="flex-1" />
        {onClose && (
          <button aria-label="Close panel" title="Close panel" onClick={onClose} className="grid size-6 place-items-center rounded-md text-fg-3 hover:text-fg">
            ×
          </button>
        )}
      </header>
      {children}
    </section>
  )
}

function Gutter({ dir, onStart, onDrag, onEnd }: { dir: 'x' | 'y'; onStart: () => void; onDrag: (d: number) => void; onEnd: () => void }): React.JSX.Element {
  const [active, setActive] = useState(false)
  return (
    <div
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        const p0 = dir === 'x' ? e.clientX : e.clientY
        onStart()
        setActive(true)
        document.body.style.cursor = dir === 'x' ? 'col-resize' : 'row-resize'
        const move = (ev: PointerEvent): void => onDrag((dir === 'x' ? ev.clientX : ev.clientY) - p0)
        const up = (): void => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          document.body.style.cursor = ''
          setActive(false)
          onEnd()
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }}
      className={cn('group/split relative z-10 shrink-0', dir === 'x' ? 'w-2 cursor-col-resize' : 'h-2 cursor-row-resize')}
    >
      <div
        className={cn(
          'absolute rounded-full transition-[opacity,transform] duration-200',
          dir === 'x' ? 'inset-y-6 left-1/2 w-[2px] -translate-x-1/2' : 'inset-x-10 top-1/2 h-[2px] -translate-y-1/2',
          active ? 'bg-accent opacity-100' : 'bg-white/30 opacity-0 group-hover/split:opacity-70'
        )}
      />
    </div>
  )
}

// ─── Keyboard (Premiere's defaults) ─────────────────────────────────────────

/** Edit points on any track (clip starts and ends), sorted. */
function editPoints(): number[] {
  const doc = useFilm.getState().doc
  if (!doc) return []
  const pts = new Set<number>([0])
  for (const t of [...doc.video, ...doc.audio]) for (const c of t.clips) (pts.add(c.start), pts.add(c.end))
  return [...pts].sort((a, b) => a - b)
}

function useFilmKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (useEditor.getState().tab !== 'edit') return
      if (isEditableTarget(e.target) || e.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return
      const s = useFilm.getState()
      if (!s.doc) return
      const mod = e.ctrlKey || e.metaKey
      const k = e.key
      const lower = k.toLowerCase()
      const sel = s.selection
      const at = { id: 'playhead.set', params: { seconds: clock.time } }
      const engineSel = { id: 'timeline.select', params: { clips: sel, add: false, toggle: false } }
      let handled = true
      if (mod) {
        if (lower === 'z') e.shiftKey ? film.redo() : film.undo()
        else if (lower === 'y') film.redo()
        else if (lower === 'k') void film.run([{ id: e.shiftKey ? 'sequence.addEditAllTracks' : 'sequence.addEdit', params: { time: toTicks(clock.time) } }])
        else if (lower === 'd' && sel.length) void film.run([{ id: e.shiftKey ? 'sequence.applyAudioTransition' : 'sequence.applyVideoTransition', params: { clip: sel[0] } }])
        else if (lower === 'a') e.shiftKey ? film.select([]) : film.select([...s.doc.video, ...s.doc.audio].flatMap((t) => t.clips.map((c) => c.id)))
        else if (lower === 'c' && sel.length) void film.run([engineSel, { id: 'edit.copy' }], { quiet: true })
        else if (lower === 'x' && sel.length) void film.run([engineSel, { id: 'edit.cut' }])
        else if (lower === 'v') void film.run([at, { id: e.shiftKey ? 'edit.pasteInsert' : 'edit.paste' }])
        else if (lower === 'l' && sel.length) void film.run([{ id: 'clip.link', params: { clips: sel } }])
        else if (lower === 'r' && sel.length) openSpeed(sel)
        else if (lower === 't') void film.run([{ id: 'graphics.newText', params: { text: 'Your Title', time: toTicks(clock.time), seconds: 5 } }])
        else if (k === '=' || k === '+') film.setZoom(s.zoom * 1.4)
        else if (k === '-') film.setZoom(s.zoom / 1.4)
        else handled = false
        if (handled) e.preventDefault()
        return
      }
      if (e.shiftKey) {
        if (lower === 'i' && s.doc.sequence.markIn !== undefined) (clock.pause(), clock.seek(s.doc.sequence.markIn))
        else if (lower === 'o' && s.doc.sequence.markOut !== undefined) (clock.pause(), clock.seek(s.doc.sequence.markOut))
        else if (k === 'Delete' || k === 'Backspace') sel.length && void film.run([{ id: 'edit.rippleDelete', params: { clips: sel } }])
        else if (lower === 'e' && sel.length) void film.run([{ id: 'clip.enable', params: { clips: sel } }])
        else if (lower === 'd' && sel.length) void film.run([{ id: 'trim.applyDefaultTransition', params: { clips: sel } }])
        else if (k === 'ArrowLeft') clock.step(-5)
        else if (k === 'ArrowRight') clock.step(5)
        else if (k === 'ArrowUp' || k === 'ArrowDown') jumpEdit(k === 'ArrowUp' ? -1 : 1)
        else handled = false
        if (handled) e.preventDefault()
        return
      }
      if (e.altKey) return
      switch (k) {
        case ' ':
          ;(document.activeElement as HTMLElement | null)?.blur?.()
          clock.toggle()
          break
        case 'j':
        case 'J':
          clock.shuttle(-1)
          break
        case 'k':
        case 'K':
          clock.pause()
          break
        case 'l':
        case 'L':
          clock.shuttle(1)
          break
        case 'ArrowLeft':
          clock.step(-1)
          break
        case 'ArrowRight':
          clock.step(1)
          break
        case 'ArrowUp':
          jumpEdit(-1)
          break
        case 'ArrowDown':
          jumpEdit(1)
          break
        case 'Home':
          clock.pause()
          clock.seek(0)
          break
        case 'End':
          clock.pause()
          clock.seek(clock.end)
          break
        case 'i':
        case 'I':
          void film.run([{ id: 'markers.markIn', params: { time: toTicks(clock.time), target: 'program' } }], { quiet: true })
          break
        case 'o':
        case 'O':
          void film.run([{ id: 'markers.markOut', params: { time: toTicks(clock.time), target: 'program' } }], { quiet: true })
          break
        case 'x':
        case 'X':
          if (sel.length) {
            const c = findClip(s.doc, sel[0])?.clip
            if (c) void film.run([{ id: 'markers.markIn', params: { time: toTicks(c.start), target: 'program' } }, { id: 'markers.markOut', params: { time: toTicks(c.end), target: 'program' } }], { quiet: true })
          }
          break
        case 'm':
        case 'M':
          void film.run([{ id: 'markers.add', params: { target: 'program', time: toTicks(clock.time) } }], { quiet: true })
          break
        case 'q':
        case 'Q':
          void film.run([at, { id: 'trim.ripplePrevious' }])
          break
        case 'w':
        case 'W':
          void film.run([at, { id: 'trim.rippleNext' }])
          break
        case 'e':
        case 'E':
          void film.run([at, engineSel, { id: 'trim.extendToPlayhead' }])
          break
        case 'd':
        case 'D': {
          const ids = [...s.doc.video, ...s.doc.audio].flatMap((t) => t.clips.filter((c) => clock.time >= c.start && clock.time < c.end).map((c) => c.id))
          film.select(ids)
          break
        }
        case ';':
          void film.run([{ id: 'sequence.lift' }])
          break
        case "'":
          void film.run([{ id: 'sequence.extract' }])
          break
        case ',':
          placeFromSource(true)
          break
        case '.':
          placeFromSource(false)
          break
        case 's':
        case 'S':
          film.set({ snapping: !s.snapping })
          break
        case '\\':
          timelineFit.current()
          break
        case '=':
        case '+':
          film.setZoom(s.zoom * 1.4)
          break
        case '-':
          film.setZoom(s.zoom / 1.4)
          break
        case 'Delete':
        case 'Backspace':
          if (s.transition !== null) void film.run([{ id: 'sequence.removeTransition', params: { transitions: [s.transition] } }])
          else if (s.captionSel.length) void film.run([{ id: 'captions.delete', params: { captions: s.captionSel } }])
          else if (sel.length) void film.run([{ id: 'edit.clear', params: { clips: sel } }])
          break
        case 'g':
        case 'G':
          if (sel.length) openGain(sel)
          break
        case 'Escape':
          film.select([])
          useFilm.setState({ captionSel: [], transition: null })
          break
        default: {
          const tool = TOOL_KEYS[lower]
          if (tool) film.set({ tool })
          else handled = false
        }
      }
      if (handled) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

function jumpEdit(dir: -1 | 1): void {
  const pts = editPoints()
  const t = clock.time
  const next = dir < 0 ? [...pts].reverse().find((p) => p < t - 1e-3) : pts.find((p) => p > t + 1e-3)
  if (next !== undefined) {
    clock.pause()
    clock.seek(next)
  }
}
