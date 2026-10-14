// Stitch's look for VoiceStudio's page, built from the live tokens (accents from the user's palette or wallpaper,
// panel colours, button opacity). VoiceStudio has a full theme system of its own — every colour is one of its
// `--app-theme-*` roles, and its components carry `data-slot` / `data-variant` — so Stitch's look goes on as one
// more theme: every role set (`!important` beats the inline values its theme hook writes), Stitch's rounding and
// type sizes, then its surfaces and controls as Stitch's own: hairline cards, clay buttons and chips, milled fields,
// strong-glass dialogs / menus / tooltips / toasts. The definitions are copied from styles.css (glass, clay,
// milled), with the live values.

type Tokens = Record<string, string>

const NAMES = [
  'accent',
  'accent-2',
  'accent-fg',
  'panel',
  'panel-strong',
  'panel-solid',
  'panel-hi',
  'panel-hover',
  'line',
  'line-strong',
  'fg',
  'fg-2',
  'fg-3',
  'danger',
  'success',
  'warning',
  'glass-blur',
  'clay-alpha'
]

export function readTokens(): Tokens {
  // The theme's own values first (`applyTheme` writes them inline): the accents are registered colours that glide
  // to a new value, so their computed value mid-change is a colour in between.
  const inline = document.documentElement.style
  const cs = getComputedStyle(document.documentElement)
  const t: Tokens = {}
  for (const n of NAMES) t[n] = inline.getPropertyValue(`--${n}`).trim() || cs.getPropertyValue(`--${n}`).trim()
  const fb: Tokens = {
    accent: '#f08a6c',
    'accent-2': '#8c84e6',
    'accent-fg': '#140f1c',
    panel: 'rgb(17 15 25 / 0.72)',
    'panel-strong': 'rgb(14 12 21 / 0.86)',
    'panel-solid': '#110f18',
    'panel-hi': 'rgb(255 255 255 / 0.035)',
    'panel-hover': 'rgb(255 255 255 / 0.06)',
    line: 'rgb(255 255 255 / 0.075)',
    'line-strong': 'rgb(255 255 255 / 0.13)',
    fg: '#eeebf5',
    'fg-2': '#aaa4b9',
    'fg-3': '#6d687c',
    danger: '#f06f7e',
    success: '#6fd4a4',
    warning: '#f2c36b',
    'glass-blur': '22px',
    'clay-alpha': '1'
  }
  for (const n of NAMES) if (!t[n]) t[n] = fb[n]
  return t
}

const mix = (a: string, pct: number, b = 'transparent'): string => `color-mix(in oklab, ${a} ${pct}%, ${b})`

