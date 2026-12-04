// Stitch-managed llama.cpp builds: the official Windows builds from ggml-org/llama.cpp GitHub
// releases, downloaded on demand (llama zip + matching cudart zip for CUDA), checked against the
// SHA-256 digests GitHub publishes for each asset, and unpacked to <userData>/bin/llama.cpp/<tag>-<flavor>/.
//
// Flavors: CUDA 12.4, CUDA 13 (needed for Blackwell / RTX 50, driver 580+), Vulkan (any GPU), ROCm (AMD's own, for
// the Radeon cards it runs — its zip brings the HIP runtime, and Stitch fetches AMD's math libraries it also needs:
// ./rocm.ts) and CPU. 'auto' picks CUDA 13 / CUDA 12 on NVIDIA, Vulkan on other GPUs, CPU without a GPU.
//
// current.json names the build in use. An update lands in next.json and is tried on the next load;
// it replaces current.json only once a model has loaded with it (index.ts), so a broken build never
// strands the engine. A node installs exactly the tag its main runs so the RPC protocol matches.
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { ROCM_INDEX } from '@shared/comfy-engine'
import type { LlamaBuild, LlamaRuntime } from '@shared/llama'
import type { LlamaFlavorSetting } from '@shared/types'
import { gpuStats, otherAdapters } from '../../gpus'
import { emit } from '../../ipc'
import { pretendOffline } from '../../online'
import { getSettings } from '../../settings'
import { fetchRocmRuntime, pruneRocm, rocmBin, rocmReady, rocmVersionOfZip, withPath } from './rocm'

const run = promisify(execFile)
const API = 'https://api.github.com/repos/ggml-org/llama.cpp'
const UA = 'Stitch (+desktop)'
const RELEASES = 'https://github.com/ggml-org/llama.cpp/releases'

export type LlamaFlavor = 'cuda12' | 'cuda13' | 'vulkan' | 'rocm' | 'cpu'
const BUILD_RE = /^(b\d+)-(cuda12|cuda13|vulkan|rocm|cpu)$/

export interface LlamaInstall {
  tag: string
  flavor: LlamaFlavor
  dir: string
}

interface Next extends LlamaInstall {
  failed?: string
}

/** Written into each build folder. */
interface BuildInfo {
  tag: string
  flavor: LlamaFlavor
  installedAt: number
  /** The CUDA runtime zip it came with (reused by later builds with the same one). */
  cudart?: { name: string; digest?: string; files: string[] }
  /** The ROCm a ROCm build was made for ("10.0"): AMD's libraries of that version go on its PATH (./rocm.ts). */
  rocm?: string
}

export interface Asset {
  name: string
  size: number
  digest?: string
  browser_download_url: string
}

export interface Release {
  tag_name: string
  draft: boolean
  prerelease: boolean
  published_at?: string
  html_url?: string
  assets: Asset[]
}

export const llamaRoot = (): string => join(app.getPath('userData'), 'bin', 'llama.cpp')
const marker = (): string => join(llamaRoot(), 'current.json')
const nextMarker = (): string => join(llamaRoot(), 'next.json')
const arch = (): 'x64' | 'arm64' => (process.arch === 'arm64' ? 'arm64' : 'x64')

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

/** The build in use (llama-server + rpc-server present); with `tag`, any complete build of that tag. */
export function installedLlama(tag?: string): LlamaInstall | undefined {
  const cur = readJson<LlamaInstall>(marker())
  if (cur && (!tag || cur.tag === tag) && complete(cur.dir)) return cur
  // No (valid) marker: the newest complete build on disk. A node may hold several tags (one per
  // main version); with `tag`, look for that one.
  return tag ? listBuilds().find((b) => b.tag === tag) : listBuilds()[0]
}

/** A downloaded update waiting for its first load (unset when none, or when it failed). */
export function nextLlama(): LlamaInstall | undefined {
  const n = readJson<Next>(nextMarker())
  if (!n || n.failed || !complete(n.dir)) return undefined
  return { tag: n.tag, flavor: n.flavor, dir: n.dir }
}

/** The update loaded a model: it becomes the build in use; old builds beyond one fallback go. */
export function promoteNext(inst: LlamaInstall): void {
  writeFileSync(marker(), JSON.stringify(inst, null, 2))
  rmSync(nextMarker(), { force: true })
  prune(inst.dir)
  changed()
}

/** The update couldn't load a model that the current build loads: keep it aside, marked. */
export function failNext(error: string): void {
  const n = readJson<Next>(nextMarker())
  if (!n) return
  writeFileSync(nextMarker(), JSON.stringify({ ...n, failed: error.slice(0, 300) }, null, 2))
  changed()
}

/** Every complete build on disk, newest first. */
export function listLlamaBuilds(): LlamaInstall[] {
  return listBuilds()
}

