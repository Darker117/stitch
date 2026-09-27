// Hugging Face GGUF browser (Models → Text models): search results, repo details with quants
// grouped and sized, fit estimates against this PC's (and linked PCs') GPUs, and downloads into
// LM Studio's models folder or Stitch's own. Main side: src/main/services/models/gguf-hub.ts.

export type GgufSort = 'best' | 'downloads' | 'likes' | 'updated' | 'trending'

export interface GgufSearchQuery {
  /** Empty = the staff picks feed. */
  query?: string
  sort: GgufSort
  /** Opaque cursor from the previous page (search only). */
  cursor?: string
  /** Staff picks: fetch again instead of using the cached feed. */
  refresh?: boolean
}

/** Content tags read from the repo name, tags and architecture. */
export type GgufContentTag = 'uncensored' | 'abliterated' | 'instruct' | 'base' | 'coder' | 'moe' | 'distill' | 'roleplay' | 'math' | 'embedding' | 'qat'

export interface GgufCapabilities {
  /** A vision projector (mmproj) ships with the repo, or the model is image-text-to-text. */
  vision: boolean
  /** The chat template handles tool definitions / tool calls. */
  tools: boolean
  /** The model thinks before answering (<think>, enable_thinking, reasoning effort…). */
  reasoning: boolean
}

export interface GgufRepoSummary {
  /** `owner/name`. */
  id: string
  author: string
  /** Repo name without the -GGUF suffix. */
  name: string
  downloads: number
  likes: number
  trending?: number
  /** ms since epoch. */
  lastModified?: number
  createdAt?: number
  /** Parameter count (from the GGUF header or the name). */
  params?: number
  /** Size as the publisher names it ("30B", "8x7B", "135M"), when the name says. */
  paramsLabel?: string
  /** llama.cpp architecture (qwen3, llama, gemma3…). */
  arch?: string
  contextLength?: number
  domain: 'llm' | 'embedding'
  pipeline?: string
  capabilities: GgufCapabilities
  tags: GgufContentTag[]
  baseModel?: string
  license?: string
  gated: boolean
  /** Model GGUFs in the repo (split parts count once, projectors not at all). */
  quantCount: number
  /** Part of the staff picks feed. */
  staffPick?: boolean
  /** A well-known quantizer or the model's original author. */
  trusted?: boolean
  /** Other uploads of the same model in the staff picks feed. */
  alternates?: string[]
}

export interface GgufSearchPage {
  items: GgufRepoSummary[]
  /** Pass back as `cursor` for the next page. */
  next?: string
}

export interface GgufFilePart {
  /** Path inside the repo. */
  path: string
  size: number
  sha256?: string
}

export type GgufFit = 'full' | 'partial' | 'none' | 'unknown'

export type GgufDestinationId = 'lmstudio' | 'stitch'

export interface GgufQuant {
  /** Stable key: the repo path of the file (split files without their -0000N-of-0000M suffix). */
  key: string
  /** Q4_K_M, UD-Q5_K_XL, BF16… (the file name when there is no recognisable quant). */
  label: string
  /** File name without the extension and split suffix. */
  file: string
  parts: GgufFilePart[]
  size: number
  /** Estimated bits per weight. */
  bpw?: number
  fit: GgufFit
  /** Estimated memory to run it (weights + context/KV + buffers), bytes. */
  need: number
  recommended?: boolean
  /** On disk already: where the first part is. */
  downloaded?: { path: string; where: string }
  /** Where each part would land, per destination (full paths). */
  targets: Partial<Record<GgufDestinationId, string[]>>
}

export interface GgufProjector {
  path: string
  size: number
  sha256?: string
  label: string
  /** The one downloaded with a quant. */
  preferred?: boolean
  targets: Partial<Record<GgufDestinationId, string>>
  downloaded?: boolean
}

export interface GgufBudget {
  /** Free VRAM on the GPUs the text engine uses (all of them when none are chosen), bytes. */
  vram: number
  vramTotal: number
  /** System RAM available for layers that don't fit on the GPUs, bytes. */
  ram: number
  ramTotal: number
  gpus: { label: string; pc: string; free: number; total: number }[]
  /** Context size the estimate assumes (the text engine's setting). */
  ctx: number
}

export interface GgufDestination {
  id: GgufDestinationId
  label: string
  /** Folder this repo's files go into. */
  dir: string
  available: boolean
  /** Why it's unavailable, or a note (e.g. the engine won't scan a custom LM Studio folder). */
  note?: string
}

export interface GgufRepoDetail extends GgufRepoSummary {
  sha?: string
  /** README without front matter or raw HTML (markdown). */
  card: string
  /** The original (base) model's card. */
  baseCard?: { repo: string; text: string }
  /** Show the base card first: the repo's own card is a stub or a quantizer's boilerplate. */
  preferBase?: boolean
  quants: GgufQuant[]
  projectors: GgufProjector[]
  budget: GgufBudget
  destinations: GgufDestination[]
  /** Hugging Face tags worth showing (languages, license, imatrix…). */
  hfTags: string[]
}

export interface GgufDownloadRequest {
  repo: string
  /** GgufQuant.key */
  quant: string
  dest: GgufDestinationId
  /** Also fetch the vision projector (default: when the repo has one). */
  projector?: boolean
}
