// Generation jobs, recipes and ComfyUI instance status.
import { create } from 'zustand'
import type { ComfyStatus } from '@shared/ipc'
import type { GenJob, GenKind, GenRequest, RecipeInfo } from '@shared/types'
import { invoke, on } from '@/lib/api'

interface GenState {
  jobs: Record<string, GenJob>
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

let inited = false

export const useGen = create<GenState>((set, get) => ({
  jobs: {},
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
    on('models:changed', () => void get().refreshRecipes())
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
    set({ jobs: Object.fromEntries(jobs.map((j) => [j.id, j])), recipes, comfy })
    void get().loadModels()
  },
  refreshRecipes: async () => set({ recipes: await invoke('gen:recipes') }),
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

/** Wait for a job to finish (resolves with the final job). */
export function waitForJob(id: string): Promise<GenJob> {
  return invoke('gen:wait', id)
}

/**
 * Wait for a job and the follow-ups the queue started on its picture (`GenRequest.then`): resolves with the last
 * one — its outputs are the result (a story still's repaint, not its draft).
 */
export async function waitForChain(id: string): Promise<GenJob> {
  let j = await waitForJob(id)
  for (let i = 0; i < 4 && j.status === 'done' && j.next; i++) j = await waitForJob(j.next)
  return j
}
