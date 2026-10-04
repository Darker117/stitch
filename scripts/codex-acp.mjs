// Builds the Codex adapter that ships inside the installer: Codex (OpenAI's coding agent, the user's own install and
// ChatGPT sign-in) speaks its app-server protocol; `@agentclientprotocol/codex-acp` turns that into ACP, which is how
// Stitch runs agent engines (services/agents/harness.ts).
//   resources/codex-acp/
//     codex-acp.mjs   the adapter and its dependencies in one file (esbuild), run on Electron's own Node
//                     (`ELECTRON_RUN_AS_NODE=1`) with CODEX_PATH = the user's codex — Codex itself is never bundled
//     LICENSES.txt    the bundled packages' licences
//     VERSION.json    what was built (the incremental check reads it)
// Run with `npm run codex-acp` (dist does it first). Needs network on the first run (npm registry). The installed
// app never needs npm.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'resources', 'codex-acp')
const STAGE = join(ROOT, 'resources', 'codex-acp.build')

/** The adapter version (bump after checking it against a current Codex). */
const PIN = '2.1.1'
/** Bump when the bundle layout changes, so existing bundles get rebuilt. */
const FORMAT = 1

const want = { codexAcp: PIN, format: FORMAT }
const log = (msg) => console.log(`[codex-acp] ${msg}`)
const force = process.argv.includes('--force')
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', windowsHide: true, ...opts })
const rm = (p) => rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

const have = readJson(join(OUT, 'VERSION.json'))
if (!force && have && Object.entries(want).every(([k, v]) => have[k] === v) && existsSync(join(OUT, 'codex-acp.mjs'))) {
  log(`up to date (codex-acp ${PIN})`)
  process.exit(0)
}

/** Every package under node_modules (scoped ones included). */
function packages(modules) {
  const out = []
  if (!existsSync(modules)) return out
  for (const e of readdirSync(modules, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    if (e.name.startsWith('@')) {
      for (const s of readdirSync(join(modules, e.name), { withFileTypes: true })) if (s.isDirectory()) out.push(join(modules, e.name, s.name))
    } else out.push(join(modules, e.name))
  }
  return out
}

/** Start the bundle on Electron's Node: it must answer `initialize` (a throwaway Codex home, so nothing of the user's is read). */
function smokeTest(file) {
  const electron = createRequire(import.meta.url)('electron')
  const home = mkdtempSync(join(tmpdir(), 'stitch-codex-home-'))
  return new Promise((resolvePromise, reject) => {
    const child = spawn(electron, [file], {
      cwd: home,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CODEX_HOME: home, CODEX_PATH: process.env.CODEX_PATH ?? 'codex' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    let out = ''
    let err = ''
    const done = (fn) => {
      clearTimeout(timer)
      child.stdin.end()
      setTimeout(() => {
        if (child.exitCode === null) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
        setTimeout(() => rm(home), 1000)
      }, 2000)
      fn()
    }
    const timer = setTimeout(() => done(() => reject(new Error(`no answer within 2 min\n${err.slice(-2000)}`))), 120_000)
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
log(`building codex-acp ${PIN}`)
rm(STAGE)
const app = join(STAGE, 'app')
mkdirSync(app, { recursive: true })

// 1. The adapter and its dependencies — not Codex's platform binaries (optional dependencies): the user's Codex runs.
writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'stitch-codex-acp', private: true, dependencies: { '@agentclientprotocol/codex-acp': PIN } }, null, 2))
run(NPM, ['install', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: app, shell: true })
const pkgDir = join(app, 'node_modules', '@agentclientprotocol', 'codex-acp')
const pkg = readJson(join(pkgDir, 'package.json'))
const entry = join(pkgDir, typeof pkg?.bin === 'string' ? pkg.bin : (pkg?.bin?.['codex-acp'] ?? 'dist/index.js'))
if (!existsSync(entry)) throw new Error(`codex-acp's entry point is missing: ${entry}`)

// 2. One file. Codex's own package is left out (it's only looked up when CODEX_PATH is unset).
const esbuild = createRequire(import.meta.url)('esbuild')
const file = join(STAGE, 'codex-acp.mjs')
await esbuild.build({
  entryPoints: [entry],
  outfile: file,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['@openai/codex', '@openai/codex/*'],
  legalComments: 'eof',
  logLevel: 'warning',
  // CommonJS dependencies inside an ES module still call require().
  banner: { js: "import { createRequire as __stitchRequire } from 'node:module'; const require = __stitchRequire(import.meta.url);" }
})

// 3. Licences of everything bundled.
const notices = []
for (const dir of packages(join(app, 'node_modules')).sort()) {
  const p = readJson(join(dir, 'package.json'))
  if (!p || p.name === '@openai/codex') continue
  const lic = readdirSync(dir).find((n) => /^(licen[sc]e|copying|notice)/i.test(n))
  notices.push(`${p.name}@${p.version} — ${typeof p.license === 'string' ? p.license : 'see below'}\n${lic ? readFileSync(join(dir, lic), 'utf8').trim() : '(no licence file in the package)'}`)
}
writeFileSync(join(STAGE, 'LICENSES.txt'), notices.join(`\n\n${'─'.repeat(78)}\n\n`))
rm(app)

// 4. It must start and speak ACP.
const init = await smokeTest(file)
log(`smoke test ok: ${init.agentInfo?.name ?? 'codex-acp'} ${init.agentInfo?.version ?? ''} (ACP v${init.protocolVersion})`)

// 5. Swap in
writeFileSync(join(STAGE, 'VERSION.json'), JSON.stringify({ ...want, built: new Date().toISOString() }, null, 2))
rm(OUT)
renameSync(STAGE, OUT)
log(`done in ${((Date.now() - t0) / 1000).toFixed(0)} s → ${OUT} (${(statSync(join(OUT, 'codex-acp.mjs')).size / 1024 / 1024).toFixed(1)} MB)`)
