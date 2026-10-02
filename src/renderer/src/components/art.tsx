// Artwork for anything without a picture of its own — skills, story templates and untitled stories, songs without
// artwork, playlists, workspaces: a soft mesh of light in the theme's colours (large blurred fields at places seeded
// by the item, hue-shifted around the accents so neighbours differ), a sheen, a vignette and fine grain, with an
// optional frosted glyph or letter in the middle. The same seed always paints the same picture, and it follows the
// theme's accents (or the wallpaper's) like everything else.
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

/** A small seeded random stream. */
function stream(seed: string): () => number {
  let s = hash(seed) || 1
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

/** The accents with their hue turned by `deg` and lightness moved by `dl` (CSS relative colour). */
const turn = (token: '--accent' | '--accent-2', deg: number, dl = 0): string => `oklch(from var(${token}) calc(l + ${dl.toFixed(3)}) c calc(h + ${deg.toFixed(1)}))`

interface Mesh {
  base: string
  fields: string
  lights: string
  sheen: string
}

const cache = new Map<string, Mesh>()

function meshOf(seed: string): Mesh {
  const hit = cache.get(seed)
  if (hit) return hit
  const r = stream(seed)
  // Each item leans a little away from the accents, and its fields sit at their own places in the frame.
  // (kept within ±20°, and the shifted fields lifted, so no seed lands in a muddy olive or brown)
  const lean = (r() - 0.5) * 40
  const palette = [turn('--accent', lean), turn('--accent-2', -lean * 0.6), turn('--accent', lean - 26, 0.05), turn('--accent-2', lean + 24, 0.02)]
  const at = (): string => `${Math.round(r() * 100)}% ${Math.round(r() * 100)}%`
  const fields = palette
    .map((c, i) => {
      const size = Math.round(55 + r() * 45)
      return `radial-gradient(${size}% ${Math.round(size * (0.8 + r() * 0.5))}% at ${at()}, color-mix(in oklab, ${c} ${i < 2 ? 88 : 70}%, transparent) 0%, transparent 72%)`
    })
    .join(', ')
  const lights = [0, 1]
    .map(() => `radial-gradient(${Math.round(28 + r() * 22)}% ${Math.round(24 + r() * 20)}% at ${at()}, rgb(255 255 255 / ${(0.16 + r() * 0.12).toFixed(2)}) 0%, transparent 70%)`)
    .join(', ')
  const angle = Math.round(100 + r() * 70)
  const m: Mesh = {
    base: `linear-gradient(${Math.round(r() * 360)}deg, color-mix(in oklab, ${turn('--accent-2', lean, -0.32)} 70%, #07060c), color-mix(in oklab, ${turn('--accent', lean, -0.36)} 60%, #07060c))`,
    fields,
    lights,
    sheen: `linear-gradient(${angle}deg, transparent 28%, rgb(255 255 255 / 0.09) 46%, rgb(255 255 255 / 0.02) 58%, transparent 72%)`
  }
  cache.set(seed, m)
  return m
}

export function MeshArt({
  seed,
  icon,
  letter,
  live,
  className,
  glyphClassName,
  children
}: {
  seed: string
  /** A frosted glyph in the middle. */
  icon?: ReactNode
  /** Or a letter (a story's initial) in the serif. */
  letter?: string
  /** Let the light drift slowly (heroes and bento tiles; lists stay still). */
  live?: boolean
  className?: string
  glyphClassName?: string
  children?: ReactNode
}): React.JSX.Element {
  const m = meshOf(seed)
  return (
    <div className={cn('mesh-art relative isolate overflow-hidden [container-type:size]', className)} style={{ background: m.base }}>
      <div className={cn('absolute -inset-[12%]', live && 'motion-safe:animate-[mesh-drift_22s_ease-in-out_infinite_alternate]')} style={{ background: m.fields, filter: 'saturate(1.15)' }} />
      <div className={cn('absolute -inset-[8%] mix-blend-screen', live && 'motion-safe:animate-[mesh-drift_17s_ease-in-out_infinite_alternate-reverse]')} style={{ background: m.lights }} />
      <div className="absolute inset-0" style={{ background: m.sheen }} />
      <div className="absolute inset-0 bg-[radial-gradient(120%_95%_at_50%_45%,transparent_55%,rgb(0_0_0/0.38))]" />
      <div className="mesh-grain absolute inset-0" />
      {(icon || letter) && (
        <div className={cn('absolute top-1/2 left-1/2 grid -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[30%] bg-white/[0.12] text-white shadow-[0_10px_30px_-10px_rgb(0_0_0/0.55),0_0_32px_-6px_color-mix(in_oklab,var(--accent)_55%,transparent),inset_0_1px_0_rgb(255_255_255/0.32),inset_0_0_0_1px_rgb(255_255_255/0.16)] backdrop-blur-md [height:min(34cqmin,76px)] [width:min(34cqmin,76px)] [&>svg]:size-[46%] [&>svg]:drop-shadow-[0_2px_10px_rgb(0_0_0/0.35)]', glyphClassName)}>
          {icon ?? <span className="font-serif leading-none font-semibold [font-size:min(18cqmin,38px)] [text-shadow:0_2px_14px_rgb(0_0_0/0.35)]">{letter}</span>}
        </div>
      )}
      {children}
    </div>
  )
}
