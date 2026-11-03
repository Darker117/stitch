// Re-colouring a studio app's stylesheets into Stitch's look (the view proxy runs every CSS file and <style> block an
// app serves through this). The apps hard-code most of their colours (Open Source Canvas has ~400 hex literals,
// Freefield ~190), so their variables alone don't re-skin them. Every colour literal (#rgb…#rrggbbaa, rgb(), rgba())
// is read as OKLCH and replaced by one that follows Stitch's live theme: the app's own accent hues → Stitch's accent,
// other vivid hues → Stitch's second accent, or its danger / success / warning by hue; greys → Stitch's tinted
// neutrals at the same lightness (`oklch(from var(--st-tint) L …)`), so contrast and layout stay as the app drew
// them. Font families become Stitch's Inter (monospace stays). Pure: tested in scripts/test-studio-apps.mjs.

export interface RestyleOpts {
  /** Hues (OKLCH degrees) of the app's own accents. */
  accents: number[]
}

type Lch = { l: number; c: number; h: number; a: number }

const lin = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)

/** sRGB 0–255 → OKLCH (l 0–1, c, h degrees). */
export function toOklch(r: number, g: number, b: number, a = 1): Lch {
  const R = lin(r / 255)
  const G = lin(g / 255)
  const B = lin(b / 255)
  const l_ = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B)
  const m_ = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B)
  const s_ = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B)
  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_
  const A = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_
  const Bb = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_
  const c = Math.sqrt(A * A + Bb * Bb)
  let h = (Math.atan2(Bb, A) * 180) / Math.PI
  if (h < 0) h += 360
  return { l: L, c, h, a }
}

export function hexHue(hex: string): number {
  const p = parseHex(hex)
  return p ? toOklch(p[0], p[1], p[2]).h : 0
}

function parseHex(s: string): [number, number, number, number] | undefined {
  let h = s.replace('#', '')
  if (h.length === 3 || h.length === 4) h = [...h].map((x) => x + x).join('')
  if (h.length !== 6 && h.length !== 8) return undefined
  const n = (i: number): number => parseInt(h.slice(i, i + 2), 16)
  return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1]
}

const hueDist = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 360
  return d > 180 ? 360 - d : d
}

const r3 = (n: number): string => (Math.round(n * 1000) / 1000).toString()

/** How solid Stitch's panel colour stands in for a dark background of lightness `l`: 30 % (a page) … 86 % (a raised bar). */
export const glassOf = (l: number): number => Math.min(0.86, Math.max(0.3, 0.3 + (l - 0.1) * 2.5))

/** One colour in Stitch's terms (`bg`: it paints a background). */
export function mapColor(col: Lch, o: RestyleOpts, bg = false): string {
  const alpha = col.a < 1 ? r3(col.a) : ''
  const withAlpha = (v: string): string => (alpha ? `color-mix(in oklab, ${v} ${Math.round(col.a * 100)}%, transparent)` : v)
  // vivid: an accent, a second accent, or a status colour by its hue
  if (col.c > 0.075 && col.l > 0.25) {
    if (o.accents.some((h) => hueDist(h, col.h) < 28)) return withAlpha('var(--st-accent)')
    if (col.h < 40 || col.h > 345) return withAlpha('var(--st-danger)')
    if (col.h >= 130 && col.h < 175) return withAlpha('var(--st-success)')
    if (col.h >= 60 && col.h < 110) return withAlpha('var(--st-warning)')
    return withAlpha('var(--st-accent-2)')
  }
  // a dark background: Stitch's glass — Stitch's own panel colour, as see-through as the app's shade was dark, so its
  // page (Open Source Canvas paints #050505, L 0.115) lets Stitch's surface show and its cards (#0a0a0a… #1c1c1e) stand
  // a little more solid above it, the app's hierarchy kept
  if (bg && col.l < 0.3) return `color-mix(in oklab, var(--st-tint) ${Math.round(glassOf(col.l) * col.a * 100)}%, transparent)`
  // a grey (or a nearly grey tint): Stitch's tinted neutral at the same lightness
  return `oklch(from var(--st-tint) ${r3(col.l)} calc(c * ${col.l > 0.6 ? 0.55 : 0.9}) h${alpha ? ` / ${alpha}` : ''})`
}

