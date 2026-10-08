// Track headers in the app's clay: a tile with the track's kind lit in its colour (the track menu on hover), name,
// mute / solo / automation as clay toggles, the volume well lit in the track's colour, the pan knob, a glowing
// colour edge, resize edge; the Main bus header, and "+ Add new track".
import { memo, useEffect, useRef, useState } from 'react'
import { AudioLines, ChevronDown, Circle, FileAudio, FileMusic, MoreHorizontal, Piano, Plus, Scissors, Volume2, VolumeX } from 'lucide-react'
import type { DawTrack } from '@shared/music'
import type { ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { invoke } from '@/lib/api'
import { useCollection } from '@/stores/db'
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { instruments } from './fx/registry'
import { useDaw } from './store'
import { useDawUi, setUi, TRACK_MAX_H, TRACK_MIN_H, TRACK_H, MASTER_H } from './ui'
import { TRACK_SWATCHES } from './model'
import { duplicateTrack, getStems, moveTrack, pickAndImport, setTrack, songOfTrack, toggleArm, toggleMute, toggleSolo, useStemRuns } from './actions'
import { PanKnob, StereoMeter, Tip, VolumeSlider } from './controls'
import { autoTargets } from './lanes'
import { Spinner } from '@/components/ui/misc'
import { lighten } from './clip'

const headerBg = 'bg-[color-mix(in_oklab,var(--panel-solid),white_1.5%)]'
const headerSel = 'bg-[color-mix(in_oklab,var(--panel-solid),var(--accent)_7%)]'

function RoundToggle({ active, label, onClick, children, learn, tone = 'plain' }: { active?: boolean; label: string; onClick: () => void; children: React.ReactNode; learn?: string; tone?: 'plain' | 'accent' | 'white' }): React.JSX.Element {
  return (
    <Tip label={label}>
      <button
        data-learn={learn}
        aria-label={label}
        aria-pressed={active}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          onClick()
        }}
        data-on={active || undefined}
        className={cn(
          'clay-ghost grid size-6 shrink-0 place-items-center rounded-lg text-[11px] font-bold [&>svg]:size-3.5',
          active ? (tone === 'plain' ? 'text-danger' : 'glow-accent text-fg') : 'text-fg-3 hover:text-fg'
        )}
      >
        {children}
      </button>
    </Tip>
  )
}

/** "A" + ▾: show the lane, and pick which parameter it draws. */
function AutoControl({ owner, track, open }: { owner: ID | 'master'; track: { volume: number; pan?: number; effects: DawTrack['effects']; automation: DawTrack['automation'] }; open: boolean }): React.JSX.Element {
  const target = useDawUi((s) => s.laneTarget[owner] ?? 'volume')
  const toggle = (): void => setUi({ laneOpen: { ...useDawUi.getState().laneOpen, [owner]: !open } })
  const drawn = new Set(track.automation.filter((a) => a.points.length).map((a) => a.target))
  return (
    <div className="flex items-center" data-learn="track-automation">
      <RoundToggle active={open} tone="white" label="Automation lane (Shift A)" onClick={toggle}>
        A
      </RoundToggle>
      <Menu
        align="end"
        trigger={
          <button onPointerDown={(e) => e.stopPropagation()} aria-label="Automation parameter" className="grid h-6 w-4 place-items-center rounded text-fg-3 hover:text-fg">
            <ChevronDown className="size-3" />
          </button>
        }
      >
        <MenuLabel>Automate</MenuLabel>
        {autoTargets(track).map((t) => (
          <MenuItem
            key={t.target}
            onSelect={() => setUi({ laneTarget: { ...useDawUi.getState().laneTarget, [owner]: t.target }, laneOpen: { ...useDawUi.getState().laneOpen, [owner]: true } })}
            right={t.target === target ? <span className="size-1.5 rounded-full bg-accent" /> : drawn.has(t.target) ? <span className="text-[10px] text-fg-3">drawn</span> : undefined}
          >
            {t.label}
          </MenuItem>
        ))}
        {track.effects.length === 0 && <div className="px-2.5 pt-1 pb-2 text-[11px] text-fg-3">Add effects to automate their knobs.</div>}
      </Menu>
    </div>
  )
}

