// Stitch's model server (Settings → Model server, `@shared/serve`): an OpenAI-compatible address other apps use like
// LM Studio's — rabbit OS3's "Local model" (its helper on this PC calls it) or "Custom provider", any app that speaks
// OpenAI's API. Text goes through the agents' model bridge (every Stitch text model, loaded the way Stitch loads it),
// pictures through the render queue (painted or edited on Stitch's ComfyUI, saved to the library like any render,
// origin `apps`), speech through Stitch's voice (or a character's), hearing through Parakeet, embeddings through any
// embedding model Stitch reaches. Off until the user turns it on; 127.0.0.1 unless served on the network (private /
// Tailscale peers only); calls need one of its keys only when the user asks for that (only their hashes are kept); a
// web page is refused unless CORS is on, so a site can't start renders on the GPUs. Models it loaded let go after
// `unloadAfter` idle minutes (ComfyUI's cache, Stitch's llama.cpp engine — LM Studio and Ollama keep their own TTLs).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { nanoid } from 'nanoid'
import type { Asset, CharacterVoice, GenJob, GenRequest, ImageUse, RecipeInfo } from '@shared/types'
import { isPrivateAddress } from '@shared/comfy-engine'
import { ASPECTS } from '@shared/gen-size'
import { isAutoName, nearestAspect, parseSize, SERVE_MODELS, SERVE_PORT, SERVE_UNLOAD_DEFAULT, withInference, type ServeCall, type ServeKey, type ServeModel, type ServeModelSettings, type ServeStatus } from '@shared/serve'
import { sizeLabel } from '@shared/context'
import { a1111Model, bareBase64, pickOption, readPictureAsk, whatBodyAsks, type PictureAsk } from '@shared/serve-images'
import { emit, handle } from '../../ipc'
import { db, dataDir } from '../../store'
import { getSecret, getSettings, onSettingsChanged, updateSettings } from '../../settings'
import { refreshModels, readyForRequest } from '../llm'
import { activityNow, watchActivity } from '../llm/activity'
import { lmStudioLoad, lmStudioLoaded, lmStudioUnloadModel, onLmStudioLoadState } from '../llm/lmstudio'
import { ollamaLoaded, ollamaUnloadModel } from '../llm/ollama'
import { strataStatus, unloadStrataNow } from '../strata'
import { peekGgufMeta } from '../llama/gguf'
import { bridgeModelId, bridgeModels, onBridgeRequest } from '../agents/model-bridge'
import { cancel, listJobs, listRecipes, submit, waitFor } from '../comfy/jobs'
import { saveBytes } from '../assets'
import { speakAudio } from '../voice'
import { canTranscribe, transcribeAudio } from '../voice/transcribe'
import { embedModels, embedTexts } from '../llm/embed'
import { idleFor, modelUses } from '../llm/inuse'
import { freeOne } from '../gpu-memory'
import { LLAMA_CONNECTOR, llamaHeld, llamaModelFiles, llamaState, loadLlama, onLlamaStatus, setLlamaLineHook, stopLlama } from '../llama'

// ─── Settings and keys ───────────────────────────────────────────────────────

interface Config {
  on: boolean
  host: 'local' | 'lan'
  port: number
  requireKey: boolean
  cors: boolean
  unloadAfter: number
  jit: boolean
  onlyLast: boolean
  tips: boolean
}

function config(): Config {
  const s = getSettings().serve ?? {}
  const port = Number(s.port)
  const idle = Number(s.unloadAfter)
  return {
    on: !!s.on,
    host: s.host === 'lan' ? 'lan' : 'local',
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : SERVE_PORT,
    requireKey: s.requireKey === true,
    cors: !!s.cors,
    unloadAfter: Number.isFinite(idle) && idle >= 0 ? idle : SERVE_UNLOAD_DEFAULT,
    jit: s.jit !== false,
    onlyLast: s.onlyLast !== false,
    tips: s.tips !== false
  }
}

interface StoredKey extends ServeKey {
  hash: string
}

const keysFile = (): string => join(dataDir(), 'serve.json')
let keys: StoredKey[] | null = null

function loadKeys(): StoredKey[] {
  if (keys) return keys
  try {
    const j = existsSync(keysFile()) ? (JSON.parse(readFileSync(keysFile(), 'utf8')) as { keys?: StoredKey[] }) : {}
    keys = Array.isArray(j.keys) ? j.keys.filter((k) => k && typeof k.hash === 'string') : []
  } catch {
    keys = []
  }
  return keys
}

let saveTimer: NodeJS.Timeout | null = null
function saveKeys(now = false): void {
  const write = (): void => {
    saveTimer = null
    try {
      writeFileSync(keysFile(), JSON.stringify({ keys: loadKeys() }, null, 1))
    } catch (err) {
      console.warn('[serve] could not save its keys', err)
    }
  }
  if (now) {
    if (saveTimer) clearTimeout(saveTimer)
    return write()
  }
  saveTimer ??= setTimeout(write, 5000)
}

const hashOf = (key: string): string => createHash('sha256').update(key).digest('hex')
const publicKey = (k: StoredKey): ServeKey => ({ id: k.id, name: k.name, preview: k.preview, createdAt: k.createdAt, ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}) })

function newKey(name: string): { key: ServeKey; secret: string } {
  const secret = `sk-stitch-${randomBytes(24).toString('base64url')}`
  const k: StoredKey = { id: nanoid(8), name: name.trim().slice(0, 60) || 'An app', preview: `${secret.slice(0, 12)}…${secret.slice(-4)}`, createdAt: Date.now(), hash: hashOf(secret) }
  loadKeys().push(k)
  saveKeys(true)
  changed()
  return { key: publicKey(k), secret }
}

function dropKey(id: string): void {
  keys = loadKeys().filter((k) => k.id !== id)
  saveKeys(true)
  changed()
}

/** The key a request carries (Bearer, x-api-key or api-key), matched against the hashes. */
function keyOf(req: IncomingMessage): StoredKey | undefined {
  const auth = String(req.headers.authorization ?? '')
  // Bearer (OpenAI's apps), x-api-key / api-key, or Basic with the key as the password (Automatic1111's apps' "API auth").
  const basic = /^Basic\s+(.+)$/i.exec(auth)?.[1]
  const fromBasic = basic ? Buffer.from(basic, 'base64').toString('utf8').split(':').slice(1).join(':').trim() : ''
  const raw = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() || fromBasic || String(req.headers['x-api-key'] ?? req.headers['api-key'] ?? '').trim()
  if (!raw) return undefined
  const h = Buffer.from(hashOf(raw), 'hex')
  return loadKeys().find((k) => {
    const mine = Buffer.from(k.hash, 'hex')
    return mine.length === h.length && timingSafeEqual(mine, h)
  })
}

// ─── Status ──────────────────────────────────────────────────────────────────

let server: Server | null = null
let running: { key: string; port: number; host: 'local' | 'lan' } | null = null
let error: string | undefined
let busy = 0
const calls: ServeCall[] = []

function lanAddresses(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal && isPrivateAddress(a.address)) out.push(a.address)
  return out
}

export function serveStatus(): ServeStatus {
  const c = config()
  const urls = running ? [`http://127.0.0.1:${running.port}/v1`, ...(running.host === 'lan' ? lanAddresses().map((a) => `http://${a}:${running!.port}/v1`) : [])] : []
  return { on: c.on, host: c.host, port: c.port, requireKey: c.requireKey, cors: c.cors, unloadAfter: c.unloadAfter, jit: c.jit, onlyLast: c.onlyLast, tips: c.tips, urls, ...(error ? { error } : {}), calls: calls.slice(0, 120), busy, keys: loadKeys().map(publicKey) }
}

let tellTimer: NodeJS.Timeout | null = null
function changed(): void {
  tellTimer ??= setTimeout(() => {
    tellTimer = null
    emit('serve:status', serveStatus())
  }, 250)
}

/** A line about the server itself in its log. */
function note(level: 'debug' | 'info' | 'warn' | 'error', text: string): void {
  record({ at: Date.now(), event: { level, text }, method: '', path: '', status: 0, ms: 0 })
}

function record(call: ServeCall): void {
  calls.unshift(call)
  if (calls.length > 300) calls.length = 300
  if (!call.event && (call.status >= 500 || (call.status >= 400 && call.status !== 401))) console.warn(`[serve] ${call.method} ${call.path} → ${call.status}${call.error ? `: ${call.error}` : ''}${call.sent ? ` (sent ${call.sent})` : ''}`)
  changed()
}

// ─── HTTP helpers ────────────────────────────────────────────────────────────

