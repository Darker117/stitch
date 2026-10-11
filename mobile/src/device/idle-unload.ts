// On-device models leave memory when they rest. A loaded text or image model holds 1–4 GB of the phone's memory, and
// it stayed loaded for as long as the app ran — in the background too, where the phone then closes other apps first
// (and Stitch itself sooner). After 15 minutes without use while the app is on screen, or 3 minutes in the
// background, the engine lets it go; the next request loads it again (a few seconds).
import { StitchDevice, type DeviceTask } from './plugin'

const ON_SCREEN_MS = 15 * 60_000
const HIDDEN_MS = 3 * 60_000

interface Use {
  /** Requests running now. */
  busy: number
  /** When the last one ended. */
  last: number
  /** Something may still be loaded. */
  loaded: boolean
  timer?: ReturnType<typeof setTimeout>
}

const uses = new Map<DeviceTask, Use>()

function use(task: DeviceTask): Use {
  let u = uses.get(task)
  if (!u) uses.set(task, (u = { busy: 0, last: 0, loaded: false }))
  return u
}

const limit = (): number => (typeof document !== 'undefined' && document.hidden ? HIDDEN_MS : ON_SCREEN_MS)

function arm(task: DeviceTask): void {
  const u = use(task)
  clearTimeout(u.timer)
  if (u.busy || !u.loaded) return
  u.timer = setTimeout(() => check(task), Math.max(1000, u.last + limit() - Date.now()))
}

function check(task: DeviceTask): void {
  const u = use(task)
  if (u.busy || !u.loaded) return
  if (Date.now() - u.last < limit()) return arm(task)
  u.loaded = false
  void StitchDevice.unload({ task }).catch(() => {
    u.loaded = true
  })
}

/** Run an on-device request: its model stays while it's used and is let go once it has rested (above). */
export async function inUse<T>(task: DeviceTask, run: () => Promise<T>): Promise<T> {
  const u = use(task)
  u.busy++
  u.loaded = true
  clearTimeout(u.timer)
  try {
    return await run()
  } finally {
    u.busy--
    u.last = Date.now()
    arm(task)
  }
}

// Going to the background shortens the wait (and coming back lengthens it again).
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => uses.forEach((_, task) => arm(task)))