function NameField({ track, compact }: { track: DawTrack; compact: boolean }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [v, setV] = useState(track.name)
  useEffect(() => setV(track.name), [track.name])
  if (editing)
    return (
      <input
        autoFocus
        value={v}
        onPointerDown={(e) => e.stopPropagation()}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => {
          setEditing(false)
          if (v.trim() && v !== track.name) setTrack(track.id, { name: v.trim() }, 'rename-track')
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') {
            setV(track.name)
            setEditing(false)
          }
          e.stopPropagation()
        }}
        className="h-6 min-w-0 flex-1 rounded-md border border-line-strong bg-black/30 px-1.5 text-[12px] font-semibold outline-none"
      />
    )
  return (
    <span data-learn="track-name" onDoubleClick={() => setEditing(true)} title="Double-click to rename" className={cn('min-w-0 flex-1 truncate font-semibold text-fg', compact ? 'text-[11.5px]' : 'text-[12.5px]')}>
      {track.name}
    </span>
  )
}

function TrackMenu({ track, index }: { track: DawTrack; index: number }): React.JSX.Element {
  const stemRun = useStemRuns((s) => s[track.id])
  const count = useDaw((s) => s.project?.tracks.length ?? 0)
  const song = track.kind === 'audio' ? songOfTrack(track) : undefined
  const hasAudio = track.kind === 'audio' && track.clips.some((c) => c.assetId)
  const list = instruments.list()
  return (
    <Menu
      align="start"
      trigger={
        <button onPointerDown={(e) => e.stopPropagation()} aria-label="Track menu" className="absolute inset-0 grid place-items-center rounded-lg text-fg-2 opacity-0 transition hover:text-fg group-hover/th:opacity-100 data-[state=open]:opacity-100">
          <MoreHorizontal className="size-3.5" />
        </button>
      }
    >
      <div className="grid grid-cols-7 gap-1.5 px-2.5 pt-2 pb-2">
        {TRACK_SWATCHES.map((c) => (
          <button key={c} aria-label="Track colour" onClick={() => setTrack(track.id, { color: c }, 'color')} className={cn('size-5 rounded-full ring-offset-2 ring-offset-[var(--panel-solid)] transition hover:scale-110', track.color === c && 'ring-2 ring-white/80')} style={{ background: c }} />
        ))}
      </div>
      <MenuSeparator />
      {track.kind === 'audio' && (
        <MenuItem icon={<Circle className={cn(track.armed && 'fill-danger text-danger')} />} onSelect={() => toggleArm(track.id)}>
          {track.armed ? 'Disarm recording' : 'Arm for recording'}
        </MenuItem>
      )}
      <MenuItem onSelect={() => duplicateTrack(track.id)}>Duplicate track</MenuItem>
      <MenuItem disabled={index === 0} onSelect={() => moveTrack(track.id, index - 1)}>
        Move up
      </MenuItem>
      <MenuItem disabled={index === count - 1} onSelect={() => moveTrack(track.id, index + 1)}>
        Move down
      </MenuItem>
      <MenuItem onSelect={() => setTrack(track.id, { height: (track.height ?? TRACK_H) > TRACK_H ? TRACK_H : TRACK_H * 1.8 })}>{(track.height ?? TRACK_H) > TRACK_H ? 'Normal height' : 'Taller'}</MenuItem>
      {track.kind === 'midi' && list.length > 0 && (
        <>
          <MenuSeparator />
          <MenuLabel>Instrument</MenuLabel>
          {list.map((i) => (
            <MenuItem key={i.id} icon={<Piano />} onSelect={() => setTrack(track.id, { instrument: { type: i.id, params: instruments.defaults(i.id) } }, 'instrument')} right={track.instrument?.type === i.id ? <span className="size-1.5 rounded-full bg-accent" /> : undefined}>
              {i.name}
            </MenuItem>
          ))}
        </>
      )}
      {hasAudio && !track.stemOf && (
        <>
          <MenuSeparator />
          <MenuLabel>Get stems{song ? '' : ' from this audio'}</MenuLabel>
          {stemRun ? (
            <MenuItem icon={<Scissors />} danger onSelect={() => void invoke('music:cancelTool', stemRun.id).catch(() => {})}>
              Stop splitting ({Math.round((stemRun.progress ?? 0) * 100)}%)
            </MenuItem>
          ) : (
            <>
              <MenuItem icon={<Scissors />} onSelect={() => void getStems(track.id, 2)}>
                Vocals + instrumental
              </MenuItem>
              <MenuItem icon={<Scissors />} onSelect={() => void getStems(track.id, 4)}>
                4 stems
              </MenuItem>
              <MenuItem icon={<Scissors />} onSelect={() => void getStems(track.id, 6)}>
                6 stems
              </MenuItem>
              <MenuItem icon={<Scissors />} onSelect={() => void getStems(track.id, 'full')}>
                Full (lead / backing vocals)
              </MenuItem>
            </>
          )}
        </>
      )}
      <MenuSeparator />
      <MenuItem danger onSelect={() => useDaw.getState().removeTrack(track.id)}>
        Delete track
      </MenuItem>
    </Menu>
  )
}

