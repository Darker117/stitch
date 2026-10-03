// Phone chrome around the desktop pages: top bar, the clay tab bar with its pop-out ("More"), the chats drawer,
// PC link status, job tray and the PC folder picker.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowDownToLine, ArrowUpFromLine, MessagesSquare, Search } from 'lucide-react'
import { AnimatedOutlet } from '@/App'
import { LogoReveal } from '@/components/shell/logo'
import { CommandPalette } from '@/components/shell/command'
import { VoiceFloat } from '@/components/shell/voice-float'
import { NowPlayingPopout } from '@/features/music/player/NowPlaying'
import { IconButton } from '@/components/ui/button'
import { ProgressRing } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { useAppNavBridge } from '@/lib/agent/app-nav'
import { ease, spring } from '@/lib/motion'
import { useUploads } from '@mobile/bridge/system'
import { SyncSheet } from '@mobile/offline/SyncSheet'
import { ChatsDrawer } from './ChatsDrawer'
import { FolderPickerSheet } from './FolderPicker'
import { JobDock } from './JobDock'
import { LinkBanner, LinkSheet, PcPill } from './LinkStatus'
import { AppUpdateBanner } from './AppUpdate'
import { MoreDock } from './MoreDock'
import { TabBar } from './TabBar'
import { FloatingBase } from './FloatingBase'
import { useBase } from './base'
import { pushBack } from './back'
import { tap } from './haptics'
import { useKeyboard } from './insets'
import { launch } from './launch'
import { AgentPointer } from '@/components/agent-pointer'

/** The top bar's round clay caps (the dock's buttons). */
const CAP = 'size-9 min-[600px]:size-11 [&>svg]:size-[17px] min-[600px]:[&>svg]:size-5'