class HttpFail extends Error {
  constructor(
    public status: number,
    message: string,
    public type = status === 401 ? 'invalid_api_key' : status === 404 ? 'not_found' : status >= 500 ? 'server_error' : 'invalid_request_error'
  ) {
    super(message)
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

function fail(res: ServerResponse, err: unknown, call: ServeCall): void {
  const status = err instanceof HttpFail ? err.status : 500
  const message = err instanceof Error ? err.message : String(err)
  call.error = message.slice(0, 300)
  if (res.headersSent) return void res.end()
  json(res, status, { error: { message, type: err instanceof HttpFail ? err.type : 'server_error', code: status } })
}

const LIMIT = 80 * 1024 * 1024

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > LIMIT) throw new HttpFail(413, 'That request is larger than 80 MB.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseJson(body: Buffer): Record<string, unknown> {
  if (!body.length) return {}
  try {
    const j = JSON.parse(body.toString('utf8')) as unknown
    if (j && typeof j === 'object' && !Array.isArray(j)) return j as Record<string, unknown>
  } catch {
    // below
  }
  throw new HttpFail(400, 'The body isn’t JSON.')
}

const bytes = (n: number): string => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`)
/** Small settings are shown as they are (model, size, n…); text, pictures and messages only by their size. */
const SHOWN = new Set(['model', 'n', 'size', 'quality', 'response_format', 'output_format', 'stream', 'voice', 'style', 'background', 'moderation', 'input_fidelity', 'language', 'temperature', 'max_tokens', 'max_completion_tokens', 'encoding_format', 'speed', 'seed', 'reasoning_effort', 'tool_choice'])

function describeJson(j: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [k, v] of Object.entries(j)) {
    if (SHOWN.has(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) parts.push(`${k}=${String(v).slice(0, 40)}`)
    else if (Array.isArray(v)) parts.push(`${k}[${v.length}]`)
    else if (typeof v === 'string') parts.push(`${k}(${bytes(Buffer.byteLength(v))})`)
    else if (v && typeof v === 'object') parts.push(`${k}{${Object.keys(v).slice(0, 6).join(',')}}`)
    else parts.push(k)
  }
  return parts.join(', ').slice(0, 400)
}

function describeForm(form: FormData): string {
  const parts: string[] = []
  for (const [k, v] of form.entries()) {
    if (typeof v === 'string') parts.push(SHOWN.has(k) ? `${k}=${v.slice(0, 40)}` : `${k}(${bytes(Buffer.byteLength(v))})`)
    else parts.push(`${k}:file(${v.type || 'unknown'}, ${bytes(v.size)})`)
  }
  return `multipart ${parts.join(', ')}`.slice(0, 400)
}

async function readForm(req: IncomingMessage, body: Buffer): Promise<FormData> {
  const type = String(req.headers['content-type'] ?? '')
  try {
    return await new Response(new Uint8Array(body), { headers: { 'content-type': type } }).formData()
  } catch {
    throw new HttpFail(400, 'The multipart body couldn’t be read.')
  }
}

const isMultipart = (req: IncomingMessage): boolean => /multipart\/form-data/i.test(String(req.headers['content-type'] ?? ''))

/** Who's calling: the key's name, else the app's User-Agent. */
function clientName(req: IncomingMessage, key: StoredKey | undefined): string {
  if (key) return key.name
  const ua = String(req.headers['user-agent'] ?? '').trim()
  const first = ua.split(/[\s/]/)[0]
  return first ? first.slice(0, 40) : 'An app'
}

// ─── Models ──────────────────────────────────────────────────────────────────

const FORMATS: Record<string, string> = { llamacpp: 'GGUF · Stitch’s llama.cpp', lmstudio: 'LM Studio', ollama: 'Ollama', strata: 'Strata', openai: 'Hosted API', anthropic: 'Hosted API', gemini: 'Hosted API', openrouter: 'Hosted API', abliteration: 'Hosted API' }
const isLocalUrl = (u: string | undefined): boolean => !!u && /^https?:\/\/(127\.|localhost|\[::1\])/i.test(u)

/** The default text model: Settings → General, else the first text model Stitch has. */
function defaultText(): { id: string; name: string } | undefined {
  const all = bridgeModels()
  const def = getSettings().defaultLlm
  if (def) {
    const id = bridgeModelId(def.connectorId, def.model)
    const hit = all.find((m) => m.id === id)
    const c = db('connectors').get(def.connectorId)
    if (hit) return { id, name: hit.name }
    // A hosted provider's list needn't name every model it has; a server on this PC's does.
    if (c?.category === 'llm' && c.enabled && !LISTS_ALL.has(c.kind)) return { id, name: `${c.name} · ${def.model}` }
  }
  return all[0] ? { id: all[0].id, name: all[0].name } : undefined
}

/** A text model's own settings on the server (its API identifier, its inference defaults). */
const modelSettings = (id: string): ServeModelSettings | undefined => getSettings().serve?.models?.[id] ?? undefined

/** A text model by what an app asks for: its API identifier, Stitch's own id, the model's id on its server, its name — else the default. */
function textModel(asked: unknown, loaded?: Set<string>): { id: string; name: string } | undefined {
  const all = bridgeModels()
  if (typeof asked === 'string' && asked && !isAutoName(asked, 'text')) {
    const a = asked.trim()
    const lower = a.toLowerCase()
    const named = Object.entries(getSettings().serve?.models ?? {}).find(([, v]) => v?.name?.trim().toLowerCase() === lower)?.[0]
    const hit = (named ? all.find((m) => m.id === named) : undefined) ?? all.find((m) => m.id === a) ?? all.find((m) => m.id.slice(m.id.indexOf('::') + 2) === a) ?? all.find((m) => m.id.slice(m.id.indexOf('::') + 2).toLowerCase() === lower || m.name.toLowerCase() === lower)
    if (hit) return { id: hit.id, name: hit.name }
    // A name Stitch doesn't know: whatever is in memory answers before anything gets loaded for it.
    const here = loaded && all.find((m) => loaded.has(m.id))
    const stand = here ? { id: here.id, name: here.name } : defaultText()
    if (stand) note('warn', `No model called "${a}" — ${stand.name.slice(stand.name.indexOf('·') + 1).trim()} answers`)
    return stand
  }
  return defaultText()
}

const takesImages = (r: RecipeInfo): boolean => r.params.some((p) => p.key === 'images' && p.type === 'images')
const needsImages = (r: RecipeInfo): boolean => r.params.some((p) => p.key === 'images' && p.type === 'images' && p.required)
const paints = (r: RecipeInfo): boolean => r.kind === 'image' && !!r.available && !needsImages(r) && r.mode !== 'image-edit' && !r.params.some((p) => p.key === 'initImage' && p.required)
const edits = (r: RecipeInfo): boolean => r.kind === 'image' && !!r.available && takesImages(r)

/** The order Automatic paints in (as `lib/characters.ts pickTextImageRecipe`). */
const PAINT_ORDER = ['krea2-t2i', 'flux2-klein', 'qwen21-t2i', 'anima-t2i', 'sdxl-checkpoint', 'minimax-h3-image']
const EDIT_ORDER = ['qwen21-edit', 'flux2-klein', 'minimax-h3-image']

/** The recipe a kind of picture uses: Settings → Images when it can run, else Automatic's. */
function autoRecipe(use: 'chat' | 'edits', recipes: RecipeInfo[]): RecipeInfo | undefined {
  const fits = use === 'edits' ? edits : paints
  const chosen = getSettings().imageGen?.[use as ImageUse]?.recipeId
  const mine = chosen ? recipes.find((r) => r.id === chosen && fits(r)) : undefined
  if (mine) return mine
  const order = use === 'edits' ? EDIT_ORDER : PAINT_ORDER
  return (
    order.map((id) => recipes.find((r) => r.id === id && fits(r) && !r.autoNsfw)).find(Boolean) ??
    order.map((id) => recipes.find((r) => r.id === id && fits(r))).find(Boolean) ??
    recipes.find((r) => fits(r) && (use === 'edits' ? r.mode === 'image-edit' || r.mode === 'reference' : r.mode === 'text'))
  )
}

function imageRecipe(asked: unknown, use: 'chat' | 'edits'): RecipeInfo {
  const recipes = listRecipes()
  const fits = use === 'edits' ? edits : paints
  if (typeof asked === 'string' && asked.trim() && !isAutoName(asked, use === 'edits' ? 'edit' : 'image')) {
    const a = asked.trim().toLowerCase()
    const hit = recipes.find((r) => r.kind === 'image' && (r.id.toLowerCase() === a || r.name.toLowerCase() === a))
    if (hit) {
      if (!hit.available) throw new HttpFail(404, `${hit.name} isn’t installed in Stitch — install it from Stitch's Models page, or ask for "${use === 'edits' ? SERVE_MODELS.edit : SERVE_MODELS.image}".`, 'model_not_found')
      if (!fits(hit)) throw new HttpFail(400, use === 'edits' ? `${hit.name} paints from words and can't change a picture — use /v1/images/generations, or ask for "${SERVE_MODELS.edit}".` : `${hit.name} changes pictures — send them to /v1/images/edits, or ask for "${SERVE_MODELS.image}".`)
      return hit
    }
  }
  const r = autoRecipe(use, recipes)
  if (!r) throw new HttpFail(503, use === 'edits' ? 'No image editor is installed in Stitch yet — install Qwen Image 2.1 Edit or Flux 2 Klein from its Models page.' : 'No image model is installed in Stitch yet — install one from its Models page.', 'model_not_found')
  return r
}

/** Everything the server offers right now (`/v1/models`, the settings page). */
// ─── Installed models: what's loaded, their files ─────────────────────────────

/** Text model kinds whose models are installed on this PC. */
const LOCAL_KINDS = new Set(['llamacpp', 'lmstudio', 'ollama', 'strata'])

/** "Q4_K_M", "IQ3_XS", "F16"… from a GGUF's file name. */
export const quantOf = (name: string): string | undefined => /(?:^|[-_. ])(I?Q\d(?:_[A-Z0-9]+)*|BF16|F16|F32|MXFP4)(?=$|[-_. ])/i.exec(name)?.[1]?.toUpperCase()
/** "27B", "26B-A4B", "8x7B"… from a file name. */
export const paramsOf = (name: string): string | undefined => /(?:^|[-_. ])(\d+(?:\.\d+)?x?\d*(?:\.\d+)?[BM](?:-A\d+(?:\.\d+)?B)?)(?=$|[-_. ])/i.exec(name)?.[1]?.toUpperCase()
/** Who published a GGUF: LM Studio's `<publisher>/<repo>/<file>`, Stitch's `<publisher>__<repo>/<file>`, else its folder. */
export function publisherOf(path: string): string | undefined {
  const repo = basename(dirname(path))
  if (repo.includes('__')) return repo.slice(0, repo.indexOf('__'))
  const up = basename(dirname(dirname(path)))
  return /^(models|llm|lm studio|\.lmstudio)$/i.test(up) ? repo : up
}
const archOf = (description: string | undefined): string | undefined => description?.split(' · ').at(-1)

const mtimes = new Map<string, number>()
/** When a model file was downloaded (its time on disk), read once per run — asynchronously (a busy drive never holds the app). */
async function modifiedOf(path: string): Promise<number | undefined> {
  if (mtimes.has(path)) return mtimes.get(path)
  const t = await Promise.race([stat(path).then((s) => s.mtimeMs, () => 0), new Promise<number>((r) => setTimeout(() => r(0), 1500))])
  if (t) mtimes.set(path, t)
  return t || undefined
}

let loadedCache: { at: number; ids: Promise<Set<string>> } | null = null
/**
 * Stitch's ids of the text models held in memory now. Stitch's own engines are known here and always current; LM Studio
 * and Ollama are asked at most every 3 s (every call asks), and again as soon as LM Studio's models change.
 */
async function loadedNow(): Promise<Set<string>> {
  if (!loadedCache || Date.now() - loadedCache.at >= 3000) loadedCache = { at: Date.now(), ids: serversLoaded() }
  const out = new Set(await loadedCache.ids)
  const l = llamaState()
  if (l.state === 'running' && l.modelId) out.add(bridgeModelId(LLAMA_CONNECTOR, l.modelId))
  const s = strataStatus()
  if (s.loaded) for (const id of [s.modelId, s.modelName]) if (id) out.add(bridgeModelId('strata', id))
  return out
}

function serversLoaded(): Promise<Set<string>> {
  return (async () => {
    const out = new Set<string>()
    await Promise.all(
      db('connectors')
        .list()
        .filter((c) => c.category === 'llm' && c.enabled && (c.kind === 'lmstudio' || c.kind === 'ollama'))
        .map(async (c) => {
          if (c.category !== 'llm') return
          if (c.kind === 'lmstudio') for (const m of await lmStudioLoaded(c, getSecret(c.id)).catch(() => [])) out.add(bridgeModelId(c.id, m.key))
          else for (const m of await ollamaLoaded(c).catch(() => [])) for (const n of [m.name, m.name.replace(/:latest$/, '')]) out.add(bridgeModelId(c.id, n))
        })
    )
    return out
  })()
}

// ─── What's really installed ─────────────────────────────────────────────────

