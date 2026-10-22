// Stitch's mind on the phone (docs/MIND.md): the thoughts it shares become notifications, and — when the user allows
// it — it dreams here with the phone's own model while the phone can't reach the PC, the dreams going back into its
// mind when the link returns.
//
// - Thoughts: the PC's `mind:thought` event while the link is up (a notification when the app isn't on screen, a toast
//   when it is); `mind:thoughts` catches up on reconnect; the background runner (`public/runners/thoughts.js`) asks
//   the PC every ~15 minutes while the app isn't running — this module hands it the addresses, the token and what
//   was already shown. A tap opens its chat.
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

const RUNNER = 'com.stitch.mobile.thoughts'
const LAST_KEY = 'stitch.mind.lastThought'
const ASKED_KEY = 'stitch.mind.askedNotify'
const SNAPSHOT = 'offline/mind.json'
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
}

async function notify(items: { id: number; body: string; chatId?: string }[]): Promise<void> {
  if (!items.length || !(await canNotify())) return
  await LocalNotifications.schedule({
    notifications: items.map((x) => ({ id: x.id, title: 'Stitch', body: x.body, largeBody: x.body, extra: { chatId: x.chatId ?? '' }, smallIcon: 'ic_stat_stitch', autoCancel: true }))
  }).catch(() => {})
}

/** New thoughts from the PC: on screen a toast, else a notification. */
async function deliver(list: MindThought[]): Promise<void> {
  const fresh = list.filter((t) => t.at > lastAt).sort((a, b) => a.at - b.at)
  if (!fresh.length || !notifyOn()) return
  if (document.hidden) await notify(fresh.slice(-3).map((t) => ({ id: t.at % 2_000_000_000, body: t.text, chatId: t.chatId })))
  else for (const t of fresh.slice(-2)) toast.info('Stitch', t.text)
  await shown(fresh[fresh.length - 1].at)
}

/** The background check's addresses, token and switch (and what was shown already). */
function configureRunner(): void {
  const p = useLink.getState().pairing
  if (!native || !p) return
  const endpoints = [...new Set([p.lastEndpoint, ...p.endpoints].filter((e): e is string => !!e))]
  void BackgroundRunner.dispatchEvent({ label: RUNNER, event: 'config', details: { endpoints, token: p.token, enabled: notifyOn(), lastAt } }).catch(() => {})
}

// ─── Dreams while away from the PC ───────────────────────────────────────────

const dreamOn = (): boolean => !!mind()?.enabled && !!mind()?.phone?.dream

async function keepSnapshot(): Promise<void> {
  if (!dreamOn()) return
  const s = await invoke('mind:snapshot').catch(() => null)
  if (s) await writeJson(SNAPSHOT, s).catch(() => {})
}

/** Dreams it had here go back into its mind. */
async function syncDreams(): Promise<void> {
  const dreams = (await readJson<PhoneDream[]>(DREAMS).catch(() => null)) ?? []
  if (!dreams.length) return
  const r = await invoke('mind:merge', { dreams }).catch(() => null)
  if (r) await writeJson(DREAMS, []).catch(() => {})
}

let dreaming = false
let lastNotifiedDream = 0

/**
 * Offline: let time pass on its copy and dream when its body wants to (asleep, or sleepy, or hours since the last
 * dream) — with the phone's own model.
 */
async function dreamAway(): Promise<void> {
  if (dreaming || !dreamOn() || !useOfflineMode.getState().engaged) return
  const model = phoneTextModel()
  if (!model) return
  dreaming = true
  try {
    let s = await readJson<MindState>(SNAPSHOT)
    if (!s) return
    const now = Date.now()
    const ctx: MindCtx = { now, newId: () => nanoid(10), rand: Math.random, userName: useSettings.getState().settings?.userName ?? '', tz: -new Date().getTimezoneOffset() }
    s = tick({ ...s, lastTickAt: Math.max(s.lastTickAt, now - 6 * HOUR) }, ctx).s
    const sleepy = sleepiness(s.body, now, s.clock.tz)
    const since = now - (s.lastDreamAt ?? s.clock.bornAt)
    const due = (isAsleep(s.body) || sleepy > 0.55) && since > 3 * HOUR ? true : since > 8 * HOUR
    if (!due) {
      await writeJson(SNAPSHOT, s)
      return
    }
    const replay = replayFor(s, s.lastDreamAt ?? s.clock.bornAt)
    if (!replay.length) return
    const memories = replay.map((id) => s!.memories.find((m) => m.id === id)).filter((m): m is NonNullable<typeof m> => !!m)
    const r = await invoke('llm:complete', {
      connectorId: PHONE_LLM_ID,
      model: model.id,
      system: DREAM_SYSTEM,
      messages: [{ role: 'user', content: dreamPrompt(s, memories.map((m) => ({ id: m.id, text: m.text, at: m.at })), now) }],
      maxTokens: 450,
      temperature: 0.85
    })
    const dream = readDream(parseJsonLoose(r.text))
    if (!dream) return
    s = applyDream(s, replay, dream, ctx)
    await writeJson(SNAPSHOT, s)
    const kept = (await readJson<PhoneDream[]>(DREAMS).catch(() => null)) ?? []
    await writeJson(DREAMS, [...kept, { id: nanoid(10), at: now, replayed: replay, reading: dream }].slice(-30))
    // It may tell you about it (the same limits as on the PC: how often, quiet at night).
    const every = Math.max(10, mind()?.notify?.every ?? 60) * 60_000
    const h = Math.floor(localHour(now, s.clock.tz))
    const night = (mind()?.notify?.quietNight ?? true) && (h >= 23 || h < 8)
    if (notifyOn() && !night && now - lastNotifiedDream > every) {
      lastNotifiedDream = now
      const text = dream.dream.length > 220 ? `${dream.dream.slice(0, 217)}…` : dream.dream
      await notify([{ id: now % 2_000_000_000, body: `I dreamt… ${text}`, chatId: mind()?.chatId }])
    }
  } catch {
    /* the phone model was busy or missing; the next round tries again */
  } finally {
    dreaming = false
  }
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

export async function installMind(): Promise<void> {
  lastAt = Number((await Preferences.get({ key: LAST_KEY }).catch(() => ({ value: null }))).value ?? 0) || 0
  on('mind:thought', (t) => void deliver([t]))
  if (native) {
    void LocalNotifications.addListener('localNotificationActionPerformed', (e) => {
      const chatId = (e.notification.extra as { chatId?: string } | undefined)?.chatId
      navigateApp(chatId ? `/chat/${chatId}` : '/mind')
    }).catch(() => {})
  }
  // Each time the PC comes back: thoughts missed meanwhile, dreams had here, a fresh copy, the background check's setup.
  const onReady = (): void => {
    void (async () => {
      await useSettings.getState().load().catch(() => {})
      void askToNotify()
      configureRunner()
      if (mind()?.enabled) {
        const missed = await invoke('mind:thoughts', lastAt).catch(() => [] as MindThought[])
        await deliver(missed)
        await syncDreams()
        await keepSnapshot()
      }
    })()
  }
  useLink.subscribe((s, prev) => {
    if (s.state === 'ready' && prev.state !== 'ready') onReady()
    if (s.pairing !== prev.pairing) configureRunner()
  })
  useSettings.subscribe((s, prev) => {
    if (s.settings?.mind !== prev.settings?.mind) configureRunner()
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
