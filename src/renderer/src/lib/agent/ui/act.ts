// Operating the window for agents (`ui_act`): click, type, choose, toggle, set sliders, press keys, scroll, hover
// and drag on the controls `ui_snapshot` named — as pointer / keyboard events that React, Radix and motion handle
// like a person's. Guards first: never into secret fields or sign-in / pairing flows, never answering the user's own
// approval prompts, destructive controls only after the user's yes, renders only when the chat's ask-first rule
// allows. After each step the window gets a moment to settle; the caller diffs the scans before and after.
import { autoApproves, type ActionRisk, type ApprovalMode } from '@shared/approvals'
import { elementFor, isSecretField, itemLine, labelFor, layerName, refInfo, roleOf, scanUi, type UiItem, type UiRole, type UiScan } from './snapshot'
import { pointAt } from '@/components/agent-pointer'

export type UiActionName = 'click' | 'double_click' | 'right_click' | 'type' | 'clear' | 'select' | 'check' | 'uncheck' | 'toggle' | 'set_value' | 'press' | 'scroll' | 'hover' | 'focus' | 'drag'

export const UI_ACTIONS: UiActionName[] = ['click', 'double_click', 'right_click', 'type', 'clear', 'select', 'check', 'uncheck', 'toggle', 'set_value', 'press', 'scroll', 'hover', 'focus', 'drag']

export interface UiStep {
  ref?: string
  /** Instead of a ref: the control's label (must name one control; `role` narrows it). */
  label?: string
  role?: UiRole
  action: UiActionName
  /** type: the text (replaces what's there unless `append`). */
  text?: string
  append?: boolean
  /** Press Enter after typing. */
  submit?: boolean
  /** select / set_value: the option's label, a number for sliders, true / false for switches. */
  value?: unknown
  /** press: "Enter", "Escape", "Ctrl+Z", "ArrowDown"… */
  key?: string
  /** scroll: which way (default down) and how far (pixels; default about a screenful). */
  direction?: 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom'
  amount?: number
  /** drag: the ref (or label) to drop on. */
  to?: string
  /** Extra milliseconds to wait before looking again (slow pages). */
  wait_ms?: number
}

export interface Guard {
  /** The user said yes to exactly this. */
  confirm: boolean
  /** The user agreed to a render (chats that ask before generating). */
  approved: boolean
  /** This chat asks before generating. */
  askFirst: boolean
  /** The chat's approval mode: "Approve for me" / "Full access" let yes-first controls through by risk. */
  mode?: ApprovalMode
}

export type StepResult =
  | { ok: true; did: string; info?: string }
  | { ok: false; error: string; needsConfirmation?: true; refused?: true; candidates?: string[] }

// ─── words that make a control special ───────────────────────────────────────

const DESTRUCTIVE =
  /\b(delete|remove|erase|discard|trash|uninstall|unpair|unlink|disconnect|forget|revoke|sign ?out|log ?out|reset (all|everything|settings|app|history|to defaults?)|factory reset|wipe|clear (all|history|everything|library|data|cache|finished|queue|chat|trash)|empty|overwrite|restart|reboot|quit|kill|unload|free (gpu|memory|vram|all)|stop (engine|server|comfyui|all|harness)|end (call|session))\b/i
const CREDENTIALS =
  /\b(sign|log) ?in\b|\bsign ?up\b|\bauthori[sz]e\b|\bconnect (your |an |the )?account|\bpair(ing)?\b|\blink (this |a |the )?(pc|computer|phone)\b|\b(api|access) key\b|\btoken\b|\bpassword\b|\bcredential|\bsecret\b|\boauth\b/i
const RENDER =
  /\b(generate|regenerate|render|animate|paint|repaint|redraw|compose|create|make|extend|run|see|narrate|speak|design|clone|remix|cover|remaster|upscale|retry|variation|take|stems|separate|imagine|dream|enhance|refresh look)\b/i
const ASK_FIRST = /ask (me )?before generat/i
const PUBLISH = /\b(publish|post|share|upload to|update on)\b/i
/** Downloads and installs ("Download all (6.7 GB)", "Install missing models"): the user's yes every time, whatever the mode (as install_models / download_model). */
const DOWNLOAD = /\b(download|install|reinstall)\b/i
const SAFE_CLOSE = /^(cancel|close|back|not now|later|no|dismiss|done|x icon)$/i