/** Kinds whose model list says exactly what's there: a model not on it can't load. */
const LISTS_ALL = new Set(['llamacpp', 'lmstudio', 'ollama', 'strata'])
/** Servers on this PC that aren't Stitch's own: their saved list is only as good as the last time they answered. */
const ASKED = new Set(['lmstudio', 'ollama'])
const offline = new Set<string>()
let listsAt = 0
let lists: Promise<void> | null = null

/**
 * LM Studio's and Ollama's lists read again (at most every 8 s): a saved list went stale when models moved — the pickers
 * offered models LM Studio no longer had, picking one failed, and the model it really had wasn't there.
 */
function freshLists(): Promise<void> {
  if (lists) return lists
  if (Date.now() - listsAt < 8000) return Promise.resolve()
  const run = (async () => {
    await Promise.all(
      db('connectors')
        .list()
        .filter((c) => c.category === 'llm' && c.enabled && ASKED.has(c.kind))
        .map(async (c) => {
          try {
            await refreshModels(c.id)
            offline.delete(c.id)
          } catch {
            offline.add(c.id)
          }
        })
    )
    listsAt = Date.now()
    await repairChoices()
  })().finally(() => {
    lists = null
  })
  lists = run
  return run
}

/** Is this connector's list good enough to say a model is gone? */
function listIsCurrent(kind: string, id: string): boolean {
  if (kind === 'llamacpp') return llamaModelFiles().length > 0
  return ASKED.has(kind) && listsAt > 0 && !offline.has(id)
}

/** The text model Stitch uses, or a place's own, pointing at a model that's gone: back onto one that's there. */
async function repairChoices(): Promise<void> {
  const s = getSettings()
  const gone = (l: { connectorId: string; model: string } | null | undefined): boolean => {
    if (!l) return false
    const c = db('connectors').get(l.connectorId)
    return c?.category === 'llm' && c.enabled && listIsCurrent(c.kind, c.id) && !c.models?.some((m) => m.id === l.model)
  }
  if (gone(s.defaultLlm)) {
    const old = s.defaultLlm!.model
    const here = await loadedNow()
    const all = bridgeModels().filter((m) => LISTS_ALL.has(m.connector.kind))
    const next = all.find((m) => here.has(m.id)) ?? all.find((m) => m.connector.kind === 'llamacpp') ?? all[0]
    if (next) {
      const model = next.id.slice(next.id.indexOf('::') + 2)
      updateSettings({ defaultLlm: { connectorId: next.connector.id, model } })
      note('warn', `${old} isn't installed any more — Stitch's text model is now ${model}`)
    }
  }
  for (const [area, l] of Object.entries(s.areaLlm ?? {})) if (gone(l)) updateSettings({ areaLlm: { [area]: null } } as never)
}

/** Let go of one loaded text model (Model server → Eject; a Just-in-Time model past its idle time). */
async function ejectModel(id: string): Promise<void> {
  const i = id.indexOf('::')
  const c = db('connectors').get(id.slice(0, i))
  const model = id.slice(i + 2)
  if (c?.category !== 'llm') throw new Error(`Stitch has no text model ${id}.`)
  if (c.kind === 'llamacpp') stopLlama()
  else if (c.kind === 'lmstudio') await lmStudioUnloadModel(c, getSecret(c.id), model)
  else if (c.kind === 'ollama') await ollamaUnloadModel(c, model)
  else if (c.kind === 'strata') await unloadStrataNow()
  else throw new Error(`${c.name} runs its models itself — there's nothing for Stitch to eject.`)
}

/** Models a call loaded (Just-in-Time), so "only keep the last" and the idle unload let go of those, never the user's own. */
const jitLoaded = new Set<string>()

/**
 * Just-in-Time loading for a call's text model on this PC: on (default) = it loads, and with "only keep the last" the
 * model a call loaded before lets go; off = a model that isn't loaded is refused when the call named it, else the call
 * goes to the one that's loaded.
 */
async function justInTime(m: { id: string; name: string }, named: boolean): Promise<{ id: string; name: string }> {
  const c = db('connectors').get(m.id.slice(0, m.id.indexOf('::')))
  if (c?.category !== 'llm' || !(c.kind === 'llamacpp' || c.kind === 'lmstudio' || c.kind === 'ollama')) return m
  const cfg = config()
  const loaded = await loadedNow()
  if (loaded.has(m.id)) return m
  if (!cfg.jit) {
    const other = [...loaded].find((id) => bridgeModels().some((b) => b.id === id))
    if (named || !other) throw new HttpFail(400, `${m.name} isn't loaded — load it in Stitch (Settings → Model server → Load Model), or turn on Just-in-Time Model Loading.`, 'model_not_loaded')
    return { id: other, name: bridgeModels().find((b) => b.id === other)?.name ?? other }
  }
  if (cfg.onlyLast)
    for (const id of [...jitLoaded]) {
      if (id === m.id || !loaded.has(id)) continue
      const connectorId = id.slice(0, id.indexOf('::'))
      // Stitch's llama.cpp holds one model: loading the next replaces it once its replies are done. On LM Studio a reply
      // still streaming finishes first too (its model goes with the next call).
      if (connectorId === LLAMA_CONNECTOR || modelUses({ connectorId, model: id.slice(id.indexOf('::') + 2) }, true)) continue
      jitLoaded.delete(id)
      await ejectModel(id).catch(() => undefined)
    }
  jitLoaded.add(m.id)
  loadedCache = null
  return m
}

/**
 * The same model twice — a GGUF in LM Studio's folder is both LM Studio's and Stitch's llama.cpp's — is one row: LM
 * Studio's while LM Studio has it loaded, else Stitch's own.
 */
function oneRowPerModel(rows: ServeModel[], ggufs: { id: string; path: string }[]): ServeModel[] {
  const folderOf = (m: ServeModel): string | undefined => {
    const f = ggufs.find((g) => g.id === m.model)
    return f ? basename(dirname(f.path)).toLowerCase().replace(/-gguf$/, '') : undefined
  }
  const own = rows.filter((m) => m.connectorKind === 'llamacpp')
  const drop = new Set<string>()
  for (const lm of rows) {
    if (lm.connectorKind !== 'lmstudio' || !lm.model) continue
    const key = lm.model.split('/').pop()!.toLowerCase().replace(/-gguf$/, '')
    const same = own.filter((m) => folderOf(m) === key || m.model?.toLowerCase() === key)
    if (!same.length) continue
    if (!lm.loaded) {
      drop.add(lm.id)
      continue
    }
    for (const m of same) if (!m.loaded && (!lm.quant || !m.quant || lm.quant.toUpperCase() === m.quant)) drop.add(m.id)
  }
  return rows.filter((m) => !drop.has(m.id))
}

/** Every text model that can answer: on this PC what's really there, plus hosted ones (no "Stitch picks" rows). */
export async function serveTextModels(): Promise<ServeModel[]> {
  await freshLists()
  const ggufs = llamaModelFiles()
  const loaded = await loadedNow()
  const bridged = bridgeModels()
  const ownIds = new Map<string, number>()
  for (const m of bridged) {
    const own = m.id.slice(m.id.indexOf('::') + 2)
    ownIds.set(own, (ownIds.get(own) ?? 0) + 1)
  }
  const rows = await Promise.all(
    bridged.filter((m) => !offline.has(m.connector.id)).map(async (m): Promise<ServeModel> => {
      const c = m.connector
      const model = m.id.slice(m.id.indexOf('::') + 2)
      const alias = modelSettings(m.id)?.name?.trim()
      const info = c.models?.find((x) => x.id === model)
      const file = c.kind === 'llamacpp' ? ggufs.find((g) => g.id === model) : undefined
      const meta = file ? peekGgufMeta(file.path) : undefined
      const local = LOCAL_KINDS.has(c.kind) || isLocalUrl(c.baseUrl)
      return {
        id: m.id,
        ...(alias ? { alias } : {}),
        apiId: alias || (ownIds.get(model) === 1 ? model : m.id),
        name: m.name,
        type: 'text',
        tags: [...(m.vision ? ['vision'] : []), ...(m.reasoning ? ['thinks'] : [])],
        runsOn: c.name,
        format: FORMATS[c.kind] ?? (local ? 'Local server' : 'Hosted API'),
        connectorId: c.id,
        connectorKind: c.kind,
        model,
        local,
        loaded: loaded.has(m.id),
        ...(m.contextLength ? { contextLength: m.contextLength } : {}),
        ...(info?.toolUse ? { tools: true } : {}),
        ...(file
          ? { size: file.size, quant: quantOf(file.name), publisher: publisherOf(file.path), params: meta?.sizeLabel ?? paramsOf(file.name), arch: meta?.arch, ...(meta?.mtp || /(^|[^a-z])mtp([^a-z]|$)/i.test(file.name) ? { mtp: true } : {}), modified: await modifiedOf(file.path) }
          : {
              ...(info?.sizeBytes ? { size: info.sizeBytes } : {}),
              ...(info?.quant ? { quant: info.quant } : {}),
              ...(info?.paramsString ? { params: info.paramsString } : {}),
              ...(c.kind === 'lmstudio' && model.includes('/') ? { publisher: model.slice(0, model.indexOf('/')) } : {}),
              ...(c.kind === 'lmstudio' || c.kind === 'ollama' ? { arch: archOf(info?.description) } : {})
            })
      }
    })
  )
  return oneRowPerModel(rows, ggufs)
}

export async function serveModels(): Promise<ServeModel[]> {
  const out: ServeModel[] = []
  const text = await serveTextModels()
  const def = defaultText()
  const deflt = def ? text.find((m) => m.id === def.id) : undefined
  out.push({ ...(deflt ?? {}), id: SERVE_MODELS.text, apiId: SERVE_MODELS.text, alias: undefined, name: def ? `Stitch's default — ${def.name}` : 'Stitch’s default text model (none set)', type: 'text', auto: true, ...(def ? { stands: def.id } : {}), loaded: deflt?.loaded })
  out.push(...text)
  const recipes = listRecipes()
  const pictureOf = (r: RecipeInfo, type: 'image' | 'edit'): ServeModel => ({ id: r.id, name: r.name, type, runsOn: r.family, format: 'ComfyUI recipe', files: r.requires.map((f) => f.name).slice(0, 6), ...(type === 'image' && takesImages(r) ? { tags: ['references'] } : {}) })
  const paint = autoRecipe('chat', recipes)
  out.push({ ...(paint ? pictureOf(paint, 'image') : {}), id: SERVE_MODELS.image, name: paint ? `Stitch picks — ${paint.name}` : 'Stitch picks (no image model installed)', type: 'image', auto: true, ...(paint ? { stands: paint.id } : {}) })
  for (const r of recipes.filter(paints)) out.push(pictureOf(r, 'image'))
  const editor = autoRecipe('edits', recipes)
  out.push({ ...(editor ? pictureOf(editor, 'edit') : {}), id: SERVE_MODELS.edit, name: editor ? `Stitch's image editor — ${editor.name}` : 'Stitch’s image editor (none installed)', type: 'edit', auto: true, ...(editor ? { stands: editor.id } : {}) })
  for (const r of recipes.filter(edits)) out.push(pictureOf(r, 'edit'))
  out.push({ id: SERVE_MODELS.voice, name: 'Stitch’s voice', type: 'voice', auto: true, runsOn: 'Stitch’s default voice', format: 'Voice engine' })
  for (const c of db('characters').list()) if (c.voice && (c.voice.voiceId || c.voice.sampleAssetId || c.voice.design)) out.push({ id: `voice:${c.name}`, name: `${c.name}’s voice`, type: 'voice', runsOn: c.name, format: 'Voice engine' })
  if (canTranscribe()) out.push({ id: SERVE_MODELS.hear, name: 'Stitch’s speech-to-text (Parakeet)', type: 'hear', auto: true, runsOn: 'Stitch Voice', format: 'Parakeet TDT 0.6B' })
  for (const m of await embedModels().catch(() => [])) out.push({ id: bridgeModelId(m.connectorId, m.model), name: m.name, type: 'embedding', runsOn: db('connectors').get(m.connectorId)?.name, format: m.local ? 'Local server' : 'Hosted API', connectorId: m.connectorId, model: m.model })
  return out
}

