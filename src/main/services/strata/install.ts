// Strata's code ships inside Stitch (`resources/strata`, built by `npm run strata`): its server, setup and MCP server
// at a pinned release, plus a portable Python. Installing makes a copy of it in a folder the user picks (…\Strata —
// Strata's setup writes into its own folder: the engine, .venv, run configs, logs), with its .venv made from that Python,
// then runs Strata's own setup there (the engine for this PC's cards, the Python packages, the model download and
// preparation). What fits this PC and the plan come from Strata's own MCP server (`tools/strata_mcp.py`), so the sizes,
// RAM checks and recommendations are always the ones its setup uses.
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import type { StrataCatalog, StrataCatalogFamily, StrataInstallRequest, StrataPlace, StrataPlan, StrataRecommendation } from '@shared/strata'
import { McpClient, resultJson } from '../craft/mcp'
import { isStrataFolder, stitchDir, venvPython } from './folder'

const run = promisify(execFile)
const GB = 1e9

const PY_EXE = process.platform === 'win32' ? 'python.exe' : 'bin/python3'

/**
 * The portable Python Strata's environment is made from: the one Stitch ships once, in the web-search bundle
 * (`<resources>/searxng/python`, with venv + ensurepip), or an older Strata bundle's own `python/`.
 */
export function sharedPython(bundle = bundleDir()): string | undefined {
  const own = bundle && join(bundle, 'python')
  if (own && existsSync(join(own, PY_EXE))) return own
  const dirs = app.isPackaged ? [join(process.resourcesPath, 'searxng')] : [join(app.getAppPath(), 'resources', 'searxng'), join(__dirname, '../../resources/searxng')]
  return dirs.map((d) => join(d, 'python')).find((d) => existsSync(join(d, PY_EXE)) && existsSync(join(d, 'Lib', 'venv')))
}

/** The bundled Strata: `<resources>/strata` with `app/` (its code) and VERSION.json — when there's a Python to run it on. */
export function bundleDir(): string | undefined {
  const dirs = app.isPackaged ? [join(process.resourcesPath, 'strata')] : [join(app.getAppPath(), 'resources', 'strata'), join(__dirname, '../../resources/strata')]
  // Dev: STITCH_STRATA_BUNDLE points at another build.
  if (process.env.STITCH_STRATA_BUNDLE) dirs.unshift(process.env.STITCH_STRATA_BUNDLE)
  return dirs.find((d) => existsSync(join(d, 'app', 'setup.py')) && !!sharedPython(d))
}

export function bundleVersion(): string | undefined {
  const b = bundleDir()
  if (!b) return undefined
  try {
    return (JSON.parse(readFileSync(join(b, 'VERSION.json'), 'utf8')) as { strata?: string }).strata
  } catch {
    return undefined
  }
}

