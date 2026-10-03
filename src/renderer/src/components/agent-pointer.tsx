// The agent's pointer: while an agent operates the screen (`ui_act` — the Director, voice chat, any harness), a lit
// cursor glides to what it's about to use, says what it does ("Clicking Export"), and ripples when it clicks or types,
// so the user can follow along (and stop it). It fades out after a moment of quiet. Mounted once per shell.
import { AnimatePresence, motion } from 'motion/react'
import { create } from 'zustand'
import { spring } from '@/lib/motion'

interface PointerState {
  x: number
  y: number
  label: string
  shown: boolean
  /** Bumps on each press (ripple). */
  press: number
}

const usePointer = create<PointerState>(() => ({ x: -100, y: -100, label: '', shown: false, press: 0 }))

let hide: ReturnType<typeof setTimeout> | undefined

const VERB: Record<string, string> = {
  click: 'Clicking',
  double_click: 'Double-clicking',
  right_click: 'Right-clicking',
  type: 'Typing in',
  clear: 'Clearing',
  select: 'Choosing in',
  check: 'Ticking',
  uncheck: 'Unticking',
  toggle: 'Switching',
  set_value: 'Setting',
  press: 'Pressing keys in',
  scroll: 'Scrolling',
  hover: 'Pointing at',
  focus: 'Focusing',
  drag: 'Dragging'
}

const PRESSES = new Set(['click', 'double_click', 'right_click', 'check', 'uncheck', 'toggle', 'select', 'type', 'press', 'set_value', 'clear'])

/** Glide the pointer to `el` and say what's about to happen; resolves once it's there (a beat, so it's seen). */
export async function pointAt(el: Element, action: string, label: string): Promise<void> {
  const r = el.getBoundingClientRect()
  const x = r.left + Math.min(r.width / 2, 40)
  const y = r.top + r.height / 2
  const was = usePointer.getState()
  const far = !was.shown || Math.hypot(was.x - x, was.y - y) > 24
  usePointer.setState({ x, y, label: `${VERB[action] ?? 'Using'} ${label}`.slice(0, 60), shown: true })
  if (hide) clearTimeout(hide)
  hide = setTimeout(() => usePointer.setState({ shown: false }), 1800)
  if (far) await new Promise((r) => setTimeout(r, was.shown ? 260 : 320))
  if (PRESSES.has(action)) usePointer.setState((s) => ({ press: s.press + 1 }))
}

export function AgentPointer(): React.JSX.Element {
  const { x, y, label, shown, press } = usePointer()
  return (
    <AnimatePresence>
      {shown && (
        <motion.div
          key="agent-pointer"
          aria-hidden
          className="pointer-events-none fixed top-0 left-0 z-[70]"
          initial={{ opacity: 0, x, y, scale: 0.6 }}
          animate={{ opacity: 1, x, y, scale: 1 }}
          exit={{ opacity: 0, scale: 0.7, transition: { duration: 0.25 } }}
          transition={{ ...spring, opacity: { duration: 0.2 } }}
        >
          {/* Ripple on each press. */}
          <AnimatePresence>
            <motion.span
              key={press}
              className="absolute -top-5 -left-5 size-10 rounded-full border-2 border-[var(--accent)]"
              initial={{ scale: 0.3, opacity: press ? 0.9 : 0 }}
              animate={{ scale: 1.6, opacity: 0 }}
              transition={{ duration: 0.6, ease: [0.2, 0.7, 0.3, 1] }}
            />
          </AnimatePresence>
          <svg viewBox="0 0 24 24" className="relative -top-0.5 -left-0.5 size-6 drop-shadow-[0_0_8px_var(--glow-soft)]">
            <path d="M4 2.5 19.5 12l-7 1.6L9 20.5z" fill="var(--accent)" stroke="white" strokeWidth="1.4" strokeLinejoin="round" />
          </svg>
          <motion.div layout className="glass-strong hairline absolute top-5 left-4 rounded-full px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-fg shadow-lg">
            {label}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