function listBuilds(): LlamaInstall[] {
  try {
    return readdirSync(llamaRoot(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && BUILD_RE.test(e.name))
      .map((e) => {
        const m = BUILD_RE.exec(e.name)!
        const dir = findBinDir(join(llamaRoot(), e.name)) ?? join(llamaRoot(), e.name)
        return { tag: m[1], flavor: m[2] as LlamaFlavor, dir }
      })
      .filter((b) => complete(b.dir))
      .sort((a, b) => Number(b.tag.slice(1)) - Number(a.tag.slice(1)))
  } catch {
    return []
  }
}

function complete(dir: string): boolean {
  return existsSync(join(dir, exe('llama-server'))) && !!rpcServer(dir)
}

export const exe = (name: string): string => (process.platform === 'win32' ? `${name}.exe` : name)

/** The RPC server binary (`ggml-rpc-server` in current builds, `rpc-server` in older ones). */
export function rpcServer(dir: string): string | undefined {
  return ['ggml-rpc-server', 'rpc-server'].map((n) => join(dir, exe(n))).find((p) => existsSync(p))
}

// ─── Flavors ─────────────────────────────────────────────────────────────────

interface GpuSupport {
  nvidia: boolean
  /** Newest compute capability (12 = Blackwell). */
  compute: number
  driver: number
  /** Non-NVIDIA GPUs Windows reports (AMD, Intel Arc…). */
  others: string[]
  /** AMD cards ROCm runs (`@shared/gpus`), when the PC has no NVIDIA one. */
  amd: string[]
}

let support: Promise<GpuSupport> | null = null

function gpuSupport(): Promise<GpuSupport> {
  support ??= (async () => {
    const out: GpuSupport = { nvidia: false, compute: 0, driver: 0, others: [], amd: [] }
    const listed = await gpuStats().catch(() => [])
    if (listed.some((g) => (g.vendor ?? 'nvidia') === 'nvidia')) {
      try {
        const { stdout } = await run('nvidia-smi', ['--query-gpu=compute_cap,driver_version', '--format=csv,noheader'], { windowsHide: true, timeout: 8000 })
        const rows = stdout.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(',').map((s) => s.trim()))
        if (rows.length) {
          out.nvidia = true
          out.compute = Math.max(...rows.map((r) => Number(r[0]) || 0))
          out.driver = Number((rows[0][1] ?? '0').split('.')[0])
        }
      } catch {
        /* no NVIDIA driver */
      }
    }
    out.amd = listed.filter((g) => g.vendor === 'amd').map((g) => g.name)
    out.others = [...out.amd, ...(await otherAdapters().catch(() => [])).map((a) => a.name)]
    return out
  })()
  return support
}

/** Which build fits this PC's GPUs and driver ('auto'). */
export async function pickFlavor(): Promise<LlamaFlavor> {
  const s = await gpuSupport()
  if (s.nvidia) return s.compute >= 12 && s.driver >= 580 ? 'cuda13' : 'cuda12'
  // AMD / Intel Arc: Vulkan — it runs every card, and on Radeon it usually writes fastest (ROCm, AMD's own, often reads
  // long prompts faster: a choice in Settings). Integrated Intel graphics alone: CPU is as fast and safer.
  return s.others.some((n) => /radeon|amd|arc/i.test(n)) ? 'vulkan' : 'cpu'
}

/** The flavor the settings ask for, falling back to 'auto' when this PC can't run it. */
export async function wantedFlavor(): Promise<LlamaFlavor> {
  const f = getSettings().llama.flavor ?? 'auto'
  if (f !== 'auto') {
    const opt = (await flavorOptions()).find((o) => o.value === f)
    if (opt?.ok) return f
  }
  return pickFlavor()
}

async function flavorOptions(): Promise<LlamaRuntime['flavors']> {
  const s = await gpuSupport()
  const x64 = arch() === 'x64'
  const auto = await pickFlavor()
  const label: Record<LlamaFlavor, string> = { cuda13: 'CUDA 13', cuda12: 'CUDA 12', vulkan: 'Vulkan', rocm: 'ROCm', cpu: 'CPU' }
  const radeon = s.amd.length > 0
  return [
    { value: 'auto', label: `Automatic (${label[auto]})`, ok: true },
    {
      value: 'cuda13',
      label: 'CUDA 13',
      ok: s.nvidia && s.driver >= 580,
      note: !s.nvidia ? 'Needs an NVIDIA GPU' : s.driver < 580 ? `Needs NVIDIA driver 580 or newer (you have ${s.driver})` : 'Fastest on RTX 50 (Blackwell) and newer drivers'
    },
    {
      value: 'cuda12',
      label: 'CUDA 12',
      ok: s.nvidia && x64 && s.compute < 12,
      note: !s.nvidia ? 'Needs an NVIDIA GPU' : !x64 ? 'Not built for ARM' : s.compute >= 12 ? 'Can’t run RTX 50-series GPUs — use CUDA 13' : 'Widest NVIDIA driver support'
    },
    {
      value: 'vulkan',
      label: 'Vulkan',
      ok: x64 && (s.nvidia || s.others.length > 0),
      note: !x64 ? 'Not built for ARM' : radeon ? 'Any GPU — on Radeon it writes as fast as ROCm and loads quicker' : 'Any GPU (AMD, Intel, NVIDIA) — usually slower than CUDA on NVIDIA'
    },
    {
      value: 'rocm',
      label: 'ROCm',
      ok: x64 && radeon,
      note: !x64 ? 'Not built for ARM' : radeon ? 'AMD’s own — reads long prompts faster than Vulkan (a bigger download)' : s.nvidia ? 'For AMD Radeon cards' : 'Needs a Radeon RX 6000 or newer, or Ryzen AI graphics'
    },
    { value: 'cpu', label: 'CPU', ok: true, note: 'No GPU offload' }
  ]
}

