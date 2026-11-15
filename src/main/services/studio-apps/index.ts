// The open-source studio apps inside Stitch (`@shared/studio-apps`, Studio → Apps). Each app's code ships in the
// installer and is unpacked the first time it's opened; Stitch then gives it what it needs on this PC — the Node.js it
// runs on, its own Python environment (uv), its ComfyUI node packs (into a custom_nodes folder Stitch's ComfyUIs load,
// their Python packages into ComfyUI's environment with PyTorch held) — starts Stitch's ComfyUI, puts a Comfy API v2
// proxy (comfy-api-proxy) in front of it for the apps written against Comfy's SDK, starts the app on loopback and shows
// its page in a frame. Renders it makes land in the library (`outputs.ts`), its models are matched against the files
// already on the PC and the rest downloaded on request (`models.ts`), and every app and node pack keeps itself
// current (`updates.ts`). Apps nobody looks at stop after `studioApps.stopAfter` minutes (default 20).
import { shell } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { compareVersions } from '@shared/comfy-engine'
import { gitFreeRequirements, STUDIO_APPS, studioApp, type StudioAppDef, type StudioAppId, type StudioAppStatus, type StudioAppsStatus, type StudioStep } from '@shared/studio-apps'
import { emit, handle } from '../../ipc'
import { getSecret, getSettings } from '../../settings'
import { detectFfmpeg } from '../system'
import { fetchUv } from '../voice/engine'
import { allInstances, ensureLocalComfy, restartLocalComfyWhenIdle } from '../comfy'
import { engineVenv, FILE_IN_USE, withComfyStopped } from '../comfy/engine'
import { comfyHome, processLogs, setExtraNodeDirs } from '../comfy/process'
import { installPack, searchPacks } from '../comfy/extensions'
import { McpClient } from '../craft/mcp'
import { run, TAR, unpackTgz } from './build'
import { appCode, appRoot, bundleManifest, cacheDir, currentFile, dataDir, home, installedApp, nodesDir, packPrevRoot, packsState, packStagingRoot, pythonDir, readJson, venvBin, venvDir, venvPython, writeJson, type InstalledApp } from './paths'
import { swapIn, tidyNodes, type PackRecord } from './pack-copies'
import { appModels, downloadModels } from './models'
import { checkUpdates, rollbackApp, startUpdates, updateState, watchPackStarts, withoutPrevious } from './updates'
import { startOutputs } from './outputs'
import { setAppTheme, startView, stopView } from './view-proxy'
import { gateFor, setWantedModels, stopGates } from './model-gate'
import { freefieldApps } from './freefield'

type Instance = import('../comfy/jobs').Instance

// ─── State ───────────────────────────────────────────────────────────────────

interface Live {
  state: StudioAppStatus['state']
  step?: StudioStep
  stepLabel?: string
  progress?: number
  error?: string
  log: string[]
  child?: ChildProcess
  proxy?: { child: ChildProcess; port: number }
  port?: number
  /** The view proxy the frame loads (`view-proxy.ts`: Stitch's theme in every page). */
  viewPort?: number
  url?: string
  comfy?: string
  viewers: number
  lastSeen: number
  busy?: Promise<unknown>
}

const live = new Map<StudioAppId, Live>()
const L = (id: StudioAppId): Live => {
  let l = live.get(id)
  if (!l) live.set(id, (l = { state: 'stopped', log: [], viewers: 0, lastSeen: Date.now() }))
  return l
}

let emitTimer: NodeJS.Timeout | undefined
export function changed(): void {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = undefined
    emit('studioApps:status', status())
  }, 150)
}

