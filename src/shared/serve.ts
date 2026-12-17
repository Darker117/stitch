// Stitch's models for other apps (Settings → Other apps; main `services/serve`): one OpenAI-compatible address — rabbit
// OS3's "Local model" / "Custom provider", anything that speaks OpenAI's API — in front of Stitch's text models, its
// render queue (pictures painted and edited, saved to the library like any other render), its voice and its
// speech-to-text. Off until the user turns it on; a key only when they ask for one.

export const SERVE_PORT = 47850

/** `settings.serve` (Settings → Model server). */
export interface ServeSettings {
  on?: boolean
  /** 'local' = 127.0.0.1 only (apps on this PC, rabbit's helper included); 'lan' = this PC's network address too (private / Tailscale peers). */
  host?: 'local' | 'lan'
  port?: number
  /** Calls must send one of the server's keys (`Authorization: Bearer <key>`). Off (the default) = apps on this PC (and the network, when served there) call it freely. */
  requireKey?: boolean
  /** Web pages may call it (CORS for any origin). Off = a browser page is refused, so a site can't run renders on your GPUs. */
  cors?: boolean
  /** Models the server loaded let go after this many idle minutes (0 = never; default 60). */
  unloadAfter?: number
  /** Just-in-Time model loading (default on): a call for a model that isn't loaded loads it. Off = only loaded models answer. */
  jit?: boolean
  /** Only keep the last model a call loaded (default on): loading another lets go of the one before. */
  onlyLast?: boolean
  /** Suggestions for better loading and inference that take turns on the Model server's cards and panels (default on). */
  tips?: boolean
  /** Inference presets by name (Model server → Inference → Preset). */
  presets?: Record<string, ServeInference | null>
  /** Per text model (Stitch's id `<connectorId>::<model>`): the name apps ask for it by, and defaults for calls that leave them open. */
  models?: Record<string, ServeModelSettings | null>
}

/** One text model on the server (Model server → the model → Load / Inference). */
export interface ServeModelSettings {
  /** API identifier: the name it's listed under and asked for (unset = Stitch's own id). */
  name?: string
  inference?: ServeInference
}

/** Defaults a call gets for what it doesn't set itself (LM Studio's per-model inference settings). */
export interface ServeInference {
  /** Put first when the call brings no system prompt of its own. */
  system?: string
  /** Thinking for models that can switch it (unset = the model's default). */
  thinking?: 'on' | 'off'
  temperature?: number
  /** Longest reply, in tokens. */
  maxTokens?: number
  stop?: string[]
  topK?: number
  repeatPenalty?: number
  presencePenalty?: number
  topP?: number
  minP?: number
  /** Answer with a JSON object unless the call asks for something else. */
  json?: boolean
}

/** The OpenAI-style body with a model's inference defaults in the fields the call left out. */
export function withInference(body: Record<string, unknown>, inf: ServeInference | undefined): Record<string, unknown> {
  if (!inf) return body
  const out = { ...body }
  const fill = (key: string, v: unknown): void => {
    if (v !== undefined && v !== null && out[key] === undefined) out[key] = v
  }
  fill('temperature', inf.temperature)
  if (out.max_tokens === undefined) fill('max_completion_tokens', inf.maxTokens)
  fill('top_p', inf.topP)
  fill('top_k', inf.topK)
  fill('min_p', inf.minP)
  fill('repeat_penalty', inf.repeatPenalty)
  fill('presence_penalty', inf.presencePenalty)
  if (inf.stop?.length) fill('stop', inf.stop)
  if (inf.thinking) fill('reasoning_effort', inf.thinking === 'off' ? 'none' : 'medium')
  if (inf.json) fill('response_format', { type: 'json_object' })
  const messages = Array.isArray(out.messages) ? (out.messages as { role?: string }[]) : []
  if (inf.system?.trim() && !messages.some((m) => m?.role === 'system' || m?.role === 'developer')) out.messages = [{ role: 'system', content: inf.system.trim() }, ...messages]
  return out
}

export const SERVE_UNLOAD_DEFAULT = 60