// ─── GitHub releases ─────────────────────────────────────────────────────────

function assetsFor(r: Release, flavor: LlamaFlavor, a: 'x64' | 'arm64' = arch()): Asset[] | null {
  const tag = r.tag_name
  if (flavor === 'cpu' || flavor === 'vulkan') {
    const x = r.assets.find((y) => y.name === `llama-${tag}-bin-win-${flavor}-${a}.zip`)
    return x ? [x] : null
  }
  if (flavor === 'rocm') {
    // "llama-b12973-bin-win-rocm-10.0-x64.zip" (the newest ROCm it was built for); older tags called it hip-radeon.
    const re = new RegExp(`^llama-${tag}-bin-win-rocm-(\\d+)\\.(\\d+)-${a}\\.zip$`)
    const hit = r.assets.map((x) => ({ x, m: re.exec(x.name) })).filter((y) => y.m).sort((p, q) => Number(q.m![1]) * 100 + Number(q.m![2]) - (Number(p.m![1]) * 100 + Number(p.m![2])))[0]
    const x = hit?.x ?? r.assets.find((y) => y.name === `llama-${tag}-bin-win-hip-radeon-${a}.zip`)
    return x ? [x] : null
  }
  const major = flavor === 'cuda13' ? '13' : '12'
  const re = new RegExp(`^llama-${tag}-bin-win-cuda-(${major}\\.\\d+)-${a}\\.zip$`)
  const main = r.assets.map((x) => ({ x, m: re.exec(x.name) })).filter((y) => y.m).sort((p, q) => Number(q.m![1].split('.')[1]) - Number(p.m![1].split('.')[1]))[0]
  if (!main) return null
  const rt = r.assets.find((x) => x.name === `cudart-llama-bin-win-cuda-${main.m![1]}-${a}.zip`)
  return rt ? [main.x, rt] : null
}

/** Dev builds can act as if the internet were gone (STITCH_OFFLINE=1): GitHub is never asked then. */
function offlineCheck(): void {
  if (pretendOffline()) throw new Error('No internet (STITCH_OFFLINE)')
}

async function gh<T>(path: string): Promise<T> {
  offlineCheck()
  const res = await fetch(`${API}${path}`, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20_000) })
  if (res.status === 403 || res.status === 429) throw new Error('GitHub is rate-limiting requests — try again in a few minutes.')
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for llama.cpp releases`)
  return (await res.json()) as T
}

// ─── Releases, remembered (so the files a build needs are known without internet) ───

const releasesDir = (): string => join(llamaRoot(), 'releases')
const releaseFile = (tag: string): string => join(releasesDir(), `${tag}.json`)
const TAG_RE = /^b\d{1,8}$/

/** Only what installing needs: the files, their sizes and digests. */
function trimRelease(r: Release): Release {
  return {
    tag_name: r.tag_name,
    draft: !!r.draft,
    prerelease: !!r.prerelease,
    published_at: r.published_at,
    html_url: r.html_url,
    assets: (r.assets ?? []).map((a) => ({ name: a.name, size: a.size, digest: a.digest, browser_download_url: a.browser_download_url }))
  }
}

/** A release as remembered here (undefined = never seen). */
export function savedRelease(tag: string): Release | undefined {
  return TAG_RE.test(tag) ? readJson<Release>(releaseFile(tag)) : undefined
}

/**
 * Remember a release another Stitch sent (a linked PC gets its main's, so it installs the same build with no
 * internet). Checked: the tag, file names that look like llama.cpp's, sizes, SHA-256 digests.
 */
export function saveRelease(tag: string, r: unknown): void {
  const x = r as Partial<Release> | null
  if (!TAG_RE.test(tag) || !x || x.tag_name !== tag || !Array.isArray(x.assets) || x.assets.length > 200) throw new Error('Bad llama.cpp release')
  const assets = x.assets.map((a) => {
    if (!a || typeof a.name !== 'string' || !/^[\w.+-]{1,120}$/.test(a.name) || !Number.isSafeInteger(a.size) || a.size < 0) throw new Error('Bad llama.cpp release file')
    if (a.digest !== undefined && !/^sha256:[0-9a-f]{64}$/i.test(String(a.digest))) throw new Error('Bad llama.cpp release digest')
    const url = String(a.browser_download_url ?? '')
    if (url && !url.startsWith(`${RELEASES}/download/`)) throw new Error('Bad llama.cpp release url')
    return { name: a.name, size: a.size, digest: a.digest, browser_download_url: url }
  })
  mkdirSync(releasesDir(), { recursive: true })
  writeFileSync(releaseFile(tag), JSON.stringify({ tag_name: tag, draft: false, prerelease: false, assets }))
}

const releaseFetches = new Map<string, Promise<Release>>()

/** A release by tag: GitHub's answer when it's reachable (remembered), else the one remembered here. */
export function releaseByTag(tag: string): Promise<Release> {
  let p = releaseFetches.get(tag)
  if (!p) {
    p = gh<Release>(`/releases/tags/${encodeURIComponent(tag)}`).then(
      (r) => {
        const t = trimRelease(r)
        try {
          mkdirSync(releasesDir(), { recursive: true })
          writeFileSync(releaseFile(tag), JSON.stringify(t))
        } catch {
          /* read-only: fine */
        }
        return t
      },
      (err: Error) => {
        releaseFetches.delete(tag)
        const saved = savedRelease(tag)
        if (saved) return saved
        throw new Error(`Couldn't get llama.cpp ${tag}'s file list (${err.message}) — it's fetched once, then works without internet`)
      }
    )
    releaseFetches.set(tag, p)
  }
  return p
}

