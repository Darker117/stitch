// Every `window.stitch.invoke` goes through here: most calls go to the PC, some are answered on the
// phone (file pickers, on-device models), and some PC results get phone additions merged in. While the PC
// is away the offline copy (`src/offline`) stands in for it (`setOfflineTransport`).
import { link } from './connection'

export const PASS: unique symbol = Symbol('pass')
type Local = (args: unknown[]) => unknown | typeof PASS | Promise<unknown | typeof PASS>
type Merge = (result: unknown, args: unknown[]) => unknown | Promise<unknown>
/** Answers a call in place of the PC (offline), or PASS to send it to the PC. */
type Transport = (channel: string, args: unknown[]) => unknown | typeof PASS | Promise<unknown | typeof PASS>

const locals = new Map<string, Local[]>()
const merges = new Map<string, Merge[]>()
let offline: Transport | null = null

/** A call that was waiting for the PC when the phone switched to its offline copy: answer it there instead. */
export class OfflineNow extends Error {
  constructor() {
    super('Your PC is away — using this phone')
  }
}

/** Answer a channel on the phone. Return PASS to let the PC handle this particular call. */
export function override(channel: string, fn: Local): void {
  const list = locals.get(channel) ?? []
  list.push(fn)
  locals.set(channel, list)
}

/** Post-process a PC result on the phone (e.g. add on-device models to a list). */
export function merge(channel: string, fn: Merge): void {
  const list = merges.get(channel) ?? []
  list.push(fn)
  merges.set(channel, list)
}

/** The offline copy answers in place of the PC while it decides to (it returns PASS otherwise). */
export function setOfflineTransport(fn: Transport | null): void {
  offline = fn
}

async function routeOnce(channel: string, args: unknown[]): Promise<unknown> {
  for (const fn of locals.get(channel) ?? []) {
    const r = await fn(args)
    if (r !== PASS) return r
  }
  const local = offline ? await offline(channel, args) : PASS
  let result = local !== PASS ? local : await link.call(channel, args)
  for (const fn of merges.get(channel) ?? []) result = await fn(result, args)
  return result
}

export async function route(channel: string, args: unknown[]): Promise<unknown> {
  try {
    return await routeOnce(channel, args)
  } catch (err) {
    if (!(err instanceof OfflineNow)) throw err
  }
  // It was waiting for the PC when the phone switched to its offline copy: route it again (the phone's own
  // models and the copy answer now).
  try {
    return await routeOnce(channel, args)
  } catch (err) {
    throw err instanceof OfflineNow ? new Error("Can't reach your PC right now") : err
  }
}

let localDepth = 0

/** Emit an event produced on the phone to the app, exactly like one from the PC. */
export function emitLocal(event: string, payload: unknown): void {
  localDepth++
  try {
    link.dispatch(event, payload)
  } finally {
    localDepth--
  }
}

/** Is the event being delivered right now one the phone made (not the PC)? */
export function dispatchingLocal(): boolean {
  return localDepth > 0
}