/** A key for the server: only its hash is kept; the key itself is shown once, when it's made. */
export interface ServeKey {
  id: string
  name: string
  /** The first and last characters ("sk-st…f3a9"), to tell keys apart. */
  preview: string
  createdAt: number
  lastUsedAt?: number
}

/** The endpoints the server answers, for the page and the manual. */
export const SERVE_ENDPOINTS: { method: 'GET' | 'POST'; path: string; what: string; api?: 'a1111' }[] = [
  { method: 'GET', path: '/v1/models', what: 'Every model it serves: text, pictures, edits, voice, hearing, embeddings' },
  { method: 'POST', path: '/v1', what: 'For apps that take one endpoint URL and add no path: a picture request (a prompt, pictures to change) or a chat (messages), told apart by what the body carries — answered with OpenAI’s data and Automatic1111’s images in one body' },
  { method: 'POST', path: '/v1/chat/completions', what: 'Text — any of Stitch’s text models, streamed or not, tools and pictures included' },
  { method: 'POST', path: '/v1/images/generations', what: 'Paint a picture from words' },
  { method: 'POST', path: '/v1/images/edits', what: 'Change a picture (one or several, multipart or JSON)' },
  { method: 'POST', path: '/v1/audio/speech', what: 'Read text out in Stitch’s voice (or a character’s)' },
  { method: 'POST', path: '/v1/audio/transcriptions', what: 'What a recording says' },
  { method: 'POST', path: '/v1/embeddings', what: 'Vectors from an embedding model Stitch can reach' },
  { method: 'POST', path: '/sdapi/v1/txt2img', what: 'Automatic1111’s text to image — what most Stable Diffusion apps call. Their own steps / CFG / sampler count only on a model they picked; on Stitch’s pick its own settings for it stand', api: 'a1111' },
  { method: 'POST', path: '/sdapi/v1/img2img', what: 'Automatic1111’s image to image: init_images + denoising_strength (+ mask) on a model that can start from a picture, else Stitch’s image editor', api: 'a1111' },
  { method: 'GET', path: '/sdapi/v1/sd-models', what: 'Stitch’s pick and every installed painting model, as checkpoints', api: 'a1111' },
  { method: 'POST', path: '/sdapi/v1/options', what: 'An app picking its checkpoint (sd_model_checkpoint); GET reads it back', api: 'a1111' },
  { method: 'GET', path: '/sdapi/v1/samplers', what: 'The samplers (and /schedulers) the installed models take', api: 'a1111' },
  { method: 'GET', path: '/sdapi/v1/progress', what: 'How far the render is, with its live preview; POST /sdapi/v1/interrupt stops it', api: 'a1111' }
]

/** The model names other apps can ask for (besides every text model's own id and every image recipe's id). */
export const SERVE_MODELS = {
  /** The default text model. */
  text: 'stitch',
  /** Settings → Images → Chats & agents, else the best installed model that paints from words. */
  image: 'stitch-image',
  /** The image editor (Settings → Images → Image edits). */
  edit: 'stitch-edit',
  /** Stitch's default voice. */
  voice: 'stitch-voice',
  /** Stitch's speech-to-text (Parakeet). */
  hear: 'stitch-hear'
} as const

export interface ServeCall {
  at: number
  /** A line about the server itself (started, stopped, a port in use) instead of a call. */
  event?: { level: 'debug' | 'info' | 'warn' | 'error'; text: string }
  method: string
  path: string
  /** The model asked for, and what ran it. */
  model?: string
  ran?: string
  status: number
  ms: number
  /** What the request carried (field names and sizes, never their contents) — to see what an app sends. */
  sent?: string
  error?: string
  /** User-Agent, shortened. */
  client?: string
}