const sha256Of = (a: Asset): string | undefined => (a.digest?.startsWith('sha256:') ? a.digest.slice(7).toLowerCase() : undefined)

/** A release's files (name, url, SHA-256, size): devices lending to this PC fetch the same build for their platform (services/pool). */
export async function llamaReleaseFiles(tag: string): Promise<{ name: string; url: string; sha256?: string; size: number }[]> {
  const r = await releaseByTag(tag)
  return r.assets.map((a) => ({ name: a.name, url: a.browser_download_url, sha256: sha256Of(a), size: a.size }))
}

/** The Windows files a build of `flavor` takes (CUDA 13 falls back to 12 on older tags), as in findRelease. */
export function windowsAssets(r: Release, flavor: LlamaFlavor, a: 'x64' | 'arm64' = arch()): { assets: Asset[]; flavor: LlamaFlavor } | null {
  // An older tag without this build: CUDA 13 → 12, ROCm → Vulkan keeps a PC able to join.
  for (const f of flavor === 'cuda13' ? (['cuda13', 'cuda12'] as LlamaFlavor[]) : flavor === 'rocm' ? (['rocm', 'vulkan'] as LlamaFlavor[]) : [flavor]) {
    const assets = assetsFor(r, f, a)
    if (assets) return { assets, flavor: f }
  }
  return null
}

/** What a linked PC needs to run a main's build: whether it has it, its flavor and the CUDA runtimes it can reuse. */
export interface LlamaNeed {
  have: boolean
  flavor: LlamaFlavor
  arch: 'x64' | 'arm64'
  cudart: { name: string; digest?: string }[]
  online: boolean
}

export async function llamaNeed(tag: string, online: boolean): Promise<LlamaNeed> {
  const cudart: LlamaNeed['cudart'] = []
  for (const b of listBuilds()) {
    const c = readJson<BuildInfo>(join(b.dir, 'stitch-build.json'))?.cudart
    if (c && c.files.length && c.files.every((f) => existsSync(join(b.dir, f))) && !cudart.some((x) => x.name === c.name)) cudart.push({ name: c.name, digest: c.digest })
  }
  return { have: !!installedLlama(tag), flavor: await wantedFlavor(), arch: arch(), cudart, online }
}

/** Where a file pushed by the main lands: the folder install() takes its zips from. */
export function pushedBuildFile(name: string): string {
  if (!/^[\w.+-]{1,120}\.zip$/.test(name)) throw new Error('Bad file name')
  return join(llamaRoot(), 'download', name)
}

/** Builds kept beside the one in use for devices that lend with one build only (services/llama/mirror.ts). */
let keepTags: () => string[] = () => []
export function setLlamaKeepTags(fn: () => string[]): void {
  keepTags = fn
}

/** The zips of a build this PC installed: kept for linked PCs with the same flavor when they may need them. */
let zipKeeper: ((tag: string, file: string) => boolean) | undefined
export function setLlamaZipKeeper(fn: (tag: string, file: string) => boolean): void {
  zipKeeper = fn
}

/** The release to install: an exact tag, or the newest build that has this flavor. */
async function findRelease(flavor: LlamaFlavor, tag?: string): Promise<{ release: Release; assets: Asset[]; flavor: LlamaFlavor }> {
  if (tag) {
    const r = await releaseByTag(tag)
    // Older tags may lack a flavor: CUDA 13 → CUDA 12 → CPU keeps a node able to join.
    const hit = windowsAssets(r, flavor)
    if (hit) return { release: r, assets: hit.assets, flavor: hit.flavor }
    throw new Error(`llama.cpp ${tag} has no Windows ${flavor} build`)
  }
  // "latest" is a source-only release; the binaries live on the bNNNNN build tags.
  const list = await gh<Release[]>('/releases?per_page=20')
  for (const r of list) {
    if (r.draft || !/^b\d+$/.test(r.tag_name)) continue
    const assets = assetsFor(r, flavor)
    if (assets) return { release: r, assets, flavor }
  }
  throw new Error('No llama.cpp release with a Windows build was found')
}

