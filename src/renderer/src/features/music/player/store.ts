// The music player: one HTMLAudioElement for the whole music studio, a queue with shuffle / repeat,
// Song radio, play counts (`plays` / `playedAt` on the song), the OS media keys (Media Session) and the
// queue + volume kept across launches. Free radio's tracks and live stations play here too: they're songs that
// stream (`Song.web` / `Song.live`), held in memory (`useWebSongs`) until they're kept (liked, put in a playlist,
// downloaded) as real song documents with the same id.
import { startTransition, useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import type { ID } from '@shared/types'
import type { Song } from '@shared/music'
import { errorText, fileUrl, invoke, thumbUrl } from '@/lib/api'
import { db, useDoc } from '@/stores/db'
import { claimPlayback } from '@/components/audio'
import { toast } from '@/stores/toast'
import { playable, shuffled, similarSongs } from '../library/song-utils'
import { setBusy } from '@/lib/idle'
import { isPhone } from '@/lib/platform'

export type RepeatMode = 'off' | 'all' | 'one'

export interface PlayerState {
  queue: ID[]
  /** The queue as it was before shuffle went on (restored when it goes off). */
  unshuffled?: ID[]
  index: number
  playing: boolean
  /** Waiting for the file (buffering / loading). */
  loading: boolean
  time: number
  duration: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeat: RepeatMode
  /**
   * Song radio: the queue keeps growing with songs like the seed from the library — or, with `ai` (the station's id,
   * `engine/radio.ts`), with new songs Stitch makes while the one before plays; with `free` (`radio/free.ts`), with
   * free radio's tracks from the internet.
   */
  radio?: { seedId?: ID; title: string; ai?: string; free?: string }

  /** Play these songs from `index` (the list the click came from becomes the queue). */
  play(songIds: ID[], index?: number): void
  /** Play one song, keeping the queue if it's in it. */
  playSong(id: ID): void
  toggle(): void
  pause(): void
  resume(): void
  next(): void
  prev(): void
  seek(seconds: number): void
  setVolume(v: number): void
  toggleMute(): void
  toggleShuffle(): void
  cycleRepeat(): void
  /** Add to the queue: right after the current song, or at the end. */
  enqueue(ids: ID[], where?: 'next' | 'end'): void
  removeAt(index: number): void
  /** Replace the queue order (drag to reorder); the current song keeps playing. */
  reorder(ids: ID[]): void
  /** Clear what's coming up (the current song stays). */
  clearUpcoming(): void
  startRadio(seedId: ID): void
  /** AI radio: a song it made joins the end of the queue (and plays now when `play`), the station kept. */
  pushRadio(id: ID, play: boolean): void
  /** Free radio: more songs at the end of the queue (quietly; the station kept). */
  appendQueue(ids: ID[]): void
}

/** A radio's side of the player (`engine/radio.ts`, `radio/free.ts`): told when the queue ran out before more came. */
export interface RadioDriver {
  /** The last song ended (or Next was pressed on it) while the next one is still on its way. */
  ranOut(): void
}

const radioDrivers: Partial<Record<'ai' | 'free', RadioDriver>> = {}
export function setRadioDriver(kind: 'ai' | 'free', d: RadioDriver | null): void {
  radioDrivers[kind] = d ?? undefined
}
const driverFor = (r: PlayerState['radio']): RadioDriver | undefined => (r?.ai ? radioDrivers.ai : r?.free ? radioDrivers.free : undefined)

const KEY = 'stitch.music.player'

interface Saved {
  queue?: ID[]
  index?: number
  volume?: number
  muted?: boolean
  shuffle?: boolean
  repeat?: RepeatMode
  time?: number
}

function readSaved(): Saved {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Saved
  } catch {
    return {}
  }
}

const saved = readSaved()

// ─── Songs that stream (free radio) ──────────────────────────────────────────

/** Free radio's tracks and stations the player knows about but the library doesn't keep (yet). */
export const useWebSongs = create<{ items: Record<ID, Song> }>(() => ({ items: {} }))

