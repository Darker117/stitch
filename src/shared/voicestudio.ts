// VoiceStudio (debpalash/VoiceStudio, AGPL-3.0) packaged into Stitch's Voice studio. Stitch never ships its code:
// the user's Stitch downloads the official Windows release on demand, unpacks its payload, installs its Python
// runtime with the uv it bundles, runs its backend on loopback and shows its own web UI inside Stitch with Stitch's
// theme laid over it at runtime (`services/voicestudio`).

/** The release Stitch installs: its exact file, size and SHA-256 (the release's own SHA256SUMS.txt). */
export const VOICESTUDIO_RELEASE = {
  version: '0.5.6',
  tag: 'v0.5.6',
  file: 'VoiceStudio-Electron-0.5.6-win-x64.exe',
  size: 214_447_484,
  sha256: '3d7ac1d6b54e7854ca7fff4dda838e402d1c5d31acc9656b1838432e29a97624'
} as const

export const VOICESTUDIO_REPO = 'debpalash/VoiceStudio'
export const VOICESTUDIO_SOURCE = `https://github.com/${VOICESTUDIO_REPO}`
export const VOICESTUDIO_LICENSE = 'AGPL-3.0-only'
/** Its creator (github.com/debpalash, voicestudio.sh), credited and thanked wherever Stitch shows it. */
export const VOICESTUDIO_CREATOR = 'Palash Debnath'
/** Their donation page (what its own Support page links): Stitch shows it in place of that page. */
export const VOICESTUDIO_KOFI = 'https://ko-fi.com/debpalash'

/** What the install needs on its drive: the runtime (≈ 9 GiB per VoiceStudio) + the app + a first model. */
export const VOICESTUDIO_NEED_BYTES = 12 * 1024 ** 3

export type VoiceStudioStage =
  /** Not installed. */
  | 'missing'
  | 'installing'
  /** Installed, backend not running. */
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  /** The last install / start failed (`error`); installed tells whether it can still start. */
  | 'error'

export type VoiceStudioPhase = 'download' | 'unpack' | 'runtime' | 'cuda' | 'verify'

export const VOICESTUDIO_PHASES: { id: VoiceStudioPhase; label: string }[] = [
  { id: 'download', label: 'Download VoiceStudio' },
  { id: 'unpack', label: 'Unpack it' },
  { id: 'runtime', label: 'Install its Python runtime' },
  { id: 'cuda', label: 'GPU libraries' },
  { id: 'verify', label: 'Check it starts' }
]

export interface VoiceStudioStatus {
  stage: VoiceStudioStage
  installed: boolean
  /** Installed VoiceStudio version. */
  version?: string
  /** Where the UI is served (Stitch's loopback proxy) while running. */
  url?: string
  /** Backend port while running (Stitch talks to it directly for speech). */
  port?: number
  /** "GPU 0 · RTX 4090" / "CPU" while running or starting. */
  device?: string
  /** Install progress. */
  install?: { phase: VoiceStudioPhase; done?: number; total?: number; label?: string; startedAt: number }
  error?: string
  /** What its backend says it's doing while it starts ("Loading engines"). */
  starting?: string
  /** The last lines the installer / backend printed. */
  log: string[]
  /** Engine files (app + runtime + model cache), shared by every Stitch profile on this PC. */
  dir: string
  /** This profile's VoiceStudio data (voices, projects, history). */
  dataDir: string
  /** Free bytes on the engine folder's drive. */
  freeBytes?: number
  needBytes: number
}

/** A VoiceStudio voice profile as Stitch lists it. */
export interface VoiceStudioVoice {
  id: string
  name: string
  kind?: string
  language?: string
  engine?: string
  /** Backend path of its reference clip. */
  audioUrl?: string
}
