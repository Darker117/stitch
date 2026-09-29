// Modulation: chorus, flanger, phaser, tremolo / auto-pan.
import { fn, num, str, type Ctl, type FxEntry, type FxParams, type Kit } from '../dsp'
import { DIVISIONS, divisionSeconds, onBpm } from '../tempo'

const SYNC_OPTIONS = [{ value: 'off', label: 'Free' }, ...DIVISIONS.map((d) => ({ value: d.value, label: d.label }))]
const WAVES = [
  { value: 'sine', label: 'Sine' },
  { value: 'triangle', label: 'Triangle' },
  { value: 'square', label: 'Square' },
  { value: 'sawtooth', label: 'Saw' }
]

/** Rate knob (Hz) + optional sync to a division of the project tempo, driving one or more LFOs. */
function rateCtls(kit: Kit, oscs: OscillatorNode[], p: FxParams, mult: number[] = oscs.map(() => 1)): { rate: Ctl; sync: Ctl } {
  let hz = num(p.rate, 1)
  let sync = str(p.sync, 'off')
  const apply = (when: number | undefined, init: boolean): void => {
    const f = sync === 'off' ? hz : 1 / divisionSeconds(sync)
    oscs.forEach((o, i) => kit.direct(o.frequency).set(f * mult[i], when, init))
  }
  kit.cleanups.push(onBpm(() => sync !== 'off' && apply(undefined, false)))
  return {
    rate: fn((v, w, init) => {
      hz = num(v, hz)
      apply(w, init)
    }),
    sync: fn((v, w, init) => {
      sync = String(v)
      apply(w, init)
    })
  }
}

// ─── Chorus ──────────────────────────────────────────────────────────────────

export const chorus: FxEntry = {
  def: {
    id: 'chorus',
    name: 'Chorus',
    category: 'modulation',
    description: 'Thickens and widens: slightly delayed, gently detuned copies swirl around the original.',
    learn:
      'Chorus makes one voice sound like several playing together. It adds copies of the sound with a tiny, constantly moving delay, which detunes them slightly. **Rate** is how fast they swirl, **depth** how far they detune, **delay** sets the base offset (longer = more doubled), **spread** widens the copies across the stereo field, and **mix** blends them in. Lovely on pads, clean guitars, keys and backing vocals.',
    params: [
      { key: 'rate', label: 'Rate', type: 'number', default: 0.8, min: 0.05, max: 8, step: 0.01, unit: 'Hz', log: true },
      { key: 'depth', label: 'Depth', type: 'number', default: 40, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'delay', label: 'Delay', type: 'number', default: 18, min: 5, max: 40, step: 0.5, unit: 'ms' },
      { key: 'spread', label: 'Spread', type: 'number', default: 80, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'mix', label: 'Mix', type: 'number', default: 50, min: 0, max: 100, step: 1, unit: '%', automatable: true }
    ]
  },
  build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    const wet = kit.gain(0.5)
    const dry = kit.gain(0.5)
    kit.chain(input, dry, output)
    // Three voices: left and right swing in opposite directions, a centre voice at a slower rate.
    const lfo = kit.osc('sine', 0.8)
    const lfo2 = kit.osc('triangle', 0.8 * 0.63)
    const depthA = kit.gain(0)
    const depthB = kit.gain(0)
    const inv = kit.gain(-1)
    lfo.connect(depthA)
    lfo2.connect(depthB)
    const base = kit.constant(0.018)
    const voices = [kit.delay(0.1, 0), kit.delay(0.1, 0), kit.delay(0.1, 0)]
    voices.forEach((v) => base.connect(v.delayTime))
    depthA.connect(voices[0].delayTime)
    depthA.connect(inv).connect(voices[1].delayTime)
    depthB.connect(voices[2].delayTime)
    const pans = [kit.panner(-0.8), kit.panner(0.8), kit.panner(0)]
    voices.forEach((v, i) => {
      input.connect(v)
      v.connect(pans[i]).connect(wet)
    })
    const voiceGain = kit.gain(0.6)
    wet.connect(voiceGain).connect(output)
    const r = rateCtls(kit, [lfo, lfo2], p, [1, 0.63])
    return {
      input,
      output,
      ctls: {
        rate: r.rate,
        // Depth 0–100 % = up to ±4 ms of delay swing.
        depth: kit.bridge(40, [
          { param: depthA.gain, scale: 0.00004 },
          { param: depthB.gain, scale: 0.00003 }
        ]),
        delay: kit.direct(base.offset, (ms) => ms / 1000),
        spread: fn((v, w, init) => {
          const s = num(v, 80) / 100
          kit.direct(pans[0].pan).set(-s, w, init)
          kit.direct(pans[1].pan).set(s, w, init)
        }),
        mix: kit.mix(50, dry, wet)
      }
    }
  }
}

// ─── Flanger ─────────────────────────────────────────────────────────────────

