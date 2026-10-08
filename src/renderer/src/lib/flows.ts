// Automated flows — the "create with AI" buttons. Before they run, the PC plans which models to use and
// where (`services/flows`): the text model and its hardware, the image recipe and its ComfyUI, the voice
// engine's GPU, and what to unload or run in turn so nothing loads onto a GPU that's already full.
//
//   const run = await startFlow({ kind: 'studio-flow', prompt, needs: { text: { purpose: 'extract' }, image: { intent } } })
//   const llm = run.llm ?? myUsualPick                           // text steps
//   await run.step('images', () => submit(run.pin(req)))         // renders on the planned ComfyUI
//   run.done()
//
// When phases share a GPU the plan says so (`plan.sequence`) and `step` / `between` keep them apart: steps
// of one phase wait for the other's to finish, and entering a phase runs its make-room steps (release the
// text model before the images, free ComfyUI's cache before the text). Without a plan (phone offline, an
// older PC) everything passes straight through, so callers keep working. Manual generation and chats
// never come here.
import type { FlowPhase, FlowPlan, FlowRequest } from '@shared/flows'
import { automationOf } from '@shared/flows'
import type { GenRequest } from '@shared/types'
import { invoke } from '@/lib/api'
import { pickEditRecipe } from '@/lib/characters'
import type { LlmChoice } from '@/lib/llm'
import { isOffline } from '@/lib/offline'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { toast, useToasts } from '@/stores/toast'

export interface FlowModelPick {
  recipeId: string
  /** Model file the plan picked for the intent (unset = the recipe's own pick). */
  model?: string
  /** ComfyUI instance the plan placed it on. */
  connectorId?: string
}

export interface FlowRun {
  /** The plan (unset when planning wasn't possible — then everything passes through). */
  plan?: FlowPlan
  /** Text model for the text steps (unset = the caller's own pick). */
  llm?: LlmChoice
  image?: FlowModelPick
  edit?: FlowModelPick
  video?: FlowModelPick
  /** Music / sound renders (`needs.audio`): the recipe and the ComfyUI they're placed on. */
  audio?: FlowModelPick
  /** Pin a render to the ComfyUI the plan picked for its kind of work. */
  pin<T extends GenRequest>(req: T): T
  /** Enter a phase in linear code: waits for the other phase's steps, then runs this phase's make-room steps. */
  between(phase: FlowPhase): Promise<void>
  /** Run one step of a phase. Phases that share a GPU take turns (same-phase steps run together). */
  step<T>(phase: FlowPhase, fn: () => Promise<T>): Promise<T>
  /**
   * A step whose caller wants its result early (queued jobs to show) while the phase stays taken until
   * `until` settles (the render is in): phases that share a GPU keep apart meanwhile.
   */
  hold<T>(phase: FlowPhase, start: () => Promise<T>, until: (value: T) => Promise<unknown> | undefined): Promise<T>
  /**
   * A text step from outside the flow (a story's turn with the model the plan lets go for its renders): waits for
   * the render in progress — at most `maxWait`, then it runs anyway — and holds the text phase while it runs.
   */
  textStep<T>(fn: () => Promise<T>, maxWait: number, signal?: AbortSignal): Promise<T>
  /** Release the plan's pins (llama.cpp placement, voice engine GPU). Safe to call twice. */
  done(): void
}

/** The user cancelled the flow at its plan. */
export class FlowCanceled extends Error {
  constructor() {
    super('Canceled')
  }
}

export const isFlowCanceled = (err: unknown): boolean => err instanceof FlowCanceled

/** Phases that share a GPU: one at a time, steps of the same phase together, waiting phases in arrival order. */
class Turns {
  private current: FlowPhase | null = null
  private active = 0
  private entering: Promise<void> = Promise.resolve()
  private queue: { phase: FlowPhase; go: () => void }[] = []

  constructor(private enter: (phase: FlowPhase) => Promise<void>) {}

  private switchTo(phase: FlowPhase): void {
    this.current = phase
    this.entering = this.enter(phase).catch(() => {})
  }

  /**
   * Take the GPU for a step of `phase`. With `maxWait`: false when its turn didn't come in time (then it holds nothing);
   * `signal` = stopped while waiting: false at once.
   */
  async acquire(phase: FlowPhase, maxWait?: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false
    if (this.current === phase || (this.active === 0 && !this.queue.length)) {
      if (this.current !== phase) this.switchTo(phase)
      this.active++
      await this.entering
      return true
    }
    // Wait for this phase's turn; release() counts the step in when it comes.
    const got = await new Promise<boolean>((resolve) => {
      const entry = { phase, go: () => resolve(true) }
      this.queue.push(entry)
      const leave = (): void => {
        const i = this.queue.indexOf(entry)
        if (i < 0) return
        this.queue.splice(i, 1)
        resolve(false)
      }
      if (maxWait !== undefined) setTimeout(leave, maxWait)
      signal?.addEventListener('abort', leave, { once: true })
    })
    if (got) await this.entering
    return got
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
    if (this.active > 0 || !this.queue.length) return
    // The next phase in line gets the GPU; every step waiting for it goes together.
    const next = this.queue[0].phase
    const go = this.queue.filter((w) => w.phase === next)
    this.queue = this.queue.filter((w) => w.phase !== next)
    this.switchTo(next)
    this.active += go.length
    for (const w of go) w.go()
  }

