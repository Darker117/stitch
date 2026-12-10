// Builds the studio apps bundle that ships inside the installer — the open-source Higgsfield apps from Comfy's
// challenge, each at the commit in studio-apps/pin.json, with the ComfyUI node packs they need:
//   resources/studio-apps/
//     manifest.json                 versions, commits, SHA-256 of every archive, each app's model list and node packs
//     node/node-v<ver>-win-x64.zip  the Node.js the Node apps run on (and build with when they update)
//     apps/<id>.tgz                 an app's code, built (npm ci, its Next / Vite build), docs and demos dropped
//     packs/<folder>.tgz            a node pack's code at its commit
// Stitch unpacks them into ~/.stitch/studio-apps the first time an app is set up (services/studio-apps). The build
// steps live in src/main/services/studio-apps/build.ts (shared with the updates Stitch makes on the PC). Run with
// `npm run studio-apps` (dist does it); downloads and npm's cache go to node_modules/.cache/stitch-studio-apps;
// `--force` rebuilds everything, `--only <id,…>` just those apps.
import { build } from 'esbuild'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'resources', 'studio-apps')
const STAGE = join(ROOT, 'resources', 'studio-apps.build')
const CACHE = join(ROOT, 'node_modules', '.cache', 'stitch-studio-apps')
const PIN_FILE = join(ROOT, 'studio-apps', 'pin.json')
const pin = JSON.parse(readFileSync(PIN_FILE, 'utf8'))
/** Bump when the bundle layout changes, so existing bundles get rebuilt. */
const FORMAT = 1
const force = process.argv.includes('--force')
const onlyArg = process.argv.indexOf('--only')
const only = onlyArg > 0 ? new Set(process.argv[onlyArg + 1].split(',')) : undefined
const log = (msg) => console.log(`[studio-apps] ${msg}`)

