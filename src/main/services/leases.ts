// Short leases between the windows using Stitch (the PC's and the phones'): background work that several of them would
// start on the same thing — a story's automation (making its characters, resuming sheets, reading new passages) — is
// done by the one holding its lease. A holder renews it while it works; one that went away loses it after LEASE_MS.
import { handle } from '../ipc'

const LEASE_MS = 45_000
const leases = new Map<string, { holder: string; at: number }>()

export function registerLeases(): void {
  handle('lease:take', (key, holder) => {
    const now = Date.now()
    const cur = leases.get(key)
    if (cur && cur.holder !== holder && now - cur.at < LEASE_MS) return false
    leases.set(key, { holder, at: now })
    return true
  })
  handle('lease:drop', (key, holder) => {
    if (leases.get(key)?.holder === holder) leases.delete(key)
  })
}
