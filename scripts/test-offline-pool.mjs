// Lending without internet (services/llama/mirror.ts, cluster/node-llama.ts, remote/wifi-join.ts, the worker):
// - a llama.cpp release's file list is remembered, so its files are known with no internet;
// - the mirror fetches what lending devices / linked PCs need while online, keeps it while offline, drops old tags;
// - a linked PC with no internet gets its main's build over the network (file list + zips, SHA-256 checked) and installs
//   it; a second one gets it straight from the mirror; with nothing to give and no internet anywhere it says so;
// - the Stitch Worker fetches its build from the PC first (its token), and says why when it can't;
// - the worker finds a PC whose address changed by broadcast (the beacon), and only that PC answers;
// - this PC's own Wi-Fi: the WLAN profile is a last resort (auto, never switching away), dev builds change nothing.
// No GPU, no real downloads: GitHub is a stub, archives are made here, nvidia-smi / PowerShell are never run.
// Run: node scripts/test-offline-pool.mjs
import { build } from 'esbuild'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createSocket } from 'node:dgram'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'stitch-offline-'))
const cache = join(root, 'node_modules', '.cache', 'test-offline-pool')
mkdirSync(cache, { recursive: true })
let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const sha = (b) => createHash('sha256').update(b).digest('hex')
const tarExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
const tar = existsSync(tarExe) ? tarExe : 'tar'

// ─── A fake llama.cpp release ────────────────────────────────────────────────

const TAG = 'b9000'
const REL = 'https://github.com/ggml-org/llama.cpp/releases/download'
const art = join(dir, 'art')
mkdirSync(join(art, 'win'), { recursive: true })
for (const f of ['llama-server.exe', 'ggml-rpc-server.exe', 'ggml.dll']) writeFileSync(join(art, 'win', f), `fake ${f}`)
const winZip = `llama-${TAG}-bin-win-cpu-x64.zip`
spawnSync(tar, ['-a', '-c', '-f', join(art, winZip), '-C', join(art, 'win'), '.'], { stdio: 'ignore' })
mkdirSync(join(art, 'pi', 'build', 'bin'), { recursive: true })
for (const f of ['rpc-server.exe', 'llama-server.exe', 'libggml.so']) writeFileSync(join(art, 'pi', 'build', 'bin', f), `fake ${f}`)
const piTar = `llama-${TAG}-bin-ubuntu-arm64.tar.gz`
spawnSync(tar, ['-c', '-z', '-f', join(art, piTar), '-C', join(art, 'pi'), 'build'], { stdio: 'ignore' })
const files = Object.fromEntries([winZip, piTar].map((n) => [n, readFileSync(join(art, n))]))
const release = {
  tag_name: TAG,
  draft: false,
  prerelease: false,
  html_url: `https://github.com/ggml-org/llama.cpp/releases/tag/${TAG}`,
  assets: Object.entries(files).map(([name, b]) => ({ name, size: b.length, digest: `sha256:${sha(b)}`, browser_download_url: `${REL}/${TAG}/${name}` }))
}
if (!files[winZip].length || !files[piTar].length) {
  console.log('Couldn’t make the test archives with tar — skipped')
  process.exit(0)
}

// GitHub, stubbed: answers only while the test says this PC is online, and counts what it was asked.
const gh = { calls: [] }
globalThis.__online = { main: true, node: false }
const realFetch = globalThis.fetch
globalThis.fetch = async (url, opts) => {
  const u = String(url)
  if (!u.startsWith('https://')) return realFetch(url, opts)
  gh.calls.push(u)
  if (!globalThis.__online.main) throw new TypeError('fetch failed')
  if (u === `https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${TAG}`) return new Response(JSON.stringify(release), { headers: { 'Content-Type': 'application/json' } })
  const name = u.startsWith(`${REL}/${TAG}/`) ? u.slice(`${REL}/${TAG}/`.length) : ''
  if (files[name]) return new Response(files[name])
  return new Response('not found', { status: 404 })
}

// ─── Main side + node side, each bundled with its own profile ────────────────

