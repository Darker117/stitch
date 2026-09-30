// Shared pieces for the media tool modules (images, video, library, jobs, voices, music): collections loaded before
// reading, recipes by id or name, renders inside a flow plan (wait or not), pictures for vision models, short lines.
import type { FlowPhase } from '@shared/flows'
import type { Asset, CollectionName, GenJob, GenKind, ID, RecipeInfo } from '@shared/types'
import { fileUrl, invoke } from '@/lib/api'
import type { FlowRun } from '@/lib/flows'
import { loadCollection } from '@/stores/db'
import { useGen, waitForChain } from '@/stores/gen'
import { followJobs } from '../helpers'
import type { AppToolContext } from '../types'

/** Load collections a tool reads (`db.get` only sees loaded ones; harness calls can come before any page did). */
export async function need(...names: CollectionName[]): Promise<void> {
  await Promise.all(names.map((n) => loadCollection(n).catch(() => {})))
}

/** Recipes as main lists them (read once when the store hasn't been initialised in this window yet). */
export async function recipesNow(): Promise<RecipeInfo[]> {
  const have = useGen.getState().recipes
  if (have.length) return have
  const list = await invoke('gen:recipes').catch(() => [] as RecipeInfo[])
  useGen.setState({ recipes: list })
  return list
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '')

/** A recipe of this kind by id or (fuzzy) name: "krea2-t2i", "Krea 2", "qwen edit". */
export function findRecipe(recipes: RecipeInfo[], kind: GenKind, want: string): RecipeInfo | undefined {
  const w = norm(want)
  if (!w) return undefined
  const pool = recipes.filter((r) => r.kind === kind)
  return (
    pool.find((r) => r.id === want || norm(r.id) === w || norm(r.name) === w) ??
    pool.find((r) => norm(r.name).includes(w) || norm(r.id).includes(w)) ??
    pool.find((r) => w.includes(norm(r.name)))
  )
}

/** Why a recipe can't run, for results. */
export function notReady(r: RecipeInfo): string {
  const missing = r.missing?.length ? ` (missing: ${r.missing.slice(0, 3).join(', ')}${r.missing.length > 3 ? '…' : ''})` : ''
  return `${r.name} isn’t installed${missing}. The user can get it under Models, or pick another model.`
}

/** A model file from a ComfyUI folder by exact or partial name (checkpoints, LoRAs). */
export function findFile(files: string[], want: string): string | undefined {
  const w = want.toLowerCase().trim()
  if (!w) return undefined
  const base = (f: string): string => f.split(/[\\/]/).pop()!.toLowerCase()
  return files.find((f) => f.toLowerCase() === w || base(f) === w) ?? files.find((f) => base(f).replace(/\.[a-z0-9]+$/, '') === w.replace(/\.[a-z0-9]+$/, '')) ?? files.find((f) => base(f).includes(w))
}

/** Model files per ComfyUI folder (loaded once if the store has none yet). */
export async function modelFiles(folder: string): Promise<string[]> {
  const have = useGen.getState().models[folder]
  if (have) return have
  const list = await invoke('comfy:models', folder).catch(() => [] as string[])
  useGen.setState((s) => ({ models: { ...s.models, [folder]: list } }))
  return list
}

// ─── Renders ─────────────────────────────────────────────────────────────────

/**
 * Submit renders as one phase of a flow plan: the phase stays taken until they're in (a model sharing the GPU waits),
 * and the plan is released when they finish — at once when waiting, else in the background.
 */
export async function renderInFlow(
  run: FlowRun,
  phase: FlowPhase,
  start: () => Promise<GenJob[]>,
  ctx: AppToolContext,
  wait: boolean
): Promise<{ jobIds: ID[]; assets: ID[]; errors: string[]; waiting: boolean }> {
  let jobs: GenJob[]
  try {
    jobs = await run.hold(phase, start, (js) => Promise.all(js.map((j) => waitForChain(j.id).catch(() => undefined))))
  } catch (err) {
    run.done()
    throw err
  }
  if (!wait) {
    void Promise.all(jobs.map((j) => waitForChain(j.id).catch(() => undefined))).finally(() => run.done())
    return followJobs(jobs, ctx, { wait: false })
  }
  try {
    return await followJobs(jobs, ctx, { wait: true })
  } finally {
    run.done()
  }
}

// ─── Shapes ──────────────────────────────────────────────────────────────────

export const ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9']

/** The listed aspect closest to a picture's shape. */
export function aspectOf(width: number | undefined, height: number | undefined, options = ASPECTS): string | undefined {
  if (!width || !height) return undefined
  const r = width / height
  const ratio = (a: string): number => {
    const [w, h] = a.split(':').map(Number)
    return w / h
  }
  return options.reduce((best, a) => (Math.abs(Math.log(ratio(a) / r)) < Math.abs(Math.log(ratio(best) / r)) ? a : best), options[0])
}

/** "3 s ago", "4 min ago", "2 h ago", or a date. */
export function ago(ts: number | undefined): string | undefined {
  if (!ts) return undefined
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 60) return `${s} s ago`
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`
  return new Date(ts).toISOString().slice(0, 10)
}

export function clip(text: string | undefined, max: number): string | undefined {
  const t = text?.replace(/\s+/g, ' ').trim()
  if (!t) return undefined
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

// ─── Pictures for vision models ──────────────────────────────────────────────

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(r.error ?? new Error('Could not read the picture'))
    r.readAsDataURL(blob)
  })
}

/** A local picture (any path the app serves) as base64 JPEG, at most `max` px on its long side. */
export async function pictureData(path: string, max = 1024): Promise<{ data: string; mimeType: string; width: number; height: number }> {
  const res = await fetch(fileUrl(path))
  if (!res.ok) throw new Error(`Couldn’t read ${path.split(/[\\/]/).pop()} (${res.status})`)
  const bmp = await createImageBitmap(await res.blob())
  try {
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height))
    const w = Math.max(1, Math.round(bmp.width * scale))
    const h = Math.max(1, Math.round(bmp.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const g = canvas.getContext('2d')
    if (!g) throw new Error('No canvas to draw the picture on')
    g.drawImage(bmp, 0, 0, w, h)
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Couldn’t encode the picture'))), 'image/jpeg', 0.88))
    return { data: await base64(blob), mimeType: 'image/jpeg', width: w, height: h }
  } finally {
    bmp.close()
  }
}

/** A library item is a still, a clip or a sound. */
export function isKind(a: Asset | undefined, ...kinds: Asset['kind'][]): a is Asset {
  return !!a && kinds.includes(a.kind)
}
