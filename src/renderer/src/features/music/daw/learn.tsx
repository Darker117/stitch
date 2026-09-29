// Learn / What's This: while What's This is on (the Learn button, bottom-right), hovering any control that
// carries `data-learn="<key>"` shows a short card about it. Keys are the core's LEARN_KEYS, `fx:<effect>`
// and `inst:<instrument>` (texts from the registry), or ad-hoc `data-learn-title` / `data-learn-body`.
// On by default for someone new, with a dismissible "What's This?" card; the choice is remembered.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { Lightbulb } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ease, springSoft, springSnappy } from '@/lib/motion'
import { isTouch } from '@/lib/platform'
import type { LearnKey } from './contract'
import { fxRegistry, instruments } from './fx/registry'

export interface LearnEntry {
  title: string
  body: string
  /** Keys shown on the card ("Shift A"). */
  shortcut?: string
  /** What the shortcut does ("Toggle automation"). */
  action?: string
}

export const LEARN: Record<LearnKey, LearnEntry> = {
  project: { title: 'Your project', body: 'Your project lives here. Open the menu to **rename**, **duplicate** or **share** it, start a new one, or browse **version history**.', action: 'Studio settings', shortcut: 'Ctrl Shift ,' },
  undo: { title: 'Undo', body: 'Step back through your last changes — edits, moves, effects, even what the Studio Agent did.', action: 'Undo', shortcut: 'Ctrl Z' },
  redo: { title: 'Redo', body: 'Bring back a change you just undid.', action: 'Redo', shortcut: 'Ctrl Shift Z' },
  metronome: { title: 'Metronome', body: 'A click on every beat at the project tempo, so recordings stay in time. It never ends up in your export.', action: 'Toggle metronome', shortcut: 'M' },
  rewind: { title: 'Back to start', body: 'Jump the playhead back to the beginning of the song.', action: 'Go to start', shortcut: 'Home' },
  record: { title: 'Record', body: 'Record from your microphone onto the **armed** track, starting at the playhead. Each pass becomes a new take you can pick later.', action: 'Record', shortcut: 'R' },
  play: { title: 'Play / pause', body: 'Start or pause playback from the playhead.', action: 'Play / pause', shortcut: 'Space' },
  loop: { title: 'Loop', body: 'Repeat the selected time range while you play — perfect for working on one section.', action: 'Toggle loop', shortcut: 'L' },
  follow: { title: 'Follow playhead', body: 'Keep the view scrolling with the playhead while the song plays.' },
  time: { title: 'Time', body: 'Where the playhead is, in minutes, seconds and milliseconds.' },
  bars: { title: 'Bars and beats', body: 'The playhead in musical time: **bar . beat . sixteenth**, following the tempo and time signature.' },
  bpm: { title: 'Tempo', body: 'Beats per minute. Click to type a new tempo — the grid, MIDI and tempo-synced effects follow it.' },
  'time-signature': { title: 'Time signature', body: 'How many beats make a bar (4/4, 3/4, 6/8…). It sets the grid and bar numbers.' },
  export: { title: 'Export', body: 'Render the **full song**, just the **selected time range**, or **multitrack** stems — every track as its own file.' },
  library: { title: 'Library', body: 'Your songs, stems, uploads and other projects. Drag anything onto the timeline to add it as a track.' },
  'track-name': { title: 'Track', body: 'Double-click to rename. Click to select it — the rack, automation and agent work on the selected track.' },
  'track-mute': { title: 'Mute', body: 'Silence this track without deleting anything.' },
  'track-solo': { title: 'Solo', body: 'Hear only this track (and other soloed ones). Great for finding what’s clashing.' },
  'track-automation': { title: 'Automation lane', body: 'Show this track’s automation lane and pick what it draws: volume, pan, or any effect knob.' },
  'track-volume': { title: 'Volume', body: 'How loud this track is in the mix. Double-click to reset to 0 dB.' },
  'track-pan': { title: 'Pan', body: 'Place the track left or right in the stereo field. Double-click to centre it.' },
  'add-track': { title: 'Add a track', body: 'Add an empty **audio** track (clips, recordings, generations) or a **MIDI** track with an instrument.' },
  master: { title: 'Main', body: 'The Main bus: every track mixes into it. Effects here — a limiter, a glue compressor — shape the whole song.' },
  plugins: { title: 'Plugins', body: 'Open the selected track’s **effects rack**: its plugins, in order, ready to tweak.' },
  automation: { title: 'Automation', body: 'Show the selected track’s automation lanes to draw parameter changes over time.', action: 'Toggle automation', shortcut: 'Shift A' },
  'clip-editor': { title: 'Clip editor', body: 'Open the editor for the selected clip: **notes** for MIDI, **warp** and **fades** for audio.' },
  takes: { title: 'Take lanes', body: 'Show every take recorded or generated for the selection, and pick the one that plays.' },
  'add-track-effects': { title: 'Add track effects', body: 'Browse effects for the selected track — compressor, EQ, reverb, delay and more — or **create your own** with AI.' },
  'add-effect': { title: 'Add effect', body: 'Add another plugin to the end of this chain. Drag cards by their grip to change the order.' },
  'zoom-in': { title: 'Zoom in', body: 'See more detail on the timeline.', action: 'Zoom in', shortcut: '+' },
  'zoom-out': { title: 'Zoom out', body: 'See more of the song at once.', action: 'Zoom out', shortcut: '−' },
  'zoom-fit': { title: 'Fit', body: 'Zoom so the whole song fits the window.', action: 'Fit', shortcut: 'Ctrl 0' },
  agent: { title: 'Studio Agent', body: 'Ask in plain words: “add a warm reverb to this track”, “generate an 8-bar drum loop and drop it here”. It edits the project and generates audio for you — undo works on all of it.' },
  ruler: { title: 'Ruler', body: 'Click to move the playhead. Drag across it to select a time range for looping or exporting.' },
  clip: { title: 'Clip', body: 'Drag to move, drag the edges to trim, double-click to open it in the **clip editor**.', action: 'Split at playhead', shortcut: 'S' },
  playhead: { title: 'Playhead', body: 'Where playback starts and where new clips land.' }
}

