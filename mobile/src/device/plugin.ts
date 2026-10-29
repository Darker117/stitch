// Contract for the native `StitchDevice` Capacitor plugin (android/app/src/main/java/com/stitch/mobile/device).
// On-device generation: text (LiteRT-LM), images (ONNX Runtime Stable Diffusion) and voice (on-device TTS),
// each on the Qualcomm NPU (QNN), the GPU or the CPU. The model catalog lives in `catalog.ts`; native code only
// downloads the files it is handed, and runs the formats below. Plus web search: SearXNG on the phone (`web.ts`).
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { WebPage, WebSearchRequest, WebSearchResult } from '@shared/ipc'
import { DEVICE_STUB } from '@mobile/dev/flags'

export type DeviceTask = 'text' | 'image' | 'voice'
/** npu = Qualcomm Hexagon NPU through QNN. */
export type DeviceBackend = 'npu' | 'gpu' | 'cpu'

export interface BackendSupport {
  id: DeviceBackend
  available: boolean
  /** Why it's unavailable, or a note ("Adreno 750", "Hexagon v75"). */
  note?: string
}

export interface DeviceInfo {
  manufacturer: string
  model: string
  /** Build.SOC_MODEL, e.g. "SM8650". */
  soc?: string
  /** Friendly chip name when known, e.g. "Snapdragon 8 Gen 3". */
  socName?: string
  androidVersion: string
  sdk: number
  abi: string
  ramBytes: number
  freeStorageBytes: number
  qualcomm: boolean
  /** Hexagon HTP architecture, e.g. "v75" (Qualcomm only). */
  htpArch?: string
  gpu?: string
  backends: Record<DeviceTask, BackendSupport[]>
  /** Backends each runtime can use on this phone (e.g. gguf: ['gpu', 'cpu'] when the GPU backend works here). */
  runtimes?: Partial<Record<DeviceFormat, BackendSupport[]>>
}

/** Model file formats the native runtimes understand. */
export type DeviceFormat =
  /** One .litertlm bundle (LiteRT-LM). */
  | 'litertlm'
  /** One llama.cpp GGUF file (text; the entry). Split GGUFs list every part, the first is the entry. */
  | 'gguf'
  /** Stable Diffusion as ONNX: tokenizer (vocab.json + merges.txt), text_encoder, unet, vae_decoder. */
  | 'sd-onnx'
  /** stable-diffusion.cpp: one checkpoint (.safetensors / .ckpt / .gguf — SD 1.x, 2.x, SDXL, Turbo …) as the entry,
   *  optionally with a VAE / text encoders beside it (named in `config`). */
  | 'sd-cpp'
  /** On-device TTS model (see `voiceEngine`). */
  | 'tts-onnx'
  /** Android's built-in TextToSpeech — nothing to download. */
  | 'tts-system'

export interface DeviceFile {
  url: string
  /** Relative path inside the model folder, e.g. "unet/model.onnx". */
  path: string
  /** Expected size in bytes when known (used for progress and completeness). */
  size?: number
}

export interface DownloadEvent {
  id: string
  state: 'downloading' | 'done' | 'error' | 'canceled'
  receivedBytes: number
  totalBytes: number
  /** File currently downloading. */
  file?: string
  error?: string
}

export interface ModelStatus {
  id: string
  /** Every file is present and complete. */
  ready: boolean
  /** Bytes on disk for this model. */
  sizeBytes: number
  /** Absolute folder path on the phone. */
  dir: string
  downloading: boolean
}

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant'
  content: string
  /** Phone files (pictures / sound) for GGUF models with a projector (`config.projector`); others ignore them. */
  media?: string[]
}

