// The PC link, visible: a status pill in the top bar, a detail sheet, and a reconnect banner.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { CloudOff, Globe, Laptop, Link2Off, RadioTower, RefreshCw, ScanLine, ShieldAlert, Smartphone, Unplug, WifiOff, X } from 'lucide-react'
import { firewallNote } from '@shared/firewall'
import { cn, timeAgo } from '@/lib/utils'
import { spring, springSnappy } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Loader, StatusDot } from '@/components/ui/misc'
import { invoke } from '@/lib/api'
import { link, useLink } from '@mobile/bridge/connection'
import { netAvailable } from '@mobile/bridge/net'
import { clearPairing, routeOf } from '@mobile/bridge/pairing'
import { useOfflineMode } from '@mobile/offline/state'
import { reopen } from '@mobile/offline/sync'
import { mirror } from '@mobile/offline/mirror'
import { Sheet } from './Sheet'
import { tap } from './haptics'

/** How long the reconnect banner stays before folding into the top bar's PC button. */
const BANNER_MS = 6000

/** Milliseconds the link has been down (ticks while down, 0 when connected). */
function useDownFor(): number {
  const downSince = useLink((s) => s.downSince)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!downSince) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [downSince])
  return downSince ? Math.max(0, now - downSince) : 0
}

/**
 * The PC link at a glance: a clay cap with a laptop (a globe over the internet) and a status LED on its shoulder,
 * like the desktop dock's ComfyUI button (details in LinkSheet). Once the PC has been away for a while it grows
 * an "Offline" label — the quiet, permanent version of the banner.
 */
/** `slim`: the tablet title band's size (the dock's top-rail buttons). */
export function PcPill({ onClick, slim }: { onClick: () => void; slim?: boolean }): React.JSX.Element {
  const state = useLink((s) => s.state)
  const route = useLink((s) => s.route)
  const downFor = useDownFor()
  const engaged = useOfflineMode((s) => s.engaged)
  const pending = useOfflineMode((s) => s.pending)
  const phase = useOfflineMode((s) => s.sync)
  const ready = state === 'ready'
  // Running from the offline copy shows at once; a plain reconnect only after the banner had its moment.
  const away = !ready && state !== 'idle' && (engaged || state === 'unpaired' || downFor > BANNER_MS)
  // Back online with offline edits the user put aside: the pill offers the sync sheet again.
  const sync = ready && pending > 0 && phase === 'idle'
  const led = sync ? 'accent' : ready ? 'online' : state === 'unpaired' ? 'offline' : 'warn'
  return (
    <motion.button
      whileTap={{ scale: 0.92 }}
      transition={springSnappy}
      onClick={() => {
        tap()
        if (sync) void reopen()
        else onClick()
      }}
      aria-label={sync ? `Sync ${pending} offline change${pending === 1 ? '' : 's'}` : ready ? 'Connected to your PC' : 'PC connection'}
      className={cn(
        'clay-btn relative flex shrink-0 items-center justify-center gap-1.5 rounded-full text-fg-2',
        slim ? 'h-8 min-w-8 [&_.phone-led]:top-[3px] [&_.phone-led]:right-[3px] [&_.phone-led]:size-1.5' : 'h-9 min-w-9 min-[600px]:h-11 min-[600px]:min-w-11',
        (away || sync) && (slim ? 'pr-3 pl-2' : 'pr-3.5 pl-2.5')
      )}
    >
      {route === 'Internet' && ready ? <Globe className={slim ? 'size-[15px]' : 'size-[17px] min-[600px]:size-5'} /> : <Laptop className={slim ? 'size-[15px]' : 'size-[17px] min-[600px]:size-5'} />}
      <span className="phone-led" data-state={led} />
      <AnimatePresence initial={false} mode="popLayout">
        {away ? (
          <motion.span
            key="away"
            initial={{ opacity: 0, x: -4 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -4 }}
            transition={spring}
            className="text-[11.5px] font-semibold whitespace-nowrap text-fg-2 min-[600px]:text-[12.5px]"
          >
            {state === 'unpaired' ? 'Unpaired' : 'Offline'}
          </motion.span>
        ) : sync ? (
          <motion.span
            key="sync"
            initial={{ opacity: 0, x: -4 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -4 }}
            transition={spring}
            className="glow-accent flex items-center gap-1 text-[11.5px] font-semibold whitespace-nowrap min-[600px]:text-[12.5px]"
          >
            <RefreshCw className="size-3" /> Sync {pending}
          </motion.span>
        ) : null}
      </AnimatePresence>
    </motion.button>
  )
}

