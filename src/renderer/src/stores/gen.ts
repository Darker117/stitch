// Generation jobs, recipes and ComfyUI instance status.
import { create } from 'zustand'
import type { ComfyStatus } from '@shared/ipc'
import type { GenJob, GenKind, GenRequest, ID, RecipeInfo } from '@shared/types'
import { errorText, invoke, on } from '@/lib/api'

interface GenState {
  jobs: Record<string, GenJob>
  /** The job list has been read: a job not in it is gone, not still loading. */
  ready: boolean
  recipes: RecipeInfo[]
  comfy: ComfyStatus[]
  /** Model files per ComfyUI folder (diffusion_models, loras, checkpoints…). */
  models: Record<string, string[]>
  loadModels: (folders?: string[]) => Promise<void>
  init: () => Promise<void>
  refreshRecipes: () => Promise<void>
  submit: (req: GenRequest) => Promise<GenJob[]>
  cancel: (id: string) => Promise<void>
  clearFinished: () => Promise<void>
  /** "Run on this PC instead" armed per recipe: the next submit of it runs here, not on the linked PC that lacks its files. */
  runHere: Record<string, boolean>
  setRunHere: (recipeId: string, on: boolean) => void
}

let recipesRead: Promise<void> | null = null
let recipesAgain = false
let inited = false

export const useGen = create<GenState>((set, get) => ({
  jobs: {},
  ready: false,
  recipes: [],
  comfy: [],
  models: {},
  runHere: {},
  setRunHere: (recipeId, on) =>
    set((s) => {
      const runHere = { ...s.runHere }
      if (on) runHere[recipeId] = true
      else delete runHere[recipeId]
      return { runHere }
    }),
  loadModels: async (folders = ['diffusion_models', 'loras', 'checkpoints', 'text_encoders', 'vae', 'upscale_models']) => {
    const entries = await Promise.all(folders.map(async (f) => [f, await invoke('comfy:models', f).catch(() => [] as string[])] as const))
    set((s) => ({ models: { ...s.models, ...Object.fromEntries(entries) } }))
  },
  init: async () => {
    if (inited) return
    inited = true
    on('gen:job', (job) => set((s) => ({ jobs: { ...s.jobs, [job.id]: job } })))
    // (Previews alone — thumbnails, NSFW ratings — don't change what recipes can run.)
    on('models:changed', (c) => void (c?.looks || get().refreshRecipes()))
    // A ComfyUI workflow saved, changed or deleted (here or on another device): its recipe comes or goes.
    on('db:changed', (c) => {
      if (c.collection === 'comfyWorkflows') void get().refreshRecipes()
    })
    on('comfy:status', (comfy) => {
      const sig = (list: ComfyStatus[]): string => list.map((c) => `${c.connectorId}:${c.online}`).join('|')
      const before = get().comfy
      set({ comfy })
      // Any ComfyUI came or went (incl. a linked PC's): what's installed where changed, so re-read recipes and models.
      // (Only reacting to "none online ↔ some online" kept a linked PC's list if it came up before this PC's.)
      if (sig(comfy) !== sig(before)) {
        void get().refreshRecipes()
        void get().loadModels()
      }
      // A ComfyUI came or went: re-read the jobs shown here, so a card never keeps an outcome this window missed
      // (only known ones — a card dismissed here stays dismissed).
      if (sig(comfy) !== sig(before)) {
        void invoke('gen:jobs').then((list) =>
          set((s) => ({ jobs: { ...s.jobs, ...Object.fromEntries(list.filter((j) => s.jobs[j.id]).map((j) => [j.id, j])) } }))
        )
      }
    })
    const [jobs, recipes, comfy] = await Promise.all([invoke('gen:jobs'), invoke('gen:recipes'), invoke('comfy:status')])
    set({ jobs: Object.fromEntries(jobs.map((j) => [j.id, j])), recipes, comfy, ready: true })
    void get().loadModels()
  },
  // Bursts of changes (a model library scan announces itself every dozen files, ComfyUIs coming up) re-read the list
  // once more after the read in flight instead of once per change — on a phone each read is ~100 KB over the link.
  refreshRecipes: () => {
    if (recipesRead) {
      recipesAgain = true
      return recipesRead
    }
    recipesRead = (async () => {
      do {
        recipesAgain = false
        set({ recipes: await invoke('gen:recipes') })
      } while (recipesAgain)
    })().finally(() => (recipesRead = null))
    return recipesRead
  },
  submit: async (req) => {
    // One job on this PC ("Run on this PC instead"), then the layout decides again.
    const here = !!get().runHere[req.recipeId]
    const created = await invoke('gen:submit', here ? { ...req, here: true } : req)
    if (here) get().setRunHere(req.recipeId, false)
    set((s) => ({ jobs: { ...s.jobs, ...Object.fromEntries(created.map((j) => [j.id, j])) } }))
    return created
  },
  cancel: (id) => invoke('gen:cancel', id),
  clearFinished: async () => {
    await invoke('gen:clearFinished')
    set((s) => ({ jobs: Object.fromEntries(Object.entries(s.jobs).filter(([, j]) => j.status === 'queued' || j.status === 'running')) }))
  }
}))

