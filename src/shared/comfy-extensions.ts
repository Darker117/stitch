// ComfyUI extensions (custom nodes): what's installed and which pack provides a node (main `services/comfy/extensions.ts`).

export interface InstalledExtension {
  /** Its folder (or file) in custom_nodes. */
  folder: string
  name: string
  version?: string
  /** registry = installed from the Comfy Registry (ComfyUI Manager), git = a checkout, plain = a folder, file = one .py. */
  kind: 'registry' | 'git' | 'plain' | 'file'
  disabled: boolean
  /** Node classes it provides (known while a ComfyUI runs). */
  classes: string[]
  /** It failed to load (from a log line). */
  failed?: boolean
  repo?: string
}

export interface ExtensionMatch {
  class: string
  /** Installed already: its folder. */
  installed?: string
  /** Built into ComfyUI (the core) — an older ComfyUI may need an update. */
  core?: boolean
  pack?: { id: string; name: string; description?: string; repo?: string; version?: string; downloads?: number; stars?: number; active: boolean; page: string }
  /** No extension known for it. */
  unknown?: boolean
}

/** A pack in the Comfy Registry (api.comfy.org), as search and details give it. */
export interface ExtensionPack {
  id: string
  name: string
  description?: string
  repo?: string
  version?: string
  downloads?: number
  stars?: number
  /** "Unclaimed" = added from GitHub by the registry, not published by its author. */
  publisher?: string
  active: boolean
  page: string
  /** Its folder in custom_nodes, when it's installed already. */
  installed?: string
}

/** A pack in full: the node classes it adds (by name, from the registry), its Python dependencies, what it runs on. */
export interface ExtensionPackInfo extends ExtensionPack {
  nodes: string[]
  nodesTotal?: number
  dependencies?: string[]
  license?: string
  os?: string[]
  accelerators?: string[]
}

/** An install through ComfyUI Manager, from queueing to ComfyUI back up with its nodes. */
export interface ExtensionInstall {
  id: string
  pack: string
  connectorId: string
  state: 'queued' | 'installing' | 'restarting' | 'done' | 'failed'
  startedAt: number
  finishedAt?: number
  /** What Manager / the restart said. */
  log: string[]
  /** Node classes ComfyUI has now that it didn't before. */
  newClasses?: string[]
  error?: string
  /** ComfyUI wasn't started by Stitch: the user restarts it. */
  restartByUser?: boolean
}
