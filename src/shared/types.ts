// Domain types shared by the main process and the renderer.
import type { LlmLoadOptions, LlmParamKey, LlmReasoning, LlmSamplers, ThinkingEffort } from './llm-params'
import type { AutomationSettings } from './flows'
import type { StrataSettings } from './strata'

export type ID = string

// ─── Settings ────────────────────────────────────────────────────────────────

/** 'desktop' = see-through: Windows 11 draws its frosted material behind Stitch (`material`); elsewhere the desktop wallpaper (`preview`) stands in. */
export type BackgroundType = 'gradient' | 'image' | 'video' | 'web' | 'scene' | 'none' | 'desktop'

export interface BackgroundSettings {
  type: BackgroundType
  /** Absolute path for image/video backgrounds, or the web entry file. */
  path?: string
  /** Wallpaper Engine workshop id when imported from Wallpaper Engine. */
  wallpaperId?: string
  /** Preview image (used to pick accents for web/scene wallpapers). */
  preview?: string
  /** The wallpaper author's scheme colour, #rrggbb. */
  scheme?: string
  /** 0 → untouched, 1 → fully black. */
  dim: number
  /** Blur in px applied behind content. */
  blur: number
  /** Audio-reactive wallpapers may listen to what's playing on this PC (default on). */
  audio?: boolean
  /** The see-through theme's material: acrylic = whatever is behind the window, frosted (default); mica = the desktop wallpaper's colours, calmer. */
  material?: 'acrylic' | 'mica'
}

export interface ThemeSettings {
  background: BackgroundSettings
  accentMode: 'auto' | 'manual'
  /** Primary accent, #rrggbb. */
  accent: string
  /** Secondary accent for gradients, #rrggbb. */
  accent2: string
  /** Colour the app surfaces are tinted towards, #rrggbb. */
  tint: string
  /** Panel opacity 0.2–0.95 (-1 = automatic). Lower lets the wallpaper show through more. */
  glass?: number
  /** Backdrop blur behind panels, px (-1 = automatic). */
  glassBlur?: number
  /** How solid buttons and other clay controls are, 0.2–1 (unset = 1, solid). Lower turns them into frosted glass. */
  buttonOpacity?: number
}

/** A workload that can be pinned to a GPU. */
export type GpuWorkload = 'image' | 'video' | 'audio' | 'voice' | '3d'

/** A GPU on a linked node PC (Settings → Computers). */
export interface NodeGpu {
  /** The node's PC id. */
  node: string
  /** nvidia-smi index on that PC. */
  gpu: number
}

/** Where a workload runs: a local GPU index, a GPU on a linked PC, or 'auto'. */
export type GpuTarget = number | NodeGpu | 'auto'

export interface GpuSettings {
  /** nvidia-smi indices Stitch may use. Empty = let ComfyUI decide (single instance). */
  enabled: number[]
  /** Which GPU runs each workload; 'auto' balances across all enabled GPUs (voice's 'auto' stays on this PC; it runs on a linked PC only when pinned there — cluster/voice-remote.ts). */
  assign: Record<GpuWorkload, GpuTarget>
  /** true: Stitch launches its own ComfyUI per GPU. false: use a ComfyUI you already run. */
  managed: boolean
  /** GPUs on linked PCs that join the pool (auto-balancing and pinning). */
  remote?: NodeGpu[]
  /**
   * A video clip may use this PC's other GPUs while they're free (default 'auto'; 'off' = one GPU a clip): the
   * ComfyUI that renders it sees them and Stitch's split node gives each GPU the share that finishes soonest — the
   * fastest GPU alone when the others would only slow it down (a slower card, a narrow PCIe slot).
   */
  videoSplit?: 'auto' | 'off'
  /**
   * A graphics card that shares the PC's memory (Ryzen AI graphics): how many GB it may borrow from the PC on top of
   * what's set aside for it — models then use up to its own memory + this (`@shared/gpus borrowFor`). Unset = none
   * for a card with 12 GB or more of its own; a smaller share is left to the engines' drivers.
   */
  borrowGb?: number | null
  /**
   * Such a card with a lot set aside: Stitch's ComfyUI takes the card's own memory in two big blocks before a render,
   * so its models stay there (AMD's runtime otherwise gives one program only part of it — `@shared/gpus TorchRoomCheck`).
   * Unset = on wherever the check found it works; false = off (ComfyUI keeps to what a program gets by itself).
   */
  keepOnCard?: boolean
}

export interface AppSettings {
  /** Where generated media, imports and exports are written. */
  libraryDir: string
  gpu: GpuSettings
  /** Optional models folder the user picked. Scanned by Stitch and handed to ComfyUI. */
  modelsDir?: string
  /** More model folders the user installed into (Download → "Choose folder"). Scanned and handed to ComfyUI too. */
  extraModelDirs?: string[]
  /** Path to a ComfyUI install (auto-detected from Stability Matrix). */
  comfyDir?: string
  /** Launch managed ComfyUI instances when Stitch starts. */
  comfyAutoLaunch: boolean
  /** ComfyUI Manager (custom nodes from ComfyUI's own menu) in the ComfyUIs Stitch starts: unset = on for Stitch's own ComfyUI, as Stability Matrix launches it for theirs. */
  comfyManager?: boolean
  /** ComfyUI built into Stitch (`@shared/comfy-engine`): where it lives, which ComfyUI runs, start / update / other apps. */
  comfyEngine?: import('./comfy-engine').ComfyEngineSettings
  /** Stitch's model server for other apps (`@shared/serve`, Settings → Model server): off until turned on. */
  serve?: import('./serve').ServeSettings
  /** ArtCraft's engines (FilmCraft, EffectCraft) behind the Studio: keep them up to date from their releases (default on). */
  craft?: { autoUpdate?: boolean }
  /**
   * VoiceStudio in the Voice studio (`@shared/voicestudio`): `dir` = where its engine files go (unset = `~/.stitch/
   * voicestudio`, shared by every Stitch profile on this PC), `stopAfter` = minutes without use before its backend
   * stops and frees the GPU (default 20, 0 = never).
   */
  /** VoiceStudio: its engine folder, the idle stop (minutes), and its AI features on / off (`@shared/voicestudio VOICESTUDIO_SKILLS`, Skills page; unset = on). */
  voiceStudio?: { dir?: string; stopAfter?: number; skills?: Record<string, boolean> }
  /**
   * The open-source studio apps (`@shared/studio-apps`, Studio → Apps): their folder on this PC (default
   * ~/.stitch/studio-apps), whether they keep themselves current (default on), the idle stop (minutes, default 20).
   */
  studioApps?: { dir?: string; autoUpdate?: boolean; stopAfter?: number }
  /**
   * Picture checks (`@shared/inspect`, `lib/inspect.ts`): the model that looks at every picture and clip before it's
   * used (one that can see; unset = the Director's own model when it can, else the first model that can), and how
   * hard it thinks.
   */
  inspect?: { llm?: { connectorId: ID; model: string } | null; effort?: import('./llm-params').ThinkingEffort }
  ffmpegPath?: string
  theme: ThemeSettings
  /** Default text model used across the app (story, agent, card generation). */
  defaultLlm?: { connectorId: ID; model: string }
  /**
   * The text model last picked in a place with a picker of its own (`lib/llm.ts TextArea`: chats, stories, the story
   * composer, the System Director): new things there start on it, and the place's things without a model of their own
   * follow it. null / unset = follow `defaultLlm` (Settings → Model server, the main one).
   */
  areaLlm?: Partial<Record<'chat' | 'stories' | 'composer' | 'system' | 'canvas', { connectorId: ID; model: string } | null>>
  defaultVoice?: { connectorId: ID }
  /**
   * Voice chat: `voice` = the voice it speaks with (picked in the voice chat window; unset = the default voice);
   * `patience` = how long it waits through your pauses before answering (unset = normal); `mode` = natural turns (unset)
   * or the experimental micro-turn loop; `elevenModel` = the ElevenLabs model it speaks with (unset = Eleven v4 Turbo
   * when the account has it, else Flash v2.5).
   */
  /** `reactions` (default on): in natural-turns calls it reacts while you talk — "mm-hm", a laugh, a real cut-in now and then (`@shared/voice-react`). */
  voiceChat?: { voice?: VoiceChatPick; patience?: VoicePatience; mode?: VoiceChatMode; elevenModel?: string; reactions?: boolean }
  /** Chat + voice chat token limits per text model (`<connectorId>::<model>`, `@shared/context`); unset = automatic. */
  chatModels?: Record<string, import('./context').ChatModelTokens>
  userName: string
  /** The player's persona: used as the default player in stories and shown in the sidebar. */
  /** `appearance`: how the user looks in words, for image models that can't take the avatar as a reference (and tag models). */
  /** `asCharacter: false` = the user removed their profile character (`PROFILE_CHARACTER_ID`); unset = it's there. */
  persona?: { personality?: string; avatarAssetId?: ID; appearance?: string; asCharacter?: boolean }
  onboardingDone: boolean
  /** Civitai browsing preferences (the API key itself lives in encrypted secrets under id "civitai"). */
  civitai: { hideNsfw: boolean }
  /**
   * Stories: `nsfwThumbs` = how pictures of stories tagged NSFW look in lists and grids (unset = 'blur'; inside the story
   * they always show); `thinking` = how stories think when a story has no thinking settings of its own.
   */
  /**
   * `memoryEmbed`: the embedding model story memory's meaning search uses (`@shared/hindsight` recall) — unset =
   * automatic (the first local one the text connectors offer, e.g. LM Studio's nomic-embed-text), null = off (recall
   * then runs on keywords, the graph and story time).
   */
  stories?: { nsfwThumbs?: 'blur' | 'show'; thinking?: StoryThinking; memoryEmbed?: { connectorId: ID; model: string } | null }
  /** App updates from GitHub Releases. */
  updates: { autoDownload: boolean }
  /** Phone remote: the Stitch Android app connects over the LAN (or Tailscale) on this port. */
  remote: {
    enabled: boolean
    port: number
    /** While phones are allowed, closing the window keeps Stitch running in the tray. */
    background?: boolean
    /** Access from anywhere: a public HTTPS address for the phone remote. */
    anywhere?: { mode: 'off' | 'cloudflare' | 'tailscale' | 'custom'; customUrl?: string }
    /**
     * Direct Wi-Fi: this PC hosts its own Wi-Fi network for phones in the same place when there's no router or
     * internet between them (`remote/direct.ts`). 'auto' (default) = while this PC has no internet; 'on' = always
     * while phones are allowed; 'off'. It also hosts for linked PCs and lending devices.
     */
    direct?: 'off' | 'auto' | 'on'
    /**
     * Linked PCs and lending devices learn the direct network too and join it by themselves when they have no other
     * network (a Wi-Fi profile that never takes over a network they're on). Unset = on.
     */
    shareDirect?: boolean
  }
  /** Web search for text models: the bundled SearXNG behind the web_search / open_page tools. */
  web: {
    /** Give text models the web_search and open_page tools. */
    enabled: boolean
    /** 0 off, 1 moderate, 2 strict. */
    safeSearch: 0 | 1 | 2
    /** Results handed to the model per search. */
    maxResults: number
  }
  /** Multi-PC compute (Settings → Computers). */
  cluster: {
    /** main: links other Stitch PCs and uses their GPUs. node: offers this PC's GPUs to a main on the LAN. */
    role: 'main' | 'node'
    /** Name other PCs see (default: the computer name). */
    name?: string
    /** Node: GPUs a linked main may use (nvidia-smi indices); unset = all. */
    share?: number[]
    /**
     * Node: the main that syncs content with this PC sets its GPU layout too (Settings → GPUs says so; the main sends it again whenever it changes)
     * — which of this PC's GPUs are used and which work each one takes. null / unset = this PC sets its own.
     */
    managedBy?: { id: string; name: string; at: number } | null
  }
  /** Automated flows ("create with AI" buttons): hardware per role and how room is made (`@shared/flows`, read with `automationOf`). */
  automation?: Partial<AutomationSettings>
  /** Strata, the big local text model (`@shared/strata`, read with `strataOf`): its folder, the model, when it starts / unloads / gives way. */
  strata?: StrataSettings
  /** Free radio (music studio → Radio): where downloaded tracks are saved (unset = the library folder). */
  radio?: { downloadDir?: string }
  /** Restore points (`@shared/backups`): made before agents change things (`auto`, default on), kept `keepDays` (7), at most `maxGb` (2). */
  backups?: { auto?: boolean; keepDays?: number; maxGb?: number }
  /** The Trash (`@shared/trash`): deleted things go for good after `keepDays` (30; 0 = only when the trash is emptied). */
  trash?: { keepDays?: number }
  /** Generate's saved prompts: blurred until hovered / tapped (prompts with adult words are whenever NSFW pictures blur). */
  savedPrompts?: { blur?: boolean }
  /**
   * Memory in every chat (Settings → Memory): `enabled` (default on) = saved memories go with every chat and the
   * assistant may save new ones; `pastChats` (default on) = a new chat starts knowing the other recent conversations.
   */
  memory?: { enabled?: boolean; pastChats?: boolean }
  /** Keys for services that aren't connectors (`@shared/keys`): their optional endpoints; the keys are secrets of the same id. */
  serviceKeys?: Partial<Record<import('./keys').ServiceKeyId, { baseUrl?: string }>>
  /**
   * The image model and its settings for each kind of picture Stitch makes for you (Settings → Images, `lib/image-settings.ts`).
   * Unset = Automatic. Stories keep their own (`AdventureSettings.imageGen`). Cleared params are stored as null.
   */
  imageGen?: Partial<Record<ImageUse, ImageChoice>>
  /** Stitch's mind (docs/MIND.md, `services/mind`): on / off, its model, time alone, senses. Never writable by agents. */
  mind?: import('./mind/view').MindSettings
  /** Agent engines (Settings → Agents, `services/agents`). */
  agents?: {
    /** DeepSeek Harness (bundled). `enabled` false = it never runs and agents use Stitch's own engine; `autoStart` (default on) starts it with Stitch so the first reply is quick. */
    dsh?: { enabled?: boolean; autoStart?: boolean }
    /** Hermes Agent (when installed). */
    hermes?: { enabled?: boolean }
    /** OpenAI Codex — the user's ChatGPT plan (when installed). */
    codex?: { enabled?: boolean }
    /** Gemini CLI — the user's Google account (when installed). */
    gemini?: { enabled?: boolean }
    /** Workspace new chats work in (the composer’s "Choose project" default); unset or "" = none. */
    workspace?: ID
    /** Harness turns Stitch closing (or a crash) interrupted carry on by themselves after the next start (default on). */
    resume?: boolean
    /** Subagents of Stitch’s own loop (`spawn_subagents`): at most this many at once; 0 / unset = auto (by memory, `@shared/subagents`). */
    subagents?: { maxParallel?: number }
    /** Chats compact themselves before a request when the context is this full (0–1; unset = 1 = when it's full — the next reply wouldn't fit, `@shared/context AUTO_COMPACT`; 0 = never). */
    autoCompact?: number
    /** Other apps on this PC (Claude Code, Cursor…) may use Stitch's tools over MCP: loopback only, a token of its own (default off; `MCP_EXTERNAL_PORT`). Never writable by agents. */
    external?: { on?: boolean; port?: number }
  }
  /** Stitch-managed llama.cpp text engine (Settings → Text engine). */
  llama: {
    /** GGUF file loaded by default (when a request names no model, and by Start). */
    model?: string
    /** Default context size in tokens (a request asking for more reloads with that). */
    ctx: number
    /** Before 0.5: the devices that held layers. Superseded by `off` + `order`; only read by 'manual' when `off` is unset. */
    devices: string[]
    /** 'manual' strategy: relative layer share per device key; unset = by free VRAM. */
    split?: Record<string, number>
    /** llama-server port on 127.0.0.1. */
    port: number
    /** Start the text engine when Stitch opens. */
    autoStart: boolean
    /** How layers are placed. Unset = 'manual' when older settings have custom split weights, else 'auto'. */
    strategy?: LlamaStrategy
    /** GPU priority (device keys, first = preferred). Unlisted GPUs follow: this PC's, then linked PCs'. */
    order?: string[]
    /** GPUs the text engine never uses (device keys: 'local:<gpu>' or '<nodeId>:<gpu>'). */
    off?: string[]
    /** Layers on GPUs: 'auto' = llama.cpp fits what it can and runs the rest from RAM. */
    gpuLayers?: 'auto' | 'all' | number
    /** Stay inside dedicated VRAM, keeping `fitMargin` MiB free per GPU (off = allow shared-memory spill). */
    dedicatedOnly?: boolean
    fitMargin?: number
    /** Keep the KV cache on the GPUs (off = in RAM: slower, frees VRAM). */
    kvOffload?: boolean
    flashAttn?: 'auto' | 'on' | 'off'
    kvType?: 'f16' | 'q8_0' | 'q4_0'
    /** Lock the model in RAM so Windows never pages it out. */
    mlock?: boolean
    /** Mixture-of-experts weights kept in RAM: 0 = automatic, -1 = all, n = the first n layers'. */
    moeCpu?: number
    /** Refuse to load a model that won't fit this PC's RAM + VRAM. */
    guardrail?: 'strict' | 'balanced' | 'relaxed' | 'off'
    /** Requests for another GGUF load it on demand (one model stays loaded). */
    autoLoad?: boolean
    /** Unload after this many idle minutes to free VRAM (0 = keep it loaded). */
    idleUnload?: number
    /** llama.cpp build flavor ('auto' = picked for this PC's GPUs). */
    flavor?: LlamaFlavorSetting
    /** Download new llama.cpp builds by itself (switches on the next load). */
    autoUpdate?: boolean
    /** How each model loads, by connector model id (the GGUF's file name) — Model server → Load model's load options; unset fields follow the settings above. */
    models?: Record<string, LlamaModelLoad | null>
  }
  /** LM Studio models' load options kept from Model server → Load model (`<connectorId>::<model>`), used whenever Stitch loads them. */
  lmstudioLoad?: Record<string, import('./llm-params').LlmLoadTarget | null>
}

