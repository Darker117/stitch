// App tools: ui — the universal fallback. `ui_snapshot` lists every control on screen with a ref; `ui_act` clicks,
// types, chooses, toggles, sets sliders, presses keys, scrolls, hovers and drags by ref and says what changed. For
// anything no dedicated tool does. Guards live in `ui/act.ts` (secrets, sign-in, approvals, destructive, renders).
import { MousePointerClick, ScanText } from 'lucide-react'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { useToasts } from '@/stores/toast'
import { useAppLocation } from '../app-nav'
import { bool, fail, num, ok, str } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { findTarget, guardStep, runStep, settle, sleep, stableScan, UI_ACTIONS, type Guard, type StepResult, type Target, type UiStep } from '../ui/act'
import { diffScans, renderScan, scanUi, visibleText, type UiRole, type UiScan } from '../ui/snapshot'
import { describePage } from './app-util'

const ROLES: UiRole[] = ['button', 'link', 'textbox', 'checkbox', 'switch', 'radio', 'tab', 'slider', 'select', 'option', 'menuitem', 'item']

const STEP_PROPS = {
  ref: { type: 'string', description: 'Ref from ui_snapshot ("e12").' },
  label: { type: 'string', description: 'Or the control’s label (must name one control).' },
  role: { type: 'string', enum: ROLES },
  action: { type: 'string', enum: UI_ACTIONS, description: 'type replaces the text (append adds); select / set_value take `value` (option label, slider number, true / false); press takes `key`; drag takes `to`.' },
  text: { type: 'string' },
  append: { type: 'boolean' },
  submit: { type: 'boolean', description: 'Press Enter after typing.' },
  value: { description: 'Option label, number or true / false.' },
  key: { type: 'string', description: 'Enter, Escape, Tab, ArrowDown, Ctrl+Z…' },
  direction: { type: 'string', enum: ['down', 'up', 'left', 'right', 'top', 'bottom'] },
  amount: { type: 'number', description: 'scroll: pixels (default a screenful).' },
  to: { type: 'string', description: 'drag: ref to drop on.' },
  wait_ms: { type: 'number', description: 'Extra wait before looking again (≤ 5000).' }
} as const

function asStep(raw: unknown): UiStep {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    ref: str(r.ref).trim() || undefined,
    label: str(r.label).trim() || undefined,
    role: ROLES.includes(str(r.role) as UiRole) ? (str(r.role) as UiRole) : undefined,
    action: str(r.action || (r.key ? 'press' : r.text !== undefined ? 'type' : 'click')) as UiStep['action'],
    text: r.text === undefined ? undefined : str(r.text),
    append: bool(r.append),
    submit: bool(r.submit),
    value: r.value,
    key: str(r.key) || undefined,
    direction: (str(r.direction) || undefined) as UiStep['direction'],
    amount: r.amount === undefined ? undefined : Number(r.amount),
    to: str(r.to) || undefined,
    wait_ms: r.wait_ms === undefined ? undefined : num(r.wait_ms, 0, 5000, 0)
  }
}

/** What has focus, as a target (keys pressed without a ref). */
function focusTarget(): Target {
  const el = (document.activeElement as HTMLElement | null) ?? document.body
  return { el, role: 'item', label: el === document.body ? 'the page' : el.getAttribute('aria-label') || el.tagName.toLowerCase() }
}

function askFirst(ctx: AppToolContext): boolean {
  return !!(ctx.chatId && db.get('chats', ctx.chatId)?.askBeforeGenerating)
}

async function pageNow(): Promise<{ page: string; path: string }> {
  const { path, search } = useAppLocation.getState()
  return { page: (await describePage(path, search)).page, path: path + search }
}