  /** Linear code: wait for the other phase's steps, then enter this one. */
  async enterPhase(phase: FlowPhase): Promise<void> {
    await this.acquire(phase)
    this.release()
  }
}

/** Runs with a plan that haven't finished (`withTextTurn` looks for the ones that let a text model go for renders). */
const live = new Set<FlowRun>()

function makeRun(plan: FlowPlan | undefined): FlowRun {
  const seq = new Set(plan?.sequence ?? [])
  let finished = false
  const entered = new Map<FlowPhase, Promise<void>>()
  const prepare = (phase: FlowPhase): Promise<void> =>
    plan
      ? invoke('flow:prepare', plan.id, phase)
          .then(() => undefined)
          .catch((err) => console.warn(`[flows] ${phase}:`, err))
      : Promise.resolve()
  // Phases outside the sequence run their steps once, the first time they're used.
  const once = (phase: FlowPhase): Promise<void> => {
    let p = entered.get(phase)
    if (!p) entered.set(phase, (p = prepare(phase)))
    return p
  }
  const turns = new Turns(prepare)
  // A run can wait long in one phase (sheets still painting, a queue of clips): it keeps its plan alive while it goes
  // (main lets plans go 45 min after they were last used) — for six hours at most, should a caller never call done().
  const started = Date.now()
  const heartbeat = plan
    ? setInterval(() => {
        if (Date.now() - started > 6 * 3600_000) clearInterval(heartbeat)
        else void invoke('flow:touch', plan.id).catch(() => {})
      }, 10 * 60_000)
    : undefined
  const pick = (p: FlowPlan['image']): FlowModelPick | undefined => (p ? { recipeId: p.recipeId, model: p.model, connectorId: p.connectorId } : undefined)
  const image = pick(plan?.image)
  const edit = pick(plan?.edit)
  const video = pick(plan?.video)
  const audio = pick(plan?.audio)
  const pin = <T extends GenRequest>(req: T): T => {
    // A follow-up render (a still's repaint) goes where its kind of work was planned too.
    const then = req.then ? { ...req.then, request: pin(req.then.request) } : undefined
    if (req.connectorId) return then ? { ...req, then } : req
    const kind = useGen.getState().recipes.find((r) => r.id === req.recipeId)?.kind
    const target =
      kind === 'video'
        ? video?.connectorId
        : kind === 'audio'
          ? audio?.connectorId
          : kind === 'image'
            ? ((req.recipeId === edit?.recipeId ? edit?.connectorId : image?.connectorId) ?? image?.connectorId ?? edit?.connectorId)
            : undefined
    return { ...req, ...(target ? { connectorId: target } : {}), ...(then ? { then } : {}) }
  }
  const step = async <T>(phase: FlowPhase, fn: () => Promise<T>): Promise<T> => {
    if (!plan || !seq.has(phase)) {
      if (plan) await once(phase)
      return fn()
    }
    await turns.acquire(phase)
    try {
      return await fn()
    } finally {
      turns.release()
    }
  }
  const run: FlowRun = {
    plan,
    llm: plan?.text ? { connectorId: plan.text.connectorId, model: plan.text.model } : undefined,
    image,
    edit,
    video,
    audio,
    pin,
    async between(phase) {
      if (!plan) return
      if (seq.has(phase)) await turns.enterPhase(phase)
      else await once(phase)
    },
    step,
    async textStep<T>(fn: () => Promise<T>, maxWait: number, signal?: AbortSignal): Promise<T> {
      if (!plan || !seq.has('text')) return fn()
      const got = await turns.acquire('text', maxWait, signal)
      // Stopped while it waited: nothing runs (and nothing is held).
      if (signal?.aborted) {
        if (got) turns.release()
        throw new Error('Stopped')
      }
      try {
        return await fn()
      } finally {
        if (got) turns.release()
      }
    },
    hold<T>(phase: FlowPhase, start: () => Promise<T>, until: (value: T) => Promise<unknown> | undefined): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        void step(phase, async () => {
          let value: T
          try {
            value = await start()
          } catch (err) {
            reject(err)
            return
          }
          resolve(value)
          await Promise.resolve(until(value)).catch(() => {})
        })
      })
    },
    done() {
      if (finished || !plan) return
      finished = true
      if (heartbeat) clearInterval(heartbeat)
      live.delete(run)
      void invoke('flow:done', plan.id).catch(() => {})
    }
  }
  if (plan) live.add(run)
  return run
}

