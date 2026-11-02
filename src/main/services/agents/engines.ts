// Codex and Gemini CLI as agent engines — the user's own subscriptions (a ChatGPT plan through Codex, a Google account
// through Gemini CLI), signed in by the user in those tools; Stitch never sees the sign-in.
//   Codex      = the user's installed Codex (the OpenAI Codex app's CLI, or `npm i -g @openai/codex`) driven through
//                its ACP adapter `@agentclientprotocol/codex-acp` (Apache-2.0): bundled at `resources/codex-acp`
//                (`npm run codex-acp`), else Stitch's own copy (Settings → Agents → Install, through the user's npm),
//                else a global install. It runs on Electron's own Node with CODEX_PATH = their codex; their
//                `~/.codex` (sign-in, config, sessions) is theirs and is used as it is.
//   Gemini CLI = the user's own `@google/gemini-cli` (npm global), else Stitch's own copy — installed on the user's
//                click from the npm registry (one tarball, no dependencies; sha512 checked, unpacked with Windows'
//                tar.exe) into `<userData>/agents/engines/gemini-cli/<version>`. Started with `--acp` (older builds:
//                `--experimental-acp`); its home `~/.gemini` (Google sign-in, settings) is theirs.
import { app } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type EngineId = 'codex' | 'gemini'

export interface EngineLaunch {
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  path: string
  version?: string
  bundled?: boolean
  home?: string
  imported?: string
  /** Arguments to try once when these are refused (an older build's flag). */
  fallbackArgs?: string[]
}

export interface EngineFound {
  path: string
  version?: string
  bundled?: boolean
  home?: string
  imported?: string
}

/** What's missing before it can run, for the UI: a program to install (with where to get it), or Stitch's install. */
export interface EngineNeeds {
  what: string
  url?: string
  /** Stitch can install the missing part (Settings → Agents → Install). */
  installable?: boolean
  /** Roughly how much that downloads. */
  size?: string
}

export interface EngineInstall {
  busy: boolean
  /** 0–1 when known. */
  progress?: number
  phase?: string
  error?: string
}

const readJson = <T>(p: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T
  } catch {
    return undefined
  }
}
const versionAt = (pkgJson: string): string | undefined => readJson<{ version?: string }>(pkgJson)?.version

const enginesDir = (): string => join(app.getPath('userData'), 'agents', 'engines')

const pathDirs = (): string[] => (process.env.PATH ?? process.env.Path ?? '').split(';').filter(Boolean)

/** npm's global prefix on Windows (where `npm i -g` puts packages), without running npm. */
const npmGlobal = (): string | undefined => (process.env.APPDATA ? join(process.env.APPDATA, 'npm') : undefined)

const electronNode = (extra: Record<string, string> = {}): Record<string, string> => ({ ELECTRON_RUN_AS_NODE: '1', ...extra })

// ─── Codex ───────────────────────────────────────────────────────────────────

/** The adapter's version Stitch installs (and `scripts/codex-acp.mjs` bundles). */
export const CODEX_ACP_PIN = '2.1.1'
const CODEX_ACP = ['@agentclientprotocol', 'codex-acp']

export const codexHome = (): string => process.env.CODEX_HOME || join(homedir(), '.codex')

/** The user's Codex: the OpenAI Codex app's CLI, else one on PATH (npm's shim included). */
export function findCodex(): string | null {
  const dev = !app.isPackaged ? process.env.STITCH_CODEX_PATH : undefined
  const local = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe') : ''
  for (const c of [dev, local].filter((x): x is string => !!x)) if (existsSync(c)) return c
  for (const dir of [...pathDirs(), npmGlobal()].filter((x): x is string => !!x)) {
    for (const name of ['codex.exe', 'codex.cmd']) {
      const p = join(dir, name)
      if (existsSync(p)) return p
    }
  }
  return null
}

