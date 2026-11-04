// Is there internet? One answer for the whole main process: direct Wi-Fi hosts while there's none, the llama.cpp
// mirror (services/llama/mirror.ts) fetches builds for linked PCs and devices only while there is, and a load leaves
// out a device whose build can't be fetched. Everything between this PC and its phones, linked PCs and lending devices
// runs over the local network and needs none of it.
import { app } from 'electron'
import { promises as dns } from 'node:dns'
import { connect } from 'node:net'

/** Dev builds: STITCH_OFFLINE=1 (or the older STITCH_DIRECT_NO_INTERNET=1) = act as if the internet were gone. */
export function pretendOffline(): boolean {
  return !app.isPackaged && (process.env.STITCH_OFFLINE === '1' || process.env.STITCH_DIRECT_NO_INTERNET === '1')
}

/** Can this PC reach the internet? A name lookup and a TCP connection to well-known hosts, a few seconds at most. */
export async function hasInternet(): Promise<boolean> {
  if (pretendOffline()) return false
  const tcp = (host: string, port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const s = connect({ host, port, timeout: 3000 })
      const done = (ok: boolean): void => {
        s.destroy()
        resolve(ok)
      }
      s.once('connect', () => done(true))
      s.once('timeout', () => done(false))
      s.once('error', () => done(false))
    })
  const lookup = dns
    .resolve4('ntfy.sh')
    .then((a) => a.length > 0)
    .catch(() => false)
  const results = await Promise.all([lookup, tcp('1.1.1.1', 443), tcp('8.8.8.8', 443)])
  const on = results[0] || results[1] || results[2]
  last = { on, at: Date.now() }
  return on
}

let last: { on: boolean; at: number } | undefined
let asking: Promise<boolean> | null = null

/** The last answer when it's fresh enough, else a new look (callers share it). */
export function isOnline(maxAgeMs = 60_000): Promise<boolean> {
  if (last && Date.now() - last.at < maxAgeMs) return Promise.resolve(last.on)
  asking ??= hasInternet().finally(() => (asking = null))
  return asking
}

/** The last answer without asking (undefined = not asked yet). */
export function lastOnline(): boolean | undefined {
  return last?.on
}
