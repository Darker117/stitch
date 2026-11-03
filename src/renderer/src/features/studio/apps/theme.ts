// Stitch's look for each studio app's page (Studio → Apps), built from the live tokens — the accents from the user's
// palette or wallpaper, the panel colours, the text colours, the button opacity — and served into every page the app
// loads by its view proxy (main `services/studio-apps/view-proxy.ts`), updated live by postMessage. Each app has a
// design system of its own built on CSS variables (OPENjutsu's --panel / --accent, Freefield's --ink / --dim,
// Open Source Canvas' --surface-rgb…): every one of them is set to Stitch's value (`!important` at a higher
// specificity, so their own themes can't win), their page background goes clear so Stitch's surface is the page, and
// on top come Stitch's type (Inter), scrollbars and selection, and Stitch's whole kit (`skinCss`) for what the view
// proxy's skin tagged in the page (main `services/studio-apps/skin.js`: each button, field, check, switch, slider,
// card, bar, side panel, popover, badge and label, read by computed style) — so every control is Stitch's own
// clay / milled / glass, not a recoloured copy of the app's. (Its endless loops rest while Stitch is idle — the bridge.)
import interUrl from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url'
import type { StudioAppId } from '@shared/studio-apps'
import { readTokens } from '@/features/voicestudio/theme'

type Tokens = ReturnType<typeof readTokens>

const mix = (a: string, pct: number, b = 'transparent'): string => `color-mix(in oklab, ${a} ${pct}%, ${b})`

/** A colour as "r,g,b" (Open Source Canvas builds its surfaces as rgba(var(--surface-rgb), a)). */
function rgbOf(color: string): string {
  try {
    const c = document.createElement('canvas')
    c.width = c.height = 1
    const ctx = c.getContext('2d', { willReadFrequently: true })
    if (!ctx) return '20,18,28'
    ctx.fillStyle = '#000'
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
    return `${r},${g},${b}`
  } catch {
    return '20,18,28'
  }
}

let fontFace: string | undefined
let fontLoading: Promise<void> | undefined
/** Stitch's Inter, inline (the page is another origin: it can't load Stitch's own files). */
export function loadStitchFont(): Promise<void> {
  fontLoading ??= fetch(interUrl)
    .then((r) => r.arrayBuffer())
    .then((buf) => {
      let bin = ''
      const bytes = new Uint8Array(buf)
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      fontFace = `@font-face{font-family:'Stitch Inter';font-style:normal;font-display:swap;font-weight:100 900;src:url(data:font/woff2;base64,${btoa(bin)}) format('woff2')}`
    })
    .catch(() => undefined)
  return fontLoading
}

const FONT = `'Stitch Inter', 'Inter Variable', 'Segoe UI Variable Text', system-ui, sans-serif`

