// Small pure helpers the song lists, the player and the song page share: types, badges, dates, covers.
import type { ID } from '@shared/types'
import type { MusicModelId, Song, SongOp } from '@shared/music'
import { musicModel } from '@shared/music'

/** What the Filters popover sorts songs into. */
export type SongType = 'songs' | 'sounds' | 'covers' | 'extends' | 'uploads' | 'stems' | 'studio'

export const SONG_TYPES: { value: SongType; label: string }[] = [
  { value: 'songs', label: 'Songs' },
  { value: 'sounds', label: 'Sounds' },
  { value: 'covers', label: 'Covers' },
  { value: 'extends', label: 'Extends' },
  { value: 'uploads', label: 'Uploads' },
  { value: 'stems', label: 'Stems' },
  { value: 'studio', label: 'Studio exports' }
]

export function songType(s: Song): SongType {
  if (s.kind === 'sound') return 'sounds'
  if (s.kind === 'upload' || s.kind === 'recording') return 'uploads'
  if (s.kind === 'stem') return 'stems'
  if (s.kind === 'studio') return 'studio'
  if (s.op === 'cover') return 'covers'
  if (s.op === 'extend') return 'extends'
  return 'songs'
}

/** Short model names for badges (Suno's "v5.5"). */
const MODEL_SHORT: Partial<Record<MusicModelId, string>> = { 'ace-step': 'ACE 1.5', yue2: 'YuE2', 'minimax-music': 'MiniMax 3', 'stable-audio': 'SA 3' }

export function modelShort(id: MusicModelId | undefined): string | undefined {
  if (!id || id === 'auto') return undefined
  return MODEL_SHORT[id] ?? musicModel(id)?.label
}

export const OP_LABEL: Partial<Record<SongOp, string>> = {
  cover: 'Cover',
  remix: 'Remix',
  extend: 'Extend',
  remaster: 'Remaster',
  'add-vocal': 'Vocals',
  'add-instrumental': 'Backing',
  'replace-section': 'Replace',
  mashup: 'Mashup',
  sample: 'Sample',
  voice: 'Voice',
  crop: 'Crop',
  'remove-section': 'Cut',
  reverse: 'Reverse',
  speed: 'Speed',
  'fade-in': 'Fade in',
  'fade-out': 'Fade out'
}

export interface SongBadge {
  label: string
  /** model = accent text, kind = with a small glyph (sound/upload/stem/studio), op = quiet. */
  tone: 'model' | 'kind' | 'op'
  kind?: 'sound' | 'upload' | 'stem' | 'studio'
}

/** The little caps labels after a title: model, what it is and how it was made. */
export function songBadges(s: Song): SongBadge[] {
  const out: SongBadge[] = []
  const m = modelShort(s.model)
  if (s.kind === 'studio') out.push({ label: 'Studio', tone: 'kind', kind: 'studio' })
  else if (s.kind === 'sound') out.push({ label: s.sound?.type === 'loop' ? 'Loop' : 'Sound', tone: 'kind', kind: 'sound' })
  else if (s.kind === 'upload' || s.kind === 'recording') out.push({ label: s.kind === 'recording' ? 'Recording' : 'Upload', tone: 'kind', kind: 'upload' })
  else if (s.kind === 'stem') out.push({ label: 'Stem', tone: 'kind', kind: 'stem' })
  if (m && s.kind !== 'upload' && s.kind !== 'recording') out.unshift({ label: m, tone: 'model' })
  const op = s.op && OP_LABEL[s.op]
  if (op && !(s.kind === 'sound' && s.op === 'create')) out.push({ label: op, tone: 'op' })
  return out
}

/** Something to listen to: finished and has audio. */
/** It can play: its file is in, or it streams (free radio's tracks and live stations). */
export const playable = (s: Song | undefined): s is Song => !!s && s.status === 'done' && (!!s.assetId || !!s.web || !!s.live) && !s.trashedAt

export const generating = (s: Song): boolean => s.status === 'queued' || s.status === 'writing' || s.status === 'rendering'

/** Songs a list shows (the trash has its own tab). */
export const listed = (s: Song): boolean => !s.trashedAt

/** "Tuesday, Apr 21" (with the year when it isn't this year); Today / Yesterday for the last two days. */
export function dayLabel(ts: number): string {
  const d = new Date(ts)
  const today = new Date()
  const start = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((start(today) - start(d)) / 86_400_000)
  if (diff === 0) return 'Today'
  if (diff === 1) return 'Yesterday'
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) })
}

export const dayKey = (ts: number): string => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** m:ss (h:mm:ss past an hour). */
export function clock(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '0:00'
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

const ART = ['--art-1', '--art-2', '--art-3', '--art-4', '--art-5', '--art-6', '--art-7', '--art-8']

/** A cover for songs without art: two theme colours per song, so each one is recognisable. */
export function coverGradient(id: ID): string {
  const h = hash(id)
  const a = ART[h % ART.length]
  let b = ART[(h >>> 4) % ART.length]
  if (b === a) b = ART[(ART.indexOf(a) + 3) % ART.length]
  const angle = 100 + ((h >>> 9) % 140)
  const x = 15 + ((h >>> 13) % 70)
  const y = 10 + ((h >>> 17) % 50)
  return `radial-gradient(120% 90% at ${x}% ${y}%, color-mix(in oklab, var(${a}) 80%, white 12%) 0%, transparent 60%), linear-gradient(${angle}deg, var(${a}), var(${b}) 70%, color-mix(in oklab, var(${b}), black 45%))`
}

/** Style words for matching (Song radio, "similar"). */
export function styleWords(style: string | undefined): string[] {
  if (!style) return []
  const stop = new Set(['and', 'the', 'with', 'song', 'music', 'track', 'feat', 'style', 'vocals', 'vocal', 'sound'])
  return [...new Set(style.toLowerCase().split(/[^a-z0-9\-+#&]+/i).filter((w) => w.length > 2 && !stop.has(w)))]
}

/** Library songs that sound most like `seed` (shared style words, same model, liked), best first. */
export function similarSongs(seed: Song, all: Song[], n = 24, exclude: Set<ID> = new Set()): Song[] {
  const words = new Set(styleWords(seed.style))
  const scored = all
    .filter((s) => s.id !== seed.id && playable(s) && !s.disliked && !exclude.has(s.id) && s.kind !== 'stem')
    .map((s) => {
      const w = styleWords(s.style)
      const shared = w.filter((x) => words.has(x)).length
      const score = (words.size && w.length ? shared / Math.sqrt(words.size * w.length) : 0) + (s.model && s.model === seed.model ? 0.08 : 0) + (s.liked ? 0.12 : 0) + (s.kind === seed.kind ? 0.05 : 0) + Math.random() * 0.06
      return { s, score, shared }
    })
    .sort((a, b) => b.score - a.score)
  return scored.slice(0, n).map((x) => x.s)
}

export function shuffled<T>(list: T[]): T[] {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** A file name from a title (no characters Windows refuses). */
export function safeFileName(title: string): string {
  return (title || 'Song').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Song'
}

/** Title for an imported file: its name without the extension. */
export function titleFromFile(name: string): string {
  return name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_]+/g, ' ').trim() || 'Upload'
}
