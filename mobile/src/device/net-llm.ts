// Models on your network: an OpenAI-compatible server the phone reaches itself — a Raspberry Pi running llama.cpp
// (llama-server's router: every GGUF in its folder by name), another PC, anything on the same Wi-Fi or Tailscale. The
// phone talks to it directly, so it works with no Stitch PC at all (standalone) and while the PC is away:
//   - servers added on the phone (This phone → Your network) are connectors `net-<id>` in every model picker;
//   - a PC connector to such a server (openai-compatible / llama.cpp server, not on the PC's own loopback) keeps working
//     on the phone while the PC is out of reach — its requests go straight to the server instead of to the phone model.
// Requests stream over Server-Sent Events; models come from GET /models. Keys stay on the phone (Preferences).
import { Preferences } from '@capacitor/preferences'
import type { LlmEvent, LlmMessage, LlmRequest, LlmResult } from '@shared/ipc'
import type { Connector, LlmConnector, LlmModelInfo } from '@shared/types'
import { isOffline } from '@/lib/offline'
import { create } from 'zustand'
import { emitLocal, merge, override, PASS } from '@mobile/bridge/router'
import { phoneMediaFile } from './media-files'

export interface NetServer {
  id: string
  name: string
  /** Base URL of its OpenAI API, e.g. http://100.107.110.78:8080/v1 */
  url: string
  key?: string
  models?: LlmModelInfo[]
  checkedAt?: number
  error?: string
}

const KEY = 'stitch.net.servers'
export const NET_PREFIX = 'net-'

export const useNetServers = create<{ servers: NetServer[] }>(() => ({ servers: [] }))

async function load(): Promise<void> {
  try {
    const v = (await Preferences.get({ key: KEY })).value
    useNetServers.setState({ servers: v ? (JSON.parse(v) as NetServer[]) : [] })
  } catch {
    /* none */
  }
}

async function save(servers: NetServer[]): Promise<void> {
  useNetServers.setState({ servers })
  await Preferences.set({ key: KEY, value: JSON.stringify(servers) }).catch(() => {})
  emitLocal('db:changed', { collection: 'connectors', id: 'net', op: 'put' } as never)
  emitLocal('models:changed', null)
}

