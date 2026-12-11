// Typed IPC contract between the renderer and the main process.
// `IpcInvoke` maps channel → [args tuple, result]; `IpcEvents` maps event → payload.

import type * as WF from './comfy-workflows'
import type {
  AppSettings,
  Asset,
  AssetKind,
  BackgroundSettings,
  CharacterVoice,
  CivitaiModel,
  CivitaiQuery,
  CollectionMap,
  CollectionName,
  Connector,
  DbChange,
  DbSince,
  DownloadState,
  GenJob,
  GenRequest,
  ID,
  LlmModelInfo,
  LocalModel,
  ModelMeta,
  RecipeInfo,
  SkillDoc,
  SkillWorkflowDoc,
  UpdateState,
  VoiceKind,
  WallpaperItem
} from './types'
import type { SceneData, WorkshopDownload, WorkshopEnvironment, WorkshopItem, WorkshopPage, WorkshopQuery } from './wallpaper'
import type { LlmLoadOptions, LlmLoadState, LlmLoadTarget, LlmReasoning, LlmSamplers } from './llm-params'
import type { LlamaHardware, LlamaPlacement, LlamaPlan, LlamaRuntime } from './llama'
import type { GpuVendor } from './gpus'
import type { FlowHardwareInfo, FlowPhase, FlowPlan, FlowPrepareResult, FlowRequest } from './flows'
import type { SkillDraft, SkillFetchRequest, SkillFetchResponse, SkillInstallOpts, SkillPreview, SkillSource } from './skills'

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }

// ─── LLM ─────────────────────────────────────────────────────────────────────

export interface LlmToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  /** The reply hit its token limit while this call's arguments were written: they're cut off — never run it. */
  partial?: true
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  toolCalls?: LlmToolCall[]
  toolCallId?: string
  /** Absolute image paths attached to a user message (vision models). */
  images?: string[]
  /** Anthropic: the assistant turn's thinking blocks as the API returned them (passed back unchanged in a tool loop). */
  thinkingBlocks?: LlmThinkingBlock[]
}

/** A thinking block as Anthropic returned it (`redacted` = a redacted_thinking block's `data`). */
export interface LlmThinkingBlock {
  thinking?: string
  signature?: string
  redacted?: string
}

/** Token use the server reported for one request (or Stitch's estimate when it reports nothing). */
export interface LlmUsage {
  /** Prompt / input tokens: everything the model read (system, tools, history). */
  input: number
  /** Generated tokens, of which `reasoning` were thinking. */
  output: number
  reasoning?: number
  /** Input tokens served from the provider's cache. */
  cached?: number
  /** false = estimated from text length. */
  reported: boolean
}

/** Rate-limit state from a cloud provider's response headers. */
export interface LlmRateLimits {
  requests?: { limit?: number; remaining?: number; reset?: string }
  tokens?: { limit?: number; remaining?: number; reset?: string }
  /** A plan's limits instead of an API key's (`@shared/codex`). */
  plan?: import('./codex').CodexLimits
}

export interface LlmTool {
  name: string
  description: string
  /** JSON schema for the arguments object. */
  parameters: Record<string, unknown>
}

/** Samplers (`LlmSamplers`: minP, typicalP, repeatPenalty, seed, mirostat*, dry*, xtc*…) are sent only when set and supported (`llm-params.ts`). */
export interface LlmRequest extends LlmSamplers {
  connectorId: ID
  model: string
  system?: string
  messages: LlmMessage[]
  maxTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  stop?: string[]
  tools?: LlmTool[]
  /** Context window for local servers: Ollama num_ctx, LM Studio loads the model with it, llama.cpp (re)starts with at least it. */
  contextLength?: number
  /** Thinking on/off for models that can switch it (unset = the model's default). `effort` wins when set. */
  reasoning?: LlmReasoning
  /** How much to think (`@shared/llm-params` ThinkingEffort): mapped per backend, or budget-forced for on/off models. */
  effort?: import('./llm-params').ThinkingEffort
  /**
   * Nobody asked for this one (Stitch's mind, a task resuming by itself): on Stitch's llama.cpp engine it never starts
   * the engine or loads a model — only a model already loaded answers, unless Settings → Text engine → Start the text
   * engine when Stitch opens is on (`llama/index.ts llamaMayServe`). It fails at once otherwise.
   */
  background?: boolean
  /**
   * Thinking tokens instead of the level's own budget (`THINK_BUDGET` range): where thinking stops on budget-forced
   * models, Anthropic `budget_tokens`, OpenRouter `reasoning.max_tokens`. Unset = the level's.
   */
  thinkingBudget?: number
  /** Most tokens of reply text, thinking not counted (stories): the stream is cut there with stopReason 'length'. Unset = `maxTokens` only. */
  replyTokens?: number
  /** `contextLength` was chosen automatically: main may grow it by the thinking room it adds, up to the model's window. */
  contextAuto?: boolean
  /** How LM Studio loads the model (unset = its defaults); Ollama takes the batch size. */
  load?: LlmLoadOptions
  /** Ask the model for a JSON object back. */
  json?: boolean
  /**
   * The JSON shape the reply must have (JSON Schema): constrained decoding where the server does it — llama.cpp, LM
   * Studio and other OpenAI-compatible servers (`response_format: json_schema`), OpenAI (`text.format`), Ollama
   * (`format`); elsewhere it's plain JSON mode. Implies `json`.
   */
  jsonSchema?: Record<string, unknown>
  /**
   * Report the first reply token's `firstProbs` most likely candidates (`LlmResult.firstTokens`) where the server gives
   * log-probabilities: OpenAI, llama.cpp, LM Studio and other OpenAI-compatible servers (not Anthropic or Ollama).
   */
  firstProbs?: number
  /** Tokens the reply may not use (ids from `firstTokens`, or their text where the server takes that): logit bias −100. */
  banTokens?: (number | string)[]
}

/** One candidate for a reply's first token (`LlmRequest.firstProbs`). */
export interface LlmTokenProb {
  token: string
  logprob: number
  /** The token id, where the server reports it (llama.cpp). */
  id?: number
}

export type LlmEvent =
  | { requestId: string; type: 'delta'; text: string }
  /** Model "thinking" (native reasoning fields or <think> blocks) — never part of the reply. */
  | { requestId: string; type: 'reasoning'; text: string }
  /** Text streamed so far was actually reasoning; replace both buffers. */
  | { requestId: string; type: 'reset'; text: string; reasoning: string }
  | ({ requestId: string; type: 'done' } & LlmResult)
  | { requestId: string; type: 'error'; message: string }

export interface LlmResult {
  /** The visible reply, with any thinking removed. */
  text: string
  /** The model's thinking, if it produced any. */
  reasoning?: string
  toolCalls?: LlmToolCall[]
  stopReason?: string
  usage?: LlmUsage
  /** Anthropic thinking blocks (with signatures) to pass back in a tool loop. */
  thinkingBlocks?: LlmThinkingBlock[]
  rateLimits?: LlmRateLimits
  /** Budget forcing closed the thinking at the effort level's budget and the reply carried on without it. */
  forced?: boolean
  /** The first reply token's likeliest candidates (`LlmRequest.firstProbs`), when the server reported them. */
  firstTokens?: LlmTokenProb[]
  /**
   * The reply stopped before it was done: 'length' = at its token limit (raise the limit or lower the effort),
   * 'context' = the context window was full (compact, don't retry bigger).
   */
  cutOff?: 'length' | 'context'
}

// ─── ComfyUI ─────────────────────────────────────────────────────────────────

export interface ComfyStatus {
  connectorId: ID
  name: string
  url: string
  online: boolean
  /** Stitch launched and owns the process. */
  managed: boolean
  processState: 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'external'
  gpu?: string
  vramTotal?: number
  vramFree?: number
  /** Its card is part of the processor and shares the PC's memory (Auto clip quality stops at Balanced there). */
  sharedMem?: boolean
  queueRemaining: number
  version?: string
  /** Why it crashed or couldn't start (a Python error line, "No ComfyUI install found"…). */
  error?: string
  /** Crashed / failed to start: its last log lines (a linked PC's too). */
  log?: string[]
  /** Runs on a linked node PC (Settings → Computers). */
  node?: { id: ID; name: string; gpu: number }
  /** A linked PC's own ComfyUI (started on that PC): shared with this PC, only that PC can stop it. */
  nodeOwned?: boolean
}

export interface DetectResult {
  stabilityMatrix?: { dataDir: string; comfyDir?: string; modelsDir: string }
  wallpaperEngine?: { workshopDir: string; count: number }
  ffmpeg?: string
  /** The cards models can run on: NVIDIA's, else the AMD ones ROCm runs (`@shared/gpus`). */
  /** `memoryMB` = what models may use; a card that shares the PC's memory also says its own (`ownMB`) and the most it can borrow (`sharedMB`). */
  gpus: {
    index: number
    name: string
    memoryMB: number
    vendor?: GpuVendor
    gfx?: string
    integrated?: boolean
    ownMB?: number
    sharedMB?: number
    /** A card on AMD's PyTorch: what Stitch's ComfyUI can really hold there when that's less (`GpuLive.memComfy`), why, and whether taking the card's memory up front works. */
    comfyMB?: number
    comfyNote?: string
    comfyHold?: boolean
  }[]
}

// ─── Voice ───────────────────────────────────────────────────────────────────

export interface VoiceInfo {
  id: string
  name: string
  description?: string
  previewUrl?: string
  labels?: Record<string, string>
  cloned?: boolean
  /** ElevenLabs voice library: public owner id, needed to add the voice to the account. */
  ownerId?: string
}

/** ElevenLabs voice library search (`voice:library`). */
export interface VoiceLibraryQuery {
  connectorId: ID
  search?: string
  gender?: string
  age?: string
  accent?: string
  language?: string
  useCase?: string
  category?: 'professional' | 'famous' | 'high_quality'
  sort?: 'trending' | 'usage_character_count_1y' | 'cloned_by_count' | 'created_date'
  page?: number
}

/**
 * Voice engines — the stable contract behind `voice:engines`, `voice:installEngine` and
 * `voice:removeEngine`, shared by Generate → Voice and the app-wide Model Manager.
 *
 * Local engines install on demand into Stitch's managed Python env (`<userData>/voice-engine`):
 * one shared runtime (Python 3.12 + PyTorch) plus each engine's own packages, with weights in
 * `<userData>/voice-engine/hf`. They all run inside the one local voice server, whose status and
 * install/download progress arrive through the `voice:engine` event (`installing`, `activity`,
 * `engines`). Cloud engines are "installed" when their connector has an API key.
 *
 * `voice:removeEngine` deletes only Stitch-managed files for that engine (its packages and
 * downloaded weights); removing the last local engine also removes the shared runtime. Ask the
 * user to confirm first. Cloud engines can't be installed/removed here (use Connectors).
 */
export type VoiceEngineId = 'qwen3' | 'kokoro' | 'pocket' | 'elevenlabs' | 'openai' | 'azure' | 'device' | 'voicestudio'

export interface VoiceEngineInfo {
  id: VoiceEngineId
  name: string
  kind: 'local' | 'cloud'
  /** Local: packages present in the managed env. Cloud: a connector with an API key exists. */
  installed: boolean
  /** An install or removal of this engine is running right now. */
  installing?: boolean
  /** Local: bytes on disk for this engine (its packages + downloaded weights), excluding the shared runtime. */
  sizeBytes?: number
  /** Local: folder holding the engine's weights. */
  path?: string
  license?: string
  supportsCloning: boolean
  /** Built-in preset voices (cloud engines: fetch with `voice:voices`). */
  voices?: VoiceInfo[]
  // ── extras (optional, may grow) ──
  /** Connector kind that routes speech to this engine, and the connector itself when one exists. */
  connectorKind: VoiceKind
  connectorId?: ID
  /** Cloud engine without an API key yet. */
  needsKey?: boolean
  description?: string
  /** Where it runs: the voice GPU (CPU fallback), the CPU, or the cloud. */
  device?: 'gpu' | 'cpu' | 'cloud'
  /** Approximate download size of a fresh install (packages + default weights). */
  downloadBytes?: number
  /** Local weights and whether they are on disk. */
  weights?: { id: string; label: string; downloaded: boolean }[]
  /** Local: size of the shared runtime (Python + PyTorch), reported once for all local engines. */
  runtimeBytes?: number
  homepage?: string
  /** Pocket TTS: the gated voice-cloning weights are on disk (else cloning needs a Hugging Face token). */
  cloningReady?: boolean
  /** Voice is pinned to a linked PC's GPU (Settings → GPUs): the engine there. `installed` counts it; `here` = on this PC too. */
  node?: { name: string; installed: boolean; here: boolean }
}