// ─── finding the target ──────────────────────────────────────────────────────

export interface Target {
  el: HTMLElement
  role: UiRole
  label: string
  layer?: string
  section?: string
}

function describe(el: HTMLElement, scan: UiScan): Target {
  const it = scan.items.find((x) => x.el === el)
  const role = it?.role ?? roleOf(el) ?? 'item'
  return { el, role, label: it?.label ?? (labelFor(el, role) || role), layer: it ? layerOf(scan, it) : undefined, section: it?.section }
}

function layerOf(scan: UiScan, it: UiItem): string | undefined {
  const l = scan.layers[it.layer]
  return l && l.kind !== 'page' ? layerName(l) : undefined
}

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim()

/** A control by ref (or, if its element was replaced, the same control again) or by label. */
export function findTarget(ref: string | undefined, label: string | undefined, role: UiRole | undefined, scan: UiScan): Target | { error: string; candidates?: string[] } {
  if (ref) {
    const el = elementFor(ref)
    if (el) return describe(el, scan)
    const was = refInfo(ref)
    if (was) {
      const same = scan.items.filter((x) => x.role === was.role && x.label === was.label && (x.section === was.section || !was.section))
      if (same.length === 1) return describe(same[0].el, scan)
    }
    if (!label) return { error: `${ref} isn’t on screen any more — take a new ui_snapshot.` }
  }
  const want = norm(label ?? '')
  if (!want) return { error: 'Give a ref from ui_snapshot (or a label).' }
  const pool = scan.items.filter((x) => !role || x.role === role)
  let hits = pool.filter((x) => norm(x.label) === want)
  if (!hits.length) hits = pool.filter((x) => norm(x.label).startsWith(want))
  if (!hits.length) hits = pool.filter((x) => norm(x.label).includes(want))
  const shown = hits.filter((x) => !x.offscreen)
  if (shown.length === 1 || (hits.length === 1 && !shown.length)) return describe((shown[0] ?? hits[0]).el, scan)
  if (!hits.length) return { error: `No control labelled "${label}" on screen. ui_snapshot lists what’s there.` }
  return { error: `Several controls match "${label}" — use a ref.`, candidates: (shown.length ? shown : hits).slice(0, 8).map((x) => `${x.ref} ${x.role} "${x.label}"${x.section ? ` (${x.section})` : ''}`) }
}

// ─── guards ──────────────────────────────────────────────────────────────────

const refuse = (error: string): StepResult => ({ ok: false, refused: true, error })
const ask = (what: string, why: string, param: 'confirm' | 'approved'): StepResult => ({
  ok: false,
  needsConfirmation: true,
  error: `${what} ${why}. Tell the user exactly that and ask; only if they say yes, repeat this step with ${param}: true.`
})

/** On / off of a switch, checkbox or toggle button (aria-checked, aria-pressed, a native checkbox, `data-on`). */
function checkedState(el: HTMLElement): boolean | undefined {
  const a = el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed')
  if (a === 'true') return true
  if (a === 'false') return false
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) return el.checked
  const s = el.getAttribute('data-state')
  if (s === 'checked' || s === 'on') return true
  if (s === 'unchecked' || s === 'off') return false
  if (el.getAttribute('data-on') === 'true') return true
  return undefined
}

function isEditable(el: Element | null): boolean {
  if (!el) return false
  if (el instanceof HTMLTextAreaElement) return true
  if (el instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'submit', 'range', 'file', 'color', 'reset', 'image'].includes(el.type)
  return (el as HTMLElement).isContentEditable
}

function isExternalLink(el: HTMLElement): boolean {
  const a = el.closest('a[href]') as HTMLAnchorElement | null
  if (!a) return false
  return /^https?:/i.test(a.getAttribute('href') ?? '') && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(a.href)
}

const writes = (a: UiActionName): boolean => a === 'type' || a === 'clear'
const clicks = (a: UiActionName): boolean => ['click', 'double_click', 'right_click', 'select', 'check', 'uncheck', 'toggle', 'set_value', 'drag'].includes(a)