export const tools: AppTool[] = [
  {
    spec: {
      name: 'ui_snapshot',
      group: 'app',
      core: true,
      description:
        'Every control on the Stitch screen right now — buttons, links, text fields, switches, sliders, selects, tabs, menu items and clickable rows — each with a ref for ui_act, its label, value or state (on / off, selected, open, disabled, danger, primary…) and the dialog or section it is in. Open dialogs, popovers and menus come first. Use it for anything no dedicated tool does, or to see what a page offers. `query` keeps only matching controls; `text: true` adds the words on screen.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Only controls whose label, value or section contains these words.' },
          within: { type: 'string', description: 'Only one dialog / menu (its title or "dialog", "menu") or one section by name.' },
          offscreen: { type: 'boolean', description: 'Also list controls scrolled out of view.' },
          text: { type: 'boolean', description: 'Also return the visible text of the top dialog or the page (reading what it says).' },
          limit: { type: 'number', description: 'Most page controls to list (default 150).' }
        }
      }
    },
    ui: { running: 'Looking at the screen', done: 'Read the screen', icon: ScanText, detail: 'query' },
    run: async (args) => {
      if (typeof document === 'undefined') return fail('No Stitch window here.')
      const scan = await stableScan(1500)
      const r = renderScan(scan, { query: str(args.query), within: str(args.within), offscreen: bool(args.offscreen), limit: num(args.limit, 10, 400, 150) })
      const where = await pageNow()
      return ok({
        ...where,
        controls: r.text || (str(args.query) ? `Nothing matching "${str(args.query)}".` : 'No controls visible.'),
        ...(r.offscreen ? { offscreen: `${r.offscreen} more are scrolled out of view (ui_act scroll, or offscreen: true).` } : {}),
        ...(r.trimmed ? { trimmed: `${r.trimmed} more page controls left out — narrow with query / within.` } : {}),
        ...(bool(args.text) ? { text: visibleText(scan) } : {}),
        note: 'Act with ui_act { ref, action }. Prefer a dedicated tool when one fits.'
      })
    }
  },
  {
    spec: {
      name: 'ui_act',
      group: 'app',
      core: true,
      description:
        'Operate a control on the Stitch screen by its ref from ui_snapshot (or by label): click, type, choose an option, switch on / off, set a slider, press a key, scroll, hover or drag — or several `steps` in a row (e.g. open a menu, then pick an item). Answers with what happened and what changed on screen (new dialogs / menus and their controls, changed values, the new page). Never types into passwords, keys or sign-in forms. Controls that delete, remove, reset or stop things answer needsConfirmation first; renders in chats that ask first need approved: true.',
      parameters: {
        type: 'object',
        properties: {
          ...STEP_PROPS,
          steps: { type: 'array', items: { type: 'object' }, description: 'Several steps in order (≤ 8), each with the fields above ({ ref, action, … }); stops at the first that fails or needs a yes.' },
          confirm: { type: 'boolean', description: 'Only after the user clearly said yes to exactly this (destructive controls).' },
          approved: { type: 'boolean', description: 'Only after the user agreed to the render (chats that ask before generating).' }
        }
      }
    },
    ui: { running: 'Working the app', done: 'Worked the app', icon: MousePointerClick, detail: 'label' },
    run: async (args, ctx) => {
      if (typeof document === 'undefined') return fail('No Stitch window here.')
      const steps = (Array.isArray(args.steps) && args.steps.length ? args.steps.slice(0, 8) : [args]).map(asStep)
      const guard: Guard = { confirm: args.confirm === true, approved: args.approved === true, askFirst: askFirst(ctx), mode: ctx.approvals }
      const before = await stableScan(1500)
      const from = await pageNow()
      const toasts0 = new Set(useToasts.getState().toasts.map((t) => t.id))
      const jobs0 = new Set(Object.keys(useGen.getState().jobs))
      let scan: UiScan = before
      const done: string[] = []
      const info: string[] = []
      let stop: Exclude<StepResult, { ok: true }> | undefined
      let candidates: string[] | undefined
      for (const step of steps) {
        if (!UI_ACTIONS.includes(step.action)) {
          stop = { ok: false, error: `Unknown action "${step.action}". Actions: ${UI_ACTIONS.join(', ')}.` }
          break
        }
        let target: Target
        if (step.ref || step.label) {
          let found = findTarget(step.ref, step.label, step.role, scan)
          // Still loading (a page or panel that's on its way): look again for a moment before giving up.
          for (let i = 0; i < 4 && 'error' in found && !found.candidates; i++) {
            await sleep(450)
            scan = await stableScan(1200)
            found = findTarget(step.ref, step.label, step.role, scan)
          }
          if ('error' in found) {
            stop = { ok: false, error: found.error }
            candidates = found.candidates
            break
          }
          target = found
        } else if (step.action === 'scroll' || step.action === 'press') target = focusTarget()
        else {
          stop = { ok: false, error: `${step.action} needs a ref (from ui_snapshot) or a label.` }
          break
        }
        const blocked = guardStep(step, target, guard)
        if (blocked && !blocked.ok) {
          stop = blocked
          break
        }
        const r = await runStep(step, target, scan, guard)
        if (!r.ok) {
          stop = r
          break
        }
        done.push(r.did)
        if (r.info) info.push(r.info)
        await settle(1800, step.wait_ms ?? 0)
        scan = await stableScan()
      }

      // A render slipped through in a chat that asks first: take it back and ask.
      const started = Object.values(useGen.getState().jobs).filter((j) => !jobs0.has(j.id))
      if (started.length && guard.askFirst && !guard.approved) {
        await Promise.all(started.map((j) => useGen.getState().cancel(j.id).catch(() => {})))
        return { text: JSON.stringify({ ok: false, needsConfirmation: true, did: done, error: 'That started a render and this chat asks before generating, so it was stopped. Ask the user; if they agree, repeat with approved: true.' }) }
      }

      const to = await pageNow()
      // A new page: give the old one time to finish leaving (page transitions) before reporting what's there.
      if (to.path !== from.path) {
        await settle(3000, 300)
        scan = await stableScan(3000)
      }
      const diff = diffScans(before, scan, { scrolled: steps.some((s) => s.action === 'scroll') })
      const moved = to.path !== from.path
      const appeared = renderScan(scan, { only: diff.appeared, limit: moved ? 60 : 40 })
      const newToasts = useToasts
        .getState()
        .toasts.filter((t) => !toasts0.has(t.id))
        .map((t) => [t.title, t.body].filter(Boolean).join(' — '))
      const result: Record<string, unknown> = {
        ...(done.length ? { did: done.join('; then ') } : {}),
        ...(info.length ? { info: info.join(' ') } : {}),
        ...(moved ? { page: to.page, path: to.path } : {}),
        ...(diff.opened.length ? { opened: diff.opened } : {}),
        ...(diff.closed.length ? { closed: diff.closed } : {}),
        ...(diff.changed.length ? { changed: diff.changed.slice(0, 30) } : {}),
        ...(appeared.text ? { appeared: appeared.text + (appeared.trimmed ? `\n  …${appeared.trimmed} more (ui_snapshot)` : '') } : {}),
        ...(diff.gone.length ? { gone: diff.gone.length > 12 ? `${diff.gone.length} controls` : diff.gone } : {}),
        ...(newToasts.length ? { notices: newToasts } : {}),
        ...(started.length ? { renders_started: started.map((j) => j.id) } : {})
      }
      if (stop) {
        return {
          text: JSON.stringify({ ok: false, ...result, error: stop.error, ...(stop.needsConfirmation ? { needsConfirmation: true } : {}), ...(stop.refused ? { refused: true } : {}), ...(candidates ? { candidates } : {}) }),
          isError: !stop.needsConfirmation
        }
      }
      const quiet = !moved && !diff.opened.length && !diff.closed.length && !diff.changed.length && !diff.appeared.size && !diff.gone.length && !newToasts.length
      return ok({ ...result, ...(quiet ? { note: 'Nothing visible changed (it may still be working — ui_snapshot again, or try another control).' } : {}) }, started.length ? { jobIds: started.map((j) => j.id) } : {})
    }
  }
]

export function guide(ctx: { voice: boolean }): string {
  return ctx.voice ? '' : 'On screen: ui_snapshot, then ui_act by ref (several steps at once when you know them, e.g. open a menu → pick an item). Passwords, keys, sign-in and pairing stay with the user.'
}
