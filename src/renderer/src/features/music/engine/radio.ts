// AI radio: a station that never runs out. It grows from a song (new songs in its sound — the seed is their
// inspiration) or from a description ("late-night lo-fi with rain"), and Stitch makes its songs one at a time,
// always one ahead of what's playing: the next song starts being written and rendered the moment a song starts,
// joins the queue when it's in, and when a song ends before the next is ready the player waits on it and plays it
// the moment it lands. Every song is an ordinary Song made by `createSongs` in the background (Library →
// Workspaces → Radio). Playing anything else ends the station (a song still being made finishes in the library).
import { useEffect, useState } from 'react'
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { MusicCreateInput, MusicModelId, Song } from '@shared/music'
import type { ID } from '@shared/types'
import { errorText } from '@/lib/api'
import { setBusy } from '@/lib/idle'
import { defaultLlm } from '@/lib/llm'
import { isOffline, NEEDS_PC } from '@/lib/offline'
import { db, loadCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { setRadioDriver, usePlayer } from '../player/store'
import { playable } from '../library/song-utils'
import { checkCreate, createSongs } from './create'
import { createWorkspace } from './songs'

export interface AiStation {
  id: string
  title: string
  /** What the station plays, in the user's words. */
  prompt?: string
  /** The song it grew from. */
  seedId?: ID
  instrumental?: boolean
  vocalGender?: 'male' | 'female'
  language?: string
  model: MusicModelId
  /** Songs it made, oldest first. */
  made: ID[]
  /** The song being made now (writing / queued / rendering). */
  next?: ID
  /** The player ran out and waits for `next`. */
  waiting?: boolean
  /** Why the last try failed; after three in a row it stops trying until "Try again". */
  error?: string
  failures: number
  startedAt: number
}

export const useRadio = create<{ station?: AiStation }>(() => ({}))

// While a song is being made (or the player waits on one), a minimised Stitch keeps running at full speed.
useRadio.subscribe((s) => setBusy('radio', !!s.station && (!!s.station.next || !!s.station.waiting)))

/** Tries in a row before the station stops making songs. */
const MAX_FAILURES = 3

const patch = (p: Partial<AiStation>): void => {
  const st = useRadio.getState().station
  if (st) useRadio.setState({ station: { ...st, ...p } })
}

/** "Late-night lo-fi with rain radio" */
function stationTitle(prompt: string): string {
  // The first few words, up to a comma or colon, never ending on "and" / "with" / "the"…
  const head = prompt.split(/[,:;.!?\n]/)[0].replace(/["“”]+/g, ' ').trim().split(/\s+/).slice(0, 5)
  while (head.length > 1 && /^(and|with|of|the|a|an|for|in|to|on|at|by|or|&)$/i.test(head[head.length - 1])) head.pop()
  const words = head.join(' ')
  const t = words.charAt(0).toUpperCase() + words.slice(1)
  return /\bradio$/i.test(t) ? t : `${t} radio`
}

/** The workspace radio songs go to (one "Radio" for every station). */
async function radioWorkspace(): Promise<ID> {
  await loadCollection('musicSpaces')
  const have = db.all('musicSpaces').find((w) => w.radio) ?? db.all('musicSpaces').find((w) => w.name.trim().toLowerCase() === 'radio')
  if (have) {
    if (!have.radio) await db.patch('musicSpaces', have.id, { radio: true })
    return have.id
  }
  const ws = await createWorkspace('Radio')
  await db.patch('musicSpaces', ws.id, { radio: true })
  return ws.id
}

export interface StartRadio {
  /** Grow it from this song: new songs in its sound. */
  seedId?: ID
  /** Or (and) what it plays. */
  prompt?: string
  instrumental?: boolean
  model?: MusicModelId
  vocalGender?: 'male' | 'female'
  language?: string
}

/** Start a station: the seed plays at once (a description-only station tunes in when its first song is in). */
export async function startAiRadio(opts: StartRadio): Promise<AiStation> {
  if (isOffline()) throw new Error(NEEDS_PC)
  await Promise.all([loadCollection('songs'), loadCollection('assets')])
  const seed = opts.seedId ? db.get('songs', opts.seedId) : undefined
  if (opts.seedId && !seed) throw new Error('That song is gone.')
  const prompt = opts.prompt?.trim() || undefined
  if (!seed && !prompt) throw new Error('Describe the station, or start it from a song.')
  const model: MusicModelId = opts.model ?? (seed?.kind === 'song' || seed?.kind === 'studio' ? (seed.model ?? 'auto') : 'auto')
  const check = checkCreate({ mode: defaultLlm() ? 'simple' : 'advanced', model: model === 'stable-audio' ? 'auto' : model, description: prompt ?? seed?.title, style: seed?.style || prompt, instrumental: !defaultLlm(), count: 1 })
  if (!check.ok) throw new Error(check.reason ?? 'No music model is ready.')
  const station: AiStation = {
    id: nanoid(8),
    title: seed ? `${seed.title || 'Untitled'} radio` : stationTitle(prompt!),
    prompt,
    seedId: seed?.id,
    instrumental: opts.instrumental ?? seed?.instrumental,
    vocalGender: opts.vocalGender ?? seed?.input?.vocalGender,
    language: opts.language ?? seed?.input?.language,
    model: model === 'stable-audio' ? 'auto' : model,
    made: [],
    failures: 0,
    startedAt: Date.now()
  }
  // The seed first (playing it resets the player's radio), then the station on top.
  if (seed && playable(seed)) usePlayer.getState().play([seed.id], 0)
  stopWatching()
  useRadio.setState({ station: { ...station, waiting: !(seed && playable(seed)) } })
  usePlayer.setState({ radio: { seedId: seed?.id, title: station.title, ai: station.id }, ...(seed && playable(seed) ? {} : { shuffle: false }) })
  toast.info(station.title, seed && playable(seed) ? 'The next song is being made while this one plays.' : 'Making the first song — it plays as soon as it’s ready.')
  void ensureNext()
  return useRadio.getState().station!
}

/** A station from a song, from a menu or button: errors become a toast. */
export function radioFromSong(id: ID): void {
  void startAiRadio({ seedId: id }).catch((err) => toast.error('Couldn’t start the radio', errorText(err)))
}

/** End the station (the player keeps what it has). */
export function stopAiRadio(): void {
  const p = usePlayer.getState()
  if (p.radio?.ai) usePlayer.setState({ radio: undefined })
  endStation()
}

/** After three failures: try again from the start. */
export function retryAiRadio(): void {
  patch({ failures: 0, error: undefined })
  void ensureNext()
}

function endStation(): void {
  stopWatching()
  clearTimeout(retryTimer)
  if (useRadio.getState().station) useRadio.setState({ station: undefined })
}

// ─── Making the next song ────────────────────────────────────────────────────

let making = false
let retryTimer: ReturnType<typeof setTimeout> | undefined

/** One ahead: a song of the station after the one playing is already queued (or being made) → nothing to do. */
async function ensureNext(): Promise<void> {
  const st = useRadio.getState().station
  if (!st || st.next || making || st.failures >= MAX_FAILURES) return
  const p = usePlayer.getState()
  if (p.radio?.ai !== st.id) return
  if (p.queue.slice(p.index + 1).some((id) => st.made.includes(id) && playable(db.get('songs', id)))) return
  making = true
  try {
    const song = await makeSong(st)
    if (useRadio.getState().station?.id !== st.id) return
    patch({ next: song.id, error: undefined })
    watch(st.id, song.id)
  } catch (err) {
    failed(st.id, errorText(err))
  } finally {
    making = false
    // Another station went on air while this one's song was written: it gets its next song now.
    if (useRadio.getState().station?.id !== st.id) void ensureNext()
  }
}

function failed(stationId: string, why: string): void {
  const st = useRadio.getState().station
  if (!st || st.id !== stationId) return
  const failures = st.failures + 1
  patch({ next: undefined, failures, error: why })
  if (failures >= MAX_FAILURES) {
    toast.error(`${st.title} stopped`, `Couldn’t make the next song: ${why}`)
    return
  }
  clearTimeout(retryTimer)
  retryTimer = setTimeout(() => void ensureNext(), 6000)
}

/** The next song's Create form: the station's brief, a fresh song each time. */
async function makeSong(st: AiStation): Promise<Song> {
  const seed = st.seedId ? db.get('songs', st.seedId) : undefined
  const prior = st.made.map((id) => db.get('songs', id)?.title).filter((t): t is string => !!t && t !== 'Untitled')
  const n = st.made.length + 1
  const workspaceId = await radioWorkspace()
  const fresh = prior.length ? ` A different song from the ones it already played (${prior.slice(-8).map((t) => `“${t}”`).join(', ')}): a new title, story and hook.` : ' A new title, story and hook.'
  let input: MusicCreateInput
  if (defaultLlm()) {
    const description = seed
      ? `A new song for a radio station of songs like “${seed.title}”: the same sound, mood and energy (${seed.style || 'its style'}).${seed.description ? ` The original was about: ${seed.description}.` : ''}${st.prompt ? ` The station: ${st.prompt}.` : ''}${fresh}`
      : `Song ${n} on a radio station: ${st.prompt}.${fresh}`
    input = {
      mode: 'simple',
      model: st.model,
      description,
      instrumental: st.instrumental,
      vocalGender: st.vocalGender,
      language: st.language,
      count: 1,
      workspaceId,
      // The seed's sound leads (its style words become the writer's hint).
      ...(seed ? { inspo: { songIds: [seed.id] } } : {})
    }
  } else {
    // No text model: instrumentals in the station's sound.
    const first = st.made[0] ? db.get('songs', st.made[0]) : undefined
    input = { mode: 'advanced', model: st.model, style: seed?.style || first?.style || st.prompt || '', instrumental: true, title: `${st.title.replace(/ radio$/i, '')} ${n}`, count: 1, workspaceId }
  }
  // On air as "Writing the next song" from the moment it exists (not only once it's queued).
  const [song] = await createSongs(input, {
    background: true,
    onSongs: ([s]) => {
      const now = useRadio.getState().station
      if (s && now?.id === st.id && !now.next) patch({ next: s.id })
    }
  })
  if (!song) throw new Error('The song was canceled.')
  return song
}

// ─── Watching it land ────────────────────────────────────────────────────────

let watcher: ReturnType<typeof setInterval> | undefined

function stopWatching(): void {
  clearInterval(watcher)
  watcher = undefined
}

function watch(stationId: string, songId: ID): void {
  stopWatching()
  watcher = setInterval(() => {
    const st = useRadio.getState().station
    if (!st || st.id !== stationId) return stopWatching()
    const s = db.get('songs', songId)
    if (!s || s.trashedAt) {
      stopWatching()
      patch({ next: undefined })
      void ensureNext()
      return
    }
    if (s.status === 'error') {
      stopWatching()
      failed(stationId, s.error ?? 'the render failed')
      return
    }
    if (!playable(s)) return
    stopWatching()
    landed(st, s)
  }, 1500)
}

function landed(st: AiStation, song: Song): void {
  const p = usePlayer.getState()
  // Waiting at the end (or nothing on yet): it plays now; otherwise it's next in line, and the song after it starts
  // being made once it plays (`ensureNext` on the player's index change).
  const now = !!st.waiting || !p.queue.length
  patch({ next: undefined, made: [...st.made, song.id], failures: 0, error: undefined, waiting: false })
  p.pushRadio(song.id, now)
  if (now && !st.made.length && !st.seedId) toast.success(`On air: ${song.title}`, st.title)
}

// The player and the station: Next on the last song / the queue running out waits for the song being made; playing
// anything else ends the station.
setRadioDriver('ai', {
  ranOut: () => {
    const st = useRadio.getState().station
    if (!st) return
    patch({ waiting: true })
    if (!st.next) {
      if (st.failures >= MAX_FAILURES) retryAiRadio()
      else void ensureNext()
    }
    toast.info('Next song in a moment', 'It’s still being made — it plays as soon as it’s ready.')
  }
})

usePlayer.subscribe((s, prev) => {
  const st = useRadio.getState().station
  if (!st) return
  if (s.radio?.ai !== st.id) {
    if (prev.radio?.ai === st.id) endStation()
    return
  }
  if (s.index !== prev.index || s.queue !== prev.queue || s.radio !== prev.radio) void ensureNext()
})

// ─── For the UI ──────────────────────────────────────────────────────────────

export interface RadioStatus {
  station?: AiStation
  /** The song being made. */
  next?: Song
  /** 0–1 while it renders. */
  progress?: number
  /** "Writing the next song", "Rendering the next song · 45%"… */
  label?: string
}

/** The station and how its next song is coming along. */
export function useRadioStatus(): RadioStatus {
  const station = useRadio((s) => s.station)
  const next = useDoc('songs', station?.next)
  const job = useGen((s) => (next?.jobId ? s.jobs[next.jobId] : undefined))
  const queue = usePlayer((s) => s.queue)
  const index = usePlayer((s) => s.index)
  const [, tick] = useState(0)
  // A finished render waits a moment for main to attach the audio: keep the label honest meanwhile.
  useEffect(() => {
    if (!next) return
    const t = setInterval(() => tick((n) => n + 1), 2000)
    return () => clearInterval(t)
  }, [next])
  if (!station) return {}
  const progress = job?.progress?.max ? job.progress.value / job.progress.max : undefined
  const ahead = queue.slice(index + 1).map((id) => db.get('songs', id)).find((s) => !!s && station.made.includes(s.id))
  const what = station.made.length || station.seedId ? 'the next song' : 'the first song'
  let label: string | undefined
  if (next) {
    if (next.status === 'writing') label = `Writing ${what}`
    else if (next.status === 'queued') label = `${what.charAt(0).toUpperCase()}${what.slice(1)} is queued`
    else if (next.status === 'rendering') label = job?.status === 'queued' ? `${what.charAt(0).toUpperCase()}${what.slice(1)} is waiting for the GPU` : `Rendering ${what}${progress !== undefined ? ` · ${Math.round(progress * 100)}%` : ''}`
    else label = `Finishing ${what}`
  } else if (ahead) label = `Up next: ${ahead.title}`
  else if (station.failures >= MAX_FAILURES) label = 'Stopped making songs'
  else if (station.error) label = 'Trying again…'
  return { station, next, progress, label }
}
