// This PC's graphics cards, for every vendor. NVIDIA cards come from nvidia-smi as they always did; a PC without one
// asks Windows itself (gpus-helper.cs: DXGI for each card's real memory, the GPU counters for what's in use) and lists
// its AMD cards that ROCm runs (`@shared/gpus amdCompute`). The list is what Stitch may put models on: its numbers are
// nvidia-smi's on an NVIDIA PC and ROCm's device numbers on an AMD one — what `--cuda-device` takes either way.
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { DetectResult, GpuLive } from '@shared/ipc'
import { amdCompute, realAdapters, sameGpu, vendorOf, type GpuAdapter, type GpuBackend, type GpuVendor } from '@shared/gpus'
import { getSettings } from './settings'

const run = promisify(execFile)
const MB = 1024 * 1024

/** The helper's source, inlined by the build. A test bundle of main code (esbuild) has no `import.meta.glob`: no helper there. */
function helperSource(): string | undefined {
  try {
    return Object.values(import.meta.glob('./gpus-helper.cs', { query: '?raw', import: 'default', eager: true }) as Record<string, string>)[0]
  } catch {
    return undefined
  }
}

// ─── Test PCs ────────────────────────────────────────────────────────────────

interface Fake {
  /** nvidia-smi's rows; none = a PC without NVIDIA. */
  nvidia?: GpuLive[]
  adapters?: GpuAdapter[]
}

let fakeRead: Fake | null | undefined

/** Dev / tests: `STITCH_GPUS_FAKE` = a JSON file (or JSON itself) standing in for this PC's cards — an AMD laptop on an NVIDIA desk. */
function fake(): Fake | null {
  if (fakeRead !== undefined) return fakeRead
  const v = process.env.STITCH_GPUS_FAKE?.trim()
  fakeRead = null
  if (v) {
    try {
      fakeRead = JSON.parse(v.startsWith('{') ? v : readFileSync(v, 'utf8')) as Fake
    } catch (err) {
      console.warn('[gpus] STITCH_GPUS_FAKE unreadable:', err instanceof Error ? err.message : err)
    }
  }
  return fakeRead
}

// ─── NVIDIA ──────────────────────────────────────────────────────────────────

/** No nvidia-smi on this PC: not asked again for a while (a driver installed meanwhile shows up then). */
let noNvidiaUntil = 0

async function nvidiaGpusNow(): Promise<GpuLive[]> {
  const f = fake()
  if (f) return (f.nvidia ?? []).map((g) => ({ ...g, vendor: 'nvidia' as const }))
  if (process.env.STITCH_GPUS_NO_NVIDIA === '1' || Date.now() < noNvidiaUntil) return []
  try {
    const { stdout } = await run('nvidia-smi', ['--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu,compute_cap', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 8000 })
    return stdout
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        const [index, name, total, used, util, temp, cap] = l.split(',').map((s) => s.trim())
        const num = (v: string): number | undefined => (Number.isFinite(Number(v)) ? Number(v) : undefined)
        return { index: Number(index), name, memTotal: Number(total) * MB, memUsed: Number(used) * MB, util: num(util), temp: num(temp), computeCap: cap || undefined, vendor: 'nvidia' as const }
      })
  } catch (err) {
    // Not installed (no NVIDIA card): a minute's rest. Installed but stuck: asked again next time.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') noNvidiaUntil = Date.now() + 60_000
    return []
  }
}

// ─── Every card (Windows) ────────────────────────────────────────────────────

let helper: Promise<string | undefined> | null = null

