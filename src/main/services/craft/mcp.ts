// A small MCP client over stdio (JSON-RPC 2.0, one message per line) for ArtCraft's headless engines: `initialize`,
// `tools/call` with progress notifications and cancellation, and an exit callback. One process per session.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  onProgress?: (p: { progress: number; total?: number; message?: string }) => void
  timer?: NodeJS.Timeout
}

export interface McpContent {
  type: string
  text?: string
  data?: string
  mimeType?: string
}

export interface McpToolResult {
  content: McpContent[]
  isError?: boolean
}

export class McpClient {
  private proc: ChildProcessWithoutNullStreams
  private buf = ''
  private nextId = 1
  private pending = new Map<number, Pending>()
  private closed = false
  /** stderr lines, the last ones (for errors). */
  readonly log: string[] = []
  onExit?: (code: number | null) => void

  constructor(exe: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) {
    this.proc = spawn(exe, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (d: string) => this.read(d))
    this.proc.stderr.setEncoding('utf8')
    this.proc.stderr.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) if (line.trim()) this.log.push(line.slice(0, 400))
      if (this.log.length > 60) this.log.splice(0, this.log.length - 60)
    })
    this.proc.on('exit', (code) => {
      this.closed = true
      const err = new Error(`The engine stopped${code !== null ? ` (exit ${code})` : ''}${this.log.length ? `: ${this.log.slice(-3).join(' · ')}` : ''}`)
      for (const p of this.pending.values()) {
        if (p.timer) clearTimeout(p.timer)
        p.reject(err)
      }
      this.pending.clear()
      this.onExit?.(code)
    })
    this.proc.on('error', (err) => {
      this.closed = true
      for (const p of this.pending.values()) p.reject(err)
      this.pending.clear()
    })
  }

  get alive(): boolean {
    return !this.closed
  }

  private read(chunk: string): void {
    this.buf += chunk
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      let msg: { id?: number; result?: unknown; error?: { message?: string; code?: number }; method?: string; params?: Record<string, unknown> }
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.method === 'notifications/progress' && msg.params) {
        const token = msg.params.progressToken
        const p = typeof token === 'number' ? this.pending.get(token) : undefined
        p?.onProgress?.({ progress: Number(msg.params.progress ?? 0), total: typeof msg.params.total === 'number' ? msg.params.total : undefined, message: typeof msg.params.message === 'string' ? msg.params.message : undefined })
        continue
      }
      if (typeof msg.id !== 'number') continue
      const p = this.pending.get(msg.id)
      if (!p) continue
      this.pending.delete(msg.id)
      if (p.timer) clearTimeout(p.timer)
      if (msg.error) p.reject(new Error(msg.error.message ?? `MCP error ${msg.error.code ?? ''}`))
      else p.resolve(msg.result)
    }
  }

  private send(msg: Record<string, unknown>): void {
    if (this.closed) throw new Error('The engine isn’t running.')
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
  }

  request<T>(method: string, params: Record<string, unknown>, opts: { timeoutMs?: number; onProgress?: Pending['onProgress'] } = {}): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { resolve: (v) => resolve(v as T), reject, onProgress: opts.onProgress }
      if (opts.timeoutMs) p.timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} took longer than ${Math.round(opts.timeoutMs! / 1000)} s`))
      }, opts.timeoutMs)
      this.pending.set(id, p)
      try {
        // A long tool call reports progress with its own id as the token.
        this.send({ id, method, params: opts.onProgress ? { ...params, _meta: { progressToken: id } } : params })
      } catch (err) {
        this.pending.delete(id)
        if (p.timer) clearTimeout(p.timer)
        reject(err as Error)
      }
    })
  }

  /** Stop a request in progress (the engine cancels it — an export stops and deletes what it wrote). */
  cancel(id: number): void {
    try {
      this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'stopped' } })
    } catch {
      // gone already
    }
  }

  /** The id the next request gets (to cancel it later). */
  get upcomingId(): number {
    return this.nextId
  }

  async init(name: string): Promise<{ serverInfo?: { name?: string; version?: string } }> {
    const r = await this.request<{ serverInfo?: { name?: string; version?: string } }>('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } }, { timeoutMs: 30_000 })
    this.send({ method: 'notifications/initialized' })
    return r
  }

  async call(tool: string, args: Record<string, unknown>, opts: { timeoutMs?: number; onProgress?: Pending['onProgress'] } = {}): Promise<McpToolResult> {
    return this.request<McpToolResult>('tools/call', { name: tool, arguments: args }, { timeoutMs: opts.timeoutMs ?? 120_000, onProgress: opts.onProgress })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.proc.stdin.end()
    } catch {
      // closed
    }
    // It exits when its stdin closes; if it doesn't, it's ended.
    setTimeout(() => {
      if (this.proc.exitCode === null) this.proc.kill()
    }, 3000).unref()
  }
}

/** The text of a tool result, parsed as JSON when it is. */
export function resultJson<T = unknown>(r: McpToolResult): T | string | undefined {
  const t = r.content.find((c) => c.type === 'text')?.text
  if (t === undefined) return undefined
  try {
    return JSON.parse(t) as T
  } catch {
    return t
  }
}

/** A tool result's image (render_frame), as bytes. */
export function resultImage(r: McpToolResult): Buffer | undefined {
  const img = r.content.find((c) => c.type === 'image' && c.data)
  return img?.data ? Buffer.from(img.data, 'base64') : undefined
}