// ─── Runtime state (Settings → Text engine → Runtime) ────────────────────────

let latest: { tag: string; publishedAt?: string; url: string; flavor: LlamaFlavor } | undefined
let checkedAt: number | undefined
let checkError: string | undefined
let downloading: LlamaRuntime['downloading']
let checking: Promise<void> | null = null

function changed(): void {
  void runtimeInfo()
    .then((r) => emit('llama:runtime', r))
    .catch(() => {})
}

/** When GitHub was last asked (unset = not this session). */
export const lastLlamaCheck = (): number | undefined => checkedAt

/** Ask GitHub for the newest build of the chosen flavor. */
export function checkLlamaUpdates(): Promise<void> {
  checking ??= (async () => {
    try {
      const flavor = await wantedFlavor()
      const { release } = await findRelease(flavor)
      latest = { tag: release.tag_name, publishedAt: release.published_at, url: release.html_url ?? `${RELEASES}/tag/${release.tag_name}`, flavor }
      checkError = undefined
    } catch (err) {
      checkError = err instanceof Error ? err.message : String(err)
    } finally {
      checkedAt = Date.now()
      checking = null
      changed()
    }
  })()
  return checking
}

function dirSize(dir: string): number {
  let n = 0
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      n += e.isDirectory() ? dirSize(p) : statSync(p).size
    }
  } catch {
    /* gone */
  }
  return n
}

const sizes = new Map<string, number>()

export async function runtimeInfo(): Promise<LlamaRuntime> {
  const cur = installedLlama()
  const nx = readJson<Next>(nextMarker())
  const builds: LlamaBuild[] = listBuilds().map((b) => {
    const id = `${b.tag}-${b.flavor}`
    if (!sizes.has(id)) sizes.set(id, dirSize(join(llamaRoot(), id)))
    return {
      id,
      tag: b.tag,
      flavor: b.flavor,
      size: sizes.get(id),
      current: !!cur && cur.dir === b.dir,
      next: !!nx && nx.dir === b.dir && !nx.failed,
      failed: nx && nx.dir === b.dir ? nx.failed : undefined
    }
  })
  const flavor = getSettings().llama.flavor ?? 'auto'
  const want = await wantedFlavor()
  const newest = [cur, nx && !nx.failed ? nx : undefined].filter((b): b is LlamaInstall => !!b && b.flavor === want).map((b) => Number(b.tag.slice(1)))
  const have = newest.length ? Math.max(...newest) : 0
  return {
    platform: process.platform,
    builds,
    flavor,
    auto: await pickFlavor(),
    flavors: await flavorOptions(),
    latest: latest && latest.flavor === want ? { tag: latest.tag, publishedAt: latest.publishedAt, url: latest.url } : undefined,
    checkedAt,
    checkError,
    downloading,
    updateAvailable: !!latest && latest.flavor === want && Number(latest.tag.slice(1)) > have,
    autoUpdate: !!getSettings().llama.autoUpdate
  }
}

/** Download the newest build for the chosen flavor; it's tried on the next load. */
export async function updateLlama(): Promise<void> {
  if (process.platform !== 'win32') throw new Error('Stitch installs llama.cpp on Windows only.')
  const flavor = await wantedFlavor()
  const { release } = await findRelease(flavor)
  const cur = installedLlama()
  if (cur && cur.tag === release.tag_name && cur.flavor === flavor) {
    rmSync(nextMarker(), { force: true })
    changed()
    return
  }
  const inst = await ensureLlamaBuild(release.tag_name, flavor, (label, progress) => {
    downloading = { tag: release.tag_name, flavor, label, progress }
    changed()
  }).finally(() => {
    downloading = undefined
  })
  // The update it replaces (never loaded, or failed) goes: updates waiting on a PC whose text model runs elsewhere
  // piled up one after another (0.7 GB each).
  const old = readJson<Next>(nextMarker())
  if (!cur) writeFileSync(marker(), JSON.stringify(inst, null, 2))
  else writeFileSync(nextMarker(), JSON.stringify(inst, null, 2))
  if (old && cur && old.dir !== inst.dir && !cur.dir.startsWith(buildRoot(old.dir)) && !(runningDir && runningDir.startsWith(buildRoot(old.dir)))) {
    rmSync(buildRoot(old.dir), { recursive: true, force: true })
    sizes.delete(basename(buildRoot(old.dir)))
  }
  changed()
}

/** A build's own folder under bin/llama.cpp (its binaries may sit in a subfolder). */
function buildRoot(dir: string): string {
  const rel = relative(llamaRoot(), dir)
  const top = rel.split(/[\\/]/)[0]
  return top && !top.startsWith('..') ? join(llamaRoot(), top) : dir
}

