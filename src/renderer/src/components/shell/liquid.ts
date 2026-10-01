// The "liquid tab" outline: a bar (a rounded rectangle; a pill when its corner radius is half its thickness) that
// swells out of one long edge around the current tab, the swelling joined to the edge by smooth concave fillets like
// a drop merging into it. Pure geometry → an SVG path string, so it can drive `clip-path: path()` / an SVG fill and an
// inner-shadow stroke from the same numbers, recomputed per animation frame.
//
// Coordinates: `u` runs along the bar, `v` across it (0 = the far edge, `thick` = the edge that swells). The swelling
// is a bell centred on `at` — a flat crown, convex at its shoulders and concave where it meets the edge (the profile
// (1 − t²)², which leaves the edge with zero slope) — reaching `depth` past the edge; `stretch` widens its crown while
// it travels (the liquid lag). Near the bar's rounded ends it tapers into the end cap.

export interface LiquidBar {
  /** The bar's thickness (across) and corner radius (≤ thick / 2). */
  thick: number
  round: number
  /** Where the bar starts and ends along its length. */
  start: number
  end: number
  /** Centre of the swelling along the bar and how far it reaches past the edge (0 = none). */
  at: number
  depth: number
  /** Half-length of the fall from crown to edge (the shoulder, fillet included). */
  radius: number
  /** Half-length of the flat crown (default: a fifth of `radius`); `stretch` is added while travelling. */
  crown?: number
  stretch: number
}

/**
 * Which way the bar lies and which edge swells. `x0` / `y0` place the bar's far edge (v = 0):
 * - right: vertical bar, x = x0 + v (swells towards +x)    - left: vertical bar, x = x0 − v (swells towards −x)
 * - top: horizontal bar, y = y0 − v (swells towards −y)    - bottom: horizontal bar, y = y0 + v (swells towards +y)
 */
export type LiquidSide = { side: 'right' | 'left'; x0: number } | { side: 'top' | 'bottom'; y0: number }

const r1 = (n: number): number => Math.round(n * 10) / 10

export function liquidPath(bar: LiquidBar, place: LiquidSide): string {
  const { thick, start, end } = bar
  const len = end - start
  if (len <= 0.5) return 'M0 0Z'
  const round = Math.min(bar.round, thick / 2, len / 2)
  const depth = Math.max(0, bar.depth)
  const crown = Math.max(0, (bar.crown ?? bar.radius * 0.2) + bar.stretch)
  const shoulder = Math.max(1, bar.radius)

  const inset = (u: number): number => {
    const d = Math.min(u - start, end - u)
    if (d >= round) return 0
    const t = round - d
    return round - Math.sqrt(Math.max(0, round * round - t * t))
  }
  const swell = (u: number): number => {
    if (depth <= 0) return 0
    const t = Math.max(0, Math.abs(u - bar.at) - crown) / shoulder
    if (t >= 1) return 0
    const bell = (1 - t * t) ** 2
    // Into the end caps it fades out, so the outline stays closed and round there.
    const d = Math.min(u - start, end - u)
    const e = round > 0 ? Math.min(1, d / round) : 1
    return depth * bell * e * e * (3 - 2 * e)
  }

  // Finer steps where the outline turns fast (the rounded ends), 2 px elsewhere.
  const us: number[] = []
  for (let u = start; u < end; ) {
    us.push(u)
    const d = Math.min(u - start, end - u)
    u += d < round ? Math.max(0.25, Math.min(2, d * 0.3)) : 2
  }
  us.push(end)

  const map = (u: number, v: number): string => {
    switch (place.side) {
      case 'right':
        return `${r1(place.x0 + v)} ${r1(u)}`
      case 'left':
        return `${r1(place.x0 - v)} ${r1(u)}`
      case 'top':
        return `${r1(u)} ${r1(place.y0 - v)}`
      case 'bottom':
        return `${r1(u)} ${r1(place.y0 + v)}`
    }
  }

  const hi: string[] = []
  const lo: string[] = []
  for (const u of us) {
    const i = inset(u)
    hi.push(map(u, thick - i + swell(u)))
    lo.push(map(u, i))
  }
  lo.reverse()
  return `M${hi.join('L')}L${lo.join('L')}Z`
}
