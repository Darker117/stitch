// The ComfyUI page's state: which ComfyUI it shows, the Workflow Builder panel and its conversation (per PC in
// localStorage), and which canvas is on screen now (agents' tools and app_state read it).
import { create } from 'zustand'
import type { ID } from '@shared/types'

const KEY = 'stitch.comfyui.page'

interface Saved {
  connectorId?: ID
  builder?: boolean
  chatId?: ID
  builderWidth?: number
}

function read(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Saved
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

interface ComfyPageState extends Saved {
  /** The canvas on screen now (its ComfyUI), if any. */
  mounted?: ID
  /** The frontend inside it has loaded. */
  ready: boolean
  set: (p: Partial<Omit<ComfyPageState, 'set'>>) => void
}

export const useComfyPage = create<ComfyPageState>((set, get) => ({
  ...read(),
  ready: false,
  set: (p) => {
    set(p)
    const { connectorId, builder, chatId, builderWidth } = get()
    try {
      localStorage.setItem(KEY, JSON.stringify({ connectorId, builder, chatId, builderWidth }))
    } catch {
      /* private window */
    }
  }
}))

/** The ComfyUI whose canvas is on screen, for agents' tools (none = the page isn't open). */
export function canvasOnScreen(): ID | undefined {
  const s = useComfyPage.getState()
  return s.mounted
}
