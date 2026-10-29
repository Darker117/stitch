// Stitch's mind on the phone (docs/MIND.md): the thoughts it shares become notifications, and — when the user allows
// it — it dreams here with the phone's own model while the phone can't reach the PC, the dreams going back into its
// mind when the link returns.
//
// - Thoughts: the PC's `mind:thought` event while the link is up (a toast when the app is on screen); with the app in
//   the background or closed, Android's connection service (`native.ts`, `StitchMindService.kt`: one request held
//   open to the PC, answered the moment a thought is shared) shows them as notifications — Android ran the scheduled
//   15-minute check hours late, so they only came when the app was opened. The background runner
//   (`public/runners/thoughts.js`) stays for iOS and for an Android that refused the service. `mind:thoughts`
//   catches up on reconnect. A tap opens its chat.
// - Dreams away: a copy of the mind (`mind:snapshot`, no embeddings) kept in `offline/mind.json` while connected;
//   offline, the pure engine (`@shared/mind`) lets time pass on it and, when it's sleepy or hasn't dreamt in hours,
//   it dreams with `phoneTextModel()` (`DREAM_SYSTEM` / `dreamPrompt` → `readDream` → `applyDream`); each dream is kept
//   in `offline/mind-dreams.json` and sent with `mind:merge` on the next `ready`.
import { Capacitor } from '@capacitor/core'
import { LocalNotifications } from '@capacitor/local-notifications'
import { BackgroundRunner } from '@capacitor/background-runner'
import { Preferences } from '@capacitor/preferences'
import { nanoid } from 'nanoid'
import type { MindState } from '@shared/mind/types'
import type { MindThought, PhoneDream } from '@shared/mind/view'
import { DREAM_SYSTEM, applyDream, dreamPrompt, isAsleep, localHour, readDream, replayFor, sleepiness, tick, type MindCtx } from '@shared/mind'
import { invoke, on, parseJsonLoose } from '@/lib/api'
import { navigateApp } from '@/lib/agent/app-nav'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { useLink } from '@mobile/bridge/connection'
import { useOfflineMode } from '@mobile/offline/state'
import { readJson, writeJson } from '@mobile/offline/fsio'
import { PHONE_LLM_ID, phoneTextModel } from '@mobile/device/llm'
import { create } from 'zustand'
import { createElement, lazy, Suspense } from 'react'
import { phoneSlots } from '@/lib/offline'
import { StitchMind, mindLinkHere, type MindLinkStatus } from './native'
import { flushMind, installLocalMind, mindState, pendingForPc, setMindState, settledWithPc, takeSnapshot } from './local'
import { isStandalone } from '@mobile/offline/standalone'
import { App as CapApp } from '@capacitor/app'

const RUNNER = 'com.stitch.mobile.thoughts'
const LAST_KEY = 'stitch.mind.lastThought'
const ASKED_KEY = 'stitch.mind.askedNotify'
const DREAMS = 'offline/mind-dreams.json'
const HOUR = 3_600_000
const native = Capacitor.isNativePlatform()

let lastAt = 0
const mind = (): NonNullable<ReturnType<typeof useSettings.getState>['settings']>['mind'] => useSettings.getState().settings?.mind
const notifyOn = (): boolean => !!mind()?.enabled && mind()?.notify?.phones !== false

// ─── Thoughts as notifications ───────────────────────────────────────────────

async function canNotify(): Promise<boolean> {
  if (!native) return false
  try {
    return (await LocalNotifications.checkPermissions()).display === 'granted'
  } catch {
    return false
  }
}

/** Ask once (with the app on screen) — the thoughts are why. */
async function askToNotify(): Promise<void> {
  if (!native || !notifyOn() || document.hidden) return
  try {
    const p = await LocalNotifications.checkPermissions()
    if (p.display !== 'prompt' && p.display !== 'prompt-with-rationale') return
    if ((await Preferences.get({ key: ASKED_KEY })).value) return
    await Preferences.set({ key: ASKED_KEY, value: '1' })
    await LocalNotifications.requestPermissions()
  } catch {
    /* not on this platform */
  }
}

async function shown(at: number): Promise<void> {
  if (at <= lastAt) return
  lastAt = at
  await Preferences.set({ key: LAST_KEY, value: String(at) }).catch(() => {})
  if (native) void BackgroundRunner.dispatchEvent({ label: RUNNER, event: 'seen', details: { lastAt: at } }).catch(() => {})
  if (mindLinkHere) void StitchMind.seen({ at }).catch(() => {})
}

