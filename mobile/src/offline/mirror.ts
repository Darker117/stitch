// The phone's copy of what stories need: scenarios, adventures, characters, story scripts, chats, the text
// model connectors, the assets they point at, and the PC's settings. It always holds the PC's state as last
// seen (edits made offline live in the journal on top of it). Refreshed after every `ready` and kept current
// from `db:changed` while connected; written to Directory.Data in the background, only what changed.
import type { AppSettings, Asset, DbChange } from '@shared/types'
import { link, useLink } from '@mobile/bridge/connection'
import { dispatchingLocal } from '@mobile/bridge/router'
import { listFiles, readJson, removeDir, removeFile, writeJson } from './fsio'
import { hashDoc, isMirrored, MIRRORED, type Doc, type MirroredCol } from './util'

const ROOT = 'offline'
/** Big documents that change often get a file each; the rest share one file per collection. */
const PER_DOC = new Set<MirroredCol>(['adventures', 'scenarios', 'chats'])

export interface MirrorMeta {
  v: 1
  pcId?: string
  pcName?: string
  /** Last complete refresh from the PC. */
  syncedAt: number
}

const fileId = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, '_')

type Store = Record<MirroredCol, Map<string, Doc>>

function emptyStore(): Store {
  return Object.fromEntries(MIRRORED.map((c) => [c, new Map<string, Doc>()])) as Store
}

class Mirror {
  meta: MirrorMeta | null = null
  settings: AppSettings | null = null
  private docs: Store = emptyStore()
  private dirty = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private loading: Promise<void> | null = null
  private listeners = new Set<() => void>()
  /** Loaded from disk (or filled by a pull). */
  ready = false

  /** Is there a copy on this phone at all (read quickly at boot)? */
  async hasCopy(): Promise<boolean> {
    this.meta ??= await readJson<MirrorMeta>(`${ROOT}/meta.json`)
    return !!this.meta?.syncedAt
  }