export function rememberWebSongs(songs: Song[]): void {
  if (!songs.length) return
  useWebSongs.setState((s) => ({ items: { ...s.items, ...Object.fromEntries(songs.map((x) => [x.id, x])) } }))
}

/** A song by id: the library's, else one that streams. */
export function songNow(id: ID | undefined): Song | undefined {
  return id ? (db.get('songs', id) ?? useWebSongs.getState().items[id]) : undefined
}

/** `useDoc('songs', id)` that also knows free radio's songs. */
export function useSong(id: ID | undefined): Song | undefined {
  const doc = useDoc('songs', id)
  const web = useWebSongs((s) => (id ? s.items[id] : undefined))
  return doc ?? web
}

// ─── The audio element ───────────────────────────────────────────────────────

let audioEl: HTMLAudioElement | null = null
/** Song loaded into the element, and whether its play was counted. */
let loadedId: ID | null = null
let counted = false
let loadToken = 0
/** Resume point for the first play after a restart. */
let resumeAt = saved.time && saved.time > 2 ? saved.time : 0
/** Where the loaded song should start once its length is known. */
let pendingResume = 0
/** Recordings saved as .webm carry no length: the element is sent to the end once (muted) to learn it. */
let probing: { muted: boolean; timer: ReturnType<typeof setTimeout> } | null = null

function audio(): HTMLAudioElement {
  if (audioEl) return audioEl
  const a = new Audio()
  a.preload = 'auto'
  a.volume = saved.volume ?? 0.9
  a.muted = !!saved.muted
  a.addEventListener('play', () => usePlayer.setState({ playing: true }))
  a.addEventListener('pause', () => usePlayer.setState({ playing: false, time: a.currentTime }))
  // On a phone the link to the PC stays open in the background while music plays (plays counted, the queue topped up).
  if (isPhone) usePlayer.subscribe((st, prev) => st.playing !== prev.playing && setBusy('audio', st.playing))
  a.addEventListener('waiting', () => usePlayer.setState({ loading: true }))
  a.addEventListener('canplay', () => usePlayer.setState({ loading: false }))
  a.addEventListener('playing', () => {
    usePlayer.setState({ loading: false })
    if (loadedId && !counted) {
      counted = true
      const id = loadedId
      const s = db.get('songs', id)
      if (s) void db.patch('songs', id, { plays: (s.plays ?? 0) + 1, playedAt: Date.now() }).catch(() => {})
      playListeners.forEach((fn) => fn(id))
    }
  })
  // Uploads, recordings and older songs learn their length here.
  const learn = (): void => {
    const d = Number.isFinite(a.duration) ? a.duration : 0
    if (d <= 0) return
    usePlayer.setState({ duration: d })
    const s = loadedId ? db.get('songs', loadedId) : undefined
    if (s && !s.duration) void db.patch('songs', s.id, { duration: d }).catch(() => {})
    if (pendingResume) {
      a.currentTime = Math.min(pendingResume, Math.max(0, d - 1))
      pendingResume = 0
    }
  }
  const endProbe = (): void => {
    if (!probing) return
    clearTimeout(probing.timer)
    a.muted = probing.muted
    probing = null
    a.currentTime = 0
  }
  a.addEventListener('loadedmetadata', () => {
    // A live station has no end to find.
    if (a.duration === Infinity && !probing && !songNow(loadedId ?? undefined)?.live) {
      probing = { muted: a.muted, timer: setTimeout(endProbe, 3000) }
      a.muted = true
      a.currentTime = 1e101
      return
    }
    learn()
  })
  a.addEventListener('durationchange', () => {
    if (!Number.isFinite(a.duration)) return
    endProbe()
    learn()
  })
  // The playhead is not React state while playing (a 60 fps store update would re-render urgently and starve
  // page navigations): `time` is a snapshot on seek / pause / load; views read it live with usePlayheadFrame /
  // usePlayerTime below.
  a.addEventListener('seeked', () => usePlayer.setState({ time: a.currentTime }))
  a.addEventListener('ended', () => !probing && onEnded())
  a.addEventListener('error', () => {
    if (!a.src) return
    usePlayer.setState({ playing: false, loading: false })
    const s = loadedId ? db.get('songs', loadedId) : undefined
    toast.error('Could not play this song', s ? `“${s.title}” — its audio file is missing or unreadable.` : undefined)
  })
  audioEl = a
  setupMediaSession()
  return a
}

