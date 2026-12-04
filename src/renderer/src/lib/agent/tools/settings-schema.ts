// What `update_settings` may change: every `AppSettings` key (`@shared/types`) with its type and a one-line
// meaning, plus three settings that live elsewhere (`updates.channel` → update:setChannel, `sound` → this device's
// microphone / speaker, `chub.nsfw` → chub:setNsfw), and two get_settings reads but other tools change (`voiceChat`,
// `chatModels`: `via`). Validation, flattening and the changes that need the user's clear yes first (network exposure,
// other PCs, updates, folders / programs Stitch runs, safety filters).
import { rgbToHex } from '@shared/theme'

type Leaf = 'string' | 'number' | 'boolean' | 'hex' | 'path' | 'array' | 'any'

export interface Field {
  /** Leaf type, an enum, or 'object' (fixed `keys`, or free keys whose values are `values`). */
  t: Leaf | 'object' | readonly (string | number)[]
  hint?: string
  keys?: Record<string, Field>
  values?: Field
  min?: number
  max?: number
  /** May be cleared (null / ''). */
  opt?: true
  /** Not in AppSettings: read and written through its own channel. */
  virtual?: true
  /** Read here, changed only with this tool (update_settings says so). */
  via?: string
}

const B: Field = { t: 'boolean' }
const N = (min?: number, max?: number, hint?: string): Field => ({ t: 'number', min, max, hint })
const S = (hint?: string): Field => ({ t: 'string', hint })
const E = (values: readonly (string | number)[], hint?: string): Field => ({ t: values, hint })
const O = (hint: string, keys: Record<string, Field>, extra: Partial<Field> = {}): Field => ({ t: 'object', hint, keys, ...extra })

const WORKLOAD: Field = { t: 'any', hint: "'auto', a GPU index of this PC, or { node, gpu } on a linked PC" }

