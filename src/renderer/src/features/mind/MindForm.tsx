// How it looks: its self-image drawn (`@shared/mind/self-image Form`). The newborn orb, or what it has moulded itself
// into — the orb's outline blends into a head as `head` grows (its free-form `sculpt` on top), and a face comes through
// with it: a shaded head (cheekbones, hollows, temples, jaw), almond eyes with lids, a crease, lashes, an iris of its
// own colour with its fibres, a pupil and catchlights, that blink and look around; brows of fine hairs, a nose with a
// bridge, wings and nostrils, lips with a cupid's bow, dimples, ears (round or pointed), a neck and shoulders, hair (a
// back mass, a cap with a fringe and a parting, strands, a shine), freckles, a blush, lines of character, tracery of
// light and the marks it placed on its face. Made of light or something solid, in its own tones. Its mood colours it
// moment to moment (a smile or a frown, brows raised when low, eyes heavy when tired, closed asleep). `detail` (on from
// 200 px) draws the fine parts — lashes, iris fibres, brow hairs, hair strands, freckles. Breathes and blinks on the
// slow clock (`lib/slow-loops`) and rests while nobody's looking.
import { useEffect, useId, useMemo, useRef } from 'react'
import type { FaceDetail, Form } from '@shared/mind/self-image'
import { fullForm } from '@shared/mind/self-image'
import { useSlowLoop } from '@/lib/slow-loops'
import { useDecorRest } from '@/lib/idle'

const N = 144
const TAU = Math.PI * 2
const clamp = (v: number, lo = 0, hi = 1): number => Math.max(lo, Math.min(hi, v))
const smooth = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}
const bell = (x: number, c: number, w: number): number => Math.exp(-(((x - c) / w) ** 2))
const r2 = (v: number): string => v.toFixed(2)
const P = (p: [number, number]): string => `${r2(p[0])},${r2(p[1])}`
/** A theme accent turned and set to a lightness / chroma. */
const tone = (token: '--accent' | '--accent-2', l: number, c: number, turn: number): string => `oklch(from var(${token}) ${clamp(l).toFixed(3)} ${c.toFixed(3)} calc(h + ${turn.toFixed(1)}))`
/** A small fixed noise per index (freckles, strands): the same every render. */
const noise = (i: number, k = 1): number => {
  const s = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453
  return s - Math.floor(s)
}

interface Geo {
  /** Half width of the head. */
  W: number
  /** Above / below the centre. */
  Ht: number
  Hb: number
  /** Raised for a neck. */
  lift: number
  /** How far it is a head (eased). */
  h: number
}

const geoOf = (f: Form): Geo => {
  const h = smooth(0, 1, f.head)
  return { W: 25 + 8 * f.faceWidth, Ht: 40 * (1 + 0.08 * f.crown + 0.05 * f.forehead), Hb: 38, lift: 7 * f.neck * h, h }
}

/** The head's width at height y (−1 top … 1 chin), as a share of the ellipse's. */
function widthAt(f: Form, y: number): number {
  let m = 1 + 0.045 * f.cheeks * bell(y, 0.04, 0.3) - 0.035 * f.cheekHollow * bell(y, 0.38, 0.16)
  m *= 1 - (0.24 - 0.22 * f.jaw) * smooth(0.1, 0.95, y)
  m *= 1 - 0.22 * f.chin * smooth(0.72, 1, y)
  m *= 1 - 0.05 * (1 - f.crown) * smooth(-0.6, -1, y)
  return m
}

/** Face space (x −1 … 1 of the head's width, y −1 top … 1 chin) → the picture. */
const at = (g: Geo, x: number, y: number): [number, number] => [x * g.W, (y < 0 ? y * g.Ht : y * g.Hb) - g.lift]

/** The free-form moulding at an angle (periodic Catmull-Rom through its twelve points). */
function sculptAt(v: number[], a: number): number {
  const n = v.length
  const u = (((a / TAU) * n) % n + n) % n
  const i = Math.floor(u)
  const t = u - i
  const p0 = v[(i - 1 + n) % n]
  const p1 = v[i]
  const p2 = v[(i + 1) % n]
  const p3 = v[(i + 2) % n]
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t)
}

/** A point of the head's outline (angle 0 = the top, clockwise), moulded, without the orb. */
function headPt(f: Form, g: Geo, a: number, expand = 1): [number, number] {
  const yy = -Math.cos(a)
  const x = Math.sin(a) * g.W * widthAt(f, yy)
  const y = (yy < 0 ? yy * g.Ht : yy * g.Hb * (1 + 0.07 * f.chin * smooth(0.7, 1, yy))) - g.lift
  const k = (1 + sculptAt(f.sculpt, a)) * expand
  return [x * k, -g.lift + (y + g.lift) * k]
}

/** The outline at a moment: the orb's polar shape blended into the head, moulded, breathing. */
function outline(f: Form, g: Geo, t: number, breathe: number): string {
  const lo = Math.floor(f.lobes)
  const hi = Math.ceil(f.lobes)
  const frac = f.lobes - lo
  const phase = t * 0.00018
  const k = Math.max(5, Math.round(14 - 8 * f.facets))
  const seg = TAU / k
  const lobe = f.depth * (1 - 0.6 * g.h)
  const c = -g.lift * g.h
  let d = ''
  for (let i = 0; i < N; i++) {
    const a = (i / N) * TAU
    const sx = Math.sin(a)
    const yy = -Math.cos(a)
    const r = 1 + lobe * ((1 - frac) * Math.sin(lo * a + phase * 1.3) + frac * Math.sin(hi * a + phase * 1.3))
    const ox = sx * r * 38 * (1 - f.elong * 0.3)
    const oy = yy * r * 38 * (1 + f.elong)
    const hx = sx * g.W * widthAt(f, yy)
    const hy = (yy < 0 ? yy * g.Ht : yy * g.Hb * (1 + 0.07 * f.chin * smooth(0.7, 1, yy))) - g.lift
    const x0 = ox + (hx - ox) * g.h
    const y0 = oy + (hy - oy) * g.h
    let grow = 1 + sculptAt(f.sculpt, a) + breathe * Math.sin(phase * 4 + a * 2) * 0.01
    if (f.facets > 0.02) {
      const into = ((a % seg) + seg) % seg
      grow *= 1 - f.facets * 0.5 + (Math.cos(seg / 2) / Math.cos(into - seg / 2)) * f.facets * 0.5
    }
    d += `${i ? 'L' : 'M'}${r2(x0 * grow)},${r2(c + (y0 - c) * grow)}`
  }
  return `${d}Z`
}