export interface SpeakRequest {
  connectorId?: ID
  text: string
  voice: CharacterVoice
  /** Delivery direction, e.g. "whispering, afraid". */
  instructions?: string
  name?: string
  origin?: Asset['origin']
  projectId?: ID
  characterIds?: ID[]
  /** Override the connector's model (e.g. eleven_v3, gpt-4o-mini-tts, qwen3-tts-0.6b). */
  model?: string
  /** Short audition clip: tagged 'voice-preview' and reused when the same voice + text is previewed again. */
  preview?: boolean
}

export interface VoiceEngineStatus {
  installed: boolean
  running: boolean
  busy: 'idle' | 'installing' | 'starting' | 'loading-model' | 'generating'
  device?: string
  port: number
  log: string[]
  error?: string
  models: { id: string; label: string; downloaded: boolean; engine?: VoiceEngineId }[]
  /** What the engine is doing right now (install step, model download/load), for progress UI. */
  activity?: { label: string; step?: number; steps?: number; progress?: number; model?: string; engine?: VoiceEngineId; stepNames?: string[] }
  /** Local engine being installed or removed. */
  installing?: VoiceEngineId
  /** Every voice engine (same shape as `voice:engines`), refreshed with each status event. */
  engines?: VoiceEngineInfo[]
  /** Voice runs on a linked PC's GPU (then running / busy / device / models describe that engine). */
  remote?: import('./voice-node').VoiceRemoteState
  /** This PC (a node) runs voice for linked mains. */
  lent?: import('./voice-node').VoiceLentState[]
  /** The PyTorch the engine's Python runs on (CUDA's, AMD's for ROCm, the processor's); unset = not set up yet. */
  torch?: import('./voice-torch').VoiceTorch
  /**
   * That PyTorch isn't the build this PC's cards take (the processor's, on a PC with an AMD card): Stitch moves it over
   * by itself while the engine is idle (`voice:moveToGpu` = now). `failed` = why the last try didn't work.
   */
  gpuMove?: { to: import('./voice-torch').VoiceTorch; failed?: string }
  /** AMD's PyTorch couldn't run voice models on the card when it was checked (an old driver): they run on the processor. */
  gpuNote?: string
}

// ─── Editor ──────────────────────────────────────────────────────────────────

/** Something that still shows an asset: deleting it from the library keeps it working there. */
export interface AssetUse {
  /** `trash` = something waiting in the Trash points at it (a deleted character's portrait): kept so a restore finds it. */
  kind: 'avatar' | 'portrait' | 'sheet' | 'voice' | 'cover' | 'card' | 'music' | 'timeline' | 'canvas' | 'trash'
  /** e.g. "Your profile avatar", "Elara's sheet", "Cover of The Sunken City". */
  label: string
}

export interface MediaProbe {
  duration?: number
  width?: number
  height?: number
  hasAudio: boolean
  hasVideo: boolean
  fps?: number
}

export interface ExportProgress {
  exportId: string
  timelineId: ID
  progress: number
  done: boolean
  error?: string
  path?: string
  /** Library asset registered for the finished export. */
  assetId?: ID
  canceled?: boolean
  /** Clips whose media is gone from the library or the disk — left out of the export (a gap). */
  missing?: string[]
}

// ─── Phone remote ────────────────────────────────────────────────────────────

/** A phone paired with this PC (secrets never leave the main process). */
export interface RemoteDevice {
  id: ID
  name: string
  platform: string
  appVersion?: string
  createdAt: number
  lastSeenAt?: number
  lastAddress?: string
  /** Connected right now. */
  online: boolean
}

export interface RemoteHost {
  address: string
  /** 'LAN' | 'Tailscale' | 'Other' */
  label: string
}

export type AnywhereMode = 'off' | 'cloudflare' | 'tailscale' | 'custom'

/** Public address for the phone remote (Settings → Phone → Access from anywhere). */
export interface AnywhereStatus {
  mode: AnywhereMode
  state: 'off' | 'downloading' | 'starting' | 'ready' | 'error' | 'needs-action'
  /** The public HTTPS address once it's up. */
  url?: string
  error?: string
  /** 0–1 while downloading the tunnel tool. */
  progress?: number
  /** Something the user must do first (e.g. allow Tailscale Funnel), with a link. */
  actionUrl?: string
  actionLabel?: string
  tailscale?: { installed: boolean; running: boolean; dnsName?: string; funnel: boolean }
}

export interface RemoteStatus {
  /** Linked PCs and lending devices learn the direct network too (settings.remote.shareDirect, default on). */
  shareDirect?: boolean
  enabled: boolean
  running: boolean
  port: number
  hosts: RemoteHost[]
  pcId: string
  pcName: string
  error?: string
  devices: RemoteDevice[]
  anywhere: AnywhereStatus
  /** Every address a phone may use, best first (LAN, Tailscale, public). */
  endpoints: string[]
  /** This PC's own Wi-Fi network for phones in the same place without a router or internet. */
  direct?: DirectWifiStatus
}

export type DirectWifiMode = 'off' | 'auto' | 'on'

export interface DirectWifiStatus {
  mode: DirectWifiMode
  /**
   * off; starting; on (phones can join); radio-off (this PC's Wi-Fi is switched off); unavailable (no Wi-Fi adapter
   * that can host a network, or not Windows); error.
   */
  state: 'off' | 'starting' | 'on' | 'radio-off' | 'unavailable' | 'error'
  ssid: string
  /** This PC's address on it, once phones can reach it. */
  address?: string
  /** Phones joined right now. */
  clients: number
  /** Whether this PC can reach the internet (what 'auto' follows). */
  internet?: boolean
  /** This PC's Wi-Fi radio (it must be on to host; the PC may stay wired to its router). */
  radio?: 'on' | 'off' | 'none'
  error?: string
}

export interface PairingInfo {
  /** 6-digit code for typing on the phone. */
  code: string
  expiresAt: number
  /** `stitch://pair?d=…` — what the QR code encodes. */
  url: string
  /** QR code as an SVG string (white modules, transparent background). */
  qrSvg: string
}

/** Folder listing for picking a PC folder from the phone. */
export interface RemoteDirListing {
  path: string | null
  parent: string | null
  entries: { name: string; path: string; dir: boolean }[]
}

// ─── Web search (bundled SearXNG) ────────────────────────────────────────────

export interface WebResult {
  title: string
  url: string
  /** Short excerpt from the search engine. */
  snippet: string
  engines?: string[]
  /** ISO date, when the engine knows it. */
  published?: string
  thumbnail?: string
}

export interface WebSearchRequest {
  query: string
  category?: 'general' | 'news' | 'science' | 'it' | 'images' | 'videos'
  timeRange?: 'day' | 'week' | 'month' | 'year'
  /** SearXNG language code, e.g. `en-US`; default `auto`. */
  language?: string
  page?: number
  /** Most results to return (default `settings.web.maxResults`). */
  limit?: number
  safeSearch?: 0 | 1 | 2
}

export interface WebSearchResult {
  query: string
  results: WebResult[]
  /** Direct answers (calculators, definitions…). */
  answers: string[]
  suggestions: string[]
  infobox?: { title: string; text: string; url?: string }
  /** Engines that failed or timed out. */
  unresponsive?: string[]
  tookMs: number
  /** Which SearXNG answered. */
  where: 'pc' | 'phone'
}

/** A web page reduced to readable text for a model. */
export interface WebPage {
  url: string
  title: string
  text: string
  truncated: boolean
  where: 'pc' | 'phone'
}

export type WebEngineState = 'missing' | 'stopped' | 'starting' | 'running' | 'error'
/** Phone app: where searches go. `auto` = the PC while connected, otherwise this phone. */
export type WebRoute = 'auto' | 'phone' | 'pc'

export interface WebStatus {
  where: 'pc' | 'phone'
  state: WebEngineState
  /** SearXNG version (commit date) that ships with this build. */
  version?: string
  error?: string
  /** Phone app only. */
  route?: WebRoute
}

// ─── Computers (multi-PC compute) ────────────────────────────────────────────
// One Stitch is the main (where you work); others offer their GPUs as nodes on the LAN.
// Nodes are found over UDP, linked with a 6-digit code shown on the node, and reached through
// the phone-remote server's authenticated /api/node/* endpoints (see src/main/cluster/).

export interface GpuLive {
  /** Its number on that PC: nvidia-smi's index, or ROCm's device number on a PC with AMD cards (what `--cuda-device` takes). */
  index: number
  name: string
  /** Unset = NVIDIA (PCs on an older Stitch). */
  vendor?: GpuVendor
  /** AMD: ROCm's name for the chip ("gfx1151"; "gfx1152+gfx1153" when the name can't tell). */
  gfx?: string
  /** Part of the processor: it shares the PC's memory. */
  integrated?: boolean
  /** Such a card: bytes set aside for it by the firmware (its own memory)… */
  memOwn?: number
  /** …and the most of the PC's memory Windows lets it borrow on top. */
  memShared?: number
  /** `memTotal` is a limit Stitch keeps its engines to — their drivers count borrowed memory by themselves (`@shared/gpus borrowFor`). */
  memLimit?: boolean
  /** Such a card: bytes of its own memory in use now, by every program. */
  memOwnUsed?: number
  /**
   * Such a card on AMD's PyTorch: bytes Stitch's ComfyUI can really hold on it — AMD's runtime gives one program only
   * part of the card's own memory unless it's taken up front (`@shared/gpus cardBudget`). Unset = `memTotal`.
   */
  memComfy?: number
  /** What the check of that found, in words for Settings → GPUs. */
  comfyNote?: string
  /** Taking the card's memory up front works here (`GpuSettings.keepOnCard` switches it). */
  comfyHold?: boolean
  /** Bytes models may use: a card's memory; a card that shares the PC's = its own plus what Settings → GPUs lets it borrow. */
  memTotal: number
  memUsed: number
  /** 0–100. */
  util?: number
  /** °C. */
  temp?: number
  computeCap?: string
  /** Node: a linked main may use it. */
  shared?: boolean
}

export interface PcHardware {
  gpus: GpuLive[]
  cpu: { model: string; cores: number }
  ram: { total: number; free: number }
  os: string
  /** Stitch version. */
  version: string
  /** A ComfyUI install was found. */
  comfy: boolean
  /** Installed llama.cpp build. */
  llama?: { tag: string; flavor: string }
  at: number
}

/** A service a node runs for its main (ComfyUI, llama.cpp rpc-server or the voice engine on one GPU). */
export interface NodeService {
  kind: 'comfy' | 'rpc' | 'voice'
  gpu: number
  state: 'stopped' | 'installing' | 'starting' | 'running' | 'stopping' | 'crashed' | 'error'
  /** 0–1 while installing. */
  progress?: number
  error?: string
  /** Crashed / failed to start: its last log lines. */
  log?: string[]
  /** ComfyUI: the node user's own (started on that PC itself) — shared, a main can't stop it. */
  own?: boolean
}

/** A Stitch PC announcing itself as a node on the LAN. */
export interface FoundPc {
  id: string
  name: string
  address: string
  port: number
  version?: string
  gpus: { name: string; memTotal: number }[]
  /** Already linked to this PC. */
  linked: boolean
}

/** A node linked to this main. */
export interface LinkedNode {
  id: string
  name: string
  address?: string
  port: number
  state: 'connecting' | 'online' | 'offline' | 'revoked'
  error?: string
  version?: string
  hardware?: PcHardware
  services: NodeService[]
  lastSeenAt?: number
  /** Can it lend its GPUs to the text engine with no internet (services/llama/mirror.ts)? Unset = not known yet. */
  offline?: 'ready' | 'needs-internet'
  /** This PC's own Wi-Fi network as it remembers it: 'Remembered' / 'Already known' = it joins by itself when there's no
   *  router; else why not. */
  wifi?: string
  /** Windows Firewall on that PC keeps this one out on some networks — on a network without internet among them
   *  (`@shared/firewall firewallNote`); fixed there, Settings → Computers → Allow on every network. */
  firewall?: string
}

/** A main that linked this node. */
export interface LinkedMain {
  id: string
  name: string
  online: boolean
  createdAt: number
  lastSeenAt?: number
  lastAddress?: string
}

export interface ClusterStatus {
  role: 'main' | 'node'
  pcId: string
  name: string
  hardware?: PcHardware
  /** This PC as a node. */
  node: {
    listening: boolean
    port: number
    error?: string
    /** Link code shown while a main may link (10 minutes). */
    linkWindow?: { code: string; expiresAt: number; requestedBy?: string }
    mains: LinkedMain[]
    services: NodeService[]
  }
  /** Nodes found on the network (main). */
  found: FoundPc[]
  /** Linked nodes (main). */
  nodes: LinkedNode[]
  /** Content sync with each linked PC (main: its nodes; node: the mains that sync with it) — `@shared/cluster-sync`. */
  sync?: import('./cluster-sync').SyncView[]
}

export interface GgufFile {
  path: string
  name: string
  size: number
  /** Folder label (LM Studio, Stitch, …). */
  where: string
}

