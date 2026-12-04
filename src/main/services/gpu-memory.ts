// Free GPU memory: finds everything that holds models on the GPUs — Stitch's llama.cpp engine, its
// voice engine, every ComfyUI (this PC's and linked PCs'), LM Studio and Ollama — and asks each to
// let go. Nothing is killed: ComfyUI gets POST /free (it unloads after the job it's running), LM
// Studio and Ollama unload through their APIs, the voice server through /unload, and the llama.cpp
// engine stops (it loads again on the next chat). Other programs using the GPU are only listed.
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { GpuFreeResult, GpuHolder, GpuMemory } from '@shared/ipc'
import type { LlmConnector } from '@shared/types'
import { handle } from '../ipc'
import { getSecret } from '../settings'
import { db } from '../store'
import { linkedNodes } from '../cluster'
import { gpuStats } from '../cluster/hardware'
import { allInstances } from './comfy'
import { releaseCard } from './comfy/card'
import { llamaState, stopLlama } from './llama'
import { lmStudioLoaded, lmStudioUnloadAll } from './llm/lmstudio'
import { ollamaLoaded, ollamaUnloadAll } from './llm/ollama'
import { nodeVoiceHolders, unloadNodeVoice } from '../cluster/voice-remote'
import { engineStatus, engineUrl, isLocalUrl, localEngineRunning } from './voice/engine'
import { modelUses } from './llm/inuse'
import { lmStudioUnloadModel } from './llm/lmstudio'
import { ollamaUnloadModel } from './llm/ollama'
import { strataHolding, strataStatus, unloadStrataNow } from './strata'
import { STRATA_CONNECTOR } from '@shared/strata'
import { haruHolding, stopHaru } from './voice/haru'

const run = promisify(execFile)
const short = (name: string): string => name.replace(/NVIDIA GeForce /i, '').replace(/NVIDIA /i, '')
const host = (url: string): string => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function llmConnectors(kind: 'lmstudio' | 'ollama'): LlmConnector[] {
  return db('connectors')
    .list()
    .filter((c): c is LlmConnector => c.category === 'llm' && c.kind === kind && c.enabled)
}

// ─── What holds memory ───────────────────────────────────────────────────────

async function comfyHolders(): Promise<GpuHolder[]> {
  const out = await Promise.all(
    allInstances()
      .filter((i) => i.online && i.connector.enabled)
      .map(async (i): Promise<GpuHolder> => {
        // torch_vram_total = what this ComfyUI's PyTorch has reserved (vram_total - vram_free is the whole GPU).
        let bytes: number | undefined
        try {
          const res = await fetch(`${i.connector.url.replace(/\/+$/, '')}/system_stats`, { signal: AbortSignal.timeout(3000) })
          const j = (await res.json()) as { devices?: { torch_vram_total?: number }[] }
          bytes = j.devices?.[0]?.torch_vram_total
        } catch {
          /* just unknown */
        }
        const node = i.connector.node ? linkedNodes().find((l) => l.id === i.connector.node!.node) : undefined
        return {
          id: `comfy:${i.connector.id}`,
          kind: 'comfy',
          label: i.connector.name,
          detail: i.gpu ? short(i.gpu) : host(i.connector.url),
          pc: node ? node.rec.name : undefined,
          bytes,
          busy: i.queueRemaining > 0
        }
      })
  )
  return out
}

async function lmStudioHolders(): Promise<GpuHolder[]> {
  const out: GpuHolder[] = []
  for (const c of llmConnectors('lmstudio')) {
    const loaded = await lmStudioLoaded(c, getSecret(c.id)).catch(() => [])
    if (!loaded.length) continue
    out.push({
      id: `lmstudio:${c.id}`,
      kind: 'lmstudio',
      label: c.name,
      detail: loaded.map((m) => m.name).join(', '),
      bytes: loaded.reduce((n, m) => n + (m.bytes ?? 0) * m.instances.length, 0) || undefined
    })
  }
  return out
}