/** Why a step must not run as asked (or `null`). */
export function guardStep(step: UiStep, t: Target, g: Guard): StepResult | null {
  // Enter / Space on a control that isn't a text field presses it, like a click (Radix menu items run on Enter).
  const activates = step.action === 'press' && /^(enter|return|space| )$/i.test(step.key ?? '') && !isEditable(t.el)
  const click = clicks(step.action) || activates
  const where = `${t.role} "${t.label}"${t.layer ? ` in ${t.layer}` : t.section ? ` (${t.section})` : ''}`
  const zone = t.el.closest('[data-agent-block]')?.getAttribute('data-agent-block')
  if (zone === 'approval') return refuse('That control answers a request the user decides on themselves (an approval or permission prompt). Ask them to choose.')
  if (zone === 'mind') return refuse('That’s the Mind page — the user’s alone. Agents never read or change it.')
  if (zone && !(step.action === 'click' && SAFE_CLOSE.test(t.label)) && step.action !== 'scroll' && step.action !== 'hover')
    return refuse('That’s part of signing in, pairing or entering credentials — the user does that themselves. Tell them where it is (it’s on screen now).')
  if (t.role === 'file') return refuse('Agents don’t pick files from the user’s disk here. Ask the user to choose the file, or use a tool that imports by path (import_files).')
  const textual = writes(step.action) || (step.action === 'set_value' && t.role === 'textbox') || (step.action === 'press' && isEditable(t.el) && /^.$/.test(step.key ?? ''))
  if (textual) {
    if (isSecretField(t.el)) return refuse('That field holds a password, key or token. Agents never type into those — the user enters it themselves.')
    if (CREDENTIALS.test(`${t.layer ?? ''} ${t.section ?? ''}`)) return refuse('That field is part of a sign-in / credentials form. The user fills it in themselves.')
  }
  if (click && t.role !== 'textbox') {
    if (CREDENTIALS.test(t.label) && !SAFE_CLOSE.test(t.label)) return refuse(`"${t.label}" starts signing in, pairing or handling credentials — the user does that themselves.`)
    // The user's own safety switch: agents never flip it here (chat { action: 'ask_first' } can only switch it on).
    if (ASK_FIRST.test(t.label)) return refuse('“Ask before generating” is the user’s switch. To turn it on for a chat use chat { action: "ask_first" }; only the user turns it off.')
  }
  if (step.action === 'press') {
    const k = (step.key ?? '').toLowerCase()
    if (/(ctrl|cmd|meta)\+(q|w)$|alt\+f4/.test(k)) return refuse('That key would close Stitch or its window.')
    if (/^(delete|del|backspace)$/.test(k) && !isEditable(document.activeElement) && !isEditable(t.el) && !(g.confirm || autoApproves(g.mode, 'unsafe'))) return ask(`Pressing ${step.key} here`, 'deletes what’s selected', 'confirm')
  }
  if (click && !g.confirm) {
    // The chat's approval mode lets some through ("Approve for me": routine; "Full access": all).
    const yes = (risk: ActionRisk): boolean => autoApproves(g.mode, risk)
    const danger = DESTRUCTIVE.test(t.label) || /\b(clay-danger|text-danger)\b/.test(typeof t.el.className === 'string' ? t.el.className : '')
    if (danger && !SAFE_CLOSE.test(t.label) && !yes('unsafe')) return ask(`Clicking ${where}`, 'removes, resets or stops something', 'confirm')
    if (PUBLISH.test(t.label) && !yes('unsafe')) return ask(`Clicking ${where}`, 'uploads, publishes or shares something outside Stitch', 'confirm')
    if (DOWNLOAD.test(t.label) && t.role !== 'tab' && !SAFE_CLOSE.test(t.label)) return ask(`Clicking ${where}`, 'downloads or installs something (it can be gigabytes)', 'confirm')
    if (isExternalLink(t.el) && !yes('caution')) return ask(`Clicking ${where}`, 'opens a web page in the user’s browser', 'confirm')
  }
  if (g.askFirst && !g.approved && click && RENDER.test(t.label) && !SAFE_CLOSE.test(t.label)) return ask(`Clicking ${where}`, 'may start a render, and this chat asks before generating', 'approved')
  return null
}

// ─── events ──────────────────────────────────────────────────────────────────

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** The next frame — or 60 ms, when the window is hidden or minimised and frames don't come. */
const frame = (): Promise<void> =>
  new Promise((r) => {
    let done = false
    const go = (): void => {
      if (done) return
      done = true
      r()
    }
    requestAnimationFrame(go)
    setTimeout(go, 60)
  })