/** The connection service's state, for Mind → Settings on the phone. */
export const useMindLink = create<{ status: MindLinkStatus | null }>(() => ({ status: null }))

/** The service brings thoughts while the app is hidden: it's switched on and Android accepted it. */
const linkCarries = (): boolean => {
  const s = useMindLink.getState().status
  return mindLinkHere && !!s?.enabled && (s.started === true || s.state === 'connected' || s.state === 'waiting')
}

/** Starts / stops the connection service with the paired PC's addresses and token (Android). */
let linkPinned = false

async function configureLink(): Promise<void> {
  if (!mindLinkHere || linkPinned) return
  const p = useLink.getState().pairing
  const on = notifyOn() && !!p
  const endpoints = p ? [...new Set([p.lastEndpoint, ...p.endpoints].filter((e): e is string => !!e))] : []
  const name = on ? ((await invoke('mind:status').catch(() => null))?.name ?? 'Stitch') : undefined
  const status = await StitchMind.configure({ enabled: on, endpoints, token: p?.token, lastAt, name }).catch(() => null)
  if (status) useMindLink.setState({ status })
}

export async function refreshMindLink(): Promise<MindLinkStatus | null> {
  if (!mindLinkHere) return null
  const status = await StitchMind.status().catch(() => null)
  if (status) useMindLink.setState({ status: { ...useMindLink.getState().status, ...status } })
  return status
}

/** Android's own dialog: let Stitch run unrestricted so a deep sleep doesn't cut the connection. */
export async function allowMindLinkAlways(): Promise<void> {
  if (!mindLinkHere) return
  await StitchMind.allowAlways().catch(() => null)
}

/** Shown now — never an exact alarm (Android would first open its "Alarms & reminders" settings for one). */
async function notify(items: { id: number; body: string; chatId?: string }[]): Promise<void> {
  if (!items.length || !(await canNotify())) return
  await LocalNotifications.schedule({
    notifications: items.map((x) => ({ id: x.id, title: 'Stitch', body: x.body, largeBody: x.body, extra: { chatId: x.chatId ?? '' }, smallIcon: 'ic_stat_stitch', autoCancel: true, isExactNotification: false }))
  }).catch(() => {})
}

/** New thoughts from the PC: on screen a toast, else a notification. */
async function deliver(list: MindThought[]): Promise<void> {
  const fresh = list.filter((t) => t.at > lastAt).sort((a, b) => a.at - b.at)
  if (!fresh.length || !notifyOn()) return
  // Hidden with the connection service on: it shows them (and counts them seen) — showing them here too would race it.
  if (document.hidden && linkCarries()) return
  if (document.hidden) await notify(fresh.slice(-3).map((t) => ({ id: t.at % 2_000_000_000, body: t.text, chatId: t.chatId })))
  else for (const t of fresh.slice(-2)) toast.info('Stitch', t.text)
  await shown(fresh[fresh.length - 1].at)
}

/** The background check's addresses, token and switch (and what was shown already). */
function configureRunner(): void {
  const p = useLink.getState().pairing
  if (!native || !p) return
  const endpoints = [...new Set([p.lastEndpoint, ...p.endpoints].filter((e): e is string => !!e))]
  // Android's connection service does it better; the scheduled check only stands in when it isn't running.
  const enabled = notifyOn() && !linkCarries()
  void BackgroundRunner.dispatchEvent({ label: RUNNER, event: 'config', details: { endpoints, token: p.token, enabled, lastAt } }).catch(() => {})
}

/** The link service first (whether it runs decides the runner), then the runner. */
function configureAll(): void {
  void configureLink().finally(configureRunner)
}

// ─── Dreams while away from the PC ───────────────────────────────────────────

const dreamOn = (): boolean => !!mind()?.enabled && (!!mind()?.phone?.dream || isStandalone())

/** A fresh copy of the mind from the PC (it lives on here while the two are apart — `local.ts`). */
async function keepSnapshot(): Promise<void> {
  if (!mind()?.enabled) return
  const s = await invoke('mind:snapshot').catch(() => null)
  if (s) await takeSnapshot(s)
}