const MAX_TEXT_WAIT = 5 * 60_000

/**
 * Run a story's own model outside its automation (a story turn, memory upkeep) as a text step of the plans that let
 * that model go while their pictures or clips render (they take turns on a GPU, `plan.sequence`): it waits for the
 * render in progress (at most 5 minutes), the text phase's make-room steps run (ComfyUI's cache freed) so the model
 * loads again at full speed, and no render unloads it mid-reply. No such plan = runs at once.
 */
export async function withTextTurn<T>(llm: { connectorId: string; model: string } | undefined, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const runs = llm ? [...live].filter((r) => r.plan?.sequence?.includes('text') && r.plan.text?.connectorId === llm.connectorId && r.plan.text.model === llm.model) : []
  if (!runs.length) return fn()
  let started = false
  const note = setTimeout(() => {
    if (!started) toast.info('Finishing the picture first', 'The story model was let go so the picture could render — it loads again as soon as it’s in.')
  }, 1500)
  const inner = runs.reduce<() => Promise<T>>((next, r) => () => r.textStep(next, MAX_TEXT_WAIT, signal), async () => {
    started = true
    clearTimeout(note)
    return fn()
  })
  try {
    return await inner()
  } finally {
    clearTimeout(note)
  }
}

/**
 * Plan, run `fn` with the plan, and release it after. Throws FlowCanceled when the user cancels at the plan.
 */
export async function withFlow<T>(req: FlowRequest, fn: (run: FlowRun) => Promise<T>, opts: { background?: boolean } = {}): Promise<T> {
  const run = await startFlow(req, opts)
  try {
    return await fn(run)
  } finally {
    run.done()
  }
}

/** A run that changes nothing (no plan): callers keep their own picks. */
export function passthroughRun(): FlowRun {
  return makeRun(undefined)
}

function toastPlan(plan: FlowPlan): void {
  const slow = plan.text?.slow || plan.notes.some((n) => /slow|run out of memory|RAM/i.test(n))
  const note = plan.notes.find((n) => /slow|run out of memory|isn’t running|isn't ready|No /i.test(n))
  useToasts.getState().push({
    title: slow ? 'Automation · running with what fits' : 'Automation plan',
    body: [plan.summary, note].filter(Boolean).join('. '),
    ms: 7000,
    action: { label: 'Details', run: () => void import('@/components/flow-plan').then((m) => m.showFlowPlan(plan)) }
  })
}

/**
 * Plan a flow and get it ready. `background` (automatic mode, nobody clicked): never waits on a dialog,
 * never unloads the user's models without Settings allowing it, and only speaks up when it makes room
 * or has a warning. Throws FlowCanceled when the user cancels at the plan.
 */
export async function startFlow(req: FlowRequest, opts: { background?: boolean } = {}): Promise<FlowRun> {
  if (isOffline()) return passthroughRun()
  const cfg = automationOf(useSettings.getState().settings)
  // Edits always run on the app's image editor (Settings → Images → Image edits; Qwen Image Edit by default): only
  // where it runs is planned.
  if (req.needs.edit && !req.needs.edit.recipeId) {
    const edit = pickEditRecipe()
    if (edit) req = { ...req, needs: { ...req.needs, edit: { ...req.needs.edit, recipeId: edit.id } } }
  }
  let plan: FlowPlan
  try {
    plan = await invoke('flow:plan', { ...req, consent: opts.background && !cfg.unloadUserModels ? 'denied' : req.consent })
  } catch (err) {
    // An older PC or no connection: run as before.
    console.warn('[flows] no plan:', err)
    return passthroughRun()
  }
  if (!opts.background && (plan.ask || cfg.showPlan)) {
    const { askFlowPlan } = await import('@/components/flow-plan')
    const answer = await askFlowPlan(plan, cfg.showPlan ? 'plan' : 'consent')
    if (answer === 'cancel') {
      void invoke('flow:done', plan.id).catch(() => {})
      throw new FlowCanceled()
    }
    if (answer === 'keep') {
      // Plan again around the models the user wants to keep.
      void invoke('flow:done', plan.id).catch(() => {})
      plan = await invoke('flow:plan', { ...req, consent: 'denied' })
      toastPlan(plan)
    }
  } else if (!opts.background || plan.actions.some((a) => a.kind !== 'llama-pin' && a.kind !== 'voice-device') || plan.text?.slow) toastPlan(plan)
  await invoke('flow:prepare', plan.id, 'start').catch((err) => console.warn('[flows] start:', err))
  return makeRun(plan)
}
