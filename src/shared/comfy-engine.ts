// ComfyUI built into Stitch (`services/comfy/engine.ts`, `npm run comfyui`): its code ships in the installer; the first
// setup gives it a Python of its own (uv, PyTorch for the PC's GPU, ComfyUI's requirements + ComfyUI Manager) in its
// engine folder, and from then Stitch runs it — no Stability Matrix or other app needed. A ComfyUI the user already has
// can still be used instead (`ComfyEngineSettings.use 'external'`).

/** What Stitch keeps about its ComfyUI (Settings → GPUs → ComfyUI, the setup intro). */
export interface ComfyEngineSettings {
  /** Engine folder (unset = `~/.stitch/comfyui`, shared by every Stitch profile on this PC). */
  dir?: string
  /** Which ComfyUI Stitch runs: its own (default once installed) or the one in `comfyDir` / Stability Matrix. */
  use?: 'bundled' | 'external'
  /** Start it with Stitch (default on for the built-in one). Stopping it by hand keeps it stopped until it's needed. */
  autoStart?: boolean
  /** Install new ComfyUI releases by themselves (checked every 6 h; default off — Update in Settings does it by hand). */
  autoUpdate?: boolean
  /** Make it reachable for other apps (Krita AI, SillyTavern, a browser…) at one address. */
  expose?: ComfyExposeSettings
  /** Set it up at start until it's there (the setup intro asked for it; a setup cut short by quitting carries on). */
  install?: boolean
}

export interface ComfyExposeSettings {
  on?: boolean
  /** 'local' = this PC only (127.0.0.1); 'lan' = this PC's network (private / Tailscale addresses only). */
  host?: 'local' | 'lan'
  /** Default 8188 — the port apps expect ComfyUI on. */
  port?: number
  /** Web pages allowed to call it from a browser: '' = none but its own, '*' = any, else origins separated by commas. */
  cors?: string
  /** Which of Stitch's ComfyUIs answers (a connector id); unset = the first running one on this PC. */
  target?: string
}

export const COMFY_EXPOSE_PORT = 8188

/** Rough size of a fresh install (Python + PyTorch + requirements), for the setup intro and the install card. */
export const COMFY_ENGINE_GB = { cuda: 7, rocm: 6, cpu: 2 }

/** AMD's own package index: PyTorch for ROCm on Windows, with each chip's kernels as an extra (`torch[device-gfx1151]`). */
export const ROCM_INDEX = 'https://stable.repo.amd.com/rocm/whl-next/'

export interface ComfyEngineInstalled {
  version: string
  commit?: string
  /** Code folder, relative to the engine folder (`app/0.42.1`). */
  dir: string
  python?: string
  torch?: string
  cuda?: string | null
  /** AMD: the ROCm runtime PyTorch was built for. */
  hip?: string | null
  variant: TorchVariant
  /** AMD: the chips its kernels are for, as pip extras ("device-gfx1151"). */
  extras?: string
  /** PyTorch ran a tensor on the GPU when it was last checked; false = ComfyUI runs on the processor until it does. */
  gpuSeen?: boolean
  /** The cards PyTorch listed then. */
  devices?: string[]
  /** Bytes PyTorch counted on each of them (a card that shares the PC's memory: its own plus what it could borrow). */
  deviceMem?: number[]
  /** AMD cards that share the PC's memory: how much of their own memory one PyTorch program gets (the own-memory check). */
  ownRoom?: import('./gpus').TorchRoomCheck[]
  installedAt: number
  /** The version before the last update (Use previous version). */
  previous?: { version: string; dir: string }
  /** The PyTorch before the last PyTorch update (Use the PyTorch before). */
  torchBefore?: TorchBuild
}

/** Which PyTorch build: the CPU's, the CUDA version of its index on download.pytorch.org, or AMD's for ROCm. */
export type TorchVariant = 'cpu' | `cu${number}` | 'rocm'

/** One set of PyTorch packages that belong together. */
export interface TorchBuild {
  torch: string
  torchvision: string
  torchaudio: string
  variant: TorchVariant
  /** ROCm: the chips' kernels that go with it ("device-gfx1151", "device-gfx1152,device-gfx1153", "device-all"). */
  extras?: string
}

