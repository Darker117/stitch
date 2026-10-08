// The Library side panel (right): All songs, Liked, Stems and Uploads tiles, workspaces and Studio
// projects. Songs and stems drag onto tracks (or empty space for a new track); + adds at the playhead.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, ChevronLeft, ChevronRight, FileAudio, Music, Pause, Play, Plus, Search, ThumbsUp, X } from 'lucide-react'
import type { Song } from '@shared/music'
import type { ID } from '@shared/types'
import { cn, formatDuration, timeAgo } from '@/lib/utils'
import { ease, springSoft } from '@/lib/motion'
import { fileUrl, thumbUrl } from '@/lib/api'
import { db, useCollection } from '@/stores/db'
import { SearchField } from '@/components/ui/input'
import { playPreview, stopPreview, usePreviewKey } from '@/components/audio'
import { useDaw } from './store'
import { setUi } from './ui'
import { ASSET_DRAG, colorFor, SONG_DRAG, STEM_DRAG } from './model'
import { placeAsset, placeSong } from './actions'
import { clipLook, lighten } from './clip'

type View = { kind: 'home' } | { kind: 'all' | 'liked' | 'stems' | 'uploads'; title: string } | { kind: 'space'; id: ID; title: string }

/**
 * The panel's previews play on the app's shared preview player: the project's Play and the music player pause it (it
 * claims playback), a reopened panel still shows what plays, and closing the panel stops it.
 */
function usePreview(): [string | null, (key: string, path: string | undefined) => void] {
  const current = usePreviewKey()
  const playing = current?.startsWith(PREVIEW) ? current.slice(PREVIEW.length) : null
  const mine = useRef(playing)
  mine.current = playing
  useEffect(
    () => () => {
      if (mine.current) stopPreview()
    },
    []
  )
  const toggle = (key: string, path: string | undefined): void => {
    if (!path) return
    if (playing === key) return stopPreview()
    void playPreview(fileUrl(path), PREVIEW + key)
  }
  return [playing, toggle]
}
const PREVIEW = 'daw-library:'

function Cover({ song, size = 36 }: { song?: Song; size?: number }): React.JSX.Element {
  const cover = song?.coverAssetId ? db.get('assets', song.coverAssetId) : undefined
  return (
    <div className="relative shrink-0 overflow-hidden rounded-lg bg-grad-soft ring-1 ring-white/10" style={{ width: size, height: size }}>
      {cover ? <img src={thumbUrl(cover.path, 96)} alt="" className="size-full object-cover" draggable={false} /> : <Music className="absolute inset-0 m-auto size-4 text-white/60" />}
    </div>
  )
}

interface Row {
  key: string
  title: string
  sub: string
  song?: Song
  assetId: ID
  /** Drag payloads. */
  drag: Record<string, string>
  color?: string
  add: () => void
}

