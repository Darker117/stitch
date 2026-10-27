// Drives and their free space, asked without ever holding the main thread. A drive busy streaming a 20–110 GB model
// (the H: USB SSD while llama.cpp loads from it), asleep or a card reader answered `statfsSync` / `existsSync` after
// 50–116 s, and the whole app froze on the settings pages that list drives — the window, Close, the link to a node.
import { access, statfs } from 'node:fs/promises'
import { parse as parsePath } from 'node:path'

const GB = 1024 ** 3
/** A drive that hasn't answered within this long is left out (or shown with what it said last). */
const PATIENCE_MS = 1500

const inflight = new Map<string, Promise<number | undefined>>()
const known = new Map<string, number>()

/** Waits for `p`, at most `ms`: undefined when it took longer. */
function within<T>(p: Promise<T>, ms = PATIENCE_MS): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(r, ms, undefined))])
}

/**
 * Free GB where `path` is (a drive root or a folder that exists). Undefined when it isn't there; a drive that doesn't
 * answer in time gives what it said last (or undefined). One question per drive at a time: a stuck one isn't asked again
 * until it answers, so stuck calls never pile up in the file system's threads.
 */
export async function freeGb(path: string, ms = PATIENCE_MS): Promise<number | undefined> {
  let p = inflight.get(path)
  if (!p) {
    p = statfs(path)
      .then(
        (s) => {
          const gb = Math.round((s.bavail * s.bsize) / GB)
          known.set(path, gb)
          return gb
        },
        () => {
          known.delete(path)
          return undefined
        }
      )
      .finally(() => inflight.delete(path))
    inflight.set(path, p)
  }
  const v = await within(p, ms)
  return v ?? (inflight.has(path) ? known.get(path) : undefined)
}

/** Does `path` exist — asked like `freeGb` (false when its drive doesn't answer in time). */
export async function existsSoon(path: string, ms = PATIENCE_MS): Promise<boolean> {
  return (await within(access(path).then(() => true, () => false), ms)) ?? false
}

/** Every drive with its free space, the roomiest first (Windows: C: … Z:, asked in parallel; elsewhere the root of `home`). */
export async function drives(home: string): Promise<{ root: string; drive: string; freeGb: number }[]> {
  const roots = process.platform === 'win32' ? [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => `${l}:\\`) : [parsePath(home).root]
  const out = await Promise.all(roots.map(async (root) => ({ root, drive: root.replace(/\\$/, ''), freeGb: await freeGb(root) })))
  return out.filter((d): d is { root: string; drive: string; freeGb: number } => d.freeGb !== undefined).sort((a, b) => b.freeGb - a.freeGb)
}
