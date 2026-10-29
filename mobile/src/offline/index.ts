// Offline mode: stories, the composer, characters, settings and This phone keep working when the PC can't be
// reached, from a copy kept on the phone (`mirror.ts`), with text and stills made on the phone. Edits are
// journaled (`journal.ts`) and settled with the PC on reconnect (`sync.ts`, `SyncSheet.tsx`).
import { createElement, lazy, Suspense } from 'react'
import { App as CapApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import type { DbChange } from '@shared/types'
import { phoneSlots, useOffline } from '@/lib/offline'
import { reloadLoaded } from '@/stores/db'
import { isActive, useGen } from '@/stores/gen'
import { link, useLink } from '@mobile/bridge/connection'
import { emitLocal, OfflineNow, setOfflineTransport } from '@mobile/bridge/router'
import { catalogFor, onDeviceChange, sizeText, useDevice } from '@mobile/device/store'
import { PHONE_STORY_CONTEXT, phoneTextModel } from '@mobile/device/llm'
import { loadJournal, saveJournal, useJournal } from './journal'
import { loadLocalAssets, useLocalAssets } from './local-assets'
import { loadMediaCache, useMediaCache } from './media-cache'
import { installMirrorEvents, mirror } from './mirror'
import { clearSettingsQueue, loadSettingsQueue } from './settings-queue'
import { useOfflineMode } from './state'
import { applyChoices, choose, chooseAll, later, noteOutage, queuePictures, refresh, reopen, startSync, useSync } from './sync'
import { offlineTransport } from './transport'
import { isStandalone, loadStandalone, setStandalone } from './standalone'

const OfflineSettings = lazy(() => import('./PhoneOfflineSettings').then((m) => ({ default: m.PhoneOfflineSettings })))

/** A drop this long (while the app was up) switches to the offline copy. */
const ENGAGE_MS = 2500
/** At a cold start the first connection gets a little longer. */
const COLD_ENGAGE_MS = 4000

let hasCopy = false
let everReady = false
let engageTimer: ReturnType<typeof setTimeout> | null = null

/** Tell the shared pages (`@/lib/offline`) where text runs now. */
function publish(): void {
  const engaged = useOfflineMode.getState().engaged
  const m = phoneTextModel()
  const small = catalogFor('text')
    .filter((x) => x.recommended)
    .sort((a, b) => a.sizeBytes - b.sizeBytes)[0]
  useOffline.setState({
    offline: engaged,
    slowText: engaged,
    phoneModel: m?.name,
    phoneContext: Math.min(m?.contextLength ?? PHONE_STORY_CONTEXT, PHONE_STORY_CONTEXT),
    suggest: small ? { name: small.name, size: sizeText(small.sizeBytes) } : undefined,
    openModels: (task) => {
      location.hash = `#/phone?task=${task}`
    }
  })
}

export function engage(cold = false): void {
  if (engageTimer) clearTimeout(engageTimer)
  engageTimer = null
  if (useOfflineMode.getState().engaged || useLink.getState().state === 'ready') return
  if (!offlineCopyExists()) return
  useOfflineMode.setState({ engaged: true, dataLocal: true, coldStart: cold || useOfflineMode.getState().coldStart })
  noteOutage(useLink.getState().downSince ?? Date.now())
  publish()
  // Calls that were waiting for the PC: the copy answers them now.
  link.failWaiting(new OfflineNow())
  // The PC's renders go on there but can't be followed or cancelled from here: out of the queue views until it's
  // back (the reconnect re-reads them as they are then). The phone's own renders stay.
  useGen.setState((s) => ({ jobs: Object.fromEntries(Object.entries(s.jobs).filter(([id, j]) => id.startsWith('phone-') || !isActive(j))) }))
  // Recipe lists and pickers show the phone's own models; lists re-read from the copy.
  emitLocal('models:changed', null)
  void mirror.load().then(() => reloadLoaded().catch(() => undefined))
}

function disengage(): void {
  if (engageTimer) clearTimeout(engageTimer)
  engageTimer = null
  if (!useOfflineMode.getState().engaged) return
  // Documents stay local until the sync is settled (startSync hands them back).
  useOfflineMode.setState({ engaged: false })
  noteOutage(null)
  publish()
  emitLocal('models:changed', null)
}

/** Does this phone have an offline copy to open (boot decides between the app and the connect screen)? */
export function offlineCopyExists(): boolean {
  // Work made on this phone that the PC hasn't taken yet (a standalone phone that paired, its sheet unsettled) counts:
  // the phone opens into it rather than the connect screen.
  return hasCopy || !!mirror.meta?.syncedAt || isStandalone() || Object.values(useJournal.getState().entries).some((e) => e.col !== 'assets')
}

/** Run on this phone alone (no PC, or none in reach and no copy yet): offline mode from an empty copy. */
export async function startStandalone(): Promise<void> {
  await setStandalone(true)
  await mirror.load()
  useOfflineMode.setState({ ready: true })
  engage(true)
}

export async function installOffline(): Promise<void> {
  setOfflineTransport(offlineTransport)
  await Promise.all([loadJournal(), loadLocalAssets(), loadMediaCache(), loadSettingsQueue(), loadStandalone()])
  hasCopy = await mirror.hasCopy()
  void mirror.load().then(() => useOfflineMode.setState({ ready: true }))

  installMirrorEvents((ch: DbChange) => {
    // New pictures in stories / characters: cache them for later (debounced).
    if (ch.collection === 'adventures' || ch.collection === 'scenarios' || ch.collection === 'characters') schedulePictures()
  })

  const count = (): void => useOfflineMode.setState({ pending: Object.values(useJournal.getState().entries).filter((e) => e.col !== 'assets').length })
  count()
  useJournal.subscribe(count)
  onDeviceChange((task) => {
    if (task === 'text') publish()
  })
  useDevice.subscribe((s, prev) => {
    if (s.status !== prev.status || s.prefs !== prev.prefs) publish()
  })
  publish()

  // The link: engage a moment into an outage (or a cold start that can't connect), settle on reconnect.
  const onLink = (state: string, prev: string | null): void => {
    if (state === 'ready') {
      everReady = true
      // Paired with a PC at last: a companion from now on (the sync brings over what was made here).
      if (isStandalone()) void setStandalone(false)
      disengage()
      if (prev !== 'ready') {
        const pairing = useLink.getState().pairing
        // A copy made for another PC is of no use here.
        if (mirror.meta?.pcId && pairing && mirror.meta.pcId !== pairing.pcId && pairing.pcId !== 'dev') {
          void (async () => {
            await mirror.reset()
            // Its edits belong to that PC's stories: nothing to settle here.
            useJournal.setState({ entries: {} })
            await saveJournal()
            await clearSettingsQueue()
            await startSync()
          })()
          return
        }
        void startSync()
      }
      return
    }
    if (state === 'idle' || useOfflineMode.getState().engaged || engageTimer) return
    engageTimer = setTimeout(() => engage(!everReady), everReady ? ENGAGE_MS : COLD_ENGAGE_MS)
  }
  useLink.subscribe((s, prev) => {
    if (s.state !== prev.state) onLink(s.state, prev.state)
  })
  onLink(useLink.getState().state, null)
  // On its own: the copy answers from the start.
  if (isStandalone()) engage(true)

  // Save what's pending when the app goes to the background (Android may kill it there).
  if (Capacitor.isNativePlatform()) {
    void CapApp.addListener('pause', () => {
      void saveJournal()
      void mirror.flush()
    })
  }
  window.addEventListener('pagehide', () => {
    void saveJournal()
    void mirror.flush()
  })

  // Loaded when Settings → Phone shows it (it brings This phone's model pickers along).
  phoneSlots.settings = () => createElement(Suspense, { fallback: null }, createElement(OfflineSettings))

  if (import.meta.env.DEV) {
    ;(window as unknown as { __offline: unknown }).__offline = { mirror, useOfflineMode, useJournal, useMediaCache, useLocalAssets, useSync, engage, disengage, startSync, refresh, choose, chooseAll, applyChoices, later, reopen }
  }
}

let picturesTimer: ReturnType<typeof setTimeout> | null = null
function schedulePictures(): void {
  if (picturesTimer) return
  picturesTimer = setTimeout(() => {
    picturesTimer = null
    if (useLink.getState().state === 'ready' && mirror.ready) queuePictures()
  }, 5000)
}

export { useOfflineMode } from './state'