/** The newest PyTorch for this PC, and whether it's newer than the one installed. */
export interface ComfyTorchUpdate {
  /** "2.15.0+cu134" */
  latest?: string
  available?: boolean
  checkedAt?: number
  error?: string
  /** A build that failed to install or to pass its checks — not offered again by itself. */
  failed?: { version: string; error: string }
}

export interface ComfyEngineActivity {
  label: string
  step: number
  steps: number
  stepNames: string[]
  /** 0..1 when the step can tell. */
  progress?: number
}

export interface ComfyUpdateInfo {
  latest?: string
  available?: boolean
  checkedAt?: number
  url?: string
  notes?: string
  publishedAt?: string
  error?: string
  /** A release that failed to install or to pass its checks — not offered again by itself. */
  failed?: { version: string; error: string }
}

export interface ComfyExposeStatus {
  on: boolean
  /** Addresses other apps can use. */
  urls: string[]
  /** The ComfyUI it forwards to now. */
  target?: { id: string; name: string; url: string }
  error?: string
}

export interface ComfyEngineStatus {
  /** The ComfyUI version shipped with this Stitch (none in a dev checkout without `npm run comfyui`). */
  bundled?: string
  /** Engine folder. */
  root: string
  installed?: ComfyEngineInstalled
  /** Stitch runs its own ComfyUI (installed and not switched to another one). */
  inUse: boolean
  /** Another ComfyUI on this PC (Settings' ComfyUI folder or Stability Matrix's). */
  external?: string
  busy?: 'installing' | 'updating' | 'removing'
  activity?: ComfyEngineActivity
  error?: string
  log: string[]
  update: ComfyUpdateInfo
  torch: ComfyTorchUpdate
  expose: ComfyExposeStatus
  /** The PC has a GPU ComfyUI runs on (NVIDIA: CUDA PyTorch; AMD: ROCm PyTorch), else it runs on the CPU. */
  gpu: boolean
  /** Which: 'cuda', 'rocm' or 'none'. */
  backend?: 'cuda' | 'rocm' | 'none'
}

/** A place the engine can go (setup intro, Settings): a drive with its free space. */
export interface ComfyEnginePlace {
  dir: string
  drive: string
  freeGb: number
  /** The engine is already there. */
  exists?: boolean
  /** The default place. */
  suggested?: boolean
}

/** "0.42.1" < "0.43.0": numeric compare of dotted versions (anything else sorts as 0). */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split(/[.+-]/).map((n) => parseInt(n, 10) || 0)
  const pb = b.replace(/^v/, '').split(/[.+-]/).map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d
  }
  return 0
}

/**
 * ComfyUI's fast GPU kernels (Comfy Kitchen: int8, FP8 and NVFP4 models, flash attention) are on only with PyTorch for
 * CUDA 13 or newer — it refuses them on older builds and falls back to plain PyTorch. Measured on an RTX 4080: YuE2's
 * tokens 23 → 193 a second, a Krea 2 Turbo step 2.56 → 0.67 s.
 */
export function hasFastKernels(cuda: string | null | undefined): boolean {
  return Number(/^(\d+)\./.exec(cuda ?? '')?.[1] ?? 0) >= 13
}

/** The oldest GPUs CUDA 13 runs on: compute capability 7.5, the RTX 20 series. */
const CUDA13_COMPUTE = 7.5

/** The driver's CUDA version from `nvidia-smi`'s header ("CUDA Version: 13.4", newer drivers "CUDA UMD Version: 13.4"). */
export function driverCudaOf(smiText: string): string | undefined {
  return /CUDA(?:\s+UMD)?\s+Version:\s*(\d+\.\d+)/i.exec(smiText)?.[1]
}