function TopBar({ onChats, onSearch, onPc }: { onChats: () => void; onSearch: () => void; onPc: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  // The floating base dropped on the logo takes the unicorn's place (`FloatingBase`); the wordmark stays.
  const baseOnLogo = useBase((s) => (s.logo && !s.docked && !s.drag) || !!s.drag?.onLogo || s.landing?.to === 'logo')
  return (
    <header className="relative z-30 shrink-0 pt-[var(--sat)]">
      <div className="flex h-[var(--topbar)] items-center gap-2 px-3 min-[600px]:gap-2.5 min-[600px]:px-5">
        <IconButton label="Chats" variant="secondary" size="lg" className={CAP} onClick={onChats}>
          <MessagesSquare />
        </IconButton>
        <button data-launch-target onClick={() => navigate('/')} aria-label="Stitch home" className="flex origin-left items-center gap-1.5 rounded-xl px-1 py-1 transition-transform active:scale-95 min-[600px]:scale-[1.15]">
          {/* The launch animation lands on this logo, so it doesn't ripple a second time. */}
          <LogoReveal size={26} wordHeight={14} gap={baseOnLogo ? 12 : 6} intro={!launch.played} markHidden={baseOnLogo} />
        </button>
        <div className="flex-1" />
        <IconButton label="Search" variant="secondary" size="lg" className={CAP} onClick={onSearch}>
          <Search />
        </IconButton>
        <PcPill onClick={onPc} />
      </div>
    </header>
  )
}

/** Files on their way to the PC (uploads) or onto this phone (downloads). */
function UploadPill({ bottom = 'bottom-[calc(var(--tabbar)+var(--sab)+24px)]' }: { bottom?: string }): React.JSX.Element {
  const active = useUploads((s) => s.active)
  const cur = active[0]
  return (
    <AnimatePresence>
      {cur && (
        <motion.div initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 30, opacity: 0 }} transition={spring} className={cn('pointer-events-none fixed inset-x-0 z-[60] flex justify-center', bottom)}>
          <div className="glass-strong flex items-center gap-2.5 rounded-full py-2 pr-4 pl-2.5 text-[12px] font-medium shadow-[var(--shadow-pop)]">
            <ProgressRing value={cur.progress} size={20} />
            {cur.dir === 'down' ? (
              <ArrowDownToLine className="size-3.5 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
            ) : (
              <ArrowUpFromLine className="size-3.5 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
            )}
            <span className="max-w-[180px] truncate">{cur.dir === 'down' ? `Saving ${cur.name} to this phone` : `Sending ${cur.name} to your PC`}</span>
            {active.length > 1 && <span className="text-fg-3">+{active.length - 1}</span>}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/**
 * Detail screens (a character, a scenario, the composer, a project, the video editor, a DAW project) bring their
 * own header with a back button — like a pushed screen, they get the whole display without the app bars. The
 * music studio's Create / Library / song pages are ordinary tab pages.
 */
const DETAIL = /^\/(characters\/[^/]+|stories\/(scenario\/[^/]+|compose|new)|projects\/[^/]+|studio\/music\/project\/[^/]+|studio\/(?!music(\/|$))[^/]+)/

export function MobileShell({ onPair }: { onPair: () => void }): React.JSX.Element {
  const [drawer, setDrawer] = useState(false)
  const [more, setMore] = useState(false)
  const [pc, setPc] = useState(false)
  const [palette, setPalette] = useState(false)
  const { pathname } = useLocation()
  const detail = DETAIL.test(pathname)
  const keyboard = useKeyboard((s) => s.open)
  const toggle = useRef<HTMLSpanElement>(null)
  // The base (the rings toggle) docked in the tab bar opens the column; floating, it has its own radial menu.
  const docked = useBase((s) => s.docked)
  useAppNavBridge()

  // Close menus when a page changes, and the pop-out when its tab bar goes away.
  useEffect(() => {
    setDrawer(false)
    setMore(false)
    setPc(false)
  }, [pathname])
  useEffect(() => {
    if (detail || keyboard || !docked) setMore(false)
  }, [detail, keyboard, docked])
  const closeDrawer = useCallback(() => setDrawer(false), [])
  const closeMore = useCallback(() => setMore(false), [])
  const closePalette = useCallback(() => setPalette(false), [])
  useEffect(() => (palette ? pushBack(closePalette) : undefined), [palette, closePalette])

  return (
    <div className="relative flex h-full flex-col pr-[var(--sar)] pl-[var(--sal)]">
      {/* One continuous frosted surface on phones — no window-in-window frame. */}
      <div className="phone-wash pointer-events-none absolute inset-0" />
      <AnimatePresence initial={false}>
        {!detail && (
          <motion.div key="top" initial={{ opacity: 0, y: -12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.28, ease }} className="relative z-30">
            <TopBar
              onChats={() => {
                tap()
                setMore(false)
                setDrawer(true)
              }}
              onSearch={() => {
                tap()
                setMore(false)
                setPalette(true)
              }}
              onPc={() => {
                setMore(false)
                setPc(true)
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>
      {/* No z-index here: page overlays (lightbox, sheets) must be able to rise above the bars. */}
      <main className={cn('relative min-h-0 flex-1 overflow-hidden', detail && 'pt-[var(--sat)] pb-[var(--sab)]')}>
        <AnimatedOutlet />
      </main>
      <JobDock />
      <TabBar onMore={() => setMore((m) => !m)} moreOpen={more} hidden={detail} toggleRef={toggle} />
      <MoreDock open={more} onClose={closeMore} toggle={toggle} />
      <FloatingBase hidden={detail || keyboard} />
      {!detail && <NowPlayingPopout phone />}
      <VoiceFloat />
      <AgentPointer />
      <LinkBanner onPair={onPair} />
      <AppUpdateBanner />
      <UploadPill />
      <ChatsDrawer open={drawer} onClose={closeDrawer} onSearch={() => setPalette(true)} />
      <LinkSheet open={pc} onClose={() => setPc(false)} />
      <SyncSheet />
      <FolderPickerSheet />
      <CommandPalette open={palette} onClose={closePalette} />
    </div>
  )
}

/** Full-screen pages (story player): only the link banner and jobs on top. */
export function MobileImmersive({ onPair }: { onPair: () => void }): React.JSX.Element {
  useAppNavBridge()
  return (
    <div className="relative h-full">
      <Outlet />
      <LinkBanner onPair={onPair} />
      <JobDock floating />
      <VoiceFloat />
      <AgentPointer />
      <UploadPill bottom="bottom-[calc(var(--sab)+24px)]" />
      <SyncSheet />
    </div>
  )
}
