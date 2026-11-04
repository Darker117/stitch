// Every device lending its hardware to Stitch (Settings → Computers → Devices): a Raspberry Pi, a Linux box, a Mac,
// another Windows machine without Stitch, a phone or a tablet. Each runs the Stitch Worker (resources/worker), which
// links to this PC over the LAN / Tailscale with a token of its own and lends:
// - **pooled memory** — llama.cpp's rpc-server at this PC's exact build (RPC has to match), so a text model too big
//   for this PC's GPUs and RAM can take layers onto it (`slow` devices come last: a layer on a Pi's CPU over Wi-Fi is
//   far slower than this PC's own RAM);
// - **whole jobs** — a text model of its own run by llama-server, for parallel work (subagents, workflow agents).
// Nothing on it listens on the network: its services stay on its loopback and this PC reaches them through pipes
// the worker opens to it. Pure.

export type PoolKind = 'pi' | 'linux' | 'mac' | 'windows' | 'phone' | 'tablet' | 'other'
export type PoolPlatform = 'linux' | 'darwin' | 'win32' | 'android' | 'ios'

/** What the worker reports about its device. */
export interface PoolInfo {
  name: string
  platform: PoolPlatform
  arch: string
  /** A board's own name (/proc/device-tree/model: "Raspberry Pi 5 Model B Rev 1.0"), a Mac's model… */
  model?: string
  cpu: { name: string; cores: number }
  /** Bytes. */
  ram: { total: number; free: number }
  /** `driver` = NVIDIA driver major version (CUDA 13 builds need 580+). */
  gpus?: { name: string; memTotal: number; memFree: number; backend: 'cuda' | 'vulkan' | 'metal' | 'rocm'; driver?: number }[]
  battery?: { level: number; charging: boolean }
  /** CPU temperature, °C. */
  tempC?: number
  /** The worker's version. */
  worker: string
  /** GGUF models it has (for whole jobs): files, or `folder`s holding a model + its projector (`vision`: pictures). */
  models?: { name: string; size: number; folder?: boolean; vision?: boolean }[]
  /** llama.cpp builds it has (tags). */
  builds?: string[]
  /** It runs a llama.cpp build of its own (`--llama-dir`): nothing is downloaded — it must be this PC's build. */
  ownBuild?: boolean
  /** The one llama.cpp build it can lend with (the Stitch phone app's, built into it): the PC loads with that build. */
  fixedBuild?: string
  /** Android's thermal status (none / light / moderate / severe / critical / emergency / shutdown). */
  thermal?: string
  /** This PC's own Wi-Fi network (remote/direct.ts) as the device remembers it: 'known' = it joins it by itself when
   *  there's no other network; otherwise why not ('unsupported', 'needs an administrator…'). */
  wifi?: string
}

/**
 * Whether a device or linked PC can take part without internet: 'ready' = it has this PC's llama.cpp build, or this PC
 * keeps a copy for it (services/llama/mirror.ts); 'needs-internet' = it would have to download it first.
 */
export type OfflineReadiness = 'ready' | 'needs-internet'

export type PoolServiceState = 'off' | 'installing' | 'starting' | 'running' | 'error'

export interface PoolService {
  state: PoolServiceState
  /** llama.cpp build (rpc) or model (llm). */
  tag?: string
  model?: string
  progress?: number
  error?: string
}

/** What it may do and when (Settings → Computers → Devices). */
export interface PoolPolicy {
  /** Lend memory to this PC's text model (llama.cpp RPC). */
  rpc: boolean
  /** Run whole jobs on its own model. */
  jobs: boolean
  /** Only while charging (devices with a battery). */
  onlyCharging: boolean
  /** Step back above this CPU temperature (°C). */
  maxTempC: number
  /** RAM it keeps for itself (GB). */
  keepGb: number
}

export const DEFAULT_POLICY: PoolPolicy = { rpc: true, jobs: true, onlyCharging: true, maxTempC: 75, keepGb: 1.5 }

