// Strata as one of Stitch's text engines (`@shared/strata`): the `strata` connector — every model installed in the Strata
// folder in use is one of its models, answered by Strata's server on 127.0.0.1 (OpenAI-compatible; thinking levels and
// tools through services/llm). Stitch finds that folder (Settings, Strata's own record of its installs, the engine of a
// Strata already running), starts the server on demand and stops what it started; a Strata the user runs themselves
// (its own window) is used as it is and only ever unloaded, never ended.
//
// Strata fills the GPUs it runs on (its expert cache takes what's free when it loads). So it takes turns: before it loads,
// idle models Stitch runs on those GPUs let go (llama.cpp, LM Studio models Stitch loaded, ComfyUI's cached models —
// they load again by themselves); and while it's idle, renders, other text engines and flows that need the GPUs get them
// — it's unloaded (`giveWay`) and the next request loads it again around whatever runs. Never under a reply (`inuse.ts`,
// and the server refuses /unload while a request runs).
import { shell } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { open, readFile as readFileAsync } from 'node:fs/promises'
import { createServer } from 'node:net'
import { freemem } from 'node:os'
import { join } from 'node:path'
import type { LlmConnector, LlmModelInfo } from '@shared/types'
import { STRATA_CONNECTOR, STRATA_LOAD_STEPS, STRATA_PORT, strataArenaBytes, strataGuessFiles, strataLoadStep, strataOf, strataSetupProgress, type StrataInstall, type StrataInstallRequest, type StrataLoad, type StrataModel, type StrataStatus } from '@shared/strata'
import { emit, handle } from '../../ipc'
import { getSecret, getSettings, onSettingsChanged, setSecret, updateSettings } from '../../settings'
import { dataDir, db } from '../../store'
import { gpuStats } from '../../cluster/hardware'
import { idleFor, modelUses, whenFree } from '../llm/inuse'
import { setStrataEngine } from '../llm'
import { setPromptProgressHook } from '../llm/openai'
import { releaseIdleLmStudio } from '../llm/lmstudio'
import { llamaState, stopLlama } from '../llama'
import { allInstances } from '../comfy'
import { listJobs } from '../comfy/jobs'
import { apiKeyOf, configs, configsAsync, describe, describeAsync, folderFactsAsync, folderOfEngine, isStrataFolder, isStrataFolderAsync, ownCopy, stitchDir, strataRegistry, venvPython, type OwnCopy, type StrataConfig } from './folder'
import { bundleDir, bundleVersion, catalog, forgetCatalog, makeCopy, places, plan, setupArgs, setupEnv } from './install'

/** Strata runs on CUDA: this PC's NVIDIA cards (an AMD card isn't one of its GPUs). */
const nvidiaGpus = async (): ReturnType<typeof gpuStats> => (await gpuStats()).filter((g) => (g.vendor ?? 'nvidia') === 'nvidia')

const MB = 2 ** 20
const GB = 2 ** 30
/** A reply in progress is waited for this long before a render gets the GPU anyway (it then shares, slowly). */
const ANSWER_WAIT = 5 * 60_000

let status: StrataStatus = { state: 'missing', models: [] }
let configsCache: { dir: string; list: StrataConfig[] } | null = null
/** The server Stitch started (a child, or one adopted from an earlier run of Stitch). */
let own: { pid: number; port: number; model: string; proc?: ChildProcess } | null = null
let starting: Promise<void> | null = null
let stopping = false
const serverLog: string[] = []
let install: { proc: ChildProcess; info: StrataInstall; lines: string[]; partial: string } | null = null
let lastInstall: StrataInstall | undefined
/** Stitch's own requests: the last one's end (idle unload counts the server's own clock too). */
let lastUse = 0
let registryNote = ''

const recordFile = (): string => join(dataDir(), 'strata.json')

function log(line: string): void {
  for (const l of line.split(/\r?\n|\r/)) {
    const t = l.trimEnd()
    if (!t) continue
    serverLog.push(t.slice(0, 600))
  }
  if (serverLog.length > 400) serverLog.splice(0, serverLog.length - 400)
}

function publish(next: StrataStatus): void {
  const changed = JSON.stringify(next) !== JSON.stringify(status)
  status = next
  if (changed) emit('strata:status', status)
}

const patch = (p: Partial<StrataStatus>): void => publish({ ...status, ...p })

// ─── The folder ──────────────────────────────────────────────────────────────

/** The Strata folder Stitch uses: the one chosen in Settings, else one Strata's own setup recorded (newest first). */
// ─── The folder, without blocking ─────────────────────────────────────────────
// Strata's folder and its model files sit on the drive it streams a 60–110 GB model from: a sync read there waits
// behind that read, and the status's reads froze the whole app for up to six minutes (the hang watchdog's log). What
// the status needs is kept here, read asynchronously in the background and a few seconds old at most.

let folderMemo: { at: number; dir: string | undefined; set: string | undefined } | null = null
let folderRun: Promise<void> | null = null

/** The Strata folder (the one Settings names, else Strata's own registry's), as last looked at. */
function folder(): string | undefined {
  const set = strataOf(getSettings()).dir
  if (folderMemo && folderMemo.set === set) {
    if (Date.now() - folderMemo.at > 30_000) void lookForFolder()
    return folderMemo.dir
  }
  // The first look (or another folder chosen): at once.
  const dir = isStrataFolder(set) ? set : set ? undefined : strataRegistry().installs.find((d) => isStrataFolder(d))
  folderMemo = { at: Date.now(), dir, set }
  return dir
}

function lookForFolder(): Promise<void> {
  folderRun ??= (async () => {
    const set = strataOf(getSettings()).dir
    let dir: string | undefined
    if (await isStrataFolderAsync(set)) dir = set
    else if (!set) {
      const base = process.platform === 'win32' ? join(process.env.APPDATA ?? '', 'Strata') : join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? '', '.config'), 'strata')
      const reg = await readFileAsync(join(base, 'settings.json'), 'utf8').then((t) => JSON.parse(t) as { installs?: unknown[] }, () => ({ installs: [] }))
      for (const d of (reg.installs ?? []).filter((x): x is string => typeof x === 'string')) if (await isStrataFolderAsync(d)) {
        dir = d
        break
      }
    }
    folderMemo = { at: Date.now(), dir, set }
  })().finally(() => {
    folderRun = null
  })
  return folderRun
}

interface Facts {
  dir: string
  at: number
  configs: StrataConfig[]
  models: StrataModel[]
  own?: OwnCopy
  version?: string
  engine?: string
  needsSetup: boolean
}
let facts: Facts | null = null
let factsRun: { dir: string; run: Promise<Facts> } | null = null

