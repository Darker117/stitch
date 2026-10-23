// Mind → Settings → Thoughts to your phone, the phone's own part (plugged in through `phoneSlots.mind`): whether this
// phone's connection service is holding a line to the PC, and Android's "run unrestricted" for when deep sleep cuts it.
import { useEffect } from 'react'
import { BatteryCharging, BellOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StatusDot } from '@/components/ui/misc'
import { allowMindLinkAlways, refreshMindLink, useMindLink } from './index'
import { mindLinkHere } from './native'

const WORDS = {
  connected: 'Connected — thoughts arrive the moment they’re sent, even with the app closed.',
  waiting: 'Can’t reach your PC right now — it keeps trying and catches up when it can.',
  unpaired: 'Your PC no longer knows this phone — pair it again in Settings → Phone.',
  stopped: 'Not running — it starts the next time the app connects to your PC.'
} as const

export function PhoneMindLink(): React.JSX.Element | null {
  const status = useMindLink((s) => s.status)
  useEffect(() => {
    void refreshMindLink()
    const again = (): void => {
      if (!document.hidden) void refreshMindLink()
    }
    document.addEventListener('visibilitychange', again)
    const t = setInterval(again, 5000)
    return () => {
      document.removeEventListener('visibilitychange', again)
      clearInterval(t)
    }
  }, [])
  if (!mindLinkHere || !status) return null
  const dot = status.state === 'connected' ? 'online' : status.state === 'waiting' ? 'warn' : 'offline'
  return (
    <div className="milled flex flex-col gap-2 rounded-[12px] px-3 py-2.5 text-[12px]">
      <div className="flex items-start gap-2">
        <span className="mt-1.5">
          <StatusDot state={dot} />
        </span>
        <span className="text-fg-2">{WORDS[status.state] ?? WORDS.stopped}</span>
      </div>
      {!status.notifications && (
        <div className="flex items-center gap-2 text-warning">
          <BellOff className="size-3.5" /> Notifications are off for Stitch in Android’s settings.
        </div>
      )}
      {!status.unrestricted && status.enabled && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-fg-3">Android may pause the connection while the phone sleeps.</span>
          <Button size="sm" variant="secondary" icon={<BatteryCharging />} onClick={() => void allowMindLinkAlways()}>
            Let it run unrestricted
          </Button>
        </div>
      )}
    </div>
  )
}
