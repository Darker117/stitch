import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'
import { nanoid } from 'nanoid'
import type { AssetUse, MediaProbe } from '@shared/ipc'
import type { DawTrack } from '@shared/music'
import { canvasAssets } from '@shared/canvas'
import type { Asset, AssetKind, ID } from '@shared/types'
import { handle } from '../ipc'
import { getSettings } from '../settings'
import { db } from '../store'
import { detectFfmpeg } from './system'
import { addSoft, entryOf, registerSoft } from './trash'

const run = promisify(execFile)

const KIND_BY_EXT: Record<string, AssetKind> = {
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.gif': 'image', '.bmp': 'image', '.avif': 'image',
  '.mp4': 'video', '.webm': 'video', '.mov': 'video', '.mkv': 'video', '.m4v': 'video',
  '.mp3': 'audio', '.wav': 'audio', '.flac': 'audio', '.ogg': 'audio', '.m4a': 'audio', '.aac': 'audio', '.opus': 'audio',
  '.glb': '3d', '.gltf': '3d', '.obj': '3d', '.fbx': '3d', '.stl': '3d', '.ply': '3d', '.splat': '3d'
}

export function kindForPath(p: string): AssetKind | undefined {
  return KIND_BY_EXT[extname(p).toLowerCase()]
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'asset'
}

