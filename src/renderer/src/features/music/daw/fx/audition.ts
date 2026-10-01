// Hearing a plugin while it's being made (Create a plugin): a test loop (`test-sounds.ts`) plays through the draft
// in the DAW's own audio context, with A/B (the plugin bypassed = the original), knob moves applied live, the
// design swapped in place when it changes (the loop keeps playing), and an analyser for the dialog's scope.
import type { DawEffect, DawPlugin } from '@shared/music'
import { dawEngine } from '../engine'
import type { FxInstanceX } from './dsp'
import { createPlugin } from './plugins'
import { testSound, type TestSound } from './test-sounds'

const LEVEL = 0.7

export class Audition {
  readonly ctx: AudioContext
  readonly analyser: AnalyserNode
  private out: GainNode
  private src: AudioBufferSourceNode | null = null
  private inst: FxInstanceX | null = null
  private bypassed = false
  private sound: TestSound = 'drums'
  private gen = 0
  playing = false

  constructor() {
    this.ctx = dawEngine().context()
    this.out = this.ctx.createGain()
    this.out.gain.value = 0
    this.analyser = this.ctx.createAnalyser()
    this.analyser.fftSize = 4096
    this.out.connect(this.analyser)
    this.analyser.connect(this.ctx.destination)
  }

  /** Build (or rebuild) the plugin; a playing loop moves over to the new instance without stopping. */
  async mount(plugin: DawPlugin, values: Record<string, number>): Promise<void> {
    const gen = ++this.gen
    const effect: DawEffect = { id: `audition-${plugin.id}`, type: `plugin:${plugin.id}`, on: true, params: values }
    const next = await createPlugin(this.ctx, effect, plugin)
    if (gen !== this.gen) {
      next.dispose()
      return
    }
    if (this.bypassed) next.set('bypass', true)
    next.output.connect(this.out)
    const old = this.inst
    this.inst = next
    if (this.src) {
      this.src.connect(next.input)
      if (old) this.src.disconnect(old.input)
    }
    old?.dispose()
  }

  /** Start the loop (fades in). */
  async play(sound = this.sound): Promise<void> {
    this.sound = sound
    if (this.ctx.state !== 'running') await this.ctx.resume().catch(() => {})
    this.stopSource()
    const src = this.ctx.createBufferSource()
    src.buffer = testSound(this.ctx, sound)
    src.loop = true
    if (this.inst) src.connect(this.inst.input)
    src.start()
    this.src = src
    this.playing = true
    const t = this.ctx.currentTime
    this.out.gain.cancelScheduledValues(t)
    this.out.gain.setValueAtTime(this.out.gain.value, t)
    this.out.gain.linearRampToValueAtTime(LEVEL, t + 0.08)
  }

  /** Another loop, keeping play / stop as it is. */
  setSound(sound: TestSound): void {
    this.sound = sound
    if (this.playing) void this.play(sound)
  }

  stop(): void {
    const t = this.ctx.currentTime
    this.out.gain.cancelScheduledValues(t)
    this.out.gain.setValueAtTime(this.out.gain.value, t)
    this.out.gain.linearRampToValueAtTime(0, t + 0.06)
    const src = this.src
    this.src = null
    this.playing = false
    setTimeout(() => {
      try {
        src?.stop()
        src?.disconnect()
      } catch {
        /* already stopped */
      }
    }, 90)
  }

  private stopSource(): void {
    try {
      this.src?.stop()
      this.src?.disconnect()
    } catch {
      /* already stopped */
    }
    this.src = null
  }

  /** A = the original sound, B = through the plugin. */
  setBypass(on: boolean): void {
    this.bypassed = on
    this.inst?.set('bypass', on)
  }

  set(key: string, value: number): void {
    this.inst?.set(key, value)
  }

  dispose(): void {
    this.gen++
    this.stopSource()
    this.inst?.dispose()
    this.inst = null
    this.out.disconnect()
    this.analyser.disconnect()
  }
}