  load(): Promise<void> {
    this.loading ??= (async () => {
      this.meta ??= await readJson<MirrorMeta>(`${ROOT}/meta.json`)
      this.settings = await readJson<AppSettings>(`${ROOT}/settings.json`)
      await Promise.all(
        MIRRORED.map(async (col) => {
          const map = new Map<string, Doc>()
          if (PER_DOC.has(col)) {
            const names = (await listFiles(`${ROOT}/${col}`)).filter((n) => n.endsWith('.json'))
            const docs = await Promise.all(names.map((n) => readJson<Doc>(`${ROOT}/${col}/${n}`)))
            for (const d of docs) if (d?.id) map.set(d.id, d)
          } else {
            const all = await readJson<Record<string, Doc>>(`${ROOT}/${col}.json`)
            for (const d of Object.values(all ?? {})) if (d?.id) map.set(d.id, d)
          }
          // Keep anything a pull already put in meanwhile.
          for (const [id, d] of this.docs[col]) map.set(id, d)
          this.docs[col] = map
        })
      )
      this.ready = true
      this.changed()
    })()
    return this.loading
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private changed(): void {
    for (const fn of this.listeners) fn()
  }

  list(col: MirroredCol): Doc[] {
    return [...this.docs[col].values()]
  }

  get(col: MirroredCol, id: string): Doc | undefined {
    return this.docs[col].get(id)
  }

  count(col: MirroredCol): number {
    return this.docs[col].size
  }

  hash(col: MirroredCol, id: string): string | null {
    const d = this.docs[col].get(id)
    return d ? hashDoc(d) : null
  }

  // ─── Changes from the PC ──────────────────────────────────────────────────

  put(col: MirroredCol, doc: Doc): void {
    this.docs[col].set(doc.id, doc)
    this.mark(col, doc.id)
  }

  remove(col: MirroredCol, id: string): void {
    if (!this.docs[col].delete(id)) return
    this.mark(col, id)
  }

  /** Replace a whole collection with the PC's list; returns what it held before. */
  replace(col: MirroredCol, docs: Doc[]): Map<string, Doc> {
    const before = this.docs[col]
    const next = new Map<string, Doc>()
    for (const d of docs) if (d?.id) next.set(d.id, d)
    this.docs[col] = next
    if (PER_DOC.has(col)) {
      for (const id of before.keys()) if (!next.has(id)) this.mark(col, id)
      for (const [id, d] of next) if (before.get(id) !== d && hashDoc(before.get(id)) !== hashDoc(d)) this.mark(col, id)
    } else this.mark(col)
    return before
  }

  setSettings(s: AppSettings): void {
    this.settings = s
    this.dirty.add('settings')
    this.schedule()
  }

  setMeta(p: Partial<MirrorMeta>): void {
    this.meta = { v: 1, syncedAt: 0, ...this.meta, ...p }
    this.dirty.add('meta')
    this.schedule()
  }

  /** Forget everything (paired with another PC). */
  async reset(): Promise<void> {
    this.docs = emptyStore()
    this.settings = null
    this.meta = null
    this.dirty.clear()
    await removeDir(ROOT + '/adventures')
    await removeDir(ROOT + '/scenarios')
    await removeDir(ROOT + '/chats')
    for (const c of MIRRORED) await removeFile(`${ROOT}/${c}.json`)
    await removeFile(`${ROOT}/settings.json`)
    await removeFile(`${ROOT}/meta.json`)
    this.changed()
  }

  private mark(col: MirroredCol, id?: string): void {
    this.dirty.add(PER_DOC.has(col) && id ? `${col}/${id}` : col)
    this.schedule()
  }

  // ─── Writing (background, only what changed) ─────────────────────────────

  private schedule(): void {
    if (this.timer) return
    // Off the hot path: turns and renders write the adventure often.
    this.timer = setTimeout(() => {
      this.timer = null
      const run = (): void => void this.flush()
      const idle = (window as { requestIdleCallback?: (fn: () => void, o?: { timeout: number }) => number }).requestIdleCallback
      if (idle) idle(run, { timeout: 4000 })
      else run()
    }, 2500)
  }

  private flushing: Promise<void> = Promise.resolve()

  flush(): Promise<void> {
    const keys = [...this.dirty]
    this.dirty.clear()
    if (!keys.length) return this.flushing
    this.flushing = this.flushing.then(async () => {
      for (const k of keys) {
        try {
          if (k === 'meta') await writeJson(`${ROOT}/meta.json`, this.meta)
          else if (k === 'settings') await writeJson(`${ROOT}/settings.json`, this.settings)
          else if (k.includes('/')) {
            const [col, id] = k.split('/') as [MirroredCol, string]
            const doc = this.docs[col].get(id)
            if (doc) await writeJson(`${ROOT}/${col}/${fileId(id)}.json`, doc)
            else await removeFile(`${ROOT}/${col}/${fileId(id)}.json`)
          } else {
            const col = k as MirroredCol
            await writeJson(`${ROOT}/${col}.json`, Object.fromEntries(this.docs[col]))
          }
        } catch (err) {
          console.warn('[offline] could not save', k, err)
          this.dirty.add(k)
        }
      }
    })
    return this.flushing
  }

  /** Asset ids the mirrored documents point at (story media, covers, card pictures, character refs, the persona). */
  referencedAssets(): Set<string> {
    const out = new Set<string>()
    for (const col of ['adventures', 'scenarios', 'characters', 'chats'] as const) for (const d of this.docs[col].values()) for (const id of assetRefs(col, d)) out.add(id)
    const avatar = this.settings?.persona?.avatarAssetId
    if (avatar) out.add(avatar)
    return out
  }

  asset(id: string): Asset | undefined {
    return this.docs.assets.get(id) as unknown as Asset | undefined
  }
}

/** Asset ids one document points at. */
export function assetRefs(col: string, doc: Doc | null | undefined): string[] {
  if (!doc) return []
  const out: string[] = []
  const add = (id: unknown): void => {
    if (typeof id === 'string' && id) out.push(id)
  }
  if (col === 'adventures' || col === 'scenarios') {
    const d = doc as unknown as { coverAssetId?: string; cards?: { imageAssetId?: string }[]; actions?: { media?: { assetId: string }[] }[]; scene?: { places?: { stillAssetId?: string }[] } }
    add(d.coverAssetId)
    for (const c of d.cards ?? []) add(c.imageAssetId)
    for (const x of d.actions ?? []) for (const m of x.media ?? []) add(m.assetId)
    for (const p of d.scene?.places ?? []) add(p.stillAssetId)
  } else if (col === 'characters') {
    const ch = doc as unknown as { referenceAssetId?: string; sheet?: Record<string, string>; voice?: { sampleAssetId?: string } }
    add(ch.referenceAssetId)
    for (const id of Object.values(ch.sheet ?? {})) add(id)
    add(ch.voice?.sampleAssetId)
  } else if (col === 'chats') {
    for (const m of (doc as unknown as { messages?: { attachments?: string[] }[] }).messages ?? []) for (const id of m.attachments ?? []) add(id)
  }
  return out
}

export const mirror = new Mirror()

/** Is this change one the PC made (as opposed to one the phone emitted for its own UI)? */
function fromPc(): boolean {
  return !dispatchingLocal() && useLink.getState().state === 'ready'
}

/** Keep the copy current while connected. */
export function installMirrorEvents(onPcChange: (ch: DbChange) => void): void {
  link.on('db:changed', (p) => {
    const ch = p as DbChange
    if (!fromPc() || !isMirrored(ch.collection)) return
    // Phone connectors never come from the PC.
    if (ch.collection === 'connectors' && (ch.id === 'phone-llm' || ch.id === 'phone-voice')) return
    if (ch.op === 'delete') mirror.remove(ch.collection, ch.id)
    else if (ch.doc) mirror.put(ch.collection, ch.doc as Doc)
    onPcChange(ch)
  })
  link.on('settings:changed', (s) => {
    if (fromPc() && s) mirror.setSettings(s as AppSettings)
  })
}
