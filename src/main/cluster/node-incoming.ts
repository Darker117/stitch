// This PC as a node: what linked mains are putting on it — copies streamed from a main and downloads a main
// asked for — shown in this PC's own UI (`cluster:incoming` event + invoke; the job tray lists them and toasts
// when one starts) with an OS notification when each finishes or fails. An interrupted copy is 'paused': the
// main resumes it where it stopped.
import { app, Notification } from 'electron'
import type { IncomingTransfer } from '@shared/cluster-models'
import { emit, handle } from '../ipc'

interface Entry extends IncomingTransfer {
  sample?: { t: number; done: number }
}

const entries = new Map<string, Entry>()
const active = (s: IncomingTransfer['state']): boolean => s === 'queued' || s === 'running' || s === 'paused'

function list(): IncomingTransfer[] {
  for (const [id, e] of entries) if (!active(e.state) && Date.now() - (e.finishedAt ?? 0) > 20 * 60_000) entries.delete(id)
  return [...entries.values()]
    .sort((a, b) => Number(active(b.state)) - Number(active(a.state)) || b.startedAt - a.startedAt)
    .slice(0, 40)
    .map(({ sample: _s, ...e }) => e)
}

let timer: NodeJS.Timeout | null = null
function changed(now = false): void {
  if (now) {
    if (timer) clearTimeout(timer)
    timer = null
    emit('cluster:incoming', list())
    return
  }
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    emit('cluster:incoming', list())
  }, 400)
}

const size = (n: number): string => {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = n > 0 ? Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024))) : 0
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`
}

function notify(e: Entry): void {
  const title = e.state === 'done' ? `${e.kind === 'copy' ? 'Copied' : 'Downloaded'} ${e.name}` : `${e.kind === 'copy' ? 'Copy' : 'Download'} of ${e.name} failed`
  const body = e.state === 'done' ? `${size(e.total)} from ${e.from} — it's in your models folder.` : `${e.error ?? 'It stopped.'} (from ${e.from})`
  // Dev test runs keep the desktop quiet (and log what they'd show).
  if (!app.isPackaged && process.env.STITCH_NO_NOTIFY === '1') {
    console.log(`[cluster] notify: ${title} — ${body}`)
    return
  }
  if (Notification.isSupported()) new Notification({ title, body, silent: e.state === 'done' }).show()
}

/** Start, update or finish one incoming transfer (by id; a resumed copy keeps its row). */
export function incoming(update: Pick<IncomingTransfer, 'id'> & Partial<IncomingTransfer>): void {
  const cur = entries.get(update.id)
  const restart = !cur || (!active(cur.state) && !!update.state && active(update.state))
  const e: Entry = restart
    ? { kind: 'copy', name: '', folder: '', from: 'the main PC', done: 0, total: 0, state: 'running', ...cur, error: undefined, finishedAt: undefined, speed: undefined, eta: undefined, sample: undefined, ...update, startedAt: Date.now() }
    : { ...cur!, ...update }
  const stateChanged = !cur || cur.state !== e.state
  if (e.state === 'running') {
    const now = Date.now()
    const s = e.sample
    if (!s || e.done < s.done) e.sample = { t: now, done: e.done }
    else if (now - s.t >= 800) {
      const inst = ((e.done - s.done) / (now - s.t)) * 1000
      e.speed = e.speed ? e.speed * 0.6 + inst * 0.4 : inst
      e.sample = { t: now, done: e.done }
      e.eta = e.speed > 0 && e.total ? (e.total - e.done) / e.speed : undefined
    }
  } else {
    e.speed = undefined
    e.eta = undefined
  }
  if (stateChanged && !active(e.state)) e.finishedAt = Date.now()
  entries.set(e.id, e)
  if (stateChanged && (e.state === 'done' || e.state === 'error')) notify(e)
  changed(stateChanged)
}

export function registerIncoming(): void {
  handle('cluster:incoming', () => list())
}
