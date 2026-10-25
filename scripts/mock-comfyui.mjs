// A stand-in ComfyUI for testing Stitch's queue without a GPU: the HTTP + websocket API Stitch's client uses
// (system_stats, queue, object_info, models, prompt, history, view, upload, interrupt, free), "rendering" each prompt
// in a moment with ffmpeg — a clip of the graph's length (H3's `length` frames at 24 fps), a still, or a sound — so
// chains, follow-ups and long scenes run end to end. Each clip is a colour of its prompt with a moving bar and a tone;
// when the graph loads a first frame, the clip's first second shows that picture (so continuity can be checked).
// Every graph it was sent is kept: GET /mock/prompts.
//   node scripts/mock-comfyui.mjs --port 8297 [--dir <work dir>] [--object-info <object_info.json>] [--models <models.json>]
//     [--delay <ms per render>] [--fail <n,m…: the nth prompts fail>] [--size 320x180]
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, createReadStream } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const arg = (name, d) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : d
}
const PORT = Number(arg('port', '8297'))
const DIR = resolve(arg('dir', join(tmpdir(), `mock-comfyui-${PORT}`)))
const IN = join(DIR, 'input')
const OUT = join(DIR, 'output')
const TEMP = join(DIR, 'temp')
for (const d of [IN, OUT, TEMP]) mkdirSync(d, { recursive: true })
const DELAY = Number(arg('delay', '300'))
const FAIL = new Set(String(arg('fail', '')).split(',').filter(Boolean).map(Number))
const [W, H] = String(arg('size', '320x180')).split('x').map(Number)
const FFMPEG = arg('ffmpeg', 'ffmpeg')
const objectInfo = arg('object-info') ? JSON.parse(readFileSync(arg('object-info'), 'utf8')) : {}
const MODELS = arg('models')
  ? JSON.parse(readFileSync(arg('models'), 'utf8'))
  : {
      diffusion_models: ['fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', 'fasth3_omniref_8step_pruned_int8_convrot.safetensors', 'flux-2-klein-4b.safetensors', 'qwen_image_2.1_int8_convrot.safetensors'],
      text_encoders: ['qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'qwen3vl_8b_int8_convrot.safetensors', 'qwen_3_4b.safetensors'],
      vae: ['minimax_h3_video_vae_fp16.safetensors', 'minimax_h3_audio_vae_fp32.safetensors', 'flux2-vae.safetensors', 'qwen_image_2.1_vae_bf16.safetensors'],
      loras: [],
      checkpoints: [],
      upscale_models: []
    }

const prompts = []
const history = {}
const queue = []
let running = null
let counter = 0
let promptNo = 0
const sockets = new Set()

// ─── websocket (just enough: the handshake and server → client text frames) ──
function wsSend(sock, obj) {
  const data = Buffer.from(JSON.stringify(obj))
  const head = data.length < 126 ? Buffer.from([0x81, data.length]) : data.length < 65536 ? Buffer.from([0x81, 126, data.length >> 8, data.length & 255]) : Buffer.concat([Buffer.from([0x81, 127, 0, 0, 0, 0]), Buffer.from([(data.length >>> 24) & 255, (data.length >>> 16) & 255, (data.length >>> 8) & 255, data.length & 255])])
  try {
    sock.write(Buffer.concat([head, data]))
  } catch {
    sockets.delete(sock)
  }
}
const broadcast = (obj) => sockets.forEach((s) => wsSend(s, obj))
const status = () => broadcast({ type: 'status', data: { status: { exec_info: { queue_remaining: queue.length + (running ? 1 : 0) } } } })

// ─── rendering ───────────────────────────────────────────────────────────────
const SAVES = { SaveVideo: 'video', SaveImage: 'image', PreviewImage: 'image', SaveAudio: 'audio', SaveAudioMP3: 'audio', PreviewAudio: 'audio', SaveGLB: '3d' }

function secondsOf(graph) {
  let s = 0
  for (const n of Object.values(graph)) {
    const i = n.inputs ?? {}
    if (typeof i.length === 'number') s = Math.max(s, i.length / 24)
    for (const k of ['seconds', 'duration', 'seconds_total']) if (typeof i[k] === 'number') s = Math.max(s, i[k])
  }
  return s > 0 ? s : 5
}
function textOf(graph) {
  for (const n of Object.values(graph)) for (const k of ['text', 'prompt', 'tags']) if (typeof n.inputs?.[k] === 'string' && n.inputs[k].length > 3) return n.inputs[k]
  return ''
}
/** The picture a video starts on: a LoadImage wired into an input named like a first frame (or H3's guide at frame 0). */
function firstFrameOf(graph) {
  for (const n of Object.values(graph)) {
    const guide = /AddGuide/.test(n.class_type ?? '') && Number(n.inputs?.frame_idx ?? 0) === 0
    for (const [k, v] of Object.entries(n.inputs ?? {})) {
      if (!(/first_?frame|start_image/i.test(k) || (guide && k === 'image')) || !Array.isArray(v)) continue
      let src = graph[v[0]]
      for (let i = 0; i < 6 && src && src.class_type !== 'LoadImage'; i++) {
        const link = Object.values(src.inputs ?? {}).find((x) => Array.isArray(x))
        src = link ? graph[link[0]] : undefined
      }
      if (src?.class_type === 'LoadImage') return join(IN, src.inputs.image)
    }
  }
  return undefined
}

async function make(kind, file, graph) {
  const hash = createHash('sha1').update(textOf(graph)).digest()
  const color = hash.subarray(0, 3).toString('hex')
  const freq = 220 + (hash[3] % 40) * 11
  if (kind === 'image') return run(FFMPEG, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x${color}:s=${W}x${H}`, '-frames:v', '1', file])
  if (kind === 'audio') return run(FFMPEG, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=f=${freq}:d=${secondsOf(graph)}`, file])
  if (kind === '3d') return writeFileSync(file, Buffer.from('glTF'))
  const d = Math.round(secondsOf(graph) * 1000) / 1000
  const first = firstFrameOf(graph)
  const bar = `drawbox=x='mod(t*80\\,${W})':y=${Math.round(H / 2) - 15}:w=12:h=30:color=white@0.9:t=fill`
  const args = ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x${color}:s=${W}x${H}:r=24:d=${d}`, '-f', 'lavfi', '-i', `sine=f=${freq}:d=${d}`]
  let filter = `[0:v]${bar}[v]`
  if (first && existsSync(first)) {
    args.push('-loop', '1', '-t', '1', '-i', first)
    filter = `[0:v]${bar}[base];[2:v]scale=${W}:${H},format=yuv420p[ff];[base][ff]overlay=enable='lt(t,1)'[v]`
  }
  args.push('-filter_complex', filter, '-map', '[v]', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file)
  return run(FFMPEG, args)
}

async function execute(item) {
  running = item
  const { id, graph } = item
  status()
  broadcast({ type: 'execution_start', data: { prompt_id: id } })
  const nodes = Object.keys(graph)
  for (const n of nodes.slice(0, 3)) broadcast({ type: 'executing', data: { node: n, prompt_id: id } })
  const steps = 4
  for (let i = 1; i <= steps; i++) {
    await new Promise((r) => setTimeout(r, DELAY / steps))
    if (item.interrupted) break
    broadcast({ type: 'progress', data: { value: i, max: steps, prompt_id: id, node: nodes[0] } })
  }
  if (item.interrupted) {
    history[id] = { prompt: [0, id, graph, {}, []], outputs: {}, status: { status_str: 'error', completed: false, messages: [['execution_interrupted', { prompt_id: id }]] } }
    broadcast({ type: 'execution_interrupted', data: { prompt_id: id, node_id: nodes[0] } })
  } else if (FAIL.has(item.no)) {
    history[id] = { prompt: [0, id, graph, {}, []], outputs: {}, status: { status_str: 'error', completed: false, messages: [['execution_error', { prompt_id: id, node_type: 'MockNode', exception_message: 'mock failure' }]] } }
    broadcast({ type: 'execution_error', data: { prompt_id: id, node_id: nodes[0], node_type: 'MockNode', exception_message: 'mock failure (as asked with --fail)' } })
  } else {
    const outputs = {}
    try {
      for (const [nid, n] of Object.entries(graph)) {
        const kind = SAVES[n.class_type]
        if (!kind) continue
        const temp = n.class_type.startsWith('Preview')
        const prefix = String(n.inputs.filename_prefix ?? 'mock')
        const sub = temp ? '' : dirname(prefix) === '.' ? '' : dirname(prefix)
        const ext = kind === 'video' ? '.mp4' : kind === 'image' ? '.png' : kind === 'audio' ? '.flac' : '.glb'
        const name = `${basename(prefix)}_${String(++counter).padStart(5, '0')}_${ext}`
        const dir = join(temp ? TEMP : OUT, sub)
        mkdirSync(dir, { recursive: true })
        await make(kind, join(dir, name), graph)
        const file = { filename: name, subfolder: sub.replace(/\\/g, '/'), type: temp ? 'temp' : 'output' }
        outputs[nid] = kind === 'audio' ? { audio: [file] } : kind === '3d' ? { '3d': [file] } : { images: [file], ...(kind === 'video' ? { animated: [true] } : {}) }
        broadcast({ type: 'executed', data: { node: nid, prompt_id: id, output: outputs[nid] } })
      }
      history[id] = { prompt: [0, id, graph, {}, Object.keys(outputs)], outputs, status: { status_str: 'success', completed: true, messages: [] } }
      broadcast({ type: 'execution_success', data: { prompt_id: id } })
    } catch (err) {
      history[id] = { prompt: [0, id, graph, {}, []], outputs: {}, status: { status_str: 'error', completed: false, messages: [] } }
      broadcast({ type: 'execution_error', data: { prompt_id: id, node_id: nodes[0], node_type: 'MockFfmpeg', exception_message: String(err.message ?? err).slice(0, 300) } })
    }
  }
  broadcast({ type: 'executing', data: { node: null, prompt_id: id } })
  running = null
  status()
  const next = queue.shift()
  if (next) void execute(next)
}

// ─── HTTP ────────────────────────────────────────────────────────────────────
const json = (res, body, code = 200) => {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const body = (req) =>
  new Promise((ok) => {
    const parts = []
    req.on('data', (c) => parts.push(c))
    req.on('end', () => ok(Buffer.concat(parts)))
  })

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const p = url.pathname.replace(/^\/api(?=\/)/, '')
  try {
    if (p === '/system_stats')
      return json(res, {
        system: { os: 'nt', comfyui_version: '0.41.0', python_version: 'mock', argv: ['main.py', '--port', String(PORT), '--input-directory', IN, '--output-directory', OUT, '--temp-directory', TEMP], ram_total: 64e9, ram_free: 40e9 },
        devices: [{ name: 'cuda:0 Mock GPU', type: 'cuda', index: 0, vram_total: 16 * 1024 ** 3, vram_free: 15 * 1024 ** 3, torch_vram_total: 0, torch_vram_free: 0 }]
      })
    if (p === '/queue' && req.method === 'GET') return json(res, { queue_running: running ? [[0, running.id, running.graph, {}, []]] : [], queue_pending: queue.map((q, i) => [i + 1, q.id, q.graph, {}, []]) })
    if (p === '/queue' && req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString() || '{}')
      for (const id of b.delete ?? []) {
        const i = queue.findIndex((q) => q.id === id)
        if (i >= 0) queue.splice(i, 1)
      }
      if (b.clear) queue.length = 0
      status()
      return json(res, {})
    }
    if (p === '/interrupt') {
      const b = JSON.parse((await body(req)).toString() || '{}')
      if (running && (!b.prompt_id || b.prompt_id === running.id)) running.interrupted = true
      return json(res, {})
    }
    if (p === '/free') return json(res, {})
    if (p === '/object_info') return json(res, objectInfo)
    if (p.startsWith('/object_info/')) {
      const cls = decodeURIComponent(p.slice('/object_info/'.length))
      return json(res, objectInfo[cls] ? { [cls]: objectInfo[cls] } : {})
    }
    if (p.startsWith('/models/')) return json(res, MODELS[decodeURIComponent(p.slice('/models/'.length))] ?? [])
    if (p === '/models') return json(res, Object.keys(MODELS))
    if (p === '/prompt' && req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString())
      const id = `mock-${Date.now().toString(36)}-${(++promptNo).toString(36)}`
      const item = { id, no: promptNo, graph: b.prompt, client: b.client_id }
      prompts.push({ id, no: promptNo, graph: b.prompt, at: Date.now() })
      if (running) queue.push(item)
      else void execute(item)
      status()
      return json(res, { prompt_id: id, number: promptNo, node_errors: {} })
    }
    if (p.startsWith('/history/')) {
      const id = decodeURIComponent(p.slice('/history/'.length))
      return json(res, history[id] ? { [id]: history[id] } : {})
    }
    if (p === '/history') return json(res, history)
    if (p === '/upload/image' && req.method === 'POST') {
      const raw = await body(req)
      const form = await new Request('http://mock/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: raw }).formData()
      const file = form.get('image')
      const sub = String(form.get('subfolder') ?? '')
      const dir = join(IN, sub)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, file.name), Buffer.from(await file.arrayBuffer()))
      return json(res, { name: file.name, subfolder: sub, type: 'input' })
    }
    if (p === '/view') {
      const type = url.searchParams.get('type') ?? 'output'
      const root = type === 'input' ? IN : type === 'temp' ? TEMP : OUT
      const f = join(root, url.searchParams.get('subfolder') ?? '', url.searchParams.get('filename') ?? '')
      if (!f.startsWith(root) || !existsSync(f)) return json(res, { error: 'not found' }, 404)
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': statSync(f).size })
      return void createReadStream(f).pipe(res)
    }
    if (p === '/mock/prompts') return json(res, prompts)
    return json(res, { error: `mock: no ${p}` }, 404)
  } catch (err) {
    return json(res, { error: { message: String(err.message ?? err) } }, 500)
  }
})

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key']
  if (!key) return sock.destroy()
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  sockets.add(sock)
  sock.on('close', () => sockets.delete(sock))
  sock.on('error', () => sockets.delete(sock))
  // a close frame from the client: close
  sock.on('data', (d) => {
    if ((d[0] & 0x0f) === 0x8) sock.end()
  })
  wsSend(sock, { type: 'status', data: { status: { exec_info: { queue_remaining: queue.length } }, sid: 'mock' } })
})

server.listen(PORT, '127.0.0.1', () => console.log(`mock ComfyUI on http://127.0.0.1:${PORT} · files in ${DIR}`))
