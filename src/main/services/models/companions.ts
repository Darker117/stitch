// What a model file came with — the encoders, CLIPs, VAEs and helpers (a 3D model's image encoder, background remover,
// camera estimator…) that only make sense beside it — so removing a model can offer them too (the Models page's
// Delete). Found from the catalog entries the file belongs to and the recipes whose main model it is; each one says
// what else installed still uses it, so nothing another model needs is offered as clutter.
import { basename } from 'node:path'
import type { CatalogEntry, LocalModel, ModelCompanion } from '@shared/types'
import type { RecipeDef, Requirement } from '../comfy/recipes'

/** Folders that hold a model itself; everything else in a set is its helpers. */
const PRIMARY = new Set(['diffusion_models', 'checkpoints', 'unet'])

const ROLE: Record<string, string> = {
  text_encoders: 'Text encoder',
  clip: 'Text encoder (CLIP)',
  vae: 'VAE',
  clip_vision: 'Image encoder',
  background_removal: 'Background remover',
  geometry_estimation: 'Camera / depth estimator',
  idol: 'Idol’s decoder',
  audio_encoders: 'Audio encoder',
  upscale_models: 'Upscaler',
  loras: 'LoRA it came with',
  model_patches: 'Model patch'
}

/** ComfyUI's older folder names mean the same place. */
const folderKey = (f: string): string => (f === 'unet' ? 'diffusion_models' : f === 'clip' ? 'text_encoders' : f)
const sameFile = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase() || basename(a).toLowerCase() === basename(b).toLowerCase()

/** A group of files that work together: a catalog download, or what a recipe needs. */
interface Group {
  label: string
  /** Is a file this group's model (the thing it's for)? */
  isPrimary: (m: LocalModel) => boolean
  /** Is a file one of its helpers? */
  isHelper: (m: LocalModel) => boolean
}

function reqHit(q: Requirement, m: LocalModel): boolean {
  if (folderKey(q.folder) === folderKey(m.folder) && (q.name ? sameFile(q.name, m.name) : !!q.match?.test(m.name))) return true
  return !!q.or && folderKey(q.or.folder) === folderKey(m.folder) && q.or.match.test(m.name)
}

function groups(catalog: CatalogEntry[], recipes: RecipeDef[]): Group[] {
  const out: Group[] = []
  for (const e of catalog) {
    const files = e.files
    if (!files.some((f) => PRIMARY.has(folderKey(f.folder)))) continue
    const has = (m: LocalModel, primary: boolean): boolean => files.some((f) => PRIMARY.has(folderKey(f.folder)) === primary && folderKey(f.folder) === folderKey(m.folder) && sameFile(f.name, m.name))
    // Named like the recipe it's for, so a download and its recipe read as one model ("FastH3", not also "FastH3 (MiniMax H3)").
    const label = recipes.find((r) => e.recipes?.includes(r.id))?.name ?? e.name
    out.push({ label, isPrimary: (m) => has(m, true), isHelper: (m) => has(m, false) })
  }
  for (const r of recipes) {
    // A recipe that runs any file of a family (`arch`) or none in particular says nothing about helpers.
    const reqs = r.requires.filter((q) => !q.arch && (q.name || q.match))
    const primary = reqs.filter((q) => PRIMARY.has(folderKey(q.folder)) && !q.anyFile)
    if (!primary.length) continue
    const helpers = reqs.filter((q) => !PRIMARY.has(folderKey(q.folder)) && folderKey(q.folder) !== 'loras' && q.folder !== '__nodes')
    out.push({ label: r.name, isPrimary: (m) => primary.some((q) => reqHit(q, m)), isHelper: (m) => helpers.some((q) => reqHit(q, m)) })
  }
  return out
}

/** The helpers `target` came with, installed here, each with what else still uses it once `target` is gone. */
export function companionsOf(target: LocalModel, local: LocalModel[], catalog: CatalogEntry[], recipes: RecipeDef[]): ModelCompanion[] {
  if (!PRIMARY.has(folderKey(target.folder))) return []
  const all = groups(catalog, recipes)
  const mine = all.filter((g) => g.isPrimary(target))
  if (!mine.length) return []
  const rest = local.filter((m) => m.path.toLowerCase() !== target.path.toLowerCase())
  const found = new Map<string, ModelCompanion>()
  for (const g of mine) {
    for (const m of rest) {
      if (!g.isHelper(m)) continue
      const key = m.path.toLowerCase()
      const c = found.get(key) ?? { path: m.path, folder: m.folder, name: m.name, size: m.size, role: ROLE[folderKey(m.folder)] ?? 'Helper file', cameWith: [], usedBy: [] }
      if (!c.cameWith.includes(g.label)) c.cameWith.push(g.label)
      found.set(key, c)
    }
  }
  // Still needed: another group that uses it whose own model is still installed.
  for (const c of found.values()) {
    const helper = rest.find((m) => m.path.toLowerCase() === c.path.toLowerCase())!
    for (const g of all) {
      if (!g.isHelper(helper)) continue
      if (rest.some((m) => m !== helper && g.isPrimary(m)) && !c.usedBy.includes(g.label)) c.usedBy.push(g.label)
    }
  }
  return [...found.values()].sort((a, b) => a.usedBy.length - b.usedBy.length || b.size - a.size)
}
