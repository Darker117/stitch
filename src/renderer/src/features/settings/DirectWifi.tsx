// Settings → Phone → Direct connection: when the phone and this PC are in the same place with no router or internet
// between them, the PC hosts a small Wi-Fi network of its own and the phone app joins it (`src/main/remote/direct.ts`,
// `mobile/src/bridge/net.ts`). Same Wi-Fi without internet needs nothing: the phone keeps to the Wi-Fi and finds the PC.
// Linked PCs and lending devices learn the network too (`shareDirect`) and join it by themselves when there's no router.
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, RadioTower, Wifi } from 'lucide-react'
import type { DirectWifiMode, RemoteStatus } from '@shared/ipc'
import { errorText, invoke } from '@/lib/api'
import { ease } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Segmented, SwitchRow } from '@/components/ui/controls'
import { Badge, SectionTitle, StatusDot } from '@/components/ui/misc'
import { toast } from '@/stores/toast'

const HELP: Record<DirectWifiMode, string> = {
  auto: 'While this PC has no internet, it hosts its own Wi-Fi and your phone joins it by itself — nothing else needed in the room.',
  on: 'This PC always hosts its own Wi-Fi while phones are allowed, so the phone can join it any time.',
  off: 'Only your Wi-Fi, Tailscale and the “anywhere” address. Without the internet, the phone reaches this PC only on the same Wi-Fi.'
}

export function DirectWifi({ status, onStatus }: { status: RemoteStatus; onStatus: (s: RemoteStatus) => void }): React.JSX.Element | null {
  const d = status.direct
  const [busy, setBusy] = useState(false)
  if (!d) return null

  const choose = async (mode: DirectWifiMode): Promise<void> => {
    try {
      onStatus(await invoke('remote:setDirect', mode))
    } catch (err) {
      toast.error('Direct connection', errorText(err))
    }
  }

  const line =
    d.state === 'on'
      ? `Hosting “${d.ssid}”${d.address ? ` · ${d.address}` : ''}${d.clients ? ` · ${d.clients} phone${d.clients === 1 ? '' : 's'} joined` : ''}`
      : d.state === 'starting'
        ? `Starting “${d.ssid}”…`
        : d.state === 'radio-off'
          ? 'This PC’s Wi-Fi is switched off, so it can’t host a network.'
          : d.state === 'unavailable'
            ? (d.error ?? 'This PC has no Wi-Fi adapter that can host a network.')
            : d.state === 'error'
              ? (d.error ?? 'Couldn’t host the network.')
              : d.radio === 'off'
                ? 'This PC’s Wi-Fi is off — turn it on so your phone can connect when there’s no internet.'
                : d.mode === 'auto'
                ? d.internet === false
                  ? 'No internet — getting the network ready…'
                  : 'Ready — hosts its own Wi-Fi only if this PC loses the internet.'
                : 'Off.'

  return (
    <div className="space-y-3">
      <SectionTitle icon={<RadioTower />}>Direct connection</SectionTitle>
      <p className="-mt-1 text-[12.5px] leading-relaxed text-fg-2">
        Phone and PC in the same place but no Wi-Fi or internet in common — the internet is down, or the phone isn’t on your Wi-Fi. The PC hosts its own Wi-Fi and the phone connects straight to it. On the same Wi-Fi without internet, the phone already stays connected.
      </p>
      <Segmented
        className="w-full [&>button]:flex-1 [&>button]:justify-center"
        value={d.mode}
        onChange={(m) => void choose(m)}
        items={[
          { value: 'auto', label: 'When there’s no internet' },
          { value: 'on', label: 'Always' },
          { value: 'off', label: 'Off' }
        ]}
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.p key={d.mode} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2 }} className="text-[12px] text-fg-2">
          {HELP[d.mode]}
        </motion.p>
      </AnimatePresence>
      <AnimatePresence initial={false}>
        {d.mode !== 'off' && (
          <motion.div key="state" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-white/[0.02] p-3.5 text-[12px] text-fg-2">
              <StatusDot state={d.state === 'on' ? 'online' : d.state === 'error' || d.state === 'radio-off' || d.state === 'unavailable' ? 'warn' : d.state === 'starting' ? 'busy' : 'offline'} />
              <span className="min-w-0 flex-1">{line}</span>
              {d.state === 'on' && (
                <Badge tone="accent">
                  <Wifi className="size-3" /> {d.ssid}
                </Badge>
              )}
              {(d.state === 'radio-off' || (d.radio === 'off' && d.state !== 'on')) && (
                <Button
                  size="sm"
                  icon={<Wifi className="size-3.5" />}
                  loading={busy}
                  onClick={async () => {
                    setBusy(true)
                    try {
                      const next = await invoke('remote:wifiOn')
                      onStatus(next)
                      if (next.direct?.state === 'radio-off') toast.info('Wi-Fi is still off', 'Turn it on in Windows’ quick settings (the network icon), then come back.')
                    } catch (err) {
                      toast.error('Couldn’t turn Wi-Fi on', errorText(err))
                    } finally {
                      setBusy(false)
                    }
                  }}
                >
                  Turn on Wi-Fi
                </Button>
              )}
            </div>
            {(d.state === 'radio-off' || (d.radio === 'off' && d.state !== 'on')) && (
              <p className="mt-2 flex items-start gap-2 text-[11.5px] leading-snug text-fg-3">
                <AlertTriangle className="mt-px size-3.5 shrink-0 text-warning" /> The PC doesn’t need to join a Wi-Fi network — its Wi-Fi only has to be on. It stays wired to your router as before.
              </p>
            )}
            <div className="mt-3">
              <SwitchRow
                label="Linked PCs and lending devices join it too"
                help="They remember this network and switch to it by themselves only when they have no other — so a Raspberry Pi or another PC keeps lending with no router around. Phones always can."
                checked={status.shareDirect !== false}
                onChange={async (on) => {
                  try {
                    onStatus(await invoke('remote:setShareDirect', on))
                  } catch (err) {
                    toast.error('Direct connection', errorText(err))
                  }
                }}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