/** A model the server offers, as `/v1/models` lists it. */
export interface ServeModel {
  /** Stitch's id for it (what an app asks for unless it has an API identifier). */
  id: string
  /** Its API identifier (Model server → Load model → the model's load options): what `/v1/models` lists and apps ask for. */
  alias?: string
  name: string
  type: 'text' | 'image' | 'edit' | 'voice' | 'hear' | 'embedding'
  /** What it can do: vision, thinks, references… */
  tags?: string[]
  /** It stands for whatever Stitch picks ("stitch-image" = the picture model Settings → Images chose). */
  auto?: boolean
  /** What an auto name runs now (a model's id). */
  stands?: string
  /** Where it runs: the connector (LM Studio, Ollama, llama.cpp…), the recipe's family, the voice engine. */
  runsOn?: string
  /** What it is: GGUF, LM Studio, a hosted API, a ComfyUI recipe… */
  format?: string
  /** Text models: their connector, its kind and the model's own id there (to load / eject it). */
  connectorId?: string
  connectorKind?: string
  model?: string
  contextLength?: number
  /** A GGUF's size on disk (Stitch's llama.cpp engine). */
  size?: number
  /** Pictures: the model files it loads. */
  files?: string[]
  /** Loaded in memory right now (Stitch's llama.cpp engine, LM Studio, Ollama, Strata). */
  loaded?: boolean
  /** Installed on this PC (llama.cpp, LM Studio, Ollama, Strata, a server on this PC) — else it runs in the cloud or on another computer. */
  local?: boolean
  /** The name apps ask for it by: its API identifier, else its own id when no other model has it, else Stitch's id. */
  apiId?: string
  /** Its file's details, when known: quantization, publisher, parameter count, architecture, when it was downloaded. */
  quant?: string
  publisher?: string
  params?: string
  arch?: string
  /** Trained for tool use. */
  tools?: boolean
  mtp?: boolean
  modified?: number
}

/** One request a text model is working on (a chat, a story, an app): what the Model server's cards show, as LM Studio's. */
export interface ServeActivity {
  /** Its running number. */
  n: number
  /** Stitch's id of the model. */
  model: string
  phase: 'waiting' | 'loading' | 'prompt' | 'gen'
  /** How much of the prompt it has read (0–1), when its server says. */
  progress?: number
  promptTokens?: number
  /** Pieces of the reply so far. */
  tokens: number
}

/** LM Studio's "24.05K". */
export const shortTokens = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(2)}K` : String(n))

export interface ServeStatus {
  on: boolean
  host: 'local' | 'lan'
  port: number
  requireKey: boolean
  jit: boolean
  onlyLast: boolean
  tips: boolean
  cors: boolean
  unloadAfter: number
  /** Where it answers now (empty while off or failed). */
  urls: string[]
  error?: string
  /** The last calls, newest first. */
  calls: ServeCall[]
  /** Calls being answered right now. */
  busy: number
  keys: ServeKey[]
}

/** OpenAI image sizes ("1024x1536", "auto") → width / height. */
export function parseSize(size: unknown): { width: number; height: number } | undefined {
  const m = typeof size === 'string' ? /^\s*(\d{2,5})\s*[x×*]\s*(\d{2,5})\s*$/i.exec(size) : null
  if (!m) return undefined
  const width = Number(m[1])
  const height = Number(m[2])
  return width > 0 && height > 0 ? { width, height } : undefined
}

/** The nearest of Stitch's aspect ratios to a width / height. */
export function nearestAspect(width: number, height: number, aspects: Record<string, number>): string {
  const ar = width / height
  let best = '1:1'
  let gap = Infinity
  for (const [k, v] of Object.entries(aspects)) {
    const d = Math.abs(Math.log(v / ar))
    if (d < gap) {
      gap = d
      best = k
    }
  }
  return best
}

/** A model name that means "whatever Stitch uses" (OpenAI's own names included, so an app's defaults still work). */
export function isAutoName(model: unknown, kind: 'text' | 'image' | 'edit' | 'voice' | 'hear'): boolean {
  const m = typeof model === 'string' ? model.trim().toLowerCase() : ''
  if (!m || m === 'auto' || m === 'default' || m === SERVE_MODELS[kind]) return true
  if (kind === 'image' || kind === 'edit') return /^(gpt-image|dall-e|chatgpt-image|stitch-(image|edit)$)/.test(m)
  if (kind === 'voice') return /^(tts-|gpt-4o(-mini)?-tts)/.test(m)
  if (kind === 'hear') return /^(whisper|gpt-4o(-mini)?-transcribe)/.test(m)
  return /^(gpt-|o\d|chatgpt|stitch$)/.test(m)
}
