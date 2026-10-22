// The node tunnel (`src/main/cluster/tunnel.ts`): a local listener relays each TCP connection to a node's service —
// as a raw byte pipe (`/api/node/pipe`, nodes from 0.21.4) or, for an older node that answers 404 there, as a
// WebSocket (`/api/node/tcp`). 256 MB each way through an echo service, checked byte for byte, with the JavaScript time
// the relay cost (the WebSocket path masks every byte in JS, which held up the window during llama.cpp model loads).
// Run: node scripts/test-tunnel.mjs
import { build } from 'esbuild'
import { createHash, randomBytes } from 'node:crypto'
import { createServer as httpServer } from 'node:http'
import { connect, createServer as tcpServer } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
const dir = mkdtempSync(join(root, 'node_modules', '.cache', 'tunnel-'))
const out = join(dir, 'tunnel.mjs')
await build({ entryPoints: [join(root, 'src/main/cluster/tunnel.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, external: ['ws'], logLevel: 'error' })
const { TcpTunnel, pipeBoth, splice } = await import(pathToFileURL(out).href)
const { WebSocketServer } = await import('ws')
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}

// The service on the "node": echoes everything back.
const echo = tcpServer((s) => s.pipe(s))
await new Promise((r) => echo.listen(0, '127.0.0.1', r))
const echoPort = echo.address().port

function fakeNode({ pipes }) {
  const seen = { pipe: 0, tcp: 0, auth: [] }
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  const server = httpServer((_q, res) => res.writeHead(404).end())
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x')
    seen.auth.push(req.headers.authorization)
    if (req.headers.authorization !== 'Bearer t0k3n') return socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    if (url.pathname === '/api/node/pipe' && pipes) {
      seen.pipe++
      const tcp = connect(echoPort, '127.0.0.1')
      tcp.once('connect', () => {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: stitch-pipe\r\nConnection: Upgrade\r\n\r\n')
        pipeBoth(socket, tcp, head)
      })
      return
    }
    if (url.pathname === '/api/node/tcp') {
      seen.tcp++
      return wss.handleUpgrade(req, socket, head, (ws) => splice(connect(echoPort, '127.0.0.1'), ws))
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, seen, port: server.address().port })))
}

/** Send `size` bytes through the tunnel and read them back; JS time the main thread spent (event-loop utilization). */
async function roundTrip(port, size) {
  const data = randomBytes(size)
  const want = createHash('sha1').update(data).digest('hex')
  const cpu0 = process.cpuUsage()
  const t0 = performance.now()
  const got = await new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1')
    const h = createHash('sha1')
    let n = 0
    s.on('data', (c) => {
      h.update(c)
      n += c.length
      if (n >= size) {
        s.destroy()
        resolve(h.digest('hex'))
      }
    })
    s.on('error', reject)
    // In 1 MB writes, the way rpc-server's tensors go.
    let off = 0
    const pump = () => {
      while (off < size) {
        const ok = s.write(data.subarray(off, Math.min(size, off + (1 << 20))))
        off += 1 << 20
        if (!ok) return s.once('drain', pump)
      }
    }
    pump()
  })
  const ms = performance.now() - t0
  const cpu = process.cpuUsage(cpu0)
  // CPU milliseconds per MB relayed (the test's own writing and hashing is the same on both paths).
  return { ok: got === want, ms, busy: (cpu.user + cpu.system) / 1000 / (size / 2 ** 20), mbps: (size * 2) / 2 ** 20 / (ms / 1000) }
}

const SIZE = 256 * 2 ** 20
{
  const node = await fakeNode({ pipes: true })
  const t = new TcpTunnel(() => ({ url: `ws://127.0.0.1:${node.port}/api/node/tcp?to=rpc&gpu=0`, headers: { Authorization: 'Bearer t0k3n' } }), 'test pipe')
  const port = await t.listen()
  const r = await roundTrip(port, SIZE)
  check('a new node: the raw pipe, 256 MB both ways, byte for byte', r.ok && node.seen.pipe === 1 && node.seen.tcp === 0, JSON.stringify({ ...r, ...node.seen }))
  console.log(`     raw pipe: ${r.mbps.toFixed(0)} MB/s, CPU ${r.busy.toFixed(2)} ms per MB`)
  globalThis.pipeBusy = r.busy
  const r2 = await roundTrip(port, 4 * 2 ** 20)
  check('…a second connection pipes too', r2.ok && node.seen.pipe === 2)
  t.close()
  node.server.close()
}
{
  const node = await fakeNode({ pipes: false })
  const t = new TcpTunnel(() => ({ url: `ws://127.0.0.1:${node.port}/api/node/tcp?to=rpc&gpu=0`, headers: { Authorization: 'Bearer t0k3n' } }), 'test old node')
  const port = await t.listen()
  const r = await roundTrip(port, SIZE)
  check('an older node (no /api/node/pipe): falls back to the WebSocket, byte for byte', r.ok && node.seen.tcp === 1, JSON.stringify({ ...r, ...node.seen }))
  console.log(`     websocket: ${r.mbps.toFixed(0)} MB/s, CPU ${r.busy.toFixed(2)} ms per MB`)
  const r2 = await roundTrip(port, 4 * 2 ** 20)
  check('…and remembers: the next connection goes straight to the WebSocket', r2.ok && node.seen.tcp === 2 && node.seen.pipe === 0)
  check('the raw pipe costs less CPU per MB than the WebSocket', globalThis.pipeBusy < r.busy, `${globalThis.pipeBusy} vs ${r.busy}`)
  t.close()
  node.server.close()
}
{
  const node = await fakeNode({ pipes: true })
  const t = new TcpTunnel(() => ({ url: `ws://127.0.0.1:${node.port}/api/node/tcp?to=rpc&gpu=0`, headers: { Authorization: 'Bearer wrong' } }), 'test bad token')
  const port = await t.listen()
  const closed = await new Promise((r) => {
    const s = connect(port, '127.0.0.1')
    s.on('close', () => r(true))
    s.on('error', () => {})
    setTimeout(() => r(false), 5000)
  })
  check('a refused token closes the local connection (no fallback around the check)', closed && node.seen.tcp === 0)
  t.close()
  node.server.close()
}

echo.close()
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