/** Play the element, pausing any other Stitch audio (previews, section pickers). */
function start(a: HTMLAudioElement): Promise<void> {
  claimPlayback(a)
  return a.play()
}

async function songOf(id: ID): Promise<Song | undefined> {
  return songNow(id) ?? ((await invoke('db:get', 'songs', id).catch(() => null)) as Song | null) ?? undefined
}

/** Told when a song starts playing (free radio learns what was listened to). */
const playListeners = new Set<(id: ID) => void>()
export function onSongPlays(fn: (id: ID) => void): () => void {
  playListeners.add(fn)
  return () => playListeners.delete(fn)
}

/** Load the queue's current song into the element (and play it). */
async function load(autoplay: boolean): Promise<void> {
  const { queue, index } = usePlayer.getState()
  const id = queue[index]
  const token = ++loadToken
  const a = audio()
  if (!id) {
    a.pause()
    return
  }
  if (loadedId === id && a.src) {
    if (autoplay) await start(a).catch(() => {})
    return
  }
  const song = await songOf(id)
  const asset = song?.assetId ? (db.get('assets', song.assetId) ?? ((await invoke('db:get', 'assets', song.assetId).catch(() => null)) as { path: string } | null)) : null
  if (token !== loadToken) return
  // A downloaded track plays its file; free radio's others stream.
  const src = asset ? fileUrl(asset.path) : (song?.web?.stream ?? song?.live?.stream)
  if (!song || !src) {
    // Gone or not rendered yet: skip it.
    usePlayer.setState((s) => ({ queue: s.queue.filter((q) => q !== id), index: Math.min(s.index, Math.max(0, s.queue.length - 2)) }))
    if (usePlayer.getState().queue.length) void load(autoplay)
    return
  }
  loadedId = id
  counted = false
  a.src = src
  usePlayer.setState({ time: 0, duration: song.duration ?? 0, loading: autoplay })
  pendingResume = resumeAt
  resumeAt = 0
  updateMediaSession(song)
  if (autoplay) {
    try {
      await start(a)
    } catch (err) {
      if (token === loadToken && (err as Error).name !== 'AbortError') toast.error('Could not play', errorText(err))
    }
  }
}

function onEnded(): void {
  const s = usePlayer.getState()
  if (s.repeat === 'one') {
    const a = audio()
    a.currentTime = 0
    void start(a).catch(() => {})
    return
  }
  if (s.index < s.queue.length - 1) {
    usePlayer.setState({ index: s.index + 1 })
    void load(true)
    return
  }
  // AI / free radio: the next song is still on its way — it plays the moment it's in.
  const driver = driverFor(s.radio)
  if (driver) {
    usePlayer.setState({ playing: false })
    driver.ranOut()
    return
  }
  if (s.radio) {
    extendRadio()
    if (usePlayer.getState().queue.length > s.queue.length) {
      usePlayer.setState({ index: s.index + 1 })
      void load(true)
      return
    }
  }
  if (s.repeat === 'all' && s.queue.length) {
    usePlayer.setState({ index: 0 })
    void load(true)
    return
  }
  usePlayer.setState({ playing: false, time: 0 })
  audio().currentTime = 0
}

/** Radio: add more songs like the last one. */
function extendRadio(): void {
  const s = usePlayer.getState()
  const last = db.get('songs', s.queue[s.queue.length - 1] ?? s.radio?.seedId ?? '')
  const seed = last ?? db.get('songs', s.radio?.seedId ?? '')
  if (!seed) return
  const more = similarSongs(seed, db.all('songs'), 10, new Set(s.queue))
  if (more.length) usePlayer.setState({ queue: [...s.queue, ...more.map((m) => m.id)] })
}

// ─── Media Session (keyboard media keys, the OS media overlay) ───────────────

