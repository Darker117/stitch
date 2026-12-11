// Settings → Computers: whether Windows Firewall lets linked PCs and phones reach Stitch on every kind of network —
// a network without internet (this PC's own Wi-Fi, a cable between two PCs) is a "public" one (`@shared/firewall`).
import { useEffect, useState } from 'react'
import { motion } from 'motion/react'
import { RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react'
import { firewallNote, profileWords, type FirewallState } from '@shared/firewall'
import { errorText, invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { rise } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { Spinner } from '@/components/ui/misc'
import { toast } from '@/stores/toast'

/** The card: a warning with Allow on every network while something is closed; one quiet line once it's open. */
export function FirewallCard({ who }: { who: 'node' | 'main' }): React.JSX.Element | null {
  const [state, setState] = useState<FirewallState | null>(null)
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)

  const check = (refresh: boolean): void => {
    setChecking(true)
    void invoke('firewall:status', refresh)
      .then(setState)
      .catch(() => setState(null))
      .finally(() => setChecking(false))
  }
  useEffect(() => check(false), [])

  if (!state?.supported) return null
  const note = firewallNote(state)
  // The phone shows the PC's pages: the firewall is the PC's and Windows' prompt comes up there, so the fix is on the PC.
  const here = !isPhone

  const allow = async (): Promise<void> => {
    setBusy(true)
    try {
      setState(await invoke('firewall:allow'))
      toast.success('Windows Firewall', 'Stitch can be reached on every network now — from nearby devices only.')
    } catch (err) {
      toast.error('Windows Firewall', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (!note) {
    return (
      <div className="flex items-center gap-2 text-[12px] text-fg-3">
        <ShieldCheck className="size-3.5 shrink-0 text-success" />
        <span className="min-w-0 flex-1">Windows Firewall lets {who === 'node' ? 'your main' : 'linked PCs and phones'} reach Stitch on every network — also without internet.</span>
        <IconButton size="xs" label="Check again" onClick={() => check(true)} disabled={checking}>
          {checking ? <Spinner className="size-3.5" /> : <RefreshCw />}
        </IconButton>
      </div>
    )
  }

  return (
    <motion.div variants={rise} initial="initial" animate="animate" className="flex items-start gap-3 rounded-xl border border-warning/30 bg-warning/[0.06] p-3.5 text-[12px] leading-relaxed text-fg-2 max-md:flex-col">
      <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="text-[13px] font-medium text-fg">{!here ? 'This phone may not reach your PC without internet' : who === 'node' ? 'Your main may not reach this PC without internet' : 'Phones may not reach this PC without internet'}</div>
        <p>{note}</p>
        <p className="text-fg-3">
          {here ? 'Allow on every network adds' : 'On the PC, Settings → Computers → Allow on every network adds'} one rule for Stitch — {profileWords(['Private', 'Public'])}, from nearby addresses only (your network, a cable, the PC’s own Wi-Fi, Tailscale) — and removes the rules that block it. Windows asks for permission first{here ? '' : ', on the PC'}.
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 max-md:w-full">
        {here && (
          <Button size="sm" variant="primary" icon={<ShieldCheck className="size-3.5" />} loading={busy} onClick={() => void allow()} className="max-md:h-9 max-md:flex-1">
            Allow on every network
          </Button>
        )}
        <IconButton size="sm" label="Check again" onClick={() => check(true)} disabled={checking || busy}>
          {checking ? <Spinner className="size-3.5" /> : <RefreshCw />}
        </IconButton>
      </div>
    </motion.div>
  )
}