/** Make an installed build the one in use (from the next load). */
export function useLlamaBuild(id: string): void {
  const b = listBuilds().find((x) => `${x.tag}-${x.flavor}` === id)
  if (!b) throw new Error('That llama.cpp build is no longer installed')
  writeFileSync(marker(), JSON.stringify(b, null, 2))
  const nx = readJson<Next>(nextMarker())
  if (nx && (nx.dir === b.dir || Number(nx.tag.slice(1)) <= Number(b.tag.slice(1)))) rmSync(nextMarker(), { force: true })
  changed()
}

export function removeLlamaBuild(id: string, inUse?: string): void {
  if (!BUILD_RE.test(id)) throw new Error('Unknown build')
  const cur = installedLlama()
  const dir = join(llamaRoot(), id)
  if (cur && cur.dir.startsWith(dir)) throw new Error('That build is in use — switch to another one first.')
  if (inUse && inUse.startsWith(dir)) throw new Error('The text engine is running on that build — stop it first.')
  const nx = readJson<Next>(nextMarker())
  if (nx && nx.dir.startsWith(dir)) rmSync(nextMarker(), { force: true })
  rmSync(dir, { recursive: true, force: true })
  sizes.delete(id)
  pruneRocmLibs()
  changed()
}

/** Auto-updates at most this often: llama.cpp publishes several builds a day, each ~0.7 GB (and linked PCs fetch the
 *  same build to match). "Update" in Settings → Text engine always gets the newest. */
const AUTO_EVERY = 3 * 24 * 3600_000
const autoStamp = (): string => join(llamaRoot(), 'auto-update.json')

/** Auto-update: check now and then, download in the background, switch on the next load. */
export function startLlamaAutoUpdate(): void {
  const tick = async (): Promise<void> => {
    if (!getSettings().llama.autoUpdate || downloading || !installedLlama() || process.platform !== 'win32') return
    const last = readJson<{ at?: number }>(autoStamp())?.at ?? 0
    if (Date.now() - last < AUTO_EVERY) return
    if (!checkedAt || Date.now() - checkedAt > 6 * 3600_000) await checkLlamaUpdates()
    const r = await runtimeInfo()
    if (!r.updateAvailable) return
    await updateLlama()
      .then(() => writeFileSync(autoStamp(), JSON.stringify({ at: Date.now() })))
      .catch((err) => console.warn('[llama] auto-update failed:', err.message))
  }
  setTimeout(() => void tick(), 60_000)
  setInterval(() => void tick(), 3 * 3600_000).unref()
}

// ─── Install ─────────────────────────────────────────────────────────────────

export interface InstallProgress {
  (label: string, progress?: number): void
}

const installing = new Map<string, Promise<LlamaInstall>>()

/**
 * Make sure llama.cpp is installed (a specific tag for nodes). Concurrent callers share one
 * download. Progress goes to `onProgress` (label, 0–1).
 */
export function ensureLlama(onProgress: InstallProgress, tag?: string): Promise<LlamaInstall> {
  const have = installedLlama(tag)
  if (have) return Promise.resolve(have)
  if (process.platform !== 'win32') return Promise.reject(new Error('Stitch installs llama.cpp on Windows only — put llama-server on this PC yourself.'))
  return (async () => {
    const flavor = await wantedFlavor()
    // No build marked in use: take an installed one before downloading another.
    const local = tag ? undefined : (listBuilds().find((b) => b.flavor === flavor) ?? listBuilds()[0])
    const inst = local ?? (await ensureLlamaBuild(tag, flavor, onProgress))
    // First install (or the marked one vanished): it's the build in use.
    if (!installedLlama()) writeFileSync(marker(), JSON.stringify(inst, null, 2))
    return inst
  })()
}

/** A build of `flavor` (newest, or `tag`) on disk, downloading it when needed. */
export function ensureLlamaBuild(tag: string | undefined, flavor: LlamaFlavor, onProgress: InstallProgress): Promise<LlamaInstall> {
  const have = listBuilds().find((b) => b.flavor === flavor && (!tag || b.tag === tag))
  if (have && tag) return Promise.resolve(have)
  const key = `${tag ?? 'latest'}-${flavor}`
  let p = installing.get(key)
  if (!p) {
    p = install(onProgress, flavor, tag).finally(() => installing.delete(key))
    installing.set(key, p)
  }
  return p
}

/** Another flavor than the build in use: an installed one of that flavor, or the newest download. */
export async function llamaForFlavor(flavor: LlamaFlavor, onProgress: InstallProgress): Promise<LlamaInstall> {
  const have = listBuilds().find((b) => b.flavor === flavor)
  const inst = have ?? (await ensureLlamaBuild(undefined, flavor, onProgress))
  writeFileSync(marker(), JSON.stringify(inst, null, 2))
  changed()
  return inst
}

