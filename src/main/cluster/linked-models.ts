// Model files on linked PCs, in this PC's pickers (`models:linked`, pure part `@shared/linked-models`): every linked PC
// whose GPUs this PC uses (Settings → GPUs, `gpu.remote`) sends its library, and the files this PC doesn't have itself
// are listed with the PC that holds them. Nothing is copied — a job that picks one runs on that PC's ComfyUI with its own
// copy (services/comfy/jobs.ts `pickedOn`). Each node's thumbnails come once into <userData>/model-thumbs/nodes/<id>/.
import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { linkedOnly, THUMB_NAME, type LinkedModelWire } from '@shared/linked-models'
import type { LocalModel } from '@shared/types'
import { emit, handle } from '../ipc'
import { getSettings } from '../settings'
import { setLinkedLibrary } from '../services/comfy/jobs'
import { listLocal, modelThumbDir } from '../services/models/library'
import type { NodeLink } from './link'

interface Lib {
  models: LinkedModelWire[]
  at: number
  /** The file names that PC pushed when this was read (a new push = read again). */
  sig: string
}

/** Read again at least this often while something asks (a file's facts can change without its name changing). */
const STALE_MS = 10 * 60_000
/** A first read waits this long before the picker gets what's there (the rest arrives with `models:changed`). */
const FIRST_WAIT_MS = 6000

const libs = new Map<string, Lib>()
const reading = new Map<string, Promise<void>>()
/** Thumbnails already here, per node. */
const thumbs = new Map<string, Set<string>>()
const fetching = new Set<string>()
let ver = 0

let linkOf: (id: string) => NodeLink | undefined = () => undefined
let allLinks: () => NodeLink[] = () => []

const safe = (id: string): string => id.replace(/[^\w-]/g, '_')
const thumbDir = (id: string): string => join(modelThumbDir(), 'nodes', safe(id))
const sigOf = (l: NodeLink): string => createHash('sha1').update(JSON.stringify(l.models ?? null)).digest('hex')
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Linked PCs whose GPUs this PC uses: their ComfyUIs take jobs from here. */
function lenders(): NodeLink[] {
  const ids = new Set((getSettings().gpu.remote ?? []).map((r) => r.node))
  return allLinks().filter((l) => ids.has(l.id))
}

function changed(): void {
  ver++
  emit('models:changed', { looks: true })
}

function read(l: NodeLink): Promise<void> {
  const cur = reading.get(l.id)
  if (cur) return cur
  const p = (async () => {
    try {
      const models = await l.call<LinkedModelWire[]>('models.library', {}, 120_000)
      libs.set(l.id, { models: Array.isArray(models) ? models : [], at: Date.now(), sig: sigOf(l) })
      changed()
      void fetchThumbs(l)
    } catch (err) {
      // An older Stitch there doesn't know the request: its files still run there, they just aren't listed.
      if (!/Unknown request/.test(errText(err))) console.warn(`[cluster] ${l.rec.name}: its model library: ${errText(err)}`)
      const was = libs.get(l.id)
      libs.set(l.id, { models: was?.models ?? [], at: Date.now(), sig: sigOf(l) })
    } finally {
      reading.delete(l.id)
    }
  })()
  reading.set(l.id, p)
  return p
}

const stale = (l: NodeLink): boolean => {
  const lib = libs.get(l.id)
  return !lib || lib.sig !== sigOf(l) || Date.now() - lib.at > STALE_MS
}

/** That PC's small previews, fetched once each (4 at a time). */
async function fetchThumbs(l: NodeLink): Promise<void> {
  if (fetching.has(l.id)) return
  fetching.add(l.id)
  try {
    const have = await haveThumbs(l.id)
    const want = [...new Set((libs.get(l.id)?.models ?? []).map((m) => m.thumb).filter((t): t is string => !!t && THUMB_NAME.test(t) && !have.has(t)))]
    if (!want.length) return
    await mkdir(thumbDir(l.id), { recursive: true })
    let got = 0
    let i = 0
    await Promise.all(
      Array.from({ length: Math.min(4, want.length) }, async () => {
        while (i < want.length && l.online) {
          const t = want[i++]
          try {
            const data = await l.call<string>('models.thumb', { thumb: t }, 30_000)
            await writeFile(join(thumbDir(l.id), t), Buffer.from(data, 'base64'))
            have.add(t)
            if (++got % 24 === 0) changed()
          } catch {
            /* gone there meanwhile, or an older Stitch */
          }
        }
      })
    )
    if (got) changed()
  } finally {
    fetching.delete(l.id)
  }
}

async function haveThumbs(id: string): Promise<Set<string>> {
  let set = thumbs.get(id)
  if (!set) {
    set = new Set(await readdir(thumbDir(id)).catch(() => [] as string[]))
    thumbs.set(id, set)
  }
  return set
}

function list(local: Pick<LocalModel, 'folder' | 'name'>[]): LocalModel[] {
  return linkedOnly(
    local,
    lenders()
      .filter((l) => libs.has(l.id))
      .map((l) => ({
        id: l.id,
        name: l.rec.name,
        online: l.online,
        models: libs.get(l.id)!.models,
        thumbAt: (t) => (thumbs.get(l.id)?.has(t) ? join(thumbDir(l.id), t) : undefined)
      }))
  )
}

/** The model files only linked PCs have, for this PC's pickers. */
export async function linkedModels(refresh = false): Promise<LocalModel[]> {
  const ls = lenders().filter((l) => l.online && (refresh || stale(l)))
  const first = ls.filter((l) => !libs.has(l.id))
  for (const l of ls) void read(l).catch(() => {})
  // A PC read for the first time: wait a moment for it (a slow one arrives later with models:changed).
  if (first.length) await Promise.race([Promise.all(first.map((l) => reading.get(l.id))), new Promise((r) => setTimeout(r, FIRST_WAIT_MS))])
  for (const l of lenders()) if (libs.has(l.id) && !thumbs.has(l.id)) await haveThumbs(l.id)
  return list(await listLocal())
}

/** A linked PC's model files changed (it pushed new names), or it was unlinked (`forget`). */
export function linkedModelsChanged(id: string, forget = false): void {
  if (forget) {
    libs.delete(id)
    thumbs.delete(id)
    void rm(thumbDir(id), { recursive: true, force: true }).catch(() => {})
    changed()
    return
  }
  const l = linkOf(id)
  if (l?.online && lenders().some((x) => x.id === id)) void read(l)
}

export function registerLinkedModels(get: (id: string) => NodeLink | undefined, all: () => NodeLink[]): void {
  linkOf = get
  allLinks = all
  handle('models:linked', (refresh) => linkedModels(!!refresh))
  // The queue reads a linked file's family from here (any-model recipes, pickers that list one family).
  setLinkedLibrary(() => ({ ver, list: [...libs.values()].flatMap((x) => x.models) }))
  // Settings → GPUs took a PC in or out, or one came back: the pickers hear of it.
  let last = ''
  setInterval(() => {
    const ls = lenders()
    const now = ls.map((l) => `${l.id}:${l.online}`).join('|')
    if (now !== last) {
      last = now
      changed()
    }
    for (const l of ls) if (l.online && libs.has(l.id) && stale(l)) void read(l)
  }, 30_000).unref()
}
