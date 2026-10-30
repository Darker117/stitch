// Text engine (Stitch-managed llama.cpp): placement plans, runtime builds and hardware for
// Settings → Text engine. Main side: src/main/services/llama/.
import type { GpuLive, PcHardware } from './ipc'
import type { AppSettings, LlamaFlavorSetting, LlamaModelLoad, LlamaStrategy } from './types'

/** A GPU in a plan, with the bytes the plan puts on it. */
export interface LlamaPlanDevice {
  key: string
  label: string
  pc: string
  /** Free VRAM now / total (bytes). */
  free: number
  total: number
  /** Planned bytes: weights + context + compute. */
  bytes: number
}

/** Where a model goes (estimated from its GGUF header) with the current settings. */
export interface LlamaPlan {
  model?: { path: string; id: string; name: string; size: number; arch?: string; layers?: number; trainedCtx?: number; experts?: number; sizeLabel?: string; mtp?: boolean }
  ctx: number
  strategy: LlamaStrategy
  /** Estimated memory need (bytes). */
  need: { weights: number; context: number; compute: number; total: number }
  /** GPUs that get layers, in llama.cpp order. */
  devices: LlamaPlanDevice[]
  /** Bytes that run from system RAM. */
  cpu: number
  /** GPUs the plan leaves out, and why. */
  skipped: { key: string; label: string; pc: string; reason: string }[]
  ram: { total: number; free: number }
  /** 'gpu' = all on GPUs, 'partial' = some layers in RAM, 'cpu' = no GPU. */
  fit: 'gpu' | 'partial' | 'cpu'
  /** Why the guardrail refuses to load it (unset = allowed). */
  blocked?: string
  warnings: string[]
  /** "~6.1 GB on RTX 4080, ~2.0 GB on RTX 5060 Ti, rest in RAM". */
  summary: string
}

/** What llama.cpp actually placed (read from its load log), bytes per buffer. */
export interface LlamaPlacement {
  devices: { name: string; label: string; model: number; context: number; compute: number }[]
  /** Layers on GPUs / total. */
  layers?: { gpu: number; total: number }
  /** llama.cpp's CPU features line (AVX2, AVX512, …). */
  cpuFeatures?: string[]
}

export interface LlamaBuild {
  /** Folder name: `<tag>-<flavor>`. */
  id: string
  tag: string
  flavor: string
  size?: number
  /** In use. */
  current: boolean
  /** Downloaded update: used from the next load. */
  next: boolean
  /** The update failed to start (then the current build keeps running). */
  failed?: string
}

export interface LlamaRuntime {
  platform: string
  builds: LlamaBuild[]
  /** The flavor setting and what 'auto' means on this PC. */
  flavor: LlamaFlavorSetting
  auto: string
  flavors: { value: LlamaFlavorSetting; label: string; ok: boolean; note?: string }[]
  latest?: { tag: string; publishedAt?: string; url: string }
  checkedAt?: number
  checkError?: string
  /** A build download in progress. */
  downloading?: { tag: string; flavor: string; label: string; progress?: number }
  /** A newer build than the current one exists for the chosen flavor (or the flavor changed). */
  updateAvailable: boolean
  autoUpdate: boolean
}

/** A PC's side of the text engine: CPU features, RAM, GPUs, and live usage. */
export interface LlamaHardware {
  cpu: { model: string; arch: string; threads: number; flags: string[]; load?: number }
  ram: { total: number; free: number }
  gpus: GpuLive[]
  /** Linked PCs (main only) with their last known hardware. */
  nodes: { id: string; name: string; online: boolean; hardware?: PcHardware }[]
  /** The running llama-server (working set, bytes). */
  engine?: { memory?: number; pid?: number }
  at: number
}

/** The strategy in effect: settings from before strategies existed keep their custom weights as 'manual'. */
export function llamaStrategy(cfg: AppSettings['llama']): LlamaStrategy {
  if (cfg.strategy) return cfg.strategy
  return cfg.split && Object.values(cfg.split).some((v) => v > 0) ? 'manual' : 'auto'
}