/** "nox.local:8080", "http://100.1.2.3:8080", "…/v1" → the server's API base. */
export function apiBase(input: string): string {
  let u = input.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`
  if (!/\/v1$/.test(u)) u = `${u}/v1`
  return u
}

const headers = (key?: string): Record<string, string> => ({ 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) })

/** Reads its models (and whether it answers at all). */
export async function checkServer(url: string, key?: string): Promise<LlmModelInfo[]> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 6000)
  try {
    const res = await fetch(`${url}/models`, { headers: headers(key), signal: ctrl.signal })
    if (res.status === 401 || res.status === 403) throw new Error('It wants a key (or refused the one given).')
    if (!res.ok) throw new Error(`It answered ${res.status}.`)
    const body = (await res.json()) as { data?: { id: string; meta?: { n_ctx_train?: number }; architecture?: { input_modalities?: string[] } }[] }
    return (body.data ?? []).map((m) => ({
      id: m.id,
      name: m.id,
      ...(m.meta?.n_ctx_train ? { contextLength: m.meta.n_ctx_train } : {}),
      ...(m.architecture?.input_modalities?.includes('image') ? { vision: true } : {})
    }))
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw new Error('No answer — is it on, and is this phone on the same Wi-Fi or Tailscale?')
    throw err
  } finally {
    clearTimeout(t)
  }
}

export async function addServer(name: string, address: string, key?: string): Promise<NetServer> {
  const url = apiBase(address)
  const models = await checkServer(url, key)
  const s: NetServer = { id: Math.random().toString(36).slice(2, 10), name: name.trim() || new URL(url).hostname, url, ...(key ? { key } : {}), models, checkedAt: Date.now() }
  await save([...useNetServers.getState().servers, s])
  return s
}

export async function removeServer(id: string): Promise<void> {
  await save(useNetServers.getState().servers.filter((s) => s.id !== id))
}

export async function refreshServer(id: string): Promise<void> {
  const list = useNetServers.getState().servers
  const s = list.find((x) => x.id === id)
  if (!s) return
  let next: NetServer
  try {
    next = { ...s, models: await checkServer(s.url, s.key), checkedAt: Date.now(), error: undefined }
  } catch (err) {
    next = { ...s, error: err instanceof Error ? err.message : String(err), checkedAt: Date.now() }
  }
  await save(list.map((x) => (x.id === id ? next : x)))
}

function connectorOf(s: NetServer): LlmConnector {
  return { id: NET_PREFIX + s.id, name: s.name, category: 'llm', kind: 'openai-compatible', baseUrl: s.url, hasKey: !!s.key, enabled: true, createdAt: 0, models: s.models ?? [] }
}

export const netConnectors = (): LlmConnector[] => useNetServers.getState().servers.map(connectorOf)

// ─── Requests ────────────────────────────────────────────────────────────────

/** Where a request goes when the phone answers it itself: one of its servers, or a PC connector it can reach. */
const pcConnectors = new Map<string, LlmConnector>()

function targetOf(req: LlmRequest): { url: string; key?: string } | null {
  if (req.connectorId?.startsWith(NET_PREFIX)) {
    const s = useNetServers.getState().servers.find((x) => NET_PREFIX + x.id === req.connectorId)
    return s ? { url: s.url, key: s.key } : null
  }
  // A PC connector to a server on the network (never the PC's own loopback), while the PC is away and it has no key
  // (keys stay on the PC).
  if (!isOffline() || !req.connectorId) return null
  const c = pcConnectors.get(req.connectorId)
  if (!c || c.hasKey || c.kind !== 'openai-compatible' || !c.baseUrl) return null
  if (/\/\/(127\.|localhost|\[::1\])/i.test(c.baseUrl)) return null
  return { url: c.baseUrl.replace(/\/+$/, '') }
}

async function body(req: LlmRequest, stream: boolean): Promise<Record<string, unknown>> {
  const messages: Record<string, unknown>[] = []
  if (req.system) messages.push({ role: 'system', content: req.system })
  for (const m of req.messages as LlmMessage[]) {
    if (m.role === 'tool') {
      messages.push({ role: 'user', content: `(tool result) ${m.content}` })
      continue
    }
    if (m.images?.length && m.role === 'user') {
      // Pictures as data URLs (the server can't read the phone's files).
      const parts: Record<string, unknown>[] = [{ type: 'text', text: m.content }]
      for (const src of m.images.slice(-3)) {
        const url = src.startsWith('data:') ? src : await toDataUrl(await phoneMediaFile(src))
        if (url) parts.push({ type: 'image_url', image_url: { url } })
      }
      messages.push({ role: 'user', content: parts })
    } else messages.push({ role: m.role, content: m.content })
  }
  return {
    model: req.model,
    messages,
    stream,
    ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.topP !== undefined ? { top_p: req.topP } : {}),
    ...(req.topK !== undefined ? { top_k: req.topK } : {}),
    ...(req.stop?.length ? { stop: req.stop } : {}),
    ...(req.json ? { response_format: { type: 'json_object' } } : {})
  }
}

async function toDataUrl(path: string): Promise<string> {
  try {
    const { readBytes } = await import('@mobile/offline/fsio')
    const bytes = await readBytes(path)
    let s = ''
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    const ext = path.split('.').pop()?.toLowerCase()
    return `data:image/${ext === 'jpg' ? 'jpeg' : (ext ?? 'png')};base64,${btoa(s)}`
  } catch {
    return ''
  }
}

const running = new Map<string, AbortController>()

async function generate(req: LlmRequest, t: { url: string; key?: string }, requestId: string, onDelta: (s: string) => void, onReasoning: (s: string) => void): Promise<LlmResult> {
  const ctrl = new AbortController()
  running.set(requestId, ctrl)
  try {
    const res = await fetch(`${t.url}/chat/completions`, { method: 'POST', headers: headers(t.key), body: JSON.stringify(await body(req, true)), signal: ctrl.signal })
    if (!res.ok || !res.body) throw new Error(`The server answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let text = ''
    let reasoning = ''
    let stop = 'stop'
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') continue
        try {
          const j = JSON.parse(data) as { choices?: { delta?: { content?: string; reasoning_content?: string }; finish_reason?: string }[] }
          const ch = j.choices?.[0]
          if (ch?.delta?.content) {
            text += ch.delta.content
            onDelta(ch.delta.content)
          }
          if (ch?.delta?.reasoning_content) {
            reasoning += ch.delta.reasoning_content
            onReasoning(ch.delta.reasoning_content)
          }
          if (ch?.finish_reason) stop = ch.finish_reason === 'length' ? 'length' : 'stop'
        } catch {
          /* a keep-alive or a partial line */
        }
      }
    }
    return { text, reasoning: reasoning || undefined, stopReason: stop }
  } catch (err) {
    if (ctrl.signal.aborted) return { text: '', stopReason: 'aborted' }
    throw err
  } finally {
    running.delete(requestId)
  }
}