/** One model's load options (llama-server's flags); unset = the engine's settings / llama.cpp's default. */
export interface LlamaModelLoad {
  /** Context length it loads with (a request that needs more still reloads it bigger). */
  ctx?: number
  /** Layers on the GPUs: 'auto' = llama.cpp fits what it can. */
  gpuLayers?: 'auto' | 'all' | number
  /** Unload after this many idle minutes (0 = keep it loaded); unset = the engine's setting. */
  idleUnload?: number
  /** -t: CPU threads. */
  threads?: number
  /** -b / -ub: logical and physical batch sizes. */
  batch?: number
  ubatch?: number
  /** -np: replies it serves at once (they share the context). */
  parallel?: number
  /** -kvu: one KV buffer shared by every slot. */
  kvUnified?: boolean
  /** -ctxcp: context checkpoints per slot. */
  ctxCheckpoints?: number
  kvOffload?: boolean
  mlock?: boolean
  /** Memory-map the file (off = read it in: slower load). */
  mmap?: boolean
  /** --lazy-mode: read big per-layer tensors from disk as needed. */
  lazy?: 'auto' | 'on' | 'off'
  /** --seed (unset = random). */
  seed?: number
  ropeBase?: number
  ropeScale?: number
  flashAttn?: 'auto' | 'on' | 'off'
  kvType?: 'f16' | 'q8_0' | 'q4_0'
  /** V cache type when it differs from K's. */
  kvTypeV?: 'f16' | 'q8_0' | 'q4_0'
  moeCpu?: number
  /** Speculative decoding: the model's own MTP heads, or n-gram lookups in the context. */
  spec?: 'none' | 'draft-mtp' | 'ngram-mod'
  draftMax?: number
  draftMin?: number
  draftPMin?: number
}

export type LlamaStrategy = 'auto' | 'priority' | 'even' | 'tensor' | 'manual'
export type LlamaFlavorSetting = 'auto' | 'cuda12' | 'cuda13' | 'vulkan' | 'rocm' | 'cpu'

// ─── App updates ─────────────────────────────────────────────────────────────

export type UpdateStatus = 'unsupported' | 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'

/** Stable = the public releases everyone gets; Dev = the private source repo, which gets every release first. */
export type UpdateChannel = 'stable' | 'dev'

export interface UpdateState {
  status: UpdateStatus
  /** Version that is running now. */
  current: string
  /** Newest version found on GitHub. */
  version?: string
  releaseName?: string
  /** Release notes (HTML from GitHub; sanitise before rendering). */
  releaseNotes?: string
  releaseDate?: string
  progress?: { percent: number; transferred: number; total: number; bytesPerSecond: number }
  error?: string
  checkedAt?: number
  /** The user chose "Later" — the update installs when Stitch quits. */
  deferred?: boolean
  /** Where this PC gets updates from. */
  channel?: UpdateChannel
  /** Dev channel: how Stitch reads the private repo — a token saved in Settings, the GitHub CLI's sign-in, or nothing yet. */
  devAccess?: 'token' | 'gh' | 'none'
}

// ─── Connectors ──────────────────────────────────────────────────────────────

export type LlmKind =
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'ollama'
  | 'lmstudio'
  | 'gemini'
  | 'openai-compatible'
  /** On-device model in the Stitch phone app (answered on the phone, never by the PC). */
  | 'device'
  /** Stitch's own llama.cpp server (OpenAI-compatible on 127.0.0.1, layers may span linked PCs). */
  | 'llamacpp'
  /** Strata (`@shared/strata`): Qwen3.8-Flash-Next on this PC's GPU + RAM, OpenAI-compatible; the `strata` connector is Stitch-run. */
  | 'strata'
  /** Abliteration (`@shared/abliteration`): hosted, OpenAI-compatible, a strict request schema (only the fields it lists). */
  | 'abliteration'
  /** A ChatGPT plan through the user's own Codex (`@shared/codex`): no key, replies count against the plan's limits. */
  | 'codex'

/** 'device' = on-device speech in the Stitch phone app (answered on the phone, never by the PC). */
export type VoiceKind = 'local-qwen' | 'local-kokoro' | 'local-pocket' | 'elevenlabs' | 'openai-tts' | 'azure' | 'device' | 'voicestudio'

export type ConnectorCategory = 'llm' | 'comfy' | 'voice'

export interface ConnectorBase {
  id: ID
  name: string
  category: ConnectorCategory
  enabled: boolean
  createdAt: number
}

export interface LlmConnector extends ConnectorBase {
  category: 'llm'
  kind: LlmKind
  baseUrl: string
  hasKey: boolean
  /** Cached model list from the last refresh. */
  models?: LlmModelInfo[]
}

export interface ComfyConnector extends ConnectorBase {
  category: 'comfy'
  url: string
  /** Which job kinds this instance accepts. Empty = everything. */
  roles: GenKind[]
  /** When set, Stitch launches and owns this ComfyUI process. */
  /** `alsoGpus`: this PC's other GPUs it can see and borrow for a clip (`GpuSettings.videoSplit`). */
  /** `reserveGb`: GB of what its PyTorch counts on the card that it must leave unused (`--reserve-vram`) — memory a card that shares the PC's would borrow beyond `GpuSettings.borrowGb`. */
  /** `card`: it holds the card's own memory in blocks while it renders (`stitch_card`; dynamic VRAM off, since everything fits). */
  /** `plain`: dynamic VRAM off without holding blocks — a card with next to nothing set aside, where everything is borrowed and dynamic VRAM fails halfway. */
  managed?: { cudaDevice?: number; port: number; alsoGpus?: number[]; reserveGb?: number; card?: boolean; plain?: boolean }
  /** ComfyUI run by the Stitch on a linked node PC, reached through the authenticated link (`url` is the local tunnel). */
  node?: NodeGpu
}

export interface VoiceConnector extends ConnectorBase {
  category: 'voice'
  kind: VoiceKind
  baseUrl?: string
  region?: string
  hasKey: boolean
  /** Default synthesis model, e.g. eleven_multilingual_v2 / eleven_v3, gpt-4o-mini-tts. */
  model?: string
}

export type Connector = LlmConnector | ComfyConnector | VoiceConnector

