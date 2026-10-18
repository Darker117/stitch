// Builds the Strata bundle that ships inside the installer:
//   resources/strata/
//     app/              Strata's code at the commit in strata/pin.json (server, setup, MCP server, data) — no engine,
//                       no model: its setup fetches the engine for the PC's cards and the model when the user installs
//     python/           portable CPython (python-build-standalone; the same pin as the SearXNG bundle) — Stitch makes
//                       Strata's .venv from a copy of it
//     VERSION.json      what was built (the incremental check reads it)
//     LICENSE-strata.txt, LICENSE-python.txt
// Run with `npm run strata` (dist does it first). Needs network on the first run (cached in
// node_modules/.cache/stitch-strata); `STRATA_SOURCE=<a git clone of Strata>` takes the code from that clone instead.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'resources', 'strata')
const STAGE = join(ROOT, 'resources', 'strata.build')
const CACHE = join(ROOT, 'node_modules', '.cache', 'stitch-strata')
const PY_CACHES = [CACHE, join(ROOT, 'node_modules', '.cache', 'stitch-searxng')]
const pin = JSON.parse(readFileSync(join(ROOT, 'strata', 'pin.json'), 'utf8'))

// Portable CPython for Windows x64 — keep in step with scripts/searxng.mjs (one download serves both).
const PY = {
  release: '20260924',
  version: '3.13.15',
  sha256: 'e42fa944748a50e9ff481cbb817ef8a6e3da6fbcf0cf6f29b554e1acb8c7384d'
}
PY.file = `cpython-${PY.version}+${PY.release}-x86_64-pc-windows-msvc-install_only_stripped.tar.gz`
PY.url = `https://github.com/astral-sh/python-build-standalone/releases/download/${PY.release}/${encodeURIComponent(PY.file)}`

/** Bump when the bundle layout or trimming changes, so existing bundles get rebuilt. */
const FORMAT = 1

/** What isn't needed to install or run Strata: measurements, tests, pictures, the paper. */
const DROP = ['bench', 'tests', '.github', 'docs/media', 'docs/paper', 'docs/benchmarks', 'conftest.py', 'flake.nix', 'flake.lock', 'Dockerfile', 'docker-entrypoint.sh', '.dockerignore']

const want = { strata: pin.version, commit: pin.commit, repo: pin.repo, python: `${PY.version}+${PY.release}`, format: FORMAT }
const log = (msg) => console.log(`[strata] ${msg}`)
const force = process.argv.includes('--force')

if (process.platform !== 'win32') {
  log('the bundle is Windows-only (x86_64-pc-windows-msvc); skipping on this platform')
  process.exit(0)
}

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