/** What it lived here — its dreams, its conversations, what it kept in mind — goes back into its mind on the PC. */
async function syncDreams(): Promise<void> {
  const dreams = (await readJson<PhoneDream[]>(DREAMS).catch(() => null)) ?? []
  const away = await pendingForPc()
  if (!dreams.length && !away.lived.length && !away.adopt) return
  const r = await invoke('mind:merge', { dreams, ...away }).catch(() => null)
  if (!r) return
  await writeJson(DREAMS, []).catch(() => {})
  // Kept when the PC couldn't take it (its mind is off there): it goes the next time.
  if (r.merged > 0 || r.adopted || !away.lived.length) await settledWithPc(!!r.adopted)
}

let dreaming = false
let lastNotifiedDream = 0

/** The mind's context on this phone. */
function ctxNow(now: number): MindCtx {
  return { now, newId: () => nanoid(10), rand: Math.random, userName: useSettings.getState().settings?.userName ?? '', tz: -new Date().getTimezoneOffset() }
}

/**
 * Time passes on a copy of the mind and, when its body wants to (asleep or sleepy and 3 h since the last dream, or
 * 8 h whatever its state; `force` = now), it dreams with the phone's model. The copy comes back either way.
 */
export async function dreamOnce(start: MindState, model: { id: string }, force = false): Promise<{ s: MindState; dream?: PhoneDream }> {
  const now = Date.now()
  const ctx = ctxNow(now)
  let s = tick({ ...start, lastTickAt: Math.max(start.lastTickAt, now - 6 * HOUR) }, ctx).s
  const since = now - (s.lastDreamAt ?? s.clock.bornAt)
  const due = force || ((isAsleep(s.body) || sleepiness(s.body, now, s.clock.tz) > 0.55) && since > 3 * HOUR) || since > 8 * HOUR
  if (!due) return { s }
  const replay = replayFor(s, s.lastDreamAt ?? s.clock.bornAt)
  if (!replay.length) return { s }
  const memories = replay.map((id) => s.memories.find((m) => m.id === id)).filter((m): m is NonNullable<typeof m> => !!m)
  const r = await invoke('llm:complete', {
    connectorId: PHONE_LLM_ID,
    model: model.id,
    system: DREAM_SYSTEM,
    messages: [{ role: 'user', content: dreamPrompt(s, memories.map((m) => ({ id: m.id, text: m.text, at: m.at })), now) }],
    maxTokens: 450,
    temperature: 0.85
  })
  const reading = readDream(parseJsonLoose(r.text))
  if (!reading) return { s }
  s = applyDream(s, replay, reading, ctx)
  return { s, dream: { id: nanoid(10), at: now, replayed: replay, reading } }
}

/** Offline: let time pass on its copy and dream when its body wants to — with the phone's own model. */
async function dreamAway(): Promise<void> {
  if (dreaming || !dreamOn() || !useOfflineMode.getState().engaged) return
  const model = phoneTextModel()
  if (!model) return
  dreaming = true
  try {
    const start = await mindState()
    if (!start) return
    const { s, dream } = await dreamOnce(start, model)
    setMindState(s)
    if (!dream) return
    const kept = (await readJson<PhoneDream[]>(DREAMS).catch(() => null)) ?? []
    await writeJson(DREAMS, [...kept, dream].slice(-30))
    // It may tell you about it (the same limits as on the PC: how often, quiet at night).
    const now = dream.at
    const every = Math.max(10, mind()?.notify?.every ?? 60) * 60_000
    const h = Math.floor(localHour(now, s.clock.tz))
    const night = (mind()?.notify?.quietNight ?? true) && (h >= 23 || h < 8)
    if (notifyOn() && !night && now - lastNotifiedDream > every) {
      lastNotifiedDream = now
      await notify([{ id: now % 2_000_000_000, body: dreamLine(dream.reading.dream), chatId: mind()?.chatId }])
    }
  } catch {
    /* the phone model was busy or missing; the next round tries again */
  } finally {
    dreaming = false
  }
}

export const dreamLine = (dream: string): string => `I dreamt… ${dream.length > 220 ? `${dream.slice(0, 217)}…` : dream}`

