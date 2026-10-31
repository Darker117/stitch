// LM Studio model loading through its REST API v1 (LM Studio 0.4+). A request
// that carries a context length (or load options) first makes sure the model
// is loaded that way — reusing an instance that already fits, otherwise
// unloading that model's old instance(s) and loading it again — so what the
// user set in Stitch is what LM Studio shows. Other models are never touched.
// Loads are serialized per model; the renderer debounces slider drags.
import type { LlmRequest } from '@shared/ipc'
import type { LlmLoadOptions, LlmLoadState, LlmLoadTarget, LlmReasoning } from '@shared/llm-params'
import { pickLoad } from '@shared/llm-params'
import type { LlmConnector, LlmModelInfo } from '@shared/types'
import { emit } from '../../ipc'
import { baseUrl, ensureOk, HttpError } from './common'
import { fetchRetry } from '../../net'
import { getSettings } from '../../settings'
import { idleFor, modelUses, whenFree } from './inuse'

interface V1Instance {
  id: string
  config?: { context_length?: number; flash_attention?: boolean; offload_kv_cache_to_gpu?: boolean; eval_batch_size?: number; parallel?: number; num_experts?: number }
}

interface V1Model {
  type: 'llm' | 'embedding'
  key: string
  display_name?: string
  publisher?: string
  architecture?: string
  quantization?: { name?: string; bits_per_weight?: number } | null
  size_bytes?: number
  params_string?: string | null
  loaded_instances?: V1Instance[]
  max_context_length?: number
  capabilities?: { vision?: boolean; trained_for_tool_use?: boolean; reasoning?: { allowed_options?: string[]; default?: string } }
  variants?: string[]
  selected_variant?: string
}

const REASONING = new Set<LlmReasoning>(['off', 'on', 'low', 'medium', 'high'])

function root(c: LlmConnector): string {
  return baseUrl(c).replace(/\/v1$/, '')
}

function headers(key?: string): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) h.Authorization = `Bearer ${key}`
  return h
}

/** Every model LM Studio has downloaded, with its loaded instances. Throws when v1 isn't there. */
async function v1Models(c: LlmConnector, key?: string, signal?: AbortSignal): Promise<V1Model[]> {
  const res = await fetch(`${root(c)}/api/v1/models`, { headers: headers(key), signal: signal ?? AbortSignal.timeout(8000) })
  await ensureOk(res, 'LM Studio model list')
  const j = (await res.json()) as { models?: V1Model[] }
  if (!Array.isArray(j.models)) throw new HttpError(404, 'LM Studio model list: no v1 API')
  return j.models
}

export function toModelInfo(m: V1Model): LlmModelInfo {
  const r = m.capabilities?.reasoning
  const options = (r?.allowed_options ?? []).filter((o): o is LlmReasoning => REASONING.has(o as LlmReasoning))
  return {
    id: m.key,
    name: m.display_name,
    contextLength: m.max_context_length,
    description: [m.params_string, m.quantization?.name, m.architecture].filter(Boolean).join(' · ') || undefined,
    vision: m.capabilities?.vision,
    toolUse: m.capabilities?.trained_for_tool_use,
    reasoning: options.length ? { options, default: REASONING.has(r?.default as LlmReasoning) ? (r!.default as LlmReasoning) : undefined, ...((r?.allowed_options ?? []).includes('xhigh') ? { xhigh: true } : {}) } : undefined,
    sizeBytes: m.size_bytes,
    quant: m.quantization?.name,
    paramsString: m.params_string ?? undefined
  }
}

/** Chat models via the v1 API (max context + capabilities), or undefined on an LM Studio without it. */
export async function listLmStudioModels(c: LlmConnector, key?: string): Promise<LlmModelInfo[] | undefined> {
  try {
    const models = await v1Models(c, key)
    return models.filter((m) => m.type === 'llm').map(toModelInfo)
  } catch {
    return undefined
  }
}

function find(models: V1Model[], id: string): { m: V1Model; inst?: V1Instance } | undefined {
  for (const m of models) {
    if (m.type !== 'llm') continue
    const inst = m.loaded_instances?.find((i) => i.id === id)
    if (inst || m.key === id || m.selected_variant === id || m.variants?.includes(id)) return { m, inst }
  }
  return undefined
}