function setupMediaSession(): void {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined
  if (!ms) return
  const h = (action: MediaSessionAction, fn: MediaSessionActionHandler): void => {
    try {
      ms.setActionHandler(action, fn)
    } catch {
      /* not supported */
    }
  }
  h('play', () => usePlayer.getState().resume())
  h('pause', () => usePlayer.getState().pause())
  h('nexttrack', () => usePlayer.getState().next())
  h('previoustrack', () => usePlayer.getState().prev())
  h('seekto', (d) => d.seekTime !== undefined && usePlayer.getState().seek(d.seekTime))
}

function updateMediaSession(song: Song): void {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : undefined
  if (!ms || typeof MediaMetadata === 'undefined') return
  const cover = song.coverAssetId ? db.get('assets', song.coverAssetId) : undefined
  const art = cover ? thumbUrl(cover.path, 512) : (song.web?.artwork ?? song.live?.favicon)
  try {
    ms.metadata = new MediaMetadata({ title: song.title || 'Untitled', artist: song.web?.artist ?? (song.live ? 'Live radio' : 'Stitch'), album: song.style.slice(0, 80), artwork: art ? [{ src: art, sizes: '512x512' }] : [] })
  } catch {
    /* ignore */
  }
}

// ─── Store ───────────────────────────────────────────────────────────────────

function withIndex(queue: ID[], currentId: ID | undefined, fallback: number): number {
  const i = currentId ? queue.indexOf(currentId) : -1
  return i >= 0 ? i : Math.min(Math.max(0, fallback), Math.max(0, queue.length - 1))
}