/** The helper program, compiled once per version of its source into `<userData>/bin` (the compiler comes with Windows). */
function helperExe(): Promise<string | undefined> {
  helper ??= (async () => {
    const source = helperSource()
    if (process.platform !== 'win32' || !source) return undefined
    const dir = join(app.getPath('userData'), 'bin')
    const exe = join(dir, `stitch-gpus-${createHash('sha1').update(source).digest('hex').slice(0, 10)}.exe`)
    if (existsSync(exe)) return exe
    const win = process.env.SystemRoot ?? 'C:\\Windows'
    const rt = [join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319'), join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319')].find((d) => existsSync(join(d, 'csc.exe')))
    if (!rt) {
      console.warn('[gpus] no .NET Framework compiler on this PC — only NVIDIA cards can be listed')
      return undefined
    }
    mkdirSync(dir, { recursive: true })
    const src = join(dir, 'stitch-gpus.cs')
    writeFileSync(src, source)
    try {
      await run(join(rt, 'csc.exe'), ['-nologo', '-target:exe', '-optimize', '-platform:x64', `-out:${exe}`, src], { windowsHide: true, timeout: 60_000 })
    } catch (err) {
      const out = String((err as { stdout?: string }).stdout ?? '')
      console.warn(`[gpus] couldn't build the graphics card helper: ${out.split(/\r?\n/).find((l) => /error/i.test(l)) ?? (err instanceof Error ? err.message : String(err))}`)
      return undefined
    } finally {
      rmSync(src, { force: true })
    }
    for (const f of readdirSync(dir)) if (/^stitch-gpus-[0-9a-f]+\.exe$/.test(f) && join(dir, f) !== exe) rmSync(join(dir, f), { force: true })
    return exe
  })()
  return helper
}

let adapterCache: { at: number; list: GpuAdapter[] } | null = null
let adapterRun: Promise<GpuAdapter[]> | null = null

/** Every graphics adapter Windows has, with its memory and what's in use (one helper run shared by callers, kept 1.5 s). */
export function gpuAdapters(): Promise<GpuAdapter[]> {
  const f = fake()
  if (f) return Promise.resolve(f.adapters ?? [])
  if (adapterCache && Date.now() - adapterCache.at < 1500) return Promise.resolve(adapterCache.list)
  adapterRun ??= (async () => {
    let list: GpuAdapter[] = adapterCache?.list ?? []
    try {
      const exe = await helperExe()
      if (exe) {
        const { stdout } = await run(exe, ['--util'], { windowsHide: true, timeout: 10_000 })
        list = (JSON.parse(stdout) as { adapters: GpuAdapter[] }).adapters ?? []
      }
    } catch (err) {
      console.warn('[gpus] the graphics card helper failed:', err instanceof Error ? err.message : err)
    }
    adapterCache = { at: Date.now(), list }
    adapterRun = null
    return list
  })()
  return adapterRun
}

// ─── ROCm's order ────────────────────────────────────────────────────────────

const orderFile = (): string => join(app.getPath('userData'), 'data', 'gpus.json')
let hip: string[] | undefined | null = null

function hipOrder(): string[] | undefined {
  if (hip !== null) return hip
  try {
    const j = JSON.parse(readFileSync(orderFile(), 'utf8')) as { hip?: string[] }
    hip = Array.isArray(j.hip) ? j.hip.filter((n) => typeof n === 'string') : undefined
  } catch {
    hip = undefined
  }
  return hip
}

/**
 * The AMD cards as PyTorch on ROCm numbers them (ComfyUI's engine tells after each check of its PyTorch): from then the
 * list's numbers are ROCm's own, also on a PC with more than one AMD card.
 */
export function setHipOrder(names: string[]): void {
  if (JSON.stringify(names) === JSON.stringify(hipOrder() ?? [])) return
  hip = names
  try {
    mkdirSync(join(app.getPath('userData'), 'data'), { recursive: true })
    writeFileSync(orderFile(), JSON.stringify({ hip: names }))
  } catch {
    /* kept for this run */
  }
  cache = null
}

// ─── The list ────────────────────────────────────────────────────────────────

let cache: { at: number; gpus: GpuLive[]; borrow: number | null | undefined } | null = null
let running: Promise<GpuLive[]> | null = null

