// Stitch's own ComfyUI (`@shared/comfy-engine`): the status main reports, kept current by its event.
import { useEffect } from 'react'
import { create } from 'zustand'
import type { ComfyEngineStatus } from '@shared/comfy-engine'
import { invoke, on } from '@/lib/api'

interface State {
  status?: ComfyEngineStatus
  refresh(): Promise<ComfyEngineStatus | undefined>
}

export const useComfyEngineStore = create<State>((set) => ({
  async refresh() {
    const status = await invoke('comfyEngine:status').catch(() => undefined)
    if (status) set({ status })
    return status
  }
}))

let listening = false
function watch(): void {
  if (listening) return
  listening = true
  on('comfyEngine:status', (status) => useComfyEngineStore.setState({ status }))
  void useComfyEngineStore.getState().refresh()
}

/** The engine's status (asked for once per window, then followed). */
export function useComfyEngine(): ComfyEngineStatus | undefined {
  useEffect(watch, [])
  return useComfyEngineStore((s) => s.status)
}