export const usePlayer = create<PlayerState>((set, get) => ({
  queue: saved.queue ?? [],
  index: Math.max(0, saved.index ?? 0),
  playing: false,
  loading: false,
  time: resumeAt,
  duration: 0,
  volume: saved.volume ?? 0.9,
  muted: !!saved.muted,
  shuffle: !!saved.shuffle,
  repeat: saved.repeat ?? 'off',
  radio: undefined,

  play: (songIds, index = 0) => {
    const ids = [...new Set(songIds)].filter((id) => playable(songNow(id)))
    const start = songIds[index]
    if (!ids.length || !start) return
    const at = Math.max(0, ids.indexOf(start))
    const cur = get().queue[get().index]
    // The song that's on: play / pause it.
    if (cur === start && loadedId === start && audioEl?.src) {
      get().toggle()
      return
    }
    if (get().shuffle) {
      const rest = shuffled(ids.filter((id) => id !== start))
      set({ queue: [start, ...rest], unshuffled: ids, index: 0, radio: undefined })
    } else set({ queue: ids, unshuffled: undefined, index: at, radio: undefined })
    resumeAt = 0
    void load(true)
  },
  playSong: (id) => {
    const q = get().queue
    const i = q.indexOf(id)
    if (i >= 0) {
      if (i === get().index && loadedId === id) {
        get().toggle()
        return
      }
      set({ index: i })
      resumeAt = 0
      void load(true)
    } else get().play([id], 0)
  },
  toggle: () => (get().playing ? get().pause() : get().resume()),
  pause: () => audioEl?.pause(),
  resume: () => {
    if (!get().queue.length) return
    const a = audio()
    if (loadedId === get().queue[get().index] && a.src) void start(a).catch(() => {})
    else void load(true)
  },
  next: () => {
    const s = get()
    if (!s.queue.length) return
    if (s.index < s.queue.length - 1) set({ index: s.index + 1 })
    else if (driverFor(s.radio)) {
      driverFor(s.radio)!.ranOut()
      return
    } else if (s.radio) {
      extendRadio()
      if (get().queue.length > s.queue.length) set({ index: s.index + 1 })
      else return
    } else set({ index: 0 })
    resumeAt = 0
    void load(true)
  },
  prev: () => {
    const s = get()
    const a = audioEl
    if (a && a.currentTime > 3) {
      a.currentTime = 0
      set({ time: 0 })
      return
    }
    if (!s.queue.length) return
    set({ index: s.index > 0 ? s.index - 1 : s.repeat === 'all' ? s.queue.length - 1 : 0 })
    resumeAt = 0
    void load(true)
  },
  seek: (t) => {
    const a = audio()
    if (!a.src) {
      resumeAt = t
      set({ time: t })
      return
    }
    a.currentTime = Math.max(0, Math.min(t, Number.isFinite(a.duration) ? a.duration : t))
    set({ time: a.currentTime })
  },
  setVolume: (v) => {
    const vol = Math.max(0, Math.min(1, v))
    const a = audio()
    a.volume = vol
    a.muted = false
    set({ volume: vol, muted: false })
  },
  toggleMute: () => {
    const a = audio()
    a.muted = !get().muted
    set({ muted: a.muted })
  },
  toggleShuffle: () => {
    const s = get()
    const cur = s.queue[s.index]
    if (!s.shuffle) {
      const upcoming = shuffled(s.queue.filter((_, i) => i !== s.index))
      const queue = cur ? [cur, ...upcoming] : upcoming
      set({ shuffle: true, unshuffled: s.queue, queue, index: 0 })
    } else {
      const base = s.unshuffled ?? s.queue
      // Songs added while shuffled stay (at the end).
      const queue = [...base.filter((id) => s.queue.includes(id)), ...s.queue.filter((id) => !base.includes(id))]
      set({ shuffle: false, unshuffled: undefined, queue, index: withIndex(queue, cur, s.index) })
    }
  },
  cycleRepeat: () => set((s) => ({ repeat: s.repeat === 'off' ? 'all' : s.repeat === 'all' ? 'one' : 'off' })),
  enqueue: (ids, where = 'end') => {
    const s = get()
    const cur = s.queue[s.index]
    const add = [...new Set(ids)].filter((id) => id !== cur && playable(songNow(id)))
    if (!add.length) return
    const msg = where === 'next' ? (add.length === 1 ? 'Plays next' : `${add.length} songs play next`) : add.length === 1 ? 'Added to the queue' : `Added ${add.length} songs to the queue`
    if (!s.queue.length) {
      set({ queue: add, index: 0 })
      void load(false)
      toast.success(msg)
      return
    }
    // The queue holds each song once: queuing one again moves it.
    const rest = s.queue.filter((id) => !add.includes(id))
    const at = cur ? rest.indexOf(cur) : -1
    const queue = where === 'next' ? [...rest.slice(0, at + 1), ...add, ...rest.slice(at + 1)] : [...rest, ...add]
    const unshuffled = s.unshuffled ? [...s.unshuffled.filter((id) => !add.includes(id)), ...add] : undefined
    set({ queue, unshuffled, index: withIndex(queue, cur, s.index) })
    toast.success(msg)
  },
  removeAt: (i) => {
    const s = get()
    if (i < 0 || i >= s.queue.length) return
    const removed = s.queue[i]
    const queue = s.queue.filter((_, j) => j !== i)
    if (i === s.index) {
      set({ queue, index: Math.min(i, Math.max(0, queue.length - 1)), unshuffled: s.unshuffled?.filter((id) => id !== removed) })
      if (queue.length) void load(s.playing)
      else {
        audioEl?.pause()
        loadedId = null
        if (audioEl) audioEl.removeAttribute('src')
        set({ playing: false, time: 0, duration: 0 })
      }
    } else set({ queue, index: i < s.index ? s.index - 1 : s.index, unshuffled: s.unshuffled?.filter((id) => id !== removed) })
  },
  reorder: (ids) => {
    const s = get()
    set({ queue: ids, index: withIndex(ids, s.queue[s.index], s.index) })
  },
  clearUpcoming: () => {
    const s = get()
    const cur = s.queue[s.index]
    set({ queue: cur ? [cur] : [], index: 0, unshuffled: undefined, radio: undefined })
  },
  startRadio: (seedId) => {
    const seed = db.get('songs', seedId)
    if (!seed) return
    const more = similarSongs(seed, db.all('songs'), 24)
    const queue = [seedId, ...more.map((m) => m.id)]
    set({ queue, unshuffled: undefined, index: 0, radio: { seedId, title: seed.title }, shuffle: false })
    resumeAt = 0
    void load(true)
    toast.info(`${seed.title} radio`, more.length ? `${more.length} songs like it from your library` : 'Nothing similar in your library yet — it plays on its own.')
  },
  pushRadio: (id, play) => {
    const s = get()
    const queue = [...s.queue.filter((q) => q !== id), id]
    const unshuffled = s.unshuffled ? [...s.unshuffled.filter((q) => q !== id), id] : undefined
    if (!play) {
      set({ queue, unshuffled, index: withIndex(queue, s.queue[s.index], s.index) })
      return
    }
    set({ queue, unshuffled, index: queue.length - 1 })
    resumeAt = 0
    void load(true)
  },
  appendQueue: (ids) => {
    const s = get()
    const add = [...new Set(ids)].filter((id) => !s.queue.includes(id) && playable(songNow(id)))
    if (!add.length) return
    set({ queue: [...s.queue, ...add], unshuffled: s.unshuffled ? [...s.unshuffled, ...add] : undefined })
  }
}))