const HEX = /#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g
const RGB = /rgba?\(\s*(\d{1,3}(?:\.\d+)?)\s*[,\s]\s*(\d{1,3}(?:\.\d+)?)\s*[,\s]\s*(\d{1,3}(?:\.\d+)?)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)/g
const MONO = /mono|consol|courier|menlo|cascadia|sf mono|code/i
// icon fonts draw glyphs, not letters (ComfyUI's frontend — Paint a Plate's and ComfyArt's host — uses primeicons)
const ICONS = /icon|awesome|material|symbol|glyph|codicon|lucide|remix|feather|dashicons/i
const keepsFace = (v: string): boolean => MONO.test(v) || ICONS.test(v)
const FONT = `'Stitch Inter', 'Inter Variable', 'Segoe UI Variable Text', system-ui, sans-serif`
const FONT_SIZE = /^(.*?(?:^|\s)[\d.]+(?:px|r?em|%|pt|vw|vh|vmin|vmax|ch|ex)(?:\s*\/\s*[\d.]+[a-z%]*)?\s+)\S.*$/i

function colours(value: string, o: RestyleOpts, bg: boolean): string {
  return value
    .replace(HEX, (m) => {
      const p = parseHex(m)
      return p ? mapColor(toOklch(p[0], p[1], p[2], p[3]), o, bg) : m
    })
    .replace(RGB, (m, r, g, b, a) => {
      const alpha = a === undefined ? 1 : a.endsWith('%') ? Number(a.slice(0, -1)) / 100 : Number(a)
      if (![r, g, b].every((x: string) => Number(x) <= 255) || !(alpha >= 0 && alpha <= 1)) return m
      return mapColor(toOklch(Number(r), Number(g), Number(b), alpha), o, bg)
    })
}

/** A property that paints a surface: background, or a variable named like one (--bg, --panel, --surface, --card…). */
const BG_PROP = /^(background(-color|-image)?|--(.*-)?(bg|background|surface|surround|panel|card|tile|app-bg|canvas)(-[\w]+)?)$/i

/**
 * A CSS text in Stitch's colours and type. Only declaration values change (`prop: value` after `{` or `;`, ending at
 * `;` or `}` — so a selector like `#add-button` or `:not(#abc)` is never read as a colour); url(...) is left alone
 * (SVGs inside), and so is @font-face (it names a face).
 */
export function restyleCss(css: string, o: RestyleOpts): string {
  const urls: string[] = []
  const faces: string[] = []
  let out = css
    .replace(/@font-face\s*\{[^}]*\}/g, (m) => {
      faces.push(m)
      return `\u0001${faces.length - 1}\u0001`
    })
    .replace(/url\((?:[^()'"]|'[^']*'|"[^"]*")*\)/g, (m) => {
      urls.push(m)
      return `\u0000${urls.length - 1}\u0000`
    })
  out = out.replace(/([;{]\s*)(--[-\w]+|[a-zA-Z-]+)(\s*:\s*)([^;{}]*)(?=[;}])/g, (m, lead: string, prop: string, sep: string, value: string) => {
    if (prop.toLowerCase() === 'font-family') return keepsFace(value) || /var\(--|inherit|initial/.test(value) ? m : `${lead}${prop}${sep}${FONT}`
    if (/^--font|^--display/i.test(prop) && !keepsFace(value) && /['"]|sans|serif|system/i.test(value)) return `${lead}${prop}${sep}${FONT}`
    // the shorthand `font: 600 14px/1.5 Arial, sans-serif` — its family is everything after the size
    if (prop.toLowerCase() === 'font' && !keepsFace(value) && !/var\(--/.test(value)) {
      const f = FONT_SIZE.exec(value)
      if (f) return `${lead}${prop}${sep}${f[1]}${FONT}`
    }
    return `${lead}${prop}${sep}${colours(value, o, BG_PROP.test(prop))}`
  })
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => urls[Number(i)]).replace(/\u0001(\d+)\u0001/g, (_, i) => faces[Number(i)])
}

/** Every <style> block of an HTML page, restyled. */
export function restyleHtml(html: string, o: RestyleOpts): string {
  return html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, open, body, close) => (/id=["']stitch-/.test(open) ? m : `${open}${restyleCss(body, o)}${close}`))
}

/**
 * Rules for SVGs that paint with an app's accent through attributes (`fill="#e8ff5a"` on Freefield's mark — markup,
 * not CSS, so `restyleCss` never sees it): CSS outranks presentation attributes.
 */
export function svgAccentCss(id: string): string {
  return (APP_ACCENTS[id] ?? [])
    .flatMap((hex) => [`[fill="${hex}" i] { fill: var(--st-accent) !important; }`, `[stroke="${hex}" i] { stroke: var(--st-accent) !important; }`])
    .join('\n')
}

/** The accents each app draws with (their own --accent values and the hard-coded ones it repeats). */
export const APP_ACCENTS: Record<string, string[]> = {
  openjutsu: ['#d6ff3f'],
  freefield: ['#e8ff5a'],
  reangle: ['#6ee7b7'],
  openfield: ['#ffb547', '#e8892b'],
  backlot: ['#f06828'],
  openkatana: [],
  paintaplate: ['#f5b800'],
  oscanvas: ['#d7ff3f', '#8b5cf6'],
  comfyart: []
}