function center(el: Element): { x: number; y: number } {
  const r = el.getBoundingClientRect()
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
}

function onTop(el: Element, x: number, y: number): Element {
  const top = document.elementFromPoint(x, y)
  return top && (top === el || el.contains(top)) ? top : el
}

const NO_BUBBLE = new Set(['pointerenter', 'pointerleave', 'mouseenter', 'mouseleave', 'focus', 'blur'])

function fire(type: string, target: Element, x: number, y: number, extra: PointerEventInit = {}): boolean {
  const init: PointerEventInit = {
    bubbles: !NO_BUBBLE.has(type),
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    screenX: x + window.screenX,
    screenY: y + window.screenY,
    view: window,
    button: 0,
    buttons: 0,
    detail: 1,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    width: 1,
    height: 1,
    ...extra
  }
  const ev = type.startsWith('pointer') ? new PointerEvent(type, init) : new MouseEvent(type, init)
  return target.dispatchEvent(ev)
}

async function intoView(el: HTMLElement): Promise<void> {
  const r = el.getBoundingClientRect()
  if (r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth) {
    const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    if (t && (t === el || el.contains(t) || t.contains(el))) return
  }
  el.scrollIntoView({ block: 'center', inline: 'nearest' })
  await frame()
  await frame()
}

function hoverAt(target: Element, x: number, y: number): void {
  for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) fire(t, target, x, y)
}

async function clickEl(el: HTMLElement, opts: { button?: 0 | 2; double?: boolean } = {}): Promise<void> {
  await intoView(el)
  const { x, y } = center(el)
  const t = onTop(el, x, y)
  const button = opts.button ?? 0
  const buttons = button === 2 ? 2 : 1
  hoverAt(t, x, y)
  const times = opts.double ? 2 : 1
  for (let i = 1; i <= times; i++) {
    const down = fire('pointerdown', t, x, y, { button, buttons, pressure: 0.5, detail: i })
    const md = fire('mousedown', t, x, y, { button, buttons, detail: i })
    if (down && md && i === 1) {
      const f = t.closest<HTMLElement>('button, a[href], input, textarea, select, [tabindex], [contenteditable="true"]')
      f?.focus({ preventScroll: true })
    }
    fire('pointerup', t, x, y, { button, buttons: 0, detail: i })
    fire('mouseup', t, x, y, { button, buttons: 0, detail: i })
    if (button === 2) fire('contextmenu', t, x, y, { button: 2, buttons: 0 })
    else fire('click', t, x, y, { button: 0, buttons: 0, detail: i })
  }
  if (opts.double) fire('dblclick', t, x, y, { detail: 2 })
}

function setNative(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

async function typeInto(el: HTMLElement, text: string, append: boolean): Promise<void> {
  await intoView(el)
  el.focus({ preventScroll: true })
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    setNative(el, append ? el.value + text : text)
    const end = el.value.length
    try {
      el.setSelectionRange(end, end)
    } catch {
      /* number / email inputs have no selection */
    }
    return
  }
  // contenteditable
  const sel = window.getSelection()
  if (sel) {
    const range = document.createRange()
    range.selectNodeContents(el)
    if (append) range.collapse(false)
    sel.removeAllRanges()
    sel.addRange(range)
  }
  if (!text) document.execCommand('delete')
  else document.execCommand('insertText', false, text)
}

// ─── keys ────────────────────────────────────────────────────────────────────

