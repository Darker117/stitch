// The DAW's top bar, under the music studio's header (on phones, which have no header there, a back button): the
// project pill (⋯ menu), undo/redo, the transport on a clay rail (metronome, rewind, record, a lit play button,
// loop), follow + time + bars in a milled readout, BPM and time signature, Export and Library.
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { AlertCircle, ArrowRightToLine, ChevronLeft, Clock, Copy, FileDown, FolderOpen, History, Library, Metronome, MoreHorizontal, Pause, Pencil, Play, Plus, Redo2, Repeat, Rewind, Settings, Share2, SlidersVertical, Undo2, Upload } from 'lucide-react'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import { Menu, MenuItem, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { useDaw } from './store'
import { engine } from './engine'
import { formatBars, formatClock } from './model'
import { useCompact } from '@/lib/platform'
import { Pill, Tip, Well } from './controls'
import { setUi, useDawUi } from './ui'
import { duplicateProject, importProject, setBpm, setTimeSignature, shareProject, toggleLoop } from './actions'
import { newDawProject } from './open'
import { Spinner } from '@/components/ui/misc'

function TBtn({ label, keys, onClick, active, children, learn, className, disabled }: { label: string; keys?: string; onClick: () => void; active?: boolean; children: React.ReactNode; learn?: string; className?: string; disabled?: boolean }): React.JSX.Element {
  return (
    <Tip label={label} keys={keys} side="bottom">
      <motion.button
        data-learn={learn}
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        whileTap={{ scale: 0.88 }}
        transition={springSnappy}
        onClick={onClick}
        data-on={active || undefined}
        className={cn('clay-ghost grid size-7 place-items-center rounded-full disabled:opacity-35 [&>svg]:size-[15px]', active ? 'glow-accent text-fg' : 'text-fg-2 hover:text-fg', className)}
      >
        {children}
      </motion.button>
    </Tip>
  )
}

/** Time and bars readouts, drawn every frame from the engine clock. */
function Readouts(): React.JSX.Element {
  const time = useRef<HTMLSpanElement>(null)
  const bars = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    let raf = 0
    let last = ''
    const frame = (): void => {
      const s = useDaw.getState()
      const p = s.project
      if (p) {
        const t = engine.isPlaying() ? engine.position() : s.transport.time
        const a = formatClock(t)
        if (a !== last) {
          last = a
          if (time.current) time.current.textContent = a
          if (bars.current) bars.current.textContent = formatBars(p, t)
        }
      }
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [])
  return (
    <>
      <Tip label="Time (minutes:seconds)" side="bottom">
        <span data-learn="time" ref={time} className="w-[76px] text-center font-mono text-[12px] tracking-tight text-fg tabular-nums max-md:w-[70px] max-md:text-[11px]">
          00:00.000
        </span>
      </Tip>
      <Tip label="Position (bar.beat.sixteenth)" side="bottom">
        <span data-learn="bars" ref={bars} className="w-[62px] text-center font-mono text-[12px] tracking-tight text-fg-2 tabular-nums max-md:hidden @max-[1120px]/top:hidden">
          001.1.1
        </span>
      </Tip>
    </>
  )
}

function BpmField(): React.JSX.Element {
  const bpm = useDaw((s) => s.project?.bpm ?? 120)
  const [edit, setEdit] = useState<string | null>(null)
  const commit = (): void => {
    const v = Number(edit)
    if (Number.isFinite(v) && v >= 20 && v <= 400) setBpm(Math.round(v * 100) / 100)
    setEdit(null)
  }
  if (edit !== null)
    return (
      <input
        autoFocus
        value={edit}
        onChange={(e) => setEdit(e.target.value.replace(/[^\d.]/g, ''))}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') setEdit(null)
          e.stopPropagation()
        }}
        className="h-7 w-[62px] rounded-full bg-black/30 px-2 text-center font-mono text-[12px] outline-none ring-1 ring-[color-mix(in_oklab,var(--accent)_60%,transparent)]"
      />
    )
  return (
    <Tip label="Tempo — click to change" side="bottom">
      <button data-learn="bpm" onClick={() => setEdit(String(bpm))} className="h-6 rounded-full px-2 font-mono text-[12px] text-fg transition-colors hover:text-accent">
        {Number.isInteger(bpm) ? bpm : bpm.toFixed(1)} <span className="text-fg-3">BPM</span>
      </button>
    </Tip>
  )
}

