// Renderer cache of the main-process document store, kept live via db:changed.
import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { CollectionMap, CollectionName, ID } from '@shared/types'
import type { DbDeleteOpts } from '@shared/trash'
import { invoke, on } from '@/lib/api'

type Records = Partial<Record<CollectionName, Record<ID, unknown>>>

interface DbState {
  data: Records
  loading: Partial<Record<CollectionName, boolean>>
}

const useDbStore = create<DbState>(() => ({ data: {}, loading: {} }))

let subscribed = false
function subscribe(): void {
  if (subscribed) return
  subscribed = true
  on('db:changed', (ch) => {
    useDbStore.setState((s) => {
      const cur = s.data[ch.collection]
      if (!cur) return s
      const next = { ...cur }
      if (ch.op === 'delete') delete next[ch.id]
      else next[ch.id] = ch.doc
      return { data: { ...s.data, [ch.collection]: next } }
    })
  })
}

/** Loads in flight: a second caller waits for the same read instead of returning before the docs are in. */
const loads = new Map<CollectionName, Promise<void>>()

export async function loadCollection(name: CollectionName, force = false): Promise<void> {
  subscribe()
  const s = useDbStore.getState()
  if (!force && s.data[name]) return
  const pending = loads.get(name)
  if (pending && !force) return pending
  useDbStore.setState((st) => ({ loading: { ...st.loading, [name]: true } }))
  const load = readCollection(name).finally(() => {
    useDbStore.setState((st) => ({ loading: { ...st.loading, [name]: false } }))
    if (loads.get(name) === load) loads.delete(name)
  })
  loads.set(name, load)
  return load
}

/**
 * Where each cached collection stands on the PC (`db:since`): a phone catching up after its link dropped asks only
 * for what changed since — reconnecting used to read every collection whole again (megabytes with a big library, on
 * every wake). Collections read some other way (the phone's offline copy answers `db:list`) have none and are read
 * whole, as before.
 */
const marks: Partial<Record<CollectionName, { epoch: string; version: number }>> = {}
/** The PC's app predates `db:since` (a phone linked to an older PC). */
let noSince = false

function replace(name: CollectionName, docs: { id: ID }[]): void {
  const rec: Record<ID, unknown> = {}
  for (const d of docs) rec[d.id] = d
  useDbStore.setState((st) => ({ data: { ...st.data, [name]: rec } }))
}

async function readCollection(name: CollectionName, catchUp = false): Promise<void> {
  const mark = catchUp ? marks[name] : undefined
  if (!noSince) {
    try {
      const r = await invoke('db:since', name, mark?.epoch ?? null, mark?.version ?? 0)
      marks[name] = { epoch: r.epoch, version: r.version }
      if (r.full || !mark) return replace(name, r.docs as { id: ID }[])
      if (!r.docs.length && !r.deleted.length) return
      useDbStore.setState((st) => {
        const next = { ...(st.data[name] ?? {}) }
        for (const d of r.docs as { id: ID }[]) next[d.id] = d
        for (const id of r.deleted) delete next[id]
        return { data: { ...st.data, [name]: next } }
      })
      return
    } catch (err) {
      // An older PC; or the phone's offline copy, which answers whole lists only.
      if (err instanceof Error && /Unknown channel/.test(err.message)) noSince = true
    }
  }
  delete marks[name]
  replace(name, (await invoke('db:list', name)) as { id: ID }[])
}

/**
 * A collection as the PC has it, when this cache read it from the PC (and keeps it current through db:changed) —
 * the phone's offline copy takes it from here instead of pulling a second copy over the link. Null otherwise.
 */
export async function pcCopy(name: CollectionName): Promise<unknown[] | null> {
  await loads.get(name)?.catch(() => {})
  const rec = useDbStore.getState().data[name]
  return marks[name] && rec ? Object.values(rec) : null
}

/** Bring every collection already in the cache up to date (the phone app calls this after reconnecting). */
export async function reloadLoaded(): Promise<void> {
  const names = Object.keys(useDbStore.getState().data) as CollectionName[]
  await Promise.all(names.map((n) => catchUp(n).catch(() => {})))
}

/** Like `loadCollection(name, true)`, but only what changed since the last read when that can be told. */
function catchUp(name: CollectionName): Promise<void> {
  const pending = loads.get(name)
  if (pending) return pending
  const load = readCollection(name, true).finally(() => {
    if (loads.get(name) === load) loads.delete(name)
  })
  loads.set(name, load)
  return load
}

const EMPTY: Record<ID, unknown> = {}

function sortKey(d: unknown): number {
  const o = d as { updatedAt?: number; createdAt?: number }
  return o.updatedAt ?? o.createdAt ?? 0
}

/** Assets deleted from the library but still in use (`Asset.hidden`) stay out of lists; `useDoc`/`db.get` still find them. */
function listed(name: CollectionName, d: unknown): boolean {
  return name !== 'assets' || !(d as { hidden?: boolean }).hidden
}

/**
 * Each version of a collection sorted once, newest first: dozens of components read the same collection (the assets
 * one has ~30 readers), and each used to sort all of it again on every change — tens of milliseconds a change with a
 * big library, more on a phone. Readers get their own copy of the shared order (cheap), so none can disturb another's.
 */
