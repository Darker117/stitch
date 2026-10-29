// Boot: restore the pairing, connect to the PC, then mount the desktop app with phone chrome.
import { lazy, StrictMode, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { createHashRouter } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { App as CapApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { Network } from '@capacitor/network'
import { App, immersiveRoutes, shellRoutes } from '@/App'
import { LogoMark } from '@/components/shell/logo'
import { installErrorReporting, RootBoundary, RouteError } from '@/components/error-boundary'
import { busyParts, installIdle } from '@/lib/idle'
import { installMindPresence } from '@/lib/mind-presence'
import { installSlowLoops } from '@/lib/slow-loops'
import { Toaster } from '@/components/shell/toaster'
import { Loader } from '@/components/ui/loader'
import { TooltipProvider } from '@/components/ui/overlay'
import { invoke } from '@/lib/api'
import { installAudioOutput } from '@/lib/audio-devices'
import { ease } from '@/lib/motion'
import { reloadLoaded } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { link, useLink } from './bridge/connection'
import { installVoiceRelay } from './bridge/voice'
import { loadPairing, type Pairing } from './bridge/pairing'
import { installSystem, useUploads } from './bridge/system'
import { installDevice } from './device'
import { installThermal } from './device/thermal'
import { engage, installOffline, offlineCopyExists, startStandalone, useOfflineMode } from './offline'
import { installMind } from './mind'
import { installLend } from './lend'
import { guardRoutes } from './offline/guard'
import { ConnectScreen, pairFromQr } from './pair/ConnectScreen'
import { installBackButton } from './shell/back'
import { launchGo, useLaunch } from './shell/launch'
import { installInsets } from './shell/insets'
import { MobileImmersive, MobileShell } from './shell/MobileShell'
import { installStudioSync } from './studio/sync'
import { loadR1Mode, useR1Mode } from './r1/mode'
import { useOffline } from '@/lib/offline'

/** More → This phone, loaded when it's opened. */
const DevicePage = lazy(() => import('./device/DevicePage').then((m) => ({ default: m.DevicePage })))
// R1 mode (`src/r1`): the Rabbit R1's own screens instead of the phone's.
const R1Native = lazy(() => import('./r1/R1Native'))

/** The PC's recipe list as of the last look (`gen:recipesIf` signature): a reconnect re-reads the list (~100 KB) only when it changed. */
let recipesSig: string | null = null

async function recipesChanged(): Promise<boolean> {
  try {
    const r = await invoke('gen:recipesIf', recipesSig)
    const changed = recipesSig === null || r.sig !== recipesSig
    recipesSig = r.sig
    return changed
  } catch {
    return true // an older PC
  }
}

/** After a reconnect, catch up on whatever changed on the PC meanwhile. */
async function resync(): Promise<void> {
  const [settings, jobs, comfy, changed] = await Promise.all([invoke('settings:get'), invoke('gen:jobs'), invoke('comfy:status'), recipesChanged()])
  useSettings.setState({ settings })
  useGen.setState({ jobs: Object.fromEntries(jobs.map((j) => [j.id, j])), comfy })
  // Through the store: the phone adds its own models to the PC's list.
  if (changed) await useGen.getState().refreshRecipes()
  await reloadLoaded()
}

function Splash(): React.JSX.Element {
  return (
    <motion.div key="splash" className="grid h-full place-items-center" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, scale: 1.04, filter: 'blur(6px)' }} transition={{ duration: 0.45, ease }}>
      <div className="flex flex-col items-center gap-10">
        <div className="relative">
          <div className="glow-breathe absolute inset-0 rounded-full bg-grad blur-2xl" />
          <div className="mark-bob">
            <LogoMark size={72} className="relative" />
          </div>
        </div>
        {/* Connecting to the PC: the app's loader. */}
        <Loader size={40} label="Connecting to your PC" />
      </div>
    </motion.div>
  )
}