// Keep the queue, volume and modes across launches.
let saveTimer: ReturnType<typeof setTimeout> | undefined
usePlayer.subscribe((s, prev) => {
  if (s.queue === prev.queue && s.index === prev.index && s.volume === prev.volume && s.muted === prev.muted && s.shuffle === prev.shuffle && s.repeat === prev.repeat && s.playing === prev.playing) return
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    try {
      const data: Saved = { queue: s.queue.slice(0, 500), index: s.index, volume: s.volume, muted: s.muted, shuffle: s.shuffle, repeat: s.repeat, time: audioEl?.currentTime ?? s.time }
      localStorage.setItem(KEY, JSON.stringify(data))
    } catch {
      /* storage blocked */
    }
  }, 400)
})

/** The song the player is on. */
export function useCurrentSongId(): ID | undefined {
  return usePlayer((s) => s.queue[s.index])
}

/** Is this song the one playing right now (for rows and covers). */
export function useIsPlaying(id: ID): boolean {
  return usePlayer((s) => s.playing && s.queue[s.index] === id)
}

export function useIsCurrent(id: ID): boolean {
  return usePlayer((s) => s.queue[s.index] === id)
}

/** Current position read straight from the element (for tests and the dev console). */
export function playerElement(): HTMLAudioElement | null {
  return audioEl
}

/** Where the song is right now (read from the element; the store's `time` is only a snapshot). */
export function currentTime(): number {
  return audioEl && audioEl.src ? audioEl.currentTime : usePlayer.getState().time
}

export function currentDuration(): number {
  const d = audioEl && Number.isFinite(audioEl.duration) ? audioEl.duration : 0
  return d || usePlayer.getState().duration
}

/**
 * Calls `fn(time, duration)` every frame while playing (and whenever the player changes) without re-rendering —
 * for seek bars and clocks that write to the DOM themselves.
 */
export function usePlayheadFrame(fn: (time: number, duration: number) => void): void {
  const cb = useRef(fn)
  cb.current = fn
  useEffect(() => {
    let raf = 0
    const loop = (): void => {
      cb.current(currentTime(), currentDuration())
      if (usePlayer.getState().playing) raf = requestAnimationFrame(loop)
    }
    const kick = (): void => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(loop)
    }
    kick()
    const off = usePlayer.subscribe((s, p) => {
      if (s.playing !== p.playing || s.time !== p.time || s.duration !== p.duration || s.index !== p.index || s.queue !== p.queue) kick()
    })
    return () => {
      cancelAnimationFrame(raf)
      off()
    }
  }, [])
}

/** The playhead as React state, 4× a second while playing, at transition priority (never holds up navigation). */
export function usePlayerTime(active = true): number {
  const [t, setT] = useState(currentTime)
  const playing = usePlayer((s) => s.playing)
  const snap = usePlayer((s) => s.time)
  const index = usePlayer((s) => s.index)
  useEffect(() => {
    if (!active) return
    setT(currentTime())
    if (!playing) return
    const id = setInterval(() => startTransition(() => setT(currentTime())), 250)
    return () => clearInterval(id)
  }, [active, playing, snap, index])
  return t
}