/** What the offline copy holds, and the offline changes waiting to sync. */
function OfflineInfo({ onClose }: { onClose: () => void }): React.JSX.Element | null {
  const engaged = useOfflineMode((s) => s.engaged)
  const pending = useOfflineMode((s) => s.pending)
  const ready = useLink((s) => s.state === 'ready')
  const synced = mirror.meta?.syncedAt
  if (!engaged && !pending && !synced) return null
  return (
    <div className={cn('flex items-start gap-3 rounded-2xl border p-3.5', engaged ? 'border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_7%,transparent)]' : 'border-line bg-white/[0.03]')}>
      <span className={cn('grid size-9 shrink-0 place-items-center rounded-xl', engaged ? 'clay-pressed glow-accent' : 'clay text-fg-2')}>{engaged ? <Smartphone className="size-4" /> : <CloudOff className="size-4" />}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold">{engaged ? 'Offline — using this phone' : 'Offline copy'}</div>
        <p className="mt-0.5 text-[11.5px] leading-relaxed text-fg-3">
          {engaged
            ? 'Stories, the composer, characters and settings keep working from the copy on this phone; text and stills are made here. Changes sync when your PC is back.'
            : `Kept up to date${synced ? ` (last ${timeAgo(synced)})` : ''} so stories keep working if your PC goes away.`}
        </p>
        {pending > 0 && (
          <Button
            size="sm"
            variant={ready ? 'primary' : 'secondary'}
            className="mt-2.5"
            icon={<RefreshCw className="size-3.5" />}
            disabled={!ready}
            onClick={() => {
              onClose()
              void reopen()
            }}
          >
            {ready ? `Review ${pending} change${pending === 1 ? '' : 's'} from this phone` : `${pending} change${pending === 1 ? '' : 's'} waiting for your PC`}
          </Button>
        )}
      </div>
    </div>
  )
}

/**
 * The PC's Windows Firewall (`@shared/firewall`): a network without internet — the PC's own Wi-Fi, a router whose
 * internet is down — is one Windows calls public, and a PC that lets Stitch in only on private networks keeps this
 * phone out exactly then. Read while the sheet is open (an older PC doesn't know the channel: nothing shows); the fix
 * is on the PC, where Windows asks for permission.
 */
function PcFirewall({ open }: { open: boolean }): React.JSX.Element | null {
  const ready = useLink((s) => s.state === 'ready')
  const pcName = useLink((s) => s.pcName)
  const [note, setNote] = useState<string>()
  useEffect(() => {
    if (!open || !ready) return
    let live = true
    invoke('firewall:status').then(
      (s) => live && setNote(firewallNote(s)),
      () => {}
    )
    return () => {
      live = false
    }
  }, [open, ready])
  if (!note) return null
  return (
    <div className="flex items-start gap-3 rounded-2xl border border-warning/30 bg-warning/[0.06] p-3.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-xl clay text-warning">
        <ShieldAlert className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold">Without internet this phone may not reach {pcName || 'your PC'}</div>
        <p className="mt-0.5 text-[11.5px] leading-relaxed text-fg-3">
          {note} On {pcName || 'the PC'}: Settings → Computers → Allow on every network.
        </p>
      </div>
    </div>
  )
}

/**
 * The PC's own Wi-Fi (no router or internet in common): join it from here, or leave it for the usual networks. The PC
 * hosts it while it has no internet (Settings → Phone on the PC). "Leave" also while the app is on that network
 * without a connection: its traffic is bound there, so nothing else can be tried until it lets go.
 */
