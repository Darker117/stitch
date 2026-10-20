// Builds the ComfyUI bundle that ships inside the installer, so nobody needs another app to render:
//   resources/comfyui/
//     ComfyUI/           ComfyUI's code at the commit in comfyui/pin.json (no Python, no models) — Stitch copies it into
//                        its engine folder and installs its Python environment there on first setup
//                        (services/comfy/engine.ts: uv, PyTorch for the PC's GPU, ComfyUI's requirements + ComfyUI Manager)
//     VERSION.json       what was built (the incremental check reads it)
//     LICENSE-comfyui.txt
// Run with `npm run comfyui` (dist does it). Needs network on the first run (cached in node_modules/.cache/stitch-comfyui).
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'resources', 'comfyui')
const STAGE = join(ROOT, 'resources', 'comfyui.build')
const CACHE = join(ROOT, 'node_modules', '.cache', 'stitch-comfyui')
const PIN_FILE = join(ROOT, 'comfyui', 'pin.json')
const pin = JSON.parse(readFileSync(PIN_FILE, 'utf8'))

/** Bump when the bundle layout or trimming changes, so existing bundles get rebuilt. */
const FORMAT = 1
/** What a running ComfyUI never needs. */
const DROP = ['tests', 'tests-unit', '.github', '.ci', 'notebooks', 'script_examples', '.gitattributes', '.gitignore', 'pytest.ini', '.pylintrc', 'CODEOWNERS', 'CONTRIBUTING.md', 'QUANTIZATION.md']

const want = { comfyui: pin.version, commit: pin.commit, repo: pin.repo, format: FORMAT }
const log = (msg) => console.log(`[comfyui] ${msg}`)
const force = process.argv.includes('--force')

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

const have = readJson(join(OUT, 'VERSION.json'))
if (!force && have && Object.entries(want).every(([k, v]) => have[k] === v) && existsSync(join(OUT, 'ComfyUI', 'main.py'))) {
  log(`up to date (ComfyUI ${pin.version}, ${pin.commit.slice(0, 9)})`)
  process.exit(0)
}

const TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const rm = (p) => rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', windowsHide: true })
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`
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

const t0 = Date.now()
log(`building ComfyUI ${pin.version} (${pin.commit.slice(0, 9)})`)
rm(STAGE)
mkdirSync(STAGE, { recursive: true })
const tgz = await download(`https://codeload.github.com/${pin.repo}/tar.gz/${pin.commit}`, join(CACHE, `comfyui-${pin.commit}.tar.gz`), pin.sha256 || undefined)
const got = sha256(tgz)
if (!pin.sha256) {
  // The first build of a new pin records the tarball's hash: later builds (and CI) must get the same bytes.
  pin.sha256 = got
  writeFileSync(PIN_FILE, JSON.stringify(pin, null, 2) + '\n')
  log(`pinned sha256 ${got}`)
}
const tmp = join(tmpdir(), `stitch-comfyui-${process.pid}`)
rm(tmp)
mkdirSync(tmp, { recursive: true })
run(TAR, ['-xzf', tgz, '-C', tmp])
const top = readdirSync(tmp).find((n) => n.toLowerCase().startsWith('comfyui'))
if (!top) throw new Error('unexpected archive layout')
renameSync(join(tmp, top), join(STAGE, 'ComfyUI'))
rm(tmp)
const app = join(STAGE, 'ComfyUI')
for (const need of ['main.py', 'requirements.txt', 'comfy', 'comfy_extras', 'LICENSE']) if (!existsSync(join(app, need))) throw new Error(`ComfyUI's ${need} is missing`)
for (const d of DROP) rm(join(app, d))
copyFileSync(join(app, 'LICENSE'), join(STAGE, 'LICENSE-comfyui.txt'))
// Its version as ComfyUI reports it (comfyui_version.py), checked against the pin.
const reported = /__version__\s*=\s*"([^"]+)"/.exec(readFileSync(join(app, 'comfyui_version.py'), 'utf8'))?.[1]
if (reported && reported !== pin.version) throw new Error(`comfyui_version.py says ${reported}, the pin says ${pin.version}`)
writeFileSync(join(STAGE, 'VERSION.json'), JSON.stringify({ ...want, sha256: pin.sha256, built: new Date().toISOString() }, null, 2))
rm(OUT)
renameSync(STAGE, OUT)
const size = dirSize(OUT)
log(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s — ${mb(size.total)}, ${size.files} files`)
