// Strata (github.com/Niko1221/Strata, MIT): runs Qwen3.8-Flash-Next — a 125-billion-parameter mixture-of-experts model —
// on one PC, its experts shared between the GPU, the RAM and the CPU. Stitch ships its server and setup code (the
// bundle, `npm run strata`) and runs it as the `strata` text connector: OpenAI-compatible on 127.0.0.1, thinking levels
// none / low / medium / high, tools, pictures when its image encoder is on. The engine for this PC's cards and the
// model (58–111 GB) are downloaded when the user installs it (its own setup, in the background) — or Stitch uses a
// Strata folder / model files the user already has. Main side: `services/strata`; UI: Settings → Text engine → Strata.

export const STRATA_CONNECTOR = 'strata'
export const STRATA_PORT = 8080
export const STRATA_REPO = 'Niko1221/Strata'
export const STRATA_HOME = 'https://github.com/Niko1221/Strata'

export interface StrataSettings {
  /** The Strata folder Stitch uses: its own copy (made from the bundle) or one the user installed. */
  dir?: string
  /** The installed model (its config tag, e.g. 'swift-iq3_xxs') to start; unset = the most recently used. */
  model?: string
  /** A chat, story or agent that picks Strata starts it (loading takes a minute or more). Default on. */
  startOnUse?: boolean
  /** Unload the model after this many minutes without requests (0 = keep it loaded). The next request loads it again. */
  idleUnload?: number
  /**
   * Strata fills its GPUs: while it's idle, pictures, clips, the voice engine and other text models that need those
   * GPUs get them — Stitch unloads it and it loads again (around them) on the next request. Default on.
   */
  giveWay?: boolean
  /** A Strata Stitch started keeps running after Stitch quits. Default off. */
  keepRunning?: boolean
  /**
   * VRAM Strata leaves free on each GPU when Stitch starts it (GB, its `--vram-reserve-mib`): room for the voice engine
   * and small models next to it. 0 = Strata's own default (~0.7 GB).
   */
  reserveGb?: number
}

/** The settings with their defaults. */
export function strataOf(s: { strata?: StrataSettings } | undefined): StrataSettings & Required<Pick<StrataSettings, 'startOnUse' | 'idleUnload' | 'giveWay' | 'keepRunning'>> {
  const v = s?.strata ?? {}
  return { ...v, startOnUse: v.startOnUse !== false, idleUnload: v.idleUnload ?? 0, giveWay: v.giveWay !== false, keepRunning: v.keepRunning === true }
}

/** One installed model: a `strata-<tag>.json` run config in the Strata folder. */
export interface StrataModel {
  /** The config's tag: 'swift-iq3_xxs', 'iq2_xs', 'coder-iq1_m'… */
  id: string
  /** The name its server answers with ('swift-1.5-iq3_xxs'). */
  name: string
  /** "Swift 1.5 · IQ3_XXS" */
  title: string
  context?: number
  images: boolean
  /** GPUs it runs on (nvidia-smi numbers); unset = the one setup picked. */
  gpus?: number[]
  port: number
  /** Every file it needs is there. */
  ready: boolean
  missing?: string[]
  /** When it last ran (the config's time). */
  lastUsed?: number
}

export type StrataState = 'missing' | 'stopped' | 'starting' | 'running' | 'stopping' | 'error'

export interface StrataInstall {
  running: boolean
  /** "Swift 1.5 IQ3_XXS" */
  title: string
  /** Setup's step: "3/7: Download the model". */
  step?: string
  download?: { file: string; doneGb: number; totalGb: number; percent: number }
  error?: string
  result: 'running' | 'installed' | 'failed' | 'stopped'
  /** The last lines of its output. */
  lines: string[]
  startedAt: number
  endedAt?: number
}

/**
 * Loading the model, step by step (it reads 20–130 GB into RAM and fills the GPUs: a minute or several). Read from the
 * engine's own log as it loads (`strataLoadStep`), at a start and whenever an unloaded model loads again for a request.
 */
export const STRATA_LOAD_STEPS = [
  { id: 'start', label: 'Starting the engine' },
  { id: 'check', label: 'Checking memory and GPUs' },
  { id: 'weights', label: 'Loading the shared weights' },
  { id: 'plan', label: 'Planning where the experts go' },
  { id: 'draft', label: 'Loading the draft layer' },
  { id: 'experts', label: 'Reading the experts into RAM' },
  { id: 'cache', label: 'Filling the GPUs’ expert caches' },
  { id: 'warm', label: 'Getting the GPUs ready' }
] as const