/** Each app's own variables → Stitch's values. */
function appVars(id: StudioAppId, t: Tokens, x: { panel: string; panelStrong: string; panelHi: string; panelHover: string; grad: string; accentSoft: string; milled: string; well: string }): Record<string, string> {
  switch (id) {
    case 'openjutsu':
      return { bg: x.well, panel: x.panel, 'panel-2': x.panelHover, line: t.line, text: t.fg, muted: t['fg-2'], accent: t.accent, 'accent-ink': t['accent-fg'], danger: t.danger }
    case 'freefield':
      return {
        bg: x.well, 'bg-2': x.panelHi, panel: x.panel, 'panel-2': x.panelStrong, 'panel-3': x.panelHover, line: t.line, 'line-2': t['line-strong'],
        ink: t.fg, dim: t['fg-2'], faint: t['fg-3'], accent: t.accent, 'accent-ink': t['accent-fg'], 'accent-soft': x.accentSoft, violet: t['accent-2'], pink: t['accent-2'],
        bad: t.danger, ok: t.success, warn: t.warning, 'r-sm': '10px', r: '14px', 'r-lg': '18px', 'r-xl': '22px', font: FONT, display: FONT
      }
    case 'reangle':
      return { bg: x.well, card: x.panel, fg: t.fg, mut: t['fg-2'], acc: t.accent }
    case 'openfield':
      return {
        bg: x.well, 'bg-1': x.panelHi, panel: x.panel, 'panel-2': x.panelStrong, 'panel-3': x.panelHover, 'panel-4': mix(t['panel-solid'], 80, 'white'), line: t.line, 'line-2': t['line-strong'],
        text: t.fg, dim: t['fg-2'], mute: t['fg-3'], accent: t.accent, 'accent-hi': mix(t.accent, 80, 'white'), 'accent-deep': t['accent-2'], 'accent-ink': t['accent-fg'], 'accent-soft': x.accentSoft,
        lamp: x.grad, 'lamp-glow': `0 10px 34px -10px ${mix(t.accent, 70)}`, ok: t.success, bad: t.danger, cool: t['accent-2'], 'font-ui': FONT, 'font-display': FONT, 'r-1': '10px', 'r-2': '14px', 'r-3': '18px'
      }
    case 'backlot':
      return {
        bg: x.well, panel: x.panel, panel2: x.panelStrong, panel3: x.panelHover, line: t.line, line2: t['line-strong'], text: t.fg, muted: t['fg-2'],
        accent: t.accent, 'accent-hi': mix(t.accent, 80, 'white'), 'accent-soft': x.accentSoft, 'accent-ring': mix(t.accent, 40), ok: t.success, warn: t.warning, bad: t.danger, 'r-sm': '10px', r: '14px', 'r-lg': '18px'
      }
    case 'openkatana':
      return { bg: x.well, panel: x.panel, soft: x.panelHover, line: t.line, ink: t.fg, muted: t['fg-2'], accent: t.accent, radius: '18px' }
    case 'paintaplate':
      return { surround: x.well, panel: x.panel, raised: x.panelHover, line: t.line, 'line-strong': t['line-strong'], text: t.fg, muted: t['fg-2'], faint: t['fg-3'], gold: t.accent, 'gold-dim': mix(t.accent, 55), erase: t.danger, ok: t.success, radius: '10px' }
    case 'oscanvas':
      return {
        bg: x.well, 'bg-2': x.panelHi, 'app-bg': 'transparent', 'surface-rgb': rgbOf(t['panel-solid']), 'surface-solid': t['panel-solid'], panel: x.panel, 'panel-solid': t['panel-solid'],
        line: t.line, 'line-strong': t['line-strong'], text: t.fg, muted: t['fg-2'], 'muted-2': t['fg-3'], danger: t.danger, blue: t['accent-2'], pink: t.accent,
        'accent-rgb': rgbOf(t.accent), 'accent-strong-rgb': rgbOf(t['accent-2']), 'accent-soft-rgb': rgbOf(mix(t.accent, 60, 'white')), accent: t.accent, 'accent-strong': t['accent-2'], 'accent-soft': mix(t.accent, 60, 'white'),
        'accent-text': mix(t.accent, 70, 'white'), lime: t.accent, 'lime-deep': t['accent-2'], 'font-ui': FONT, 'font-display': FONT, radius: '18px', noise: '0',
        't1': t.fg, 't2': t['fg-2'], 't3': t['fg-3'], bd: t.line, 'bd-hi': mix(t.accent, 55), card: x.panel, chipbg: t.accent, chipfg: t['accent-fg'], tile: x.panelHi, 'tile-hi': x.panelHover, grad: x.grad
      }
    default:
      return {}
  }
}

/** Selectors the variables are written on, strong enough to beat each app's own :root / theme rules. */
const ROOTS: Partial<Record<StudioAppId, string>> = {
  oscanvas: `:root:root:root, :root:root[data-theme], :root:root[data-theme] .home, :root:root[data-accent]`,
  openkatana: `:root:root:root, :root:root.dark, :root:root.light`,
  freefield: `:root:root:root, :root:root .dark`
}