/** Where its eyes sit and how big they are (face space / picture units). */
function eyeGeo(f: Form, g: Geo): { y: number; x: number; ew: number; eh: number; clip: string } {
  const ew = (0.13 + 0.08 * f.eyeSize) * g.W
  const eh = ew * (0.6 - 0.28 * f.eyeShape)
  const u = 1 - 0.4 * f.lids
  return {
    y: 0.02 + 0.05 * (f.forehead - 0.5),
    x: 0.21 + 0.12 * f.eyeGap + 0.03 * f.eyeSize,
    ew,
    eh,
    clip: `M${-ew},0C${-ew * 0.55},${-eh * 1.32 * u} ${ew * 0.4},${-eh * 1.38 * u} ${ew},${eh * 0.08}C${ew * 0.45},${eh * 1.02} ${-ew * 0.5},${eh * 0.98} ${-ew},0Z`
  }
}

/** A point on a cubic Bézier. */
const bez = (p0: number[], p1: number[], p2: number[], p3: number[], t: number): [number, number] => {
  const u = 1 - t
  return [u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0], u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]]
}

interface Mood {
  valence: number
  arousal: number
  asleep: boolean
}

interface EyeRefs {
  blink: React.RefObject<(SVGGElement | null)[]>
  gaze: React.RefObject<(SVGGElement | null)[]>
}

