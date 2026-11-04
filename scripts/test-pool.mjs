// Devices lending their hardware (src/main/services/pool + resources/worker/stitch_worker.py + @shared/pool):
// - the pure parts: which llama.cpp files a device needs, when it may lend, what kind it is;
// - the text engine's planner: devices without a GPU only when this PC can't hold the model, and then only the overflow;
// - the whole link, for real: the PC side bundled with stubs for Electron and the rest of main, behind a local HTTP
//   server like the phone-remote one; the Python worker pairs (wrong codes counted), links, reports, starts this PC's own
//   llama.cpp rpc-server / llama-server on the CPU (CUDA hidden — no GPU, nothing downloaded), and bytes flow through
//   a pipe it opened back; removing it makes it forget the PC and its token stops working.
// Run: node scripts/test-pool.mjs   (the live part needs Python 3 and an installed llama.cpp build; else it's skipped)
import { build } from 'esbuild'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'stitch-pool-'))
let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const GB = 1024 ** 3
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ─── Pure parts ──────────────────────────────────────────────────────────────

await build({ entryPoints: [join(root, 'src/shared/pool.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'pool.mjs'), logLevel: 'error' })
const P = await import(pathToFileURL(join(dir, 'pool.mjs')).href)

const T = 'b11826'
const names = [
  'cudart-llama-b11826-bin-ubuntu-cuda-12.8-x64.tar.gz', 'cudart-llama-b11826-bin-ubuntu-cuda-13.4-arm64.tar.gz', 'cudart-llama-b11826-bin-ubuntu-cuda-13.4-x64.tar.gz',
  'cudart-llama-bin-win-cuda-12.4-x64.zip', 'cudart-llama-bin-win-cuda-13.4-x64.zip', 'llama-b11826-bin-android-arm64-snapdragon.tar.gz', 'llama-b11826-bin-android-arm64.tar.gz',
  'llama-b11826-bin-macos-arm64.tar.gz', 'llama-b11826-bin-macos-x64.tar.gz', 'llama-b11826-bin-ubuntu-arm64.tar.gz', 'llama-b11826-bin-ubuntu-cuda-12.8-x64.tar.gz',
  'llama-b11826-bin-ubuntu-cuda-13.4-arm64.tar.gz', 'llama-b11826-bin-ubuntu-cuda-13.4-x64.tar.gz', 'llama-b11826-bin-ubuntu-rocm-10.0-x64.tar.gz', 'llama-b11826-bin-ubuntu-vulkan-arm64.tar.gz',
  'llama-b11826-bin-ubuntu-vulkan-x64.tar.gz', 'llama-b11826-bin-ubuntu-x64.tar.gz', 'llama-b11826-bin-win-cpu-arm64.zip', 'llama-b11826-bin-win-cpu-x64.zip', 'llama-b11826-bin-win-cuda-12.4-x64.zip',
  'llama-b11826-bin-win-cuda-13.4-x64.zip', 'llama-b11826-bin-win-vulkan-x64.zip'
]
const cuda = (driver) => [{ name: 'RTX', memTotal: 8 * GB, memFree: 7 * GB, backend: 'cuda', driver }]
console.log('\nwhich llama.cpp build a device gets')
ok(P.poolAssets(T, { platform: 'linux', arch: 'aarch64' }, names)?.join() === 'llama-b11826-bin-ubuntu-arm64.tar.gz', 'a Raspberry Pi: the arm64 CPU build')
ok(P.poolAssets(T, { platform: 'darwin', arch: 'arm64' }, names)?.join() === 'llama-b11826-bin-macos-arm64.tar.gz', 'an Apple silicon Mac: the macOS arm64 build (Metal)')
ok(P.poolAssets(T, { platform: 'android', arch: 'aarch64' }, names)?.join() === 'llama-b11826-bin-android-arm64.tar.gz', 'Termux on a phone: the Android build')
ok(P.poolAssets(T, { platform: 'linux', arch: 'x86_64', gpus: cuda(590) }, names)?.join() === 'llama-b11826-bin-ubuntu-cuda-13.4-x64.tar.gz,cudart-llama-b11826-bin-ubuntu-cuda-13.4-x64.tar.gz', 'Linux + NVIDIA on driver 590: CUDA 13 + its runtime')
ok(P.poolAssets(T, { platform: 'linux', arch: 'x86_64', gpus: cuda(550) }, names)?.join() === 'llama-b11826-bin-ubuntu-cuda-12.8-x64.tar.gz,cudart-llama-b11826-bin-ubuntu-cuda-12.8-x64.tar.gz', 'driver 550: CUDA 12 (13 needs 580+)')
ok(P.poolAssets(T, { platform: 'win32', arch: 'AMD64', gpus: cuda(560) }, names)?.join() === 'llama-b11826-bin-win-cuda-12.4-x64.zip,cudart-llama-bin-win-cuda-12.4-x64.zip', 'Windows + NVIDIA: the CUDA zip + its runtime')
ok(P.poolAssets(T, { platform: 'win32', arch: 'AMD64' }, names)?.join() === 'llama-b11826-bin-win-cpu-x64.zip', 'Windows without a GPU: the CPU build')
ok(P.poolAssets(T, { platform: 'linux', arch: 'aarch64', gpus: [{ name: 'V3D', memTotal: GB, memFree: GB, backend: 'vulkan' }] }, names)?.join() === 'llama-b11826-bin-ubuntu-vulkan-arm64.tar.gz', 'Vulkan on arm64')
ok(P.poolAssets(T, { platform: 'linux', arch: 'riscv64' }, names) === null, 'a CPU llama.cpp has no build for: nothing')
ok(P.poolAssets(T, { platform: 'linux', arch: 'x86_64', gpus: cuda(590) }, names.filter((n) => !n.includes('cuda')))?.join() === 'llama-b11826-bin-ubuntu-x64.tar.gz', 'a release without its GPU build: the CPU one')

console.log('\nwhen it may lend')
const base = { online: true, policy: { ...P.DEFAULT_POLICY }, info: { name: 'pi', platform: 'linux', arch: 'aarch64', cpu: { name: 'Cortex-A76', cores: 4 }, ram: { total: 8 * GB, free: 6 * GB }, worker: '1' } }
ok(P.poolAvailable(base).ok, 'a Pi on mains with free memory')
ok(!P.poolAvailable({ ...base, online: false }).ok, 'offline: no')
ok(/battery/.test(P.poolAvailable({ ...base, info: { ...base.info, battery: { level: 0.8, charging: false } } }).why ?? ''), 'on battery while “only while charging”: no, and it says so')
ok(P.poolAvailable({ ...base, policy: { ...base.policy, onlyCharging: false }, info: { ...base.info, battery: { level: 0.8, charging: false } } }).ok, '…unless the user allows it')
ok(/warm/.test(P.poolAvailable({ ...base, info: { ...base.info, tempC: 81 } }).why ?? ''), 'too warm: no')
ok(Math.abs(P.poolRam(base) - 4.5 * GB) < 1e6, 'it lends its free RAM less what it keeps for itself (1.5 GB)')
ok(/overheating/.test(P.poolAvailable({ ...base, info: { ...base.info, thermal: 'severe' } }).why ?? ''), 'Android says it’s overheating: no')
ok(!P.poolAvailable({ ...base, info: { ...base.info, ram: { total: 8 * GB, free: 1.6 * GB } } }).ok && P.poolAvailable({ ...base, info: { ...base.info, ram: { total: 8 * GB, free: 1.6 * GB } } }, true).ok, 'its free memory went into what it lends: still available while lending')
ok(P.poolKind({ platform: 'linux', arch: 'aarch64', model: 'Raspberry Pi 5 Model B Rev 1.0' }) === 'pi' && P.poolKind({ platform: 'android', arch: 'aarch64', model: 'Google Pixel Tablet (tablet)' }) === 'tablet' && P.poolKind({ platform: 'android', arch: 'aarch64', model: 'Google Pixel 8a' }) === 'phone', 'what kind of device it is')

// ─── The planner ─────────────────────────────────────────────────────────────

await build({ entryPoints: [join(root, 'src/main/services/llama/plan.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'plan.mjs'), logLevel: 'error', alias: { '@shared': join(root, 'src/shared') } })
const L = await import(pathToFileURL(join(dir, 'plan.mjs')).href)
const cfg = { strategy: 'auto', devices: [], guardrail: 'balanced' }
const gpu = { key: 'local:0', label: 'RTX 4080', pc: 'This PC', memTotal: 16 * GB, memFree: 15 * GB, online: true, index: 0 }
const pi = { key: 'pool:abc:0', label: 'CPU + RAM', pc: 'Pi', memTotal: 8 * GB, memFree: 6 * GB, online: true, index: 0, node: 'pool:abc', slow: true }
const pi2 = { ...pi, key: 'pool:def:0', pc: 'Pi 2', node: 'pool:def', memFree: 7 * GB }
const meta = { arch: 'llama', layers: 48, embd: 5120, heads: 40, headsKv: Array(48).fill(8), keyLength: 128, valueLength: 128, trainedCtx: 32768, vocab: 128000 }
const model = (gb) => ({ path: 'm.gguf', id: 'm', name: 'Big model', size: gb * GB, meta })
console.log('\nthe text engine and slow devices')
let r = L.planLoad({ cfg, devices: [gpu, pi], model: model(10), ctx: 8192, ram: { total: 32 * GB, free: 20 * GB } })
ok(!r.plan.blocked && r.use.devices.map((d) => d.key).join() === 'local:0', 'a model the GPU holds: the Pi isn’t used')
ok(r.plan.skipped.some((s) => s.key === pi.key && /only when/.test(s.reason)), '…and it says the Pi waits for when it’s needed')
r = L.planLoad({ cfg, devices: [gpu, pi], model: model(24), ctx: 8192, ram: { total: 32 * GB, free: 20 * GB } })
ok(!r.plan.blocked && !r.use.devices.some((d) => d.slow), 'a model GPU + this PC’s RAM hold: still not the Pi (RAM here is faster)')
r = L.planLoad({ cfg, devices: [gpu], model: model(32), ctx: 8192, ram: { total: 32 * GB, free: 12 * GB } })
ok(!!r.plan.blocked, 'too big for the GPU + free RAM without a device: blocked')
r = L.planLoad({ cfg, devices: [gpu, pi, pi2], model: model(32), ctx: 8192, ram: { total: 32 * GB, free: 12 * GB } })
ok(!r.plan.blocked, 'with devices lending: it loads')
const keys = r.use.devices.map((d) => d.key)
ok(keys[keys.length - 1] === 'local:0' && keys.some((k) => k.startsWith('pool:')), 'this PC’s GPU last (it holds the output layer), the devices before it')
const piShare = r.plan.devices.filter((d) => d.key.startsWith('pool:')).reduce((n, d) => n + d.bytes, 0)
ok(piShare > 4 * GB && piShare < 20 * GB, `the devices take only the overflow (~${(piShare / GB).toFixed(1)} GB)`)
ok(r.use.fit === false && Array.isArray(r.use.ts) && r.use.ts.length === r.use.devices.length && typeof r.use.ngl === 'number' && r.use.ngl < 48, 'an exact split: --tensor-split per device, the first layers in this PC’s RAM')
ok(r.plan.warnings.some((w) => /over the network/.test(w)), 'and it warns that part runs over the network')
r = L.planLoad({ cfg: { strategy: 'manual', devices: [], off: ['local:0'], guardrail: 'balanced' }, devices: [gpu, pi], model: model(10), ctx: 8192, ram: { total: 32 * GB, free: 20 * GB } })
const onPi = r.plan.devices.find((d) => d.key === pi.key)?.bytes ?? 0
ok(!r.plan.blocked && r.use.fit === false && onPi <= pi.memFree && onPi > 3 * GB && typeof r.use.ngl === 'number' && r.use.ngl < 48, `a manual split onto a CPU device: exact (~${(onPi / GB).toFixed(1)} GB of its 6 free), never llama.cpp's fit — its CPU reports all its RAM as free`)
r = L.planLoad({ cfg, devices: [gpu, { ...pi, memFree: GB }], model: model(60), ctx: 8192, ram: { total: 32 * GB, free: 12 * GB } })
ok(!!r.plan.blocked && r.plan.skipped.some((s) => /Even with it/.test(s.reason)), 'too big even with the device: blocked, and it says so')

// ─── The link, for real ──────────────────────────────────────────────────────

const py = ['python', 'python3'].find((c) => spawnSync(c, ['--version'], { encoding: 'utf8' }).status === 0)
const appData = process.env.APPDATA ?? ''
const current = (() => {
  try {
    return JSON.parse(readFileSync(join(appData, 'Stitch', 'bin', 'llama.cpp', 'current.json'), 'utf8'))
  } catch {
    return null
  }
})()
const llamaDir = process.env.STITCH_TEST_LLAMA ?? current?.dir
if (!py || !llamaDir || !existsSync(llamaDir)) {
  console.log(`\nthe live link: skipped (${!py ? 'no Python' : 'no llama.cpp build'})`)
} else {
  console.log('\nthe live link (worker + this PC’s llama.cpp on the CPU)')
  // The rest of main, stubbed: what the pool module registers and writes lands on globalThis.__pool for the test.
  const S = (globalThis.__pool = { handlers: {}, events: [], connectors: new Map(), port: 0 })
  const g = 'globalThis.__pool'
  const stubs = {
    electron: `export const app = { getPath: () => ${JSON.stringify(join(dir, 'pc'))}, isPackaged: false, getAppPath: () => ${JSON.stringify(root)} }`,
    ipc: `export function handle(n, fn) { ${g}.handlers[n] = fn } export function emit(n, p) { ${g}.events.push([n, p]) }`,
    store: `export function db() { const d = ${g}.connectors; return { get: (id) => d.get(id) ?? null, put: (x) => (d.set(x.id, x), x), delete: (id) => d.delete(id), list: () => [...d.values()] } }`,
    'cluster/node': `export function lanRequest(req, ip) { return ip === '127.0.0.1' || ip === '::1' }`,
    'remote/devices': `import { createHash } from 'node:crypto'; export const hashToken = (t) => createHash('sha256').update(t).digest('hex'); export const pcId = () => 'pc-test'`,
    'remote/server': `export function localHosts() { return [{ address: '127.0.0.1', label: 'LAN' }] } export function pcName() { return 'Test PC' }`,
    remote: `export function remotePort() { return ${g}.port } export async function applyRemote() {} export function setWorkerEndpoints(e, wanted, revoked) { ${g}.endpoints = e; ${g}.wanted = wanted; ${g}.revoked = revoked }
      export function localUrls() { return ['http://127.0.0.1:' + ${g}.port] } export function directForLinked() { return ${g}.direct }`,
    'llama/install': `export function installedLlama() { return { tag: 'b11826', flavor: 'cpu', dir: ${JSON.stringify(llamaDir)} } } export async function llamaReleaseFiles() { throw new Error('offline in the test') }
      export function listLlamaBuilds() { return [] } export function savedRelease() { return undefined }`,
    // This PC's copy of builds for devices (services/llama/mirror.ts): one file, served by the real route.
    'llama/mirror': `import { createReadStream, statSync } from 'node:fs'
      export function addMirrorAudience() {} export function addMirrorProvider() {} export function scheduleMirror() {} export function setFixedBuildTags() {}
      export function mirrorFile(tag, name) { return ${g}.mirror?.[tag + '/' + name] } export function mirrorHas() { return false }
      export function mirrorStream(tag, name) { const p = ${g}.mirror?.[tag + '/' + name]; return p ? { path: p, size: statSync(p).size, stream: () => createReadStream(p) } : undefined }`
  }
  const stubFor = (p) => {
    if (p === 'electron') return 'electron'
    const m = /(?:\.\.\/)+(ipc|store|cluster\/node|remote\/devices|remote\/server|remote|llama\/install|llama\/mirror)$/.exec(p)
    return m?.[1]
  }
  await build({
    entryPoints: [join(root, 'src/main/services/pool/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: join(root, 'node_modules', '.cache', 'test-pool', 'pool-main.mjs'),
    logLevel: 'error',
    external: ['ws'],
    define: { __dirname: JSON.stringify(join(root, 'out', 'main')) },
    alias: { '@shared': join(root, 'src/shared') },
    plugins: [
      {
        name: 'stubs',
        setup(b) {
          b.onResolve({ filter: /.*/ }, (a) => {
            const s = stubFor(a.path)
            return s ? { path: s, namespace: 'stub' } : undefined
          })
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path], loader: 'js' }))
        }
      }
    ]
  })
  const M = await import(pathToFileURL(join(root, 'node_modules', '.cache', 'test-pool', 'pool-main.mjs')).href)
  M.registerPool()
  const { endpoints } = S
  const limiter = { blocked: () => false, fail: () => {} }
  const server = createServer((req, res) => {
    void endpoints.http(req, res, { ip: req.socket.remoteAddress.replace(/^::ffff:/, ''), limiter }).then((done) => {
      if (!done) {
        res.writeHead(404)
        res.end()
      }
    })
  })
  server.on('upgrade', (req, socket, head) => {
    if (!endpoints.upgrade(req, socket, head, { ip: req.socket.remoteAddress.replace(/^::ffff:/, ''), limiter })) socket.destroy()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  S.port = port
  const pc = `http://127.0.0.1:${port}`
  const get = (path) =>
    new Promise((res, rej) => {
      const q = request(`${pc}${path}`, (r) => {
        let b = ''
        r.on('data', (c) => (b += c))
        r.on('end', () => res({ status: r.statusCode, body: b }))
      })
      q.on('error', rej)
      q.end()
    })
  const post = (path, body) =>
    new Promise((res, rej) => {
      const q = request(`${pc}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => {
        let b = ''
        r.on('data', (c) => (b += c))
        r.on('end', () => res({ status: r.statusCode, body: b }))
      })
      q.on('error', rej)
      q.end(JSON.stringify(body))
    })
  const H = S.handlers
  const wdir = join(dir, 'worker')
  const script = join(root, 'resources', 'worker', 'stitch_worker.py')
  // Wi-Fi dry run: the worker is told this PC's own Wi-Fi and must not add it to this PC's networks.
  const env = { ...process.env, CUDA_VISIBLE_DEVICES: '-1', PYTHONUNBUFFERED: '1', STITCH_WORKER_WIFI_DRYRUN: '1' }
  S.direct = { ssid: 'Stitch-TestPC-ab12', pass: 'abcdefghjkmn2345' }
  const buildFile = join(dir, 'build.tar.gz')
  writeFileSync(buildFile, 'a build this PC keeps for devices')
  S.mirror = { 'b11826/llama-b11826-bin-ubuntu-arm64.tar.gz': buildFile }
  const workerArgs = ['--dir', wdir, '--llama-dir', llamaDir, '--name', 'Test Pi', '--threads', '2']
  let worker = null
  try {
    ok((await post('/api/worker/pair', { code: '000000' })).status === 403, 'pairing while Stitch isn’t waiting for a device: refused')
    let pairing = await H['pool:pair']()
    ok(/^\d{6}$/.test(pairing.code) && pairing.commands.some((c) => c.command.includes(`127.0.0.1:${port}/api/worker/install.sh | sh -s -- ${pairing.code}`)), 'a code and the commands to run on the device')
    const sh = await get('/api/worker/install.sh')
    ok(sh.status === 200 && sh.body.includes(`PC="http://127.0.0.1:${port}"`) && !sh.body.includes('\r'), 'install.sh comes with this PC’s address in it (LF line ends)')
    ok((await get('/api/worker/stitch_worker.py')).body.includes('Stitch Worker'), 'the worker itself is served')
    for (let i = 0; i < 4; i++) await post('/api/worker/pair', { code: '123' })
    ok((await post('/api/worker/pair', { code: '999999' })).status === 401 && (await post('/api/worker/pair', { code: pairing.code })).status === 403, 'five wrong codes close the window')
    pairing = await H['pool:pair']()
    // Async: the PC side answers in this same process.
    const paired = await new Promise((res) => {
      const c = spawn(py, [script, ...workerArgs, 'pair', pc, pairing.code], { env })
      let out = ''
      c.stdout.on('data', (d) => (out += d))
      c.stderr.on('data', (d) => (out += d))
      c.on('exit', (status) => res({ status, stdout: out }))
    })
    ok(paired.status === 0 && /Paired with Test PC/.test(paired.stdout), `the worker pairs with the code${paired.status ? ` — ${paired.stdout.trim().slice(-300)}` : ''}`)
    const cfgFile = JSON.parse(readFileSync(join(wdir, 'config.json'), 'utf8'))
    ok(cfgFile.token?.length > 30 && !readFileSync(join(dir, 'pc', 'data', 'pool.json'), 'utf8').includes(cfgFile.token), 'it keeps its token; this PC keeps only the hash')
    ok(S.events.some(([n]) => n === 'pool:paired'), 'the pairing dialog hears it paired')

    // Its own models folder gets a stand-in model, so it offers whole jobs.
    mkdirSync(join(wdir, 'models'), { recursive: true })
    writeFileSync(join(wdir, 'models', 'tiny-test.gguf'), 'not a real model')
    worker = spawn(py, [script, ...workerArgs, 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let wlog = ''
    worker.stdout.on('data', (d) => (wlog += d))
    worker.stderr.on('data', (d) => (wlog += d))
    let dev
    for (let i = 0; i < 60 && !(dev = (await H['pool:list']())[0])?.online; i++) await sleep(250)
    ok(dev?.online && dev.info?.cpu.cores > 0 && dev.info.ram.total > GB && dev.info.worker, `it links and reports what it has (${dev?.info?.cpu.cores} cores, ${((dev?.info?.ram.total ?? 0) / GB).toFixed(0)} GB)`)
    ok(dev?.available, 'it may lend (on mains, not hot)')

    // No internet needed: this PC's addresses, its own Wi-Fi, and the build from this PC.
    let wcfg = {}
    for (let i = 0; i < 40 && !(wcfg = JSON.parse(readFileSync(join(wdir, 'config.json'), 'utf8'))).wifiSsid; i++) await sleep(250)
    ok(wcfg.urls?.[0] === pc, 'the worker keeps every address of this PC (to find it again)')
    ok(wcfg.wifiSsid === 'Stitch-TestPC-ab12' && !JSON.stringify(wcfg).includes('abcdefghjkmn2345'), 'it remembers this PC’s own Wi-Fi (dry run here; only a hash of the password kept)')
    for (let i = 0; i < 40 && (await H['pool:list']())[0]?.info?.wifi !== 'known'; i++) await sleep(250)
    ok((await H['pool:list']())[0]?.info?.wifi === 'known', 'and this PC hears it does')
    const buildPath = `/api/worker/build/b11826/llama-b11826-bin-ubuntu-arm64.tar.gz`
    ok((await get(buildPath)).status === 401, 'this PC’s copy of a build: not without a device’s token')
    const fetched = await new Promise((res) => {
      const q = request(`${pc}${buildPath}`, { headers: { Authorization: `Bearer ${cfgFile.token}` } }, (r) => {
        let b = ''
        r.on('data', (c) => (b += c))
        r.on('end', () => res({ status: r.statusCode, body: b }))
      })
      q.end()
    })
    ok(fetched.status === 200 && fetched.body === 'a build this PC keeps for devices', 'with it: the file')
    ok((await get('/api/worker/build/b11826/nothing.zip')).status === 401, 'one it doesn’t have, without a token: still 401')
    const host = M.poolHost(`pool:${dev.id}`)
    ok(host && host.slow === !dev.info.gpus?.length && host.hw.gpus[0].memTotal > 0, 'the text engine sees it as a device with memory to lend')
    const started = await host.call('rpc.start', { gpu: 0, tag: 'b11826' }, 120_000).then(
      (v) => v,
      (e) => ({ error: e.message })
    )
    ok(started?.port > 0, `rpc-server starts on it (loopback port ${started?.port ?? started?.error})`)
    await sleep(500)
    ok(host.service('rpc', 0)?.state === 'running' && (await H['pool:list']())[0].lending, 'its service reads running, and it’s marked as lending')
    // A connection to the local port that stands for its rpc-server reaches it through a pipe the worker opens back.
    const tport = await host.tunnel('rpc', 0)
    const alive = await new Promise((res) => {
      const s = connect(tport, '127.0.0.1')
      let closed = false
      s.on('close', () => (closed = true))
      s.on('error', () => (closed = true))
      setTimeout(() => {
        res(!closed)
        s.destroy()
      }, 2500)
    })
    ok(alive, 'a connection to its rpc-server stays open through the pipe')

    // Whole jobs: its models as a connector; a request goes to its llama-server (router mode, started on demand).
    let conn
    for (let i = 0; i < 40 && !(conn = S.connectors.get(`pool-${dev.id}`))?.baseUrl; i++) await sleep(200)
    ok(conn?.kind === 'openai-compatible' && conn.models?.[0]?.id === 'tiny-test', 'its models answer as a connector of their own')
    const models = await new Promise((res) => {
      const q = request(`${conn.baseUrl}/models`, { timeout: 120_000 }, (r) => {
        let b = ''
        r.on('data', (c) => (b += c))
        r.on('end', () => res({ status: r.statusCode, body: b }))
      })
      q.on('error', (e) => res({ status: 0, body: e.message }))
      q.on('timeout', () => q.destroy(new Error('timed out')))
      q.end()
    })
    ok(models.status === 200 && /tiny-test/.test(models.body), `its llama-server answers through the pipe (${models.status}: ${models.body.slice(0, 120)})`)

    // Limits: lending turned off stops what it holds.
    await H['pool:set'](dev.id, { policy: { rpc: false } })
    for (let i = 0; i < 40 && host.service('rpc', 0)?.state !== 'off'; i++) await sleep(200)
    ok(host.service('rpc', 0)?.state === 'off' && M.poolHosts().length === 0, 'lending switched off: rpc-server stops, the text engine no longer sees it')

    // Removing it: it forgets this PC and its token stops working.
    await H['pool:remove'](dev.id)
    const exited = await new Promise((res) => {
      const t = setTimeout(() => res(false), 40_000)
      worker.once('exit', () => {
        clearTimeout(t)
        res(true)
      })
    })
    ok(exited && !existsSync(join(wdir, 'config.json')), 'removed on the PC: the worker forgets it and stops')
    ok(!S.connectors.get(`pool-${dev.id}`), 'its connector goes')
    const refused = await new Promise((res) => {
      const q = request(`${pc}/api/worker/link`, { headers: { Authorization: `Bearer ${cfgFile.token}`, Connection: 'Upgrade', Upgrade: 'stitch-worker' } })
      q.on('upgrade', () => res(101))
      q.on('response', (r) => res(r.statusCode))
      q.on('error', () => res(0))
      q.end()
    })
    ok(refused === 401, 'its old token is refused')

    // The Stitch phone app: no code — its pairing says who it is (the remote server passes `caller`).
    const tryLink = (token) =>
      new Promise((res) => {
        const q = request(`${pc}/api/worker/link`, { headers: { Authorization: `Bearer ${token}`, Connection: 'Upgrade', Upgrade: 'stitch-worker' } })
        q.on('upgrade', (_r, sock) => {
          sock.destroy()
          res(101)
        })
        q.on('response', (r) => res(r.statusCode))
        q.on('error', () => res(0))
        q.end()
      })
    const noCaller = await H['pool:phoneJoin']({ renew: true }).then(() => 'ok', (e) => e.message)
    ok(/Only the Stitch phone app/.test(noCaller), 'joining without a paired phone behind it: refused')
    const caller = { deviceId: 'phone-1', name: 'Pixel 8a' }
    const j1 = await H['pool:phoneJoin']({ renew: true, info: { name: 'Pixel 8a', platform: 'android', arch: 'aarch64', cpu: { name: 'Google Tensor G3', cores: 9 }, ram: { total: 8 * GB, free: 4 * GB }, worker: 'app 0.35.0', fixedBuild: 'b11826', ownBuild: true, thermal: 'none' } }, caller)
    ok(j1.token?.length > 30 && j1.urls[0] === `http://127.0.0.1:${port}` && j1.pcName === 'Test PC', 'a phone joins with its pairing: a token and this PC’s addresses')
    const listed = (await H['pool:list']()).find((d) => d.id === j1.id)
    ok(listed?.kind === 'phone' && listed.info?.fixedBuild === 'b11826', 'it shows as a phone that lends with llama.cpp b11826')
    const j2 = await H['pool:phoneJoin']({}, caller)
    ok(j2.id === j1.id && !j2.token && (await tryLink(j1.token)) === 101, 'joining again (a reconnect): same device, no new token — the one it has still works')
    const j3 = await H['pool:phoneJoin']({ renew: true }, caller)
    ok(j3.token && j3.token !== j1.token && (await tryLink(j1.token)) === 401 && (await tryLink(j3.token)) === 101, 'switched on again: a new token, the old one stops working')
    const fixedHost = M.poolHost(`pool:${j1.id}`)
    ok(fixedHost?.fixedBuild === 'b11826', 'the text engine sees the build it lends with')
    S.revoked('phone-1')
    await sleep(300)
    ok(!(await H['pool:list']()).some((d) => d.id === j1.id), 'the phone unpaired from Settings → Phone: its lending goes too')
    if (failed) console.log(wlog.split('\n').slice(-30).join('\n'))
  } finally {
    // The worker and anything it started (rpc-server, llama-server) go.
    if (worker && worker.exitCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(worker.pid), '/T', '/F'], { stdio: 'ignore' })
      else worker.kill()
    }
    M.shutdownPool()
    server.close()
  }
}

await sleep(300)
rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
rmSync(join(root, 'node_modules', '.cache', 'test-pool'), { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