function loadFacts(dir: string): Promise<Facts> {
  if (factsRun?.dir === dir) return factsRun.run
  const run = (async (): Promise<Facts> => {
    const list = await configsAsync(dir)
    const models: StrataModel[] = []
    for (const c of list) models.push(await describeAsync(c))
    const f: Facts = { dir, at: Date.now(), configs: list, models, ...(await folderFactsAsync(dir)) }
    facts = f
    configsCache = { dir, list }
    return f
  })()
  factsRun = { dir, run }
  void run.finally(() => {
    if (factsRun?.run === run) factsRun = null
  }).catch(() => {})
  return run
}

/** The folder's facts: the last ones (a fresh read in the background when they're 15 s old, or `fresh`); waited for only when there are none yet — and then at most a few seconds. */
async function factsFor(dir: string, fresh = false): Promise<Facts | undefined> {
  const have = facts?.dir === dir ? facts : undefined
  if (have && !fresh && Date.now() - have.at < 15_000) return have
  const run = loadFacts(dir)
  if (have) return fresh ? Promise.race([run, new Promise<Facts>((r) => setTimeout(() => r(have), 3000))]) : have
  return Promise.race([run, new Promise<undefined>((r) => setTimeout(() => r(undefined), 5000))]).catch(() => undefined)
}

/** A config's description, from the facts when they're there (no disk access). */
function described(c: StrataConfig): StrataModel {
  return (facts?.dir && c.path.startsWith(facts.dir) ? facts.models.find((m) => m.id === c.tag) : undefined) ?? describe(c)
}

let bundled: { v: string | undefined } | null = null
const bundledVersion = (): string | undefined => (bundled ??= { v: bundleVersion() }).v

function folderConfigs(dir: string | undefined, fresh = false): StrataConfig[] {
  if (!dir) return []
  if (!fresh && configsCache?.dir === dir) return configsCache.list
  const list = configs(dir)
  configsCache = { dir, list }
  return list
}

/** The installed model a request or Start asks for: by config tag or the name its server answers with, else the default. */
function pickConfig(dir: string | undefined, want?: string): StrataConfig | undefined {
  const list = folderConfigs(dir)
  if (want) {
    const w = want.toLowerCase()
    const hit = list.find((c) => c.tag === w || String(c.cfg.model_name ?? '').toLowerCase() === w)
    if (hit) return hit
  }
  const set = strataOf(getSettings()).model
  return list.find((c) => c.tag === set) ?? list.find((c) => described(c).ready) ?? list[0]
}

// ─── Talking to the server ───────────────────────────────────────────────────

interface Health {
  status?: string
  model?: string
  max_context?: number
  images?: boolean
  api_key?: boolean
  loaded?: boolean
  service?: string
}

function keyFor(port: number): string | undefined {
  const c = folderConfigs(folder()).find((x) => (typeof x.cfg.port === 'number' ? x.cfg.port : STRATA_PORT) === port && apiKeyOf(x))
  return apiKeyOf(c) ?? apiKeyOf(folderConfigs(folder()).find((x) => apiKeyOf(x)))
}

async function call<T>(port: number, path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<{ status: number; body: T | null }> {
  const key = keyFor(port)
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      // Strata's control endpoints (/unload, /load) take JSON from clients without an Origin only.
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      ...(init.method === 'POST' ? { body: JSON.stringify(init.body ?? {}) } : {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? 3000)
    })
    const text = await res.text()
    let body: T | null = null
    try {
      body = text ? (JSON.parse(text) as T) : null
    } catch {
      /* not JSON */
    }
    return { status: res.status, body }
  } catch {
    return { status: 0, body: null }
  }
}

async function health(port: number): Promise<Health | null> {
  const r = await call<Health>(port, '/health', { timeoutMs: 2500 })
  return r.status === 200 && r.body?.service === 'strata' ? r.body : null
}

/** Ports a Strata may answer on: the one Stitch started, the installed models', the default. */
function ports(): number[] {
  // Dev: STITCH_STRATA_NO_DEFAULT_PORT=1 — tests never probe 8080 (a real Strata may be running there).
  const def = process.env.STITCH_STRATA_NO_DEFAULT_PORT ? [] : [STRATA_PORT]
  const list = [own?.port, ...folderConfigs(folder()).map((c) => (typeof c.cfg.port === 'number' ? c.cfg.port : STRATA_PORT)), ...def]
  return [...new Set(list.filter((p): p is number => typeof p === 'number'))]
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The Strata folder of the engine that runs now (a Strata the user started from another folder). */
async function runningFolder(): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined
  try {
    const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) =>
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-Process strata -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path"], { windowsHide: true, timeout: 8000 }, (err, out) => (err ? reject(err) : resolve({ stdout: out })))
    )
    for (const p of stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      const d = folderOfEngine(p)
      if (d) return d
    }
  } catch {
    /* no PowerShell answer */
  }
  return undefined
}

// ─── Loading, step by step ───────────────────────────────────────────────────
// The model takes a minute or several to load (tens of GB read into RAM, the GPUs filled): the engine's own log says
// what it's doing, and the RAM it has filled so far against the model's size gives the long step's progress.

let watch: { file?: string; offset: number; partial: string; load: StrataLoad; freeAt: number; arena?: number; timer: NodeJS.Timeout; port?: number } | null = null

/**
 * What a log file gained since `t.offset` (asynchronously: the log lives on the drive the model streams from). An
 * offset below 0 = start at its end — the first read only learns where that is.
 */
async function readNew(t: { file?: string; offset: number; partial: string }, max = 4 * 2 ** 20): Promise<string[]> {
  if (!t.file) return []
  const fh = await open(t.file, 'r').catch(() => null)
  if (!fh) return []
  try {
    const size = (await fh.stat()).size
    if (t.offset < 0) {
      t.offset = size
      return []
    }
    if (size < t.offset) t.offset = 0
    if (size === t.offset) return []
    const len = Math.min(size - t.offset, max)
    const buf = Buffer.alloc(len)
    const { bytesRead } = await fh.read(buf, 0, len, t.offset)
    t.offset += bytesRead
    const parts = (t.partial + buf.subarray(0, bytesRead).toString('utf8')).split(/\r?\n|\r/)
    t.partial = parts.pop() ?? ''
    return parts
  } catch {
    return []
  } finally {
    await fh.close().catch(() => {})
  }
}

