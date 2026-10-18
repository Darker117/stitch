// Model management for automated flows — the "create with AI" buttons (Character Studio, story
// characters…). `flow:plan` snapshots the hardware (snapshot.ts) and plans which models run where
// (plan.ts); `flow:prepare` carries out the plan's steps for the start and each phase (make room, pin
// Stitch's llama.cpp engine to a GPU, move the voice engine); `flow:done` lets go of the pins. Plans live
// here ~45 minutes so the phases of a long run can find them. Manual generation and chats never come here.
import { nanoid } from 'nanoid'
import type { FlowAction, FlowHardwareInfo, FlowPhase, FlowPlan, FlowPrepareResult, FlowRequest } from '@shared/flows'
import { automationOf } from '@shared/flows'
import type { LlmConnector } from '@shared/types'
import { handle } from '../../ipc'
import { getSecret, getSettings } from '../../settings'
import { db } from '../../store'
import { allInstances } from '../comfy'
import { freeOne } from '../gpu-memory'
import { llamaState, pinLlama, stopLlama, unpinLlama } from '../llama'
import { baseUrl, ensureOk } from '../llm/common'
import { lmStudioUnloadModel, releaseLmStudioModel } from '../llm/lmstudio'
import { clearVoiceDevice, isInstalled, setVoiceDevice } from '../voice/engine'
import { planFlow } from './plan'
import { whenFree, type ModelQuery } from '../llm/inuse'
import { takeSnapshot } from './snapshot'
import { unloadStrataNow } from '../strata'
import { STRATA_CONNECTOR } from '@shared/strata'

interface Active {
  plan: FlowPlan
  touched: number
}

const active = new Map<string, Active>()
const TTL = 45 * 60_000
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const samePath = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()

function log(line: string): void {
  console.log(`[flows] ${line}`)
}

export async function planForFlow(req: FlowRequest): Promise<FlowPlan> {
  const snap = await takeSnapshot(req)
  const plan = planFlow(snap, req, automationOf(getSettings()), nanoid(10))
  active.set(plan.id, { plan, touched: Date.now() })
  log(`${req.kind}: ${plan.summary}${plan.notes.length ? ` — ${plan.notes.join(' ')}` : ''}`)
  return plan
}

function llmConnector(id: string | undefined): LlmConnector | undefined {
  const c = id ? db('connectors').get(id) : undefined
  return c?.category === 'llm' ? c : undefined
}

async function ollamaUnload(c: LlmConnector, model: string): Promise<void> {
  const res = await fetch(`${baseUrl(c)}/api/generate`, { method: 'POST', body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(30_000) })
  await ensureOk(res, `Ollama unload ${model}`)
  await res.text()
}

/** A text model a step would unload, still answering a chat / a story / an agent: let it finish first (up to 3 min). */
const ANSWER_WAIT = 3 * 60_000
const STILL_ANSWERING = 'left loaded — it was still answering'

async function quiet(q: ModelQuery): Promise<boolean> {
  return whenFree(q, ANSWER_WAIT)
}

