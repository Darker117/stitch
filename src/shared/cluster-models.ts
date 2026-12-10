// Model files on linked PCs (Settings → Computers → a PC → Models): what a node has next to this
// PC's library, what each feature (recipe) still needs there, and the transfers the main runs to fill
// the gaps — copies streamed from this PC over the network, or downloads the node makes itself from
// Hugging Face / Civitai. Main: src/main/cluster/models.ts · node: src/main/cluster/node-models.ts.

/** A model file on a PC, named the way ComfyUI names it: folder key + path inside that folder (forward slashes). */
export interface PcModelFile {
  folder: string
  name: string
  size: number
  mtime: number
  /** An interrupted copy or download (`<name>.part` on disk; `name` is the finished file's). */
  partial?: boolean
}

export interface PcDrive {
  /** Drive root, e.g. `D:\`. */
  root: string
  free: number
  total: number
  /** New model files land on this drive (the models home). */
  home?: boolean
}

/** A node's answer to `models.inventory`: every model file in every models folder, plus its drives. */
export interface NodeInventory {
  files: PcModelFile[]
  drives: PcDrive[]
  at: number
}

export interface ModelTransfer {
  id: string
  nodeId: string
  /**
   * copy = streamed from this PC over the network · download = the node fetches it from Hugging Face / Civitai ·
   * fetch = the node's file copied to this PC (content sync's model files).
   */
  kind: 'copy' | 'download' | 'fetch'
  folder: string
  name: string
  total: number
  done: number
  /** paused = interrupted (the node keeps the bytes so far) and resumes when the node is back. */
  state: 'queued' | 'running' | 'paused' | 'done' | 'error' | 'canceled'
  /** Bytes/s while running. */
  speed?: number
  /** Seconds left: running transfers from their own speed, queued copies from the measured copy speed. */
  eta?: number
  /** "Resumed at 43%", "Verifying…" */
  note?: string
  error?: string
  /** The feature it was queued for. */
  recipeId?: string
  startedAt: number
  finishedAt?: number
}

/** both = on this PC and the node · local = only on this PC · node = only on the node. */
export type NodeFileStatus = 'both' | 'local' | 'node'

/** One file in a node's Models manager. */
export interface NodeModelRow {
  folder: string
  name: string
  status: NodeFileStatus
  /** The node's name for it when on the node (it may sit in another subfolder there). */
  nodeName?: string
  localSize?: number
  nodeSize?: number
  /** Same name on both PCs, different size (another version of the file). */
  differs?: boolean
  /** Bytes of an interrupted copy/download of it on the node. */
  partial?: number
  usedBy: { id: string; name: string }[]
  /** The node can download it itself (a catalog or Civitai source is known). */
  downloadable?: boolean
}

export interface NodePlanFile {
  folder: string
  /** Requirement label ("Flux 2 VAE"), or the file's folder for catalog entries. */
  label: string
  name: string
  size: number
  /** on-node = already there · copy = from this PC · download = the node fetches it · none = no source anywhere. */
  how: 'on-node' | 'copy' | 'download' | 'none'
  /** A copy could also be a download on the node. */
  canDownload?: boolean
  /** Queued / running / paused transfer of this file. */
  transferId?: string
}

/** What one recipe (or catalog entry) needs on a node. */
export interface NodePlan {
  nodeId: string
  /** '' for a catalog entry on its own. */
  recipeId: string
  entryId?: string
  name: string
  kind: string
  /** Every required file is on the node. */
  ready: boolean
  /** This PC has everything the recipe needs (the features the user actually runs). */
  onThisPc: boolean
  files: NodePlanFile[]
  copyBytes: number
  downloadBytes: number
  /** Seconds the copies take at the speed measured for this node (unknown until a copy ran). */
  copyEta?: number
  /** Requirements with no file on this PC and no download source. */
  unknown: string[]
  /** Free space on the node's models drive. */
  free?: number
}

export interface NodeModelsView {
  nodeId: string
  nodeName: string
  online: boolean
  /** The node's Stitch can list, download and remove models (older versions only accept copies). */
  supported: boolean
  drives: PcDrive[]
  rows: NodeModelRow[]
  features: NodePlan[]
  transfers: ModelTransfer[]
  /** Measured copy speed to this node (bytes/s). */
  copySpeed?: number
  /** When the node's list was read. */
  at?: number
}

/** Install on a node: a recipe (optionally a catalog variant), a catalog entry, or single files. */
export interface NodeInstallRequest {
  recipeId?: string
  entryId?: string
  files?: { folder: string; name: string; how: 'copy' | 'download' }[]
  /** A Civitai model version the node downloads (Models → Civitai → Install on). */
  civitai?: { modelId: number; versionId: number; fileId?: number; folder?: string }
  /** Download on the node even what this PC could copy. */
  download?: boolean
}

// ─── Where a recipe runs (availability follows Settings → GPUs) ──────────────

/**
 * `RecipeInfo.runs`: set when linked PCs take part in the recipe's kind of job. Then `available` means "a system
 * that takes this job has its files" instead of "installed on this PC".
 */
export interface RecipeRuns {
  /** Linked PCs whose GPUs take this kind of job. */
  nodes: { id: string; name: string }[]
  /** Systems that have every file and will run it ('This PC' or a PC's name). */
  on: string[]
  /** None of them can: the linked PC to fix and what it lacks (requirement labels). */
  blocked?: { nodeId: string; nodeName: string; connectorId: string; missing: string[]; copyable: boolean }
  /** A ComfyUI on this PC is running and has the files: one job can run here instead. */
  here: boolean
}

/** `cluster:availability`: a recipe plus the files a job picked (checkpoint, LoRAs, VAE, upscaler) on the system that runs it. */
export interface RunAvailability {
  recipeId: string
  /** No linked PC takes this kind of job: this PC's own availability applies (RecipeInfo.available). */
  local: boolean
  /** A system that takes the job has the recipe's files and every chosen file. */
  ready: boolean
  /** Where it runs when ready ('This PC' or linked PC names). */
  on: string[]
  /** Not ready: the linked PC that would run it. */
  node?: { id: string; name: string; online: boolean }
  /** What that PC lacks — the recipe's files and the chosen ones — and how each could get there. */
  files: NodePlanFile[]
  copyBytes: number
  downloadBytes: number
  /** Seconds the copies take at the measured network speed. */
  copyEta?: number
  /** A ComfyUI on this PC has everything: the job can run here instead. */
  here: boolean
  /** The node's Stitch can download there (older versions only take copies). */
  canDownload: boolean
}

// ─── On the node: what linked mains are putting on this PC ───────────────────

/** A copy from a main or a download a main asked for, as the node's own UI shows it (job tray, notices). */
export interface IncomingTransfer {
  id: string
  kind: 'copy' | 'download'
  name: string
  folder: string
  /** The main PC's name. */
  from: string
  done: number
  total: number
  /** paused = the copy was interrupted; the main resumes it where it stopped. */
  state: 'queued' | 'running' | 'paused' | 'done' | 'error' | 'canceled'
  /** Bytes/s while running. */
  speed?: number
  /** Seconds left while running. */
  eta?: number
  error?: string
  startedAt: number
  finishedAt?: number
}