export function studioAppCss(id: StudioAppId, t: Tokens = readTokens()): string {
  const solid = t['panel-solid']
  const alpha = Number.parseFloat(t['clay-alpha']) || 1
  const milled = `oklch(from ${solid} calc(l - 0.075) c h / ${(0.45 + alpha * 0.45).toFixed(3)})`
  const grad = `linear-gradient(120deg, ${t['accent-2']} 0%, ${mix(t['accent-2'], 45, t.accent)} 50%, ${t.accent} 100%)`
  const x = {
    panel: t['panel'],
    panelStrong: t['panel-strong'],
    panelHi: t['panel-hi'],
    panelHover: t['panel-hover'],
    grad,
    accentSoft: mix(t.accent, 14),
    milled,
    // what their page backgrounds also paint wells and inputs with: Stitch's dark well shade
    well: 'rgb(0 0 0 / 0.22)'
  }
  const vars = Object.entries(appVars(id, t, x))
    .map(([k, v]) => `--${k}: ${v} !important;`)
    .join(' ')
  const roots = ROOTS[id] ?? ':root:root:root'
  const st = `--st-accent: ${t.accent}; --st-accent-2: ${t['accent-2']}; --st-accent-fg: ${t['accent-fg']}; --st-fg: ${t.fg}; --st-fg-2: ${t['fg-2']}; --st-fg-3: ${t['fg-3']}; --st-line: ${t.line}; --st-line-strong: ${t['line-strong']}; --st-panel: ${t.panel}; --st-panel-strong: ${t['panel-strong']}; --st-grad: ${grad}; --st-tint: ${solid}; --st-danger: ${t.danger}; --st-success: ${t.success}; --st-warning: ${t.warning};`
  return [
    fontFace ?? '',
    `${roots} { color-scheme: dark; ${st} ${vars} }`,
    // the page is Stitch's: its own canvas clear, Stitch's type
    `html, body { background: transparent !important; background-color: transparent !important; background-image: none !important; }`,
    `body { font-family: ${FONT} !important; color: ${t.fg}; -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }`,
    `button, input, select, textarea { font-family: inherit; }`,
    `code, pre, kbd, samp, .mono, [class*="mono"] { font-family: 'JetBrains Mono Variable', ui-monospace, 'Cascadia Code', monospace !important; }`,
    `::selection { background: ${mix(t.accent, 38)}; color: ${t.fg}; }`,
    // Stitch's scrollbars: slim, clear track
    `* { scrollbar-width: thin; scrollbar-color: rgb(255 255 255 / 0.14) transparent; }`,
    `::-webkit-scrollbar { width: 10px; height: 10px; } ::-webkit-scrollbar-track { background: transparent; } ::-webkit-scrollbar-thumb { background: rgb(255 255 255 / 0.12); border-radius: 999px; border: 2px solid transparent; background-clip: padding-box; } ::-webkit-scrollbar-thumb:hover { background-color: rgb(255 255 255 / 0.2); }`,
    `input::placeholder, textarea::placeholder { color: ${t['fg-3']} !important; }`,
    `a { color: ${mix(t.accent, 82, 'white')}; }`,
    `h1, h2 { letter-spacing: -0.022em; } h1, h2, h3 { font-weight: 650; }`,
    skinCss(t, solid, alpha),
    APP_RULES[id]?.(t, toggle(t, solid, alpha)) ?? ''
  ].join('\n')
}

/** Stitch's switch track: a milled well when off; when on the holographic foil with the accent glow (styles.css). */
function toggle(t: Tokens, solid: string, alpha: number): { off: string; on: string } {
  const milled = `oklch(from ${solid} calc(l - 0.075) c h / ${(0.45 + alpha * 0.45).toFixed(3)})`
  return {
    off: `background: ${milled} !important; border-color: transparent !important; box-shadow: inset 0 0 10px rgb(0 0 0 / 0.45), inset 0 1px 2px rgb(0 0 0 / 0.35), 0 1px 0 rgb(255 255 255 / 0.05) !important;`,
    on: `${FOIL} box-shadow: 0 0 14px -3px ${mix(t.accent, 70)}, 0 0 4px -1px ${mix(t.accent, 70)}, inset 0 0 8px rgb(0 0 0 / 0.3) !important; border-color: transparent !important;`
  }
}