// The build steps, shared with Stitch's main process: bundled for plain Node.
const lib = join(CACHE, 'build.mjs')
mkdirSync(CACHE, { recursive: true })
await build({ entryPoints: [join(ROOT, 'src/main/services/studio-apps/build.ts')], bundle: true, format: 'esm', platform: 'node', target: 'node22', outfile: lib, logLevel: 'error' })
const b = await import(pathToFileURL(lib).href + `?t=${Date.now()}`)
await build({ entryPoints: [join(ROOT, 'src/shared/studio-apps.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(CACHE, 'catalogue.mjs'), logLevel: 'error' })
const { STUDIO_APPS, resolveModels } = await import(pathToFileURL(join(CACHE, 'catalogue.mjs')).href + `?t=${Date.now()}`)

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

// ─── Card pictures: the first picture of each app's README on GitHub, at its pinned commit (none = Stitch's art) ──
/** thumbs/<id>.jpg in `out` for every app (ComfyArt too: only its picture, not its code); kept while the commit is. */
async function cardPictures(out, old = {}) {
  mkdirSync(join(out, 'thumbs'), { recursive: true })
  const thumbs = {}
  for (const def of STUDIO_APPS) {
    const repo = pin.apps[def.id]?.repo ?? def.repo
    const ref = pin.apps[def.id]?.commit ?? 'HEAD'
    if (!repo) continue
    const file = `thumbs/${def.id}.jpg`
    const was = old[def.id]
    if (was?.ref === ref && !force && (was.none || existsSync(join(OUT, was.file)))) {
      if (!was.none && out !== OUT) writeFileSync(join(out, was.file), readFileSync(join(OUT, was.file)))
      thumbs[def.id] = was
      continue
    }
    const from = await b.fetchThumb(repo, ref, join(out, file), { log: verbose }).catch((e) => (log(`${def.id}: card picture failed (${e.message})`), false))
    thumbs[def.id] = from ? { file, ref, from } : { ref, none: true }
    log(from ? `${def.id}: card picture from ${from}` : `${def.id}: no picture in its README — its card keeps Stitch's art`)
  }
  return thumbs
}

const want = { format: FORMAT, node: pin.node.version, apps: Object.fromEntries(Object.entries(pin.apps).map(([k, v]) => [k, v.commit])), packs: Object.fromEntries(Object.entries(pin.packs).map(([k, v]) => [k, v.commit ?? pin.apps[v.app]?.commit])) }
const have = readJson(join(OUT, 'manifest.json'))
const verbose = (l) => process.env.STITCH_BUILD_VERBOSE && console.log(`    ${l}`)
if (!force && !only && have?.want && JSON.stringify(have.want) === JSON.stringify(want) && Object.keys(pin.apps).every((id) => existsSync(join(OUT, 'apps', `${id}.tgz`)))) {
  // the code is current; the card pictures may still be missing (a bundle from before them)
  const thumbs = await cardPictures(OUT, have.thumbs)
  if (JSON.stringify(thumbs) !== JSON.stringify(have.thumbs ?? {})) writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({ ...have, thumbs }, null, 2))
  log(`up to date (${Object.keys(pin.apps).length} apps, ${Object.keys(pin.packs).length} node packs)`)
  process.exit(0)
}

// ─── Node.js ─────────────────────────────────────────────────────────────────
const nodeName = `node-v${pin.node.version}-win-x64`
const nodeZip = await b.download(`https://nodejs.org/dist/v${pin.node.version}/${nodeName}.zip`, join(CACHE, `${nodeName}.zip`), { sha: pin.node.sha256, log })
const nodeDir = join(CACHE, nodeName)
if (!existsSync(join(nodeDir, 'node.exe'))) {
  rmSync(nodeDir, { recursive: true, force: true })
  await b.run(b.TAR, ['-xf', nodeZip, '-C', CACHE])
}
// node-gyp's Python: the web-search bundle's (`npm run searxng`, built before this in `dist`) — see BuildEnv.python.
const gypPython = join(ROOT, 'resources', 'searxng', 'python', 'python.exe')
const env = { nodeDir, cache: CACHE, log: verbose, ...(existsSync(gypPython) ? { python: gypPython } : {}) }

// Keep what a previous build made when only some apps are rebuilt.
rmSync(STAGE, { recursive: true, force: true, maxRetries: 3 })
mkdirSync(join(STAGE, 'apps'), { recursive: true })
mkdirSync(join(STAGE, 'packs'), { recursive: true })
mkdirSync(join(STAGE, 'node'), { recursive: true })
const prev = have ?? { apps: {}, packs: {} }
const manifest = { format: FORMAT, want, node: { version: pin.node.version, file: `node/${nodeName}.zip`, sha256: pin.node.sha256 }, proxy: pin.proxy, apps: {}, packs: {} }
writeFileSync(join(STAGE, 'node', `${nodeName}.zip`), readFileSync(nodeZip))

// Outside node_modules: Next's Turbopack refuses to build a project that sits inside one.
const work = join(ROOT, '.studio-apps-work')
const known = []
/** A clean work folder; one Windows still holds open (a shell sitting in it) is left for later and another name used. */
function freshDir(base) {
  for (let i = 0; i < 20; i++) {
    const d = i ? `${base}-${i}` : base
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 2 })
      return d
    } catch {
      /* in use: the next name */
    }
  }
  throw new Error(`no free work folder for ${base}`)
}
let pinChanged = false
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`

for (const [id, p] of Object.entries(pin.apps)) {
  const tgz = join(STAGE, 'apps', `${id}.tgz`)
  if (only && !only.has(id) && prev.apps?.[id]?.commit === p.commit && existsSync(join(OUT, 'apps', `${id}.tgz`))) {
    writeFileSync(tgz, readFileSync(join(OUT, 'apps', `${id}.tgz`)))
    if (id === 'freefield' && existsSync(join(OUT, 'freefield-apps.json'))) writeFileSync(join(STAGE, 'freefield-apps.json'), readFileSync(join(OUT, 'freefield-apps.json')))
    manifest.apps[id] = prev.apps[id]
    known.push(...(prev.apps[id].models ?? []))
    log(`${id}: kept ${p.version}`)
    continue
  }
  const dir = freshDir(join(work, id))
  log(`${id}: ${p.repo} ${p.version} (${p.commit.slice(0, 9)})`)
  const src = await b.fetchSource(p.repo, p.commit, dir, { ...env, sha: p.sha256 })
  if (!p.sha256) {
    p.sha256 = src.sha256
    pinChanged = true
  }
  const models = b.readModels(id, dir)
  // Freefield's apps are Stitch recipes too (services/studio-apps/freefield.ts): their manifests + workflows, readable
  // before the app is ever set up
  if (id === 'freefield') {
    const appsDir = join(dir, 'apps')
    const ff = []
    for (const name of readdirSync(appsDir)) {
      const mf = join(appsDir, name, 'app.json')
      if (!existsSync(mf)) continue
      const m = JSON.parse(readFileSync(mf, 'utf8'))
      const wf = m.workflow ? join(appsDir, name, m.workflow) : null
      ff.push({ ...m, graph: wf && existsSync(wf) ? JSON.parse(readFileSync(wf, 'utf8')) : {} })
    }
    writeFileSync(join(STAGE, 'freefield-apps.json'), JSON.stringify({ version: p.version, commit: p.commit, apps: ff }))
    log(`freefield: ${ff.length} app manifests for Stitch's Generate page`)
  }
  b.prune(dir, id)
  log(`${id}: building`)
  await b.buildApp(id, dir, env)
  await b.packTgz(dir, tgz)
  const def = STUDIO_APPS.find((a) => a.id === id)
  const size = statSync(tgz).size
  manifest.apps[id] = { repo: p.repo, branch: p.branch, track: p.track, version: p.version, commit: p.commit, file: `apps/${id}.tgz`, sha256: await b.sha256(tgz), size, models, packs: def?.packs ?? [], optionalPacks: def?.optionalPacks ?? [] }
  known.push(...models)
  log(`${id}: ${mb(size)}, ${models.length} model files named`)
}

