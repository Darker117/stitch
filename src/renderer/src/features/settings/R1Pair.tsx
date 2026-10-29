// Settings → Phone → Add a Rabbit R1 (`@shared/r1`, main `remote/r1.ts`): a QR in rabbitOS's creation format. The R1
// scans it, opens Stitch's page from this PC and pairs itself with the secret its address carries.
import { useEffect, useState } from 'react'
import { Check, Rabbit } from 'lucide-react'
import type { RemoteDevice, RemoteStatus } from '@shared/ipc'
import type { R1Pairing } from '@shared/r1'
import { errorText, invoke, on } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/overlay'
import { Segmented } from '@/components/ui/controls'
import { Loader } from '@/components/ui/loader'
import { StatusDot } from '@/components/ui/misc'

export function R1PairButton({ status }: { status: RemoteStatus }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="lg" className="max-md:w-full" icon={<Rabbit className="size-4" />} onClick={() => setOpen(true)}>
        Add a Rabbit R1
      </Button>
      <R1PairDialog open={open} onOpenChange={setOpen} status={status} />
    </>
  )
}

function R1PairDialog({ open, onOpenChange, status }: { open: boolean; onOpenChange: (v: boolean) => void; status: RemoteStatus }): React.JSX.Element {
  // From anywhere only with an address that stays the same (the R1 keeps the one it was set up with).
  const canAnywhere = status.anywhere.state === 'ready' && !!status.anywhere.url && status.anywhere.mode !== 'cloudflare'
  const [via, setVia] = useState<'lan' | 'anywhere'>('lan')
  const [pairing, setPairing] = useState<R1Pairing | null>(null)
  const [error, setError] = useState<string>()
  const [paired, setPaired] = useState<RemoteDevice | null>(null)
  const [now, setNow] = useState(Date.now())
  const [round, setRound] = useState(0)

  useEffect(() => {
    if (!open) return
    setPaired(null)
    setError(undefined)
    setPairing(null)
    let live = true
    invoke('remote:r1Pair', via).then(
      (p) => live && setPairing(p),
      (err) => live && setError(errorText(err))
    )
    return () => {
      live = false
    }
  }, [open, via, round])
  useEffect(() => on('remote:paired', (d) => d.platform === 'r1' && setPaired(d)), [])
  useEffect(() => {
    if (!open || paired) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [open, paired])
  const close = (v: boolean): void => {
    if (!v && !paired) void invoke('remote:pairCancel').catch(() => {})
    onOpenChange(v)
  }
  const left = pairing ? Math.max(0, Math.round((pairing.expiresAt - now) / 1000)) : 0

  return (
    <Dialog open={open} onOpenChange={close} title="Add a Rabbit R1" description="Stitch runs on your R1 as a creation: hold the side button to talk to it, play your stories, make pictures and hear your songs." width={560}>
      {/* data-agent-block: pairing is the user's — agents operating the screen don't read or use the code. */}
      <div data-agent-block="credentials" className="space-y-4">
        {paired ? (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <div className="grid size-14 place-items-center rounded-full bg-grad text-white shadow-[0_12px_40px_-10px_var(--accent)]">
              <Check className="size-7" strokeWidth={2.5} />
            </div>
            <div className="text-[16px] font-semibold">Your R1 is paired</div>
            <p className="max-w-sm text-[12.5px] text-fg-2">Open Stitch from the R1’s creations any time. Its conversation shows up in your chats here as “{paired.name}”.</p>
            <Button className="mt-1" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </div>
        ) : (
          <>
            {canAnywhere && (
              <Segmented
                value={via}
                onChange={setVia}
                items={[
                  { value: 'lan', label: 'On my Wi-Fi' },
                  { value: 'anywhere', label: 'From anywhere' }
                ]}
              />
            )}
            <div className="flex gap-5 max-md:flex-col max-md:items-center">
              <div className="grid size-[200px] shrink-0 place-items-center rounded-2xl bg-white p-3">
                {pairing ? <div className={left ? 'size-full [&>svg]:size-full' : 'size-full opacity-20 [&>svg]:size-full'} dangerouslySetInnerHTML={{ __html: pairing.qrSvg }} /> : error ? null : <Loader className="size-8" />}
              </div>
              <div className="min-w-0 flex-1 space-y-2.5 text-[12.5px] leading-relaxed text-fg-2">
                <ol className="list-decimal space-y-1.5 pl-4">
                  <li>On the R1, open its creations and choose to add one with a QR code.</li>
                  <li>Point the R1’s camera at this code.</li>
                  <li>Open Stitch — it pairs itself with this PC.</li>
                </ol>
                {via === 'lan' ? (
                  <p className="text-[12px] text-fg-3">On your Wi-Fi the R1 hears you with rabbit’s own speech-to-text. Set it up From anywhere (https) for this PC to hear you instead.</p>
                ) : (
                  <p className="text-[12px] text-fg-3">Through {status.anywhere.url?.replace(/^https:\/\//, '')}: works away from home, and this PC hears you.</p>
                )}
                {error && <p className="text-danger">{error}</p>}
                {pairing && (
                  <div className="flex items-center gap-1.5 text-[12px] text-fg-3">
                    {left ? (
                      <>
                        <StatusDot state="busy" /> Waiting for your R1 · {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
                      </>
                    ) : (
                      <>
                        Expired ·{' '}
                        <button className="font-medium text-accent hover:underline" onClick={() => setRound((r) => r + 1)}>
                          new code
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </Dialog>
  )
}