async function ollamaHolders(): Promise<GpuHolder[]> {
  const out: GpuHolder[] = []
  for (const c of llmConnectors('ollama')) {
    const loaded = await ollamaLoaded(c).catch(() => [])
    if (!loaded.length) continue
    out.push({ id: `ollama:${c.id}`, kind: 'ollama', label: c.name, detail: loaded.map((m) => m.name).join(', '), bytes: loaded.reduce((n, m) => n + m.vram, 0) || undefined })
  }
  return out
}

/** Voice servers linked PCs run for this PC (voice pinned to a node's GPU). */
function nodeVoice(): GpuHolder[] {
  return nodeVoiceHolders().map((h) => ({ id: `voice:${h.nodeId}`, kind: 'voice', label: 'Stitch Voice', detail: `${h.loaded.join(', ')} · GPU ${h.gpu}`, pc: h.nodeName, bytes: h.bytes, busy: h.busy }))
}

async function voiceHolder(): Promise<GpuHolder | null> {
  if (!localEngineRunning()) return null
  const url = engineUrl()
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) })
    const h = (await res.json()) as { loaded?: string[] }
    if (!h.loaded?.length) return null
    return { id: 'voice', kind: 'voice', label: 'Stitch Voice', detail: h.loaded.join(', '), pc: isLocalUrl(url) ? undefined : host(url), busy: engineStatus().busy === 'generating' }
  } catch {
    return null
  }
}

function llamaHolder(): GpuHolder | null {
  const s = llamaState()
  if (s.state !== 'running' && s.state !== 'starting') return null
  const onGpu = s.placement?.devices.filter((d) => !/^cpu/i.test(d.name)).reduce((n, d) => n + d.model + d.context + d.compute, 0)
  const nodes = s.devices?.filter((d) => !d.key.startsWith('local:')).length
  return {
    id: 'llama',
    kind: 'llama',
    label: 'llama.cpp text engine',
    detail: [s.modelId, nodes ? `also on ${nodes} GPU${nodes > 1 ? 's' : ''} of linked PCs` : ''].filter(Boolean).join(' · ') || undefined,
    bytes: onGpu || undefined,
    busy: s.state === 'starting' || modelUses({ kind: 'llamacpp' }, true) > 0
  }
}

/** Strata with its model in: most of each of its cards (its expert cache takes what's free when it loads). */
async function strataHolder(): Promise<GpuHolder | null> {
  const h = await strataHolding().catch(() => null)
  if (!h) return null
  const st = strataStatus()
  const bytes = h.gpus.reduce((n, g) => n + g.bytes, 0)
  return {
    id: 'strata',
    kind: 'strata',
    label: 'Strata',
    detail: [h.model, h.gpus.length > 1 ? `GPUs ${h.gpus.map((g) => g.index).join(' + ')}` : h.gpus.length ? `GPU ${h.gpus[0].index}` : '', st.external ? 'started outside Stitch' : ''].filter(Boolean).join(' · ') || undefined,
    bytes: bytes || undefined,
    busy: h.busy
  }
}

/** Haru (voice chat's speech-to-speech model) while its worker holds the model: ~11 GB on one card. */
function haruHolder(): GpuHolder | null {
  const h = haruHolding()
  if (!h) return null
  return { id: 'haru', kind: 'haru', label: 'Haru (voice chat)', detail: [h.busy ? 'in a call' : 'ready for a call', h.gpu !== undefined ? `GPU ${h.gpu}` : ''].filter(Boolean).join(' · '), bytes: 11 * 1024 ** 3, busy: h.busy }
}

/** Dedicated GPU memory per process, from Windows' GPU counters (WMI class names aren't localized). */
// Other programs' VRAM comes from a PowerShell WMI query (slow, a process each time): shared by callers at once and
// reused for 20 s, so a panel left open, app_state and the subagent planner don't each start one.
let othersCache: { at: number; list: GpuMemory['others'] } | null = null
let othersRun: Promise<GpuMemory['others']> | null = null
function otherPrograms(): Promise<GpuMemory['others']> {
  if (othersCache && Date.now() - othersCache.at < 20_000) return Promise.resolve(othersCache.list)
  othersRun ??= queryOtherPrograms()
    .then((list) => {
      othersCache = { at: Date.now(), list }
      return list
    })
    .finally(() => {
      othersRun = null
    })
  return othersRun
}

