// Which of ArtCraft's engines this PC has (`craft:status`): the Studio's Edit tab needs FilmCraft, its Effects tab
// EffectCraft. Read once, then kept current by the `craft:status` event (updates install while the app runs).
import { useEffect, useState } from 'react'
import type { CraftStatus } from '@shared/craft'
import { invoke, on } from '@/lib/api'

let cached: CraftStatus[] | null = null
const subs = new Set<(s: CraftStatus[]) => void>()
let started = false

function start(): void {
  if (started) return
  started = true
  invoke('craft:status')
    .then((s) => {
      cached = s
      for (const fn of subs) fn(s)
    })
    // An older PC behind a phone has no such channel: no engines.
    .catch(() => {
      cached = []
      for (const fn of subs) fn([])
    })
  on('craft:status', (s) => {
    cached = s
    for (const fn of subs) fn(s)
  })
}

export function useCraftStatus(): CraftStatus[] | null {
  const [s, set] = useState(cached)
  useEffect(() => {
    start()
    subs.add(set)
    if (cached) set(cached)
    return () => {
      subs.delete(set)
    }
  }, [])
  return s
}

/** Whether each engine can run here. */
export function useCraft(): { film: boolean; effect: boolean; status: CraftStatus[] | null } {
  const s = useCraftStatus()
  const has = (app: CraftStatus['app']): boolean => !!s?.some((x) => x.app === app && x.source !== 'missing')
  return { film: has('filmcraft'), effect: has('effectcraft'), status: s }
}

