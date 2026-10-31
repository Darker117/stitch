// Where a model goes: picks the GPUs (this PC's and linked PCs') for a model + context under the
// chosen strategy, estimates the bytes per GPU and in RAM from the GGUF header, and applies the
// guardrail. The same plan feeds the Settings preview and llama-server's arguments, but llama.cpp
// has the last word on layer placement: with `--fit` (GPU layers 'auto') it measures the real
// buffers, fills the chosen GPUs and runs whatever doesn't fit from RAM instead of failing.
import type { LlamaDevice } from '@shared/ipc'
import type { LlamaPlan, LlamaPlanDevice } from '@shared/llama'
import { llamaOrder, llamaStrategy } from '@shared/llama'
import type { AppSettings } from '@shared/types'
import { computeBytes, kvBytes, type GgufMeta, type KvType } from './gguf'

const MiB = 2 ** 20
const GiB = 2 ** 30

export interface PlanModel {
  path: string
  id: string
  name: string
  /** All shards. */
  size: number
  meta: GgufMeta | null
}

export interface PlanInput {
  cfg: AppSettings['llama']
  /** Every GPU the engine could use (llamaDevices()). */
  devices: LlamaDevice[]
  model?: PlanModel
  ctx: number
  ram: { total: number; free: number }
  /** The build runs on CPU only (CPU flavor). */
  cpuOnly?: boolean
  /** Internal: plan again with the slow devices (`LlamaDevice.slow`) taking what this PC can't hold. */
  slowPass?: boolean
}

/** How llama-server is told to place the model. */
export interface PlanUse {
  /** GPUs in llama.cpp order (linked PCs' first, so this PC holds the output layer). */
  devices: LlamaDevice[]
  /** --tensor-split proportions (unset = llama.cpp splits by free memory / --fit). */
  ts?: number[]
  splitMode?: 'layer' | 'tensor'
  /** -ngl (unset = auto). */
  ngl?: 'all' | number
  /** --fit on (llama.cpp adjusts what's unset to fit free memory) and its per-GPU margin. */
  fit: boolean
  fitTarget: number
}

export interface PlanResult {
  plan: LlamaPlan
  use: PlanUse
}

const gb = (n: number): string => `${(n / GiB).toFixed(n >= 10 * GiB ? 0 : 1)} GB`
const devLabel = (d: LlamaDevice): string => (d.node ? `${d.label} (${d.pc})` : d.label)

