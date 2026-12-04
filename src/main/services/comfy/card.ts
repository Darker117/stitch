// A Radeon that shares the PC's memory, with a lot set aside: AMD's runtime gives one program only part of the card's
// own memory before it takes the PC's instead (`engine.ts checkOwnRoom` measures it; the rule is in `@shared/gpus`).
// Where taking the card's memory up front works, Stitch's ComfyUI is started with its `stitch_card` node
// (`managed.card`) and this asks it to take the blocks right before a render — sized by what's free on the card
// then — and to give them back when Stitch frees GPU memory. Models then load whole into memory that is the card's.
import { cardBlocks } from '@shared/gpus'
import type { ComfyConnector } from '@shared/types'
import { gpusChanged, gpuStats } from '../../gpus'
import { engineCard } from './engine'

interface CardStatus {
  active?: boolean
  bytes?: number
  sizes?: number[]
  note?: string | null
  reserved?: number
  dynamic?: boolean
}

const base = (c: ComfyConnector): string => c.url.replace(/\/+$/, '')

async function ask(c: ComfyConnector, body?: unknown, timeoutMs = 8000): Promise<CardStatus | undefined> {
  const res = await fetch(`${base(c)}/stitch/card`, {
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs)
  })
  // 404 / 405: that ComfyUI wasn't started with the node (an older launch, the user's own ComfyUI)
  return res.ok ? ((await res.json()) as CardStatus) : undefined
}

/** A hold that failed isn't tried again for every job of a batch. */
const failed = new Map<string, { at: number; note: string }>()
const RETRY_MS = 5 * 60_000
/** What each ComfyUI holds, as last heard (connector id → bytes). */
const held = new Map<string, number>()

const gb = (n: number): string => (n / 2 ** 30).toFixed(1)

const mine = (c: ComfyConnector): boolean => !!c.managed?.card && !c.node && c.managed.cudaDevice !== undefined

/**
 * Before a render on `c`: its ComfyUI takes the card's own memory in blocks unless it holds them already. Never
 * throws — a ComfyUI that couldn't take them renders as it would without (it keeps to what a program gets by itself).
 */
export async function holdCard(c: ComfyConnector, note?: (text: string | undefined) => void): Promise<void> {
  if (!mine(c)) return
  const before = failed.get(c.id)
  if (before && Date.now() - before.at < RETRY_MS) return
  try {
    const now = await ask(c)
    if (!now) return
    if (now.active) {
      held.set(c.id, now.bytes ?? 0)
      return
    }
    gpusChanged()
    const g = (await gpuStats()).find((x) => x.index === c.managed!.cudaDevice)
    const card = g ? engineCard(g) : undefined
    if (!g || !card?.hold || !card.check || g.memOwn === undefined) return
    // What's free of the card's own memory once this ComfyUI has let go of what it holds outside the blocks.
    const ownFree = g.memOwn - Math.max(0, (g.memOwnUsed ?? 0) - (now.reserved ?? 0))
    const sizes = cardBlocks(card.check, ownFree)
    if (!sizes) {
      held.delete(c.id)
      return
    }
    note?.('Taking the card’s memory for the models…')
    const got = await ask(c, { action: 'hold', sizes, borrow: Math.max(0, g.memTotal - g.memOwn), factor: card.check.factor ?? 1 }, 3 * 60_000)
    if (got?.active) {
      failed.delete(c.id)
      held.set(c.id, got.bytes ?? 0)
      console.log(`[comfy] ${c.name} holds ${gb(got.bytes ?? 0)} GB of the card’s own memory for its models (${(got.sizes ?? []).map(gb).join(' + ')})`)
    } else {
      const why = got?.note ?? 'no answer'
      failed.set(c.id, { at: Date.now(), note: why })
      held.delete(c.id)
      console.warn(`[comfy] ${c.name} couldn’t take the card’s memory up front (${why}) — it renders with what a program gets by itself`)
    }
  } catch (err) {
    failed.set(c.id, { at: Date.now(), note: err instanceof Error ? err.message : String(err) })
    console.warn(`[comfy] ${c.name}: asking it to take the card’s memory failed:`, err instanceof Error ? err.message : err)
  } finally {
    note?.(undefined)
  }
}

/** After its models were told to unload (Free GPU memory, making room for another engine): the blocks go back to the card. */
export async function releaseCard(c: ComfyConnector): Promise<void> {
  if (!mine(c)) return
  held.delete(c.id)
  try {
    await ask(c, { action: 'release' }, 30_000)
  } catch (err) {
    console.warn(`[comfy] ${c.name}: giving the card’s memory back failed:`, err instanceof Error ? err.message : err)
  }
}

/** Bytes of the card `c`'s ComfyUI holds in blocks now (0 = none), as last heard. */
export function cardHeld(id: string): number {
  return held.get(id) ?? 0
}

/** It stopped: nothing is held. */
export function cardGone(id: string): void {
  held.delete(id)
  failed.delete(id)
}
