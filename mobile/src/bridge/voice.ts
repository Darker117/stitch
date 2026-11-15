// Voice chat on the phone: the PC's voice chat server listens on its own loopback, so `voice:chatStart` answers
// with a ws://127.0.0.1 address the phone can't reach. The PC relays it at `<endpoint>/api/voice` (remote/server.ts)
// for paired phones; this points the session there and has the conversation authenticate first (`hello`).
import { useLink } from './connection'
import { merge } from './router'

export function installVoiceRelay(): void {
  const relay = (res: unknown): Record<string, unknown> => {
    const { endpoint, pairing } = useLink.getState()
    if (!endpoint || !pairing) throw new Error('Voice chat needs your PC — it isn’t connected right now.')
    const url = `${endpoint.replace(/^http/, 'ws').replace(/\/+$/, '')}/api/voice`
    return { ...(res as Record<string, unknown>), url, hello: { t: 'auth', token: pairing.token } }
  }
  merge('voice:chatStart', relay)
  // A Haru call (`@shared/haru`) runs on the PC's GPU and talks through the same relay.
  merge('voice:haruStart', relay)
}
