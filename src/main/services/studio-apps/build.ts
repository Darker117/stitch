// Getting a studio app's (or node pack's) code ready to run — the same steps when the installer is built
// (`scripts/studio-apps.mjs` bundles this file) and when Stitch updates an app on the user's PC (`updates.ts`):
// GitHub's codeload tarball of the pinned commit (SHA-256 checked), Windows' own tar, the folders a running app never
// reads dropped, then its build with the Node.js Stitch ships (`npm ci`, Next / Vite builds) and its model list read
// out of its own code. No Electron here: the build script runs it under plain Node.
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { readmeImages, resolveModels, studioApp, studioModels, type StudioAppId, type StudioModel } from '../../../shared/studio-apps'

export const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

export interface BuildEnv {
  /** Folder of the Node.js runtime (node.exe + node_modules/npm). */
  nodeDir: string
  /** Downloads and npm's cache. */
  cache: string
  log: (line: string) => void
  signal?: AbortSignal
  /**
   * A Python for node-gyp, for apps that compile a native module (OpenField's better-sqlite3 has no prebuilt binary for
   * Node 24). Unset = node-gyp looks for one itself — on Windows often the Microsoft Store's, which can't read node-gyp's
   * header cache under AppDataLocal, so the compile failed with "common.gypi not found" (the dev PC, 0.63.0). Stitch
   * hands it the web-search bundle's Python instead. A Python the user set for npm (npm_config_python) still wins.
   */
  python?: string
}

export async function sha256(file: string): Promise<string> {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

/** A file, resumable only by starting over; `sha` checked when given. */
export async function download(url: string, dest: string, opts: { sha?: string; log?: (s: string) => void; signal?: AbortSignal; progress?: (got: number, total: number) => void } = {}): Promise<string> {
  if (existsSync(dest) && (!opts.sha || (await sha256(dest)) === opts.sha)) return dest
  mkdirSync(dirname(dest), { recursive: true })
  let last: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      opts.log?.(`Downloading ${url}`)
      const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Stitch' }, signal: opts.signal })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
      const total = Number(res.headers.get('content-length') ?? 0)
      let got = 0
      const body = Readable.fromWeb(res.body as never)
      body.on('data', (c: Buffer) => {
        got += c.length
        opts.progress?.(got, total)
      })
      await pipeline(body, createWriteStream(dest + '.part'))
      if (opts.sha && (await sha256(dest + '.part')) !== opts.sha) throw new Error(`its SHA-256 isn’t the pinned one (${url})`)
      renameSync(dest + '.part', dest)
      return dest
    } catch (err) {
      last = err
      rmSync(dest + '.part', { force: true })
      if (opts.signal?.aborted || /SHA-256/.test(String(err))) break
      await new Promise((r) => setTimeout(r, 1500 * attempt))
    }
  }
  throw last instanceof Error ? last : new Error(String(last))
}

export const codeload = (repo: string, commit: string): string => `https://codeload.github.com/${repo}/tar.gz/${commit}`

/** A command; resolves with its output, rejects with its last lines. */
export function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; log?: (s: string) => void; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true, shell: false })
    let out = ''
    const tail: string[] = []
    const take = (c: Buffer): void => {
      const s = c.toString('utf8')
      out += s
      for (const l of s.split(/\r?\n/)) {
        const t = l.trim()
        if (!t) continue
        tail.push(t)
        if (tail.length > 20) tail.shift()
        opts.log?.(t)
      }
    }
    child.stdout?.on('data', take)
    child.stderr?.on('data', take)
    const kill = (): void => {
      if (child.pid && process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
      else child.kill()
    }
    const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : undefined
    opts.signal?.addEventListener('abort', kill, { once: true })
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (opts.signal?.aborted) return reject(new Error('Canceled'))
      if (code === 0) return resolve(out)
      reject(new Error(`${cmd.split(/[\\/]/).pop()} ${args.slice(0, 2).join(' ')} exited with code ${code}: ${tail.slice(-4).join(' · ')}`))
    })
  })
}