async function queryOtherPrograms(): Promise<GpuMemory['others']> {
  if (process.platform !== 'win32') return []
  const script = [
    "$r = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction Stop",
    '$by = @{}',
    "foreach ($x in $r) { if ($x.Name -match '^pid_(\\d+)_') { $p = [int]$Matches[1]; $by[$p] = [int64]$by[$p] + [int64]$x.DedicatedUsage } }",
    '$out = foreach ($k in $by.Keys) { if ($by[$k] -ge 64MB) { $pr = Get-Process -Id $k -ErrorAction SilentlyContinue; [pscustomobject]@{ pid = $k; name = if ($pr.Description) { $pr.Description } else { $pr.ProcessName }; exe = $pr.ProcessName; bytes = $by[$k] } } }',
    '@($out) | ConvertTo-Json -Compress'
  ].join('\n')
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15_000 })
    const raw = JSON.parse(stdout.trim() || '[]') as { pid: number; name?: string; exe?: string; bytes: number }[] | { pid: number; name?: string; exe?: string; bytes: number }
    const list = Array.isArray(raw) ? raw : [raw]
    const self = new Set([process.pid, ...app.getAppMetrics().map((m) => m.pid)])
    return list
      // Model servers (Stitch's and LM Studio's llama-server, Ollama's runners, Strata's engine) are the holders above.
      .filter((p) => p && p.pid && !/^(llama-server|ollama|ollama_llama_server|ollama app|strata|strata-vision)$/i.test(p.exe ?? ''))
      .map((p) => ({ pid: p.pid, name: p.name || p.exe || `Process ${p.pid}`, bytes: Number(p.bytes) || 0, ...(self.has(p.pid) ? { self: true } : {}) }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 12)
  } catch {
    return []
  }
}

export async function gpuMemory(): Promise<GpuMemory> {
  const [local, comfy, lms, oll, voice, others, strata] = await Promise.all([gpuStats(), comfyHolders(), lmStudioHolders(), ollamaHolders(), voiceHolder(), otherPrograms(), strataHolder()])
  const gpus: GpuMemory['gpus'] = local.map((g) => ({ key: `local:${g.index}`, label: short(g.name), pc: 'This PC', used: g.memUsed, total: g.memTotal }))
  for (const l of linkedNodes()) {
    if (!l.online) continue
    for (const g of l.hw?.gpus ?? []) gpus.push({ key: `${l.id}:${g.index}`, label: short(g.name), pc: l.rec.name, used: g.memUsed, total: g.memTotal })
  }
  const holders = [strata, llamaHolder(), voice, haruHolder(), ...nodeVoice(), ...comfy, ...lms, ...oll].filter((h): h is GpuHolder => !!h)
  return { gpus, holders, others }
}

/**
 * Before a text model loads: when no GPU it may use has room for `need` bytes, idle picture caches and the idle voice
 * engine on this PC let go (they load again when they're next used). Nothing that's working is touched, nor LM Studio's
 * or Ollama's models. A load used to fail with "Not enough memory" with a ComfyUI cache sitting on the free GPU.
 */
export async function makeRoomForText(need: number, usable: (key: string) => boolean): Promise<string[]> {
  const gpus = (await gpuStats()).filter((g) => usable(`local:${g.index}`))
  if (!gpus.length) return []
  const best = Math.max(...gpus.map((g) => Math.max(0, g.memTotal - g.memUsed)))
  if (best >= need * 1.05 + 2 ** 30) return []
  const [voice, comfy] = await Promise.all([voiceHolder(), comfyHolders()])
  const idle = [voice, ...comfy].filter((h): h is GpuHolder => !!h && !h.pc && !h.busy && (h.bytes ?? 1) > 0)
  const freed: string[] = []
  for (const h of idle) {
    const r = await freeOne(h).catch((err: Error) => ({ ok: false, error: err.message }))
    if (r.ok) freed.push(h.label)
  }
  // The driver hands the memory back a moment later.
  if (freed.length) await new Promise((r) => setTimeout(r, 1000))
  return freed
}

