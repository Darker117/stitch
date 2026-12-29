// Who a request came from, and the lockout for wrong guesses — on their own (no Electron) so they can be tested.
import type { IncomingMessage } from 'node:http'

/**
 * Where a request really came from. The tunnels (cloudflared, Tailscale Funnel) run on this PC, connect from localhost
 * and say who they forward for; nobody else is believed about that — any device on the network could otherwise name
 * another one's address and have it locked out, or dodge its own lockout.
 */
export function clientIp(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? ''
  if (peer === '127.0.0.1' || peer === '::1') {
    const cf = req.headers['cf-connecting-ip']
    if (typeof cf === 'string' && cf) return cf
    const xff = req.headers['x-forwarded-for']
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim()
  }
  return peer
}

/**
 * Wrong pairing codes and unknown tokens / media keys per address: 20 in 10 minutes and that address's guesses are
 * refused for 10 minutes. Only guesses are refused: a phone that shows its own token is always let in. It used to be
 * shut out with everything else from its address — one screen of pictures asked for with a stale key, or another
 * device behind the same router, and the phone couldn't connect over that network at all for ten minutes at a time.
 */
export class Limiter {
  private hits = new Map<string, number[]>()
  blocked(ip: string): boolean {
    const now = Date.now()
    const list = (this.hits.get(ip) ?? []).filter((t) => now - t < 600_000)
    this.hits.set(ip, list)
    return list.length >= 20
  }
  /** Counts a failed try; true when it's the one that locks the address out. */
  fail(ip: string): boolean {
    const now = Date.now()
    const list = (this.hits.get(ip) ?? []).filter((t) => now - t < 600_000)
    list.push(now)
    this.hits.set(ip, list)
    if (this.hits.size > 5000) this.hits.clear()
    return list.length === 20
  }
}
