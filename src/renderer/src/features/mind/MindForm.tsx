// How it looks: its self-image drawn (`@shared/mind/self-image Form`). The newborn orb, or what it has grown into —
// soft lobes around its outline, taller than wide, smooth or crystalline, warm or cool, a turn of the theme's colours,
// its glow and the light at its centre, rings, specks of light drifting in it. Its mood colours it moment to moment
// (warmer when glad, dimmer when low, slower and dim asleep). Breathes on the slow clock (`lib/slow-loops`) and rests
// while nobody's looking.
import { useId, useMemo, useRef } from 'react'
import type { Form } from '@shared/mind/self-image'
import { ORB } from '@shared/mind/self-image'
import { useSlowLoop } from '@/lib/slow-loops'
import { useDecorRest } from '@/lib/idle'

const N = 120

/** The outline at a moment: the form's polar shape, breathing. */
function outline(f: Form, t: number, breathe: number): string {
  const lo = Math.floor(f.lobes)
  const hi = Math.ceil(f.lobes)
  const frac = f.lobes - lo
  const phase = t * 0.00018
  // Crystalline: radii pulled toward a polygon of K vertices.
  const k = Math.max(5, Math.round(14 - 8 * f.facets))
  const pts: string[] = []
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2
    const bump = f.depth * ((1 - frac) * Math.sin(lo * a + phase * 1.3) + frac * Math.sin(hi * a + phase * 1.3))
    let r = 1 + bump + breathe * Math.sin(phase * 4 + a * 2) * 0.012
    if (f.facets > 0.02) {
      const seg = (Math.PI * 2) / k
      const into = ((a % seg) + seg) % seg
      const poly = Math.cos(seg / 2) / Math.cos(into - seg / 2)
      r = r * (1 - f.facets * 0.6) + r * poly * f.facets * 0.6
    }
    const x = Math.cos(a - Math.PI / 2) * r * (1 - f.elong * 0.3)
    const y = Math.sin(a - Math.PI / 2) * r * (1 + f.elong)
    pts.push(`${(x * 38).toFixed(2)},${(y * 38).toFixed(2)}`)
  }
  return `M${pts.join('L')}Z`
}

export function MindForm({ form, valence = 0, arousal = 0.4, asleep, size = 132, off }: { form?: Form; valence?: number; arousal?: number; asleep?: boolean; size?: number; off?: boolean }): React.JSX.Element {
  const f = form ?? ORB
  const id = useId().replace(/:/g, '')
  const path = useRef<SVGPathElement>(null)
  const halo = useRef<SVGPathElement>(null)
  const motes = useRef<SVGGElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const rest = useDecorRest()
  // Its mood on top of who it is.
  const warmth = Math.max(0, Math.min(1, f.warmth + 0.18 * valence))
  const glow = Math.max(0, Math.min(1, f.glow * (asleep ? 0.5 : 1) + 0.12 * arousal))
  const warm = Math.round(30 + warmth * 60)
  const seeds = useMemo(() => Array.from({ length: Math.round(f.motes) }, (_, i) => ({ a: (i * 2.399) % (Math.PI * 2), r: 0.25 + ((i * 0.618) % 0.55), s: 0.6 + ((i * 0.37) % 0.8) })), [f.motes])
  useSlowLoop(
    svg,
    (t) => {
      const d = outline(f, t, asleep ? 0.3 : 0.6 + arousal)
      path.current?.setAttribute('d', d)
      halo.current?.setAttribute('d', d)
      const g = motes.current
      if (g)
        for (let i = 0; i < g.children.length; i++) {
          const m = seeds[i]
          if (!m) continue
          const a = m.a + t * 0.00012 * m.s
          ;(g.children[i] as SVGCircleElement).setAttribute('cx', (Math.cos(a) * m.r * 30).toFixed(2))
          ;(g.children[i] as SVGCircleElement).setAttribute('cy', (Math.sin(a) * m.r * 30 * (1 + f.elong)).toFixed(2))
        }
    },
    asleep ? 8 : 15,
    !rest && !off
  )
  const d0 = outline(f, 0, 0)
  return (
    <svg ref={svg} viewBox="-60 -60 120 120" width={size} height={size} aria-hidden style={{ filter: `hue-rotate(${Math.round(f.hue)}deg) saturate(${off ? 0 : asleep ? 55 : 100}%)`, opacity: off ? 0.3 : 1, overflow: 'visible' }}>
      <defs>
        <radialGradient id={`${id}-body`} cx="38%" cy="32%" r="75%">
          <stop offset="0%" style={{ stopColor: `color-mix(in oklab, var(--accent) ${warm}%, white)` }} />
          <stop offset="55%" style={{ stopColor: `color-mix(in oklab, var(--accent) ${warm}%, var(--accent-2))` }} />
          <stop offset="100%" style={{ stopColor: `color-mix(in oklab, var(--accent-2) ${100 - Math.round(warmth * 40)}%, #1d2340)` }} />
        </radialGradient>
        <radialGradient id={`${id}-core`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="white" stopOpacity={0.85 * f.core} />
          <stop offset="100%" stopColor="white" stopOpacity={0} />
        </radialGradient>
        <filter id={`${id}-blur`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation={4 + glow * 10} />
        </filter>
      </defs>
      {/* Its glow */}
      <path ref={halo} d={d0} fill={`url(#${id}-body)`} opacity={0.25 + glow * 0.55} filter={`url(#${id}-blur)`} />
      {/* Rings around it */}
      {Array.from({ length: Math.round(f.rings) }, (_, i) => (
        <ellipse key={i} cx={0} cy={0} rx={48 + i * 6} ry={(14 + i * 4) * (1 + f.elong * 0.5)} fill="none" style={{ stroke: 'var(--accent-2)' }} strokeOpacity={0.35 - i * 0.08} strokeWidth={0.8} transform={`rotate(${-18 + i * 24})`} />
      ))}
      {/* Its body */}
      <path ref={path} d={d0} fill={`url(#${id}-body)`} stroke="white" strokeOpacity={0.12 + f.facets * 0.2} strokeWidth={0.6} strokeLinejoin={f.facets > 0.5 ? 'miter' : 'round'} />
      {/* The light at its centre */}
      <circle cx={0} cy={0} r={18 + f.core * 10} fill={`url(#${id}-core)`} />
      {/* Specks of light drifting in it */}
      <g ref={motes}>
        {seeds.map((m, i) => (
          <circle key={i} cx={Math.cos(m.a) * m.r * 30} cy={Math.sin(m.a) * m.r * 30} r={0.7 + m.s * 0.5} fill="white" opacity={0.55} />
        ))}
      </g>
    </svg>
  )
}
