// What the library does to songs: likes, pins, publish, trash, playlists, workspaces, downloads, sharing,
// uploads and "send to the video Studio". Remix / Edit actions live in engine/actions (runSongAction).
import { nanoid } from 'nanoid'
import type { Asset, ID, Timeline } from '@shared/types'
import type { MusicWorkspace, Playlist, Song } from '@shared/music'
import { errorText, invoke } from '@/lib/api'
import { db } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { pickAndImport, REVEAL_LABEL } from '@/components/media'
import { addTrack, clipForAsset, clipEnd, newTimeline } from '@/features/studio/model'
import { useCreateDraft } from '../create/draft'
import { safeFileName, titleFromFile } from './song-utils'
import { ensureWorkspaceId, fallbackWorkspaceId } from './workspaces'
import { rememberWebSongs, useWebSongs } from '../player/store'
import { noteDislike } from '../radio/taste'

export async function patchSong(id: ID, patch: Partial<Song>): Promise<void> {
  if (await keepWebSongs([id], patch)) return
  await db.patch('songs', id, { ...patch, updatedAt: Date.now() })
}

/**
 * Free radio's songs the library doesn't keep yet become real songs (same id) — liking, disliking, a playlist or a
 * download keeps them. True when one was kept with `patch` applied.
 */
export async function keepWebSongs(ids: ID[], patch: Partial<Song> = {}): Promise<boolean> {
  const web = useWebSongs.getState().items
  let kept = false
  // Disliking one the library doesn't keep only teaches the radio (it's never played again).
  if (ids.length === 1 && patch.disliked !== undefined && !patch.liked) {
    const s = web[ids[0]]
    if (s?.web && !db.get('songs', ids[0])) {
      noteDislike(s.web, !patch.disliked)
      rememberWebSongs([{ ...s, disliked: patch.disliked }])
      return true
    }
  }
  for (const id of ids) {
    const s = web[id]
    if (!s || db.get('songs', id) || s.live) continue
    const now = Date.now()
    // Kept radio finds live in the radio's workspace when there is one.
    const radioSpace = db.all('musicSpaces').find((w) => w.radio)?.id
    await db.put('songs', { ...s, ...(radioSpace ? { workspaceId: radioSpace } : {}), ...patch, createdAt: now, updatedAt: now })
    kept = true
  }
  return kept && ids.length === 1
}

export const toggleLike = (s: Song): Promise<void> => patchSong(s.id, { liked: !s.liked, disliked: s.liked ? s.disliked : false })
export const toggleDislike = (s: Song): Promise<void> => patchSong(s.id, { disliked: !s.disliked, liked: s.disliked ? s.liked : false })
export const togglePin = (s: Song): Promise<void> => patchSong(s.id, { pinned: !s.pinned })

export async function togglePublic(s: Song): Promise<void> {
  await patchSong(s.id, { public: !s.public })
  if (!s.public) toast.success('Published', `“${s.title}” shows under Public.`)
}

/** Undo-able toast. */
function toastUndo(title: string, body: string | undefined, undo: () => void): void {
  useToasts.getState().push({ title, body, action: { label: 'Undo', run: undo }, ms: 6000 })
}

export async function trashSongs(ids: ID[]): Promise<void> {
  const at = Date.now()
  await Promise.all(ids.map((id) => patchSong(id, { trashedAt: at })))
  // What's still being made for them stops (the render, its artwork, + Voice).
  void invoke('music:stop', ids).catch(() => {})
  const one = ids.length === 1 ? db.get('songs', ids[0]) : undefined
  toastUndo(one ? `Moved “${one.title}” to the Trash` : `Moved ${ids.length} songs to the Trash`, 'Restore from Library → Trash or the Trash on the dock.', () => void restoreSongs(ids))
}

export async function restoreSongs(ids: ID[]): Promise<void> {
  await Promise.all(ids.map((id) => db.patch('songs', id, { trashedAt: undefined, updatedAt: Date.now() })))
}