const have = readJson(join(OUT, 'VERSION.json'))
if (!force && have && Object.entries(want).every(([k, v]) => have[k] === v) && existsSync(join(OUT, 'python', 'python.exe')) && existsSync(join(OUT, 'app', 'setup.py'))) {
  log(`up to date (Strata ${pin.version}, ${pin.commit.slice(0, 9)}; Python ${PY.version})`)
  process.exit(0)
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Windows' own bsdtar: handles .tar.gz and drive-letter paths (Git's GNU tar doesn't). */
const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

async function download(url, dest, expectSha) {
  if (existsSync(dest) && (!expectSha || sha256(dest) === expectSha)) return dest
  log(`downloading ${url}`)
  mkdirSync(dirname(dest), { recursive: true })
  let lastErr
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'stitch-build' } })
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
      writeFileSync(dest + '.part', Buffer.from(await res.arrayBuffer()))
      if (expectSha && sha256(dest + '.part') !== expectSha) throw new Error(`SHA-256 mismatch for ${url}`)
      renameSync(dest + '.part', dest)
      return dest
    } catch (err) {
      lastErr = err
      log(`  attempt ${attempt} failed: ${err.message}`)
    }
  }
  throw lastErr
}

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
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`

function pyEnv() {
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' }
  for (const k of ['PYTHONHOME', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONUSERBASE', 'VIRTUAL_ENV', 'CONDA_PREFIX']) delete env[k]
  return env
}

// ─── Build ──────────────────────────────────────────────────────────────────

const t0 = Date.now()
log(`building Strata ${pin.version} (${pin.commit.slice(0, 9)}) with Python ${PY.version}`)
rm(STAGE)
mkdirSync(join(STAGE, 'app'), { recursive: true })

// 1. Portable Python (the SearXNG bundle's download when it's there)
const cached = PY_CACHES.map((d) => join(d, PY.file)).find((f) => existsSync(f) && sha256(f) === PY.sha256)
const pyTar = cached ?? (await download(PY.url, join(CACHE, PY.file), PY.sha256))
run(TAR, ['-xzf', pyTar, '-C', STAGE])
const python = join(STAGE, 'python', 'python.exe')
if (!existsSync(python)) throw new Error(`python.exe missing after extracting ${PY.file}`)
for (const lic of ['LICENSE.txt', 'LICENSE']) {
  const p = join(STAGE, 'python', lic)
  if (existsSync(p)) {
    copyFileSync(p, join(STAGE, 'LICENSE-python.txt'))
    break
  }
}

// 2. Strata's code at the pinned commit: from a local clone (git archive — the commit is the content's hash), else GitHub.
const src = process.env.STRATA_SOURCE
const appTar = join(tmpdir(), `stitch-strata-${process.pid}.tar`)
if (src) {
  log(`code from ${src} (git archive ${pin.commit.slice(0, 9)})`)
  run('git', ['-C', src, 'archive', '--format=tar', '-o', appTar, pin.commit])
  run(TAR, ['-xf', appTar, '-C', join(STAGE, 'app')])
  rm(appTar)
} else {
  const tgz = await download(`https://codeload.github.com/${pin.repo}/tar.gz/${pin.commit}`, join(CACHE, `strata-${pin.commit}.tar.gz`))
  const tmp = join(tmpdir(), `stitch-strata-${process.pid}`)
  rm(tmp)
  mkdirSync(tmp, { recursive: true })
  run(TAR, ['-xzf', tgz, '-C', tmp])
  const top = readdirSync(tmp).find((n) => n.toLowerCase().startsWith('strata'))
  if (!top) throw new Error('unexpected archive layout')
  rm(join(STAGE, 'app'))
  renameSync(join(tmp, top), join(STAGE, 'app'))
  rm(tmp)
}
const app = join(STAGE, 'app')
for (const need of ['setup.py', 'serve/server.py', 'tools/strata_mcp.py', 'requirements.txt', 'LICENSE']) if (!existsSync(join(app, need))) throw new Error(`Strata's ${need} is missing`)
for (const d of DROP) rm(join(app, d))
copyFileSync(join(app, 'LICENSE'), join(STAGE, 'LICENSE-strata.txt'))

// 3. Smoke test: the bundled Python makes a venv (with pip) and runs Strata's MCP server.
const env = pyEnv()
const venv = join(tmpdir(), `stitch-strata-venv-${process.pid}`)
rm(venv)
run(python, ['-m', 'venv', venv], { env })
const vpy = join(venv, 'Scripts', 'python.exe')
run(vpy, ['-m', 'pip', '--version'], { env })
rm(venv)
const rpc = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stitch-build', version: '1' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
]
  .map((m) => JSON.stringify(m))
  .join('\n')
const r = spawnSync(python, [join(app, 'tools', 'strata_mcp.py'), '--root', app], { input: `${rpc}\n`, env, encoding: 'utf8', timeout: 60_000, windowsHide: true })
const tools = (r.stdout ?? '')
  .split('\n')
  .map((l) => {
    try {
      return JSON.parse(l)
    } catch {
      return null
    }
  })
  .find((m) => m?.id === 2)?.result?.tools?.map((t) => t.name)
if (!tools?.includes('strata_models') || !tools.includes('strata_install')) throw new Error(`Strata's MCP server didn't list its tools: ${(r.stderr ?? '').slice(-400)}`)
log(`smoke test: venv + pip OK; MCP tools ${tools.join(', ')}`)
rm(join(app, '__pycache__'))
rm(join(app, 'tools', '__pycache__'))

writeFileSync(join(STAGE, 'VERSION.json'), JSON.stringify({ ...want, built: new Date().toISOString() }, null, 2))

// 4. Swap in
rm(OUT)
renameSync(STAGE, OUT)
const size = dirSize(OUT)
log(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s — ${mb(size.total)}, ${size.files} files`)