const logsDir = (): string => join(dataDir('openjutsu'), '..', '..', 'logs', 'studio-apps')
export function logLine(id: StudioAppId, line: string): void {
  const l = L(id)
  l.log.push(line.slice(0, 600))
  if (l.log.length > 400) l.log.splice(0, l.log.length - 400)
  try {
    mkdirSync(logsDir(), { recursive: true })
    appendFileSync(join(logsDir(), `${id}.log`), `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* a log line isn't worth failing for */
  }
  changed()
}

function setStep(id: StudioAppId, step: StudioStep | undefined, label?: string, progress?: number): void {
  const l = L(id)
  l.step = step
  l.stepLabel = label
  l.progress = progress
  if (label) logLine(id, `▸ ${label}`)
  changed()
}

// ─── Packs on this PC ────────────────────────────────────────────────────────

const packs = (): Record<string, PackRecord> => readJson<Record<string, PackRecord>>(packsState()) ?? {}
export const savePacks = (v: Record<string, PackRecord>): void => writeJson(packsState(), v)

/** ComfyUI's own custom_nodes folder names (lower case), read at most every 5 s — status asks for every pack of every app. */
let userPacks: { at: number; dir: string; names: Set<string> } | undefined
function userPackNames(): Set<string> {
  const dir = comfyHome()
  if (!dir) return new Set()
  if (userPacks && userPacks.dir === dir && Date.now() - userPacks.at < 5000) return userPacks.names
  let names = new Set<string>()
  try {
    names = new Set(readdirSync(join(dir, 'custom_nodes')).map((f) => f.toLowerCase().replace(/\.disabled$/, '')))
  } catch {
    /* none */
  }
  userPacks = { at: Date.now(), dir, names }
  return names
}

/** The user's own ComfyUI already has this pack (any spelling of its folder): theirs is used, ours stays out. */
function userHasPack(folder: string): boolean {
  return userPackNames().has(folder.toLowerCase())
}

/** The commit an app wants of a pack: its own pin (Freefield), else what the bundle / the last update brought. */
export function wantedPack(folder: string, cur?: InstalledApp): { commit: string; tgz?: string } | undefined {
  const b = bundleManifest()
  const pk = b?.m.packs[folder]
  const updated = readJson<Record<string, { commit: string; file: string }>>(join(cacheDir(), 'packs.json'))?.[folder]
  const pinned = cur?.packPins?.[pk?.repo ?? '']
  if (pinned && updated?.commit === pinned) return { commit: pinned, tgz: updated.file }
  if (updated && !pk?.pinned) return { commit: updated.commit, tgz: updated.file }
  if (pk) return { commit: pk.commit, tgz: join(b!.root, pk.file) }
  return updated ? { commit: updated.commit, tgz: updated.file } : undefined
}

/** Put an app's node packs in place; their Python packages into ComfyUI's environment. Optional ones may fail. */
async function ensurePacks(id: StudioAppId, cur: InstalledApp, signal: AbortSignal): Promise<{ changed: boolean; failed: string[] }> {
  const def = studioApp(id)!
  const list = [...new Set([...(cur.packs.length ? cur.packs : def.packs), ...(cur.optionalPacks.length ? cur.optionalPacks : (def.optionalPacks ?? []))])]
  const optional = new Set(cur.optionalPacks.length ? cur.optionalPacks : (def.optionalPacks ?? []))
  const rec = packs()
  let anyChanged = false
  const failed: string[] = []
  const venv = engineVenv()
  let uv: string | undefined
  for (const [i, folder] of list.entries()) {
    if (signal.aborted) throw new Error('Canceled')
    if (userHasPack(folder)) {
      logLine(id, `${folder}: your ComfyUI has it already — using yours`)
      continue
    }
    const want = wantedPack(folder, cur)
    if (!want?.tgz || !existsSync(want.tgz)) {
      if (!optional.has(folder)) throw new Error(`${folder} isn’t in this copy of Stitch (a dev checkout: run \`npm run studio-apps\`).`)
      logLine(id, `${folder}: not in this copy of Stitch`)
      failed.push(folder)
      continue
    }
    const dir = join(nodesDir(), folder)
    const have = rec[folder]
    setStep(id, 'packs', `ComfyUI node packs (${i + 1}/${list.length}): ${folder}`, i / list.length)
    if (have?.commit !== want.commit || !existsSync(dir)) {
      // unpacked and kept outside nodes/: ComfyUI loads every folder in there (`pack-copies.ts`)
      const tmp = join(packStagingRoot(), folder)
      await unpackTgz(want.tgz, tmp, signal)
      const had = swapIn(nodesDir(), packPrevRoot(), folder, tmp)
      rec[folder] = { commit: want.commit, at: Date.now(), reqs: false, ...(had && have?.commit ? { prev: have.commit } : {}) }
      savePacks(rec)
      anyChanged = true
    }
    if (!rec[folder].reqs) {
      const reqFile = ['requirements-no-cupy.txt', 'requirements.txt'].map((f) => join(dir, f)).find((f) => existsSync(f) && (folder !== 'ComfyUI-Frame-Interpolation' || f.endsWith('no-cupy.txt')))
      if (!reqFile) rec[folder] = { ...rec[folder], reqs: true }
      else if (!venv) {
        logLine(id, `${folder}: its Python packages go into ComfyUI's own environment — Stitch's ComfyUI isn't the one in use, so install them there (pip install -r ${reqFile})`)
        rec[folder] = { ...rec[folder], reqs: true }
      } else {
        uv ??= await fetchUv({ log: (s) => logLine(id, s), canceled: () => signal.aborted })
        const tool = uv
        // `git+` dependencies need the Git program, which many PCs don't have: the same source as GitHub's archive
        const text = readFileSync(reqFile, 'utf8')
        const free = gitFreeRequirements(text)
        const reqs = free === text ? reqFile : join(dirname(reqFile), '.stitch-requirements.txt')
        if (reqs !== reqFile) writeFileSync(reqs, free)
        const install = (): Promise<unknown> => run(tool, ['pip', 'install', '--python', venv.python, '--constraint', venv.constraints, '-r', reqs], { env: venv.env, log: (s) => !/^\s*[+-~] /.test(s) && logLine(id, s), signal, timeoutMs: 30 * 60_000 })
        try {
          await install().catch(async (err: unknown) => {
            // a package the running ComfyUI has loaded (opencv's cv2.pyd, which another pack brought in) can't be
            // replaced under it on Windows: once more with Stitch's ComfyUIs stopped (after their renders)
            if (!FILE_IN_USE.test(err instanceof Error ? err.message : String(err))) throw err
            logLine(id, `${folder}: ComfyUI has one of these packages open — installing them with ComfyUI stopped for a moment`)
            setStep(id, 'packs', `ComfyUI node packs (${i + 1}/${list.length}): ${folder} — ComfyUI stopped for a moment`, i / list.length)
            await withComfyStopped(install, signal)
          })
          rec[folder] = { ...rec[folder], reqs: true, error: undefined }
          anyChanged = true
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          rec[folder] = { ...rec[folder], reqs: false, error: msg.slice(0, 300) }
          logLine(id, `${folder}: its Python packages didn’t install — ${msg}`)
          if (!optional.has(folder)) {
            savePacks(rec)
            throw new Error(`${folder}’s Python packages didn’t install: ${msg}`)
          }
          failed.push(folder)
        }
      }
      savePacks(rec)
    }
  }
  return { changed: anyChanged, failed }
}

