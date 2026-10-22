// The running unicorn: Stitch's mark as chunky pixel art, galloping in place — the effort slider's Ultra / Ultracode
// stop. It re-imagines the user's reference (Claude's Ultracode row, where a pixel crab strums a guitar and every strum
// sends a pixel-grid wave across the row): here the unicorn wears the logo's holographic foil (`shell/logo.tsx`
// HoloDefs — pearl with the live accents' bands drifting diagonally across its pixels, a white sheen crossing at
// another angle and pace, shading towards the lower left, a lit edge; mane and tail in the accent gradient, violet →
// peach → pink in the default theme), runs on a deep accent track with a glow behind it, and every stride's hoof strike
// sends a wave of grid cells sweeping left across the track (stepped columns, brightest near the unicorn, fading as it
// travels) and kicks up foil stardust that drifts back and fades.
//
// One canvas and one requestAnimationFrame loop, only while it's on screen; it rests on a still frame while the window
// is idle (`lib/idle`), off screen or with reduced motion. Pixels are whole device pixels (crisp at any DPR). Colours
// come from the theme tokens, read through a probe element, and are read again when the theme changes.
// `UnicornGlyph` = the same unicorn, still and tiny (the effort pill).
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useIsPresent, useReducedMotion } from 'motion/react'
import { cn } from '@/lib/utils'
import { useDecorRest } from '@/lib/idle'

// ─── The sprite ──────────────────────────────────────────────────────────────

/** Sprite size in cells (a row of headroom on top, so the horn clears on the up-bob). */
const W = 26
const H = 19

/** Cell kinds. */
const BODY = 1
const FAR = 2 // the far legs, in shade
const MANE = 3
const HORN = 4
const EYE = 5
const HOOF = 6
const TAIL = 7
const NOSE = 8
const FAR_HOOF = 9

// Torso, neck and head at rest: B body, E eye, H horn, N nostril (rows from y 1).
const BODY_ROWS = [
  '.......................H..',
  '......................H...',
  '.................B...H....',
  '.................BBBH.....',
  '................BBBBBB....',
  '................BBBEBBB...',
  '...............BBBBBBBBB..',
  '..............BBBB...BBBN.',
  '.............BBBB.........',
  '......BBBBBBBBBBB.........',
  '.....BBBBBBBBBBBBB........',
  '.....BBBBBBBBBBBBB........',
  '......BBBBBBBBBBB.........'
]

// The mane flowing back from the poll along the neck — its strands trail differently from frame to frame.
const MANES = [
  ['', '', '', '................M', '...............MM', '.............MMMM', '...........MMMMM', '..........M.MMM', '.........M..MM'],
  ['', '', '', '................M', '..............MMM', '............MMMMM', '...........MMMMM', '.........MM.MMM', '..........M.MM'],
  ['', '', '', '...............MM', '.............MMMM', '...........MMMMMM', '..........MM.MMM', '.............MM', '...........MMM']
]

// The tail from the rump, three ways it flows.
const TAILS = [
  ['', '', '', '', '', '', '', '', '..TTTT', '.TTTTTT', 'TT..TT', 'T'],
  ['', '', '', '', '', '', '', '', '...TTT', '.TTTTTT', 'TTT.T', 'T', 'T'],
  ['', '', '', '', '', '', '', '...TT', '.TTTTTT', 'TT.TT', 'T']
]

type Pt = [number, number]
/** One frame of the gallop: the body's bob, which mane / tail, and each leg as shoulder (hip) → knee (hock) → hoof. */
interface Pose {
  dy: number
  mane: number
  tail: number
  /** far fore, far hind, near fore, near hind */
  legs: [Pt[], Pt[], Pt[], Pt[]]
}

// The gallop, six frames: stretched out → the forelegs land → support as the hinds swing under → gathered → the hinds
// land → they push off as the forelegs reach — and round again. Ground = row 18.
const POSES: Pose[] = [
  { dy: -1, mane: 0, tail: 0, legs: [[[15, 12], [18, 14], [21, 15]], [[7, 12], [4, 14], [1, 16]], [[16, 12], [19, 15], [22, 16]], [[8, 12], [5, 15], [2, 17]]] },
  { dy: 0, mane: 1, tail: 1, legs: [[[15, 13], [18, 15], [20, 16]], [[7, 13], [5, 15], [3, 17]], [[16, 13], [17, 16], [17, 18]], [[8, 13], [7, 16], [6, 18]]] },
  { dy: 1, mane: 2, tail: 2, legs: [[[15, 14], [15, 16], [15, 18]], [[7, 14], [8, 16], [10, 17]], [[16, 14], [15, 16], [13, 18]], [[8, 14], [10, 16], [11, 17]]] },
  { dy: -1, mane: 0, tail: 0, legs: [[[15, 12], [16, 14], [14, 15]], [[7, 12], [9, 14], [11, 15]], [[16, 12], [17, 14], [15, 16]], [[8, 12], [10, 15], [12, 16]]] },
  { dy: 0, mane: 1, tail: 1, legs: [[[15, 13], [17, 14], [19, 14]], [[7, 13], [8, 16], [9, 18]], [[16, 13], [18, 15], [20, 15]], [[8, 13], [8, 16], [7, 18]]] },
  { dy: 0, mane: 2, tail: 2, legs: [[[15, 13], [18, 14], [21, 14]], [[7, 13], [5, 16], [4, 18]], [[16, 13], [19, 14], [22, 14]], [[8, 13], [6, 16], [5, 18]]] }
]
const GROUND = H - 1
/** The frame whose forelegs land: each stride's wave starts there. */
const WAVE_FRAME = 1
/** One frame of the gallop (s): a stride ≈ 0.6 s, the reference's strum pace. */
const FRAME_S = 0.1