export interface LlmModelInfo {
  id: string
  name?: string
  /** The model's maximum context (LM Studio: `max_context_length`, not the currently loaded one). */
  contextLength?: number
  description?: string
  /** Capabilities, when the server reports them (LM Studio, Ollama, OpenRouter). */
  vision?: boolean
  toolUse?: boolean
  /** Thinking modes the model accepts (e.g. ['off', 'on']) and its default. */
  /** `xhigh`: LM Studio lists an extra-high level for it (the effort slider's Max). */
  reasoning?: { options: LlmReasoning[]; default?: LlmReasoning; xhigh?: boolean }
  /** Does it think before answering (llama.cpp: from the GGUF's chat template)? Unset = not known. */
  thinks?: boolean
  /** Samplers this model accepts, when the server lists them per model (OpenRouter); unset = the kind's table in `llm-params.ts`. */
  samplers?: LlmParamKey[]
  /** Most tokens one reply may have (Anthropic's Models API `max_tokens`). */
  maxOutput?: number
  /** Local servers: file size, quantization and parameter count. */
  sizeBytes?: number
  quant?: string
  paramsString?: string
}

// ─── Assets ──────────────────────────────────────────────────────────────────

/** `3d` = a 3D model (GLB, also glTF / OBJ / FBX / STL / PLY): the 3D studio's (`@shared/three-d`). */
export type AssetKind = 'image' | 'video' | 'audio' | '3d'

export interface Asset {
  id: ID
  kind: AssetKind
  /** Absolute path on disk. */
  path: string
  name: string
  createdAt: number
  source: 'generated' | 'imported' | 'edited' | 'voice'
  projectId?: ID
  width?: number
  height?: number
  /** Seconds. */
  duration?: number
  /** Poster/thumbnail for video, and a 3D model's render (made by the viewer the first time it shows it). */
  thumbPath?: string
  prompt?: string
  /**
   * What it is in words (`@shared/asset-describe`: who is in it, what it's from, the model, what it was asked for) —
   * written when a render is saved, and given to text models along with the picture.
   */
  description?: string
  recipeId?: string
  params?: Record<string, unknown>
  characterIds?: ID[]
  tags?: string[]
  favorite?: boolean
  /**
   * Where it was made from, e.g. an adventure turn. `sub: 'cover'` on a scenario/adventure sets its cover.
   * `generate` = the Generate page (id = its tab kind): only those jobs show in its feed.
   * `music` = a song (id = Song id; `sub: 'cover-art'` = its cover art); `daw` = a DAW project (id = DawProject id).
   * `three` = the 3D studio (id = 'studio'; `sub`: 'picture' = a picture to make a model from, 'model' = a 3D model,
   * 'motion' = an animation, 'export' = a model exported with its rig / animations).
   */
  origin?: { type: 'adventure' | 'scenario' | 'character' | 'chat' | 'studio' | 'timeline' | 'flow' | 'generate' | 'music' | 'daw' | 'production' | 'comfyui' | 'three' | 'scene' | 'mind' | 'apps' | 'studioapp' | 'canvas'; id: ID; sub?: ID }
  /**
   * Deleted from the library while still in use (profile avatar, a character, a cover…): left out of
   * `useCollection('assets')` lists but still found by id, so what uses it keeps working. Main drops it
   * once nothing uses it any more (`services/assets.ts`).
   */
  hidden?: boolean
  /** In the Trash since then (`services/trash.ts`): hidden like above, its file kept until it's deleted for good. */
  trashedAt?: number
  /** Deleted for good while still in use: it goes (file and all) once nothing uses it. */
  purged?: boolean
  /** ComfyUI's own copy of this render (its output folder — Stability Matrix's Images): deleted along with the asset's file. */
  comfyCopy?: ComfyCopy
}

/** Where ComfyUI kept a render: a checked path on this PC, or its place in a linked PC's ComfyUI output (checked there). */
export interface ComfyCopy {
  /** On this PC: the file, checked by size and hash when the render was saved. */
  path?: string
  /** On a linked PC: its id; `rel` is the file inside that ComfyUI's `kind` folder (default output). */
  node?: ID
  kind?: 'output' | 'temp' | 'input'
  rel: string
  size: number
  sha1: string
}

// ─── Generation ──────────────────────────────────────────────────────────────

export type GenKind = 'image' | 'video' | 'audio' | 'voice' | '3d'

/** A prompt saved from Generate to use again (`features/generate/SavedPrompts.tsx`, app tool `saved_prompts`). */
/** Something Stitch remembers about the user, in every chat (`@shared/user-memory`, Settings → Memory). */
export interface UserMemory {
  id: ID
  /** The fact, in plain words ("Zayn's sister is called Mia", "prefers short answers"). */
  text: string
  /** Who saved it: the assistant from a conversation, or the user in Settings. */
  by: 'assistant' | 'you'
  /** The chat it was saved in. */
  chatId?: ID
  createdAt: number
  updatedAt: number
  /** When a conversation last drew on it (newest first in prompts). */
  usedAt?: number
}

export interface SavedPrompt {
  id: ID
  /** Generate's tab it was saved from (it can be used on any model of that kind). */
  kind: GenKind
  name?: string
  prompt: string
  negative?: string
  /** The model it was written for (a hint). */
  recipeId?: string
  createdAt: number
  updatedAt: number
  usedAt?: number
}

export type ParamType =
  | 'prompt'
  | 'text'
  | 'number'
  | 'int'
  | 'seed'
  | 'select'
  | 'bool'
  | 'aspect'
  | 'image'
  | 'images'
  | 'audio'
  | 'audios'
  | 'video'
  | 'model'
  | 'lora'
  /** A stack of LoRAs: LoraRef[]. */
  | 'loras'
  /** Exact width × height: writes the two numeric params named in `keys` (0 = automatic, e.g. from aspect × quality). */
  | 'size'
  /** Hires. fix upscaler: `options` (latent/pixel modes) plus every file in `folder` (upscale models). */
  | 'upscaler'
  /** Inpaint mask painted over the image param named in `source` (an image asset id; white = repaint). */
  | 'mask'
  /** Boxes on the picture, each saying what goes there (`@shared/layout LayoutBox[]`); `layout` = how the model reads them, `source` = the image param they're drawn over (edits). */
  | 'layout'
  /** A 3D file (a 3D asset id or an absolute path), uploaded to ComfyUI's input like a picture (HY-Motion's character). */
  | 'file3d'

/**
 * Collapsible sections of the Generate page. Params without a group stay visible (`advanced` ones go to
 * 'advanced'); unknown ids render as their own section, so older clients and skills keep working.
 */
export type ParamGroup = 'main' | 'sampling' | 'size' | 'hires' | 'refiner' | 'img2img' | 'advanced'

export interface ParamSpec {
  key: string
  label: string
  type: ParamType
  default?: unknown
  min?: number
  max?: number
  step?: number
  options?: { value: string; label: string; hint?: string }[]
  /** For model/lora pickers: the ComfyUI model folder to list. */
  folder?: string
  /** Model pickers: more folders listed with it (a family that comes as diffusion models and as checkpoints). */
  folders?: string[]
  /** Model pickers: only whole models of these families (`@shared/model-arch`, read from each file). */
  arch?: string[]
  /** Max items for images/audios. */
  maxItems?: number
  help?: string
  advanced?: boolean
  required?: boolean
  /** Section it lives in (see ParamGroup). Wins over `advanced`. */
  group?: ParamGroup | string
  /** A bool that switches its whole group on (e.g. "Hires. fix"): drawn as the group header's switch. */
  groupToggle?: boolean
  /** Shown only while another param (default included) is truthy / falsy, or (not) one of some values. */
  showIf?: { key: string; truthy?: boolean; is?: unknown[]; not?: unknown[] }
  /** Numbers: how the value 0 reads (e.g. "Same as first pass"). */
  zeroLabel?: string
  /** 'size': the width/height params it writes. */
  keys?: [string, string]
  /** 'size': sizes snap to this multiple. */
  multiple?: number
  /** 'size': automatic size = the base size × this param (e.g. the hires scale); without it, aspect × quality. */
  scaleKey?: string
  /** 'mask': the image param it's painted over; 'layout': the images param whose first picture the boxes are drawn on. */
  source?: string
  /** 'layout': how the model reads the boxes (MOSS-Image's layout, Ideogram 4's caption, an editor's outlined boxes). */
  layout?: import('./layout').LayoutMode
  /** Pickers: what the empty choice reads as ("Automatic" by default). */
  placeholder?: string
}

export interface RecipeInfo {
  id: string
  name: string
  kind: GenKind
  /** 'text' | 'image-edit' | 'reference' | 'first-frame' … used by the UI to group. */
  mode: string
  family: string
  description: string
  params: ParamSpec[]
  /** Model files this recipe needs, as ComfyUI folder + filename. */
  requires: { folder: string; name: string }[]
  /** Filled in at runtime: are all required files visible to ComfyUI or on disk? */
  available?: boolean
  /** Runs any installed model of its family (read from each file), not only the files Stitch ships it for. */
  anyModel?: boolean
  missing?: string[]
  /** Rough seconds per run, shown on cards. */
  estSeconds?: number
  /** Built-in or user-imported skill. */
  builtin: boolean
  /** Regex (source) matched against Civitai base-model names to filter compatible models/LoRAs. */
  baseModelMatch?: string
  /** Its automatic model pick is a file Civitai flags NSFW (only NSFW finetunes of this family are installed). */
  autoNsfw?: boolean
  /** How prompts for it are written, when the recipe knows better than its id and model name (phone recipes, from their catalog family). */
  promptFormat?: 'danbooru' | 'pony' | 'anima' | 'natural'
  /** How its model names inputs: `@image1` tags in prompts are put in its words at dispatch (`@shared/ref-tags`; 'none' = dropped). */
  refSyntax?: import('./ref-tags').RefSyntax
  /** Linked PCs take this kind of job (Settings → GPUs): where it runs and what that PC lacks. `available` then follows it. */
  runs?: import('./cluster-models').RecipeRuns
}

export type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'canceled'

export interface GenJob {
  id: ID
  recipeId: string
  kind: GenKind
  params: Record<string, unknown>
  status: JobStatus
  createdAt: number
  startedAt?: number
  finishedAt?: number
  progress?: { value: number; max: number; node?: string }
  /** Latest latent preview as a data URL. */
  preview?: string
  outputs: ID[]
  error?: string
  connectorId?: ID
  promptId?: string
  label?: string
  projectId?: ID
  origin?: Asset['origin']
  characterIds?: ID[]
  /** Seeds actually used, by param key (random ones resolved when the job was handed to ComfyUI). */
  seeds?: Record<string, number>
  /**
   * Queued and not handed to ComfyUI yet because none that can run it is online ('comfy'), all are busy ('busy'),
   * or the linked PC it goes to lacks the recipe's files ('models', see `missing`).
   */
  waiting?: 'comfy' | 'busy' | 'models'
  /** waiting 'models': the linked PC's ComfyUI (connector) and the files it lacks (`cluster:fixJob` copies / downloads them). */
  missing?: { connectorId: ID; files: string[] }
  /** "Run on this PC": any ComfyUI on this PC takes it, whatever the GPU layout says. */
  here?: boolean
  /** What ComfyUI reports it is doing for this job right now ("Loading models…", "Hires. fix"…). */
  phase?: string
  /** Pinned to this ComfyUI instance by an automated flow (GenRequest.connectorId); it waits for it while it's online. */
  pin?: ID
  /** A render to run on this one's picture once it's done (`GenRequest.then`). */
  then?: GenFollowUp
  /** The follow-up job `then` started — this job's result was a step, the chain ends there (`waitForChain`). */
  next?: ID
  /** The job this one follows up. */
  prev?: ID
  /** Nodes whose saves were pointed at ComfyUI's temp folder (renders stay only in Stitch, `comfy/outputs.ts`). */
  temps?: string[]
}

/**
 * A second render on the first one's picture, started by the queue itself (so it runs with the window closed or
 * the phone asleep): e.g. a story still painted by the story's own model, then repainted by an edit model that keeps
 * every character on-model. Only the last render of a chain goes to its origin; the first one's picture is put in
 * front of `request.params[into]` (a reference list) or set as that param.
 */
