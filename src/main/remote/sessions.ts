// A phone's link session: what lets a dropped connection lose nothing. The phone names its session (one per app run)
// and says the last event it saw when it signs in; the session outlives its socket for RESUME_MS, so a phone that
// comes back in time gets exactly the events it missed (`missed`), in order, and its unfinished calls answered once
// (`claim` / `finish`: by the phone's request id — a call that already ran answers from its record, one still running
// is joined) instead of failing or running twice. Pure bookkeeping: the server does the sending.

/** How long a session waits for its phone after the socket drops. */
export const RESUME_MS = 3 * 60_000
const MAX_EVENTS = 2000
const MAX_BYTES = 8 * 1024 * 1024
const MAX_CALLS = 400
/** A finished call's answer is kept this long for a phone re-sending it. */
const CALL_TTL = 5 * 60_000
/** Answers bigger than this aren't kept (a re-send runs again — such calls are reads). */
const KEEP_REPLY = 4 * 1024 * 1024

interface CallRecord<C> {
  at: number
  done: boolean
  body?: string
  waiters: { client: C; id: number }[]
}

export type Reply<C> = (client: C, id: number, body: string) => void

export class Session<C> {
  seq = 0
  events: { s: number; text: string }[] = []
  bytes = 0
  client: C | null = null
  goneAt = 0
  calls = new Map<string, CallRecord<C>>()

  constructor(
    readonly id: string,
    readonly deviceId: string
  ) {}

  /** Can a phone that saw every event up to `last` pick up from here (nothing it missed was dropped)? */
  covers(last: number): boolean {
    if (!Number.isFinite(last) || last < 0 || last > this.seq) return false
    if (last === this.seq) return true
    return this.events.length > 0 && this.events[0].s <= last + 1
  }

  /** The events after `last`, as sent. */
  missed(last: number): string[] {
    return this.events.filter((e) => e.s > last).map((e) => e.text)
  }

  /** An event for this session (`body` = encode({ ev, p })): numbered, kept for a resume, and its text returned to send. */
  push(body: string): string {
    this.seq++
    const text = `{"t":"ev","s":${this.seq},${body.slice(1)}`
    this.events.push({ s: this.seq, text })
    this.bytes += text.length
    while (this.events.length > MAX_EVENTS || (this.bytes > MAX_BYTES && this.events.length > 1)) {
      const e = this.events.shift()!
      this.bytes -= e.text.length
    }
    return text
  }

  /** A phone that couldn't resume starts over (it catches up in full); the numbering goes on. */
  restart(): void {
    this.events = []
    this.bytes = 0
  }

  /**
   * A call with request id `rid`: true = run it (first time). Otherwise it's taken care of here — answered from its
   * record, or joined while it still runs (its answer goes to every socket that asked).
   */
  claim(rid: string, client: C, id: number, reply: Reply<C>): boolean {
    const rec = this.calls.get(rid)
    if (!rec) {
      this.calls.set(rid, { at: Date.now(), done: false, waiters: [{ client, id }] })
      return true
    }
    if (rec.done && rec.body !== undefined) reply(client, id, rec.body)
    else if (rec.done) {
      // Its answer was too big to keep: run it again.
      rec.done = false
      rec.waiters = [{ client, id }]
      return true
    } else rec.waiters.push({ client, id })
    return false
  }

  /** The call's answer (`body` = encode({ ok, v | e })): to everyone waiting, and kept for a re-send. */
  finish(rid: string, body: string, reply: Reply<C>): void {
    const rec = this.calls.get(rid)
    if (!rec) return
    rec.done = true
    rec.at = Date.now()
    rec.body = body.length <= KEEP_REPLY ? body : undefined
    for (const w of rec.waiters.splice(0)) reply(w.client, w.id, body)
    if (this.calls.size > MAX_CALLS) this.sweepCalls(Date.now(), true)
  }

  private sweepCalls(now: number, hard = false): void {
    for (const [rid, rec] of this.calls) {
      if (rec.done && (now - rec.at > CALL_TTL || hard)) this.calls.delete(rid)
      if (hard && this.calls.size <= MAX_CALLS / 2) break
    }
  }

  /** Housekeeping; true = the phone didn't come back in time and the session can go. */
  sweep(now: number): boolean {
    this.sweepCalls(now)
    return this.client === null && this.goneAt > 0 && now - this.goneAt > RESUME_MS
  }
}