export interface PoolDevice {
  id: string
  name: string
  kind: PoolKind
  pairedAt: number
  lastSeen?: number
  online: boolean
  info?: PoolInfo
  policy: PoolPolicy
  rpc?: PoolService
  llm?: PoolService
  /** It may be used right now (online, its policy met); `why` = why not. */
  available: boolean
  why?: string
  /** Holds layers of this PC's text model right now. */
  lending?: boolean
  /** The connector its own models answer as (whole jobs). */
  connectorId?: string
  /** Where it connects from. */
  address?: string
  /** Can it lend with no internet? (Unset = nothing to tell: no build in use here, or none for its platform.) */
  offline?: OfflineReadiness
  /** Its worker is older than the one this Stitch ships and can't update itself (before 1.1.0): run this once on it. */
  update?: { from: string; to: string; command: string; windows: string }
}

/** The Stitch phone app lending itself (its native service; `window.stitch.phone.lend`). */
export interface PhoneLendStatus {
  /** Its processor can run the lending build (ARMv8.2 dot products). */
  supported: boolean
  enabled: boolean
  /** The service's link to the PC. */
  state: 'linked' | 'waiting' | 'unpaired' | 'stopped'
  base?: string | null
  /** Its device id on the PC. */
  id?: string | null
  pcName?: string | null
  /** The llama.cpp build it lends with. */
  build: string
  started?: boolean
}

/** Pairing a new device: the code, how long it lasts, and the commands to run on it. */
export interface PoolPairing {
  code: string
  expiresAt: number
  /** This PC's addresses the device can reach. */
  urls: string[]
  commands: { label: string; command: string }[]
}

const GB = 1024 ** 3

/** What kind of device it is, from what it reports. */
export function poolKind(info: Pick<PoolInfo, 'platform' | 'model' | 'arch'>): PoolKind {
  if (info.platform === 'android') return /tablet|tab|pad/i.test(info.model ?? '') ? 'tablet' : 'phone'
  if (info.platform === 'ios') return /ipad/i.test(info.model ?? '') ? 'tablet' : 'phone'
  if (/raspberry pi|orange pi|rock ?pi|jetson|odroid|banana pi/i.test(info.model ?? '')) return 'pi'
  if (info.platform === 'darwin') return 'mac'
  if (info.platform === 'win32') return 'windows'
  if (info.platform === 'linux') return 'linux'
  return 'other'
}

/**
 * The llama.cpp release files a device needs (ggml-org publishes every build for every platform), picked from the
 * release's file names: its GPU's build when llama.cpp has one (+ the CUDA runtime archive CUDA builds come with —
 * CUDA 13 needs driver 580+), else the CPU build. Null = no build for it.
 */
