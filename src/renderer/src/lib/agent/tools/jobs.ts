// App tools: jobs — the render queue (every picture, clip, song and sound ComfyUI makes): what's queued, running and
// finished with the job tray's honest status line, waiting for renders a call started without waiting, and cancelling.
import { CircleStop, Hourglass, ListChecks } from 'lucide-react'
import type { GenJob, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { isActive, jobStatusText, useGen, waitForChain } from '@/stores/gen'
import { assetInfo, fail, list, num, ok, str } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { ago, need } from './media-util'

/** Every job main knows (the store only has the ones this window saw). */
async function allJobs(): Promise<GenJob[]> {
  const jobs = await invoke('gen:jobs').catch(() => Object.values(useGen.getState().jobs))
  useGen.setState((s) => ({ jobs: { ...s.jobs, ...Object.fromEntries(jobs.map((j) => [j.id, j])) } }))
  return jobs
}

function jobLine(j: GenJob, ctx: AppToolContext): Record<string, unknown> {
  const recipe = useGen.getState().recipes.find((r) => r.id === j.recipeId)
  return {
    id: j.id,
    what: j.label ?? recipe?.name ?? j.recipeId,
    kind: j.kind,
    status: j.status,
    detail: jobStatusText(j),
    ...(j.progress?.max && j.status === 'running' ? { percent: Math.round((j.progress.value / j.progress.max) * 100) } : {}),
    started: ago(j.startedAt ?? j.createdAt),
    ...(j.outputs.length ? { assets: j.outputs } : {}),
    ...(j.next ? { continuesAs: j.next } : {}),
    ...(!ctx.voice && j.origin ? { from: j.origin.type, ...(ctx.chatId && j.origin.type === 'chat' && j.origin.id === ctx.chatId ? { thisChat: true } : {}) } : {})
  }
}

const listJobs: AppTool = {
  spec: {
    name: 'list_jobs',
    group: 'jobs',
    core: true,
    description: 'The render queue: what’s queued or running (with what it’s doing right now) and what finished recently, newest first.',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['active', 'finished', 'failed', 'all'], description: 'Default all.' },
        this_chat: { type: 'boolean', description: 'Only renders this conversation started.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 10.' }
      }
    }
  },
  ui: { running: 'Checking renders', done: 'Checked renders', icon: ListChecks },
  async run(args, ctx) {
    await need('assets')
    const filter = str(args.filter) || 'all'
    const jobs = (await allJobs())
      .filter((j) => (filter === 'active' ? isActive(j) : filter === 'finished' ? j.status === 'done' : filter === 'failed' ? j.status === 'error' || j.status === 'canceled' : true))
      .filter((j) => args.this_chat !== true || (j.origin?.type === 'chat' && j.origin.id === ctx.chatId))
      .sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || b.createdAt - a.createdAt)
    const limit = Math.round(num(args.limit, 1, 50, ctx.voice ? 5 : 10))
    return ok({
      running: jobs.filter((j) => j.status === 'running').length,
      queued: jobs.filter((j) => j.status === 'queued').length,
      jobs: jobs.slice(0, limit).map((j) => jobLine(j, ctx)),
      ...(jobs.length > limit ? { more: jobs.length - limit } : {})
    })
  }
}