const SIGNATURES: [number, number][] = [
  [2, 4],
  [3, 4],
  [4, 4],
  [5, 4],
  [6, 8],
  [7, 8],
  [12, 8]
]

function SigField(): React.JSX.Element {
  const ts = useDaw((s) => s.project?.timeSignature ?? [4, 4])
  return (
    <Menu
      align="end"
      trigger={
        <button data-learn="time-signature" className="h-6 rounded-full px-2 font-mono text-[12px] text-fg transition-colors hover:text-accent">
          {ts[0]}/{ts[1]}
        </button>
      }
      className="min-w-[120px]"
    >
      {SIGNATURES.map((s) => (
        <MenuItem key={s.join('/')} onSelect={() => setTimeSignature(s)} right={s[0] === ts[0] && s[1] === ts[1] ? <span className="size-1.5 rounded-full bg-accent" /> : undefined}>
          <span className="font-mono">
            {s[0]}/{s[1]}
          </span>
        </MenuItem>
      ))}
    </Menu>
  )
}

function ProjectPill(): React.JSX.Element {
  const name = useDaw((s) => s.project?.name ?? '')
  const save = useDaw((s) => s.saveState)
  const navigate = useNavigate()
  const go = (id: string | undefined): void => {
    if (id) navigate(`/studio/music/project/${id}`)
  }
  return (
    <Menu
      align="start"
      trigger={
        <button data-learn="project" className="clay-btn group flex h-9 max-w-[260px] min-w-0 items-center gap-2 rounded-full pr-2 pl-3.5 max-md:max-w-[160px] @max-[1000px]/top:max-w-[170px]">
          <span className="truncate text-[12.5px] font-semibold">{name}</span>
          {save === 'saving' && <Spinner className="size-3 shrink-0" />}
          {save === 'error' && <AlertCircle className="size-3.5 shrink-0 text-danger" />}
          <MoreHorizontal className="size-4 shrink-0 text-fg-3 group-hover:text-fg" />
        </button>
      }
    >
      <MenuItem icon={<Plus />} onSelect={() => void newDawProject().then(go)}>
        New Project
      </MenuItem>
      <MenuItem icon={<FolderOpen />} onSelect={() => setUi({ dialog: 'open' })}>
        Open Project
      </MenuItem>
      <MenuItem icon={<Pencil />} onSelect={() => setUi({ dialog: 'rename' })}>
        Rename
      </MenuItem>
      <MenuItem icon={<Copy />} onSelect={() => void duplicateProject().then(go)}>
        Duplicate Project
      </MenuItem>
      <MenuItem icon={<History />} onSelect={() => setUi({ dialog: 'versions' })}>
        Version History
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<Share2 />} description="A .stitchsong file with every sound it uses" onSelect={() => void shareProject()}>
        Share Project
      </MenuItem>
      <MenuItem icon={<Upload />} onSelect={() => void importProject().then(go)}>
        Import Project…
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<Settings />} hint="Ctrl Shift ," onSelect={() => setUi({ dialog: 'settings' })}>
        Studio Settings
      </MenuItem>
    </Menu>
  )
}

function ExportMenu(): React.JSX.Element {
  const range = useDaw((s) => s.selection.range)
  const open = (kind: 'full' | 'range' | 'multitrack'): void => setUi({ dialog: 'export', exportKind: kind })
  return (
    <Menu
      align="end"
      trigger={
        <button data-learn="export" className="clay-btn flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-medium">
          <Share2 className="size-3.5" />
          <span className="max-md:hidden @max-[1120px]/top:hidden">Export</span>
        </button>
      }
    >
      <MenuItem icon={<FileDown />} onSelect={() => open('full')}>
        Full Song
      </MenuItem>
      <MenuItem icon={<Clock />} disabled={!range || range.end - range.start < 0.01} description={range ? undefined : 'Drag on the ruler to select a range'} onSelect={() => open('range')}>
        Selected Time Range
      </MenuItem>
      <MenuItem icon={<SlidersVertical />} description="One file per track" onSelect={() => open('multitrack')}>
        Multitrack
      </MenuItem>
    </Menu>
  )
}