/** One step of a plan. Returns a note for people, or throws. */
async function perform(planId: string, a: FlowAction): Promise<string | undefined> {
  switch (a.kind) {
    case 'comfy-free': {
      const inst = allInstances().find((i) => i.connector.id === a.target)
      if (!inst?.online) return 'ComfyUI isn’t running'
      const r = await freeOne({ id: `comfy:${inst.connector.id}`, kind: 'comfy', label: inst.connector.name })
      return r.note
    }
    case 'llama-stop':
      if (!(await quiet({ kind: 'llamacpp' }))) return STILL_ANSWERING
      stopLlama()
      return undefined
    case 'llama-pin':
      if (a.model) pinLlama(planId, a.model, a.devices ?? [])
      return undefined
    case 'lmstudio-unload': {
      const c = llmConnector(a.target)
      if (!c || !a.model) return 'LM Studio isn’t set up any more'
      if (!(await quiet({ connectorId: c.id, model: a.model }))) return STILL_ANSWERING
      const n = await lmStudioUnloadModel(c, getSecret(c.id), a.model)
      return n ? undefined : 'it wasn’t loaded'
    }
    case 'ollama-unload': {
      const c = llmConnector(a.target)
      if (!c || !a.model) return 'Ollama isn’t set up any more'
      if (!(await quiet({ connectorId: c.id, model: a.model }))) return STILL_ANSWERING
      await ollamaUnload(c, a.model)
      return undefined
    }
    case 'strata-unload': {
      if (!(await quiet({ connectorId: STRATA_CONNECTOR }))) return STILL_ANSWERING
      await unloadStrataNow()
      return undefined
    }
    case 'voice-unload': {
      const r = await freeOne({ id: a.target ? `voice:${a.target}` : 'voice', kind: 'voice', label: 'Stitch Voice' })
      return r.note
    }
    case 'voice-device': {
      const d = a.devices?.[0]
      if (!d) return undefined
      if (d === 'cpu') setVoiceDevice(planId, 'cpu')
      else if (d.startsWith('local:')) setVoiceDevice(planId, Number(d.slice(6)))
      return undefined
    }
    case 'text-release': {
      // Only the flow's own text model: the engine may have moved on to something else.
      if (a.target === 'llamacpp') {
        const s = llamaState()
        if (!((s.state === 'running' || s.state === 'starting') && samePath(s.model, a.model))) return undefined
        if (!(await quiet({ kind: 'llamacpp' }))) return STILL_ANSWERING
        if (samePath(llamaState().model, a.model)) stopLlama()
        return undefined
      }
      const c = llmConnector(a.target)
      if (!c || !a.model) return undefined
      if (!(await quiet({ connectorId: c.id, model: a.model }))) return STILL_ANSWERING
      // LM Studio: its next request loads it again with the context it had (a story's next turn).
      if (c.kind === 'lmstudio') await releaseLmStudioModel(c, getSecret(c.id), a.model)
      else if (c.kind === 'ollama') await ollamaUnload(c, a.model)
      else if (c.id === STRATA_CONNECTOR) await unloadStrataNow()
      return undefined
    }
  }
}

/** Carry out the plan's steps for the start or for a phase the flow is entering. */
export async function prepareFlow(planId: string, phase: 'start' | FlowPhase): Promise<FlowPrepareResult> {
  const entry = active.get(planId)
  if (!entry) return { results: [] }
  entry.touched = Date.now()
  const steps = entry.plan.actions.filter((a) => a.phase === phase)
  const results: FlowPrepareResult['results'] = []
  // Pins first, frees together, then a moment for the drivers to hand the memory back.
  for (const a of steps) {
    try {
      const note = await perform(planId, a)
      results.push({ id: a.id, label: a.label, ok: true, note })
    } catch (err) {
      results.push({ id: a.id, label: a.label, ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  }
  const freed = steps.some((a) => a.kind !== 'llama-pin' && a.kind !== 'voice-device')
  if (freed) await sleep(1500)
  if (steps.length) log(`${entry.plan.kind} · ${phase}: ${results.map((r) => `${r.label}${r.ok ? '' : ` ✗ ${r.error}`}`).join('; ')}`)
  return { results }
}

export function finishFlow(planId: string): void {
  unpinLlama(planId)
  clearVoiceDevice(planId)
  active.delete(planId)
}

async function hardware(): Promise<FlowHardwareInfo> {
  const snap = await takeSnapshot({ kind: 'hardware', needs: {} })
  const plan = planFlow(snap, { kind: 'hardware', needs: {} }, automationOf(getSettings()), 'hardware')
  return {
    devices: plan.devices,
    textEngine: snap.llama.available,
    voiceEngine: snap.voice.local ? isInstalled() : true,
    comfy: snap.comfy.map((c) => ({ connectorId: c.connectorId, name: c.name, device: c.device, online: c.online }))
  }
}

export function registerFlows(): void {
  handle('flow:plan', (req) => planForFlow(req))
  handle('flow:prepare', (planId, phase) => prepareFlow(planId, phase))
  handle('flow:done', (planId) => finishFlow(planId))
  handle('flow:touch', (planId) => {
    const entry = active.get(planId)
    if (entry) entry.touched = Date.now()
    return !!entry
  })
  handle('flow:hardware', () => hardware())
  // A window that closed mid-flow never says it's done: plans (and their pins) expire.
  setInterval(() => {
    for (const [id, e] of active) if (Date.now() - e.touched > TTL) finishFlow(id)
  }, 60_000).unref()
}
