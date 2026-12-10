// Where each kind of generation job runs — the ComfyUIs whose roles take it under Settings → GPUs (a GPU
// pinned to a linked PC, or 'auto' across this PC's and linked PCs' GPUs) — and what each of them can load.
// When a linked PC takes part, a recipe is available only if one of those systems has its files: an image
// model that sits on this PC doesn't help when every image job goes to a node that lacks it.
// This PC's own availability (no linked PC in the kind's layout) is left to jobs.ts as before.
import type { RecipeRuns } from '@shared/cluster-models'
import type { GenKind } from '@shared/types'
import { allInstances } from '../services/comfy'
import { recipeUnmet } from '../services/comfy/jobs'
import type { Models, RecipeDef } from '../services/comfy/recipes'
import { scanModelsDir } from '../services/comfy/process'
import { LAYOUT } from '../services/models/home'

export interface Target {
  connectorId: string
  /** The linked PC it runs on (unset = this PC). */
  node?: { id: string; name: string; online: boolean }
  /** ComfyUI answers. */
  online: boolean
  /** Files it can load: its ComfyUI's list where it has one, else the PC's models folders. */
  models: Models
}

interface NodeView {
  name: string
  online: boolean
  /** File names per folder the node pushes (its models folders). */
  models?: Models
}

let nodeView: (id: string) => NodeView | undefined = () => undefined

export function setWhereNodes(fn: (id: string) => NodeView | undefined): void {
  nodeView = fn
}

let localCache: { at: number; models: Models } | null = null
/** This PC's models folders (a few seconds' cache: recipe lists ask often). */
export function localModels(): Models {
  if (localCache && Date.now() - localCache.at < 4000) return localCache.models
  const models: Models = Object.fromEntries(Object.keys(LAYOUT).map((f) => [f, scanModelsDir(f)]))
  localCache = { at: Date.now(), models }
  return models
}

export function forgetLocalModels(): void {
  localCache = null
}

/** A ComfyUI's list covers the folders it lists; the PC's folders fill in the rest (and stand in while it's down). */
const merge = (disk: Models | undefined, listed: Models | undefined): Models => ({ ...(disk ?? {}), ...(listed ?? {}) })

/** The ComfyUIs that take this kind of job, with what each can load (`anyRole`: every enabled one). */
export function targetsFor(kind: GenKind, anyRole = false): Target[] {
  const out: Target[] = []
  for (const i of allInstances()) {
    const c = i.connector
    if (!c.enabled || (!anyRole && c.roles.length && !c.roles.includes(kind))) continue
    const listed = i.online && Object.keys(i.models).length ? i.models : undefined
    if (c.node) {
      const v = nodeView(c.node.node)
      out.push({ connectorId: c.id, node: { id: c.node.node, name: v?.name ?? 'Linked PC', online: !!v?.online }, online: i.online, models: merge(v?.models, listed) })
    } else out.push({ connectorId: c.id, online: i.online, models: merge(localModels(), listed) })
  }
  return out
}

const baseName = (n: string): string => (n.split('/').pop() ?? n).toLowerCase()

/** Does `models` hold this file (by name; another subfolder counts)? */
export function holds(models: Models, folder: string, name: string): boolean {
  const b = baseName(name)
  return (models[folder] ?? []).some((n) => n === name || baseName(n) === b)
}

/** A running ComfyUI on this PC that has the recipe's files (and these ones): "Run on this PC instead". */
export function hereCan(r: RecipeDef, files: { folder: string; name: string }[] = []): boolean {
  return allInstances().some((i) => {
    if (i.connector.node || !i.connector.enabled || !i.online) return false
    const models = merge(localModels(), Object.keys(i.models).length ? i.models : undefined)
    return recipeUnmet(r, models).length === 0 && files.every((f) => holds(models, f.folder, f.name))
  })
}

/** Linked PCs whose GPUs take this kind of job, once each. */
function nodesOf(targets: Target[]): { id: string; name: string }[] {
  const seen = new Map<string, string>()
  for (const t of targets) if (t.node && !seen.has(t.node.id)) seen.set(t.node.id, t.node.name)
  return [...seen].map(([id, name]) => ({ id, name }))
}

/** The node target to fix when nothing can run it: the one that lacks the least (a pinned node is the only one). */
export function nodeToFix(targets: Target[], lacks: (t: Target) => number): Target | undefined {
  return targets.filter((t) => t.node).sort((a, b) => lacks(a) - lacks(b))[0]
}

/** jobs.ts `setRunInfo`: a recipe's availability where its kind of job runs, when a linked PC takes part. */
export function recipeRuns(r: RecipeDef): { available: boolean; missing: string[]; runs: RecipeRuns } | undefined {
  const targets = targetsFor(r.kind)
  if (!targets.some((t) => t.node)) return undefined
  const unmet = new Map(targets.map((t) => [t, recipeUnmet(r, t.models)]))
  const ready = targets.filter((t) => !unmet.get(t)!.length)
  const nodes = nodesOf(targets)
  const here = hereCan(r)
  if (ready.length) return { available: true, missing: [], runs: { nodes, on: [...new Set(ready.map((t) => t.node?.name ?? 'This PC'))], here } }
  const fix = nodeToFix(targets, (t) => unmet.get(t)!.length)!
  const lacking = unmet.get(fix)!
  const mine = localModels()
  const copyable = lacking.every((q) => recipeUnmet({ ...r, requires: [q] }, mine).length === 0)
  return {
    available: false,
    missing: lacking.map((q) => q.label),
    runs: { nodes, on: [], here, blocked: { nodeId: fix.node!.id, nodeName: fix.node!.name, connectorId: fix.connectorId, missing: lacking.map((q) => q.label), copyable } }
  }
}

/** What a ComfyUI instance can load (its list, else its PC's folders) — for the flows planner's `capable`. */
export function instanceModels(i: { connector: { node?: { node: string } }; online: boolean; models: Models }): Models | undefined {
  const listed = i.online && Object.keys(i.models).length ? i.models : undefined
  if (i.connector.node) {
    const v = nodeView(i.connector.node.node)
    return v?.models || listed ? merge(v?.models, listed) : undefined
  }
  return merge(localModels(), listed)
}

/** A linked PC's name. */
export function nodeNameOf(id: string): string | undefined {
  return nodeView(id)?.name
}
