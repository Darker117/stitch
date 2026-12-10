// Content sync's model files (engine.ts runs this after a round, at most every few minutes): every model file in
// either PC's models folders — checkpoints, diffusion models, LoRAs, encoders, VAEs, upscalers… — copied to the PC that
// lacks it, with its previews and info files (`.preview.*`, `.civitai.info`, `.cm-info.json`, `.sha256`: what the
// Models page shows). Copies to the node and back run as transfers in the Models window (resumable). A file removed on
// one PC is left alone on the other (`@shared/cluster-sync decideModel`). Text models (GGUF in the LLM folders) aren't
// part of it: the text engine streams them to a node's GPU.
import { decideModel, modelKey } from '@shared/cluster-sync'
import type { NodeInventory } from '@shared/cluster-models'
import { scanModelFiles, type FoundModel } from '../inventory'
import type { NodeLink } from '../link'
import { activeTransfers, syncCopies, syncFetches } from '../models'
import { readSidecar, sidecarsOf, writeSidecar } from './node-sync'
import type { Journal } from './engine'

/** Model rounds at most this often (each one lists every model file on both PCs). */
const EVERY_MS = 3 * 60_000

const lastRound = new Map<string, number>()
const forced = new Set<string>()

export function modelSyncPending(id: string): number {
  return activeTransfers(id)
}

export function forgetModelSync(id: string): void {
  lastRound.delete(id)
  forced.delete(id)
}

/** Model files changed on either PC: the next round looks at them whatever the time. */
export function modelsChangedFor(id: string): void {
  forced.add(id)
}

const gb = (n: number): string => `${(n / 1024 ** 3).toFixed(1)} GB`

/** One pass: what each PC lacks starts moving. Returns a note worth showing, if any. */
export async function modelSyncRound(l: NodeLink, j: Journal): Promise<string | undefined> {
  if (!forced.has(l.id) && Date.now() - (lastRound.get(l.id) ?? 0) < EVERY_MS) return undefined
  forced.delete(l.id)
  lastRound.set(l.id, Date.now())
  const inv = await l.call<NodeInventory>('models.inventory', {}, 120_000)
  const mine = (await scanModelFiles()).filter((f) => !f.partial)
  const local = new Map<string, FoundModel>()
  for (const f of mine) if (!local.has(modelKey(f.folder, f.name))) local.set(modelKey(f.folder, f.name), f)
  const remote = new Map<string, NodeInventory['files'][number]>()
  for (const f of inv.files) if (!f.partial && !remote.has(modelKey(f.folder, f.name))) remote.set(modelKey(f.folder, f.name), f)
  const base = new Set(j.modelBase)
  const push: { folder: string; name: string }[] = []
  const pull: { folder: string; name: string; size: number }[] = []
  for (const k of new Set([...local.keys(), ...remote.keys()])) {
    const L = local.get(k)
    const R = remote.get(k)
    const a = decideModel(base.has(k), !!L, !!R)
    if (a === 'push' && L) push.push({ folder: L.folder, name: L.name })
    else if (a === 'pull' && R) pull.push({ folder: R.folder, name: R.name, size: R.size })
  }
  // What both hold now is what both had (a later removal on one side then stays a removal).
  const both = [...local.keys()].filter((k) => remote.has(k))
  j.modelBase = [...new Set([...both, ...j.modelBase.filter((k) => local.has(k) || remote.has(k))])]

  const notes: string[] = []
  if (push.length) {
    try {
      await syncCopies(l.id, push)
    } catch (err) {
      notes.push(err instanceof Error ? err.message : String(err))
    }
  }
  if (pull.length) {
    const r = await syncFetches(l.id, pull)
    if (r.noRoom.length) notes.push(`Not enough room on this PC’s models drive for ${r.noRoom.length} model file${r.noRoom.length === 1 ? '' : 's'} from ${l.rec.name} (${gb(r.noRoom.reduce((n, f) => n + f.size, 0))})`)
  }
  await sidecars(l, both, local, remote).catch((err: Error) => {
    if (!/Unknown request/.test(err.message)) console.warn(`[sync] ${l.rec.name}: model previews: ${err.message}`)
  })
  return notes.join(' · ') || undefined
}

/** Previews and info files of models both PCs have: each gets what the other has and it lacks. */
async function sidecars(l: NodeLink, keys: string[], local: Map<string, FoundModel>, remote: Map<string, NodeInventory['files'][number]>): Promise<void> {
  for (let i = 0; i < keys.length; i += 400) {
    const chunk = keys.slice(i, i + 400)
    const theirs = await l.call<(Record<string, number> | null)[]>('models.sidecars', { files: chunk.map((k) => ({ folder: remote.get(k)!.folder, name: remote.get(k)!.name })) }, 60_000)
    for (let n = 0; n < chunk.length; n++) {
      const L = local.get(chunk[n])!
      const R = remote.get(chunk[n])!
      const there = theirs[n]
      if (!there) continue
      const here = sidecarsOf(L.path)
      for (const suffix of Object.keys(there)) {
        if (suffix in here) continue
        const data = await l.call<string>('models.sidecarGet', { folder: R.folder, name: R.name, suffix }, 60_000).catch(() => null)
        if (data) {
          try {
            writeSidecar(L.path, suffix, data)
          } catch {
            /* taken meanwhile */
          }
        }
      }
      for (const suffix of Object.keys(here)) {
        if (suffix in there) continue
        try {
          await l.call('models.sidecarPut', { folder: R.folder, name: R.name, suffix, data: readSidecar(L.path, suffix) }, 60_000)
        } catch {
          /* too big, or there meanwhile */
        }
      }
    }
  }
}
