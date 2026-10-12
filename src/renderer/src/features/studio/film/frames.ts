// Program frames from FilmCraft (`film:frame`, PNG bytes). One frame in flight per monitor; a newer ask replaces the
// one waiting, so scrubbing never queues up stale frames, and while the clock plays the pump asks for the frame at the
// clock's time as soon as the last one lands — as many frames a second as the engine renders at that size (measured:
// ~10 ms at 960 px, ~18 ms at 1920 px on this PC, before effects).
import type { ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { clock as editClock, type Clock } from '../clock'

export interface Frame {
  url: string
  t: number
  /** The document revision it shows. */
  rev: number
}

export class FramePump {
  private want: { t: number; side: number; rev: number } | null = null
  private inflight = false
  private last: Frame | null = null
  private alive = true
  private offs: (() => void)[] = []

  constructor(
    /** Where frames come from: FilmCraft's Program (`film:frame`) or EffectCraft's Composition (`motion:frame`). */
    private fetch: (t: number, side: number) => Promise<Uint8Array | null>,
    private onFrame: (f: Frame) => void,
    private size: () => { side: number; rev: number },
    private clock: Clock = editClock
  ) {
    this.offs.push(this.clock.onTime((t) => this.ask(t)))
    this.offs.push(this.clock.onState(() => this.ask(this.clock.time)))
  }

  /** Ask for the frame at `t` (seconds) at the monitor's size now. */
  ask(t: number, force = false): void {
    if (!this.alive) return
    const { side, rev } = this.size()
    if (side <= 0) return
    const fps = this.clock.fps || 24
    const ft = Math.floor(t * fps + 1e-6) / fps
    if (!force && this.last && Math.abs(this.last.t - ft) < 1e-6 && this.last.rev === rev && !this.want) return
    this.want = { t: ft, side, rev }
    if (!this.inflight) void this.pump()
  }

  /** The document changed: the frame on screen is stale. */
  refresh(): void {
    this.ask(this.clock.time, true)
  }

  private async pump(): Promise<void> {
    this.inflight = true
    try {
      while (this.want && this.alive) {
        const w = this.want
        this.want = null
        let bytes: Uint8Array | null = null
        try {
          bytes = await this.fetch(w.t, w.side)
        } catch {
          bytes = null
        }
        if (!this.alive) return
        if (bytes && bytes.length) {
          const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' }))
          const prev = this.last
          this.last = { url, t: w.t, rev: w.rev }
          this.onFrame(this.last)
          // The old picture goes once the new one has had a frame to decode.
          if (prev) setTimeout(() => URL.revokeObjectURL(prev.url), 250)
        }
        // Playing: straight on to the frame the clock is at now.
        if (this.clock.playing && !this.want) {
          const { side, rev } = this.size()
          this.want = { t: this.clock.time, side, rev }
        }
      }
    } finally {
      this.inflight = false
    }
  }

  dispose(): void {
    this.alive = false
    for (const off of this.offs) off()
    this.offs = []
    if (this.last) URL.revokeObjectURL(this.last.url)
    this.last = null
  }
}

/** One frame (a thumbnail, an export still) without a pump. */
export async function frameUrl(timelineId: ID, t: number, side: number): Promise<string | undefined> {
  const bytes = await invoke('film:frame', timelineId, t, side).catch(() => null)
  return bytes?.length ? URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' })) : undefined
}
