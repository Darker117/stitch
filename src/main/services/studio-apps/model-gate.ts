// What every studio app reaches ComfyUI through (their servers, comfy-api-proxy, the pages ComfyUI itself serves):
// ComfyUI as it is, except that a model an app asks for and this PC has in another precision (`@shared/model-variants`:
// Freefield's H3 apps name `…video_vae_int8_convrot`, the PC has `…video_vae_fp16`) counts as there. It's listed where
// apps look — /object_info's file lists, /models/<folder>, /api/experiment/models/<folder> — and swapped for the file
// this PC has in every prompt they queue (/prompt), so their own model checks pass and their renders run on the user's
// models. Only names some studio app's own code asks for are listed this way (nothing phantom in other pickers).
// Everything else — WebSockets included — goes through untouched, with Host / Origin / Sec-Fetch-Site set as
// ComfyUI's same-origin checks want.
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import { variantFor } from '@shared/model-variants'

interface Gate {
  server: Server
  url: string
  target: URL
  /** /object_info, read for the prompts' file lists (kept 2 minutes). */
  info?: { at: number; data: Record<string, NodeInfo> }
}
type NodeInfo = { input?: { required?: Record<string, unknown[]>; optional?: Record<string, unknown[]> } }

const gates = new Map<string, Promise<Gate>>()
let wantedNames: () => string[] = () => []
/** The model file names studio apps ask for (their model lists): the only ones the gate lists as stand-ins. */
export function setWantedModels(fn: () => string[]): void {
  wantedNames = fn
}

const MODEL = /\.(safetensors|sft|gguf|ckpt|pt|pth|bin)$/i
const isModelList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') && v.some((x) => MODEL.test(x))

/** A combo's option list in either of ComfyUI's shapes: ["a", "b"] or "COMBO" + { options: [...] }. */
function optionsOf(spec: unknown[] | undefined): string[] | undefined {
  if (!spec) return undefined
  if (isModelList(spec[0])) return spec[0]
  const o = spec[1] as { options?: unknown } | undefined
  return spec[0] === 'COMBO' && isModelList(o?.options) ? o!.options : undefined
}

/** The names an app asks for that `list` has only in another precision, added to it (the list changed in place). */
function withStandIns(list: string[]): void {
  const have = new Set(list.map((f) => (f.split(/[\\/]/).pop() ?? f).toLowerCase()))
  for (const want of wantedNames()) {
    const base = (want.split(/[\\/]/).pop() ?? want).toLowerCase()
    if (have.has(base)) continue
    if (variantFor(want, list)) {
      list.push(want.split(/[\\/]/).pop() ?? want)
      have.add(base)
    }
  }
}

function listsWithStandIns(path: string, body: string): string | undefined {
  try {
    const data = JSON.parse(body) as unknown
    if (/^\/(api\/)?object_info/.test(path)) {
      for (const node of Object.values(data as Record<string, NodeInfo>)) {
        for (const group of [node?.input?.required, node?.input?.optional]) for (const spec of Object.values(group ?? {})) {
          const opts = optionsOf(spec as unknown[])
          if (opts) withStandIns(opts)
        }
      }
      return JSON.stringify(data)
    }
    if (/^\/(api\/)?models\/[^/?]+/.test(path) && isModelList(data)) {
      withStandIns(data)
      return JSON.stringify(data)
    }
    if (/^\/api\/experiment\/models\/[^/?]+/.test(path) && Array.isArray(data)) {
      const names = (data as { name?: string; pathIndex?: number }[]).map((d) => d.name ?? '')
      const before = names.length
      withStandIns(names)
      for (const n of names.slice(before)) data.push({ name: n, pathIndex: (data as { pathIndex?: number }[])[0]?.pathIndex ?? 0 })
      return JSON.stringify(data)
    }
  } catch {
    /* not JSON: as it came */
  }
  return undefined
}

async function nodeInfo(g: Gate): Promise<Record<string, NodeInfo>> {
  if (g.info && Date.now() - g.info.at < 120_000) return g.info.data
  const data = (await fetch(`${g.target.origin}/object_info`, { signal: AbortSignal.timeout(60_000) }).then((r) => r.json())) as Record<string, NodeInfo>
  g.info = { at: Date.now(), data }
  return data
}

