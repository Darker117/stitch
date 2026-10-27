// Hang watchdog: Windows closes a window whose main thread stops answering ("Stitch stopped interacting with Windows"),
// and nothing told what held it up. The main thread ticks a shared clock every 250 ms; a worker thread watches it and,
// once it's 3 s late, writes that to the log at once (the user may end the hung app) and asks the main thread's
// inspector to pause: the pause lands at the next JavaScript statement — inside a long loop, or right after the blocking
// call that held it — and that stack goes to the log, so the cause can be fixed.
import { mkdirSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { log, logDir, logFile } from './log'

const SOURCE = String.raw`
const { workerData, parentPort } = require('node:worker_threads')
const inspector = require('node:inspector')
const { appendFileSync } = require('node:fs')
const beat = new BigInt64Array(workerData.beat)
const LATE = workerData.late
const QUIT_DEADLINE = workerData.quitDeadline
const write = (s) => { try { appendFileSync(workerData.file, new Date().toISOString() + ' WARN  [hang] ' + s + '\n') } catch {} }
let session = null
let reported = -1
let pausing = false
let lastCheck = Date.now()
function stack() {
  if (pausing) return
  pausing = true
  try {
    if (!session) { session = new inspector.Session(); session.connectToMainThread() }
    session.post('Debugger.enable', (err) => {
      if (err) { pausing = false; return write('no stack: ' + err.message) }
      session.once('Debugger.paused', (ev) => {
        const frames = (ev.params.callFrames || []).slice(0, 24).map((f) => '    at ' + (f.functionName || '(anonymous)') + ' ' + (f.url || '?').replace(/^file:\/\/\//, '') + ':' + (f.location.lineNumber + 1) + ':' + (f.location.columnNumber + 1))
        session.post('Debugger.resume', () => session.post('Debugger.disable', () => { pausing = false }))
        parentPort.postMessage({ type: 'stack', frames })
      })
      session.post('Debugger.pause')
    })
  } catch (e) { pausing = false; write('no stack: ' + e) }
}
setInterval(() => {
  const now = Date.now()
  // Quitting that hasn't finished in time (a shutdown step stuck, or the main thread held up): end the process, so
  // closing never leaves a frozen window behind. Everything was written to disk first (flushAll leads before-quit).
  const quitAt = Number(Atomics.load(beat, 1))
  if (quitAt && now - quitAt > QUIT_DEADLINE) {
    write('quitting took longer than ' + QUIT_DEADLINE / 1000 + ' s — ending Stitch')
    process.kill(process.pid, 'SIGKILL')
  }
  // This thread slept too (the PC was asleep): not a hang.
  if (now - lastCheck > 5000) { lastCheck = now; reported = Number(Atomics.load(beat, 0)); return }
  lastCheck = now
  const last = Number(Atomics.load(beat, 0))
  const late = now - last
  if (late > LATE && reported !== last) {
    reported = last
    write('the main thread has been blocked for ' + (late / 1000).toFixed(1) + ' s')
    stack()
  } else if (reported === last && late <= LATE) {
    reported = -1
  }
}, 500)
`

let started = false
/** [0] the main thread's last tick, [1] when quitting began (0 = not quitting). */
let shared: BigInt64Array | undefined

/** Quitting has begun: the watchdog ends the process if it's still here `QUIT_DEADLINE_MS` later. */
export function armQuitDeadline(): void {
  if (shared) Atomics.store(shared, 1, BigInt(Date.now()))
}

const QUIT_DEADLINE_MS = 10_000

export function startWatchdog(): void {
  if (started || process.env.STITCH_NO_WATCHDOG) return
  started = true
  try {
    mkdirSync(logDir(), { recursive: true })
    const beat = new SharedArrayBuffer(16)
    const view = new BigInt64Array(beat)
    shared = view
    let blockedSince = 0
    const tick = (): void => {
      const now = Date.now()
      const prev = Number(Atomics.load(view, 0))
      // How long it was really held up, once it's free again.
      if (prev && now - prev > 3000) blockedSince = now - prev
      Atomics.store(view, 0, BigInt(now))
      if (blockedSince) {
        log('warn', 'hang', `the main thread was blocked for ${(blockedSince / 1000).toFixed(1)} s`)
        blockedSince = 0
      }
    }
    tick()
    setInterval(tick, 250).unref()
    const worker = new Worker(SOURCE, { eval: true, workerData: { beat, late: 3000, quitDeadline: QUIT_DEADLINE_MS, file: logFile() } })
    worker.on('message', (m: { type: string; frames?: string[] }) => {
      if (m.type === 'stack' && m.frames?.length) log('warn', 'hang', `what held it up:\n${m.frames.join('\n')}`)
    })
    worker.on('error', (err) => log('warn', 'hang', 'watchdog stopped:', err))
    worker.unref()
  } catch (err) {
    log('warn', 'hang', 'watchdog could not start:', err)
  }
}
