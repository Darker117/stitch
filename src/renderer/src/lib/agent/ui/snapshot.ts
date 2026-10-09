// The agents' view of the window (`ui_snapshot`): every control a person can see — buttons, links, fields,
// switches, sliders, selects, tabs, menu items, clickable rows — with a short ref that stays the same while the
// element lives, the label a person reads, its value / state and the dialog / section it sits in. Open dialogs,
// popovers, menus and select lists come first (topmost first); a modal hides the page behind it. `act.ts`
// operates the controls by ref. Plain DOM reading: works the same in the desktop window and the phone app.
import { useAppLocation } from '../app-nav'

export type UiRole = 'button' | 'link' | 'textbox' | 'checkbox' | 'switch' | 'radio' | 'tab' | 'slider' | 'select' | 'option' | 'menuitem' | 'item' | 'file'

export interface UiItem {
  ref: string
  role: UiRole
  label: string
  value?: string
  states: string[]
  section?: string
  /** Index into `UiScan.layers`. */
  layer: number
  offscreen?: boolean
  el: HTMLElement
}

export interface UiLayer {
  kind: 'page' | 'dialog' | 'popover' | 'menu' | 'list'
  title?: string
  root: Element
}

export interface UiScan {
  path: string
  layers: UiLayer[]
  /** Visible items first, layer by layer (topmost layer first), in reading order. */
  items: UiItem[]
  /** A modal layer is open: the page behind it can't be used until it closes. */
  pageHidden: boolean
}

// ─── refs ────────────────────────────────────────────────────────────────────

interface RefInfo {
  el: WeakRef<HTMLElement>
  role: UiRole
  label: string
  section?: string
  layer?: string
}

const refOf = new WeakMap<Element, string>()
const live = new Map<string, RefInfo>()
let counter = 0

function refFor(el: HTMLElement, info: Omit<RefInfo, 'el'>): string {
  let ref = refOf.get(el)
  if (!ref) {
    ref = `e${++counter}`
    refOf.set(el, ref)
  }
  live.set(ref, { el: new WeakRef(el), ...info })
  if (live.size > 4000) {
    for (const [k, v] of live) {
      const e = v.el.deref()
      if (!e || !e.isConnected) live.delete(k)
    }
  }
  return ref
}