const sorted = new WeakMap<Record<ID, unknown>, unknown[]>()

function sortedOf(name: CollectionName, rec: Record<ID, unknown>): unknown[] {
  let list = sorted.get(rec)
  if (!list) {
    list = Object.values(rec)
      .filter((d) => listed(name, d))
      .sort((a, b) => sortKey(b) - sortKey(a))
    sorted.set(rec, list)
  }
  return list
}

/** A whole collection, newest first. `load: false` reads only what's cached (a closed palette loads nothing). */
export function useCollection<N extends CollectionName>(name: N, load = true): CollectionMap[N][] {
  useEffect(() => {
    if (load) void loadCollection(name)
  }, [name, load])
  const rec = useDbStore((s) => s.data[name] ?? EMPTY)
  return useMemo(() => sortedOf(name, rec).slice() as CollectionMap[N][], [rec, name])
}

export function useCollectionLoaded(name: CollectionName): boolean {
  useEffect(() => {
    void loadCollection(name)
  }, [name])
  return useDbStore((s) => !!s.data[name])
}

export function useDoc<N extends CollectionName>(name: N, id: ID | undefined | null): CollectionMap[N] | undefined {
  // No id, nothing to read: don't pull the whole collection in for it.
  useEffect(() => {
    if (id) void loadCollection(name)
  }, [name, id])
  return useDbStore((s) => (id ? (s.data[name]?.[id] as CollectionMap[N] | undefined) : undefined))
}

/**
 * Several documents by id, in that order (undefined for missing ones) — for a component that shows a few of a big
 * collection: it re-renders only when one of them changes, not on every change to the collection, and finds them
 * without walking all of it.
 */
export function useDocs<N extends CollectionName>(name: N, ids: readonly (ID | undefined)[]): (CollectionMap[N] | undefined)[] {
  const any = ids.some(Boolean)
  useEffect(() => {
    if (any) void loadCollection(name)
  }, [name, any])
  return useDbStore(useShallow((s) => ids.map((id) => (id ? (s.data[name]?.[id] as CollectionMap[N] | undefined) : undefined))))
}

/**
 * A value derived from the cache (collections by id; unloaded ones are undefined — load them with
 * `loadCollection`). The component re-renders only when the selected value changes, so return primitives or
 * memoized objects.
 */
export function useDbSelect<T>(select: (data: { [N in CollectionName]?: Record<ID, CollectionMap[N]> }) => T): T {
  return useDbStore((s) => select(s.data as { [N in CollectionName]?: Record<ID, CollectionMap[N]> }))
}

/** Follow one document outside React (an editor taking in what main wrote meanwhile). Returns the unsubscribe. */
export function subscribeDoc<N extends CollectionName>(name: N, id: ID, fn: (doc: CollectionMap[N] | undefined) => void): () => void {
  void loadCollection(name)
  return useDbStore.subscribe((s, prev) => {
    const cur = s.data[name]?.[id]
    if (cur !== prev.data[name]?.[id]) fn(cur as CollectionMap[N] | undefined)
  })
}

function setLocal(name: CollectionName, id: ID, doc: unknown | null): void {
  useDbStore.setState((s) => {
    const cur = { ...(s.data[name] ?? {}) }
    if (doc === null) delete cur[id]
    else cur[id] = doc
    return { data: { ...s.data, [name]: cur } }
  })
}

export const db = {
  get<N extends CollectionName>(name: N, id: ID): CollectionMap[N] | undefined {
    return useDbStore.getState().data[name]?.[id] as CollectionMap[N] | undefined
  },
  all<N extends CollectionName>(name: N): CollectionMap[N][] {
    return Object.values(useDbStore.getState().data[name] ?? {}) as CollectionMap[N][]
  },
  /** Optimistic write. */
  async put<N extends CollectionName>(name: N, doc: CollectionMap[N]): Promise<CollectionMap[N]> {
    setLocal(name, doc.id, doc)
    await invoke('db:put', name, doc)
    return doc
  },
  async patch<N extends CollectionName>(name: N, id: ID, patch: Partial<CollectionMap[N]>): Promise<void> {
    const cur = db.get(name, id)
    if (cur) setLocal(name, id, { ...cur, ...patch })
    await invoke('db:patch', name, id, patch as Record<string, unknown>)
  },
  /** Functional update against the latest doc. */
  async update<N extends CollectionName>(name: N, id: ID, fn: (cur: CollectionMap[N]) => CollectionMap[N]): Promise<CollectionMap[N] | undefined> {
    const cur = db.get(name, id) ?? ((await invoke('db:get', name, id)) as CollectionMap[N] | null)
    if (!cur) return undefined
    const next = fn(cur)
    setLocal(name, id, next)
    await invoke('db:put', name, next)
    return next
  },
  /**
   * Delete a document: things people keep go to the Trash (`@shared/trash`) — `opts.group` ties deletes of one action
   * into one entry, `opts.forever` skips the Trash (internal clean-ups), `opts.meta` = links to tie again on restore.
   */
  async remove(name: CollectionName, id: ID, opts?: DbDeleteOpts): Promise<void> {
    setLocal(name, id, null)
    await invoke('db:delete', name, id, opts)
  }
}