export interface GenFollowUp {
  request: GenRequest
  /**
   * Where the result goes: the picture in front of `images`, or as `initImage` / `firstFrame` (a keyframe a video starts
   * on) / `image` (the picture a 3D model is made from); `video` = the clip itself, for a pass over it (the lip sync after
   * a video model that can't take a voice).
   */
  into: 'images' | 'initImage' | 'firstFrame' | 'image' | 'video'
  /** When the follow-up fails, this job's own result goes to the origin instead (a still keeps its draft). */
  fallback?: boolean
  /** Unload the first render's models from its ComfyUI before this one runs (paint → unload → the image editor loads). */
  free?: boolean
  /**
   * A step the chain can do without (a repaint that puts characters in): when it fails, its own `then` starts on the
   * picture it was given, so a story clip is still made on the painting.
   */
  skip?: boolean
}

export interface GenRequest {
  recipeId: string
  params: Record<string, unknown>
  label?: string
  projectId?: ID
  origin?: Asset['origin']
  characterIds?: ID[]
  /** Number of times to run with incrementing seeds. */
  batch?: number
  /** Run on this ComfyUI instance (automated flows plan it, `services/flows`); ignored while it's offline. Unset = the queue routes it. */
  connectorId?: ID
  /** Run on this PC's ComfyUI even when the GPU layout sends this kind to a linked PC ("Run on this PC instead"). */
  here?: boolean
  /** Run this next, on this render's picture (see `GenFollowUp`). */
  then?: GenFollowUp
  /**
   * Unload this ComfyUI's models before the job runs — the one that painted the picture it edits — so the image
   * editor loads on a free GPU (paint → unload → edit). The job waits in the queue until that ComfyUI let go.
   */
  free?: ID
}

// ─── Characters (Charlock) ───────────────────────────────────────────────────

export type SheetSlot =
  | 'front'
  | 'three-quarter-left'
  | 'three-quarter-right'
  | 'profile-left'
  | 'profile-right'
  | 'back'
  | 'low-angle'
  | 'high-angle'
  | 'full-body'
  | 'expr-happy'
  | 'expr-sad'
  | 'expr-angry'
  | 'expr-surprised'
  | 'expr-neutral'
  | 'light-golden'
  | 'light-night'
  | 'light-studio'
  | 'light-rim'
  | 'light-overcast'

/**
 * A voice for voice chat, which only speaks with the local engines that stream (`voice:chatVoices` lists them):
 * the engine, the voice as a character voice (preset id, clone sample or design) and a stable key.
 */
export interface VoiceChatPick {
  key: string
  /** `phone` = a voice the phone app speaks with itself (its voice chat without a PC). */
  engine: 'kokoro' | 'pocket' | 'qwen3' | 'elevenlabs' | 'phone'
  voice: CharacterVoice
  name?: string
}

/** How long voice chat waits through a pause before it takes the turn: quick, normal (the default), patient. */
export type VoicePatience = 'quick' | 'normal' | 'patient'

/** Voice chat's conversation style: natural turns (the default) or the experimental duplex micro-turn loop. */
/** Natural turns (the default), micro-turns (experimental) or Haru-4B speaking for itself (`@shared/haru`). */
export type VoiceChatMode = 'turns' | 'micro' | 'haru'

export interface CharacterVoice {
  connectorId?: ID
  /** Provider voice id (ElevenLabs/OpenAI/Azure) when not cloned locally. */
  voiceId?: string
  /** Reference clip used for cloning and for H3 video voice references. */
  sampleAssetId?: ID
  /** Exact words spoken in the sample (needed for local cloning). */
  sampleText?: string
  /** Natural-language description used by voice design. */
  design?: string
  language?: string
}

export interface Character {
  id: ID
  name: string
  description: string
  /** Short visual description injected into prompts. */
  appearance: string
  createdAt: number
  updatedAt: number
  projectId?: ID
  referenceAssetId?: ID
  sheet: Partial<Record<SheetSlot, ID>>
  sheetDetail: 'compact' | 'studio'
  locked: boolean
  voice?: CharacterVoice
  tags: string[]
  /** Their look as Danbooru tags, for tag-trained image models (`lib/prompt-format.ts`); story characters get them from the story model. */
  appearanceTags?: string[]
  /** Made from a story's character card (Stories → Story characters): where from, and its portrait / sheet / voice run. */
  fromStory?: StoryCharacterOrigin
  /** Imported from Chub or a Tavern card file (`services/chub`): the card is kept for a faithful export / upload. */
  chub?: import('./chub').ChubLink
  /**
   * The user's own profile as a character (id `@shared/profile PROFILE_CHARACTER_ID`): name, personality, look and portrait follow
   * Settings → Profile both ways (`services/profile-character.ts`); `sig` = what both sides last agreed on.
   */
  profile?: { sig: string }
}

/** A character a story introduced, and its background run (persisted so renders resume after a restart). */
export interface StoryCharacterOrigin {
  adventureId?: ID
  scenarioId?: ID
  cardId: ID
  /** Story title when it was made (the "From …" label if the story is gone). */
  title: string
  /** The card text their look was last read from. */
  sourceSig?: string
  /** How the story says they sound, and a line in character — used to design their voice. */
  voiceDesign?: string
  voiceLine?: string
  /** Visible changes the story made since the sheet was rendered (an edit instruction for the next refresh). */
  lookEdit?: string
  /** Renders in flight. `replace`: a refresh — the new portrait and panels swap in only when all are done; `edit`: the look change it applies. */
  pending?: { step: 'portrait' | 'sheet'; jobs: Record<string, ID>; replace?: boolean; portrait?: ID; edit?: string; at: number }
  /** A voice is being designed (redone after a restart). */
  voicePending?: boolean
  /** Last failure, shown on the story card. */
  error?: string
}

// ─── Character Studio (node workflows) ───────────────────────────────────────

export type FlowNodeKind = 'idea' | 'reference' | 'model' | 'lora' | 'portrait' | 'edit' | 'character' | 'sheet' | 'voice'

export interface FlowNode {
  id: string
  kind: FlowNodeKind
  x: number
  y: number
  /** The node's settings, plus its last results (asset ids, the picked one, pending job ids). */
  data: Record<string, unknown>
}

export interface FlowEdge {
  id: string
  from: string
  fromPort: string
  to: string
  toPort: string
}

/** A saved Character Studio workflow: nodes that turn ideas, references, models and LoRAs into characters. */
export interface CharacterFlow {
  id: ID
  name: string
  nodes: FlowNode[]
  edges: FlowEdge[]
  /** Built-in template it started from. */
  template?: string
  createdAt: number
  updatedAt: number
}

// ─── Stories (scenarios + adventures) ────────────────────────────────────────

export type StoryCardType = 'character' | 'class' | 'race' | 'location' | 'faction' | 'custom'

export interface StoryCardGenerator {
  speedCreate: boolean
  includeSummary: boolean
  logInNotes: boolean
  aiInstructions: string
  storyInfo: string
}

export interface StoryCard {
  id: ID
  type: StoryCardType
  /** For custom cards: the user-facing category name. */
  customType?: string
  name: string
  entry: string
  triggers: string
  notes: string
  /** Linked Charlock character — gives the card a face and a voice. */
  characterId?: ID
  /**
   * Set on cards added from the cast picker ("Add character"): the linked character is on the
   * story's cast, so the AI is told they're part of the story even before they're mentioned.
   */
  cast?: {
    /** The character's `updatedAt` the entry was built from — the card follows the character until its text is edited here. */
    syncedAt?: number
  }
  imageAssetId?: ID
  generator?: StoryCardGenerator
  /** Made by a story script (e.g. an Inner Self brain): as in AI Dungeon, only its triggers bring it into the context — its name doesn't. */
  fromScript?: boolean
  /** From a Tavern character book / lorebook (`services/chub`): triggered by its keys only, with the book's rules. */
  lore?: import('./chub').StoryCardLore
  /** Location cards: views of the place, the references stills and clips of it are made from. */
  sheet?: LocationSheet
  createdAt: number
  updatedAt: number
}

/** The views of a location sheet (`features/stories/engine/location-sheets.ts`). */
/**
 * Views of a place. Outdoors (or the outside of a building): wide, reverse, side, high, close, night. A room is all
 * inside, in the same six. A building seen from both sides adds its main room: inside, inside-reverse, inside-side,
 * inside-close.
 */
export type LocationView = 'wide' | 'reverse' | 'side' | 'high' | 'close' | 'night' | 'inside' | 'inside-reverse' | 'inside-side' | 'inside-close'

/** Where a camera can be in a place: inside a room / building / vehicle / cave, or out in the open. */
export type SceneSetting = 'interior' | 'exterior'
/** What a place is: a room (interior), somewhere outdoors (exterior), or a building seen from outside and in (both). */
export type PlaceSetting = SceneSetting | 'both'

/** A location card's sheet: views of the place with nobody in them — references for stills and clips set there. */
export interface LocationSheet {
  views: Partial<Record<LocationView, ID>>
  /** What the views show: a room (all inside), outdoors, or a building (outside views + its main room). Unset = painted before this was known. */
  setting?: PlaceSetting
  /** Renders in progress (picked up again when the story opens): the job per view, and when the run started. */
  pending?: { jobs: Partial<Record<LocationView, ID>>; at: number }
  /** The card's words the views were painted from (a changed card can be painted again). */
  sourceSig?: string
  error?: string
}

export type OpeningType = 'story' | 'multipleChoice' | 'characterCreator'

export interface CreatorField {
  id: ID
  label: string
  /** Story card type the options are drawn from. */
  cardType: StoryCardType
  customType?: string
}

export interface PlotComponents {
  aiInstructions: string
  plotEssentials: string
  authorsNote: string
  storySummary: string
  thirdPerson: boolean
  /** Optional components the user added. */
  enabled: { storySummary: boolean; thirdPerson: boolean }
  /** Stitch's writing guide goes before the AI instructions (`engine/defaults.ts WRITING_GUIDE`). Unset = on. */
  writingGuide?: boolean
  /** The narrator plays out the player's turn (their words as dialogue, their action on the page) before moving on. Unset = on; false = only what the world does with it. */
  playOut?: boolean
}

export interface Scenario {
  id: ID
  /** Set on child scenarios that back a multiple-choice option. */
  parentId?: ID
  title: string
  description: string
  tags: string[]
  coverAssetId?: ID
  projectId?: ID
  createdAt: number
  updatedAt: number
  openingType: OpeningType
  /** Opening story / choice prompt / world description, depending on type. */
  opening: string
  /** Child scenario ids, in order, for multiple choice openings. */
  choices: ID[]
  creatorFields: CreatorField[]
  plot: PlotComponents
  cards: StoryCard[]
  /** Legacy — no longer edited; kept so older scenarios still load. */
  contentRating?: 'everyone' | 'teen' | 'mature' | 'unrated'
  /** Tagged NSFW by the user (or a Chub import marked NSFW): its pictures follow `settings.stories.nsfwThumbs` in lists (`components/nsfw.tsx`). Branches follow their root. */
  nsfw?: boolean
  template?: string
  /** Master switch for this scenario's scripts (Details → Scripts Enabled). */
  scriptsEnabled?: boolean
  /** Scripts attached to this scenario, in run order (top runs first). */
  scripts?: ScriptRef[]
  /** Story characters settings; adventures started from it begin with them. */
  storyCast?: StoryCastSettings
  /** Imported from Chub or a Tavern card file (`services/chub`). */
  chub?: import('./chub').ChubLink
}

// ─── Story scripts (AI Dungeon-compatible) ───────────────────────────────────

/**
 * A reusable script in the AI Dungeon format: a shared Library plus Input,
 * Context and Output modifiers, each plain JavaScript using the
 * `const modifier = (text) => ({ text }); modifier(text)` pattern and the
 * AID globals (state, info, history, storyCards, addStoryCard, log, stop…).
 */