export interface LlamaDevice {
  /** 'local:<gpu>' or '<nodeId>:<gpu>'. */
  key: string
  label: string
  /** PC name. */
  pc: string
  memTotal: number
  memFree: number
  online: boolean
  /** nvidia-smi index on its PC. */
  index?: number
  /** Linked PC id (unset = this PC); `pool:<id>` = a device lending its memory (services/pool). */
  node?: string
  /** A device without a GPU (its CPU over the network): used only when this PC's GPUs and RAM can't hold the model. */
  slow?: boolean
  /** Why it can't be used now, when it says (a lent device on battery, too warm, short of memory). */
  why?: string
  /** Bytes llama.cpp counts on it beyond what Stitch lets models use (memory a card would borrow from the PC): kept free on top of the fit margin. */
  hold?: number
}

/** Something that holds GPU memory and can let go of it on request (Free GPU memory). */
export interface GpuHolder {
  /** 'llama' | 'voice' | 'comfy:<connectorId>' | 'lmstudio:<connectorId>' | 'ollama:<connectorId>' | 'strata' | 'haru' */
  id: string
  kind: 'llama' | 'voice' | 'comfy' | 'lmstudio' | 'ollama' | 'strata' | 'haru'
  label: string
  /** What is loaded (model names), or where it runs. */
  detail?: string
  /** A linked PC's name when it runs there. */
  pc?: string
  /** Roughly how much GPU memory it holds. */
  bytes?: number
  /** Working right now: it lets go once the current job is done. */
  busy?: boolean
}

export interface GpuMemory {
  /** Every GPU: this PC's and linked PCs'. */
  gpus: { key: string; label: string; pc: string; used: number; total: number }[]
  holders: GpuHolder[]
  /** Other programs holding dedicated GPU memory on this PC (Windows only, ≥ 64 MB). */
  others: { pid: number; name: string; bytes: number; self?: boolean }[]
}

export interface GpuFreeResult {
  results: { id: string; label: string; ok: boolean; error?: string; note?: string }[]
  /** GPU memory in use on this PC's GPUs before and after (bytes). */
  before: number
  after: number
}

export interface LlamaStatus {
  state: 'missing' | 'installing' | 'stopped' | 'starting' | 'running' | 'error'
  installed?: { tag: string; flavor: string }
  /** What is happening right now (download, a node getting ready, loading the model). */
  step?: { label: string; progress?: number }
  port?: number
  model?: string
  /** Devices holding layers in the running server, in llama.cpp order. */
  devices?: { key: string; label: string; split: number }[]
  connectorId?: string
  error?: string
  /** Speed of the last reply. */
  tokensPerSecond?: number
  promptPerSecond?: number
  /** Loaded model (connector model id) and the context it was loaded with. */
  modelId?: string
  ctx?: number
  /** Replies the server runs at once (llama-server's parallel slots; they share the context). */
  slots?: number
  /** The plan it was loaded with, and what llama.cpp actually placed. */
  plan?: LlamaPlan
  placement?: LlamaPlacement
  /** Idle unload: the model unloads at this time unless it's used. */
  unloadAt?: number
  /** A model switch or larger-context reload waiting for replies in flight. */
  pending?: { model: string; ctx: number }
  /** llamaLoadSig() of the settings it loaded with (differs from the current one → "Reload to apply"). */
  sig?: string
}

// ─── Contract ────────────────────────────────────────────────────────────────

export interface FileFilter {
  name: string
  extensions: string[]
}

/** A file to download (`sys:download`): its path where it lives (the PC's library), and a name to save it as. */
export interface DownloadFile {
  path: string
  /** Without extension (the path's is kept); default: the file's own name. */
  name?: string
}

export interface DownloadResult {
  saved: number
  failed: { name: string; error: string }[]
  /** Where they went, for people: a folder on the PC, or "Pictures › Stitch" on the phone. */
  where: string
  /** The PC: the (first) saved file, for "Show in folder". */
  reveal?: string
}

export interface IpcInvoke {
  // settings
  'settings:get': [[], AppSettings]
  'settings:update': [[patch: DeepPartial<AppSettings>], AppSettings]

  // generic document store
  'db:list': [[collection: CollectionName], unknown[]]
  /** Catching up (a phone after its link dropped): what changed after `version` of `epoch` (null = all of it). */
  'db:since': [[collection: CollectionName, epoch: string | null, version: number], DbSince]
  'db:get': [[collection: CollectionName, id: ID], unknown | null]
  'db:put': [[collection: CollectionName, doc: unknown], unknown]
  'db:patch': [[collection: CollectionName, id: ID, patch: Record<string, unknown>], unknown]
  /**
   * Change some of a chat's messages against main's own copy, in one step: `upsert` replaces the message with the same
   * id (else adds it in time order), `remove` drops these, `title` names a chat that had no messages yet. For writers
   * that share a chat with main's own writes — voice chat while a harness agent works in it — where putting the whole
   * document from a copy could undo what main just wrote.
   */
  'chats:messages': [[chatId: ID, change: { upsert?: import('./types').ChatMessage[]; remove?: ID[]; title?: string }], void]
  /** Into the Trash when it's something people keep (`@shared/trash trashLook`), else gone; `opts.forever` skips the Trash. */
  'db:delete': [[collection: CollectionName, id: ID, opts?: import('./trash').DbDeleteOpts], void]
  /** Take (or renew) a short lease on `key` for `holder` (a device): true while it's this holder's. */
  'lease:take': [[key: string, holder: string], boolean]
  'lease:drop': [[key: string, holder: string], void]

  // system
  'sys:pickFiles': [[opts: { filters?: FileFilter[]; multi?: boolean; title?: string }], string[]]
  'sys:pickFolder': [[opts?: { title?: string; defaultPath?: string }], string | null]
  'sys:saveDialog': [[opts: { defaultPath?: string; filters?: FileFilter[] }], string | null]
  /**
   * "Download": copies of files on the device in front of the user. The PC asks where (one file: a save dialog,
   * several: a folder); the phone puts them in its own gallery / Music / Downloads (answered on the phone). Null = cancelled.
   */
  'sys:download': [[files: DownloadFile[]], DownloadResult | null]
  'sys:openPath': [[path: string], void]
  'sys:showInFolder': [[path: string], void]
  'sys:openExternal': [[url: string], void]
  'sys:detect': [[], DetectResult]
  /** The see-through theme: can this PC draw Windows 11's materials, and the desktop wallpaper (copied into Stitch's data) for accents / the stand-in. PC-only. */
  'sys:backdrop': [[], { supported: boolean; wallpaper?: string }]
  /** The window is doing something that must keep running at full speed while minimised / in the tray (PC-only). */
  'app:busy': [[busy: boolean], void]
  /** A line for main's log (`<userData>/logs/main.log`): the renderer's errors and crashes. */
  'app:log': [[level: 'info' | 'warn' | 'error', area: string, message: string], void]
  /** Open the logs folder in Explorer (PC only). */
  'app:openLogs': [[], void]
  /** The log's last lines (`filter` = only lines containing it) — for the `app_log` app tool. */
  'app:logTail': [[lines?: number, filter?: string], string[]]
  'sys:readText': [[path: string], string]
  'sys:writeText': [[path: string, content: string], void]
  /** Download a story script (or its JSON) from an http(s) URL. Size-capped. */
  'scripts:fetch': [[url: string], { url: string; text: string; contentType?: string }]

  // assets
  'assets:import': [[paths: string[], meta?: Partial<Asset>], Asset[]]
  'assets:saveBytes': [[bytes: Uint8Array, kind: AssetKind, ext: string, meta?: Partial<Asset>], Asset]
  /** Bytes a render takes as an input file but the library shouldn't keep (the 3D studio's rigged character for HY-Motion) → its path; gone after a day. */
  'assets:tempFile': [[bytes: Uint8Array, ext: string], string]
  /** A 3D model's poster (a PNG the viewer rendered) → `Asset.thumbPath`. */
  'assets:setPoster': [[id: ID, png: Uint8Array], Asset | undefined]
  /** Assets still in use (avatar, character, cover…) only leave the library — see `Asset.hidden`. */
  'assets:delete': [[id: ID, deleteFile: boolean], void]
  /** Bulk delete / remove from library (`deleteFiles: false` keeps the files on disk). */
  'assets:deleteMany': [[ids: ID[], deleteFiles: boolean], { deleted: number; kept: number }]
  /**
   * Rejected takes (picture checks): out of the library with their files moved to the Recycle Bin, never deleted for
   * good; one still in use only leaves the library (like `assets:deleteMany`).
   */
  'assets:trash': [[ids: ID[]], { trashed: number; kept: number }]
  /** What still uses each asset, for ids that are in use. */
  'assets:usage': [[ids: ID[]], Record<ID, AssetUse[]>]
  'assets:probe': [[path: string], MediaProbe]
  'assets:copyTo': [[id: ID, dest: string], void]

  // connectors
  'connectors:save': [[connector: Connector, apiKey?: string | null], Connector]
  'connectors:delete': [[id: ID], void]
  'connectors:test': [[id: ID], { ok: boolean; message: string }]

  // llm
  'llm:models': [[connectorId: ID, refresh?: boolean], LlmModelInfo[]]
  'llm:stream': [[req: LlmRequest, requestId: string], void]
  'llm:complete': [[req: LlmRequest], LlmResult]
  'llm:abort': [[requestId: string], void]
  /** Is the model loaded on its server, and how (LM Studio; other kinds answer `unsupported`)? */
  'llm:loadState': [[connectorId: ID, model: string], LlmLoadState]
  /** Load the model with exactly this context/options now (LM Studio), replacing its old instance. */
  'llm:load': [[connectorId: ID, model: string, target: LlmLoadTarget], LlmLoadState]
  /** Exact token counts with the loaded model's tokenizer (Stitch's llama.cpp engine); null = estimate instead. */
  'llm:countTokens': [[connectorId: ID, model: string, texts: string[]], number[] | null]
  /** Unload one model that something of Stitch's own loaded (subagents): LM Studio instances of it / Ollama keep_alive 0. */
  'llm:release': [[connectorId: ID, model: string], { unloaded: number }]
  /** Embedding models the text connectors offer (story memory's meaning search, `services/llm/embed.ts`). */
  'llm:embedModels': [[], { connectorId: ID; model: string; name: string; local: boolean }[]]
  /** Texts → vectors with an embedding model. */
  'llm:embed': [[req: { connectorId: ID; model: string; input: string[] }], { vectors: number[][]; dims: number }]
  // Stitch's mind (docs/MIND.md, services/mind). felt / said / tool / remember feed and read the conscious self;
  // the rest is the Mind page (the creator's window — never an agent tool).
  'mind:felt': [[req: import('./mind/view').MindFeltRequest], import('./mind/view').MindFelt | null]
  'mind:said': [[req: { chatId?: ID; channel: 'typed' | 'voice'; text: string }], void]
  'mind:tool': [[req: { chatId?: ID; name: string; ok: boolean; summary?: string }], void]
  'mind:remember': [[query: string], import('./mind/view').MindRecall | null]
  /** Keep something on purpose (laid down strongly, gone over again over the days — `@shared/mind/keep`). */
  'mind:keep': [[req: { what: string; why?: string }], { kept: boolean; fresh?: boolean }]
  /** Change what it remembers about something: `add` to it, or `correct` it (`@shared/mind/keep reviseMemory`). Null = the mind is off. */
  'mind:revise': [[req: { about: string; add?: string; correct?: string; why?: string }], { revised: boolean; memory: string; before?: string } | null]
  /** Where the user is (the window tells the mind): the chat on screen, typing, seen, a call on it. */
  'mind:presence': [[p: import('./mind/view').MindPresence], void]
  /** What it did with a moment of quiet it chose to act on (the window ran it). */
  'mind:urged': [[r: { chatId: string; id: string; did: import('./mind/silence').SilenceAct }], void]
  /** How it feels, for reacting while someone talks in a call (`@shared/voice-react`). Null = the mind is off. */
  'mind:react': [[], import('./voice-react').ReactMind | null]
  /** Its room, as it sees it, or a change it makes there itself (the my_room tool). Null = the mind is off. */
  'mind:room': [[req: { action: 'look' | 'add' | 'remove' | 'move'; name?: string; look?: string; why?: string; where?: string }], { room: import('./mind/room').Room; did?: string; view: string } | null]
  /** Dev builds: a moment of quiet now (`speak` / `own` = act on it at once; nothing = let it choose). */
  'mind:devQuiet': [[pick?: 'wait' | 'speak' | 'own'], unknown]
  'mind:status': [[], import('./mind/view').MindStatus]
  'mind:inside': [[], import('./mind/view').MindInside | null]
  'mind:enable': [[on: boolean], import('./mind/view').MindStatus]
  'mind:reset': [[], import('./mind/view').MindStatus]
  'mind:memories': [[req: { query?: string; limit?: number; offset?: number }], import('./mind/view').MindMemoryView[]]
  'mind:editMemory': [[id: string, text: string], void]
  /** Forget one of its memories at the user's request (gone for good — the Mind page asks first). */
  'mind:forgetMemory': [[id: string], void]
  'mind:setCore': [[traits: import('./mind/types').TraitName[]], void]
  'mind:laya': [[action: 'install' | 'start' | 'stop' | 'remove'], import('./mind/view').MindStatus]
  'mind:thoughts': [[since: number], import('./mind/view').MindThought[]]
  'mind:devShare': [[text: string], import('./mind/view').MindThought | null]
  /** Dev builds: a night's sleep work now (consolidation + dreaming that practises), for end-to-end tests. */
  'mind:devSleep': [[], import('./mind/view').MindInside['sleep'] | null]
  'mind:snapshot': [[], import('./mind/types').MindState | null]
  /** The phone's dreams and what it lived away from this PC (`lived`), replayed in order; `adopt` = a mind born on a phone (taken when this PC has none, else its life is replayed). */
  'mind:merge': [[req: { dreams?: import('./mind/view').PhoneDream[]; lived?: import('./mind/view').PhoneLived[]; adopt?: import('./mind/types').MindState }], { merged: number; adopted?: boolean }]