async function bundle(name, contents, userData, onlineKey) {
  const stubs = {
    electron: `export const app = { getPath: () => ${JSON.stringify(userData)}, isPackaged: false, getAppPath: () => ${JSON.stringify(root)} }`,
    ipc: `export function handle() {} export function emit() {}`,
    settings: `export function getSettings() { return { llama: { flavor: 'cpu' } } }`,
    online: `export const pretendOffline = () => !globalThis.__online.${onlineKey}; export const hasInternet = async () => globalThis.__online.${onlineKey}; export const isOnline = async () => globalThis.__online.${onlineKey}; export const lastOnline = () => globalThis.__online.${onlineKey}`,
    // nvidia-smi / PowerShell never run (no GPU queries); tar runs for real.
    cp: `import * as real from 'child_process'; import { promisify } from 'util';
      export const spawn = real.spawn; export const execFileSync = real.execFileSync;
      export function execFile(cmd, args, opts, cb) { const done = typeof opts === 'function' ? opts : cb; if (/nvidia-smi|powershell/i.test(cmd)) { setImmediate(() => done(new Error('not in tests'))); return } return real.execFile(cmd, args, typeof opts === 'function' ? {} : opts, done) }
      execFile[promisify.custom] = (cmd, args, opts) => new Promise((res, rej) => execFile(cmd, args, opts ?? {}, (e, stdout, stderr) => (e ? rej(e) : res({ stdout, stderr }))))`
  }
  const out = join(cache, `${name}.mjs`)
  await build({
    stdin: { contents, resolveDir: join(root, 'src', 'main'), loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    logLevel: 'error',
    alias: { '@shared': join(root, 'src/shared') },
    plugins: [
      {
        name: 'stubs',
        setup(b) {
          b.onResolve({ filter: /.*/ }, (a) => {
            if (a.path === 'electron') return { path: 'electron', namespace: 'stub' }
            if (a.path === 'node:child_process') return { path: 'cp', namespace: 'stub' }
            const m = /(?:^|\/)(ipc|settings|online)$/.exec(a.path)
            if (m && a.path.startsWith('.')) return { path: m[1], namespace: 'stub' }
            return undefined
          })
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path], loader: 'js', resolveDir: root }))
        }
      }
    ]
  })
  return import(`${pathToFileURL(out).href}?${name}`)
}

const userMain = join(dir, 'main')
const userNode = join(dir, 'node')
const userNode2 = join(dir, 'node2')
const M = await bundle('main', `export * from './services/llama/mirror'; export { releaseByTag, savedRelease, llamaReleaseFiles, installedLlama } from './services/llama/install'`, userMain, 'main')
const N = await bundle('node', `export * from './cluster/node-llama'; export { ensureLlama, installedLlama, savedRelease } from './services/llama/install'`, userNode, 'node')
const N2 = await bundle('node2', `export * from './cluster/node-llama'; export { ensureLlama, installedLlama, savedRelease } from './services/llama/install'`, userNode2, 'node')

// This PC runs build b9000 (a stand-in folder with its two programs).
const mainBuild = join(userMain, 'bin', 'llama.cpp', `${TAG}-cpu`)
mkdirSync(mainBuild, { recursive: true })
for (const f of ['llama-server.exe', 'ggml-rpc-server.exe']) writeFileSync(join(mainBuild, f), 'x')
writeFileSync(join(userMain, 'bin', 'llama.cpp', 'current.json'), JSON.stringify({ tag: TAG, flavor: 'cpu', dir: mainBuild }))