export interface StoryScript {
  id: ID
  name: string
  author?: string
  description?: string
  /** 'builtin' ships with Stitch, 'import' came from a file/URL, 'user' was written here or by the composer. */
  source: 'builtin' | 'import' | 'user'
  sourceUrl?: string
  license?: string
  library: string
  input: string
  context: string
  output: string
  createdAt: number
  updatedAt: number
}

export interface ScriptRef {
  scriptId: ID
  enabled: boolean
}

export type ActionType = 'start' | 'do' | 'say' | 'story' | 'continue' | 'see'

export interface StoryAction {
  id: ID
  type: ActionType
  text: string
  createdAt: number
  /** Alternate generations kept by Retry. */
  alternates?: string[]
  media?: { assetId: ID; kind: AssetKind; role: 'see' | 'animate' | 'narrate' }[]
  model?: string
  /** Hidden model thinking for this passage (shown behind “Show thinking”). */
  reasoning?: string
  thinkingMs?: number
  /** Budget forcing closed the thinking at its budget and the passage carried on without it. */
  thinkingForced?: boolean
  /** The scene director's plan for this turn's latest still / clip (`engine/director.ts`). */
  shot?: StoryShot
  /**
   * Who this turn's pictures and clips show, as the user picked it (character ids; the player's = their character or
   * `persona`): applied after the director's plan (`director.ts castOverride`) — `exclude` leaves them out, `include` puts
   * them in whatever the passage says.
   */
  cast?: { include?: ID[]; exclude?: ID[] }
  /**
   * The INFO box the narrator wrote at the top of this passage (`@shared/story-text`): its lines, without the fence —
   * `text` is the passage alone, so everything else reads only the story.
   */
  info?: string
  /** Each version's box, by its text's `textSig` (Retry keeps several versions of a passage). */
  altInfo?: Record<string, string>
  /** The living world's read of this passage (`@shared/story-direction`, `engine/direction.ts`): what the others want and will do next. */
  direction?: import('./story-direction').Direction
  /** Each version's read, by its text's `textSig`. */
  altDirections?: Record<string, import('./story-direction').Direction>
}

// ─── Scene director (story stills and clips) ─────────────────────────────────

/** Character sheet angles a shot can ask for. */
export type ShotAngle = 'front' | 'three-quarter-left' | 'three-quarter-right' | 'profile-left' | 'profile-right' | 'back' | 'full-body' | 'low-angle' | 'high-angle'

/** A line in a shot, verbatim from the passage. `x`/`start`/`end` place its bubble in frame and time. */
export interface ShotLine {
  text: string
  /** `narration` = a caption box in the narrator's words (story pages only). */
  /** 'sfx' = onomatopoeia drawn into a page's art (no balloon, no speaker). */
  kind: 'speech' | 'thought' | 'narration' | 'sfx'
  /** How the balloon is drawn: a spiky burst for shouting, a dashed outline for whispering (story pages). */
  /** 'memory' = narration that recounts the past (a dark flashback caption). */
  tone?: 'shout' | 'whisper' | 'memory'
  /** Name as the story says it; undefined = someone the story doesn't name. */
  speaker?: string
  characterId?: ID
  /** The player ("you"). */
  player?: boolean
  /** Speaker's place across the frame 0..1 (undefined = off screen). */
  x?: number
  /** Seconds into a clip where it is heard (clips only). */
  start?: number
  end?: number
  /**
   * Stills on a lettering model (`stories/engine/page-layout.ts`): the bubble it was asked to letter this line in
   * (fractions of the picture), and how that went — `native` = the text reader found the words right there (Stitch
   * draws nothing over it), `fallback` = not right: Stitch's own bubble covers that spot. Unset = not checked yet
   * (Stitch's bubble covers it).
   */
  box?: { x: number; y: number; w: number; h: number }
  lettered?: 'native' | 'fallback'
  /**
   * Lettered wrong inside the model's own balloon: where its wrong words are — Stitch whites out just them and letters
   * the right words there, the model's balloon left as it drew it.
   */
  patch?: { x: number; y: number; w: number; h: number }
  /** A page's balloon: the panel it belongs to (fractions of the page) — where it may move off a face it landed on. */
  panel?: { x: number; y: number; w: number; h: number }
  /** Its box was drawn by the storyboard (kept as drawn unless a face turns up under it). */
  planned?: boolean
}

/**
 * How someone's body is in a moment (`features/stories/engine/poses.ts`): the passage's own verbs win over the
 * director's reading, and what lasts (sitting, kneeling, a sword in hand, a bandaged arm) carries into later shots.
 */
export interface ShotPose {
  /** Body posture as the story tells it ("bent forward over the table, both hands flat on the map", "mid-jump, knees tucked"). */
  pose?: string
  /** Posture keys read from it (`poses.ts` lexicon: sitting, kneeling, bent, jumping…) — what carries over and what conflicts. */
  posture?: string[]
  /** What they do in this moment ("traces the route with a finger"). */
  action?: string
  /** For a clip starting on this frame: how they move over it, in order ("straightens up, then turns to Kael"). */
  motion?: string
  hands?: string
  gaze?: string
  /** Things in their hands now (kept until the story puts them down). */
  holding?: string[]
  /** Lasting visible condition: wounds, bandages, torn / wet / changed clothes. */
  state?: string[]
  /** The pose as Danbooru tags (tag models): bent over, jumping, kneeling, holding sword… */
  poseTags?: string[]
}

export interface ShotSubject extends ShotPose {
  name: string
  characterId?: ID
  player?: boolean
  position: 'left' | 'center' | 'right'
  /** In screen terms: camera, away, left, right, three-quarter-left, three-quarter-right. */
  facing: string
  /** Sheet angle whose reference matches how they appear. */
  angle: ShotAngle
  expression?: string
  /** Visible looks (words / Danbooru tags) for people without a reference sheet. */
  look?: string
  tags?: string[]
}

/** Where someone was and how, as the story last showed or told it (`StoryScene.people`). */
export interface ScenePerson extends Pick<ShotPose, 'pose' | 'posture' | 'holding' | 'state'> {
  name: string
  characterId?: ID
  player?: boolean
  /** The place their pose belongs to: a posture carries only while the story stays there. */
  placeId?: string
  at: number
}

export interface StoryShot {
  location: { id: string; name: string; description: string; tags?: string[] }
  /** Inside or outside: the passage's own words first ("steps inside", "out into the rain"), then the director's, then the scene so far. */
  setting?: SceneSetting
  /** Where this shot is compared with the story's previous one. */
  change: 'same' | 'new' | 'revisit'
  /** Follows straight on from the previous shot (no cut in time). */
  continuous: boolean
  time?: string
  lighting?: string
  weather?: string
  camera: { shot: string; angle: string; lens?: string; view: 'third-person' | 'pov' | 'over-the-shoulder'; motion?: string }
  /** What the picture shows, in one sentence: the action of this moment and the things it involves. */
  moment?: string
  /** Things the story puts in the picture (the sword being lifted, the letter on the table). */
  props?: string[]
  /** Danbooru tags for the action and the props (tag models). */
  momentTags?: string[]
  subjects: ShotSubject[]
  /** People the passage moves who aren't in frame (sits down off screen): their pose carries into later shots. */
  offscreen?: (Pick<ShotSubject, 'name' | 'characterId' | 'player'> & Pick<ShotPose, 'pose' | 'posture' | 'holding' | 'state'>)[]
  /** The passage jumps ahead in time ("the next morning"): postures and things in hand don't carry over it. */
  jump?: boolean
  /** People (lower-case names) the passage takes out of the place — walks out, vanishes, dies: they don't stay for later shots. */
  exits?: string[]
  lines: ShotLine[]
  sound?: string
  mood?: string
  /** The planner's prompt for the still's image model (already in that model's format). */
  prompt?: string
  /** The passage it was planned for (`textSig`): a reworded turn (Retry, Edit, another version) is planned again. */
  textSig?: string
  createdAt: number
}

/** A place the story has been, with the still that established its look. */
export interface StoryPlace {
  id: string
  name: string
  description: string
  tags?: string[]
  /** The first still made there (any side). */
  stillAssetId?: ID
  /** What the place is (a room, outdoors, a building with an inside). */
  setting?: PlaceSetting
  /** The still that established each side of it: an interior shot never takes the outside's look, nor the other way round. */
  stills?: Partial<Record<SceneSetting, ID>>
  seenAt: number
}

/** Where the story is now (the scene director keeps it up to date). */
export interface StoryScene {
  locationId?: string
  /** Inside or outside, at the last shot. */
  setting?: SceneSetting
  time?: string
  lighting?: string
  weather?: string
  places: StoryPlace[]
  /** Each person's last pose, what they hold and their condition, by name (lower case) — carried into the next shot. */
  people?: Record<string, ScenePerson>
  /** How people without a picture look, by name (lower case): the first look given, so they look the same every time. */
  looks?: Record<string, string>
}

export type SafetyLevel = 'safe' | 'moderate' | 'mature'
export type PlayTheme = 'dynamic' | 'orcish' | 'atlantis' | 'smores' | 'cyber'
export type TextStyle = 'print' | 'clean' | 'hacker'

/** The kinds of pictures with their own image model + settings (`AppSettings.imageGen`). */
export type ImageUse = 'sheets' | 'portraits' | 'locations' | 'covers' | 'artwork' | 'avatar' | 'chat' | 'edits' | 'director'

/** An image model and its settings: the recipe (unset = Automatic) and that recipe's params (model, loras, sampler, hires…). */
export interface ImageChoice {
  recipeId?: string
  params?: Record<string, unknown>
  /** The image style these settings came from (`@shared/image-styles`), shown as its name. */
  styleId?: string
  /** Words every prompt of this kind gets (the style's LoRA activation words). */
  trigger?: string
}