/** The adapter's entry point inside a node_modules folder. */
function adapterIn(modules: string): { script: string; version?: string } | undefined {
  const dir = join(modules, ...CODEX_ACP)
  const pkg = readJson<{ version?: string; bin?: string | Record<string, string> }>(join(dir, 'package.json'))
  if (!pkg) return undefined
  const bin = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.['codex-acp'] ?? 'dist/index.js')
  const script = join(dir, bin)
  return existsSync(script) ? { script, version: pkg.version } : undefined
}

/** codex-acp: bundled with Stitch, else Stitch's own install, else the user's global one. */
export function findCodexAdapter(): { script: string; version?: string; bundled: boolean } | null {
  const bundles = app.isPackaged ? [join(process.resourcesPath, 'codex-acp')] : [join(app.getAppPath(), 'resources', 'codex-acp'), join(__dirname, '../../resources/codex-acp')]
  for (const dir of bundles) {
    const script = join(dir, 'codex-acp.mjs')
    if (existsSync(script)) return { script, version: readJson<{ codexAcp?: string }>(join(dir, 'VERSION.json'))?.codexAcp, bundled: true }
  }
  const own = adapterIn(join(enginesDir(), 'codex-acp', 'node_modules'))
  if (own) return { ...own, bundled: false }
  const g = npmGlobal()
  const global = g ? adapterIn(join(g, 'node_modules')) : undefined
  return global ? { ...global, bundled: false } : null
}

/**
 * How to run Codex: an npm shim (`.cmd`) goes through cmd.exe with its quoting spelled out, because Node deprecates `shell: true`
 * with an argument list. The arguments here have no spaces or quotes.
 */
export function codexCommand(exe: string, args: string[]): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (!exe.endsWith('.cmd')) return { file: exe, args, windowsVerbatimArguments: false }
  return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `""${exe}" ${args.join(' ')}"`], windowsVerbatimArguments: true }
}

/** `codex --version`, once per binary. */
const codexVersions = new Map<string, string | undefined>()
function codexVersion(exe: string): string | undefined {
  if (codexVersions.has(exe)) return codexVersions.get(exe)
  codexVersions.set(exe, undefined)
  const run = codexCommand(exe, ['--version'])
  execFile(run.file, run.args, { windowsHide: true, timeout: 10_000, windowsVerbatimArguments: run.windowsVerbatimArguments }, (err, out) => {
    if (!err) codexVersions.set(exe, /([\d.]+[\w.-]*)/.exec(String(out))?.[1])
  })
  return undefined
}

export function codexInfo(): EngineFound | null {
  const exe = findCodex()
  if (!exe) return null
  return { path: exe, version: codexVersion(exe), home: codexHome(), imported: codexHome() }
}

export function codexNeeds(): EngineNeeds | undefined {
  if (!findCodex()) return { what: 'Install OpenAI Codex (the Codex app or its CLI) and sign in with your ChatGPT account there.', url: 'https://developers.openai.com/codex' }
  if (!findCodexAdapter()) return npmCommand() ? { what: 'Your Codex is installed — Stitch needs its small connector (codex-acp) to run it with your ChatGPT plan.', installable: true, size: 'a few MB' } : { what: 'Your Codex is installed — Stitch needs its connector (codex-acp), which installs with Node.js’s npm: install Node.js, or use a Stitch build that bundles it.', url: 'https://nodejs.org' }
  return undefined
}

export async function launchCodex(): Promise<EngineLaunch | null> {
  const exe = findCodex()
  const adapter = findCodexAdapter()
  if (!exe || !adapter) return null
  return {
    command: process.execPath,
    args: [adapter.script],
    env: electronNode({ CODEX_PATH: exe }),
    path: exe,
    version: codexVersion(exe),
    bundled: adapter.bundled,
    home: codexHome(),
    imported: codexHome()
  }
}

/** `npm` on PATH (Node.js installed), for installing the Codex adapter. */
function npmCommand(): string | undefined {
  for (const dir of pathDirs()) {
    const p = join(dir, 'npm.cmd')
    if (existsSync(p)) return p
  }
  return undefined
}

