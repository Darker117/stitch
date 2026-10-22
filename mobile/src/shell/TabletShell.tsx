// Tablets get the PC's chrome: the desktop dock (the same `components/shell/dock.tsx` — it slides along the left
// edge, round the corner over the unicorn and along the top, drops into the logo's place; dragged by touch like by
// a mouse), the brand in a title band under the status bar with the PC pill at its end (where the PC has its window
// buttons — the dock's top rail stops there, `data-dock-rail-end`), the page in a glass panel beside the dock, the
// generation queue and Now Playing as pop-outs, and the Director's floating window. The dock and the Director
// keep clear of the status bar, cutouts, gesture bar and keyboard through `--dock-t/l/r/b` (`mobile.css`,
// `html[data-tablet]`). Phones keep the tab bar (`MobileShell`).
import { useCallback, useEffect, useLayoutEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { Smartphone } from 'lucide-react'
import { AnimatedOutlet } from '@/App'
import { CommandPalette } from '@/components/shell/command'
import { Dock, DockBrand, useDockGutter, useDockOpen } from '@/components/shell/dock'
import { JobTray } from '@/components/shell/job-tray'
import type { NavDef } from '@/components/shell/sidebar'
import { VoiceFloat } from '@/components/shell/voice-float'
import { AgentPointer } from '@/components/agent-pointer'
import { NowPlayingPopout } from '@/features/music/player/NowPlaying'
import { StrataLoadingFloat } from '@/components/shell/strata-loading'
import { DirectorHost } from '@/features/studio/director/LazyHost'
import { SystemHost } from '@/features/system/SystemWindow'
import { useAppNavBridge } from '@/lib/agent/app-nav'
import { SyncSheet } from '@mobile/offline/SyncSheet'
import { AppUpdateBanner } from './AppUpdate'
import { FolderPickerSheet } from './FolderPicker'
import { LinkBanner, LinkSheet, PcPill } from './LinkStatus'
import { UploadPill } from './UploadPill'
import { pushBack, setBackGesture } from './back'
import { launch } from './launch'

/** This device's own page joins the dock's secondary pages ("More" when it's short). */
const TABLET_NAV: NavDef[] = [{ to: '/phone', label: 'This tablet', icon: <Smartphone />, match: (p) => p.startsWith('/phone') }]

export function TabletShell({ onPair }: { onPair: () => void }): React.JSX.Element {
  const [palette, setPalette] = useState(false)
  const [pc, setPc] = useState(false)
  const navigate = useNavigate()
  // The dock's column on the left, or just a margin while it rides in the title band.
  const gutter = useDockGutter()
  useAppNavBridge()

  // The tablet's insets and title band (mobile.css) apply while this shell is up — not on the story player.
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.tablet = ''
    // The iPhone app's edge swipe would fight the dock on the left edge.
    setBackGesture(false)
    return () => {
      delete root.dataset.tablet
      setBackGesture(true)
    }
  }, [])

  const closePalette = useCallback(() => setPalette(false), [])
  useEffect(() => (palette ? pushBack(closePalette) : undefined), [palette, closePalette])

  // A tablet with a keyboard: the PC's shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.ctrlKey || e.metaKey)) return
      const k = e.key.toLowerCase()
      if (k === 'k') {
        e.preventDefault()
        setPalette((p) => !p)
      } else if (k === 'b') {
        e.preventDefault()
        useDockOpen.getState().toggle()
      } else if (k === 'n') {
        e.preventDefault()
        navigate('/')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navigate])

  return (
    <div className="relative flex h-full pr-[var(--sar)] pl-[var(--sal)]">
      {/* The launch animation lands on the brand, so it doesn't ripple a second time. */}
      <DockBrand launchTarget intro={!launch.played} />
      <div data-dock-rail-end className="fixed z-30 flex items-center" style={{ top: 'var(--dock-t, 0px)', right: 'calc(var(--dock-r, 0px) + 8px)', height: 'calc(var(--titlebar) - var(--dock-t, 0px))' }}>
        <PcPill slim onClick={() => setPc(true)} />
      </div>
      <Dock onSearch={() => setPalette(true)} extraNav={TABLET_NAV} />
      <main className="relative z-0 flex min-w-0 flex-1 flex-col pt-[var(--titlebar)] pr-2 pb-[calc(var(--sab)+8px)]" style={{ paddingLeft: gutter }}>
        <div className="glass hairline relative min-h-0 flex-1 overflow-hidden rounded-[18px] shadow-[0_30px_80px_-30px_rgb(0_0_0/0.8)]">
          <AnimatedOutlet />
        </div>
      </main>
      <JobTray />
      <NowPlayingPopout />
      <StrataLoadingFloat />
      <VoiceFloat />
      <DirectorHost />
      <SystemHost />
      <AgentPointer />
      <LinkBanner onPair={onPair} />
      <AppUpdateBanner />
      <UploadPill bottom="bottom-[calc(var(--sab)+24px)]" />
      <LinkSheet open={pc} onClose={() => setPc(false)} />
      <SyncSheet />
      <FolderPickerSheet />
      <CommandPalette open={palette} onClose={closePalette} />
    </div>
  )
}