function options(i: V1Instance): LlmLoadState['options'] {
  const c = i.config ?? {}
  return { flashAttention: c.flash_attention, offloadKvCache: c.offload_kv_cache_to_gpu, evalBatchSize: c.eval_batch_size, parallel: c.parallel }
}

/** Does this loaded instance serve `t`? `exact` = the context must match (an explicit "apply"), else at least it (before a request). */
function fits(i: V1Instance, t: LlmLoadTarget, exact: boolean): boolean {
  const c = i.config ?? {}
  if (t.contextLength !== undefined && c.context_length !== undefined) {
    if (exact ? c.context_length !== t.contextLength : c.context_length < t.contextLength) return false
  }
  if (t.flashAttention !== undefined && c.flash_attention !== undefined && c.flash_attention !== t.flashAttention) return false
  if (t.offloadKvCache !== undefined && c.offload_kv_cache_to_gpu !== undefined && c.offload_kv_cache_to_gpu !== t.offloadKvCache) return false
  if (t.evalBatchSize !== undefined && c.eval_batch_size !== undefined && c.eval_batch_size !== t.evalBatchSize) return false
  return true
}

// ─── State ───────────────────────────────────────────────────────────────────

/** Loads in progress and recent failures, per connector + model key. */
const live = new Map<string, LlmLoadState>()
const locks = new Map<string, Promise<unknown>>()
const slot = (c: LlmConnector, key: string): string => `${c.id}|${key}`
/** Instances Stitch loaded itself (a story's model with its context): the flow planner may let them go and load them again. */
const ours = new Set<string>()
/** Models a flow let go of for a render (`releaseLmStudioModel`): the next request loads them again as they were. */
const released = new Map<string, LlmLoadTarget>()

/** The context each instance a request went to is loaded with (it may hold more than a request asked for). */
const instanceCtx = new Map<string, number>()

/** The context the instance `prepareLmStudio` returned is loaded with, when known. */
export function lmStudioContext(connectorId: string, instanceId: string): number | undefined {
  return instanceCtx.get(`${connectorId}|${instanceId}`)
}

/** Did Stitch load this instance (rather than the user, in LM Studio)? */
export function loadedByStitch(connectorId: string, instanceId: string): boolean {
  return ours.has(`${connectorId}|${instanceId}`)
}

function exclusive<T>(k: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(k) ?? Promise.resolve()).catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  locks.set(k, tail)
  void tail.then(() => {
    if (locks.get(k) === tail) locks.delete(k)
  })
  return run
}

const loadHooks = new Set<(s: LlmLoadState) => void>()
/** Hear LM Studio models come and go (the model server's list and log). */
export function onLmStudioLoadState(fn: (s: LlmLoadState) => void): void {
  loadHooks.add(fn)
}

function publish(s: LlmLoadState): LlmLoadState {
  emit('llm:loadState', s)
  for (const fn of loadHooks) fn(s)
  return s
}

function loadedState(c: LlmConnector, model: string, m: V1Model, inst: V1Instance | undefined): LlmLoadState {
  if (!inst) return { connectorId: c.id, model, state: 'unloaded', maxContextLength: m.max_context_length }
  return { connectorId: c.id, model, state: 'loaded', instanceId: inst.id, contextLength: inst.config?.context_length, maxContextLength: m.max_context_length, options: options(inst) }
}

/** Is `model` loaded in LM Studio, and with what context? */
export async function lmStudioLoadState(c: LlmConnector, key: string | undefined, model: string): Promise<LlmLoadState> {
  let models: V1Model[]
  try {
    models = await v1Models(c, key)
  } catch (err) {
    if (err instanceof HttpError) return { connectorId: c.id, model, state: 'unsupported', error: 'Update LM Studio to 0.4 or newer to load models from Stitch.' }
    return { connectorId: c.id, model, state: 'offline', error: `LM Studio isn't reachable at ${root(c)} — start its server (Developer → Status: Running).` }
  }
  const hit = find(models, model)
  if (!hit) return { connectorId: c.id, model, state: 'error', error: `LM Studio has no model called ${model}.` }
  const busy = live.get(slot(c, hit.m.key))
  if (busy?.state === 'loading') return { ...busy, model, maxContextLength: hit.m.max_context_length }
  const inst = hit.inst ?? hit.m.loaded_instances?.[0]
  if (!inst && busy?.state === 'error') return { ...busy, model, maxContextLength: hit.m.max_context_length }
  return loadedState(c, model, hit.m, inst)
}