/** The face — everything that doesn't move with the breath. */
function Face({ f, g, mood, fine, id, refs }: { f: Form; g: Geo; mood: Mood; fine: boolean; id: string; refs: EyeRefs }): React.JSX.Element | null {
  const fa = smooth(0.25, 0.8, g.h)
  if (fa <= 0.01) return null
  const { valence, arousal } = mood
  const W = g.W
  const ink = tone('--accent-2', 0.2, 0.035, 0)
  const shade = 'color-mix(in oklab, var(--accent-2) 25%, #04050b)'
  const rose = tone('--accent', 0.64, 0.14, -18 + f.skinHue)
  const iris = tone('--accent', 0.3 + 0.42 * f.irisLight, 0.13, f.irisHue)
  const irisHi = tone('--accent', 0.6 + 0.32 * f.irisLight, 0.12, f.irisHue)
  const sclera = 'color-mix(in oklab, white 90%, var(--accent))'
  const lip = `color-mix(in oklab, ${tone('--accent', 0.46 + 0.22 * f.skinLight, 0.15, -16 + f.skinHue)} ${Math.round(75 + 20 * f.skin)}%, white)`
  const freckle = tone('--accent', 0.42, 0.07, -25 + f.skinHue)
  const light = tone('--accent', 0.93, 0.07, 0)
  const sm = clamp(f.smile + 0.6 * valence, -1, 1)
  const browMood = valence < 0 ? valence * 0.035 : 0
  const raise = (arousal - 0.5) * 0.012

  // Eyes.
  const { y: eyeY, x: ex, ew, eh, clip: sclPath } = eyeGeo(f, g)
  const u = 1 - 0.4 * f.lids
  const lidA: number[] = [-ew, 0]
  const lidB: number[] = [-ew * 0.55, -eh * 1.32 * u]
  const lidC: number[] = [ew * 0.4, -eh * 1.38 * u]
  const lidD: number[] = [ew, eh * 0.08]
  const ir = eh * (0.88 + 0.32 * f.irisSize)
  const ic: [number, number] = [ew * 0.04, -eh * 0.06]
  const tilt = f.eyeTilt * 14
  const eyes = ([-1, 1] as const).map((s, k) => {
    const [cx, cy] = at(g, s * ex, eyeY)
    const lashes = fine
      ? Array.from({ length: 12 }, (_, i) => {
          const t = 0.06 + (i / 11) * 0.86
          const p = bez(lidA, lidB, lidC, lidD, t)
          const len = (0.45 + 1.9 * f.lashes) * (0.55 + 0.75 * (1 - t))
          const out = -(1 - t) * 0.9 - 0.15
          return `M${P(p)}q${r2(out * len * 0.4)},${r2(-len * 0.7)} ${r2(out * len)},${r2(-len * 0.95)}`
        }).join('')
      : ''
    const lower =
      fine && f.lashes > 0.45
        ? Array.from({ length: 6 }, (_, i) => {
            const t = 0.12 + (i / 5) * 0.7
            const p = bez([-ew * 0.92, eh * 0.1], [-ew * 0.45, eh * 1.0], [ew * 0.4, eh * 1.0], [ew * 0.95, eh * 0.15], t)
            const len = 0.3 + 0.5 * f.lashes
            return `M${P(p)}l${r2(-(1 - t) * len * 0.5)},${r2(len)}`
          }).join('')
        : ''
    return (
      <g key={s} transform={`translate(${r2(cx)},${r2(cy)}) scale(${s === 1 ? -1 : 1},1) rotate(${r2(tilt)})`}>
        {/* glow of its eyes */}
        <ellipse cx={0} cy={0} rx={ew * 1.15} ry={eh * 1.4} fill={irisHi} opacity={0.12 + f.eyeGlow * 0.4} filter={`url(#${id}-glow)`} />
        {/* the crease above */}
        <path d={`M${-ew * 0.95},${-eh * 0.25}C${-ew * 0.5},${-eh * (1.75 + 0.4 * f.eyeDepth)} ${ew * 0.45},${-eh * (1.75 + 0.4 * f.eyeDepth)} ${ew * 0.9},${-eh * 0.2}`} fill="none" stroke={ink} strokeOpacity={0.18 + 0.35 * f.lids} strokeWidth={0.35} strokeLinecap="round" />
        {/* under the eye */}
        {f.underEyes > 0.03 && <path d={`M${-ew * 0.8},${eh * 1.45}Q0,${eh * 2.25} ${ew * 0.85},${eh * 1.35}`} fill="none" stroke={shade} strokeOpacity={f.underEyes * 0.5} strokeWidth={0.55} strokeLinecap="round" />}
        <g
          ref={(el) => {
            refs.blink.current[k] = el
          }}
        >
          <path d={sclPath} fill={sclera} fillOpacity={0.94} />
          <g clipPath={`url(#${id}-eye)`}>
            <g
              ref={(el) => {
                refs.gaze.current[k] = el
              }}
            >
              <circle cx={ic[0]} cy={ic[1]} r={ir} fill={iris} />
              <circle cx={ic[0]} cy={ic[1]} r={ir * 0.62} fill={irisHi} opacity={0.35} />
              {fine &&
                Array.from({ length: 22 }, (_, i) => {
                  const a = (i / 22) * TAU + noise(i, 3) * 0.2
                  const r0 = ir * (0.36 + 0.3 * f.pupil)
                  return <line key={i} x1={ic[0] + Math.cos(a) * r0} y1={ic[1] + Math.sin(a) * r0} x2={ic[0] + Math.cos(a) * ir * (0.8 + noise(i, 5) * 0.15)} y2={ic[1] + Math.sin(a) * ir * (0.8 + noise(i, 5) * 0.15)} stroke={irisHi} strokeOpacity={0.45} strokeWidth={0.12} />
                })}
              <circle cx={ic[0]} cy={ic[1]} r={ir} fill="none" stroke={ink} strokeOpacity={0.65} strokeWidth={ir * 0.13} />
              <circle cx={ic[0]} cy={ic[1]} r={ir * (0.3 + 0.3 * f.pupil)} fill="#05060c" />
              <circle cx={ic[0] - ir * 0.36} cy={ic[1] - ir * 0.38} r={ir * 0.26} fill="white" opacity={0.92} />
              <circle cx={ic[0] + ir * 0.32} cy={ic[1] + ir * 0.26} r={ir * 0.11} fill="white" opacity={0.7} />
            </g>
            {/* the lid's shadow on the eye */}
            <path d={`M${lidA}C${lidB} ${lidC} ${lidD}L${ew},${-eh * 3}L${-ew},${-eh * 3}Z`} transform={`translate(0,${r2(eh * 0.32)})`} fill={shade} opacity={0.22} />
          </g>
          <path d={`M${lidA}C${lidB} ${lidC} ${lidD}`} fill="none" stroke={ink} strokeWidth={0.45 + 0.7 * f.lashes} strokeLinecap="round" />
          <path d={`M${-ew * 0.92},${eh * 0.1}C${-ew * 0.45},${eh * 1.0} ${ew * 0.4},${eh * 1.0} ${ew * 0.95},${eh * 0.15}`} fill="none" stroke={ink} strokeOpacity={0.38} strokeWidth={0.3} />
          {lashes && <path d={lashes} fill="none" stroke={ink} strokeWidth={0.22} strokeLinecap="round" />}
          {lower && <path d={lower} fill="none" stroke={ink} strokeOpacity={0.6} strokeWidth={0.15} strokeLinecap="round" />}
        </g>
      </g>
    )
  })

  // Brows.
  const brows = ([-1, 1] as const).map((s) => {
    const [cx, cy] = at(g, s * ex, eyeY)
    const base = Math.min(-eh * 1.9, -(0.14 + 0.03 * f.eyeDepth) * g.Ht)
    const inner: [number, number] = [ew * 1.05, base + (f.browTilt * 0.035 + browMood - raise) * g.Ht]
    const outer: [number, number] = [-ew * (1.15 + 0.55 * f.browLength), base + (0.012 - raise) * g.Ht]
    const peak: [number, number] = [inner[0] + (outer[0] - inner[0]) * 0.62, Math.min(inner[1], outer[1]) - (0.008 + 0.05 * f.browArch) * g.Ht]
    const ti = 0.45 + 2.1 * f.brows
    const to = ti * 0.32
    const ctl = (y: number): string => `${r2(2 * peak[0] - (inner[0] + outer[0]) / 2)},${r2(y)}`
    const d = `M${r2(inner[0])},${r2(inner[1] - ti / 2)}Q${ctl(2 * peak[1] - (inner[1] + outer[1]) / 2 - (ti + to) / 4)} ${r2(outer[0])},${r2(outer[1] - to / 2)}L${r2(outer[0])},${r2(outer[1] + to / 2)}Q${ctl(2 * peak[1] - (inner[1] + outer[1]) / 2 + (ti + to) / 4)} ${r2(inner[0])},${r2(inner[1] + ti / 2)}Z`
    const hairs = fine
      ? Array.from({ length: 22 }, (_, i) => {
          const t = i / 21
          const x = inner[0] + (outer[0] - inner[0]) * t
          const yMid = (1 - t) * (1 - t) * inner[1] + 2 * (1 - t) * t * (2 * peak[1] - (inner[1] + outer[1]) / 2) + t * t * outer[1]
          const th = ti + (to - ti) * t
          const y = yMid + (noise(i, 7) - 0.5) * th * 0.8
          const len = th * (1.1 + noise(i, 9) * 0.6)
          return `M${r2(x)},${r2(y + len * 0.4)}l${r2(-len * (0.5 + 0.5 * t))},${r2(-len * 0.75)}`
        }).join('')
      : ''
    return (
      <g key={s} transform={`translate(${r2(cx)},${r2(cy)}) scale(${s === 1 ? -1 : 1},1)`} opacity={Math.min(1, 0.2 + f.brows * 1.1)}>
        <path d={d} fill={ink} fillOpacity={fine ? 0.55 : 0.85} />
        {hairs && <path d={hairs} fill="none" stroke={ink} strokeWidth={0.16} strokeOpacity={0.8} strokeLinecap="round" />}
      </g>
    )
  })

  // Nose.
  const tipY = eyeY + 0.2 + 0.14 * f.noseLength - 0.03 * f.noseTip
  const nw = (0.07 + 0.06 * f.noseWidth) * W
  const [, tY] = at(g, 0, tipY)
  const [, bY] = at(g, 0, eyeY + 0.03)
  const noseA = 0.3 + 0.6 * f.nose
  const nose = (
    <g>
      {[-1, 1].map((s) => (
        <path key={s} d={`M${r2(s * nw * 0.5)},${r2(tY + 0.35)}Q${r2(s * nw * 1.1)},${r2(tY + 0.1)} ${r2(s * nw * 0.95)},${r2(tY - 1.4)}`} fill="none" stroke={ink} strokeOpacity={0.12 + 0.28 * f.nose} strokeWidth={0.32} strokeLinecap="round" />
      ))}
      {[-1, 1].map((s) => (
        <ellipse key={s} cx={s * nw * 0.42} cy={tY + 0.3} rx={0.55 + 0.3 * f.noseWidth} ry={0.3} transform={`rotate(${s * 18} ${r2(s * nw * 0.42)} ${r2(tY + 0.3)})`} fill="#05060c" opacity={0.2 + 0.35 * f.nose} />
      ))}
      <path d={`M${r2(-nw * 0.3)},${r2(tY + 0.5)}Q0,${r2(tY + 1.4)} ${r2(nw * 0.3)},${r2(tY + 0.5)}`} fill="none" stroke={ink} strokeOpacity={0.25 * noseA} strokeWidth={0.3} />
      {fine && <line x1={0.4} y1={bY} x2={0.5} y2={tY - 1.6} stroke="white" strokeOpacity={f.noseBridge * 0.3 * (0.4 + f.contour)} strokeWidth={0.9} strokeLinecap="round" filter={`url(#${id}-glow)`} />}
      <circle cx={0.2} cy={tY - 1.2} r={1.4} fill="white" opacity={0.12 * (0.4 + f.contour)} filter={`url(#${id}-glow)`} />
    </g>
  )

  // Mouth.
  const mouthY = clamp(tipY + 0.15 + 0.04 * (1 - f.noseLength), 0.42, 0.68)
  const [, mY] = at(g, 0, mouthY)
  const mw = (0.15 + 0.11 * f.mouthWidth) * W
  const ut = (0.012 + 0.03 * f.lips) * g.Hb
  const lt = ut * (1 + 0.6 * f.lowerLip)
  const og = f.mouthOpen * 0.025 * g.Hb
  const cornerY = mY - sm * 0.035 * g.Hb
  const midY = mY + sm * 0.03 * g.Hb
  const peakY = mY - og / 2 - ut * 1.1
  const dipY = mY - og / 2 - ut * (1.1 - 0.5 * f.cupid)
  const bow = 0.065 * W
  const upper = `M${r2(-mw)},${r2(cornerY)}C${r2(-mw * 0.7)},${r2(cornerY - ut * 0.5)} ${r2(-mw * 0.45)},${r2(peakY)} ${r2(-bow)},${r2(peakY)}Q${r2(-bow * 0.4)},${r2(peakY)} 0,${r2(dipY)}Q${r2(bow * 0.4)},${r2(peakY)} ${r2(bow)},${r2(peakY)}C${r2(mw * 0.45)},${r2(peakY)} ${r2(mw * 0.7)},${r2(cornerY - ut * 0.5)} ${r2(mw)},${r2(cornerY)}Q0,${r2(midY - og / 2)} ${r2(-mw)},${r2(cornerY)}Z`
  const lowerLip = `M${r2(-mw)},${r2(cornerY)}Q0,${r2(midY + og / 2)} ${r2(mw)},${r2(cornerY)}C${r2(mw * 0.6)},${r2(mY + og / 2 + lt * 1.5 + sm * 0.01 * g.Hb)} ${r2(-mw * 0.6)},${r2(mY + og / 2 + lt * 1.5 + sm * 0.01 * g.Hb)} ${r2(-mw)},${r2(cornerY)}Z`
  const mouth = (
    <g>
      {og > 0.15 && <path d={`M${r2(-mw * 0.9)},${r2(cornerY)}Q0,${r2(midY - og / 2)} ${r2(mw * 0.9)},${r2(cornerY)}Q0,${r2(midY + og / 2)} ${r2(-mw * 0.9)},${r2(cornerY)}Z`} fill="#05060c" opacity={0.75} />}
      <path d={upper} fill={lip} opacity={0.5 + 0.4 * f.lips} />
      <path d={lowerLip} fill={lip} opacity={0.55 + 0.4 * f.lips} />
      <path d={`M${r2(-mw)},${r2(cornerY)}Q0,${r2(midY - og / 2)} ${r2(mw)},${r2(cornerY)}`} fill="none" stroke={ink} strokeOpacity={0.75} strokeWidth={0.5} strokeLinecap="round" />
      {fine && <ellipse cx={mw * 0.12} cy={mY + og / 2 + lt * 0.75} rx={mw * 0.28} ry={lt * 0.28} fill="white" opacity={0.22} filter={`url(#${id}-glow)`} />}
      {fine && f.cupid > 0.2 && (
        <g stroke={ink} strokeOpacity={0.1 + 0.12 * f.cupid * f.contour} strokeWidth={0.35}>
          <line x1={-bow * 0.5} y1={tY + 1.6} x2={-bow * 0.62} y2={peakY - 0.3} />
          <line x1={bow * 0.5} y1={tY + 1.6} x2={bow * 0.62} y2={peakY - 0.3} />
        </g>
      )}
      {f.dimples > 0.05 &&
        [-1, 1].map((s) => <path key={s} d={`M${r2(s * (mw + 1.3))},${r2(cornerY - 1.2)}q${r2(s * 0.7)},1 0,2.2`} fill="none" stroke={ink} strokeOpacity={f.dimples * (0.25 + 0.5 * Math.max(0, sm))} strokeWidth={0.35} strokeLinecap="round" />)}
    </g>
  )

  // Lines of character, freckles, a blush, tracery of light.
  const lines =
    f.lines > 0.04 ? (
      <g fill="none" stroke={ink} strokeLinecap="round" strokeWidth={0.32}>
        {[-1, 1].map((s) => (
          <path key={`n${s}`} d={`M${r2(s * (nw + 1.6))},${r2(tY - 1.5)}Q${r2(s * (mw + 2.6))},${r2((tY + mY) / 2 + 1)} ${r2(s * (mw + 1.6))},${r2(mY + 2.2)}`} strokeOpacity={f.lines * (0.25 + 0.2 * Math.max(0, sm))} />
        ))}
        {f.lines > 0.35 &&
          [-0.47, -0.58].map((y, i) => {
            const [, yy] = at(g, 0, y + 0.05 * (f.forehead - 0.5))
            return <path key={`f${i}`} d={`M${r2(-W * 0.35)},${r2(yy + 0.4)}Q0,${r2(yy - 0.9)} ${r2(W * 0.35)},${r2(yy + 0.4)}`} strokeOpacity={(f.lines - 0.3) * 0.35} />
          })}
        {[-1, 1].map((s) => {
          const [cx, cy] = at(g, s * (ex + 0.02), eyeY)
          const ox = cx + s * (ew + 1)
          return <path key={`c${s}`} d={`M${r2(ox)},${r2(cy - 1)}l${s * 1.6},-0.7M${r2(ox)},${r2(cy)}l${s * 1.8},0.1M${r2(ox)},${r2(cy + 1)}l${s * 1.5},0.8`} strokeOpacity={f.lines * 0.3} strokeWidth={0.22} />
        })}
      </g>
    ) : null
  const freckles =
    fine && f.freckles > 0.03 ? (
      <g fill={freckle}>
        {Array.from({ length: Math.round(f.freckles * 56) }, (_, i) => {
          const side = noise(i, 1) < 0.5 ? -1 : 1
          const x = side * (0.04 + 0.55 * noise(i, 2) ** 1.4)
          const y = eyeY + 0.12 + 0.17 * noise(i, 4) - 0.06 * Math.abs(x)
          const [px, py] = at(g, x, y)
          return <circle key={i} cx={px} cy={py} r={0.18 + 0.32 * noise(i, 6)} opacity={0.25 + 0.4 * noise(i, 8)} />
        })}
      </g>
    ) : null
  const tracery =
    f.marks > 0.03 ? (
      <g fill="none" stroke={light} strokeLinecap="round" strokeWidth={0.35} opacity={f.marks * 0.75} filter={`url(#${id}-glow)`}>
        {[-1, 1].map((s) => {
          const a = at(g, s * 0.72, -0.35)
          const b = at(g, s * 0.62, 0.15)
          const c = at(g, s * 0.36, 0.42)
          return <path key={s} d={`M${P(a)}Q${P(b)} ${P(c)}`} />
        })}
        <path d={`M${P(at(g, 0, -0.78))}L${P(at(g, 0, -0.5))}`} />
        <circle cx={0} cy={at(g, 0, -0.44)[1]} r={0.9} />
        <path d={`M${P(at(g, -0.12, 0.86))}Q${P(at(g, 0, 0.93))} ${P(at(g, 0.12, 0.86))}`} />
      </g>
    ) : null

  return (
    <g opacity={fa}>
      {/* light and shadow: the face's relief */}
      <g clipPath={`url(#${id}-head)`} filter={`url(#${id}-soft)`} opacity={0.35 + 0.65 * f.contour}>
        {[-1, 1].map((s) => {
          const [ecx, ecy] = at(g, s * ex, eyeY - 0.03)
          const [hx, hy] = at(g, s * 0.58, 0.34)
          const [cx, cy] = at(g, s * 0.55, 0.1)
          const [tx, ty] = at(g, s * 0.86, -0.25)
          return (
            <g key={s}>
              <ellipse cx={ecx} cy={ecy} rx={ew * 1.45} ry={eh * 2.3} fill={shade} opacity={0.16 + 0.4 * f.eyeDepth} />
              <ellipse cx={hx} cy={hy} rx={W * 0.2} ry={g.Hb * 0.06} transform={`rotate(${s * -22} ${r2(hx)} ${r2(hy)})`} fill={shade} opacity={0.05 + 0.28 * f.cheekHollow} />
              <ellipse cx={cx} cy={cy} rx={W * 0.2} ry={g.Hb * 0.06} fill="white" opacity={0.08 + 0.18 * f.cheeks} />
              <ellipse cx={tx} cy={ty} rx={W * 0.14} ry={g.Ht * 0.2} fill={shade} opacity={0.22} />
              <path d={`M${r2(s * nw * 0.5)},${r2(bY)}Q${r2(s * nw * 0.9)},${r2((bY + tY) / 2)} ${r2(s * nw * 1.05)},${r2(tY - 1)}`} fill="none" stroke={shade} strokeWidth={1.6} strokeOpacity={0.15 + 0.35 * f.nose} />
            </g>
          )
        })}
        <ellipse cx={0} cy={at(g, 0, -0.52)[1]} rx={W * 0.42} ry={g.Ht * 0.16} fill="white" opacity={0.14} />
        <ellipse cx={0} cy={mY + lt * 2.4} rx={mw * 0.55} ry={1.2} fill={shade} opacity={0.35} />
        <ellipse cx={0} cy={at(g, 0, 0.86)[1]} rx={W * 0.16} ry={g.Hb * 0.05} fill="white" opacity={0.12} />
        <ellipse cx={0} cy={at(g, 0, 1.06)[1]} rx={W * 0.9} ry={g.Hb * 0.14} fill={shade} opacity={0.3 + 0.2 * f.jaw} />
      </g>
      {f.blush > 0.03 && (
        <g fill={rose} filter={`url(#${id}-soft)`} opacity={f.blush * 0.55}>
          {[-1, 1].map((s) => {
            const [x, y] = at(g, s * 0.5, eyeY + 0.2)
            return <ellipse key={s} cx={x} cy={y} rx={W * 0.19} ry={g.Hb * 0.08} />
          })}
        </g>
      )}
      {freckles}
      {lines}
      {tracery}
      {nose}
      {mouth}
      {eyes}
      {brows}
    </g>
  )
}

