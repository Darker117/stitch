// What the flow planner plans against: every GPU (this PC's and linked PCs'), what holds memory on each
// (Stitch's llama.cpp engine, the voice engine, every ComfyUI with its cache and last job, LM Studio and
// Ollama models — their GPU split estimated from what's otherwise unexplained on each GPU), the text
// models there are (GGUF headers for context memory, LM Studio models matched to their files) and the
// image / video / music recipes with the files they'd load and roughly the VRAM that takes. Read-only.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { freemem, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import type { FlowRequest, LlmRef } from '@shared/flows'
import type { ComfyConnector, GenKind, LlmConnector, LocalModel } from '@shared/types'
import { getSecret, getSettings } from '../../settings'
import { db } from '../../store'
import { allInstances } from '../comfy'
import { knownModels, listJobs, listRecipes, recipeUnmet } from '../comfy/jobs'
import { RECIPES, type Models, type RecipeDef } from '../comfy/recipes'
import { listLocal, cachedLibrary } from '../models/library'
import { gpuStats } from '../../cluster/hardware'
import { LLAMA_CONNECTOR, listGguf, llamaDevices, llamaModelFiles, llamaModels, llamaState } from '../llama'
import { computeBytes, ggufMeta, kvBytes } from '../llama/gguf'
import { installedLlama } from '../llama/install'
import { baseUrl } from '../llm/common'
import { lmStudioInventory, loadedByStitch } from '../llm/lmstudio'
import { ollamaLoaded } from '../llm/ollama'
import { nodeVoiceHolders, voiceTarget, voiceWhere } from '../../cluster/voice-remote'
import { instanceModels, nodeNameOf } from '../../cluster/where'
import { engineInstalled, engineStatus, engineUrl, isLocalUrl, voiceDeviceState } from '../voice/engine'
import { needFor } from '../voice/needs'
import { strataHolding, strataStatus } from '../strata'
import { STRATA_CONNECTOR, strataArenaBytes } from '@shared/strata'
import type { FlowSnapshot, SnapComfy, SnapDevice, SnapHolder, SnapRecipe, SnapText } from './plan'

const GB = 2 ** 30
const MB = 2 ** 20
const short = (name: string): string => name.replace(/NVIDIA GeForce /i, '').replace(/NVIDIA /i, '').trim()
const base = (n: string): string => n.split(/[\\/]/).pop()!.toLowerCase()

function isLocalBase(c: LlmConnector): boolean {
  try {
    return /^(127\.\d+\.\d+\.\d+|localhost|\[::1\]|::1)$/i.test(new URL(baseUrl(c)).hostname)
  } catch {
    return false
  }
}

/** "27B" → 27, "26B-A4B" → 4 (active parameters decide speed). */
function paramsOf(label: string | undefined): number | undefined {
  if (!label) return undefined
  const active = /A(\d+(?:\.\d+)?)B/i.exec(label)
  if (active) return Number(active[1])
  const moe = /(\d+)x(\d+(?:\.\d+)?)B/i.exec(label)
  if (moe) return Number(moe[2]) * 2
  const m = /(\d+(?:\.\d+)?)\s*B\b/i.exec(label)
  return m ? Number(m[1]) : undefined
}

/** The vision projector llama.cpp loads next to a model (F16/BF16 first), if any. */
function projectorBytes(model: string): number {
  try {
    const names = readdirSync(dirname(model)).filter((n) => /mmproj.*\.gguf$/i.test(n))
    const pick = names.sort((a, b) => Number(!/f16/i.test(a)) - Number(!/f16/i.test(b)))[0]
    return pick ? statSync(join(dirname(model), pick)).size : 0
  } catch {
    return 0
  }
}

/** Context memory per token, compute buffer and size class from a GGUF header. */
function ggufFacts(path: string): Pick<SnapText, 'kvPerToken' | 'compute' | 'params'> {
  const meta = existsSync(path) ? ggufMeta(path) : null
  if (!meta) return {}
  const ctx = 16384
  return { kvPerToken: kvBytes(meta, ctx) / ctx, compute: computeBytes(meta, true), params: paramsOf(meta.sizeLabel) }
}

