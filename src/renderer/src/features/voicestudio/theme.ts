// Stitch's theme for VoiceStudio's page, built from the live tokens (accents from the user's palette or wallpaper,
// panel colours, button opacity). VoiceStudio has a full theme system of its own — every colour is one of its
// `--app-theme-*` roles, and its components carry `data-slot` / `data-variant` — so Stitch's look goes on as one
// more theme: every role set (`!important` beats the inline values its theme hook writes), then its controls
// restyled as Stitch's clay buttons, milled fields, glass cards and liquid accents.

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
  const clayA = `${Math.round(alpha * 100)}%`
  const clayTop = mix(mix(solid, 87, 'white'), Number.parseFloat(clayA))
  const clayBase = mix(mix(solid, 93.5, 'white'), Number.parseFloat(clayA))
  const milled = `oklch(from ${solid} calc(l - 0.075) c h / ${(0.45 + alpha * 0.45).toFixed(3)})`
  const roles: Record<string, string> = {
    canvas: mix(solid, 78),
    chrome: 'transparent',
    toolbar: 'transparent',
    'toolbar-foreground': t.fg,
    'toolbar-border': t.line,
    'toolbar-control': clayBase,
    'toolbar-control-foreground': t.fg,
    'toolbar-control-hover': mix(solid, 88, 'white'),
    surface: t['panel-hi'],
    'surface-raised': t['panel-hover'],
    'surface-overlay': mix(solid, 97),
    text: t.fg,
    'text-muted': t['fg-2'],
    border: t.line,
    input: milled,
    focus: t.accent,
    accent: t.accent,
    'accent-foreground': t['accent-fg'],
    secondary: t['panel-hover'],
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
    sidebar: 'rgb(0 0 0 / 0.16)',
    'sidebar-foreground': t.fg,
    'sidebar-muted-foreground': t['fg-2'],
    'sidebar-control-surface': t['panel-hover'],
    'sidebar-row-hover': t['panel-hover'],
    'sidebar-row-active': mix(t.accent, 14),
    'sidebar-row-selected': mix(t.accent, 18),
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
  const grad = `linear-gradient(120deg, ${t['accent-2']} 0%, ${mix(t['accent-2'], 45, t.accent)} 50%, ${t.accent} 100%)`
  const clay = `linear-gradient(145deg, ${clayTop}, ${clayBase})`
  const clayShadow = '0 3px 7px -1px rgb(0 0 0 / 0.5), 0 1px 1.5px rgb(0 0 0 / 0.32), inset 0 1px 0.5px rgb(255 255 255 / 0.1), inset 0 -1.5px 3px rgb(0 0 0 / 0.2)'
  const pressed = '0 1px 0 rgb(255 255 255 / 0.05), inset 0 2.5px 6px rgb(0 0 0 / 0.62)'
  const milledShadow = 'inset 0 2px 4.5px rgb(0 0 0 / 0.5), inset 0 0 0 1px rgb(0 0 0 / 0.16), 0 1px 0 rgb(255 255 255 / 0.05)'
  const glowRing = `0 0 0 1px ${mix(t.accent, 58)}, 0 0 16px -3px ${mix(t.accent, 60)}`
  return `/* Stitch's theme over VoiceStudio — generated from Stitch's live theme; VoiceStudio itself is unchanged. */
:root, :root[data-theme-id] {
  color-scheme: dark !important;
${vars}
  --radius: 14px !important;
  --control-radius: 10px !important;
}
html, body, #root { background: transparent !important; }
body { color: ${t.fg}; -webkit-font-smoothing: antialiased; }
::selection { background: ${mix(t.accent, 34)}; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
::-webkit-scrollbar-thumb { background: ${t['line-strong']}; border-radius: 10px; border: 3px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-thumb:hover { background: ${t['fg-3']}; border: 3px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-button { display: none; height: 0; width: 0; }

/* Inside Stitch: no sponsor / integrations ad strip (its directory stays on the Integrations page), and no theme
   picker of its own — Stitch's theme (Settings → Appearance in Stitch) is the one it wears. */
.sponsor-strip { display: none !important; }
[data-slot='settings-row']:has(#theme-label), section:has(#palette-light):not(:has(#glass-label)), section:has(#palette-dark):not(:has(#glass-label)) { display: none !important; }

/* Buttons: Stitch's clay — raised, sunk while pressed; the main action lit in the accent. */
[data-slot='button'] { transition: background 0.18s, box-shadow 0.18s, color 0.18s, transform 0.12s !important; }
[data-slot='button'][data-variant='default'] {
  background: ${grad} !important;
  border-color: transparent !important;
  color: #fff !important;
  box-shadow: 0 6px 18px -6px ${mix(t.accent, 70)}, inset 0 1px 0 rgb(255 255 255 / 0.28), inset 0 -2px 4px rgb(0 0 0 / 0.18) !important;
}
[data-slot='button'][data-variant='default']:hover { filter: brightness(1.06) saturate(1.05); }
[data-slot='button'][data-variant='outline'], [data-slot='button'][data-variant='secondary'] {
  background: ${clay} !important;
  border-color: transparent !important;
  color: ${t.fg} !important;
  box-shadow: ${clayShadow} !important;
}
[data-slot='button'][data-variant='outline']:hover, [data-slot='button'][data-variant='secondary']:hover { filter: brightness(1.12); }
[data-slot='button'][data-variant='ghost']:hover, [data-slot='button'][data-variant='ghost'][aria-expanded='true'] { background: ${t['panel-hover']} !important; }
[data-slot='button'][data-variant='destructive'] { background: ${mix(t.danger, 16)} !important; color: ${t.danger} !important; }
[data-slot='button']:active:not(:disabled) { box-shadow: ${pressed} !important; transform: translateY(0.5px); }
[data-slot='button']:focus-visible { box-shadow: ${glowRing} !important; }

/* Fields: milled wells that light up when focused. */
[data-slot='input'], [data-slot='textarea'], [data-slot='select-trigger'] {
  background: ${milled} !important;
  border-color: transparent !important;
  box-shadow: ${milledShadow} !important;
}
[data-slot='input']:focus-visible, [data-slot='textarea']:focus-visible, [data-slot='select-trigger']:focus-visible, [data-slot='select-trigger'][aria-expanded='true'] {
  box-shadow: ${milledShadow}, ${glowRing} !important;
}

/* Cards and panels: glass with a hairline. */
[data-slot='card'] {
  background: ${t['panel-hi']} !important;
  border: 1px solid ${t.line} !important;
  border-radius: 16px !important;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.03) !important;
}

/* Floating layers: the strong glass of Stitch's menus and dialogs. */
[data-slot='popover-content'], [data-slot='select-content'], [data-slot='dialog-content'], [data-slot='tooltip-content'], [role='menu'] {
  background: ${mix(solid, 94)} !important;
  border: 1px solid ${t['line-strong']} !important;
  box-shadow: 0 24px 60px -12px rgb(0 0 0 / 0.65), 0 0 0 1px ${t.line} !important;
  backdrop-filter: blur(${t['glass-blur']}) saturate(140%);
}
[data-slot='dialog-content'] { border-radius: 18px !important; }
[data-slot='dialog-overlay'] { background: rgb(4 3 8 / 0.55) !important; backdrop-filter: blur(4px); }
[data-slot='select-item'][data-highlighted], [role='menuitem'][data-highlighted] { background: ${t['panel-hover']} !important; }

/* Tabs and toggle groups: a milled rail with a clay pill on the chosen one. */
[data-slot='tabs-list'], [data-slot='toggle-group'] { background: ${milled} !important; box-shadow: ${milledShadow} !important; border-color: transparent !important; }
[data-slot='tabs-trigger'][data-active], [data-slot='tabs-trigger'][aria-selected='true'], [data-slot='toggle-group-item'][data-pressed], [data-slot='toggle-group-item'][aria-pressed='true'] {
  background: ${clay} !important;
  box-shadow: ${clayShadow} !important;
  color: ${t.fg} !important;
}

/* Switches, sliders, progress: the accent light. */
[data-slot='switch'] { background: ${milled} !important; box-shadow: ${milledShadow} !important; }
[data-slot='switch'][data-checked], [data-slot='switch'][aria-checked='true'] { background: ${grad} !important; box-shadow: 0 0 12px -2px ${mix(t.accent, 55)} !important; }
[data-slot='switch-thumb'] { background: ${clay} !important; box-shadow: ${clayShadow} !important; }
[data-slot='slider-track'], [data-slot='progress-track'] { background: ${milled} !important; box-shadow: ${milledShadow} !important; }
[data-slot='slider-range'], [data-slot='progress-indicator'] { background: ${grad} !important; box-shadow: 0 0 10px -2px ${mix(t.accent, 55)}; }
[data-slot='slider-thumb'] { background: #f4f1fa !important; border-color: transparent !important; box-shadow: 0 2px 6px rgb(0 0 0 / 0.55), 0 0 0 3px ${mix(t.accent, 25)} !important; }
[data-slot='kbd'] { background: ${clay} !important; box-shadow: ${clayShadow} !important; border-color: transparent !important; }
`
}