function DirectButton(): React.JSX.Element | null {
  const s = useLink()
  const [error, setError] = useState<string>()
  if (!s.pairing?.direct || !netAvailable()) return null
  const on = !!s.onPcWifi || (s.state === 'ready' && s.route === 'Direct')
  return (
    <>
      <Button
        size="lg"
        variant={on ? 'ghost' : 'secondary'}
        icon={on ? <WifiOff className="size-4" /> : <RadioTower className="size-4" />}
        loading={!!s.joining}
        onClick={async () => {
          tap()
          setError(undefined)
          try {
            await (on ? link.leaveDirect() : link.connectDirect())
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
          }
        }}
      >
        {on ? 'Leave the PC’s Wi-Fi' : `Connect directly to ${s.pcName || 'your PC'}`}
      </Button>
      <AnimatePresence>
        {error && (
          <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="overflow-hidden text-[12px] text-danger">
            {error}
          </motion.p>
        )}
      </AnimatePresence>
    </>
  )
}

export function LinkSheet({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const s = useLink()
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    if (!open) setConfirm(false)
  }, [open])
  const ready = s.state === 'ready'
  return (
    <Sheet open={open} onClose={onClose}>
      <div className="flex flex-col gap-5 px-5 pt-2 pb-5">
        <div className="flex items-center gap-3.5">
          <div className={cn('relative grid size-12 shrink-0 place-items-center rounded-2xl', ready ? 'clay-pressed glow-accent' : 'clay text-fg-2')}>
            <Laptop className="size-5" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[16px] font-semibold">{s.pcName || 'Your PC'}</div>
            <div className="flex items-center gap-1.5 text-[12px] text-fg-2">
              <StatusDot state={ready ? 'online' : 'warn'} />
              {ready ? `${s.route === 'Direct' ? 'Connected straight to its Wi-Fi' : `Connected over ${s.route === 'LAN' ? 'Wi-Fi' : s.route === 'Tailscale' ? 'Tailscale' : 'the internet'}`} · ${s.host}` : s.state === 'unpaired' ? 'Not paired' : `Looking for your PC… ${s.host ?? ''}`}
            </div>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 text-[12px]">
          <Info label="Stitch on PC" value={s.pcVersion ? `v${s.pcVersion}` : '—'} />
          <Info label="Paired" value={s.pairing?.pairedAt ? timeAgo(s.pairing.pairedAt) : '—'} />
          {ready && s.rtt !== undefined && <Info label="Round trip" value={`${s.rtt} ms`} />}
          {ready && <Info label="Session" value={s.resumed ? 'Picked up after a drop' : 'Fresh'} />}
          <Info label="Addresses" value={s.pairing?.endpoints.map((e) => e.replace(/^https?:\/\//, '')).join(', ') ?? '—'} wide />
        </div>
        {!ready && s.state !== 'unpaired' && s.error && <p className="text-[12px] leading-relaxed text-warning">{s.error}</p>}
        <OfflineInfo onClose={onClose} />
        <PcFirewall open={open} />
        <LinkLog />
        <p className="text-[12px] leading-relaxed text-fg-3">
          Everything you do here runs on the PC and stays in its library.{' '}
          {s.pairing?.endpoints.some((e) => routeOf(e) === 'Internet')
            ? 'Away from home, Stitch reaches your PC through its secure public address and switches back to Wi-Fi when you’re home.'
            : 'To use it away from home, turn on “Access from anywhere” on the PC (Settings → Phone).'}
        </p>
        <div className="flex flex-col gap-2">
          <Button size="lg" icon={<RefreshCw className="size-4" />} onClick={() => link.kick()}>
            Reconnect
          </Button>
          <DirectButton />
          <AnimatePresence mode="wait" initial={false}>
            {!confirm ? (
              <motion.div key="a" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                <Button size="lg" variant="ghost" className="w-full" icon={<Unplug className="size-4" />} onClick={() => setConfirm(true)}>
                  Unpair this phone
                </Button>
              </motion.div>
            ) : (
              <motion.div key="b" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex gap-2">
                <Button size="lg" variant="ghost" className="flex-1" onClick={() => setConfirm(false)}>
                  Keep
                </Button>
                <Button
                  size="lg"
                  variant="danger"
                  className="flex-1"
                  icon={<Link2Off className="size-4" />}
                  onClick={async () => {
                    await invoke('remote:forgetMe').catch(() => {})
                    await clearPairing()
                    link.stop()
                    location.reload()
                  }}
                >
                  Unpair
                </Button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </Sheet>
  )
}

/** What the link did lately (newest first): connects, drops, resumes, retries — for when it misbehaves. */
function LinkLog(): React.JSX.Element | null {
  const log = useLink((s) => s.log)
  const [open, setOpen] = useState(false)
  if (!log.length) return null
  const shown = [...log].reverse().slice(0, open ? 40 : 3)
  return (
    <div className="milled flex flex-col gap-1 rounded-xl px-3 py-2.5 text-[12px]">
      <button type="button" className="label-caps flex items-center justify-between text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        Connection log
        <span className="text-fg-3 normal-case">{open ? 'Less' : `All ${log.length}`}</span>
      </button>
      {shown.map((e) => (
        <div key={`${e.at}-${e.text}`} className="flex gap-2">
          <span className="shrink-0 font-mono text-[11px] text-fg-3 tabular-nums">{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
          <span className={cn(e.tone === 'good' ? 'text-success' : e.tone === 'bad' ? 'text-warning' : 'text-fg-2')}>{e.text}</span>
        </div>
      ))}
    </div>
  )
}

function Info({ label, value, wide }: { label: string; value: string; wide?: boolean }): React.JSX.Element {
  return (
    <div className={cn('milled rounded-xl px-3 py-2.5', wide && 'col-span-2')}>
      <div className="label-caps">{label}</div>
      <div className="mt-0.5 truncate font-medium text-fg">{value}</div>
    </div>
  )
}

/**
 * Slides down under the top bar when the link drops, then gets out of the way: after a few seconds
 * (or a tap on ×) it folds into the PC button, and Stitch keeps reconnecting quietly. On-device
 * features keep working meanwhile.
 */
export function LinkBanner({ onPair }: { onPair: () => void }): React.JSX.Element {
  const state = useLink((s) => s.state)
  const downSince = useLink((s) => s.downSince)
  const name = useLink((s) => s.pcName)
  const error = useLink((s) => s.error)
  const engaged = useOfflineMode((s) => s.engaged)
  const downFor = useDownFor()
  // Dismissals last for this outage (or this unpairing) only.
  const [dismissed, setDismissed] = useState<string | null>(null)
  const outage = state === 'unpaired' ? `unpaired:${error ?? ''}` : String(downSince ?? '')
  const show = dismissed !== outage && (state === 'unpaired' || (state !== 'ready' && !!downSince && downFor > 1200 && downFor <= BANNER_MS))
  const close = (
    <button onClick={() => setDismissed(outage)} className="clay-ghost grid size-7 place-items-center rounded-full text-fg-3 hover:text-fg" aria-label="Hide">
      <X className="size-3.5" />
    </button>
  )
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          initial={{ y: -40, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: -40, opacity: 0 }}
          transition={spring}
          className="pointer-events-none absolute inset-x-0 top-[calc(var(--sat)+var(--topbar)+6px)] z-50 flex justify-center px-4"
        >
          <div className="glass-strong pointer-events-auto flex items-center gap-2.5 rounded-full py-1.5 pr-1.5 pl-3.5 text-[12px] shadow-[var(--shadow-pop)]">
            {state === 'unpaired' ? (
              <>
                <Link2Off className="size-3.5 text-danger" />
                <span className="font-medium">Unpaired from {name || 'the PC'}</span>
                <Button size="xs" variant="primary" icon={<ScanLine className="size-3" />} onClick={onPair}>
                  Pair again
                </Button>
                {close}
              </>
            ) : engaged ? (
              <>
                <Smartphone className="size-3.5 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
                <span className="font-medium">Offline — using this phone</span>
                <Button size="xs" variant="ghost" onClick={() => link.kick()}>
                  Retry
                </Button>
                {close}
              </>
            ) : (
              <>
                <Loader size={16} label="Reconnecting" />
                <span className="font-medium">Reconnecting to {name || 'your PC'}…</span>
                <Button size="xs" variant="ghost" onClick={() => link.kick()}>
                  Retry
                </Button>
                {close}
              </>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

