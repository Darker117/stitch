// UI-only DAW state (never saved with the project): scroll/viewport, which automation lanes are open,
// side panels, dialogs, the clipboard. Panel sizes and the agent's place are remembered per machine.
import { create } from 'zustand'
import type { DawClip } from '@shared/music'
import type { ID } from '@shared/types'

export type DawDialog = null | 'rename' | 'open' | 'versions' | 'settings' | 'export' | 'new'

export interface DawUi {
  /** Lane area scroll + width (px), for waveform windows and follow. */
  scrollLeft: number
  viewW: number
  /** Automation lane shown under a track (`'master'` for the Main bus). */
  laneOpen: Record<string, boolean>
  /** Which parameter's lane a track shows ('volume', 'pan', 'fx:<id>:<key>'). */
  laneTarget: Record<string, string>
  library: boolean
  agentOpen: boolean
  agentDocked: boolean
  dialog: DawDialog
  exportKind: 'full' | 'range' | 'multitrack'
  pluginBrowser: boolean
  /** Height of the bottom panel (rack / clip editor). */
  bottomH: number
  clipboard: { items: { trackIndex: number; kind: 'audio' | 'midi'; clip: DawClip }[]; start: number } | null
  /** A drop is hovering the timeline: where it would land. */
  drop: { trackId?: ID; time: number } | null
}

const KEY = 'stitch.daw.ui'

function saved(): Partial<DawUi> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DawUi>
    return { library: v.library, agentOpen: v.agentOpen, agentDocked: v.agentDocked, bottomH: v.bottomH }
  } catch {
    return {}
  }
}

export const useDawUi = create<DawUi>(() => ({
  scrollLeft: 0,
  viewW: 800,
  laneOpen: {},
  laneTarget: {},
  library: false,
  agentOpen: true,
  agentDocked: false,
  dialog: null,
  exportKind: 'full',
  pluginBrowser: false,
  bottomH: 240,
  clipboard: null,
  drop: null,
  ...Object.fromEntries(Object.entries(saved()).filter(([, v]) => v !== undefined))
}))

export function setUi(patch: Partial<DawUi>): void {
  useDawUi.setState(patch)
  if ('library' in patch || 'agentOpen' in patch || 'agentDocked' in patch || 'bottomH' in patch) {
    const s = useDawUi.getState()
    try {
      localStorage.setItem(KEY, JSON.stringify({ library: s.library, agentOpen: s.agentOpen, agentDocked: s.agentDocked, bottomH: s.bottomH }))
    } catch {
      /* ignore */
    }
  }
}

/** Timeline controls the page, the keyboard and the bottom bar share (registered by the Timeline). */
export const timelineCtl = {
  zoomBy: (_factor: number, _anchorClientX?: number): void => {},
  fit: (): void => {},
  reveal: (_time: number): void => {}
}

// ─── Layout ──────────────────────────────────────────────────────────────────

export const RULER_H = 28
export const TRACK_H = 84
export const TRACK_MIN_H = 52
export const TRACK_MAX_H = 260
export const LANE_H = 76
export const TAKE_H = 40
export const MASTER_H = 66
export const TIME_H = 22
export const HEADER_W = 248
export const HEADER_MIN = 188
export const HEADER_MAX = 420
export const COMPACT_HEADER_W = 128
export const ZOOM_MIN = 2
export const ZOOM_MAX = 800