/** Card for a key: a core LEARN key, an effect (`fx:<type>`) or an instrument (`inst:<type>`). */
export function learnEntry(key: string): LearnEntry | undefined {
  if (key.startsWith('fx:')) {
    const def = fxRegistry.get(key.slice(3))
    return def ? { title: def.name, body: def.learn ?? def.description } : undefined
  }
  if (key.startsWith('inst:')) {
    const def = instruments.get(key.slice(5))
    return def ? { title: def.name, body: def.description } : undefined
  }
  return LEARN[key as LearnKey]
}

// ─── State ───────────────────────────────────────────────────────────────────

const MODE_KEY = 'stitch.daw.learn'
const INTRO_KEY = 'stitch.daw.learn.intro'

function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
function write(key: string, v: string): void {
  try {
    localStorage.setItem(key, v)
  } catch {
    /* per-machine nicety */
  }
}

interface LearnState {
  on: boolean
  setOn: (on: boolean) => void
  intro: boolean
  dismiss: () => void
}

const Ctx = createContext<LearnState | null>(null)

export function useLearn(): LearnState {
  return useContext(Ctx) ?? { on: false, setOn: () => {}, intro: false, dismiss: () => {} }
}

// ─── Rendering ───────────────────────────────────────────────────────────────

function Rich({ text }: { text: string }): React.JSX.Element {
  return (
    <>
      {text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
        part.startsWith('**') && part.endsWith('**') ? (
          <b key={i} className="font-semibold text-fg">
            {part.slice(2, -2)}
          </b>
        ) : (
          part
        )
      )}
    </>
  )
}

function Keys({ keys }: { keys: string }): React.JSX.Element {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-line-strong bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] tracking-wide text-fg-2 uppercase">
      {keys}
    </span>
  )
}

const CARD_W = 272

function place(rect: DOMRect, h: number): { left: number; top: number; origin: string } {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const left = Math.min(Math.max(12, rect.left), vw - CARD_W - 12)
  const above = rect.top - h - 10
  if (above > 8) return { left, top: above, origin: 'bottom left' }
  const below = rect.bottom + 10
  return { left, top: Math.min(below, vh - h - 12), origin: 'top left' }
}

function HoverCard({ entry, rect }: { entry: LearnEntry; rect: DOMRect }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [h, setH] = useState(96)
  useEffect(() => {
    if (ref.current) setH(ref.current.offsetHeight)
  }, [entry])
  const pos = place(rect, h)
  return (
    <motion.div
      ref={ref}
      role="tooltip"
      initial={{ opacity: 0, scale: 0.96, y: 4 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.12 } }}
      transition={springSoft}
      style={{ left: pos.left, top: pos.top, width: CARD_W, transformOrigin: pos.origin }}
      className="glass-strong pointer-events-none fixed z-[90] rounded-2xl p-3.5 shadow-[var(--shadow-pop)]"
    >
      <div className="flex items-center gap-1.5 text-[12.5px] font-semibold tracking-tight">
        <Lightbulb className="size-3.5 text-accent" />
        {entry.title}
      </div>
      <p className="mt-1.5 text-[12px] leading-relaxed text-fg-2">
        <Rich text={entry.body} />
      </p>
      {entry.shortcut && (
        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-line pt-2 text-[11px] text-fg-3">
          <span>{entry.action ?? 'Shortcut'}</span>
          <Keys keys={entry.shortcut} />
        </div>
      )}
    </motion.div>
  )
}