/**
 * The settings a load was made with. Load / Reload in Settings re-applies them when they changed;
 * chat requests never reload for them (only for another model or more context).
 */
export function llamaLoadSig(cfg: AppSettings['llama'], load?: LlamaModelLoad): string {
  const strategy = llamaStrategy(cfg)
  const { order, off, gpuLayers, dedicatedOnly, fitMargin, kvOffload, flashAttn, kvType, mlock, moeCpu, split, flavor } = cfg
  // A model's own load options count too (its context only through the loaded context).
  const own = load ? Object.entries(load).filter(([k, v]) => k !== 'ctx' && k !== 'idleUnload' && v !== undefined).sort(([a], [b]) => a.localeCompare(b)) : []
  return JSON.stringify([strategy, order ?? [], off ?? [], gpuLayers, dedicatedOnly, fitMargin, kvOffload, flashAttn, kvType, mlock, moeCpu, strategy === 'manual' ? (split ?? {}) : null, flavor, ...(own.length ? [own] : [])])
}

/** llamaLoadSig() of `model` (a connector model id) loading with its own kept options — what a loaded model's `sig` is compared to. */
export function llamaModelSig(cfg: AppSettings['llama'], model: string | undefined): string {
  const own = (model && cfg.models?.[model]) || undefined
  return llamaLoadSig(withModelLoad(cfg, own), own)
}

/** The engine's settings with one model's own load options over them (the fields both have). */
export function withModelLoad(cfg: AppSettings['llama'], load: LlamaModelLoad | undefined): AppSettings['llama'] {
  if (!load) return cfg
  const pick = <K extends keyof LlamaModelLoad & keyof AppSettings['llama']>(k: K): Partial<AppSettings['llama']> => (load[k] === undefined ? {} : ({ [k]: load[k] } as Partial<AppSettings['llama']>))
  return { ...cfg, ...pick('gpuLayers'), ...pick('kvOffload'), ...pick('flashAttn'), ...pick('kvType'), ...pick('mlock'), ...pick('moeCpu'), ...pick('idleUnload'), ...(load.ctx ? { ctx: load.ctx } : {}) }
}

/** Load options with only what's set (empty strings and NaN dropped), or undefined when nothing is. */
export function cleanModelLoad(load: LlamaModelLoad | undefined): LlamaModelLoad | undefined {
  if (!load) return undefined
  const out = Object.fromEntries(Object.entries(load).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && !Number.isFinite(v)))) as LlamaModelLoad
  return Object.keys(out).length ? out : undefined
}

/** Device keys in priority order: `order` first, then this PC's GPUs, then linked PCs'. */
export function llamaOrder<T extends { key: string }>(devices: T[], order: string[] | undefined): T[] {
  const rank = (d: T): number => {
    const i = order?.indexOf(d.key) ?? -1
    return i >= 0 ? i : 1000 + (d.key.startsWith('local:') ? 0 : 1000) + devices.indexOf(d)
  }
  return [...devices].sort((a, b) => rank(a) - rank(b))
}

export const LLAMA_STRATEGIES: { value: LlamaStrategy; label: string; help: string }[] = [
  { value: 'auto', label: 'Automatic', help: 'This PC’s GPUs first, linked PCs only when the model and its context don’t fit here; the rest runs from RAM.' },
  { value: 'priority', label: 'Priority order', help: 'Fill GPUs in your order and move on only when one is full.' },
  { value: 'even', label: 'Split evenly', help: 'Every GPU that’s on gets an equal share.' },
  { value: 'tensor', label: 'Tensor parallelism', help: 'Every layer split across this PC’s GPUs at once (experimental; linked PCs aren’t used).' },
  { value: 'manual', label: 'Manual weights', help: 'Your own share per GPU.' }
]
