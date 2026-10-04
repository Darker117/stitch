// What you like, for free radio's "For you": built from your likes and dislikes (radio tracks and your own songs —
// synced, so the phone and the PC learn together) plus what you listened to on this device. Genres, moods, artists
// and tags each get a weight; a track's score is how well it matches, with what you disliked pushed down.
import type { Song } from '@shared/music'
import type { WebTrack } from '@shared/webradio'
import { FREE_STATIONS } from '@shared/webradio'
import { db } from '@/stores/db'

export interface Taste {
  genres: Map<string, number>
  moods: Map<string, number>
  artists: Map<string, { name: string; w: number }>
  tags: Map<string, number>
  /** Tracks never to play again. */
  blocked: Set<string>
  /** Anything to go on yet. */
  known: boolean
}

const LISTENS = 'stitch.radio.listens'

interface Listen {
  genre?: string
  mood?: string
  artistId?: string
  artist?: string
  at: number
}

function listens(): Listen[] {
  try {
    const v = JSON.parse(localStorage.getItem(LISTENS) ?? '[]') as Listen[]
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

const DISLIKES = 'stitch.radio.dislikes'

interface Dislikes {
  tracks: string[]
  artists: Record<string, { name: string; n: number }>
  genres: Record<string, number>
}

function dislikes(): Dislikes {
  try {
    const v = JSON.parse(localStorage.getItem(DISLIKES) ?? '{}') as Partial<Dislikes>
    return { tracks: Array.isArray(v.tracks) ? v.tracks : [], artists: v.artists ?? {}, genres: v.genres ?? {} }
  } catch {
    return { tracks: [], artists: {}, genres: {} }
  }
}

/**
 * "Not for me" on a radio track the library doesn't keep: remembered here (never played again, its artist and genre
 * pushed down) instead of keeping a song you don't want. `undo` takes it back.
 */
export function noteDislike(t: WebTrack, undo = false): void {
  const d = dislikes()
  if (undo) {
    d.tracks = d.tracks.filter((x) => x !== t.id)
    if (t.artistId && d.artists[t.artistId]) d.artists[t.artistId].n = Math.max(0, d.artists[t.artistId].n - 1)
  } else if (!d.tracks.includes(t.id)) {
    d.tracks = [...d.tracks, t.id].slice(-500)
    if (t.artistId) d.artists[t.artistId] = { name: t.artist, n: (d.artists[t.artistId]?.n ?? 0) + 1 }
    if (t.genre) d.genres[t.genre.toLowerCase()] = (d.genres[t.genre.toLowerCase()] ?? 0) + 1
  }
  try {
    localStorage.setItem(DISLIKES, JSON.stringify(d))
  } catch {
    /* storage blocked */
  }
}

export function isDisliked(id: string): boolean {
  return dislikes().tracks.includes(id)
}

/** Remember that a radio track was listened to (the last 300). */
export function noteListen(t: WebTrack): void {
  try {
    const all = [...listens(), { genre: t.genre, mood: t.mood, artistId: t.artistId, artist: t.artist, at: Date.now() }].slice(-300)
    localStorage.setItem(LISTENS, JSON.stringify(all))
  } catch {
    /* storage blocked: likes still count */
  }
}

const add = (m: Map<string, number>, k: string | undefined, w: number): void => {
  if (!k) return
  const key = k.toLowerCase()
  m.set(key, (m.get(key) ?? 0) + w)
}

/** Style words of your own songs that name a station's genre ("lo-fi", "house"…). */
function genresInStyle(style: string): string[] {
  const s = style.toLowerCase()
  const out: string[] = []
  if (/lo-?fi/.test(s)) out.push('lo-fi')
  if (/\bedm\b|electronic|electro|festival/.test(s)) out.push('electronic')
  if (/deep house/.test(s)) out.push('deep house')
  else if (/house/.test(s)) out.push('house')
  if (/techno/.test(s)) out.push('techno')
  if (/drum ?(and|&|n) ?bass|\bdnb\b|jungle/.test(s)) out.push('drum & bass')
  if (/dubstep/.test(s)) out.push('dubstep')
  if (/future bass/.test(s)) out.push('future bass')
  if (/trance/.test(s)) out.push('trance')
  if (/chill|downtempo|ambient/.test(s)) out.push('downtempo')
  return out
}

export function tasteOf(songs: Song[] = db.all('songs')): Taste {
  const t: Taste = { genres: new Map(), moods: new Map(), artists: new Map(), tags: new Map(), blocked: new Set(), known: false }
  for (const s of songs) {
    if (s.trashedAt || (!s.liked && !s.disliked)) continue
    const sign = s.liked ? 1 : -1
    const w = s.web
    if (w) {
      add(t.genres, w.genre, 3 * sign)
      add(t.moods, w.mood, 2 * sign)
      if (w.artistId) {
        const cur = t.artists.get(w.artistId)
        t.artists.set(w.artistId, { name: w.artist, w: (cur?.w ?? 0) + (s.liked ? 4 : -5) })
      }
      for (const tag of w.tags ?? []) add(t.tags, tag, sign)
      if (s.disliked) t.blocked.add(w.id)
    } else if (s.liked && s.kind !== 'stem') {
      for (const g of genresInStyle(s.style)) add(t.genres, g, 1)
    }
    t.known = true
  }
  // "Not for me" on tracks the library doesn't keep.
  const d = dislikes()
  for (const id of d.tracks) t.blocked.add(id)
  for (const [id, a] of Object.entries(d.artists)) {
    const cur = t.artists.get(id)
    t.artists.set(id, { name: cur?.name ?? a.name, w: (cur?.w ?? 0) - 3 * a.n })
  }
  for (const [g, n] of Object.entries(d.genres)) add(t.genres, g, -0.5 * n)
  if (d.tracks.length) t.known = true
  // What you listened to here, recent listens weighing more.
  const now = Date.now()
  for (const l of listens()) {
    const fresh = Math.max(0.2, 1 - (now - l.at) / (30 * 86400_000))
    add(t.genres, l.genre, 0.5 * fresh)
    add(t.moods, l.mood, 0.3 * fresh)
    if (l.artistId) {
      const cur = t.artists.get(l.artistId)
      t.artists.set(l.artistId, { name: cur?.name ?? l.artist ?? '', w: (cur?.w ?? 0) + 0.5 * fresh })
    }
    t.known = true
  }
  return t
}

/** How well a track fits (higher is better); blocked tracks and artists you dislike sink. */
export function scoreTrack(tr: WebTrack, t: Taste): number {
  if (t.blocked.has(tr.id)) return -1e6
  let n = 0
  n += t.genres.get(tr.genre?.toLowerCase() ?? '') ?? 0
  n += (t.moods.get(tr.mood?.toLowerCase() ?? '') ?? 0) * 0.8
  const a = tr.artistId ? t.artists.get(tr.artistId) : undefined
  if (a) n += a.w < 0 ? a.w * 3 : a.w
  for (const tag of tr.tags ?? []) n += (t.tags.get(tag) ?? 0) * 0.4
  // A little popularity, so a perfect match nobody plays doesn't always win.
  n += Math.log10(1 + (tr.favorites ?? 0)) * 0.3
  return n
}

/** The genres (source names) you like most, best first. */
export function topGenres(t: Taste, n = 3): string[] {
  const known = new Map(FREE_STATIONS.map((s) => [s.genre.toLowerCase(), s.genre]))
  return [...t.genres.entries()]
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([g]) => known.get(g) ?? g.replace(/\b\w/g, (c) => c.toUpperCase()))
    .slice(0, n)
}

/** The artists you like most (ids). */
export function topArtists(t: Taste, n = 4): string[] {
  return [...t.artists.entries()]
    .filter(([, a]) => a.w >= 3)
    .sort((a, b) => b[1].w - a[1].w)
    .map(([id]) => id)
    .slice(0, n)
}
