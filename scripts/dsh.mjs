// Builds the DeepSeek Harness bundle that ships inside the installer (Stitch's agent engine):
//   resources/dsh/
//     app/node_modules/  dsh's ACP profile (dsh-base + dsh-acp-app + the launcher @deepseek-ai/dsh) at the
//                        versions pinned in dsh/package.json + dsh/pin.json — no web UI — trimmed
//     VERSION.json       what was built (the incremental check reads it)
// It runs on Electron's own Node (`ELECTRON_RUN_AS_NODE=1`, see services/agents/harness.ts): dsh 0.1.5 accepts
// Electron 44; 0.1.7+ would need a separate node.exe (its native helper only knows exact Electron builds).
// Run with `npm run dsh` (dist does it first). Needs network on the first run (npm registry); the tarball is cached
// in node_modules/.cache/stitch-dsh. The installed app never needs npm.
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'resources', 'dsh')
const STAGE = join(ROOT, 'resources', 'dsh.build')
const CACHE = join(ROOT, 'node_modules', '.cache', 'stitch-dsh')
const pin = JSON.parse(readFileSync(join(ROOT, 'dsh', 'pin.json'), 'utf8'))
const manifest = readFileSync(join(ROOT, 'dsh', 'package.json'), 'utf8')

/** Bump when the bundle layout or trimming changes, so existing bundles get rebuilt. */
const FORMAT = 1

const want = { dsh: pin.dsh, manifest: createHash('sha256').update(manifest).digest('hex').slice(0, 16), format: FORMAT }
const log = (msg) => console.log(`[dsh] ${msg}`)
const force = process.argv.includes('--force')

if (process.platform !== 'win32') {
  log('the bundle is Windows-only; skipping on this platform')
  process.exit(0)
}

const BIN = ['app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js']

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

const have = readJson(join(OUT, 'VERSION.json'))
if (!force && have && Object.entries(want).every(([k, v]) => have[k] === v) && existsSync(join(OUT, ...BIN))) {
  log(`up to date (DeepSeek Harness ${want.dsh})`)
  process.exit(0)
}

// ─── helpers ────────────────────────────────────────────────────────────────

/** Windows' own bsdtar (handles .tgz and drive-letter paths). */
const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
const NPM = 'npm.cmd'

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', windowsHide: true, ...opts })
const rm = (p) => rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })

function dirSize(p) {
  let total = 0
  let files = 0
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name)
      if (e.isDirectory()) walk(f)
      else {
        total += statSync(f).size
        files++
      }
    }
  }
  walk(p)
  return { total, files }
}

/** Remove every entry under `dir` that `match(name, isDir, fullPath)` selects. */
function prune(dir, match) {
  if (!existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (match(e.name, e.isDirectory(), full)) rm(full)
    else if (e.isDirectory()) prune(full, match)
  }
}

/** Start the bundled dsh in ACP mode on Electron's Node against a throwaway home: it must answer `initialize`. */
function smokeTest(stage) {
  const electron = createRequire(import.meta.url)('electron')
  const home = mkdtempSync(join(tmpdir(), 'stitch-dsh-home-'))
  const cwd = mkdtempSync(join(tmpdir(), 'stitch-dsh-cwd-'))
  return new Promise((resolvePromise, reject) => {
    const child = spawn(electron, [join(stage, ...BIN), '--profile', 'acp'], {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    let out = ''
    let err = ''
    const done = (fn) => {
      clearTimeout(timer)
      child.stdin.end()
      // The first run leaves junctions into the bundle under the home: fs.rm doesn't follow them.
      setTimeout(() => {
        if (child.exitCode === null) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
        setTimeout(() => {
          rm(home)
          rm(cwd)
        }, 1000)
      }, 3000)
      fn()
    }
    // The first start after install reads every file cold (antivirus scans them): give it time.
    const timer = setTimeout(() => done(() => reject(new Error(`no answer within 3 min\n${err.slice(-2000)}`))), 180_000)
    child.stderr.on('data', (d) => (err += d))
    child.stdout.on('data', (d) => {
      out += d
      const line = out.split('\n').find((l) => l.includes('"id":1'))
      if (!line) return
      const msg = JSON.parse(line)
      if (msg.result?.protocolVersion === 1) done(() => resolvePromise(msg.result))
      else done(() => reject(new Error(`bad initialize reply: ${line}`)))
    })
    child.on('error', (e) => done(() => reject(e)))
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`)
  })
}

// ─── build ──────────────────────────────────────────────────────────────────

const t0 = Date.now()
log(`building DeepSeek Harness ${want.dsh} (ACP profile)`)
rm(STAGE)
const app = join(STAGE, 'app')
mkdirSync(app, { recursive: true })

// 1. The ACP profile's packages (the cordis family pinned exactly: npm can't resolve them otherwise).
writeFileSync(join(app, 'package.json'), manifest)
if (existsSync(join(ROOT, 'dsh', 'package-lock.json'))) copyFileSync(join(ROOT, 'dsh', 'package-lock.json'), join(app, 'package-lock.json'))
run(NPM, ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: app, shell: true })
// Keep the lock so the next build installs the same tree.
if (!existsSync(join(ROOT, 'dsh', 'package-lock.json'))) copyFileSync(join(app, 'package-lock.json'), join(ROOT, 'dsh', 'package-lock.json'))

// 2. The launcher, from its tarball (its own dependency list would pull the web UI in); last, because npm removes
//    packages it didn't install.
mkdirSync(CACHE, { recursive: true })
const tgz = join(CACHE, `deepseek-ai-dsh-${want.dsh}.tgz`)
if (!existsSync(tgz)) run(NPM, ['pack', `@deepseek-ai/dsh@${want.dsh}`, '--pack-destination', CACHE, '--loglevel=error'], { cwd: CACHE, shell: true })
const launcher = join(app, 'node_modules', '@deepseek-ai', 'dsh')
rm(launcher)
mkdirSync(launcher, { recursive: true })
run(TAR, ['-xzf', tgz, '-C', launcher, '--strip-components=1'])
if (!existsSync(join(STAGE, ...BIN))) throw new Error('the dsh launcher is missing after extracting its tarball')

// 3. Trim what never runs: source maps, type declarations, docs (licences stay), other platforms' node-pty builds.
const before = dirSize(STAGE)
const modules = join(app, 'node_modules')
// (Only package docs go: skills and prompt files are markdown too.)
prune(modules, (name, isDir) =>
  isDir ? name === '.github' : /\.(map|d\.ts|d\.mts|d\.cts)$/.test(name) || /^(readme|changelog|history|contributing)[^/]*\.md$/i.test(name)
)
const pty = join(modules, 'node-pty')
prune(join(pty, 'prebuilds'), (name, isDir) => isDir && name !== 'win32-x64')
rm(join(pty, 'src'))
rm(join(pty, 'third_party'))
const after = dirSize(STAGE)
log(`trimmed ${((before.total - after.total) / 1024 / 1024).toFixed(0)} MB → ${(after.total / 1024 / 1024).toFixed(0)} MB in ${after.files} files`)

// 4. It must start and speak ACP.
const init = await smokeTest(STAGE)
log(`smoke test ok: ${init.agentInfo?.name ?? 'dsh'} (ACP v${init.protocolVersion})`)

// 5. Swap in
writeFileSync(join(STAGE, 'VERSION.json'), JSON.stringify({ ...want, built: new Date().toISOString() }, null, 2))
rm(OUT)
renameSync(STAGE, OUT)
log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s → ${OUT}`)