// ─── Text ────────────────────────────────────────────────────────────────────

async function chat(req: IncomingMessage, res: ServerResponse, body: Buffer, call: ServeCall): Promise<void> {
  const j = parseJson(body)
  call.sent = describeJson(j)
  call.model = typeof j.model === 'string' ? j.model : undefined
  if (!Array.isArray(j.messages)) throw new HttpFail(400, '“messages” is missing.')
  await freshLists()
  let m = textModel(j.model, await loadedNow())
  if (!m) throw new HttpFail(503, 'Stitch has no text model yet — add one in its Connectors (LM Studio, Ollama, its own llama.cpp…).', 'model_not_found')
  m = await justInTime(m, typeof j.model === 'string' && !!j.model && !isAutoName(j.model, 'text'))
  call.ran = m.name
  useText(m.id)
  // The model's own defaults (Model server → Inference) for what the call leaves open.
  const sent = { ...withInference(j, modelSettings(m.id)?.inference), model: m.id }
  req.url = '/v1/chat/completions'
  const shown = m.id.slice(m.id.indexOf('::') + 2)
  // Replies carry the name the app asked for, so an app that checks gets back what it sent.
  const named = typeof j.model === 'string' && j.model ? j.model : modelSettings(m.id)?.name?.trim() || shown
  note('info', `[${shown}] Running chat completion on conversation with ${(j.messages as unknown[]).length} messages.`)
  await onBridgeRequest(req, res, JSON.stringify(sent), {
    model: named,
    before: async (llm, signal) => {
      try {
        await readyForRequest(llm, signal)
      } catch (err) {
        if (signal.aborted) throw err
        call.error = (err instanceof Error ? err.message : String(err)).slice(0, 300)
        note('error', `[${shown}] ${call.error}`)
        throw err
      }
    },
    onStream: (what, detail) => {
      if (what === 'first') note('info', `[${shown}] Streaming response...`)
      else if (what === 'done') note('info', `[${shown}] Finished ${j.stream ? 'streaming response' : 'answering'}`)
      else {
        call.error = detail?.slice(0, 300)
        note('error', `[${shown}] ${detail ?? 'The reply failed'}`)
      }
    }
  })
}

// ─── What other servers' clients look for ────────────────────────────────────
// Apps made for LM Studio, Ollama or llama-server look around before they call: rabbit OS3's helper asks /api/v0/models,
// /api/ps, /props and /api/show for the context a model has and what it can do. Each gets the shape it expects.

const LOADED_CTX = (m: ServeModel): number | undefined => (m.connectorKind === 'llamacpp' && m.loaded ? llamaState().ctx : undefined)
const askedAs = (m: ServeModel): string => m.apiId ?? m.id
const family = (m: ServeModel): string => m.arch ?? 'unknown'
const ollamaDetails = (m: ServeModel): Record<string, unknown> => ({ parent_model: '', format: 'gguf', family: family(m), families: [family(m)], parameter_size: m.params ?? '', quantization_level: m.quant ?? '' })

function lmV0(m: ServeModel): Record<string, unknown> {
  const ctx = LOADED_CTX(m)
  return {
    id: askedAs(m),
    object: 'model',
    type: m.tags?.includes('vision') ? 'vlm' : 'llm',
    publisher: m.publisher ?? 'stitch',
    arch: family(m),
    compatibility_type: 'gguf',
    quantization: m.quant ?? 'unknown',
    state: m.loaded ? 'loaded' : 'not-loaded',
    max_context_length: m.contextLength ?? ctx ?? 0,
    ...(ctx ? { loaded_context_length: ctx } : {}),
    capabilities: m.tools ? ['tool_use'] : []
  }
}

function lmV1(m: ServeModel): Record<string, unknown> {
  const ctx = LOADED_CTX(m)
  return {
    type: 'llm',
    key: askedAs(m),
    display_name: m.name.slice(m.name.indexOf('·') + 1).trim(),
    publisher: m.publisher ?? 'stitch',
    architecture: family(m),
    format: 'gguf',
    quantization: { name: m.quant ?? 'unknown' },
    size_bytes: m.size ?? 0,
    params_string: m.params ?? null,
    loaded_instances: m.loaded ? [{ id: askedAs(m), config: ctx ? { context_length: ctx } : {} }] : [],
    max_context_length: m.contextLength ?? ctx ?? 0,
    capabilities: { vision: !!m.tags?.includes('vision'), trained_for_tool_use: !!m.tools }
  }
}

const byName = (rows: ServeModel[], asked: unknown): ServeModel | undefined => {
  const a = typeof asked === 'string' ? asked.trim().replace(/:latest$/, '').toLowerCase() : ''
  if (!a) return undefined
  return rows.find((m) => askedAs(m).toLowerCase() === a || m.id.toLowerCase() === a || m.model?.toLowerCase() === a || m.name.toLowerCase() === a)
}

function ollamaShow(m: ServeModel): Record<string, unknown> {
  const ctx = LOADED_CTX(m) ?? m.contextLength
  return {
    modelfile: '',
    parameters: '',
    template: '',
    details: ollamaDetails(m),
    model_info: { 'general.architecture': family(m), ...(ctx ? { [`${family(m)}.context_length`]: ctx } : {}) },
    capabilities: ['completion', ...(m.tools ? ['tools'] : []), ...(m.tags?.includes('vision') ? ['vision'] : []), ...(m.tags?.includes('thinks') ? ['thinking'] : [])]
  }
}

/** The app loads or unloads a model itself (LM Studio's REST API). */
async function appLoad(j: Record<string, unknown>): Promise<Record<string, unknown>> {
  const m = byName(await serveTextModels(), j.model)
  if (!m?.connectorId || !m.model) throw new HttpFail(404, `Stitch has no model called ${String(j.model)}.`, 'model_not_found')
  const ctx = typeof j.context_length === 'number' ? j.context_length : undefined
  if (m.connectorKind === 'llamacpp') {
    const s = await loadLlama({ model: m.model, ...(ctx ? { ctx } : {}) }).catch((err: unknown) => {
      throw new HttpFail(503, err instanceof Error ? err.message : String(err), 'model_load_failed')
    })
    return { type: 'llm', instance_id: askedAs(m), status: 'loaded', load_config: { context_length: s.ctx } }
  }
  const c = db('connectors').get(m.connectorId)
  if (m.connectorKind !== 'lmstudio' || c?.category !== 'llm') throw new HttpFail(400, `${m.name} loads with its first call.`)
  const s = await lmStudioLoad(c, getSecret(c.id), m.model, { contextLength: ctx })
  if (s.state === 'error') throw new HttpFail(503, s.error ?? 'It couldn’t be loaded.', 'model_load_failed')
  return { type: 'llm', instance_id: s.instanceId ?? askedAs(m), status: 'loaded', load_config: { context_length: s.contextLength } }
}

/** Answers the calls other servers' clients make; false = not one of those. */
async function answerLikeOthers(req: IncomingMessage, res: ServerResponse, path: string, call: ServeCall): Promise<boolean> {
  const p = path.replace(/\/+$/, '')
  if (req.method === 'GET') {
    if (p === '/api/version') return json(res, 200, { version: '0.12.0' }), true
    if (p === '/api/v0/models') return json(res, 200, { object: 'list', data: (await serveTextModels()).map(lmV0) }), true
    if (p === '/api/v1/models') {
      const all = await serveModels()
      return json(res, 200, { object: 'list', models: all.filter((m) => m.type === 'text' && !m.auto).map(lmV1), data: all.map((m) => ({ id: m.apiId ?? m.id, object: 'model', created: 0, owned_by: 'stitch', name: m.name, type: m.type })) }), true
    }
    const one = /^\/api\/v0\/models\/(.+)$/.exec(p)
    if (one) {
      const m = byName(await serveTextModels(), decodeURIComponent(one[1]))
      if (!m) throw new HttpFail(404, `Stitch has no model called ${decodeURIComponent(one[1])}.`, 'model_not_found')
      return json(res, 200, lmV0(m)), true
    }
    if (p === '/api/tags') {
      const rows = (await serveTextModels()).filter((m) => m.local)
      return json(res, 200, { models: rows.map((m) => ({ name: askedAs(m), model: askedAs(m), modified_at: m.modified ? new Date(m.modified).toISOString() : '', size: m.size ?? 0, digest: '', details: ollamaDetails(m) })) }), true
    }
    if (p === '/api/ps') {
      const rows = (await serveTextModels()).filter((m) => m.loaded)
      return json(res, 200, { models: rows.map((m) => ({ name: askedAs(m), model: askedAs(m), size: m.size ?? 0, digest: '', details: ollamaDetails(m), expires_at: '', size_vram: m.size ?? 0, ...(LOADED_CTX(m) ? { context_length: LOADED_CTX(m) } : {}) })) }), true
    }
    if (p === '/props') {
      const m = (await serveTextModels()).find((x) => x.loaded) ?? (await serveTextModels()).find((x) => x.id === defaultText()?.id)
      const ctx = m ? (LOADED_CTX(m) ?? m.contextLength) : undefined
      return json(res, 200, { default_generation_settings: { n_ctx: ctx ?? 0, params: {} }, n_ctx: ctx ?? 0, total_slots: llamaState().slots ?? 1, model_alias: m ? askedAs(m) : '', model_path: m?.model ?? '', modalities: { vision: !!m?.tags?.includes('vision'), audio: false }, chat_template: '' }), true
    }
    return false
  }
  if (req.method !== 'POST') return false
  if (p === '/api/show') {
    const j = parseJson(await readBody(req))
    call.sent = describeJson(j)
    const m = byName(await serveTextModels(), j.name ?? j.model)
    if (!m) throw new HttpFail(404, `model '${String(j.name ?? j.model)}' not found`, 'model_not_found')
    return json(res, 200, ollamaShow(m)), true
  }
  if (p === '/api/v1/models/load') {
    const j = parseJson(await readBody(req))
    call.sent = describeJson(j)
    return json(res, 200, await appLoad(j)), true
  }
  if (p === '/api/v1/models/unload') {
    const j = parseJson(await readBody(req))
    call.sent = describeJson(j)
    const m = byName(await serveTextModels(), j.instance_id ?? j.model)
    if (!m) throw new HttpFail(404, `Stitch has no model called ${String(j.instance_id ?? j.model)}.`, 'model_not_found')
    await ejectModel(m.id)
    loadedCache = null
    return json(res, 200, { instance_id: askedAs(m) }), true
  }
  return false
}