interface Frame {
  /** Cell kinds, W × H. */
  cells: Uint8Array
  /** Cells that get the lit edge (an empty cell above or to the right). */
  edge: Uint8Array
  /** Empty cells next to the silhouette (the dark outline that lifts it off the track). */
  outline: Uint8Array
  dy: number
  /** Hooves that touch down in this frame (they kick up stardust). */
  strikes: Pt[]
}

function buildFrames(): Frame[] {
  const frames = POSES.map((p): Frame => {
    const cells = new Uint8Array(W * H)
    const put = (x: number, y: number, k: number): void => {
      if (x >= 0 && x < W && y >= 0 && y < H) cells[y * W + x] = k
    }
    const line = ([x0, y0]: Pt, [x1, y1]: Pt, k: number, thick: boolean): void => {
      const dx = Math.abs(x1 - x0)
      const dy = Math.abs(y1 - y0)
      const sx = x0 < x1 ? 1 : -1
      const sy = y0 < y1 ? 1 : -1
      let err = dx - dy
      let x = x0
      let y = y0
      for (;;) {
        put(x, y, k)
        if (thick) dx > dy ? put(x, y + 1, k) : put(x + 1, y, k)
        if (x === x1 && y === y1) break
        const e2 = 2 * err
        if (e2 > -dy) {
          err -= dy
          x += sx
        }
        if (e2 < dx) {
          err += dx
          y += sy
        }
      }
    }
    const stamp = (rows: string[], dy: number, map: Record<string, number>): void =>
      rows.forEach((r, y) => {
        for (let x = 0; x < r.length; x++) if (map[r[x]]) put(x, y + dy + 1, map[r[x]])
      })
    const leg = (pts: Pt[], k: number, hoof: number): void => {
      line(pts[0], pts[1], k, true)
      line(pts[1], pts[2], k, false)
      put(pts[2][0], pts[2][1], hoof)
    }
    const [ff, fh, nf, nh] = p.legs
    leg(ff, FAR, FAR_HOOF)
    leg(fh, FAR, FAR_HOOF)
    stamp(TAILS[p.tail], p.dy, { T: TAIL })
    stamp(BODY_ROWS, p.dy, { B: BODY, E: EYE, H: HORN, N: NOSE })
    stamp(MANES[p.mane], p.dy, { M: MANE })
    leg(nf, BODY, HOOF)
    leg(nh, BODY, HOOF)
    const at = (x: number, y: number): number => (x >= 0 && x < W && y >= 0 && y < H ? cells[y * W + x] : 0)
    const edge = new Uint8Array(W * H)
    const outline = new Uint8Array(W * H)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const k = at(x, y)
        if (k === BODY && (!at(x, y - 1) || !at(x + 1, y))) edge[y * W + x] = 1
        if (!k && (at(x - 1, y) || at(x + 1, y) || at(x, y - 1) || at(x, y + 1))) outline[y * W + x] = 1
      }
    return { cells, edge, outline, dy: p.dy, strikes: [] }
  })
  // A hoof strikes in the frame it first rests on the ground.
  frames.forEach((f, i) => {
    const before = POSES[(i + POSES.length - 1) % POSES.length]
    POSES[i].legs.forEach((leg, l) => {
      const hoof = leg[2]
      if (hoof[1] === GROUND && before.legs[l][2][1] !== GROUND) f.strikes.push(hoof)
    })
  })
  return frames
}

let frameCache: Frame[] | undefined
const framesOf = (): Frame[] => (frameCache ??= buildFrames())

// ─── The foil (colours from the theme) ───────────────────────────────────────

type RGB = [number, number, number]