/** Stitch's holographic foil (styles.css .holo-foil): the accents' bands drifting under a sheen — switches that are on. */
const FOIL = `--st-holo-a: oklch(from var(--st-accent) l calc(c * 1.25) h); --st-holo-b: oklch(from var(--st-accent-2) l calc(c * 1.25) h); --st-holo-m: oklch(from color-mix(in oklab, var(--st-accent) 50%, var(--st-accent-2)) l calc(c * 1.25) h); background-color: var(--st-accent) !important; background-image: linear-gradient(105deg, transparent 0 38%, rgb(255 255 255 / 0.62) 50%, transparent 62% 100%), linear-gradient(100deg, color-mix(in oklab, var(--st-holo-a) 34%, #f6f3f8) 0%, color-mix(in oklab, var(--st-holo-a) 82%, #f6f3f8) 17%, color-mix(in oklab, var(--st-holo-m) 44%, #f6f3f8) 33%, color-mix(in oklab, var(--st-holo-b) 84%, #f6f3f8) 50%, color-mix(in oklab, var(--st-holo-m) 62%, #f6f3f8) 67%, color-mix(in oklab, var(--st-holo-a) 56%, #f6f3f8) 83%, color-mix(in oklab, var(--st-holo-a) 34%, #f6f3f8) 100%) !important; background-size: 120px 100%, 88px 100% !important; animation: st-holo 7s linear infinite;`

/**
 * Stitch's components for what the view proxy's skin (main `services/studio-apps/skin.js`) tagged in the page —
 * every button, field, card, bar, popover, badge and label of the app, whatever its own classes: the definitions are
 * styles.css's (clay, clay-btn, clay-ghost, clay-accent, clay-danger, milled, milled-field, clay-check, glass,
 * glass-strong, label-caps) and components/ui's (Button, Chip, Segmented, Badge, Switch, Slider), with the live values.
 */