export type StrataLoadStepId = (typeof STRATA_LOAD_STEPS)[number]['id']

export interface StrataLoad {
  step: StrataLoadStepId
  /** What the engine said about it ("49.6 GiB of RAM free", "39.97 GiB at 3.14 GiB/s"). */
  detail?: string
  /** 0–1 within the step, when it can be told (the experts: RAM filled so far against the model's size). */
  progress?: number
  /** Steps done so far, with how long each took. */
  done: { step: StrataLoadStepId; ms: number }[]
  startedAt: number
  /** This step began. */
  stepAt: number
  /** Why it loads: Start, or a request that found it unloaded. */
  reason: 'start' | 'request' | 'load'
}

/** Roughly what the experts of each size take in RAM (GB, Strata's setup tables): the long step's progress. */
export const STRATA_ARENA_GB: Record<string, number> = { Q2_0: 34, IQ2_XS: 35.5, IQ3_XXS: 42.9, IQ3_S: 50.3, IQ1_M: 23.4, 'UD-IQ4_XS': 59.5, 'UD-Q4_K_XL': 77, 'UD-Q5_K_XL': 98.4, 'UD-Q6_K_XL': 109.2, Q8_0: 128.3, NVFP4: 68, 'NVFP4-NVIDIA': 68 }

/** The experts' RAM for a model tag ("swift-iq3_xxs" → 42.9e9 bytes), when known. */
export function strataArenaBytes(tag: string | undefined): number | undefined {
  if (!tag) return undefined
  const size = tag.replace(/^(swift|coder|unsloth|nvfp4)-/i, '').toUpperCase()
  const gb = STRATA_ARENA_GB[size]
  return gb ? gb * 1e9 : undefined
}