/** Registered before the phone model's own overrides (they'd answer these requests otherwise). */
export function installNetLlm(): void {
  void load()
  // Remember the PC's connectors as they come (the phone may need one while the PC is away).
  merge('db:list', (list, [col]) => {
    if (col !== 'connectors') return list
    const all = list as Connector[]
    for (const c of all) if (c.category === 'llm' && !c.id.startsWith(NET_PREFIX)) pcConnectors.set(c.id, c as LlmConnector)
    return [...all.filter((c) => !c.id.startsWith(NET_PREFIX)), ...netConnectors()]
  })
  override('db:get', ([col, id]) => (col === 'connectors' && String(id).startsWith(NET_PREFIX) ? (netConnectors().find((c) => c.id === id) ?? null) : PASS))
  override('llm:models', ([id]) => (String(id).startsWith(NET_PREFIX) ? (netConnectors().find((c) => c.id === id)?.models ?? []) : PASS))
  override('connectors:test', ([id]) => {
    if (!String(id).startsWith(NET_PREFIX)) return PASS
    const s = useNetServers.getState().servers.find((x) => NET_PREFIX + x.id === id)
    if (!s) return { ok: false, message: 'Not found' }
    return checkServer(s.url, s.key).then(
      (m) => ({ ok: true, message: `${m.length} model${m.length === 1 ? '' : 's'} on ${s.name}` }),
      (err: Error) => ({ ok: false, message: err.message })
    )
  })
  override('llm:stream', ([r, rid]) => {
    const req = r as LlmRequest
    const t = targetOf(req)
    if (!t) return PASS
    const requestId = String(rid)
    const send = (ev: LlmEvent): void => emitLocal('llm:event', ev)
    void generate(req, t, requestId, (text) => send({ requestId, type: 'delta', text }), (text) => send({ requestId, type: 'reasoning', text }))
      .then((res) => send({ requestId, type: 'done', text: res.text, reasoning: res.reasoning, stopReason: res.stopReason }))
      .catch((err) => send({ requestId, type: 'error', message: err instanceof Error ? err.message : String(err) }))
    return undefined
  })
  override('llm:complete', ([r]) => {
    const req = r as LlmRequest
    const t = targetOf(req)
    return t ? generate(req, t, `c-${Math.random().toString(36).slice(2)}`, () => {}, () => {}) : PASS
  })
  override('llm:abort', ([rid]) => {
    const c = running.get(String(rid))
    if (!c) return PASS
    c.abort()
    return undefined
  })
}
