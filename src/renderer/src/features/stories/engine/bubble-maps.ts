// The picture maps bubbles are laid out on (`bubble-map.ts`), read once per still / clip frame in a worker and
// kept for the session. A picture that can't be read gives null: its bubbles use the plain top-row layout.
import type { Asset, ID } from '@shared/types'
import { fileUrl, invoke } from '@/lib/api'
import type { BubbleMap } from './bubble-map'

let worker: Worker | null | undefined
let seq = 0
const waiting = new Map<number, { resolve: (m: BubbleMap) => void; reject: (err: Error) => void }>()

function reader(): Worker | null {
  if (worker !== undefined) return worker
  try {
    const w = new Worker(new URL('./bubble-map.worker.ts', import.meta.url), { type: 'module', name: 'stitch-bubble-map' })
    w.onmessage = (e: MessageEvent<{ id: number; map?: BubbleMap; error?: string }>) => {
      const job = waiting.get(e.data.id)
      if (!job) return
      waiting.delete(e.data.id)
      if (e.data.map) job.resolve(e.data.map)
      else job.reject(new Error(e.data.error ?? 'Could not read the picture'))
    }
    // The worker itself failed (not one picture): read in the window from now on.
    w.onerror = () => {
      worker = null
      for (const job of waiting.values()) job.reject(new Error('The picture reader stopped'))
      waiting.clear()
    }
    worker = w
  } catch {
    worker = null
  }
  return worker
}

async function read(url: string): Promise<BubbleMap> {
  const w = reader()
  if (w) {
    try {
      return await new Promise<BubbleMap>((resolve, reject) => {
        const id = ++seq
        waiting.set(id, { resolve, reject })
        w.postMessage({ id, url })
      })
    } catch (err) {
      // A worker that can't fetch this URL (or died): the window can.
      if (worker) console.debug('[stories] bubble map worker failed, reading in the window', err)
    }
  }
  return (await import('./bubble-read')).mapOfUrl(url)
}

/** A worker resolves relative URLs against its own script. */
const absolute = (url: string): string => new URL(url, location.href).href

const cache = new Map<string, Promise<BubbleMap | null>>()

function remember(key: string, make: () => Promise<BubbleMap>): Promise<BubbleMap | null> {
  let hit = cache.get(key)
  if (!hit) {
    hit = make().catch((err) => {
      console.warn('[stories] could not read the picture for bubble placement, using the plain layout', err)
      return null
    })
    cache.set(key, hit)
    if (cache.size > 160) cache.delete(cache.keys().next().value as string)
  }
  return hit
}

/** The map of a still. null when the picture can't be read. */
export function stillMap(asset: Pick<Asset, 'id' | 'path'>): Promise<BubbleMap | null> {
  return remember(asset.id, () => read(absolute(fileUrl(asset.path))))
}

/** The map of a clip's frame at `time` seconds (the frame comes from ffmpeg, cached in the library). */
export function frameMap(assetId: ID, time: number): Promise<BubbleMap | null> {
  const t = Math.max(0, Math.round(time * 10) / 10)
  return remember(`${assetId}@${t}`, async () => read(absolute(fileUrl((await invoke('editor:frameAt', assetId, t)).path))))
}