/** For the on-device test hook (`dev/phone-test.ts`): the pieces, against a test PC. */
export const mindTestParts = {
  notify,
  canNotify,
  askPermission: () => LocalNotifications.requestPermissions(),
  /** Points the background check at a test PC (or back at the paired one with no arguments). */
  runner(endpoints?: string[], token?: string, enabled = true, at = 0): Promise<unknown> {
    if (!endpoints) {
      configureRunner()
      return Promise.resolve('paired')
    }
    return BackgroundRunner.dispatchEvent({ label: RUNNER, event: 'config', details: { endpoints, token, enabled, lastAt: at } })
  },
  /** One background check now, the way the scheduled one runs. */
  check: () => BackgroundRunner.dispatchEvent({ label: RUNNER, event: 'checkThoughts', details: {} }),
  checkPermissions: () => BackgroundRunner.checkPermissions().catch((e) => String(e)),
  /** The connection service on a test PC (pinned: the app leaves it alone), or back to the paired PC with no arguments. */
  async link(endpoints?: string[], token?: string): Promise<unknown> {
    if (!endpoints) {
      linkPinned = false
      await configureLink()
      configureRunner()
      return useMindLink.getState().status
    }
    linkPinned = true
    const status = await StitchMind.configure({ enabled: true, endpoints, token, lastAt: 0, name: 'Stitch' })
    useMindLink.setState({ status })
    return status
  },
  linkStatus: () => refreshMindLink()
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

/** A tapped notification can start the app before its shell can navigate: keep trying for a while. */
function openSoon(path: string, tries = 50): void {
  if (navigateApp(path) || tries <= 0) return
  setTimeout(() => openSoon(path, tries - 1), 300)
}

const PhoneMindLink = lazy(() => import('./PhoneStatus').then((m) => ({ default: m.PhoneMindLink })))

export async function installMind(): Promise<void> {
  installLocalMind()
  if (native) void CapApp.addListener('pause', () => void flushMind()).catch(() => {})
  if (mindLinkHere) phoneSlots.mind = () => createElement(Suspense, { fallback: null }, createElement(PhoneMindLink))
  lastAt = Number((await Preferences.get({ key: LAST_KEY }).catch(() => ({ value: null }))).value ?? 0) || 0
  on('mind:thought', (t) => void deliver([t]))
  if (mindLinkHere) {
    // What the service showed while the app was away counts as seen here too.
    const st = await refreshMindLink()
    if (st && st.lastAt > lastAt) lastAt = st.lastAt
    void StitchMind.addListener('state', (e) => useMindLink.setState((s) => ({ status: s.status ? { ...s.status, state: e.state, base: e.base } : s.status }))).catch(() => {})
    void StitchMind.addListener('open', (e) => openSoon(e.path)).catch(() => {})
  }
  if (native) {
    void LocalNotifications.addListener('localNotificationActionPerformed', (e) => {
      const chatId = (e.notification.extra as { chatId?: string } | undefined)?.chatId
      openSoon(chatId ? `/chat/${chatId}` : '/mind')
    }).catch(() => {})
    // A tap on one the background check showed (Android: only while the app is still in memory; else it just opens).
    void BackgroundRunner.addListener('backgroundRunnerNotificationReceived', (e) => {
      if (e?.actionTypeId !== 'mind-thought') return
      const chatId = mind()?.chatId
      openSoon(chatId ? `/chat/${chatId}` : '/mind')
    }).catch(() => {})
  }
  // Each time the PC comes back: thoughts missed meanwhile, dreams had here, a fresh copy, the background check's setup.
  const onReady = (): void => {
    void (async () => {
      await useSettings.getState().load().catch(() => {})
      void askToNotify()
      if (mindLinkHere) {
        const st = await refreshMindLink()
        if (st && st.lastAt > lastAt) lastAt = st.lastAt
      }
      configureAll()
      // What it lived here goes first (also a mind born on this phone, before the PC has one); then a fresh copy.
      await syncDreams()
      if (mind()?.enabled) {
        const missed = await invoke('mind:thoughts', lastAt).catch(() => [] as MindThought[])
        await deliver(missed)
        await keepSnapshot()
      }
    })()
  }
  useLink.subscribe((s, prev) => {
    if (s.state === 'ready' && prev.state !== 'ready') onReady()
    if (s.pairing !== prev.pairing) configureAll()
  })
  useSettings.subscribe((s, prev) => {
    if (s.settings?.mind !== prev.settings?.mind) configureAll()
  })
  if (useLink.getState().state === 'ready') onReady()
  // While connected: refresh the copy now and then. While away: maybe dream.
  setInterval(() => {
    if (useLink.getState().state === 'ready') void keepSnapshot()
  }, 30 * 60_000)
  setInterval(() => void dreamAway(), 10 * 60_000)
  useOfflineMode.subscribe((s, prev) => {
    if (s.engaged && !prev.engaged) setTimeout(() => void dreamAway(), 60_000)
  })
}