/** One engine line: the step it belongs to moves the load on (never back). */
function feedLoad(line: string): void {
  if (!watch) return
  const hit = strataLoadStep(line)
  if (!hit) return
  const order: string[] = STRATA_LOAD_STEPS.map((x) => x.id)
  const cur = order.indexOf(watch.load.step)
  const at = order.indexOf(hit.step)
  const now = Date.now()
  // A new engine start in the same log (an unloaded model loading again) begins again.
  if (hit.step === 'start' && cur > 0) {
    watch.load = { ...watch.load, step: 'start', done: [], stepAt: now, detail: undefined, progress: undefined }
    watch.freeAt = freemem()
    return
  }
  if (at < cur) return
  if (at > cur) {
    watch.load = { ...watch.load, done: [...watch.load.done, { step: watch.load.step, ms: now - watch.load.stepAt }], step: hit.step, stepAt: now, detail: hit.detail, progress: undefined }
    if (hit.step === 'experts') watch.freeAt = freemem()
  } else if (hit.detail) watch.load = { ...watch.load, detail: hit.detail }
  if (hit.done) watch.load = { ...watch.load, progress: 1 }
}

function watchLoad(reason: StrataLoad['reason'], c: StrataConfig | undefined, port?: number): void {
  if (watch) {
    if (port) watch.port = port
    return
  }
  const file = typeof c?.cfg.log === 'string' && c.cfg.log ? c.cfg.log : undefined
  const now = Date.now()
  watch = {
    file,
    offset: -1,
    partial: '',
    load: { step: 'start', done: [], startedAt: now, stepAt: now, reason },
    freeAt: freemem(),
    arena: strataArenaBytes(c?.tag),
    port,
    timer: setInterval(() => void watchTick(), 600)
  }
  patch({ load: watch.load })
}

let ticking = false
async function watchTick(): Promise<void> {
  const w = watch
  if (!w || ticking) return
  ticking = true
  try {
    for (const line of await readNew(w)) feedLoad(line)
    // The long step: RAM filled since it began, against what the model's experts take.
    if (w.load.step === 'experts' && w.arena && w.load.progress !== 1) {
      const filled = Math.max(0, w.freeAt - freemem())
      if (filled > 512 * MB) w.load = { ...w.load, progress: Math.min(0.97, filled / w.arena) }
    }
    // The server's own words for a step the engine says nothing about yet ("reading the model's weights").
    if (!w.load.detail && status.step && /reading|loaded|almost ready|starting the engine/i.test(status.step)) w.load = { ...w.load, detail: status.step.replace(/^starting the engine:\s*/i, '').replace(/\s*\.\.\.\s*$/, '') }
    if (watch === w) patch({ load: w.load })
    // Done: it answers with the model in.
    const port = w.port ?? status.port
    if (port && watch === w) {
      const h = await health(port)
      if (h && h.loaded !== false) endLoad()
    }
    if (watch === w && Date.now() - w.load.startedAt > 30 * 60_000) endLoad()
  } finally {
    ticking = false
  }
}

function endLoad(): void {
  if (!watch) return
  clearInterval(watch.timer)
  const w = watch
  watch = null
  const total = Date.now() - w.load.startedAt
  if (total > 5000) console.log(`[strata] loaded in ${Math.round(total / 1000)} s (${[...w.load.done, { step: w.load.step, ms: Date.now() - w.load.stepAt }].map((d) => `${d.step} ${Math.round(d.ms / 1000)} s`).join(', ')})`)
  patch({ load: undefined, step: undefined })
}

// The server's output (Stitch-started: its file): the log, and what it says while it starts.
let follow: { file: string; offset: number; partial: string; timer: NodeJS.Timeout; busy?: boolean } | null = null

function followServer(file: string): void {
  if (follow) clearInterval(follow.timer)
  const f = { file, offset: -1, partial: '', timer: setInterval(() => void readServer(), 700) }
  follow = f
}

