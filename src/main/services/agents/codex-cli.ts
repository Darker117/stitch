// Which Codex Stitch runs, and keeping it current. OpenAI's model list depends on the client asking: an older Codex can't
// see newer models (0.156.1 lists no gpt-6.1-sol), so the newest Codex on this PC is the one used, whoever installed it:
// the Codex app's own (inside its package), one on PATH, or Stitch's copy. Stitch's copy is npm's official build in
// ~/.stitch/codex/<version> (shared by every profile), checked every 6 h while something uses Codex: downloaded, its
// checksum checked, started once and only then current. A release that fails is remembered and not tried again by itself.
// `~/.codex` (the sign-in, its config) stays the user's, whichever one runs.
import { app } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { compareCodexVersions, type CodexCli } from '@shared/codex'

const REGISTRY = (): string => (!app.isPackaged && process.env.STITCH_CODEX_REGISTRY) || 'https://registry.npmjs.org'
const root = (): string => (!app.isPackaged && process.env.STITCH_CODEX_CLI_DIR) || join(homedir(), '.stitch', 'codex')
const EVERY = 6 * 60 * 60_000
const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

/**
 * How to run Codex: an npm shim (`.cmd`) goes through cmd.exe with its quoting spelled out, because Node deprecates `shell: true`
 * with an argument list. The arguments here have no spaces or quotes.
 */
export function codexCommand(exe: string, args: string[]): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (!exe.endsWith('.cmd')) return { file: exe, args, windowsVerbatimArguments: false }
  return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `""${exe}" ${args.join(' ')}"`], windowsVerbatimArguments: true }
}

const devPath = (): string | undefined => (!app.isPackaged ? process.env.STITCH_CODEX_PATH : undefined) || undefined

interface Found {
  path: string
  version?: string
  source: CodexCli['source']
}

const readJson = <T>(p: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T
  } catch {
    return undefined
  }
}

/** Stitch's own copy, when one is current. */
function ownCodex(): Found | undefined {
  const cur = readJson<{ version?: string; exe?: string }>(join(root(), 'current.json'))
  if (!cur?.version || !cur.exe) return undefined
  const path = join(root(), cur.version, cur.exe)
  return existsSync(path) ? { path, version: cur.version, source: 'stitch' } : undefined
}

/** One the user installed: the Codex app's older CLI folder, else on PATH (npm's shim included). */
function installedCodex(): Found | undefined {
  const local = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe') : ''
  if (local && existsSync(local)) return { path: local, source: 'installed' }
  const dirs = [...(process.env.PATH ?? process.env.Path ?? '').split(';').filter(Boolean), ...(process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : [])]
  for (const dir of dirs) {
    for (const name of ['codex.exe', 'codex.cmd']) {
      const p = join(dir, name)
      if (existsSync(p)) return { path: p, source: 'installed' }
    }
  }
  return undefined
}

/** The Codex app's own CLI, inside its package (its folder changes with every app update, so it's asked for). */
function appCodex(): Promise<Found | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined)
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'], { windowsHide: true, timeout: 15_000 }, (err, out) => {
      const dir = err ? '' : String(out).trim()
      const path = dir ? join(dir, 'app', 'resources', 'codex.exe') : ''
      resolve(path && existsSync(path) ? { path, source: 'app' } : undefined)
    })
  })
}

/** `codex --version`, once per file; undefined = it can't run from here (a package's files may refuse). */
const versions = new Map<string, string | undefined>()
function versionOf(path: string): Promise<string | undefined> {
  let stamp = path
  try {
    stamp = `${path}|${statSync(path).mtimeMs}`
  } catch {
    /* the file's gone: asked anyway, and it fails */
  }
  if (versions.has(stamp)) return Promise.resolve(versions.get(stamp))
  const run = codexCommand(path, ['--version'])
  return new Promise((resolve) => {
    const answer = (v: string | undefined): void => {
      versions.set(stamp, v)
      resolve(v)
    }
    try {
      const p = execFile(run.file, run.args, { windowsHide: true, timeout: 20_000, windowsVerbatimArguments: run.windowsVerbatimArguments }, (err, out) => answer(err ? undefined : /(\d+\.\d+\.\d+[\w.-]*)/.exec(String(out))?.[1]))
      // (It waits for nothing: a program that reads its input would otherwise hold on to the timeout.)
      p.stdin?.end()
    } catch {
      // A file Windows can't start at all throws here rather than failing later.
      answer(undefined)
    }
  })
}