export interface TextGenerateOptions {
  requestId: string
  modelId: string
  backend: DeviceBackend
  /** Folder of a ready model (from `status`). */
  dir: string
  /** File inside `dir` to load (the .litertlm bundle or the .gguf). */
  file: string
  /** Runtime to use; default 'litertlm'. */
  format?: DeviceFormat
  system?: string
  messages: ChatTurn[]
  maxTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  /** Stop sequences; generation ends when the output contains one (it is trimmed). */
  stop?: string[]
  contextLength?: number
  /** Extra model facts from the catalog (enableThinking, speculativeDecoding, sampler: null for NPU builds, a GGUF's
   *  `projector` file, `lane: 'side'` = a one-off on the side so the chat's cache stays …). */
  config?: Record<string, unknown>
}

/** A text model speaking with its own voice (GGUF with a speech decoder: LFM3-Omni / LFM3-Audio). */
export interface TextSpeakOptions {
  requestId: string
  dir: string
  file: string
  text: string
  /** Language code (default 'en'). */
  lang?: string
  /** 'female' | 'male' | '' (the model's default). */
  voice?: string
  /** `speech` events with PCM chunks while it's made. */
  stream?: boolean
  contextLength?: number
  config?: Record<string, unknown>
}

/** A chunk of a text model's speech: base64 16-bit PCM, little-endian mono. */
export interface SpeechEvent {
  requestId: string
  pcm: string
  rate: number
}

export interface TextEvent {
  requestId: string
  delta: string
}

export interface ImageGenerateOptions {
  jobId: string
  modelId: string
  backend: DeviceBackend
  dir: string
  /** Runtime to use; default 'sd-onnx'. */
  format?: DeviceFormat
  /** Checkpoint inside `dir` (sd-cpp). */
  file?: string
  prompt: string
  negativePrompt?: string
  steps: number
  /** Classifier-free guidance; <= 1 disables the unconditional pass (turbo/LCM models). */
  guidance: number
  seed: number
  width: number
  height: number
  /** 'euler' | 'euler-a' | 'lcm' | 'turbo' */
  scheduler: string
  /** Extra model facts from the catalog (latent channels, prediction type, fixed resolution …). */
  config?: Record<string, unknown>
}

export interface ImageEvent {
  jobId: string
  step: number
  steps: number
  /** Small JPEG preview as a data URL (decoded latents), when available. */
  preview?: string
  phase?: 'loading' | 'encoding' | 'denoising' | 'decoding'
}

export interface ImageResult {
  /** Absolute path of the PNG on the phone. */
  path: string
  width: number
  height: number
  seed: number
  backend: DeviceBackend
  seconds: number
}

export interface SpeakOptions {
  modelId: string
  backend: DeviceBackend
  /** Folder of a ready model; empty for the system voice. */
  dir: string
  format: DeviceFormat
  text: string
  /** Voice/speaker id from the catalog (or a system voice name). */
  voice?: string
  speed?: number
  config?: Record<string, unknown>
}

export interface SpeakResult {
  /** Absolute path of a 16-bit PCM WAV on the phone. */
  path: string
  sampleRate: number
  duration: number
  backend: DeviceBackend
}

export interface SystemVoice {
  id: string
  name: string
  language: string
  quality?: number
  network?: boolean
}

/** The phone's own SearXNG (Chaquopy's CPython in the app; nothing loads until the first start/search). */
export interface PhoneWebStatus {
  where: 'phone'
  state: 'stopped' | 'starting' | 'running' | 'error'
  /** SearXNG version this build ships (e.g. "2026.9.25+12f8b6515"). */
  version: string
  error?: string
  /** Enabled engines once loaded. */
  engines?: number
  /** How long the last start took, ms (Python + SearXNG). */
  loadMs?: number
}

export interface StitchDevicePlugin {
  info(): Promise<DeviceInfo>

  /** Download (or resume) a model's files into its folder. Progress arrives as `download` events. */
  download(opts: { id: string; files: DeviceFile[]; headers?: Record<string, string> }): Promise<void>
  cancelDownload(opts: { id: string }): Promise<void>
  /**
   * Import model files the user picks on the phone (Storage Access Framework) into model `id`'s folder,
   * copying natively (multi-GB files never pass through JS). Progress arrives as `download` events for `id`.
   * Resolves with the copied files (paths relative to the folder); rejects with code CANCELED if the picker is dismissed.
   */
  importFiles(opts: { id: string; mimeTypes?: string[]; multiple?: boolean }): Promise<{ files: { path: string; name: string; size: number }[] }>
  status(opts: { ids: string[]; files?: Record<string, DeviceFile[]> }): Promise<{ models: ModelStatus[] }>
  deleteModel(opts: { id: string }): Promise<void>

