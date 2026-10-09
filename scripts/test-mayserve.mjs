// Checks for what a phone may fetch and read on the PC (src/main/remote/files.ts: mayServe for /api/f and /api/t,
// phoneMayRead for sys:readText, inExports for the writers): media it needs (library, thumbnails, Chub images,
// previews, wallpapers, model folders) passes; Stitch's data files, Chromium's profile, agent homes, logs, programs
// and backups never do — not through `..`, `name.` spellings or a junction either. Builds a fake PC in a temp folder.
// Run: node scripts/test-mayserve.mjs
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'mayserve-'))
const out = join(dir, 'files.mjs')
const pc = join(dir, 'pc')
const user = join(pc, 'AppData', 'Roaming', 'Stitch')
const library = join(pc, 'Documents', 'Stitch')
const comfy = join(pc, 'StabilityMatrix', 'ComfyUI')
const models = join(pc, 'Models')
const outside = join(pc, 'Private')

// Electron, settings, the store and the PC detectors are stubbed with the fake PC above.
const STUBS = {
  electron: `export const app = { getPath: () => ${JSON.stringify(user)} }
    export const nativeImage = { createThumbnailFromPath: async () => ({ isEmpty: () => true }), createFromPath: () => ({ isEmpty: () => true }), createEmpty: () => ({ isEmpty: () => true }) }`,
  '../settings': `export const getSettings = () => ({ libraryDir: ${JSON.stringify(library)}, modelsDir: ${JSON.stringify(models)}, comfyDir: ${JSON.stringify(comfy)}, extraModelDirs: [], theme: { background: {} } })`,
  '../store': `export const dataDir = () => ${JSON.stringify(join(user, 'data'))}
    export const db = () => ({ list: () => globalThis.__assets ?? [] })`,
  '../protocol': `export const MIME = {}; export const wallpaperRoot = () => undefined; export const wallpaperShim = () => ''`,
  '../services/system': `export const detectStabilityMatrix = () => undefined; export const detectWallpaperEngine = () => undefined`,
  '../services/models/home': `export const modelBases = () => []`
}
const stubs = {
  name: 'stubs',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (a) => (a.path in STUBS ? { path: a.path, namespace: 'stub' } : undefined))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
  }
}
await build({ entryPoints: [join(root, 'src/main/remote/files.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, alias: { '@shared': join(root, 'src/shared') }, plugins: [stubs], logLevel: 'error' })
const { mayServe, phoneMayRead, inExports, uploadDir } = await import(pathToFileURL(out).href)

const touch = (...parts) => {
  const p = join(...parts)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, 'x')
  return p
}

let failed = 0
function check(name, cond) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}`)
  }
}

// What phones fetch.
const serve = {
  'a library picture': touch(library, 'images', 'a.png'),
  'an export': touch(library, 'exports', 'song.mp3'),
  'a clip frame': touch(library, '.frames', 'f.png'),
  'a thumbnail the PC made': touch(user, 'remote-cache', 'thumbs', 'ab', 'x.jpg'),
  'a model thumbnail': touch(user, 'model-thumbs', 'x.jpg'),
  'a Chub image (cache/chub — the same folder as Chromium’s Cache)': touch(user, 'cache', 'chub', 'card.png'),
  'a ComfyUI preview': touch(user, 'comfy-temp', 'comfy-gpu0', 'ComfyUI_temp_0001.png'),
  'a wallpaper': touch(user, 'wallpapers', '123', 'preview.jpg'),
  'the desktop wallpaper': touch(user, 'desktop-wallpaper', 'wall.jpg'),
  'a kept asset': touch(user, 'kept', 'portrait.png'),
  'a phone upload': touch(uploadDir(), '2026-10-09', 'abc-photo.jpg'),
  'a model file': touch(models, 'checkpoints', 'x.safetensors'),
  'a ComfyUI model': touch(comfy, 'models', 'loras', 'y.safetensors')
}
touch(user, 'Cache', 'Cache_Data', 'f_000001')
// What they never get.
const deny = {
  'secrets.json': touch(user, 'data', 'secrets.json'),
  'a collection (every chat)': touch(user, 'data', 'chats.json'),
  'remote.json (paired phones)': touch(user, 'data', 'remote.json'),
  'cluster.json (linked PCs)': touch(user, 'data', 'cluster.json'),
  'settings.json': touch(user, 'data', 'settings.json'),
  'Local Storage': touch(user, 'Local Storage', 'leveldb', '000003.log'),
  'IndexedDB': touch(user, 'IndexedDB', 'x', 'y.ldb'),
  'Session Storage': touch(user, 'Session Storage', 'z.log'),
  'Network (cookies)': touch(user, 'Network', 'Cookies'),
  'a sign-in window’s partition': touch(user, 'Partitions', 'chub-login', 'Network', 'Cookies'),
  'Chromium’s HTTP cache': join(user, 'Cache', 'Cache_Data', 'f_000001'),
  'Local State': touch(user, 'Local State'),
  'DeepSeek Harness session logs': touch(user, 'dsh', 'sessions', 's.jsonl.zstd'),
  'an agent engine home': touch(user, 'agents', 'home', 'notes.txt'),
  'logs': touch(user, 'logs', 'searxng.log'),
  'programs': touch(user, 'bin', 'cloudflared.exe'),
  'backups': touch(user, 'backups', 'b.json.gz'),
  'ComfyUI’s user settings': touch(comfy, 'user', 'default', 'comfy.settings.json'),
  'a file outside every folder': touch(outside, 'diary.txt')
}

console.log('mayServe')
for (const [what, p] of Object.entries(serve)) check(`serves ${what}`, mayServe(p))
for (const [what, p] of Object.entries(deny)) check(`never ${what}`, !mayServe(p))
check('never through ..', !mayServe(join(library, '..', '..', 'AppData', 'Roaming', 'Stitch', 'data', 'secrets.json')))
check('never as data.\\secrets.json (Windows drops the dot)', !mayServe(`${join(user, 'data')}.\\secrets.json`))
check('never as DATA (case)', !mayServe(join(user, 'DATA', 'secrets.json')))
let junction = false
try {
  symlinkSync(join(user, 'data'), join(library, 'link'), 'junction')
  junction = true
} catch {
  console.log('  (no junction here — skipped)')
}
if (junction) check('never through a junction in the library', !mayServe(join(library, 'link', 'secrets.json')))
check('a missing file isn’t served', !mayServe(join(library, 'images', 'gone.png')))
globalThis.__assets = [{ path: join(outside, 'photo.png') }, { path: deny['secrets.json'] }]
touch(outside, 'photo.png')
check('a library asset kept elsewhere is served', mayServe(join(outside, 'photo.png')))
check('…but an "asset" in the data folder still isn’t', !mayServe(deny['secrets.json']))

console.log('phoneMayRead (sys:readText)')
check('its own upload', phoneMayRead(serve['a phone upload']))
check('a library file', phoneMayRead(serve['a library picture']))
check('not Stitch’s data', !phoneMayRead(deny['secrets.json']))
check('not a file outside', !phoneMayRead(deny['a file outside every folder']))
check('not other Stitch folders (logs)', !phoneMayRead(deny.logs))
if (junction) check('not through a junction in the library', !phoneMayRead(join(library, 'link', 'chats.json')))
check('not nothing', !phoneMayRead('') && !phoneMayRead(undefined))

console.log('inExports (writers)')
check('a save-dialog path in exports', inExports(join(library, 'exports', 'chat.md')))
check('not the Startup folder', !inExports(join(pc, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'x.bat')))
check('not out of exports with ..', !inExports(join(library, 'exports', '..', '..', 'x.bat')))
check('not the exports folder itself', !inExports(join(library, 'exports')))

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed')
process.exit(failed ? 1 : 0)