interface Foil {
  /** The body's pearl and accent bands, as the logo's (a little paler, so the mane carries the colour). */
  bands: [number, RGB][]
  shade: RGB
  /** The far legs' tint (cooler and darker than the near side). */
  far: RGB
  /** Head → tail tip. */
  mane: RGB[]
  horn: RGB
  eye: RGB
  nose: RGB
  hoof: RGB
  farHoof: RGB
  outline: RGB
  track: [RGB, RGB, RGB]
  glow: RGB
  /** Wave cells: far from the unicorn, near it. */
  wave: [RGB, RGB]
  dust: RGB[]
}

const MID = 'color-mix(in oklab, var(--accent) 50%, var(--accent-2))'
/** Pearl tinted toward a colour (the logo's own mix). */
const pearl = (color: string, pct: number): string => `color-mix(in oklab, oklch(from ${color} l calc(c * 1.25) h) ${pct}%, #f6f3f8)`
const lift = (color: string, pct: number): string => `color-mix(in oklab, ${color} ${pct}%, #fff)`
/** The logo's pink at the mane's tip: the accent turned a little (MeshArt-style, within 25°). */
const PINK = 'oklch(from var(--accent) calc(l - 0.03) calc(c * 1.1) calc(h - 22))'

const FOIL_CSS = {
  bands: [
    [0, pearl('var(--accent)', 22)],
    [0.17, pearl('var(--accent)', 56)],
    [0.33, pearl(MID, 30)],
    [0.5, pearl('var(--accent-2)', 60)],
    [0.67, pearl(MID, 42)],
    [0.83, pearl('var(--accent)', 40)],
    [1, pearl('var(--accent)', 22)]
  ] as [number, string][],
  shade: 'color-mix(in oklab, var(--accent-2) 35%, #000)',
  far: 'color-mix(in oklab, var(--accent-2) 55%, #3b3150)',
  mane: [lift('var(--accent-2)', 86), lift(MID, 88), lift('var(--accent)', 92), PINK],
  horn: pearl('var(--accent)', 16),
  eye: 'color-mix(in oklab, var(--accent-2) 24%, #140f1c)',
  nose: 'color-mix(in oklab, var(--accent-2) 40%, #4a3f58)',
  hoof: 'color-mix(in oklab, var(--accent-2) 55%, #3a3046)',
  farHoof: 'color-mix(in oklab, var(--accent-2) 40%, #221b2c)',
  outline: 'color-mix(in oklab, var(--accent-2) 30%, #0b0810)',
  track: ['color-mix(in oklab, var(--accent-2) 16%, #07060b)', 'color-mix(in oklab, var(--accent-2) 36%, #0a0812)', `color-mix(in oklab, color-mix(in oklab, var(--accent-2) 85%, var(--accent)) 62%, #100c1a)`],
  glow: lift('var(--accent-2)', 88),
  wave: ['color-mix(in oklab, var(--accent-2) 44%, #f2eefa)', `color-mix(in oklab, color-mix(in oklab, var(--accent-2) 70%, var(--accent)) 28%, #fbf9ff)`],
  dust: [pearl('var(--accent)', 75), pearl('var(--accent-2)', 75), pearl(MID, 60), '#ffffff', PINK]
}

/** The default theme's colours, for a parse that fails. */
const FALLBACK: RGB = [200, 190, 235]

/** CSS colours (custom properties, color-mix, relative colours) as RGB: resolved on a probe, read back from a 1×1 canvas. */
function resolveColors(list: string[]): RGB[] {
  const probe = document.createElement('span')
  probe.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden;pointer-events:none'
  document.body.appendChild(probe)
  const c = document.createElement('canvas')
  c.width = c.height = 1
  const x = c.getContext('2d', { willReadFrequently: true })
  try {
    return list.map((css): RGB => {
      probe.style.color = ''
      probe.style.color = css
      if (!x || !probe.style.color) return FALLBACK
      x.clearRect(0, 0, 1, 1)
      x.fillStyle = '#000'
      x.fillStyle = getComputedStyle(probe).color
      x.fillRect(0, 0, 1, 1)
      const d = x.getImageData(0, 0, 1, 1).data
      return [d[0], d[1], d[2]]
    })
  } catch {
    return list.map(() => FALLBACK)
  } finally {
    probe.remove()
  }
}

function readFoil(): Foil {
  const f = FOIL_CSS
  const flat = [...f.bands.map((b) => b[1]), f.shade, f.far, ...f.mane, f.horn, f.eye, f.nose, f.hoof, f.farHoof, f.outline, ...f.track, f.glow, ...f.wave, ...f.dust]
  const rgb = resolveColors(flat)
  let i = 0
  const take = (): RGB => rgb[i++]
  return {
    bands: f.bands.map((b) => [b[0], take()]),
    shade: take(),
    far: take(),
    mane: f.mane.map(take),
    horn: take(),
    eye: take(),
    nose: take(),
    hoof: take(),
    farHoof: take(),
    outline: take(),
    track: [take(), take(), take()],
    glow: take(),
    wave: [take(), take()],
    dust: f.dust.map(take)
  }
}