function skinCss(t: Tokens, solid: string, alpha: number): string {
  const a100 = Math.round(alpha * 100)
  const clayTop = mix(mix(solid, 87, 'white'), a100)
  const clayBase = mix(mix(solid, 93.5, 'white'), a100)
  const clay = `linear-gradient(145deg, ${clayTop}, ${clayBase})`
  const claySunk = `linear-gradient(145deg, ${clayBase}, ${mix(mix(mix(solid, 93.5, 'white'), 86, 'black'), a100)})`
  const milled = `oklch(from ${solid} calc(l - 0.075) c h / ${(0.45 + alpha * 0.45).toFixed(3)})`
  const milledHover = `oklch(from ${solid} calc(l - 0.05) c h / ${(0.45 + alpha * 0.45).toFixed(3)})`
  const clayShadow = '0 3px 7px -1px rgb(0 0 0 / 0.5), 0 1px 1.5px rgb(0 0 0 / 0.32), inset 0 1px 0.5px rgb(255 255 255 / 0.1), inset 0 -1.5px 3px rgb(0 0 0 / 0.2)'
  const clayLift = '0 6px 14px -3px rgb(0 0 0 / 0.55), 0 1px 2px rgb(0 0 0 / 0.32), inset 0 1px 0.5px rgb(255 255 255 / 0.13), inset 0 -1.5px 3px rgb(0 0 0 / 0.18)'
  const pressed = '0 1px 0 rgb(255 255 255 / 0.05), 0 0 0 transparent, inset 0 1px 0 transparent, inset 0 2.5px 6px rgb(0 0 0 / 0.62)'
  const milledShadow = 'inset 0 2px 4.5px rgb(0 0 0 / 0.5), inset 0 0 0 1px rgb(0 0 0 / 0.16), 0 1px 0 rgb(255 255 255 / 0.05)'
  const glow = mix(t.accent, 72)
  const glowSoft = mix(t.accent, 34)
  const glowRing = `0 0 0 1px ${mix(t.accent, 58)}, 0 0 16px -3px ${mix(t.accent, 60)}`
  const ring = `0 0 0 1px ${mix(t.accent, 55)}, 0 0 0 4px ${mix(t.accent, 16)}`
  const grad = `linear-gradient(120deg, ${t['accent-2']} 0%, ${mix(t['accent-2'], 45, t.accent)} 50%, ${t.accent} 100%)`
  const accentGlow = `0 6px 16px -6px ${mix(t.accent, 75)}, 0 0 18px -6px ${mix(t.accent, 60)}, inset 0 1px 0.5px rgb(255 255 255 / 0.3), inset 0 -2px 5px rgb(0 0 0 / 0.16)`
  const accentLift = `0 8px 22px -6px ${mix(t.accent, 85)}, 0 0 26px -6px ${mix(t.accent, 75)}, inset 0 1px 0.5px rgb(255 255 255 / 0.34), inset 0 -2px 5px rgb(0 0 0 / 0.14)`
  const accentDown = `0 2px 6px -2px ${mix(t.accent, 60)}, 0 0 12px -6px ${mix(t.accent, 50)}, inset 0 1px 0 rgb(255 255 255 / 0.08), inset 0 3px 7px rgb(0 0 0 / 0.3)`
  const blur = t['glass-blur']
  const ease = 'cubic-bezier(0.16, 1, 0.3, 1)'
  const raised = `background-color: ${clayBase} !important; background-image: ${clay} !important; box-shadow: ${clayShadow} !important;`
  const sunk = `background-color: ${clayBase} !important; background-image: ${claySunk} !important; box-shadow: ${pressed} !important; filter: none !important;`
  const lit = `color: ${t.accent} !important; text-shadow: 0 0 12px ${glow};`
  const glassStrong = `background: ${t['panel-strong']} !important; backdrop-filter: blur(calc(${blur} + 8px)) saturate(155%) !important; border: 1px solid ${t['line-strong']} !important;`
  const popShadow = `0 24px 60px -12px rgb(0 0 0 / 0.65), 0 0 0 1px ${t.line}, inset 0 1px 0.5px rgb(255 255 255 / 0.07)`
  const motion = `transition: box-shadow 0.25s ${ease}, filter 0.2s ${ease}, color 0.2s ${ease}, background-color 0.2s ${ease}, text-shadow 0.25s ${ease}, opacity 0.2s ${ease} !important;`
  const btn = `[data-st="btn"], [data-st="danger"], [data-st="ghost"], [data-st="primary"], [data-st="seg"]`
  const tone = (c: string, pct: number): string => `background: ${mix(c, pct, 'rgb(0 0 0 / 0.26)')} !important; color: ${c} !important;`
  const { off, on } = toggle(t, solid, alpha)
  return `/* ── Stitch's kit (skin.js tags) ── */
${btn} { ${motion} border-color: transparent !important; font-weight: 500; cursor: pointer; }
:is(${btn}):not([data-st-pill]) { border-radius: 10px !important; }
/* Button primary: clay-accent bg-grad text-white */
[data-st="primary"] { background: ${grad} !important; color: #fff !important; box-shadow: ${accentGlow} !important; text-shadow: none !important; }
[data-st="primary"]:hover { filter: brightness(1.08); box-shadow: ${accentLift} !important; }
[data-st="primary"]:active, [data-st="primary"][data-st-on] { filter: brightness(0.96) !important; box-shadow: ${accentDown} !important; }
[data-st="primary"]:focus-visible { box-shadow: ${accentGlow}, ${ring} !important; outline: none !important; }
/* Button secondary / Chip: clay-btn — raised, lifting on hover, sunk while pressed; a chosen one pressed in, its label lit */
[data-st="btn"] { ${raised} color: ${t.fg} !important; }
[data-st="btn"]:hover { box-shadow: ${clayLift} !important; filter: brightness(1.07); }
[data-st="btn"]:active, [data-st="btn"][data-st-on] { ${sunk} }
[data-st="btn"][data-st-on], [data-st="ghost"][data-st-on] { ${lit} }
:is([data-st="btn"], [data-st="ghost"], [data-st="seg"])[data-st-on] svg { filter: drop-shadow(0 0 4px ${glowSoft}); }
[data-st="btn"]:focus-visible, [data-st="ghost"]:focus-visible, [data-st="seg"]:focus-visible { box-shadow: ${clayShadow}, ${ring} !important; outline: none !important; }
/* Button danger: clay-btn clay-danger text-danger */
[data-st="danger"] { background-color: ${clayBase} !important; background-image: linear-gradient(145deg, ${mix(clayTop, 84, t.danger)}, ${mix(clayBase, 89, t.danger)}) !important; box-shadow: ${clayShadow} !important; color: ${t.danger} !important; }
[data-st="danger"]:hover { box-shadow: ${clayLift} !important; filter: brightness(1.07); }
[data-st="danger"]:active { box-shadow: ${pressed} !important; }
/* Button ghost: clay-ghost text-fg-2 — bare until hovered, then the slab rises */
[data-st="ghost"] { background: transparent !important; box-shadow: none !important; color: ${t['fg-2']} !important; }
[data-st="ghost"]:hover { ${raised} color: ${t.fg} !important; }
[data-st="ghost"]:active { ${sunk} }
/* Segmented: a milled rail, the chosen segment raised clay with its label lit */
[data-st="rail"] { background: ${milled} !important; background-image: none !important; box-shadow: ${milledShadow} !important; border-color: transparent !important; backdrop-filter: none !important; }
[data-st="rail"]:not([data-st-pill]) { border-radius: 12px !important; }
[data-st="seg"] { background: transparent !important; box-shadow: none !important; color: ${t['fg-2']} !important; text-shadow: none !important; }
[data-st="seg"]:not([data-st-pill]) { border-radius: 8px !important; }
[data-st="seg"]:hover { color: ${t.fg} !important; }
[data-st="seg"][data-st-on] { ${raised} color: ${t.fg} !important; }
[data-st="seg"][data-st-on] svg { color: ${t.accent}; }
/* Fields: milled-field — a recessed well that lights up when focused */
[data-st="field"] { background: ${milled} !important; background-image: none !important; border-color: transparent !important; box-shadow: ${milledShadow} !important; color: ${t.fg} !important; outline: none !important; transition: background-color 0.2s ${ease}, box-shadow 0.3s ${ease} !important; }
[data-st="field"]:not([data-st-pill]):not(textarea) { border-radius: 10px !important; }
textarea[data-st="field"] { border-radius: 12px !important; }
[data-st="field"]:hover { background: ${milledHover} !important; }
[data-st="field"]:focus, [data-st="field"]:focus-within { background: ${milledHover} !important; box-shadow: ${milledShadow}, ${glowRing} !important; }
[data-st="bare"] { background: transparent !important; border-color: transparent !important; box-shadow: none !important; outline: none !important; color: ${t.fg} !important; }
select[data-st="field"] option { background: ${solid}; color: ${t.fg}; }
/* Checkboxes and radios: clay-check — a milled cell with a glowing accent check / orb */
[data-st="check"] { appearance: none !important; -webkit-appearance: none !important; display: inline-grid !important; place-content: center; flex-shrink: 0; width: 16px !important; height: 16px !important; margin: 0; border: 0 !important; border-radius: 5px !important; background: ${milled} !important; box-shadow: ${milledShadow} !important; transition: box-shadow 0.25s ${ease}, background-color 0.2s ${ease}; }
[data-st="check"][type="radio"] { border-radius: 999px !important; }
[data-st="check"]::before { display: none !important; }
[data-st="check"]::after { content: '' !important; position: static !important; width: 11px !important; height: 11px !important; opacity: 0; transform: scale(0.4); border: 0 !important; transition: transform 0.28s cubic-bezier(0.3, 1.18, 0.5, 1), opacity 0.18s ${ease}; background: ${mix(t.accent, 88, 'white')}; -webkit-mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path d='M4.5 12.5l5 5L19.5 7' fill='none' stroke='black' stroke-width='3.4' stroke-linecap='round' stroke-linejoin='round'/></svg>") center / contain no-repeat; }
[data-st="check"][type="radio"]::after { width: 8px !important; height: 8px !important; border-radius: 999px; -webkit-mask: none; background: radial-gradient(circle at 34% 30%, ${mix(t.accent, 52, 'white')} 0%, ${t.accent} 55%, ${mix(t.accent, 82, 'black')} 100%); box-shadow: 0 0 8px ${glow}; }
[data-st="check"]:checked { box-shadow: ${milledShadow}, inset 0 0 7px -1px ${glowSoft} !important; }
[data-st="check"]:checked::after { opacity: 1; transform: none; }
[data-st="check"]:hover:not(:disabled) { background: ${milledHover} !important; }
[data-st="check"]:focus-visible { box-shadow: ${milledShadow}, ${ring} !important; outline: none !important; }
/* Switches: Stitch's — a dark clay knob as wide as the track with half of it showing; on = the foil with the accent glow */
[data-st="switch"] { appearance: none !important; -webkit-appearance: none !important; position: relative !important; overflow: hidden !important; border: 0 !important; border-radius: 999px !important; cursor: pointer; transition: box-shadow 0.3s ease !important; ${off} }
[data-st="switch"]:checked { ${on} }
[data-st="switch"]::before { display: none !important; }
[data-st="switch"]::after { content: '' !important; position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; border: 0 !important; border-radius: 999px !important; ${raised} transform: translateX(-50%) !important; transition: transform 0.3s ease !important; }
[data-st="switch"]:checked::after { transform: translateX(50%) !important; }
[data-st="switch"]:active::after { transform: none !important; }
[data-st="swbtn"] { border: 0 !important; border-radius: 999px !important; overflow: hidden; ${off} }
[data-st="swbtn"][aria-checked="true"] { ${on} }
[data-st="swbtn"] > * { ${raised} border-radius: 999px !important; }
@keyframes st-holo { to { background-position: 240px 0, 88px 0; } }
html.stitch-idle [data-st="switch"]:checked, html.stitch-idle [data-st="swbtn"][aria-checked="true"] { animation-play-state: paused !important; }
/* Sliders: a milled track with the glowing gradient up to a clay fader cap */
[data-st="range"] { appearance: none !important; -webkit-appearance: none !important; background: transparent !important; height: 18px; border: 0 !important; box-shadow: none !important; }
[data-st="range"]::-webkit-slider-runnable-track { height: 6px !important; border-radius: 999px !important; border: 0 !important; background: linear-gradient(90deg, ${t['accent-2']}, ${t.accent}) 0 0 / var(--st-p, 0%) 100% no-repeat, ${milled} !important; box-shadow: ${milledShadow} !important; }
[data-st="range"]::-webkit-slider-thumb { -webkit-appearance: none !important; appearance: none !important; width: 14px !important; height: 18px !important; margin-top: -6px !important; border: 0 !important; border-radius: 5px !important; ${raised} cursor: grab; }
[data-st="range"]:active::-webkit-slider-thumb { box-shadow: ${clayLift}, 0 0 0 3px ${mix(t.accent, 25)} !important; }
/* Pages and regions: Stitch's surface is the page */
[data-st="page"] { background: transparent !important; background-image: none !important; box-shadow: none !important; }
/* Cards: glass — Stitch's panel, frosted, a 1 px line; inside another surface a hairline card */
[data-st="card"] { background: ${t.panel} !important; background-image: none !important; backdrop-filter: blur(${blur}) saturate(150%) !important; border: 1px solid ${t.line} !important; box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.05), 0 16px 40px -24px rgb(0 0 0 / 0.6) !important; }
[data-st="card"]:not([data-st-pill]) { border-radius: 16px !important; }
[data-st="card"][data-st-flat] { backdrop-filter: none !important; }
[data-st="card2"] { background: ${t['panel-hi']} !important; background-image: none !important; border: 1px solid ${t.line} !important; box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.05) !important; backdrop-filter: none !important; }
[data-st="card2"]:not([data-st-pill]) { border-radius: 12px !important; }
:is([data-st="card"], [data-st="card2"])[style*="cursor"], :is([data-st="card"], [data-st="card2"]) { transition: border-color 0.2s ${ease}, background-color 0.2s ${ease}, box-shadow 0.25s ${ease} !important; }
:is([data-st="card"], [data-st="card2"]):hover { border-color: ${t['line-strong']} !important; }
/* Bars: Stitch's strong glass with a hairline under them; side panels a shade darker, like Stitch's inside a window */
[data-st="bar"] { background: ${t['panel-strong']} !important; background-image: none !important; backdrop-filter: blur(${blur}) saturate(150%) !important; border-color: ${t.line} !important; box-shadow: none !important; }
[data-st="side"] { background: rgb(0 0 0 / 0.14) !important; background-image: none !important; border-color: ${t.line} !important; box-shadow: none !important; backdrop-filter: none !important; }
/* Popovers, menus, dialogs: glass-strong with Stitch's pop shadow; the page behind a dialog dimmed and softened */
[data-st="pop"] { ${glassStrong} box-shadow: ${popShadow} !important; }
[data-st="pop"]:not([data-st-pill]) { border-radius: 14px !important; }
[data-st="pop"][data-st-flat] { backdrop-filter: none !important; }
[data-st="scrim"] { background: rgb(0 0 0 / 0.55) !important; background-image: none !important; backdrop-filter: blur(6px) !important; }
/* Badges: milled labels pressed into the surface; a coloured one in its tone, the accent one glowing a little */
[data-st="badge"] { background: rgb(0 0 0 / 0.34) !important; background-image: none !important; color: ${t['fg-2']} !important; border-color: transparent !important; box-shadow: inset 0 1px 2px rgb(0 0 0 / 0.45), 0 1px 0 rgb(255 255 255 / 0.04) !important; font-weight: 600 !important; backdrop-filter: blur(8px) !important; }
[data-st="badge"]:not([data-st-pill]) { border-radius: 6px !important; }
[data-st="badge"][data-st-tone="accent"] { ${tone(t.accent, 15)} text-shadow: 0 0 10px ${glowSoft}; }
[data-st="badge"][data-st-tone="success"] { ${tone(t.success, 13)} }
[data-st="badge"][data-st-tone="warning"] { ${tone(t.warning, 13)} }
[data-st="badge"][data-st-tone="danger"] { ${tone(t.danger, 13)} }
/* Small caps labels: label-caps */
[data-st="caps"] { color: ${t['fg-3']} !important; letter-spacing: 0.08em !important; font-weight: 600 !important; }`
}

/** What a skin can't tell from the page: switches built from a hidden checkbox and the element after it, a mark drawn in SVG. */
const APP_RULES: Partial<Record<StudioAppId, (t: Tokens, sw: { off: string; on: string }) => string>> = {
  // OPENjutsu's switches (globals.css .toggle: a hidden input + an <i> track)
  openjutsu: (_t, sw) => `.toggle input + i { ${sw.off} } .toggle input:checked + i { ${sw.on} }`,
  // Freefield's switches (.switch: a hidden input + an <i>) and its mark's ink on the accent tile
  freefield: (t, sw) => `.switch input + i { ${sw.off} } .switch input:checked + i { ${sw.on} } .logo .mark path { stroke: ${t['accent-fg']} !important; } .logo .mark circle { fill: ${t['accent-fg']} !important; }`
}
