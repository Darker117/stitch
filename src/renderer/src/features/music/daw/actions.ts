// Commands the DAW page, its menus and the keyboard share: clip edits (split, duplicate, copy/paste,
// delete), tracks, loop, automation lanes, takes, adding library songs / files / MIDI, Get stems, and
// project-level actions (rename, duplicate, share / import .stitchsong).
import { create } from 'zustand'
import { nanoid } from 'nanoid'
import type { DawAutomation, DawClip, DawProject, DawTrack, MusicToolRun, Song, SongStem } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { db, loadCollection } from '@/stores/db'
import { errorText, invoke, on } from '@/lib/api'
import { toast, useToasts } from '@/stores/toast'
import { ACCEPT } from '@/components/media'
import { useDaw } from './store'
import { instruments } from './fx/registry'
import type { FxTarget } from './contract'
import { barSec, chooseTake, clipEnd, colorFor, makeTrack, snapTime, splitClip, SONG_COLOR, type AutoPoint } from './model'
import { safeName } from './export'
import { useDawUi } from './ui'

const st = () => useDaw.getState()
const project = (): DawProject | null => st().project

/** Several store changes (some after awaits) as one undo step. */
async function oneStep<T>(fn: () => Promise<T>): Promise<T> {
  st().beginGesture()
  try {
    return await fn()
  } finally {
    st().endGesture()
  }
}

// ─── Clips ───────────────────────────────────────────────────────────────────

function selectedClips(): { track: DawTrack; clip: DawClip }[] {
  const p = project()
  if (!p) return []
  const ids = new Set(st().selection.clipIds)
  return p.tracks.flatMap((track) => track.clips.filter((c) => ids.has(c.id)).map((clip) => ({ track, clip })))
}

/** S: split the selected clips (or the selected track's clips) at the playhead. */
export function splitAtPlayhead(): void {
  const p = project()
  if (!p) return
  const t = st().transport.time
  let targets = selectedClips().filter(({ clip }) => clip.start < t && clipEnd(clip) > t)
  if (!targets.length) {
    const track = p.tracks.find((x) => x.id === st().selection.trackId)
    targets = (track?.clips ?? []).filter((c) => c.start < t && clipEnd(c) > t).map((clip) => ({ track: track!, clip }))
  }
  if (!targets.length) return
  const ids = new Set(targets.map((x) => x.clip.id))
  const newSel: ID[] = []
  st().update((d) => {
    for (const track of d.tracks) {
      const next: DawClip[] = []
      for (const c of track.clips) {
        const parts = ids.has(c.id) ? splitClip(c, t, d.bpm) : null
        if (!parts) {
          next.push(c)
          continue
        }
        next.push(parts[0], parts[1])
        newSel.push(parts[1].id)
        for (const take of track.takes ?? []) if (take.clips.some((x) => x.id === c.id)) take.clips.push({ ...parts[1] })
      }
      track.clips = next
    }
  }, 'split')
  st().select({ clipIds: newSel })
}

/** Ctrl+D: copies placed right after the selection. */
export function duplicateSelection(): void {
  const sel = selectedClips()
  if (!sel.length) return
  const start = Math.min(...sel.map((x) => x.clip.start))
  const span = Math.max(...sel.map((x) => clipEnd(x.clip))) - start
  const copies: ID[] = []
  st().update((d) => {
    for (const { track, clip } of sel) {
      const t = d.tracks.find((x) => x.id === track.id)
      if (!t) continue
      const id = nanoid(10)
      copies.push(id)
      t.clips.push({ ...structuredClone(clip), id, start: clip.start + span })
    }
  }, 'duplicate')
  st().select({ clipIds: copies })
}

export function deleteSelection(): void {
  const ids = st().selection.clipIds
  if (ids.length) st().removeClips(ids)
}

export function copySelection(cut = false): void {
  const p = project()
  const sel = selectedClips()
  if (!p || !sel.length) return
  const minTrack = Math.min(...sel.map((x) => p.tracks.findIndex((t) => t.id === x.track.id)))
  useDawUi.setState({
    clipboard: {
      start: Math.min(...sel.map((x) => x.clip.start)),
      items: sel.map(({ track, clip }) => ({ trackIndex: p.tracks.findIndex((t) => t.id === track.id) - minTrack, kind: track.kind, clip: structuredClone(clip) }))
    }
  })
  if (cut) deleteSelection()
}

