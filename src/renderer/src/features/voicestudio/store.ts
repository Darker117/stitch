// VoiceStudio's state in the renderer (`@shared/voicestudio`): the status main reports, which view of the Voice
// studio is shown (VoiceStudio or Stitch's own text to speech) and where VoiceStudio's page is.
import { create } from 'zustand'
import type { VoiceStudioStatus } from '@shared/voicestudio'
import { invoke, on } from '@/lib/api'
import { isPhone } from '@/lib/platform'

export type VoiceView = 'studio' | 'tts'

const VIEW_KEY = 'stitch.voice.view'

function readView(): VoiceView {
  if (isPhone) return 'tts'
  try {
    return localStorage.getItem(VIEW_KEY) === 'tts' ? 'tts' : 'studio'
  } catch {
    return 'studio'
  }
}

interface VoiceStudioState {
  status?: VoiceStudioStatus
  view: VoiceView
  /** VoiceStudio's own page (its hash route) and title while it's open. */
  where?: { hash: string; title: string }
  /** The frame is on screen. */
  mounted: boolean
  setView(v: VoiceView): void
  refresh(): Promise<VoiceStudioStatus | undefined>
}

export const useVoiceStudio = create<VoiceStudioState>((set) => ({
  view: readView(),
  mounted: false,
  setView(view) {
    set({ view })
    try {
      localStorage.setItem(VIEW_KEY, view)
    } catch {
      /* storage unavailable */
    }
  },
  async refresh() {
    if (isPhone) return undefined
    const status = await invoke('voicestudio:status').catch(() => undefined)
    if (status) set({ status })
    return status
  }
}))

let listening = false
/** Keep the status current (once per window). */
export function watchVoiceStudio(): void {
  if (listening || isPhone) return
  listening = true
  on('voicestudio:status', (status) => useVoiceStudio.setState({ status }))
  void useVoiceStudio.getState().refresh()
}