/** Packs an app needs that aren't in place, and ones ComfyUI failed to import (its log's IMPORT FAILED lines). */
function packHealth(id: StudioAppId, cur?: InstalledApp): { missing: string[]; failed: string[] } {
  const def = studioApp(id)!
  const need = cur?.packs.length ? cur.packs : def.packs
  const rec = packs()
  const missing = need.filter((f) => !userHasPack(f) && (!rec[f] || !rec[f].reqs || !existsSync(join(nodesDir(), f))))
  const logs = allInstances().flatMap((i) => processLogs(i.connector.id).slice(-400))
  const failed = [...need, ...(cur?.optionalPacks ?? def.optionalPacks ?? [])].filter((f) => logs.some((l) => /IMPORT FAILED/i.test(l) && l.toLowerCase().includes(f.toLowerCase())))
  return { missing, failed }
}

// ─── Node.js and Python ──────────────────────────────────────────────────────

/** The Node.js the Node apps run on (unpacked from the installer the first time). */
export async function ensureNode(id: StudioAppId, signal?: AbortSignal): Promise<string> {
  const b = bundleManifest()
  if (!b) throw new Error('This copy of Stitch doesn’t include the studio apps (a dev checkout: run `npm run studio-apps`).')
  const name = b.m.node.file.split('/').pop()!.replace(/\.zip$/i, '')
  const dir = join(home(), 'node', name)
  if (existsSync(join(dir, 'node.exe'))) return dir
  setStep(id, 'unpacking', `Node.js ${b.m.node.version}`)
  mkdirSync(join(home(), 'node'), { recursive: true })
  await run(TAR, ['-xf', join(b.root, b.m.node.file), '-C', join(home(), 'node')], { signal, timeoutMs: 10 * 60_000 })
  if (!existsSync(join(dir, 'node.exe'))) throw new Error('Node.js didn’t unpack')
  return dir
}

const pyEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', UV_PYTHON_INSTALL_DIR: pythonDir(), UV_NO_PROGRESS: '1', NO_COLOR: '1' }
  for (const k of ['PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'CONDA_PREFIX']) delete env[k]
  return env
}

/** A Python environment with these packages (uv; CPython 3.12 managed by uv). `key` re-installs when it changes. */
async function ensureVenv(id: StudioAppId, name: string, install: string[][], key: string, signal: AbortSignal): Promise<string> {
  const py = venvPython(name)
  const mark = join(venvDir(name), '.stitch.json')
  if (existsSync(py) && readJson<{ key: string }>(mark)?.key === key) return py
  setStep(id, 'python', `Python environment (${name})`)
  const uv = await fetchUv({ log: (s) => logLine(id, s), canceled: () => signal.aborted })
  if (!existsSync(py)) await run(uv, ['venv', '--python', '3.12', '--python-preference', 'only-managed', '--seed', '--no-project', venvDir(name)], { env: pyEnv(), log: (s) => logLine(id, s), signal, timeoutMs: 15 * 60_000 })
  for (const args of install) await run(uv, ['pip', 'install', '--python', py, ...args], { env: pyEnv(), log: (s) => !/^\s*[+-~] /.test(s) && logLine(id, s), signal, timeoutMs: 30 * 60_000 })
  writeJson(mark, { key, at: Date.now() })
  return py
}

/** comfy-api-proxy (the Comfy API v2 in front of ComfyUI) — and OPENjutsu's fix for its live progress when it's here. */
async function ensureProxy(id: StudioAppId, signal: AbortSignal): Promise<string> {
  const b = bundleManifest()!
  const spec = `${b.m.proxy.package}==${b.m.proxy.version}`
  const jutsu = appCode('openjutsu')
  const patch = jutsu && existsSync(join(jutsu, 'patch_proxy.py')) ? join(jutsu, 'patch_proxy.py') : undefined
  const py = await ensureVenv(id, 'proxy', [[spec, 'aiohttp']], `${spec}|${patch ? installedApp('openjutsu')?.commit : ''}`, signal)
  if (patch) await run(py, [patch], { env: pyEnv(), log: (s) => logLine(id, s), signal, timeoutMs: 60_000 }).catch((err) => logLine(id, `The proxy’s progress fix didn’t apply: ${err instanceof Error ? err.message : err}`))
  return venvBin('proxy', 'comfy-api-proxy')
}

/** The app's own Python environment (the apps that are Python). */
async function ensureAppPython(id: StudioAppId, code: string, cur: InstalledApp, signal: AbortSignal): Promise<string | undefined> {
  const b = bundleManifest()!
  const proxy = `${b.m.proxy.package}==${b.m.proxy.version}`
  if (id === 'backlot') return ensureVenv(id, 'backlot', [['-r', join(code, 'requirements.txt'), proxy]], cur.commit, signal)
  if (id === 'reangle') return ensureVenv(id, 'reangle', [['-r', join(code, 'backend', 'requirements.txt')]], cur.commit, signal)
  if (id === 'openkatana') return ensureVenv(id, 'openkatana', [[`${code}[text,vision,mcp,local-comfy]`]], cur.commit, signal)
  return undefined
}

// ─── Code on this PC ─────────────────────────────────────────────────────────

/** The bundled version unpacked (first time, or when this Stitch brings a newer one than what's there). */
async function ensureCode(id: StudioAppId, signal: AbortSignal): Promise<InstalledApp> {
  const cur = installedApp(id)
  const b = bundleManifest()
  const bundled = b?.m.apps[id]
  if (cur && (!bundled || cur.commit === bundled.commit || cur.source === 'updated')) return cur
  if (!bundled || !b) {
    if (cur) return cur
    throw new Error('This copy of Stitch doesn’t include this app (a dev checkout: run `npm run studio-apps`).')
  }
  setStep(id, 'unpacking', `${studioApp(id)!.name} ${bundled.version}`)
  const dir = join(appRoot(id), bundled.version)
  await unpackTgz(join(b.root, bundled.file), `${dir}.new`, signal)
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  renameSync(`${dir}.new`, dir)
  const next: InstalledApp = { version: bundled.version, commit: bundled.commit, dir: bundled.version, source: 'bundled', models: bundled.models, packs: bundled.packs, optionalPacks: bundled.optionalPacks, at: Date.now(), ...(cur ? { previous: withoutPrevious(cur) } : {}) }
  writeJson(currentFile(id), next)
  return next
}

// ─── Setup ───────────────────────────────────────────────────────────────────

let chain: Promise<unknown> = Promise.resolve()
/** One setup / update at a time (they share ComfyUI's Python and the downloads). */
export function queued<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn)
  chain = p.catch(() => undefined)
  return p
}

