// Essential Sound, the Audio Clip Mixer and the Audio Track Mixer, as in Premiere. Essential Sound tags the selected
// sound clips Dialogue / Music / SFX / Ambience and shows that type's tools (loudness auto-match, repair, clarity,
// creative reverb, ducking) — the engine's `essentialSound.*` commands. The clip mixer shows a fader per sound track
// for the clip under the playhead (`clipMixer.set`); the track mixer shows each track's fader, pan, mute and solo plus
// the Mix (`mixer.setStrip`).
import { useEffect, useState, type ReactNode } from 'react'
import { AudioLines, Music2, Sparkles, Waves, Wind } from 'lucide-react'
import { toTicks, type FilmClip, type FilmTrack } from '@shared/craft'
import { cn } from '@/lib/utils'
import { invoke } from '@/lib/api'
import { Switch } from '@/components/ui/controls'
import { Select } from '@/components/ui/overlay'
import { EmptyState } from '@/components/ui/misc'
import { Button } from '@/components/ui/button'
import { clock } from '../clock'
import { SliderRow } from './controls'
import { Group } from './Lumetri'
import { film, findClip, trackLabel, useFilm } from './store'

type SoundType = 'dialogue' | 'music' | 'sfx' | 'ambience'
const TYPES: { value: SoundType; label: string; icon: ReactNode }[] = [
  { value: 'dialogue', label: 'Dialogue', icon: <AudioLines /> },
  { value: 'music', label: 'Music', icon: <Music2 /> },
  { value: 'sfx', label: 'SFX', icon: <Sparkles /> },
  { value: 'ambience', label: 'Ambience', icon: <Wind /> }
]

interface SoundInfo {
  clips: { clip: number; type: string | null; settings: Record<string, any> | null; volumeDb: number }[]
  eqPresets: string[]
  presets: Record<string, { name: string; builtin: boolean }[]>
}

/** The sound clips Essential Sound works on: the selection's sound (a picture clip's linked sound counts). */
function useSoundClips(): FilmClip[] {
  const doc = useFilm((s) => s.doc)
  const selection = useFilm((s) => s.selection)
  const out: FilmClip[] = []
  for (const id of selection) {
    const f = findClip(doc, id)
    if (!f) continue
    if (f.track.kind === 'audio') out.push(f.clip)
    else if (f.clip.link !== undefined) {
      const l = findClip(doc, f.clip.link)
      if (l?.track.kind === 'audio') out.push(l.clip)
    }
  }
  return [...new Map(out.map((c) => [c.id, c])).values()]
}