/** The in-project "Get stems" button on a song's track (no stems yet). */
function StemsChip({ track }: { track: DawTrack }): React.JSX.Element | null {
  const run = useStemRuns((s) => s[track.id])
  useCollection('songs')
  const hasStems = useDaw((s) => !!s.project?.tracks.some((t) => t.stemOf))
  const song = songOfTrack(track)
  if (!song || hasStems || track.stemOf) return null
  if (song.stems?.length && !run) return null
  const busy = !!run
  const label = run ? (run.activity ?? (run.state === 'installing' ? 'Installing…' : 'Separating…')) : 'Get stems'
  return (
    <button
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => !busy && void getStems(track.id, 6)}
      disabled={busy}
      className="flex h-6 min-w-0 items-center gap-1.5 self-start rounded-full border border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] px-2.5 text-[11px] font-semibold text-fg transition hover:bg-[color-mix(in_oklab,var(--accent)_22%,transparent)] disabled:opacity-80"
    >
      {busy ? <Spinner className="size-3" /> : <Scissors className="size-3" />}
      <span className="truncate">{label}</span>
      {run?.progress !== undefined && <span className="tabular-nums text-fg-3">{Math.round(run.progress * 100)}%</span>}
    </button>
  )
}

/** The track's colour as a soft glowing edge along the header. */
function ColorEdge({ color }: { color: string }): React.JSX.Element {
  return <div className="my-1.5 ml-1 w-[3px] shrink-0 rounded-full" style={{ background: `linear-gradient(180deg, ${lighten(color, 0.15)}, color-mix(in oklab, ${color} 45%, transparent))`, boxShadow: `0 0 8px color-mix(in oklab, ${color} 55%, transparent)` }} />
}

export const TrackHeader = memo(function TrackHeader({ track, index, height, width, selected, laneOpen, compact }: { track: DawTrack; index: number; height: number; width: number; selected: boolean; laneOpen: boolean; compact: boolean }): React.JSX.Element {
  const resizing = useRef<{ y: number; h: number } | null>(null)
  return (
    <div
      data-track-header={track.id}
      className={cn('group/th sticky left-0 z-20 flex shrink-0 border-b border-line transition-colors duration-150', selected ? headerSel : headerBg)}
      style={{ width, height }}
      onPointerDown={() => useDaw.getState().select({ trackId: track.id })}
    >
      <ColorEdge color={track.color} />
      <div className={cn('flex min-w-0 flex-1 flex-col justify-center', compact ? 'gap-1.5 px-2' : 'gap-2 px-3')}>
        <div className="flex min-w-0 items-center gap-1.5">
          {/* The track's kind lit in its colour; on hover, its menu (phones: the colour edge only, the name needs the room). */}
          {!compact && (
            <span title={`Track ${index + 1}`} className="clay relative grid size-6 shrink-0 place-items-center rounded-lg" style={{ color: lighten(track.color, 0.2) }}>
              <span className="grid place-items-center transition-opacity group-hover/th:opacity-0 [&>svg]:size-3.5" style={{ filter: `drop-shadow(0 0 4px color-mix(in oklab, ${track.color} 70%, transparent))` }}>
                {track.kind === 'midi' ? <Piano /> : <AudioLines />}
              </span>
              <TrackMenu track={track} index={index} />
            </span>
          )}
          {track.armed && <span className="size-1.5 shrink-0 rounded-full bg-danger shadow-[0_0_6px_var(--danger)]" />}
          <NameField track={track} compact={compact} />
          <RoundToggle active={track.mute} label={track.mute ? 'Unmute' : 'Mute'} learn="track-mute" onClick={() => toggleMute(track.id)}>
            {track.mute ? <VolumeX /> : <Volume2 />}
          </RoundToggle>
          <RoundToggle active={track.solo} tone="accent" label={track.solo ? 'Unsolo' : 'Solo'} learn="track-solo" onClick={() => toggleSolo(track.id)}>
            S
          </RoundToggle>
          {!compact && <AutoControl owner={track.id} track={track} open={laneOpen} />}
        </div>
        {height >= 64 && (
          <div className="flex items-center gap-2">
            <VolumeSlider value={track.volume} meter={track.id} color={track.color} onChange={(v) => setTrack(track.id, { volume: v }, `vol:${track.id}`)} />
            {!compact && <PanKnob value={track.pan} onChange={(v) => setTrack(track.id, { pan: v }, `pan:${track.id}`)} />}
          </div>
        )}
        {!compact && height >= 104 && <StemsChip track={track} />}
      </div>
      {/* Height */}
      <div
        className="absolute inset-x-0 -bottom-[3px] z-10 h-1.5 cursor-row-resize"
        onPointerDown={(e) => {
          e.stopPropagation()
          ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
          resizing.current = { y: e.clientY, h: height }
          useDaw.getState().beginGesture()
        }}
        onPointerMove={(e) => {
          const r = resizing.current
          if (!r) return
          const h = Math.round(Math.max(TRACK_MIN_H, Math.min(TRACK_MAX_H, r.h + e.clientY - r.y)))
          setTrack(track.id, { height: h })
        }}
        onPointerUp={() => {
          resizing.current = null
          useDaw.getState().endGesture()
        }}
        onDoubleClick={() => setTrack(track.id, { height: undefined })}
      />
    </div>
  )
})