const aborts = new Map<StudioAppId, AbortController>()

export function setupApp(id: StudioAppId): Promise<StudioAppStatus> {
  const def = studioApp(id)
  if (!def) throw new Error(`No studio app “${id}”.`)
  return queued(async () => {
    const l = L(id)
    const ac = new AbortController()
    aborts.set(id, ac)
    if (l.state === 'stopped' || l.state === 'error') l.state = 'setting-up'
    l.error = undefined
    changed()
    try {
      if (def.registry) {
        await setupRegistry(def)
      } else {
        const cur = await ensureCode(id, ac.signal)
        const code = appCode(id, cur)!
        if (def.runtime === 'node') await ensureNode(id, ac.signal)
        if (def.proxy) await ensureProxy(id, ac.signal)
        await ensureAppPython(id, code, cur, ac.signal)
        if (id === 'openkatana') await openKatanaProject(code, ac.signal)
        const r = await ensurePacks(id, cur, ac.signal)
        if (r.failed.length) logLine(id, `Optional node packs that didn’t come in: ${r.failed.join(', ')} — the features that use them won’t work`)
        if (r.changed && restartLocalComfyWhenIdle()) {
          setStep(id, 'restarting', 'Restarting ComfyUI to load the node packs (after renders in progress)')
        }
      }
      logLine(id, `✓ ${def.name} is set up`)
      if (l.state === 'setting-up') l.state = 'stopped'
    } catch (err) {
      l.state = 'error'
      l.error = err instanceof Error ? err.message : String(err)
      logLine(id, `✗ ${l.error}`)
      throw err
    } finally {
      aborts.delete(id)
      setStep(id, undefined)
    }
    return appStatus(id)
  })
}

/** ComfyArt: from the Comfy Registry through ComfyUI Manager (its canvas's licence keeps it out of the installer). */
async function setupRegistry(def: StudioAppDef): Promise<void> {
  if (userHasPack('ComfyArt') || userHasPack(def.registry!)) return
  setStep(def.id, 'packs', 'Installing it from the Comfy Registry with ComfyUI Manager')
  const inst = await comfyUp(def.id)
  const found = (await searchPacks('ComfyArt', 10)).find((p) => p.repo?.toLowerCase().includes(def.repo.toLowerCase()) || p.id.toLowerCase() === def.registry)
  if (!found) throw new Error('ComfyArt isn’t in the Comfy Registry right now.')
  setStep(def.id, 'packs', `Installing ComfyArt ${found.version ?? ''} with ComfyUI Manager`.replace(/\s+with/, ' with'))
  const job = await installPack(found.id, inst.connector.id)
  for (let i = 0; i < 1800; i++) {
    const j = job
    if (j.state === 'done') return
    if (i % 15 === 0 && j.log.length) setStep(def.id, 'packs', j.state === 'restarting' ? 'Restarting ComfyUI to load ComfyArt' : `Installing ComfyArt with ComfyUI Manager · ${j.state}`)
    if (j.state === 'failed') throw new Error(j.error || 'ComfyUI Manager couldn’t install it.')
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('ComfyUI Manager is still installing it after 30 minutes.')
}

/** OpenKatana's first project (its Studio opens a project folder) in this profile's data. */
async function openKatanaProject(code: string, signal: AbortSignal): Promise<void> {
  const project = join(dataDir('openkatana'), 'projects', 'my-first-film')
  if (existsSync(join(project, 'project.json')) || existsSync(join(project, '.openkatana'))) return
  mkdirSync(dirname(project), { recursive: true })
  await run(venvPython('openkatana'), ['-m', 'openkatana', 'setup', '--project', project, '--name', 'My first film'], { cwd: code, env: pyEnv(), log: (s) => logLine('openkatana', s), signal, timeoutMs: 5 * 60_000 }).catch((err) => logLine('openkatana', `Its first project wasn’t made: ${err instanceof Error ? err.message : err}`))
}

export function setupDone(id: StudioAppId): boolean {
  const def = studioApp(id)!
  if (def.registry) return userHasPack('ComfyArt')
  const cur = installedApp(id)
  if (!cur) return false
  if (def.runtime === 'node' && !existsSync(join(home(), 'node'))) return false
  if (def.proxy && !existsSync(venvBin('proxy', 'comfy-api-proxy'))) return false
  if (['backlot', 'reangle', 'openkatana'].includes(id) && !existsSync(venvPython(id))) return false
  return !packHealth(id, cur).missing.length
}

// ─── ComfyUI ─────────────────────────────────────────────────────────────────

/** Stitch's ComfyUI on this PC, started when it isn't up (≤ 3 min). */
async function comfyUp(id: StudioAppId): Promise<Instance> {
  for (let i = 0; i < 180; i++) {
    const r = ensureLocalComfy()
    if (r.inst) return r.inst
    if (!r.starting) throw new Error('No ComfyUI on this PC: set up Stitch’s ComfyUI (Settings → GPUs) first.')
    if (i === 0) setStep(id, 'starting', 'Starting ComfyUI')
    await new Promise((res) => setTimeout(res, 1000))
  }
  throw new Error('ComfyUI didn’t start within 3 minutes — its log is in Settings → GPUs.')
}

// ─── Running ─────────────────────────────────────────────────────────────────

const portsFile = (): string => join(dataDir('openjutsu'), '..', 'ports.json')
const BASE_PORT: Record<string, number> = { openjutsu: 3710, freefield: 3720, reangle: 3730, openfield: 3740, backlot: 3750, openkatana: 3760, oscanvas: 3770, paintaplate: 3780, comfyart: 3790 }

function free(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = createServer()
    s.once('error', () => res(false))
    s.once('listening', () => s.close(() => res(true)))
    s.listen(port, '127.0.0.1')
  })
}