async function embeddings(res: ServerResponse, body: Buffer, call: ServeCall): Promise<void> {
  const j = parseJson(body)
  call.sent = describeJson(j)
  call.model = typeof j.model === 'string' ? j.model : undefined
  const input = typeof j.input === 'string' ? [j.input] : Array.isArray(j.input) ? j.input.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))) : []
  if (!input.length) throw new HttpFail(400, '“input” is missing.')
  const all = await embedModels()
  const asked = typeof j.model === 'string' ? j.model.trim() : ''
  const m = all.find((x) => bridgeModelId(x.connectorId, x.model) === asked) ?? all.find((x) => x.model === asked || x.name === asked) ?? all.find((x) => x.local) ?? all[0]
  if (!m) throw new HttpFail(503, 'Stitch reaches no embedding model — load one in LM Studio or Ollama.', 'model_not_found')
  call.ran = m.name
  const { vectors } = await embedTexts(m.connectorId, m.model, input)
  const tokens = input.reduce((n, s) => n + Math.ceil(s.length / 4), 0)
  json(res, 200, { object: 'list', data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })), model: bridgeModelId(m.connectorId, m.model), usage: { prompt_tokens: tokens, total_tokens: tokens } })
}

// ─── Pictures ────────────────────────────────────────────────────────────────

/** What the settings panel saves that isn't the picture's content (as the renderer's `lib/image-settings.ts isSetting`). */
const CONTENT_TYPES = new Set(['prompt', 'image', 'images', 'mask', 'audio', 'audios', 'video', 'layout', 'file3d'])
const CONTENT_KEYS = new Set(['sizeFrom', 'firstFrame', 'lastFrame', 'refVideo', 'voiceGuide', 'soundtrack', 'lyrics', 'sourceAudio', 'batchSize'])
const AUTO_KEYS = ['hires', 'hiresUpscaler', 'hiresScale', 'hiresSteps']

/** The user's Settings → Images settings for this kind of picture, as far as `r` has them. */
function savedSettings(r: RecipeInfo, use: 'chat' | 'edits'): { params: Record<string, unknown>; trigger?: string } {
  const choice = getSettings().imageGen?.[use as ImageUse]
  const chosen = choice?.recipeId || undefined
  if (!choice?.params || (chosen && chosen !== r.id)) return { params: {} }
  const out: Record<string, unknown> = {}
  for (const spec of r.params) {
    if (CONTENT_TYPES.has(spec.type) || CONTENT_KEYS.has(spec.key) || spec.group === 'img2img') continue
    if (!chosen && !AUTO_KEYS.includes(spec.key)) continue
    const v = (choice.params as Record<string, unknown>)[spec.key]
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue
    out[spec.key] = v
  }
  return { params: out, ...(chosen && choice.trigger ? { trigger: choice.trigger } : {}) }
}

/** Width / height for `r`: an exact size, else an aspect ratio, else (an edit) the picture's own shape. */
function sizeFor(r: RecipeInfo, ask: Pick<PictureAsk, 'width' | 'height' | 'aspect'>, edit: boolean): Record<string, unknown> {
  const has = new Set(r.params.map((p) => p.key))
  const out: Record<string, unknown> = {}
  if (ask.width && ask.height) {
    if (has.has('sizeFrom')) out.sizeFrom = 'aspect'
    if (has.has('aspect')) out.aspect = nearestAspect(ask.width, ask.height, ASPECTS)
    if (has.has('width') && has.has('height')) {
      out.width = ask.width
      out.height = ask.height
    }
    return out
  }
  const ratio = ask.aspect ? ask.aspect.split(':').map(Number) : []
  if (ratio.length === 2 && ratio[0] > 0 && ratio[1] > 0 && has.has('aspect')) {
    if (has.has('sizeFrom')) out.sizeFrom = 'aspect'
    out.aspect = nearestAspect(ratio[0], ratio[1], ASPECTS)
    return out
  }
  return edit && has.has('sizeFrom') ? { sizeFrom: 'reference' } : {}
}

/** A render's last step (a chain's follow-ups included). */
async function finished(id: string): Promise<GenJob> {
  let j = await waitFor(id)
  for (let i = 0; i < 8 && j.status === 'done' && j.next; i++) j = await waitFor(j.next)
  return j
}

/** Result files an app may fetch by URL for an hour (`response_format: url`). */
const files = new Map<string, { path: string; until: number }>()

function fileUrl(req: IncomingMessage, path: string): string {
  const token = randomBytes(18).toString('base64url')
  const now = Date.now()
  for (const [k, f] of files) if (f.until < now) files.delete(k)
  files.set(token, { path, until: now + 3600_000 })
  return `http://${req.headers.host ?? `127.0.0.1:${running?.port ?? SERVE_PORT}`}/v1/files/${token}${extname(path).toLowerCase()}`
}

const FORMAT: Record<string, string> = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp', '.gif': 'gif' }
const IMAGE_TYPE: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }

/** A picture an app sent: bytes, a data: URL or an https link (64 MB at most). */
async function pictureFrom(v: unknown): Promise<{ bytes: Uint8Array; type: string } | undefined> {
  if (v && typeof v === 'object' && !(v instanceof Blob)) {
    const o = v as { image_url?: unknown; url?: unknown; b64_json?: unknown }
    return pictureFrom(typeof o.image_url === 'object' && o.image_url ? (o.image_url as { url?: unknown }).url : (o.image_url ?? o.url ?? (typeof o.b64_json === 'string' ? `data:image/png;base64,${o.b64_json}` : undefined)))
  }
  if (v instanceof Blob) return { bytes: new Uint8Array(await v.arrayBuffer()), type: v.type || 'image/png' }
  if (typeof v !== 'string' || !v) return undefined
  const data = /^data:([^;,]*)?(;base64)?,(.*)$/s.exec(v)
  if (data) return { bytes: new Uint8Array(data[2] ? Buffer.from(data[3], 'base64') : Buffer.from(decodeURIComponent(data[3]), 'utf8')), type: data[1] || 'image/png' }
  if (/^https:\/\//i.test(v)) {
    const r = await fetch(v, { signal: AbortSignal.timeout(60_000) })
    if (!r.ok) throw new HttpFail(400, `That picture's link answered ${r.status}.`)
    const buf = new Uint8Array(await r.arrayBuffer())
    if (buf.length > 64 * 1024 * 1024) throw new HttpFail(413, 'That picture is larger than 64 MB.')
    return { bytes: buf, type: r.headers.get('content-type') ?? 'image/png' }
  }
  if (/^[A-Za-z0-9+/=\s]{200,}$/.test(v)) return { bytes: new Uint8Array(Buffer.from(v, 'base64')), type: 'image/png' }
  throw new HttpFail(400, 'Pictures go as files, data: URLs, base64 or https links.')
}

const extOfType = (type: string, bytes: Uint8Array): string => {
  if (/jpe?g/.test(type) || (bytes[0] === 0xff && bytes[1] === 0xd8)) return 'jpg'
  if (/webp/.test(type) || (bytes[8] === 0x57 && bytes[9] === 0x45)) return 'webp'
  if (/gif/.test(type)) return 'gif'
  return 'png'
}

/** The model an app asked for is this recipe (by id or name) — not Stitch's pick standing in for a name it doesn't know. */
const isAsked = (r: RecipeInfo, asked: string | undefined): boolean => !!asked && (r.id.toLowerCase() === asked.trim().toLowerCase() || r.name.toLowerCase() === asked.trim().toLowerCase())

/**
 * An app's sampling settings (steps, CFG, sampler, schedule), as far as `r` has them. Only for a model the app picked
 * itself: apps send their own defaults (20 steps, CFG 7, DPM++ 2M Karras — made for SD 1.5 on a phone), which would
 * spoil a distilled model Stitch picked; then Stitch's own settings for it stand.
 */
function samplingParams(r: RecipeInfo, ask: PictureAsk): Record<string, unknown> {
  const spec = (k: string): RecipeInfo['params'][number] | undefined => r.params.find((p) => p.key === k)
  const out: Record<string, unknown> = {}
  for (const [k, v] of [['steps', ask.steps], ['cfg', ask.cfg]] as const) {
    const s = spec(k)
    if (s && v !== undefined) out[k] = Math.max(s.min ?? -Infinity, Math.min(s.max ?? Infinity, v))
  }
  const sampler = pickOption(spec('sampler')?.options, ask.sampler)
  if (sampler) out.sampler = sampler
  const schedule = pickOption(spec('scheduler')?.options, ask.scheduler)
  if (schedule) out.scheduler = schedule
  return out
}

/** The render an app's picture request becomes: the recipe, the pictures it sent kept (hidden), the saved settings. */
async function pictureRequest(ask: PictureAsk, client: string, call: ServeCall, fallbackModel?: string): Promise<{ request: GenRequest; recipe: RecipeInfo; ask: PictureAsk }> {
  if (!ask.prompt) throw new HttpFail(400, ask.kind === 'edit' ? '“prompt” is missing — say what to change.' : '“prompt” is missing.')
  const asked = ask.model ?? fallbackModel
  call.model = asked
  const origin = { type: 'apps' as const, id: client }
  const label = `From ${client}`
  const keep = async (v: unknown, tags: string[]): Promise<string | undefined> => {
    const pic = await pictureFrom(v)
    if (!pic) return undefined
    return (await saveBytes(pic.bytes, 'image', extOfType(pic.type, pic.bytes), { name: label, hidden: true, tags, origin })).id
  }
  const seed = ask.seed !== undefined ? { seed: ask.seed } : {}
  const hasKey = (r: RecipeInfo, k: string): boolean => r.params.some((p) => p.key === k)
  const negative = (r: RecipeInfo): Record<string, unknown> => (ask.negative && hasKey(r, 'negative') ? { negative: ask.negative } : {})

  if (ask.kind === 'paint' || ask.kind === 'img2img') {
    const r = imageRecipe(asked, 'chat')
    // A model that can't start from a picture: the image editor changes it instead.
    if (ask.kind === 'paint' || hasKey(r, 'initImage')) {
      const saved = savedSettings(r, 'chat')
      const params: Record<string, unknown> = {
        ...saved.params,
        ...(isAsked(r, asked) ? samplingParams(r, ask) : {}),
        ...sizeFor(r, ask, false),
        prompt: saved.trigger ? `${ask.prompt}, ${saved.trigger}` : ask.prompt,
        ...negative(r),
        ...seed
      }
      if (ask.kind === 'img2img') {
        const init = await keep(ask.pictures[0], ['from-app'])
        if (!init) throw new HttpFail(400, 'The picture to start from couldn’t be read.')
        params.initImage = init
        if (ask.denoise !== undefined && hasKey(r, 'denoise')) params.denoise = ask.denoise
        const mask = ask.mask !== undefined && hasKey(r, 'mask') ? await keep(ask.mask, ['from-app', 'mask']) : undefined
        if (mask) params.mask = mask
      }
      return { request: { recipeId: r.id, params, label, origin }, recipe: r, ask }
    }
  }

  const r = imageRecipe(ask.kind === 'edit' ? asked : undefined, 'edits')
  const max = r.params.find((p) => p.key === 'images')?.maxItems ?? 6
  const ids: string[] = []
  for (const p of ask.pictures.slice(0, max)) {
    const id = await keep(p, ['from-app'])
    if (id) ids.push(id)
  }
  if (!ids.length) throw new HttpFail(400, 'None of the pictures could be read.')
  const saved = savedSettings(r, 'edits')
  const params: Record<string, unknown> = {
    ...saved.params,
    ...(isAsked(r, asked) ? samplingParams(r, ask) : {}),
    ...sizeFor(r, ask, true),
    images: ids,
    prompt: ask.prompt,
    ...negative(r),
    ...seed
  }
  return { request: { recipeId: r.id, params, label, origin }, recipe: r, ask: { ...ask, kind: 'edit' } }
}