  /** Stream a chat reply; `text` events carry deltas. Resolves with the full reply. */
  textGenerate(opts: TextGenerateOptions): Promise<{ text: string; stopReason: string; backend: DeviceBackend; tokensPerSecond?: number }>
  textAbort(opts: { requestId: string }): Promise<void>
  /** A GGUF text model speaks (`speech` events when `stream`); abort with textAbort. */
  textSpeak(opts: TextSpeakOptions): Promise<SpeakResult & { stop: string }>
  /** R1 mode: the Rabbit R1's side button and wheel go to the page as rabbitOS's creation events (`src/r1`). */
  r1Keys(opts: { on: boolean }): Promise<void>

  imageGenerate(opts: ImageGenerateOptions): Promise<ImageResult>
  imageCancel(opts: { jobId: string }): Promise<void>

  speak(opts: SpeakOptions): Promise<SpeakResult>
  systemVoices(): Promise<{ voices: SystemVoice[] }>

  /** Web search on the phone. Python can't be unloaded: webStop only marks the engine idle. */
  webStatus(): Promise<PhoneWebStatus>
  webStart(opts?: { safeSearch?: 0 | 1 | 2 }): Promise<PhoneWebStatus>
  webStop(): Promise<PhoneWebStatus>
  /** Loads SearXNG first if needed (`webStatus` events report "starting"). */
  webSearch(opts: { req: WebSearchRequest }): Promise<Omit<WebSearchResult, 'where'>>
  webPage(opts: { url: string; maxChars?: number }): Promise<Omit<WebPage, 'where'>>

  /** Free loaded models (all, or one task). */
  unload(opts?: { task?: DeviceTask }): Promise<void>
  /** Delete a generated output file once it has been uploaded. */
  deleteFile(opts: { path: string }): Promise<void>
  /** Safe-area and keyboard insets in CSS px (the WebView doesn't report env() reliably). */
  insets(): Promise<{ top: number; bottom: number; left: number; right: number; ime: number }>
  /** How warm the phone is: Android's thermal status (0 none, 1 light, 2 moderate, 3 severe…), the 10 s headroom forecast (1 = throttling), power saving. */
  thermal(): Promise<PhoneThermal>
  /** Ask the display for a refresh rate (60 cools the phone down; 0 = the system's own choice). */
  frameRate(opts: { fps: number }): Promise<void>

  addListener(event: 'download', fn: (e: DownloadEvent) => void): Promise<PluginListenerHandle>
  addListener(event: 'text', fn: (e: TextEvent) => void): Promise<PluginListenerHandle>
  addListener(event: 'speech', fn: (e: SpeechEvent) => void): Promise<PluginListenerHandle>
  addListener(event: 'image', fn: (e: ImageEvent) => void): Promise<PluginListenerHandle>
  addListener(event: 'insets', fn: (e: { top: number; bottom: number; left: number; right: number; ime: number }) => void): Promise<PluginListenerHandle>
  addListener(event: 'webStatus', fn: (e: PhoneWebStatus) => void): Promise<PluginListenerHandle>
  addListener(event: 'thermal', fn: (e: PhoneThermal) => void): Promise<PluginListenerHandle>
}

export interface PhoneThermal {
  status: number
  headroom?: number
  powerSave?: boolean
}

export const StitchDevice = registerPlugin<StitchDevicePlugin>(
  'StitchDevice',
  // Dev only: the web build can stand in for a phone (never bundled into the APK's behaviour).
  import.meta.env.DEV && DEVICE_STUB ? { web: () => import('../dev/device-stub').then((m) => m.createDeviceStub()) } : {}
)
