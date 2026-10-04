// Renderer cache of the main-process document store, kept live via db:changed.
import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { CollectionMap, CollectionName, ID } from '@shared/types'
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

async function readCollection(name: CollectionName): Promise<void> {
  const docs = (await invoke('db:list', name)) as { id: ID }[]
  const rec: Record<ID, unknown> = {}
  for (const d of docs) rec[d.id] = d
  useDbStore.setState((st) => ({ data: { ...st.data, [name]: rec } }))
}

/** Re-read every collection already in the cache (the phone app calls this after reconnecting). */
export async function reloadLoaded(): Promise<void> {
  const names = Object.keys(useDbStore.getState().data) as CollectionName[]
  await Promise.all(names.map((n) => loadCollection(n, true).catch(() => {})))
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

/** All docs in a collection, newest first. */
/** A whole collection, newest first. `load: false` reads only what's cached (a closed palette loads nothing). */
export function useCollection<N extends CollectionName>(name: N, load = true): CollectionMap[N][] {
  useEffect(() => {
    if (load) void loadCollection(name)
  }, [name, load])
  const rec = useDbStore((s) => s.data[name] ?? EMPTY)
  return useMemo(() => (Object.values(rec).filter((d) => listed(name, d)) as CollectionMap[N][]).sort((a, b) => sortKey(b) - sortKey(a)), [rec, name])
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
 * A value derived from the cache (collections by id; unloaded ones are undefined — load them with
 * `loadCollection`). The component re-renders only when the selected value changes, so return primitives or
 * memoized objects.
 */
export function useDbSelect<T>(select: (data: { [N in CollectionName]?: Record<ID, CollectionMap[N]> }) => T): T {
  return useDbStore((s) => select(s.data as { [N in CollectionName]?: Record<ID, CollectionMap[N]> }))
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
  async remove(name: CollectionName, id: ID): Promise<void> {
    setLocal(name, id, null)
    await invoke('db:delete', name, id)
  }
}