let chosen: Found | undefined
let chosenAt = 0
const listeners = new Set<() => void>()
/** Status changed: the Codex in use, or an update's progress. */
export function onCodexCli(fn: () => void): void {
  listeners.add(fn)
}
const changed = (): void => {
  for (const l of listeners) l()
}

/** The Codex in use, as last chosen; a request's `chooseCodex` keeps this current. */
export function chosenCodex(): Found | undefined {
  const dev = devPath()
  if (dev && existsSync(dev)) return { path: dev, source: 'installed', version: chosen?.path === dev ? chosen.version : undefined }
  return chosen
}

/** Before the first choice: what's there at all, without running anything. */
export function codexOnDisk(): string | null {
  const dev = devPath()
  if (dev && existsSync(dev)) return dev
  return chosen?.path ?? ownCodex()?.path ?? installedCodex()?.path ?? null
}

/** The newest Codex on this PC that runs. Asked at most every 6 h unless `force`; equal versions go to the user's own. */
export async function chooseCodex(force = false): Promise<Found | undefined> {
  if (!force && chosen && Date.now() - chosenAt < EVERY && existsSync(chosen.path)) return chosen
  const dev = devPath()
  const found = (dev ? [{ path: dev, source: 'installed' as const }] : [await appCodex(), installedCodex(), ownCodex()]).filter((f): f is Found => !!f)
  const known = await Promise.all(found.map(async (f) => ({ ...f, version: await versionOf(f.path) })))
  const usable = known.filter((f) => f.version)
  const best = usable.reduce<Found | undefined>((a, f) => (!a || compareCodexVersions(f.version as string, a.version as string) > 0 ? f : a), undefined)
  const moved = best?.path !== chosen?.path || best?.version !== chosen?.version
  chosen = best
  chosenAt = Date.now()
  if (moved) changed()
  return best
}

// ─── Stitch's own copy ───────────────────────────────────────────────────────

let latest: string | undefined
let job: CodexCli['updating']
let lastError: string | undefined

export function codexCliStatus(): CodexCli | undefined {
  const c = chosenCodex()
  if (!c && !job && !latest && !lastError) return undefined
  return { ...(c?.version ? { version: c.version } : {}), ...(c ? { source: c.source } : {}), ...(latest ? { latest } : {}), ...(job ? { updating: job } : {}), ...(lastError ? { error: lastError } : {}) }
}

interface Platform {
  version: string
  tarball: string
  integrity: string
}

const PLATFORM = `${process.platform}-${process.arch}`
const failedFile = (): string => join(root(), 'failed.json')