const basePython = (dir: string): string => join(stitchDir(dir), 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')

/** A Python that can run Strata's tools for this folder: its .venv, the Python Stitch put there, else the bundled one. */
export function toolPython(dir: string | undefined): string | undefined {
  const shared = sharedPython()
  const list = [dir && venvPython(dir), dir && basePython(dir), shared && join(shared, PY_EXE)]
  return list.find((p): p is string => !!p && existsSync(p))
}

const env = (): NodeJS.ProcessEnv => ({ ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' })

/** One call to Strata's MCP server for `root` (a Strata folder, or the bundle's code before there is one). */
async function mcp<T>(root: string, tool: string, args: Record<string, unknown>, timeoutMs = 90_000): Promise<T> {
  const py = toolPython(root)
  if (!py) throw new Error('Strata’s Python isn’t here — reinstall Stitch, or point Stitch at a Strata folder.')
  const script = join(root, 'tools', 'strata_mcp.py')
  if (!existsSync(script)) throw new Error(`${root} has no tools\\strata_mcp.py — it’s an older Strata. Update it (UPDATE.bat) or install Stitch’s.`)
  const c = new McpClient(py, [script, '--root', root], env(), root)
  try {
    await c.init('stitch')
    const r = await c.call(tool, args, { timeoutMs })
    const j = resultJson<T & { summary?: string }>(r)
    if (r.isError || typeof j !== 'object' || j === null) throw new Error(typeof j === 'string' ? j : `Strata’s ${tool} failed${c.log.length ? `: ${c.log.slice(-2).join(' · ')}` : ''}`)
    return j as T
  } finally {
    c.close()
  }
}

/** Where installs run Strata's tools from: the folder in use, else the bundle's code. */
export function toolRoot(dir: string | undefined): string | undefined {
  if (isStrataFolder(dir)) return dir
  const b = bundleDir()
  return b ? join(b, 'app') : undefined
}

let catalogCache: { root: string; at: number; v: StrataCatalog } | null = null

interface McpModels {
  families: { family: string; title: string; about?: string; experimental?: boolean; images?: boolean; sizes: { model: string; about: string; download_gb: number; ram_needed_gb: number; images?: boolean; experimental?: boolean; on_this_pc?: string | null; installed?: boolean; id: string }[] }[]
  contexts: number[]
  recommendation: { family?: string | null; model?: string | null; title?: string; context?: number; download_gb?: number; why: string; notes?: string[] }
  this_pc?: { ram_gb?: number; gpus?: { index: number; name: string; vram_gb: number; usable?: boolean }[] }
}

/** Every family and size Strata's setup offers, what fits this PC, and its recommendation. */
export async function catalog(dir: string | undefined, refresh = false): Promise<StrataCatalog> {
  const root = toolRoot(dir)
  if (!root) throw new Error('Strata isn’t bundled with this build of Stitch (npm run strata).')
  if (!refresh && catalogCache && catalogCache.root === root && Date.now() - catalogCache.at < 10 * 60_000) return catalogCache.v
  const j = await mcp<McpModels>(root, 'strata_models', {})
  const families: StrataCatalogFamily[] = j.families.map((f) => ({
    family: f.family,
    title: f.title,
    about: f.about,
    experimental: !!f.experimental,
    images: f.images !== false,
    sizes: f.sizes.map((s) => ({ model: s.model, about: s.about, downloadGb: s.download_gb, ramGb: s.ram_needed_gb, images: s.images !== false, experimental: !!s.experimental, ...(s.on_this_pc ? { fit: s.on_this_pc } : {}), installed: !!s.installed, id: s.id }))
  }))
  const r = j.recommendation
  const recommendation: StrataRecommendation = { why: r.why, ...(r.family ? { family: r.family } : {}), ...(r.model ? { model: r.model } : {}), ...(r.title ? { title: r.title } : {}), ...(r.context ? { context: r.context } : {}), ...(r.download_gb ? { downloadGb: r.download_gb } : {}), ...(r.notes?.length ? { notes: r.notes } : {}) }
  const v: StrataCatalog = { families, contexts: j.contexts, recommendation, pc: { ramGb: j.this_pc?.ram_gb, gpus: (j.this_pc?.gpus ?? []).map((g) => ({ index: g.index, name: g.name, vramGb: g.vram_gb, usable: g.usable !== false })) } }
  catalogCache = { root, at: Date.now(), v }
  return v
}

export function forgetCatalog(): void {
  catalogCache = null
}

interface McpPlan {
  plan?: { title: string; family: string; model: string; context: number; images: string; download_gb: number; partly_downloaded: boolean; ram?: string | null; data_folder: string; disk_free_gb?: number | null; disk_needed_gb: number; disk_short?: string | null; already_installed: boolean; experimental?: boolean; license?: string; note?: string }
  summary?: string
}

/** What an install would do (Strata's own plan: sizes, the RAM check, disk space) — nothing runs. */
export async function plan(dir: string | undefined, req: StrataInstallRequest): Promise<StrataPlan> {
  const root = toolRoot(dir)
  if (!root) throw new Error('Strata isn’t bundled with this build of Stitch.')
  const args: Record<string, unknown> = { family: req.family, model: req.model }
  if (req.context) args.context = req.context
  if (req.images && req.images !== 'no') args.vision = req.images
  if (req.gpus?.length === 1) args.gpu = req.gpus[0]
  else if (req.gpus && req.gpus.length > 1) args.gpus = req.gpus.join(',')
  if (req.dataDir) args.data_dir = req.dataDir
  const j = await mcp<McpPlan>(root, 'strata_install', args)
  const p = j.plan
  if (!p) throw new Error(j.summary ?? 'Strata gave no plan')
  // The user's own files: nothing to download, only the preparation (~2 GB) and the draft layer (~7 GB).
  const own = !!req.ggufDir
  return {
    title: p.title,
    family: p.family,
    model: p.model,
    context: p.context,
    images: p.images,
    downloadGb: own ? 0 : p.download_gb,
    partly: own || p.partly_downloaded,
    ...(p.ram ? { ram: p.ram } : {}),
    dataFolder: p.data_folder,
    ...(typeof p.disk_free_gb === 'number' ? { diskFreeGb: p.disk_free_gb } : {}),
    diskNeededGb: own ? 10 : p.disk_needed_gb,
    ...(p.disk_short && !(own && (p.disk_free_gb ?? 0) >= 10) ? { diskShort: p.disk_short } : {}),
    alreadyInstalled: p.already_installed,
    ...(p.experimental ? { experimental: true } : {}),
    ...(p.license ? { license: p.license } : {}),
    ...(p.note ? { note: p.note } : {})
  }
}

/** Setup's command line for a plan (what Strata's MCP server runs, plus the user's own model files). */
export function setupArgs(p: StrataPlan, req: StrataInstallRequest): string[] {
  const args = ['--yes', '--no-start', '--family', p.family, '--model', p.model, '--context', String(p.context), '--vision', req.images && req.images !== 'no' ? req.images : 'no']
  if (p.family === 'qwen' || p.family === 'coder') args.push('--experimental-speed-projection', 'off')
  if (req.gpus?.length === 1) args.push('--gpu', String(req.gpus[0]))
  else if (req.gpus && req.gpus.length > 1) args.push('--gpus', req.gpus.join(','))
  if (req.dataDir) args.push('--data-dir', req.dataDir)
  if (req.ggufDir) args.push('--gguf-dir', req.ggufDir)
  return args
}

/** Drives with room for a new Strata (the model alone is 58–111 GB), the roomiest first. */
export function places(): StrataPlace[] {
  if (process.platform !== 'win32') {
    const home = app.getPath('home')
    try {
      const s = statfsSync(home)
      return [{ dir: join(home, 'Strata'), drive: home, freeGb: Math.round((s.bavail * s.bsize) / GB), exists: isStrataFolder(join(home, 'Strata')) }]
    } catch {
      return []
    }
  }
  const out: StrataPlace[] = []
  for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${l}:\\`
    try {
      if (!existsSync(root)) continue
      const s = statfsSync(root)
      const freeGb = Math.round((s.bavail * s.bsize) / GB)
      if (freeGb < 1) continue
      const dir = join(root, 'Strata')
      out.push({ dir, drive: `${l}:`, freeGb, ...(isStrataFolder(dir) ? { exists: true } : {}) })
    } catch {
      /* not ready (a card reader) */
    }
  }
  return out.sort((a, b) => b.freeGb - a.freeGb)
}

/**
 * Stitch's own copy of the bundled Strata in `dir` (made, or refreshed to the bundled version: code only — .venv, the
 * engine, configs and logs aren't in the bundle and stay), with the Python its .venv is made from.
 */
export async function makeCopy(dir: string): Promise<void> {
  const b = bundleDir()
  const version = bundleVersion()
  if (!b || !version) throw new Error('Strata isn’t bundled with this build of Stitch.')
  mkdirSync(dir, { recursive: true })
  cpSync(join(b, 'app'), dir, { recursive: true, force: true })
  const py = join(stitchDir(dir), 'python')
  const base = sharedPython(b)
  if (!base) throw new Error('This build of Stitch has no Python for Strata.')
  // the shared Python without what's installed into it for web search (Strata's .venv brings its own)
  const site = join(base, 'Lib', 'site-packages')
  if (!existsSync(basePython(dir))) cpSync(base, py, { recursive: true, filter: (from) => from === site || !from.startsWith(site + sep) })
  writeFileSync(join(stitchDir(dir), 'stitch.json'), JSON.stringify({ version, made: Date.now() }, null, 1))
  // What Strata's own launcher does first: a private environment inside the folder.
  if (!existsSync(venvPython(dir))) await run(basePython(dir), ['-m', 'venv', join(dir, '.venv')], { cwd: dir, env: env(), windowsHide: true, timeout: 5 * 60_000 })
  if (!existsSync(venvPython(dir))) throw new Error('Could not make Strata’s Python environment (.venv).')
}

export function setupEnv(): NodeJS.ProcessEnv {
  return env()
}
