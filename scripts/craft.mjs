// Builds the ArtCraft engines bundle that ships inside the installer:
//   resources/craft/
//     filmcraft/    filmcraft-cli.exe + its licences (FilmCraft: video editing, color, sound — the Studio's Edit tab)
//     effectcraft/  effectcraft-cli.exe + its licences (EffectCraft: motion graphics and effects — the Effects tab)
//     VERSION.json  what was built (the incremental check reads it)
// Only the command-line programs: Stitch drives their engines headless over MCP and draws its own editor on top
// (`src/main/services/craft`). Pinned in craft/pin.json (release asset + SHA-256 from its SHA256SUMS.txt). Run with
// `npm run craft` (dist does it first); downloads are cached in node_modules/.cache/stitch-craft. `--force` rebuilds.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'resources', 'craft')
const STAGE = join(ROOT, 'resources', 'craft.build')
const CACHE = join(ROOT, 'node_modules', '.cache', 'stitch-craft')
const pin = JSON.parse(readFileSync(join(ROOT, 'craft', 'pin.json'), 'utf8'))
const APPS = ['filmcraft', 'effectcraft']
/** Bump when the bundle layout changes, so existing bundles get rebuilt. */
const FORMAT = 1
const force = process.argv.includes('--force')

const want = { format: FORMAT, ...Object.fromEntries(APPS.map((a) => [a, { version: pin[a].version, sha256: pin[a].sha256 }])) }
const versionFile = join(OUT, 'VERSION.json')
if (!force && existsSync(versionFile)) {
  try {
    const have = JSON.parse(readFileSync(versionFile, 'utf8'))
    if (JSON.stringify(have) === JSON.stringify(want) && APPS.every((a) => existsSync(join(OUT, a, pin[a].exe)))) {
      console.log(`[craft] up to date: ${APPS.map((a) => `${a} ${pin[a].version}`).join(', ')}`)
      process.exit(0)
    }
  } catch {
    // rebuild
  }
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

async function fetchAsset(app) {
  const p = pin[app]
  mkdirSync(CACHE, { recursive: true })
  const file = join(CACHE, p.asset)
  if (existsSync(file) && sha256(file) === p.sha256) return file
  const url = `https://github.com/${p.repo}/releases/download/v${p.version}/${p.asset}`
  console.log(`[craft] downloading ${url}`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`${p.asset}: HTTP ${res.status}`)
  const tmp = `${file}.part`
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp))
  const got = sha256(tmp)
  if (got !== p.sha256) {
    rmSync(tmp, { force: true })
    throw new Error(`${p.asset}: SHA-256 ${got} isn't the pinned ${p.sha256}`)
  }
  renameSync(tmp, file)
  return file
}

/** Every file under `dir`, relative. */
function walk(dir, base = dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p, base))
    else out.push(p.slice(base.length + 1))
  }
  return out
}

rmSync(STAGE, { recursive: true, force: true })
mkdirSync(STAGE, { recursive: true })
for (const app of APPS) {
  const p = pin[app]
  const zip = await fetchAsset(app)
  const unpack = join(STAGE, `${app}.zip.d`)
  mkdirSync(unpack, { recursive: true })
  // Windows' own tar (bsdtar) reads zips — by its full path: Git's GNU tar on PATH takes "C:" for a remote host.
  execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', unpack], { stdio: 'inherit' })
  const files = walk(unpack)
  const exe = files.find((f) => f.toLowerCase().endsWith(p.exe))
  if (!exe) throw new Error(`${p.asset} has no ${p.exe}`)
  const dir = join(STAGE, app)
  mkdirSync(dir, { recursive: true })
  copyFileSync(join(unpack, exe), join(dir, p.exe))
  // Its licences and notices (MIT / Apache-2.0, the bundled fonts' OFL), never the desktop app or portable.txt.
  for (const f of files.filter((x) => /(?:^|[\\/])(?:LICENSE[^\\/]*|OFL[^\\/]*\.txt|README\.md)$/i.test(x))) copyFileSync(join(unpack, f), join(dir, f.split(/[\\/]/).pop()))
  rmSync(unpack, { recursive: true, force: true })
  // Smoke test: it runs and says its version.
  const v = execFileSync(join(dir, p.exe), ['--version'], { encoding: 'utf8' }).trim()
  if (!v.includes(p.version)) throw new Error(`${p.exe} says "${v}", expected ${p.version}`)
  console.log(`[craft] ${app}: ${v}`)
}
writeFileSync(join(STAGE, 'VERSION.json'), JSON.stringify(want, null, 2))
rmSync(OUT, { recursive: true, force: true })
renameSync(STAGE, OUT)
console.log(`[craft] built ${OUT}`)