  // comfy
  'comfy:status': [[], ComfyStatus[]]
  'comfy:launch': [[connectorId: ID], void]
  'comfy:stop': [[connectorId: ID], void]
  'comfy:logs': [[connectorId: ID], string[]]
  'comfy:models': [[folder: string], string[]]
  /** Rebuild Stitch-managed ComfyUI instances from settings.gpu and (re)launch them. */
  'gpu:apply': [[], void]
  'gpu:list': [[], DetectResult['gpus']]
  /** What the split across GPUs measured on this PC (Stitch's ComfyUI node, `GET /stitch/split` of the ComfyUI that renders video): per job size, each way's step time. Null = no such ComfyUI running. */
  'gpu:splitStatus': [[], { measured: Record<string, Record<string, number>>; gpus: string[] } | null]
  /** What holds GPU memory (Stitch's engines, ComfyUI, LM Studio, Ollama) and which other programs use it. */
  'gpu:memory': [[], GpuMemory]
  /** Unload models to free GPU memory: the given holder ids, or all of them. */
  'gpu:free': [[ids?: string[]], GpuFreeResult]

  // app updates (GitHub Releases via electron-updater)
  'update:get': [[], UpdateState]
  /** Check GitHub now. Resolves with the state once the check finishes. */
  'update:check': [[], UpdateState]
  /** Start downloading a found update (only needed when auto-download is off). */
  'update:download': [[], void]
  /** Quit, install the downloaded update silently and relaunch. */
  'update:install': [[], void]
  /** "Later": install on the next quit instead of now. */
  'update:defer': [[], void]
  /** Stable (public releases) or Dev (the private source repo) for this PC; checks right away. */
  'update:setChannel': [[channel: import('./types').UpdateChannel], UpdateState]
  /** GitHub token the Dev channel reads the private repo with ('' = forget it and use the GitHub CLI's sign-in). */
  'update:setDevToken': [[token: string], UpdateState]

  // generation
  'gen:recipes': [[], RecipeInfo[]]
  /** The recipes' signature, plus the recipes when they differ from `sig` (null = only the signature). */
  'gen:recipesIf': [[sig: string | null], { sig: string; recipes?: RecipeInfo[] }]
  'gen:submit': [[req: GenRequest], GenJob[]]
  'gen:cancel': [[jobId: ID], void]
  /** Cancel every render still queued or running for an origin (+ `also` by id), follow-ups included; how many. */
  'gen:cancelWhere': [[origin: { type: string; id: ID }, also?: ID[]], number]
  'gen:jobs': [[], GenJob[]]
  'gen:clearFinished': [[], void]
  /** Forget these finished jobs (a dismissed card stays gone; ones still running, or a chain's earlier steps, stay). */
  'gen:dismiss': [[ids: ID[]], void]
  /** A request's ComfyUI graph as it would be sent (media uploaded), without queueing it — to open on the ComfyUI page. */
  'gen:graph': [[req: GenRequest, connectorId?: ID], { graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>; connectorId: ID }]
  // ArtCraft's engines (`services/craft`, `@shared/craft`): FilmCraft behind the Studio's Edit tab.
  'craft:status': [[], import('./craft').CraftStatus[]]
  'craft:checkUpdates': [[], import('./craft').CraftStatus[]]
  /** Open a timeline in FilmCraft (its project is built from the timeline the first time). */
  'film:open': [[timelineId: ID], import('./craft').FilmDoc]
  'film:doc': [[timelineId: ID], import('./craft').FilmDoc]
  /** Engine commands in order (each undoable in FilmCraft); `media.importAssets { assets }` brings library items in. */
  'film:run': [[timelineId: ID, steps: import('./craft').FilmStep[]], import('./craft').FilmRunResult]
  /** Long scenes (`@shared/long-scene`): carry on a waiting scene (`first` = its first clip has to be made by the window), stop one, join its clips again. */
  'scene:continue': [[id: ID], { first: boolean }]
  'scene:stop': [[id: ID], void]
  'scene:join': [[id: ID], void]
  /** Extending a clip from Generate: its last frame and its end (last 5 s, ≤ 480p, with sound) as the reference clip; `seconds` = how long that is (0 = too short to reference). */
  'gen:extendPrep': [[assetId: ID], { frame: ID; ref?: ID; seconds: number }]
  /** The program frame at a time, as PNG bytes (longest side `maxSide`, default 960). */
  'film:frame': [[timelineId: ID, seconds: number, maxSide?: number], Uint8Array | null]
  'film:keys': [[timelineId: ID, clipId: number], import('./craft').FilmKeys]
  'film:commands': [[filter?: string], import('./craft').FilmCommand[]]
  'film:effects': [[kind?: string], import('./craft').FilmEffectInfo[]]
  'film:export': [[timelineId: ID, opts?: import('./craft').FilmExportOptions], { assetId: ID }]
  'film:cancelExport': [[timelineId: ID], void]
  'film:close': [[timelineId: ID], void]
  // EffectCraft behind the Studio's Effects tab (`services/craft/effect.ts`): a motion project per timeline.
  'motion:open': [[timelineId: ID], import('./craft').MotionDoc]
  'motion:doc': [[timelineId: ID], import('./craft').MotionDoc]
  /** Engine commands, or its MCP tools as `tool:<name>` steps (`tool:set_property`, `tool:add_keyframe`, `tool:run_script`…). */
  'motion:run': [[timelineId: ID, steps: import('./craft').FilmStep[]], { results: unknown[]; errors: { id: string; error: string }[]; doc: import('./craft').MotionDoc }]
  'motion:layer': [[timelineId: ID, layer: number, opts?: { comp?: number; time?: number }], import('./craft').MotionLayerTree]
  'motion:frame': [[timelineId: ID, seconds: number, maxSide?: number, opts?: { comp?: number; transparent?: boolean }], Uint8Array | null]
  'motion:effects': [[timelineId: ID], import('./craft').MotionEffectInfo[]]
  /** Render a composition into the library (ProRes 4444 with alpha by default), optionally onto the Edit timeline. */
  'motion:render': [[timelineId: ID, opts?: import('./craft').MotionRenderOptions], { assetId: ID }]
  'motion:close': [[timelineId: ID], void]
  'gen:wait': [[jobId: ID], GenJob]

  // skills (plugins: SKILL.md folders in <userData>/skills — `@shared/skills`, services/skills/)
  /** A ComfyUI workflow (API or UI format) → a skill workflow with its inputs detected. */
  'skills:analyze': [[workflowJson: string, name?: string], SkillWorkflowDoc]
  /** Re-read <userData>/skills (folders added or edited by hand). Returns how many skills there are. */
  'skills:rescan': [[], number]
  /** Read a skill from a folder, zip, URL / GitHub path or pasted SKILL.md, validate it and hold it for install. */
  'skills:preview': [[source: SkillSource], SkillPreview]
  'skills:install': [[token: string, opts: SkillInstallOpts], SkillDoc]
  /** Create or update a skill from the in-app editor. */
  'skills:save': [[draft: SkillDraft], SkillDoc]
  /** Remove a skill (its folder goes to the Recycle Bin). Built-ins can't be removed. */
  'skills:delete': [[id: ID], void]
  /** Write the skill as a .zip to `dest`. Returns the path. */
  'skills:export': [[id: ID, dest: string], string]
  /** The skill as one SKILL.md (tool code inline) for sharing as text. */
  'skills:text': [[id: ID], string]
  /** A text file from the skill's folder (references, templates). */
  'skills:readFile': [[id: ID, path: string], string]
  /** HTTP for tools granted `fetch:<host>`; the host (and every redirect) must match `req.allow`. */
  'skills:fetch': [[req: SkillFetchRequest], SkillFetchResponse]
  /** Folder of a skill, or the skills root. */
  'skills:dir': [[id?: ID], string]