/** Remove songs for good (and their audio / cover files when asked). Playlists forget them. */
export async function deleteSongsForever(ids: ID[], deleteFiles: boolean): Promise<void> {
  const songs = ids.map((id) => db.get('songs', id)).filter((s): s is Song => !!s)
  const gone = new Set(ids)
  for (const p of db.all('playlists')) {
    if (p.songIds.some((id) => gone.has(id))) await db.update('playlists', p.id, (cur) => ({ ...cur, songIds: cur.songIds.filter((id) => !gone.has(id)), updatedAt: Date.now() }))
  }
  // Nothing goes on rendering (or converting) for songs that are gone.
  await invoke('music:stop', ids).catch(() => {})
  // Deleted for good from music's trash: not into Stitch's Trash again.
  await Promise.all(ids.map((id) => db.remove('songs', id, { forever: true })))
  if (deleteFiles) {
    const assets = new Set<ID>()
    for (const s of songs) {
      if (s.assetId) assets.add(s.assetId)
      if (s.coverAssetId) assets.add(s.coverAssetId)
      // A + Voice song's render before the conversion.
      if (s.originalAssetId) assets.add(s.originalAssetId)
    }
    // Another song may share the file (a stem of a kept song, the same upload twice): keep those.
    for (const s of db.all('songs')) {
      if (s.assetId) assets.delete(s.assetId)
      if (s.coverAssetId) assets.delete(s.coverAssetId)
      if (s.originalAssetId) assets.delete(s.originalAssetId)
    }
    for (const id of assets) await invoke('assets:delete', id, true).catch(() => {})
  }
}

export async function moveSongs(ids: ID[], workspaceId: ID): Promise<void> {
  await Promise.all(ids.map((id) => db.patch('songs', id, { workspaceId, updatedAt: Date.now() })))
  const name = db.get('musicSpaces', workspaceId)?.name ?? 'the workspace'
  toast.success(ids.length === 1 ? `Moved to ${name}` : `Moved ${ids.length} songs to ${name}`)
}

export async function createWorkspace(name: string): Promise<MusicWorkspace> {
  const now = Date.now()
  return db.put('musicSpaces', { id: nanoid(10), name: name.trim() || 'New workspace', createdAt: now, updatedAt: now })
}

/** Delete a workspace; its songs move to the default one (nothing is lost with a workspace). */
export async function deleteWorkspace(id: ID): Promise<void> {
  const to = await fallbackWorkspaceId(id)
  for (const s of db.all('songs')) if (s.workspaceId === id) await db.patch('songs', s.id, { workspaceId: to })
  if (useCreateDraft.getState().draft.workspaceId === id) useCreateDraft.getState().set({ workspaceId: to })
  await db.remove('musicSpaces', id)
}

export async function createPlaylist(name: string, songIds: ID[] = []): Promise<Playlist> {
  await keepWebSongs(songIds)
  const now = Date.now()
  const p = await db.put('playlists', { id: nanoid(10), name: name.trim() || 'New playlist', songIds, createdAt: now, updatedAt: now })
  if (songIds.length) toast.success(`Added to ${p.name}`)
  return p
}

export async function addToPlaylist(playlistId: ID, songIds: ID[]): Promise<void> {
  await keepWebSongs(songIds)
  let added = 0
  const p = await db.update('playlists', playlistId, (cur) => {
    const fresh = songIds.filter((id) => !cur.songIds.includes(id))
    added = fresh.length
    return { ...cur, songIds: [...cur.songIds, ...fresh], updatedAt: Date.now() }
  })
  if (!p) return
  if (added) toast.success(`Added to ${p.name}`, added > 1 ? `${added} songs` : undefined)
  else toast.info(`Already in ${p.name}`)
}

// ─── Files ───────────────────────────────────────────────────────────────────

export async function songAsset(s: Song | undefined): Promise<Asset | undefined> {
  if (!s?.assetId) return undefined
  return db.get('assets', s.assetId) ?? ((await invoke('db:get', 'assets', s.assetId)) as Asset | null) ?? undefined
}

async function need(s: Song): Promise<Asset | undefined> {
  const a = await songAsset(s)
  if (!a) toast.error('No audio yet', s.status === 'done' ? 'This song has no audio file.' : 'Wait until it has finished rendering.')
  return a
}

function reveal(path: string): void {
  void invoke('sys:showInFolder', path)
}

export async function downloadSong(s: Song, format: 'mp3' | 'wav' | 'flac' | 'video'): Promise<void> {
  const asset = await need(s)
  if (!asset) return
  const base = safeFileName(s.title)
  try {
    if (format === 'video') {
      const video = await makeVideo(s)
      if (!video) return
      const dest = await invoke('sys:saveDialog', { defaultPath: `${base}.mp4`, filters: [{ name: 'Video', extensions: ['mp4'] }] })
      if (!dest) return
      await invoke('assets:copyTo', video.id, dest)
      doneToast('Video saved', dest)
      return
    }
    const dest = await invoke('sys:saveDialog', { defaultPath: `${base}.${format}`, filters: [{ name: format.toUpperCase(), extensions: [format] }] })
    if (!dest) return
    const t = toastPending(`Saving ${format.toUpperCase()}…`)
    await invoke('music:convert', asset.id, format, dest)
    t()
    doneToast(`${format.toUpperCase()} saved`, dest)
  } catch (err) {
    toast.error('Download failed', errorText(err))
  }
}

