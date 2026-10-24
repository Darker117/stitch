// Lending this phone to the PC's text engine (../../src/main/services/pool on the PC). The native service does the
// work (`native.ts`); this wires it to the PC link and offers it to the shared pages as `window.stitch.phone.lend`
// (Settings → Computers → Devices lending their hardware).
//  - Switching it on asks the PC for a lending token over the phone's own pairing (`pool:phoneJoin` with `renew`) and
//    hands it to the service with the PC's LAN / Tailscale addresses (lending never goes through a public tunnel).
//  - On each `ready` while it's on, the addresses are refreshed (no new token, so a service that's lending stays on).
//  - The PC removing it (or a token it no longer knows) switches it off here; it isn't switched back on by itself.
import { invoke } from '@/lib/api'
import { useLink } from '@mobile/bridge/connection'
import type { PhoneLendStatus } from '@shared/pool'
import { StitchLend, lendHere } from './native'

const listeners = new Set<(s: PhoneLendStatus) => void>()
let last: PhoneLendStatus | null = null

async function status(): Promise<PhoneLendStatus> {
  last = await StitchLend.status()
  return last
}

function publish(s: PhoneLendStatus): void {
  last = s
  for (const fn of listeners) fn(s)
}

async function setEnabled(on: boolean): Promise<PhoneLendStatus> {
  if (!on) {
    const s = await StitchLend.configure({ enabled: false })
    publish(s)
    return s
  }
  const cur = await StitchLend.status()
  if (!cur.supported) throw new Error('This phone’s processor can’t run the lending build.')
  const r = await invoke('pool:phoneJoin', { renew: true })
  if (!r.token) throw new Error('Your PC didn’t give this phone a lending token — update Stitch on the PC.')
  const s = await StitchLend.configure({ enabled: true, urls: r.urls, token: r.token, id: r.id, pcName: r.pcName })
  publish(s)
  return s
}

/** The PC's addresses may have changed since lending was switched on. */
async function refresh(): Promise<void> {
  const cur = await StitchLend.status().catch(() => null)
  if (!cur?.enabled) return
  try {
    const r = await invoke('pool:phoneJoin', {})
    publish(await StitchLend.configure({ enabled: true, urls: r.urls, id: r.id, pcName: r.pcName, ...(r.token ? { token: r.token } : {}) }))
  } catch {
    /* an older PC without lending: the service keeps the addresses it has */
  }
}

export function installLend(): void {
  if (!lendHere) return
  window.stitch.phone = {
    ...window.stitch.phone!,
    lend: {
      status,
      setEnabled,
      onChange: (fn) => {
        listeners.add(fn)
        if (last) fn(last)
        return () => void listeners.delete(fn)
      }
    }
  }
  void StitchLend.addListener('state', () => void status().then(publish).catch(() => {}))
  useLink.subscribe((s, prev) => {
    if (s.state === 'ready' && prev.state !== 'ready') void refresh()
  })
  if (useLink.getState().state === 'ready') void refresh()
}