export function voiceStudioCss(t: Tokens = readTokens()): string {
  const solid = t['panel-solid']
  const alpha = Number.parseFloat(t['clay-alpha']) || 1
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
  const glowRing = `0 0 0 1px ${mix(t.accent, 58)}, 0 0 16px -3px ${mix(t.accent, 60)}`
  const ring = `0 0 0 1px ${mix(t.accent, 55)}, 0 0 0 4px ${mix(t.accent, 16)}`
  const grad = `linear-gradient(120deg, ${t['accent-2']} 0%, ${mix(t['accent-2'], 45, t.accent)} 50%, ${t.accent} 100%)`
  const accentGlow = `0 6px 16px -6px ${mix(t.accent, 75)}, 0 0 18px -6px ${mix(t.accent, 60)}, inset 0 1px 0.5px rgb(255 255 255 / 0.3), inset 0 -2px 5px rgb(0 0 0 / 0.16)`
  const blur = t['glass-blur']
  const glassStrong = `background: ${t['panel-strong']} !important; backdrop-filter: blur(calc(${blur} + 8px)) saturate(155%) !important; border: 1px solid ${t['line-strong']} !important;`
  const popShadow = `0 24px 60px -12px rgb(0 0 0 / 0.65), 0 0 0 1px ${t.line}, inset 0 1px 0.5px rgb(255 255 255 / 0.07)`
  // Stitch's holographic foil (styles.css .holo-foil): the accents' bands drifting under a sheen — the logo and switches.
  const foil = `--st-holo-a: oklch(from var(--st-accent) l calc(c * 1.25) h); --st-holo-b: oklch(from var(--st-accent-2) l calc(c * 1.25) h); --st-holo-m: oklch(from color-mix(in oklab, var(--st-accent) 50%, var(--st-accent-2)) l calc(c * 1.25) h); background-color: var(--st-accent) !important; background-image: linear-gradient(105deg, transparent 0 38%, rgb(255 255 255 / 0.62) 50%, transparent 62% 100%), linear-gradient(100deg, color-mix(in oklab, var(--st-holo-a) 34%, #f6f3f8) 0%, color-mix(in oklab, var(--st-holo-a) 82%, #f6f3f8) 17%, color-mix(in oklab, var(--st-holo-m) 44%, #f6f3f8) 33%, color-mix(in oklab, var(--st-holo-b) 84%, #f6f3f8) 50%, color-mix(in oklab, var(--st-holo-m) 62%, #f6f3f8) 67%, color-mix(in oklab, var(--st-holo-a) 56%, #f6f3f8) 83%, color-mix(in oklab, var(--st-holo-a) 34%, #f6f3f8) 100%) !important; background-size: 120px 100%, 88px 100% !important; animation: st-holo 7s linear infinite;`
  const raised = `background-color: ${clayBase} !important; background-image: ${clay} !important; box-shadow: ${clayShadow} !important;`
  // Every colour role of VoiceStudio's theme. Its page sits in Stitch's glass frame, so the canvas is clear and its
  // side panels a shade darker, like Stitch's own panels inside a window.
  const roles: Record<string, string> = {
    canvas: 'transparent',
    chrome: 'transparent',
    toolbar: 'transparent',
    'toolbar-foreground': t.fg,
    'toolbar-border': t.line,
    'toolbar-control': clayBase,
    'toolbar-control-foreground': t.fg,
    'toolbar-control-hover': mix(solid, 88, 'white'),
    surface: t['panel-hi'],
    'surface-raised': t['panel-hover'],
    'surface-overlay': t['panel-strong'],
    text: t.fg,
    'text-muted': t['fg-2'],
    border: t.line,
    input: milled,
    focus: t.accent,
    accent: t.accent,
    'accent-foreground': t['accent-fg'],
    secondary: clayBase,
    'secondary-foreground': t.fg,
    muted: t['panel-hi'],
    'muted-foreground': t['fg-2'],
    placeholder: t['fg-3'],
    'secondary-label': t['fg-2'],
    'icon-muted': t['fg-3'],
    error: t.danger,
    'error-foreground': t.danger,
    'error-surface': mix(t.danger, 13),
    warning: t.warning,
    'warning-foreground': t.warning,
    'warning-surface': mix(t.warning, 12),
    update: t['accent-2'],
    'update-foreground': t['accent-2'],
    'update-surface': mix(t['accent-2'], 14),
    'accent-surface': mix(t.accent, 14),
    'accent-surface-foreground': t.fg,
    'message-surface': t['panel-hover'],
    'message-foreground': t.fg,
    'message-action': t.accent,
    'message-action-foreground': t['accent-fg'],
    'message-action-hover': mix(t.accent, 88, 'white'),
    'code-background': 'rgb(0 0 0 / 0.32)',
    'code-foreground': t.fg,
    sidebar: 'rgb(0 0 0 / 0.14)',
    'sidebar-foreground': t.fg,
    'sidebar-muted-foreground': t['fg-2'],
    'sidebar-control-surface': t['panel-hover'],
    'sidebar-row-hover': t['panel-hover'],
    'sidebar-row-active': clayBase,
    'sidebar-row-selected': clayBase,
    'sidebar-border': t.line,
    'terminal-background': 'rgb(0 0 0 / 0.4)',
    'terminal-foreground': t.fg,
    'terminal-cursor': t.accent,
    'terminal-selection-background': mix(t.accent, 30),
    'terminal-scrollbar': t['line-strong'],
    'terminal-scrollbar-hover': t['fg-3']
  }
  const vars = Object.entries(roles)
    .map(([k, v]) => `  --app-theme-${k}: ${v} !important;`)
    .join('\n')
  // Boxes VoiceStudio paints with Tailwind classes (cards, rows, sections), matched by a class that starts with it.
  const boxes = ['bg-card', 'bg-muted', 'bg-background/', 'bg-sidebar-accent', 'bg-secondary/']
    .map((c) => `[class^="${c}"]:not([data-slot='button']), [class*=" ${c}"]:not([data-slot='button'])`)
    .join(', ')
  return `/* Stitch's look over VoiceStudio — generated from Stitch's live theme; VoiceStudio itself is unchanged. */
:root, :root[data-theme-id] {
  color-scheme: dark !important;
${vars}
  /* Stitch's rounding (10 / 14 / 18 / 22 px from this) and type (12-13 px body). */
  --radius: 10px !important;
  --control-radius: 10px !important;
  --text-ui: 0.8125rem !important;
  --text-xs: 0.6875rem !important;
  --text-sm: 0.8125rem !important;
  --text-base: 0.875rem !important;
  --text-lg: 1rem !important;
  --text-xl: 1.125rem !important;
  --font-sans: 'Inter Variable', 'Segoe UI Variable Text', system-ui, sans-serif !important;
  /* Stitch's tokens for what Stitch draws in the page itself (bridge.js: the speed slider). */
  --st-accent: ${t.accent};
  --st-accent-2: ${t['accent-2']};
  --st-fg: ${t.fg};
  --st-fg-3: ${t['fg-3']};
  --st-milled: ${milled};
  --st-milled-shadow: ${milledShadow};
  --st-glow-soft: ${mix(t.accent, 34)};
  --st-glow-ring: ${glowRing};
}
html, body, #root { background: transparent !important; }
body { color: ${t.fg}; -webkit-font-smoothing: antialiased; letter-spacing: 0; }
::selection { background: ${mix(t.accent, 34)}; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
::-webkit-scrollbar-thumb { background: ${t['line-strong']}; border-radius: 10px; border: 3px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-thumb:hover { background: ${t['fg-3']}; border: 3px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-button { display: none; height: 0; width: 0; }
h1, h2, h3 { letter-spacing: -0.015em; }

/* Inside Stitch: no sponsor / integrations ad strip, no support or "Get Pro" pages (Stitch links the creator's Ko-fi
   in its own menu), and no theme picker of its own: Stitch's theme is the one it wears. */
.sponsor-strip, .support-shortcut, a[href*="settings/support"] { display: none !important; }
[data-slot='settings-row']:has(#theme-label), section:has(#palette-light):not(:has(#glass-label)), section:has(#palette-dark):not(:has(#glass-label)) { display: none !important; }

/* Side panels and the page's own bars. */
aside, [data-slot='secondary-sidebar'], [data-slot='compact-main-sidebar'] { background: rgb(0 0 0 / 0.14) !important; border-color: ${t.line} !important; box-shadow: none !important; }
header { border-color: ${t.line} !important; }

/* Cards, rows and sections: Stitch's hairline cards (a faint lift, a 1 px line, the top edge lit). */
${boxes}, [data-slot='card'], [data-slot='alert'] {
  background: ${t['panel-hi']} !important;
  border-color: ${t.line} !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.05) !important;
}
[data-slot='card'] { border: 1px solid ${t.line} !important; border-radius: 14px !important; }
/* Rows (and boxes) inside a card are part of it — Stitch never boxes a row or a switch inside a card: no fill or edge
   of their own, only the hairline between rows. */
[data-slot='settings-row'], :is(.glass-panel, [data-slot='card']) :is(${boxes}) { background: transparent !important; box-shadow: none !important; border-radius: 0 !important; }
:is(.glass-panel, [data-slot='card']) > [data-slot='settings-row'] + [data-slot='settings-row'], :is(.glass-panel, [data-slot='card']) > * + * { border-color: ${t.line} !important; }
label[class*="border-dashed"], div[class*="border-dashed"] { border-color: ${t['line-strong']} !important; background: ${milled} !important; box-shadow: ${milledShadow} !important; }
[class^="bg-primary/"], [class*=" bg-primary/"] { background: ${mix(t.accent, 14)} !important; }

/* Buttons: Stitch's clay, raised, lifting on hover, sunk while pressed; the main action lit with the accents. */
[data-slot='button'] { transition: box-shadow 0.25s cubic-bezier(0.16, 1, 0.3, 1), filter 0.2s, color 0.2s !important; font-weight: 500; }
/* Breathing room: Stitch's raised buttons and chips need more space than VoiceStudio's flat ones — rows of buttons,
   chips and statuses get even gaps (icon bars a little), and a settings row's actions line up row to row (the last
   button one width, Select / Selected alike). */
[class~="gap-0.5"]:has(> button, > [data-slot='button']) { gap: 4px !important; }
:is([class~="gap-1"], [class~="gap-1.5"]):has(> button, > [data-slot='button'], > [data-slot='badge']) { gap: 8px !important; }
[class~="gap-2"]:has(> button, > [data-slot='button'], > [data-slot='badge']) { column-gap: 10px !important; }
[data-slot='settings-row'] [class*="@2xl:justify-end"] { column-gap: 12px !important; row-gap: 8px !important; }
[data-slot='settings-row'] [class*="@2xl:justify-end"] > [data-slot='button']:last-child { min-width: 96px; justify-content: center; }
[data-slot='button'][data-variant='default'] { background: ${grad} !important; border-color: transparent !important; color: #fff !important; box-shadow: ${accentGlow} !important; }
[data-slot='button'][data-variant='default']:hover { filter: brightness(1.08); }
[data-slot='button'][data-variant='outline'], [data-slot='button'][data-variant='secondary'] { ${raised} border-color: transparent !important; color: ${t.fg} !important; }
[data-slot='button'][data-variant='outline']:hover, [data-slot='button'][data-variant='secondary']:hover { box-shadow: ${clayLift} !important; filter: brightness(1.07); }
[data-slot='button'][data-variant='ghost'] { color: ${t['fg-2']}; }
[data-slot='button'][data-variant='ghost']:hover, [data-slot='button'][data-variant='ghost'][aria-expanded='true'] { ${raised} color: ${t.fg} !important; }
[data-slot='button'][data-variant='destructive'] { background-color: ${clayBase} !important; background-image: linear-gradient(145deg, ${mix(clayTop, 84, t.danger)}, ${mix(clayBase, 89, t.danger)}) !important; box-shadow: ${clayShadow} !important; color: ${t.danger} !important; border-color: transparent !important; }
[data-slot='button']:active:not(:disabled), [data-slot='button'][data-state='open'] { background-image: ${claySunk} !important; box-shadow: ${pressed} !important; filter: none !important; }
[data-slot='button'][data-variant='default']:active:not(:disabled) { background: ${grad} !important; filter: brightness(0.96) !important; box-shadow: 0 2px 6px -2px ${mix(t.accent, 60)}, inset 0 3px 7px rgb(0 0 0 / 0.3) !important; }
[data-slot='button']:focus-visible { box-shadow: ${clayShadow}, ${ring} !important; }
a[class^="bg-[var(--sidebar-row-active)]"], a[class*=" bg-[var(--sidebar-row-active)]"], a[class^="bg-sidebar-accent"], a[class*=" bg-sidebar-accent"] { ${raised} color: ${t.fg} !important; }

/* Pills and chips. */
span[class*="rounded-full"][class*="border"]:not([data-slot="switch"]), span[class*="rounded-md"][class*="border"][class*="bg-muted"] { ${raised} border-color: transparent !important; }
[data-slot='kbd'] { ${raised} border-color: transparent !important; }

/* Fields: milled wells that light up when focused. */
[data-slot='input'], [data-slot='textarea'], [data-slot='select-trigger'], input[class*="bg-input"], textarea[class*="bg-background"] {
  background: ${milled} !important;
  border-color: transparent !important;
  box-shadow: ${milledShadow} !important;
  transition: background-color 0.2s, box-shadow 0.3s !important;
}
[data-slot='input']:hover, [data-slot='textarea']:hover, [data-slot='select-trigger']:hover { background: ${milledHover} !important; }
[data-slot='input']:focus-visible, [data-slot='textarea']:focus-visible, [data-slot='select-trigger']:focus-visible, [data-slot='select-trigger'][aria-expanded='true'], input[class*="bg-input"]:focus, textarea[class*="bg-background"]:focus {
  background: ${milledHover} !important;
  box-shadow: ${milledShadow}, ${glowRing} !important;
  outline: none !important;
}
:focus-visible { outline-color: ${mix(t.accent, 55)} !important; }

/* Windows: Stitch's dialogs, strong glass with 20 px corners and a deep shadow over a dimmed, softened page. */
[data-slot='dialog-overlay'] { background: rgb(0 0 0 / 0.55) !important; backdrop-filter: blur(6px) !important; }
[data-slot='dialog-content'], [role='dialog'], [role='alertdialog'] {
  ${glassStrong}
  border-radius: 20px !important;
  box-shadow: 0 40px 90px -24px rgb(0 0 0 / 0.85), 0 0 0 1px ${t.line}, inset 0 1px 1px rgb(255 255 255 / 0.07) !important;
}
[data-slot='dialog-title'] { font-size: 15px !important; font-weight: 600 !important; letter-spacing: -0.015em; }
[data-slot='dialog-description'] { font-size: 12px !important; color: ${t['fg-3']} !important; }
[data-slot='dialog-header'] { border-color: ${t.line} !important; }
[data-slot='dialog-footer'] { border-color: ${t.line} !important; background: transparent !important; }
[data-slot='dialog-close'] { border-radius: 8px !important; color: ${t['fg-3']} !important; }

/* Menus, lists and popovers: Stitch's strong glass, rows that rise as clay under the pointer. */
[data-slot='popover-content'], [data-slot='select-content'], [role='menu'], [role='listbox'] {
  ${glassStrong}
  border-radius: 14px !important;
  box-shadow: ${popShadow} !important;
}
/* A list inside a window or menu is part of it, not another box. */
[role='dialog'] [role='listbox'], [data-slot='dialog-content'] [role='listbox'], [data-slot='popover-content'] [role='listbox'], [role='menu'] [role='menu'] { background: transparent !important; border: 0 !important; box-shadow: none !important; backdrop-filter: none !important; }
[data-slot='select-item'], [role='menuitem'], [role='option'], [role='menuitemradio'], [role='menuitemcheckbox'] { border-radius: 8px !important; font-size: 12.5px; }
[role='option'][aria-selected='true'], [role='option'][data-selected='true'], [cmdk-item][data-selected='true'] { ${raised} color: ${t.fg} !important; }
[data-slot='select-item'][data-highlighted], [role='menuitem'][data-highlighted], [role='option'][data-highlighted], [role='menuitemradio'][data-highlighted], [role='menuitemcheckbox'][data-highlighted] {
  ${raised}
  color: ${t.fg} !important;
}
[data-slot='tooltip-content'], [role='tooltip'] {
  background: ${mix(solid, 95)} !important;
  border: 1px solid ${t['line-strong']} !important;
  border-radius: 8px !important;
  color: ${t.fg} !important;
  font-size: 11.5px !important;
  box-shadow: 0 12px 28px -8px rgb(0 0 0 / 0.6) !important;
  backdrop-filter: blur(8px) !important;
}
[data-sonner-toast] {
  ${glassStrong}
  border-radius: 18px !important;
  box-shadow: ${popShadow} !important;
  color: ${t.fg} !important;
}

/* Tabs and toggle groups: a milled rail with a clay pill on the chosen one. */
[data-slot='tabs-list'], [data-slot='toggle-group'] { background: ${milled} !important; box-shadow: ${milledShadow} !important; border-color: transparent !important; }
[data-slot='tabs-trigger'][data-active], [data-slot='tabs-trigger'][aria-selected='true'], [data-slot='toggle-group-item'][data-pressed], [data-slot='toggle-group-item'][aria-pressed='true'], button[role='radio'][aria-checked='true'] {
  ${raised}
  border-color: transparent !important;
  color: ${t.fg} !important;
}

/* Speed / quality: Stitch's effort slider (bridge.js builds it; sizes and timings from EffortControl.tsx). */
.st-speed { padding: 6px 2px 2px; user-select: none; }
.st-speed-head { display: flex; align-items: center; gap: 6px; padding: 0 4px 3px; font-size: 12px; font-weight: 600; color: var(--st-fg); }
.st-speed-name { color: var(--st-accent); filter: drop-shadow(0 0 6px var(--st-glow-soft)); }
.st-speed-ends { display: flex; justify-content: space-between; padding: 0 4px 5px; font-size: 10.5px; color: var(--st-fg-3); }
.st-speed-track { position: relative; padding: 0 2px; cursor: pointer; touch-action: none; outline: none; }
.st-speed-well { position: relative; height: 28px; border-radius: 999px; background: var(--st-milled); box-shadow: var(--st-milled-shadow); }
.st-speed-track:focus-visible .st-speed-well { box-shadow: var(--st-milled-shadow), var(--st-glow-ring); }
.st-speed-clip { position: absolute; inset: 0; overflow: hidden; border-radius: 999px; }
.st-speed-fill { position: absolute; inset: 0; background: linear-gradient(90deg, color-mix(in oklab, var(--st-accent-2) 16%, transparent), color-mix(in oklab, var(--st-accent) 34%, transparent)); transition: clip-path 0.45s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.25s; }
.st-speed-dots { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; pointer-events: none; transition: opacity 0.25s; }
.st-speed-dots.st-on { opacity: 1; }
.st-speed-stop { position: absolute; top: 50%; width: 3px; height: 3px; transform: translateY(-50%); border-radius: 1px; background: color-mix(in oklab, var(--st-fg-3) 70%, transparent); transition: background-color 0.2s; }
.st-speed-stop.st-on { background: rgb(255 255 255 / 0.7); }
.st-speed-rec { position: absolute; top: 50%; width: 2px; height: 10px; transform: translateY(-50%); border-radius: 999px; background: color-mix(in oklab, var(--st-fg-3) 80%, transparent); transition: background-color 0.2s; }
.st-speed-rec.st-on { background: rgb(255 255 255 / 0.75); }
.st-speed-knob { position: absolute; top: 3px; bottom: 3px; left: 0; width: 17px; border-radius: 7px; background: #fff; box-shadow: 0 1px 6px rgb(0 0 0 / 0.45); transition: transform 0.34s cubic-bezier(0.3, 1.18, 0.5, 1); }
@media (prefers-reduced-motion: reduce) { .st-speed-knob, .st-speed-fill { transition: none; } }
/* VoiceStudio's mark in Stitch's holographic foil (bridge.js: its own logo file read at runtime, the backing tile
   left out, the rest a mask): the logo's own pixels move out of the box and the foil — the bands of the live accents
   drifting under a sheen, as on Stitch's unicorn (styles.css .holo-foil) — shows through the mask. */
img[data-st-foil] {
  object-position: -9999px -9999px;
  ${foil}
  -webkit-mask: var(--st-logo-mask) center / contain no-repeat;
  mask: var(--st-logo-mask) center / contain no-repeat;
}
@keyframes st-holo { to { background-position: 240px 0, 88px 0; } }
html[data-st-idle='true'] img[data-st-foil], html[data-st-idle='true'] [data-slot='switch'][data-checked] { animation-play-state: paused !important; }
@media (prefers-reduced-motion: reduce) { img[data-st-foil], [data-slot='switch'][data-checked] { animation: none !important; } }
/* The home page's tile around it: a raised clay tile, like Stitch's agent badges. */
[data-st-logo-tile] { ${raised} border: 0 !important; }
/* Its key fields are Stitch's (bridge.js keyFields): hidden, a note with a way to Connectors → Keys in their place. */
[data-st-hide] { display: none !important; }
/* …and the settings pages that held only those (its Credentials, its LLM page): out of its settings menu. */
a[href$='/settings/credentials'], a[href$='/settings/models/llm'] { display: none !important; }
.st-keys-note { display: flex; align-items: center; gap: 14px; padding: 12px 14px; border-radius: 14px; border: 1px solid ${mix(t.accent, 30)}; background: ${mix(t.accent, 8)}; color: ${t['fg-2']}; font-size: 12.5px; line-height: 1.5; }
.st-keys-note b { color: ${t.fg}; font-weight: 600; }
.st-keys-text { min-width: 0; flex: 1; }
.st-keys-row { margin: 8px 12px; padding: 9px 12px; border-radius: 10px; font-size: 12px; }
.st-keys-open { ${raised} flex-shrink: 0; border: 0 !important; border-radius: 999px; padding: 5px 12px; color: ${t.fg}; font-size: 12px; font-weight: 600; cursor: pointer; }
.st-keys-open:hover { filter: brightness(1.12); }
.st-keys-open:active { box-shadow: ${pressed} !important; }

/* Switches, sliders, progress: the accent light. */
/* Switches = Stitch's (components/ui/controls Switch): a dark clay knob as wide and tall as the track with half of it
   showing, the open half a milled well — wearing the holographic foil with the accent glow when on; pressing slides the
   knob to fill the track, letting go lands it on the other side (0.3 s). */
[data-slot='switch'] { width: 44px !important; height: 24px !important; overflow: hidden !important; border: 0 !important; background: ${milled} !important; box-shadow: inset 0 0 10px rgb(0 0 0 / 0.45), inset 0 1px 2px rgb(0 0 0 / 0.35), 0 1px 0 rgb(255 255 255 / 0.05) !important; transition: box-shadow 0.3s ease !important; }
[data-slot='switch'][data-size='sm'] { width: 34px !important; height: 19px !important; }
[data-slot='switch'][data-checked] { ${foil} box-shadow: 0 0 14px -3px ${mix(t.accent, 70)}, 0 0 4px -1px ${mix(t.accent, 70)}, inset 0 0 8px rgb(0 0 0 / 0.3) !important; }
[data-slot='switch'] [data-slot='switch-thumb'] { ${raised} width: 100% !important; height: 100% !important; border-radius: 9999px !important; translate: -50% 0 !important; transform: none !important; transition: translate 0.3s ease !important; }
[data-slot='switch'] [data-slot='switch-thumb'][data-checked] { translate: 50% 0 !important; }
[data-slot='switch']:active [data-slot='switch-thumb'] { translate: 0 0 !important; }
[data-slot='switch'][data-disabled] { opacity: 0.4; }
[data-slot='slider-track'], [data-slot='progress-track'] { background: ${milled} !important; box-shadow: ${milledShadow} !important; }
[data-slot='slider-range'], [data-slot='progress-indicator'] { background: ${grad} !important; box-shadow: 0 0 10px -2px ${mix(t.accent, 55)}; }
[data-slot='slider-thumb'] { background: #f4f1fa !important; border-color: transparent !important; box-shadow: 0 2px 6px rgb(0 0 0 / 0.55), 0 0 0 3px ${mix(t.accent, 25)} !important; }
`
}