export function TopBar(): React.JSX.Element {
  const navigate = useNavigate()
  const compact = useCompact()
  const canUndo = useDaw((s) => s.canUndo)
  const canRedo = useDaw((s) => s.canRedo)
  const playing = useDaw((s) => s.transport.playing)
  const recording = useDaw((s) => s.transport.recording)
  const metronome = useDaw((s) => s.transport.metronome)
  const follow = useDaw((s) => s.transport.follow)
  const loopOn = useDaw((s) => !!s.project?.loop?.on)
  const library = useDawUi((s) => s.library)
  const s = useDaw.getState

  return (
    <div className="@container/top flex shrink-0 items-center gap-2 px-3 pt-3 pb-2 @max-[820px]/top:flex-wrap max-md:flex-wrap max-md:gap-1.5 max-md:px-2 max-md:pt-2">
      <div className="flex min-w-0 flex-1 items-center gap-2 max-md:gap-1.5">
        {/* Phones have no music header above the DAW: the way back. */}
        {compact && (
          <Tooltip content="Music studio">
            <button aria-label="Back to the music studio" onClick={() => navigate('/studio/music')} className="clay-ghost grid size-9 shrink-0 place-items-center rounded-full text-fg-2 hover:text-fg">
              <ChevronLeft className="size-4" />
            </button>
          </Tooltip>
        )}
        <ProjectPill />
        <Pill className="max-md:hidden @max-[960px]/top:hidden">
          <TBtn label="Undo" keys="Ctrl Z" learn="undo" disabled={!canUndo} onClick={() => s().undo()}>
            <Undo2 />
          </TBtn>
          <TBtn label="Redo" keys="Ctrl Y" learn="redo" disabled={!canRedo} onClick={() => s().redo()}>
            <Redo2 />
          </TBtn>
        </Pill>
      </div>

      <div className="flex shrink-0 items-center gap-2 @max-[820px]/top:order-last @max-[820px]/top:w-full @max-[820px]/top:justify-center max-md:order-last max-md:w-full max-md:justify-center max-md:gap-1.5">
        <Pill>
          <TBtn label={metronome ? 'Metronome on' : 'Metronome off'} keys="M" learn="metronome" active={metronome} onClick={() => s().setTransport({ metronome: !metronome })} className={metronome ? 'text-accent' : undefined}>
            <Metronome />
          </TBtn>
          <TBtn label="Back to start" keys="Home" learn="rewind" onClick={() => s().seek(0)}>
            <Rewind />
          </TBtn>
          <TBtn label={recording ? 'Stop recording' : 'Record'} keys="R" learn="record" onClick={() => s().toggleRecord()}>
            <span className={cn('block size-3 rounded-full bg-danger transition-transform', recording && 'animate-pulse shadow-[0_0_10px_var(--danger)]')} />
          </TBtn>
          <TBtn label={playing ? 'Pause' : 'Play'} keys="Space" learn="play" onClick={() => (playing ? s().pause() : s().play())} className="clay-accent mx-0.5 size-8 bg-grad text-white hover:text-white before:hidden [&>svg]:size-[14px]">
            {playing ? <Pause className="fill-current" /> : <Play className="ml-px fill-current" />}
          </TBtn>
          <TBtn label={loopOn ? 'Loop on' : 'Loop off'} keys="L" learn="loop" active={loopOn} onClick={toggleLoop} className={loopOn ? 'text-accent' : undefined}>
            <Repeat />
          </TBtn>
        </Pill>
        <Pill className="gap-1">
          <TBtn label={follow ? 'Following the playhead' : 'Not following the playhead'} learn="follow" active={follow} onClick={() => s().setTransport({ follow: !follow })}>
            <ArrowRightToLine />
          </TBtn>
          <Well className="mr-0.5">
            <Readouts />
          </Well>
        </Pill>
      </div>

      <div className="flex min-w-0 flex-1 items-center justify-end gap-2 max-md:flex-none max-md:gap-1.5">
        <Pill className="max-md:hidden">
          <Well>
            <BpmField />
            <span className="h-3 w-px bg-line" />
            <SigField />
          </Well>
        </Pill>
        <ExportMenu />
        <Tip label="Your songs, stems and uploads — drag them onto tracks" side="bottom">
          <button
            data-learn="library"
            aria-pressed={library}
            onClick={() => setUi({ library: !library })}
            data-on={library || undefined}
            className={cn('clay-btn flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-medium', library && 'glow-accent')}
          >
            <Library className="size-3.5" />
            <span className="max-md:hidden @max-[1120px]/top:hidden">Library</span>
          </button>
        </Tip>
      </div>
    </div>
  )
}