export function EssentialSound(): React.JSX.Element {
  const clips = useSoundClips()
  const timelineId = useFilm((s) => s.timelineId)
  const rev = useFilm((s) => s.doc?.rev ?? 0)
  const [info, setInfo] = useState<SoundInfo | null>(null)
  const ids = clips.map((c) => c.id).join(',')
  useEffect(() => {
    if (!timelineId || !ids) return setInfo(null)
    let live = true
    void invoke('film:run', timelineId, [{ id: 'essentialSound.inspect', params: { clips: ids.split(',').map(Number) } }]).then((r) => live && setInfo((r.results[0] as SoundInfo) ?? null))
    return () => {
      live = false
    }
  }, [ids, timelineId, rev])
  if (!clips.length)
    return (
      <div className="grid flex-1 place-items-center p-4">
        <EmptyState icon={<Waves />} title="Select sound clips" body="Tag them Dialogue, Music, SFX or Ambience to get the tools for that kind of sound." />
      </div>
    )
  const first = info?.clips[0]
  const type = (first?.type?.toLowerCase() as SoundType | undefined) ?? undefined
  const s = first?.settings ?? {}
  const sel = clips.map((c) => c.id)
  const set = (key: string, value: unknown, begin?: boolean): void => void film.run([{ id: 'essentialSound.set', params: { clips: sel, key, value, ...(begin ? { begin: true } : {}) } }], { quiet: true })
  const typeName = TYPES.find((t) => t.value === type)?.label ?? ''
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-6">
      <div className="px-2.5 pt-2.5 text-[11px] text-fg-3">{clips.length > 1 ? `${clips.length} clips` : clips[0].name}</div>
      {!type ? (
        <div className="grid grid-cols-2 gap-2 p-2.5">
          {TYPES.map((t) => (
            <button key={t.value} onClick={() => void film.run([{ id: 'essentialSound.setType', params: { clips: sel, type: t.value } }])} className="clay-btn flex h-16 flex-col items-center justify-center gap-1.5 rounded-xl text-[12px] font-semibold text-fg-2 hover:text-fg [&>svg]:size-4">
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2 px-2.5 py-2">
            <span className="glow-accent text-[13px] font-semibold">{typeName}</span>
            <div className="flex-1" />
            <button onClick={() => void film.run([{ id: 'essentialSound.clearType', params: { clips: sel } }])} className="text-[11px] font-semibold tracking-wide text-fg-3 uppercase hover:text-fg">
              Clear Audio Type
            </button>
          </div>
          <div className="px-2.5 pb-2">
            <Select
              size="sm"
              value={String(s.preset ?? '(Default)')}
              onChange={(p) => void film.run([{ id: 'essentialSound.applyPreset', params: { clips: sel, preset: p, type } }])}
              options={(info?.presets[typeName] ?? [{ name: '(Default)', builtin: true }]).map((p) => ({ value: p.name, label: p.name }))}
              className="w-full"
            />
          </div>
          <Group title="Loudness" defaultOpen>
            <p className="pb-1.5 text-[11.5px] text-fg-3">{s.loudness?.measured_lufs != null ? `Measured ${Number(s.loudness.measured_lufs).toFixed(1)} LUFS` : 'Match every clip of this type to one loudness.'}</p>
            <Button size="sm" variant="secondary" onClick={() => void film.run([{ id: 'essentialSound.autoMatch', params: { clips: sel } }])}>
              Auto-Match
            </Button>
          </Group>
          {type === 'dialogue' && (
            <Group title="Repair" on={s.repair?.enabled !== false} onToggle={(v) => set('repair.enabled', v)} defaultOpen>
              <ToggleSlider label="Reduce Noise" on={!!s.repair?.noise?.on} value={Number(s.repair?.noise?.amount ?? 5)} onToggle={(v) => set('repair.noise.on', v)} onValue={(v, b) => set('repair.noise.amount', v, b)} />
              <ToggleSlider label="Reduce Rumble" on={!!s.repair?.rumble?.on} value={Number(s.repair?.rumble?.amount ?? 5)} onToggle={(v) => set('repair.rumble.on', v)} onValue={(v, b) => set('repair.rumble.amount', v, b)} />
              <ToggleSlider label="DeHum" on={!!s.repair?.dehum?.on} value={Number(s.repair?.dehum?.amount ?? 5)} onToggle={(v) => set('repair.dehum.on', v)} onValue={(v, b) => set('repair.dehum.amount', v, b)}>
                <Select size="sm" value={String(s.repair?.hum_hz ?? 60)} onChange={(v) => set('repair.humHz', Number(v))} options={[{ value: '50', label: '50 Hz' }, { value: '60', label: '60 Hz' }]} className="mt-1 w-[96px]" />
              </ToggleSlider>
              <ToggleSlider label="DeEss" on={!!s.repair?.deess?.on} value={Number(s.repair?.deess?.amount ?? 5)} onToggle={(v) => set('repair.deess.on', v)} onValue={(v, b) => set('repair.deess.amount', v, b)} />
              <ToggleSlider label="Reduce Reverb" on={!!s.repair?.reverb?.on} value={Number(s.repair?.reverb?.amount ?? 5)} onToggle={(v) => set('repair.reverb.on', v)} onValue={(v, b) => set('repair.reverb.amount', v, b)} />
            </Group>
          )}
          {type === 'dialogue' && (
            <Group title="Clarity" on={s.clarity?.enabled !== false} onToggle={(v) => set('clarity.enabled', v)}>
              <ToggleSlider label="Dynamics" on={!!s.clarity?.dynamics?.on} value={Number(s.clarity?.dynamics?.amount ?? 5)} onToggle={(v) => set('clarity.dynamics.on', v)} onValue={(v, b) => set('clarity.dynamics.amount', v, b)} />
              <ToggleSlider label="EQ" on={!!s.clarity?.eq?.on} value={Number(s.clarity?.eq?.amount ?? 5)} onToggle={(v) => set('clarity.eq.on', v)} onValue={(v, b) => set('clarity.eq.amount', v, b)}>
                <Select size="sm" value={String(s.clarity?.eq_preset ?? info?.eqPresets[0] ?? '')} onChange={(v) => set('clarity.eqPreset', v)} options={(info?.eqPresets ?? []).map((p) => ({ value: p, label: p }))} className="mt-1 w-full" />
              </ToggleSlider>
              <ToggleSlider label="Enhance Speech" on={!!s.clarity?.enhance?.on} value={Number(s.clarity?.enhance?.amount ?? 10)} onToggle={(v) => set('clarity.enhance.on', v)} onValue={(v, b) => set('clarity.enhance.amount', v, b)} />
            </Group>
          )}
          <Group title="Creative" on={s.creative?.enabled !== false} onToggle={(v) => set('creative.enabled', v)}>
            <ToggleSlider label="Reverb" on={!!s.creative?.reverb?.on} value={Number(s.creative?.reverb?.amount ?? 5)} onToggle={(v) => set('creative.reverb.on', v)} onValue={(v, b) => set('creative.reverb.amount', v, b)} />
            {type === 'music' && <ToggleSlider label="Stereo Width" on={!!s.creative?.width?.on} value={Number(s.creative?.width?.amount ?? 5)} onToggle={(v) => set('creative.width.on', v)} onValue={(v, b) => set('creative.width.amount', v, b)} />}
          </Group>
          {(type === 'music' || type === 'ambience') && (
            <Group title="Ducking" on={!!s.ducking?.enabled} onToggle={(v) => set('ducking.enabled', v)} defaultOpen>
              <p className="pb-1 text-[11.5px] text-fg-3">Lowers this {typeName.toLowerCase()} under Dialogue.</p>
              <SliderRow label="Sensitivity" value={Number(s.ducking?.sensitivity ?? 6)} min={0} max={10} step={0.1} onChange={(v, f) => set('ducking.sensitivity', v, f)} onCommit={(v) => set('ducking.sensitivity', v)} />
              <SliderRow label="Reduce By" value={Number(s.ducking?.reduce_db ?? -15)} min={-50} max={0} step={0.5} unit="dB" onChange={(v, f) => set('ducking.reduceDb', v, f)} onCommit={(v) => set('ducking.reduceDb', v)} />
              <SliderRow label="Fades" value={Number(s.ducking?.fade_s ?? 0.8)} min={0} max={5} step={0.05} decimals={2} unit="s" onChange={(v, f) => set('ducking.fadeS', v, f)} onCommit={(v) => set('ducking.fadeS', v)} />
              <Button size="sm" variant="secondary" className="mt-1" onClick={() => void film.run([{ id: 'essentialSound.generateDucking', params: { clips: sel } }])}>
                Generate Keyframes
              </Button>
            </Group>
          )}
          <Group title="Clip Volume" defaultOpen>
            <SliderRow label="Level" value={Number(s.volume?.level_db ?? first?.volumeDb ?? 0)} min={-60} max={15} step={0.1} unit="dB" defaultValue={0} onChange={(v, f) => set('volume.levelDb', v, f)} onCommit={(v) => set('volume.levelDb', v)} />
            <label className="flex items-center gap-2 py-1 text-[11.5px] text-fg-2">
              <Switch size="sm" checked={!!s.mute} onChange={(v) => set('mute', v)} />
              Mute
            </label>
          </Group>
        </>
      )}
    </div>
  )
}

function ToggleSlider({ label, on, value, onToggle, onValue, children }: { label: string; on: boolean; value: number; onToggle: (v: boolean) => void; onValue: (v: number, begin: boolean) => void; children?: ReactNode }): React.JSX.Element {
  return (
    <div className="py-1">
      <label className="flex items-center gap-2 text-[11.5px] text-fg-2">
        <Switch size="sm" checked={on} onChange={onToggle} />
        {label}
      </label>
      {on && (
        <div className="pl-2">
          <SliderRow label="Amount" value={value} min={0} max={10} step={0.1} onChange={(v, f) => onValue(v, f)} onCommit={(v) => onValue(v, false)} />
          {children}
        </div>
      )}
    </div>
  )
}

// ─── Mixers ──────────────────────────────────────────────────────────────────

/** Audio Clip Mixer: a fader per sound track for the clip under the playhead there. */
export function ClipMixer(): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const [t, setT] = useState(clock.time)
  useEffect(() => clock.onTime((x) => !clock.playing && setT(x)), [])
  useEffect(() => clock.onState(() => setT(clock.time)), [])
  if (!doc) return <div className="flex-1" />
  return (
    <div className="flex min-h-0 flex-1 gap-1.5 overflow-x-auto p-2.5">
      {doc.audio.map((track) => {
        const clip = track.clips.find((c) => t >= c.start && t < c.end)
        return <ClipStrip key={track.id} track={track} label={trackLabel(doc, track)} clip={clip} />
      })}
    </div>
  )
}

function ClipStrip({ track, label, clip }: { track: FilmTrack; label: string; clip?: FilmClip }): React.JSX.Element {
  const level = Number(clip?.effects.find((e) => e.effect === 'volume')?.params.level?.value ?? 0)
  const pan = Number(clip?.effects.find((e) => e.effect === 'panner')?.params.balance?.value ?? 0)
  const set = (effect: 'volume' | 'panner', param: 'level' | 'balance', value: number, begin?: boolean): void => {
    if (!clip) return
    void film.run([{ id: 'clipMixer.set', params: { clip: clip.id, effect, param, value, time: toTicks(clock.time), ...(begin ? { begin: true } : {}) } }], { quiet: true })
  }
  return <Strip label={label} name={clip?.name ?? '—'} disabled={!clip} level={level} pan={pan} muted={track.muted} solo={track.solo} onLevel={(v, b) => set('volume', 'level', v, b)} onPan={(v, b) => set('panner', 'balance', v, b)} />
}

/** Audio Track Mixer: every sound track's fader, pan, mute and solo, and the Mix. */
export function TrackMixer(): React.JSX.Element {
  const timelineId = useFilm((s) => s.timelineId)
  const rev = useFilm((s) => s.doc?.rev ?? 0)
  const [strips, setStrips] = useState<{ id: number; ref: string; name: string; volumeDb: number; pan: number; muted: boolean; solo: boolean; kind: string }[]>([])
  useEffect(() => {
    if (!timelineId) return
    let live = true
    void invoke('film:run', timelineId, [{ id: 'mixer.inspect', params: {} }]).then((r) => {
      const s = (r.results[0] as { strips?: typeof strips; master?: (typeof strips)[number] } | undefined) ?? {}
      if (live) setStrips([...(s.strips ?? []), ...(s.master ? [{ ...s.master, ref: 'Mix', name: 'Mix', kind: 'master' }] : [])])
    })
    return () => {
      live = false
    }
  }, [timelineId, rev])
  const set = (strip: string, patch: Record<string, unknown>): void => void film.run([{ id: 'mixer.setStrip', params: { strip, ...patch } }], { quiet: true })
  return (
    <div className="flex min-h-0 flex-1 gap-1.5 overflow-x-auto p-2.5">
      {strips.map((s) => (
        <Strip
          key={s.id ?? s.ref}
          label={s.ref}
          name={s.name}
          level={s.volumeDb}
          pan={s.pan}
          muted={s.muted}
          solo={s.solo}
          master={s.kind === 'master'}
          onLevel={(v) => set(s.ref, { volumeDb: v })}
          onPan={(v) => set(s.ref, { pan: v })}
          onMute={() => set(s.ref, { muted: !s.muted })}
          onSolo={() => set(s.ref, { solo: !s.solo })}
        />
      ))}
    </div>
  )
}

function Strip({
  label,
  name,
  level,
  pan,
  muted,
  solo,
  disabled,
  master,
  onLevel,
  onPan,
  onMute,
  onSolo
}: {
  label: string
  name: string
  level: number
  pan: number
  muted: boolean
  solo: boolean
  disabled?: boolean
  master?: boolean
  onLevel: (v: number, begin: boolean) => void
  onPan: (v: number, begin: boolean) => void
  onMute?: () => void
  onSolo?: () => void
}): React.JSX.Element {
  const [live, setLive] = useState<number | null>(null)
  const v = live ?? level
  const pct = ((Math.min(15, Math.max(-60, v)) + 60) / 75) * 100
  return (
    <div className={cn('glass flex w-[74px] shrink-0 flex-col items-center gap-2 rounded-xl px-1.5 py-2', disabled && 'opacity-45', master && 'ring-1 ring-[color-mix(in_oklab,var(--accent)_35%,transparent)]')}>
      <span className="text-[10.5px] font-bold text-fg-2">{label}</span>
      <div className="w-full px-1">
        <SliderRow label="Pan" value={pan} min={-100} max={100} step={1} decimals={0} onChange={(x, f) => onPan(x, f)} onCommit={(x) => onPan(x, false)} disabled={disabled} />
      </div>
      <div
        role="slider"
        aria-label={`${label} volume`}
        aria-valuemin={-60}
        aria-valuemax={15}
        aria-valuenow={v}
        aria-orientation="vertical"
        className="relative h-[120px] w-6 cursor-ns-resize touch-none"
        onPointerDown={(e) => {
          if (disabled) return
          e.preventDefault()
          const el = e.currentTarget
          el.setPointerCapture(e.pointerId)
          const at = (y: number): number => {
            const r = el.getBoundingClientRect()
            return Math.round((-60 + (1 - Math.min(1, Math.max(0, (y - r.top) / r.height))) * 75) * 10) / 10
          }
          let last = at(e.clientY)
          setLive(last)
          onLevel(last, true)
          const move = (ev: PointerEvent): void => {
            last = at(ev.clientY)
            setLive(last)
            onLevel(last, false)
          }
          const up = (): void => {
            el.removeEventListener('pointermove', move)
            el.removeEventListener('pointerup', up)
            setLive(null)
          }
          el.addEventListener('pointermove', move)
          el.addEventListener('pointerup', up)
        }}
        onDoubleClick={() => onLevel(0, true)}
      >
        <div className="milled absolute inset-y-0 left-1/2 w-1.5 -translate-x-1/2 rounded-full">
          <div className="absolute inset-x-0 bottom-0 rounded-full bg-[linear-gradient(0deg,var(--accent),var(--accent-2))] shadow-[0_0_10px_-1px_var(--glow)]" style={{ height: `${pct}%` }} />
        </div>
        <div className="absolute left-0 h-px w-full bg-white/30" style={{ bottom: `${(60 / 75) * 100}%` }} />
        <div className="clay-btn absolute left-1/2 h-3 w-5 -translate-x-1/2 translate-y-1/2 rounded-[4px]" style={{ bottom: `${pct}%` }} />
      </div>
      <span className="font-mono text-[10.5px] text-accent tabular-nums">{v <= -60 ? '−∞' : v.toFixed(1)}</span>
      {(onMute || onSolo) && (
        <div className="flex gap-1">
          {onMute && (
            <button aria-pressed={muted} data-on={muted || undefined} onClick={onMute} className={cn('clay-ghost grid size-6 place-items-center rounded-md text-[10px] font-bold', muted ? 'glow-accent' : 'text-fg-3')}>
              M
            </button>
          )}
          {onSolo && (
            <button aria-pressed={solo} data-on={solo || undefined} onClick={onSolo} className={cn('clay-ghost grid size-6 place-items-center rounded-md text-[10px] font-bold', solo ? 'glow-accent' : 'text-fg-3')}>
              S
            </button>
          )}
        </div>
      )}
      <span className="w-full truncate text-center text-[10px] text-fg-3" title={name}>
        {name}
      </span>
    </div>
  )
}