async function install(onProgress: InstallProgress, flavor: LlamaFlavor, tag?: string): Promise<LlamaInstall> {
  onProgress('Finding the llama.cpp build', undefined)
  const found = await findRelease(flavor, tag)
  const { release, assets } = found
  const realFlavor = found.flavor
  const root = llamaRoot()
  const dir = join(root, `${release.tag_name}-${realFlavor}`)
  const have = listBuilds().find((b) => b.tag === release.tag_name && b.flavor === realFlavor)
  if (have) return have
  const tmp = join(root, 'download')
  mkdirSync(tmp, { recursive: true })
  // The CUDA runtime zip rarely changes between builds: reuse its DLLs from an installed build.
  const rt = assets.find((a) => a.name.startsWith('cudart-'))
  const donor = rt ? reusableCudart(rt) : undefined
  const fetchList = assets.filter((a) => !(donor && a === rt))
  const total = fetchList.reduce((n, a) => n + a.size, 0)
  let done = 0
  const zips: { asset: Asset; file: string }[] = []
  for (const a of fetchList) {
    const file = join(tmp, a.name)
    zips.push({ asset: a, file })
    const base = done
    await download(a, file, (got) => onProgress(`Downloading llama.cpp ${release.tag_name}`, total ? (base + got) / total : undefined))
    done += a.size
  }
  onProgress('Unpacking llama.cpp', undefined)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  let cudart: BuildInfo['cudart']
  for (const z of zips) {
    await unzip(z.file, dir)
    if (z.asset === rt) cudart = { name: rt.name, digest: rt.digest, files: await zipFiles(z.file) }
  }
  // Some builds nest everything in a folder; flatten to where llama-server.exe is.
  const binDir = findBinDir(dir)
  if (!binDir) throw new Error('The llama.cpp download did not contain llama-server')
  if (donor && rt) {
    for (const f of donor.files) copyFileSync(join(donor.dir, f), join(binDir, f))
    cudart = { name: rt.name, digest: rt.digest, files: donor.files }
  }
  const result: LlamaInstall = { tag: release.tag_name, flavor: realFlavor, dir: binDir }
  if (!complete(binDir)) throw new Error('The llama.cpp download did not contain rpc-server')
  const rocm = realFlavor === 'rocm' ? assets.map((a) => rocmVersionOfZip(a.name)).find(Boolean) : undefined
  const info: BuildInfo = { tag: release.tag_name, flavor: realFlavor, installedAt: Date.now(), cudart, ...(rocm ? { rocm } : {}) }
  writeFileSync(join(binDir, 'stitch-build.json'), JSON.stringify(info, null, 2))
  // A ROCm build runs only with AMD's math libraries beside it (when they don't arrive now, a load asks again).
  if (rocm) await ensureRocmRuntime(result, onProgress)
  // A linked PC with the same flavor installs from these same zips — kept for it, else gone.
  for (const z of zips) if (!zipKeeper?.(release.tag_name, z.file)) rmSync(z.file, { force: true })
  sizes.delete(`${release.tag_name}-${realFlavor}`)
  return result
}

// ─── AMD's ROCm libraries for a ROCm build (./rocm.ts) ────────────────────────

/** The ROCm a ROCm build was made for ("10.0"): written at install, else read from its release's file names. */
export function rocmVersionOf(inst: LlamaInstall): string | undefined {
  if (inst.flavor !== 'rocm') return undefined
  const own = readJson<BuildInfo>(join(inst.dir, 'stitch-build.json'))?.rocm
  if (own) return own
  const r = savedRelease(inst.tag)
  return (r ? assetsFor(r, 'rocm') : null)?.map((a) => rocmVersionOfZip(a.name)).find(Boolean)
}

/** This PC's AMD chips ("gfx1151"): their kernels come with the libraries. */
async function amdChips(): Promise<string[]> {
  const gpus = await gpuStats().catch(() => [])
  return [...new Set(gpus.filter((g) => g.vendor === 'amd').flatMap((g) => (g.gfx ?? '').split('+')).filter(Boolean))]
}

/**
 * AMD's math libraries for a ROCm build, fetched when they aren't here yet (≈270 MB, once per ROCm version). Never
 * throws: without them the build lists no card, and a load then moves to the Vulkan build (index.ts).
 */