/** Which load step an engine log line belongs to, and what to show of it. */
export function strataLoadStep(line: string): { step: StrataLoadStepId; detail?: string; done?: boolean } | undefined {
  const l = line.replace(/^\[strata\]\s*[\d-]+\s[\d:]+\s*/, '').trim()
  if (/engine started:/.test(l)) return { step: 'start' }
  let m = /memory guard:.*available ([\d.]+) GiB/.exec(l)
  if (m) return { step: 'check', detail: `${m[1]} GiB of RAM free` }
  m = /layer split across (\d+) GPUs/.exec(l)
  if (m) return { step: 'check', detail: `the model shared by ${m[1]} GPUs` }
  if (/PCIe probe|no AVX-512|AVX-512/.test(l) && !/layer split/.test(l)) return { step: 'check', detail: 'measuring the GPU links' }
  m = /([\d.]+) MiB of weights loaded/.exec(l)
  if (m) return { step: 'weights', detail: `${m[1]} MiB of shared weights` }
  m = /(\d+) native projection matrices, ([\d.]+) MiB/.exec(l)
  if (m) return { step: 'weights', detail: `${m[2]} MiB of projections` }
  if (/native pack:|PLE (direct read probe|on)|SSD is kept awake/.test(l)) return { step: 'weights' }
  m = /caches hold (\d+) of (\d+) profiled pairs \(~([\d.]+)%/.exec(l)
  if (m) return { step: 'plan', detail: `${Number(m[1]).toLocaleString('en-US')} of ${Number(m[2]).toLocaleString('en-US')} experts on the GPUs (~${m[3]}% of the use)` }
  if (/profile .*ranked pairs|layer split auto:|layer split: CUDA\d+ (PCIe|holds)|KV streaming/.test(l)) return { step: 'plan' }
  m = /draft layer loaded, (\d+) MiB/.exec(l)
  if (m) return { step: 'draft', detail: `${m[1]} MiB — it guesses ahead, so answers come sooner` }
  m = /expert arena read .*?([\d.]+) GiB of files/.exec(l)
  if (m) return { step: 'experts', detail: `from ${m[1]} GiB of model files` }
  m = /expert arena: locked (\d+) MiB/.exec(l)
  if (m) return { step: 'experts', detail: `${(Number(m[1]) / 1024).toFixed(1)} GiB kept in RAM for the GPUs` }
  if (/multi-GPU under WDDM|expert arena/.test(l)) return { step: 'experts' }
  m = /loaded ([\d.]+) GiB at ([\d.]+) GiB\/s/.exec(l)
  if (m) return { step: 'experts', detail: `${m[1]} GiB at ${m[2]} GiB/s`, done: true }
  m = /pre-filled (\d+) of (\d+) slots/.exec(l)
  if (m) return { step: 'cache', detail: `${Number(m[2]).toLocaleString('en-US')} experts on the GPU` }
  m = /expert cache (\d+) slots, ([\d.]+) GiB of VRAM/.exec(l)
  if (m) return { step: 'cache', detail: `${Number(m[1]).toLocaleString('en-US')} experts in ${m[2]} GiB of VRAM` }
  if (/expert cache auto|layer split, CUDA|runs layers|CPU pool|pool workers|expert-pool workers/.test(l)) return { step: 'cache' }
  if (/session is up|prompt chunk|verify: (capturing|captured|window)|prompt path borrows|draft head over|hyper-connection/.test(l)) return { step: 'warm' }
  return undefined
}

/** Reading a long prompt (a fresh chat's first turn: tens of thousands of tokens at ~1,000 a second). */
export interface StrataReading {
  /** The prompt's tokens, what its cache already held, and how far it got. */
  total: number
  cached: number
  done: number
  startedAt: number
  /** Stitch's own estimate, until Strata reports (it does after its first 8K-token chunk). */
  estimate?: boolean
}

export interface StrataStatus {
  state: StrataState
  /** Loading the model now: the step it's at. */
  load?: StrataLoad
  /** Reading a long prompt for a request of Stitch's. */
  reading?: StrataReading
  /** The Strata folder in use. */
  dir?: string
  /** It's Stitch's own copy (made from the bundle), not a Strata the user installed. */
  own?: boolean
  /** The Strata this Stitch ships, and the version of the copy in `dir`. */
  bundled?: string
  version?: string
  /** The folder has Strata's code but no Python environment / engine yet (an install sets them up). */
  needsSetup?: boolean
  /** The engine build (BUILD.json). */
  engine?: string
  models: StrataModel[]
  /** The model Stitch starts (settings, else the most recently used). */
  defaultModel?: string
  port?: number
  url?: string
  /** The running server wasn't started by Stitch (its own window, a script): Stitch can unload it, not end it. */
  external?: boolean
  /** The running model (config tag) and the name it answers with. */
  modelId?: string
  modelName?: string
  /** The engine holds the model now (it unloads between requests when asked to and loads again by itself). */
  loaded?: boolean
  busy?: boolean
  /** What it's doing: "thinking", "answering", "reading the prompt". */
  phase?: string
  tokensPerSecond?: number
  context?: number
  images?: boolean
  /** Parallel requests it serves (its `--batch` slots; 1 = one at a time, the others wait). */
  slots?: number
  /** Its GPUs right now (whole cards — Strata fills them). */
  gpus?: { index: number; used: number; total: number }[]
  ram?: { used: number; total: number }
  /** Starting: what it's doing. */
  step?: string
  error?: string
  /** The model unloads at this time if nothing asks for it (idle unload). */
  unloadAt?: number
  install?: StrataInstall
}

export interface StrataCatalogSize {
  /** Setup's size name: Q2_0, IQ2_XS, IQ3_XXS, IQ3_S, IQ1_M, UD-IQ4_XS… */
  model: string
  about: string
  downloadGb: number
  ramGb: number
  images: boolean
  experimental: boolean
  /** Setup's verdict for this PC ("fits", "tight", "does not fit", "fits in the low-RAM mode…"). */
  fit?: string
  installed: boolean
  /** Its config tag once installed. */
  id: string
}

export interface StrataCatalogFamily {
  family: string
  title: string
  about?: string
  experimental: boolean
  images: boolean
  sizes: StrataCatalogSize[]
}

export interface StrataRecommendation {
  family?: string
  model?: string
  title?: string
  context?: number
  downloadGb?: number
  why: string
  notes?: string[]
}

/** What setup offers and what fits this PC (Strata's own tables and checks, `tools/strata_mcp.py strata_models`). */
export interface StrataCatalog {
  families: StrataCatalogFamily[]
  contexts: number[]
  recommendation: StrataRecommendation
  pc: { ramGb?: number; gpus: { index: number; name: string; vramGb: number; usable: boolean }[] }
}

export interface StrataInstallRequest {
  family: string
  model: string
  context?: number
  /** Read pictures: the encoder on the GPU / the CPU (~0.9 GB more download), or not. */
  images?: 'no' | 'gpu' | 'cpu'
  /** GPUs sharing the model (nvidia-smi numbers); unset = the card with the most VRAM. */
  gpus?: number[]
  /** Where the model files go (a folder named Strata…); unset = the data folder Strata remembers, else Strata-data next to the Strata folder. */
  dataDir?: string
  /** Model files the user already has (a folder with every shard): used where they are, nothing downloaded. */
  ggufDir?: string
  /** Only the plan (sizes, disk space) — nothing runs. */
  dryRun?: boolean
}

export interface StrataPlan {
  title: string
  family: string
  model: string
  context: number
  images: string
  downloadGb: number
  /** Part of it is already downloaded (or the files are the user's own: 0). */
  partly: boolean
  /** RAM verdict. */
  ram?: string
  dataFolder: string
  diskFreeGb?: number
  diskNeededGb: number
  diskShort?: string
  alreadyInstalled: boolean
  experimental?: boolean
  license?: string
  note?: string
}

/** Where to put a new Strata: a drive and its room. */
export interface StrataPlace {
  /** The folder Stitch would make (…\Strata). */
  dir: string
  drive: string
  freeGb: number
  /** A Strata is already there. */
  exists?: boolean
}

const FAMILY_TITLE: Record<string, string> = { swift: 'Swift 1.5', coder: 'Coder', unsloth: 'Unsloth', nvfp4: 'NVFP4', qwen: 'Qwen3.8-Flash-Next' }

/** "swift-iq3_xxs" → "Swift 1.5 · IQ3_XXS", "iq2_xs" → "Qwen3.8-Flash-Next · IQ2_XS". */
export function strataModelTitle(tag: string): string {
  const m = /^(swift|coder|unsloth|nvfp4)-(.+)$/i.exec(tag)
  const family = m ? m[1].toLowerCase() : 'qwen'
  const size = (m ? m[2] : tag).toUpperCase()
  return `${FAMILY_TITLE[family]} · ${size}`
}

/** Setup's progress from its output: the step, a download's percentage, a failure (as Strata's own MCP server reads it). */
export function strataSetupProgress(lines: string[]): Pick<StrataInstall, 'step' | 'download' | 'error'> {
  let step: string | undefined
  let download: StrataInstall['download']
  let error: string | undefined
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const s = /=== Step (\d+): (.+?) ===/.exec(line)
    if (s) {
      step = `${s[1]}/7: ${s[2]}`
      error = undefined
    }
    const d = /^\s*(\S.*?): +([\d.]+) \/ ([\d.]+) GB \((\d+)%\)/.exec(line)
    if (d) download = { file: d[1], doneGb: Number(d[2]), totalGb: Number(d[3]), percent: Number(d[4]) }
    if (line.trim().startsWith('[X]')) {
      error = line.trim().slice(3).trim()
      if (i + 1 < lines.length && lines[i + 1].startsWith('       ')) error += ` — ${lines[i + 1].trim()}`
    }
  }
  return { ...(step ? { step } : {}), ...(download ? { download } : {}), ...(error ? { error } : {}) }
}

/**
 * Family and size from model files' names ("Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf" → swift,
 * IQ3_XXS), for "use the model files I have". Undefined when the names don't say.
 */
export function strataGuessFiles(names: string[]): { family: string; model: string } | undefined {
  const sizes = ['UD-IQ4_XS', 'UD-Q4_K_XL', 'UD-Q5_K_XL', 'UD-Q6_K_XL', 'NVFP4-NVIDIA', 'NVFP4', 'IQ3_XXS', 'IQ3_S', 'IQ2_XS', 'IQ1_M', 'Q2_0', 'Q8_0']
  for (const n of names) {
    if (!/\.gguf$/i.test(n) || /mmproj/i.test(n)) continue
    const up = n.toUpperCase()
    const model = sizes.find((s) => up.includes(s))
    if (!model) continue
    const family = /swift/i.test(n) ? 'swift' : /coder/i.test(n) ? 'coder' : /^UD-|Q8_0/.test(model) ? 'unsloth' : /NVFP4/.test(model) ? 'nvfp4' : 'qwen'
    return { family, model }
  }
  return undefined
}