/** A port of its own, the same one each time (the page's browser storage is per origin). */
async function portFor(key: string, base: number): Promise<number> {
  const saved = readJson<Record<string, number>>(portsFile()) ?? {}
  const want = saved[key]
  if (want && (await free(want))) return want
  for (let p = base; p < base + 9; p++) {
    if (Object.entries(saved).some(([k, v]) => v === p && k !== key)) continue
    if (await free(p)) {
      writeJson(portsFile(), { ...saved, [key]: p })
      return p
    }
  }
  for (let p = 3800; p < 3990; p++) if (await free(p)) return p
  throw new Error('No free port on this PC')
}

function spawnLogged(id: StudioAppId, tag: string, cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcess {
  logLine(id, `$ ${tag}: ${cmd.split(/[\\/]/).pop()} ${args.join(' ').slice(0, 300)}`)
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true })
  const take = (c: Buffer): void => {
    for (const line of c.toString('utf8').split(/\r?\n/)) if (line.trim()) logLine(id, `[${tag}] ${line}`)
  }
  child.stdout?.on('data', take)
  child.stderr?.on('data', take)
  child.on('error', (err) => logLine(id, `[${tag}] couldn’t start: ${err.message}`))
  return child
}

function kill(child?: ChildProcess): void {
  if (!child || child.exitCode !== null || !child.pid) return
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
  else child.kill('SIGTERM')
}

async function waitHttp(url: string, child: ChildProcess | undefined, ms: number): Promise<void> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (child && child.exitCode !== null) throw new Error(`it exited with code ${child.exitCode}`)
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'manual' })
      // the body is always let go of: an unread one keeps undici's parser paused, and the socket ending under it later
      // (the app stopped) throws in main
      await r.body?.cancel().catch(() => undefined)
      if (r.status < 500) return
    } catch {
      /* not yet */
    }
    await new Promise((res) => setTimeout(res, 700))
  }
  throw new Error(`it didn’t answer at ${url} within ${Math.round(ms / 1000)} s`)
}

async function baseEnv(nodeDir?: string): Promise<NodeJS.ProcessEnv> {
  const ffmpeg = await detectFfmpeg().catch(() => undefined)
  const sep = process.platform === 'win32' ? ';' : ':'
  const path = [nodeDir, ffmpeg ? dirname(ffmpeg) : undefined, process.env.PATH].filter(Boolean).join(sep)
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: path, NEXT_TELEMETRY_DISABLED: '1', PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', NO_COLOR: '1' }
  for (const k of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV']) delete env[k]
  if (ffmpeg) {
    env.FFMPEG_BIN = ffmpeg
    const probe = ffmpeg.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace('ffmpeg', 'ffprobe'))
    if (existsSync(probe)) env.FFPROBE_BIN = probe
  }
  return env
}