console.log('\nthe release’s file list, remembered')
ok(M.installedLlama()?.tag === TAG && M.mirrorTags().join() === TAG, 'this PC loads with b9000')
const listed = await M.llamaReleaseFiles(TAG)
ok(listed.length === 2 && listed.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)), 'online: GitHub’s list, with SHA-256s')
ok(existsSync(join(userMain, 'bin', 'llama.cpp', 'releases', `${TAG}.json`)), 'kept on disk')
globalThis.__online.main = false
const M2 = await import(`${pathToFileURL(join(cache, 'main.mjs')).href}?restart`)
const before = gh.calls.length
const offList = await M2.llamaReleaseFiles(TAG).then((f) => f, (e) => e.message)
ok(Array.isArray(offList) && offList.length === 2, 'after a restart with no internet: the same list, from disk')
ok(gh.calls.length === before, 'GitHub isn’t even asked while there’s no internet')
const unknown = await M2.releaseByTag('b9999').then(() => 'resolved', (e) => e.message)
ok(/it's fetched once, then works without internet/.test(unknown), `a tag never seen, offline: says so (“${unknown.slice(0, 80)}…”)`)

console.log('\nthe mirror')
const piNeeds = (tags) => tags.map((tag) => ({ tag, names: [piTar] }))
M.addMirrorProvider(async (tags) => piNeeds(tags))
mkdirSync(join(userMain, 'bin', 'llama.cpp', 'mirror', 'b8000'), { recursive: true })
writeFileSync(join(userMain, 'bin', 'llama.cpp', 'mirror', 'b8000', 'old.zip'), 'old')
globalThis.__online.main = true
await M.syncMirror()
ok(!!M.mirrorFile(TAG, piTar) && sha(readFileSync(M.mirrorFile(TAG, piTar))) === sha(files[piTar]), 'online: a Pi’s build fetched and checked')
ok(!existsSync(join(userMain, 'bin', 'llama.cpp', 'mirror', 'b8000')), 'a tag this PC no longer loads with is dropped')
globalThis.__online.main = false
const n0 = gh.calls.length
await M.syncMirror()
ok(gh.calls.length === n0 && !!M.mirrorFile(TAG, piTar), 'offline: nothing asked of GitHub, the copy stays')

console.log('\na linked PC with no internet')
// The node's side of the network: its PUT handler on a real server.
const nodeSrv = (Mod) =>
  new Promise((res) => {
    const s = createServer((req, r) => void Mod.receiveBuildFile(req, r, new URL(req.url, 'http://x')))
    s.listen(0, '127.0.0.1', () => res(s))
  })
const put = (port, f, onSent) => {
  const q = new URLSearchParams({ tag: f.tag, name: f.name, size: String(f.size), ...(f.sha256 ? { sha256: f.sha256 } : {}) })
  const done = new Promise((res, rej) => {
    const req = request({ host: '127.0.0.1', port, method: 'PUT', path: `/api/node/llama-file?${q}`, headers: { 'Content-Length': String(f.size) } }, (r) => {
      let b = ''
      r.on('data', (c) => (b += c))
      r.on('end', () => (r.statusCode === 200 ? res() : rej(new Error(JSON.parse(b).error))))
    })
    req.on('error', rej)
    const data = readFileSync(f.path)
    onSent(data.length)
    req.end(data)
  })
  return { done, abort: () => {} }
}
const srv1 = await nodeSrv(N)
const srv2 = await nodeSrv(N2)
const linkTo = (Mod, srv, id) => ({
  id,
  rec: { name: id },
  call: async (op, a) => Mod.LLAMA_OPS[op]({ id: 'main', name: 'Main' }, a),
  putBuild: (f, onSent) => put(srv.address().port, f, onSent)
})
const need = await N.LLAMA_OPS['llama.need']({}, { tag: TAG })
ok(need.have === false && need.flavor === 'cpu' && need.online === false, `it says what it needs (${need.flavor}, offline)`)
const steps = []
const noWay = await M.prepareNode(linkTo(N, srv1, 'Node'), TAG, (l) => steps.push(l)).then(() => 'went through', (e) => e.message)
ok(/neither PC can reach the internet/.test(noWay), 'nothing here to give and no internet anywhere: it says so')
globalThis.__online.main = true
await M.prepareNode(linkTo(N, srv1, 'Node'), TAG, (l) => steps.push(l))
ok(steps.some((l) => /Copying llama\.cpp b9000 to Node/.test(l)), 'this PC fetched it and copied it over')
ok(N.savedRelease(TAG)?.assets.length === 2, 'the node has the release’s file list')
const inst = await N.ensureLlama(() => {}, TAG).then((i) => i, (e) => ({ error: e.message }))
ok(inst?.tag === TAG && existsSync(join(inst.dir, 'ggml-rpc-server.exe')), `it installs the build with no internet of its own${inst?.error ? ` — ${inst.error}` : ''}`)
ok((await N.LLAMA_OPS['llama.need']({}, { tag: TAG })).have === true, 'and now has it')
globalThis.__online.main = false
const n1 = gh.calls.length
await M.prepareNode(linkTo(N2, srv2, 'Node 2'), TAG, () => {})
ok(gh.calls.length === n1 && existsSync(join(userNode2, 'bin', 'llama.cpp', 'download', winZip)), 'a second PC, both offline: straight from this PC’s copy')
const inst2 = await N2.ensureLlama(() => {}, TAG).then((i) => i, (e) => ({ error: e.message }))
ok(inst2?.tag === TAG, 'it installs too')
// A file that doesn't match its digest never lands.
const bad = await new Promise((res) => {
  const q = new URLSearchParams({ tag: TAG, name: winZip, size: String(files[winZip].length) })
  const req = request({ host: '127.0.0.1', port: srv2.address().port, method: 'PUT', path: `/api/node/llama-file?${q}` }, (r) => {
    let b = ''
    r.on('data', (c) => (b += c))
    r.on('end', () => res({ status: r.statusCode, body: b }))
  })
  req.end(Buffer.alloc(files[winZip].length, 7))
})
ok(bad.status === 400 && /SHA-256/.test(bad.body), 'bytes that don’t match the release’s SHA-256 are refused')
const stranger = await new Promise((res) => {
  const req = request({ host: '127.0.0.1', port: srv2.address().port, method: 'PUT', path: `/api/node/llama-file?tag=${TAG}&name=evil.zip&size=3` }, (r) => res(r.statusCode))
  req.end('abc')
})
ok(stranger === 400, 'a file the release doesn’t list is refused')
srv1.close()
srv2.close()

// ─── The worker ──────────────────────────────────────────────────────────────

const py = ['python', 'python3'].find((c) => spawnSync(c, ['--version'], { encoding: 'utf8' }).status === 0)
if (!py) console.log('\nthe worker: skipped (no Python)')
else {
  const harness = join(dir, 'harness.py')
  writeFileSync(
    harness,
    `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('w', sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
class A: dir = sys.argv[2]; llama_dir = None; models = None; name = None; threads = None
w.ARGS = A
cmd = sys.argv[3]
try:
    if cmd == 'build':
        src = json.loads(sys.argv[5])
        print(json.dumps({'dir': w.ensure_build(json.loads(sys.argv[4]), lambda p: None, tuple(src) if src else None)}))
    elif cmd == 'find':
        print(json.dumps({'found': w.find_pc(sys.argv[4], sys.argv[5])}))
    elif cmd == 'update':
        w.os.execv = lambda exe, argv: (print(json.dumps({'exec': argv[1]})), sys.exit(0))
        wk = w.Worker({'pc': sys.argv[4], 'token': 't'})
        wk.self_update(json.loads(sys.argv[5]))
        print(json.dumps({'exec': None}))
    elif cmd == 'newer':
        print(json.dumps({'newer': [w.newer('1.10.0', '1.9.2'), w.newer('1.1.0', '1.1.0'), w.newer('1.0.9', '1.1.0')]}))
    elif cmd == 'wifi':
        cfg = {'pcId': 'pc-test'}
        w.remember_wifi(cfg, json.loads(sys.argv[4]))
        first = w.WIFI['state']
        w.remember_wifi(cfg, json.loads(sys.argv[4]))
        print(json.dumps({'state': first, 'cfg': cfg}))
except Exception as e:
    print(json.dumps({'error': str(e)}))
`
  )
  const script = join(root, 'resources', 'worker', 'stitch_worker.py')
  const wdir = join(dir, 'worker')
  // Async: the servers it talks to answer from this same process.
  const runPy = (args, env = {}, worker = script) =>
    new Promise((res) => {
      const c = spawn(py, ['-I', harness, worker, wdir, ...args], { env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...env } })
      let out = ''
      c.stdout.on('data', (d) => (out += d))
      c.stderr.on('data', (d) => (out += d))
      const t = setTimeout(() => c.kill(), 60_000)
      c.on('exit', () => {
        clearTimeout(t)
        const line = out.trim().split('\n').pop()
        try {
          res(JSON.parse(line))
        } catch {
          res({ error: out.slice(-400) })
        }
      })
    })
  // The PC's /api/worker/build/ route, as the worker sees it (the real one is tested in test-pool.mjs).
  const token = 'tok-123'
  const asked = []
  const pcSrv = await new Promise((res) => {
    const s = createServer((req, r) => {
      asked.push(req.url)
      if (req.headers.authorization !== `Bearer ${token}`) return r.writeHead(401).end()
      const m = /^\/api\/worker\/build\/(b\d+)\/(.+)$/.exec(req.url)
      const b = m && files[decodeURIComponent(m[2])]
      if (!b) return r.writeHead(404).end()
      r.writeHead(200, { 'Content-Length': String(b.length) }).end(b)
    })
    s.listen(0, '127.0.0.1', () => res(s))
  })
  const base = `http://127.0.0.1:${pcSrv.address().port}`
  const f = release.assets.find((a) => a.name === piTar)
  console.log('\nthe worker gets its build from the PC')
  const fileFor = (tag) => ({ name: piTar, url: f.browser_download_url, sha256: f.digest.slice(7), size: f.size, pc: true, tag })
  const got = await runPy(['build', JSON.stringify({ tag: TAG, files: [fileFor(TAG)] }), JSON.stringify([base, token])])
  ok(got.dir && existsSync(join(got.dir, 'rpc-server.exe')), `from the PC, unpacked (${got.dir ?? got.error})`)
  ok(asked.includes(`/api/worker/build/${TAG}/${encodeURIComponent(piTar)}`), 'asked the PC first (no GitHub)')
  const refused = await runPy(['build', JSON.stringify({ tag: 'b9001', files: [{ ...fileFor('b9001'), url: 'http://nowhere.invalid/x' }] }), JSON.stringify([base, 'wrong-token'])])
  ok(/^Couldn’t get llama\.cpp b9001/.test(refused.error ?? ''), `the PC refuses a wrong token and there’s nowhere else: it says why (“${(refused.error ?? '').slice(0, 70)}…”)`)
  pcSrv.close()

  console.log('\nthe worker finds the PC when its address changed')
  const udp = await new Promise((res) => {
    const s = createSocket('udp4')
    s.bind(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => res(p))
    })
  })
  process.env.STITCH_BEACON_PORT = String(udp)
  const B = await (async () => {
    const out = join(cache, 'beacon.mjs')
    await build({
      entryPoints: [join(root, 'src/main/remote/beacon.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: out,
      logLevel: 'error',
      plugins: [{ name: 'e', setup: (b) => (b.onResolve({ filter: /^electron$/ }, () => ({ path: 'e', namespace: 's' })), b.onLoad({ filter: /.*/, namespace: 's' }, () => ({ contents: 'export const app = { isPackaged: false }', loader: 'js' }))) }]
    })
    return import(pathToFileURL(out).href)
  })()
  const beacon = new B.Beacon(() => ({ id: 'pc-test', name: 'Test PC', port: 4242 }))
  beacon.start()
  await new Promise((r) => setTimeout(r, 300))
  const env = { STITCH_BEACON_PORT: String(udp) }
  const found = await runPy(['find', 'pc-test', 'http://10.255.255.1:47847'], env)
  ok(/^http:\/\/[\d.]+:4242$/.test(found.found ?? ''), `the PC answers its id with its port (${found.found ?? found.error})`)
  const other = await runPy(['find', 'some-other-pc', 'http://10.255.255.1:47847'], env)
  ok(other.found === null, 'another PC’s id: no answer')
  beacon.stop()

  console.log('\nan installed worker updates itself from the PC')
  const nv = await runPy(['newer'])
  ok(nv.newer?.join() === 'true,false,false', 'versions compare as numbers (1.10 > 1.9)')
  const real = readFileSync(script)
  const installed = join(wdir, 'stitch_worker.py')
  mkdirSync(wdir, { recursive: true })
  writeFileSync(installed, real.toString('utf8').replace(/^VERSION = '[\d.]+'/m, "VERSION = '1.0.9'"))
  const served = await new Promise((res) => {
    const s = createServer((req, r) => (req.url === '/api/worker/stitch_worker.py' ? r.writeHead(200).end(real) : r.writeHead(404).end()))
    s.listen(0, '127.0.0.1', () => res(s))
  })
  const at = `http://127.0.0.1:${served.address().port}`
  const wrong = await runPy(['update', at, JSON.stringify({ version: '9.0.0', sha256: '0'.repeat(64) })], {}, installed)
  ok(wrong.exec === null && /VERSION = '1\.0\.9'/.test(readFileSync(installed, 'utf8')), 'bytes that don’t match the SHA-256 the PC sent: kept as it is')
  const upd = await runPy(['update', at, JSON.stringify({ version: '9.0.0', sha256: sha(real) })], {}, installed)
  ok(upd.exec === installed && readFileSync(installed).equals(real), `replaced with the PC’s and started again${upd.error ? ` — ${upd.error}` : ''}`)
  const dev = await runPy(['update', at, JSON.stringify({ version: '9.0.0', sha256: sha(real) })])
  ok(dev.exec === null, 'a copy outside its own folder (a checkout) never replaces itself')
  served.close()

  console.log('\nthe PC’s own Wi-Fi on a device')
  const wifi = await runPy(['wifi', JSON.stringify({ ssid: 'Stitch-TestPC-ab12', pass: 'abcdefghjkmn2345' })], { STITCH_WORKER_WIFI_DRYRUN: '1' })
  ok(wifi.state === 'known' && wifi.cfg?.wifiSsid === 'Stitch-TestPC-ab12' && /^[0-9a-f]{64}$/.test(wifi.cfg?.wifi ?? ''), 'remembered (dry run: nothing changed on this PC), only a hash of it kept')
  const notOurs = await runPy(['wifi', JSON.stringify({ ssid: 'HomeNetwork', pass: 'abcdefghjkmn2345' })], { STITCH_WORKER_WIFI_DRYRUN: '1' })
  ok(!notOurs.state, 'a network Stitch didn’t make is never added')
}

console.log('\nthe PC’s own Wi-Fi on a linked PC')
{
  delete process.env.STITCH_WIFI_REAL
  const out = join(cache, 'wifi.mjs')
  await build({
    entryPoints: [join(root, 'src/main/remote/wifi-join.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    logLevel: 'error',
    plugins: [{ name: 'e', setup: (b) => (b.onResolve({ filter: /^electron$/ }, () => ({ path: 'e', namespace: 's' })), b.onLoad({ filter: /.*/, namespace: 's' }, () => ({ contents: `export const app = { isPackaged: false, getPath: () => ${JSON.stringify(join(dir, 'wifi'))} }`, loader: 'js' }))) }]
  })
  const W = await import(pathToFileURL(out).href)
  const xml = W.wlanProfileXml('Stitch-TestPC-ab12', 'abcdefghjkmn2345')
  ok(/<connectionMode>auto<\/connectionMode>/.test(xml) && /<autoSwitch>false<\/autoSwitch>/.test(xml) && /WPA2PSK/.test(xml), 'its profile: joins by itself, never switches away from a network it’s on')
  const r = await W.rememberDirectWifi('Stitch-TestPC-ab12', 'abcdefghjkmn2345')
  ok(r.ok && /dev/.test(r.note) && W.knownDirectWifi().length === 0, 'a dev build changes nothing on this PC')
  const evil = await W.rememberDirectWifi('Home"><x', 'abcdefghjkmn2345').then(() => 'added', (e) => e.message)
  ok(/Not a Stitch direct network/.test(evil), 'only networks Stitch made')
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
rmSync(cache, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