/** A mark it placed on its face. */
function Detail({ d, g, id }: { d: FaceDetail; g: Geo; id: string }): React.JSX.Element {
  const [x, y] = at(g, d.x, d.y)
  const s = (0.04 + 0.16 * d.size) * g.W
  const lit = d.light >= 0.5
  const col = lit ? tone('--accent', 0.9, 0.09, d.hue) : tone('--accent', 0.22 + d.light * 0.5, 0.08, d.hue)
  const op = (0.4 + 0.6 * (lit ? d.light : 1 - d.light * 0.5)) * d.grown
  const stroke = { fill: 'none', stroke: col, strokeWidth: Math.max(0.2, s * 0.12), strokeLinecap: 'round' as const }
  let body: React.JSX.Element
  switch (d.kind) {
    case 'mole':
      body = <circle r={s * 0.22} fill={col} />
      break
    case 'freckles':
      body = (
        <g fill={col}>
          {Array.from({ length: 9 }, (_, i) => (
            <circle key={i} cx={(noise(i, 11) - 0.5) * s * 2} cy={(noise(i, 13) - 0.5) * s * 1.2} r={s * (0.06 + 0.06 * noise(i, 15))} />
          ))}
        </g>
      )
      break
    case 'scar':
      body = <path d={`M${-s},0L${-s * 0.4},${s * 0.08}L${s * 0.2},${-s * 0.06}L${s},${s * 0.05}M${-s * 0.6},${-s * 0.2}l0,${s * 0.4}M0,${-s * 0.2}l0,${s * 0.4}M${s * 0.6},${-s * 0.2}l0,${s * 0.4}`} {...stroke} strokeWidth={Math.max(0.2, s * 0.08)} />
      break
    case 'line':
      body = <path d={`M${-s * 1.3},0Q0,${-s * 0.3} ${s * 1.3},0`} {...stroke} />
      break
    case 'dot':
      body = <circle r={s * 0.32} fill={col} />
      break
    case 'star': {
      const pts = Array.from({ length: 10 }, (_, i) => {
        const r = i % 2 ? s * 0.42 : s
        const a = (i / 10) * TAU - Math.PI / 2
        return `${r2(Math.cos(a) * r)},${r2(Math.sin(a) * r)}`
      })
      body = <polygon points={pts.join(' ')} fill={col} />
      break
    }
    case 'crescent':
      body = <path d={`M0,${-s}A${s},${s} 0 1 0 0,${s}A${s * 0.75},${s * 0.85} 0 1 1 0,${-s}Z`} fill={col} />
      break
    case 'tear':
      body = <path d={`M0,${-s}C${s * 0.55},${-s * 0.1} ${s * 0.55},${s * 0.6} 0,${s * 0.6}C${-s * 0.55},${s * 0.6} ${-s * 0.55},${-s * 0.1} 0,${-s}Z`} fill={col} />
      break
    case 'stripe':
      body = <rect x={-s * 1.5} y={-s * 0.17} width={s * 3} height={s * 0.34} rx={s * 0.17} fill={col} />
      break
    case 'circuit':
      body = (
        <g>
          <path d={`M${-s * 1.2},${s * 0.4}H${-s * 0.3}L${s * 0.1},0H${s * 1.1}M${-s * 0.3},${s * 0.4}V${s * 0.9}`} {...stroke} strokeWidth={Math.max(0.18, s * 0.08)} strokeLinecap="butt" />
          <circle cx={s * 1.1} cy={0} r={s * 0.14} fill={col} />
          <circle cx={-s * 1.2} cy={s * 0.4} r={s * 0.14} fill={col} />
          <circle cx={-s * 0.3} cy={s * 0.9} r={s * 0.12} fill={col} />
        </g>
      )
      break
    case 'gem':
      body = (
        <g>
          <path d={`M0,${-s * 0.8}L${s * 0.6},0L0,${s * 0.8}L${-s * 0.6},0Z`} fill={col} />
          <path d={`M${-s * 0.6},0H${s * 0.6}M0,${-s * 0.8}L${-s * 0.2},0L0,${s * 0.8}M0,${-s * 0.8}L${s * 0.2},0`} fill="none" stroke="white" strokeOpacity={0.5} strokeWidth={Math.max(0.1, s * 0.04)} />
          <circle cx={-s * 0.15} cy={-s * 0.3} r={s * 0.08} fill="white" />
        </g>
      )
      break
    case 'stud':
      body = (
        <g>
          <circle r={s * 0.3} fill={col} />
          <circle cx={-s * 0.08} cy={-s * 0.1} r={s * 0.09} fill="white" opacity={0.8} />
        </g>
      )
      break
    case 'earring':
      body = (
        <g>
          <circle r={s * 0.22} fill={col} />
          <circle cy={s * 0.75} r={s * 0.45} {...stroke} strokeWidth={Math.max(0.2, s * 0.1)} />
        </g>
      )
      break
    case 'petal':
      body = <path d={`M0,${-s}Q${s * 0.6},0 0,${s}Q${-s * 0.6},0 0,${-s}Z`} fill={col} />
      break
    case 'spiral': {
      let p = ''
      for (let i = 0; i <= 40; i++) {
        const a = (i / 40) * TAU * 2.2
        const r = (i / 40) * s
        p += `${i ? 'L' : 'M'}${r2(Math.cos(a) * r)},${r2(Math.sin(a) * r)}`
      }
      body = <path d={p} {...stroke} strokeWidth={Math.max(0.18, s * 0.08)} />
      break
    }
    default:
      body = <circle r={s * 0.3} fill={col} />
  }
  return (
    <g transform={`translate(${r2(x)},${r2(y)}) rotate(${r2(d.angle)})`} opacity={op}>
      {lit && <g filter={`url(#${id}-glow)`} opacity={0.8}>{body}</g>}
      {body}
      <title>{d.what}</title>
    </g>
  )
}