export function poolAssets(tag: string, info: Pick<PoolInfo, 'platform' | 'arch' | 'gpus'>, names: string[]): string[] | null {
  const arm = /arm64|aarch64/i.test(info.arch)
  const x64 = /x64|x86_64|amd64/i.test(info.arch)
  const a = arm ? 'arm64' : x64 ? 'x64' : ''
  if (!a) return null
  const gpu = info.gpus?.[0]
  const has = (n: string): string | undefined => names.find((x) => x === n)
  const ext = (base: string): string | undefined => has(`${base}.tar.gz`) ?? has(`${base}.zip`)
  // CUDA builds: the newest CUDA the driver runs, with its runtime libraries.
  const cuda = (os: 'ubuntu' | 'win'): string[] | undefined => {
    const re = new RegExp(`^llama-${tag}-bin-${os}-cuda-(\\d+)\\.(\\d+)-${a}\\.(tar\\.gz|zip)$`)
    const builds = names
      .map((n) => ({ n, m: re.exec(n) }))
      .filter((x) => x.m && (Number(x.m[1]) < 13 || (gpu?.driver ?? 0) >= 580))
      .sort((p, q) => Number(q.m![1]) - Number(p.m![1]) || Number(q.m![2]) - Number(p.m![2]))
    const pick = builds[0]
    if (!pick) return undefined
    const v = `${pick.m![1]}.${pick.m![2]}`
    const rt = os === 'win' ? has(`cudart-llama-bin-win-cuda-${v}-${a}.zip`) : ext(`cudart-llama-${tag}-bin-ubuntu-cuda-${v}-${a}`)
    return rt ? [pick.n, rt] : [pick.n]
  }
  const one = (base: string): string[] | undefined => {
    const n = ext(base)
    return n ? [n] : undefined
  }
  const p = `llama-${tag}-bin`
  if (info.platform === 'darwin') return one(`${p}-macos-${a}`) ?? null
  if (info.platform === 'android') return arm ? (one(`${p}-android-arm64`) ?? null) : null
  if (info.platform === 'linux') {
    const own = gpu?.backend === 'cuda' ? cuda('ubuntu') : gpu?.backend === 'vulkan' ? one(`${p}-ubuntu-vulkan-${a}`) : gpu?.backend === 'rocm' && x64 ? one(`${p}-ubuntu-rocm-${names.map((n) => /rocm-([\d.]+)-x64/.exec(n)?.[1]).find(Boolean) ?? ''}-x64`) : undefined
    return own ?? one(`${p}-ubuntu-${a}`) ?? null
  }
  if (info.platform === 'win32') {
    const own = gpu?.backend === 'cuda' ? cuda('win') : gpu?.backend === 'vulkan' ? one(`${p}-win-vulkan-${a}`) : undefined
    return own ?? one(`${p}-win-cpu-${a}`) ?? null
  }
  return null
}

const HOT = ['severe', 'critical', 'emergency', 'shutdown']

/**
 * Whether it may be used now, and why not (its policy against what it reports). `lending` = it holds part of a model
 * already: its free memory went into that, so only its limits (battery, heat) count then.
 */
export function poolAvailable(d: Pick<PoolDevice, 'online' | 'info' | 'policy'>, lending = false): { ok: boolean; why?: string } {
  if (!d.online) return { ok: false, why: 'Offline' }
  const i = d.info
  if (!i) return { ok: false, why: 'Hasn’t said what it has yet' }
  if (d.policy.onlyCharging && i.battery && !i.battery.charging) return { ok: false, why: `On battery (${Math.round(i.battery.level * 100)}%) — it lends only while charging` }
  if (i.thermal && HOT.includes(i.thermal)) return { ok: false, why: `Too warm (it says it’s overheating)` }
  if (i.tempC !== undefined && i.tempC >= d.policy.maxTempC) return { ok: false, why: `Too warm (${Math.round(i.tempC)} °C)` }
  if (!lending && poolRam(d) < 0.5 * GB) return { ok: false, why: 'Almost no free memory' }
  return { ok: true }
}

/** Memory it can lend (bytes): free RAM (or its GPU's) less what it keeps for itself. */
export function poolRam(d: Pick<PoolDevice, 'info' | 'policy'>): number {
  const i = d.info
  if (!i) return 0
  const g = i.gpus?.[0]
  const free = g ? g.memFree : i.ram.free
  return Math.max(0, free - (g ? 0.25 * GB : d.policy.keepGb * GB))
}

/** Its hardware in a few words ("Raspberry Pi 5 · 4 cores · 8 GB"). */
export function poolSummary(i: PoolInfo | undefined): string {
  if (!i) return 'Waiting for it to report'
  const gb = (b: number): string => `${Math.round((b / GB) * 10) / 10} GB`
  return [i.model ?? i.cpu.name, `${i.cpu.cores} cores`, `${gb(i.ram.total)} RAM`, ...(i.gpus?.length ? [i.gpus.map((g) => `${g.name} ${gb(g.memTotal)}`).join(', ')] : [])].join(' · ')
}