// Fill in sources one app's list left open from what another app's list knows.
for (const id of Object.keys(manifest.apps)) {
  manifest.apps[id].models = resolveModels(manifest.apps[id].models, known).filter((m) => m.folder)
}

for (const [folder, pk] of Object.entries(pin.packs)) {
  const tgz = join(STAGE, 'packs', `${folder}.tgz`)
  const commit = pk.commit ?? pin.apps[pk.app]?.commit
  if (only && prev.packs?.[folder]?.commit === commit && existsSync(join(OUT, 'packs', `${folder}.tgz`))) {
    writeFileSync(tgz, readFileSync(join(OUT, 'packs', `${folder}.tgz`)))
    manifest.packs[folder] = prev.packs[folder]
    continue
  }
  const dir = freshDir(join(work, `pack-${folder}`))
  if (pk.app) {
    // the app's own pack: from its repo at the app's commit
    await b.fetchSource(pk.repo, commit, dir, { ...env, sub: pk.sub })
  } else {
    const src = await b.fetchSource(pk.repo, pk.commit, dir, { ...env, sha: pk.sha256, sub: pk.sub })
    if (!pk.sha256) {
      pk.sha256 = src.sha256
      pinChanged = true
    }
  }
  b.prune(dir, 'pack')
  await b.packTgz(dir, tgz)
  const req = pk.requirements ?? 'requirements.txt'
  manifest.packs[folder] = { repo: pk.repo, commit, ...(pk.sub ? { sub: pk.sub } : {}), ...(pk.app ? { app: pk.app } : {}), branch: pk.branch, pinned: !!pk.pinned, requirements: existsSync(join(dir, req)) ? req : undefined, license: pk.license, file: `packs/${folder}.tgz`, sha256: await b.sha256(tgz), size: statSync(tgz).size }
  log(`pack ${folder}: ${commit.slice(0, 9)} ${mb(statSync(tgz).size)}`)
}

if (pinChanged) writeFileSync(PIN_FILE, JSON.stringify(pin, null, 2) + '\n')
manifest.thumbs = await cardPictures(STAGE, prev.thumbs)
writeFileSync(join(STAGE, 'manifest.json'), JSON.stringify(manifest, null, 2))
rmSync(OUT, { recursive: true, force: true, maxRetries: 3 })
renameSync(STAGE, OUT)
const total = Object.values(manifest.apps).reduce((s, a) => s + a.size, 0) + Object.values(manifest.packs).reduce((s, a) => s + a.size, 0)
log(`built ${OUT}: ${Object.keys(manifest.apps).length} apps, ${Object.keys(manifest.packs).length} node packs, ${mb(total)} + Node.js`)
// the downloads' keep-alive sockets (and esbuild's service) would hold the process open after it's done
process.exit(0)