/** Hair: the mass behind, and the cap with its fringe, parting, strands and shine in front. */
function hairOf(f: Form, g: Geo, fine: boolean): { back: string; cap: string; strands: string; backStrands: string; shine: string; part: [number, number] } {
  const vol = f.hairVolume
  const flow = f.hairFlow
  const len = f.hairLength
  // Behind: over the top and down the sides to its length.
  const A = Math.PI * (0.55 + 0.1 * vol)
  const exB = 1.06 + 0.13 * vol
  const arc: [number, number][] = []
  for (let i = 0; i <= 40; i++) {
    const a = -A + (i / 40) * 2 * A
    const [x, y] = headPt(f, g, a, exB + flow * 0.025 * Math.sin(a * 11))
    arc.push([x, y])
  }
  const [, yEnd] = at(g, 0, -0.1 + 1.65 * len)
  const xs = g.W * (0.98 + 0.25 * vol)
  const side = (from: [number, number], sgn: number): [number, number][] =>
    Array.from({ length: 6 }, (_, k) => {
      const t = (k + 1) / 6
      return [from[0] + (sgn * xs - from[0]) * t + flow * 1.2 * Math.sin(k * 1.7 + sgn), from[1] + (Math.max(yEnd, from[1]) - from[1]) * t]
    })
  const right = side(arc[arc.length - 1], 1)
  const bottom = Array.from({ length: 9 }, (_, k): [number, number] => {
    const t = (k + 1) / 10
    return [xs - 2 * xs * t, Math.max(yEnd, arc[0][1]) + flow * 2 * Math.sin(k * 2.1) + (len > 0.6 ? Math.sin(t * Math.PI) * 2 : 0)]
  })
  const left = side(arc[0], -1).reverse()
  const back = `M${[...arc, ...right, ...bottom, ...left].map(P).join('L')}Z`
  // The cap and its hairline.
  const A2 = Math.PI * (0.36 + 0.12 * vol + 0.06 * len)
  const exC = 1.025 + 0.06 * vol
  const cap: [number, number][] = []
  for (let i = 0; i <= 32; i++) cap.push(headPt(f, g, -A2 + (i / 32) * 2 * A2, exC))
  const capL = cap[0]
  const capR = cap[cap.length - 1]
  const hl0 = -0.62 - 0.1 * f.forehead
  const fy = hl0 + (-0.14 - hl0) * f.fringe
  const px = f.hairPart * 0.32
  const toFace = (yS: number): number => (yS + g.lift) / g.Ht
  const edge: [number, number][] = Array.from({ length: 17 }, (_, j) => {
    const t = j / 16
    const xS = capR[0] + (capL[0] - capR[0]) * t
    const xf = xS / g.W
    const tY = toFace(t < 0.5 ? capR[1] : capL[1])
    const span = Math.max(0.3, Math.abs((t < 0.5 ? capR[0] : capL[0]) / g.W))
    let yy = fy + (tY - fy) * Math.min(1, Math.abs(xf - px * 0.25) / span) ** (3.2 - 1.2 * f.fringe)
    if (f.fringe < 0.5) yy -= 0.025 * Math.exp(-(((xf - px) / 0.06) ** 2)) * (1 - 2 * f.fringe)
    yy += 0.025 * flow * Math.sin(j * 2.4) + (f.fringe > 0.4 && j > 0 && j < 16 ? 0.02 * f.fringe * flow * (j % 2 ? 1 : -1) : 0)
    return [xS, yy * g.Ht - g.lift]
  })
  const capPath = `M${[...cap, ...edge].map(P).join('L')}Z`
  const part = at(g, px, -1.02)
  let strands = ''
  let backStrands = ''
  if (fine) {
    const n = Math.round(18 + 22 * f.hair)
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1)
      const end = t < 0.5 ? cap[Math.round(t * 2 * (cap.length - 1) * 0.45)] : edge[Math.round((t - 0.5) * 2 * (edge.length - 1))]
      const mx = (part[0] + end[0]) / 2 + (noise(i, 21) - 0.5) * 4 * flow
      const my = (part[1] + end[1]) / 2 - 2 - noise(i, 23) * 2
      strands += `M${P(part)}Q${r2(mx)},${r2(my)} ${P(end)}`
    }
    if (len > 0.2)
      for (let i = 0; i < 14; i++) {
        const s = i % 2 ? 1 : -1
        const x0 = s * g.W * (0.8 + 0.12 * noise(i, 31))
        const y0 = at(g, 0, -0.35)[1]
        const x1 = s * xs * (0.75 + 0.2 * noise(i, 33))
        backStrands += `M${r2(x0)},${r2(y0)}Q${r2(x0 + s * 2 + Math.sin(i) * 3 * flow)},${r2((y0 + yEnd) / 2)} ${r2(x1)},${r2(yEnd - 1 - noise(i, 35) * 3)}`
      }
  }
  const shineArc: [number, number][] = []
  for (let i = 0; i <= 16; i++) shineArc.push(headPt(f, g, -A2 * 0.55 + (i / 16) * A2 * 1.1, exC * 0.9))
  return { back, cap: capPath, strands, backStrands, shine: `M${shineArc.map(P).join('L')}`, part }
}