const waitForJobs: AppTool = {
  spec: {
    name: 'wait_for_jobs',
    group: 'jobs',
    description: 'Wait for renders to finish (up to timeout_seconds) and get their results. Without job_ids: this conversation’s running renders.',
    parameters: {
      type: 'object',
      properties: {
        job_ids: { type: 'array', items: { type: 'string' } },
        timeout_seconds: { type: 'number', minimum: 1, maximum: 50, description: 'Default 45.' }
      }
    }
  },
  ui: { running: 'Waiting for renders', done: 'Renders checked', icon: Hourglass },
  async run(args, ctx) {
    await need('assets')
    let ids = [...new Set(list(args.job_ids))]
    if (!ids.length) ids = (await allJobs()).filter((j) => isActive(j) && j.origin?.type === 'chat' && j.origin.id === ctx.chatId).map((j) => j.id)
    if (!ids.length) return ok({ note: 'Nothing is rendering for this conversation.' })
    ctx.onJobs?.(ids)
    const ms = num(args.timeout_seconds, 1, 50, 45) * 1000
    const late = Symbol('late')
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<typeof late>((resolve) => (timer = setTimeout(() => resolve(late), ms)))
    const results = await Promise.all(ids.map((id) => Promise.race([waitForChain(id).catch((err: unknown) => err instanceof Error ? err : new Error(String(err))), deadline])))
    clearTimeout(timer)
    // Still running: their status as main has it now (a chain's step may have moved on to its follow-up).
    const known = results.includes(late) ? new Map((await allJobs()).map((j) => [j.id, j])) : new Map<ID, GenJob>()
    const current = (id: ID): GenJob | undefined => {
      let j = known.get(id)
      for (let k = 0; j && k < 5 && j.status === 'done' && j.next; k++) j = known.get(j.next)
      return j
    }
    const done: Record<string, unknown>[] = []
    const failed: Record<string, unknown>[] = []
    const running: Record<string, unknown>[] = []
    const assets: ID[] = []
    results.forEach((r, i) => {
      if (r === late) {
        const j = current(ids[i])
        running.push({ job: ids[i], detail: j ? jobStatusText(j) : 'Still running' })
      } else if (r instanceof Error) failed.push({ job: ids[i], error: r.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
      else if (r.status === 'done') {
        assets.push(...r.outputs)
        done.push({ job: ids[i], assets: r.outputs.map(assetInfo) })
      } else failed.push({ job: ids[i], status: r.status, error: r.error })
    })
    return ok(
      { ...(done.length ? { done } : {}), ...(failed.length ? { failed } : {}), ...(running.length ? { running, note: 'Call wait_for_jobs again to keep waiting.' } : {}) },
      { jobIds: ids, assets: assets.length ? assets : undefined }
    )
  }
}

const cancelJobs: AppTool = {
  spec: {
    name: 'cancel_jobs',
    group: 'jobs',
    description: 'Cancel queued or running renders (the follow-up a render starts is cancelled with it). all_this_chat: every running render this conversation started.',
    parameters: {
      type: 'object',
      properties: { job_ids: { type: 'array', items: { type: 'string' } }, all_this_chat: { type: 'boolean' } }
    }
  },
  ui: { running: 'Cancelling renders', done: 'Cancelled renders', icon: CircleStop },
  async run(args, ctx) {
    const jobs = await allJobs()
    const byId = new Map(jobs.map((j) => [j.id, j]))
    let ids = [...new Set(list(args.job_ids))]
    if (args.all_this_chat === true) ids = [...ids, ...jobs.filter((j) => isActive(j) && j.origin?.type === 'chat' && j.origin.id === ctx.chatId).map((j) => j.id)]
    if (!ids.length) return fail('Give job_ids (list_jobs shows them), or all_this_chat.')
    // A finished step whose follow-up still runs: cancel the follow-up.
    const targets = new Set<ID>()
    for (const id of ids) {
      let j = byId.get(id)
      for (let k = 0; j && k < 5 && !isActive(j) && j.next; k++) j = byId.get(j.next)
      if (j && isActive(j)) targets.add(j.id)
    }
    const unknown = ids.filter((id) => !byId.has(id))
    if (!targets.size) return fail(unknown.length === ids.length ? `No jobs ${unknown.join(', ')}.` : 'Those renders already finished.')
    await Promise.all([...targets].map((id) => useGen.getState().cancel(id)))
    return ok({ cancelled: [...targets], ...(unknown.length ? { notFound: unknown } : {}) })
  }
}

const clearFinished: AppTool = {
  spec: {
    name: 'clear_finished_jobs',
    group: 'jobs',
    description: 'Tidy the job tray: remove finished, failed and cancelled renders from the list (their pictures, clips and sounds stay in the library).',
    parameters: { type: 'object', properties: {} }
  },
  ui: { running: 'Tidying the job tray', done: 'Tidied the job tray', icon: ListChecks },
  async run() {
    const before = (await allJobs()).filter((j) => !isActive(j)).length
    await useGen.getState().clearFinished()
    return ok({ cleared: before })
  }
}

export function guide(): string {
  return '- Renders you start without waiting show up in the chat by themselves; wait_for_jobs gets their results when you need them for a next step.'
}

export const tools: AppTool[] = [listJobs, waitForJobs, cancelJobs, clearFinished]