/** The registry's latest release, and its build for this PC. */
async function latestRelease(): Promise<Platform> {
  const get = async <T>(path: string): Promise<T> => {
    const r = await fetch(`${REGISTRY()}/${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) })
    if (!r.ok) throw new Error(`The npm registry answered ${r.status}`)
    return (await r.json()) as T
  }
  const meta = await get<{ version?: string; optionalDependencies?: Record<string, string> }>('@openai%2fcodex/latest')
  const alias = meta.optionalDependencies?.[`@openai/codex-${PLATFORM}`]
  const tag = alias?.split('@').pop()
  if (!meta.version || !tag) throw new Error(`Codex has no build for ${PLATFORM}`)
  const build = await get<{ dist?: { tarball?: string; integrity?: string } }>(`@openai%2fcodex/${tag}`)
  const tarball = build.dist?.tarball
  const integrity = build.dist?.integrity
  if (!tarball || !integrity?.startsWith('sha512-')) throw new Error('The npm registry didn’t describe Codex as expected')
  if (!tarball.startsWith(`${REGISTRY()}/`)) throw new Error('Codex’s download isn’t on the npm registry')
  return { version: meta.version, tarball, integrity }
}

function run(cmd: string, args: string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr?.on('data', (c: Buffer) => (err = (err + c.toString('utf8')).slice(-400)))
    const timer = setTimeout(() => p.kill(), timeout)
    p.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    p.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(err.trim() || `${cmd} exited with ${code}`))
    })
  })
}

const findFile = (dir: string, name: string): string | undefined => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isFile() && e.name.toLowerCase() === name) return p
    if (e.isDirectory()) {
      const hit = findFile(p, name)
      if (hit) return hit
    }
  }
  return undefined
}

/** Does it start and answer as a server? Nothing is sent to the account. */
function startsUp(exe: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const timer = setTimeout(() => done(new Error('It didn’t answer when started')), 30_000)
    let out = ''
    const done = (err?: Error): void => {
      clearTimeout(timer)
      p.kill()
      if (err) reject(err)
      else resolve()
    }
    p.on('error', (e) => done(e))
    p.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8')
      if (out.includes('"userAgent"')) done()
    })
    p.stdin?.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'stitch', title: 'Stitch', version: app.getVersion?.() ?? '0' } } }) + '\n')
  })
}

let running: Promise<void> | undefined

/** The registry's latest into Stitch's folder, tested, then current. */
export function updateCodexCli(): Promise<void> {
  running ??= install().finally(() => {
    running = undefined
    job = undefined
    changed()
  })
  return running
}

async function install(): Promise<void> {
  lastError = undefined
  job = { phase: 'Looking for the newest Codex' }
  changed()
  let version: string | undefined
  try {
    const rel = await latestRelease()
    version = rel.version
    latest = version
    const home = root()
    mkdirSync(home, { recursive: true })
    const stage = join(home, `.staging-${version}`)
    await rm(stage, { recursive: true, force: true })
    mkdirSync(stage, { recursive: true })
    const tgz = join(stage, 'codex.tgz')
    job = { phase: `Downloading Codex ${version}`, progress: 0 }
    changed()
    const res = await fetch(rel.tarball)
    if (!res.ok || !res.body) throw new Error(`The download failed (${res.status})`)
    const total = Number(res.headers.get('content-length') ?? 0)
    const hash = createHash('sha512')
    const file = createWriteStream(tgz)
    let got = 0
    let last = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
      got += value.length
      if (!file.write(value)) await new Promise((r) => file.once('drain', r))
      if (total && Date.now() - last > 250) {
        last = Date.now()
        job = { phase: `Downloading Codex ${version}`, progress: got / total }
        changed()
      }
    }
    await new Promise<void>((resolve, reject) => file.end((err?: Error | null) => (err ? reject(err) : resolve())))
    if (`sha512-${hash.digest('base64')}` !== rel.integrity) throw new Error('The download didn’t match the registry’s checksum')
    job = { phase: 'Unpacking it' }
    changed()
    await run(TAR, ['-xzf', tgz, '-C', stage], 10 * 60_000)
    rmSync(tgz, { force: true })
    const found = findFile(stage, 'codex.exe')
    if (!found) throw new Error('Its package doesn’t have the program')
    job = { phase: 'Checking that it starts' }
    changed()
    const reports = await versionOf(found)
    if (reports !== version) throw new Error(`It says it is Codex ${reports ?? '(no answer)'}, not ${version}`)
    await startsUp(found)
    const dest = join(home, version)
    await rm(dest, { recursive: true, force: true })
    await rename(stage, dest)
    writeFileSync(join(home, 'current.json'), JSON.stringify({ version, exe: found.slice(stage.length + 1), installedAt: Date.now() }, null, 2))
    rmSync(failedFile(), { force: true })
    pruneOld(version)
    await chooseCodex(true)
  } catch (err) {
    lastError = `Couldn’t update Codex: ${err instanceof Error ? err.message : String(err)}`
    console.warn(`[codex] ${lastError}`)
    if (version) {
      try {
        writeFileSync(failedFile(), JSON.stringify({ version }))
      } catch {
        /* no folder */
      }
      await rm(join(root(), `.staging-${version}`), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => {})
    }
    throw new Error(lastError)
  }
}

/** Older copies go; one still running stays until the next time. */
function pruneOld(keep: string): void {
  try {
    for (const e of readdirSync(root(), { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== keep) rmSync(join(root(), e.name), { recursive: true, force: true })
    }
  } catch {
    /* in use: next time */
  }
}

/** Is a newer Codex out than the one in use? Installs it unless that release failed before. */
async function tick(wanted: () => boolean): Promise<void> {
  if (!wanted() || devPath()) return
  try {
    const rel = await latestRelease()
    latest = rel.version
    const c = await chooseCodex(true)
    changed()
    if (c?.version && compareCodexVersions(rel.version, c.version) <= 0) {
      if (c.source === 'stitch') pruneOld(c.version)
      return
    }
    if (readJson<{ version?: string }>(failedFile())?.version === rel.version) return
    await updateCodexCli()
  } catch {
    /* offline, or it failed and said so: next time */
  }
}

/** While `wanted` (something uses Codex): a look a few minutes after start and every 6 h. */
export function initCodexCli(wanted: () => boolean): void {
  setTimeout(() => void tick(wanted), 5 * 60_000).unref()
  setInterval(() => void tick(wanted), EVERY).unref()
}