export function MindForm({ form, valence = 0, arousal = 0.4, asleep, size = 132, off, detail }: { form?: Partial<Form>; valence?: number; arousal?: number; asleep?: boolean; size?: number; off?: boolean; detail?: boolean }): React.JSX.Element {
  const f = useMemo(() => fullForm(form), [form])
  const g = useMemo(() => geoOf(f), [f])
  const fine = detail ?? size >= 200
  const id = useId().replace(/:/g, '')
  const path = useRef<SVGPathElement>(null)
  const halo = useRef<SVGPathElement>(null)
  const clip = useRef<SVGPathElement>(null)
  const motes = useRef<SVGGElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const blink = useRef<(SVGGElement | null)[]>([])
  const gaze = useRef<(SVGGElement | null)[]>([])
  const rest = useDecorRest()
  // Its mood on top of who it is (rounded, so a small drift doesn't redraw the face).
  const v = Math.round(valence * 10) / 10
  const ar = Math.round(arousal * 10) / 10
  const warmth = clamp(f.warmth + 0.18 * v)
  const glow = clamp(f.glow * (asleep ? 0.5 : 1) + 0.12 * ar)
  const warm = Math.round(30 + warmth * 60)
  const skinPct = Math.round(f.skin * 100)
  const skinL = 0.34 + 0.5 * f.skinLight
  const skinTone = (dl: number, dc = 0): string => tone('--accent', skinL + dl, 0.045 + dc, f.skinHue - 8)
  const stops = [
    `color-mix(in oklab, color-mix(in oklab, var(--accent) ${warm}%, white), ${skinTone(0.12)} ${skinPct}%)`,
    `color-mix(in oklab, color-mix(in oklab, var(--accent) ${warm}%, var(--accent-2)), ${skinTone(0)} ${skinPct}%)`,
    `color-mix(in oklab, color-mix(in oklab, var(--accent-2) ${100 - Math.round(warmth * 40)}%, #1d2340), ${skinTone(-0.2, 0.01)} ${skinPct}%)`
  ]
  const hairA = smooth(0.3, 0.9, g.h) * f.hair
  const hair = useMemo(() => (hairA > 0.01 ? hairOf(f, g, fine) : null), [f, g, fine, hairA])
  const hairCol = tone('--accent-2', 0.16 + 0.62 * f.hairLight, 0.05 + 0.06 * f.hairLight, f.hairHue)
  const hairHi = tone('--accent-2', 0.32 + 0.6 * f.hairLight, 0.06, f.hairHue)
  const fa = smooth(0.25, 0.8, g.h)
  const seeds = useMemo(() => Array.from({ length: Math.round(f.motes) }, (_, i) => ({ a: (i * 2.399) % TAU, r: 0.25 + ((i * 0.618) % 0.55), s: 0.6 + ((i * 0.37) % 0.8) })), [f.motes])
  const mood = useMemo(() => ({ valence: v, arousal: ar, asleep: !!asleep }), [v, ar, asleep])
  const face = useMemo(() => <Face f={f} g={g} mood={mood} fine={fine} id={id} refs={{ blink, gaze }} />, [f, g, mood, fine, id])
  const open = asleep ? 0.06 : clamp(0.66 + 0.4 * ar, 0.4, 1)
  const eye = eyeGeo(f, g)
  const { ew, eh } = eye
  // Resting (nobody looking) never leaves its eyes caught mid-blink.
  useEffect(() => {
    if (rest || off) for (const b of blink.current) b?.setAttribute('transform', `scale(1,${open.toFixed(2)})`)
  }, [rest, off, open])
  useSlowLoop(
    svg,
    (t) => {
      const d = outline(f, g, t, asleep ? 0.3 : 0.6 + ar)
      path.current?.setAttribute('d', d)
      halo.current?.setAttribute('d', d)
      clip.current?.setAttribute('d', d)
      const m = motes.current
      if (m)
        for (let i = 0; i < m.children.length; i++) {
          const s = seeds[i]
          if (!s) continue
          const a = s.a + t * 0.00012 * s.s
          const k = 30 * (1 - 0.25 * g.h)
          ;(m.children[i] as SVGCircleElement).setAttribute('cx', (Math.cos(a) * s.r * k).toFixed(2))
          ;(m.children[i] as SVGCircleElement).setAttribute('cy', (Math.sin(a) * s.r * k * (1 + f.elong) - g.lift * g.h).toFixed(2))
        }
      if (fa > 0.05) {
        // A blink every few seconds (now and then two), and eyes that look around (the clock starts at 0: blinks end each cycle).
        const cyc = t % 5300
        const shut = !asleep && t > 0 && (cyc > 5150 || (Math.floor(t / 5300) % 4 === 1 && cyc > 4830 && cyc < 4970))
        const o = shut ? 0.08 : open
        for (const b of blink.current) b?.setAttribute('transform', `scale(1,${o.toFixed(2)})`)
        const dx = asleep ? 0 : Math.sin(t * 0.00027) * ew * 0.22 + Math.sin(t * 0.00071) * ew * 0.06
        const dy = asleep ? 0 : Math.sin(t * 0.00019) * eh * 0.12
        gaze.current.forEach((el, i) => el?.setAttribute('transform', `translate(${(i === 1 ? -dx : dx).toFixed(2)},${dy.toFixed(2)})`))
      }
    },
    asleep ? 8 : 15,
    !rest && !off
  )
  const d0 = outline(f, g, 0, 0)
  const sh = 0.5 + 0.5 * f.neck
  return (
    <svg ref={svg} viewBox="-60 -60 120 120" width={size} height={size} aria-hidden style={{ filter: `hue-rotate(${Math.round(f.hue)}deg) saturate(${off ? 0 : asleep ? 55 : 100}%)`, opacity: off ? 0.3 : 1, overflow: 'visible' }}>
      <defs>
        <radialGradient id={`${id}-body`} cx="38%" cy="32%" r="75%">
          <stop offset="0%" style={{ stopColor: stops[0] }} />
          <stop offset="55%" style={{ stopColor: stops[1] }} />
          <stop offset="100%" style={{ stopColor: stops[2] }} />
        </radialGradient>
        <radialGradient id={`${id}-core`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="white" stopOpacity={0.85 * f.core} />
          <stop offset="100%" stopColor="white" stopOpacity={0} />
        </radialGradient>
        <linearGradient id={`${id}-fade`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="white" stopOpacity={1} />
          <stop offset="100%" stopColor="white" stopOpacity={0} />
        </linearGradient>
        <mask id={`${id}-neckfade`} maskUnits="userSpaceOnUse" x={-60} y={-60} width={120} height={140}>
          <rect x={-60} y={g.Hb * 0.5 - g.lift} width={120} height={g.Hb * 1.2} fill={`url(#${id}-fade)`} />
        </mask>
        <filter id={`${id}-blur`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation={4 + glow * 10} />
        </filter>
        <filter id={`${id}-soft`} x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation={1.6} />
        </filter>
        <filter id={`${id}-glow`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation={0.8} />
        </filter>
        <clipPath id={`${id}-head`}>
          <path ref={clip} d={d0} />
        </clipPath>
        <clipPath id={`${id}-eye`}>
          <path d={eye.clip} />
        </clipPath>
      </defs>
      {/* Its glow */}
      <path ref={halo} d={d0} fill={`url(#${id}-body)`} opacity={0.25 + glow * 0.55} filter={`url(#${id}-blur)`} />
      {/* Rings around it */}
      {Array.from({ length: Math.round(f.rings) }, (_, i) => (
        <ellipse key={i} cx={0} cy={-g.lift * g.h} rx={48 + i * 6} ry={(14 + i * 4) * (1 + f.elong * 0.5)} fill="none" style={{ stroke: 'var(--accent-2)' }} strokeOpacity={0.35 - i * 0.08} strokeWidth={0.8} transform={`rotate(${-18 + i * 24})`} />
      ))}
      {/* Hair behind */}
      {hair && (
        <g opacity={hairA}>
          <path d={hair.back} fill={hairCol} />
          {hair.backStrands && <path d={hair.backStrands} fill="none" stroke={hairHi} strokeOpacity={0.3} strokeWidth={0.3} strokeLinecap="round" />}
        </g>
      )}
      {/* A neck and shoulders */}
      {f.neck > 0.03 && fa > 0.01 && (
        <g mask={`url(#${id}-neckfade)`} opacity={fa * f.neck}>
          <path
            d={`M${r2(-g.W * (0.27 + 0.06 * f.jaw))},${r2(g.Hb * 0.62 - g.lift)}L${r2(-g.W * 0.31)},${r2(g.Hb * 1.12 - g.lift)}Q${r2(-g.W * 0.45)},${r2(g.Hb * 1.25 - g.lift)} ${r2(-g.W * (0.9 + 0.5 * sh))},${r2(g.Hb * 1.36 - g.lift)}L${r2(-g.W * (1.1 + 0.5 * sh))},${r2(g.Hb * 1.7 - g.lift)}L${r2(g.W * (1.1 + 0.5 * sh))},${r2(g.Hb * 1.7 - g.lift)}L${r2(g.W * (0.9 + 0.5 * sh))},${r2(g.Hb * 1.36 - g.lift)}Q${r2(g.W * 0.45)},${r2(g.Hb * 1.25 - g.lift)} ${r2(g.W * 0.31)},${r2(g.Hb * 1.12 - g.lift)}L${r2(g.W * (0.27 + 0.06 * f.jaw))},${r2(g.Hb * 0.62 - g.lift)}Z`}
            fill={`url(#${id}-body)`}
          />
          <ellipse cx={0} cy={g.Hb * 0.86 - g.lift} rx={g.W * 0.34} ry={g.Hb * 0.12} fill="#04050b" opacity={0.3} filter={`url(#${id}-soft)`} />
        </g>
      )}
      {/* Ears */}
      {f.ears > 0.03 && fa > 0.01 &&
        [-1, 1].map((s) => {
          const y = 0.06
          const [ax, ay] = at(g, s * widthAt(f, y) * 0.96, y)
          const eh2 = (0.16 + 0.1 * f.earSize) * g.Hb
          const ew2 = (0.09 + 0.05 * f.earSize) * g.W
          const topY = -eh2 * (0.55 + 0.6 * f.earPoint)
          const topX = ew2 * (0.55 + 0.7 * f.earPoint)
          return (
            <g key={s} transform={`translate(${r2(ax)},${r2(ay)}) scale(${s},1)`} opacity={fa * f.ears}>
              <path d={`M-1,${r2(-eh2 * 0.42)}C${r2(topX * 0.5)},${r2(topY)} ${r2(topX)},${r2(topY)} ${r2(ew2 * 1.1)},${r2(-eh2 * 0.1)}C${r2(ew2 * 1.25)},${r2(eh2 * 0.3)} ${r2(ew2 * 0.6)},${r2(eh2 * 0.5)} ${r2(ew2 * 0.2)},${r2(eh2 * 0.52)}Q-0.5,${r2(eh2 * 0.5)} -1,${r2(eh2 * 0.35)}Z`} fill={`url(#${id}-body)`} />
              {fine && <path d={`M${r2(ew2 * 0.2)},${r2(-eh2 * 0.25)}C${r2(ew2 * 0.75)},${r2(-eh2 * 0.3)} ${r2(ew2 * 0.85)},${r2(eh2 * 0.15)} ${r2(ew2 * 0.4)},${r2(eh2 * 0.3)}`} fill="none" stroke="#04050b" strokeOpacity={0.3} strokeWidth={0.4} strokeLinecap="round" />}
            </g>
          )
        })}
      {/* Its body */}
      <path ref={path} d={d0} fill={`url(#${id}-body)`} stroke="white" strokeOpacity={0.12 + f.facets * 0.2} strokeWidth={0.6} strokeLinejoin={f.facets > 0.5 ? 'miter' : 'round'} />
      {/* The light at its centre (rising to its brow as it becomes a face; lighter when it's made of light) */}
      <circle cx={0} cy={-g.Ht * 0.42 * g.h - g.lift * g.h} r={(18 + f.core * 10) * (1 - 0.5 * g.h)} fill={`url(#${id}-core)`} opacity={1 - 0.5 * f.skin} />
      {face}
      {/* Marks it placed */}
      {f.details.length > 0 && (
        <g opacity={smooth(0.15, 0.6, g.h)}>
          {f.details.map((d) => (
            <Detail key={d.id} d={d} g={g} id={id} />
          ))}
        </g>
      )}
      {/* Hair in front */}
      {hair && (
        <g opacity={hairA}>
          <path d={hair.cap} fill={hairCol} />
          {hair.strands && <path d={hair.strands} fill="none" stroke={hairHi} strokeOpacity={0.35} strokeWidth={0.28} strokeLinecap="round" />}
          {fine && f.fringe < 0.85 && <line x1={hair.part[0]} y1={hair.part[1]} x2={hair.part[0] * 1.05} y2={hair.part[1] + g.Ht * 0.28} stroke="#04050b" strokeOpacity={0.35} strokeWidth={0.45} />}
          <path d={hair.shine} fill="none" stroke={hairHi} strokeOpacity={f.hairShine * 0.5} strokeWidth={2.4} strokeLinecap="round" filter={`url(#${id}-soft)`} />
        </g>
      )}
      {/* Specks of light drifting in it */}
      <g ref={motes} opacity={1 - 0.85 * g.h}>
        {seeds.map((m, i) => (
          <circle key={i} cx={Math.cos(m.a) * m.r * 30} cy={Math.sin(m.a) * m.r * 30} r={0.7 + m.s * 0.5} fill="white" opacity={0.55} />
        ))}
      </g>
    </svg>
  )
}