export const SCHEMA: Record<string, Field> = {
  userName: S('The user’s name (profile).'),
  memory: O('Memory in every chat (Settings → Memory): enabled = saved memories go with every chat and the assistant may save new ones (the memory tool); pastChats = a new chat starts knowing the other recent conversations.', { enabled: B, pastChats: B }),
  persona: O('The user’s profile persona: personality, appearance (how they look, in words, for image models), avatarAssetId (an image asset id; "" clears).', {
    personality: S(),
    appearance: S(),
    avatarAssetId: { t: 'string', opt: true }
  }),
  defaultLlm: O('Default text model for chat, stories and prompt writing: { connectorId, model } (see list_text_models; set_chat_model with target "default" does this).', { connectorId: S(), model: S() }, { opt: true }),
  defaultVoice: O('Default voice provider: { connectorId } of a voice connector (unset = Stitch Voice, local).', { connectorId: S() }, { opt: true }),
  theme: O('Look: background { type gradient|image|video|web|scene|none|desktop (see-through: Windows 11 frosts the desktop behind Stitch; material acrylic|mica), dim 0–1, blur px, audio }, accentMode auto (from the background) | manual, accent / accent2 / tint (#rrggbb), glass 0.2–0.95 panel opacity (-1 auto), glassBlur px (-1 auto), buttonOpacity 0.2–1 (1 = solid buttons; lower makes buttons and controls see-through). set_theme is easier.', {
    background: O('The app background.', {
      type: E(['gradient', 'image', 'video', 'web', 'scene', 'none', 'desktop']),
      material: { ...E(['acrylic', 'mica']), opt: true },
      path: { t: 'path', opt: true },
      wallpaperId: { t: 'string', opt: true },
      preview: { t: 'string', opt: true },
      scheme: { t: 'string', opt: true },
      dim: N(0, 1, '0 untouched → 1 black'),
      blur: N(0, 60, 'px'),
      audio: B
    }),
    accentMode: E(['auto', 'manual']),
    accent: { t: 'hex' },
    accent2: { t: 'hex' },
    tint: { t: 'hex' },
    glass: N(-1, 0.95),
    glassBlur: N(-1, 60),
    buttonOpacity: N(0.2, 1, '1 = solid, lower = see-through buttons')
  }),
  agents: O(
    'Agent engines (Settings → Agents): dsh = DeepSeek Harness { enabled (off: it never runs; agents use Stitch’s own engine), autoStart (start it with Stitch) }, hermes = Hermes Agent { enabled }, codex = Codex (the user’s ChatGPT plan) { enabled }, gemini = Gemini CLI (their Google account) { enabled }, workspace (the workspace id new chats work in; "" = none — the workspace tool’s set_default does this), resume (default on: agent tasks Stitch’s quitting interrupted carry on when it starts again), subagents.maxParallel (subagents at once; 0 = auto by memory), autoCompact (compact chats when the context is this full, 0–1; default 1 = when it’s full — the next reply wouldn’t fit; 0 = never).',
    {
      dsh: O('DeepSeek Harness.', { enabled: B, autoStart: B }),
      hermes: O('Hermes Agent.', { enabled: B }),
      codex: O('Codex.', { enabled: B }),
      gemini: O('Gemini CLI.', { enabled: B }),
      workspace: { t: 'string', opt: true },
      resume: B,
      subagents: O('Subagents (spawn_subagents).', { maxParallel: N(0, 8, '0 = auto: as many as memory and the model’s parallel slots allow') }),
      autoCompact: N(0, 1, 'chats compact themselves when the context is this full (1 = when it’s full, the default; 0.85 = 85%; 0 = never)')
    }
  ),
  web: O('Web search for text models (bundled SearXNG): enabled, safeSearch 0 off | 1 moderate | 2 strict, maxResults per search.', {
    enabled: B,
    safeSearch: E([0, 1, 2]),
    maxResults: N(1, 20)
  }),
  imageGen: O(
    'Image models per kind of picture (Settings → Images): chat (what chats / agents make when they name no model), edits (the app’s image editor — Qwen Image Edit unless set), portraits, sheets (character sheets), locations (location sheets), director (the video Studio Director’s keyframes and reference sheets, unless a production picks its own), covers (story covers), artwork (song artwork), avatar. Each is { recipeId (an image model id from list_image_models; "" = Automatic), params { model (checkpoint file), loras [{ name, strength }], sampler, scheduler, steps, cfg, seed, quality, width, height, hires, hiresScale, hiresUpscaler, hiresDenoise, hiresSteps, refine… — recipe_params lists a model’s keys; null clears one } }.',
    Object.fromEntries(['chat', 'edits', 'portraits', 'sheets', 'locations', 'director', 'covers', 'artwork', 'avatar'].map((k) => [k, O('Model + settings.', { recipeId: { t: 'string', opt: true }, params: { t: 'object', values: { t: 'any' }, opt: true } })]))
  ),
  backups: O('Restore points (Settings → Backups; restore_points does the rest): auto = make one before agents change things (default on), keepDays = how long agent points stay (1–90, default 7), maxGb = the space they may use (0.2–50, default 2).', { auto: { t: 'boolean', opt: true }, keepDays: { t: 'number', min: 1, max: 90, opt: true }, maxGb: { t: 'number', min: 0.2, max: 50, opt: true } }),
  trash: O('The Trash (/trash; the trash tool does the rest): keepDays = days deleted things wait before they go for good (0 = until the Trash is emptied; default 30). Model files never go there.', { keepDays: { t: 'number', min: 0, max: 365, opt: true } }),
  radio: O('Free radio (music studio → Radio): downloadDir = the folder downloaded tracks are saved in (an absolute path on this PC; empty = the library folder).', { downloadDir: { t: 'string', opt: true } }),
  automation: O(
    'Create-with-AI flows (models placed automatically): text / images / voice hardware ("auto", "cpu", or a device key such as "local:0" = GPU 0 of this PC), makeRoom (unload idle models when memory is short), unloadUserModels (also unload LM Studio / Ollama models without asking), preferLoaded, showPlan (show the plan and wait), music (plan music generation too).',
    { text: S(), images: S(), voice: S(), makeRoom: B, unloadUserModels: B, preferLoaded: B, showPlan: B, music: B }
  ),
  gpu: O('GPU layout (Settings → GPUs): enabled (GPU indices Stitch may use), assign { image, video, audio, voice, 3d } → which GPU runs each, managed (Stitch runs its own ComfyUI per GPU), remote (linked PCs’ GPUs in the pool), videoSplit ("auto" = a video clip borrows this PC’s other GPUs while they’re free and runs on whatever measured fastest here — the GPUs together or the fastest one alone; "off" = one GPU a clip), borrowGb (a graphics card that shares the PC’s memory — Ryzen AI graphics: how many GB it may borrow from the PC on top of what’s set aside for it, so models can use more than its own memory; 0 = its own only, null = automatic; Windows and other programs have that much less while models use it), keepOnCard (such a card with a lot set aside: ComfyUI takes the card’s own memory in one go when a render starts, so models stay on the card — AMD’s runtime otherwise gives one program only part of it; on by default where Stitch measured that it works, false = off). Applied at once — ComfyUI may restart.', {
    enabled: { t: 'array' },
    assign: O('Which GPU runs each workload.', { image: WORKLOAD, video: WORKLOAD, audio: WORKLOAD, voice: WORKLOAD, '3d': WORKLOAD }),
    managed: B,
    remote: { t: 'array', opt: true },
    videoSplit: { t: ['auto', 'off'], opt: true },
    borrowGb: { t: 'number', min: 0, max: 512, opt: true },
    keepOnCard: { t: 'boolean', opt: true }
  }),
  comfyAutoLaunch: { t: 'boolean', hint: 'Start Stitch-managed ComfyUI when Stitch opens.' },
  voiceStudio: O('VoiceStudio in the Voice studio (voice_studio does the rest): dir = where its engine files go (unset = ~/.stitch/voicestudio; a change applies to the next install), stopAfter = idle minutes before its backend stops and frees the GPU (0 = never, default 20), skills = its AI features on / off by id (dub_translation, cinematic_translation, slot_fitting, glossary_extract, direction_parse, dictation_refinement; false = off, unset = on; they run on the text model Stitch uses — the Skills page shows them).', { dir: { t: 'string', opt: true }, stopAfter: { t: 'number', min: 0, max: 1440, opt: true }, skills: { t: 'object', values: { t: 'boolean' }, opt: true } }),
  craft: O('The Studio’s editing engines (ArtCraft’s FilmCraft and EffectCraft, Settings → Updates → Studio engines): autoUpdate = keep them up to date from their GitHub releases (checksum-verified and smoke-tested first; default on).', { autoUpdate: { t: 'boolean', opt: true } }),
  comfyManager: { t: 'boolean', hint: 'ComfyUI Manager (custom nodes from ComfyUI’s own menu, extension installs) in the ComfyUIs Stitch starts; unset = as Stability Matrix launches it. Takes effect when ComfyUI restarts.' },
  strata: O('Strata, the big local model (Settings → Text engine → Strata; the strata tool does the rest): dir = the Strata folder in use, model = the installed model to start (config tag), startOnUse (a chat that picks it starts it; default on), giveWay (unload while idle when renders / other text engines need its GPUs; default on), idleUnload (minutes, 0 = never), reserveGb (VRAM left free per GPU when Stitch starts it; from its next start), keepRunning (stays up when Stitch quits).', {
    dir: { t: 'string', opt: true },
    model: { t: 'string', opt: true },
    startOnUse: B,
    giveWay: B,
    idleUnload: N(0, 1440),
    reserveGb: N(0, 12),
    keepRunning: B
  }, { opt: true }),
  llama: O('Stitch’s llama.cpp text engine (Settings → Text engine): model (GGUF file name), ctx (tokens), autoStart, autoLoad (load other GGUFs on request), idleUnload (minutes, 0 = never), strategy, gpuLayers, kvType, flashAttn, kvOffload, guardrail, flavor, autoUpdate… Apply on the next model load.', {
    model: { t: 'string', opt: true },
    ctx: N(512, 1048576),
    devices: { t: 'array' },
    split: { t: 'object', values: { t: 'number' }, opt: true },
    port: N(1024, 65535),
    autoStart: B,
    strategy: E(['auto', 'priority', 'even', 'tensor', 'manual']),
    order: { t: 'array', opt: true },
    off: { t: 'array', opt: true },
    gpuLayers: { t: 'any', hint: "'auto', 'all' or a number of layers" },
    dedicatedOnly: B,
    fitMargin: N(0, 16384, 'MiB kept free per GPU'),
    kvOffload: B,
    flashAttn: E(['auto', 'on', 'off']),
    kvType: E(['f16', 'q8_0', 'q4_0']),
    mlock: B,
    moeCpu: N(-1, 1000),
    guardrail: E(['strict', 'balanced', 'relaxed', 'off']),
    autoLoad: B,
    idleUnload: N(0, 1440),
    flavor: E(['auto', 'cuda12', 'cuda13', 'vulkan', 'rocm', 'cpu']),
    autoUpdate: B
  }),
  libraryDir: { t: 'path', hint: 'Folder where renders, voice lines, imports and exports are saved.' },
  modelsDir: { t: 'path', opt: true, hint: 'Extra models folder (Stability Matrix / ComfyUI layout) handed to ComfyUI.' },
  extraModelDirs: { t: 'array', opt: true, hint: 'More model folders handed to ComfyUI.' },
  comfyDir: { t: 'path', opt: true, hint: 'The ComfyUI install Stitch launches.' },
  ffmpegPath: { t: 'path', opt: true, hint: 'ffmpeg.exe used for video posters, Studio export and music tools.' },
  civitai: O('Civitai browsing: hideNsfw.', { hideNsfw: B }),
  stories: O('NSFW pictures: nsfwThumbs blur (default) | show — everything labelled NSFW, everywhere in Stitch: stories tagged NSFW (or with adult tags) and their covers, stills and clips, characters from them or from NSFW Chub cards and their pictures, Chub cards, Civitai pictures, mature wallpapers — in lists, the job queue, chats, viewers and avatars; inside a story (or a character’s page) its own pictures always show. Tag a story with set_story_nsfw.', {
    nsfwThumbs: E(['blur', 'show'])
  }),
  updates: O('App updates: autoDownload; channel stable (public releases) | dev (the private source repo).', {
    autoDownload: B,
    channel: { t: ['stable', 'dev'], virtual: true }
  }),
  remote: O('Phone remote (Settings → Phone): enabled, port, background (keep running in the tray while phones are allowed), direct (this PC’s own Wi-Fi for phones, linked PCs and lending devices: off | auto = while the PC has no internet | on), shareDirect (linked PCs and lending devices remember it and join it when they have no other network; default on), anywhere { mode off | cloudflare | tailscale | custom, customUrl }.', {
    enabled: B,
    port: N(1024, 65535),
    background: B,
    direct: E(['off', 'auto', 'on']),
    shareDirect: B,
    anywhere: O('Access from anywhere.', { mode: E(['off', 'cloudflare', 'tailscale', 'custom']), customUrl: { t: 'string', opt: true } })
  }),
  cluster: O('Multi-PC compute (Settings → Computers): role main (uses linked PCs) | node (lends this PC’s GPUs), name, share (GPU indices a main may use).', {
    role: E(['main', 'node']),
    name: { t: 'string', opt: true },
    share: { t: 'array', opt: true }
  }),
  onboardingDone: { t: 'boolean', hint: 'The first-run welcome is finished (false shows it again).' },
  sound: O('This device’s microphone and speaker (by name, or "default") — voice chat, recordings and everything that plays.', { microphone: S(), speaker: S() }, { virtual: true }),
  chub: O('Chub.ai: nsfw (show NSFW cards; the account’s own setting still applies).', { nsfw: B }, { virtual: true }),
  voiceChat: O(
    'Voice chat: voice = the voice it speaks with ({ key, engine kokoro | pocket | qwen3 | elevenlabs, voice, name }; unset = the default voice), patience = how long it waits through pauses (quick | normal | patient), mode = turns (natural turns) | micro (experimental micro-turns), elevenModel = the ElevenLabs model its ElevenLabs voices speak with, reactions = react while the user talks (mm-hm, laughs, a cut-in now and then). Change them with set_voice_chat_voice, not here.',
    { voice: { t: 'any', opt: true }, patience: { t: 'any', opt: true }, mode: { t: 'any', opt: true }, elevenModel: { t: 'any', opt: true }, reactions: { t: 'any', opt: true } },
    { via: 'set_voice_chat_voice' }
  ),
  chatModels: {
    t: 'object',
    hint: 'Token limits per text model, for chat and voice chat alike: "<connectorId>::<model>" → { contextLength (tokens to load the model with on LM Studio / Ollama / llama.cpp), maxTokens (longest reply) }, null = Auto. Change them with chat_context { action: "limits" }, not here.',
    values: O('Context length and longest reply.', { contextLength: { t: 'number', opt: true }, maxTokens: { t: 'number', opt: true } }),
    via: 'chat_context { action: "limits" }'
  }
}