/** A queued prompt with each model file it names as this ComfyUI has it (the same model's other build when it's that). */
async function promptHere(g: Gate, body: string): Promise<string> {
  let req: { prompt?: Record<string, { class_type?: string; inputs?: Record<string, unknown> }> }
  try {
    req = JSON.parse(body)
  } catch {
    return body
  }
  if (!req?.prompt || typeof req.prompt !== 'object') return body
  let info: Record<string, NodeInfo> = {}
  try {
    info = await nodeInfo(g)
  } catch {
    return body
  }
  let changed = false
  for (const node of Object.values(req.prompt)) {
    const spec = info[node?.class_type ?? '']
    for (const [k, v] of Object.entries(node?.inputs ?? {})) {
      if (typeof v !== 'string' || !MODEL.test(v)) continue
      const opts = optionsOf(spec?.input?.required?.[k] as unknown[]) ?? optionsOf(spec?.input?.optional?.[k] as unknown[])
      if (!opts || opts.includes(v)) continue
      const got = variantFor(v, opts)
      if (got && got !== v) {
        node.inputs![k] = got
        changed = true
      }
    }
  }
  return changed ? JSON.stringify(req) : body
}

function forward(g: Gate, req: IncomingMessage, res: ServerResponse): void {
  const path = req.url ?? '/'
  const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: g.target.host, 'accept-encoding': 'identity' }
  if (headers.origin) headers.origin = g.target.origin
  if (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'none') headers['sec-fetch-site'] = 'same-origin'
  const lists = req.method === 'GET' && /^\/(api\/)?(object_info|models\/|experiment\/models\/)/.test(path)
  const queues = req.method === 'POST' && /^\/(api\/)?prompt\/?(\?|$)/.test(path)
  const send = (body?: Buffer): void => {
    if (body) {
      headers['content-length'] = String(body.length)
      delete headers['transfer-encoding']
    }
    const up = httpRequest({ host: g.target.hostname, port: g.target.port, method: req.method, path, headers }, (r) => {
      if (!lists || (r.statusCode ?? 0) >= 300) {
        res.writeHead(r.statusCode ?? 502, r.headers)
        return void r.pipe(res)
      }
      const chunks: Buffer[] = []
      r.on('data', (c: Buffer) => chunks.push(c))
      r.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        const out = Buffer.from(listsWithStandIns(path.split('?')[0], text) ?? text, 'utf8')
        const h = { ...r.headers, 'content-length': String(out.length) }
        delete h['transfer-encoding']
        delete h['content-encoding']
        res.writeHead(r.statusCode ?? 200, h)
        res.end(out)
      })
      r.on('error', () => res.destroy())
    })
    up.on('error', (err) => {
      if (res.headersSent) return void res.destroy()
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`ComfyUI isn’t answering (${err.message}).`)
    })
    if (body) up.end(body)
    else req.pipe(up)
  }
  if (!queues) return send()
  const chunks: Buffer[] = []
  req.on('data', (c: Buffer) => chunks.push(c))
  req.on('end', () => {
    void promptHere(g, Buffer.concat(chunks).toString('utf8'))
      .catch(() => Buffer.concat(chunks).toString('utf8'))
      .then((b) => send(Buffer.from(b, 'utf8')))
  })
}

function upgrade(g: Gate, req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
  const up = connect(Number(g.target.port || 80), g.target.hostname, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]
      let val = req.rawHeaders[i + 1]
      if (/^host$/i.test(k)) val = g.target.host
      else if (/^origin$/i.test(k)) val = g.target.origin
      else if (/^sec-fetch-site$/i.test(k) && val !== 'none') val = 'same-origin'
      lines.push(`${k}: ${val}`)
    }
    up.write(lines.join('\r\n') + '\r\n\r\n')
    if (head.length) up.write(head)
    up.pipe(socket)
    socket.pipe(up)
  })
  const close = (): void => {
    up.destroy()
    socket.destroy()
  }
  up.on('error', close)
  socket.on('error', close)
}

/** The gate in front of a ComfyUI (one per ComfyUI, shared by every app; kept while Stitch runs): its address. */
export async function gateFor(comfy: string): Promise<string> {
  const key = comfy.replace(/\/+$/, '')
  let g = gates.get(key)
  if (!g) {
    g = new Promise<Gate>((resolve, reject) => {
      const gate = { target: new URL(key) } as Gate
      const server = createServer((req, res) => forward(gate, req, res))
      server.on('upgrade', (req, socket, head) => upgrade(gate, req, socket, head))
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const a = server.address()
        gate.server = server
        gate.url = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`
        resolve(gate)
      })
    })
    gates.set(key, g)
    g.catch(() => gates.delete(key))
  }
  return (await g).url
}

export function stopGates(): void {
  for (const g of gates.values()) void g.then((x) => x.server.close()).catch(() => undefined)
  gates.clear()
}