export const flanger: FxEntry = {
  def: {
    id: 'flanger',
    name: 'Flanger',
    category: 'modulation',
    description: 'The jet-plane whoosh: a very short, sweeping delay with feedback.',
    learn:
      'A flanger mixes the sound with a copy delayed by just a few milliseconds and sweeps that delay up and down, which carves moving notches into the tone — the classic jet-plane whoosh. **Rate** and **depth** set the sweep, **delay** its centre, **feedback** makes it ring and sound metallic (negative values hollow it out), and **mix** sets the intensity.',
    params: [
      { key: 'rate', label: 'Rate', type: 'number', default: 0.25, min: 0.02, max: 10, step: 0.01, unit: 'Hz', log: true },
      { key: 'sync', label: 'Sync', type: 'select', default: 'off', options: SYNC_OPTIONS },
      { key: 'depth', label: 'Depth', type: 'number', default: 60, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'delay', label: 'Delay', type: 'number', default: 4, min: 3, max: 15, step: 0.1, unit: 'ms' },
      { key: 'feedback', label: 'Feedback', type: 'number', default: 50, min: -95, max: 95, step: 1, unit: '%', automatable: true },
      { key: 'mix', label: 'Mix', type: 'number', default: 50, min: 0, max: 100, step: 1, unit: '%', automatable: true }
    ]
  },
  build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    const wet = kit.gain(0.5)
    const dry = kit.gain(0.5)
    kit.chain(input, dry, output)
    const sum = kit.gain(1)
    // Delays inside a feedback loop can't go below one render quantum (~2.7 ms): the delay range starts at 3 ms.
    const dl = kit.delay(0.1, 0)
    const fb = kit.gain(0)
    kit.chain(input, sum, dl)
    dl.connect(fb).connect(sum)
    dl.connect(wet).connect(output)
    const lfo = kit.osc('sine', 0.25)
    const depth = kit.gain(0)
    const base = kit.constant(0.004)
    lfo.connect(depth).connect(dl.delayTime)
    base.connect(dl.delayTime)
    let centre = num(p.delay, 4)
    let d = num(p.depth, 60)
    const swing = (when: number | undefined, init: boolean): void => {
      // The sweep never crosses below 3 ms.
      const s = Math.min((d / 100) * centre * 0.9, Math.max(0, centre - 3)) / 1000
      kit.direct(depth.gain).set(s, when, init)
      kit.direct(base.offset).set(centre / 1000, when, init)
    }
    const r = rateCtls(kit, [lfo], p)
    return {
      input,
      output,
      ctls: {
        rate: r.rate,
        sync: r.sync,
        depth: fn((v, w, init) => {
          d = num(v, d)
          swing(w, init)
        }),
        delay: fn((v, w, init) => {
          centre = num(v, centre)
          swing(w, init)
        }),
        feedback: kit.bridge(50, [{ param: fb.gain, scale: 0.01 }]),
        mix: kit.mix(50, dry, wet)
      }
    }
  }
}

// ─── Phaser ──────────────────────────────────────────────────────────────────

export const phaser: FxEntry = {
  def: {
    id: 'phaser',
    name: 'Phaser',
    category: 'modulation',
    description: 'Sweeping all-pass stages carve moving notches for a swirling, vocal-like tone.',
    learn:
      'A phaser runs the sound through a chain of all-pass filters that shift its phase, then mixes it with the original so some frequencies cancel. Sweeping the filters moves those notches for a smooth, swirling tone. **Stages** sets how many notches (more = deeper), **rate** and **depth** the sweep, **centre** where it sweeps around, **resonance** how sharp the notches are.',
    params: [
      { key: 'rate', label: 'Rate', type: 'number', default: 0.4, min: 0.02, max: 10, step: 0.01, unit: 'Hz', log: true },
      { key: 'sync', label: 'Sync', type: 'select', default: 'off', options: SYNC_OPTIONS },
      { key: 'depth', label: 'Depth', type: 'number', default: 70, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'centre', label: 'Centre', type: 'number', default: 900, min: 100, max: 6000, step: 1, unit: 'Hz', log: true, automatable: true },
      { key: 'stages', label: 'Stages', type: 'select', default: '6', options: ['2', '4', '6', '8', '12'].map((v) => ({ value: v, label: v })) },
      { key: 'resonance', label: 'Res', type: 'number', default: 30, min: 0, max: 100, step: 1, unit: '%' },
      { key: 'mix', label: 'Mix', type: 'number', default: 50, min: 0, max: 100, step: 1, unit: '%', automatable: true }
    ]
  },
  build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    const wet = kit.gain(0.5)
    const dry = kit.gain(0.5)
    kit.chain(input, dry, output)
    const lfo = kit.osc('sine', 0.4)
    const depth = kit.gain(0)
    lfo.connect(depth)
    const centre = kit.constant(900)
    const stages = Array.from({ length: 12 }, () => kit.biquad('allpass', 0, 0.7))
    for (const s of stages) {
      centre.connect(s.frequency)
      // Detune sweeps exponentially (musical), depth in cents.
      depth.connect(s.detune)
    }
    const head = kit.gain(1)
    const tail = kit.gain(1)
    input.connect(head)
    let count = 0
    const wire = (n: number): void => {
      if (n === count) return
      // disconnect() drops outgoing connections only: the sweep into each stage's params stays.
      head.disconnect()
      stages.forEach((s) => s.disconnect())
      kit.chain(head, ...stages.slice(0, n), tail)
      count = n
    }
    wire(Number(str(p.stages, '6')) || 6)
    tail.connect(wet).connect(output)
    const r = rateCtls(kit, [lfo], p)
    return {
      input,
      output,
      ctls: {
        rate: r.rate,
        sync: r.sync,
        // 0–100 % = up to ±3 octaves of sweep.
        depth: kit.bridge(70, [{ param: depth.gain, scale: 36 }]),
        centre: { ...kit.direct(centre.offset), param: centre.offset },
        stages: fn((v) => wire(Number(v) || 6)),
        resonance: fn((v, w, init) => {
          const q = 0.4 + (num(v, 30) / 100) * 6
          for (const s of stages) kit.direct(s.Q).set(q, w, init)
        }),
        mix: kit.mix(50, dry, wet)
      }
    }
  }
}