// ─── Gemini CLI ──────────────────────────────────────────────────────────────

const GEMINI_PKG = ['@google', 'gemini-cli']
const GEMINI_REGISTRY = 'https://registry.npmjs.org/@google%2fgemini-cli/latest'

export const geminiHome = (): string => join(homedir(), '.gemini')

const geminiIn = (modules: string): { script: string; version?: string } | undefined => {
  const dir = join(modules, ...GEMINI_PKG)
  const script = join(dir, 'bundle', 'gemini.js')
  return existsSync(script) ? { script, version: versionAt(join(dir, 'package.json')) } : undefined
}

const ownGeminiDir = (): string => join(enginesDir(), 'gemini-cli')

/** Stitch's own Gemini CLI (the version `current.json` names). */
function ownGemini(): { script: string; version?: string } | undefined {
  const cur = readJson<{ version?: string }>(join(ownGeminiDir(), 'current.json'))?.version
  if (!cur) return undefined
  const dir = join(ownGeminiDir(), cur, 'package')
  const script = join(dir, 'bundle', 'gemini.js')
  return existsSync(script) ? { script, version: versionAt(join(dir, 'package.json')) ?? cur } : undefined
}

/** The user's own Gemini CLI (npm global, or next to a `gemini.cmd` on PATH), else Stitch's. */
export function findGemini(): { script: string; version?: string; own: boolean } | null {
  const dev = !app.isPackaged ? process.env.STITCH_GEMINI_JS : undefined
  if (dev && existsSync(dev)) return { script: dev, own: false }
  const roots = [npmGlobal(), ...pathDirs().filter((d) => existsSync(join(d, 'gemini.cmd')))].filter((x): x is string => !!x)
  for (const root of roots) {
    const hit = geminiIn(join(root, 'node_modules'))
    if (hit) return { ...hit, own: false }
  }
  const own = ownGemini()
  return own ? { ...own, own: true } : null
}

export function geminiInfo(): EngineFound | null {
  const g = findGemini()
  return g ? { path: g.script, version: g.version, bundled: g.own, home: geminiHome(), imported: geminiHome() } : null
}

export function geminiNeeds(): EngineNeeds | undefined {
  return findGemini() ? undefined : { what: 'Gemini CLI isn’t installed. Stitch can install its own copy; you then sign in with your Google account.', installable: true, size: 'about 25 MB' }
}

export async function launchGemini(): Promise<EngineLaunch | null> {
  const g = findGemini()
  if (!g) return null
  // No self-relaunch (it would re-spawn itself for a bigger heap; the pipes would still work, but twice the start-up).
  const env = electronNode({ GEMINI_CLI_NO_RELAUNCH: 'true' })
  return { command: process.execPath, args: [g.script, '--acp'], fallbackArgs: [g.script, '--experimental-acp'], env, path: g.script, version: g.version, bundled: g.own, home: geminiHome(), imported: geminiHome() }
}

// ─── installing ──────────────────────────────────────────────────────────────

const installs: Record<EngineId, EngineInstall> = { codex: { busy: false }, gemini: { busy: false } }

export const installState = (id: EngineId): EngineInstall => installs[id]

const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

function run(cmd: string, args: string[], opts: { cwd?: string; shell?: boolean; timeout?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, shell: opts.shell, windowsHide: true })
    let out = ''
    p.stdout?.on('data', (d) => (out += d))
    p.stderr?.on('data', (d) => (out += d))
    const timer = opts.timeout ? setTimeout(() => p.kill(), opts.timeout) : undefined
    p.on('error', reject)
    p.on('exit', (code) => {
      if (timer) clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error(out.trim().split(/\r?\n/).slice(-4).join(' ') || `${cmd} exited with ${code}`))
    })
  })
}