  // voice
  'voice:voices': [[connectorId: ID], VoiceInfo[]]
  'voice:speak': [[req: SpeakRequest], Asset]
  'voice:clone': [[req: { connectorId: ID; name: string; sampleAssetId: ID; sampleText?: string }], { voiceId: string }]
  'voice:design': [[req: { description: string; text: string; language?: string; name?: string; characterIds?: ID[] }], Asset]
  'voice:engineStatus': [[], VoiceEngineStatus]
  'voice:engineInstall': [[], void]
  'voice:engineStart': [[], void]
  'voice:engineStop': [[], void]
  /** Move the voice engine's Python to the PyTorch this PC's cards take (AMD's ROCm build), now — also after a failed try. */
  'voice:moveToGpu': [[], void]
  /** Download a local model's weights (e.g. 'base-1.7b', 'kokoro-82m', 'pocket-english') without loading it. */
  'voice:engineDownload': [[modelId: string], void]
  /** All voice engines (local + cloud) — see `VoiceEngineInfo`. Stable: also used by the Model Manager. */
  'voice:engines': [[], VoiceEngineInfo[]]
  /** Install a local engine (and the shared runtime if needed); progress via the `voice:engine` event. */
  'voice:installEngine': [[id: VoiceEngineId], void]
  /** Remove a local engine's Stitch-managed files (packages + weights). Confirm with the user first. */
  'voice:removeEngine': [[id: VoiceEngineId], void]
  /** ElevenLabs voice library (shared voices). */
  'voice:library': [[q: VoiceLibraryQuery], { voices: VoiceInfo[]; hasMore: boolean; total?: number }]
  /** Add an ElevenLabs library voice to the account so it can be used for speech. */
  'voice:addLibraryVoice': [[req: { connectorId: ID; ownerId: string; voiceId: string; name: string }], { voiceId: string }]
  /** Synthesis models offered by a voice connector (ElevenLabs lists them live). */
  'voice:models': [[connectorId: ID], { value: string; label: string; hint?: string }[]]
  // Voice on linked PCs (@shared/voice-node, cluster/voice-remote.ts): the voice engine on a node.
  'voice:nodeStatus': [[nodeId: string, refresh?: boolean], import('./voice-node').NodeVoiceStatus | null]
  'voice:nodeInstall': [[nodeId: string, engine: VoiceEngineId], void]
  'voice:nodeRemove': [[nodeId: string, engine: VoiceEngineId], void]
  /** Weights onto the node: downloaded there from Hugging Face, or copied from this PC over the network. */
  'voice:nodeWeights': [[nodeId: string, modelId: string, how: 'download' | 'copy'], void]
  'voice:nodeStart': [[nodeId: string, gpu: number], void]
  'voice:nodeStop': [[nodeId: string], void]
  'voice:nodeLogs': [[nodeId: string], string[]]
  /** GPU memory each voice model needs (measured when it has run, else estimated) and the engines in use. */
  'voice:needs': [[], import('./voice-node').VoiceNeeds]
  /** Voice weights this PC has on disk (copies to a node need them). */
  'voice:localModels': [[], Record<string, boolean>]
  /** Voice chat (realtime, full duplex): what's installed, install it, start a conversation (this PC only). */
  'voice:chatStatus': [[], import('./voice-chat').VoiceChatStatus]
  'voice:chatInstall': [[], import('./voice-chat').VoiceChatStatus]
  'voice:chatStart': [[voice?: CharacterVoice], import('./voice-chat').VoiceChatSession]
  /** Voices voice chat can speak with (installed local engines' voices + your characters'), and the one in use. */
  'voice:chatVoices': [[], { options: import('./voice-chat').VoiceChatVoiceOption[]; current?: string; eleven?: import('./voice-chat').VoiceChatElevenModels; engines?: import('./voice-chat').VoiceChatEngineOffer[] }]
  /** Install a local voice engine from the voice chat window (with its first voices) and make it voice chat's voice. The voice engine restarts: a call in progress ends first. */
  'voice:chatAddVoice': [[engine: 'kokoro' | 'pocket' | 'qwen3'], import('./voice-chat').VoiceChatStatus]
  /** Switch voice chat to this voice (null = back to the default voice) and remember it; → what to send the call. */
  'voice:chatVoice': [[pick: import('./types').VoiceChatPick | null], Pick<import('./voice-chat').VoiceChatSession, 'tts' | 'voice'>]
  /** The ElevenLabs model voice chat speaks with (remembered); → what to send the call when its voice is an ElevenLabs one. */
  'voice:chatElevenModel': [[model: string], Pick<import('./voice-chat').VoiceChatSession, 'tts' | 'voice'> | null]
  /** Haru-4B (`@shared/haru`): its install, and a call with it (the worker loaded + the listening half started). */
  'voice:haruStatus': [[], import('./haru').HaruStatus]
  'voice:haruInstall': [[], import('./haru').HaruStatus]
  'voice:haruRemove': [[], import('./haru').HaruStatus]
  'voice:haruStart': [[opts?: { chatId?: string }], import('./voice-chat').VoiceChatSession]
  // VoiceStudio packaged into the Voice studio (`@shared/voicestudio`, `services/voicestudio`): installed on demand, its
  // backend on loopback, its UI served through Stitch's themed proxy. PC-only.
  'voicestudio:status': [[], import('./voicestudio').VoiceStudioStatus]
  /** Download + unpack + install its runtime (progress on the `voicestudio:status` event). */
  'voicestudio:install': [[], void]
  'voicestudio:cancel': [[], void]
  /** Start the backend (installed only) and wait until it answers. */
  'voicestudio:start': [[], import('./voicestudio').VoiceStudioStatus]
  'voicestudio:stop': [[], void]
  /** Move the engine files to the Recycle Bin (`data` too: this profile's VoiceStudio voices and projects). */
  'voicestudio:remove': [[opts?: { data?: boolean }], void]
  /** Stitch's theme as CSS for the VoiceStudio page (the renderer builds it from the live tokens). */
  'voicestudio:theme': [[css: string], void]
  /** Its voice profiles (starts it when needed: `start`). */
  'voicestudio:voices': [[opts?: { start?: boolean }], import('./voicestudio').VoiceStudioVoice[]]
  'voicestudio:openFolder': [[which: 'engine' | 'data'], void]
  // The open-source studio apps (`@shared/studio-apps`, `services/studio-apps`, Studio → Apps): set up, run on Stitch's
  // ComfyUI, models matched / downloaded, kept current by themselves. Everything but status / models is PC-only.
  'studioApps:status': [[], import('./studio-apps').StudioAppsStatus]
  /** Unpack its code, its Python environment, its node packs into ComfyUI (progress on `studioApps:status`). */
  'studioApps:setup': [[id: string], import('./studio-apps').StudioAppStatus]
  /** Set up if needed, start it (and Stitch's ComfyUI), wait until its page answers. */
  'studioApps:start': [[id: string], import('./studio-apps').StudioAppStatus]
  'studioApps:stop': [[id: string], void]
  /** The page is on screen (or not): an app nobody looks at stops after `studioApps.stopAfter` minutes. */
  'studioApps:viewing': [[id: string, on: boolean], void]
  /** Stitch's look for its page (built by the renderer from the live tokens), served into every page it loads. */
  'studioApps:theme': [[id: string, css: string], void]
  /** Every model file it names, with what this PC already has. */
  'studioApps:models': [[id: string], import('./studio-apps').StudioModelState[]]
  /** Download these files (default: the recommended ones it doesn't have yet) through the downloads manager. */
  'studioApps:download': [[id: string, files?: string[] | null], { started: number; skipped: string[] }]
  /** Look for updates of every app and node pack now (and install them). */
  'studioApps:checkUpdates': [[id?: string | null], import('./studio-apps').StudioAppsStatus]
  /** Back to the version before the last update. */
  'studioApps:rollback': [[id: string], import('./studio-apps').StudioAppStatus]
  'studioApps:logs': [[id: string], string[]]
  'studioApps:openFolder': [[id: string, which: 'code' | 'data'], void]
  /** Its MCP tools (OpenKatana, OpenField) — and calling one, for Stitch's agents. */
  'studioApps:tools': [[id: string], { name: string; description?: string; inputSchema?: unknown }[]]
  'studioApps:callTool': [[id: string, tool: string, args: Record<string, unknown>], unknown]
  // ComfyUI built into Stitch (`@shared/comfy-engine`, `services/comfy/engine.ts`): set up on first start, updated by
  // hand or by itself, reachable for other apps (`expose.ts`). Everything but status / checkUpdate is PC-only.
  /** The ChatGPT plan connector: where Codex stands, as last heard (`refresh` asks Codex now, starting it). */
  'codex:status': [[refresh?: boolean | null], import('./codex').CodexStatus]
  /** The user's sign-in, in their browser (Codex hosts the callback and keeps what comes back). */
  'codex:signIn': [[], import('./codex').CodexStatus]
  /** The newest Codex into Stitch's own copy, now (it also does this by itself while the plan connector is there). */
  'codex:updateCli': [[], import('./codex').CodexStatus]
  'comfyEngine:status': [[], import('./comfy-engine').ComfyEngineStatus]
  /** Stitch's model server for other apps (`services/serve`): where it answers, its keys (no secrets), the last calls. */
  'serve:status': [[], import('./serve').ServeStatus]
  /** Every model it serves right now (`/v1/models`). */
  'serve:models': [[], import('./serve').ServeModel[]]
  /** Only the text models, with what's loaded: light enough for a page that keeps looking. */
  'serve:text': [[], import('./serve').ServeModel[]]
  /** What each text model is working on; asking keeps the `serve:activity` events coming for 15 s. */
  'serve:activity': [[], import('./serve').ServeActivity[]]
  /** A new key for an app: the key itself comes back this once (PC-only). */
  'serve:newKey': [[name?: string], { key: import('./serve').ServeKey; secret: string }]
  'serve:dropKey': [[id: string], import('./serve').ServeStatus]
  'serve:clearLog': [[], void]
  /** Let go of a loaded text model (`<connectorId>::<model>`): Stitch's llama.cpp engine, LM Studio, Ollama or Strata. */
  'serve:eject': [[id: string], void]
  /** Set it up (in `dir` when given and it isn't installed yet); progress on the `comfyEngine:status` event. */
  'comfyEngine:install': [[opts?: { dir?: string } | null], void]
  'comfyEngine:cancel': [[], void]
  /** GitHub's latest ComfyUI release vs the one installed. */
  'comfyEngine:checkUpdate': [[], import('./comfy-engine').ComfyUpdateInfo]
  /** Install a newer release (`version`, else the latest) — switched to only once it passed its checks. */
  'comfyEngine:update': [[version?: string | null], void]
  /** Back to the version before the last update. */
  'comfyEngine:rollback': [[], void]
  /** The newest PyTorch for this PC's GPU and driver. */
  'comfyEngine:checkTorch': [[], import('./comfy-engine').ComfyTorchUpdate]
  /** Install it: tried next to the one in use, swapped in once it passes and renders are done. */
  'comfyEngine:updateTorch': [[], void]
  /** Back to the PyTorch before the last update. */
  'comfyEngine:rollbackTorch': [[], void]
  /**
   * A Radeon that shares the PC's memory: measure again how much of its own memory ComfyUI can hold
   * (`GpuLive.memComfy` / `comfyNote`). ComfyUI stops for about a minute; renders in progress finish first.
   */
  'comfyEngine:checkCard': [[], void]
  /** Remove its code and Python (`data` = its custom nodes and workflows too, to the Recycle Bin). */
  'comfyEngine:remove': [[opts?: { data?: boolean } | null], void]
  /** Drives it can go on (the setup intro, Settings). */
  'comfyEngine:places': [[], import('./comfy-engine').ComfyEnginePlace[]]
  'comfyEngine:openFolder': [[], void]
  // Reading the words in pictures (`@shared/text-layout`, `services/ocr`: PP-OCRv5 on the CPU; models fetched once).
  'ocr:status': [[], import('./text-layout').OcrStatus]
  'ocr:install': [[], void]
  /** The lines of text in a library picture (or a PNG / JPEG data URL), with where each is. */
  'ocr:read': [[src: { assetId?: string; dataUrl?: string }], import('./text-layout').OcrResult]
  /** What was read checked against text boxes (ok / misspelled / moved / missing) and a one-line summary. */
  'ocr:check': [[src: { assetId?: string; dataUrl?: string }, boxes: unknown[]], import('./text-layout').OcrResult & { checks: import('./text-layout').TextCheck[]; summary: string }]
  /** The setup intro's folders on the drive it picked: made, then used for models / VoiceStudio. PC-only. */
  'setup:folders': [[opts: { modelsDir?: string; voiceStudioDir?: string }], void]
  // Agents (`@shared/agents`, `services/agents`). App tools run in the desktop window; harness sessions reach them over MCP.
  /** The desktop window registers the app tool catalogue main offers to harnesses. */
  'agent:tools': [[specs: import('./agents').AppToolSpec[]], void]
  /** The desktop window finished a relayed app tool call (`agent:toolCall`). */
  'agent:toolResult': [[callId: string, result: import('./agents').AppToolResult], void]
  /** Renders a relayed call started (so a harness can wait on them past its tool timeout). */
  'agent:toolProgress': [[callId: string, jobIds: ID[]], void]
  /** A picture of the Stitch window for vision models (PNG saved under <userData>/agents/shots). */
  'agent:screenshot': [[], import('./agents').AppToolImage & { width: number; height: number }]
  /** Harnesses (DeepSeek Harness bundled, Hermes when installed), their models, and the MCP endpoint. */
  'agents:status': [[], import('./agents').AgentsStatus]
  /** Start a harness (to learn its models); resolves with its status. */
  'agents:start': [[harness: import('./agents').HarnessId], import('./agents').HarnessStatus]
  /** Stop a harness now (its running turns end); it starts again when needed unless switched off in Settings. */
  'agents:stop': [[harness: import('./agents').HarnessId], import('./agents').HarnessStatus]
  /** Install what an engine is missing (Gemini CLI itself; Codex's connector) — the user's click. PC-only. */
  'agents:install': [[harness: import('./agents').HarnessId], import('./agents').HarnessStatus]
  /** Start an engine's own sign-in (it opens the browser on this PC; the user signs in there). PC-only. */
  'agents:signIn': [[harness: import('./agents').HarnessId, methodId: string], import('./agents').HarnessStatus]
  /** The token other apps send to Stitch's MCP server (made on first use; `renew` replaces it, cutting off apps that had the old one). PC-only. */
  'agents:externalToken': [[renew?: boolean], { token: string; url: string }]
  /** Start a chat's next turn with its harness agent (resolves once it's under way); progress on `agents:live` for `turn`. */
  'agents:send': [[req: import('./agents').AgentSendRequest], { turn: string }]
  /**
   * Stop a chat's harness turn. `heard` (voice chat): what was heard of each reply message that was being spoken —
   * those are cut to it (+ " —"); the turn's other unheard text is dropped (tool calls stay).
   */
  'agents:cancel': [[chatId: ID, heard?: { messages: { id: ID; text: string }[] }], void]
  /** Wait for a chat's harness turn to finish (at most `timeoutMs`, default 50 s): its last reply. */
  'agents:wait': [[chatId: ID, timeoutMs?: number], { done: boolean; stopReason?: string; text?: string; error?: string }]
  /** Answer a harness permission prompt (null = dismissed / cancelled). */
  'agents:permission': [[requestId: string, optionId: string | null], void]
  /** Forget a chat's harness session (the next message starts a fresh one with the chat so far as context). */
  'agents:reset': [[chatId: ID], void]
  /** A DeepSeek Harness helper agent's conversation (from dsh's session logs), matched by the prompt / description it was given. */
  'agents:subagentLog': [[chatId: ID, match: { prompt?: string; description?: string }], import('./subagents').TranscriptItem[] | null]
  /** Make a workspace: a new folder (under Documents\Stitch Workspaces unless `path` names an existing one). */
  'agents:newWorkspace': [[req: { name: string; path?: string; description?: string; agentId?: ID }], import('./agents').Workspace]
  /** A workspace folder's entries (one level; `rel` = sub-folder). Hidden/VCS/dependency folders are left out. */
  'agents:files': [[workspaceId: ID, rel?: string], import('./agents').WorkspaceEntry[]]
  /** A workspace file's text (first 256 KB). */
  'agents:readFile': [[workspaceId: ID, rel: string], import('./agents').WorkspaceFile]
  /** Show a workspace (or a file in it) in Explorer, or open it in VS Code when installed. */
  'agents:open': [[workspaceId: ID, rel?: string, app?: 'explorer' | 'code'], void]
  /** Take a workspace out of Stitch and move its folder to the Recycle Bin (never deleted outright). */
  'agents:trashWorkspace': [[workspaceId: ID], { trashed: string }]