export interface AdventureSettings {
  llm?: { connectorId: ID; model: string }
  contextLength: number
  memoryBank: boolean
  autoSummarize: boolean
  responseLength: number
  temperature: number
  topK: number
  topP: number
  safety: SafetyLevel
  imageRecipeId?: string
  videoRecipeId?: string
  rawOutput: boolean
  contextWarning: boolean
  theme: PlayTheme
  textStyle: TextStyle
  textAnimation: boolean
  largeText: boolean
  stickyInput: boolean
  compactButtons: boolean
  autoNarrate: boolean
  autoSee: boolean
  /** Also render a short video clip for every new AI passage. */
  autoAnimate?: boolean
  /** Model + LoRA stack for story stills (model: the chosen recipe only; LoRAs: whichever recipe runs, when they fit its family). */
  imageGen?: {
    model?: string
    loras?: LoraRef[]
    /** The chosen model's other settings (sampling, size, hires fix, refiner…; `components/image-settings.tsx`); on Automatic, the hires fix. */
    params?: Record<string, unknown>
    /** Activation words / style tags appended to every scene prompt. */
    trigger?: string
    /** Aspect ratio of stills (default 16:9). */
    aspect?: string
    /** Default on: a still in the same place starts from the previous turn's still (image to image, or a reference for edit models). */
    continuity?: boolean
    /** Default on: a model that can't take reference pictures paints first, then the edit model repaints each character (and you, from your avatar) from their references. */
    faces?: boolean
    /**
     * Default on: a moment with more lines than fit in one picture's bubbles is laid out as one page of up to three
     * panels (layout boxes — a lettering model only; others get one picture with the first lines). Never more pictures.
     */
    panels?: boolean
    /** Who letters the bubbles: unset = the model when it letters well (MOSS-Image, Ideogram 4, Qwen Image, Klein), 'stitch' = Stitch on top. */
    lettering?: 'model' | 'stitch'
    /** A page's layout: manga (right to left), manhwa (a strip top to bottom), comic (left to right); unset = from the story's look. */
    pageStyle?: 'manga' | 'manhwa' | 'comic'
    /**
     * Every See as a page (`engine/manga-page.ts`): 'manga' / 'manhwa' / 'comic' = always a page of that kind, the story
     * model storyboarding how many panels and what each shows, with every line of dialogue, thought and narration
     * lettered; 'single' = one picture; unset = a page when the story's look is manga / manhwa (its image style or
     * words), else one picture.
     */
    layout?: 'single' | 'manga' | 'manhwa' | 'comic'
    /** Panels on a page at most (unset = the storyboard decides, up to the kind's own limit). */
    pagePanels?: number
    /**
     * How a page is drawn: 'layout' = one render — the image editor fills in the page's coloured layout; 'panels' = each
     * panel painted on its own by the stills' model and put together by Stitch; unset = automatic (a model that reads
     * layout boxes draws the page from them, else the editor fills the layout when the stills' model letters well or is
     * an editor, else panel by panel).
     */
    pageMethod?: 'layout' | 'panels' | 'boxes'
    /** A page in full colour or black and white (ink and screentone); unset = by its kind (manga black and white, manhwa / comic colour). */
    pageColor?: 'color' | 'bw'
      /** Look at every panel of a page made panel by panel (vision model) and fix or redraw a disfigured one; default on while one is set up. */
      panelChecks?: boolean
    /** Default on: the story model writes each still's prompt in the image model's own format (`engine/prompt-writer.ts`). */
    writePrompt?: boolean
    /** The image style applied (`@shared/image-styles` id) — its editor line and edit LoRAs go to the faces pass. */
    style?: string
    /** That style's optional files switched on. */
    styleExtras?: string[]
  }
  /**
   * Model, LoRA stack and length for story clips. `aspect` defaults to the stills'; `continuity` (default on) starts a clip in
   * the same place from the previous clip's last frame; `voices` (default on) speaks the shot's lines in the characters'
   * voices as an audio guide; `refClip` passes the previous clip to the H3 reference model as <Video 1>.
   */
  videoGen?: {
    model?: string
    loras?: LoraRef[]
    trigger?: string
    duration?: number
    aspect?: string
    continuity?: boolean
    voices?: boolean
    refClip?: boolean
    /** Clip quality (`@shared/video-quality`); unset = Auto (the best the rendering GPU holds). */
    quality?: import('./video-quality').VideoQuality
    /** The chosen video model's other settings (steps, sampler, attention, shift…; `components/image-settings.tsx` for video). */
    params?: Record<string, unknown>
  }
  /** Speech / thought bubbles drawn over stills and clips with the story's exact words (default auto = anime / comic styles). */
  bubbles?: 'off' | 'auto' | 'always'
  /** Voice used by Narrate / Auto Narrate. */
  narrator?: CharacterVoice
  /**
   * Default on: when a passage is narrated, a character's quoted lines are read in their own voice, and a character
   * without one gets a stand-in voice that fits them (kept for the whole story) instead of the narrator's.
   */
  castVoices?: boolean
  /** Samplers beyond temperature / top K / top P (unset = the server's default). */
  samplers?: LlmSamplers
  /** @deprecated The older thinking switch — read as `thinking.effort` while that's unset (`engine/thinking.ts`). */
  reasoning?: LlmReasoning
  /** How much the narrator and the story's helpers think, and how thinking is shown and kept (`engine/thinking.ts`). */
  thinking?: StoryThinking
  /** How LM Studio loads the story model (flash attention, KV cache, batch size); unset = LM Studio's default. */
  load?: LlmLoadOptions
  /** Story characters: character cards (and people the scene director names) become Stitch characters. */
  storyCast?: StoryCastSettings
  /** Story skills switched on (true) or off (false) for this story only; unset = the skill's own setting. */
  skills?: Record<ID, boolean>
  /**
   * The living world (`@shared/story-direction`; unset = on): after each passage the story model notes what the other
   * characters want and will do next, and the next passage gets it as private notes with scene-first and the story's own
   * rules restated; slips (a closing "What do you do?", options, leaked notes) are tidied out of passages.
   */
  livingWorld?: boolean
  /**
   * Suggested replies (`@shared/story-direction` replies): up to three things the player could do or say next, as chips
   * over the turn box. Unset = on while the living world is (they come with its read); on without it = a short call of
   * their own per passage.
   */
  suggestReplies?: boolean
  /**
   * The INFO box (unset = on; `@shared/story-text`): the narrator opens every reply with it — TURN | DATE | LOCATION |
   * TIME | WEATHER, then the player's alias, ability, health, occupation, inventory and relationships — carried over
   * from the box before; shown as a card above the passage. Off = the narrator is told to write only the story.
   */
  infoPanel?: boolean
  /** The box's format (unset = `INFO_FORMAT`); `{turn}` = the turn Stitch counts. */
  infoFormat?: string
  /**
   * Who keeps the box's values (unset = 'narrator'): the narrator writes it at the top of every reply, or 'stitch' =
   * the narrator writes only the story and Stitch has the story model update the box after each passage in a call of
   * its own (the turn counted exactly, no field dropped; the next turn waits for it — `engine/info.ts updateInfo`).
   */
  infoBy?: 'narrator' | 'stitch'
}

/** The story's helper calls to the story model, each with its own thinking level. */
export type StoryHelper = 'director' | 'speakers' | 'upkeep' | 'characters' | 'writing' | 'world'

/**
 * Thinking in a story, on the chat's effort scale (`@shared/llm-params`). `effort` = the narrator's level (unset = the
 * older `reasoning` switch, else `STORY_EFFORT`); `budget` = about how many tokens it thinks (256–32768; unset = the
 * level's own); `helpers` = every helper's level (unset = Off; 'story' = the narrator's), `helper` = per helper;
 * `show` = how thinking shows while and after it's written (unset = collapsed); `keep` = which passages keep their
 * thinking ('last' = the last few, the default); `scripts` = a script's reply format wins over thinking ('format', the
 * default: that turn runs at Off where the model can switch it off) or thinking wins ('think': the format is skipped).
 */
export interface StoryThinking {
  effort?: ThinkingEffort
  budget?: number
  helpers?: ThinkingEffort | 'story'
  helper?: Partial<Record<StoryHelper, ThinkingEffort | 'story'>>
  show?: 'collapsed' | 'open' | 'hidden'
  keep?: 'last' | 'all' | 'none'
  scripts?: 'format' | 'think'
}

/** Story characters (`features/stories/engine/story-characters.ts`). Unset = manual only, with portrait, angles and voice. */
export interface StoryCastSettings {
  /** Make characters on their own for new character cards and named people, and refresh them when the story changes their look. */
  auto: boolean
  /** Render a portrait in the story's image style and a character sheet. */
  sheets: boolean
  /** Design a voice from how the story describes them. */
  voices: boolean
  /** quick = 4 key angles, angles = all 9 angles, full = angles + expressions + lighting. */
  sheetDetail?: 'quick' | 'angles' | 'full'
  /** Cards the automatic mode already handled (one unlinked by hand isn't made again). */
  seen?: ID[]
  /** Paint a location sheet on its own for each location card that has none (`engine/location-sheets.ts`). */
  locations?: boolean
}

/** A remembered fact of the older memory bank (stories before the scene memory; still read, no longer written). */
export interface MemoryEntry {
  id: ID
  text: string
  /** Index of the last action the memory covers. */
  upTo: number
  createdAt: number
}

/** One remembered scene of a story (`features/stories/engine/memory.ts`). */
export interface StoryMemoryScene {
  id: ID
  /** A few words: "Room Setup", "The Track". */
  title: string
  /** When it happens in the story, when the story says ("Sun 11:49", "Day 3 · evening"). */
  when?: string
  /** What happened: plain facts, present tense, the player by name. */
  text: string
  /** The first and last action (index into `Adventure.actions`) it covers. */
  from: number
  upTo: number
  /** Those actions as they were remembered: a retry, edit or undo there makes the scene stale (`memory.ts actionsSig`). */
  sig: string
  /** short = the latest scenes (with the status); long = everything before them. */
  tier: 'short' | 'long'
  createdAt: number
  updatedAt: number
  /** Added by the user (covers no passages). */
  manual?: boolean
  /** Its words are the user's (added or edited): never rewritten, never dropped as stale. */
  byUser?: boolean
}

/** Someone who matters to the player: "Emma (Girlfriend)". */
export interface StoryRelationship {
  id: ID
  name: string
  /** What they are to the player, in a word or three. */
  role: string
  text: string
  updatedAt: number
  byUser?: boolean
}

/** A story's memory: its scenes, where things stand, the people in it and the player's goal. */
export interface StoryMemory {
  scenes: StoryMemoryScene[]
  /** Where things stand as of the passages it was written from (`from`..`upTo`, `sig` as on a scene: stale after a retry or undo there). */
  status?: { text: string; from: number; upTo: number; sig: string; updatedAt: number; byUser?: boolean }
  relationships: StoryRelationship[]
  /** What the player is working towards. */
  goal?: { text: string; updatedAt: number; byUser?: boolean }
}

export interface Adventure {
  id: ID
  scenarioId?: ID
  title: string
  description: string
  tags: string[]
  coverAssetId?: ID
  projectId?: ID
  createdAt: number
  updatedAt: number
  lastPlayedAt: number
  plot: PlotComponents
  cards: StoryCard[]
  actions: StoryAction[]
  redo: StoryAction[]
  memories: MemoryEntry[]
  /** The story's memory (scenes, status, relationships, goal), written as it's played while `settings.memoryBank` is on. */
  memory?: StoryMemory
  /** Actions before this index are folded into plot.storySummary by auto summarization. */
  summaryUpTo?: number
  /**
   * What auto summarization folded in (`engine/fold.ts foldSig` of the actions before `summaryUpTo`) and the summary it
   * wrote (`textSig`): an undo, edit or removal there since makes the summary stale, and while the summary is still the
   * one Stitch wrote it's written again from the story as it is now (one the user wrote is left alone).
   */
  summarySig?: string
  summaryMine?: string
  /**
   * Who the player is (`features/stories/engine/player.ts`). `as`: 'persona' = the user's profile (name, avatar as the scene
   * reference, personality), 'character' = one of their characters (`characterId`; name, look, personality, sheet, voice),
   * 'story' = the scenario's own protagonist (character-creator hero or the unnamed "you"); unset on older adventures (and
   * while the start flow hasn't asked yet). `persona` is who they are in words (profile personality or the character's
   * personality & backstory), `appearance` the character's look — both kept in step while playing.
   */
  player: { name: string; as?: 'persona' | 'character' | 'story'; characterId?: ID; persona?: string; appearance?: string; choices: Record<string, string> }
  settings: AdventureSettings
  contentRating?: Scenario['contentRating']
  /** Tagged NSFW (copied from the scenario when it starts; unset = the scenario's tag). */
  nsfw?: boolean
  /**
   * Scripts for this adventure, in run order. Entries with `fromScenario` were
   * copied from the scenario: they can be disabled here but not removed.
   */
  scripts?: (ScriptRef & { fromScenario?: boolean })[]
  /** The AID `state` object scripts share across turns (persisted per adventure). */
  scriptState?: Record<string, unknown>
  /**
   * Last full context sent to the model — for "Inspect input". `thinking`: the level it ran at, its budget and the
   * tokens of context kept free for it.
   */
  lastInput?: {
    system: string
    messages: { role: string; content: string }[]
    tokens: number
    droppedCards: number
    thinking?: { effort?: ThinkingEffort; budget?: number; reserve: number }
  }
  /** Where the story is, for stills and clips that match it (`engine/director.ts`). */
  scene?: StoryScene
  /** Stand-in voices given to characters who have none of their own, by name (lower case): kept so each sounds the same all story long. */
  voiceCast?: Record<string, CharacterVoice>
  /** Imported from a Chub chat (`services/chub`). */
  chub?: import('./chub').ChubLink
}

// ─── Projects, chats, skills, timelines ──────────────────────────────────────

export interface Project {
  id: ID
  name: string
  description: string
  /** Style notes inherited by every generation in the project. */
  style: string
  coverAssetId?: ID
  characterIds: ID[]
  createdAt: number
  updatedAt: number
}

export interface ChatToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  status: 'pending' | 'approved' | 'rejected' | 'running' | 'done' | 'error'
  result?: string
  jobIds?: ID[]
  /** Library items the call made or means (app tools). */
  assets?: ID[]
  /** A harness's own tool (shell, files, web…) as it reported it. */
  harness?: import('./agents').HarnessToolInfo
  /** `spawn_subagents`: each subagent as it ended, with its (trimmed) conversation. */
  subagents?: import('./subagents').SubagentRun[]
  /** `workflow` run: the run as it ended (phases, every agent with its trimmed conversation, logs, spend). */
  workflow?: import('./workflows').WorkflowRunView
}