/** Ctrl+V: at the playhead, from the selected track down (new tracks when kinds don't fit). */
export function paste(): void {
  const p = project()
  const cb = useDawUi.getState().clipboard
  if (!p || !cb) return
  const at = st().transport.time
  const base = Math.max(0, p.tracks.findIndex((t) => t.id === st().selection.trackId))
  const pasted: ID[] = []
  st().update((d) => {
    for (const item of cb.items) {
      let track = d.tracks[base + item.trackIndex]
      if (!track || track.kind !== item.kind) {
        track = { id: nanoid(10), name: item.kind === 'midi' ? 'MIDI' : 'Audio', kind: item.kind, color: item.clip.color ?? colorFor('', d.tracks.length), volume: 1, pan: 0, effects: [], automation: [], clips: [] }
        if (item.kind === 'midi') {
          const type = instruments.list()[0]?.id ?? 'synth'
          track.instrument = { type, params: instruments.defaults(type) }
        }
        d.tracks.push(track)
      }
      const id = nanoid(10)
      pasted.push(id)
      track.clips.push({ ...structuredClone(item.clip), id, start: at + (item.clip.start - cb.start) })
    }
  }, 'paste')
  st().select({ clipIds: pasted })
}

export function selectAllClips(): void {
  const p = project()
  if (p) st().select({ clipIds: p.tracks.flatMap((t) => t.clips.map((c) => c.id)) })
}

export function toggleClipMute(ids: ID[]): void {
  const set = new Set(ids)
  st().update((d) => {
    for (const t of d.tracks) for (const c of t.clips) if (set.has(c.id)) c.muted = !c.muted
  }, 'clip-mute')
}

export function reverseClips(ids: ID[]): void {
  const set = new Set(ids)
  st().update((d) => {
    for (const t of d.tracks) for (const c of t.clips) if (set.has(c.id) && c.assetId) c.reverse = !c.reverse
  }, 'reverse')
}

// ─── Tracks ──────────────────────────────────────────────────────────────────

export function setTrack(id: ID, patch: Partial<DawTrack>, label?: string): void {
  st().update((d) => {
    const i = d.tracks.findIndex((t) => t.id === id)
    if (i >= 0) d.tracks[i] = { ...d.tracks[i], ...patch, id }
  }, label)
}

export function toggleMute(id: ID): void {
  const t = project()?.tracks.find((x) => x.id === id)
  if (t) setTrack(id, { mute: !t.mute })
}

export function toggleSolo(id: ID): void {
  const t = project()?.tracks.find((x) => x.id === id)
  if (t) setTrack(id, { solo: !t.solo })
}

export function toggleArm(id: ID): void {
  st().update((d) => {
    for (const t of d.tracks) t.armed = t.id === id ? !t.armed : false
  })
}

export function duplicateTrack(id: ID): void {
  const p = project()
  const i = p?.tracks.findIndex((t) => t.id === id) ?? -1
  if (!p || i < 0) return
  const src = p.tracks[i]
  const copy: DawTrack = structuredClone(src)
  copy.id = nanoid(10)
  copy.name = `${src.name} copy`
  copy.solo = false
  copy.armed = false
  const fxIds = new Map<ID, ID>()
  copy.effects = copy.effects.map((e) => {
    const nid = nanoid(10)
    fxIds.set(e.id, nid)
    return { ...e, id: nid }
  })
  copy.automation = copy.automation.map((a) => ({ ...a, id: nanoid(10), target: a.target.replace(/^fx:([^:]+):/, (m, fx: string) => (fxIds.has(fx) ? `fx:${fxIds.get(fx)}:` : m)) }))
  const clipIds = new Map<ID, ID>()
  copy.clips = copy.clips.map((c) => {
    const nid = nanoid(10)
    clipIds.set(c.id, nid)
    return { ...c, id: nid }
  })
  copy.takes = copy.takes?.map((k) => ({ ...k, id: nanoid(10), clips: k.clips.map((c) => ({ ...c, id: clipIds.get(c.id) ?? nanoid(10) })) }))
  st().update((d) => {
    d.tracks.splice(i + 1, 0, copy)
  })
  st().select({ trackId: copy.id, clipIds: [] })
}

