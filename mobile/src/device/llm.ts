// "This phone" as a text connector: shows up in every model picker (chat, stories, cards) and answers
// llm:* calls with the on-device model instead of the PC.
import type { LlmEvent, LlmMessage, LlmRequest, LlmResult, LlmTool } from '@shared/ipc'
import type { LlmConnector } from '@shared/types'
import { isOffline } from '@/lib/offline'
import { emitLocal, override, PASS } from '@mobile/bridge/router'
import type { PluginListenerHandle } from '@capacitor/core'
import type { CatalogModel } from './catalog'
import { StitchDevice, type ChatTurn } from './plugin'
import { inUse } from './idle-unload'
import { deviceOnly, modelById, readyModels, resolveBackend, useDevice, BACKEND_LABEL } from './store'
import { thinkSplitter } from './think'
import { phoneMediaFile } from './media-files'

export const PHONE_LLM_ID = 'phone-llm'

/** Stories budget at most this much context on the phone (prompt processing is the slow part on-device). */
export const PHONE_STORY_CONTEXT = 4096

/**
 * The on-device model that answers requests meant for PC models (while the PC is away, or with "Only this
 * phone"): the one picked in Settings → Phone, else the all-in-one (LFM3-Omni: sees, hears, speaks) when it's
 * downloaded, else a recommended one, else the first downloaded.
 */
export function phoneTextModel(): CatalogModel | undefined {
  const ready = readyModels('text')
  const want = useDevice.getState().prefs.textModel
  return ready.find((m) => m.id === want) ?? ready.find((m) => m.recommended && m.config?.speaks === true) ?? ready.find((m) => m.recommended) ?? ready[0]
}

/** Does this request run on the phone (its own connector, "Only this phone", or the PC is away)? */
function onPhone(req: LlmRequest): boolean {
  return req.connectorId === PHONE_LLM_ID || deviceOnly() || isOffline()
}

export function phoneLlmConnector(): LlmConnector {
  const { prefs } = useDevice.getState()
  return {
    id: PHONE_LLM_ID,
    name: 'This phone',
    category: 'llm',
    kind: 'device',
    baseUrl: '',
    hasKey: false,
    enabled: prefs.enabled.text,
    createdAt: 0,
    models: readyModels('text').map((m) => ({
      id: m.id,
      name: m.name,
      contextLength: m.contextLength,
      description: `${m.family} · ${BACKEND_LABEL[resolveBackend('text', m)]}`,
      ...(sees(m) ? { vision: true } : {})
    }))
  }
}

/** A GGUF with a projector (`config.projector`) takes pictures (and, with `config.hears`, sound). */
export const sees = (m: CatalogModel): boolean => m.format === 'gguf' && typeof m.config?.projector === 'string'

type Schema = { properties?: Record<string, { type?: string; enum?: string[] }>; required?: string[] }

/**
 * The on-device runtime has no tool channel, so tools are described in the prompt and the model
 * answers with a `<tool_call>` line — the chat agent picks those up (`extractTextToolCalls`).
 */