// ─── Devices ─────────────────────────────────────────────────────────────────

async function devices(): Promise<SnapDevice[]> {
  const list = await llamaDevices()
  return list.map((d) => ({ key: d.key, label: d.label, pc: d.pc, node: d.node, index: d.index ?? 0, total: d.memTotal, free: d.memFree, online: d.online }))
}

/** Which GPU a ComfyUI runs on: managed ones say so; one the user runs is matched by its GPU's name. */
function comfyDevice(c: ComfyConnector, gpu: string | undefined, vramTotal: number | undefined, devs: SnapDevice[]): string | undefined {
  if (c.node) return `${c.node.node}:${c.node.gpu}`
  if (c.managed?.cudaDevice !== undefined) return `local:${c.managed.cudaDevice}`
  const local = devs.filter((d) => !d.node)
  if (local.length === 1) return local[0].key
  if (!gpu) return undefined
  const named = local.filter((d) => d.label.toLowerCase() === short(gpu).toLowerCase())
  if (named.length === 1) return named[0].key
  if (named.length > 1 && vramTotal) return [...named].sort((a, b) => Math.abs(a.total - vramTotal) - Math.abs(b.total - vramTotal))[0].key
  return undefined
}

async function torchReserved(url: string): Promise<number> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/system_stats`, { signal: AbortSignal.timeout(2500) })
    const j = (await res.json()) as { devices?: { torch_vram_total?: number }[] }
    return j.devices?.[0]?.torch_vram_total ?? 0
  } catch {
    return 0
  }
}

// ─── Recipes ─────────────────────────────────────────────────────────────────

const FOLDER_OF: Record<string, string> = { unet_name: 'diffusion_models', ckpt_name: 'checkpoints', clip_name: 'text_encoders', clip_name1: 'text_encoders', clip_name2: 'text_encoders', clip_name3: 'text_encoders', vae_name: 'vae', lora_name: 'loras', audio_encoder_name: 'audio_encoders' }
/** Typical VRAM per family when the files' sizes aren't known. */
const TYPICAL: Record<string, number> = { 'krea2-t2i': 12, 'qwen21-t2i': 20, 'qwen21-edit': 20, 'flux2-klein': 9, 'flux-kontext': 14, 'anima-t2i': 6, 'sdxl-checkpoint': 8.5, 'h3-fast': 24, 'h3-reference': 28, 'ace-step-music': 9, 'yue2-music': 7, 'minimax-music3': 10, 'stable-audio-sfx': 5 }

/** The files a recipe's graph loads with these params and models. */
function filesOf(r: RecipeDef, models: Models, extra: Record<string, unknown> = {}): { folder: string; name: string }[] {
  const params: Record<string, unknown> = Object.fromEntries(r.params.filter((p) => p.default !== undefined).map((p) => [p.key, p.default]))
  for (const p of r.params) {
    // Music recipes: plain text to music (a source or reference picks another path, not other files).
    if (r.kind === 'audio' && p.type === 'audio') continue
    if (p.type === 'image' || p.type === 'video' || p.type === 'audio') params[p.key] = 'stitch-plan.png'
    if (p.type === 'images' || p.type === 'audios') params[p.key] = ['stitch-plan.png']
  }
  try {
    const g = r.build({ ...params, prompt: 'plan', ...extra }, models)
    const out: { folder: string; name: string }[] = []
    for (const n of Object.values(g.nodes)) {
      for (const [k, folder] of Object.entries(FOLDER_OF)) {
        const v = n.inputs[k]
        if (typeof v === 'string' && v && !out.some((f) => f.folder === folder && f.name === v)) out.push({ folder, name: v })
      }
    }
    return out
  } catch {
    return []
  }
}

function needOf(r: RecipeDef, files: { folder: string; name: string }[], size: (folder: string, name: string) => number | undefined): number {
  let weights = 0
  let enc = 0
  let known = 0
  for (const f of files) {
    const s = size(f.folder, f.name)
    if (!s) continue
    known++
    if (f.folder === 'text_encoders') enc += s
    else if (f.folder !== 'loras') weights += s
    else weights += s * 0.5
  }
  if (!known || weights < 0.5 * GB) return (TYPICAL[r.id] ?? (r.kind === 'video' ? 24 : 10)) * GB
  // ComfyUI can move the text encoder out once the prompt is encoded; activations need room too.
  return weights + enc * 0.5 + (r.kind === 'video' ? 4 : 1.5) * GB
}

async function recipes(kinds: GenKind[]): Promise<SnapRecipe[]> {
  const infos = listRecipes()
  const models = knownModels()
  let lib: LocalModel[] = cachedLibrary() ?? []
  if (!lib.length) lib = await listLocal().catch(() => [] as LocalModel[])
  const size = (folder: string, name: string): number | undefined => lib.find((m) => m.folder === folder && (m.name === name || base(m.name) === base(name)))?.size
  const out: SnapRecipe[] = []
  for (const r of RECIPES) {
    if (!kinds.includes(r.kind)) continue
    const info = infos.find((i) => i.id === r.id)
    const files = filesOf(r, models)
    const main = files.find((f) => f.folder === 'diffusion_models' || f.folder === 'checkpoints')
    const snap: SnapRecipe = {
      id: r.id,
      name: r.name,
      kind: r.kind,
      mode: r.mode,
      family: r.family,
      available: !!info?.available,
      autoNsfw: info?.autoNsfw,
      baseModelMatch: r.baseModelMatch,
      need: needOf(r, files, size),
      autoModel: main?.name,
      estSeconds: r.estSeconds,
      refs: r.params.some((p) => p.key === 'images')
    }
    // SDXL loads any checkpoint: the intent picks one (Illustrious / Pony / photoreal).
    if (r.id === 'sdxl-checkpoint') {
      snap.choices = lib
        .filter((m) => m.folder === 'checkpoints' && !/stable_audio|yue|ace_?step|audio|refiner/i.test(m.name) && (!m.meta?.baseModel || /sdxl|pony|illustrious|noob/i.test(m.meta.baseModel)))
        .map((m) => ({ name: m.name, bytes: m.size, base: m.meta?.baseModel, nsfw: m.meta?.nsfw, need: needOf(r, filesOf(r, models, { model: m.name }), size) }))
    }
    out.push(snap)
  }
  return out
}

// ─── Text models ─────────────────────────────────────────────────────────────

function llmConnectors(): LlmConnector[] {
  return db('connectors')
    .list()
    .filter((c): c is LlmConnector => c.category === 'llm' && c.enabled && c.kind !== 'device')
}

/** The default text model, like the renderer's `defaultLlm()`: Settings → General, else the first local one with models. */
function defaultLlm(conns: LlmConnector[]): LlmRef | undefined {
  const d = getSettings().defaultLlm
  if (d && conns.some((c) => c.id === d.connectorId)) return d
  const local = (k: LlmConnector['kind']): boolean => k === 'ollama' || k === 'lmstudio' || k === 'openai-compatible' || k === 'llamacpp' || k === 'strata'
  const c = [...conns].filter((x) => x.models?.length).sort((a, b) => Number(local(b.kind)) - Number(local(a.kind)))[0]
  return c ? { connectorId: c.id, model: c.models![0].id } : undefined
}

/** An LM Studio model's GGUF file: same publisher folder, and its size (with the projector) or its name. */
function lmStudioFile(m: { key: string; publisher?: string; bytes?: number }, files: { path: string; size: number }[]): string | undefined {
  const pub = m.publisher?.toLowerCase()
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase()
  const cands = files.filter((f) => !pub || norm(f.path).includes(`/${pub}/`))
  if (m.bytes) {
    const hit = cands.find((f) => Math.abs(f.size - m.bytes!) < 4 * MB || Math.abs(f.size + projectorBytes(f.path) - m.bytes!) < 4 * MB)
    if (hit) return hit.path
  }
  const words = m.key.toLowerCase().split(/[^a-z0-9.]+/).filter((w) => w.length > 1)
  const scored = cands.map((f) => ({ f, n: words.filter((w) => norm(f.path).includes(w)).length })).sort((a, b) => b.n - a.n)
  return scored[0] && scored[0].n >= Math.max(2, Math.ceil(words.length * 0.7)) ? scored[0].f.path : undefined
}

interface TextScan {
  texts: SnapText[]
  holders: SnapHolder[]
}

async function textModels(refs: (LlmRef | undefined)[]): Promise<TextScan> {
  const conns = llmConnectors()
  const texts: SnapText[] = []
  const holders: SnapHolder[] = []
  const llama = llamaState()
  const llamaLoaded = (llama.state === 'running' || llama.state === 'starting') && llama.model ? llama.model : undefined
  const samePath = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
  const lmsFiles = listGguf().filter((f) => f.where === 'LM Studio')
  await Promise.all(
    conns.map(async (c) => {
      if (c.kind === 'llamacpp') {
        for (const f of llamaModelFiles()) {
          texts.push({ connectorId: c.id, connectorName: c.name, kind: c.kind, model: f.id, name: f.name, local: true, path: f.path, bytes: f.size + projectorBytes(f.path), ...ggufFacts(f.path), loaded: samePath(llamaLoaded, f.path) ? { holderId: 'llama' } : undefined })
        }
        return
      }
      // Strata (Stitch-run): its installed models; loaded, it holds most of each of its GPUs.
      if (c.kind === 'strata' && c.id === STRATA_CONNECTOR) {
        const held = await strataHolding().catch(() => null)
        const st = strataStatus()
        for (const m of c.models ?? []) {
          const sm = st.models.find((x) => x.name === m.id)
          const keys = (sm?.gpus ?? []).map((i) => `local:${i}`)
          // ~30 B parameters' worth of time per token (it writes 30–60 tokens/s on 12–16 GB cards).
          texts.push({ connectorId: c.id, connectorName: c.name, kind: 'strata', model: m.id, name: m.name ?? m.id, local: true, params: 30, bytes: strataArenaBytes(sm?.id), ...(keys.length ? { devices: keys } : {}), loaded: held && st.modelName === m.id ? { holderId: 'strata' } : undefined })
        }
        if (held) holders.push({ id: 'strata', kind: 'strata', label: 'Strata', on: Object.fromEntries(held.gpus.map((g) => [`local:${g.index}`, g.bytes])), busy: held.busy, model: held.model, connectorId: c.id, user: held.user })
        return
      }
      if (c.kind === 'lmstudio' && isLocalBase(c)) {
        const inv = await lmStudioInventory(c, getSecret(c.id)).catch(() => null)
        if (inv) {
          for (const m of inv) {
            const path = lmStudioFile(m, lmsFiles)
            const facts = path ? ggufFacts(path) : {}
            const holderId = `lmstudio:${c.id}|${m.key}`
            texts.push({ connectorId: c.id, connectorName: c.name, kind: c.kind, model: m.key, name: m.name, local: true, path, bytes: m.bytes, ...facts, params: paramsOf(m.params) ?? facts.params, loaded: m.loaded.length ? { holderId } : undefined })
            if (m.loaded.length) {
              const ctx = Math.max(...m.loaded.map((i) => i.ctx ?? 4096))
              const bytes = ((m.bytes ?? 4 * GB) + (facts.kvPerToken ?? 128 * 1024) * ctx) * m.loaded.length
              // Loaded by the user in LM Studio (theirs to unload), or by Stitch for a story with its context (Stitch loads it again).
              const user = !m.loaded.every((i) => loadedByStitch(c.id, i.id))
              holders.push({ id: holderId, kind: 'lmstudio', label: m.name, on: { '*': bytes }, busy: false, model: m.key, connectorId: c.id, user })
            }
          }
          return
        }
        // LM Studio without the v1 API: its cached list, nothing known about what's loaded.
      }
      if (c.kind === 'ollama' && isLocalBase(c)) {
        const loaded = await ollamaLoaded(c).catch(() => [] as { name: string; vram: number }[])
        for (const m of c.models ?? []) {
          const hit = loaded.find((l) => l.name === m.id)
          const holderId = `ollama:${c.id}|${m.id}`
          texts.push({ connectorId: c.id, connectorName: c.name, kind: c.kind, model: m.id, name: m.name ?? m.id, local: true, bytes: m.sizeBytes, params: paramsOf(m.paramsString), loaded: hit ? { holderId } : undefined })
          if (hit && hit.vram > 0) holders.push({ id: holderId, kind: 'ollama', label: m.name ?? m.id, on: { '*': hit.vram }, busy: false, model: m.id, connectorId: c.id, user: true })
        }
        return
      }
      // Cloud and other servers: only the models the flow may use (their memory isn't ours to plan).
      const local = c.kind === 'lmstudio' || c.kind === 'ollama' ? false : undefined
      for (const r of refs) {
        if (!r || r.connectorId !== c.id || texts.some((t) => t.connectorId === c.id && t.model === r.model)) continue
        const info = c.models?.find((m) => m.id === r.model)
        texts.push({ connectorId: c.id, connectorName: c.name, kind: local === false ? 'openai-compatible' : c.kind, model: r.model, name: info?.name ?? r.model.replace(/^[^/]+\//, ''), local: false })
      }
    })
  )
  return { texts, holders }
}

// ─── Snapshot ────────────────────────────────────────────────────────────────

export async function takeSnapshot(req: FlowRequest): Promise<FlowSnapshot> {
  const needs = req.needs
  const s = getSettings()
  // Just installed: the llama.cpp connector (every local GGUF as a model) may not exist yet — requests need it.
  const installed = !!installedLlama()
  if (installed && !db('connectors').get(LLAMA_CONNECTOR)) llamaModels()
  const devs = await devices()
  const gpus = await gpuStats()
  const kinds: GenKind[] = [...(needs.image || needs.edit ? (['image'] as GenKind[]) : []), ...(needs.video ? (['video'] as GenKind[]) : []), ...(needs.audio ? (['audio'] as GenKind[]) : [])]
  const refs = [needs.text?.llm, needs.text?.prefer, defaultLlm(llmConnectors())]
  const [text, recipeList, comfy, voiceDev] = await Promise.all([
    textModels(refs),
    kinds.length ? recipes(kinds) : Promise.resolve([] as SnapRecipe[]),
    Promise.all(
      allInstances()
        .filter((i) => i.connector.enabled)
        .map(async (i) => ({ i, reserved: i.online ? await torchReserved(i.connector.url) : 0 }))
    ),
    voiceDeviceState().catch(() => undefined)
  ])
  const holders: SnapHolder[] = [...text.holders]

  // Stitch's llama.cpp engine: its plan says what each device holds.
  const ls = llamaState()
  if ((ls.state === 'running' || ls.state === 'starting') && ls.model) {
    const on = Object.fromEntries((ls.plan?.devices ?? []).filter((d) => d.bytes > 32 * MB).map((d) => [d.key, d.bytes]))
    holders.push({ id: 'llama', kind: 'llama', label: 'llama.cpp text engine', on, busy: ls.state === 'starting' || !!ls.pending, model: ls.model, connectorId: LLAMA_CONNECTOR, user: false })
  }

  // ComfyUI instances: cache size, what ran last, busy, which recipes they can run.
  const jobs = listJobs()
  const snapComfy: SnapComfy[] = comfy.map(({ i, reserved }) => {
    const device = comfyDevice(i.connector, i.gpu, i.vramTotal, devs)
    const last = jobs.find((j) => j.connectorId === i.connector.id && (j.status === 'done' || j.status === 'running'))
    const busy = jobs.filter((j) => j.connectorId === i.connector.id && (j.status === 'running' || (j.status === 'queued' && j.promptId))).length
    const known = Object.keys(i.models).length > 0
    const lastName = last ? (RECIPES.find((r) => r.id === last.recipeId)?.name ?? last.recipeId) : undefined
    if (i.online && reserved > 256 * MB) holders.push({ id: `comfy:${i.connector.id}`, kind: 'comfy', label: i.connector.name, on: device ? { [device]: reserved } : {}, busy: busy > 0 || i.queueRemaining > 0, model: lastName, connectorId: i.connector.id, user: false })
    return {
      connectorId: i.connector.id,
      name: i.connector.name,
      device,
      online: i.online,
      roles: i.connector.roles,
      busy: Math.max(busy, i.queueRemaining),
      reserved,
      last: last ? { recipeId: last.recipeId, model: typeof last.params.model === 'string' && last.params.model ? last.params.model : undefined } : undefined,
      // What it can load: its ComfyUI's list, else its PC's folders (a linked PC's even while its ComfyUI is stopped).
      capable: (() => {
        const m = known ? i.models : instanceModels(i)
        return m ? RECIPES.filter((r) => recipeUnmet(r, m).length === 0).map((r) => r.id) : undefined
      })(),
      node: i.connector.node?.node,
      ...(i.connector.node ? { nodeName: nodeNameOf(i.connector.node.node) } : {})
    }
  })

  // The voice engine: this PC's, or a linked PC's when Settings → GPUs pins voice to a GPU there.
  const url = engineUrl()
  const onNode = voiceTarget()
  const voiceLocal = isLocalUrl(url) && !onNode
  for (const h of nodeVoiceHolders()) {
    const bytes = h.bytes ?? h.loaded.reduce((n, m) => n + needFor(m), 0)
    if (bytes > 0) holders.push({ id: `voice:${h.nodeId}`, kind: 'voice', label: `Stitch Voice on ${h.nodeName}`, on: { [`${h.nodeId}:${h.gpu}`]: bytes }, busy: h.busy, user: false })
  }
  if (voiceLocal && voiceDev?.running && voiceDev.gpu !== undefined) {
    let loaded: string[] = []
    try {
      const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2500) })
      loaded = ((await res.json()) as { loaded?: string[] }).loaded ?? []
    } catch {
      /* unknown */
    }
    const bytes = loaded.reduce((n, m) => n + (/0\.6b/i.test(m) ? 2.2 : /1\.7b/i.test(m) ? 4.6 : /kokoro/i.test(m) ? 0.5 : /pocket/i.test(m) ? 0 : 3) * GB, 0)
    if (bytes > 0) holders.push({ id: 'voice', kind: 'voice', label: 'Stitch Voice', on: { [`local:${voiceDev.gpu}`]: bytes }, busy: voiceDev.busy || engineStatus().busy === 'generating', user: false })
  }

  // LM Studio / Ollama don't say which GPU: spread them over what nothing else explains on each GPU.
  const explained: Record<string, number> = {}
  for (const h of holders) for (const [k, n] of Object.entries(h.on)) if (k !== '*') explained[k] = (explained[k] ?? 0) + n
  const local = devs.filter((d) => !d.node)
  const pool: Record<string, number> = {}
  for (const d of local) {
    const used = (gpus.find((g) => `local:${g.index}` === d.key)?.memUsed ?? d.total - d.free) - (explained[d.key] ?? 0)
    pool[d.key] = Math.max(0, used - 0.6 * GB)
  }
  for (const h of holders) {
    const total = h.on['*']
    if (total === undefined) continue
    delete h.on['*']
    const room = Object.values(pool).reduce((a, b) => a + b, 0)
    if (!local.length) continue
    if (room < total * 0.25) for (const d of local) h.on[d.key] = total / local.length
    else
      for (const d of local) {
        const take = Math.min(pool[d.key], (total * pool[d.key]) / room)
        if (take > 0) h.on[d.key] = take
        pool[d.key] -= take
      }
  }

  const llamaConn = db('connectors').get(LLAMA_CONNECTOR)
  return {
    devices: devs,
    holders,
    texts: text.texts,
    defaultLlm: refs[2],
    comfy: snapComfy,
    recipes: recipeList,
    llama: { available: installed && llamaConn?.category === 'llm' && llamaConn.enabled, autoLoad: s.llama.autoLoad !== false, ctx: s.llama.ctx, off: s.llama.off ?? [] },
    voice: {
      installed: voiceLocal ? engineInstalled('qwen3') || engineInstalled('kokoro') : true,
      local: voiceLocal,
      where: onNode ? voiceWhere() : undefined,
      running: !!voiceDev?.running,
      gpu: voiceDev?.gpu,
      cpu: voiceDev?.cpu,
      busy: !!voiceDev?.busy,
      auto: voiceDev?.planned,
      need: needs.voice?.design === false ? 2.5 * GB : 4.6 * GB
    },
    ram: { total: totalmem(), free: freemem() }
  }
}

