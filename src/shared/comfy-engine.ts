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
export const COMFY_ENGINE_GB = { cuda: 7, cpu: 2 }

export interface ComfyEngineInstalled {
  version: string
  commit?: string
  /** Code folder, relative to the engine folder (`app/0.42.1`). */
  dir: string
  python?: string
  torch?: string
  cuda?: string | null
  variant: 'cu128' | 'cpu'
  installedAt: number
  /** The version before the last update (Use previous version). */
  previous?: { version: string; dir: string }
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
  expose: ComfyExposeStatus
  /** The PC has an NVIDIA GPU (CUDA PyTorch), else ComfyUI runs on the CPU. */
  gpu: boolean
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
