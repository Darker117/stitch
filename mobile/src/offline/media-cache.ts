// Pictures the offline copy can show without the PC: story stills, covers, card pictures, character portraits
// and sheet views, video posters. Fetched in the background from the PC's thumbnail endpoint (JPEG, ≤1280 px),
// one at a time while connected, bounded by a size limit (Settings → Phone). When it's full it keeps the most useful
// pictures — the order the last `want` gave them (covers first) — and stops, rather than trading wanted pictures
// for less useful ones over and over (every story turn asks again).
import { Preferences } from '@capacitor/preferences'
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { Asset } from '@shared/types'
import { link, useLink } from '@mobile/bridge/connection'
import { deleteByPath, localSrc, preloadWeb, readJson, writeBytes, writeJson } from './fsio'
import { isHot } from '../device/thermal'

interface CacheEntry {
  file: string
  bytes: number
  usedAt: number
}

const INDEX = 'offline/media/index.json'
const LIMIT_KEY = 'stitch.offline.cacheMb'
export const DEFAULT_LIMIT_MB = 300
const SIZE = 1280

interface CacheState {
  entries: Record<string, CacheEntry>
  limitMb: number
  /** Pictures waiting to be fetched. */
  queued: number
}

export const useMediaCache = create<CacheState>(() => ({ entries: {}, limitMb: DEFAULT_LIMIT_MB, queued: 0 }))

const norm = (p: string): string => p.replace(/\\/g, '/')

let loaded: Promise<void> | null = null

export function loadMediaCache(): Promise<void> {
  loaded ??= (async () => {
    const [idx, limit] = await Promise.all([readJson<Record<string, CacheEntry>>(INDEX), Preferences.get({ key: LIMIT_KEY }).catch(() => ({ value: null }))])
    const mb = Number(limit.value)
    useMediaCache.setState({ entries: idx ?? {}, limitMb: mb > 0 ? mb : DEFAULT_LIMIT_MB })
    await preloadWeb(Object.values(idx ?? {}).map((e) => e.file))
  })()
  return loaded
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
function saveIndex(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    void writeJson(INDEX, useMediaCache.getState().entries).catch(() => undefined)
  }, 1500)
}

export function totalBytes(): number {
  return Object.values(useMediaCache.getState().entries).reduce((n, e) => n + e.bytes, 0)
}

/** The cached copy of a PC file, as a URL the WebView can load (marks it used). */
export function cachedUrl(pcPath: string): string | undefined {
  const k = norm(pcPath)
  const e = useMediaCache.getState().entries[k]
  if (!e) return undefined
  const url = localSrc(e.file)
  if (!url) return undefined
  if (Date.now() - e.usedAt > 60_000) {
    e.usedAt = Date.now()
    saveIndex()
  }
  return url
}

export async function setCacheLimit(mb: number): Promise<void> {
  useMediaCache.setState({ limitMb: mb })
  await Preferences.set({ key: LIMIT_KEY, value: String(mb) })
  await evict()
}

export async function clearCache(): Promise<void> {
  const all = Object.values(useMediaCache.getState().entries)
  useMediaCache.setState({ entries: {} })
  await writeJson(INDEX, {})
  for (const e of all) await deleteByPath(e.file)
}

/** Where each picture stands in the last `want` order (lower = more useful); not wanted any more = last. */
let rank = new Map<string, number>()
const rankOf = (path: string): number => rank.get(path) ?? Number.POSITIVE_INFINITY

/** Cached entries, least useful first (no longer wanted, then the lowest rank, then the least recently used). */
function leastUseful(): [string, CacheEntry][] {
  return Object.entries(useMediaCache.getState().entries).sort((a, b) => rankOf(b[0]) - rankOf(a[0]) || a[1].usedAt - b[1].usedAt)
}

async function drop(keys: string[]): Promise<void> {
  if (!keys.length) return
  const entries = useMediaCache.getState().entries
  for (const k of keys) if (entries[k]) await deleteByPath(entries[k].file)
  const gone = new Set(keys)
  useMediaCache.setState((s) => ({ entries: Object.fromEntries(Object.entries(s.entries).filter(([k]) => !gone.has(k))) }))
  saveIndex()
}

/** Back under the limit (a smaller limit was chosen): the least useful go. */
async function evict(): Promise<void> {
  const limit = useMediaCache.getState().limitMb * 1024 * 1024
  let total = totalBytes()
  if (total <= limit) return
  const gone: string[] = []
  for (const [k, e] of leastUseful()) {
    if (total <= limit * 0.9) break
    total -= e.bytes
    gone.push(k)
  }
  await drop(gone)
}

