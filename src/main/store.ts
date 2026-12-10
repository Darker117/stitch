import { app } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { CollectionMap, CollectionName, ID } from '@shared/types'
import { emit } from './ipc'

const SLEEP = new Int32Array(new SharedArrayBuffer(4))
/** Block this thread for `ms` (only synchronous writes wait like this). */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(SLEEP, 0, 0, ms)
  } catch {
    for (const until = Date.now() + ms; Date.now() < until; );
  }
}

/** renameSync, tried again a few times: on Windows a scanner or the indexer holding the file makes it fail for a moment. */
export function renameRetry(from: string, to: string, tries = 3): void {
  for (let i = 1; ; i++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      if (i >= tries) throw err
      sleepSync(60 * i)
    }
  }
}

/**
 * A write's tmp file: `<file>.<when it was serialized>-<gen>.tmp`. The time says how new its contents are, so a tmp
 * whose rename never happened (Stitch was killed, or the file stayed locked) is told apart from one a later write
 * superseded but that finished after it. Older versions wrote `<file>.<gen>.tmp`.
 */
const tmpName = (file: string, gen: number): string => `${file}.${Date.now()}-${gen}.tmp`

function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

function readDocs<T>(path: string): Record<ID, T> | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<ID, T>) : null
  } catch {
    return null
  }
}