  // wallpaper engine
  'wallpaper:list': [[], WallpaperItem[]]
  'wallpaper:apply': [[id: string], { background: BackgroundSettings; schemeColor?: string }]
  'wallpaper:pickCustom': [[], { background: BackgroundSettings } | null]
  /** A scene wallpaper compiled for the WebGL renderer (textures extracted to the cache). */
  'wallpaper:scene': [[id: string], SceneData]
  /** Steam Workshop browse/search (no key, no login). */
  'wallpaper:search': [[query: WorkshopQuery], WorkshopPage]
  'wallpaper:details': [[id: string], WorkshopItem | null]
  /** Open the item in the Steam client on the PC and watch for its download. */
  'wallpaper:subscribe': [[id: string], WorkshopDownload]
  'wallpaper:environment': [[], WorkshopEnvironment & { downloads: WorkshopDownload[] }]

  // editor
  // model library & civitai
  'models:local': [[refresh?: boolean], LocalModel[]]
  /**
   * Model files only linked PCs have (Settings → Computers; their GPUs lend to this PC): listed in this PC's pickers
   * with `remote` + `on` — a job that picks one runs on that PC (`cluster/linked-models.ts`).
   */
  'models:linked': [[refresh?: boolean], LocalModel[]]
  /** ComfyUI extensions (custom nodes) in the ComfyUI Stitch runs — read-only (`comfy/extensions.ts`). */
  'comfy:extensions': [[], { comfyDir?: string; items: import('./comfy-extensions').InstalledExtension[]; classesKnown: boolean }]
  /** Which extension provides each node class: installed, core, or a Comfy Registry pack. */
  'comfy:findExtensions': [[classes: string[]], import('./comfy-extensions').ExtensionMatch[]]
  /** Comfy Registry packs by words; a pack in full (every node class it adds, dependencies). */
  'comfy:searchExtensions': [[query: string, limit?: number], import('./comfy-extensions').ExtensionPack[]]
  'comfy:extensionInfo': [[id: string], import('./comfy-extensions').ExtensionPackInfo]
  /** Install a pack with ComfyUI Manager (this PC's ComfyUI), then restart Stitch's ComfyUIs: goes on in the background. */
  'comfy:installExtension': [[id: string, connectorId?: ID], import('./comfy-extensions').ExtensionInstall]
  'comfy:extensionInstalls': [[], import('./comfy-extensions').ExtensionInstall[]]
  /** A running ComfyUI's node catalogue for agents: named classes in full, or a search (`comfy/canvas.ts`). */
  'comfy:nodes': [[q: { connectorId?: ID; search?: string; category?: string; input?: string; output?: string; classes?: string[]; limit?: number; refresh?: boolean }], { connectorId: ID; total: number; nodes: WF.CompactNode[]; missing?: string[] }]
  /** A workflow (API format) checked against a running ComfyUI (`checked: false` when none is up), with what it makes and drives. */
  'comfy:validateWorkflow': [[graph: WF.ApiGraph, connectorId?: ID], { checked: boolean; connectorId?: ID; issues: WF.WorkflowIssue[]; missingClasses: string[]; analysis?: WF.WorkflowAnalysis }]
  /** Save a workflow into Stitch (collection `comfyWorkflows`; it becomes the recipe `workflow:<id>`). */
  'comfy:saveWorkflow': [[input: { id?: ID; name: string; description?: string; graph: WF.ApiGraph; ui?: unknown; connectorId?: ID }], { doc: WF.ComfyWorkflowDoc; issues: WF.WorkflowIssue[] }]
  /** The ComfyUI page's canvas (PC only): read it, load a workflow, edit it in place, run it, the run's state. */
  'comfy:canvasRead': [[connectorId: ID], WF.CanvasRead]
  'comfy:canvasLoad': [[connectorId: ID, input: { graph?: WF.ApiGraph; ui?: unknown; name?: string }], { loaded: boolean }]
  'comfy:canvasEdit': [[connectorId: ID, ops: WF.CanvasOp[]], { results: unknown[] }]
  'comfy:canvasRun': [[connectorId: ID], { promptId: string; number?: number }]
  'comfy:canvasRun:status': [[connectorId: ID, promptId: string], { status: 'queued' | 'done' | 'error' | 'unknown'; assetIds: ID[] }]
  /** The page shows this ComfyUI's canvas (null = closed): main learns its runs to bring their files into the library. */
  'comfy:canvasOpen': [[connectorId: ID | null], void]
  /** Restore points (`@shared/backups`, `services/backups.ts`). */
  'backup:list': [[], import('./backups').RestorePoint[]]
  /** The Trash (`services/trash.ts`): put entries back / delete them for good / empty a tab (or all of it). */
  'trash:restore': [[ids: ID[]], { restored: number; skipped: number; notes: string[] }]
  'trash:delete': [[ids: ID[]], { deleted: number; stillUsed: number }]
  'trash:empty': [[tab?: import('./trash').TrashTab], { deleted: number; stillUsed: number }]
  /** What's in an entry's saved copy (a peek before restoring): its documents, trimmed. */
  'trash:peek': [[id: ID], { items: { col: CollectionName; id: ID; doc: unknown }[] } | null]
  'backup:create': [[o?: { label?: string }], import('./backups').RestorePoint]
  /** Before an agent's first change in a turn: one point per turn (`created` false = nothing changed since the last one). */
  'backup:auto': [[r: { chatId?: ID; turn: string; tool: string; reason?: string }], { id: string; created: boolean }]
  /** An agent's turn ended: the point after it (so it can be undone on its own). */
  'backup:turnEnd': [[r: { chatId: ID; turn: string }], void]
  'backup:diff': [[id: string], import('./backups').RestoreDiff]
  'backup:restore': [[id: string, o?: import('./backups').RestoreOptions], import('./backups').RestoreResult]
  /** What an agent's turn changed (`turn` unset / 'last' = the chat's latest), or null. */
  'backup:turnChanges': [[chatId: ID, turn?: string], import('./backups').TurnChanges | null]
  'backup:undoTurn': [[chatId: ID, turn?: string, o?: { force?: boolean }], import('./backups').RestoreResult]
  'backup:delete': [[id: string], void]
  'backup:pin': [[id: string, pinned: boolean], void]
  'backup:usage': [[], { bytes: number; points: number }]
  'backup:openFolder': [[], void]
  /** Hash a local file and fetch its Civitai info; writes a Stability Matrix-style sidecar. */
  'models:identify': [[path: string], ModelMeta | null]
  'models:delete': [[path: string], void]
  /** The encoders / CLIPs / VAEs / 3D helpers a model came with, each with what else installed still uses it (offered on Delete). */
  'models:companions': [[path: string], import('./types').ModelCompanion[]]
  'civitai:status': [[], { hasKey: boolean; username?: string }]
  'civitai:setKey': [[key: string | null], { ok: boolean; message: string }]
  'civitai:search': [[q: CivitaiQuery], { items: CivitaiModel[]; nextCursor?: string }]
  'civitai:model': [[id: number], CivitaiModel]
  'civitai:baseModels': [[], string[]]
  'civitai:download': [[req: { modelId: number; versionId: number; fileId?: number; folder?: string }], DownloadState]
  /** A style preset's files: what's installed, missing, downloading (`@shared/image-styles`; a saved style is passed whole). */
  'styles:status': [[id: string, preset?: import('./image-styles').ImageStylePreset, optional?: string[]], import('./image-styles').StyleStatus]
  /** Download a style's missing files (its catalog base and Civitai files, one `style:<id>` group); `optional` = extra files switched on. */
  'styles:install': [[id: string, opts?: { preset?: import('./image-styles').ImageStylePreset; optional?: string[]; only?: string[] }], DownloadState[]]
  'civitai:cancelDownload': [[id: string], void]
  'civitai:downloads': [[], DownloadState[]]
  // curated model catalog (Hugging Face), installs and the model manager.
  // Downloads of every source share civitai:downloads / civitai:cancelDownload and the download:progress event.
  /** Default base folder for model downloads (settings → Stability Matrix → <userData>/models). */
  'models:home': [[], import('./types').ModelsHome]
  'models:catalog': [[], import('./types').CatalogEntry[]]
  /** What a recipe still needs, with sizes and sources. */
  'models:installPlan': [[recipeId: string, entryId?: string], import('./types').InstallPlan]
  /** Download a recipe's (or catalog entry's) missing files. */
  'models:install': [[req: import('./types').InstallRequest], DownloadState[]]
  'models:inventory': [[refresh?: boolean], import('./types').ModelInventory]
  /** Move a model file (with its sidecars) or a model folder to the Recycle Bin. */
  'models:trash': [[path: string], void]
  /** Forget a folder added through "Choose folder" (files stay on disk). */
  'models:forgetDir': [[path: string], void]
  /** Add a models folder the user already has (PC-only): its base, the model folders found, already known, ComfyUI restarting to read it. */
  'models:addDir': [[path: string], { dir: string; folders: string[]; known: boolean; restarting: boolean }]
  /** extra_model_paths.yaml snippet that points a ComfyUI you run yourself at Stitch's model folders. */
  'models:comfyYaml': [[], string]
  'hf:status': [[], { hasToken: boolean; username?: string }]
  /** Keys for services that aren't connectors (`@shared/keys`; Connectors → Keys): which are saved, set / remove (and test) one. */
  'keys:status': [[], import('./keys').ServiceKeyStatus[]]
  'keys:set': [[id: import('./keys').ServiceKeyId, key: string | null, baseUrl?: string | null], { ok: boolean; message: string }]
  'hf:setToken': [[token: string | null], { ok: boolean; message: string }]
  // Hugging Face GGUF browser (Models → Text models, services/models/gguf-hub.ts)
  /** Search GGUF repos, or the live staff-picks feed when there's no query. */
  'gguf:search': [[q: import('./gguf').GgufSearchQuery], import('./gguf').GgufSearchPage]
  /** Card, quants (sized, fit-rated, on-disk state), vision projectors and download destinations. */
  'gguf:repo': [[repo: string, refresh?: boolean], import('./gguf').GgufRepoDetail]
  /** Download a quant (every split part, plus the vision projector); progress via download:progress. */
  'gguf:download': [[req: import('./gguf').GgufDownloadRequest], DownloadState[]]
  /** Avatar URLs of Hugging Face users/orgs (null when they have none). */
  'gguf:avatars': [[names: string[]], Record<string, string | null>]

  'editor:export': [[timelineId: ID, outPath: string], { exportId: string }]
  'editor:cancelExport': [[exportId: string], void]
  /** Short-GOP preview copy of a video asset for smooth scrubbing (null if ffmpeg is missing). */
  'editor:proxy': [[assetId: ID], string | null]
  /** A clip's last frame as a PNG path (cached) — story clips in the same place start from it. */
  'editor:lastFrame': [[assetId: ID], string]
  /** One frame of a clip as a PNG path (cached): the frame shown at source time `time` (past the end = the last frame), its exact time and the clip's frame rate. */
  'editor:frameAt': [[assetId: ID, time: number], { path: string; time: number; fps: number }]
  /** Infinite canvas: the kept range of a clip as a new library item (Edit Video's trim). */
  'canvas:trimVideo': [[assetId: ID, start: number, end: number, origin?: Asset['origin']], Asset]
  /** Copy of a still / clip with full-frame transparent PNG overlays burned in (each shown start..end s; untimed = always). */
  'editor:burnIn': [[assetId: ID, layers: { png: Uint8Array; start?: number; end?: number }[], meta?: Partial<Asset>], Asset]