/** A repo at a commit, unpacked into `dir` (its top folder stripped; `sub` = only that folder of it). */
export async function fetchSource(repo: string, commit: string, dir: string, env: BuildEnv & { sha?: string; sub?: string }): Promise<{ sha256: string }> {
  const file = join(env.cache, 'src', `${repo.replace(/\//g, '__')}-${commit}.tar.gz`)
  await download(codeload(repo, commit), file, { sha: env.sha || undefined, log: env.log, signal: env.signal })
  const got = await sha256(file)
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  mkdirSync(dir, { recursive: true })
  if (!env.sub) {
    await run(TAR, ['-xzf', file, '-C', dir, '--strip-components=1'], { signal: env.signal })
    return { sha256: got }
  }
  const tmp = `${dir}.unpack`
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  mkdirSync(tmp, { recursive: true })
  await run(TAR, ['-xzf', file, '-C', tmp, '--strip-components=1'], { signal: env.signal })
  copyTree(join(tmp, env.sub), dir)
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  return { sha256: got }
}

export function copyTree(from: string, to: string): void {
  if (!existsSync(from)) throw new Error(`${from} isn’t there`)
  rmSync(to, { recursive: true, force: true, maxRetries: 3 })
  mkdirSync(dirname(to), { recursive: true })
  renameSync(from, to)
}

/** Folders and files a running app never reads (docs and their media, demos, tests, CI). Relative to the app. */
export const PRUNE: Record<string, string[]> = {
  openjutsu: ['docs', 'test', '.github'],
  freefield: ['docs', 'test', '.github', 'lab/results'],
  reangle: ['docs', '.github', 'backend/tests'],
  openfield: ['docs', '.github', 'deploy'],
  backlot: ['demo', 'research', '.github'],
  openkatana: ['docs/assets', 'tests', '.github', 'examples/quick-edit/assets'],
  paintaplate: ['tests', '.github'],
  oscanvas: ['docs', '.github', 'deploy', 'tests'],
  // example_workflows stay: ComfyUI lists them in its templates (OpenKatana's saved Apps are there)
  pack: ['.github', 'tests', 'test', 'docs', 'demo']
}

const MEDIA = /\.(mp4|mov|webm|gif|mkv|avi)$/i

/** Drop `PRUNE`'s paths, and in a node pack any video over 2 MB (packs ship demo clips; their nodes never read them). */
export function prune(dir: string, kind: string): void {
  for (const p of PRUNE[kind] ?? []) rmSync(join(dir, p), { recursive: true, force: true, maxRetries: 3 })
  if (kind !== 'pack') return
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(f)
      } else if (MEDIA.test(e.name) && statSync(f).size > 2 * 1024 * 1024) rmSync(f, { force: true })
    }
  }
  walk(dir)
}

/**
 * What tells a program an AI coding agent runs it (`@vercel/detect-agent`'s list). Next.js 16.4+ reads it and stops the
 * first `next build` it thinks an agent started, to show an upgrade reminder ("This command stopped to show the upgrade
 * recommendation") — OPENjutsu's build failed that way when a release was made from a Claude Code session. An app's build
 * is Stitch's, not the agent's command, so these never reach it.
 */
const AGENT_MARKERS = ['AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE', 'CLAUDE_CODE_IS_COWORK', 'CURSOR_AGENT', 'CURSOR_TRACE_ID', 'CURSOR_EXTENSION_HOST_ROLE', 'CODEX_CI', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'GEMINI_CLI', 'OPENCODE_CLIENT', 'AUGMENT_AGENT', 'ANTIGRAVITY_AGENT', 'COPILOT_MODEL', 'COPILOT_ALLOW_ALL', 'REPL_ID']

function buildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const drop = new Set(AGENT_MARKERS.map((k) => k.toUpperCase()))
  // Windows' variable names ignore case
  for (const k of Object.keys(env)) if (drop.has(k.toUpperCase())) delete env[k]
  return env
}

