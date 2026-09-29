// Voice on linked PCs: a node runs Stitch Voice (its own managed env + server.py) on one of its GPUs for
// a main, which pins `settings.gpu.assign.voice` to `{ node, gpu }`. Main side: src/main/cluster/voice-remote.ts,
// node side: src/main/cluster/node-voice.ts, VRAM needs: src/main/services/voice/needs.ts.

export type VoiceLocalEngine = 'qwen3' | 'kokoro' | 'pocket'

export const VOICE_LOCAL_ENGINES: VoiceLocalEngine[] = ['qwen3', 'kokoro', 'pocket']

export const VOICE_ENGINE_NAMES: Record<VoiceLocalEngine, string> = { qwen3: 'Qwen3-TTS', kokoro: 'Kokoro', pocket: 'Pocket TTS' }

/** A voice server a node runs for its mains (one per GPU). */
export interface NodeVoiceServer {
  gpu: number
  state: 'starting' | 'running' | 'stopped' | 'crashed' | 'error'
  /** It is the node user's own voice engine, shared (it already ran on that GPU). */
  shared?: boolean
  /** Models in memory (server.py ids). */
  loaded?: string[]
  /** What it is doing now. */
  busy?: 'downloading' | 'loading-model' | 'generating'
  detail?: string
  /** Bytes PyTorch reserves on the GPU. */
  vram?: number
  error?: string
  /** Mains that used it in the last minutes (names). */
  users?: string[]
}

/** The voice engine on a node, as a linked main sees it (op `voice.status`, pushed as `{ t: 'voice' }`). */
export interface NodeVoiceStatus {
  /** The managed Python runtime (PyTorch) is in place. */
  runtime: boolean
  torch?: string
  /** 'cu128' | 'cpu' */
  variant?: string
  engines: Record<VoiceLocalEngine, { installed: boolean; version?: string }>
  /** server.py model id → weights on the node's disk. */
  models: Record<string, boolean>
  servers: NodeVoiceServer[]
  /** An install / removal / weights download running on the node. */
  job?: { kind: 'install' | 'remove' | 'download' | 'receive'; engine?: VoiceLocalEngine; model?: string; label: string; step?: number; steps?: number; stepNames?: string[]; progress?: number }
  /** The last install / removal / download error. */
  error?: string
  /** uv is there, so engines can be installed. */
  canInstall: boolean
  at: number
}

/** Main side: voice is pinned to a GPU of a linked PC (`VoiceEngineStatus.remote`). */
export interface VoiceRemoteState {
  nodeId: string
  nodeName: string
  gpu: number
  gpuName?: string
  memTotal?: number
  online: boolean
  status?: NodeVoiceStatus
  /** Weights being copied from this PC over the network. */
  copy?: { model: string; label: string; done: number; total: number; speed?: number }
  /** Why the last request ran on this PC instead (node offline, GPU too small…). */
  fallback?: string
  /** Requests on their way to the linked PC now. */
  inflight?: number
}

/** Node side: this PC's voice engine serves linked mains (`VoiceEngineStatus.lent`). */
export interface VoiceLentState {
  gpu: number
  state: NodeVoiceServer['state']
  /** Mains using it (names). */
  users: string[]
  shared?: boolean
}

/** GPU memory one voice model needs while it speaks: measured on a PC when it has run, else an estimate. */
export interface VoiceVramNeed {
  /** server.py model id. */
  model: string
  label: string
  engine: VoiceLocalEngine
  bytes: number
  measured?: boolean
  /** Runs on the CPU (no GPU memory). */
  cpu?: boolean
}

export interface VoiceNeeds {
  models: VoiceVramNeed[]
  /** Engines this PC's voice setup uses (enabled local voice connectors). */
  inUse: VoiceLocalEngine[]
}

/** What fits on a GPU of `memTotal` bytes: the models it can run and the biggest one it can't. */
export function voiceFit(needs: VoiceNeeds | null | undefined, memTotal: number | undefined): { ok: boolean; fits: VoiceVramNeed[]; tooBig: VoiceVramNeed[]; reason?: string } {
  if (!needs || !memTotal) return { ok: true, fits: [], tooBig: [] }
  const gpuModels = needs.models.filter((m) => !m.cpu && needs.inUse.includes(m.engine))
  if (!gpuModels.length) return { ok: true, fits: [], tooBig: [] }
  const fits = gpuModels.filter((m) => m.bytes <= memTotal)
  const tooBig = gpuModels.filter((m) => m.bytes > memTotal).sort((a, b) => b.bytes - a.bytes)
  const ok = fits.length > 0
  const gb = (n: number): string => `${(n / 1024 ** 3).toFixed(1)} GB`
  const smallest = [...gpuModels].sort((a, b) => a.bytes - b.bytes)[0]
  const reason = !ok && smallest ? `Needs ≈${gb(smallest.bytes)} for ${smallest.label} — this GPU has ${gb(memTotal)}` : tooBig.length ? `Too small for ${tooBig[0].label} (≈${gb(tooBig[0].bytes)})` : undefined
  return { ok, fits, tooBig, reason }
}