async function readServer(): Promise<void> {
  const f = follow
  if (!f || f.busy) return
  f.busy = true
  try {
    const lines = (await readNew(f, 2 ** 20)).map((x) => x.trim()).filter(Boolean)
    for (const l of lines) log(l)
    // Without an engine log of its own (an older config), the server's output tells the steps.
    if (watch && !watch.file) for (const l of lines) feedLoad(l)
    const last = lines.filter((l) => !/please wait|don't close this window|still starting/i.test(l)).pop()
    if (last && (starting || watch)) patch({ step: last.replace(/^\[strata\]\s*/, '').slice(0, 160) })
  } catch {
    /* not there yet */
  } finally {
    f.busy = false
  }
  // Nothing more to follow once Stitch's server is gone.
  if (!own && !starting) {
    clearInterval(f.timer)
    if (follow === f) follow = null
  }
}

// ─── Status ──────────────────────────────────────────────────────────────────

let found = false
/** The read in progress: callers share it (a deep one runs after it, so it sees what changed meanwhile). */
let reading: Promise<StrataStatus> | null = null
let readingDeep = false

/** Read everything again: the folder, its models, the server. */
function refresh(deep = false): Promise<StrataStatus> {
  if (reading && (!deep || readingDeep)) return reading
  const before = reading
  const run = (async () => {
    if (before) await before.catch(() => {})
    return readStatus(deep)
  })()
  reading = run
  readingDeep = deep
  void run.finally(() => {
    if (reading === run) reading = null
  }).catch(() => {})
  return run
}

async function readStatus(deep: boolean): Promise<StrataStatus> {
  {
    let dir = folder()
    if (deep) void lookForFolder()
    const f = dir ? await factsFor(dir, deep) : undefined
    const models = f?.models ?? []
    let server: { port: number; h: Health } | undefined
    for (const p of ports()) {
      const h = await health(p)
      if (h) {
        server = { port: p, h }
        break
      }
    }
    // A Strata running from a folder Stitch doesn't know yet: that folder is the one (once).
    if (server && !dir && !found) {
      found = true
      const d = await runningFolder()
      if (d) {
        dir = d
        registryNote = d
      }
    }
    if (own && !server && own.proc === undefined && !alive(own.pid)) own = null
    const mine = !!own && !!server && own.port === server.port
    const cfgs = f?.configs ?? (dir && configsCache?.dir === dir ? configsCache.list : [])
    const running = server ? cfgs.find((c) => String(c.cfg.model_name ?? c.tag).toLowerCase() === String(server!.h.model ?? '').toLowerCase()) : undefined
    const def = pickConfig(dir)
    const ownC = f?.own
    const busy = server ? await call<{ busy?: boolean; phase?: string; tokens_per_s?: number }>(server.port, '/status') : null
    const props = server && deep ? await call<{ total_slots?: number }>(server.port, '/props') : null
    let gpus = status.gpus
    if (deep || server) {
      const want = new Set(describeRunning(running)?.gpus ?? [])
      const all = await nvidiaGpus().catch(() => [])
      gpus = all.filter((g) => !want.size || want.has(g.index)).map((g) => ({ index: g.index, used: g.memUsed, total: g.memTotal }))
    }
    const st = cfg()
    const next: StrataStatus = {
      state: starting ? 'starting' : stopping ? 'stopping' : server ? 'running' : dir ? (status.state === 'error' ? 'error' : 'stopped') : 'missing',
      ...(dir ? { dir } : {}),
      ...(ownC ? { own: true } : {}),
      ...(bundledVersion() ? { bundled: bundledVersion() } : {}),
      ...(f?.version ? { version: f.version } : {}),
      ...(f?.needsSetup ? { needsSetup: true } : {}),
      ...(f?.engine ? { engine: f.engine } : {}),
      models,
      ...(def ? { defaultModel: def.tag } : {}),
      ...(server ? { port: server.port, url: `http://127.0.0.1:${server.port}/v1`, external: !mine, loaded: server.h.loaded !== false, context: server.h.max_context, images: !!server.h.images } : {}),
      ...(server ? { modelName: server.h.model, ...(running ? { modelId: running.tag } : {}) } : {}),
      ...(busy?.body ? { busy: !!busy.body.busy, ...(busy.body.busy && busy.body.phase ? { phase: busy.body.phase } : {}), ...(busy.body.busy && busy.body.tokens_per_s ? { tokensPerSecond: busy.body.tokens_per_s } : {}) } : {}),
      ...(props?.body?.total_slots ? { slots: props.body.total_slots } : status.slots && server ? { slots: status.slots } : {}),
      ...(gpus?.length ? { gpus } : {}),
      ...(starting && status.step ? { step: status.step } : {}),
      ...(watch ? { load: watch.load } : {}),
      ...(status.reading ? { reading: status.reading } : {}),
      ...(status.state === 'error' && status.error && !server ? { error: status.error } : {}),
      ...(server && server.h.loaded !== false && st.idleUnload > 0 && lastActive() ? { unloadAt: lastActive() + st.idleUnload * 60_000 } : {}),
      ...(install ? { install: install.info } : lastInstall ? { install: lastInstall } : {})
    }
    publish(next)
    syncConnector()
    return status
  }
}

function describeRunning(c: StrataConfig | undefined): StrataModel | undefined {
  return c ? described(c) : undefined
}

/** The server's own clock of its last request (other apps use it too: idle unload counts those). */
let serverLast = 0
function lastActive(): number {
  return Math.max(lastUse, serverLast)
}

const cfg = (): ReturnType<typeof strataOf> => strataOf(getSettings())

/** The connector: every installed model (and the one running, if it's another). */
function syncConnector(): void {
  const col = db('connectors')
  const prev = col.get(STRATA_CONNECTOR) as LlmConnector | undefined
  if (!status.dir && status.state !== 'running') return
  const infos: LlmModelInfo[] = status.models.map((m) => ({ id: m.name, name: m.title, ...(m.context ? { contextLength: m.context } : {}), vision: m.images, toolUse: true, thinks: true }))
  if (status.modelName && !infos.some((m) => m.id === status.modelName)) infos.unshift({ id: status.modelName, name: status.modelName, ...(status.context ? { contextLength: status.context } : {}), vision: !!status.images, toolUse: true, thinks: true })
  // The running one first, then the default.
  infos.sort((a, b) => Number(b.id === status.modelName) - Number(a.id === status.modelName))
  const def = pickConfig(status.dir)
  const port = status.port ?? (def ? described(def).port : STRATA_PORT)
  const key = status.port ? keyFor(status.port) : undefined
  if (key && getSecret(STRATA_CONNECTOR) !== key) setSecret(STRATA_CONNECTOR, key)
  const next: LlmConnector = {
    id: STRATA_CONNECTOR,
    name: 'Strata',
    category: 'llm',
    kind: 'strata',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    hasKey: !!key,
    enabled: prev?.enabled ?? true,
    createdAt: prev?.createdAt ?? Date.now(),
    models: infos
  }
  if (JSON.stringify(prev) !== JSON.stringify(next)) col.put(next)
}

/** The model list for the connector. */
export async function strataModels(): Promise<LlmModelInfo[]> {
  await refresh(true)
  return (db('connectors').get(STRATA_CONNECTOR) as LlmConnector | undefined)?.models ?? []
}

/** Strata's own page (this window's /strata frame may show it, and only while it runs). */
export function isStrataOrigin(url: string): boolean {
  if (!status.port) return false
  try {
    const u = new URL(url)
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === status.port
  } catch {
    return false
  }
}

export function strataStatus(): StrataStatus {
  return status
}

// ─── Making room, giving way ─────────────────────────────────────────────────

/** GPUs Strata uses (nvidia-smi numbers); every GPU of this PC when its config doesn't say. */
async function strataGpus(c?: StrataConfig): Promise<number[]> {
  const m = describeRunning(c ?? pickConfig(status.dir, status.modelId))
  if (m?.gpus?.length) return m.gpus
  return (await nvidiaGpus().catch(() => [])).map((g) => g.index)
}

/**
 * Before Strata's engine loads: idle models Stitch runs on its GPUs let go — Stitch's llama.cpp engine, LM Studio models
 * Stitch loaded, ComfyUI instances' cached models (they load again from RAM on the next render). The user's own LM Studio
 * models and anything working stay.
 */
async function makeRoom(c?: StrataConfig): Promise<void> {
  const gpus = new Set(await strataGpus(c))
  const notes: string[] = []
  const ls = llamaState()
  if ((ls.state === 'running' || ls.state === 'starting') && !modelUses({ kind: 'llamacpp' }) && idleFor({ kind: 'llamacpp' }) > 30_000) {
    const here = (ls.plan?.devices ?? []).some((d) => d.key.startsWith('local:') && gpus.has(Number(d.key.slice(6))) && d.bytes > 256 * MB)
    if (here) {
      stopLlama()
      notes.push('llama.cpp')
    }
  }
  const lms = db('connectors')
    .list()
    .filter((x): x is LlmConnector => x.category === 'llm' && x.kind === 'lmstudio' && x.enabled)
  if (lms.length) {
    const n = await releaseIdleLmStudio(lms, getSecret, 14 * GB, 30_000).catch(() => 0)
    if (n) notes.push(`${n} LM Studio model${n === 1 ? '' : 's'}`)
  }
  const jobs = listJobs()
  for (const inst of allInstances()) {
    if (!inst.online || inst.connector.node || inst.queueRemaining > 0) continue
    const dev = inst.connector.managed?.cudaDevice
    if (dev !== undefined && !gpus.has(dev)) continue
    if (dev === undefined && gpus.size > 0 && !inst.connector.managed && !/127\.0\.0\.1|localhost/.test(inst.connector.url)) continue
    if (jobs.some((j) => j.connectorId === inst.connector.id && (j.status === 'running' || (j.status === 'queued' && j.promptId)))) continue
    try {
      await fetch(`${inst.connector.url.replace(/\/+$/, '')}/free`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unload_models: true }), signal: AbortSignal.timeout(8000) })
      notes.push(inst.connector.name)
    } catch {
      /* it may be stopping */
    }
  }
  if (notes.length) {
    console.log(`[strata] made room before loading: ${notes.join(', ')}`)
    await new Promise((r) => setTimeout(r, 1200))
  }
}