/** Node.js's npm, run by Stitch's Node (its own PATH first, so lifecycle scripts find the same node). */
function npm(env: BuildEnv, cwd: string, args: string[]): Promise<string> {
  const node = join(env.nodeDir, process.platform === 'win32' ? 'node.exe' : 'bin/node')
  const cli = join(env.nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return run(node, [cli, ...args], {
    cwd,
    log: env.log,
    signal: env.signal,
    timeoutMs: 30 * 60_000,
    env: {
      ...buildEnv(),
      PATH: `${env.nodeDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
      npm_config_cache: join(env.cache, 'npm'),
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
      npm_config_loglevel: 'error',
      ...(env.python && !process.env.npm_config_python ? { npm_config_python: env.python } : {}),
      NEXT_TELEMETRY_DISABLED: '1',
      CI: '1'
    }
  })
}

function nodeRun(env: BuildEnv, cwd: string, args: string[]): Promise<string> {
  return run(join(env.nodeDir, process.platform === 'win32' ? 'node.exe' : 'bin/node'), args, { cwd, log: env.log, signal: env.signal, timeoutMs: 30 * 60_000, env: { ...buildEnv(), PATH: `${env.nodeDir};${process.env.PATH ?? ''}`, NEXT_TELEMETRY_DISABLED: '1' } })
}

/** An app's own build: its packages and whatever it compiles before it can run. */
export async function buildApp(id: StudioAppId, dir: string, env: BuildEnv): Promise<void> {
  switch (id) {
    case 'openjutsu':
      await npm(env, dir, ['ci'])
      await npm(env, dir, ['run', 'build'])
      // `next start` needs the build, not its cache or the type checker
      rmSync(join(dir, '.next', 'cache'), { recursive: true, force: true, maxRetries: 3 })
      await npm(env, dir, ['prune', '--omit=dev'])
      return
    case 'freefield':
      // its server runs its TypeScript as it is (Node strips the types)
      await npm(env, dir, ['ci', '--omit=dev'])
      return
    case 'openfield':
      // `npm run build` typechecks first; the bundle only needs Vite's page (tsx runs the server)
      await npm(env, dir, ['ci'])
      await nodeRun(env, dir, [join(dir, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'])
      return
    case 'oscanvas':
      await npm(env, dir, ['ci'])
      await nodeRun(env, dir, [join(dir, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'])
      await npm(env, dir, ['prune', '--omit=dev'])
      return
    case 'reangle': {
      const ui = join(dir, 'frontend')
      await npm(env, ui, ['ci'])
      await nodeRun(env, ui, [join(ui, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'])
      rmSync(join(ui, 'node_modules'), { recursive: true, force: true, maxRetries: 3 })
      return
    }
    default:
      // Python apps and ComfyUI node packs: their Python packages go in when Stitch sets them up on the PC
      return
  }
}

/**
 * The files an app's model list lives in (`StudioAppDef.models`), read from its folder. Files named without a folder
 * stay in (another app's list may know them — the caller resolves across apps and then drops what's still unplaced).
 */
export function readModels(id: StudioAppId, dir: string, known: StudioModel[] = []): StudioModel[] {
  const def = studioApp(id)
  if (!def) return []
  const files: Record<string, string> = {}
  for (const s of def.models) if ('file' in s && existsSync(join(dir, s.file))) files[s.file] = readFileSync(join(dir, s.file), 'utf8')
  const packsDir = join(dir, 'packs')
  const packs =
    id === 'freefield' && existsSync(packsDir)
      ? readdirSync(packsDir)
          .filter((f) => f.endsWith('.json') && f !== 'index.json')
          .map((f) => JSON.parse(readFileSync(join(packsDir, f), 'utf8')))
      : undefined
  const list = studioModels(def, files, packs)
  return resolveModels(list, [...list, ...known])
}

/** Freefield pins the custom node commits it was validated against (packs/*.json → custom_nodes). */
export function freefieldNodePins(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const packsDir = join(dir, 'packs')
  if (!existsSync(packsDir)) return out
  for (const f of readdirSync(packsDir).filter((x) => x.endsWith('.json') && x !== 'index.json')) {
    const p = JSON.parse(readFileSync(join(packsDir, f), 'utf8')) as { custom_nodes?: { repo: string; commit: string }[] }
    for (const c of p.custom_nodes ?? []) out[c.repo.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '')] = c.commit
  }
  return out
}

const DEV_DIRS = new Set(['test', 'tests', '__tests__', 'fixtures', '__fixtures__', 'coverage', '.github'])

/**
 * Packages' own tests and fixtures go (a running app never reads them), and so does any name outside ASCII: Windows'
 * tar crashes on one (@fastify/send ships a fixture folder named "snow ☃").
 */
export function pruneNodeModules(root: string): void {
  const walk = (d: string, inModules: boolean): void => {
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const f = join(d, e.name)
      const odd = /[^\x20-\x7e]/.test(e.name)
      if (inModules && (odd || (e.isDirectory() && DEV_DIRS.has(e.name)))) {
        rmSync(f, { recursive: true, force: true, maxRetries: 3 })
        continue
      }
      if (e.isDirectory()) walk(f, inModules || e.name === 'node_modules')
    }
  }
  walk(root, false)
}

/** A folder as one .tgz (Windows' tar): the installer and updates move one file, not 40 000. */
export async function packTgz(dir: string, file: string, signal?: AbortSignal): Promise<void> {
  pruneNodeModules(dir)
  mkdirSync(dirname(file), { recursive: true })
  rmSync(file, { force: true })
  await run(TAR, ['-czf', file, '-C', dir, '.'], { signal, timeoutMs: 30 * 60_000 })
}

export async function unpackTgz(file: string, dir: string, signal?: AbortSignal): Promise<void> {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  mkdirSync(dir, { recursive: true })
  await run(TAR, ['-xzf', file, '-C', dir], { signal, timeoutMs: 30 * 60_000 })
}

/** Size of a folder (bytes, files). */
export function dirSize(dir: string): { bytes: number; files: number } {
  let bytes = 0
  let files = 0
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name)
      if (e.isDirectory()) walk(f)
      else {
        bytes += statSync(f).size
        files++
      }
    }
  }
  if (existsSync(dir)) walk(dir)
  return { bytes, files }
}

export const rel = (from: string, to: string): string => relative(from, to).replace(/\\/g, '/')

type Sharp = typeof import('sharp').default
let sharpLoad: Sharp | undefined
/** sharp, lazily (a native module: one that fails costs the thumbnail, not the build or the app). */
function loadSharp(): Sharp {
  sharpLoad ??= createRequire(import.meta.url)('sharp') as Sharp
  return sharpLoad
}

/**
 * An app's card picture from its GitHub repo: the first picture its README shows at `ref` (screenshots and demos
 * before logos; badges never), made into a 720 × 360 JPEG at `dest` — an animated GIF's first frame, so a card never
 * animates. A logo is set whole on a plain tile (dark behind a light logo, light behind a dark one). Pictures smaller
 * than 240 × 120 are passed over. `readme` = the README already at hand (the build has the source); false = nothing
 * fit, and the card keeps Stitch's own art.
 */
export async function fetchThumb(repo: string, ref: string, dest: string, opts: { readme?: string; log?: (s: string) => void; signal?: AbortSignal } = {}): Promise<string | false> {
  const get = (url: string): Promise<Response> => fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Stitch' }, signal: opts.signal ?? AbortSignal.timeout(60_000) })
  let md = opts.readme ?? ''
  for (const name of md ? [] : ['README.md', 'readme.md', 'Readme.md', 'README.MD']) {
    const res = await get(`https://raw.githubusercontent.com/${repo}/${ref}/${name}`).catch(() => undefined)
    if (res?.ok) {
      md = await res.text()
      break
    }
    await res?.body?.cancel().catch(() => undefined)
  }
  if (!md) return false
  const sharp = loadSharp()
  for (const pic of readmeImages(md, repo, ref).slice(0, 6)) {
    try {
      const res = await get(pic.url)
      if (!res.ok || Number(res.headers.get('content-length') ?? 0) > 60_000_000) {
        await res.body?.cancel().catch(() => undefined)
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      const meta = await sharp(buf, { animated: false }).metadata()
      if ((meta.width ?? 0) < 240 || (meta.height ?? 0) < 120) continue
      mkdirSync(dirname(dest), { recursive: true })
      let img = sharp(buf, { animated: false, limitInputPixels: 2e8 })
      if (pic.logo) {
        // how light the logo's own pixels are decides its tile
        const { data } = await sharp(buf, { animated: false }).ensureAlpha().resize(48, 48, { fit: 'inside' }).raw().toBuffer({ resolveWithObject: true })
        let sum = 0
        let n = 0
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 128) continue
          sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
          n++
        }
        const light = n > 0 && sum / n > 140
        const tile = light ? { r: 22, g: 19, b: 29 } : { r: 244, g: 241, b: 236 }
        img = img.resize(600, 260, { fit: 'inside' }).flatten({ background: tile }).extend({ top: 50, bottom: 50, left: 60, right: 60, background: tile }).resize(720, 360, { fit: 'contain', background: tile })
      } else {
        img = img.resize(720, 360, { fit: 'cover', position: 'attention' })
      }
      await img.jpeg({ quality: 82, mozjpeg: true }).toFile(dest + '.part')
      renameSync(dest + '.part', dest)
      opts.log?.(`card picture from ${pic.url}`)
      return pic.url
    } catch (err) {
      rmSync(dest + '.part', { force: true })
      opts.log?.(`card picture ${pic.url} didn’t work: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return false
}