/** Settings → GPUs → Memory for models: how much of the PC's memory a card that shares it may borrow (GB; unset = automatic). */
const borrowSetting = (): number | null | undefined => getSettings().gpu.borrowGb

/**
 * Live stats of the cards models can run on (cached ~1.5 s so several callers share one look). A card that shares the
 * PC's memory counts its own plus what the user lets it borrow (`@shared/gpus borrowFor`): a changed setting shows at once.
 */
export function gpuStats(): Promise<GpuLive[]> {
  if (cache && Date.now() - cache.at < 1500 && cache.borrow === borrowSetting()) return Promise.resolve(cache.gpus)
  running ??= (async () => {
    let gpus = await nvidiaGpusNow()
    const borrow = borrowSetting()
    if (!gpus.length && process.platform === 'win32') {
      gpus = amdCompute(await gpuAdapters(), hipOrder(), borrow)
      if (notes) {
        gpus = gpus.map((g) => {
          try {
            return { ...g, ...notes!(g) }
          } catch {
            return g
          }
        })
      }
    }
    cache = { at: Date.now(), gpus, borrow }
    running = null
    return gpus
  })()
  return running
}

let notes: ((g: GpuLive) => Partial<GpuLive>) | undefined
/** What Stitch's ComfyUI can hold on a card that shares the PC's memory (`comfy/engine.ts cardNote`), added to each card. */
export function setGpuNotes(fn: (g: GpuLive) => Partial<GpuLive>): void {
  notes = fn
  cache = null
}

/** Something the list is made from changed: the next look is a fresh one. */
export function gpusChanged(): void {
  cache = null
}

/** The same cards, as the setup pages list them. */
export async function detectGpus(): Promise<DetectResult['gpus']> {
  return (await gpuStats()).map((g) => ({ index: g.index, name: g.name, memoryMB: Math.round(g.memTotal / MB), vendor: g.vendor ?? 'nvidia', ...(g.gfx ? { gfx: g.gfx } : {}), ...(g.integrated ? { integrated: true, ownMB: Math.round((g.memOwn ?? g.memTotal) / MB), sharedMB: Math.round((g.memShared ?? 0) / MB) } : {}), ...(g.memComfy ? { comfyMB: Math.round(g.memComfy / MB) } : {}), ...(g.comfyNote ? { comfyNote: g.comfyNote } : {}), ...(g.comfyHold ? { comfyHold: true } : {}) }))
}

/** What this PC's models run on. */
export async function gpuBackend(): Promise<GpuBackend> {
  const v = (await gpuStats())[0]?.vendor
  return v === 'amd' ? 'rocm' : v ? 'cuda' : 'none'
}

/** NVIDIA cards only — for what needs CUDA itself (Haru, Strata, the voice engine's PyTorch, the split across GPUs). */
export async function nvidiaGpus(): Promise<GpuLive[]> {
  return (await gpuStats()).filter((g) => (g.vendor ?? 'nvidia') === 'nvidia')
}

/** Cards Windows has that aren't on the list (built-in Intel graphics, an older Radeon…): llama.cpp's Vulkan build may still use them. */
export async function otherAdapters(): Promise<{ name: string; vendor: GpuVendor }[]> {
  if (process.platform !== 'win32') return []
  const listed = await gpuStats()
  const nvidia = listed.some((g) => (g.vendor ?? 'nvidia') === 'nvidia')
  return realAdapters(await gpuAdapters())
    .map((a) => ({ name: a.name, vendor: vendorOf(a.vendorId, a.name) }))
    .filter((a) => (a.vendor === 'nvidia' ? !nvidia : a.vendor === 'amd' ? !listed.some((g) => g.vendor === 'amd' && sameGpu(g.name, a.name)) : true))
    .filter((a) => !/microsoft basic|remote display|virtual|parsec|meta /i.test(a.name))
}