/** The command that starts an app and what it reads from its environment (each app's own variables). */
async function command(id: StudioAppId, code: string, port: number, comfy: string, proxy: string | undefined): Promise<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv; health: string }> {
  const data = dataDir(id)
  mkdirSync(data, { recursive: true })
  const b = bundleManifest()!
  const nodeDir = join(home(), 'node', b.m.node.file.split('/').pop()!.replace(/\.zip$/i, ''))
  const node = join(nodeDir, 'node.exe')
  const env = await baseEnv(nodeDir)
  const url = `http://127.0.0.1:${port}`
  switch (id) {
    case 'openjutsu':
      // its uploads stream to the temp folder: one in its data, so a big video never lands on a crowded C:\Temp
      mkdirSync(join(data, 'tmp'), { recursive: true })
      return { cmd: node, args: [join(code, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '--hostname', '127.0.0.1', '--port', String(port)], env: { ...env, COMFY_BASE_URL: proxy, COMFYUI_URL: comfy, COMFY_API_KEY: '', TMP: join(data, 'tmp'), TEMP: join(data, 'tmp') }, health: url }
    case 'freefield':
      // straight at the proxy (Freefield's gateway only adds a token check and unloading between apps)
      return { cmd: node, args: ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', join(code, 'server', 'server.ts')], env: { ...env, PORT: String(port), FREEFIELD_HOST: '127.0.0.1', COMFY_BASE_URL: proxy, FREEFIELD_OUT: join(data, 'out') }, health: url }
    case 'openfield': {
      const token = getSecret('huggingface')
      return {
        cmd: node,
        args: [join(code, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(code, 'server', 'index.ts'), '--production'],
        env: { ...env, NODE_ENV: 'production', OPENFIELD_PORT: String(port), OPENFIELD_HOST: '127.0.0.1', COMFY_URL: comfy, COMFY_BASE_URL: proxy, COMFY_PROXY_BIN: venvBin('proxy', 'comfy-api-proxy'), OPENFIELD_OUTPUT: join(data, 'output'), OPENFIELD_DATA: join(data, 'data'), COMFY_MODELS_DIR: join(comfyHome() ?? data, 'models'), ...(token ? { HF_TOKEN: token } : {}) },
        health: url
      }
    }
    case 'oscanvas':
      return { cmd: node, args: [join(code, 'server', 'app.mjs')], env: { ...env, PORT: String(port), HOST: '127.0.0.1', COMFY_URL: comfy }, health: url }
    case 'backlot':
      return { cmd: venvPython('backlot'), args: [join(code, 'app', 'server.py')], env: { ...env, PORT: String(port), BACKLOT_COMFY_URL: proxy, BACKLOT_COMFYUI_URL: comfy, BACKLOT_OUTPUT_DIR: join(data, 'output'), BACKLOT_NO_OPEN: '1' }, health: `${url}/api/status` }
    case 'reangle':
      // Its --reserve-vram check is for ComfyUI launched by hand; Stitch's ComfyUI keeps its own headroom, and
      // ReAngle's own free-VRAM check (RESHOOT_MIN_FREE_VRAM_MB) and watchdog stay on.
      return { cmd: venvPython('reangle'), args: ['-m', 'uvicorn', 'reshoot.main:app', '--app-dir', join(code, 'backend'), '--host', '127.0.0.1', '--port', String(port)], env: { ...env, RESHOOT_BACKEND: 'local', COMFY_LOCAL_URL: comfy, RESHOOT_DATA: data, RESHOOT_REQUIRE_RESERVE_VRAM: '0' }, health: url }
    case 'openkatana': {
      const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => existsSync(p))
      return { cmd: venvPython('openkatana'), args: ['-m', 'openkatana', 'studio', join(data, 'projects', 'my-first-film'), '--port', String(port)], env: { ...env, COMFY_BASE_URL: proxy, COMFYUI_URL: comfy, ...(edge && !process.env.OPENKATANA_CHROME ? { OPENKATANA_CHROME: edge } : {}) }, health: url }
    }
    default:
      throw new Error(`${id} has no server of its own`)
  }
}

export function startApp(id: StudioAppId): Promise<StudioAppStatus> {
  const l = L(id)
  if (l.state === 'running' && l.url) return Promise.resolve(appStatus(id))
  if (l.busy) return l.busy as Promise<StudioAppStatus>
  const p = (async () => {
    const def = studioApp(id)!
    try {
      if (!setupDone(id)) await setupApp(id)
      l.state = 'starting'
      l.error = undefined
      changed()
      const inst = await comfyUp(id)
      const comfy = inst.connector.url.replace(/\/+$/, '')
      l.comfy = comfy
      // the app reaches it through the model gate: the models this PC has in another precision count as there
      const gate = await gateFor(comfy)
      if (def.runtime === 'comfy') {
        // its page is ComfyUI's own (a node pack serves it); it needs a ComfyUI that loaded the pack
        const deadline = Date.now() + 6 * 60_000
        while (Date.now() < deadline && !(await pageThere(`${comfy}${def.page}`))) await new Promise((r) => setTimeout(r, 2000))
        const view = await startView(id, gate, await portFor(`${id}:view`, BASE_PORT[id] + 2))
        l.viewPort = view
        l.url = `http://127.0.0.1:${view}${def.page}`
        l.state = 'running'
        l.lastSeen = Date.now()
        changed()
        return appStatus(id)
      }
      const cur = installedApp(id)!
      const code = appCode(id, cur)!
      let proxyUrl: string | undefined
      if (def.proxy) {
        const port = await portFor(`${id}:proxy`, BASE_PORT[id] + 5)
        const bin = venvBin('proxy', 'comfy-api-proxy')
        const state = join(dataDir(id), 'proxy')
        mkdirSync(state, { recursive: true })
        const args = ['run', '--comfyui', gate, '--port', String(port), '--state-dir', state, '--max-upload-mb', '1024', ...(comfyHome() ? ['--comfyui-base-dir', comfyHome()!] : [])]
        const child = spawnLogged(id, 'proxy', bin, args, { cwd: state, env: { ...(await baseEnv()), PYTHONUTF8: '1' } })
        l.proxy = { child, port }
        proxyUrl = `http://127.0.0.1:${port}`
        await waitHttp(`${proxyUrl}/api/v2/health`, child, 60_000).catch((err) => {
          throw new Error(`comfy-api-proxy didn’t start: ${err.message}`)
        })
      }
      const port = await portFor(id, BASE_PORT[id] ?? 3800)
      const spec = await command(id, code, port, gate, proxyUrl)
      setStep(id, 'starting', `Starting ${def.name}`)
      const child = spawnLogged(id, id, spec.cmd, spec.args, { cwd: code, env: spec.env })
      l.child = child
      l.port = port
      child.on('exit', (code) => {
        if (l.child !== child) return
        logLine(id, `${def.name} stopped (exit ${code})`)
        kill(l.proxy?.child)
        stopView(id)
        l.child = undefined
        l.proxy = undefined
        l.url = undefined
        if (l.state !== 'stopped') l.state = code === 0 || code === null ? 'stopped' : 'error'
        if (l.state === 'error') l.error = `${def.name} stopped (exit ${code}) — its log says why`
        changed()
      })
      await waitHttp(spec.health, child, 180_000)
      const view = await startView(id, `http://127.0.0.1:${port}`, await portFor(`${id}:view`, BASE_PORT[id] + 2))
      l.viewPort = view
      l.url = `http://127.0.0.1:${view}${def.page === '/' ? '/' : def.page}`
      l.state = 'running'
      l.lastSeen = Date.now()
      logLine(id, `✓ ${def.name} is running at ${l.url}`)
      return appStatus(id)
    } catch (err) {
      kill(l.child)
      kill(l.proxy?.child)
      l.child = undefined
      l.proxy = undefined
      l.state = 'error'
      l.error = err instanceof Error ? err.message : String(err)
      logLine(id, `✗ ${l.error}`)
      throw err
    } finally {
      l.busy = undefined
      setStep(id, undefined)
    }
  })()
  l.busy = p
  return p
}

async function pageThere(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) })
    await r.body?.cancel().catch(() => undefined)
    return r.ok
  } catch {
    return false
  }
}