/** PyTorch's CUDA indexes this PC can run, best first: a 13.4 driver → cu134 … cu130; an older driver or GPU → cu128. */
export function torchVariantsFor(driverCuda: string | undefined, minCompute: number): TorchVariant[] {
  const [major, minor] = (driverCuda ?? '').split('.').map((n) => parseInt(n, 10))
  if (!(major >= 13) || minCompute < CUDA13_COMPUTE) return ['cu128']
  const out: TorchVariant[] = []
  for (let a = major; a >= 13; a--) for (let b = a === major ? Math.min(minor || 0, 9) : 9; b >= 0; b--) out.push(`cu${a}${b}` as TorchVariant)
  return [...out, 'cu128']
}

/** What a PyTorch version string says about its build: "2.15.0+cu134" → cu134, "2.15.0+rocm10.2.0" → rocm, no tag → the CPU's. */
export function torchVariantOf(torch: string | undefined): TorchVariant {
  if (/\+rocm/i.test(torch ?? '')) return 'rocm'
  return (/\+(cu\d+)/.exec(torch ?? '')?.[1] as TorchVariant | undefined) ?? 'cpu'
}

/** "2.15.0+rocm10.2.0" → "10.2.0". */
export function rocmOf(torch: string | undefined): string | undefined {
  return /\+rocm([\d.]+)/i.exec(torch ?? '')?.[1]
}

/** "2.15.0+cu134" → "PyTorch 2.15.0 · CUDA 13.4"; "2.15.0+rocm10.2.0" → "PyTorch 2.15.0 · ROCm 10.2". */
export function torchLabel(torch: string | undefined): string {
  const v = torchVariantOf(torch)
  const base = `PyTorch ${(torch ?? '').replace(/\+.*/, '')}`
  if (v === 'cpu') return `${base} · CPU`
  if (v === 'rocm') return `${base} · ROCm ${(rocmOf(torch) ?? '').split('.').slice(0, 2).join('.')}`
  const n = v.slice(2)
  return `${base} · CUDA ${n.slice(0, -1)}.${n.slice(-1)}`
}

/** "2.15.0+cu134" against "2.11.0+cu128": the version first, then the CUDA (or ROCm) build; > 0 = `a` is newer. */
export function compareTorch(a: string, b: string): number {
  const base = compareVersions(a.replace(/\+.*/, ''), b.replace(/\+.*/, ''))
  if (base) return base
  const [ra, rb] = [rocmOf(a), rocmOf(b)]
  if (ra && rb) return compareVersions(ra, rb)
  return parseInt(torchVariantOf(a).slice(2), 10) - parseInt(torchVariantOf(b).slice(2), 10) || 0
}

/** What a PyTorch build runs on: the processor, NVIDIA's CUDA or AMD's ROCm. */
export function torchKind(torch: string | undefined): 'cpu' | 'cuda' | 'rocm' {
  const v = torchVariantOf(torch)
  return v === 'cpu' || v === 'rocm' ? v : 'cuda'
}

/**
 * `want` (what this PC should run now) replaces `have`: a newer build of the same kind, or a GPU build of another kind
 * (AMD's over the processor's on a PC whose ComfyUI was set up before Stitch knew AMD cards). Never the processor's
 * build over a GPU one — a card that's away for a while (an external one) comes back.
 */
export function torchBetter(want: string, have: string | undefined): boolean {
  if (!have) return true
  const [kw, kh] = [torchKind(want), torchKind(have)]
  if (kw !== kh) return kw !== 'cpu'
  return compareTorch(want, have) > 0
}

/** What `uv pip install --dry-run` says it would install: " + torch==2.15.0+cu134" → that version per package. */
export function uvPlanOf(output: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of output.matchAll(/^\s*\+\s*([A-Za-z0-9._-]+)==(\S+)\s*$/gm)) out[m[1].toLowerCase()] = m[2]
  return out
}

/** Where the expose proxy may be reached from on the LAN: loopback, private ranges, link-local, Tailscale's CGNAT range. */
export function isPrivateAddress(ip: string): boolean {
  const a = ip.replace(/^::ffff:/i, '')
  if (a === '::1' || a === '127.0.0.1' || a.startsWith('127.')) return true
  if (/^fe80:/i.test(a) || /^f[cd][0-9a-f]{2}:/i.test(a)) return true
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a)
  if (!m) return false
  const [x, y] = [Number(m[1]), Number(m[2])]
  return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127)
}