const NAMED: Record<string, { key: string; code: string; keyCode: number }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  return: { key: 'Enter', code: 'Enter', keyCode: 13 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  space: { key: ' ', code: 'Space', keyCode: 32 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  del: { key: 'Delete', code: 'Delete', keyCode: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 }
}

function parseKey(spec: string): (KeyboardEventInit & { keyCode: number }) | null {
  const parts = spec.split('+').map((p) => p.trim()).filter(Boolean)
  if (!parts.length) return null
  const main = parts[parts.length - 1]
  const mods = parts.slice(0, -1).map((m) => m.toLowerCase())
  const init: KeyboardEventInit & { keyCode: number } = {
    key: main,
    code: main,
    keyCode: 0,
    ctrlKey: mods.some((m) => m === 'ctrl' || m === 'control'),
    shiftKey: mods.includes('shift'),
    altKey: mods.some((m) => m === 'alt' || m === 'option'),
    metaKey: mods.some((m) => m === 'meta' || m === 'cmd' || m === 'win')
  }
  const named = NAMED[main.toLowerCase()]
  if (named) Object.assign(init, named)
  else if (/^f([1-9]|1[0-2])$/i.test(main)) Object.assign(init, { key: main.toUpperCase(), code: main.toUpperCase(), keyCode: 111 + Number(main.slice(1)) })
  else if (main.length === 1) {
    const ch = init.shiftKey ? main.toUpperCase() : main
    const up = main.toUpperCase()
    Object.assign(init, { key: ch, code: /[a-z]/i.test(main) ? `Key${up}` : /\d/.test(main) ? `Digit${main}` : main, keyCode: up.charCodeAt(0) })
  } else return null
  return init
}

function pressKey(target: Element, init: KeyboardEventInit & { keyCode: number }): boolean {
  const opts = { bubbles: true, cancelable: true, composed: true, ...init }
  const down = new KeyboardEvent('keydown', opts)
  // keyCode / which are read-only on KeyboardEvent; old handlers still read them.
  Object.defineProperty(down, 'keyCode', { get: () => init.keyCode })
  Object.defineProperty(down, 'which', { get: () => init.keyCode })
  const ok = target.dispatchEvent(down)
  const up = new KeyboardEvent('keyup', opts)
  Object.defineProperty(up, 'keyCode', { get: () => init.keyCode })
  target.dispatchEvent(up)
  return ok
}

// ─── sliders ─────────────────────────────────────────────────────────────────

async function setSlider(el: HTMLElement, value: number): Promise<string> {
  if (el instanceof HTMLInputElement) {
    setNative(el, String(value))
    return el.value
  }
  const min = Number(el.getAttribute('aria-valuemin') ?? 0)
  const max = Number(el.getAttribute('aria-valuemax') ?? 100)
  const target = Math.min(max, Math.max(min, value))
  const now = (): number => Number(el.getAttribute('aria-valuenow'))
  const key = async (k: string): Promise<void> => {
    const before = now()
    pressKey(el, parseKey(k)!)
    for (let i = 0; i < 6 && now() === before; i++) await (i < 2 ? Promise.resolve() : frame())
  }
  await intoView(el)
  el.focus({ preventScroll: true })
  await key('Home')
  if (Math.abs(now() - target) < 1e-9) return String(now())
  await key('ArrowRight')
  const step = now() - min
  if (!(step > 0)) return String(now())
  let need = Math.round((target - now()) / step)
  while (need >= 10) {
    await key('PageUp')
    need -= 10
  }
  for (; need > 0; need--) await key('ArrowRight')
  // Overshoot from PageUp near the top end: walk back.
  for (let i = 0; i < 20 && now() - target > step / 2; i++) await key('ArrowLeft')
  return String(now())
}

// ─── scrolling ───────────────────────────────────────────────────────────────

function scrollable(el: Element): boolean {
  const st = getComputedStyle(el)
  return (/(auto|scroll|overlay)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 4) || (/(auto|scroll|overlay)/.test(st.overflowX) && el.scrollWidth > el.clientWidth + 4)
}

/** The scroll container of an element, or the biggest one in the top layer. */
function scroller(from: Element | undefined, scan: UiScan): Element | undefined {
  for (let e = from ?? null; e && e !== document.documentElement; e = e.parentElement) if (scrollable(e)) return e
  if (from && scrollable(from)) return from
  const root = scan.layers[0]?.kind === 'page' ? (document.getElementById('root') ?? document.body) : scan.layers[0]?.root
  let best: Element | undefined
  let area = 0
  for (const e of root?.querySelectorAll('*') ?? []) {
    if (e.clientHeight < 80 || !scrollable(e)) continue
    const r = e.getBoundingClientRect()
    const a = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0))
    if (a > area) {
      area = a
      best = e
    }
  }
  return best ?? (document.scrollingElement ?? undefined)
}

// ─── running a step ──────────────────────────────────────────────────────────