/** Room for a picture of this rank: only pictures less useful than it make way. False = it doesn't earn a place. */
async function roomFor(path: string): Promise<boolean> {
  const limit = useMediaCache.getState().limitMb * 1024 * 1024
  const headroom = 1024 * 1024
  let total = totalBytes()
  if (total < limit - headroom) return true
  const r = rankOf(path)
  const gone: string[] = []
  for (const [k, e] of leastUseful()) {
    if (total < limit - headroom) break
    if (rankOf(k) <= r) break
    total -= e.bytes
    gone.push(k)
  }
  await drop(gone)
  return total < limit - headroom
}

// ─── Background fill ─────────────────────────────────────────────────────────

let queue: string[] = []
let running = false
/** Pictures the PC wouldn't serve this session (gone, not an image): not asked for again on every `want`. */
const failed = new Set<string>()

/** The files worth having offline for these assets (images, and posters of clips). */
function pathsOf(asset: Asset | undefined): string[] {
  if (!asset) return []
  if (asset.kind === 'image') return [asset.path]
  if (asset.kind === 'video' && asset.thumbPath) return [asset.thumbPath]
  return []
}

/** Cache these assets' pictures (most important first — the order is their rank); already cached ones are skipped. */
export function want(assets: (Asset | undefined)[]): void {
  const order = [...new Set(assets.flatMap(pathsOf).map(norm).filter((p) => p && !/^\/?(data|storage|sdcard)\//.test(p)))]
  rank = new Map(order.map((p, i) => [p, i]))
  const have = useMediaCache.getState().entries
  let missing = order.filter((p) => !have[p] && !failed.has(p))
  // Full: only pictures more useful than the least useful one kept are worth fetching (the rest would push out
  // something better, and be pushed out again next time).
  const limit = useMediaCache.getState().limitMb * 1024 * 1024
  if (totalBytes() >= limit - 1024 * 1024) {
    const worst = leastUseful()[0]
    const bar = worst ? rankOf(worst[0]) : Number.POSITIVE_INFINITY
    missing = missing.filter((p) => rankOf(p) < bar)
  }
  // The new order replaces the old queue (a picture no longer wanted isn't fetched).
  queue = missing
  useMediaCache.setState({ queued: queue.length })
  if (queue.length) void pump()
}

async function pump(): Promise<void> {
  if (running) return
  running = true
  try {
    while (queue.length && useLink.getState().state === 'ready') {
      // A hot phone (or one in the background) fetches nothing more until it's cool and on screen again.
      if (document.hidden || isHot()) {
        await new Promise((r) => setTimeout(r, 15_000))
        continue
      }
      const path = queue[0]
      if (useMediaCache.getState().entries[path]) {
        queue.shift()
        continue
      }
      // Full of pictures at least as useful as this one (the queue is in rank order): nothing after it fits either.
      if (!(await roomFor(path))) {
        queue = []
        useMediaCache.setState({ queued: 0 })
        break
      }
      queue.shift()
      useMediaCache.setState({ queued: queue.length })
      try {
        await fetchOne(path)
      } catch {
        /* not reachable or not servable: skip */
      }
      // Gentle on the link: one picture at a time with a breather.
      await new Promise((r) => setTimeout(r, 120))
    }
  } finally {
    running = false
  }
}

async function fetchOne(pcPath: string): Promise<void> {
  const base = link.baseUrl()
  const key = useLink.getState().pairing?.mediaKey ?? ''
  if (!base || !key) return
  const rel = pcPath.replace(/^\/+/, '')
  const res = await fetch(`${base}/api/t/${key}/${SIZE}/${encodeURI(rel).replace(/#/g, '%23').replace(/\?/g, '%3F')}`)
  if (!res.ok) {
    // 404 / 403: the file is gone or not servable — don't ask again this session (other answers may be a blip).
    if (res.status === 404 || res.status === 403 || res.status === 415) failed.add(pcPath)
    return
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (!bytes.length) {
    failed.add(pcPath)
    return
  }
  const type = res.headers.get('content-type') ?? ''
  const ext = /png/.test(type) ? 'png' : /webp/.test(type) ? 'webp' : 'jpg'
  const file = await writeBytes(`offline/media/${nanoid(14)}.${ext}`, bytes)
  useMediaCache.setState((s) => ({ entries: { ...s.entries, [pcPath]: { file, bytes: bytes.length, usedAt: Date.now() } } }))
  saveIndex()
}