/** A load that LM Studio refused (as opposed to LM Studio not being reachable). */
class LoadError extends Error {}

async function post(c: LlmConnector, key: string | undefined, path: string, body: unknown, what: string): Promise<unknown> {
  const res = await fetchRetry(`${root(c)}${path}`, { method: 'POST', headers: headers(key), body: JSON.stringify(body) }, { name: c.name, netRetries: 1, busyRetries: 0 })
  await ensureOk(res, what)
  return res.json()
}

/**
 * Make sure `model` is loaded to serve `target`. Returns the instance id to
 * send requests to. `exact` = reload unless the context matches exactly.
 */
async function ensureLoaded(c: LlmConnector, key: string | undefined, model: string, target: LlmLoadTarget, exact: boolean): Promise<{ state: LlmLoadState; id: string }> {
  const first = find(await v1Models(c, key), model)
  if (!first) return { state: { connectorId: c.id, model, state: 'error', error: `LM Studio has no model called ${model}.` }, id: model }
  const k = slot(c, first.m.key)
  // An instance that already serves this is used at once — not queued behind a reload another request is waiting on.
  if (!exact && !locks.has(k)) {
    const quick = (first.inst && fits(first.inst, target, false) ? first.inst : undefined) ?? (first.m.loaded_instances ?? []).find((i) => fits(i, target, false))
    if (quick) {
      if (quick.config?.context_length) instanceCtx.set(`${c.id}|${quick.id}`, quick.config.context_length)
      return { state: loadedState(c, model, first.m, quick), id: quick.id }
    }
  }
  return exclusive(k, async () => {
    // Re-read inside the lock: a load that was running may already have done the job.
    const hit = find(await v1Models(c, key), model) ?? first
    const m = hit.m
    // Load options the user kept for this model (Model server → Load model) fill what the request leaves open.
    const kept = getSettings().lmstudioLoad?.[`${c.id}::${model}`] ?? undefined
    const want: LlmLoadTarget = { ...(kept ?? {}), ...Object.fromEntries(Object.entries(target).filter(([, v]) => v !== undefined)) }
    if (want.contextLength !== undefined) want.contextLength = Math.max(512, Math.min(Math.round(want.contextLength), m.max_context_length ?? Infinity))
    const instances = m.loaded_instances ?? []
    const ok = (hit.inst && fits(hit.inst, want, exact) ? hit.inst : undefined) ?? instances.find((i) => fits(i, want, exact))
    if (ok) {
      live.delete(k)
      released.delete(k)
      if (ok.config?.context_length) instanceCtx.set(`${c.id}|${ok.id}`, ok.config.context_length)
      return { state: loadedState(c, model, m, ok), id: ok.id }
    }
    const since = Date.now()
    publish({ connectorId: c.id, model, state: 'loading', target: want, since, maxContextLength: m.max_context_length, contextLength: instances[0]?.config?.context_length })
    live.set(k, { connectorId: c.id, model, state: 'loading', target: want, since, maxContextLength: m.max_context_length })
    try {
      // Replace this model's old instance(s) — they'd hold the VRAM the new one needs. Never under a reply that's
      // streaming from one: that one finishes first (it was cut off with "Model unloaded" before).
      if (instances.length && !(await whenFree({ connectorId: c.id, model: m.key }, 10 * 60_000, { streaming: true }))) {
        throw new Error(`${m.display_name ?? m.key} is still answering another request`)
      }
      for (const i of instances) {
        await post(c, key, '/api/v1/models/unload', { instance_id: i.id }, 'LM Studio unload').catch((err) => {
          if (!(err instanceof HttpError && err.status === 404)) throw err
        })
      }
      await roomFor(c, key, m)
      const body: Record<string, unknown> = { model: m.key, echo_load_config: true }
      if (want.contextLength !== undefined) body.context_length = want.contextLength
      if (want.flashAttention !== undefined) body.flash_attention = want.flashAttention
      if (want.offloadKvCache !== undefined) body.offload_kv_cache_to_gpu = want.offloadKvCache
      if (want.evalBatchSize !== undefined) body.eval_batch_size = want.evalBatchSize
      const res = (await post(c, key, '/api/v1/models/load', body, 'LM Studio load')) as { instance_id?: string; load_config?: V1Instance['config'] }
      const inst: V1Instance = { id: res.instance_id ?? m.key, config: res.load_config ?? { context_length: want.contextLength } }
      live.delete(k)
      ours.add(`${c.id}|${inst.id}`)
      released.delete(k)
      if (inst.config?.context_length) instanceCtx.set(`${c.id}|${inst.id}`, inst.config.context_length)
      return { state: publish(loadedState(c, model, m, inst)), id: inst.id }
    } catch (err) {
      const detail = (err instanceof Error ? err.message : String(err)).replace(/^LM Studio load failed \(\d+\): /, '')
      const ctx = want.contextLength ? ` with ${Math.round(want.contextLength / 1024)}k context` : ''
      const error = `LM Studio couldn't load ${m.display_name ?? m.key}${ctx}: ${detail}${want.contextLength && want.contextLength > 8192 ? ' — try a smaller context length.' : ''}`
      const s: LlmLoadState = { connectorId: c.id, model, state: 'error', error, target: want, maxContextLength: m.max_context_length }
      live.set(k, s)
      publish(s)
      throw new LoadError(error)
    }
  })
}