/** The option lists open right now (Radix select / menus). */
function openList(): HTMLElement | undefined {
  const lists = [...document.querySelectorAll<HTMLElement>('[role="listbox"], [role="menu"]')].filter((l) => l.getClientRects().length)
  return lists[lists.length - 1]
}

/**
 * Pick an option of a select / menu. The option itself goes through the click guards (`guard`): choosing "Delete" in a
 * menu asks first just like clicking it would.
 */
async function chooseOption(t: Target, value: string, step: UiStep, guard?: Guard): Promise<StepResult> {
  const el = t.el
  const checked = (opt: Target): StepResult | null => (guard ? guardStep({ ...step, action: 'click' }, opt, guard) : null)
  if (el instanceof HTMLSelectElement) {
    const opts = [...el.options]
    const want = norm(value)
    const hit = opts.find((o) => norm(o.text) === want || o.value === value) ?? opts.find((o) => norm(o.text).includes(want))
    if (!hit) return { ok: false, error: `No option "${value}". Options: ${opts.map((o) => o.text.trim()).join(' | ')}` }
    const blocked = checked({ ...t, label: hit.text.trim() })
    if (blocked) return blocked
    setNative(el, hit.value)
    return { ok: true, did: `Chose "${hit.text.trim()}" in ${t.role} "${t.label}"` }
  }
  let list = openList()
  if (!list || !(t.role === 'option' || t.role === 'menuitem')) {
    await clickEl(el)
    for (let i = 0; i < 20 && !(list = openList()); i++) await sleep(50)
  }
  if (!list) return { ok: false, error: `"${t.label}" didn’t open a list of options. Try click, then ui_snapshot.` }
  const options = [...list.querySelectorAll<HTMLElement>('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]')]
  const label = (o: HTMLElement): string => norm(o.innerText || o.textContent || '')
  const want = norm(value)
  const hit = options.find((o) => label(o) === want) ?? options.find((o) => label(o).startsWith(want)) ?? options.find((o) => label(o).includes(want))
  if (!hit) {
    pressKey(list, parseKey('Escape')!)
    return { ok: false, error: `No option "${value}". Options: ${options.map((o) => (o.innerText || '').replace(/\s+/g, ' ').trim()).slice(0, 30).join(' | ')}` }
  }
  if (hit.getAttribute('aria-disabled') === 'true' || hit.hasAttribute('data-disabled')) return { ok: false, error: `"${value}" can’t be chosen right now (disabled).` }
  const blocked = checked({ el: hit, role: roleOf(hit) ?? 'menuitem', label: (hit.innerText || hit.textContent || value).replace(/\s+/g, ' ').trim(), layer: t.layer, section: t.section })
  if (blocked) {
    pressKey(list, parseKey('Escape')!)
    return blocked
  }
  await clickEl(hit)
  await sleep(80)
  // Radix select items take the keyboard too, if the pointer path didn't close the list.
  if (hit.isConnected && openList() === list) {
    hit.focus({ preventScroll: true })
    pressKey(hit, parseKey('Enter')!)
  }
  return { ok: true, did: `Chose "${(hit.innerText || value).replace(/\s+/g, ' ').trim()}" in ${t.role} "${t.label}"` }
}

async function dragTo(src: HTMLElement, dst: HTMLElement): Promise<void> {
  await intoView(src)
  const a = center(src)
  const b = center(dst)
  if (src.getAttribute('draggable') === 'true' || src.closest('[draggable="true"]')) {
    const dt = new DataTransfer()
    const ev = (type: string, target: Element, p: { x: number; y: number }): boolean =>
      target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: p.x, clientY: p.y, dataTransfer: dt }))
    ev('dragstart', src, a)
    const over = onTop(dst, b.x, b.y)
    ev('dragenter', over, b)
    ev('dragover', over, b)
    await frame()
    ev('dragover', over, b)
    ev('drop', over, b)
    ev('dragend', src, b)
    return
  }
  const s = onTop(src, a.x, a.y)
  hoverAt(s, a.x, a.y)
  fire('pointerdown', s, a.x, a.y, { buttons: 1, pressure: 0.5 })
  fire('mousedown', s, a.x, a.y, { buttons: 1 })
  const steps = 10
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(a.x + ((b.x - a.x) * i) / steps)
    const y = Math.round(a.y + ((b.y - a.y) * i) / steps)
    const over = document.elementFromPoint(x, y) ?? dst
    fire('pointermove', over, x, y, { buttons: 1, pressure: 0.5 })
    fire('mousemove', over, x, y, { buttons: 1 })
    await frame()
  }
  const end = document.elementFromPoint(b.x, b.y) ?? dst
  fire('pointerup', end, b.x, b.y)
  fire('mouseup', end, b.x, b.y)
}