export interface ChatMessage {
  id: ID
  role: 'user' | 'assistant' | 'tool'
  content: string
  createdAt: number
  toolCalls?: ChatToolCall[]
  toolCallId?: string
  attachments?: ID[]
  /** Hidden model thinking, shown behind a "Show thinking" toggle. */
  reasoning?: string
  /** How long the model thought, ms. */
  thinkingMs?: number
  /**
   * Said in voice chat (`lib/voice-chat`); `interrupted`: the reply was cut off there by the user talking; `request`:
   * the voice handed these words to the agent (duplex agent mode).
   */
  voice?: { interrupted?: boolean; request?: boolean; /** It cut in while they were talking ("Wait — what?"). */ interjected?: boolean; /** Said by Haru-4B in a Haru call (`@shared/haru`), not by the chat's model. */ haru?: boolean }
  /** A note from Stitch itself, not the user (subagents finished…): shown as a small card; the model reads it as context. */
  note?: true
  /** Said (or done) on its own, with nobody asking — its mind chose to act on a moment of quiet (`@shared/mind/silence`). */
  unprompted?: true
  /** A background batch's subagents (on its note), with their conversations. */
  subagents?: import('./subagents').SubagentRun[]
  /** A background workflow run (on its note), as it ended. */
  workflow?: import('./workflows').WorkflowRunView
  /** An agent's plan as it stood when this reply was written. */
  plan?: import('./agents').AgentPlanEntry[]
  /** Tool results: pictures it returned for vision models (screen, asset frames), as file paths. */
  images?: string[]
  /**
   * The summary that replaced the conversation before it (`lib/agent/compact.ts`): models read it instead of the
   * earlier messages, which stay in the chat for the user.
   */
  compaction?: { messages: number; tokensBefore?: number; at: number; auto?: boolean }
  /** Anthropic: this step's thinking blocks with their signatures (passed back unchanged in its tool loop) and the model that made them. */
  thinkingBlocks?: import('./ipc').LlmThinkingBlock[]
  thinkingModel?: string
  /**
   * The reply stopped at its token limit (`limit` = the reply cap, `thinking` = the room thinking had on top):
   * `whileThinking` = it was still thinking and wrote no answer; `reason` 'context' = the context window was full.
   */
  cutOff?: { limit: number; thinking?: number; whileThinking?: boolean; reason?: 'length' | 'context' }
}

/** Context use of a chat at its last request (`@shared/context`). */
export interface ChatUsage {
  /** Tokens the model read (prompt) and wrote (reply, of which `reasoning` thinking). */
  input: number
  output: number
  reasoning?: number
  cached?: number
  /** The model's context window, when known. */
  limit?: number
  /** The provider reported the numbers (else Stitch estimated them); `exact` = parts counted with the model's tokenizer. */
  reported: boolean
  exact?: boolean
  /** Estimated split of `input` (calibrated to the reported total). */
  parts?: Partial<Record<import('./context').ContextPart, number>>
  /** Where the harness compacts by itself (DeepSeek Harness: 80% of the window). */
  autoCompactAt?: number
  model?: string
  at: number
  rateLimits?: import('./ipc').LlmRateLimits
}

export interface Chat {
  id: ID
  title: string
  projectId?: ID
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
  askBeforeGenerating: boolean
  /** Its turns are heard and answered out loud on a device with a tiny screen (a Rabbit R1): voice rules, short spoken replies. */
  spoken?: boolean
  llm?: { connectorId: ID; model: string }
  /** Run by an agent (unset = Stitch's own agent with `llm`). */
  agent?: import('./agents').ChatAgent
  /** The Director's production this chat works on (`@shared/production`). */
  productionId?: ID
  /** How the agent's actions are approved in this chat (the composer's approval pill); unset = the agent's own setting. */
  approvals?: import('./approvals').ApprovalMode
  /** Skills switched on (true) or off (false) for this chat only; unset = the skill's own setting. */
  skills?: Record<ID, boolean>
  /** How much the model thinks (the composer's effort pill); unset = the model's recommended level (voice: off where it can). */
  effort?: import('./llm-params').ThinkingEffort
  /** Ultra / Ultracode: the most output tokens this chat's workflow runs may spend in all (unset = no limit). */
  ultraBudget?: number
  /** Context use at the last request (the composer's ring). */
  usage?: ChatUsage
}

/** Where a skill works (`@shared/skills` SKILL_AREAS). */
export type SkillArea = 'chat' | 'stories' | 'composer' | 'characters' | 'generate' | 'studio'

export interface SkillWarning {
  level: 'info' | 'caution' | 'danger'
  message: string
}

/** A sandboxed JavaScript tool (`async function run(args, stitch)`) the chat model can call. */
export interface SkillToolDoc {
  name: string
  description: string
  /** JSON schema of the arguments object. */
  parameters: Record<string, unknown>
  /** File in the skill folder (default `tools/<name>.js`); unset when the code is inline in SKILL.md. */
  script?: string
  code: string
  /** Wall-clock limit in seconds (default 300). */
  timeout?: number
}

/** A ComfyUI workflow shipped in a skill (`workflows/<id>.json`), listed as recipe `skill:<skillId>[/<id>]`. */
export interface SkillWorkflowDoc {
  id: string
  name: string
  description?: string
  kind: GenKind
  /** ComfyUI API-format graph. */
  graph: Record<string, { class_type: string; inputs: Record<string, unknown>; _meta?: { title?: string } }>
  /** Which node inputs are exposed as parameters. */
  bindings: { key: string; label: string; type: ParamType; node: string; input: string; default?: unknown; min?: number; max?: number; options?: { value: string; label: string }[] }[]
  estSeconds?: number
}

/**
 * An installed skill (plugin): SKILL.md in `<userData>/skills/<dir>/` (built-ins ship with the app) plus the
 * user's state. Content fields are re-read from the folder on every scan; `enabled`, `grants` and `areaOff` are
 * the user's. See `@shared/skills` for the format and `services/skills/` for install and storage.
 */
export interface SkillDoc {
  id: ID
  /** Folder name under `<userData>/skills` (built-ins have none). */
  dir?: string
  /** Its files' names, sizes and times when it was last read: an unchanged folder isn't read again at startup. */
  scanSig?: string
  source: 'builtin' | 'user' | 'import'
  /** Where an imported skill came from (URL, GitHub path, file). */
  sourceUrl?: string
  /** Agent Skills id (front matter `name`): lowercase letters, digits and hyphens. */
  slug: string
  /** Display name (front matter `title`, else from the id). */
  name: string
  description: string
  version?: string
  author?: string
  license?: string
  icon?: string
  areas: (SkillArea | 'any')[]
  /** Permissions its tools ask for (`llm`, `web`, `generate`, `db:read:<collection>`, `db:write:<collection>`, `fetch:<host>`). */
  capabilities: string[]
  /** What the user approved; tools get nothing else. */
  grants: string[]
  enabled: boolean
  /** Areas the user switched off for this skill. */
  areaOff?: SkillArea[]
  /** SKILL.md body — what the chat model loads on demand, and the default text for other areas. */
  instructions: string
  /** Text for one area's AI (stories, composer, characters, generate, chat), used there instead of the body. */
  prompts: Partial<Record<SkillArea, string>>
  /** `generate`: prompt formats its guide applies to (danbooru, pony, anima, natural, edit, h3); empty = all. */
  formats?: string[]
  tools: SkillToolDoc[]
  workflows: SkillWorkflowDoc[]
  /** Other files in the folder (references, assets) the model can read. */
  files: { path: string; size: number }[]
  /** Front matter keys Stitch doesn't use, kept when saving. */
  extra?: Record<string, unknown>
  /** Static checks from the last scan. */
  warnings?: SkillWarning[]
  /** Built-in skills with their own settings page (web search = `settings.web`). */
  native?: 'web'
  coverAssetId?: ID
  createdAt: number
  updatedAt: number
}

export interface TimelineClip {
  id: ID
  assetId: ID
  trackId: ID
  /** Seconds on the timeline. */
  start: number
  /** In/out within the source, seconds. */
  in: number
  out: number
  volume: number
  muted?: boolean
  fadeIn?: number
  fadeOut?: number
  /** Text overlay clips. */
  text?: { content: string; size: number; color: string; x: number; y: number }
}

export interface TimelineTrack {
  id: ID
  kind: 'video' | 'audio' | 'text'
  name: string
  muted: boolean
  locked: boolean
  hidden: boolean
}

export interface Timeline {
  id: ID
  name: string
  projectId?: ID
  width: number
  height: number
  fps: number
  tracks: TimelineTrack[]
  clips: TimelineClip[]
  createdAt: number
  updatedAt: number
  /** Generations that land on the timeline when they finish (Studio → Extend); drawn as placeholders meanwhile. */
  pending?: TimelinePending[]
  /**
   * Edited in FilmCraft (the Studio's Edit tab, `services/craft/film.ts`): its project is the truth and this document a
   * mirror of it (tracks, clips, titles) for the rest of Stitch; `clips` = this doc's clip id → the engine's.
   */
  craft?: { project: string; rev: number; at: number; clips?: Record<ID, number> }
}

/** A clip extension on its way: it lands right after the clip it continues, and later clips on that track ripple along. */
export interface TimelinePending {
  id: ID
  /** The generation (its asset carries `origin: { type: 'timeline', id, sub: <this id> }`). */
  jobId: ID
  /** The clip it continues. */
  afterClipId: ID
  trackId: ID
  /** Timeline time it lands at if that clip is gone by then. */
  at: number
  /** Source time the continued clip is cut at (it continues from an earlier frame); unset = the clip's end. */
  cutOut?: number
  /** Expected length in seconds (the placeholder's width). */
  duration: number
  /** Seconds trimmed off the new clip's head: its first frame repeats the one it started from. */
  trimHead: number
  /** The frame it starts from (placeholder art). */
  framePath?: string
  /** Inputs made just for this run (a spoken dialogue guide), deleted once it lands or is dismissed. */
  temp?: ID[]
  /** The device that started it (`deviceKey`): it places the result; another one only once it has waited a while. */
  by?: string
  createdAt: number
}

// ─── Wallpaper Engine ────────────────────────────────────────────────────────

export interface WallpaperItem {
  id: string
  title: string
  type: 'scene' | 'video' | 'web' | 'application' | string
  dir: string
  /** Main file (video file / index.html / scene.json). */
  file?: string
  preview?: string
  /** Scheme colour from Wallpaper Engine as #rrggbb. */
  schemeColor?: string
  contentRating?: string
  tags?: string[]
}

// ─── Model library & Civitai ─────────────────────────────────────────────────

/** Coarse role of a model file, shown as a coloured tag. */
export type ModelKind = 'checkpoint' | 'unet' | 'lora' | 'controlnet' | 'vae' | 'textencoder' | 'embedding' | 'upscaler' | 'clipvision' | 'other'

/** Metadata for a model file — from a Stability Matrix `.cm-info.json` sidecar, Civitai, or none. */
export interface ModelMeta {
  source: 'civitai' | 'local'
  modelId?: number
  versionId?: number
  name: string
  versionName?: string
  /** Civitai model type, e.g. "LORA", "Checkpoint", "Controlnet". */
  civitaiType?: string
  /** Civitai base model, e.g. "Krea 2", "Illustrious", "Flux.2 Klein 4B", "MiniMax H3". */
  baseModel?: string
  /** Activation keywords. */
  trainedWords: string[]
  /** HTML description. */
  description?: string
  tags: string[]
  nsfw: boolean
  author?: string
  /** Local thumbnail (`<name>.preview.jpeg`). */
  previewPath?: string
  sha256?: string
  /** Small cached copy of `previewPath` for grids and pickers. */
  thumbPath?: string
  /** Civitai nsfwLevel of the preview image when known (Stitch-written sidecars). */
  previewNsfwLevel?: number
  versionDescription?: string
  stats?: { downloadCount?: number; thumbsUpCount?: number; favoriteCount?: number }
  fileMeta?: { fp?: string | null; size?: string | null; format?: string | null }
  importedAt?: string
}