// One palette for every unicorn on screen, read again when the accents change (applyTheme writes the tokens on <html>,
// where other things write their own variables too — only a new accent counts).
let foilCache: Foil | undefined
let foilKey = ''
const foilListeners = new Set<() => void>()
let watching = false

const accentsNow = (): string => {
  const s = getComputedStyle(document.documentElement)
  return `${s.getPropertyValue('--accent').trim()}|${s.getPropertyValue('--accent-2').trim()}`
}

function foilNow(): Foil {
  if (!watching && typeof MutationObserver !== 'undefined') {
    watching = true
    let timer = 0
    new MutationObserver(() => {
      clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (!foilListeners.size && !foilCache) return
        if (accentsNow() === foilKey) return
        foilCache = undefined
        foilListeners.forEach((fn) => fn())
      }, 120)
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] })
  }
  if (!foilCache) {
    foilKey = accentsNow()
    foilCache = readFoil()
  }
  return foilCache
}

function onFoil(fn: () => void): () => void {
  foilListeners.add(fn)
  return () => foilListeners.delete(fn)
}

// ─── Colour maths ────────────────────────────────────────────────────────────

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)
const frac = (v: number): number => v - Math.floor(v)
const mix = (a: RGB, b: RGB, f: number): RGB => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]
const WHITE: RGB = [255, 255, 255]
const css = (c: RGB, a = 1): string => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a.toFixed(3)})`

/** Seeded random (stable per cell, so dissolves and ragged fronts don't reshuffle every frame). */
function rand(i: number): number {
  const s = Math.sin(i * 12.9898 + 78.233) * 43758.5453
  return s - Math.floor(s)
}

function sample(stops: [number, RGB][], u: number): RGB {
  for (let i = 1; i < stops.length; i++) {
    const [b, cb] = stops[i]
    if (u <= b) {
      const [a, ca] = stops[i - 1]
      return mix(ca, cb, (u - a) / Math.max(1e-6, b - a))
    }
  }
  return stops[stops.length - 1][1]
}

function sampleEven(list: RGB[], f: number): RGB {
  const x = clamp01(f) * (list.length - 1)
  const i = Math.min(list.length - 2, Math.floor(x))
  return mix(list[i], list[i + 1], x - i)
}

// The logo's gradients, in sprite cells: bands along (1.15 W, 0.55 H) drifting one period every 7 s, the sheen along
// (0.8 W, −H) every 4.6 s, the shading a radial from (0.25 W, 1.02 H).
const BAND = [W * 1.15, H * 0.55]
const BAND_L2 = BAND[0] ** 2 + BAND[1] ** 2
const SHEEN = [W * 0.8, -H]
const SHEEN_L2 = SHEEN[0] ** 2 + SHEEN[1] ** 2

/** A body pixel in foil at time t (s). `y` is in body space (the bob taken out), so the bands ride with the body. */
function foilAt(foil: Foil, x: number, y: number, t: number, lit: boolean): RGB {
  const px = x + 0.5
  const py = y + 0.5
  let c = sample(foil.bands, frac((px * BAND[0] + py * BAND[1]) / BAND_L2 - t / 7))
  const s = frac((px * SHEEN[0] + (py - H) * SHEEN[1]) / SHEEN_L2 - t / 4.6)
  const sheen = Math.max(0, 1 - Math.abs(s - 0.5) / 0.12) * 0.42
  if (sheen > 0) c = [255 - (255 - c[0]) * (1 - sheen), 255 - (255 - c[1]) * (1 - sheen), 255 - (255 - c[2]) * (1 - sheen)]
  const r = Math.hypot(px - W * 0.25, py - H * 1.02) / (H * 0.85)
  if (r < 1) c = mix(c, foil.shade, 0.42 * (1 - r))
  return lit ? mix(c, WHITE, 0.28) : c
}

interface DrawOpts {
  frame: Frame
  /** Device px: the sprite's bottom-centre, and the size of a cell (a float while it pops; cells snap to pixels). */
  ax: number
  ay: number
  cell: number
  t: number
  alpha: number
  /** 0…1: the share of cells drawn (the pixel dissolve in / out). */
  shown: number
  outline: boolean
  /** The horn's glint (0…1 along the horn, from the base), or none. */
  glint?: number
}

/** The unicorn, cell by cell, in whole device pixels. */
function drawUnicorn(ctx: CanvasRenderingContext2D, foil: Foil, o: DrawOpts): void {
  const { frame, ax, ay, cell, t, alpha } = o
  const x0 = ax - (W / 2) * cell
  const y0 = ay - H * cell
  const rect = (x: number, y: number): [number, number, number, number] => {
    const l = Math.round(x0 + x * cell)
    const tp = Math.round(y0 + y * cell)
    return [l, tp, Math.round(x0 + (x + 1) * cell) - l, Math.round(y0 + (y + 1) * cell) - tp]
  }
  const keep = (i: number): boolean => o.shown >= 1 || rand(i * 3.1 + 11) < o.shown
  if (o.outline) {
    ctx.fillStyle = css(foil.outline, 0.55 * alpha)
    for (let i = 0; i < W * H; i++) if (frame.outline[i] && keep(i)) ctx.fillRect(...rect(i % W, (i / W) | 0))
  }
  const hornCells: number[] = []
  for (let i = 0; i < W * H; i++) {
    const k = frame.cells[i]
    if (!k || !keep(i)) continue
    const x = i % W
    const y = (i / W) | 0
    let c: RGB
    switch (k) {
      case BODY:
        c = foilAt(foil, x, y - frame.dy, t, !!frame.edge[i])
        break
      case FAR:
        c = mix(foilAt(foil, x, y - frame.dy, t, false), foil.far, 0.5)
        break
      case MANE:
      case TAIL: {
        // Head → tail tip along the accent gradient, with a shimmer running down the strands.
        c = sampleEven(foil.mane, (19 - x) / 19)
        const shimmer = Math.max(0, Math.sin(x * 0.9 - y * 0.5 + t * 7))
        c = mix(c, WHITE, 0.16 * shimmer * shimmer)
        break
      }
      case HORN:
        hornCells.push(i)
        c = foil.horn
        break
      case EYE:
        c = foil.eye
        break
      case NOSE:
        c = foil.nose
        break
      case HOOF:
        c = foil.hoof
        break
      default:
        c = foil.farHoof
    }
    ctx.fillStyle = css(c, alpha)
    ctx.fillRect(...rect(x, y))
  }
  // The glint runs up the horn and twinkles at its tip.
  if (o.glint !== undefined && hornCells.length) {
    hornCells.sort((a, b) => (a % W) - (b % W))
    const at = Math.min(hornCells.length - 1, Math.floor(o.glint * hornCells.length))
    const i = hornCells[at]
    const x = i % W
    const y = (i / W) | 0
    ctx.fillStyle = css(WHITE, alpha)
    ctx.fillRect(...rect(x, y))
    if (at === hornCells.length - 1) {
      ctx.fillStyle = css(WHITE, 0.55 * alpha)
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, -1], [0, 1]]) ctx.fillRect(...rect(x + dx, y + dy))
    }
  }
}

// ─── The track ───────────────────────────────────────────────────────────────

/** Seconds: the track's colour sweeps in from the right, the unicorn pops in and starts to run; leaving dissolves. */
const SWEEP = 0.42
const POP_AT = 0.08
const POP = 0.34
const RUN_AT = 0.3
const LEAVE = 0.36
/** A wave's pace (time constant of its front) and how long it shines. */
const WAVE_TAU = 0.42
const WAVE_LIFE = 0.8

interface Wave {
  born: number
  seed: number
  strength: number
}

interface Dust {
  x: number
  y: number
  vx: number
  vy: number
  born: number
  life: number
  seed: number
  big: boolean
}

function backOut(x: number): number {
  const c = 1.9
  const p = x - 1
  return 1 + (c + 1) * p * p * p + c * p * p
}

interface Track {
  setRest(rest: boolean): void
  leave(): void
  /** Chosen again while it was leaving (AnimatePresence brings the same element back): it comes back whole. */
  stay(): void
  dispose(): void
}

/**
 * The track painter on a canvas filling its parent: the deep accent gradient and its glow, the waves, the stardust and
 * the unicorn at the right end (`right` = CSS px between its right edge and the track's end).
 */
function runTrack(canvas: HTMLCanvasElement, right: number | undefined, rest0: boolean): Track {
  const ctx = canvas.getContext('2d')
  if (!ctx) return { setRest: () => {}, leave: () => {}, stay: () => {}, dispose: () => {} }
  const frames = framesOf()
  let foil = foilNow()
  let rest = rest0
  let visible = true
  let raf = 0
  let start = performance.now()
  let entered = false
  let leaveAt: number | undefined
  let lastPaint = 0
  let lastFrame = -1
  let waves: Wave[] = []
  let dust: Dust[] = []
  let waveSeed = 1
  let lastWave = -10
  // Geometry, in device px (`layout`).
  let dpr = 1
  let w = 0
  let h = 0
  let cell = 2
  let ax = 0
  let ay = 0
  let pitch = 5
  let gap = 1
  let rows = 1
  let cols = 1
  let gx0 = 0
  let gy0 = 0
  let origin = 0
  let bg: CanvasGradient | undefined
  let glow: CanvasGradient | undefined

  const layout = (): void => {
    dpr = window.devicePixelRatio || 1
    w = Math.max(1, Math.round(canvas.clientWidth * dpr))
    h = Math.max(1, Math.round(canvas.clientHeight * dpr))
    canvas.width = w
    canvas.height = h
    ctx.imageSmoothingEnabled = false
    cell = Math.max(1, Math.round((h * 0.8) / H))
    const ri = Math.round((right ?? canvas.clientHeight * 0.18) * dpr)
    ax = w - ri - (W / 2) * cell
    ay = Math.round((h + H * cell) / 2)
    pitch = Math.max(3, Math.round(h / 9))
    gap = Math.max(1, Math.round(dpr * 0.8))
    rows = Math.max(1, Math.floor(h / pitch))
    cols = Math.ceil(w / pitch)
    gx0 = w - cols * pitch
    gy0 = Math.floor((h - rows * pitch) / 2)
    // The wave starts under the unicorn's chest.
    origin = Math.floor((ax + 2 * cell - gx0) / pitch)
    bg = ctx.createLinearGradient(0, 0, w, 0)
    bg.addColorStop(0, css(foil.track[0]))
    bg.addColorStop(0.55, css(foil.track[1]))
    bg.addColorStop(1, css(foil.track[2]))
    const gcx = ax + cell * 2
    glow = ctx.createRadialGradient(gcx, h / 2, 0, gcx, h / 2, h * 2.4)
    glow.addColorStop(0, css(foil.glow, 0.55))
    glow.addColorStop(0.45, css(foil.glow, 0.18))
    glow.addColorStop(1, css(foil.glow, 0))
  }

  /** How bright the waves make grid cell (c, r) at time t. */
  const waveAt = (c: number, r: number, t: number): number => {
    const d = origin - c
    const dd = Math.abs(d)
    const span = origin + 6
    let v = 0
    for (const wv of waves) {
      const age = t - wv.born
      if (age < 0) continue
      // The strike's burst: the cells round the unicorn flash for a moment.
      v = Math.max(v, wv.strength * Math.exp(-age / 0.16) * Math.exp(-dd / 5))
      const amp = Math.exp(-age / WAVE_LIFE) * wv.strength
      if (amp < 0.02) continue
      // The front sweeps left (each row a little ahead or behind: a ragged, stepped edge); to the right it only has a
      // few columns to go.
      const reach = span * 1.12 * (1 - Math.exp(-age / WAVE_TAU)) - Math.floor(rand(r * 13 + wv.seed) * 3)
      const front = d < 0 ? Math.min(reach, 7) : reach
      if (dd > front) continue
      // Brightest at the front, dimmer behind it, in steps of three columns; fainter the further it has gone.
      const step = Math.floor((front - dd) / 3) * 3
      const prof = 0.1 + 0.9 * Math.exp(-step / 9)
      const fall = 1 - 0.6 * Math.min(1, dd / span)
      v = Math.max(v, amp * prof * fall)
    }
    return Math.min(1, v)
  }

  const spawnDust = (hoof: Pt, t: number, n: number): void => {
    const x0 = ax - (W / 2) * cell
    const y0 = ay - H * cell
    for (let i = 0; i < n; i++) {
      const s = waveSeed++ * 7.13
      dust.push({
        x: x0 + (hoof[0] + 0.5) * cell + (rand(s) - 0.5) * cell * 2,
        y: y0 + (hoof[1] + 0.2) * cell,
        vx: -(28 + rand(s + 1) * 90) * dpr,
        vy: -(18 + rand(s + 2) * 60) * dpr,
        born: t,
        life: 0.5 + rand(s + 3) * 0.55,
        seed: s,
        big: rand(s + 4) < 0.22
      })
    }
    if (dust.length > 48) dust = dust.slice(-48)
  }

  const paint = (now: number): void => {
    const still = rest
    const t = (now - start) / 1000
    const dt = Math.min(0.05, Math.max(0, (now - lastPaint) / 1000))
    lastPaint = now
    if (!still && t >= SWEEP + POP_AT + POP) entered = true
    const leave = leaveAt === undefined ? 0 : clamp01((now - leaveAt) / (LEAVE * 1000))
    const reveal = still || entered ? 1 : 1 - Math.pow(1 - clamp01(t / SWEEP), 3)
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, w, h)
    const fade = 1 - leave

    // The track, revealed from the right a row at a time (a ragged pixel edge), then its glow.
    const revealCol = cols - reveal * (cols + 4)
    const leftOf = (r: number): number => gx0 + Math.max(0, Math.ceil(revealCol + rand(r * 7 + 3) * 3)) * pitch
    ctx.globalAlpha = fade
    if (bg) ctx.fillStyle = bg
    for (let r = 0; r < rows; r++) {
      const top = r === 0 ? 0 : gy0 + r * pitch
      const bottom = r === rows - 1 ? h : gy0 + (r + 1) * pitch
      const left = reveal >= 1 ? 0 : Math.max(0, leftOf(r))
      ctx.fillRect(left, top, w - left, bottom - top)
    }
    if (glow) {
      const pulse = still ? 0 : Math.exp(-(t - lastWave) / 0.3)
      ctx.globalAlpha = fade * reveal * (0.78 + 0.22 * pulse)
      ctx.fillStyle = glow
      ctx.fillRect(0, 0, w, h)
    }
    ctx.globalAlpha = 1

    // The gallop: a new frame every FRAME_S once it runs; strikes kick up dust, the forelegs' landing sends a wave.
    const runT = t - RUN_AT
    let fi = 0
    if (!still && runT >= 0) {
      fi = Math.floor(runT / FRAME_S) % frames.length
      if (fi !== lastFrame) {
        lastFrame = fi
        const f = frames[fi]
        if (leaveAt === undefined) {
          for (const hoof of f.strikes) spawnDust(hoof, t, fi === WAVE_FRAME ? 4 : 2)
          if (fi === WAVE_FRAME) {
            waves.push({ born: t, seed: waveSeed++ * 17, strength: 0.85 + rand(waveSeed) * 0.15 })
            lastWave = t
          }
        }
      }
    }
    // The first wave goes out as the colour sweeps in.
    if (!still && !entered && !waves.length && t > 0.02) waves.push({ born: t, seed: waveSeed++ * 17, strength: 1 })
    waves = waves.filter((wv) => t - wv.born < WAVE_LIFE * 4.5)

    // Wave cells: square tiles with the grid's gaps between them, accent-tinted, warmer near the unicorn.
    if (!still && waves.length) {
      const size = pitch - gap
      for (let c = 0; c < cols; c++) {
        const x = gx0 + c * pitch
        if (x + size <= 0) continue
        const near = Math.exp(-Math.abs(origin - c) / 10)
        const tint = mix(foil.wave[0], foil.wave[1], near)
        for (let r = 0; r < rows; r++) {
          if (reveal < 1 && x < leftOf(r)) continue
          const v = waveAt(c, r, t)
          if (v < 0.03) continue
          if (leave > 0 && rand(c * 31 + r * 7919) < leave * 1.3) continue
          ctx.fillStyle = css(tint, Math.min(0.92, v * 0.85) * fade)
          ctx.fillRect(x + Math.floor(gap / 2), gy0 + r * pitch + Math.floor(gap / 2), size, size)
        }
      }
    }

    // Stardust: foil pixels kicked back by the hooves, cycling through the foil's colours as they fade.
    if (!still && dust.length) {
      const g = 150 * dpr
      dust = dust.filter((p) => t - p.born < p.life)
      for (const p of dust) {
        p.vy += g * dt
        p.vx *= 1 - 1.4 * dt
        p.x += p.vx * dt
        p.y += p.vy * dt
        const age = (t - p.born) / p.life
        const twinkle = 0.65 + 0.35 * Math.sin(age * 26 + p.seed)
        const a = Math.pow(1 - age, 1.2) * twinkle * fade
        const col = foil.dust[(Math.floor(p.seed) + Math.floor(t * 8)) % foil.dust.length]
        const s = Math.max(1, Math.round(cell * (p.big ? 1 : 0.75)))
        const x = Math.round(p.x)
        const y = Math.round(p.y)
        ctx.fillStyle = css(col, a)
        ctx.fillRect(x, y, s, s)
        if (p.big) {
          ctx.fillStyle = css(col, a * 0.55)
          ctx.fillRect(x - s, y, s, s)
          ctx.fillRect(x + s, y, s, s)
          ctx.fillRect(x, y - s, s, s)
          ctx.fillRect(x, y + s, s, s)
        }
      }
    }

    // The unicorn: pops in (scale with a little overshoot, cells dissolving in), runs, dissolves out when it leaves.
    const popT = clamp01((t - POP_AT) / POP)
    const scale = still || entered ? 1 : popT <= 0 ? 0 : 0.35 + 0.65 * backOut(popT)
    if (scale > 0) {
      const shownIn = still || entered ? 1 : clamp01((t - POP_AT) / (POP * 0.7))
      const glintT = frac((t + 1.2) / 2.6)
      drawUnicorn(ctx, foil, {
        frame: frames[still ? 0 : fi],
        ax,
        ay,
        cell: cell * scale,
        t: still ? 1.3 : t,
        alpha: fade,
        shown: Math.min(shownIn, 1 - leave * 1.25),
        outline: true,
        glint: !still && entered && glintT < 0.14 ? glintT / 0.14 : undefined
      })
    }
  }

  const tick = (now: number): void => {
    raf = 0
    paint(now)
    if (wantsFrames(now)) raf = requestAnimationFrame(tick)
  }
  const wantsFrames = (now: number): boolean => visible && !rest && (leaveAt === undefined || now - leaveAt < LEAVE * 1000)
  const wake = (): void => {
    const now = performance.now()
    if (wantsFrames(now)) {
      if (!raf) {
        lastPaint = now
        raf = requestAnimationFrame(tick)
      }
    } else {
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      // At rest: one still frame (standing mid-stride, the settled track, no waves).
      if (visible) paint(now)
    }
  }

  layout()
  const ro = new ResizeObserver(() => {
    layout()
    if (!raf) paint(performance.now())
  })
  ro.observe(canvas)
  const io = new IntersectionObserver((entries) => {
    visible = entries.some((e) => e.isIntersecting)
    wake()
  })
  io.observe(canvas)
  let mq: MediaQueryList | undefined
  const onDpr = (): void => {
    mq?.removeEventListener('change', onDpr)
    mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
    mq.addEventListener('change', onDpr)
    layout()
    if (!raf) paint(performance.now())
  }
  mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
  mq.addEventListener('change', onDpr)
  const offFoil = onFoil(() => {
    foil = foilNow()
    layout()
    if (!raf) paint(performance.now())
  })
  wake()

  return {
    setRest(next) {
      if (next === rest) return
      rest = next
      // Waking up: the entry has played (or plays now if it never did); nothing old is left flying.
      waves = []
      dust = []
      lastFrame = -1
      if (!next && entered) start = performance.now() - (SWEEP + POP_AT + POP) * 1000
      else if (!next) start = performance.now()
      wake()
    },
    leave() {
      if (leaveAt !== undefined) return
      leaveAt = performance.now()
      wake()
    },
    stay() {
      if (leaveAt === undefined) return
      leaveAt = undefined
      lastFrame = -1
      wake()
    },
    dispose() {
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      ro.disconnect()
      io.disconnect()
      mq?.removeEventListener('change', onDpr)
      offFoil()
    }
  }
}

/**
 * The Ultra track: fills its (positioned) parent. Mount it when the top stop is chosen — it sweeps in and the unicorn
 * pops in and runs; inside `AnimatePresence`, leaving dissolves it. `right` = CSS px between the unicorn's right edge
 * and the track's end (default: a fifth of the height, clear of a pill's rounded end).
 */
export function UnicornRun({ className, right }: { className?: string; right?: number }): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null)
  const track = useRef<Track | null>(null)
  const idle = useDecorRest()
  const reduced = !!useReducedMotion()
  const present = useIsPresent()
  const rest = idle || reduced
  const restNow = useRef(rest)
  restNow.current = rest
  useLayoutEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const t = runTrack(canvas, right, restNow.current)
    track.current = t
    return () => {
      t.dispose()
      track.current = null
    }
  }, [right])
  useEffect(() => track.current?.setRest(rest), [rest])
  useEffect(() => {
    if (!present) track.current?.leave()
    else track.current?.stay()
  }, [present])
  return <canvas ref={ref} aria-hidden className={cn('pointer-events-none absolute inset-0 size-full [image-rendering:pixelated]', className)} />
}

// ─── The glyph ───────────────────────────────────────────────────────────────

/**
 * The unicorn mid-gallop, still and tiny (the effort pill while Ultra is chosen). `size` = about its height in CSS px;
 * the cells are whole device pixels, so it lands near that size at any DPR.
 */
export function UnicornGlyph({ size = 16, className }: { size?: number; className?: string }): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const draw = (): void => {
      const dpr = window.devicePixelRatio || 1
      const cell = Math.max(1, Math.round((size * dpr) / H))
      canvas.width = W * cell
      canvas.height = H * cell
      canvas.style.width = `${(W * cell) / dpr}px`
      canvas.style.height = `${(H * cell) / dpr}px`
      ctx.imageSmoothingEnabled = false
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      drawUnicorn(ctx, foilNow(), { frame: framesOf()[0], ax: (W / 2) * cell, ay: H * cell, cell, t: 1.3, alpha: 1, shown: 1, outline: false })
    }
    draw()
    let mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
    const onDpr = (): void => {
      mq.removeEventListener('change', onDpr)
      mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      mq.addEventListener('change', onDpr)
      draw()
    }
    mq.addEventListener('change', onDpr)
    const off = onFoil(draw)
    return () => {
      mq.removeEventListener('change', onDpr)
      off()
    }
  }, [size])
  return <canvas ref={ref} aria-hidden className={cn('shrink-0 [image-rendering:pixelated]', className)} />
}