export function moveTrack(id: ID, to: number): void {
  st().update((d) => {
    const i = d.tracks.findIndex((t) => t.id === id)
    if (i < 0) return
    const [t] = d.tracks.splice(i, 1)
    d.tracks.splice(Math.max(0, Math.min(d.tracks.length, to)), 0, t)
  })
}

// ─── Tempo ───────────────────────────────────────────────────────────────────

/**
 * New tempo. MIDI clips and warped audio stay on their bars (their times scale); plain audio keeps its
 * place in seconds, as recorded.
 */
export function setBpm(bpm: number): void {
  const p = project()
  if (!p || !bpm || bpm === p.bpm) return
  const k = p.bpm / bpm
  st().update((d) => {
    for (const t of d.tracks)
      for (const c of t.clips) {
        if (c.notes) {
          c.start *= k
          c.duration *= k
          c.offset *= k
        } else if (c.warp?.on && !c.warp.rate) {
          c.start *= k
          c.duration *= k
        }
      }
    d.bpm = bpm
  }, 'bpm')
}

export function setTimeSignature(ts: [number, number]): void {
  st().update((d) => void (d.timeSignature = ts), 'time-signature')
}

// ─── Loop ────────────────────────────────────────────────────────────────────

/** L: loop on/off; the first time it loops the selected range or the next four bars. */
export function toggleLoop(): void {
  const p = project()
  if (!p) return
  if (p.loop && p.loop.end > p.loop.start) {
    st().update((d) => {
      d.loop = { ...d.loop!, on: !d.loop!.on }
    }, 'loop')
    return
  }
  const r = st().selection.range
  const bar = barSec(p)
  const start = r ? r.start : Math.floor(st().transport.time / bar) * bar
  const end = r ? r.end : start + 4 * bar
  st().update((d) => {
    d.loop = { start, end, on: true }
  }, 'loop')
}

export function setLoopRange(start: number, end: number, on?: boolean): void {
  st().update((d) => {
    d.loop = { start: Math.min(start, end), end: Math.max(start, end), on: on ?? d.loop?.on ?? false }
  }, 'loop-range')
}

// ─── Automation ──────────────────────────────────────────────────────────────

/** Edit a lane's points (creating the lane on first use). */
export function editLane(owner: FxTarget, target: string, fn: (points: AutoPoint[]) => AutoPoint[], label = `lane:${owner}:${target}`): void {
  st().update((d) => {
    const o: { automation: DawAutomation[] } | undefined = owner === 'master' ? d.master : d.tracks.find((t) => t.id === owner)
    if (!o) return
    let lane = o.automation.find((a) => a.target === target)
    if (!lane) {
      lane = { id: nanoid(10), target, on: true, points: [] }
      o.automation.push(lane)
    }
    lane.points = fn(lane.points).sort((a, b) => a.time - b.time)
  }, label)
}

export function setLaneOn(owner: FxTarget, target: string, on: boolean): void {
  st().update((d) => {
    const o: { automation: DawAutomation[] } | undefined = owner === 'master' ? d.master : d.tracks.find((t) => t.id === owner)
    const lane = o?.automation.find((a) => a.target === target)
    if (lane) lane.on = on
  })
}

export function clearLane(owner: FxTarget, target: string): void {
  st().update((d) => {
    const o: { automation: DawAutomation[] } | undefined = owner === 'master' ? d.master : d.tracks.find((t) => t.id === owner)
    if (o) o.automation = o.automation.filter((a) => a.target !== target)
  })
}

// ─── Takes ───────────────────────────────────────────────────────────────────

export function pickTake(trackId: ID, takeId: ID): void {
  st().update((d) => {
    const t = d.tracks.find((x) => x.id === trackId)
    if (t) chooseTake(t, takeId)
  }, 'take')
}