/**
 * Is any recipe of this kind listed at all? The PC always lists its video recipes (installed or not); the
 * phone app offline lists only its own image models — then clip options stay out of the way.
 */
export function useHasRecipeKind(kind: GenKind): boolean {
  return useGen((s) => s.recipes.some((r) => r.kind === kind))
}

export function hasRecipeKind(kind: GenKind): boolean {
  return useGen.getState().recipes.some((r) => r.kind === kind)
}

export function isActive(j: GenJob): boolean {
  return j.status === 'queued' || j.status === 'running'
}

/**
 * Jobs by origin (`type|id|sub`), oldest first — one index per version of the job list, shared by every reader. A
 * story's turns, a chat's cards and a story's location cards each want their own few jobs: each of them going
 * through every job on every progress tick (several a second while something renders) added up.
 */
const byOrigin = new WeakMap<Record<ID, GenJob>, Map<string, GenJob[]>>()

export function jobsOf(jobs: Record<ID, GenJob>, type: string, id: string, sub?: string): GenJob[] {
  let index = byOrigin.get(jobs)
  if (!index) {
    index = new Map()
    for (const j of Object.values(jobs)) {
      const o = j.origin
      if (!o) continue
      const key = `${o.type}|${o.id}|${o.sub ?? ''}`
      const list = index.get(key)
      if (list) list.push(j)
      else index.set(key, [j])
    }
    for (const list of index.values()) list.sort((a, b) => a.createdAt - b.createdAt)
    byOrigin.set(jobs, index)
  }
  return index.get(`${type}|${id}|${sub ?? ''}`) ?? NO_JOBS
}
const NO_JOBS: GenJob[] = []

/**
 * Started on the Generate page. Stories, chats, characters, the Studio, the phone's own pages and other
 * background work show in the job tray only. Older jobs carry no origin: the Generate page was the one
 * sender with neither an origin nor a label.
 */
export function isGenerateJob(j: GenJob): boolean {
  return j.origin?.type === 'generate' || (!j.origin && !j.label)
}

/** What a job is doing, as ComfyUI reports it — never "Loading models…" unless it is. */
export function jobStatusText(j: GenJob): string {
  const steps = j.progress?.max ? `${j.progress.value}/${j.progress.max}` : ''
  switch (j.status) {
    case 'queued':
      if (j.promptId) return 'In ComfyUI’s queue'
      if (j.waiting === 'comfy') return 'Waiting for ComfyUI'
      if (j.waiting === 'models') {
        // A linked PC's ComfyUI lacks the recipe's files (cluster:fixJob copies / downloads them there).
        const pc = useGen.getState().comfy.find((c) => c.connectorId === j.missing?.connectorId)?.node?.name ?? 'the linked PC'
        const files = j.missing?.files ?? []
        return files.length === 1 ? `${files[0]} isn’t on ${pc}` : files.length ? `${files[0]} and ${files.length - 1} more aren’t on ${pc}` : `Waiting for models on ${pc}`
      }
      // e.g. a clip waiting for the GPU it borrows to finish its job ("Waiting for the other GPU…")
      if (j.waiting === 'busy' && j.phase) return j.phase
      return 'Queued'
    case 'running':
      // Phone renders report their own steps; before the first one the phone loads its model.
      if (j.recipeId.startsWith('phone:')) return steps ? `Step ${steps}` : 'Loading the model…'
      if (!j.phase) return steps ? `Step ${steps}` : 'Running in ComfyUI…'
      if (j.phase === 'Sampling') return steps ? `Step ${steps}` : 'Sampling…'
      return steps ? `${j.phase.replace(/…$/, '')} · ${steps}` : j.phase
    case 'done':
      return 'Done'
    case 'canceled':
      return 'Canceled'
    default:
      return j.error ?? 'Failed'
  }
}