export function stopApp(id: StudioAppId): void {
  const l = L(id)
  aborts.get(id)?.abort()
  l.state = 'stopped'
  kill(l.child)
  kill(l.proxy?.child)
  stopView(id)
  l.child = undefined
  l.proxy = undefined
  l.url = undefined
  closeTools(id)
  changed()
}

/** Restart a running app (an update switched its code) once ComfyUI has nothing of it rendering. */
export function restartWhenIdle(id: StudioAppId): void {
  const l = L(id)
  if (l.state !== 'running') return
  const tick = (): void => {
    const inst = allInstances().find((i) => i.connector.url.replace(/\/+$/, '') === l.comfy)
    if (inst && inst.queueRemaining > 0) return void setTimeout(tick, 5000)
    const viewing = l.viewers > 0
    stopApp(id)
    if (viewing) void startApp(id).catch(() => undefined)
  }
  tick()
}

/** The proxies running now (the outputs watcher asks them which jobs are theirs). */
export function runningProxies(): { id: StudioAppId; url: string; comfy?: string }[] {
  return [...live.entries()].filter(([, l]) => l.state === 'running' && l.proxy).map(([id, l]) => ({ id, url: `http://127.0.0.1:${l.proxy!.port}`, comfy: l.comfy }))
}

/** Running apps that talk to ComfyUI directly (their renders can't be told apart by job id). */
export function runningDirect(): { id: StudioAppId; comfy?: string }[] {
  return [...live.entries()].filter(([id, l]) => l.state === 'running' && !studioApp(id)?.proxy).map(([id, l]) => ({ id, comfy: l.comfy }))
}

/** A page this window's frames may show: a running studio app's own server. */
export function isStudioAppOrigin(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost')) return false
    const port = Number(u.port)
    return [...live.values()].some((l) => (l.viewPort === port || l.port === port) && (l.state === 'running' || l.state === 'starting'))
  } catch {
    return false
  }
}

// ─── Idle stop ───────────────────────────────────────────────────────────────

function idleTick(): void {
  const after = Math.max(2, getSettings().studioApps?.stopAfter ?? 20) * 60_000
  for (const [id, l] of live) {
    if (l.state !== 'running' || l.viewers > 0 || studioApp(id)?.runtime === 'comfy') continue
    if (Date.now() - l.lastSeen < after) continue
    const inst = allInstances().find((i) => i.connector.url.replace(/\/+$/, '') === l.comfy)
    if (inst && inst.queueRemaining > 0) continue
    logLine(id, `Stopping: nobody has looked at it for ${Math.round(after / 60_000)} minutes`)
    stopApp(id)
  }
}

// ─── MCP tools (OpenKatana, OpenField) for Stitch's agents ──────────────────

const tools = new Map<StudioAppId, McpClient>()
function closeTools(id: StudioAppId): void {
  tools.get(id)?.close?.()
  tools.delete(id)
}