function toastPending(title: string): () => void {
  let done = false
  const timer = setTimeout(() => !done && toast.info(title), 400)
  return () => {
    done = true
    clearTimeout(timer)
  }
}

function doneToast(title: string, path: string): void {
  useToasts.getState().push({ title, body: path.split(/[\\/]/).pop(), tone: 'success', action: { label: REVEAL_LABEL, run: () => reveal(path) } })
}

async function makeVideo(s: Song): Promise<Asset | undefined> {
  const done = toastPending('Making the video…')
  try {
    return await invoke('music:video', s.id)
  } catch (err) {
    toast.error('Could not make the video', errorText(err))
    return undefined
  } finally {
    done()
  }
}

/** A shareable video (cover + moving waveform + title) → shown in its folder / the phone's share sheet. */
export async function shareAsVideo(s: Song): Promise<void> {
  if (!(await need(s))) return
  const video = await makeVideo(s)
  if (!video) return
  useToasts.getState().push({ title: 'Video ready', body: video.name, tone: 'success', action: { label: REVEAL_LABEL, run: () => reveal(video.path) }, ms: 8000 })
}

export async function revealSong(s: Song): Promise<void> {
  const a = await need(s)
  if (a) reveal(a.path)
}

export async function copySongText(s: Song, what: 'info' | 'lyrics' | 'style'): Promise<void> {
  const text = what === 'lyrics' ? (s.lyrics ?? '') : what === 'style' ? s.style : [s.title, s.style, s.lyrics?.trim() ? `\n${s.lyrics.trim()}` : ''].filter(Boolean).join('\n')
  if (!text.trim()) {
    toast.info(what === 'lyrics' ? 'No lyrics' : 'Nothing to copy')
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    toast.success(what === 'lyrics' ? 'Lyrics copied' : what === 'style' ? 'Style copied' : 'Copied title, style and lyrics')
  } catch {
    toast.error('Could not copy')
  }
}

/** Put the song at the end of a timeline's first audio track (or a new timeline) → the timeline. */
export async function sendToTimeline(s: Song, timelineId?: ID): Promise<Timeline | undefined> {
  const asset = await need(s)
  if (!asset) return undefined
  let tl: Timeline | undefined = timelineId ? (db.get('timelines', timelineId) ?? ((await invoke('db:get', 'timelines', timelineId)) as Timeline | null) ?? undefined) : undefined
  if (!tl) tl = newTimeline(s.title || 'Song', 1920, 1080, 30)
  let track = tl.tracks.find((t) => t.kind === 'audio')
  if (!track) {
    const r = addTrack(tl, 'audio')
    tl = r.tl
    track = r.track
  }
  const trackId = track.id
  const start = tl.clips.filter((c) => c.trackId === trackId).reduce((m, c) => Math.max(m, clipEnd(c)), 0)
  let length = asset.duration ?? s.duration
  if (!length) length = await invoke('assets:probe', asset.path).then((p) => p.duration).catch(() => undefined)
  const clip = clipForAsset(asset, trackId, start, length ? { out: length } : undefined)
  const next: Timeline = { ...tl, clips: [...tl.clips, clip], updatedAt: Date.now() }
  await db.put('timelines', next)
  return next
}

// ─── Uploads ─────────────────────────────────────────────────────────────────

/** Imported audio assets → upload songs in a workspace. */
export async function songsFromAssets(assets: Asset[], workspaceId?: ID): Promise<Song[]> {
  const out: Song[] = []
  if (!assets.some((x) => x.kind === 'audio')) return out
  const ws = await ensureWorkspaceId(workspaceId)
  for (const a of assets.filter((x) => x.kind === 'audio')) {
    const now = Date.now()
    const song: Song = {
      id: nanoid(10),
      kind: 'upload',
      op: 'upload',
      title: titleFromFile(a.name),
      style: '',
      status: 'done',
      assetId: a.id,
      duration: a.duration,
      workspaceId: ws,
      createdAt: now,
      updatedAt: now
    }
    await db.put('songs', song)
    if (!a.origin) void db.patch('assets', a.id, { origin: { type: 'music', id: song.id } }).catch(() => {})
    out.push(song)
  }
  return out
}

/** "+ Audio": pick files → upload songs. */
export async function uploadAudio(workspaceId?: ID): Promise<Song[]> {
  const assets = await pickAndImport('audio', true)
  const songs = await songsFromAssets(assets, workspaceId)
  if (songs.length) toast.success(songs.length === 1 ? `Uploaded “${songs[0].title}”` : `Uploaded ${songs.length} songs`)
  return songs
}
