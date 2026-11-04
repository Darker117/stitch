// Phones find this PC on a network without internet (or after its address changed): the phone app broadcasts
// `{ app: 'stitch', t: 'where', id }` on UDP 47846 and the PC with that id answers with its name and port, so the phone
// can connect to the address the answer came from. Only senders on private, Tailscale or link-local addresses are
// answered, and nothing secret is sent — connecting still needs the phone's token.
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { app } from 'electron'

/** Dev tests move it (STITCH_BEACON_PORT) so they never answer for, or to, the Stitch in real use. */
export const BEACON_PORT = (!app.isPackaged && Number(process.env.STITCH_BEACON_PORT)) || 47846

function nearby(ip: string): boolean {
  const [a, b] = ip.replace(/^::ffff:/, '').split('.').map(Number)
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || a === 127
}

export class Beacon {
  private sock: Socket | null = null

  constructor(private readonly who: () => { id: string; name: string; port: number } | null) {}

  start(): void {
    if (this.sock) return
    const sock = createSocket({ type: 'udp4', reuseAddr: true })
    sock.on('error', (err) => {
      console.warn('[remote] phone beacon:', err.message)
      this.stop()
    })
    sock.on('message', (buf, rinfo) => this.onMessage(sock, buf, rinfo))
    sock.bind(BEACON_PORT)
    this.sock = sock
  }

  private onMessage(sock: Socket, buf: Buffer, rinfo: RemoteInfo): void {
    if (buf.length > 1024 || !nearby(rinfo.address)) return
    let msg: { app?: string; t?: string; id?: string }
    try {
      msg = JSON.parse(buf.toString('utf8'))
    } catch {
      return
    }
    const me = this.who()
    if (msg.app !== 'stitch' || msg.t !== 'where' || !me || (msg.id && msg.id !== me.id)) return
    sock.send(Buffer.from(JSON.stringify({ app: 'stitch', t: 'pc', id: me.id, name: me.name, port: me.port })), rinfo.port, rinfo.address)
  }

  stop(): void {
    try {
      this.sock?.close()
    } catch {
      /* closed */
    }
    this.sock = null
  }
}