export const SECTIONS = Object.keys(SCHEMA)

// ─── paths ───────────────────────────────────────────────────────────────────

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj
  for (const k of path.split('.')) {
    if (!isPlainObject(cur)) return undefined
    cur = cur[k]
  }
  return cur
}

export function fieldAt(path: string): Field | undefined {
  const parts = path.split('.')
  let f: Field | undefined = SCHEMA[parts[0]]
  for (const k of parts.slice(1)) f = f?.keys?.[k] ?? f?.values
  return f
}

/** `{ "theme.accent": "#f80" }` → `{ theme: { accent: "#f80" } }` (keys with dots expand, nested ones merge). */
export function expandDots(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(patch)) {
    const value = isPlainObject(raw) ? expandDots(raw) : raw
    const parts = key.split('.').filter(Boolean)
    let cur = out
    parts.forEach((p, i) => {
      if (i === parts.length - 1) cur[p] = isPlainObject(cur[p]) && isPlainObject(value) ? { ...(cur[p] as object), ...value } : value
      else cur = (cur[p] = isPlainObject(cur[p]) ? cur[p] : {}) as Record<string, unknown>
    })
  }
  return out
}

/** The patch's leaves (what it sets), by dot path. Objects the schema treats as one value stay whole. */
export function leaves(patch: Record<string, unknown>, prefix = ''): { path: string; value: unknown }[] {
  const out: { path: string; value: unknown }[] = []
  for (const [k, v] of Object.entries(patch)) {
    const path = prefix ? `${prefix}.${k}` : k
    const f = fieldAt(path)
    if (isPlainObject(v) && f?.t === 'object') out.push(...leaves(v, path))
    else out.push({ path, value: v })
  }
  return out
}

