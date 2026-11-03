// The studio apps' state in the renderer (`@shared/studio-apps`, main `services/studio-apps`): set up / running /
// updating, kept current by the `studioApps:status` event once something reads it.
import { useEffect } from 'react'
import { create } from 'zustand'
import type { StudioAppsStatus, StudioAppStatus } from '@shared/studio-apps'
import { invoke, on } from '@/lib/api'
import { isPhone } from '@/lib/platform'

interface StudioAppsStore {
  status: StudioAppsStatus | null
  follow: () => void
}

let following = false

export const useStudioAppsStore = create<StudioAppsStore>((set) => ({
  status: null,
  follow: () => {
    if (following || isPhone) return
    following = true
    on('studioApps:status', (status) => set({ status }))
    void invoke('studioApps:status')
      .then((status) => set({ status }))
      .catch(() => {
        following = false
      })
  }
}))

export function useStudioApps(): StudioAppsStatus | null {
  const status = useStudioAppsStore((s) => s.status)
  useEffect(() => useStudioAppsStore.getState().follow(), [])
  return status
}

export function useStudioApp(id: string | undefined): StudioAppStatus | undefined {
  return useStudioApps()?.apps.find((a) => a.id === id)
}