/** This PC's GPUs (memory), handed in at startup (`setLmStudioGpuProbe`; tests run without). */
let gpuProbe: () => Promise<{ memTotal: number; memUsed: number }[]> = async () => []
export function setLmStudioGpuProbe(fn: typeof gpuProbe): void {
  gpuProbe = fn
}

/**
 * Before a load: when the GPUs don't have room for the model, idle models Stitch loaded into LM Studio itself go first
 * (the one used longest ago first) — switching a chat to another model no longer stacks them in VRAM. The user's own
 * loads and any model answering a request are never touched.
 */
/** Another engine that fills the GPUs while idle (Strata) — asked when LM Studio's own idle models weren't enough. */
let otherRoom: ((why: string) => Promise<unknown>) | undefined
export function setLmStudioOtherRoom(fn: typeof otherRoom): void {
  otherRoom = fn
}

async function roomFor(c: LlmConnector, key: string | undefined, m: V1Model): Promise<void> {
  const size = m.size_bytes ?? 0
  if (!size) return
  const gpus = await gpuProbe().catch(() => [])
  if (!gpus.length) return
  // The weights plus a margin for the context and the runtime.
  const need = size * 1.1 + 768 * 2 ** 20
  let free = gpus.reduce((n, g) => n + Math.max(0, g.memTotal - g.memUsed), 0)
  if (free >= need) return
  const models = await v1Models(c, key).catch(() => [] as V1Model[])
  const idle = models
    .filter((x) => x.key !== m.key && !modelUses({ connectorId: c.id, model: x.key }))
    .flatMap((x) => (x.loaded_instances ?? []).filter((i) => ours.has(`${c.id}|${i.id}`)).map((i) => ({ x, i })))
    .sort((a, b) => idleFor({ connectorId: c.id, model: b.x.key }) - idleFor({ connectorId: c.id, model: a.x.key }))
  for (const { x, i } of idle) {
    if (free >= need) break
    try {
      await post(c, key, '/api/v1/models/unload', { instance_id: i.id }, 'LM Studio unload')
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) continue
    }
    ours.delete(`${c.id}|${i.id}`)
    free += x.size_bytes ?? 0
    // Its next request loads it again the way it was.
    if (i.config?.context_length) released.set(slot(c, x.key), { contextLength: i.config.context_length })
    publish({ connectorId: c.id, model: x.key, state: 'unloaded', maxContextLength: x.max_context_length })
    console.log(`[lmstudio] unloaded ${x.key} (idle, loaded by Stitch) to make room for ${m.key}`)
  }
  if (free < need && otherRoom) await otherRoom(`LM Studio loading ${m.key}`)
}