/** Gemini CLI from the npm registry: the latest release's tarball, checked against its sha512, unpacked. */
async function installGemini(changed: () => void): Promise<void> {
  const st = installs.gemini
  st.phase = 'Looking up the latest Gemini CLI'
  changed()
  const meta = (await (await fetch(GEMINI_REGISTRY, { headers: { accept: 'application/json' } })).json()) as { version?: string; dist?: { tarball?: string; integrity?: string; unpackedSize?: number } }
  const version = meta.version
  const tarball = meta.dist?.tarball
  const integrity = meta.dist?.integrity
  if (!version || !tarball || !integrity?.startsWith('sha512-')) throw new Error('The npm registry didn’t describe Gemini CLI as expected')
  if (!/^https:\/\/registry\.npmjs\.org\//.test(tarball)) throw new Error('Gemini CLI’s download isn’t on the npm registry')
  const root = ownGeminiDir()
  mkdirSync(root, { recursive: true })
  const tgz = join(root, `${version}.tgz.part`)
  st.phase = `Downloading Gemini CLI ${version}`
  st.progress = 0
  changed()
  const res = await fetch(tarball)
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`)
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
      st.progress = got / total
      changed()
    }
  }
  await new Promise<void>((resolve, reject) => file.end((err?: Error | null) => (err ? reject(err) : resolve())))
  if (`sha512-${hash.digest('base64')}` !== integrity) {
    rmSync(tgz, { force: true })
    throw new Error('Gemini CLI’s download didn’t match the registry’s checksum — try again')
  }
  st.phase = 'Unpacking'
  st.progress = undefined
  changed()
  const tmp = join(root, `${version}.tmp`)
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })
  await run(TAR, ['-xzf', tgz, '-C', tmp], { timeout: 5 * 60_000 })
  rmSync(tgz, { force: true })
  if (!existsSync(join(tmp, 'package', 'bundle', 'gemini.js'))) throw new Error('Gemini CLI’s package didn’t have the expected files')
  const dest = join(root, version)
  rmSync(dest, { recursive: true, force: true })
  renameSync(tmp, dest)
  writeFileSync(join(root, 'current.json'), JSON.stringify({ version, installed: new Date().toISOString() }, null, 2))
  // Older copies go (their folders only).
  for (const e of readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && e.name !== version) rmSync(join(root, e.name), { recursive: true, force: true })
}

/** codex-acp into Stitch's own folder, with the user's npm (Codex's own binaries aren't fetched — theirs runs). */
async function installCodexAdapter(changed: () => void): Promise<void> {
  const npm = npmCommand()
  if (!npm) throw new Error('Installing Codex’s connector needs Node.js (npm) on this PC')
  const dir = join(enginesDir(), 'codex-acp')
  mkdirSync(dir, { recursive: true })
  if (!existsSync(join(dir, 'package.json'))) writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'stitch-codex-acp', private: true }, null, 2))
  installs.codex.phase = `Installing codex-acp ${CODEX_ACP_PIN}`
  changed()
  // Through the shell (a .cmd can't be spawned without one), so the path is quoted: `C:\Program Files\nodejs\npm.cmd`
  // unquoted ran "C:\Program" and the install never happened.
  await run(`"${npm}"`, ['install', `@agentclientprotocol/codex-acp@${CODEX_ACP_PIN}`, '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, shell: true, timeout: 10 * 60_000 })
  if (!adapterIn(join(dir, 'node_modules'))) throw new Error('codex-acp didn’t install as expected')
}

/** Install what an engine is missing (the user asked: Settings → Agents → Install). */
export async function installEngine(id: EngineId, changed: () => void): Promise<void> {
  const st = installs[id]
  if (st.busy) return
  Object.assign(st, { busy: true, progress: undefined, phase: undefined, error: undefined })
  changed()
  try {
    if (id === 'gemini') await installGemini(changed)
    else await installCodexAdapter(changed)
    Object.assign(st, { busy: false, phase: undefined, progress: undefined })
  } catch (err) {
    Object.assign(st, { busy: false, phase: undefined, progress: undefined, error: err instanceof Error ? err.message : String(err) })
  }
  changed()
}