  // phone remote (Settings → Phone). Pairing-management channels are not callable from phones.
  'remote:status': [[], RemoteStatus]
  'remote:setEnabled': [[enabled: boolean, port?: number], RemoteStatus]
  /** Start (or restart) a 10-minute pairing window; returns the code and QR. */
  'remote:pairStart': [[], PairingInfo]
  'remote:pairCancel': [[], void]
  /** Add a Rabbit R1 (`remote/r1.ts`): a QR in rabbitOS's creation format whose page pairs itself (PC-only). */
  'remote:r1Pair': [[via?: 'lan' | 'anywhere'], import('./r1').R1Pairing]
  /** A Rabbit R1 says something to Stitch: in its own conversation on the PC (made the first time), run by the PC's window. */
  'r1:say': [[req: { text: string; chatId?: ID; fresh?: boolean }, caller?: import('./r1').R1Caller], { chatId: ID }]
  /** The R1's conversation (`fresh` = a new one from now on). */
  'r1:chat': [[fresh?: boolean, caller?: import('./r1').R1Caller], { chatId: ID }]
  'r1:stop': [[chatId: ID], void]
  /** The PC's window: how a turn an R1 asked for is going (sent on as `r1:reply`). */
  'r1:live': [[live: import('./r1').R1Live], void]
  /** A reply out loud in Stitch's default voice (never saved to the library). */
  'r1:speak': [[text: string], { bytes: Uint8Array; mime: string }]
  /** What a recording says (Stitch's own speech-to-text on the PC). */
  'r1:transcribe': [[bytes: Uint8Array, mime?: string], { text: string }]
  /** One of the app tools an R1 may use (`@shared/r1 R1_TOOLS`), run in the PC's window. */
  'r1:tool': [[name: string, args: Record<string, unknown>, caller?: import('./r1').R1Caller], { text: string; isError?: boolean; jobIds?: ID[]; assets?: ID[] }]
  'r1:stories': [[], import('./r1').R1Story[]]
  'r1:story': [[id: ID], { id: ID; title: string; cover?: string; turns: { id: ID; type: string; text: string; still?: string }[] } | null]
  'r1:recent': [[req: { kind: import('./r1').R1Item['kind']; limit?: number; before?: number }], import('./r1').R1Item[]]
  'r1:songs': [[], import('./r1').R1Song[]]
  'remote:revoke': [[deviceId: ID], void]
  /** Access from anywhere: off, a Cloudflare tunnel, Tailscale Funnel or your own address. */
  'remote:setAnywhere': [[mode: AnywhereMode, customUrl?: string], RemoteStatus]
  /** Direct Wi-Fi for phones (off / auto / on). */
  'remote:setDirect': [[mode: DirectWifiMode], RemoteStatus]
  /** Linked PCs and lending devices remember this PC's own Wi-Fi and join it when there's no router (settings.remote.shareDirect). */
  'remote:setShareDirect': [[on: boolean], RemoteStatus]
  /** Switch this PC's Wi-Fi radio on (for direct Wi-Fi; asks Windows, which may refuse). */
  'remote:wifiOn': [[], RemoteStatus]
  /** Windows Firewall for Stitch: what lets other PCs and phones in, per network type (`@shared/firewall`; `refresh` reads again). */
  'firewall:status': [[refresh?: boolean], import('./firewall').FirewallState]
  /** Adds Stitch's own rule (every network type, local addresses only) through Windows' permission prompt; PC-only. */
  'firewall:allow': [[], import('./firewall').FirewallState]
  /** Phones: browse PC folders (no path = drives / home). */
  'remote:listDir': [[path?: string], RemoteDirListing]
  /** Phones: a PC path for saving an export (`<library>/exports/<name>`, made unique). */
  'remote:savePath': [[name: string], string]
  /** Phones: unpair the calling phone (answered by the remote server itself). */
  'remote:forgetMe': [[], void]

  // web search for text models (Skills → Web search): the SearXNG bundled with the app
  'web:status': [[], WebStatus]
  /** Start (or restart) the bundled SearXNG. Searches start it on demand too. */
  'web:start': [[], WebStatus]
  'web:stop': [[], WebStatus]
  'web:search': [[req: WebSearchRequest], WebSearchResult]
  /** Fetch a page and reduce it to readable text (default 12 000 characters). */
  'web:page': [[url: string, maxChars?: number], WebPage]
  /** Phone app: where searches go (answered on the phone; the PC ignores it). */
  'web:setRoute': [[route: WebRoute], WebStatus]
  /** Phone app only (answered on the phone, never by the PC): run every generation on the phone's own hardware. */
  'phone:deviceOnly': [[value?: boolean], { deviceOnly: boolean; ready: { text: number; image: number; voice: number } }]

  // devices lending their hardware (Settings → Computers → Devices, @shared/pool): a Pi, Linux, a Mac, a phone in Termux…
  'pool:list': [[], import('./pool').PoolDevice[]]
  /** Open the 10-minute window in which a device pairs with the shown code (+ the commands to run on it). PC-only. */
  'pool:pair': [[], import('./pool').PoolPairing]
  'pool:pairCancel': [[], void]
  /** Rename a device or change what it may do and when. */
  'pool:set': [[id: string, patch: { name?: string; policy?: Partial<import('./pool').PoolPolicy> }], import('./pool').PoolDevice]
  /** Forget a device (told to forget this PC too when it's online). PC-only. */
  'pool:remove': [[id: string], void]
  /** The Stitch phone app switching lending on: its lending token and this PC's LAN / Tailscale addresses (the remote server fills in `caller` from the phone's pairing). */
  'pool:phoneJoin': [[req: { name?: string; info?: import('./pool').PoolInfo; renew?: boolean }, caller?: { deviceId: string; name: string }], { id: string; token?: string; pcId: string; pcName: string; urls: string[] }]

  // computers (Settings → Computers): link other Stitch PCs and use their GPUs
  /** Also keeps live hardware sampling on for a minute (the page calls it periodically). */
  'cluster:status': [[], ClusterStatus]
  'cluster:setRole': [[role: 'main' | 'node'], ClusterStatus]
  /** Node: open (or close) the 10-minute window in which a main can link with the shown code. */
  'cluster:linkWindow': [[open: boolean], ClusterStatus]
  /** Main: ask a found PC to show its link code. */
  'cluster:requestLink': [[pcId: string], void]
  /** Main: link a found PC with the code it shows. */
  'cluster:link': [[pcId: string, code: string], LinkedNode]
  /** Main: find a node by address (other subnet, Tailscale): `192.168.1.20` or `host:port`. */
  'cluster:probe': [[address: string], FoundPc]
  /** Main: forget a node (it is told to forget this PC too). */
  'cluster:unlink': [[nodeId: string], void]
  /** Node: cut a main off. */
  'cluster:revokeMain': [[mainId: string], void]
  // cluster models (Settings → Computers → a PC → Models; @shared/cluster-models, main/cluster/models.ts)
  /** Main: a linked PC's model files next to this PC's, what each feature needs there, and transfers. */
  'cluster:nodeModels': [[nodeId: string, refresh?: boolean], import('./cluster-models').NodeModelsView]
  /** Main: what a recipe (or a catalog entry, with recipeId '') needs on a linked PC. */
  'cluster:nodePlan': [[nodeId: string, recipeId: string, entryId?: string], import('./cluster-models').NodePlan]
  /** Main: copy what this PC has and download the rest onto a linked PC. */
  'cluster:nodeInstall': [[nodeId: string, req: import('./cluster-models').NodeInstallRequest], import('./cluster-models').ModelTransfer[]]
  /** Main: move a model file on a linked PC to that PC's Recycle Bin. */
  'cluster:nodeRemove': [[nodeId: string, folder: string, name: string], void]
  'cluster:transfers': [[], import('./cluster-models').ModelTransfer[]]
  'cluster:cancelTransfer': [[id: string], void]
  /** Resume a paused / failed transfer (a copy continues from the bytes the node kept). */
  'cluster:retryTransfer': [[id: string], void]
  /** A job waiting for a linked PC's files (`GenJob.waiting` 'models'): put them there, or run it on this PC. */
  'cluster:fixJob': [[jobId: ID, how: 'install' | 'here'], void]
  /** A recipe (+ the files a job picked) on the system its kind of job runs on: ready, or what a linked PC lacks and how it gets there. */
  'cluster:availability': [[req: { recipeId: string; files?: { folder: string; name: string }[] }], import('./cluster-models').RunAvailability]
  /** Node: copies / downloads linked mains are putting on this PC (its job tray shows them). */
  'cluster:incoming': [[], import('./cluster-models').IncomingTransfer[]]
  /** Main: the log of a node's ComfyUI or rpc-server. */
  'cluster:nodeLogs': [[nodeId: string, kind: 'comfy' | 'rpc', gpu: number], string[]]
  /** Content sync (`@shared/cluster-sync`): each linked PC's state — main: its nodes, node: the mains syncing with it. */
  'cluster:sync': [[], import('./cluster-sync').SyncView[]]
  /** What this PC and a node hold, to choose whose content the first sync keeps. */
  'cluster:syncPreview': [[nodeId: string], import('./cluster-sync').SyncPreview]
  /** Main: start syncing with a node (the first sync keeps the main's, the node's or both's content — a restore point first). */
  'cluster:syncStart': [[nodeId: string, choice: import('./cluster-sync').SyncChoice], import('./cluster-sync').SyncView]
  /** Main: stop syncing with a node. Node: turn sync with that main off here (its requests are refused). */
  'cluster:syncStop': [[peerId: string], void]
  /** Node: let a main sync with this PC again. */
  'cluster:syncAllow': [[mainId: string], void]
  /** Main: a round now. */
  'cluster:syncNow': [[nodeId: string], void]

  // llama.cpp text engine
  'llama:status': [[], LlamaStatus]
  /** Download the official llama.cpp build for this PC (also happens on first start). */
  'llama:install': [[], LlamaStatus]
  'llama:models': [[refresh?: boolean], GgufFile[]]
  /** GPUs that can hold layers: this PC's and linked nodes'. */
  'llama:devices': [[], LlamaDevice[]]
  /** GGUF files in a Hugging Face repo (`owner/name`). */
  'llama:hfFiles': [[repo: string], { path: string; size: number }[]]
  /** Download a GGUF from Hugging Face into <userData>/models/llm (progress via download:progress). */
  'llama:download': [[repo: string, path: string], DownloadState]
  'llama:start': [[], LlamaStatus]
  'llama:stop': [[], LlamaStatus]
  'llama:logs': [[], string[]]
  /** Where a model would go with the current settings (default model and context when unset). */
  'llama:plan': [[opts?: { model?: string; ctx?: number; load?: import('./types').LlamaModelLoad }], LlamaPlan]
  /** Load or switch to a model now (`model` = a GGUF path or connector model id); `load` = its load options, kept for it with `remember`, else for this load only. */
  'llama:load': [[opts?: { model?: string; ctx?: number; load?: import('./types').LlamaModelLoad; remember?: boolean }], LlamaStatus]
  /** Installed builds, the newest llama.cpp release and the flavors this PC can run (refresh = ask GitHub now). */
  'llama:runtime': [[refresh?: boolean], LlamaRuntime]
  /** Download the newest build for the chosen flavor; the engine switches to it on the next load. */
  'llama:update': [[], LlamaRuntime]
  'llama:useBuild': [[id: string], LlamaRuntime]
  'llama:removeBuild': [[id: string], LlamaRuntime]
  /** CPU, RAM and GPUs (this PC and linked PCs) with live usage, for the resource monitor. */
  'llama:hardware': [[], LlamaHardware]

  // Strata: the big local model (@shared/strata, services/strata). The model loads with Start or the first request.
  /** `fresh` = read the folder, the server and the GPUs again. */
  'strata:status': [[fresh?: boolean], import('./strata').StrataStatus]
  /** Start an installed model (config tag or model name; unset = the default). Resolves once it answers. */
  'strata:start': [[model?: string], import('./strata').StrataStatus]
  /** Stop the server Stitch started (a Strata the user runs is only unloaded: `note` says so). */
  'strata:stop': [[opts?: { force?: boolean }], import('./strata').StrataStatus & { note?: string }]
  /** Unload / load the model, the server staying up (it loads again by itself on the next request). */
  'strata:unload': [[], import('./strata').StrataStatus]
  'strata:load': [[], import('./strata').StrataStatus]
  /** What Strata's setup offers and what fits this PC (its own tables, via its MCP server). */
  'strata:catalog': [[refresh?: boolean], import('./strata').StrataCatalog]
  /** Drives a new Strata could go on, the roomiest first. */
  'strata:places': [[], import('./strata').StrataPlace[]]
  /** An install's plan (download, disk, RAM check) — nothing runs. `place` = where a new Strata goes. */
  'strata:plan': [[req: import('./strata').StrataInstallRequest & { place?: string }], import('./strata').StrataPlan]
  /** Install a model (the user's yes: downloads 58–111 GB) — with no Strata yet, Stitch's own copy goes to `place`. PC-only. */
  'strata:install': [[req: import('./strata').StrataInstallRequest & { place?: string }], import('./strata').StrataStatus]
  'strata:cancelInstall': [[], import('./strata').StrataStatus]
  /** Stitch's own copy → the Strata this Stitch ships (code, then Strata's own update of its engine and packages). PC-only. */
  'strata:update': [[], import('./strata').StrataStatus]
  /** Use a Strata folder the user already has. PC-only. */
  'strata:useFolder': [[dir: string], import('./strata').StrataStatus]
  /** Stop using the folder (nothing on disk is touched). */
  'strata:forget': [[], import('./strata').StrataStatus]
  /** The server's output (Stitch-started), the engine's log, or the install's. */
  'strata:logs': [[which?: 'server' | 'engine' | 'setup'], string[]]
  /** Strata's own web app (chat, live monitor) in the browser. PC-only. */
  'strata:openApp': [[], void]
  /** Which model a folder of model files holds (family + size from the file names), or null. */
  'strata:guessFiles': [[dir: string], { family: string; model: string; files: number } | null]
  'strata:openFolder': [[], void]