/**
 * Another engine (Stitch's llama.cpp) is about to load `needBytes` onto this PC's GPUs: when they're short, LM Studio
 * models Stitch loaded itself that have rested `minIdleMs` go, oldest used first — a chat switched from an LM Studio
 * model to a llama.cpp one doesn't leave the old one holding the VRAM. The user's own loads are never touched.
 */
export async function releaseIdleLmStudio(cs: LlmConnector[], keyOf: (id: string) => string | undefined, needBytes: number, minIdleMs = 60_000): Promise<number> {
  const gpus = await gpuProbe().catch(() => [])
  if (!gpus.length) return 0
  let free = gpus.reduce((n, g) => n + Math.max(0, g.memTotal - g.memUsed), 0)
  const need = needBytes * 1.1 + 768 * 2 ** 20
  if (free >= need) return 0
  let n = 0
  for (const c of cs) {
    const key = keyOf(c.id)
    const models = await v1Models(c, key, AbortSignal.timeout(4000)).catch(() => [] as V1Model[])
    const idle = models
      .filter((x) => !modelUses({ connectorId: c.id, model: x.key }) && idleFor({ connectorId: c.id, model: x.key }) >= minIdleMs)
      .flatMap((x) => (x.loaded_instances ?? []).filter((i) => ours.has(`${c.id}|${i.id}`)).map((i) => ({ x, i })))
      .sort((a, b) => idleFor({ connectorId: c.id, model: b.x.key }) - idleFor({ connectorId: c.id, model: a.x.key }))
    for (const { x, i } of idle) {
      if (free >= need) return n
      await exclusive(slot(c, x.key), async () => {
        await post(c, key, '/api/v1/models/unload', { instance_id: i.id }, 'LM Studio unload').catch(() => undefined)
        ours.delete(`${c.id}|${i.id}`)
        if (i.config?.context_length) released.set(slot(c, x.key), { contextLength: i.config.context_length })
        publish({ connectorId: c.id, model: x.key, state: 'unloaded', maxContextLength: x.max_context_length })
      })
      free += x.size_bytes ?? 0
      n++
      console.log(`[lmstudio] unloaded ${x.key} (idle, loaded by Stitch) to make room for llama.cpp`)
    }
  }
  return n
}

/** Explicit "apply now" from the UI: load with exactly this context/options. */
export async function lmStudioLoad(c: LlmConnector, key: string | undefined, model: string, target: LlmLoadTarget): Promise<LlmLoadState> {
  try {
    return (await ensureLoaded(c, key, model, { contextLength: target.contextLength, ...pickLoad(target) }, true)).state
  } catch (err) {
    if (err instanceof LoadError) throw err
    return lmStudioLoadState(c, key, model)
  }
}

function hasLoadOptions(o: LlmLoadOptions | undefined): boolean {
  return !!pickLoad(o)
}

/**
 * Before a chat request: load the model with the request's context length
 * (and load options) unless an instance already serves it. Returns the model
 * id to send — the matching instance. Without v1 (older LM Studio) or without
 * a context/options in the request, LM Studio's own just-in-time loading applies.
 */
