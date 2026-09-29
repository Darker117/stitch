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
import type { LlmChoice } from '@/lib/llm'
import { isOffline } from '@/lib/offline'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { useToasts } from '@/stores/toast'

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

  async acquire(phase: FlowPhase): Promise<void> {
    if (this.current === phase || (this.active === 0 && !this.queue.length)) {
      if (this.current !== phase) this.switchTo(phase)
      this.active++
      await this.entering
      return
    }
    // Wait for this phase's turn; release() counts the step in when it comes.
    await new Promise<void>((go) => this.queue.push({ phase, go }))
    await this.entering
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
  const pick = (p: FlowPlan['image']): FlowModelPick | undefined => (p ? { recipeId: p.recipeId, model: p.model, connectorId: p.connectorId } : undefined)
  const image = pick(plan?.image)
  const edit = pick(plan?.edit)
  const video = pick(plan?.video)
  const audio = pick(plan?.audio)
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
  return {
    plan,
    llm: plan?.text ? { connectorId: plan.text.connectorId, model: plan.text.model } : undefined,
    image,
    edit,
    video,
    audio,
    pin<T extends GenRequest>(req: T): T {
      if (req.connectorId) return req
      const kind = useGen.getState().recipes.find((r) => r.id === req.recipeId)?.kind
      const target = kind === 'video' ? video?.connectorId : kind === 'audio' ? audio?.connectorId : kind === 'image' ? (image?.connectorId ?? edit?.connectorId) : undefined
      return target ? { ...req, connectorId: target } : req
    },
    async between(phase) {
      if (!plan) return
      if (seq.has(phase)) await turns.enterPhase(phase)
      else await once(phase)
    },
    step,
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
      void invoke('flow:done', plan.id).catch(() => {})
    }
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