/**
 * Wait for a job to finish (resolves with the final job). On the PC the wait only fails for a job that doesn't exist;
 * a phone's wait also fails when its link to the PC drops or a long wait times out — the render goes on there, so it's
 * followed again once the link is back (for a while).
 */
export async function waitForJob(id: string): Promise<GenJob> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await invoke('gen:wait', id)
    } catch (err) {
      if (/not found/i.test(errorText(err)) || attempt >= 40) throw err
      await new Promise((r) => setTimeout(r, Math.min(30_000, 2000 * (attempt + 1))))
    }
  }
}

/**
 * Run a render again as it was asked for: same recipe and settings, where it goes (origin, project), who is in it (so
 * NSFW labels and character stacks still apply) and what follows it (`then`). A chain's later step retries from its
 * first job (its picture is what the next one starts on).
 */
export async function retryJob(job: GenJob): Promise<GenJob[]> {
  const jobs = useGen.getState().jobs
  let first = job
  for (let i = 0; i < 6 && first.prev && jobs[first.prev]; i++) first = jobs[first.prev]
  return useGen.getState().submit({
    recipeId: first.recipeId,
    params: first.params,
    label: first.label,
    origin: first.origin,
    projectId: first.projectId,
    characterIds: first.characterIds,
    ...(first.then ? { then: first.then } : {})
  })
}

/**
 * Wait for a job and the follow-ups the queue started on its picture (`GenRequest.then`): resolves with the last
 * one — its outputs are the result (a story still's repaint, not its draft).
 */
export async function waitForChain(id: string): Promise<GenJob> {
  let j = await waitForJob(id)
  // A step that failed but was skipped (`GenFollowUp.skip`) has a `next` too: the chain went on without it.
  for (let i = 0; i < 6 && (j.status === 'done' || j.status === 'error') && j.next; i++) j = await waitForJob(j.next)
  return j
}

/** What a chain of renders came to (`chainResult`). */
export interface ChainResult {
  /** The job whose pictures are the result: the chain's last, or the one whose draft stands. */
  job: GenJob
  /** Its pictures — none when the chain failed (or was canceled) with nothing to fall back on. */
  outputs: string[]
  /** A follow-up with `fallback` failed: the picture it was to repaint is the result (main gave that to the origin). */
  stage?: 'draft'
  /** That follow-up (its error, who it was to put in). */
  failed?: GenJob
}

/**
 * Wait for a chain like `waitForChain`, and when a follow-up with `fallback` failed (a story still's repaint), hand back
 * the picture it was given — the draft that stands in its place — so what comes next (panels, a clip) carries on.
 */
export async function chainResult(id: string): Promise<ChainResult> {
  const last = await waitForChain(id)
  if (last.status === 'done') return { job: last, outputs: last.outputs }
  const first = last.status === 'error' && last.prev ? await waitForJob(last.prev).catch(() => undefined) : undefined
  if (first?.status === 'done' && first.then?.fallback && first.outputs.length) return { job: first, outputs: first.outputs, stage: 'draft', failed: last }
  return { job: last, outputs: [] }
}

// Dev (and `--mode development` test builds — scripts/e2e-smoke.mjs drives the window with it): the stores without
// importing source paths, which only the dev server can serve.
// (`?.`: tests bundle this file for Node, where import.meta.env doesn't exist)
if ((import.meta.env?.DEV || import.meta.env?.MODE === 'development') && typeof window !== 'undefined') {
  void Promise.all([import('./db'), import('@/lib/api')]).then(([d, api]) => {
    ;(window as unknown as Record<string, unknown>).__stores = { db: d.db, loadCollection: d.loadCollection, useGen, waitForJob, fileUrl: api.fileUrl, invoke: api.invoke }
  })
}