export async function prepareLmStudio(c: LlmConnector, key: string | undefined, req: LlmRequest, signal: AbortSignal): Promise<string> {
  // A model a flow let go of for a render comes back the way it was loaded (its context), not LM Studio's default.
  const back = [...released].find(([k]) => k.startsWith(`${c.id}|`) && (k.endsWith(`|${req.model}`) || k === slot(c, req.model)))?.[1]
  if (!req.contextLength && !hasLoadOptions(req.load) && !back) return req.model
  const target: LlmLoadTarget = req.contextLength || hasLoadOptions(req.load) ? { contextLength: req.contextLength, ...pickLoad(req.load) } : { ...back }
  const job = ensureLoaded(c, key, req.model, target, false).then(
    (r) => r.id,
    (err) => {
      // LM Studio refused the load: say why. Anything else (no v1 API on an older
      // LM Studio, server down): let the request itself answer as before.
      if (err instanceof LoadError) throw err
      return req.model
    }
  )
  if (signal.aborted) throw new Error('Stopped')
  return new Promise<string>((resolve, reject) => {
    const stop = (): void => reject(new Error('Stopped'))
    signal.addEventListener('abort', stop, { once: true })
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/**
 * Let go of a model for a render (a flow's `text-release`): every instance unloads, and the next request for it
 * loads it again with the context and options it had.
 */
export async function releaseLmStudioModel(c: LlmConnector, key: string | undefined, model: string): Promise<number> {
  const st = await lmStudioLoadState(c, key, model).catch(() => undefined)
  const n = await lmStudioUnloadModel(c, key, model)
  const hit = find(await v1Models(c, key).catch(() => [] as V1Model[]), model)
  if (n && st?.state === 'loaded' && hit) released.set(slot(c, hit.m.key), { contextLength: st.contextLength, ...pickLoad(st.options) })
  return n
}

/** Models LM Studio holds in memory, for Free GPU memory. */
export async function lmStudioLoaded(c: LlmConnector, key: string | undefined): Promise<{ key: string; name: string; bytes?: number; instances: string[] }[]> {
  const models = await v1Models(c, key, AbortSignal.timeout(4000))
  return models
    .filter((m) => m.loaded_instances?.length)
    .map((m) => ({ key: m.key, name: m.display_name ?? m.key, bytes: m.size_bytes, instances: m.loaded_instances!.map((i) => i.id) }))
}

/** Every chat model LM Studio has, with its loaded instances (for the flow planner, services/flows). */
export async function lmStudioInventory(
  c: LlmConnector,
  key: string | undefined
): Promise<{ key: string; name: string; publisher?: string; bytes?: number; params?: string; loaded: { id: string; ctx?: number }[] }[]> {
  const models = await v1Models(c, key, AbortSignal.timeout(4000))
  return models
    .filter((m) => m.type === 'llm')
    .map((m) => ({ key: m.key, name: m.display_name ?? m.key, publisher: m.publisher, bytes: m.size_bytes, params: m.params_string ?? undefined, loaded: (m.loaded_instances ?? []).map((i) => ({ id: i.id, ctx: i.config?.context_length })) }))
}

/** Unload every instance of one model (waits for a load of it to finish). Returns how many. */
export async function lmStudioUnloadModel(c: LlmConnector, key: string | undefined, model: string): Promise<number> {
  const first = find(await v1Models(c, key), model)
  if (!first) return 0
  let n = 0
  await exclusive(slot(c, first.m.key), async () => {
    const now = find(await v1Models(c, key), model)
    for (const i of now?.m.loaded_instances ?? []) {
      await post(c, key, '/api/v1/models/unload', { instance_id: i.id }, 'LM Studio unload').catch((err) => {
        if (!(err instanceof HttpError && err.status === 404)) throw err
      })
      n++
    }
    live.delete(slot(c, first.m.key))
    publish({ connectorId: c.id, model: first.m.key, state: 'unloaded', maxContextLength: now?.m.max_context_length })
  })
  return n
}

/** Unload every instance LM Studio holds (waits for a load of the same model to finish). Returns how many. */
export async function lmStudioUnloadAll(c: LlmConnector, key: string | undefined): Promise<number> {
  let n = 0
  for (const m of await lmStudioLoaded(c, key)) {
    await exclusive(slot(c, m.key), async () => {
      const now = find(await v1Models(c, key), m.key)
      for (const i of now?.m.loaded_instances ?? []) {
        await post(c, key, '/api/v1/models/unload', { instance_id: i.id }, 'LM Studio unload').catch((err) => {
          if (!(err instanceof HttpError && err.status === 404)) throw err
        })
        n++
      }
      live.delete(slot(c, m.key))
      publish({ connectorId: c.id, model: m.key, state: 'unloaded', maxContextLength: now?.m.max_context_length })
    })
  }
  return n
}