function toolGuide(tools: LlmTool[]): string {
  const lines = tools.map((t) => {
    const s = t.parameters as Schema
    const req = new Set(s.required ?? [])
    const args = Object.entries(s.properties ?? {})
      .map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${v.enum ? v.enum.map((e) => JSON.stringify(e)).join(' | ') : (v.type ?? 'any')}`)
      .join(', ')
    return `- ${t.name}(${args}): ${t.description}`
  })
  return `You can use tools. To use one, reply with nothing but a single line like:
<tool_call>{"name": "web_search", "arguments": {"query": "..."}}</tool_call>
Then stop — the result arrives in the next message. One tool call per reply. When you have what you need, answer normally.

Tools:
${lines.join('\n')}`
}

/** Flatten the app's messages into plain chat turns the on-device runtime understands (pictures stay as sources). */
function turns(req: LlmRequest): { system?: string; messages: (ChatTurn & { images?: string[] })[] } {
  let system = req.system ?? ''
  if (req.json) system += `${system ? '\n\n' : ''}Reply with a single JSON object only — no prose, no code fences.`
  if (req.tools?.length) system += `${system ? '\n\n' : ''}${toolGuide(req.tools)}`
  const messages: (ChatTurn & { images?: string[] })[] = []
  for (const m of req.messages as LlmMessage[]) {
    if (m.role === 'system') {
      system += `${system ? '\n\n' : ''}${m.content}`
      continue
    }
    const role = m.role === 'assistant' ? 'assistant' : 'user'
    const content = m.role === 'tool' ? `(tool result) ${m.content}` : m.content
    const images = role === 'user' ? (m.images ?? []) : []
    if (!content.trim() && !images.length) continue
    // Merge consecutive same-role turns (templates expect alternation).
    const last = messages[messages.length - 1]
    if (last && last.role === role) {
      last.content += `\n\n${content}`
      if (images.length) last.images = [...(last.images ?? []), ...images]
    } else messages.push({ role, content, ...(images.length ? { images } : {}) })
  }
  if (!messages.length || messages[0].role !== 'user') messages.unshift({ role: 'user', content: 'Begin.' })
  return { system: system || undefined, messages }
}

const running = new Map<string, { off: Promise<PluginListenerHandle> }>()

/** Pictures a phone model reads at most per request (the newest). */
const MAX_PICTURES = 3

async function generate(req: LlmRequest, requestId: string, onDelta: (t: string) => void, onReasoning: (t: string) => void): Promise<LlmResult> {
  const own = req.connectorId === PHONE_LLM_ID
  const m = (own ? modelById(req.model) : undefined) ?? phoneTextModel()
  if (!m) throw new Error(isOffline() ? 'Your PC is away and this phone has no text model yet — get one in More → This phone (Qwen3 0.6B is a small start).' : 'No on-device text model yet — download one in More → This phone.')
  const st = useDevice.getState().status[m.id]
  if (!st?.ready) throw new Error(`${m.name} isn't downloaded yet — get it in More → This phone.`)
  const backend = resolveBackend('text', m)
  const split = thinkSplitter(onDelta, onReasoning)
  const off = StitchDevice.addListener('text', (e) => {
    if (e.requestId === requestId) split.push(e.delta)
  })
  running.set(requestId, { off })
  try {
    const { system, messages: shaped } = turns(req)
    // Pictures go to models that see — the newest few (each costs hundreds of tokens on the phone); others get the words.
    let budget = sees(m) ? MAX_PICTURES : 0
    const messages: ChatTurn[] = []
    for (let i = shaped.length - 1; i >= 0; i--) {
      const { images, ...turn } = shaped[i]
      const take = budget > 0 && images?.length ? images.slice(-budget) : []
      budget -= take.length
      const media = take.length ? await Promise.all(take.map((src) => phoneMediaFile(src))) : []
      messages.unshift(media.length ? { ...turn, media } : turn)
    }
    const res = await inUse('text', () => StitchDevice.textGenerate({
      requestId,
      modelId: m.id,
      backend,
      dir: st.dir,
      file: m.entry ?? m.files[0]?.path ?? '',
      format: m.format,
      system,
      messages,
      maxTokens: req.maxTokens,
      temperature: req.temperature,
      topP: req.topP,
      topK: req.topK,
      stop: req.stop,
      // A PC model's context doesn't fit a phone model: never ask for more than the phone's own.
      contextLength: own ? (req.contextLength ?? m.contextLength) : Math.min(req.contextLength ?? m.contextLength ?? PHONE_STORY_CONTEXT, m.contextLength ?? PHONE_STORY_CONTEXT),
      config: m.config
    }))
    split.end()
    // Events may lag the final result; trust the full text if deltas were missed.
    if (!split.text && !split.reasoning && res.text) {
      const again = thinkSplitter(onDelta, onReasoning)
      again.push(res.text)
      again.end()
      return { text: again.text, reasoning: again.reasoning || undefined, stopReason: res.stopReason }
    }
    return { text: split.text, reasoning: split.reasoning || undefined, stopReason: res.stopReason }
  } finally {
    running.delete(requestId)
    void off.then((h) => h.remove())
  }
}

export function installLlm(): void {
  override('llm:models', ([id]) => (id === PHONE_LLM_ID ? phoneLlmConnector().models : PASS))

  override('llm:stream', ([r, rid]) => {
    const req = r as LlmRequest
    // "This phone only" or the PC away: PC models are answered here too, with the phone's model.
    if (!onPhone(req)) return PASS
    const requestId = String(rid)
    const send = (ev: LlmEvent): void => emitLocal('llm:event', ev)
    // Resolve the invoke right away; the reply streams as llm:event, like the PC does.
    void generate(
      req,
      requestId,
      (text) => send({ requestId, type: 'delta', text }),
      (text) => send({ requestId, type: 'reasoning', text })
    )
      .then((res) => send({ requestId, type: 'done', text: res.text, reasoning: res.reasoning, stopReason: res.stopReason }))
      .catch((err) => send({ requestId, type: 'error', message: err instanceof Error ? err.message : String(err) }))
    return undefined
  })

  override('llm:complete', async ([r]) => {
    const req = r as LlmRequest
    if (!onPhone(req)) return PASS
    return generate(req, `c-${Math.random().toString(36).slice(2)}`, () => {}, () => {})
  })

  override('llm:abort', async ([rid]) => {
    const requestId = String(rid)
    if (!running.has(requestId)) return PASS
    await StitchDevice.textAbort({ requestId }).catch(() => {})
    return undefined
  })
}
