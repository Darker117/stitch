// Pictures the offline copy can show without the PC: story stills, covers, card pictures, character portraits
// and sheet views, video posters. Fetched in the background from the PC's thumbnail endpoint (JPEG, ≤1280 px),
// one at a time while connected, bounded by a size limit (Settings → Phone) with least-recently-used eviction.
import { Preferences } from '@capacitor/preferences'
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { Asset } from '@shared/types'
import { link, useLink } from '@mobile/bridge/connection'
import { deleteByPath, localSrc, preloadWeb, readJson, writeBytes, writeJson } from './fsio'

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

async function evict(keep?: Set<string>): Promise<void> {
  const limit = useMediaCache.getState().limitMb * 1024 * 1024
  let total = totalBytes()
  if (total <= limit) return
  const byAge = Object.entries(useMediaCache.getState().entries).sort((a, b) => Number(keep?.has(a[0])) - Number(keep?.has(b[0])) || a[1].usedAt - b[1].usedAt)
  const gone: string[] = []
  for (const [k, e] of byAge) {
    if (total <= limit * 0.9) break
    total -= e.bytes
    gone.push(k)
    await deleteByPath(e.file)
  }
  useMediaCache.setState((s) => ({ entries: Object.fromEntries(Object.entries(s.entries).filter(([k]) => !gone.includes(k))) }))
  saveIndex()
}

// ─── Background fill ─────────────────────────────────────────────────────────

let queue: string[] = []
let running = false

/** The files worth having offline for these assets (images, and posters of clips). */
function pathsOf(asset: Asset | undefined): string[] {
  if (!asset) return []
  if (asset.kind === 'image') return [asset.path]
  if (asset.kind === 'video' && asset.thumbPath) return [asset.thumbPath]
  return []
}

/** Cache these assets' pictures (most important first); already cached ones are skipped. */
export function want(assets: (Asset | undefined)[]): void {
  const have = useMediaCache.getState().entries
  const next = assets.flatMap(pathsOf).map(norm).filter((p) => p && !have[p] && !/^\/?(data|storage|sdcard)\//.test(p))
  if (!next.length) return
  const set = new Set(queue)
  for (const p of next) if (!set.has(p)) queue.push(p)
  useMediaCache.setState({ queued: queue.length })
  void pump()
}

async function pump(): Promise<void> {
  if (running) return
  running = true
  try {
    while (queue.length && useLink.getState().state === 'ready') {
      const limit = useMediaCache.getState().limitMb * 1024 * 1024
      if (totalBytes() >= limit) {
        // Full: newer wants push out the least recently used.
        await evict(new Set(queue))
        if (totalBytes() >= limit) break
      }
      const path = queue.shift()!
      useMediaCache.setState({ queued: queue.length })
      if (useMediaCache.getState().entries[path]) continue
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
  if (!res.ok) return
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (!bytes.length) return
  const type = res.headers.get('content-type') ?? ''
  const ext = /png/.test(type) ? 'png' : /webp/.test(type) ? 'webp' : 'jpg'
  const file = await writeBytes(`offline/media/${nanoid(14)}.${ext}`, bytes)
  useMediaCache.setState((s) => ({ entries: { ...s.entries, [pcPath]: { file, bytes: bytes.length, usedAt: Date.now() } } }))
  saveIndex()
}