// ─── Tremolo / auto-pan ──────────────────────────────────────────────────────

export const tremolo: FxEntry = {
  def: {
    id: 'tremolo',
    name: 'Tremolo',
    category: 'modulation',
    description: 'Rhythmic volume pulses — or switch to Auto-pan to sweep the sound left and right.',
    learn:
      '**Tremolo** turns the volume up and down in a steady rhythm; **Auto-pan** moves the sound between the left and right speakers instead. **Rate** is the speed — free in Hz, or set **sync** to lock it to the beat (1/8, 1/16…). **Depth** is how strong the movement is, and **shape** changes its feel: smooth sine, even triangle, choppy square (a stutter gate) or a saw ramp.',
    params: [
      { key: 'mode', label: 'Mode', type: 'select', default: 'tremolo', options: [
        { value: 'tremolo', label: 'Tremolo' },
        { value: 'autopan', label: 'Auto-pan' }
      ] },
      { key: 'rate', label: 'Rate', type: 'number', default: 4, min: 0.05, max: 20, step: 0.01, unit: 'Hz', log: true },
      { key: 'sync', label: 'Sync', type: 'select', default: 'off', options: SYNC_OPTIONS },
      { key: 'depth', label: 'Depth', type: 'number', default: 60, min: 0, max: 100, step: 1, unit: '%', automatable: true },
      { key: 'shape', label: 'Shape', type: 'select', default: 'sine', options: WAVES }
    ]
  },
  build(kit, p) {
    const input = kit.gain()
    const output = kit.gain()
    const lfo = kit.osc('sine', 4)
    // Tremolo: gain = 1 − depth/2 + (depth/2)·lfo. Auto-pan: pan = depth·lfo.
    const vca = kit.gain(1)
    const tremDepth = kit.gain(0)
    const pan = kit.panner(0)
    const panDepth = kit.gain(0)
    lfo.connect(tremDepth).connect(vca.gain)
    lfo.connect(panDepth).connect(pan.pan)
    kit.chain(input, vca, pan, output)
    let mode = str(p.mode, 'tremolo')
    let d = num(p.depth, 60)
    const depthSrc = kit.constant(d)
    // Both depths follow one automatable source; the mode gates which one moves.
    const tremScale = kit.gain(0)
    const panScale = kit.gain(0)
    const baseScale = kit.gain(0)
    depthSrc.connect(tremScale).connect(tremDepth.gain)
    depthSrc.connect(panScale).connect(panDepth.gain)
    depthSrc.connect(baseScale).connect(vca.gain)
    tremDepth.gain.value = 0
    panDepth.gain.value = 0
    const applyMode = (when: number | undefined, init: boolean): void => {
      const trem = mode !== 'autopan'
      kit.direct(tremScale.gain).set(trem ? 0.005 : 0, when, init)
      kit.direct(baseScale.gain).set(trem ? -0.005 : 0, when, init)
      kit.direct(panScale.gain).set(trem ? 0 : 0.01, when, init)
    }
    const r = rateCtls(kit, [lfo], p)
    return {
      input,
      output,
      ctls: {
        mode: fn((v, w, init) => {
          mode = String(v)
          applyMode(w, init)
        }),
        rate: r.rate,
        sync: r.sync,
        depth: {
          set: (v, w, init) => {
            d = num(v, d)
            kit.direct(depthSrc.offset).set(d, w, init)
          },
          param: depthSrc.offset
        },
        shape: fn((v) => {
          lfo.type = (WAVES.some((x) => x.value === v) ? v : 'sine') as OscillatorType
        })
      }
    }
  }
}