let giving: Promise<boolean> | null = null

/**
 * Something else needs Strata's GPUs (a render, another text engine, a flow): while it's idle — or once the reply in
 * progress is done (up to `waitMs`) — Strata is unloaded. True when the GPUs are free of it (or it wasn't there).
 * `gpus` = the GPUs needed (undefined = any of this PC's).
 */
export async function strataGiveWay(why: string, gpus?: number[], waitMs = ANSWER_WAIT, onWait?: (text: string | undefined) => void): Promise<boolean> {
  if (!cfg().giveWay || !status.port || status.loaded === false || stopping) return true
  if (gpus?.length) {
    const mine = new Set(await strataGpus())
    if (!gpus.some((g) => mine.has(g))) return true
  }
  giving ??= (async () => {
    const port = status.port!
    // Stitch's own reply first, then whatever the server is answering for others.
    if (status.busy || modelUses({ connectorId: STRATA_CONNECTOR }, true)) onWait?.('Waiting for Strata to finish its reply')
    if (!(await whenFree({ connectorId: STRATA_CONNECTOR }, waitMs, { streaming: true }))) return false
    const r = await call<{ status?: string }>(port, `/unload?wait=${Math.round(waitMs / 1000)}`, { method: 'POST', timeoutMs: waitMs + 15_000 })
    if (r.status === 200) {
      console.log(`[strata] unloaded for ${why} — it loads again on its next request`)
      patch({ loaded: false })
      return true
    }
    if (r.status === 409) console.log(`[strata] still answering after ${Math.round(waitMs / 1000)} s — ${why} shares the GPU`)
    return false
  })().finally(() => {
    giving = null
    onWait?.(undefined)
  })
  return giving
}

/** Strata holds memory on these GPUs right now (for Free GPU memory and the flow planner). */
export async function strataHolding(): Promise<{ gpus: { index: number; bytes: number }[]; busy: boolean; model?: string; user: boolean } | null> {
  if (!status.port || status.loaded === false) return null
  const want = new Set(await strataGpus())
  const all = await nvidiaGpus().catch(() => [])
  // Strata's expert cache takes what's free: most of each of its cards (the rest is the display and other programs).
  const gpus = all.filter((g) => want.has(g.index)).map((g) => ({ index: g.index, bytes: Math.max(0, g.memUsed - 0.6 * GB) }))
  return { gpus, busy: !!status.busy || modelUses({ connectorId: STRATA_CONNECTOR }, true) > 0, ...(status.modelName ? { model: status.modelName } : {}), user: !!status.external }
}

// ─── Start / stop ────────────────────────────────────────────────────────────

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

function saveRecord(): void {
  try {
    if (own) writeFileSync(recordFile(), JSON.stringify({ pid: own.pid, port: own.port, model: own.model, at: Date.now() }))
    else writeFileSync(recordFile(), '{}')
  } catch {
    /* best effort */
  }
}

/** A server an earlier run of Stitch started (Stitch quit with "keep running", or crashed): it's Stitch's again. */
async function adopt(): Promise<void> {
  try {
    const r = JSON.parse(readFileSync(recordFile(), 'utf8')) as { pid?: number; port?: number; model?: string }
    if (!r.pid || !r.port || !alive(r.pid)) return
    const h = await health(r.port)
    if (!h) return
    own = { pid: r.pid, port: r.port, model: r.model ?? h.model ?? '' }
    const dir = folder()
    if (dir) followServer(join(stitchDir(dir), 'server.log'))
    console.log(`[strata] carrying on with the Strata an earlier run started (${own.model}, port ${own.port})`)
  } catch {
    /* none */
  }
}

function killTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve())
    else {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        /* gone */
      }
      resolve()
    }
  })
}

/**
 * The config Stitch starts: the model's own, or — when Settings leave room on the GPUs — a copy in .stitch with Strata's
 * `--vram-reserve-mib` set (the user's files stay as they are).
 */
function runConfig(dir: string, c: StrataConfig): string {
  const gb = cfg().reserveGb ?? 0
  if (!gb) return c.path
  const args = [...(c.cfg.args as unknown[])]
  const i = args.indexOf('--vram-reserve-mib')
  if (i >= 0) args.splice(i, 2)
  args.push('--vram-reserve-mib', String(Math.round(gb * 1024)))
  const file = join(stitchDir(dir), `run-${c.tag}.json`)
  try {
    mkdirSync(stitchDir(dir), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...c.cfg, args }, null, 1))
    return file
  } catch {
    return c.path
  }
}

/**
 * A console program with no window, its output appended to `outFile`. Windows: through `cmd /c "…" >> file 2>&1` with
 * nothing inherited, which Node starts with CREATE_NO_WINDOW — its children share that windowless console.
 */
