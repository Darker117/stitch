// App tools from main's side: the catalogue the desktop window registered, and calls relayed to it (a harness
// session → MCP → here → `agent:toolCall` → the window runs it → `agent:toolResult`). Harnesses stop waiting on a
// tool after a minute, so a call that is still rendering answers after RELAY_WAIT with its jobs and the model
// follows up with `wait_for_jobs`.
import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppToolCallRequest, AppToolImage, AppToolResult, AppToolSpec } from '@shared/agents'
import type { ID } from '@shared/types'
import { appWindow } from '../../app-window'
import { handle } from '../../ipc'

const RELAY_WAIT = 50_000
/**
 * Calls that are a bounded wait themselves (up to 50 s: wait_for_jobs, a workflow's / subagent batch's `wait`) get
 * the rest of the harness's minute, so they answer with their own status instead of the relay's "still running".
 */
const WAIT_CALL_RELAY = 57_000
const SHOTS_KEPT = 20

function relayWait(name: string, args: Record<string, unknown>): number {
  return name === 'wait_for_jobs' || (args.action === 'wait' && (name === 'workflow' || name === 'manage_subagents')) ? WAIT_CALL_RELAY : RELAY_WAIT
}

let specs: AppToolSpec[] = []
const pending = new Map<string, { resolve: (r: AppToolResult) => void; jobIds: ID[]; name: string; ctx: AppToolCallRequest['ctx'] }>()

type ResultListener = (ctx: AppToolCallRequest['ctx'], name: string, r: Pick<AppToolResult, 'jobIds' | 'assets'>) => void
const listeners: ResultListener[] = []

/** Renders / results of relayed calls (harness runs attach them to the chat's tool cards). */
export function onRelayResult(fn: ResultListener): void {
  listeners.push(fn)
}

function tell(ctx: AppToolCallRequest['ctx'], name: string, r: Pick<AppToolResult, 'jobIds' | 'assets'>): void {
  for (const fn of listeners) {
    try {
      fn(ctx, name, r)
    } catch (err) {
      console.error('[agents] relay listener', err)
    }
  }
}

export function appToolSpecs(): AppToolSpec[] {
  return specs
}

/** Run an app tool in the desktop window. */
export function callAppTool(name: string, args: Record<string, unknown>, ctx: AppToolCallRequest['ctx'], wait = relayWait(name, args)): Promise<AppToolResult> {
  const win = appWindow()
  if (!win) return Promise.resolve({ text: JSON.stringify({ ok: false, error: 'Stitch’s window is closed, so app tools can’t run right now.' }), isError: true })
  if (!specs.some((s) => s.name === name)) return Promise.resolve({ text: JSON.stringify({ ok: false, error: `There is no Stitch tool called ${name}.` }), isError: true })
  const callId = randomUUID()
  return new Promise<AppToolResult>((resolve) => {
    const timer = setTimeout(() => {
      const p = pending.get(callId)
      // The call carries on in the window: its late result still reaches the listeners (the chat's tool card).
      if (p) p.resolve = () => pending.delete(callId)
      const jobs = p?.jobIds ?? []
      resolve({
        text: JSON.stringify(
          jobs.length
            ? { ok: true, status: 'rendering', jobs, note: 'Still rendering. Call wait_for_jobs with these job ids to get the result.' }
            : { ok: false, status: 'still running', note: 'This is taking longer than a minute; it carries on in Stitch. Check app_state or list_jobs later.' }
        ),
        jobIds: jobs
      })
    }, wait)
    pending.set(callId, {
      jobIds: [],
      name,
      ctx,
      resolve: (r) => {
        clearTimeout(timer)
        pending.delete(callId)
        resolve(r)
      }
    })
    const req: AppToolCallRequest = { callId, name, args, ctx }
    win.webContents.send('agent:toolCall', req)
  })
}

/** A picture of the Stitch window for vision models (JPEG, at most 1600 px wide). */
async function screenshot(): Promise<AppToolImage & { width: number; height: number }> {
  const win = appWindow()
  if (!win) throw new Error('Stitch’s window is closed')
  let img = await win.webContents.capturePage()
  const { width } = img.getSize()
  if (width > 1600) img = img.resize({ width: 1600, quality: 'good' })
  const size = img.getSize()
  const bytes = img.toJPEG(82)
  const dir = join(app.getPath('userData'), 'agents', 'shots')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `screen-${Date.now()}.jpg`)
  writeFileSync(path, bytes)
  try {
    const old = readdirSync(dir).filter((f) => f.startsWith('screen-')).sort()
    for (const f of old.slice(0, Math.max(0, old.length - SHOTS_KEPT))) rmSync(join(dir, f), { force: true })
  } catch {
    /* tidy later */
  }
  return { data: bytes.toString('base64'), mimeType: 'image/jpeg', path, width: size.width, height: size.height }
}

export function registerRelay(): void {
  handle('agent:tools', (list) => {
    specs = Array.isArray(list) ? list : []
    if (!app.isPackaged && process.env.STITCH_AGENTS_DEBUG) console.log('[agents:relay] app tools registered:', specs.length)
  })
  handle('agent:toolResult', (callId, result) => {
    const p = pending.get(callId)
    if (!p) return
    tell(p.ctx, p.name, { jobIds: result.jobIds ?? (p.jobIds.length ? p.jobIds : undefined), assets: result.assets })
    p.resolve(result)
  })
  handle('agent:toolProgress', (callId, jobIds) => {
    const p = pending.get(callId)
    if (!p) return
    p.jobIds = jobIds
    tell(p.ctx, p.name, { jobIds })
  })
  handle('agent:screenshot', () => screenshot())
}