/** The element a ref names, while it's still on screen. */
export function elementFor(ref: string): HTMLElement | undefined {
  const e = live.get(ref.trim().replace(/^#/, ''))?.el.deref()
  return e && e.isConnected ? e : undefined
}

/** What a ref named when it was last seen (to find its replacement after a re-render). */
export function refInfo(ref: string): Omit<RefInfo, 'el'> | undefined {
  const r = live.get(ref.trim().replace(/^#/, ''))
  return r ? { role: r.role, label: r.label, section: r.section, layer: r.layer } : undefined
}

// ─── roles ───────────────────────────────────────────────────────────────────

const ARIA_ROLE: Record<string, UiRole> = {
  button: 'button',
  link: 'link',
  checkbox: 'checkbox',
  menuitemcheckbox: 'checkbox',
  switch: 'switch',
  radio: 'radio',
  menuitemradio: 'radio',
  tab: 'tab',
  slider: 'slider',
  combobox: 'select',
  option: 'option',
  menuitem: 'menuitem',
  textbox: 'textbox',
  searchbox: 'textbox',
  spinbutton: 'textbox',
  treeitem: 'item'
}

/** React's props on a DOM node (to see click handlers on plain divs and rows). */
function reactProps(el: Element): Record<string, unknown> | undefined {
  for (const k of Object.keys(el)) if (k.startsWith('__reactProps$')) return (el as unknown as Record<string, Record<string, unknown>>)[k]
  return undefined
}

const PLAIN_CLICKABLE = new Set(['DIV', 'LI', 'SPAN', 'IMG', 'TR', 'TD', 'SECTION', 'ARTICLE', 'FIGURE', 'VIDEO', 'P', 'H3', 'H4', 'CANVAS', 'svg'])

export function roleOf(el: HTMLElement): UiRole | null {
  const aria = el.getAttribute('role')
  if (aria && ARIA_ROLE[aria]) return ARIA_ROLE[aria]
  switch (el.tagName) {
    case 'BUTTON':
    case 'SUMMARY':
      return 'button'
    case 'A':
      return el.hasAttribute('href') || reactProps(el)?.onClick ? 'link' : null
    case 'TEXTAREA':
      return 'textbox'
    case 'SELECT':
      return 'select'
    case 'INPUT': {
      const t = (el as HTMLInputElement).type
      if (t === 'hidden') return null
      if (t === 'checkbox') return 'checkbox'
      if (t === 'radio') return 'radio'
      if (t === 'range') return 'slider'
      if (t === 'file') return 'file'
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button'
      return 'textbox'
    }
  }
  if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox'
  if (PLAIN_CLICKABLE.has(el.tagName)) {
    const p = reactProps(el)
    if (p && (typeof p.onClick === 'function' || typeof p.onDoubleClick === 'function')) return 'item'
  }
  return null
}

/** Controls a label can't sit next to without being theirs (for the "nearby label" guess). */
const CONTROLS = 'button, a[href], input:not([type=hidden]), textarea, select, [role=switch], [role=slider], [role=combobox], [role=tab], [role=checkbox], [role=radio]'

// ─── text ────────────────────────────────────────────────────────────────────

const squash = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim()
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

/** Text a person reads in an element (no hidden text, no icons' titles). */
function textOf(el: Element, max = 80): string {
  const t = squash((el as HTMLElement).innerText ?? el.textContent)
  return cut(t, max)
}

/** A field label's words as written (`label-caps` shows them in capitals with CSS). */
function labelText(el: Element, max = 70): string {
  return cut(squash(el.textContent), max)
}

function iconName(el: Element): string {
  const svg = el.querySelector('svg[class*="lucide-"]') ?? (el.matches('svg[class*="lucide-"]') ? el : null)
  if (!svg) return ''
  const cls = [...svg.classList].find((c) => c.startsWith('lucide-') && c !== 'lucide')
  return cls ? `${cls.slice(7).replace(/-/g, ' ')} icon` : ''
}

/** The label next to an unlabelled field (Field / SliderField / SwitchRow put `label-caps` before the control). */
function nearbyLabel(el: HTMLElement): string {
  let a: Element | null = el.parentElement
  for (let depth = 0; a && depth < 4; depth++, a = a.parentElement) {
    let best: Element | undefined
    for (const l of a.querySelectorAll('.label-caps, label, legend, dt, h3, h4')) {
      if (l.contains(el)) continue
      if (l.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) best = l
    }
    if (best && (best as HTMLElement).innerText?.trim()) {
      const t = labelText(best)
      if (t) return t
    }
    if (a.querySelectorAll(CONTROLS).length > 4) break
  }
  return ''
}

function labelsText(el: HTMLElement): string {
  const labels = (el as HTMLInputElement).labels
  if (!labels?.length) return ''
  const l = labels[0]
  const caps = l.querySelector('.label-caps')
  return caps ? labelText(caps) : textOf(l, 70)
}

/** Fields whose contents are secrets: never shown, never typed into by agents. */
export function isSecretField(el: HTMLElement): boolean {
  if (el instanceof HTMLInputElement) {
    if (el.type === 'password') return true
    const ac = (el.autocomplete || '').toLowerCase()
    if (/password|one-time-code|cc-|webauthn/.test(ac)) return true
  }
  const words = [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), labelsText(el), nearbyLabel(el)].join(' ')
  return /pass(word|phrase)|api[ _-]?key|secret|token|credential|bearer|private[ _-]?key|client[ _-]?secret|one[ -]?time|\botp\b|2fa|verification code|pairing code|link code|session key|cookie/i.test(words)
}

export function labelFor(el: HTMLElement, role: UiRole): string {
  const aria = squash(el.getAttribute('aria-label'))
  if (aria) return cut(aria, 80)
  const by = el.getAttribute('aria-labelledby')
  if (by) {
    const t = squash(
      by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ')
    )
    if (t) return cut(t, 80)
  }
  const field = role === 'textbox' || role === 'select' || role === 'slider' || role === 'switch' || role === 'checkbox' || role === 'radio' || role === 'file'
  if (field) {
    const own = role === 'switch' || role === 'checkbox' || role === 'radio' ? textOf(el, 70) : ''
    const l = own || labelsText(el) || nearbyLabel(el)
    if (l) return l
  }
  const title = squash(el.getAttribute('title'))
  if (role === 'textbox') return cut(title || squash(el.getAttribute('placeholder')) || el.getAttribute('name') || 'text field', 70)
  if (role !== 'select') {
    const text = textOf(el)
    // A badge's initials ("Oa") say less than its tooltip.
    if (text && (text.length > 3 || !title)) return text
  }
  if (title) return cut(title, 80)
  const img = el.matches('img') ? el : el.querySelector('img[alt]')
  const alt = squash(img?.getAttribute('alt'))
  if (alt) return cut(alt, 70)
  const learn = squash(el.getAttribute('data-learn-title'))
  if (learn) return learn
  // A select's own icon is always its chevron.
  const icon = role === 'select' ? '' : iconName(el)
  if (icon) return icon
  return role === 'select' ? 'choice' : ''
}

function valueFor(el: HTMLElement, role: UiRole, secret: boolean): string | undefined {
  if (role === 'textbox') {
    if (secret) return el instanceof HTMLInputElement && el.value ? '(hidden)' : ''
    const raw = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el.innerText ?? '')
    const v = squash(raw)
    return v.length > 100 ? `${v.slice(0, 99)}… (${raw.length} chars)` : v
  }
  if (role === 'select') {
    if (el instanceof HTMLSelectElement) return squash(el.selectedOptions[0]?.text)
    return textOf(el, 70)
  }
  if (role === 'slider') {
    if (el instanceof HTMLInputElement) return `${el.value} (${el.min || 0}–${el.max || 100})`
    const raw = el.getAttribute('aria-valuetext') ?? el.getAttribute('aria-valuenow')
    if (raw === null) return undefined
    const n = Number(raw)
    const now = Number.isFinite(n) && raw.trim() !== '' ? String(Math.round(n * 100) / 100) : raw
    const min = el.getAttribute('aria-valuemin')
    const max = el.getAttribute('aria-valuemax')
    return min !== null && max !== null ? `${now} (${min}–${max})` : now
  }
  return undefined
}

function statesFor(el: HTMLElement, role: UiRole, secret: boolean): string[] {
  const s: string[] = []
  const checked = el.getAttribute('aria-checked') ?? (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio') ? String(el.checked) : null)
  if (role === 'switch') s.push(checked === 'true' ? 'on' : 'off')
  else if (role === 'checkbox') s.push(checked === 'true' ? 'checked' : checked === 'mixed' ? 'mixed' : 'unchecked')
  else if (role === 'radio' && checked === 'true') s.push('selected')
  if (el.getAttribute('aria-selected') === 'true' || (role === 'tab' && el.getAttribute('data-state') === 'active')) s.push('selected')
  const current = el.getAttribute('aria-current')
  if (current && current !== 'false') s.push('current')
  if (el.getAttribute('aria-pressed') === 'true' || el.getAttribute('data-on') === 'true') s.push('pressed')
  if (el.getAttribute('aria-expanded') === 'true') s.push('open')
  if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled')) s.push('disabled')
  const cls = typeof el.className === 'string' ? el.className : ''
  if (/\bclay-danger\b|\btext-danger\b/.test(cls)) s.push('danger')
  else if (/\bclay-accent\b/.test(cls)) s.push('primary')
  if (secret) s.push('secret')
  if (role === 'item' && typeof reactProps(el)?.onContextMenu === 'function') s.push('has-menu')
  if (el.getAttribute('draggable') === 'true') s.push('draggable')
  if (el instanceof HTMLTextAreaElement) s.push('multiline')
  return s
}

// ─── geometry ────────────────────────────────────────────────────────────────

type Box = { l: number; t: number; r: number; b: number }

const viewport = (): Box => ({ l: 0, t: 0, r: window.innerWidth, b: window.innerHeight })
const meet = (a: Box, b: Box): Box => ({ l: Math.max(a.l, b.l), t: Math.max(a.t, b.t), r: Math.min(a.r, b.r), b: Math.min(a.b, b.b) })
const empty = (b: Box): boolean => b.r - b.l < 2 || b.b - b.t < 2

/** The part of the screen an element's contents can show in (scroll containers clip). Cached per scan. */
function clipOf(el: Element, cache: Map<Element, Box>): Box {
  const parent = el.parentElement
  if (!parent || parent === document.body || parent === document.documentElement) return viewport()
  const hit = cache.get(parent)
  if (hit) return hit
  const st = getComputedStyle(parent)
  let box = st.position === 'fixed' ? viewport() : clipOf(parent, cache)
  if (st.overflowX !== 'visible' || st.overflowY !== 'visible') {
    const r = parent.getBoundingClientRect()
    box = meet(box, { l: r.left, t: r.top, r: r.right, b: r.bottom })
  }
  cache.set(parent, box)
  return box
}

function isShown(el: HTMLElement): boolean {
  const opts = { checkVisibilityCSS: true, visibilityProperty: true, contentVisibilityAuto: true } as CheckVisibilityOptions
  return typeof el.checkVisibility === 'function' ? el.checkVisibility(opts) : el.getClientRects().length > 0
}

// ─── layers ──────────────────────────────────────────────────────────────────

const LAYER_SEL = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'

function layerTitle(el: Element): string | undefined {
  const aria = squash(el.getAttribute('aria-label'))
  if (aria) return cut(aria, 80)
  const by = el.getAttribute('aria-labelledby')
  if (by) {
    const target = document.getElementById(by.split(/\s+/)[0])
    const t = target ? squash(target.getAttribute('aria-label')) || textOf(target, 80) : ''
    if (t) return t
  }
  const h = el.querySelector('h1, h2, h3, [role="heading"]')
  return h ? textOf(h, 80) || undefined : undefined
}

/** Dialogs / menus on their way out (Radix marks them closed while their exit animation plays). */
function closingLayers(): Element[] {
  return [...document.querySelectorAll(LAYER_SEL)].filter((el) => el.getAttribute('data-state') === 'closed')
}

function findLayers(): UiLayer[] {
  const found: UiLayer[] = []
  const all = [...document.querySelectorAll<HTMLElement>(LAYER_SEL)]
  for (const el of all) {
    if (!isShown(el) || el.closest('[aria-hidden="true"], [inert]')) continue
    if (el.getAttribute('data-state') === 'closed') continue
    // Panels an agent works through its own tools (the Director's window) aren't layers it operates.
    if (el.closest('[data-agent-ignore]')) continue
    // Inline lists / dialogs inside another layer belong to it (portals put real overlays under <body>).
    if (all.some((o) => o !== el && o.contains(el))) continue
    const role = el.getAttribute('role')
    const popper = !!el.closest('[data-radix-popper-content-wrapper]')
    const kind: UiLayer['kind'] = role === 'menu' ? 'menu' : role === 'listbox' ? 'list' : popper || el.classList.contains('sd-fly') ? 'popover' : 'dialog'
    found.push({ kind, title: layerTitle(el), root: el })
  }
  // Topmost first: later in the document = opened later (portals append).
  return found.reverse()
}

// ─── the scan ────────────────────────────────────────────────────────────────

const HEADING = /^H[1-4]$/
const LANDMARK = 'nav, aside, section[aria-label], [role="region"], [role="tablist"], [role="toolbar"], [role="group"], [role="radiogroup"], [role="status"], [role="navigation"]'

interface Walk {
  layer: number
  layerTitle?: string
  roots: Set<Element>
  clip: Map<Element, Box>
  out: UiItem[]
  /** No modal is open any more: what Radix hid behind one that is closing (`data-aria-hidden`) counts as shown. */
  unhide: boolean
}

/**
 * Visit an element's subtree. A heading names the controls after it in the same container; h1 / h2 also name what
 * follows the wrapper they sit in (SectionTitle puts its h2 in a header div) — returned as `leak`.
 */
function visit(el: Element, section: string | undefined, w: Walk, insideControl: boolean): string | undefined {
  let running = section
  let leak: string | undefined
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (w.roots.has(child)) continue
    if ((child.getAttribute('aria-hidden') === 'true' && !(w.unhide && child.hasAttribute('data-aria-hidden'))) || child.hasAttribute('inert')) continue
    // A page on its way out (AnimatePresence "popLayout" marks the leaving child) isn't there any more.
    if (child.hasAttribute('data-motion-pop-id')) continue
    // The agent's own panel (the Director's window): it has tools for everything in it.
    if (child.hasAttribute('data-agent-ignore')) continue
    const tag = child.tagName
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT' || tag === 'LINK' || tag === 'META') continue
    const h = child as HTMLElement
    if (HEADING.test(tag) || child.getAttribute('role') === 'heading') {
      const t = textOf(child, 70)
      if (t && isShown(h)) {
        running = t
        if (tag === 'H1' || tag === 'H2' || child.getAttribute('role') === 'heading') leak = t
      }
    }
    const role: UiRole | null = !insideControl || tag === 'INPUT' ? roleOf(h) : null
    let sec = running
    const landmark = child.matches(LANDMARK)
    if (landmark) {
      const name = squash(child.getAttribute('aria-label'))
      if (name) sec = name
    }
    if (role) add(h, role, sec, w)
    if (tag === 'svg' || tag === 'SELECT') continue
    const leaked = visit(child, sec, w, role && role !== 'item' ? true : insideControl)
    if (leaked && !role && !landmark) {
      running = leaked
      leak = leaked
    }
  }
  return leak
}

function add(el: HTMLElement, role: UiRole, section: string | undefined, w: Walk): void {
  if (!isShown(el)) return
  const r = el.getBoundingClientRect()
  if (r.width < 1 || r.height < 1) {
    // Radix keeps a 1px native input next to some controls; real zero-size things aren't usable.
    return
  }
  // Huge clickable surfaces (backdrops, canvases, drop zones) aren't controls.
  if (role === 'item' && r.width * r.height > window.innerWidth * window.innerHeight * 0.45) return
  const clip = clipOf(el, w.clip)
  const seen = meet(clip, { l: r.left, t: r.top, r: r.right, b: r.bottom })
  // Sign-in, pairing and approval areas (`data-agent-block`): listed so the agent can point the user at them.
  const userOnly = el.closest('[data-agent-block]') !== null
  const secret = (role === 'textbox' && isSecretField(el)) || (userOnly && role === 'textbox')
  const label = labelFor(el, role)
  if (!label && role === 'item') return
  const states = statesFor(el, role, secret)
  if (userOnly) states.push('user-only')
  const item: UiItem = {
    ref: '',
    role,
    label: label || role,
    value: valueFor(el, role, secret),
    states,
    section,
    layer: w.layer,
    offscreen: empty(seen) || undefined,
    el
  }
  item.ref = refFor(el, { role, label: item.label, section, layer: w.layerTitle })
  w.out.push(item)
}

/** Everything on screen now. */
export function scanUi(): UiScan {
  const layers: UiLayer[] = [...findLayers(), { kind: 'page', root: document.body }]
  const closing = closingLayers()
  // Closing overlays aren't usable any more; nor is anything inside them.
  const roots = new Set([...layers.filter((l) => l.kind !== 'page').map((l) => l.root), ...closing.map((el) => el.closest('[data-radix-popper-content-wrapper]') ?? el)])
  const clip = new Map<Element, Box>()
  const items: UiItem[] = []
  const unhide = layers.length === 1 && closing.length > 0
  layers.forEach((layer, i) => {
    const title = layer.kind === 'page' ? undefined : (layer.title ?? layer.kind)
    visit(layer.root, title, { layer: i, layerTitle: title, roots, clip, out: items, unhide }, false)
  })
  const pageIndex = layers.length - 1
  const root = document.getElementById('root')
  const pageHidden = !unhide && !!root && (root.closest('[aria-hidden="true"]') !== null || root.getAttribute('aria-hidden') === 'true' || root.hasAttribute('inert'))
  return { path: useAppLocation.getState().path + useAppLocation.getState().search, layers, items: items.filter((it) => !(pageHidden && it.layer === pageIndex)), pageHidden }
}

// ─── as text ─────────────────────────────────────────────────────────────────

const q = (s: string): string => JSON.stringify(s)

export function itemLine(it: Pick<UiItem, 'ref' | 'role' | 'label' | 'value' | 'states'>): string {
  const value = it.value !== undefined ? ` = ${q(it.value)}` : ''
  return `${it.ref} ${it.role} ${q(it.label)}${value}${it.states.length ? ` ${it.states.join(' ')}` : ''}`
}

export function layerName(l: UiLayer): string {
  const kind = l.kind === 'list' ? 'Select list' : l.kind[0].toUpperCase() + l.kind.slice(1)
  return l.title ? `${kind} ${q(l.title)}` : kind
}

export interface RenderOpts {
  /** Include controls scrolled out of view. */
  offscreen?: boolean
  /** Only items whose label / value / section has all these words. */
  query?: string
  /** Only this layer (dialog / menu title or kind) or section name. */
  within?: string
  limit?: number
  /** Only these refs (what appeared after an action). */
  only?: Set<string>
}

/** The scan as compact lines for a model, plus what was left out. */
export function renderScan(scan: UiScan, opts: RenderOpts = {}): { text: string; shown: number; offscreen: number; trimmed: number } {
  const words = squash(opts.query).toLowerCase().split(' ').filter(Boolean)
  const within = squash(opts.within).toLowerCase()
  const limit = Math.max(10, Math.min(400, opts.limit ?? 150))
  let offscreen = 0
  let trimmed = 0
  let shown = 0
  const lines: string[] = []
  scan.layers.forEach((layer, li) => {
    const layerMatch = !within || layerName(layer).toLowerCase().includes(within) || layer.kind === within
    let items = scan.items.filter((it) => it.layer === li && (!opts.only || opts.only.has(it.ref)))
    if (opts.only && !items.length) return
    if (!layerMatch) items = items.filter((it) => it.section?.toLowerCase().includes(within))
    if (words.length) items = items.filter((it) => words.every((w) => `${it.label} ${it.value ?? ''} ${it.section ?? ''} ${it.role}`.toLowerCase().includes(w)))
    const visible = items.filter((it) => opts.offscreen || !it.offscreen)
    offscreen += items.length - visible.length
    if (!visible.length && layer.kind === 'page' && !scan.pageHidden) return
    if (layer.kind !== 'page' || scan.layers.length > 1) lines.push(layer.kind === 'page' ? '[Page]' : `[${layerName(layer)}]${layer.kind === 'menu' || layer.kind === 'list' ? ' (Escape closes it)' : ''}`)
    if (layer.kind === 'page' && scan.pageHidden) {
      lines.push('  (hidden behind the dialog above until it closes)')
      return
    }
    let section: string | undefined = '\u0000'
    for (const it of visible) {
      if (shown >= limit && layer.kind === 'page') {
        trimmed++
        continue
      }
      if (it.section !== section) {
        const was = section
        section = it.section
        if (section && section !== layer.title && section !== layer.kind) lines.push(` § ${section}`)
        else if (!section && was && was !== '\u0000') lines.push(' § —')
      }
      lines.push(`  ${itemLine(it)}${it.offscreen ? ' offscreen' : ''}`)
      shown++
    }
  })
  return { text: lines.join('\n'), shown, offscreen, trimmed }
}

// ─── what changed ────────────────────────────────────────────────────────────

export interface UiDiff {
  opened: string[]
  closed: string[]
  /** Controls whose value / state changed (their new line). */
  changed: string[]
  /** Refs that came into view. */
  appeared: Set<string>
  /** Labels of controls that went away. */
  gone: string[]
}

/**
 * What changed between two scans. Controls that only moved in or out of view (a list scrolled to reach a control)
 * aren't news — unless the action was a scroll (`scrolled`), when what came into view is the point.
 */
export function diffScans(a: UiScan, b: UiScan, opts: { scrolled?: boolean } = {}): UiDiff {
  const aRoots = new Set(a.layers.map((l) => l.root))
  const bRoots = new Set(b.layers.map((l) => l.root))
  const before = new Map(a.items.map((x) => [x.ref, x]))
  const after = new Map(b.items.map((x) => [x.ref, x]))
  const shown = b.items.filter((x) => !x.offscreen)
  return {
    opened: b.layers.filter((l) => l.kind !== 'page' && !aRoots.has(l.root)).map(layerName),
    closed: a.layers.filter((l) => l.kind !== 'page' && !bRoots.has(l.root)).map(layerName),
    changed: shown.filter((x) => before.has(x.ref) && itemLine(before.get(x.ref)!) !== itemLine(x)).map(itemLine),
    appeared: new Set(shown.filter((x) => !before.has(x.ref) || (opts.scrolled && before.get(x.ref)!.offscreen)).map((x) => x.ref)),
    gone: a.items.filter((x) => !x.offscreen && !after.has(x.ref)).map((x) => x.label)
  }
}

// ─── visible text (for models that can't look at the screen) ─────────────────

/** The words on screen in the top layer (or the page), in reading order, trimmed to `max` characters. */
export function visibleText(scan: UiScan, max = 2500): string {
  const layer = scan.layers[0]
  const root = layer.kind === 'page' ? (document.getElementById('root') ?? document.body) : layer.root
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const shown = new Map<Element, boolean>()
  const vp = viewport()
  const parts: string[] = []
  let size = 0
  for (let n = walker.nextNode(); n && size < max; n = walker.nextNode()) {
    const t = squash(n.nodeValue)
    if (!t) continue
    const p = n.parentElement
    // Panels agents work through their own tools (the Director's window) aren't "what the page says".
    if (!p || p.closest('[aria-hidden="true"], [data-agent-ignore], script, style')) continue
    if (p.closest('[data-agent-block="credentials"]')) {
      if (!parts.includes('(sign-in / pairing details — the user’s)')) parts.push('(sign-in / pairing details — the user’s)')
      continue
    }
    let ok = shown.get(p)
    if (ok === undefined) {
      const r = p.getBoundingClientRect()
      ok = isShown(p) && !empty(meet(vp, { l: r.left, t: r.top, r: r.right, b: r.bottom }))
      shown.set(p, ok)
    }
    if (!ok) continue
    if (parts[parts.length - 1] === t) continue
    parts.push(t)
    size += t.length + 1
  }
  const text = parts.join(' · ')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