function startHidden(exe: string, args: string[], outFile: string, cwd: string): ChildProcess {
  if (process.platform !== 'win32') {
    const fd = openSync(outFile, 'a')
    try {
      return spawn(exe, args, { cwd, env: setupEnv(), detached: true, stdio: ['ignore', fd, fd] })
    } finally {
      closeSync(fd)
    }
  }
  const q = (a: string): string => (/[\s&()^|<>"]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)
  const line = `${[exe, ...args].map(q).join(' ')} >> ${q(outFile)} 2>&1`
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd, env: setupEnv(), windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore' })
}

/** Start the server with an installed model (another one: the one Stitch runs stops first). */
export function startStrata(want?: string): Promise<void> {
  if (starting) return starting
  starting = (async () => {
    const dir = folder()
    if (!dir) throw new Error('Strata isn’t set up — install it or point Stitch at your Strata folder in Settings → Text engine → Strata.')
    if (install?.info.running) throw new Error('Strata is being installed — it can start when that’s done.')
    folderConfigs(dir, true)
    const c = pickConfig(dir, want)
    if (!c) throw new Error('No Strata model is installed yet — install one in Settings → Text engine → Strata.')
    const m = describe(c)
    if (!m.ready) throw new Error(`${m.title} is missing files (${(m.missing ?? []).join(', ')}) — install it again to repair it.`)
    const py = venvPython(dir)
    if (!existsSync(py)) throw new Error('Strata’s Python environment (.venv) is missing — install the model again to set it up.')
    // A Strata running already: the same model is fine; another one Stitch started is replaced; one the user runs isn't Stitch's to end.
    for (const p of ports()) {
      const h = await health(p)
      if (!h) continue
      if (String(h.model ?? '').toLowerCase() === m.name.toLowerCase()) return
      if (own && own.port === p) {
        await stopServer(false)
        break
      }
      throw new Error(`Strata is running ${h.model} outside Stitch — close its window to start ${m.title} here.`)
    }
    let port = m.port
    if (!(await portFree(port))) {
      for (let p = STRATA_PORT; p < STRATA_PORT + 30; p++) {
        if (p !== port && (await portFree(p))) {
          port = p
          break
        }
      }
    }
    patch({ state: 'starting', step: `Starting ${m.title}…`, error: undefined })
    await makeRoom(c)
    try {
      utimesSync(c.path, new Date(), new Date()) // the most recently used model, as Strata's own start marks it
    } catch {
      /* read-only */
    }
    log(`===== Stitch: start ${m.title} on port ${port} at ${new Date().toLocaleString()} =====`)
    const args = [join(dir, 'serve', 'server.py'), '--engine', 'strata', '--config', runConfig(dir, c), '--port', String(port), '--fit-max-tokens']
    // Its output goes to a file (a pipe closing under it when Stitch quits would end it at its next line, and a later
    // Stitch reads the same file), and it runs in a console without a window: everything it starts — its engine,
    // nvidia-smi, the image encoder — shares that console, so no terminal ever opens (started detached it had no
    // console at all, and Windows gave each of them a window of its own). cmd does the redirecting.
    mkdirSync(stitchDir(dir), { recursive: true })
    const outFile = join(stitchDir(dir), 'server.log')
    const proc = startHidden(py, args, outFile, dir)
    own = { pid: proc.pid ?? 0, port, model: m.name, proc }
    saveRecord()
    let exited: number | null | undefined
    watchLoad('start', c, port)
    followServer(outFile)
    proc.on('exit', (code) => {
      exited = code
      log(`===== Strata's server ended (${code ?? 'signal'}) =====`)
      if (own?.proc === proc) {
        own = null
        saveRecord()
      }
      void refresh()
    })
    proc.on('error', (err) => {
      exited = -1
      log(`could not start: ${err.message}`)
    })
    // Loading takes a minute or more (the first time longer): it answers once the model is in.
    const until = Date.now() + 20 * 60_000
    for (;;) {
      if (exited !== undefined) {
        const tail = serverLog.slice(-6).join(' · ')
        throw new Error(`Strata stopped while starting${exited !== null && exited !== -1 ? ` (exit ${exited})` : ''}${tail ? `: ${tail}` : ''}`)
      }
      const h = await health(port)
      if (h) {
        if (h.loaded !== false) endLoad()
        break
      }
      if (Date.now() > until) throw new Error('Strata didn’t answer within 20 minutes — see its log.')
      await new Promise((r) => setTimeout(r, 1500))
    }
    console.log(`[strata] ${m.title} is running on port ${port}`)
  })()
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      starting = null
      endLoad()
      publish({ ...status, state: 'error', error: msg, step: undefined })
      throw err
    })
    .finally(() => {
      starting = null
      void refresh(true)
    })
  return starting
}

/** Stop the server Stitch started (unloaded first, then ended); one the user runs is only unloaded. */
async function stopServer(force: boolean): Promise<string | undefined> {
  const port = status.port ?? own?.port
  if (port && !force && (status.busy || modelUses({ connectorId: STRATA_CONNECTOR }, true) > 0)) throw new Error('Strata is answering right now — stop it when the reply is done.')
  if (own) {
    stopping = true
    try {
      await call(own.port, `/unload${force ? '' : '?wait=20'}`, { method: 'POST', timeoutMs: 40_000 })
      const pid = own.pid
      await killTree(pid)
      for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 250))
      own = null
      saveRecord()
    } finally {
      stopping = false
    }
    return undefined
  }
  if (port) {
    const r = await call<{ status?: string }>(port, '/unload', { method: 'POST', timeoutMs: 120_000 })
    if (r.status === 409) throw new Error('Strata is answering right now — try again when the reply is done.')
    return 'Strata runs outside Stitch (its own window): its model was unloaded — its VRAM and RAM are free. Close its window to end it.'
  }
  return undefined
}

export async function stopStrata(force = false): Promise<StrataStatus & { note?: string }> {
  const note = await stopServer(force)
  await refresh(true)
  return { ...status, ...(note ? { note } : {}) }
}

async function unloadStrata(): Promise<StrataStatus> {
  if (!status.port) throw new Error('Strata isn’t running.')
  if (modelUses({ connectorId: STRATA_CONNECTOR }, true)) throw new Error('Strata is answering right now — unload it when the reply is done.')
  const r = await call<{ status?: string }>(status.port, '/unload', { method: 'POST', timeoutMs: 60_000 })
  if (r.status === 409) throw new Error('Strata is answering right now — unload it when the reply is done.')
  if (r.status !== 200) throw new Error(`Strata answered ${r.status}`)
  return refresh(true)
}

/** Free GPU memory and flows: the model out, the server staying up. */
export async function unloadStrataNow(): Promise<void> {
  await unloadStrata()
}

async function loadStrata(): Promise<StrataStatus> {
  if (!status.port) {
    await startStrata()
    return refresh(true)
  }
  await makeRoom()
  watchLoad('load', pickConfig(status.dir, status.modelId), status.port)
  const r = await call<{ error?: { message?: string } }>(status.port, '/load', { method: 'POST', timeoutMs: 20 * 60_000 })
  endLoad()
  if (r.status !== 200) throw new Error(r.body?.error?.message ?? `Strata answered ${r.status}`)
  return refresh(true)
}

/**
 * Before a request to the `strata` connector: the server runs (started when it isn't and Settings allow), with the
 * model asked for when Stitch runs it, and room made when its engine will load with this request. Returns its context.
 */