/** Run the renders; the pictures they made. An app that gives up calls off what hasn't started (what's rendering still lands in the library). */
async function runPictures(res: ServerResponse, request: GenRequest, n: number, call: ServeCall, recipe: RecipeInfo): Promise<{ assets: Asset[]; jobs: GenJob[] }> {
  const jobs = submit({ ...request, batch: n })
  call.ran = `${recipe.name} · ${jobs.length} render${jobs.length === 1 ? '' : 's'}`
  res.once('close', () => {
    if (res.writableFinished) return
    const live = new Map(listJobs().map((j) => [j.id, j]))
    for (const j of jobs) if (live.get(j.id)?.status === 'queued' && !live.get(j.id)?.promptId) void cancel(j.id)
  })
  const done = await Promise.all(jobs.map((j) => finished(j.id)))
  for (const j of done) if (j.connectorId) usedComfy.set(j.connectorId, Date.now())
  const bad = done.find((j) => j.status !== 'done')
  const assets = done.flatMap((j) => j.outputs.map((id) => db('assets').get(id)).filter((a): a is Asset => !!a && a.kind === 'image'))
  if (!assets.length) throw new HttpFail(bad?.status === 'canceled' ? 499 : 500, bad?.error ? `The render failed: ${bad.error}` : bad?.status === 'canceled' ? 'The render was canceled in Stitch.' : 'The render made no picture.')
  return { assets, jobs: done }
}

/** Fields of a request that are pictures — left out of what A1111's answer echoes back. */
const PICTURE_FIELDS = new Set(['init_images', 'init_image', 'image', 'images', 'mask', 'mask_image', 'input_image', 'input_images', 'reference_images', 'image_url', 'image_urls'])

/**
 * Answer with the pictures: as OpenAI's Images API does (`data`), as Automatic1111's does (`images`, `parameters`,
 * `info`), or — for a body POSTed to the base address, whose app's expectations aren't known — both in one body (or the
 * picture's own bytes when the app accepts only an image).
 */
async function answerPictures(req: IncomingMessage, res: ServerResponse, got: { assets: Asset[]; jobs: GenJob[] }, o: { style: 'openai' | 'a1111' | 'any'; ask: PictureAsk; recipe: RecipeInfo; body?: Record<string, unknown> }): Promise<void> {
  const { assets } = got
  const first = assets[0]
  const accept = String(req.headers.accept ?? '')
  if (o.style === 'any' && /image\//i.test(accept) && !/json|\*\/\*/i.test(accept)) {
    const buf = await readFile(first.path)
    res.writeHead(200, { 'Content-Type': IMAGE_TYPE[FORMAT[extname(first.path).toLowerCase()] ?? 'png'] ?? 'image/png', 'Content-Length': buf.length })
    return void res.end(buf)
  }
  const asUrl = o.style !== 'a1111' && o.ask.format === 'url'
  const b64 = !asUrl || o.style !== 'openai' ? await Promise.all(assets.map(async (a) => (await readFile(a.path)).toString('base64'))) : []
  const out: Record<string, unknown> = {}
  if (o.style !== 'a1111') {
    out.created = Math.floor(Date.now() / 1000)
    out.data = assets.map((a, i) => (asUrl ? { url: fileUrl(req, a.path), revised_prompt: o.ask.prompt } : { b64_json: b64[i], revised_prompt: o.ask.prompt }))
    out.output_format = FORMAT[extname(first.path).toLowerCase()] ?? 'png'
    if (first.width && first.height) out.size = `${first.width}x${first.height}`
    out.usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
  }
  if (o.style !== 'openai') {
    const p = (first.params ?? {}) as Record<string, unknown>
    const seeds = assets.map((a) => Number((a.params as Record<string, unknown> | undefined)?.seed)).filter((s) => Number.isFinite(s))
    const sampler = o.recipe.params.find((s) => s.key === 'sampler')?.options?.find((x) => x.value === p.sampler)?.label
    const info = {
      prompt: o.ask.prompt,
      all_prompts: assets.map(() => o.ask.prompt),
      negative_prompt: o.ask.negative ?? '',
      seed: seeds[0] ?? -1,
      all_seeds: seeds,
      subseed: -1,
      width: first.width ?? o.ask.width ?? 0,
      height: first.height ?? o.ask.height ?? 0,
      sampler_name: sampler ?? o.ask.sampler ?? null,
      scheduler: typeof p.scheduler === 'string' ? p.scheduler : (o.ask.scheduler ?? null),
      steps: Number.isFinite(Number(p.steps)) ? Number(p.steps) : (o.ask.steps ?? null),
      cfg_scale: Number.isFinite(Number(p.cfg)) ? Number(p.cfg) : (o.ask.cfg ?? null),
      batch_size: assets.length,
      n_iter: 1,
      denoising_strength: o.ask.kind === 'img2img' ? (o.ask.denoise ?? 0.75) : 0,
      sd_model_name: o.recipe.name,
      sd_model_hash: null,
      job_timestamp: new Date().toISOString().replace(/\D/g, '').slice(0, 14),
      infotexts: assets.map(() => o.ask.prompt),
      extra_generation_params: { 'Made by': 'Stitch' }
    }
    out.images = b64
    out.parameters = Object.fromEntries(Object.entries(o.body ?? {}).filter(([k]) => !PICTURE_FIELDS.has(k)))
    out.info = JSON.stringify(info)
  }
  json(res, 200, out)
}

async function generations(req: IncomingMessage, res: ServerResponse, body: Buffer, call: ServeCall, client: string): Promise<void> {
  const j = parseJson(body)
  call.sent = describeJson(j)
  const p = await pictureRequest(readPictureAsk(j, 'paint'), client, call)
  await answerPictures(req, res, await runPictures(res, p.request, p.ask.count, call, p.recipe), { style: 'openai', ask: p.ask, recipe: p.recipe })
}

/** An edit request's fields and pictures: multipart (`image`, `image[]`, `images`) or JSON. */
async function editFields(req: IncomingMessage, body: Buffer, call: ServeCall): Promise<Record<string, unknown>> {
  if (!isMultipart(req)) {
    const j = parseJson(body)
    call.sent = describeJson(j)
    return j
  }
  const form = await readForm(req, body)
  call.sent = describeForm(form)
  const fields: Record<string, unknown> = {}
  const pictures: unknown[] = []
  for (const [k, v] of form.entries()) {
    if (/^(images?|init_images?|input_images?)(\[\d*\])?$/.test(k)) pictures.push(v)
    else if (k === 'mask' && typeof v !== 'string') fields.mask = v
    else if (typeof v === 'string') fields[k] = v
  }
  if (pictures.length) fields.images = pictures
  return fields
}

async function imageEdits(req: IncomingMessage, res: ServerResponse, body: Buffer, call: ServeCall, client: string): Promise<void> {
  const ask = readPictureAsk(await editFields(req, body, call), 'edit')
  if (!ask.pictures.length) throw new HttpFail(400, 'Send the picture to change as “image” (or several as “image[]”).')
  const p = await pictureRequest(ask, client, call)
  await answerPictures(req, res, await runPictures(res, p.request, p.ask.count, call, p.recipe), { style: 'openai', ask: p.ask, recipe: p.recipe })
}

/**
 * A POST to the base address itself (`/v1`, `/`): apps that take one endpoint URL and add no path. What the body
 * carries says what it is — messages = a chat, a prompt (with or without pictures) = a picture, input + voice = speech,
 * input = embeddings, a recording = what it says.
 */
async function anything(req: IncomingMessage, res: ServerResponse, body: Buffer, call: ServeCall, client: string): Promise<void> {
  call.path = req.url?.split('?')[0] ?? '/'
  if (isMultipart(req)) {
    const form = await readForm(req, body)
    if (form.get('file') instanceof Blob && !form.get('prompt')) return transcriptions(req, res, body, call)
    const ask = readPictureAsk(await editFields(req, body, call))
    const p = await pictureRequest(ask, client, call)
    return answerPictures(req, res, await runPictures(res, p.request, p.ask.count, call, p.recipe), { style: 'any', ask: p.ask, recipe: p.recipe })
  }
  const j = parseJson(body)
  switch (whatBodyAsks(j)) {
    case 'chat':
      return chat(req, res, body, call)
    case 'speech':
      return speech(res, body, call)
    case 'embeddings':
      return embeddings(res, body, call)
    case 'image': {
      call.sent = describeJson(j)
      const p = await pictureRequest(readPictureAsk(j), client, call, a1111Checkpoint)
      return answerPictures(req, res, await runPictures(res, p.request, p.ask.count, call, p.recipe), { style: 'any', ask: p.ask, recipe: p.recipe, body: j })
    }
    default:
      call.sent = describeJson(j)
      throw new HttpFail(404, `Stitch couldn't tell what this POST to ${call.path} asks for. Send a picture request with a "prompt" (or "messages" for a chat) — or use a full path: /v1/images/generations, /v1/images/edits, /sdapi/v1/txt2img, /sdapi/v1/img2img, /v1/chat/completions.`)
  }
}

// ─── Automatic1111's API (what Stable Diffusion apps call) ───────────────────

/** The checkpoint an A1111 app picked (POST /sdapi/v1/options), for this run of Stitch. */
let a1111Checkpoint: string | undefined

const pickTitle = (r: RecipeInfo | undefined): string => (r ? `Stitch picks — ${r.name}` : 'Stitch picks')

