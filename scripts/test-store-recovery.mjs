// Checks for the document store's and the settings' crash safety (src/main/store.ts, src/main/settings.ts) in a temp
// folder: recovering a collection from the tmp file a write left behind, the retry when a write fails, the
// synchronous write at quit, and settings.json / secrets.json that don't parse being kept aside. No Electron.
// Run: node scripts/test-store-recovery.mjs
import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'store-recovery-'))
const out = join(dir, 'store.mjs')
const entry = join(dir, 'entry.ts')
writeFileSync(entry, `export * as store from ${JSON.stringify(join(root, 'src/main/store.ts'))}\nexport * as settings from ${JSON.stringify(join(root, 'src/main/settings.ts'))}\n`)

// Electron and the IPC bus are stubbed: the user-data folder is whatever the test sets.
const stubs = {
  name: 'stubs',
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    b.onResolve({ filter: /^\.\/ipc$/ }, () => ({ path: 'ipc', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
      contents:
        a.path === 'electron'
          ? `export const app = { getPath: () => globalThis.__userData, isPackaged: true }
             export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() }`
          : 'export const emit = () => {}',
      loader: 'js'
    }))
  }
}
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, alias: { '@shared': join(root, 'src/shared') }, plugins: [stubs], logLevel: 'error' })

/** A fresh copy of the modules = a fresh start of Stitch. */
let runs = 0
const start = async () => (await import(`${pathToFileURL(out).href}?run=${++runs}`))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const quiet = async (fn) => {
  const [e, w] = [console.error, console.warn]
  console.error = console.warn = () => {}
  try {
    return await fn()
  } finally {
    console.error = e
    console.warn = w
  }
}

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}`)
    if (detail !== undefined) console.log(typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2))
  }
}

/** A fresh user-data folder; returns its data folder. */
function profile(name) {
  const user = join(dir, name)
  mkdirSync(join(user, 'data'), { recursive: true })
  globalThis.__userData = user
  return join(user, 'data')
}
const docs = (o) => JSON.stringify(Object.fromEntries(o.map((d) => [d.id, d])))
const tmpsIn = (data, base) => readdirSync(data).filter((f) => f.startsWith(`${base}.`) && f.endsWith('.tmp'))
const setTime = (p, ms) => utimesSync(p, new Date(ms), new Date(ms))

console.log('collection loading')
{
  const data = profile('missing-main')
  writeFileSync(join(data, 'chats.json.1760000000000-4.tmp'), docs([{ id: 'a', v: 1 }]))
  const { store } = await start()
  const list = await quiet(() => store.db('chats').list())
  check('a lost file comes back from the tmp its write left', list.length === 1 && list[0].v === 1, list)
  await sleep(400)
  check('…and is written to the file', existsSync(join(data, 'chats.json')) && JSON.parse(readFileSync(join(data, 'chats.json'), 'utf8')).a?.v === 1)
  await sleep(100)
  check('…then the leftover tmp goes', tmpsIn(data, 'chats.json').length === 0, tmpsIn(data, 'chats.json'))
}
{
  const data = profile('corrupt-main')
  writeFileSync(join(data, 'stories.json'), '{"a":{"id":"a","v":')
  writeFileSync(join(data, 'stories.json.7.tmp'), docs([{ id: 'a', v: 2 }]))
  const { store } = await start()
  const list = await quiet(() => store.db('stories').list())
  check('an unreadable file: an old-style tmp stands in', list.length === 1 && list[0].v === 2, list)
  check('…and the unreadable file is kept aside', readdirSync(data).some((f) => f.startsWith('stories.json.corrupt-')))
}
{
  const data = profile('newer-tmp')
  const file = join(data, 'songs.json')
  writeFileSync(file, docs([{ id: 'a', v: 1 }]))
  const t = Date.now() - 60_000
  setTime(file, t)
  writeFileSync(join(data, `songs.json.${t + 5000}-3.tmp`), docs([{ id: 'a', v: 2 }]))
  const { store } = await start()
  const list = await quiet(() => store.db('songs').list())
  check('a tmp newer than the file (its rename never happened) wins', list[0]?.v === 2, list)
}
{
  const data = profile('older-tmp')
  const file = join(data, 'songs.json')
  const t = Date.now() - 60_000
  writeFileSync(join(data, `songs.json.${t - 5000}-9.tmp`), docs([{ id: 'a', v: 0 }]))
  writeFileSync(file, docs([{ id: 'a', v: 1 }]))
  setTime(file, t)
  // A superseded write that finished after the newer one: its file time is late, its stamp isn't.
  writeFileSync(join(data, `songs.json.${t - 2000}-8.tmp`), docs([{ id: 'a', v: -1 }]))
  const { store } = await start()
  const list = await quiet(() => store.db('songs').list())
  check('superseded tmps (stamped before the file) lose, whatever their file time', list[0]?.v === 1, list)
  store.db('songs').put({ id: 'b', v: 1 })
  await sleep(450)
  check('…and are removed once a write is in', tmpsIn(data, 'songs.json').length === 0, tmpsIn(data, 'songs.json'))
}
{
  const data = profile('torn-tmp')
  const file = join(data, 'songs.json')
  writeFileSync(file, docs([{ id: 'a', v: 1 }]))
  const t = Date.now() - 60_000
  setTime(file, t)
  writeFileSync(join(data, `songs.json.${t + 5000}-3.tmp`), '{"a":{"id":"a","v":2')
  const { store } = await start()
  const list = await quiet(() => store.db('songs').list())
  check('a torn newer tmp is skipped: the file stands', list[0]?.v === 1, list)
}
{
  const data = profile('nothing')
  writeFileSync(join(data, 'assets.json'), 'not json')
  const { store } = await start()
  const list = await quiet(() => store.db('assets').list())
  check('nothing readable: starts empty, the file kept aside', list.length === 0 && readdirSync(data).some((f) => f.startsWith('assets.json.corrupt-')))
}

console.log('writing')
{
  const data = profile('quit-locked')
  const file = join(data, 'chats.json')
  const { store } = await start()
  const chats = store.db('chats')
  chats.list()
  // A folder (not empty) where the file goes: every rename onto it fails, as a locked file would.
  mkdirSync(join(file, 'x'), { recursive: true })
  chats.put({ id: 'a', v: 1 })
  let threw = false
  await quiet(() => {
    try {
      chats.flush()
    } catch {
      threw = true
    }
  })
  check('the write at quit says when the file can’t be replaced (after retrying)', threw)
  const left = tmpsIn(data, 'chats.json')
  check('…and leaves its tmp, whole', left.length >= 1 && left.some((f) => JSON.parse(readFileSync(join(data, f), 'utf8')).a?.v === 1), left)
  rmSync(file, { recursive: true })
  const next = await start()
  const list = await quiet(() => next.store.db('chats').list())
  check('the next start recovers it', list[0]?.v === 1, list)
}
{
  const data = profile('async-retry')
  const file = join(data, 'chats.json')
  const { store } = await start()
  const chats = store.db('chats')
  chats.list()
  mkdirSync(join(file, 'x'), { recursive: true })
  await quiet(async () => {
    chats.put({ id: 'a', v: 1 })
    await sleep(500)
  })
  check('a failed write leaves the file as it was', statSync(file).isDirectory())
  rmSync(file, { recursive: true })
  let written = false
  await quiet(async () => {
    for (let i = 0; i < 40 && !written; i++) {
      await sleep(100)
      written = existsSync(file) && statSync(file).isFile()
    }
  })
  check('…and is tried again by itself (no further change needed)', written && JSON.parse(readFileSync(file, 'utf8')).a?.v === 1)
}
{
  const data = profile('quit-during-write')
  const file = join(data, 'chats.json')
  const { store } = await start()
  const chats = store.db('chats')
  chats.list()
  chats.put({ id: 'a', v: 1 })
  // The async write of v1 starts; quitting writes v2 synchronously while it is on its way.
  await sleep(255)
  chats.put({ id: 'a', v: 2 })
  chats.flush()
  await sleep(300)
  check('an async write still on its way never lands over the write at quit', JSON.parse(readFileSync(file, 'utf8')).a?.v === 2)
  check('…and its tmp is gone', tmpsIn(data, 'chats.json').length === 0, tmpsIn(data, 'chats.json'))
}

console.log('settings and secrets')
{
  const data = profile('settings')
  writeFileSync(join(data, 'settings.json'), '{"userName": "Ada", ')
  writeFileSync(join(data, 'secrets.json'), '{"openai": "raw:')
  const { settings } = await start()
  const s = await quiet(() => settings.getSettings())
  check('unreadable settings start on the defaults', s.userName === 'Storyteller')
  check('…and the file is kept aside before anything writes', readdirSync(data).some((f) => f.startsWith('settings.json.corrupt-')))
  check('unreadable secrets read as none', (await quiet(() => settings.getSecret('openai'))) === undefined)
  check('…and are kept aside too', readdirSync(data).some((f) => f.startsWith('secrets.json.corrupt-')))
  await quiet(() => settings.setSecret('anthropic', 'k1'))
  settings.setSecret('openai', 'k2')
  check('secrets written whole (tmp + rename), every key kept', settings.getSecret('anthropic') === 'k1' && settings.getSecret('openai') === 'k2' && !existsSync(join(data, 'secrets.json.tmp')))
  settings.updateSettings({ userName: 'Ada' })
  check('settings written whole', JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8')).userName === 'Ada' && !existsSync(join(data, 'settings.json.tmp')))
}

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed')
process.exit(failed ? 1 : 0)