/** The GPU indexes a device string names: "cuda:1", "GPU 0", "local:1", or a card's name. */
function namesGpu(text: string | undefined, gpus: { index: number; name: string }[]): number[] {
  if (!text) return []
  const out = new Set<number>()
  for (const m of text.matchAll(/(?:cuda:|gpu\s*|local:)(\d+)/gi)) out.add(Number(m[1]))
  for (const g of gpus) if (g.name && text.toLowerCase().includes(short(g.name).toLowerCase())) out.add(g.index)
  return [...out]
}

/**
 * Before a clip renders on this PC's GPU(s) `gpus` (nvidia-smi indexes): Stitch's own models there that aren't working
 * let go — the llama.cpp text engine (it loads again on the next chat), the voice engine, and other ComfyUIs' caches. Clip
 * models want the whole card: a Ditto edit ran with Gemma 4 26B sitting on the 4080 and got half of it. LM Studio's and
 * Ollama's models are the user's and stay; Strata gives way on its own (`strataGiveWay`). Returns what let go.
 */
export async function makeRoomForRender(gpus: number[], own: string, note?: (text: string | undefined) => void): Promise<string[]> {
  if (!gpus.length) return []
  const stats = await gpuStats().catch(() => [])
  const here = (list: number[]): boolean => list.some((i) => gpus.includes(i))
  const todo: GpuHolder[] = []
  const llama = llamaHolder()
  if (llama && !llama.busy) {
    const s = llamaState()
    const keys = (s.devices ?? []).filter((d) => d.key.startsWith('local:')).map((d) => Number(d.key.slice(6)))
    const names = (s.placement?.devices ?? []).filter((d) => !/^cpu/i.test(d.name)).flatMap((d) => namesGpu(d.name, stats))
    // where it is unknown it counts as here: it may sit on any of this PC's GPUs
    if (!keys.length && !names.length ? true : here([...keys, ...names])) todo.push(llama)
  }
  const voice = await voiceHolder()
  if (voice && !voice.pc && !voice.busy) {
    const on = namesGpu(engineStatus().device, stats)
    if (!on.length || here(on)) todo.push(voice)
  }
  for (const h of await comfyHolders()) {
    if (h.pc || h.busy || h.id === `comfy:${own}` || !(h.bytes ?? 0)) continue
    const inst = allInstances().find((i) => `comfy:${i.connector.id}` === h.id)
    const dev = inst?.connector.managed?.cudaDevice
    if (dev !== undefined && gpus.includes(dev)) todo.push(h)
  }
  if (!todo.length) return []
  note?.(`Freeing the GPU for the clip: ${todo.map((h) => h.label).join(', ')}…`)
  const freed: string[] = []
  for (const h of todo) {
    const r = await freeOne(h).catch((err: Error) => ({ ok: false, error: err.message }))
    if (r.ok) freed.push(h.label)
  }
  // the driver hands the memory back a moment later
  if (freed.length) await new Promise((r) => setTimeout(r, 1000))
  note?.(undefined)
  return freed
}

// ─── Letting go ──────────────────────────────────────────────────────────────

