// A lease on some background work shared by every window using Stitch (main keeps them): `useLease(key, want)` is true
// while this device holds it. It's held only while wanted (e.g. the window is in use) and renewed every 15 s; without
// a PC to ask (a phone offline) the work is this device's.
import { useEffect, useState } from 'react'
import { invoke } from '@/lib/api'
import { deviceKey } from '@/lib/platform'

export function useLease(key: string | undefined, want: boolean): boolean {
  const [mine, setMine] = useState(false)
  useEffect(() => {
    if (!key || !want) {
      setMine(false)
      return
    }
    let live = true
    const holder = deviceKey()
    const take = (): void =>
      void invoke('lease:take', key, holder)
        .then((ok) => live && setMine(ok))
        .catch(() => live && setMine(true))
    take()
    const t = setInterval(take, 15_000)
    return () => {
      live = false
      clearInterval(t)
      void invoke('lease:drop', key, holder).catch(() => {})
      setMine(false)
    }
  }, [key, want])
  return mine
}
