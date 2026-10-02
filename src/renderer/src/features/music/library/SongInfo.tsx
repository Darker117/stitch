// Pieces of a song's details, shared by the details drawer (player "info", Manage → Details) and the song
// page: small song rows, versions (made from / made into), stems + MIDI, the facts and the lyrics.
import { useMemo, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { FileMusic, Layers, Pause, Play } from 'lucide-react'
import type { ID } from '@shared/types'
import type { Song, SongStem } from '@shared/music'
import { musicModel } from '@shared/music'
import { fileUrl, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { db, useCollection, useDoc } from '@/stores/db'
import { playPreview, stopPreview, usePreviewKey } from '@/components/audio'
import { RevealIcon, REVEAL_LABEL } from '@/components/media'
import { useIsPlaying, usePlayer } from '../player/store'
import { Equalizer, SongArt } from './Cover'
import { songDrag, stemDrag } from './drag'
import { SongBadges } from './SongRow'
import { clock, OP_LABEL, playable } from './song-utils'
import { colorFor } from '../daw/model'

/** A compact song line: cover, title, style; click plays, title opens the song page. */
export function MiniSong({
  song,
  right,
  onPlay,
  className,
  sub,
  drag = true
}: {
  song: Song
  right?: ReactNode
  onPlay?: () => void
  className?: string
  sub?: ReactNode
  /** Draggable to the DAW (off inside reorderable lists). */
  drag?: boolean
}): React.JSX.Element {
  const navigate = useNavigate()
  const playing = useIsPlaying(song.id)
  const can = playable(song)
  return (
    <div
      onClick={() => can && (onPlay ? onPlay() : usePlayer.getState().playSong(song.id))}
      {...(drag ? songDrag(song) : {})}
      className={cn('group flex min-w-0 items-center gap-2.5 rounded-xl p-1.5 transition-colors hover:bg-white/[0.05]', className)}
    >
      <SongArt song={song} className="size-10 shrink-0 rounded-lg">
        {can && (
          <span className={cn('absolute inset-0 grid place-items-center bg-black/40 text-white transition-opacity', playing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100')}>
            {playing ? <Equalizer className="h-3" /> : <Play className="size-3.5 fill-current" />}
          </span>
        )}
      </SongArt>
      <div className="min-w-0 flex-1">
        <button
          onClick={(e) => {
            e.stopPropagation()
            navigate(`/studio/music/song/${song.id}`)
          }}
          className={cn('block max-w-full truncate text-left text-[12.5px] font-medium hover:underline', playing && 'text-accent')}
        >
          {song.title || 'Untitled'}
        </button>
        <div className="truncate text-[11px] text-fg-3">{sub ?? (song.style || '—')}</div>
      </div>
      {right}
    </div>
  )
}

function Section({ title, children, action }: { title: ReactNode; children: ReactNode; action?: ReactNode }): React.JSX.Element {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="label-caps">{title}</h4>
        {action}
      </div>
      {children}
    </section>
  )
}

/** Made from (parents) and versions made from it (children). */
export function SongVersions({ song }: { song: Song }): React.JSX.Element | null {
  const all = useCollection('songs')
  const byId = useMemo(() => new Map(all.map((s) => [s.id, s])), [all])
  const parents = (song.parentIds ?? []).map((id) => byId.get(id)).filter((s): s is Song => !!s && !s.trashedAt)
  const children = useMemo(() => all.filter((s) => !s.trashedAt && s.parentIds?.includes(song.id) && s.kind !== 'stem').sort((a, b) => b.createdAt - a.createdAt), [all, song.id])
  if (!parents.length && !children.length) return null
  return (
    <div className="flex flex-col gap-5">
      {parents.length > 0 && (
        <Section title="Made from">
          <div className="flex flex-col">
            {parents.map((p) => (
              <MiniSong key={p.id} song={p} />
            ))}
          </div>
        </Section>
      )}
      {children.length > 0 && (
        <Section title={`Versions · ${children.length}`}>
          <div className="flex flex-col">
            {children.map((c) => (
              <MiniSong key={c.id} song={c} sub={<>{c.op && OP_LABEL[c.op] ? `${OP_LABEL[c.op]} · ` : ''}{c.style || '—'}</>} />
            ))}
          </div>
        </Section>
      )}
    </div>
  )
}

function StemLine({ song, stem }: { song: Song; stem: SongStem }): React.JSX.Element {
  const stemSong = useDoc('songs', stem.songId)
  const asset = useDoc('assets', stem.assetId)
  const key = `stem:${stem.assetId}`
  const previewing = usePreviewKey() === key
  const playing = useIsPlaying(stem.songId ?? '')
  const on = previewing || playing
  const toggle = (): void => {
    if (stemSong && playable(stemSong)) {
      usePlayer.getState().playSong(stemSong.id)
      return
    }
    if (previewing) stopPreview()
    else if (asset) {
      usePlayer.getState().pause()
      void playPreview(fileUrl(asset.path), key)
    }
  }
  return (
    <div {...stemDrag(song, stem)} className="group flex items-center gap-2.5 rounded-xl p-1.5 transition-colors hover:bg-white/[0.05]">
      <button onClick={toggle} className={cn('grid size-8 shrink-0 place-items-center rounded-lg', on ? 'clay-accent bg-grad text-white' : 'clay-btn text-fg-2 hover:text-fg')} aria-label={on ? 'Pause' : 'Play'}>
        {on ? playing ? <Pause className="size-3.5 fill-current" /> : <Equalizer className="h-3" /> : <Play className="ml-px size-3.5 fill-current" />}
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5 truncate text-[12.5px] font-medium">
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: colorFor(stem.label), boxShadow: `0 0 6px ${colorFor(stem.label)}` }} />
          {stem.label}
        </div>
        {asset?.duration ? <div className="text-[11px] text-fg-3 tabular-nums">{clock(asset.duration)}</div> : null}
      </div>
      {asset && (
        <button onClick={() => void invoke('sys:showInFolder', asset.path)} title={REVEAL_LABEL} className="clay-ghost grid size-7 place-items-center rounded-lg text-fg-3 opacity-0 transition-opacity hover:text-fg group-hover:opacity-100 max-md:opacity-100">
          <RevealIcon className="size-3.5" />
        </button>
      )}
    </div>
  )
}

export function SongStems({ song }: { song: Song }): React.JSX.Element | null {
  if (!song.stems?.length && !song.midiPath) return null
  return (
    <Section title={<span className="inline-flex items-center gap-1.5"><Layers className="size-3" /> Stems{song.stems?.length ? ` · ${song.stems.length}` : ''}</span>}>
      <div className="flex flex-col">
        {song.stems?.map((s) => <StemLine key={s.assetId} song={song} stem={s} />)}
        {song.midiPath && (
          <div className="group flex items-center gap-2.5 rounded-xl p-1.5 transition-colors hover:bg-white/[0.05]">
            <span className="milled grid size-8 shrink-0 place-items-center rounded-lg text-fg-2">
              <FileMusic className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1 truncate text-[12.5px] font-medium">MIDI · {song.midiPath.split(/[\\/]/).pop()}</div>
            <button onClick={() => void invoke('sys:showInFolder', song.midiPath!)} title={REVEAL_LABEL} className="clay-ghost grid size-7 place-items-center rounded-lg text-fg-3 hover:text-fg">
              <RevealIcon className="size-3.5" />
            </button>
          </div>
        )}
      </div>
    </Section>
  )
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** Model, how it was made, length, tempo, key, seed, sliders, plays, dates. */
export function SongFacts({ song, className }: { song: Song; className?: string }): React.JSX.Element {
  const ws = useDoc('musicSpaces', song.workspaceId)
  const voice = useDoc('musicVoices', song.voiceId)
  const p = song.params ?? {}
  const pct = (v: unknown): string | undefined => {
    const n = num(v)
    return n === undefined ? undefined : `${Math.round(n <= 1 ? n * 100 : n)}%`
  }
  const rows: [string, ReactNode][] = []
  const add = (k: string, v: ReactNode | undefined | null): void => {
    if (v !== undefined && v !== null && v !== '') rows.push([k, v])
  }
  add('Model', musicModel(song.model)?.label ?? (song.recipeId ? song.recipeId : undefined))
  const made: Record<string, string> = { create: 'Create', upload: 'Upload', stems: 'Stem split', 'studio-export': 'Studio export', cover: 'Cover (of another song)' }
  add('Made by', song.op ? (made[song.op] ?? OP_LABEL[song.op] ?? song.op) : undefined)
  add('Length', song.duration ? clock(song.duration) : undefined)
  const bpm = song.bpm ?? num(p.bpm)
  add('Tempo', bpm ? `${bpm} BPM` : undefined)
  add('Key', song.key ?? (typeof p.key === 'string' ? p.key : undefined))
  add('Time signature', typeof p.timeSignature === 'string' ? `${p.timeSignature}/4` : undefined)
  add('Language', typeof p.language === 'string' ? p.language.toUpperCase() : undefined)
  add('Seed', num(p.seed))
  add('Weirdness', pct(p.weirdness))
  add('Style influence', pct(p.styleInfluence))
  add('Audio influence', pct(p.sourceStrength))
  add('Excluded', song.excludeStyles || (typeof p.negative === 'string' ? p.negative : undefined))
  add('Voice', voice?.name)
  add('Workspace', ws?.name ?? 'My Workspace')
  add('Plays', song.plays || undefined)
  add('Created', new Date(song.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))
  add('Last played', song.playedAt ? new Date(song.playedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : undefined)
  return (
    <dl className={cn('grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[12px]', className)}>
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-fg-3">{k}</dt>
          <dd className="min-w-0 truncate text-right text-fg-2 tabular-nums selectable">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export function SongLyrics({ song, className }: { song: Song; className?: string }): React.JSX.Element | null {
  const text = song.lyrics?.trim()
  if (!text || /^\[instrumental\]$/i.test(text)) return null
  return (
    <div className={cn('selectable text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg-2', className)}>
      {text.split('\n').map((line, i) =>
        /^\s*\[[^\]]+\]\s*$/.test(line) ? (
          <div key={i} className="label-caps mt-3 mb-0.5 first:mt-0">
            {line.trim().slice(1, -1)}
          </div>
        ) : (
          <div key={i}>{line || ' '}</div>
        )
      )}
    </div>
  )
}

/** Title + badges + style, for the drawer and the song page. */
export function SongHeading({ song, big }: { song: Song; big?: boolean }): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <h2 className={cn('display selectable break-words', big ? 'text-[34px] max-md:text-[26px]' : 'text-[19px]')}>{song.title || 'Untitled'}</h2>
      <SongBadges song={song} />
      {song.style && <p className={cn('selectable text-fg-2', big ? 'text-[13.5px]' : 'text-[12px]')}>{song.style}</p>}
    </div>
  )
}

export function songById(id: ID | undefined): Song | undefined {
  return id ? db.get('songs', id) : undefined
}