export async function strataReady(model: string | undefined, signal: AbortSignal, promptTokens = 0): Promise<{ context?: number; port: number }> {
  const stopped = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(new Error('Stopped'))
    signal.addEventListener('abort', () => reject(new Error('Stopped')), { once: true })
  })
  stopped.catch(() => {})
  await refresh()
  if (!status.port) {
    if (!cfg().startOnUse) throw new Error('Strata isn’t running — start it in Settings → Text engine → Strata (or let chats start it there).')
    await Promise.race([startStrata(model), stopped])
    await refresh()
  } else if (model && !status.external && status.modelName && model.toLowerCase() !== status.modelName.toLowerCase() && pickConfig(status.dir, model)?.tag !== status.modelId) {
    const c = pickConfig(status.dir, model)
    if (c && String(c.cfg.model_name ?? '').toLowerCase() === model.toLowerCase()) {
      // Another installed model: once the reply streaming from this one is done.
      await whenFree({ connectorId: STRATA_CONNECTOR }, 10 * 60_000, { streaming: true, signal })
      await Promise.race([startStrata(model), stopped])
      await refresh()
    }
  }
  if (!status.port) throw new Error('Strata isn’t running.')
  if (status.loaded === false) {
    await makeRoom()
    // This request loads it: the steps show until it's in.
    watchLoad('request', pickConfig(status.dir, status.modelId ?? model), status.port)
  }
  // A long prompt: "reading the conversation" from the start (Strata's own figures replace these after its first chunk;
  // a prompt its cache holds answers in moments, before the pop-out shows).
  if (promptTokens > 8000) patch({ reading: { total: promptTokens, cached: 0, done: 0, startedAt: Date.now(), estimate: true } })
  return { ...(status.context ? { context: status.context } : {}), port: status.port }
}

/** A request to Strata ended (its idle unload counts from here). */
export function strataUsed(): void {
  lastUse = Date.now()
  if (status.reading) patch({ reading: undefined })
  if (watch?.load.reason === 'request') endLoad()
  if (status.step && status.state === 'running') patch({ step: undefined })
  void refresh()
}

// ─── Install ─────────────────────────────────────────────────────────────────

function installDone(code: number | null, canceled: boolean): void {
  if (!install) return
  const i = install
  const tail = [...i.lines, i.partial].filter(Boolean)
  const prog = strataSetupProgress(tail)
  i.info = { ...i.info, ...prog, running: false, result: canceled ? 'stopped' : code === 0 ? 'installed' : 'failed', lines: tail.slice(-14), endedAt: Date.now() }
  if (code !== 0 && !canceled && !i.info.error) i.info.error = tail.slice(-3).join(' · ') || `setup ended (${code})`
  lastInstall = i.info
  install = null
  forgetCatalog()
  configsCache = null
  // The model just installed is the one to start (unless one was chosen already).
  if (code === 0) {
    const dir = folder()
    const newest = dir ? configs(dir)[0] : undefined
    if (newest && !cfg().model) updateSettings({ strata: { model: newest.tag } })
  }
  void refresh(true)
}

async function startInstall(req: StrataInstallRequest & { place?: string }): Promise<StrataStatus> {
  if (install?.info.running) throw new Error('An install is running already.')
  let dir = folder()
  // No Strata yet: Stitch's own copy in the place chosen (…\Strata).
  if (!dir) {
    const place = req.place ?? (await places())[0]?.dir
    if (!place) throw new Error('Choose where Strata goes.')
    if (!bundleDir()) throw new Error('Strata isn’t bundled with this build of Stitch.')
    patch({ state: 'stopped', step: 'Copying Strata…' })
    await makeCopy(place)
    updateSettings({ strata: { dir: place } })
    dir = place
  } else if (ownCopy(dir) && bundleVersion() && ownCopy(dir)!.version !== bundleVersion()) {
    // Stitch's copy, older than what this Stitch ships: the new code first (its setup then fetches the matching engine).
    await makeCopy(dir)
  } else if (!existsSync(venvPython(dir))) {
    if (!ownCopy(dir)) throw new Error(`${dir} has no Python environment yet — run START-HERE.bat there once, or install Stitch’s own Strata.`)
    await makeCopy(dir)
  }
  // Setup may replace the engine files a running Strata uses.
  if (status.port) {
    if (!status.external) await stopServer(false)
    else throw new Error('Strata is running outside Stitch — close its window first (setup may update the engine it uses).')
  }
  const dataDir = req.dataDir ?? (ownCopy(dir) ? join(dir, '..', 'Strata-data') : undefined)
  const full = { ...req, ...(dataDir ? { dataDir } : {}) }
  const p = await plan(dir, full)
  if (p.diskShort) throw new Error(p.diskShort)
  const args = setupArgs(p, full)
  return runSetup(dir, args, p.title)
}

