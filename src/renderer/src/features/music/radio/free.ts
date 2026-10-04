// Free radio: stations of free music from the internet in the music player — a genre (Audius: Lo-fi, EDM, House…),
// "For you" (built from what you like and listen to, `taste.ts`), one artist's, or a live station (Radio Browser).
// Tracks play as songs that stream (`player/store.ts useWebSongs`, id `aud-<track>`); liking, disliking, a playlist or
// a download keeps one in the library as a real song (`library/ops.ts keepWebSongs`), and downloads (only when the
// artist allows them) put its file in the library so it plays offline. The queue tops itself up while it plays,
// never repeating a track in a session.
import { create } from 'zustand'
import type { Song } from '@shared/music'
import type { ID } from '@shared/types'
import type { LiveStation, WebTrack, WebTrackQuery } from '@shared/webradio'
import { errorText, invoke } from '@/lib/api'
import { isOffline, NEEDS_PC } from '@/lib/offline'
import { db, loadCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { onSongPlays, rememberWebSongs, setRadioDriver, songNow, usePlayer } from '../player/store'
import { keepWebSongs } from '../library/ops'
import { noteListen, scoreTrack, tasteOf, topArtists, topGenres, type Taste } from './taste'

export type FreeStation =
  | { kind: 'genre'; id: string; title: string; genre: string }
  | { kind: 'for-you'; id: 'for-you'; title: string }
  | { kind: 'artist'; id: string; title: string; artistId: string; genre?: string }
  | { kind: 'live'; id: string; title: string; live: LiveStation }

const PREFS = 'stitch.radio.free'

function readPrefs(): { downloadableOnly: boolean } {
  try {
    return { downloadableOnly: !!(JSON.parse(localStorage.getItem(PREFS) ?? '{}') as { downloadableOnly?: boolean }).downloadableOnly }
  } catch {
    return { downloadableOnly: false }
  }
}

interface FreeRadio {
  station?: FreeStation
  /** Tuning in (the first tracks are on their way). */
  loading?: string
  error?: string
  /** Only tracks whose artist allows downloads (an offline-ready station). */
  downloadableOnly: boolean
  setDownloadableOnly(v: boolean): void
}

export const useFreeRadio = create<FreeRadio>((set) => ({
  ...readPrefs(),
  setDownloadableOnly: (v) => {
    set({ downloadableOnly: v })
    try {
      localStorage.setItem(PREFS, JSON.stringify({ downloadableOnly: v }))
    } catch {
      /* storage blocked */
    }
  }
}))

/** A track as a song that streams (the library's own when it's kept). */
export function webSong(t: WebTrack): Song {
  const id = `aud-${t.id}`
  const kept = db.get('songs', id)
  if (kept) return kept
  const now = Date.now()
  return {
    id,
    kind: 'web',
    title: t.title,
    style: [t.genre, t.mood, ...(t.tags ?? []).slice(0, 4)].filter(Boolean).join(', ').toLowerCase(),
    description: `by ${t.artist}`,
    status: 'done',
    duration: t.duration,
    bpm: t.bpm,
    key: t.key,
    web: t,
    createdAt: now,
    updatedAt: now
  }
}

export function liveSong(s: LiveStation): Song {
  const now = Date.now()
  return { id: `live-${s.id}`, kind: 'web', title: s.name, style: s.tags.slice(0, 4).join(', ').toLowerCase(), description: [s.country, s.bitrate ? `${s.bitrate} kbps` : ''].filter(Boolean).join(' · '), status: 'done', live: s, createdAt: now, updatedAt: now }
}

// ─── Picking tracks ──────────────────────────────────────────────────────────

/** Tracks queued this session (never twice) and how far each feed has been read. */
const heard = new Set<string>()
const pages = new Map<string, number>()

async function page(q: WebTrackQuery): Promise<WebTrack[]> {
  const key = JSON.stringify(q)
  const offset = pages.get(key) ?? 0
  if (offset < 0) return []
  const limit = 50
  const list = await invoke('radio:tracks', { ...q, offset, limit }).catch(() => [] as WebTrack[])
  pages.set(key, list.length < limit / 2 && q.feed !== 'trending' ? -1 : offset + limit)
  // Trending lists stop at 100.
  if (q.feed === 'trending' && offset + limit >= 100) pages.set(key, -1)
  return list
}

function feedsFor(st: FreeStation, taste: Taste): WebTrackQuery[] {
  if (st.kind === 'genre')
    return [
      { feed: 'trending', genre: st.genre, time: 'week' },
      { feed: 'trending', genre: st.genre, time: 'month' },
      { feed: 'trending', genre: st.genre, time: 'allTime' },
      { feed: 'search', query: st.genre, genre: st.genre }
    ]
  if (st.kind === 'artist') return [{ feed: 'artist', artistId: st.artistId }, ...(st.genre ? [{ feed: 'trending' as const, genre: st.genre, time: 'week' as const }, { feed: 'trending' as const, genre: st.genre, time: 'month' as const }] : [])]
  // For you: the artists and genres you like, then more of those genres.
  const genres = topGenres(taste, 3)
  const g = genres.length ? genres : ['Electronic', 'Lo-Fi']
  return [...topArtists(taste, 4).map((artistId) => ({ feed: 'artist' as const, artistId })), ...g.map((genre) => ({ feed: 'trending' as const, genre, time: 'week' as const })), ...g.map((genre) => ({ feed: 'trending' as const, genre, time: 'month' as const })), ...g.map((genre) => ({ feed: 'trending' as const, genre, time: 'allTime' as const }))]
}

/** The next tracks for a station: fresh ones, ranked by your taste with some chance, a few per artist at most. */
async function nextTracks(st: FreeStation, n: number): Promise<WebTrack[]> {
  const taste = tasteOf()
  const only = useFreeRadio.getState().downloadableOnly
  const feeds = feedsFor(st, taste)
  const pool: WebTrack[] = []
  // For you reads every feed once, the others in order until there's enough.
  for (const q of feeds) {
    const got = (await page({ ...q, downloadable: only || undefined })).filter((t) => !heard.has(t.id) && !taste.blocked.has(t.id) && !pool.some((p) => p.id === t.id))
    pool.push(...got)
    if (st.kind !== 'for-you' && pool.length >= n * 2) break
  }
  const chance = st.kind === 'for-you' ? 1.5 : 4
  const ranked = pool.map((t) => ({ t, s: scoreTrack(t, taste) + Math.random() * chance })).sort((a, b) => b.s - a.s)
  const out: WebTrack[] = []
  const per = new Map<string, number>()
  for (const { t, s } of ranked) {
    if (out.length >= n || s < -1000) break
    const a = t.artistId ?? t.artist
    if ((per.get(a) ?? 0) >= (st.kind === 'artist' ? 99 : 2)) continue
    per.set(a, (per.get(a) ?? 0) + 1)
    out.push(t)
  }
  for (const t of out) heard.add(t.id)
  return out
}

// ─── Stations ────────────────────────────────────────────────────────────────

let filling = false

export async function startFreeStation(st: FreeStation): Promise<void> {
  if (isOffline()) throw new Error(NEEDS_PC)
  await loadCollection('songs')
  const p = usePlayer.getState()
  if (st.kind === 'live') {
    const song = liveSong(st.live)
    rememberWebSongs([song])
    p.play([song.id], 0)
    usePlayer.setState({ radio: { title: st.title, free: st.id } })
    useFreeRadio.setState({ station: st, loading: undefined, error: undefined })
    void invoke('radio:liveClick', st.live.id).catch(() => {})
    return
  }
  heard.clear()
  pages.clear()
  useFreeRadio.setState({ loading: st.id, error: undefined })
  try {
    const tracks = await nextTracks(st, 10)
    if (!tracks.length) throw new Error(useFreeRadio.getState().downloadableOnly ? 'No downloadable tracks for this station right now — turn off “Downloadable only”.' : 'Nothing to play on this station right now — try another.')
    const songs = tracks.map(webSong)
    rememberWebSongs(songs)
    usePlayer.getState().play(
      songs.map((s) => s.id),
      0
    )
    usePlayer.setState({ radio: { title: st.title, free: st.id }, shuffle: false })
    useFreeRadio.setState({ station: st, loading: undefined })
  } catch (err) {
    useFreeRadio.setState({ loading: undefined, error: errorText(err) })
    throw err
  }
}

/** A station of one artist's tracks (from a track's menu). */
export function artistStation(song: Song): FreeStation | undefined {
  const w = song.web
  if (!w?.artistId) return undefined
  return { kind: 'artist', id: `artist-${w.artistId}`, title: `${w.artist} radio`, artistId: w.artistId, genre: w.genre }
}

export function stopFreeRadio(): void {
  if (usePlayer.getState().radio?.free) usePlayer.setState({ radio: undefined })
  useFreeRadio.setState({ station: undefined })
}

async function topUp(play: boolean): Promise<void> {
  const st = useFreeRadio.getState().station
  if (!st || st.kind === 'live' || filling) return
  filling = true
  try {
    const tracks = await nextTracks(st, 8)
    if (useFreeRadio.getState().station?.id !== st.id) return
    if (!tracks.length) {
      if (play) toast.info('That’s everything on this station for now', 'Pick another station, or come back later for new tracks.')
      return
    }
    const songs = tracks.map(webSong)
    rememberWebSongs(songs)
    const ids = songs.map((s) => s.id)
    if (play) {
      usePlayer.getState().pushRadio(ids[0], true)
      usePlayer.getState().appendQueue(ids.slice(1))
    } else usePlayer.getState().appendQueue(ids)
  } finally {
    filling = false
  }
}

// The player: a few songs left → more; the queue ran out → more, and play on; playing something else ends it.
setRadioDriver('free', { ranOut: () => void topUp(true) })

usePlayer.subscribe((s, prev) => {
  const st = useFreeRadio.getState().station
  if (!st) return
  if (s.radio?.free !== st.id) {
    if (prev.radio?.free === st.id) useFreeRadio.setState({ station: undefined })
    return
  }
  if ((s.index !== prev.index || s.queue !== prev.queue) && s.queue.length - s.index - 1 <= 2) void topUp(false)
})

// What you listen to tunes For you (on this device).
onSongPlays((id) => {
  const w = songNow(id)?.web
  if (w) noteListen(w)
})

// ─── Keeping songs ───────────────────────────────────────────────────────────

const downloading = new Set<ID>()

/** Download a track (when its artist allows it) so it plays offline; it's kept in the library. */
export async function downloadWebSong(song: Song): Promise<void> {
  const w = song.web
  if (!w) return
  if (song.assetId) {
    toast.info('Already downloaded', song.title)
    return
  }
  if (!w.downloadable) {
    toast.info('Streaming only', `${w.artist} hasn’t allowed downloads of this track.`)
    return
  }
  if (downloading.has(song.id)) return
  downloading.add(song.id)
  toast.info('Downloading', `${song.title} · ${w.artist}`)
  try {
    await keepWebSongs([song.id])
    const asset = await invoke('radio:download', w.id, { songId: song.id })
    await db.patch('songs', song.id, { assetId: asset.id, duration: asset.duration ?? song.duration, updatedAt: Date.now() })
    toast.success('Downloaded — it plays offline now', `${song.title} · ${asset.path.replace(/[\\/][^\\/]+$/, '')}`)
  } catch (err) {
    toast.error('Couldn’t download', errorText(err))
  } finally {
    downloading.delete(song.id)
  }
}

export async function toggleSavedStation(s: LiveStation): Promise<void> {
  await loadCollection('radioStations')
  if (db.get('radioStations', s.id)) {
    await db.remove('radioStations', s.id)
    return
  }
  const now = Date.now()
  await db.put('radioStations', { id: s.id, station: s, createdAt: now, updatedAt: now })
  toast.success('Station saved', s.name)
}
