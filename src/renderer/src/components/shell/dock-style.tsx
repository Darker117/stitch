// Styles for the desktop dock, scoped under `.sd-*` so they stay out of the shared stylesheet.
// The "clay" look: raised round buttons (light top-left → darker bottom-right, soft drop shadow, a hairline rim of
// light) sitting in a recessed, milled well; the active one is pressed in and its icon glows in the theme accent.
// Clay tones follow the app's clay tokens when the stylesheet defines them, else fall back to the reference values
// warmed a touch towards the theme tint. Unlayered on purpose: it must win over the base layer's `:focus-visible`
// ring, which would otherwise replace the buttons' shadows.

const CSS = String.raw`
.sd-col {
  /* The app's clay tokens (styles.css), with the reference values as a fallback. */
  --sd-clay-top: var(--clay-top, color-mix(in oklab, #383d43 90%, var(--tint)));
  --sd-clay-base: var(--clay-base, color-mix(in oklab, #2d3035 90%, var(--tint)));
  --sd-clay-deep: color-mix(in oklab, var(--sd-clay-base), black 16%);
  --sd-milled: var(--milled, color-mix(in oklab, #141518 86%, transparent));
  --sd-ink: color-mix(in oklab, var(--fg-2) 78%, var(--fg-3));
  --sd-ink-hi: var(--fg);
  --sd-ease: var(--ease-clay, cubic-bezier(0.16, 1, 0.3, 1));
  --sd-glow: var(--glow, color-mix(in oklab, var(--accent) 72%, transparent));
  /* Same four layers in every state so they glide into each other. */
  --sd-shadow: 0 4px 8px rgb(0 0 0 / 0.42), 0 1px 1.5px rgb(0 0 0 / 0.3), inset 0 1px 1.5px rgb(255 255 255 / 0.1), inset 0 -1.5px 3px rgb(0 0 0 / 0.2);
  --sd-shadow-lift: 0 9px 16px rgb(0 0 0 / 0.46), 0 1px 2px rgb(0 0 0 / 0.3), inset 0 1px 1.5px rgb(255 255 255 / 0.14), inset 0 -1.5px 3px rgb(0 0 0 / 0.18);
  --sd-shadow-in: 0 1px 0 rgb(255 255 255 / 0.05), 0 0 0 transparent, inset 0 1px 0 transparent, inset 0 3px 6px rgb(0 0 0 / 0.7);
  --sd-ring: 0 0 0 2px var(--sd-milled), 0 0 0 3.5px color-mix(in oklab, var(--accent) 80%, transparent), 0 0 14px color-mix(in oklab, var(--accent) 30%, transparent);
  position: fixed;
  z-index: 30;
  left: 8px;
  top: calc(var(--titlebar) + 8px);
  bottom: 8px;
  width: 50px;
  pointer-events: none;
}

/* See-through buttons (theme.buttonOpacity < 1): the pressed-in tone is mixed before the alpha, like the rest. */
html[data-clay='glass'] .sd-col {
  --sd-clay-deep: color-mix(in oklab, color-mix(in oklab, var(--clay-base-solid), black 16%) var(--clay-a), transparent);
}

/* The recessed well the buttons sit in. Full column height; clip-path reveals as much as the stack needs, and it
   moves up with the dock's lift (dock.tsx Well). The clip is also what can be grabbed to slide the dock. */
.sd-well {
  position: absolute;
  inset: 0;
  border-radius: 25px;
  background: var(--sd-milled);
  backdrop-filter: blur(18px) saturate(140%);
  will-change: clip-path, transform;
  pointer-events: auto;
  cursor: grab;
}
html[data-dock-drag], html[data-dock-drag] * { cursor: grabbing !important; }
/* The well's recessed shadow, drawn over the underglow so the capsule still reads as sunk in. */
.sd-well::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  box-shadow:
    inset 0 4px 9px rgb(0 0 0 / 0.55),
    inset 0 -1px 0 rgb(255 255 255 / 0.05),
    inset 0 0 0 1px rgb(255 255 255 / 0.035);
  pointer-events: none;
}
/* Underglow: light pooling at the bottom of the well and rising behind the buttons, in the theme's accents
   (styles.css --underglow). Inside the well, so its clip keeps every pixel within the capsule; as tall as the
   column and scaled to what the well shows, so it rises and folds with the dock (a transform only). */
.sd-glow {
  position: absolute;
  inset: 0;
  background: var(--underglow);
  transform-origin: 50% 100%;
  pointer-events: none;
  will-change: transform, opacity;
}

.sd-stack {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 5px;
}
.sd-scroll {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 0;
}
.sd-scroll[data-scroll='true'] {
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  margin: -5px;
  padding: 5px;
  width: calc(100% + 10px);
  pointer-events: auto;
  mask-image: linear-gradient(to bottom, transparent 0, #000 14px, #000 calc(100% - 6px), transparent 100%);
}
.sd-scroll[data-scroll='true']::-webkit-scrollbar { display: none; }

/* Folded away: inert, and hidden once the fold has played. */
.sd-scroll[inert] > * {
  visibility: hidden;
  transition: visibility 0s linear 0.4s;
}

.sd-slot {
  position: relative;
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  flex-shrink: 0;
}

.sd-btn {
  position: relative;
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  color: var(--sd-ink);
  background: linear-gradient(135deg, var(--sd-clay-top), var(--sd-clay-base));
  box-shadow: var(--sd-shadow);
  outline: none;
  pointer-events: auto;
  -webkit-app-region: no-drag;
  transition:
    color 0.2s var(--sd-ease),
    box-shadow 0.28s var(--sd-ease),
    transform 0.28s var(--sd-ease),
    filter 0.28s var(--sd-ease);
}
.sd-btn > svg {
  width: 17px;
  height: 17px;
  stroke-width: 1.8;
  transition: filter 0.3s var(--sd-ease);
}
.sd-btn:hover {
  color: var(--sd-ink-hi);
  transform: translateY(-1.5px);
  box-shadow: var(--sd-shadow-lift);
}
.sd-btn:active {
  transform: scale(0.96);
  transition-duration: 0.08s;
}
/* Pressed in, glowing icon. */
.sd-btn[data-active='true'] {
  color: var(--accent);
  transform: none;
  background: linear-gradient(135deg, var(--sd-clay-base), var(--sd-clay-deep));
  box-shadow: var(--sd-shadow-in);
}
.sd-btn[data-active='true'] > svg {
  filter: drop-shadow(0 0 5px var(--sd-glow)) drop-shadow(0 0 1px var(--sd-glow));
}
.sd-btn:focus-visible { box-shadow: var(--sd-ring), var(--sd-shadow); }
.sd-btn[data-active='true']:focus-visible { box-shadow: var(--sd-ring), var(--sd-shadow-in); }

/* Something waiting for you (the update): accent icon without the pressed-in look. */
.sd-btn[data-tone='accent'] { color: var(--accent); }
.sd-btn[data-tone='accent'] > svg { filter: drop-shadow(0 0 4px var(--sd-glow)); }

/* Toggle: a hair brighter so it reads as the handle of the whole dock. */
.sd-toggle {
  color: color-mix(in oklab, var(--fg) 82%, var(--fg-2));
  z-index: 2;
}
.sd-toggle:hover { color: var(--fg); }
.sd-toggle > svg { width: 24px; height: 24px; }

/* Status LED on a button's shoulder. */
.sd-led {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 7px;
  height: 7px;
  border-radius: 99px;
  box-shadow: 0 0 0 1.5px var(--sd-clay-top);
}
.sd-led[data-state='online'] { background: var(--success); box-shadow: 0 0 0 1.5px var(--sd-clay-top), 0 0 7px color-mix(in oklab, var(--success) 85%, transparent); }
.sd-led[data-state='warn'] { background: var(--warning); box-shadow: 0 0 0 1.5px var(--sd-clay-top), 0 0 7px color-mix(in oklab, var(--warning) 80%, transparent); }
.sd-led[data-state='offline'] { background: #5d626b; }
.sd-led[data-state='accent'] { background: var(--accent); box-shadow: 0 0 0 1.5px var(--sd-clay-top), 0 0 8px var(--sd-glow); animation: sd-breathe 2.4s ease-in-out infinite; }
@keyframes sd-breathe { 50% { opacity: 0.55; } }

/* Milled groove between groups. */
.sd-divider {
  width: 18px;
  height: 2px;
  flex-shrink: 0;
  border-radius: 2px;
  background: rgb(0 0 0 / 0.55);
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.06);
}

/* Avatar button: the picture sits in a clay bezel. */
.sd-avatar { padding: 4px; }
.sd-avatar > div { transition: box-shadow 0.3s var(--sd-ease); }
.sd-avatar[data-active='true'] > div {
  box-shadow: 0 0 0 1.5px var(--accent), 0 0 12px var(--sd-glow);
}

/* Hover label: slides out to the right of the button. */
.sd-tip {
  position: absolute;
  left: calc(100% + 12px);
  top: -15px;
  height: 30px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border-radius: 999px;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: -0.005em;
  color: var(--fg);
  background: linear-gradient(135deg, var(--sd-clay-top), var(--sd-clay-base));
  box-shadow:
    0 8px 18px rgb(0 0 0 / 0.5),
    inset 0 1px 1px rgb(255 255 255 / 0.09);
  pointer-events: none;
}
.sd-tip[data-active='true'] { color: color-mix(in oklab, var(--accent) 70%, var(--fg)); }
.sd-tip-sub { margin-left: -2px; font-weight: 500; color: var(--fg-3); }
/* A see-through label floats over the page: frost what's behind it so it stays readable. */
html[data-clay='glass'] .sd-tip { backdrop-filter: blur(14px) saturate(140%); }
.sd-tip kbd {
  font: 500 10px var(--font-mono);
  color: var(--sd-ink);
  padding: 1px 5px;
  border-radius: 6px;
  background: var(--sd-milled);
  box-shadow: inset 0 1px 2px rgb(0 0 0 / 0.6);
}

/* Flyouts (chats, more). */
.sd-fly {
  position: absolute;
  left: calc(100% + 12px);
  width: 290px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 18px;
  pointer-events: auto;
  -webkit-app-region: no-drag;
  transform-origin: left bottom;
}
.sd-row {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 36px;
  padding: 0 8px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--fg-2);
  transition: background-color 0.2s, color 0.2s;
}
.sd-row:hover { background: rgb(255 255 255 / 0.05); color: var(--fg); }
.sd-row[data-active='true'] { background: rgb(255 255 255 / 0.07); color: var(--fg); }
.sd-row > span:first-child {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 99px;
  color: var(--sd-ink);
  background: linear-gradient(135deg, var(--sd-clay-top), var(--sd-clay-base));
  box-shadow: 0 2px 5px rgb(0 0 0 / 0.4), inset 0 1px 1px rgb(255 255 255 / 0.1);
}
.sd-row > span:first-child > svg { width: 14px; height: 14px; }
.sd-row[data-active='true'] > span:first-child {
  color: var(--accent);
  background: linear-gradient(135deg, var(--sd-clay-base), var(--sd-clay-deep));
  box-shadow: inset 0 2px 4px rgb(0 0 0 / 0.7);
}
.sd-row[data-active='true'] > span:first-child > svg { filter: drop-shadow(0 0 4px var(--sd-glow)); }
.sd-row:focus-visible { box-shadow: var(--ring); outline: none; }

/* The brand in the title bar, centred over the dock column. */
.sd-brand {
  position: absolute;
  z-index: 31;
  top: 0;
  left: 22px;
  height: var(--titlebar);
  display: flex;
  align-items: center;
  gap: 8px;
  -webkit-app-region: no-drag;
}

@media (prefers-reduced-motion: reduce) {
  .sd-btn, .sd-btn > svg { transition-duration: 0.01s; }
}
`

export function DockStyles(): React.JSX.Element {
  return <style>{CSS}</style>
}