function a1111Models(): Record<string, unknown>[] {
  const recipes = listRecipes()
  const auto = autoRecipe('chat', recipes)
  return [a1111Model(pickTitle(auto), SERVE_MODELS.image, auto?.requires[0]?.name), ...recipes.filter(paints).map((r) => a1111Model(r.name, r.id, r.requires[0]?.name))]
}

const FALLBACK_SAMPLERS = ['Euler', 'Euler a', 'DPM++ 2M', 'DPM++ 2M SDE', 'DPM++ SDE', 'DDIM', 'UniPC', 'LCM'].map((label) => ({ value: label, label }))

/** Every sampler / schedule the installed painting models take, as A1111 lists them. */
function optionsOf(key: 'sampler' | 'scheduler'): { value: string; label: string }[] {
  const seen = new Map<string, { value: string; label: string }>()
  for (const r of listRecipes().filter(paints)) for (const o of r.params.find((p) => p.key === key && p.type === 'select')?.options ?? []) if (!seen.has(o.value)) seen.set(o.value, o)
  return [...seen.values()]
}

/** A1111's progress poll, from the renders apps started (the running one's step and live preview). */
function a1111Progress(withImage: boolean): Record<string, unknown> {
  const live = listJobs().filter((j) => j.origin?.type === 'apps' && (j.status === 'queued' || j.status === 'running'))
  const run = live.find((j) => j.status === 'running')
  const step = run?.progress?.max ? run.progress.value / run.progress.max : 0
  const elapsed = run?.startedAt ? (Date.now() - run.startedAt) / 1000 : 0
  return {
    progress: live.length ? Math.min(0.99, step) : 0,
    eta_relative: step > 0.02 ? (elapsed * (1 - step)) / step : 0,
    state: { skipped: false, interrupted: false, stopping_generation: false, job: run?.id ?? '', job_count: live.length, job_timestamp: '0', job_no: 0, sampling_step: run?.progress?.value ?? 0, sampling_steps: run?.progress?.max ?? 0 },
    current_image: withImage && run?.preview ? bareBase64(run.preview) : null,
    textinfo: run?.phase ?? null,
    current_task: run?.id ?? null
  }
}

const EMPTY_LISTS = new Set(['/sdapi/v1/sd-vae', '/sdapi/v1/sd-modules', '/sdapi/v1/loras', '/sdapi/v1/prompt-styles', '/sdapi/v1/hypernetworks', '/sdapi/v1/face-restorers', '/sdapi/v1/realesrgan-models', '/sdapi/v1/script-info', '/sdapi/v1/extensions'])

/** Automatic1111's API (`/sdapi/v1/*`): txt2img / img2img through Stitch's queue, and the lists its apps read first. */
async function answerA1111(req: IncomingMessage, res: ServerResponse, path: string, call: ServeCall, client: string): Promise<boolean> {
  const m = /^(?:\/api)?(?:\/v[01])?(\/sdapi\/v1\/[a-z0-9-]+|\/internal\/ping)\/?$/i.exec(path)
  if (!m) return false
  const p = m[1].toLowerCase()
  call.path = p
  if (req.method === 'GET') {
    if (p === '/internal/ping' || p === '/sdapi/v1/cmd-flags') return json(res, 200, {}), true
    if (p === '/sdapi/v1/sd-models') return json(res, 200, a1111Models()), true
    if (p === '/sdapi/v1/options') return json(res, 200, { sd_model_checkpoint: a1111Checkpoint ?? pickTitle(autoRecipe('chat', listRecipes())), sd_checkpoint_hash: null, sd_vae: 'Automatic', samples_format: 'png', CLIP_stop_at_last_layers: 1, eta_noise_seed_delta: 0 }), true
    if (p === '/sdapi/v1/samplers') {
      const list = optionsOf('sampler')
      return json(res, 200, (list.length ? list : FALLBACK_SAMPLERS).map((o) => ({ name: o.label, aliases: [o.value], options: {} }))), true
    }
    if (p === '/sdapi/v1/schedulers') return json(res, 200, optionsOf('scheduler').map((o) => ({ name: o.value, label: o.label, aliases: null, default_rho: -1, need_inner_model: false }))), true
    if (p === '/sdapi/v1/progress') return json(res, 200, a1111Progress(new URL(req.url ?? '/', 'http://x').searchParams.get('skip_current_image') !== 'true')), true
    if (p === '/sdapi/v1/upscalers') return json(res, 200, [{ name: 'None', model_name: null, model_path: null, model_url: null, scale: 4 }]), true
    if (p === '/sdapi/v1/latent-upscale-modes') return json(res, 200, [{ name: 'Latent' }]), true
    if (p === '/sdapi/v1/embeddings') return json(res, 200, { loaded: {}, skipped: {} }), true
    if (p === '/sdapi/v1/scripts') return json(res, 200, { txt2img: [], img2img: [] }), true
    if (EMPTY_LISTS.has(p)) return json(res, 200, []), true
    throw new HttpFail(404, `Stitch doesn't answer GET ${p}.`)
  }
  if (req.method !== 'POST') throw new HttpFail(405, `Stitch doesn't answer ${req.method} ${p}.`)
  const body = await readBody(req)
  if (p === '/sdapi/v1/txt2img' || p === '/sdapi/v1/img2img') {
    const j = parseJson(body)
    call.sent = describeJson(j)
    const ask = readPictureAsk(j, p === '/sdapi/v1/img2img' ? 'img2img' : 'paint')
    if (p === '/sdapi/v1/img2img' && !ask.pictures.length) throw new HttpFail(422, 'img2img needs a picture in “init_images”.')
    const got = await pictureRequest(ask, client, call, a1111Checkpoint)
    await answerPictures(req, res, await runPictures(res, got.request, got.ask.count, call, got.recipe), { style: 'a1111', ask: got.ask, recipe: got.recipe, body: j })
    return true
  }
  if (p === '/sdapi/v1/options') {
    const j = parseJson(body)
    call.sent = describeJson(j)
    const pick = typeof j.sd_model_checkpoint === 'string' ? j.sd_model_checkpoint.replace(/\s*\[[0-9a-f]{6,}\]$/i, '').trim() : ''
    if (pick) {
      a1111Checkpoint = pick
      note('info', `${client} picked ${pick}`)
    }
    return json(res, 200, null), true
  }
  if (p === '/sdapi/v1/interrupt' || p === '/sdapi/v1/skip') {
    const live = listJobs().filter((x) => x.origin?.type === 'apps' && (x.status === 'queued' || x.status === 'running'))
    await Promise.all(live.map((x) => cancel(x.id).catch(() => undefined)))
    return json(res, 200, {}), true
  }
  if (/^\/sdapi\/v1\/refresh-/.test(p) || p === '/sdapi/v1/unload-checkpoint' || p === '/sdapi/v1/reload-checkpoint') return json(res, 200, null), true
  throw new HttpFail(404, `Stitch doesn't answer POST ${p} — of Automatic1111's API it serves txt2img, img2img, the model / sampler lists, options, progress and interrupt.`)
}

async function sendFile(res: ServerResponse, token: string): Promise<void> {
  const f = files.get(token.replace(/\.[a-z0-9]+$/i, ''))
  if (!f || f.until < Date.now()) throw new HttpFail(404, 'That picture’s link has run out.')
  const buf = await readFile(f.path)
  res.writeHead(200, { 'Content-Type': IMAGE_TYPE[FORMAT[extname(f.path).toLowerCase()] ?? 'png'] ?? 'application/octet-stream', 'Content-Length': buf.length })
  res.end(buf)
}

// ─── Voice ───────────────────────────────────────────────────────────────────

/** A character's voice by name ("voice:Ren", "Ren"), else Stitch's default voice (OpenAI's voice names included). */
function voiceFor(asked: unknown, model: unknown): { voice: CharacterVoice; name: string } {
  const wanted = [asked, model].map((v) => (typeof v === 'string' ? v.trim().replace(/^voice:/i, '') : '')).filter((v) => v && !isAutoName(v, 'voice'))
  for (const w of wanted) {
    const lower = w.toLowerCase()
    const c = db('characters')
      .list()
      .find((x) => x.voice && (x.id === w || x.name.toLowerCase() === lower))
    if (c?.voice) return { voice: c.voice, name: `${c.name}’s voice` }
  }
  return { voice: {}, name: 'Stitch’s voice' }
}

async function speech(res: ServerResponse, body: Buffer, call: ServeCall): Promise<void> {
  const j = parseJson(body)
  call.sent = describeJson(j)
  call.model = typeof j.model === 'string' ? j.model : undefined
  const input = typeof j.input === 'string' ? j.input.trim() : ''
  if (!input) throw new HttpFail(400, '“input” is missing.')
  const v = voiceFor(j.voice, j.model)
  call.ran = v.name
  const out = await speakAudio(input.slice(0, 20000), v.voice)
  res.writeHead(200, { 'Content-Type': out.mime || 'audio/wav', 'Content-Length': out.bytes.length })
  res.end(Buffer.from(out.bytes))
}

async function transcriptions(req: IncomingMessage, res: ServerResponse, body: Buffer, call: ServeCall): Promise<void> {
  if (!isMultipart(req)) throw new HttpFail(400, 'Send the recording as multipart form data (“file”).')
  const form = await readForm(req, body)
  call.sent = describeForm(form)
  const file = form.get('file')
  if (!(file instanceof Blob)) throw new HttpFail(400, '“file” is missing.')
  if (!canTranscribe()) throw new HttpFail(503, 'Stitch’s speech-to-text isn’t set up yet — start a voice chat in Stitch once to download it.')
  const format = String(form.get('response_format') ?? 'json')
  const language = typeof form.get('language') === 'string' ? String(form.get('language')) : undefined
  call.model = typeof form.get('model') === 'string' ? String(form.get('model')) : undefined
  call.ran = 'Parakeet'
  const out = await transcribeAudio(new Uint8Array(await file.arrayBuffer()), file.type || 'audio/wav', { format, language, name: file instanceof File ? file.name : undefined })
  if (format === 'json') return json(res, 200, { text: out.text })
  res.writeHead(200, { 'Content-Type': out.type ?? 'text/plain; charset=utf-8' })
  res.end(out.raw ?? out.text)
}

// ─── Letting go of what it loaded ────────────────────────────────────────────

/** ComfyUIs the server rendered on, and Stitch text models it used, with when. */
const usedComfy = new Map<string, number>()
const usedText = new Map<string, number>()

function useText(bridgeId: string): void {
  usedText.set(bridgeId, Date.now())
}

