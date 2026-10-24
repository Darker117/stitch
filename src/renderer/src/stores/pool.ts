// Devices lending their hardware (Settings → Computers → Devices, @shared/pool), kept live from main's events.
import { useEffect } from 'react'
import { create } from 'zustand'
import type { PoolDevice } from '@shared/pool'
import { invoke, on } from '@/lib/api'

interface PoolState {
  devices: PoolDevice[] | null
  refresh: () => Promise<void>
}

let subscribed = false

export const usePool = create<PoolState>((set) => ({
  devices: null,
  refresh: async () => {
    if (!subscribed) {
      subscribed = true
      on('pool:devices', (devices) => set({ devices }))
    }
    set({ devices: await invoke('pool:list') })
  }
}))

/** Every paired device, live while the caller is mounted. */
export function usePoolDevices(): PoolDevice[] | null {
  const devices = usePool((s) => s.devices)
  const refresh = usePool((s) => s.refresh)
  useEffect(() => {
    void refresh().catch(() => {})
  }, [refresh])
  return devices
}
