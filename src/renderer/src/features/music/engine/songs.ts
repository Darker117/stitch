// Song documents: workspaces, new songs, what a song holds (its audio, length, the form it was made with), and
// the non-AI edits (ffmpeg in main: crop, remove, reverse, speed, fades) that finish at once as new songs.
import { nanoid } from 'nanoid'
import type { MusicCreateInput, MusicEditRequest, MusicWorkspace, Song, SongOp } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { db, loadCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { useCreateDraft } from '../create/draft'

/** The workspace new songs go to: the form's, else the most recent one, else a new "My Workspace". */
export async function ensureWorkspace(preferred?: ID): Promise<ID> {
  await loadCollection('musicSpaces')
  if (preferred && db.get('musicSpaces', preferred)) return preferred
  // Your own workspaces: the AI radio's is never the default.
  const all = db.all('musicSpaces').filter((w) => !w.radio).sort((a, b) => b.updatedAt - a.updatedAt)
  if (all[0]) return all[0].id
  return (await createWorkspace('My Workspace')).id
}

export async function createWorkspace(name: string): Promise<MusicWorkspace> {
  const now = Date.now()
  const ws: MusicWorkspace = { id: nanoid(10), name: name.trim() || 'My Workspace', createdAt: now, updatedAt: now }
  await db.put('musicSpaces', ws)
  return ws
}

export function newSong(fields: Partial<Song> & Pick<Song, 'kind' | 'title'>): Song {
  const now = Date.now()
  return { id: nanoid(12), style: '', status: 'queued', createdAt: now, updatedAt: now, ...fields }
}

export function songAsset(song: Song | undefined): Asset | undefined {
  return song?.assetId ? db.get('assets', song.assetId) : undefined
}

/** Seconds of audio (the song's, else its asset's). */
export function songSeconds(song: Song | undefined): number {
  return song?.duration ?? songAsset(song)?.duration ?? 0
}

export async function loadSong(id: ID): Promise<Song | undefined> {
  return db.get('songs', id) ?? ((await invoke('db:get', 'songs', id).catch(() => null)) as Song | null) ?? undefined
}

export async function loadAsset(id: ID | undefined): Promise<Asset | undefined> {
  if (!id) return undefined
  return db.get('assets', id) ?? ((await invoke('db:get', 'assets', id).catch(() => null)) as Asset | null) ?? undefined
}

/** The Create form a song was made with (Reuse prompt): its own record, else rebuilt from its fields. */
export function inputOf(song: Song): Partial<MusicCreateInput> {
  if (song.input) return { ...song.input, workspaceId: song.workspaceId ?? song.input.workspaceId }
  if (song.kind === 'sound') return { mode: 'sounds', model: song.model ?? 'auto', description: song.description ?? song.style, sound: song.sound }
  return {
    mode: 'advanced',
    model: song.model ?? 'auto',
    title: song.title,
    style: song.style,
    lyrics: song.instrumental ? '' : song.lyrics,
    instrumental: song.instrumental,
    excludeStyles: song.excludeStyles,
    workspaceId: song.workspaceId,
    bpm: song.bpm,
    key: song.key
  }
}

const OP_SUFFIX: Partial<Record<SongOp, string>> = {
  crop: 'Cropped',
  'remove-section': 'Edit',
  reverse: 'Reversed',
  speed: 'Speed',
  'fade-in': 'Fade in',
  'fade-out': 'Fade out'
}

/** A title for a derived song: "Pororin forest (Cropped)", never stacking the same suffix twice. */
export function derivedTitle(title: string, suffix: string | undefined): string {
  const base = title.replace(/\s*\((Cropped|Edit|Reversed|Speed[^)]*|Fade in|Fade out|Cover|Remix|Extended|Remaster(ed)?|Mashup|Sample)\)\s*$/i, '').trim() || 'Untitled'
  return suffix ? `${base} (${suffix})` : base
}

/**
 * Run an ffmpeg edit on a song's audio and save the result as a new song (op, parent, same workspace).
 * Finishes at once; returns the new song.
 */
export async function editSong(source: Song, req: MusicEditRequest, op: SongOp, opts: { suffix?: string; quiet?: boolean } = {}): Promise<Song | undefined> {
  try {
    const suffix = opts.suffix ?? OP_SUFFIX[op]
    const song = newSong({
      kind: source.kind,
      title: derivedTitle(source.title, suffix),
      style: source.style,
      excludeStyles: source.excludeStyles,
      lyrics: source.lyrics,
      instrumental: source.instrumental,
      description: source.description,
      status: 'rendering',
      op,
      parentIds: [source.id],
      workspaceId: source.workspaceId,
      coverAssetId: source.coverAssetId,
      model: source.model,
      recipeId: source.recipeId,
      bpm: source.bpm,
      key: source.key,
      sound: source.sound,
      voiceId: source.voiceId,
      input: source.input,
      params: { edit: req }
    })
    await db.put('songs', song)
    let asset: Asset
    try {
      asset = await invoke('music:edit', req, { name: song.title, songId: song.id })
    } catch (err) {
      await db.patch('songs', song.id, { status: 'error', error: errorText(err), updatedAt: Date.now() })
      throw err
    }
    const done: Partial<Song> = { status: 'done', assetId: asset.id, duration: asset.duration, updatedAt: Date.now() }
    await db.patch('songs', song.id, done)
    if (!opts.quiet) toast.success(song.title, 'Saved as a new song.')
    return { ...song, ...done }
  } catch (err) {
    if (!opts.quiet) toast.error('The edit didn’t work', errorText(err))
    return undefined
  }
}

/** A new song doc for audio the user brings (an upload or recording) so it can be covered, extended… */
export async function songFromAsset(asset: Asset, fields: Partial<Song> = {}): Promise<Song> {
  const song = newSong({
    kind: 'upload',
    title: asset.name.replace(/\.[a-z0-9]+$/i, '') || 'Upload',
    status: 'done',
    assetId: asset.id,
    duration: asset.duration,
    op: 'upload',
    workspaceId: await ensureWorkspace(useCreateDraft.getState().draft.workspaceId),
    ...fields
  })
  await db.put('songs', song)
  return song
}