export function planLoad(input: PlanInput): PlanResult {
  const { cfg, model, ctx, ram } = input
  const strategy = llamaStrategy(cfg)
  const meta = model?.meta ?? null
  const kvType = (cfg.kvType ?? 'f16') as KvType
  const quantV = kvType !== 'f16' && cfg.flashAttn !== 'off'
  const dedicated = cfg.dedicatedOnly !== false
  const margin = dedicated ? Math.max(0, cfg.fitMargin ?? 1024) * MiB : 256 * MiB
  const kvOffload = cfg.kvOffload !== false
  const warnings: string[] = []

  // ── Need ──
  const weights = model?.size ?? 0
  // No header: ~128 KiB per token is typical for 7–8B models.
  const context = meta ? kvBytes(meta, ctx, kvType, quantV ? kvType : 'f16') : ctx * 128 * 1024
  const computeLast = computeBytes(meta, true)
  const computeOther = computeBytes(meta, false)
  const gpuPart = weights + (kvOffload ? context : 0)
  const needOn = (n: number): number => gpuPart + computeLast + Math.max(0, n - 1) * computeOther
  const need = { weights, context, compute: computeLast, total: weights + context + computeLast }

  // ── Candidates ──
  const skipped: LlamaPlan['skipped'] = []
  const off = new Set(cfg.off ?? [])
  let candidates: LlamaDevice[] = []
  for (const d of llamaOrder(input.devices, cfg.order)) {
    const why = off.has(d.key) ? 'Turned off' : !d.online ? (d.why ?? 'Offline') : input.cpuOnly ? 'The CPU build doesn’t use GPUs' : strategy === 'tensor' && d.node ? 'Tensor parallelism uses this PC’s GPUs only' : ''
    if (why) skipped.push({ key: d.key, label: d.label, pc: d.pc, reason: why })
    else candidates.push(d)
  }
  // Manual strategy on settings from before ON/OFF existed: the old device list is the choice.
  if (strategy === 'manual' && cfg.off === undefined && cfg.devices.length) {
    const keep = candidates.filter((d) => cfg.devices.includes(d.key))
    for (const d of candidates) if (!keep.includes(d)) skipped.push({ key: d.key, label: d.label, pc: d.pc, reason: 'Not in your manual split' })
    candidates = keep
  }
  // Devices lending their CPU over the network (services/pool) are far slower than this PC's own RAM: they wait
  // until a plan without them is blocked (manual splits use them as the user set).
  const held = strategy !== 'manual' && !input.slowPass ? candidates.filter((d) => d.slow) : []
  if (held.length) candidates = candidates.filter((d) => !d.slow)
  const usable = (d: LlamaDevice): number => Math.max(0, d.memFree - (d.slow ? 256 * MiB : margin))
  // A GPU with next to nothing free only breaks a load: llama.cpp puts a compute buffer on every device it's given,
  // and that allocation is what ran out ("Not enough memory" with the other GPU empty). A manual split is the user's.
  if (strategy !== 'manual' && !input.slowPass) {
    candidates = candidates.filter((d) => {
      if (usable(d) >= GiB) return true
      skipped.push({ key: d.key, label: d.label, pc: d.pc, reason: `Almost full (${gb(d.memFree)} free)` })
      return false
    })
  }
  const level = cfg.guardrail ?? 'balanced'
  const ramBudget =
    level === 'strict' ? ram.free * 0.8 - GiB : level === 'balanced' ? ram.free : level === 'relaxed' ? ram.free + 0.5 * Math.max(0, ram.total - ram.free) : Infinity
  const embed = weights ? Math.min(weights * 0.06, 1.5 * GiB) : 0

  let chosen: LlamaDevice[] = []
  let ts: number[] | undefined
  let splitMode: PlanUse['splitMode']
  let spread: number[] = [] // planned bytes per chosen device

  const fitsOn = (list: LlamaDevice[], slack = 1.04): boolean => list.reduce((n, d) => n + usable(d), 0) >= needOn(list.length) * slack
  // Share the GPU part across `list` by usable memory, capped at what each has; the rest spills.
  const proportional = (list: LlamaDevice[]): number[] => {
    const total = needOn(list.length)
    const sum = list.reduce((n, d) => n + usable(d), 0) || 1
    return list.map((d) => Math.min(usable(d), (total * usable(d)) / sum))
  }
  // Fill in order: each GPU takes what it has room for.
  const greedy = (list: LlamaDevice[]): number[] => {
    let left = needOn(list.length)
    return list.map((d) => {
      const take = Math.min(usable(d) * 0.97, left)
      left -= take
      return take
    })
  }

  let exact = false
  if (!candidates.length || weights === 0) {
    chosen = []
  } else if (input.slowPass) {
    // This PC's GPUs full, then its RAM as far as the guardrail allows, then the slow devices take the rest.
    const roomy = candidates.filter((d) => usable(d) >= GiB)
    const fast = [...roomy.filter((d) => !d.slow && d.node), ...roomy.filter((d) => !d.slow && !d.node)]
    const slow = roomy.filter((d) => d.slow).sort((a, b) => usable(b) - usable(a))
    let left = needOn(fast.length + 1)
    const fastTakes = fast.map((d) => {
      const take = Math.min(usable(d) * 0.97, left)
      left -= take
      return take
    })
    let rest = Math.max(0, left - Math.max(0, (ramBudget - embed) * 0.92))
    const slowTakes: number[] = []
    const slowUsed: LlamaDevice[] = []
    for (const d of slow) {
      if (rest <= 0) break
      const take = Math.min(usable(d) * 0.95, rest + computeOther)
      slowUsed.push(d)
      slowTakes.push(take)
      rest -= take - computeOther
    }
    const fastUsed = fast.filter((_, i) => fastTakes[i] > 0)
    chosen = [...slowUsed, ...fastUsed]
    spread = [...slowTakes, ...fastTakes.filter((t) => t > 0)]
    candidates = roomy
    if (chosen.length) {
      ts = spread.map((b) => Math.max(1, Math.round(b / MiB)))
      exact = true
    }
  } else if (strategy === 'auto') {
    // Most free memory first; GPUs within about a GB of each other keep the user's order.
    const byRoom = (list: LlamaDevice[]): LlamaDevice[] => [...list].sort((a, b) => Math.round(usable(b) / GiB) - Math.round(usable(a) / GiB))
    const local = byRoom(candidates.filter((d) => !d.node))
    const nodes = byRoom(candidates.filter((d) => d.node))
    // One GPU of this PC when it can hold everything (fastest, and the others stay free for
    // images and video); else this PC's GPUs together; linked PCs only when that isn't enough.
    const single = local.find((d) => fitsOn([d]))
    if (single) chosen = [single]
    else {
      chosen = []
      for (const d of [...local, ...nodes]) {
        chosen.push(d)
        if (fitsOn(chosen)) break
      }
    }
    // Linked PCs first in llama.cpp's order, this PC last so it holds the output layer.
    chosen = [...chosen.filter((d) => d.node), ...chosen.filter((d) => !d.node)]
    spread = proportional(chosen)
  } else if (strategy === 'priority') {
    const takes = greedy(candidates)
    chosen = candidates.filter((_, i) => takes[i] > 0)
    spread = takes.filter((t) => t > 0)
    if (fitsOn(chosen, 1)) {
      // Layers in proportion to what each GPU takes (minus its own compute buffer).
      ts = chosen.map((d, i) => Math.max(1, Math.round((spread[i] - (i === chosen.length - 1 ? computeLast : computeOther)) / MiB)))
    } else {
      chosen = candidates
      spread = greedy(chosen)
    }
  } else if (strategy === 'even') {
    chosen = candidates
    const each = needOn(chosen.length) / Math.max(1, chosen.length)
    if (chosen.every((d) => usable(d) >= each)) {
      ts = chosen.map(() => 1)
      spread = chosen.map(() => each)
    } else {
      warnings.push('An even split doesn’t fit every GPU — llama.cpp fills them in order and runs the rest from RAM.')
      spread = greedy(chosen)
    }
  } else if (strategy === 'tensor') {
    chosen = candidates
    if (chosen.length < 2) warnings.push('Tensor parallelism needs two or more GPUs on this PC — using a normal layer split.')
    // llama.cpp can't fit a tensor split to free memory or run part of it from RAM.
    else if (!fitsOn(chosen)) warnings.push('Tensor parallelism can’t run part of a model from RAM, and this one doesn’t fit the GPUs — using a normal layer split.')
    else splitMode = 'tensor'
    const sum = chosen.reduce((n, d) => n + usable(d), 0) || 1
    if (splitMode) ts = chosen.map((d) => Math.max(1, Math.round((usable(d) / sum) * 100)))
    spread = proportional(chosen)
  } else {
    // manual: the user's weights (unset = by free VRAM).
    chosen = candidates
    const w = chosen.map((d) => {
      const v = cfg.split?.[d.key]
      return v && v > 0 ? v : Math.max(0.5, d.memFree / GiB)
    })
    const sum = w.reduce((a, b) => a + b, 0) || 1
    ts = w.map((v) => Math.round((v / sum) * 1000) / 1000)
    const total = needOn(chosen.length)
    spread = chosen.map((_, i) => (total * w[i]) / sum)
    // Devices lending their CPU take what they have and no more (below), so they never count as over.
    const over = chosen.filter((d, i) => !d.slow && spread[i] > usable(d))
    if (over.length && cfg.gpuLayers !== 'auto' && cfg.gpuLayers !== undefined) warnings.push(`Your weights put more on ${over.map(devLabel).join(', ')} than it has free — loading may run out of memory.`)
    else if (over.length) warnings.push(`Your weights put more on ${over.map(devLabel).join(', ')} than it has free — lower its weight or switch to Automatic.`)
    spread = spread.map((s, i) => Math.min(s, usable(chosen[i])))
  }

  // Devices lending their CPU report all their RAM as free (ggml's CPU device on Linux / Android), so llama.cpp can't
  // fit to them: their share is set exactly from what they really have (a manual split that includes one).
  if (!exact && chosen.some((d) => d.slow)) {
    spread = chosen.map((d, i) => Math.min(spread[i] ?? 0, usable(d) * (d.slow ? 0.95 : 0.97)))
    ts = spread.map((b) => Math.max(1, Math.round(b / MiB)))
    exact = true
  }

  // ── GPU layers ──
  let ngl: PlanUse['ngl']
  if (exact) {
    // Layers in proportion to what the devices hold; the first ones (the rest) run from this PC's RAM.
    const share = Math.min(1, spread.reduce((a, b) => a + b, 0) / Math.max(1, needOn(chosen.length)))
    ngl = meta?.layers ? Math.max(1, Math.min(meta.layers, Math.round(meta.layers * share))) : 'all'
  } else if (!dedicated && chosen.length) ngl = 'all'
  else if (cfg.gpuLayers === 'all') ngl = 'all'
  else if (typeof cfg.gpuLayers === 'number') ngl = Math.max(0, Math.round(cfg.gpuLayers))
  const fit = dedicated && ngl === undefined && !!chosen.length && splitMode !== 'tensor'

  // Explicit layer counts: scale the plan to them.
  if (!exact && typeof ngl === 'number' && meta?.layers) {
    const share = Math.min(1, ngl / meta.layers)
    spread = spread.map((s) => s * share)
  }
  // MoE experts kept in RAM on request.
  if ((cfg.moeCpu ?? 0) !== 0 && meta?.experts) {
    const frac = cfg.moeCpu === -1 ? 1 : Math.min(1, (cfg.moeCpu ?? 0) / Math.max(1, meta.layers))
    const moved = weights * 0.85 * frac
    const sum = spread.reduce((a, b) => a + b, 0) || 1
    spread = spread.map((s) => Math.max(0, s - (moved * s) / sum))
  }

  const onGpu = spread.reduce((a, b) => a + b, 0)
  const gpuTotalNeed = chosen.length ? needOn(chosen.length) : 0
  const cpu = chosen.length ? Math.max(0, gpuTotalNeed - onGpu) + (kvOffload ? 0 : context) : need.total
  const spillShared = !dedicated && chosen.length > 0 && gpuTotalNeed > chosen.reduce((n, d) => n + usable(d), 0)
  const fitKind: LlamaPlan['fit'] = !chosen.length ? 'cpu' : cpu > 64 * MiB ? 'partial' : 'gpu'

  const slowOn = chosen.filter((d, i) => d.slow && (spread[i] ?? 0) > 0)
  if (slowOn.length) {
    const share = `~${gb(slowOn.reduce((n, d) => n + (spread[chosen.indexOf(d)] ?? 0), 0))} of it runs on ${slowOn.map((d) => d.pc).join(', ')} over the network`
    warnings.push(input.slowPass ? `This PC can’t hold ${model?.name ?? 'the model'} on its own — ${share}, which is much slower.` : `${share[0].toUpperCase()}${share.slice(1)} (your split), much slower than this PC’s own memory.`)
  }
  if (!dedicated && chosen.some((d) => d.node && !d.slow)) warnings.push('Linked PCs’ GPUs can’t overflow into shared memory — keep “Limit to dedicated GPU memory” on when they hold layers.')
  if (spillShared) warnings.push('Part of the model overflows into shared GPU memory (system RAM through the driver) — much slower than VRAM.')
  if (kvType !== 'f16' && cfg.flashAttn === 'off') warnings.push('A quantised V cache needs flash attention — only the K cache is quantised.')
  if (cfg.gpuLayers === 'all' && dedicated && fitKind === 'partial') warnings.push('“All layers on GPU” won’t fit the free VRAM — loading will likely fail. Use Automatic GPU layers.')
  if (meta?.trainedCtx && ctx > meta.trainedCtx) warnings.push(`${model!.name} was trained for ${Math.round(meta.trainedCtx / 1024)}k tokens of context — beyond that quality drops.`)
  if (model && !meta) warnings.push('Couldn’t read this GGUF’s header — the memory estimate is rough.')

  // ── Guardrail ──
  // What lands in RAM: spilled layers, the KV cache when it isn't offloaded, token embeddings.
  const ramNeed = spillShared ? 0 : cpu + embed
  let blocked: string | undefined
  if (model && ramNeed > ramBudget) {
    const vram = chosen.reduce((n, d) => n + usable(d), 0)
    blocked =
      `${model.name} needs about ${gb(need.total)} (${gb(weights)} weights + ${gb(context)} for ${Math.round(ctx / 1024)}k context), ` +
      `but ${chosen.length ? `the GPUs it can use have ${gb(vram)} free` : 'no GPU is on for the text engine'} and this PC has ${gb(Math.max(0, ram.free))} of free RAM. ` +
      `Pick a smaller model or context, free some memory, or relax the guardrail (${level}) under Loading.`
  }
  if (cfg.mlock && ramNeed > ram.free) warnings.push('“Keep model in RAM” needs the RAM part free up front — loading may fail.')

  // ── Summary ──
  const planDevices: LlamaPlanDevice[] = chosen.map((d, i) => ({ key: d.key, label: d.label, pc: d.pc, free: d.memFree, total: d.memTotal, bytes: spread[i] ?? 0 }))
  const byBytes = [...planDevices].sort((a, b) => b.bytes - a.bytes).filter((d) => d.bytes > 32 * MiB)
  let summary: string
  if (!model) summary = 'Pick a model to see where it goes.'
  else if (!chosen.length) summary = `CPU only: ~${gb(need.total)} in RAM`
  else if (byBytes.length === 1 && fitKind === 'gpu') summary = `All on ${devLabel(chosen.find((d) => d.key === byBytes[0].key)!)} (~${gb(byBytes[0].bytes)})`
  else {
    const parts = byBytes.map((d) => `~${gb(d.bytes)} on ${devLabel(chosen.find((c) => c.key === d.key)!)}`)
    if (spillShared) parts.push('the rest in shared GPU memory')
    else if (fitKind === 'partial') parts.push(`the rest (~${gb(cpu)}) in RAM`)
    summary = parts.join(', ')
  }
  for (const d of candidates) if (!chosen.includes(d)) skipped.push({ key: d.key, label: d.label, pc: d.pc, reason: 'Not needed — the model fits without it' })

  // Blocked without the slow devices: plan again with them taking what this PC can't hold.
  if (blocked && held.length && strategy !== 'tensor') {
    const again = planLoad({ ...input, slowPass: true })
    if (!again.plan.blocked) return again
  }
  for (const d of held) skipped.push({ key: d.key, label: d.label, pc: d.pc, reason: blocked ? 'Even with it, the model doesn’t fit' : 'Used only when this PC can’t hold the model' })

  return {
    plan: {
      model: model ? { path: model.path, id: model.id, name: model.name, size: model.size, arch: meta?.arch, layers: meta?.layers, trainedCtx: meta?.trainedCtx, experts: meta?.experts, sizeLabel: meta?.sizeLabel, mtp: meta?.mtp || /(^|[^a-z])mtp([^a-z]|$)/i.test(model.name) || undefined } : undefined,
      ctx,
      strategy,
      need,
      devices: planDevices,
      cpu: spillShared ? 0 : cpu,
      skipped,
      ram,
      fit: fitKind,
      blocked,
      warnings,
      summary
    },
    use: { devices: chosen, ts, splitMode, ngl, fit, fitTarget: Math.round(margin / MiB) }
  }
}