/**
 * Tiny JSON document store: one file per collection, held in memory and
 * flushed to disk (atomically) shortly after each change. Each document's JSON is kept until it changes, so a
 * flush only serializes what changed (a chat updated every second doesn't re-serialize every other chat), and the
 * file is written off the main thread; quitting writes synchronously. A write that fails is tried again (backing off
 * up to 5 s) and its tmp file stays, so the next start recovers what never reached the collection's file.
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
  /** Writes that failed in a row (the retry backs off). */
  private fails = 0
  /** The tmp file of an async write whose rename is on its way: a write at quit lets it land first. */
  private renaming: string | null = null
  /** Tmp files earlier runs (or failed writes) left behind: removed once a write is in. */
  private leftovers: string[] = []
  /** Bumped by every change (restore points reuse a collection's last snapshot while it stands still). */
  version = 0
  /**
   * What changed when, for `since` (a phone catching up after its link dropped): each document's version at its last
   * write, and deleted ids at their deletion. Documents read from the file are version 0. Too many deletions kept →
   * they're let go and anyone asking from before `floor` gets the whole collection.
   */
  private revs = new Map<ID, number>()
  private gone = new Map<ID, number>()
  private floor = 0

  constructor(
    readonly name: CollectionName,
    private readonly file: string
  ) {}

  /**
   * The collection's file — or, when it is missing, unreadable or older, the newest complete tmp file a write left
   * behind (its rename never happened). Only when nothing is readable does the collection start empty.
   */
  private load(): void {
    if (this.loaded) return
    this.loaded = true
    const main = mtimeOf(this.file)
    const dir = dirname(this.file)
    const base = `${basename(this.file)}.`
    let tmps: { path: string; at: number; stamped: boolean }[] = []
    try {
      tmps = readdirSync(dir)
        .filter((f) => f.startsWith(base) && f.endsWith('.tmp'))
        .map((f) => {
          const path = join(dir, f)
          const m = /^(\d{12,})-\d+\.tmp$/.exec(f.slice(base.length))
          return { path, at: m ? Number(m[1]) : (mtimeOf(path) ?? 0), stamped: !!m }
        })
        .sort((a, b) => b.at - a.at)
    } catch {
      /* no folder yet */
    }
    this.leftovers = tmps.map((t) => t.path)
    const first = (list: typeof tmps): { raw: Record<ID, T>; from: string } | null => {
      for (const t of list) {
        const raw = readDocs<T>(t.path)
        if (raw) return { raw, from: t.path }
      }
      return null
    }
    // A stamped tmp newer than the file holds a later state than it; any other tmp only stands in for a lost file.
    let got = first(main === null ? tmps : tmps.filter((t) => t.stamped && t.at > main))
    if (!got && main !== null) {
      const raw = readDocs<T>(this.file)
      if (raw) got = { raw, from: this.file }
      else {
        console.error(`[store] could not read ${this.file}`)
        try {
          renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
        } catch {
          /* ignore */
        }
        got = first(tmps)
      }
    }
    if (!got) {
      if (main !== null || tmps.length) console.error(`[store] nothing readable for ${this.name}, starting empty`)
      return
    }
    for (const [id, doc] of Object.entries(got.raw)) this.docs.set(id, doc)
    if (got.from !== this.file) {
      console.warn(`[store] recovered ${this.name} from ${basename(got.from)}: that write never reached ${basename(this.file)}`)
      // Write it there (the tmp stays until that's in).
      this.scheduleFlush()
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

  /** A write is in: tmp files left by earlier runs and failed writes are stale now. */
  private written(): void {
    this.fails = 0
    const old = this.leftovers
    this.leftovers = []
    for (const p of old) void unlink(p).catch(() => {})
  }

  private async flushAsync(): Promise<void> {
    if (!this.loaded) return
    while (this.writing) await this.writing
    if (!this.dirty) return
    this.dirty = false
    const gen = ++this.gen
    const text = this.serialize()
    const tmp = tmpName(this.file, gen)
    let failed = false
    this.writing = (async () => {
      try {
        await writeFile(tmp, text)
      } catch (err) {
        console.error(`[store] could not write ${tmp}`, err)
        failed = true
        await unlink(tmp).catch(() => {})
        return
      }
      if (gen !== this.gen) {
        await unlink(tmp).catch(() => {})
        return
      }
      this.renaming = tmp
      try {
        await rename(tmp, this.file)
        this.written()
      } catch (err) {
        // The tmp stays: should this run end before a write gets through, the next start recovers it.
        console.error(`[store] could not replace ${this.file}`, err)
        this.leftovers.push(tmp)
        failed = true
      } finally {
        this.renaming = null
      }
    })()
    try {
      await this.writing
    } finally {
      this.writing = null
    }
    if (failed && gen === this.gen) {
      // Try again soon (a change meanwhile writes too), backing off while it keeps failing.
      this.dirty = true
      setTimeout(() => this.scheduleFlush(), Math.min(5000, 500 * 2 ** this.fails++))
    }
  }

  /** Write now, synchronously (quitting). Throws when the file can't be replaced; its tmp then stays for the next start. */
  flush(): void {
    if (!this.loaded) return
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty && !this.writing) return
    // An async write's rename may be on its way: let it land first, or it could put older data over this write.
    const pending = this.renaming
    if (pending) for (const until = Date.now() + 2000; existsSync(pending) && Date.now() < until; ) sleepSync(10)
    const gen = ++this.gen
    const tmp = tmpName(this.file, gen)
    writeFileSync(tmp, this.serialize())
    try {
      renameRetry(tmp, this.file)
    } catch (err) {
      this.leftovers.push(tmp)
      throw err
    }
    this.dirty = false
    this.written()
  }

  list(): T[] {
    this.load()
    return [...this.docs.values()]
  }

  /**
   * What changed after `version` (as of this run of the app, `EPOCH`): the documents written since and the ids
   * deleted since — or `full` with every document when that can't be told (another run, deletions let go).
   */
  since(version: number): { version: number; full: boolean; docs: T[]; deleted: ID[] } {
    this.load()
    if (!(version >= this.floor) || version > this.version) return { version: this.version, full: true, docs: this.list(), deleted: [] }
    const docs: T[] = []
    for (const [id, v] of this.revs) {
      if (v <= version) continue
      const doc = this.docs.get(id)
      if (doc) docs.push(doc)
    }
    const deleted: ID[] = []
    for (const [id, v] of this.gone) if (v > version) deleted.push(id)
    return { version: this.version, full: false, docs, deleted }
  }

  /** The whole collection as its file's JSON (each document's cached JSON reused): what restore points keep. */
  snapshotText(): string {
    this.load()
    return this.serialize()
  }

  /** A document's JSON as stored (cached), or undefined when there's none. */
  jsonOf(id: ID): string | undefined {
    this.load()
    const doc = this.docs.get(id)
    if (!doc) return undefined
    let j = this.json.get(id)
    if (j === undefined) {
      j = JSON.stringify(doc)
      this.json.set(id, j)
    }
    return j
  }

  ids(): ID[] {
    this.load()
    return [...this.docs.keys()]
  }

  get(id: ID): T | null {
    this.load()
    return this.docs.get(id) ?? null
  }

  put(doc: T, silent = false): T {
    this.load()
    this.docs.set(doc.id, doc)
    this.json.delete(doc.id)
    this.version++
    this.revs.set(doc.id, this.version)
    this.gone.delete(doc.id)
    this.scheduleFlush()
    if (!silent) emit('db:changed', { collection: this.name, id: doc.id, op: 'put', doc })
    for (const fn of putHooks.get(this.name) ?? []) fn(doc)
    for (const fn of anyHooks) fn(this.name, doc.id, 'put')
    return doc
  }

  patch(id: ID, patch: Partial<T>): T {
    const cur = this.get(id)
    if (!cur) throw new Error(`${this.name}/${id} not found`)
    return this.put({ ...cur, ...patch, id })
  }

  delete(id: ID, silent = false): void {
    this.load()
    const old = this.docs.get(id)
    if (!this.docs.delete(id)) return
    this.json.delete(id)
    this.version++
    this.revs.delete(id)
    this.gone.set(id, this.version)
    if (this.gone.size > 5000) {
      this.gone.clear()
      this.floor = this.version
    }
    this.scheduleFlush()
    if (!silent) emit('db:changed', { collection: this.name, id, op: 'delete' })
    for (const fn of deleteHooks.get(this.name) ?? []) fn(old)
    for (const fn of anyHooks) fn(this.name, id, 'delete')
  }
}

const collections = new Map<CollectionName, Collection<{ id: ID }>>()

/** Main-side listeners for every write of a collection (a FilmCraft session taking a Director's edit of its timeline). */
const putHooks = new Map<string, ((doc: unknown) => void)[]>()
export function onPut<N extends CollectionName>(name: N, fn: (doc: CollectionMap[N]) => void): void {
  putHooks.set(name, [...(putHooks.get(name) ?? []), fn as (doc: unknown) => void])
}

/** …and for every delete (the doc as it was — the Trash lets go of an entry whose document went another way). */
const deleteHooks = new Map<string, ((doc: unknown) => void)[]>()
export function onDelete<N extends CollectionName>(name: N, fn: (doc: CollectionMap[N]) => void): void {
  deleteHooks.set(name, [...(deleteHooks.get(name) ?? []), fn as (doc: unknown) => void])
}

/** …and for every write and delete of any collection (content sync between linked PCs notes what changed). */
const anyHooks: ((col: CollectionName, id: ID, op: 'put' | 'delete') => void)[] = []
export function onAnyChange(fn: (col: CollectionName, id: ID, op: 'put' | 'delete') => void): void {
  anyHooks.push(fn)
}

/** This run of the app: versions (`Collection.since`) only mean something within one. */
export const EPOCH = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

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