/** Let go of one holder (also used by automated flows, services/flows, to make room). */
export async function freeOne(h: GpuHolder): Promise<{ ok: boolean; error?: string; note?: string }> {
  const [, id] = h.id.split(/:(.*)/s)
  switch (h.kind) {
    case 'strata': {
      // Unloaded, not ended: the server stays and loads the model again on the next request.
      if (modelUses({ connectorId: STRATA_CONNECTOR }, true)) return { ok: false, error: 'it’s answering right now — free it when the reply is done' }
      await unloadStrataNow()
      return { ok: true, note: 'It loads again on its next request (that takes a minute or so).' }
    }
    case 'haru':
      if (h.busy) return { ok: false, error: 'it’s in a call — end the call first' }
      stopHaru()
      return { ok: true, note: 'It loads again for the next Haru call.' }
    case 'llama':
      // Never under a reply: it would be cut off mid-sentence.
      if (modelUses({ kind: 'llamacpp' })) return { ok: false, error: 'it’s answering right now — free it when the reply is done' }
      stopLlama()
      return { ok: true, note: 'It loads again on your next chat.' }
    case 'voice': {
      if (id) {
        await unloadNodeVoice(id)
        return { ok: true }
      }
      const res = await fetch(`${engineUrl()}/unload`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60_000) })
      if (!res.ok) throw new Error(`the voice engine answered ${res.status}`)
      return { ok: true }
    }
    case 'comfy': {
      const inst = allInstances().find((i) => i.connector.id === id)
      if (!inst) throw new Error('that ComfyUI is gone')
      const res = await fetch(`${inst.connector.url.replace(/\/+$/, '')}/free`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
        signal: AbortSignal.timeout(10_000)
      })
      if (!res.ok) throw new Error(`ComfyUI answered ${res.status}`)
      // A Radeon that shares the PC's memory: the blocks of the card it held for its models go back too.
      if (inst.queueRemaining === 0) await releaseCard(inst.connector)
      return { ok: true, note: inst.queueRemaining > 0 ? 'Frees up after the generation it’s running.' : undefined }
    }
    case 'lmstudio': {
      const c = db('connectors').get(id)
      if (c?.category !== 'llm') throw new Error('that LM Studio connector is gone')
      // Models answering a request stay (unloading them cuts the reply off); the rest go.
      if (!modelUses({ connectorId: c.id })) {
        const n = await lmStudioUnloadAll(c, getSecret(c.id))
        return { ok: true, note: `${n} model${n === 1 ? '' : 's'} unloaded` }
      }
      let n = 0
      let kept = 0
      for (const m of await lmStudioLoaded(c, getSecret(c.id))) {
        if (modelUses({ connectorId: c.id, model: m.key })) kept++
        else n += await lmStudioUnloadModel(c, getSecret(c.id), m.key)
      }
      return { ok: true, note: `${n} model${n === 1 ? '' : 's'} unloaded${kept ? ` · ${kept} still answering, left loaded` : ''}` }
    }
    case 'ollama': {
      const c = db('connectors').get(id)
      if (c?.category !== 'llm') throw new Error('that Ollama connector is gone')
      if (!modelUses({ connectorId: c.id })) {
        const n = await ollamaUnloadAll(c)
        return { ok: true, note: `${n} model${n === 1 ? '' : 's'} unloaded` }
      }
      let n = 0
      let kept = 0
      for (const m of await ollamaLoaded(c)) {
        if (modelUses({ connectorId: c.id, model: m.name }) || modelUses({ connectorId: c.id, model: m.name.replace(/:latest$/, '') })) kept++
        else n += await ollamaUnloadModel(c, m.name)
      }
      return { ok: true, note: `${n} model${n === 1 ? '' : 's'} unloaded${kept ? ` · ${kept} still answering, left loaded` : ''}` }
    }
  }
}

const usedHere = (list: Awaited<ReturnType<typeof gpuStats>>): number => list.reduce((n, g) => n + g.memUsed, 0)

export async function freeGpuMemory(ids?: string[]): Promise<GpuFreeResult> {
  const { holders } = await gpuMemory()
  const before = usedHere(await gpuStats())
  const chosen = ids ? holders.filter((h) => ids.includes(h.id)) : holders
  const results = await Promise.all(
    chosen.map(async (h) => {
      try {
        return { id: h.id, label: h.pc ? `${h.label} (${h.pc})` : h.label, ...(await freeOne(h)) }
      } catch (err) {
        return { id: h.id, label: h.label, ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    })
  )
  // Give processes a moment to hand memory back to the driver before measuring.
  let after = before
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 700))
    after = usedHere(await gpuStats())
    if (before - after > 256 * 2 ** 20 && i >= 2) break
  }
  return { results, before, after }
}

export function registerGpuMemory(): void {
  handle('gpu:memory', () => gpuMemory())
  handle('gpu:free', (ids) => freeGpuMemory(ids))
}