export function deleteTake(trackId: ID, takeId: ID): void {
  st().update((d) => {
    const t = d.tracks.find((x) => x.id === trackId)
    const take = t?.takes?.find((k) => k.id === takeId)
    if (!t || !take) return
    const ids = new Set(take.clips.map((c) => c.id))
    t.clips = t.clips.filter((c) => !ids.has(c.id))
    t.takes = t.takes!.filter((k) => k.id !== takeId)
  })
}

// ─── Adding audio ────────────────────────────────────────────────────────────

const AUDIO_EXT = new Set(ACCEPT.audio)
const MIDI_EXT = new Set(['mid', 'midi'])
const ext = (p: string): string => p.split('.').pop()?.toLowerCase() ?? ''

/** Put an audio asset on a track (or a new track) at a time. */
export async function placeAsset(assetId: ID, opts: { trackId?: ID; time?: number; name?: string; trackName?: string; color?: string; stemOf?: DawTrack['stemOf'] } = {}): Promise<ID | undefined> {
  const s = st()
  const p = s.project
  if (!p) return undefined
  return oneStep(async () => {
    let trackId = opts.trackId
    const target = trackId ? p.tracks.find((t) => t.id === trackId) : undefined
    if (!target || target.kind !== 'audio') {
      const asset = db.get('assets', assetId)
      const name = opts.trackName ?? opts.name ?? asset?.name?.replace(/\.[a-z0-9]+$/i, '') ?? 'Audio'
      trackId = s.addTrack({ kind: 'audio', name, color: opts.color ?? colorFor(name, p.tracks.length), stemOf: opts.stemOf })
    }
    const id = await st().addClip(trackId!, { assetId, start: opts.time ?? s.transport.time, name: opts.name })
    st().select({ trackId, clipIds: id ? [id] : [] })
    return id
  })
}

/** A whole split dropped from the song lists (a stack of stems): each part on its own new track at `time`, one undo step. */
export async function placeStems(json: string, time?: number): Promise<void> {
  let parts: { assetId: ID; label: string; title?: string; songId?: ID }[]
  try {
    parts = JSON.parse(json)
  } catch {
    return
  }
  const s = st()
  if (!s.project || !Array.isArray(parts) || !parts.length) return
  const start = time ?? s.transport.time
  await oneStep(async () => {
    let last: { trackId: ID; clipId?: ID } | undefined
    for (const [i, part] of parts.entries()) {
      const trackId = st().addTrack({ kind: 'audio', name: part.label, color: colorFor(part.label, i), stemOf: part.songId ? { songId: part.songId, label: part.label } : undefined })
      const clipId = await st().addClip(trackId, { assetId: part.assetId, start, name: part.title ? `${part.title} (${part.label})` : part.label })
      last = { trackId, clipId }
    }
    if (last) st().select({ trackId: last.trackId, clipIds: last.clipId ? [last.clipId] : [] })
  })
}

export async function placeSong(songId: ID, opts: { trackId?: ID; time?: number } = {}): Promise<void> {
  await loadCollection('songs')
  const song = db.get('songs', songId)
  if (!song?.assetId) {
    toast.error('That song has no audio yet')
    return
  }
  await placeAsset(song.assetId, { ...opts, name: song.title, color: song.kind === 'stem' ? undefined : SONG_COLOR })
}

/** Audio files become clips (on the target track first, then new tracks); MIDI files become MIDI tracks. */
export async function importPaths(paths: string[], opts: { trackId?: ID; time?: number } = {}): Promise<void> {
  const audio = paths.filter((p) => AUDIO_EXT.has(ext(p)))
  const midi = paths.filter((p) => MIDI_EXT.has(ext(p)))
  if (!audio.length && !midi.length) {
    toast.error('Nothing to add', 'Drop audio (wav, mp3, flac, ogg, m4a) or MIDI files.')
    return
  }
  try {
    if (audio.length) {
      const assets = await invoke('assets:import', audio)
      for (const [i, a] of assets.entries()) await placeAsset(a.id, { trackId: i === 0 ? opts.trackId : undefined, time: opts.time })
    }
    for (const path of midi) await importMidi(path, opts.time)
  } catch (err) {
    toast.error('Import failed', errorText(err))
  }
}