export async function ensureRocmRuntime(inst: LlamaInstall, onProgress: InstallProgress): Promise<boolean> {
  const version = rocmVersionOf(inst)
  if (!version || process.platform !== 'win32') return true
  const chips = await amdChips()
  if (rocmReady(llamaRoot(), version, chips)) return true
  try {
    offlineCheck()
    const got = await fetchRocmRuntime({ root: llamaRoot(), version, chips, index: ROCM_INDEX, onProgress })
    console.log(`[llama] AMD's ROCm ${got.version} libraries are in (${got.chips.join(', ') || 'no chip kernels'})`)
    pruneRocmLibs(version)
    return true
  } catch (err) {
    console.warn(`[llama] AMD's ROCm ${version} libraries for llama.cpp ${inst.tag} didn't arrive: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/** AMD's libraries of ROCm versions no build here is made for go with their builds. */
function pruneRocmLibs(also?: string): void {
  pruneRocm(llamaRoot(), [also ?? '', ...listBuilds().map((b) => rocmVersionOf(b) ?? '')].filter(Boolean))
}

/** The environment a llama.cpp process of this build runs in: a ROCm build gets AMD's libraries first on its PATH. */
export function llamaEnv(inst: LlamaInstall, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const version = rocmVersionOf(inst)
  if (!version) return base
  const bin = rocmBin(llamaRoot(), version)
  return existsSync(join(bin, 'hipblas.dll')) ? withPath(base, [bin]) : base
}

function reusableCudart(rt: Asset): { dir: string; files: string[] } | undefined {
  for (const b of listBuilds()) {
    const info = readJson<BuildInfo>(join(b.dir, 'stitch-build.json'))
    const c = info?.cudart
    if (!c || c.name !== rt.name || !c.files.length) continue
    if (rt.digest && c.digest && rt.digest !== c.digest) continue
    if (c.files.every((f) => existsSync(join(b.dir, f)))) return { dir: b.dir, files: c.files }
  }
  return undefined
}

/** One release file into `file`, SHA-256 checked (used as it is when it's already there and checks out). */
export function downloadAsset(a: Asset, file: string, onBytes: (n: number) => void): Promise<void> {
  return download(a, file, onBytes)
}

async function download(a: Asset, file: string, onBytes: (n: number) => void): Promise<void> {
  const want = sha256Of(a)
  // Already here (an interrupted install, or the main PC copied it over the network): checked, then used.
  if (existsSync(file) && statSync(file).size === a.size && (!want || (await sha256(file)) === want)) return
  offlineCheck()
  const res = await fetch(a.browser_download_url, { headers: { 'User-Agent': UA }, redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`Couldn't download ${a.name} (${res.status})`)
  const hash = createHash('sha256')
  let got = 0
  let last = 0
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk)
      got += chunk.length
      if (Date.now() - last > 250) {
        last = Date.now()
        onBytes(got)
      }
      cb(null, chunk)
    }
  })
  const part = `${file}.part`
  try {
    await pipeline(Readable.fromWeb(res.body as never), meter, createWriteStream(part))
  } catch (err) {
    try {
      unlinkSync(part)
    } catch {
      /* ignore */
    }
    throw err
  }
  const got256 = hash.digest('hex')
  if (a.size && statSync(part).size !== a.size) {
    unlinkSync(part)
    throw new Error(`${a.name} arrived incomplete — try again`)
  }
  if (want && got256 !== want) {
    unlinkSync(part)
    throw new Error(`${a.name} failed its checksum — the download was removed`)
  }
  rmSync(file, { force: true })
  renameSync(part, file)
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

const tarExe = (): string => {
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  return existsSync(tar) ? tar : 'tar'
}

/** Windows 10+ ships bsdtar, which reads zip files. */
async function unzip(zip: string, dest: string): Promise<void> {
  await run(tarExe(), ['-xf', zip, '-C', dest], { windowsHide: true, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 })
}

async function zipFiles(zip: string): Promise<string[]> {
  const { stdout } = await run(tarExe(), ['-tf', zip], { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
  return stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.endsWith('/'))
    .map((s) => s.split('/').pop()!)
}

function findBinDir(dir: string, depth = 0): string | null {
  if (existsSync(join(dir, exe('llama-server')))) return dir
  if (depth > 2 || !existsSync(dir)) return null
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const hit = findBinDir(join(dir, e.name), depth + 1)
    if (hit) {
      // Move the DLLs from the other zip (unpacked at the top) next to the binaries.
      if (hit !== dir) {
        for (const f of readdirSync(dir)) {
          const p = join(dir, f)
          if (statSync(p).isFile() && !existsSync(join(hit, f))) renameSync(p, join(hit, f))
        }
      }
      return hit
    }
  }
  return null
}

/** The build llama-server runs from right now (index.ts): never deleted under it. */
let runningDir: string | undefined
export function setLlamaRunningDir(dir: string | undefined): void {
  runningDir = dir
}

/** Keep the build in use, a pending update and one fallback (a node may serve mains on two versions). */
function prune(keep: string): void {
  try {
    const nx = readJson<Next>(nextMarker())
    // Builds devices lend with (the Stitch phone app's fixed one) stay: without internet they couldn't come back.
    const held = new Set(keepTags())
    const dirs = readdirSync(llamaRoot(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && BUILD_RE.test(e.name) && !held.has(BUILD_RE.exec(e.name)![1]))
      .map((e) => join(llamaRoot(), e.name))
      .filter((p) => !keep.startsWith(p) && !(nx && !nx.failed && nx.dir.startsWith(p)) && !(runningDir && runningDir.startsWith(p)))
      .map((p) => ({ p, t: statSync(p).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    for (const d of dirs.slice(1)) {
      rmSync(d.p, { recursive: true, force: true })
      console.log(`[llama] removed an old build: ${d.p}`)
    }
    if (dirs.length > 1) pruneRocmLibs()
  } catch {
    /* in use or gone */
  }
}

/** At startup: old builds beyond the one in use, a pending update and one fallback go (each is ~0.7 GB). */
export function pruneLlamaBuilds(): void {
  const cur = installedLlama()
  if (cur) prune(cur.dir)
}