/** Wraps the DAW; while What's This is on, hovering an element with `data-learn` shows its card. */
export function LearnProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [on, setOnState] = useState(() => read(MODE_KEY) !== 'off')
  const [intro, setIntro] = useState(() => read(INTRO_KEY) !== 'dismissed')
  const [hover, setHover] = useState<{ entry: LearnEntry; rect: DOMRect; el: Element } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const current = useRef<Element | null>(null)

  const setOn = (v: boolean): void => {
    setOnState(v)
    write(MODE_KEY, v ? 'on' : 'off')
    if (!v) setHover(null)
  }
  const dismiss = (): void => {
    setIntro(false)
    write(INTRO_KEY, 'dismissed')
  }

  useEffect(() => {
    if (!on) return
    const show = (el: Element): void => {
      const key = el.getAttribute('data-learn') ?? ''
      const custom = el.getAttribute('data-learn-title')
      const entry = custom ? { title: custom, body: el.getAttribute('data-learn-body') ?? '' } : learnEntry(key)
      if (!entry) return
      // Not while typing into it or dragging.
      if (el.contains(document.activeElement) && document.activeElement?.matches('input, textarea, [contenteditable="true"]')) return
      setHover({ entry, rect: el.getBoundingClientRect(), el })
    }
    const over = (e: PointerEvent): void => {
      if (e.pointerType === 'touch' || e.buttons) return
      const el = (e.target as Element | null)?.closest?.('[data-learn], [data-learn-title]') ?? null
      if (el === current.current) return
      current.current = el
      clearTimeout(timer.current)
      if (!el) {
        timer.current = setTimeout(() => setHover(null), 120)
        return
      }
      setHover((h) => (h && h.el !== el ? null : h))
      timer.current = setTimeout(() => show(el), 420)
    }
    const hide = (): void => {
      clearTimeout(timer.current)
      current.current = null
      setHover(null)
    }
    document.addEventListener('pointerover', over)
    document.addEventListener('pointerdown', hide, true)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('blur', hide)
    return () => {
      clearTimeout(timer.current)
      document.removeEventListener('pointerover', over)
      document.removeEventListener('pointerdown', hide, true)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('blur', hide)
    }
  }, [on])

  return (
    <Ctx.Provider value={{ on, setOn, intro, dismiss }}>
      {children}
      {createPortal(
        <AnimatePresence>
          {on && hover && <HoverCard key={hover.entry.title} entry={hover.entry} rect={hover.rect} />}
          {on && intro && !isTouch && (
            <motion.div
              key="intro"
              initial={{ opacity: 0, y: 12, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.98, transition: { duration: 0.18, ease } }}
              transition={springSoft}
              className="glass-strong fixed right-4 bottom-[64px] z-[85] w-[268px] rounded-2xl p-4 shadow-[var(--shadow-pop)] max-md:right-2 max-md:left-2 max-md:w-auto"
            >
              <div className="flex items-center gap-1.5 text-[13px] font-semibold tracking-tight">
                <Lightbulb className="size-4 text-accent" />
                What’s This?
              </div>
              <p className="mt-1.5 text-[12px] leading-relaxed text-fg-2">
                Hover over any control to see how it works. Click <b className="font-semibold text-fg">Learn</b> to turn What’s This? off.
              </p>
              <div className="mt-3 flex gap-2">
                <button onClick={dismiss} className="h-7.5 rounded-full bg-grad px-3.5 text-[12px] font-semibold text-white shadow-[0_6px_16px_-6px_color-mix(in_oklab,var(--accent)_70%,transparent)] transition hover:brightness-110">
                  Dismiss
                </button>
                <button
                  onClick={() => {
                    dismiss()
                    setOn(false)
                  }}
                  className="h-7.5 rounded-full border border-line-strong px-3.5 text-[12px] font-medium text-fg-2 transition-colors hover:bg-white/[0.06] hover:text-fg"
                >
                  Turn off
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </Ctx.Provider>
  )
}

/** The Learn button (bottom-right): turns What's This on and off. */
export function LearnButton(): React.JSX.Element | null {
  const { on, setOn } = useLearn()
  return (
    <motion.button
      whileTap={{ scale: 0.95 }}
      transition={springSnappy}
      onClick={() => setOn(!on)}
      aria-pressed={on}
      title={on ? 'What’s This? is on — hover any control to learn it. Click to turn off.' : 'Turn on What’s This? to learn any control by hovering it'}
      className={cn(
        'relative flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-[background,color,border-color,box-shadow] duration-300',
        on
          ? 'bg-fg text-[var(--bg)] shadow-[0_0_0_3px_color-mix(in_oklab,var(--accent)_30%,transparent)]'
          : 'border border-line bg-white/[0.035] text-fg-2 hover:bg-white/[0.07] hover:text-fg'
      )}
    >
      <Lightbulb className={cn('size-3.5', on && 'text-accent')} />
      Learn
    </motion.button>
  )
}
