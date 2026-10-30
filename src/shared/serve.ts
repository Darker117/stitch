// Stitch's models for other apps (Settings → Other apps; main `services/serve`): one OpenAI-compatible address — rabbit
// OS3's "Local model" / "Custom provider", anything that speaks OpenAI's API — in front of Stitch's text models, its
// render queue (pictures painted and edited, saved to the library like any other render), its voice and its
// speech-to-text. Off until the user turns it on; every call needs the key.

export const SERVE_PORT = 47850

/** `settings.serve` (Settings → Model server). */
export interface ServeSettings {
  on?: boolean
  /** 'local' = 127.0.0.1 only (apps on this PC, rabbit's helper included); 'lan' = this PC's network address too (private / Tailscale peers). */
  host?: 'local' | 'lan'
  port?: number
  /** Every call needs one of the server's keys (default on). Off = apps on this PC (and the network, when served there) call it freely. */
  requireKey?: boolean
  /** Web pages may call it (CORS for any origin). Off = a browser page is refused, so a site can't run renders on your GPUs. */
  cors?: boolean
  /** Models the server loaded let go after this many idle minutes (0 = never; default 60). */
  unloadAfter?: number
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
export const SERVE_ENDPOINTS: { method: 'GET' | 'POST'; path: string; what: string }[] = [
  { method: 'GET', path: '/v1/models', what: 'Every model it serves: text, pictures, edits, voice, hearing, embeddings' },
  { method: 'POST', path: '/v1/chat/completions', what: 'Text — any of Stitch’s text models, streamed or not, tools and pictures included' },
  { method: 'POST', path: '/v1/images/generations', what: 'Paint a picture from words' },
  { method: 'POST', path: '/v1/images/edits', what: 'Change a picture (one or several, multipart or JSON)' },
  { method: 'POST', path: '/v1/audio/speech', what: 'Read text out in Stitch’s voice (or a character’s)' },
  { method: 'POST', path: '/v1/audio/transcriptions', what: 'What a recording says' },
  { method: 'POST', path: '/v1/embeddings', what: 'Vectors from an embedding model Stitch can reach' }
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
  event?: { level: 'info' | 'warn' | 'error'; text: string }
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
  /** What an app asks for. */
  id: string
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
  /** Pictures: the model files it loads. */
  files?: string[]
  /** Known to be loaded right now (Stitch's llama.cpp engine; the page matches the rest against what holds GPU memory). */
  loaded?: boolean
}

export interface ServeStatus {
  on: boolean
  host: 'local' | 'lan'
  port: number
  requireKey: boolean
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