/** Files without a path (the phone): upload the bytes first. */
export async function importFiles(files: File[], opts: { trackId?: ID; time?: number } = {}): Promise<void> {
  const paths = files.map((f) => window.stitch.pathForFile?.(f) ?? '').filter(Boolean)
  if (paths.length === files.length) return importPaths(paths, opts)
  for (const [i, f] of files.entries()) {
    const e = ext(f.name)
    if (!AUDIO_EXT.has(e)) continue
    const asset: Asset = await invoke('assets:saveBytes', new Uint8Array(await f.arrayBuffer()), 'audio', e, { name: f.name, source: 'imported' })
    await placeAsset(asset.id, { trackId: i === 0 ? opts.trackId : undefined, time: opts.time })
  }
}

export async function importMidi(path: string, time?: number): Promise<void> {
  const m = await invoke('music:readMidi', path)
  const s = st()
  const p = s.project
  if (!p) return
  // An empty project takes the file's tempo.
  if (m.bpm && !p.tracks.some((t) => t.clips.length)) s.update((d) => void (d.bpm = Math.round(m.bpm * 100) / 100), 'bpm')
  const at = time ?? s.transport.time
  const file = path.split(/[\\/]/).pop()?.replace(/\.midi?$/i, '') ?? 'MIDI'
  await oneStep(async () => {
    for (const tr of m.tracks) {
      if (!tr.notes.length) continue
      const drums = /drum|perc|kit/i.test(tr.name)
      const name = tr.name || file
      const type = drums && instruments.get('drums') ? 'drums' : undefined
      const id = st().addTrack({ kind: 'midi', name, color: colorFor(drums ? 'drums' : name, p.tracks.length), instrument: type ? { type, params: instruments.defaults(type) } : undefined })
      await st().addClip(id, { notes: tr.notes, start: at, name })
    }
  })
}

export async function pickAndImport(): Promise<void> {
  const paths = await invoke('sys:pickFiles', { multi: true, title: 'Add audio or MIDI', filters: [{ name: 'Audio or MIDI', extensions: [...ACCEPT.audio, 'mid', 'midi'] }] })
  if (paths.length) await importPaths(paths)
}

// ─── Get stems ───────────────────────────────────────────────────────────────

export const useStemRuns = create<Record<ID, MusicToolRun>>(() => ({}))

/** The library song a track plays (full-mix tracks opened from a song). */
export function songOfTrack(track: DawTrack): Song | undefined {
  if (track.stemOf) return undefined
  const assetId = track.clips.find((c) => c.assetId)?.assetId
  if (!assetId) return undefined
  // The song the project was opened from wins when several songs share the audio.
  const own = project()?.songId ? db.get('songs', project()!.songId!) : undefined
  if (own?.assetId === assetId) return own
  return db.all('songs').find((s) => s.assetId === assetId && s.kind !== 'stem' && !s.trashedAt)
}

/** Split a track's audio into stems; when done they land as tracks under it (the full mix muted). */
export async function getStems(trackId: ID, split: 2 | 4 | 6 | 'full' = 6): Promise<void> {
  const p = project()
  const track = p?.tracks.find((t) => t.id === trackId)
  const clip = track?.clips.find((c) => c.assetId)
  if (!p || !track || !clip?.assetId) return
  // One split per track at a time (a second would add its stems twice).
  if (useStemRuns.getState()[trackId]) {
    toast.info('Already splitting', `${track.name} is being split into stems — they land under it.`)
    return
  }
  const song = songOfTrack(track)
  // The project it lands in, even if another one is open when it's done.
  const projectId = p.id
  try {
    const run = await invoke('music:stems', clip.assetId, { split, songId: song?.id })
    useStemRuns.setState({ [trackId]: run })
    if (run.state !== 'done')
      useToasts.getState().push({
        title: 'Splitting into stems',
        body: `${track.name} — it takes a few minutes; the stems land as tracks under it.`,
        ms: 9000,
        action: { label: 'Cancel', run: () => void invoke('music:cancelTool', run.id).catch(() => {}) }
      })
    const done = (r: MusicToolRun): void => {
      if (r.state === 'done' && r.stems?.length) void addStemTracks(projectId, trackId, r.stems, song?.title ?? track.name, clip)
      else if (r.state === 'error') toast.error('Get stems failed', r.error)
      const next = { ...useStemRuns.getState() }
      delete next[trackId]
      useStemRuns.setState(next, true)
    }
    if (run.state === 'done' || run.state === 'error' || run.state === 'canceled') return done(run)
    const off = on('music:tool', (r) => {
      if (r.id !== run.id) return
      useStemRuns.setState({ [trackId]: r })
      if (r.state === 'done' || r.state === 'error' || r.state === 'canceled') {
        off()
        done(r)
      }
    })
  } catch (err) {
    toast.error('Get stems failed', errorText(err))
  }
}