  // automated flows ("create with AI" buttons): model management (@shared/flows, services/flows)
  /** Plan which models run where for a flow (read-only; the plan is kept ~30 min for flow:prepare). */
  'flow:plan': [[req: FlowRequest], FlowPlan]
  /** Make room / pin engines for the plan: 'start' once, then each time the flow enters a phase. */
  'flow:prepare': [[planId: string, phase: 'start' | FlowPhase], FlowPrepareResult]
  /** The flow is finished: engine pins and voice device overrides are released. */
  'flow:done': [[planId: string], void]
  /** A run is still going (it may wait long between phases): its plan isn't let go. False = the plan is gone. */
  'flow:touch': [[planId: string], boolean]
  /** Devices and engines for Settings → Automations. */
  'flow:hardware': [[], FlowHardwareInfo]

  // music studio (@shared/music, services/music): audio edits, waveforms, stems/MIDI, DAW files
  /** ffmpeg edit of an audio asset (crop, remove section, reverse, speed, fades, concat, mix, pad…) → a new audio asset. */
  'music:edit': [[req: import('./music').MusicEditRequest, meta?: import('./music').MusicEditMeta], Asset]
  /** Waveform peaks of an audio asset: `points` values 0–1 (max abs per bucket, cached). */
  'music:peaks': [[assetId: ID, points?: number], number[]]
  /** A video of the song for sharing: its cover art (or a gradient) with a moving waveform and the title → video asset. */
  'music:video': [[songId: ID], Asset]
  /** Save an audio asset as mp3 / wav / flac at `dest` (a path from a save dialog). */
  'music:convert': [[assetId: ID, format: 'mp3' | 'wav' | 'flac', dest: string], void]
  /** Write bytes the renderer rendered (DAW export) to `dest`, converting by its extension (.wav as is, .mp3/.flac via ffmpeg). */
  'music:writeFile': [[dest: string, bytes: Uint8Array], void]
  /** Stem separation and audio → MIDI run in the Stitch voice engine's Python env; installed on first use. */
  'music:toolsStatus': [[], import('./music').MusicToolsStatus]
  'music:installTools': [[tools: ('stems' | 'midi' | 'voice')[]], void]
  /**
   * + Voice: split the song's vocals, convert them to the MusicVoice (Seed-VC singing voice conversion,
   * pitch-matched to the voice's range unless `semitones`), mix them back over the instrumental → the song's
   * new `assetId` (`originalAssetId` keeps the render; progress on `music:tool`, `Song.voiceStage`).
   * Main runs it by itself when a song with `voiceId` finishes rendering.
   */
  'music:applyVoice': [[songId: ID, opts?: { voiceId?: ID; semitones?: number }], import('./music').MusicToolRun]
  /** Split an audio asset into stems (progress on `music:tool`; with `songId` the song gets `stems` and stem songs). */
  'music:stems': [[assetId: ID, opts: import('./music').StemOptions & { songId?: ID }], import('./music').MusicToolRun]
  /** Transcribe an audio asset (or a stem) to a MIDI file (with `songId` the song gets `midiPath`). */
  'music:midi': [[assetId: ID, opts?: { songId?: ID }], import('./music').MusicToolRun]
  'music:toolRuns': [[], import('./music').MusicToolRun[]]
  'music:cancelTool': [[id: string], void]
  /** Stop everything still being made for these songs (render, artwork, + Voice, stems / MIDI runs). */
  'music:stop': [[songIds: ID[]], void]
  /** Parse a MIDI file into notes (beats) + tempo for the DAW. */
  'music:readMidi': [[path: string], { bpm: number; tracks: { name: string; notes: import('./music').MidiNote[] }[] }]
  /** Share a DAW project: a .stitchsong zip with the project and every audio file it uses. */
  'music:exportProject': [[projectId: ID, dest: string], void]
  /** Open a .stitchsong: its audio joins the library and the project is added → the new project id. */
  'music:importProject': [[path: string], ID]
  /** Free radio (`@shared/webradio`): tracks from Audius (trending / underground / search / an artist's). */
  'radio:tracks': [[query: import('./webradio').WebTrackQuery], import('./webradio').WebTrack[]]
  /** Download a track whose artist allows it into the library (origin music `songId`). */
  'radio:download': [[trackId: string, meta?: { songId?: ID }], Asset]
  /** Live internet radio stations (Radio Browser, https only). */
  'radio:live': [[query: import('./webradio').LiveQuery], import('./webradio').LiveStation[]]
  /** Count a listen on Radio Browser. */
  'radio:liveClick': [[stationId: string], void]

  // Chub.ai + Tavern card files (@shared/chub, services/chub). Chub may be unreachable (regional block / offline): status says so; files still work.
  'chub:status': [[refresh?: boolean], import('./chub').ChubStatus]
  /** Sign in with what Chub supports (API key, or account login); the token is kept encrypted (secret 'chub'). */
  'chub:signIn': [[cred: import('./chub').ChubCredentials], import('./chub').ChubStatus]
  'chub:signOut': [[], import('./chub').ChubStatus]
  'chub:setNsfw': [[on: boolean], import('./chub').ChubStatus]
  'chub:search': [[q: import('./chub').ChubSearch], import('./chub').ChubPage]
  /** Recommendations for Stories (scenarios + characters that fit what the user plays) or Characters. */
  'chub:recommended': [[opts: { for: 'stories' | 'characters'; kind?: import('./chub').ChubKind; limit?: number; page?: number }], import('./chub').ChubPage]
  'chub:details': [[kind: import('./chub').ChubKind, fullPath: string], import('./chub').ChubDetails]
  /** Download from Chub into Stitch (a character, a story, story cards, a preset, a chat → an adventure). */
  'chub:import': [[kind: import('./chub').ChubKind, fullPath: string, opts: import('./chub').ChubImportOptions], import('./chub').ChubImportResult]
  /** Read a card / lorebook / preset file (PNG, JSON, CharX) without importing it. */
  'chub:readFile': [[path: string], import('./chub').ChubDetails]
  'chub:importFile': [[path: string, opts: import('./chub').ChubImportOptions], import('./chub').ChubImportResult]
  /** Export Stitch content as a card PNG / JSON / lorebook JSON at `dest` (a save-dialog path). */
  'chub:exportFile': [[source: import('./chub').ChubSource, dest: string, format: 'png' | 'json' | 'charx' | 'lorebook'], void]
  /** Upload (or update) Stitch content on the signed-in Chub account. */
  'chub:upload': [[source: import('./chub').ChubSource, meta: import('./chub').ChubUploadMeta], import('./chub').ChubItem]
  /** Favourite / unfavourite on Chub (signed in). */
  'chub:favorite': [[kind: import('./chub').ChubKind, fullPath: string, on: boolean], void]
  /** Tag suggestions for the filters (Chub's popular tags, cached a day; `query` narrows them). */
  /** Chub's tag directory (every tag on the site, most used first): `query` searches all of them, `limit` (≤ 1000) + `offset` page. */
  'chub:tags': [[opts?: { kind?: import('./chub').ChubKind; query?: string; limit?: number; offset?: number }], import('./chub').ChubTag[]]
  /** Stop a "Sign in with Chub" that is waiting for the browser (its `chub:signIn` then fails with "Sign-in canceled"). */
  'chub:cancelSignIn': [[], void]
}

export interface IpcEvents {
  'settings:changed': AppSettings
  'craft:status': import('./craft').CraftStatus[]
  /** A FilmCraft session's document changed (`rev`), or its engine closed. */
  'film:changed': { timelineId: ID; rev?: number; closed?: boolean }
  'film:export': import('./craft').FilmExportProgress
  'motion:changed': { timelineId: ID; rev?: number; closed?: boolean }
  'motion:render': import('./craft').MotionRenderProgress
  /** The desktop window became the active window (true) or another one did (false) — the see-through theme's frost pauses while inactive. */
  'app:windowActive': boolean
  'db:changed': DbChange
  'llm:event': LlmEvent
  /** A model started/finished loading on its server (LM Studio), or failed to. */
  'llm:loadState': LlmLoadState
  'comfy:status': ComfyStatus[]
  /** A run made on the ComfyUI page finished: its files are in the library now. */
  'comfy:canvasAdopted': { connectorId: ID; promptId: string; assetIds: ID[] }
  /** An extension install moved on (queued → installing → restarting → done / failed). */
  'comfy:extensionInstall': import('./comfy-extensions').ExtensionInstall
  'gen:job': GenJob
  'voice:engine': VoiceEngineStatus
  'voice:chat': import('./voice-chat').VoiceChatStatus
  'voice:haru': import('./haru').HaruStatus
  'voicestudio:status': import('./voicestudio').VoiceStudioStatus
  'studioApps:status': import('./studio-apps').StudioAppsStatus
  /** Files a studio app's job made, now in the library. */
  'studioApps:output': import('./studio-apps').StudioAppOutput
  'codex:status': import('./codex').CodexStatus
  'comfyEngine:status': import('./comfy-engine').ComfyEngineStatus
  'serve:status': import('./serve').ServeStatus
  'serve:activity': import('./serve').ServeActivity[]
  'ocr:status': import('./text-layout').OcrStatus
  /** An app tool call from a harness session, for the desktop window to run (answered with `agent:toolResult`). */
  'agent:toolCall': import('./agents').AppToolCallRequest
  'agents:status': import('./agents').AgentsStatus
  /** Live progress of harness turns (text/thinking as it streams, plans, permission prompts, the end). */
  'agents:live': import('./agents').AgentLiveEvent
  /** A harness turn was stopped (anywhere): the PC window stops the workflow runs / subagent batches it started since `since`. */
  'agents:turnCancelled': { chatId: ID; since: number }
  /** A linked PC's voice engine changed (install progress, servers, weights) or a copy to it moved. */
  'voice:node': { nodeId: string; status: import('./voice-node').NodeVoiceStatus | null; copy?: import('./voice-node').VoiceRemoteState['copy'] }
  'editor:export': ExportProgress
  'download:progress': DownloadState
  /** Local model files or their metadata changed (download finished, identified, deleted). */
  /** `{ looks: true }`: only model previews changed (thumbnails made, NSFW ratings) — the files and recipes didn't. */
  'models:changed': null | { looks: true }
  'backup:changed': import('./backups').RestorePoint[]
  'mind:status': import('./mind/view').MindStatus
  'mind:thought': import('./mind/view').MindThought
  /** It chose to do something with a moment of quiet in a conversation: the window runs it (`id` answers `mind:urged`). */
  'mind:urge': { chatId: string; id: string; note: string; /** Its own chat, run by the PC's window even unseen (something it decided to do for them). */ background?: boolean }
  'update:state': UpdateState
  'remote:changed': RemoteStatus
  /** A phone just paired (Settings → Phone celebrates, then closes the QR). */
  'remote:paired': RemoteDevice
  /** A turn a Rabbit R1 asked for: the PC's window runs it (`lib/r1-turns.ts`; `stop` = stop it). */
  'r1:turn': { chatId: ID; text?: string; stop?: boolean }
  /** How that turn is going, for the R1. */
  'r1:reply': import('./r1').R1Live
  'web:status': WebStatus
  /** A workshop subscription we're waiting on changed state (ready = on disk). */
  'wallpaper:download': WorkshopDownload
  'cluster:changed': ClusterStatus
  /** Content sync progress (main). */
  'cluster:sync': import('./cluster-sync').SyncView[]
  'pool:devices': import('./pool').PoolDevice[]
  /** A device just paired (the pairing dialog closes on it). */
  'pool:paired': import('./pool').PoolDevice
  /** Copies / downloads onto linked PCs (throttled). */
  'cluster:transfers': import('./cluster-models').ModelTransfer[]
  /** A linked PC's model files changed (its Models view reloads). */
  'cluster:nodeModels': { nodeId: string }
  /** Node: what linked mains are putting on this PC right now (throttled). */
  'cluster:incoming': import('./cluster-models').IncomingTransfer[]
  'llama:status': LlamaStatus
  'llama:runtime': LlamaRuntime
  /** Strata's state: running / loading (step by step) / installing. */
  'strata:status': import('./strata').StrataStatus
  /** Stem separation / MIDI transcription progress. */
  'music:tool': import('./music').MusicToolRun
  /** Chub account / reachability / NSFW changed (sign-in finished in the browser, token expired, blocked…). */
  'chub:status': import('./chub').ChubStatus
}

export type InvokeChannel = keyof IpcInvoke
export type InvokeArgs<C extends InvokeChannel> = IpcInvoke[C][0]
export type InvokeResult<C extends InvokeChannel> = IpcInvoke[C][1]
export type EventChannel = keyof IpcEvents

export type { CollectionMap }
