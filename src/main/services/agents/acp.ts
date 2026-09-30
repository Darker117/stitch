// A minimal Agent Client Protocol (ACP v1) client over a child process's stdio: newline-delimited JSON-RPC 2.0.
// Stitch is the client; DeepSeek Harness (`dsh --profile acp`) and Hermes Agent (`hermes acp`) are agents. Only what
// Stitch uses is typed here (https://agentclientprotocol.com).
import type { ChildProcess } from 'node:child_process'

// ─── wire types (the parts Stitch reads) ─────────────────────────────────────

export type AcpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string } | { type: 'resource_link'; uri: string; name: string } | { type: string; [k: string]: unknown }

export interface AcpToolCallContent {
  type: 'content' | 'diff' | 'terminal'
  content?: AcpContent
  path?: string
  oldText?: string | null
  newText?: string
  terminalId?: string
}

export interface AcpToolCall {
  toolCallId: string
  title?: string
  kind?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'failed'
  content?: AcpToolCallContent[] | null
  locations?: { path: string; line?: number | null }[] | null
  rawInput?: unknown
  rawOutput?: unknown
}

export type AcpUpdate =
  | { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk' | 'user_message_chunk'; content: AcpContent }
  | ({ sessionUpdate: 'tool_call' } & AcpToolCall)
  | ({ sessionUpdate: 'tool_call_update' } & AcpToolCall)
  | { sessionUpdate: 'plan'; entries: { content: string; status: 'pending' | 'in_progress' | 'completed'; priority?: 'high' | 'medium' | 'low' }[] }
  | { sessionUpdate: 'usage_update'; used?: number; size?: number; [k: string]: unknown }
  | { sessionUpdate: 'config_option_update'; configOptions?: AcpConfigOption[] }
  | { sessionUpdate: string; [k: string]: unknown }

export interface AcpConfigOption {
  id: string
  name?: string
  description?: string
  category?: string
  type?: string
  currentValue?: string
  options?: ({ value: string; name?: string; description?: string } | { group: string; name?: string; options: { value: string; name?: string; description?: string }[] })[]
}

export interface AcpPermissionRequest {
  sessionId: string
  toolCall: AcpToolCall
  options: { optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }[]
}

export type AcpPermissionOutcome = { outcome: { outcome: 'selected'; optionId: string } } | { outcome: { outcome: 'cancelled' } }

export interface AcpInitializeResult {
  protocolVersion: number
  agentCapabilities?: {
    loadSession?: boolean
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean }
    mcpCapabilities?: { http?: boolean; sse?: boolean }
    sessionCapabilities?: Record<string, unknown>
  }
  agentInfo?: { name?: string; version?: string; title?: string }
  authMethods?: unknown[]
}

export interface AcpNewSessionResult {
  sessionId: string
  configOptions?: AcpConfigOption[]
  models?: { currentModelId?: string; availableModels?: { modelId: string; name?: string; description?: string }[] }
  modes?: unknown
}

export type AcpMcpServer =
  | { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] }
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }

// ─── connection ──────────────────────────────────────────────────────────────

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }

export class AcpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown
  ) {
    super(message)
  }
}

export class AcpConnection {
  private next = 1
  private pending = new Map<number, Pending>()
  private buf = ''
  private closed = false
  onNotification: (method: string, params: Record<string, unknown>) => void = () => {}
  /** Requests from the agent (permission prompts). Resolve with the result; throw to answer with an error. */
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown> = async (m) => {
    throw new AcpError(`Method not found: ${m}`, -32601)
  }
  onClose: (reason: string) => void = () => {}

  constructor(private proc: ChildProcess) {
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => this.feed(chunk))
    proc.on('exit', (code, signal) => this.close(`exited (${signal ?? code})`))
    proc.on('error', (err) => this.close(err.message))
  }

  get alive(): boolean {
    return !this.closed
  }

  request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.closed) return Promise.reject(new AcpError('The agent isn’t running'))
    const id = this.next++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params })
  }

  private write(msg: unknown): void {
    this.proc.stdin?.write(`${JSON.stringify(msg)}\n`)
  }

  private feed(chunk: string): void {
    this.buf += chunk
    for (let nl = this.buf.indexOf('\n'); nl >= 0; nl = this.buf.indexOf('\n')) {
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      if (!line) continue
      let msg: { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string; data?: unknown } }
      try {
        msg = JSON.parse(line)
      } catch {
        continue // not protocol output
      }
      if (msg.method !== undefined && msg.id !== undefined) void this.answer(msg.id, msg.method, msg.params ?? {})
      else if (msg.method !== undefined) this.onNotification(msg.method, msg.params ?? {})
      else if (msg.id !== undefined) {
        const p = this.pending.get(Number(msg.id))
        if (!p) continue
        this.pending.delete(Number(msg.id))
        if (msg.error) p.reject(new AcpError(msg.error.message || `${p.method} failed`, msg.error.code, msg.error.data))
        else p.resolve(msg.result)
      }
    }
  }

  private async answer(id: number | string, method: string, params: Record<string, unknown>): Promise<void> {
    try {
      const result = await this.onRequest(method, params)
      this.write({ jsonrpc: '2.0', id, result: result ?? null })
    } catch (err) {
      const e = err instanceof AcpError ? err : new AcpError(err instanceof Error ? err.message : String(err), -32603)
      this.write({ jsonrpc: '2.0', id, error: { code: e.code ?? -32603, message: e.message } })
    }
  }

  close(reason: string): void {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) p.reject(new AcpError(`The agent stopped: ${reason}`))
    this.pending.clear()
    this.onClose(reason)
  }
}