export interface LocalModel {
  /** ComfyUI folder key: checkpoints, diffusion_models, loras, vae, text_encoders, controlnet, embeddings, upscale_models… */
  folder: string
  /** Name as ComfyUI references it (path relative to the folder, forward slashes). */
  name: string
  path: string
  size: number
  kind: ModelKind
  meta?: ModelMeta
  /** A whole model's family, read from its own weights (`@shared/model-arch`; checkpoints / diffusion models only). */
  arch?: import('./model-arch').ModelArch
  /** What a checkpoint carries besides its diffusion model. */
  bundles?: ('clip' | 'vae')[]
  /**
   * Not on this PC: a file on the linked PCs in `on` (`models:linked`; `path` is where it sits there). A job that picks
   * it runs on that PC's ComfyUI with that PC's copy — nothing is copied.
   */
  remote?: true
  /** The linked PCs that have it (`online` = connected now). */
  on?: { id: string; name: string; online: boolean }[]
}

/**
 * A file a model came with (an encoder, CLIP, VAE, a 3D model's helpers): offered when the model is removed
 * (`models:companions`). `cameWith` = the downloads / recipes it belongs to; `usedBy` = what installed still needs it.
 */
export interface ModelCompanion {
  path: string
  folder: string
  name: string
  size: number
  role: string
  cameWith: string[]
  usedBy: string[]
}

/** One LoRA in a stack. */
export interface LoraRef {
  name: string
  strength: number
}

export interface CivitaiImage {
  url: string
  /** Civitai level: 1 PG, 2 PG-13, 4 R, 8 X, 16 XXX. */
  nsfwLevel: number
  width?: number
  height?: number
  type?: 'image' | 'video'
  /** Blurhash placeholder (shown instead of hidden NSFW images). */
  hash?: string
}

export interface CivitaiFile {
  id: number
  name: string
  sizeKB: number
  type: string
  primary?: boolean
  metadata?: { fp?: string | null; size?: string | null; format?: string | null }
  downloadUrl: string
  hashes?: Record<string, string>
}

export interface CivitaiVersion {
  id: number
  name: string
  baseModel: string
  trainedWords: string[]
  description?: string
  images: CivitaiImage[]
  files: CivitaiFile[]
  publishedAt?: string
  downloadCount?: number
  /** Civitai's rating of the version (a single level: 1 PG … 16 XXX). */
  nsfwLevel?: number
  /** 'Public', or 'EarlyAccess' / 'Private' (those can't be downloaded freely). */
  availability?: string
}

export interface CivitaiModel {
  id: number
  name: string
  type: string
  nsfw: boolean
  /** Bitmask of the levels its pictures reach (1 PG, 2 PG-13, 4 R, 8 X, 16 XXX, 32 blocked): 29 = PG + R + X + XXX. */
  nsfwLevel?: number
  /** What the licence lets people do with images made with it ('Image' = sell them). */
  allowCommercialUse?: string[]
  description?: string
  tags: string[]
  creator?: string
  creatorImage?: string
  stats?: { downloadCount?: number; thumbsUpCount?: number; favoriteCount?: number }
  versions: CivitaiVersion[]
}

export interface CivitaiQuery {
  query?: string
  /** Civitai model types: Checkpoint, LORA, LoCon, DoRA, Controlnet, TextualInversion, VAE, Upscaler, … */
  types?: string[]
  /** Civitai base models: "SDXL 1.0", "SD 1.5", "Illustrious", "Pony", "Flux.1 D", "Krea 2", "Qwen", … */
  baseModels?: string[]
  /** One Civitai tag ("manga", "painting", "cinematic") — finds style LoRAs a word search misses. */
  tag?: string
  sort?: string
  period?: string
  /** Include NSFW results (thumbnails are still hidden in the UI when the toggle is on). */
  nsfw?: boolean
  cursor?: string
  limit?: number
}

export interface DownloadState {
  id: string
  name: string
  modelId?: number
  versionId?: number
  folder: string
  received: number
  total: number
  status: 'queued' | 'downloading' | 'done' | 'error' | 'canceled'
  error?: string
  path?: string
  startedAt: number
  /** Where the file comes from. */
  source?: 'civitai' | 'huggingface'
  /** Install batch (recipe or catalog entry id) this file belongs to. */
  group?: string
  /** Transient detail, e.g. "Resuming…" or "Verifying checksum…". */
  note?: string
}

// ─── Model catalog, installs & manager ───────────────────────────────────────

/** One downloadable file from the curated catalog (Hugging Face). */
export interface CatalogFile {
  /** Model folder key: a ComfyUI folder (diffusion_models, vae…) or a Stitch runtime folder ('yue'). */
  folder: string
  /** Name as the loader references it (relative to the folder, forward slashes). */
  name: string
  /** Hugging Face repo id. */
  repo: string
  /** Path inside the repo. */
  path: string
  revision?: string
  size: number
  sha256?: string
  /** What the file is for, shown in install plans when it isn't one of the recipe's requirements ("VAE config"). */
  role?: string
  /** Needs a Hugging Face token whose account accepted the licence. */
  gated?: boolean
}

export interface CatalogEntry {
  id: string
  name: string
  description: string
  /** Recipes this download makes runnable. */
  recipes: string[]
  files: CatalogFile[]
  /** ComfyUI extensions (Comfy Registry packs) the recipe's nodes come from, installed through ComfyUI Manager. */
  extensions?: CatalogExtension[]
  license?: string
  /** Model page. */
  url?: string
}

export interface CatalogExtension {
  /** Comfy Registry id. */
  id: string
  name: string
  /** Node classes it adds (any one is enough). */
  classes: string[]
  url?: string
}

export interface ModelsHome {
  /** Default base folder for downloads. */
  path: string
  layout: 'stability-matrix' | 'comfyui'
  source: 'settings' | 'stability-matrix' | 'app'
  /** A ComfyUI you run yourself sees this folder without extra setup. */
  externalComfySees: boolean
}

export interface InstallPlanFile extends CatalogFile {
  /** Requirement label, e.g. "ACE 1.5 VAE". */
  label: string
  /** installed = ComfyUI sees it · hidden = on disk but ComfyUI doesn't list it yet. */
  status: 'installed' | 'hidden' | 'missing' | 'queued' | 'downloading'
  /** Where it will be saved on disk. */
  dest?: string
  downloadId?: string
}

export interface InstallPlan {
  recipeId: string
  /** Catalog entry the files come from (the recipe's default unless one was asked for). */
  entryId?: string
  /** Every catalog entry that can make this recipe runnable (default first). */
  alternatives: { id: string; name: string; description: string; bytes: number }[]
  files: InstallPlanFile[]
  /** Bytes still to download. */
  bytes: number
  /** Missing requirements the catalog has no source for. */
  unknown: string[]
  /** ComfyUI extensions the recipe needs: installed (a ComfyUI lists its nodes) or not yet. */
  extensions?: (CatalogExtension & { status: 'installed' | 'missing' })[]
  gated: boolean
  hasHfToken: boolean
  home: ModelsHome
}

export interface InstallRequest {
  recipeId?: string
  entryId?: string
  /** Base models folder to install into; omitted = the default models path. */
  dest?: string
}

export type ModelLocationKind = 'settings' | 'stability-matrix' | 'comfyui' | 'comfy-extra' | 'app' | 'extra' | 'voice'

export interface ModelLocation {
  id: string
  kind: ModelLocationKind
  label: string
  path: string
  exists: boolean
  /** New downloads go here by default. */
  isDefault: boolean
  /** Bytes of model files Stitch found here. */
  bytes: number
  files: number
  /** Free / total bytes on the drive. */
  free?: number
  total?: number
  /** Stitch added it (Download → Choose folder) and can forget it. */
  removable: boolean
}

export interface ModelUse {
  id: string
  name: string
}

export interface ManagedModel {
  path: string
  locationId: string
  folder: string
  /** Name as loaders reference it. */
  name: string
  kind: ModelKind
  size: number
  /** An interrupted download (`.part`) — resumable, or remove it to free the space. */
  partial?: boolean
  usedBy: ModelUse[]
  catalogId?: string
  meta?: ModelMeta
}

export interface ModelInventory {
  locations: ModelLocation[]
  models: ManagedModel[]
  scannedAt: number
}

// ─── Misc ────────────────────────────────────────────────────────────────────

export type CollectionName =
  | 'connectors'
  | 'assets'
  | 'characters'
  | 'scenarios'
  | 'adventures'
  | 'projects'
  | 'chats'
  | 'skills'
  | 'timelines'
  | 'jobs'
  | 'scripts'
  | 'flows'
  | 'songs'
  | 'musicSpaces'
  | 'playlists'
  | 'musicVoices'
  | 'musicSaved'
  | 'dawProjects'
  | 'dawVersions'
  | 'dawPlugins'
  | 'storyPresets'
  | 'agents'
  | 'workspaces'
  | 'productions'
  | 'longScenes'
  | 'canvases'
  | 'canvasSubjects'
  | 'radioStations'
  | 'imageStyles'
  | 'comfyWorkflows'
  | 'storyMemory'
  | 'savedPrompts'
  | 'userMemories'
  | 'trash'

export interface CollectionMap {
  connectors: Connector
  assets: Asset
  characters: Character
  scenarios: Scenario
  adventures: Adventure
  projects: Project
  chats: Chat
  skills: SkillDoc
  timelines: Timeline
  jobs: GenJob
  scripts: StoryScript
  flows: CharacterFlow
  songs: import('./music').Song
  musicSpaces: import('./music').MusicWorkspace
  playlists: import('./music').Playlist
  musicVoices: import('./music').MusicVoice
  musicSaved: import('./music').MusicSaved
  dawProjects: import('./music').DawProject
  dawVersions: import('./music').DawVersion
  dawPlugins: import('./music').DawPlugin
  /** Generation presets (Chub / SillyTavern files) for the story model settings (`services/chub`). */
  storyPresets: import('./chub').StoryPreset
  /** Agents the user made (plus the built-in ones) — `@shared/agents`. */
  agents: import('./agents').AgentDef
  /** Folders agents work in. */
  workspaces: import('./agents').Workspace
  /** The video Studio Director's productions (`@shared/production`). */
  productions: import('./production').Production
  /** Long scenes: up to 3 minutes of video as consecutive H3 clips, joined (`@shared/long-scene`). */
  longScenes: import('./long-scene').LongScene
  /** Infinite canvases: nodes that make pictures, clips, sound and text, connected (`@shared/canvas`). */
  canvases: import('./canvas').CanvasDoc
  /** The canvas's Subjects: named sets of references that travel together. */
  canvasSubjects: import('./canvas').CanvasSubject
  /** Live radio stations the user saved (music studio → Radio, `@shared/webradio`). */
  radioStations: import('./webradio').SavedStation
  /** Image style presets people and agents saved (`@shared/image-styles`; the built-in ones live in code). */
  imageStyles: import('./image-styles').ImageStylePreset
  /** ComfyUI workflows saved from the ComfyUI page (`@shared/comfy-workflows`; recipes `workflow:<id>`). */
  comfyWorkflows: import('./comfy-workflows').ComfyWorkflowDoc
  /** Each story's memory bank — Hindsight's system (`@shared/hindsight`), one per adventure (id = the adventure's). */
  storyMemory: import('./hindsight').MemoryBank
  /** Prompts saved from Generate to use again (`features/generate/SavedPrompts.tsx`). */
  savedPrompts: SavedPrompt
  /** What Stitch remembers about the user, in every chat (Settings → Memory). */
  userMemories: UserMemory
  /** The Trash: what was deleted, waiting to be restored or to go for good (`@shared/trash`, `services/trash.ts`). */
  trash: import('./trash').TrashEntry
}

export interface DbChange {
  collection: CollectionName
  id: ID
  op: 'put' | 'delete'
  doc?: unknown
}

/**
 * `db:since`: what changed in a collection after `version` of this run of the PC's app (`epoch`) — the documents
 * written since and the ids deleted since — or `full` = every document (another run, or too long ago to tell).
 */
export interface DbSince {
  epoch: string
  version: number
  full: boolean
  docs: unknown[]
  deleted: ID[]
}