async function mcpFor(id: StudioAppId): Promise<McpClient> {
  const have = tools.get(id)
  if (have?.alive) return have
  const def = studioApp(id)!
  if (id !== 'openkatana' && id !== 'openfield') throw new Error(`${def.name} has no tools for agents.`)
  const st = await startApp(id)
  const code = appCode(id)!
  const env = await baseEnv(join(home(), 'node', bundleManifest()!.m.node.file.split('/').pop()!.replace(/\.zip$/i, '')))
  const c =
    id === 'openkatana'
      ? new McpClient(venvPython('openkatana'), ['-m', 'openkatana', 'mcp', '--workspace', join(dataDir(id), 'projects')], env, code)
      : new McpClient(join(env.PATH!.split(';')[0], 'node.exe'), [join(code, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(code, 'mcp', 'server.ts')], { ...env, OPENFIELD_URL: st.url?.replace(/\/$/, '') }, code)
  await c.init('stitch')
  tools.set(id, c)
  return c
}

// ─── Status ──────────────────────────────────────────────────────────────────

export function appStatus(id: StudioAppId): StudioAppStatus {
  const def = studioApp(id)!
  const l = L(id)
  const cur = installedApp(id)
  const health = def.registry ? { missing: userHasPack('ComfyArt') ? [] : ['ComfyArt'], failed: [] } : packHealth(id, cur)
  const inst = allInstances().find((i) => i.connector.url.replace(/\/+$/, '') === l.comfy) ?? allInstances().find((i) => !i.connector.node && i.online)
  const tooOld = def.comfy && inst?.version && compareVersions(inst.version, def.comfy) < 0 ? inst.version : undefined
  return {
    id,
    installed: def.registry ? userHasPack('ComfyArt') : !!cur,
    ...(cur ? { version: cur.version, commit: cur.commit, source: cur.source } : def.registry ? { source: 'registry' as const } : {}),
    packsReady: !health.missing.length,
    packsMissing: health.missing,
    packsFailed: health.failed,
    ready: setupDone(id),
    state: l.state,
    ...(l.step ? { step: l.step, stepLabel: l.stepLabel, progress: l.progress } : {}),
    ...(l.error ? { error: l.error } : {}),
    ...(l.url ? { url: l.url } : {}),
    ...(l.comfy ? { comfy: l.comfy } : {}),
    ...(tooOld ? { comfyTooOld: tooOld } : {}),
    update: updateState(id),
    log: l.log.slice(-120),
    ...thumbOf(id, cur)
  }
}

/** Its card picture: the one an update made from its README, else the bundle's (none = Stitch's own art). */
function thumbOf(id: StudioAppId, cur: InstalledApp | undefined): { thumb?: string } {
  if (cur?.source === 'updated' && cur.thumb) return { thumb: cur.thumb }
  const b = bundleManifest()
  const t = b?.m.thumbs?.[id]
  return b && t?.file ? { thumb: join(b.root, t.file) } : {}
}

export function status(): StudioAppsStatus {
  const up = allInstances().some((i) => !i.connector.node && i.online)
  return {
    apps: STUDIO_APPS.map((a) => appStatus(a.id)),
    autoUpdate: getSettings().studioApps?.autoUpdate !== false,
    comfy: up ? 'ready' : engineVenv() || allInstances().some((i) => !i.connector.node) ? 'stopped' : 'missing',
    home: home()
  }
}

const idOf = (id: string): StudioAppId => {
  if (!studioApp(id)) throw new Error(`No studio app “${id}”.`)
  return id as StudioAppId
}

export function registerStudioApps(): void {
  // before every launch: copies an older Stitch kept inside nodes/ out of it, or ComfyUI loads them as second copies
  setExtraNodeDirs(() => {
    for (const name of tidyNodes(nodesDir(), packPrevRoot())) console.warn(`[studio-apps] moved ${name} out of ComfyUI's node folder`)
    return [nodesDir()]
  })
  watchPackStarts()
  // what the apps' own code asks for: the names the model gate may list as stand-ins (`model-gate.ts`)
  let wanted: { at: number; names: string[] } | undefined
  setWantedModels(() => {
    if (wanted && Date.now() - wanted.at < 60_000) return wanted.names
    const names = new Set<string>()
    for (const a of STUDIO_APPS) for (const m of installedApp(a.id)?.models ?? bundleManifest()?.m.apps[a.id]?.models ?? []) names.add(m.file.split('/').pop() ?? m.file)
    for (const a of freefieldApps()) for (const m of a.models) names.add(m.file.split('/').pop() ?? m.file)
    wanted = { at: Date.now(), names: [...names] }
    return wanted.names
  })
  handle('studioApps:status', () => status())
  handle('studioApps:setup', (id) => setupApp(idOf(id)))
  handle('studioApps:start', (id) => startApp(idOf(id)))
  handle('studioApps:stop', (id) => stopApp(idOf(id)))
  handle('studioApps:viewing', (id, on) => {
    const l = L(idOf(id))
    l.viewers = Math.max(0, l.viewers + (on ? 1 : -1))
    l.lastSeen = Date.now()
  })
  handle('studioApps:models', (id) => appModels(idOf(id)))
  handle('studioApps:theme', (id, css) => setAppTheme(idOf(id), css))
  handle('studioApps:download', (id, files) => downloadModels(idOf(id), files ?? undefined))
  handle('studioApps:checkUpdates', async (id) => {
    await checkUpdates(id ? idOf(id) : undefined, true)
    return status()
  })
  handle('studioApps:rollback', (id) => rollbackApp(idOf(id)))
  handle('studioApps:logs', (id) => L(idOf(id)).log.slice())
  handle('studioApps:openFolder', async (id, which) => {
    const dir = which === 'data' ? dataDir(idOf(id)) : (appCode(idOf(id)) ?? appRoot(idOf(id)))
    mkdirSync(dir, { recursive: true })
    await shell.openPath(dir)
  })
  handle('studioApps:tools', async (id) => {
    const c = await mcpFor(idOf(id))
    const r = await c.request<{ tools?: { name: string; description?: string; inputSchema?: unknown }[] }>('tools/list', {}, { timeoutMs: 60_000 })
    return (r.tools ?? []).map((t) => ({ name: t.name, description: t.description?.slice(0, 600), inputSchema: t.inputSchema }))
  })
  handle('studioApps:callTool', async (id, tool, args) => {
    const c = await mcpFor(idOf(id))
    return c.call(tool, args ?? {}, { timeoutMs: 30 * 60_000 })
  })
  setInterval(idleTick, 60_000).unref()
  startUpdates()
  startOutputs()
}

export function shutdownStudioApps(): void {
  for (const id of live.keys()) stopApp(id)
  stopGates()
}