// ─── values ──────────────────────────────────────────────────────────────────

/** A CSS colour (#rgb, #rrggbb, a name, rgb()) as #rrggbb. */
export function toHex(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  if (/^#?[0-9a-f]{6}$/i.test(s)) return `#${s.replace('#', '').toLowerCase()}`
  if (/^#?[0-9a-f]{3}$/i.test(s)) return `#${[...s.replace('#', '').toLowerCase()].map((c) => c + c).join('')}`
  if (typeof document === 'undefined') return undefined
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return undefined
  const probe = '#010203'
  ctx.fillStyle = probe
  ctx.fillStyle = s
  const out = String(ctx.fillStyle)
  if (out === probe) return undefined
  if (/^#[0-9a-f]{6}$/i.test(out)) return out.toLowerCase()
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(out)
  return m ? rgbToHex({ r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) }) : undefined
}

function coerce(f: Field, v: unknown): { value?: unknown; error?: string } {
  if ((v === null || v === '') && f.opt) return { value: v === null ? null : '' }
  if (Array.isArray(f.t)) {
    const hit = f.t.find((x) => x === v || String(x) === String(v))
    return hit === undefined ? { error: `must be one of ${f.t.map((x) => JSON.stringify(x)).join(', ')}` } : { value: hit }
  }
  switch (f.t) {
    case 'boolean':
      if (typeof v === 'boolean') return { value: v }
      if (v === 'true' || v === 'false') return { value: v === 'true' }
      return { error: 'must be true or false' }
    case 'number': {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
      if (!Number.isFinite(n)) return { error: 'must be a number' }
      if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) return { error: `must be between ${f.min ?? '−∞'} and ${f.max ?? '∞'}` }
      return { value: n }
    }
    case 'hex': {
      const hex = toHex(v)
      return hex ? { value: hex } : { error: 'must be a colour such as #ff8800' }
    }
    case 'path':
      if (typeof v !== 'string') return { error: 'must be a folder or file path' }
      if (v && !/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(v)) return { error: 'must be an absolute path' }
      return { value: v }
    case 'string':
      return typeof v === 'string' ? { value: v } : { error: 'must be text' }
    case 'array':
      return Array.isArray(v) ? { value: v } : { error: 'must be a list' }
    default:
      return { value: v }
  }
}

/** Check a patch against the schema; returns the patch with values coerced (numbers, booleans, colours) or the problems. */
export function validate(patch: Record<string, unknown>, prefix = '', fields: Record<string, Field> = SCHEMA): { patch: Record<string, unknown>; errors: string[] } {
  const out: Record<string, unknown> = {}
  const errors: string[] = []
  for (const [k, v] of Object.entries(patch)) {
    const path = prefix ? `${prefix}.${k}` : k
    const f = fields[k]
    if (!f) {
      errors.push(prefix ? `"${path}" isn’t a setting (${prefix} has: ${Object.keys(fields).join(', ')})` : `"${k}" isn’t a settings section (sections: ${SECTIONS.join(', ')})`)
      continue
    }
    if (f.via) {
      errors.push(`"${path}" is changed with ${f.via}, not update_settings`)
      continue
    }
    if (f.t === 'object') {
      if (v === null && f.opt) {
        out[k] = null
        continue
      }
      if (!isPlainObject(v)) {
        errors.push(`"${path}" must be an object${f.keys ? ` with ${Object.keys(f.keys).join(', ')}` : ''}`)
        continue
      }
      if (f.keys) {
        const r = validate(v, path, f.keys)
        errors.push(...r.errors)
        out[k] = r.patch
      } else {
        const inner: Record<string, unknown> = {}
        for (const [ik, iv] of Object.entries(v)) {
          const c = f.values ? coerce(f.values, iv) : { value: iv }
          if (c.error) errors.push(`"${path}.${ik}" ${c.error}`)
          else inner[ik] = c.value
        }
        out[k] = inner
      }
      continue
    }
    const c = coerce(f, v)
    if (c.error) errors.push(`"${path}" ${c.error}`)
    else out[k] = c.value
  }
  return { patch: out, errors }
}

// ─── changes that need a yes ─────────────────────────────────────────────────

interface Risk {
  path: string
  why: string
  /** Only when the new value is risky (default: any change). */
  when?: (after: unknown, before: unknown) => boolean
}

const RISKS: Risk[] = [
  { path: 'remote', why: 'controls whether phones — or, with "anywhere", the internet — can reach this PC' },
  { path: 'cluster', why: 'links this PC with other PCs (lends or borrows GPUs)' },
  { path: 'updates', why: 'changes how and from where Stitch updates itself' },
  { path: 'libraryDir', why: 'moves where Stitch saves everything' },
  { path: 'comfyDir', why: 'changes which ComfyUI program Stitch runs' },
  { path: 'ffmpegPath', why: 'changes which program Stitch runs for video and audio' },
  { path: 'modelsDir', why: 'changes the model folders ComfyUI loads from' },
  { path: 'extraModelDirs', why: 'changes the model folders ComfyUI loads from' },
  { path: 'web.safeSearch', why: 'turns web safe search down', when: (a, b) => Number(a) < Number(b ?? 1) },
  { path: 'civitai.hideNsfw', why: 'shows NSFW models on Civitai', when: (a) => a === false },
  { path: 'stories.nsfwThumbs', why: 'shows every NSFW-labelled picture in Stitch unblurred', when: (a) => a === 'show' },
  { path: 'chub.nsfw', why: 'shows NSFW cards on Chub.ai', when: (a) => a === true },
  { path: 'llama.guardrail', why: 'lets the text engine load models too big for this PC (it can freeze)', when: (a) => a === 'off' },
  { path: 'automation.unloadUserModels', why: 'unloads the user’s own LM Studio / Ollama models without asking', when: (a) => a === true }
]

/** Why these changes need the user's clear yes (empty = none do). */
export function risksOf(changes: { path: string; before: unknown; after: unknown }[]): string[] {
  const why = new Set<string>()
  for (const c of changes) {
    for (const r of RISKS) {
      if ((c.path === r.path || c.path.startsWith(`${r.path}.`)) && (!r.when || r.when(c.after, c.before))) why.add(`${c.path}: ${r.why}`)
    }
  }
  return [...why]
}

// ─── reading ─────────────────────────────────────────────────────────────────

const SECRET_KEY = /(token|secret|password|passphrase|api[-_]?key|apikey|credential|cookie|^auth)/i

/** Settings as the model reads them: no secret-looking keys, no credentials in URLs, long strings cut. */
export function redact(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') {
    const s = v.replace(/^(https?:\/\/)[^/@\s]+@/i, '$1')
    return s.length > 240 ? `${s.slice(0, 120)}… (${s.length} chars)` : s
  }
  if (Array.isArray(v)) return v.slice(0, 40).map((x) => redact(x, depth + 1))
  if (!isPlainObject(v) || depth > 6) return v
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) if (!SECRET_KEY.test(k)) out[k] = redact(x, depth + 1)
  return out
}

/** One line per section, for the model. */
export function sectionHints(): Record<string, string> {
  return Object.fromEntries(Object.entries(SCHEMA).map(([k, f]) => [k, f.hint ?? '']))
}
