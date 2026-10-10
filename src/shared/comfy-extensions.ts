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
