import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CollectionMap, CollectionName, ID } from '@shared/types'
import { emit } from './ipc'

/**
 * Tiny JSON document store: one file per collection, held in memory and
 * flushed to disk (atomically) shortly after each change. Each document's JSON is kept until it changes, so a
 * flush only serializes what changed (a chat updated every second doesn't re-serialize every other chat), and the
 * file is written off the main thread; quitting writes synchronously.
 */
class Collection<T extends { id: ID }> {
  private docs = new Map<ID, T>()
  /** Each document's JSON, until it changes. */
  private json = new Map<ID, string>()
  private loaded = false
  private timer: NodeJS.Timeout | null = null
  private dirty = false
  private writing: Promise<void> | null = null
  /** Bumped by every write: an older async write never renames over a newer file. */
  private gen = 0

  constructor(
    readonly name: CollectionName,
    private readonly file: string
  ) {}

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    if (!existsSync(this.file)) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<ID, T>
      for (const [id, doc] of Object.entries(raw)) this.docs.set(id, doc)
    } catch (err) {
      console.error(`[store] could not read ${this.file}, starting empty`, err)
      try {
        renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleFlush(): void {
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flushAsync()
    }, 250)
  }

  private serialize(): string {
    const parts: string[] = []
    for (const [id, doc] of this.docs) {
      let j = this.json.get(id)
      if (j === undefined) {
        j = JSON.stringify(doc)
        this.json.set(id, j)
      }
      parts.push(`${JSON.stringify(id)}:${j}`)
    }
    return `{${parts.join(',')}}`
  }

  private async flushAsync(): Promise<void> {
    if (!this.loaded) return
    while (this.writing) await this.writing
    if (!this.dirty) return
    this.dirty = false
    const gen = ++this.gen
    const text = this.serialize()
    const tmp = `${this.file}.${gen}.tmp`
    this.writing = (async () => {
      try {
        await writeFile(tmp, text)
        if (gen === this.gen) await rename(tmp, this.file)
        else await unlink(tmp).catch(() => {})
      } catch (err) {
        console.error(`[store] could not write ${this.file}`, err)
        this.dirty = true
        await unlink(tmp).catch(() => {})
      }
    })()
    try {
      await this.writing
    } finally {
      this.writing = null
    }
  }

  /** Write now, synchronously (quitting). */
  flush(): void {
    if (!this.loaded) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty && !this.writing) return
    const gen = ++this.gen
    const tmp = `${this.file}.${gen}.tmp`
    writeFileSync(tmp, this.serialize())
    renameSync(tmp, this.file)
    this.dirty = false
  }

  list(): T[] {
    this.load()
    return [...this.docs.values()]
  }

  get(id: ID): T | null {
    this.load()
    return this.docs.get(id) ?? null
  }

  put(doc: T, silent = false): T {
    this.load()
    this.docs.set(doc.id, doc)
    this.json.delete(doc.id)
    this.scheduleFlush()
    if (!silent) emit('db:changed', { collection: this.name, id: doc.id, op: 'put', doc })
    return doc
  }

  patch(id: ID, patch: Partial<T>): T {
    const cur = this.get(id)
    if (!cur) throw new Error(`${this.name}/${id} not found`)
    return this.put({ ...cur, ...patch, id })
  }

  delete(id: ID, silent = false): void {
    this.load()
    if (!this.docs.delete(id)) return
    this.json.delete(id)
    this.scheduleFlush()
    if (!silent) emit('db:changed', { collection: this.name, id, op: 'delete' })
  }
}

const collections = new Map<CollectionName, Collection<{ id: ID }>>()

export function dataDir(): string {
  const dir = join(app.getPath('userData'), 'data')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function db<N extends CollectionName>(name: N): Collection<CollectionMap[N]> {
  let col = collections.get(name)
  if (!col) {
    col = new Collection(name, join(dataDir(), `${name}.json`))
    collections.set(name, col)
  }
  return col as unknown as Collection<CollectionMap[N]>
}

export function flushAll(): void {
  for (const col of collections.values()) {
    try {
      col.flush()
    } catch (err) {
      console.error('[store] flush failed', err)
    }
  }
}