/** Run one step on its target (its own guards already passed; `guard` checks the options it picks). */
export async function runStep(step: UiStep, t: Target, scan: UiScan, guard?: Guard): Promise<StepResult> {
  const el = t.el
  const name = `${t.role} "${t.label}"`
  const disabled = (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true' || (el.hasAttribute('data-disabled') && t.role !== 'item')
  if (disabled && step.action !== 'scroll' && step.action !== 'hover') return { ok: false, error: `${name} is disabled right now${el.title ? ` (${el.title})` : ''}.` }
  // The user sees where the agent is about to act (`components/agent-pointer`).
  await intoView(el)
  await pointAt(el, step.action, t.label ? `“${t.label}”` : t.role)
  switch (step.action) {
    case 'click':
      await clickEl(el)
      return { ok: true, did: `Clicked ${name}` }
    case 'double_click':
      await clickEl(el, { double: true })
      return { ok: true, did: `Double-clicked ${name}` }
    case 'right_click':
      await clickEl(el, { button: 2 })
      return { ok: true, did: `Right-clicked ${name}` }
    case 'focus':
      await intoView(el)
      el.focus({ preventScroll: true })
      return { ok: true, did: `Focused ${name}` }
    case 'hover': {
      await intoView(el)
      const { x, y } = center(el)
      hoverAt(onTop(el, x, y), x, y)
      await sleep(700)
      const tips = [...document.querySelectorAll<HTMLElement>('[role="tooltip"]')].map((x) => (x.innerText || x.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean)
      return { ok: true, did: `Hovered ${name}`, info: tips.length ? `Tooltip: ${tips.join(' / ')}` : undefined }
    }
    case 'type':
    case 'clear': {
      if (t.role !== 'textbox') return { ok: false, error: `${name} isn’t a text field.` }
      const text = step.action === 'clear' ? '' : String(step.text ?? step.value ?? '')
      await typeInto(el, text, step.action === 'type' && !!step.append)
      if (step.submit) pressKey(el, parseKey('Enter')!)
      return { ok: true, did: step.action === 'clear' ? `Cleared ${name}` : `Typed into ${name}${step.submit ? ' and pressed Enter' : ''}` }
    }
    case 'select': {
      const value = String(step.value ?? step.text ?? '')
      if (!value) return { ok: false, error: 'select needs value: the option’s label.' }
      if (t.role === 'option' || t.role === 'menuitem') {
        await clickEl(el)
        return { ok: true, did: `Chose ${name}` }
      }
      return chooseOption(t, value, step, guard)
    }
    case 'check':
    case 'uncheck':
    case 'toggle': {
      const on = checkedState(el)
      if (step.action !== 'toggle' && on === (step.action === 'check')) return { ok: true, did: `${name} was already ${step.action === 'check' ? 'on' : 'off'}` }
      await clickEl(el)
      return { ok: true, did: `Switched ${name} ${on === undefined ? '' : on ? 'off' : 'on'}`.trim() }
    }
    case 'set_value': {
      if (t.role === 'slider') {
        const n = Number(step.value)
        if (!Number.isFinite(n)) return { ok: false, error: 'set_value on a slider needs a number.' }
        const got = await setSlider(el, n)
        return { ok: true, did: `Set ${name} to ${got}` }
      }
      if (t.role === 'textbox') {
        await typeInto(el, String(step.value ?? step.text ?? ''), false)
        if (step.submit) pressKey(el, parseKey('Enter')!)
        return { ok: true, did: `Set ${name}` }
      }
      if (t.role === 'select' || t.role === 'option') return chooseOption(t, String(step.value ?? ''), step, guard)
      if (t.role === 'switch' || t.role === 'checkbox') {
        const want = step.value === true || step.value === 'true' || step.value === 'on' || step.value === 1
        if (checkedState(el) !== want) await clickEl(el)
        return { ok: true, did: `Switched ${name} ${want ? 'on' : 'off'}` }
      }
      await clickEl(el)
      return { ok: true, did: `Clicked ${name}` }
    }
    case 'press': {
      const init = parseKey(step.key ?? '')
      if (!init) return { ok: false, error: `Unknown key "${step.key}". Use names like Enter, Escape, Tab, ArrowDown, Ctrl+Z.` }
      const target = (step.ref || step.label ? el : (document.activeElement as HTMLElement | null)) ?? document.body
      if (step.ref || step.label) target.focus({ preventScroll: true })
      const printable = init.key?.length === 1 && !init.ctrlKey && !init.metaKey && !init.altKey
      const ok = pressKey(target, init)
      if (ok && printable && isEditable(target)) await typeInto(target, init.key!, true)
      return { ok: true, did: `Pressed ${step.key}${step.ref || step.label ? ` on ${name}` : ''}` }
    }
    case 'scroll': {
      const box = scroller(step.ref || step.label ? el : undefined, scan)
      if (!box) return { ok: false, error: 'Nothing here scrolls.' }
      const dir = step.direction ?? 'down'
      const page = Math.round(box.clientHeight * 0.8)
      const by = Math.max(40, Number(step.amount) || page)
      if (dir === 'top') box.scrollTo({ top: 0 })
      else if (dir === 'bottom') box.scrollTo({ top: box.scrollHeight })
      else if (dir === 'up' || dir === 'down') box.scrollBy({ top: dir === 'up' ? -by : by })
      else box.scrollBy({ left: dir === 'left' ? -by : by })
      box.dispatchEvent(new Event('scroll', { bubbles: false }))
      const max = box.scrollHeight - box.clientHeight
      const at = max > 0 ? Math.round((box.scrollTop / max) * 100) : 100
      return { ok: true, did: `Scrolled ${dir}`, info: `Now ${at}% down${at >= 100 ? ' (the end)' : at <= 0 ? ' (the top)' : ''}.` }
    }
    case 'drag': {
      const to = step.to ? findTarget(step.to, step.to, undefined, scan) : undefined
      if (!to || 'error' in to) return { ok: false, error: to && 'error' in to ? `Drop target: ${to.error}` : 'drag needs `to`: the ref of where to drop it.' }
      await dragTo(el, to.el)
      return { ok: true, did: `Dragged ${name} onto ${to.role} "${to.label}"` }
    }
  }
  return { ok: false, error: `Unknown action "${String(step.action)}". Actions: ${UI_ACTIONS.join(', ')}.` }
}

/** Wait until the window stops changing (or `max` ms). */
export async function settle(max = 1800, extra = 0): Promise<void> {
  await frame()
  await frame()
  let last = Date.now()
  const mo = new MutationObserver(() => {
    last = Date.now()
  })
  mo.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['aria-expanded', 'data-state', 'aria-checked', 'aria-selected', 'aria-hidden', 'disabled', 'open', 'hidden', 'aria-valuenow']
  })
  const start = Date.now()
  await sleep(Math.min(5000, Math.max(0, extra)))
  // Quiet for a moment, and no dialog / menu still playing its exit animation.
  const closing = (): boolean => !!document.querySelector('[role="dialog"][data-state="closed"], [role="menu"][data-state="closed"], [role="listbox"][data-state="closed"], [data-motion-pop-id]')
  while (Date.now() - start < max + extra) {
    await sleep(60)
    if (Date.now() - last > 220 && Date.now() - start > 250 && !closing()) break
  }
  mo.disconnect()
}

/**
 * A scan once the screen holds still: panels slide in and pages fade over without DOM changes, so scan until two
 * scans in a row show the same controls (or `max` ms).
 */
export async function stableScan(max = 2500): Promise<UiScan> {
  const sig = (s: UiScan): string => s.layers.map((l) => `${l.kind}:${l.title ?? ''}`).join('|') + '\n' + s.items.filter((x) => !x.offscreen).map(itemLine).join('\n')
  let last = scanUi()
  let prev = sig(last)
  const t0 = Date.now()
  while (Date.now() - t0 < max) {
    await sleep(170)
    const next = scanUi()
    const s = sig(next)
    if (s === prev) return next
    last = next
    prev = s
  }
  return last
}

export { scanUi }
