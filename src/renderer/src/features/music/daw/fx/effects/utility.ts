// Utility: stereo width, utility (gain, pan, phase, mono).
import { bool, dbToGain, fn, type FxEntry } from '../dsp'

export const width: FxEntry = {
  def: {
    id: 'width',
    name: 'Stereo Width',
    category: 'utility',
    description: 'Mid/side width: narrow to mono or spread past the speakers, with a mono-maker for the low end.',
    learn:
      'Stereo width changes how wide the sound feels. It splits the sound into **mid** (what both speakers share) and **side** (the difference). **Width** 0 % is mono, 100 % is unchanged, up to 200 % spreads it wider. **Bass mono** keeps everything below its frequency in the centre, so the low end stays tight and translates to phones and clubs.',
    params: [
      { key: 'width', label: 'Width', type: 'number', default: 100, min: 0, max: 200, step: 1, unit: '%', automatable: true },
      { key: 'bassMono', label: 'Bass mono', type: 'number', default: 20, min: 20, max: 500, step: 1, unit: 'Hz', log: true },
      { key: 'output', label: 'Output', type: 'number', default: 0, min: -24, max: 12, step: 0.1, unit: 'dB', automatable: true }
    ]
  },
  build(kit) {
    const input = kit.stereo()
    const output = kit.gain()
    const split = kit.split(2)
    const merge = kit.merge(2)
    input.connect(split)
    // mid = (L+R)/2, side = (L−R)/2; L = mid + side·w, R = mid − side·w.
    const mid = kit.gain(1)
    const side = kit.gain(1)
    const lToMid = kit.gain(0.5)
    const rToMid = kit.gain(0.5)
    const lToSide = kit.gain(0.5)
    const rToSide = kit.gain(-0.5)
    split.connect(lToMid, 0)
    split.connect(rToMid, 1)
    split.connect(lToSide, 0)
    split.connect(rToSide, 1)
    lToMid.connect(mid)
    rToMid.connect(mid)
    lToSide.connect(side)
    rToSide.connect(side)
    const sideHp = kit.biquad('highpass', 20, -3.01)
    const w = kit.gain(1)
    const neg = kit.gain(-1)
    kit.chain(side, sideHp, w)
    mid.connect(merge, 0, 0)
    mid.connect(merge, 0, 1)
    w.connect(merge, 0, 0)
    w.connect(neg).connect(merge, 0, 1)
    const out = kit.gain(1)
    kit.chain(merge, out, output)
    return {
      input,
      output,
      ctls: {
        width: kit.bridge(100, [{ param: w.gain, scale: 0.01 }]),
        bassMono: kit.direct(sideHp.frequency),
        output: kit.shaped(0, -24, 12, dbToGain, [out.gain])
      }
    }
  }
}

export const utility: FxEntry = {
  def: {
    id: 'utility',
    name: 'Utility',
    category: 'utility',
    description: 'Gain, pan, phase invert and mono — the small fixes every mix needs.',
    learn:
      'Utility is a toolbox. **Gain** turns the signal up or down before the next effect (great for gain staging or automation). **Pan** places it left or right. **Invert L / R** flips the phase of a channel — try it when two mics cancel each other out. **Mono** sums both sides to the centre, handy for checking your mix.',
    params: [
      { key: 'gain', label: 'Gain', type: 'number', default: 0, min: -60, max: 24, step: 0.1, unit: 'dB', automatable: true },
      { key: 'pan', label: 'Pan', type: 'number', default: 0, min: -100, max: 100, step: 1, automatable: true },
      { key: 'invertL', label: 'Invert L', type: 'bool', default: false },
      { key: 'invertR', label: 'Invert R', type: 'bool', default: false },
      { key: 'mono', label: 'Mono', type: 'bool', default: false }
    ]
  },
  build(kit) {
    const input = kit.stereo()
    const output = kit.gain()
    const split = kit.split(2)
    const merge = kit.merge(2)
    const l = kit.gain(1)
    const r = kit.gain(1)
    input.connect(split)
    split.connect(l, 0)
    split.connect(r, 1)
    // Mono: each side also takes half of the other.
    const lToR = kit.gain(0)
    const rToL = kit.gain(0)
    const lSelf = kit.gain(1)
    const rSelf = kit.gain(1)
    l.connect(lSelf).connect(merge, 0, 0)
    r.connect(rToL).connect(merge, 0, 0)
    r.connect(rSelf).connect(merge, 0, 1)
    l.connect(lToR).connect(merge, 0, 1)
    const gain = kit.gain(1)
    const pan = kit.panner(0)
    kit.chain(merge, gain, pan, output)
    return {
      input,
      output,
      ctls: {
        gain: kit.shaped(0, -60, 24, (db) => (db <= -59.9 ? 0 : dbToGain(db)), [gain.gain]),
        pan: kit.bridge(0, [{ param: pan.pan, scale: 0.01 }]),
        invertL: fn((v, w, init) => kit.direct(l.gain).set(bool(v) ? -1 : 1, w, init)),
        invertR: fn((v, w, init) => kit.direct(r.gain).set(bool(v) ? -1 : 1, w, init)),
        mono: fn((v, w, init) => {
          const m = bool(v)
          for (const g of [lSelf, rSelf, lToR, rToL]) kit.direct(g.gain).set(m ? 0.5 : g === lSelf || g === rSelf ? 1 : 0, w, init)
        })
      }
    }
  }
}