export function MasterHeader({ width, compact }: { width: number; compact: boolean }): React.JSX.Element {
  const master = useDaw((s) => s.project?.master)
  const selected = useDaw((s) => s.selection.trackId === 'master')
  const open = useDawUi((s) => !!s.laneOpen.master)
  if (!master) return <div />
  return (
    <div
      data-learn="master"
      className={cn('flex shrink-0 border-t border-line', selected ? headerSel : headerBg)}
      style={{ width, height: MASTER_H }}
      onPointerDown={() => useDaw.getState().select({ trackId: 'master', clipIds: [] })}
    >
      <div className="my-1.5 ml-1 w-[3px] shrink-0 rounded-full bg-grad shadow-[0_0_8px_color-mix(in_oklab,var(--accent)_55%,transparent)]" />
      <div className={cn('flex min-w-0 flex-1 flex-col justify-center gap-2', compact ? 'px-2' : 'px-3')}>
        <div className="flex items-center gap-1">
          <span className="flex-1 text-[12.5px] font-semibold">Main</span>
          {!compact && <AutoControl owner="master" track={master} open={open} />}
        </div>
        <div className="flex items-center gap-2">
          <VolumeSlider learn="master" value={master.volume} meter="master" onChange={(v) => useDaw.getState().update((d) => void (d.master.volume = v), 'vol:master')} />
          {!compact && <StereoMeter target="master" />}
        </div>
      </div>
    </div>
  )
}

/** + Add new track: audio, MIDI with an instrument, or files. */
export function AddTrackButton({ compact }: { compact: boolean }): React.JSX.Element {
  const list = instruments.list()
  const midi = list.length ? list : [{ id: 'synth', name: 'Synth', description: '' }]
  return (
    <Menu
      align="start"
      trigger={
        <button data-learn="add-track" className="flex h-full w-full items-center justify-center gap-1.5 text-[12px] font-medium text-fg-3 transition-colors hover:bg-white/[0.035] hover:text-fg">
          <Plus className="size-3.5" />
          {compact ? 'Track' : 'Add new track'}
        </button>
      }
    >
      <MenuItem icon={<AudioLines />} description="Record, or drop audio and songs on it" onSelect={() => useDaw.getState().addTrack({ kind: 'audio' })}>
        Audio track
      </MenuItem>
      <MenuSeparator />
      <MenuLabel>MIDI track</MenuLabel>
      {midi.map((i) => (
        <MenuItem key={i.id} icon={<Piano />} onSelect={() => useDaw.getState().addTrack({ kind: 'midi', name: i.name, instrument: { type: i.id, params: instruments.defaults(i.id) } })}>
          {i.name}
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem icon={<FileAudio />} onSelect={() => void pickAndImport()}>
        Audio or MIDI file…
      </MenuItem>
      <MenuItem icon={<FileMusic />} onSelect={() => setUi({ library: true })}>
        From your library…
      </MenuItem>
    </Menu>
  )
}