async function addStemTracks(projectId: ID, trackId: ID, stems: SongStem[], title: string, source: DawClip): Promise<void> {
  const s = st()
  const p = s.project
  if (p?.id !== projectId) {
    // Its project was closed meanwhile: the stem tracks go into its saved copy.
    let name = ''
    await db.update('dawProjects', projectId, (d) => {
      const next = structuredClone(d)
      const at = next.tracks.findIndex((t) => t.id === trackId)
      if (at < 0) return d
      name = next.name
      for (const [k, stem] of stems.entries()) {
        const t = makeTrack({ kind: 'audio', name: stem.label, color: colorFor(stem.label, k), stemOf: stem.songId ? { songId: stem.songId, label: stem.label } : undefined }, next.tracks.length)
        t.clips = [{ id: nanoid(10), assetId: stem.assetId, start: source.start, offset: source.offset, duration: source.duration, name: `${title} (${stem.label})` }]
        next.tracks.splice(at + 1 + k, 0, t)
      }
      next.tracks[at] = { ...next.tracks[at], mute: true }
      return { ...next, updatedAt: Date.now() }
    })
    if (name) toast.success('Stems added', `${stems.length} tracks under ${title}, in “${name}”.`)
    return
  }
  const i = p.tracks.findIndex((t) => t.id === trackId)
  if (i < 0) return
  await oneStep(async () => {
    for (const [k, stem] of stems.entries()) {
      const id = s.addTrack({ kind: 'audio', name: stem.label, color: colorFor(stem.label, k), stemOf: stem.songId ? { songId: stem.songId, label: stem.label } : undefined }, i + 1 + k)
      // Same window of the song as the full-mix clip.
      await st().addClip(id, { assetId: stem.assetId, start: source.start, offset: source.offset, duration: source.duration, name: `${title} (${stem.label})` })
    }
    setTrack(trackId, { mute: true })
  })
  toast.success('Stems added', `${stems.length} tracks under ${title}.`)
}

// ─── Project ─────────────────────────────────────────────────────────────────

export function renameProject(name: string): void {
  const n = name.trim()
  if (n) st().update((d) => void (d.name = n), 'rename')
}

export async function duplicateProject(): Promise<ID | undefined> {
  const p = project()
  if (!p) return undefined
  await st().flush()
  const now = Date.now()
  const copy: DawProject = { ...structuredClone(p), id: nanoid(10), name: `${p.name} (copy)`, createdAt: now, updatedAt: now }
  await db.put('dawProjects', copy)
  return copy.id
}

/** Share Project: a .stitchsong with the project and every audio file it uses. */
export async function shareProject(): Promise<void> {
  const p = project()
  if (!p) return
  await st().flush()
  const dest = await invoke('sys:saveDialog', { defaultPath: `${safeName(p.name)}.stitchsong`, filters: [{ name: 'Stitch song', extensions: ['stitchsong'] }] })
  if (!dest) return
  try {
    await invoke('music:exportProject', p.id, dest)
    toast.success('Project shared', dest)
  } catch (err) {
    toast.error('Couldn’t write the project', errorText(err))
  }
}

export async function importProject(): Promise<ID | undefined> {
  const [path] = await invoke('sys:pickFiles', { title: 'Open a .stitchsong', filters: [{ name: 'Stitch song', extensions: ['stitchsong'] }] })
  if (!path) return undefined
  try {
    return await invoke('music:importProject', path)
  } catch (err) {
    toast.error('Couldn’t open that project', errorText(err))
    return undefined
  }
}

/** Snap a time to the grid of the current snap setting. */
export function snapped(t: number, step: number): number {
  return snapTime(t, step)
}