async function unloadIdle(): Promise<void> {
  const ttl = config().unloadAfter * 60_000
  if (!ttl) return
  const now = Date.now()
  const jobs = listJobs()
  for (const [id, at] of [...usedComfy]) {
    if (now - at < ttl) continue
    // Only when nothing else used that ComfyUI since: Stitch's own renders keep their models warm.
    const last = Math.max(0, ...jobs.filter((j) => j.connectorId === id).map((j) => j.finishedAt ?? j.startedAt ?? j.createdAt))
    if (jobs.some((j) => j.connectorId === id && (j.status === 'queued' || j.status === 'running')) || now - last < ttl) continue
    usedComfy.delete(id)
    await freeOne({ id: `comfy:${id}`, kind: 'comfy', label: id }).catch(() => undefined)
  }
  for (const [id, at] of [...usedText]) {
    if (now - at < ttl) continue
    const connectorId = id.slice(0, id.indexOf('::'))
    const c = db('connectors').get(connectorId)
    usedText.delete(id)
    if (c?.category !== 'llm') continue
    // Stitch's own llama.cpp engine; LM Studio / Ollama models only when a call loaded them (Just-in-Time) — the user's own stay.
    if (c.kind === 'llamacpp' && !llamaHeld() && !modelUses({ kind: 'llamacpp' }) && idleFor({ kind: 'llamacpp' }) >= ttl) stopLlama()
    else if (jitLoaded.has(id) && (c.kind === 'lmstudio' || c.kind === 'ollama') && !modelUses({ connectorId: c.id }) && idleFor({ connectorId: c.id }) >= ttl) {
      jitLoaded.delete(id)
      await ejectModel(id).catch(() => undefined)
    }
  }
}

// ─── The server ──────────────────────────────────────────────────────────────

function corsHeaders(req: IncomingMessage): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': String(req.headers.origin),
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': String(req.headers['access-control-request-headers'] ?? 'Content-Type, Authorization, x-api-key'),
    'Access-Control-Max-Age': '600',
    Vary: 'Origin'
  }
}

async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const t0 = Date.now()
  const path = (req.url ?? '/').split('?')[0].replace(/\/{2,}/g, '/')
  const call: ServeCall = { at: t0, method: req.method ?? 'GET', path, status: 0, ms: 0 }
  const c = config()
  busy++
  changed()
  res.once('close', () => {
    busy = Math.max(0, busy - 1)
    call.status = res.statusCode
    call.ms = Date.now() - t0
    // Picture links and A1111's progress polls (several a second while a render runs) stay out of the log.
    if (call.path !== '/v1/files' && call.path !== '/sdapi/v1/progress') record(call)
  })
  try {
    const peer = req.socket.remoteAddress ?? ''
    if (running?.host === 'lan' && !isPrivateAddress(peer)) throw new HttpFail(403, 'Only devices on this network can use Stitch’s model server.')
    if (req.headers.origin) {
      if (!c.cors) throw new HttpFail(403, 'Web pages can’t use Stitch’s model server (Settings → Model server → Let web pages call it).')
      for (const [k, v] of Object.entries(corsHeaders(req))) res.setHeader(k, v)
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      return void res.end()
    }
    // '/v1/x', '/x' (apps given the address without /v1), '/api/v1/x' and LM Studio's '/api/v0/x'.
    const route = path.replace(/\/+$/, '').replace(/^\/api(?=\/v[01]\/)/, '').replace(/^\/v[01](?=\/|$)/, '') || '/'
    if (route.startsWith('/files/')) {
      call.path = '/v1/files'
      return await sendFile(res, route.slice('/files/'.length))
    }
    const key = keyOf(req)
    if (c.requireKey && !key) throw new HttpFail(401, loadKeys().length ? 'That key isn’t one of Stitch’s — make one in Stitch: Settings → Model server → Keys.' : 'Stitch’s model server needs a key — make one in Stitch: Settings → Model server → Keys.')
    if (key) {
      key.lastUsedAt = Date.now()
      saveKeys()
    }
    const client = clientName(req, key)
    call.client = client
    if (await answerLikeOthers(req, res, path, call)) return
    if (await answerA1111(req, res, path, call, client)) return
    if (req.method === 'GET') {
      if (route === '/' || route === '/health') return json(res, 200, { status: 'ok', server: 'Stitch' })
      if (route === '/models') {
        const list = await serveModels()
        return json(res, 200, { object: 'list', data: list.map((m) => ({ id: m.apiId ?? m.id, object: 'model', created: 0, owned_by: 'stitch', name: m.name, type: m.type, ...(m.type === 'text' && !m.auto ? { state: m.loaded ? 'loaded' : 'not-loaded' } : {}) })) })
      }
      const one = /^\/models\/(.+)$/.exec(route)
      if (one) {
        const id = decodeURIComponent(one[1])
        const m = (await serveModels()).find((x) => x.id === id || x.apiId === id)
        if (!m) throw new HttpFail(404, `Stitch doesn't serve a model called ${id}.`, 'model_not_found')
        return json(res, 200, { id: m.apiId ?? m.id, object: 'model', created: 0, owned_by: 'stitch', name: m.name, type: m.type })
      }
      throw new HttpFail(404, `Stitch doesn't answer GET ${path}.`)
    }
    if (req.method !== 'POST') throw new HttpFail(405, `Stitch doesn't answer ${req.method} ${path}.`)
    const body = await readBody(req)
    switch (route) {
      case '/chat/completions':
        return await chat(req, res, body, call)
      case '/images/generations':
        return await generations(req, res, body, call, client)
      case '/images/edits':
        return await imageEdits(req, res, body, call, client)
      case '/audio/speech':
        return await speech(res, body, call)
      case '/audio/transcriptions':
        return await transcriptions(req, res, body, call)
      case '/embeddings':
        return await embeddings(res, body, call)
      case '/':
        return await anything(req, res, body, call, client)
      default:
        call.sent = body.length ? (/json/i.test(String(req.headers['content-type'])) ? describeJson((() => { try { return parseJson(body) } catch { return {} } })()) : `${bytes(body.length)} of ${req.headers['content-type'] ?? 'data'}`) : undefined
        throw new HttpFail(404, `Stitch doesn't answer POST ${path} — it serves /v1/chat/completions, /v1/images/generations, /v1/images/edits, /v1/audio/speech, /v1/audio/transcriptions, /v1/embeddings, Automatic1111's /sdapi/v1/txt2img and /sdapi/v1/img2img, and a picture or chat request POSTed to /v1 itself.`)
    }
  } catch (err) {
    fail(res, err, call)
  }
}

function stop(): void {
  if (running) note('info', 'Stopped')
  server?.close()
  server?.closeAllConnections?.()
  server = null
  running = null
}

function apply(): void {
  const c = config()
  const key = c.on ? `${c.host}:${c.port}` : ''
  if ((running?.key ?? '') === key && (key === '' || server)) return changed()
  stop()
  error = undefined
  if (!c.on) return changed()
  const s = createServer((req, res) => void onRequest(req, res))
  // Renders take minutes: no idle cut-off while one is being waited for.
  s.requestTimeout = 0
  s.headersTimeout = 60_000
  s.keepAliveTimeout = 5_000
  s.on('error', (err: NodeJS.ErrnoException) => {
    error = err.code === 'EADDRINUSE' ? `Port ${c.port} is in use — another app has it. Pick another port.` : err.message
    note('error', error)
    if (server === s) {
      server = null
      running = null
    }
    changed()
  })
  s.listen(c.port, c.host === 'lan' ? '0.0.0.0' : '127.0.0.1', () => {
    running = { key, port: c.port, host: c.host }
    note('info', `Listening on ${serveStatus().urls.join(', ')}${c.requireKey ? ' · calls need a key' : ' · no key needed'}${c.cors ? ' · web pages allowed' : ''}`)
    changed()
  })
  server = s
}

export function registerServe(): void {
  handle('serve:status', () => serveStatus())
  handle('serve:models', () => serveModels())
  handle('serve:text', () => serveTextModels())
  handle('serve:activity', () => watchActivity())
  handle('serve:newKey', (name) => newKey(name ?? ''))
  handle('serve:dropKey', (id) => {
    dropKey(id)
    return serveStatus()
  })
  handle('serve:eject', async (id) => {
    await ejectModel(id)
    loadedCache = null
    note('info', `Ejected ${id.slice(id.indexOf('::') + 2)}`)
  })
  handle('serve:clearLog', () => {
    calls.length = 0
    changed()
  })
  apply()
  onSettingsChanged(() => apply())
  setInterval(() => void unloadIdle(), 60_000).unref()
  listenToEngines()
  // Once things have settled (the GGUF look takes a moment), even with the page closed: a text model that's gone moves
  // onto one that's there, so a chat doesn't find out by failing.
  setTimeout(() => void freshLists().catch(() => undefined), 20_000).unref()
}

/** Models coming and going, in the server's log and at once in what it says is loaded. */
function listenToEngines(): void {
  let was: { state: string; model?: string; error?: string } = { state: llamaState().state, model: llamaState().modelId }
  let since = 0
  onLlamaStatus((s) => {
    if (s.state === was.state && s.modelId === was.model && s.error === was.error) return
    const name = s.modelId ?? was.model ?? 'the model'
    if (s.state === 'starting' && was.state !== 'starting') {
      since = Date.now()
      note('info', `[${name}] Loading it with ${s.ctx ? sizeLabel(s.ctx) : 'its default'} context`)
    } else if (s.state === 'running' && was.state !== 'running') {
      const on = (s.placement?.devices ?? []).filter((d) => d.model > 0 && d.label !== 'RAM').map((d) => d.label.replace(/^This PC · /, ''))
      note('info', `[${name}] Model loaded${since ? ` in ${((Date.now() - since) / 1000).toFixed(1)} s` : ''}${s.ctx ? ` · ${sizeLabel(s.ctx)} context` : ''}${on.length ? ` · ${on.join(', ')}` : ''}`)
    } else if (s.state === 'error' && s.error && s.error !== was.error) note('error', `[${name}] ${s.error}`)
    else if (s.state === 'stopped' && (was.state === 'running' || was.state === 'starting')) note('info', `[${name}] ${was.state === 'running' ? 'Unloaded' : 'Loading stopped'}`)
    was = { state: s.state, model: s.modelId, error: s.error }
  })
  onLmStudioLoadState((s) => {
    loadedCache = null
    if (s.state === 'loading') note('info', `[${s.model}] Loading it in LM Studio${s.target?.contextLength ? ` with ${sizeLabel(s.target.contextLength)} context` : ''}`)
    else if (s.state === 'loaded') note('info', `[${s.model}] Model loaded in LM Studio`)
    else if (s.state === 'unloaded') note('info', `[${s.model}] Unloaded from LM Studio`)
    else if (s.state === 'error' && s.error) note('error', `[${s.model}] ${s.error}`)
  })
  // What the engine says while it answers an app (LM Studio's [DEBUG] lines); Stitch's own chats stay out of this log.
  setLlamaLineHook((line) => {
    if (busy && running && ENGINE_LINE.test(line)) note('debug', line.replace(/^[\d.]+ [A-Z] /, '').trim())
  })
}

const ENGINE_LINE = /launch_slot_|new prompt, n_ctx_slot|prompt processing (progress|done)|print_timing|prompt eval time|(^|\s)eval time =|total time =|slot +release|all slots are idle/

export function shutdownServe(): void {
  if (saveTimer) saveKeys(true)
  stop()
}
