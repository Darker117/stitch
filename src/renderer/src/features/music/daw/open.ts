// Entry points other music pages use: a new empty project, and "Open in Studio" (a song, with its stems
// as tracks coloured per instrument when it has them).
import { nanoid } from 'nanoid'
import type { DawClip, DawProject, DawTrack, Song } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { db, loadCollection } from '@/stores/db'
import { invoke } from '@/lib/api'
import { colorFor, emptyProject, makeTrack, SONG_COLOR } from './model'

/** New empty project → its id (the caller navigates to `/studio/music/project/<id>`). */
export async function newDawProject(name?: string): Promise<ID> {
  const p = emptyProject(name?.trim() || 'Untitled Project')
  await db.put('dawProjects', p)
  return p.id
}

const LAST_KEY = 'stitch.music.lastDaw'

/** The DAW remembers the project it last had open (per machine), for the music studio's DAW tab. */
export function rememberDaw(id: ID): void {
  try {
    localStorage.setItem(LAST_KEY, id)
  } catch {
    // Storage unavailable: the DAW tab falls back to the newest project.
  }
}

/** The project the DAW tab opens: the one last open, else the most recently edited, else a new one. */
export async function lastDawProject(): Promise<ID> {
  await loadCollection('dawProjects')
  let last: string | null = null
  try {
    last = localStorage.getItem(LAST_KEY)
  } catch {
    last = null
  }
  if (last && db.get('dawProjects', last)) return last
  const newest = db.all('dawProjects').sort((a, b) => b.updatedAt - a.updatedAt)[0]
  return newest?.id ?? newDawProject()
}

async function assetDuration(id: ID): Promise<number | undefined> {
  const a = db.get('assets', id) ?? ((await invoke('db:get', 'assets', id)) as Asset | null)
  if (a?.duration) return a.duration
  if (!a) return undefined
  try {
    return (await invoke('assets:probe', a.path)).duration
  } catch {
    return undefined
  }
}

const TS: Record<string, [number, number]> = { '2': [2, 4], '3': [3, 4], '4': [4, 4], '6': [6, 8] }

/** The song as it plays in the studio: its tempo, metre and key. */
function songMeta(song: Song): Pick<DawProject, 'bpm' | 'timeSignature' | 'key'> {
  const bpm = Number(song.bpm ?? song.params?.bpm ?? song.input?.bpm) || 120
  const ts = String(song.params?.timeSignature ?? song.input?.timeSignature ?? '4')
  return { bpm, timeSignature: TS[ts] ?? [4, 4], key: song.key ?? (song.params?.key as string | undefined) }
}

async function clipFor(assetId: ID, name: string, fallback?: number): Promise<DawClip> {
  const duration = (await assetDuration(assetId)) ?? fallback ?? 30
  return { id: nanoid(10), name, start: 0, duration, offset: 0, assetId }
}

/** Stem tracks for a song's stems (added under the song, full mix muted). */
export async function stemTracks(song: Song, startIndex: number): Promise<DawTrack[]> {
  const out: DawTrack[] = []
  for (const [i, stem] of (song.stems ?? []).entries()) {
    const clip = await clipFor(stem.assetId, `${song.title} (${stem.label})`, song.duration)
    out.push(makeTrack({ kind: 'audio', name: stem.label, color: colorFor(stem.label, i), clips: [clip], stemOf: { songId: song.id, label: stem.label } }, startIndex + i))
  }
  return out
}

/** "Open in Studio": a project with the song (and its stems, when it has them) as tracks → its id. */
export async function openSongInStudio(songId: ID): Promise<ID> {
  await loadCollection('songs')
  const song = db.get('songs', songId) ?? ((await invoke('db:get', 'songs', songId)) as Song | null)
  if (!song) throw new Error('That song is no longer in the library')
  if (!song.assetId) throw new Error('This song has no audio yet')
  const p = emptyProject(song.title || 'Untitled Project')
  Object.assign(p, songMeta(song), { songId: song.id })
  const stems = await stemTracks(song, 1)
  const full = makeTrack({ kind: 'audio', name: song.title || 'Song', color: SONG_COLOR, height: 150, mute: stems.length > 0, clips: [await clipFor(song.assetId, song.title || 'Song', song.duration)] }, 0)
  p.tracks = [full, ...stems]
  await db.put('dawProjects', p)
  return p.id
}

/**
 * Delete a DAW project: into the Trash with its saved versions (main takes them along — each a full snapshot, so they
 * never keep its recordings "in use" on their own). Its Studio Agent conversation stays on this device, so a restore
 * has it back. Songs and audio in the library stay.
 */
export async function deleteDawProject(id: ID): Promise<void> {
  await loadCollection('dawVersions').catch(() => {})
  await db.remove('dawProjects', id)
  // Versions main didn't take (an older PC): gone with it.
  for (const v of db.all('dawVersions').filter((x) => x.projectId === id)) await db.remove('dawVersions', v.id).catch(() => {})
}