function Root({ initial }: { initial: Pairing | null }): React.JSX.Element {
  const state = useLink((s) => s.state)
  const failures = useLink((s) => s.failures)
  const [paired, setPaired] = useState(!!initial)
  const [readyOnce, setEverReady] = useState(false)
  // Synchronous too: the render where the link turns ready must not flip away from the app for a frame.
  const everReady = readyOnce || state === 'ready'
  // Once the app is up (online or from the offline copy) it stays up until the phone is re-paired.
  const appUp = useRef(false)
  const [slow, setSlow] = useState(false)
  // On its own (no PC): the app runs from the phone; `pairing` = the connect screen asked for from inside it.
  const standalone = useOffline((s) => !!s.standalone)
  const [pairing, setPairing] = useState(false)
  // On a Rabbit R1: its own screens; never paired = it runs on its own from the start (pairing from its Settings).
  const r1 = useR1Mode((s) => s.on)
  const r1Pairing = useR1Mode((s) => s.pairing)
  useEffect(() => {
    if (r1 && !paired && !standalone && !r1Pairing) void startStandalone()
  }, [r1, paired, standalone, r1Pairing])
  // The launch animation (shell/launch.tsx) plays over everything first; the app mounts underneath once both are ready.
  const revealed = useLaunch((s) => s.revealed)
  const introDone = useLaunch((s) => s.done)
  // Running from the offline copy (the PC can't be reached, but this phone has its stories).
  const engaged = useOfflineMode((s) => s.engaged)
  const copyReady = useOfflineMode((s) => s.ready)

  const repair = (): void => {
    appUp.current = false
    link.stop()
    setPaired(false)
    setEverReady(false)
    setPairing(true)
  }

  const router = useMemo(
    () =>
      createHashRouter([
        { element: <MobileShell onPair={repair} />, errorElement: <RouteError />, children: [...guardRoutes(shellRoutes), { path: '/phone', element: <Suspense fallback={null}><DevicePage /></Suspense> }] },
        { element: <MobileImmersive onPair={repair} />, errorElement: <RouteError />, children: immersiveRoutes }
      ]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )

  useEffect(() => {
    if (state === 'ready') setEverReady(true)
  }, [state])

  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 5000)
    return () => clearTimeout(t)
  }, [paired])

  // Catch up after every reconnect (not the first connect — unless the app opened offline before it).
  useEffect(() => {
    let first = true
    return link.onReady(({ resumed }) => {
      if (first && !useOfflineMode.getState().coldStart) {
        first = false
        // Where the PC's recipes stand now (the list itself is being read at start).
        void recipesChanged()
        return
      }
      first = false
      // A resumed session got every event it missed replayed: nothing to catch up on.
      if (resumed) return
      void resync().catch(() => {})
    })
  }, [])

  // A cold start that can't reach the PC opens the app from the offline copy (the connect screen and the
  // phone studio are for phones without one).
  const cantConnect = paired && !everReady && (slow || failures >= 3) && state !== 'unpaired'
  useEffect(() => {
    if (cantConnect && !engaged && offlineCopyExists()) engage(true)
  }, [cantConnect, engaged, copyReady])

  // stitch://pair?d=… links (camera app scanning the PC's QR code).
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return
    const h = CapApp.addListener('appUrlOpen', ({ url }) => {
      if (!url.startsWith('stitch://pair')) return
      void pairFromQr(url)
        .then((p) => {
          link.stop()
          link.start(p)
          setPaired(true)
          toast.success(`Paired with ${p.pcName}`)
        })
        .catch((err) => toast.error("Couldn't pair", err instanceof Error ? err.message : String(err)))
    })
    return () => void h.then((x) => x.remove())
  }, [])

  const onPaired = (p: Pairing): void => {
    link.start(p)
    setPaired(true)
    setPairing(false)
    useR1Mode.setState({ pairing: false })
  }
  const alone = (): void => {
    setPairing(false)
    useR1Mode.setState({ pairing: false })
    void startStandalone()
  }

  let view: 'connect' | 'splash' | 'offline' | 'app'
  if (standalone && !pairing && (!paired || !everReady)) view = 'app'
  else if (!paired || (state === 'unpaired' && !everReady)) view = 'connect'
  else if (everReady || engaged || appUp.current) view = 'app'
  else if (slow || failures >= 3) view = offlineCopyExists() ? 'splash' : 'offline'
  else view = 'splash'
  // The R1's screens show how the PC link stands themselves; the connect screen only when its Settings asks.
  if (r1) view = r1Pairing ? 'connect' : 'app'

  if (view === 'app') appUp.current = true
  const leave = revealed && view !== 'splash'
  useEffect(() => useLaunch.setState({ leave, connecting: view === 'splash' }), [leave, view])

  return (
    <AnimatePresence mode="wait">
      {!introDone && !leave ? null : view === 'app' ? (
        <motion.div key="app" className="h-full" initial={introDone ? { opacity: 0 } : false} animate={{ opacity: 1 }} transition={{ duration: 0.5, ease }}>
          {r1 ? (
            <Suspense fallback={null}>
              <R1Native />
            </Suspense>
          ) : (
            <App router={router} />
          )}
        </motion.div>
      ) : view === 'splash' ? (
        <Splash />
      ) : (
        <motion.div key={view} className="h-full" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.4, ease }}>
          <TooltipProvider>
            <ConnectScreen offline={view === 'offline'} onPaired={onPaired} onStandalone={alone} standalone={standalone} />
            <Toaster />
          </TooltipProvider>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export async function boot(): Promise<void> {
  installSystem()
  installVoiceRelay()
  installAudioOutput()
  installIdle()
  installSlowLoops()
  installMindPresence()
  installDevice()
  void installThermal()
  installStudioSync()
  installBackButton()
  await installInsets()
  await installOffline()
  await loadR1Mode()
  void installMind()
  installLend()

  // The link rests in the background unless something needs the PC: a call, music or the radio, a reply being
  // written, an upload / download, a render on this phone (`connection.ts rest`).
  link.holdWhile(() => busyParts().some((p) => p === 'audio' || p === 'radio' || p === 'chat' || p === 'call'))
  link.holdWhile(() => useUploads.getState().active.length > 0)
  link.holdWhile(() => Object.values(useGen.getState().jobs).some((j) => j.id.startsWith('phone-') && (j.status === 'queued' || j.status === 'running')))

  if (Capacitor.isNativePlatform()) {
    void CapApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) link.kick()
    })
    void Network.addListener('networkStatusChange', (s) => {
      if (s.connected) link.kick()
    })
  }

  const pairing = await loadPairing()
  if (pairing) link.start(pairing)

  installErrorReporting()
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <RootBoundary>
        <Root initial={pairing} />
      </RootBoundary>
    </StrictMode>
  )
  launchGo()
}

// On-device test hook: debug APKs built with VITE_PHONE_TEST=1 only (see dev/phone-test.ts).
if (import.meta.env.VITE_PHONE_TEST === '1') void import('./dev/phone-test').then((m) => m.installPhoneTest())

// Dev helpers for the web build (never shipped in the APK's behaviour).
if (import.meta.env.DEV) {
  ;(window as unknown as { __stitchSeed: () => Promise<string> }).__stitchSeed = () => import('./dev/seed').then((m) => m.seed())
  // Lets screenshot runs render the on-device pages with a simulated phone.
  ;(window as unknown as { __device: unknown }).__device = () => import('./device/store').then((m) => m.useDevice)
}