/** Folder for a new asset of a kind: <library>/<kind>s/<yyyy-mm> (3D models: <library>/3d models/<yyyy-mm>). */
export function assetDir(kind: AssetKind): string {
  const d = new Date()
  const dir = join(getSettings().libraryDir, kind === '3d' ? '3d models' : `${kind}s`, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function newAssetPath(kind: AssetKind, ext: string, name?: string): { id: string; path: string } {
  const id = nanoid(12)
  const e = ext.startsWith('.') ? ext : `.${ext}`
  return { id, path: join(assetDir(kind), `${slug(name ?? kind)}-${id}${e}`) }
}

let ffprobePath: string | null | undefined

async function ffprobe(): Promise<string | null> {
  if (ffprobePath !== undefined) return ffprobePath
  const ff = await detectFfmpeg()
  if (!ff) return (ffprobePath = null)
  const guess = ff.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace('ffmpeg', 'ffprobe'))
  ffprobePath = existsSync(guess) ? guess : null
  return ffprobePath
}

const soundtracks = new Map<string, boolean>()

/** Does a clip have sound? undefined = can't tell (no ffprobe, unreadable): callers keep their usual assumption. */
export async function hasSoundtrack(path: string): Promise<boolean | undefined> {
  let key: string
  try {
    key = `${path}|${statSync(path).mtimeMs}`
  } catch {
    return undefined
  }
  const known = soundtracks.get(key)
  if (known !== undefined) return known
  const probe = await ffprobe()
  if (!probe) return undefined
  try {
    const { stdout } = await run(probe, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', path])
    const has = stdout.trim().length > 0
    soundtracks.set(key, has)
    return has
  } catch {
    return undefined
  }
}

export async function probeMedia(path: string): Promise<MediaProbe> {
  const probe = await ffprobe()
  if (!probe) return { hasAudio: false, hasVideo: kindForPath(path) !== 'audio' }
  try {
    const { stdout } = await run(probe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path])
    const info = JSON.parse(stdout)
    const v = info.streams?.find((s: { codec_type: string }) => s.codec_type === 'video')
    const a = info.streams?.find((s: { codec_type: string }) => s.codec_type === 'audio')
    let fps: number | undefined
    if (v?.avg_frame_rate && v.avg_frame_rate !== '0/0') {
      const [n, d] = v.avg_frame_rate.split('/').map(Number)
      if (d) fps = n / d
    }
    const isStill = kindForPath(path) === 'image'
    return {
      duration: isStill ? undefined : Number(info.format?.duration) || undefined,
      width: v?.width,
      height: v?.height,
      hasAudio: !!a,
      hasVideo: !!v,
      fps
    }
  } catch {
    return { hasAudio: false, hasVideo: kindForPath(path) !== 'audio' }
  }
}

async function makeThumb(videoPath: string, id: string): Promise<string | undefined> {
  const ff = await detectFfmpeg()
  if (!ff) return undefined
  const out = join(getSettings().libraryDir, '.thumbs')
  mkdirSync(out, { recursive: true })
  const file = join(out, `${id}.jpg`)
  try {
    await run(ff, ['-y', '-v', 'error', '-ss', '0.5', '-i', videoPath, '-frames:v', '1', '-vf', 'scale=480:-2', file])
    return existsSync(file) ? file : undefined
  } catch {
    try {
      await run(ff, ['-y', '-v', 'error', '-i', videoPath, '-frames:v', '1', '-vf', 'scale=480:-2', file])
      return existsSync(file) ? file : undefined
    } catch {
      return undefined
    }
  }
}

/**
 * Register a file that already sits at its final location as an asset.
 * Probes dimensions/duration and makes a video poster.
 */
export async function registerAsset(id: string, path: string, kind: AssetKind, meta: Partial<Asset> = {}): Promise<Asset> {
  // a 3D model has no media streams to probe (its poster is rendered by the viewer: `assets:setPoster`)
  const probe: MediaProbe = kind === '3d' ? { hasAudio: false, hasVideo: false } : await probeMedia(path)
  const asset: Asset = {
    id,
    kind,
    path,
    name: meta.name ?? basename(path, extname(path)),
    createdAt: Date.now(),
    source: meta.source ?? 'generated',
    width: probe.width,
    height: probe.height,
    duration: probe.duration,
    ...meta
  }
  if (kind === 'video') asset.thumbPath = await makeThumb(path, id)
  return db('assets').put(asset)
}

/** A file's name without extension; phone uploads (`remote/files.ts receiveUpload`: `<6-char id>-<name>`) keep the phone's name. */
function sourceName(src: string): string {
  const name = basename(src, extname(src))
  return inside(join(app.getPath('userData'), 'remote-uploads'), src) ? name.replace(/^[\w-]{6}-(?=.)/, '') : name
}

export async function importFile(src: string, meta: Partial<Asset> | null = {}): Promise<Asset> {
  const kind = kindForPath(src)
  if (!kind) throw new Error(`Unsupported file type: ${basename(src)}`)
  const m = meta ?? {}
  const { id, path } = newAssetPath(kind, extname(src), m.name ?? sourceName(src))
  copyFileSync(src, path)
  return registerAsset(id, path, kind, { source: 'imported', name: sourceName(src), ...m })
}

export async function saveBytes(bytes: Uint8Array, kind: AssetKind, ext: string, meta: Partial<Asset> = {}): Promise<Asset> {
  const { id, path } = newAssetPath(kind, ext, meta.name)
  writeFileSync(path, bytes)
  return registerAsset(id, path, kind, meta)
}

export function getAsset(id: string): Asset {
  const a = db('assets').get(id)
  if (!a) throw new Error(`Asset ${id} not found`)
  return a
}

// ─── Deleting ────────────────────────────────────────────────────────────────
// Deleting an asset that something still shows (the profile avatar, a character's portrait, sheet or
// voice, a story cover or card) only takes it out of the library: the doc stays, marked `hidden`, so
// everything that looks it up by id keeps working, and "delete files" moves its file out of the
// library folder into <userData>/kept. Once nothing uses it any more, the next launch drops it.

/** Files of assets deleted from the library that are still in use. */
const keptDir = (): string => join(app.getPath('userData'), 'kept')

function inside(dir: string, p: string): boolean {
  const d = resolve(dir).toLowerCase()
  return resolve(p).toLowerCase().startsWith(d.endsWith(sep) ? d : d + sep)
}

/** Everything that shows an asset by id and must keep working after it leaves the library. */
export function assetUsage(): Map<ID, AssetUse[]> {
  const out = new Map<ID, AssetUse[]>()
  const add = (id: ID | undefined, use: AssetUse): void => {
    if (!id) return
    const list = out.get(id)
    if (!list) out.set(id, [use])
    else if (!list.some((u) => u.label === use.label)) list.push(use)
  }
  add(getSettings().persona?.avatarAssetId, { kind: 'avatar', label: 'Your profile avatar' })
  for (const c of db('characters').list()) {
    add(c.referenceAssetId, { kind: 'portrait', label: `${c.name}’s portrait` })
    for (const id of Object.values(c.sheet ?? {})) add(id, { kind: 'sheet', label: `${c.name}’s sheet` })
    add(c.voice?.sampleAssetId, { kind: 'voice', label: `${c.name}’s voice` })
  }
  for (const s of [...db('scenarios').list(), ...db('adventures').list()]) {
    add(s.coverAssetId, { kind: 'cover', label: `Cover of ${s.title || 'a story'}` })
    for (const card of s.cards ?? []) {
      add(card.imageAssetId, { kind: 'card', label: `${card.name || 'A story'} card` })
      // A location card's views of the place (its references for stills and clips).
      for (const id of Object.values(card.sheet?.views ?? {})) add(id as ID, { kind: 'card', label: `${card.name || 'A place'}’s location sheet` })
    }
    // The stills that set how each place of the story looks.
    for (const p of ('scene' in s ? s.scene?.places : undefined) ?? []) add(p.stillAssetId, { kind: 'card', label: `${p.name || 'A place'} in ${s.title || 'a story'}` })
  }
  // Video Studio timelines.
  for (const t of db('timelines').list()) for (const c of t.clips) add(c.assetId, { kind: 'timeline', label: `Timeline “${t.name || 'Untitled'}”` })
  // A story page put together panel by panel holds each panel's own picture (`comfy/page-jobs.ts`).
  for (const a of db('assets').list()) {
    const panels = a.params?.storyPagePanels
    if (!Array.isArray(panels) || a.trashedAt) continue
    for (const id of panels) if (typeof id === 'string') add(id, { kind: 'card', label: 'A panel of a story page' })
  }
  for (const p of db('projects').list()) add(p.coverAssetId, { kind: 'cover', label: `Cover of ${p.name}` })
  for (const k of db('skills').list()) add(k.coverAssetId, { kind: 'cover', label: `Cover of ${k.name}` })
  // Music studio: songs (trashed ones can be restored), their stems and cover art, voices, playlists, DAW projects.
  for (const s of db('songs').list()) {
    const title = s.title || 'a song'
    add(s.assetId, { kind: 'music', label: `Song “${title}”` })
    add(s.coverAssetId, { kind: 'cover', label: `Cover of “${title}”` })
    for (const stem of s.stems ?? []) add(stem.assetId, { kind: 'music', label: `Stems of “${title}”` })
  }
  for (const v of db('musicVoices').list()) {
    add(v.sampleAssetId, { kind: 'voice', label: `Voice “${v.name}”` })
    add(v.imageAssetId, { kind: 'cover', label: `Picture of the voice “${v.name}”` })
  }
  for (const p of db('playlists').list()) add(p.coverAssetId, { kind: 'cover', label: `Cover of the playlist “${p.name}”` })
  const dawAssets = (name: string, tracks: DawTrack[] | undefined): void => {
    for (const t of tracks ?? []) {
      add(t.instrument?.sampleAssetId, { kind: 'music', label: `Studio project “${name}”` })
      for (const c of [...t.clips, ...(t.takes ?? []).flatMap((k) => k.clips)]) {
        add(c.assetId, { kind: 'music', label: `Studio project “${name}”` })
        add(c.warp?.stretchedAssetId, { kind: 'music', label: `Studio project “${name}”` })
      }
    }
  }
  const projects = db('dawProjects').list()
  for (const p of projects) dawAssets(p.name, p.tracks)
  // The Director's productions: reference sheet views, keyframes, clips and lip-sync guides.
  for (const p of db('productions').list()) {
    const label = `Production “${p.title || 'Untitled'}”`
    for (const r of p.refs ?? []) for (const id of Object.values(r.views ?? {})) add(id, { kind: 'sheet', label })
    for (const s of p.shots ?? []) for (const id of [s.keyframeAssetId, s.clipAssetId, s.guideAssetId]) add(id, { kind: 'cover', label })
  }
  // Infinite canvases: every node's results and uploads, and the Subjects' references.
  for (const c of db('canvases').list()) for (const id of canvasAssets(c)) add(id, { kind: 'canvas', label: `Canvas “${c.title || 'Untitled'}”` })
  for (const s of db('canvasSubjects').list()) for (const it of s.items ?? []) add(it.assetId, { kind: 'canvas', label: `Subject “${s.name || 'Untitled'}”` })
  // Saved versions of a project restore their clips too — only while the project is there (a deleted project's
  // leftover versions never keep its audio "in use").
  for (const v of db('dawVersions').list()) {
    const p = projects.find((x) => x.id === v.projectId)
    if (p) dawAssets(p.name, v.snapshot.tracks)
  }
  // What waits in the Trash (a deleted character, story, project): its pictures stay until it's gone for good.
  for (const e of db('trash').list()) for (const id of e.holds ?? []) add(id, { kind: 'trash', label: `“${e.title}” in the Trash` })
  return out
}

function unlinkQuiet(p: string | undefined): void {
  if (!p || !existsSync(p) || !statSync(p).isFile()) return
  try {
    unlinkSync(p)
  } catch {
    /* in use */
  }
}

/** Move a file out of the library into the kept folder; returns its new path (or the old one if it can't move). */
function keep(p: string | undefined): string | undefined {
  if (!p || !existsSync(p) || inside(keptDir(), p)) return p
  try {
    const dir = keptDir()
    mkdirSync(dir, { recursive: true })
    const ext = extname(p)
    let dest = join(dir, basename(p))
    for (let i = 2; existsSync(dest); i++) dest = join(dir, `${basename(p, ext)}-${i}${ext}`)
    try {
      renameSync(p, dest)
    } catch {
      // Another drive (or the file is open): copy, then let the library copy go if Windows allows.
      copyFileSync(p, dest)
      unlinkQuiet(p)
    }
    return dest
  } catch {
    return p
  }
}

/**
 * ComfyUI's copies of assets whose files are being deleted (its output folder, Stitch's uploads), registered by
 * `services/comfy` (`comfy/outputs.ts`): called before the files go, it returns the removal to run after.
 */
type CopyCleaner = (assets: Asset[]) => () => Promise<void>
let cleanCopies: CopyCleaner | null = null
export function setCopyCleaner(fn: CopyCleaner): void {
  cleanCopies = fn
}

function comfyCopiesOf(ids: ID[]): (() => Promise<void>) | null {
  if (!cleanCopies) return null
  const list = ids.map((id) => db('assets').get(id)).filter((a): a is Asset => !!a)
  try {
    return list.length ? cleanCopies(list) : null
  } catch (err) {
    console.warn('[assets] looking for ComfyUI copies failed', err)
    return null
  }
}

/** Delete (or, with `deleteFile` off, only unlist) one asset. In-use assets are hidden instead. */
function removeAsset(id: ID, deleteFile: boolean, uses: Map<ID, AssetUse[]>): 'deleted' | 'kept' | null {
  const a = db('assets').get(id)
  if (!a) return null
  if (uses.has(id)) {
    const patch: Partial<Asset> = { hidden: true }
    if (deleteFile) {
      patch.path = keep(a.path) ?? a.path
      if (a.thumbPath) patch.thumbPath = keep(a.thumbPath)
    }
    db('assets').patch(id, patch)
    return 'kept'
  }
  db('assets').delete(id)
  if (deleteFile) {
    unlinkQuiet(a.path)
    unlinkQuiet(a.thumbPath)
  }
  return 'deleted'
}

/** Delete assets now (no Trash): internal clean-ups (spoken pieces, guides) and a song deleted for good. */
export function removeAssetsNow(ids: ID[], deleteFile: boolean): void {
  const copies = deleteFile ? comfyCopiesOf(ids) : null
  const uses = assetUsage()
  for (const id of ids) removeAsset(id, deleteFile, uses)
  void copies?.()
}

/**
 * Library media someone deleted: into the Trash (hidden, its file kept where it is until it's deleted for good — or
 * kept for good with `keepFiles`, "remove from library"). Whatever still points at it keeps working meanwhile.
 */
export function trashAssets(ids: ID[], o: { keepFiles?: boolean; by?: 'user' | 'app'; reason?: string } = {}): { trashed: number; inUse: number } {
  const uses = assetUsage()
  const now = Date.now()
  let trashed = 0
  let inUse = 0
  for (const id of ids) {
    const a = db('assets').get(id)
    if (!a || a.trashedAt) continue
    const bytes = [a.path, a.thumbPath].reduce((n, p) => {
      try {
        return n + (p && existsSync(p) ? statSync(p).size : 0)
      } catch {
        return n
      }
    }, 0)
    // The entry first (its size, "keep the files"), then the mark — a crash in between leaves an entry the Trash drops.
    addSoft('assets', { ...a, trashedAt: now } as never, { by: o.by, reason: o.reason, keepFiles: o.keepFiles, bytes, at: now })
    db('assets').patch(id, { hidden: true, trashedAt: now, purged: undefined })
    trashed++
    if (uses.has(id)) inUse++
  }
  return { trashed, inUse }
}

/** One asset out of the Trash for good: gone now, or — still in use — hidden until nothing uses it. */
function purgeAsset(id: ID, keepFiles: boolean): 'gone' | 'used' {
  const a = db('assets').get(id)
  if (!a) return 'gone'
  const uses = assetUsage()
  if (uses.has(id)) {
    const patch: Partial<Asset> = { trashedAt: undefined, purged: true, hidden: true }
    if (!keepFiles) {
      patch.path = keep(a.path) ?? a.path
      if (a.thumbPath) patch.thumbPath = keep(a.thumbPath)
    }
    db('assets').patch(id, patch)
    return 'used'
  }
  const copies = keepFiles ? null : comfyCopiesOf([id])
  db('assets').delete(id)
  if (!keepFiles) {
    unlinkQuiet(a.path)
    unlinkQuiet(a.thumbPath)
  }
  void copies?.()
  return 'gone'
}

/**
 * Hidden assets nothing uses any more: deleted for good when that was asked (`purged`; only files Stitch moved into its
 * kept folder are deleted — "remove from library" files stay), else (hidden before the Trash existed) into the Trash.
 */
export function sweepHiddenAssets(): number {
  const hidden = db('assets')
    .list()
    .filter((a) => a.hidden && !a.trashedAt)
  if (!hidden.length) return 0
  const uses = assetUsage()
  let n = 0
  for (const a of hidden) {
    if (uses.has(a.id) || entryOf('assets', a.id)) continue
    n++
    if (a.purged) {
      db('assets').delete(a.id)
      for (const p of [a.path, a.thumbPath]) if (p && inside(keptDir(), p)) unlinkQuiet(p)
      continue
    }
    const kept = inside(keptDir(), a.path)
    const at = Date.now()
    addSoft('assets', { ...a, trashedAt: at } as never, { by: 'app', reason: 'Deleted while it was in use — nothing uses it now', keepFiles: !kept, at })
    db('assets').patch(a.id, { trashedAt: at })
  }
  return n
}

export function registerAssets(): void {
  handle('assets:import', async (paths, meta) => {
    const out: Asset[] = []
    for (const p of paths) out.push(await importFile(p, meta))
    return out
  })
  handle('assets:saveBytes', (bytes, kind, ext, meta) => saveBytes(bytes, kind, ext, meta))
  // A file a render needs only as its input (the 3D studio's rigged character for HY-Motion): <userData>/render-inputs,
  // never in the library; a day later it goes.
  const inputs = join(app.getPath('userData'), 'render-inputs')
  try {
    for (const f of readdirSync(inputs)) if (Date.now() - statSync(join(inputs, f)).mtimeMs > 86_400_000) unlinkQuiet(join(inputs, f))
  } catch {
    // nothing there yet
  }
  handle('assets:tempFile', (bytes, ext) => {
    const e = String(ext).replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin'
    if (!(bytes instanceof Uint8Array) || bytes.length > 512 * 1024 * 1024) throw new Error('Not a file Stitch can keep for a render')
    mkdirSync(inputs, { recursive: true })
    const file = join(inputs, `${nanoid(10)}.${e}`)
    writeFileSync(file, bytes)
    return file
  })
  // A 3D model's poster, rendered by the viewer (main can't draw WebGL): <library>/.thumbs/<id>.png
  handle('assets:setPoster', (id, png) => {
    const a = getAsset(id)
    if (a.kind !== '3d') throw new Error('Only 3D models get a rendered poster')
    if (!(png instanceof Uint8Array) || png.length < 8 || png.length > 8 * 1024 * 1024 || png[0] !== 0x89 || png[1] !== 0x50) throw new Error('Not a PNG')
    const dir = join(getSettings().libraryDir, '.thumbs')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${id}.png`)
    writeFileSync(file, png)
    return db('assets').patch(id, { thumbPath: file })
  })
  handle('assets:delete', (id, deleteFile) => {
    // Deleting the file deletes ComfyUI's copy too (Stability Matrix shows ComfyUI's output as its Images).
    const copies = deleteFile ? comfyCopiesOf([id]) : null
    removeAsset(id, deleteFile, assetUsage())
    void copies?.()
  })
  // What people delete from the library goes to the Trash ("Remove from library" = its file stays even then).
  handle('assets:deleteMany', (ids, deleteFiles) => {
    const r = trashAssets(ids, { keepFiles: !deleteFiles })
    return { deleted: r.trashed, kept: r.inUse }
  })
  // What the app turns down (the Director's rejected takes): the Trash too, with the reason.
  handle('assets:trash', (ids) => {
    const r = trashAssets(ids, { by: 'app', reason: 'Turned down by the picture checks' })
    return { trashed: r.trashed, kept: r.inUse }
  })
  registerSoft('assets', {
    isTrashed: (d) => !!d.trashedAt,
    restore: (id) => {
      db('assets').patch(id, { hidden: undefined, trashedAt: undefined, purged: undefined })
    },
    purge: (id, e) => purgeAsset(id, !!e.keepFiles)
  })
  handle('assets:usage', (ids) => {
    const uses = assetUsage()
    return Object.fromEntries(ids.filter((id) => uses.has(id)).map((id) => [id, uses.get(id)!]))
  })
  // Settle hidden assets whose last user went away (avatar changed, character deleted…) once the app is up.
  setTimeout(() => {
    try {
      const n = sweepHiddenAssets()
      if (n) console.log(`[assets] dropped ${n} hidden asset${n === 1 ? '' : 's'} nothing uses any more`)
    } catch (err) {
      console.error('[assets] sweep failed', err)
    }
  }, 20_000)
  handle('assets:probe', (p) => probeMedia(p))
  handle('assets:copyTo', (id, dest) => {
    copyFileSync(getAsset(id).path, dest)
  })
}