function runSetup(dir: string, args: string[], title: string): StrataStatus {
  const logFile = join(stitchDir(dir), 'setup.log')
  log(`===== Stitch: setup ${args.join(' ')} =====`)
  const proc = spawn(venvPython(dir), [join(dir, 'setup.py'), ...args], { cwd: dir, env: setupEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const info: StrataInstall = { running: true, title, result: 'running', lines: [], startedAt: Date.now() }
  install = { proc, info, lines: [], partial: '' }
  const me = install
  let last = 0
  const onOut = (d: Buffer): void => {
    const text = d.toString('utf8')
    try {
      writeFileSync(logFile, text, { flag: 'a' })
    } catch {
      /* the log is a convenience */
    }
    // A progress line rewritten with \r counts as its latest version.
    const parts = (me.partial + text).split('\n')
    me.partial = parts.pop() ?? ''
    for (const raw of parts) {
      const t = raw.split('\r').filter((x) => x.trim()).pop()?.trimEnd()
      if (t) me.lines.push(t.slice(0, 400))
    }
    if (me.lines.length > 300) me.lines.splice(0, me.lines.length - 300)
    const now = Date.now()
    if (now - last > 700) {
      last = now
      const partial = me.partial.split('\r').filter((x) => x.trim()).pop()?.trimEnd() ?? ''
      const tail = [...me.lines, partial].filter(Boolean)
      me.info = { ...me.info, ...strataSetupProgress(tail.slice(-60)), lines: tail.slice(-14) }
      patch({ install: me.info })
    }
  }
  proc.stdout?.on('data', onOut)
  proc.stderr?.on('data', onOut)
  let canceled = false
  ;(proc as ChildProcess & { stitchCancel?: () => void }).stitchCancel = () => {
    canceled = true
  }
  proc.on('exit', (code) => installDone(code, canceled))
  proc.on('error', (err) => {
    me.lines.push(`could not run setup: ${err.message}`)
    installDone(-1, false)
  })
  patch({ install: info })
  return status
}

async function cancelInstall(): Promise<StrataStatus> {
  if (!install?.proc.pid) return status
  ;(install.proc as ChildProcess & { stitchCancel?: () => void }).stitchCancel?.()
  await killTree(install.proc.pid)
  return status
}

/** Stitch's copy refreshed to the bundled Strata: the new code, then Strata's own update (engine, packages, model settings). */
async function updateStrata(): Promise<StrataStatus> {
  const dir = folder()
  if (!dir) throw new Error('Strata isn’t set up.')
  if (!ownCopy(dir)) throw new Error('This is your own Strata — update it with its UPDATE.bat.')
  if (status.port) {
    if (status.external) throw new Error('Strata is running outside Stitch — close its window first.')
    await stopServer(false)
  }
  await makeCopy(dir)
  return runSetup(dir, ['--update', '--yes'], 'Strata update')
}

async function useFolder(dir: string): Promise<StrataStatus> {
  if (!isStrataFolder(dir)) throw new Error('That isn’t a Strata folder (it needs setup.py and serve\\server.py).')
  if (own && status.dir !== dir) await stopServer(false)
  updateSettings({ strata: { dir, model: undefined } })
  configsCache = null
  forgetCatalog()
  return refresh(true)
}

async function forgetFolder(): Promise<StrataStatus> {
  if (own) await stopServer(false)
  updateSettings({ strata: { dir: '', model: undefined } })
  configsCache = null
  return refresh(true)
}

// ─── Idle unload ─────────────────────────────────────────────────────────────

async function idleTick(): Promise<void> {
  const mins = cfg().idleUnload
  if (!mins || !status.port || status.loaded === false || status.busy || modelUses({ connectorId: STRATA_CONNECTOR })) return
  const v = await call<{ activity?: { last_request_at?: number } }>(status.port, '/v1/status')
  const at = v.body?.activity?.last_request_at
  if (at) serverLast = at * 1000
  const last = Math.max(lastUse, serverLast)
  if (last && Date.now() - last > mins * 60_000) {
    const r = await call(status.port, '/unload', { method: 'POST', timeoutMs: 60_000 })
    if (r.status === 200) console.log(`[strata] unloaded after ${mins} min without requests`)
    void refresh(true)
  }
}

// ─── Registration ────────────────────────────────────────────────────────────

let timer: NodeJS.Timeout | null = null
function schedule(): void {
  if (timer) clearTimeout(timer)
  const ms = starting || install?.info.running ? 2000 : status.state === 'running' ? 8000 : status.dir ? 20_000 : 60_000
  timer = setTimeout(() => {
    void refresh()
      .then(() => idleTick())
      .catch(() => {})
      .finally(schedule)
  }, ms)
  timer.unref()
}

export function registerStrata(): void {
  setStrataEngine({ ready: strataReady, used: strataUsed, models: strataModels })
  setPromptProgressHook((id, p) => {
    if (id !== STRATA_CONNECTOR) return
    if (!p) return status.reading && patch({ reading: undefined })
    const reading = { total: p.total, cached: p.cache, done: p.processed, startedAt: status.reading?.startedAt ?? Date.now() - p.time_ms }
    if (status.load) return
    patch({ reading })
  })
  handle('strata:status', (fresh) => refresh(!!fresh))
  handle('strata:start', async (model) => {
    await startStrata(model)
    return refresh(true)
  })
  handle('strata:stop', (opts) => stopStrata(!!opts?.force))
  handle('strata:unload', () => unloadStrata())
  handle('strata:load', () => loadStrata())
  handle('strata:catalog', (refreshIt) => catalog(folder(), !!refreshIt))
  handle('strata:places', () => places())
  handle('strata:plan', (req) => {
    const dir = folder()
    const dataDir = req.dataDir ?? (!dir && req.place ? join(req.place, '..', 'Strata-data') : dir && ownCopy(dir) ? join(dir, '..', 'Strata-data') : undefined)
    return plan(dir, { ...req, ...(dataDir ? { dataDir } : {}) })
  })
  handle('strata:install', (req) => startInstall(req))
  handle('strata:cancelInstall', () => cancelInstall())
  handle('strata:update', () => updateStrata())
  handle('strata:useFolder', (dir) => useFolder(dir))
  handle('strata:forget', () => forgetFolder())
  handle('strata:logs', (which) => {
    if (which === 'setup') {
      const dir = folder()
      const f = dir ? join(stitchDir(dir), 'setup.log') : ''
      if (install) return [...install.lines, install.partial].filter(Boolean).slice(-300)
      try {
        return readFileSync(f, 'utf8').split(/\r?\n/).slice(-300)
      } catch {
        return lastInstall?.lines ?? []
      }
    }
    if (which === 'engine') {
      const c = pickConfig(folder(), status.modelId)
      const f = typeof c?.cfg.log === 'string' ? c.cfg.log : ''
      try {
        return readFileSync(f, 'utf8').split(/\r?\n/).slice(-300)
      } catch {
        return []
      }
    }
    const dir = folder()
    const f = dir ? join(stitchDir(dir), 'server.log') : ''
    if (f && existsSync(f) && (own || !status.port)) {
      try {
        return readFileSync(f, 'utf8').split(/\r?\n|\r/).filter(Boolean).slice(-300)
      } catch {
        /* the ring below */
      }
    }
    return serverLog.slice(-300)
  })
  handle('strata:openApp', async () => {
    if (status.port) await shell.openExternal(`http://127.0.0.1:${status.port}/`)
  })
  handle('strata:guessFiles', (dir) => {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return null
    }
    const g = strataGuessFiles(names)
    return g ? { ...g, files: names.filter((n) => /\.gguf$/i.test(n)).length } : null
  })
  handle('strata:openFolder', async () => {
    if (status.dir) await shell.openPath(status.dir)
  })

  onSettingsChanged(() => {
    configsCache = null
    void refresh()
  })
  // After the window: an earlier run's server first, then the folder and the server.
  setTimeout(() => {
    void adopt()
      .then(() => refresh(true))
      .then(() => {
        if (registryNote && !strataOf(getSettings()).dir) updateSettings({ strata: { dir: registryNote } })
      })
      .catch(() => {})
      .finally(schedule)
  }, 2500).unref()
}

/** Quitting: the server Stitch started stops (unless Settings keep it running — then the next run adopts it). */
export function shutdownStrata(): void {
  if (install?.proc.pid) killTreeSync(install.proc.pid)
  if (!own || cfg().keepRunning) return
  killTreeSync(own.pid)
  own = null
  saveRecord()
}

function killTreeSync(pid: number): void {
  try {
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    else process.kill(pid, 'SIGTERM')
  } catch {
    /* gone */
  }
}