function RowItem({ row, playing, onPlay }: { row: Row; playing: boolean; onPlay: () => void }): React.JSX.Element {
  const path = db.get('assets', row.assetId)?.path
  return (
    <div
      draggable
      onDragStart={(e) => {
        for (const [k, v] of Object.entries(row.drag)) e.dataTransfer.setData(k, v)
        e.dataTransfer.effectAllowed = 'copy'
      }}
      className="group flex cursor-grab items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors hover:bg-white/[0.05] active:cursor-grabbing"
    >
      <div className="relative">
        {row.color ? (
          <div className="grid size-9 place-items-center rounded-lg" style={clipLook(row.color, false)}>
            <AudioLines className="size-4" style={{ color: lighten(row.color, 0.35) }} />
          </div>
        ) : (
          <Cover song={row.song} />
        )}
        <button
          aria-label={playing ? 'Stop preview' : 'Preview'}
          onClick={onPlay}
          disabled={!path}
          className={cn('absolute inset-0 grid place-items-center rounded-lg bg-black/45 text-white transition-opacity', playing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100')}
        >
          {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="size-3.5 fill-current" />}
        </button>
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium">{row.title}</div>
        <div className="truncate text-[11px] text-fg-3">{row.sub}</div>
      </div>
      <button aria-label="Add at the playhead" title="Add at the playhead" onClick={row.add} className="grid size-7 shrink-0 place-items-center rounded-lg text-fg-3 opacity-0 transition hover:bg-white/10 hover:text-fg group-hover:opacity-100">
        <Plus className="size-3.5" />
      </button>
    </div>
  )
}

const TILES: { kind: 'all' | 'liked' | 'stems' | 'uploads'; title: string; icon: React.ReactNode; tone: string }[] = [
  { kind: 'all', title: 'All Songs', icon: <Music />, tone: 'var(--sunset-1)' },
  { kind: 'liked', title: 'Liked songs', icon: <ThumbsUp />, tone: 'var(--sunset-2)' },
  { kind: 'stems', title: 'Stems', icon: <AudioLines />, tone: 'var(--sunset-4)' },
  { kind: 'uploads', title: 'Uploads', icon: <FileAudio />, tone: 'var(--sunset-6)' }
]

export function LibraryPanel(): React.JSX.Element {
  const songs = useCollection('songs')
  const spaces = useCollection('musicSpaces')
  const projects = useCollection('dawProjects')
  useCollection('assets')
  const current = useDaw((s) => s.project?.id)
  const navigate = useNavigate()
  const [view, setView] = useState<View>({ kind: 'home' })
  const [q, setQ] = useState('')
  const [allProjects, setAllProjects] = useState(false)
  const [playing, toggle] = usePreview()

  const live = useMemo(() => songs.filter((s) => !s.trashedAt && s.assetId && s.status === 'done'), [songs])

  const rows = useMemo((): Row[] => {
    if (view.kind === 'home') return []
    const songRow = (s: Song): Row => ({
      key: s.id,
      title: s.title || 'Untitled',
      sub: [s.kind === 'upload' ? 'Upload' : s.kind === 'stem' ? 'Stem' : s.kind === 'studio' ? 'Studio export' : s.style, formatDuration(s.duration)].filter(Boolean).join(' · '),
      song: s,
      assetId: s.assetId!,
      drag: { [SONG_DRAG]: s.id, [ASSET_DRAG]: s.assetId! },
      add: () => void placeSong(s.id)
    })
    let list: Row[] = []
    if (view.kind === 'all') list = live.filter((s) => s.kind !== 'stem').map(songRow)
    else if (view.kind === 'liked') list = live.filter((s) => s.liked).map(songRow)
    else if (view.kind === 'uploads') list = live.filter((s) => s.kind === 'upload' || s.kind === 'recording').map(songRow)
    else if (view.kind === 'space') list = live.filter((s) => s.workspaceId === view.id).map(songRow)
    else {
      const referenced = new Set<ID>()
      for (const s of live)
        for (const stem of s.stems ?? []) {
          if (stem.songId) referenced.add(stem.songId)
          list.push({
            key: `${s.id}:${stem.assetId}`,
            title: stem.label,
            sub: s.title || 'Untitled',
            song: s,
            assetId: stem.assetId,
            color: colorFor(stem.label),
            drag: { [STEM_DRAG]: `${s.id}|${stem.assetId}|${stem.label}|${s.title}`, [ASSET_DRAG]: stem.assetId },
            add: () => void placeAsset(stem.assetId, { name: `${s.title} (${stem.label})`, trackName: stem.label, color: colorFor(stem.label) })
          })
        }
      for (const s of live) if (s.kind === 'stem' && !referenced.has(s.id)) list.push({ ...songRow(s), color: colorFor(s.title) })
    }
    const needle = q.trim().toLowerCase()
    return needle ? list.filter((r) => `${r.title} ${r.sub}`.toLowerCase().includes(needle)) : list
  }, [view, live, q])

  const count = (kind: string): number =>
    kind === 'all' ? live.filter((s) => s.kind !== 'stem').length : kind === 'liked' ? live.filter((s) => s.liked).length : kind === 'uploads' ? live.filter((s) => s.kind === 'upload' || s.kind === 'recording').length : live.reduce((n, s) => n + (s.stems?.length ?? 0), 0) + live.filter((s) => s.kind === 'stem' && !s.parentIds?.length).length

  const shownProjects = allProjects ? projects : projects.slice(0, 5)

  return (
    <div className="flex h-full w-[320px] flex-col border-l border-line max-md:w-full max-md:border-l-0">
      <div className="flex h-12 shrink-0 items-center gap-2 px-3">
        {view.kind !== 'home' ? (
          <button onClick={() => (setView({ kind: 'home' }), setQ(''))} className="grid size-7 place-items-center rounded-lg text-fg-2 hover:bg-white/[0.07] hover:text-fg" aria-label="Back">
            <ChevronLeft className="size-4" />
          </button>
        ) : (
          <Search className="ml-1 size-3.5 text-fg-3" />
        )}
        <div className="min-w-0 flex-1 truncate text-[13px] font-semibold">{view.kind === 'home' ? 'Library' : view.title}</div>
        <button onClick={() => setUi({ library: false })} className="grid size-7 place-items-center rounded-lg text-fg-3 hover:bg-white/[0.07] hover:text-fg" aria-label="Close library">
          <X className="size-4" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        <AnimatePresence mode="popLayout" initial={false}>
          {view.kind === 'home' ? (
            <motion.div key="home" initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.22, ease }}>
              <div className="grid grid-cols-2 gap-2">
                {TILES.map((t) => (
                  <motion.button
                    key={t.kind}
                    whileTap={{ scale: 0.97 }}
                    transition={springSoft}
                    onClick={() => setView({ kind: t.kind, title: t.title })}
                    className="clay-btn flex min-w-0 items-center gap-2 rounded-xl p-1.5 pr-2 text-left"
                  >
                    <span className="milled grid size-8 shrink-0 place-items-center rounded-lg [&>svg]:size-4" style={{ color: t.tone, filter: `drop-shadow(0 0 5px color-mix(in oklab, ${t.tone} 60%, transparent))` }}>
                      {t.icon}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-[12.5px] font-semibold">{t.title}</span>
                      <span className="block text-[10.5px] text-fg-3 tabular-nums">{count(t.kind)}</span>
                    </span>
                  </motion.button>
                ))}
              </div>

              {spaces.length > 0 && (
                <>
                  <div className="label-caps mt-5 mb-1.5 px-1">Workspaces</div>
                  {spaces.map((w) => (
                    <button key={w.id} onClick={() => setView({ kind: 'space', id: w.id, title: w.name })} className="flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-white/[0.05]">
                      <span className="size-9 shrink-0 rounded-lg bg-grad opacity-80" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12.5px] font-medium">{w.name}</span>
                        <span className="block text-[11px] text-fg-3">{live.filter((s) => s.workspaceId === w.id).length} songs</span>
                      </span>
                      <ChevronRight className="size-3.5 text-fg-3" />
                    </button>
                  ))}
                </>
              )}

              <div className="mt-5 mb-1.5 flex items-center justify-between px-1">
                <span className="label-caps">Studio projects</span>
                {projects.length > 5 && (
                  <button onClick={() => setAllProjects((v) => !v)} className="text-[11px] font-medium text-fg-3 hover:text-fg">
                    {allProjects ? 'Show less' : 'Show all'}
                  </button>
                )}
              </div>
              {shownProjects.map((p) => (
                <button
                  key={p.id}
                  onClick={() => navigate(`/studio/music/project/${p.id}`)}
                  className={cn('flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition-colors', p.id === current ? 'bg-white/[0.07]' : 'hover:bg-white/[0.05]')}
                >
                  <span className="flex size-9 shrink-0 flex-col justify-center gap-[2px] overflow-hidden rounded-lg bg-black/30 px-1">
                    {p.tracks.slice(0, 7).map((t) => (
                      <span key={t.id} className="h-[3px] rounded-full" style={{ background: t.color, width: `${50 + ((t.name.length * 13) % 50)}%` }} />
                    ))}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium">{p.name}</span>
                    <span className="block text-[11px] text-fg-3">{p.id === current ? 'Open now' : timeAgo(p.updatedAt)}</span>
                  </span>
                </button>
              ))}
            </motion.div>
          ) : (
            <motion.div key={`${view.kind}${'id' in view ? view.id : ''}`} initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }} transition={{ duration: 0.22, ease }}>
              <SearchField value={q} onChange={setQ} placeholder="Search" className="mb-2" />
              {rows.length === 0 ? (
                <div className="px-2 py-10 text-center text-[12px] text-fg-3">{q ? 'Nothing matches.' : view.kind === 'stems' ? 'No stems yet — Get stems splits a song into parts.' : 'Nothing here yet.'}</div>
              ) : (
                <>
                  <div className="mb-1 px-1 text-[11px] text-fg-3">Drag onto a track, or + to add at the playhead.</div>
                  {rows.map((r) => (
                    <RowItem key={r.key} row={r} playing={playing === r.key} onPlay={() => toggle(r.key, db.get('assets', r.assetId)?.path)} />
                  ))}
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}
