// The chat page's side panel (start page and chats): every chat, like ChatGPT's sidebar — Workspaces first
// (`WorkspaceSection`: header with search / sort / new, each workspace with "New session" and its sessions), then
// Recents (the chats outside a workspace) — `components/shell/sidebar.tsx ChatList`, in a glass panel left of the chat,
// which moves over while it's open. Open / closed and its width are remembered per machine; the toggle sits by the
// agent and model chips. On phones the same list is a drawer from the left. (The dock has no Chats button: this is it.)
import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { create } from 'zustand'
import { PanelLeftClose, PanelLeftOpen, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { IconButton } from '@/components/ui/button'
import { ChatList } from '@/components/shell/sidebar'

const KEY = 'stitch.chat.workspacesPanel'
const MIN = 220
const MAX = 440
const WIDTH = 272

interface PanelState {
  /** The desktop panel. */
  open: boolean
  width: number
  /** The phone drawer (never remembered). */
  drawer: boolean
  set: (p: Partial<Omit<PanelState, 'set'>>) => void
}

function load(): { open: boolean; width: number } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as { open?: boolean; width?: number }
    return { open: v.open !== false, width: Math.min(MAX, Math.max(MIN, Number(v.width) || WIDTH)) }
  } catch {
    return { open: true, width: WIDTH }
  }
}

export const useWorkspacesPanel = create<PanelState>((set, get) => ({
  ...load(),
  drawer: false,
  set: (p) => {
    set(p)
    if (!('open' in p) && !('width' in p)) return
    try {
      const { open, width } = get()
      localStorage.setItem(KEY, JSON.stringify({ open, width }))
    } catch {
      /* private window: remembered for this session only */
    }
  }
}))

/** Shows / hides the panel (phones: opens the drawer). Sits next to the agent and model chips. */
export function WorkspacesToggle({ className, variant }: { className?: string; variant?: 'ghost' | 'glass' }): React.JSX.Element {
  const compact = useCompact()
  const open = useWorkspacesPanel((s) => (compact ? s.drawer : s.open))
  const set = useWorkspacesPanel((s) => s.set)
  return (
    <IconButton
      label={open ? 'Hide chats' : 'Show chats and workspaces'}
      variant={variant ?? (compact ? 'ghost' : 'glass')}
      active={open}
      aria-expanded={open}
      onClick={() => set(compact ? { drawer: !open } : { open: !open })}
      className={cn(compact ? 'size-10 rounded-xl' : 'size-8.5 rounded-[10px]', className)}
    >
      {open && !compact ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className={compact ? 'size-[18px]' : 'size-4'} />}
    </IconButton>
  )
}

/** The panel (desktop) or drawer (phones). Rendered by the chat page beside its content. */
export function WorkspacesPanel(): React.JSX.Element {
  const compact = useCompact()
  return compact ? <Drawer /> : <Side />
}

function Side(): React.JSX.Element {
  const open = useWorkspacesPanel((s) => s.open)
  const width = useWorkspacesPanel((s) => s.width)
  const set = useWorkspacesPanel((s) => s.set)
  const [drag, setDrag] = useState<number | null>(null)
  const start = useRef({ x: 0, w: 0 })
  const shown = drag ?? width

  const onDown = (e: React.PointerEvent): void => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current = { x: e.clientX, w: width }
    setDrag(width)
  }
  const onMove = (e: React.PointerEvent): void => {
    if (drag === null) return
    setDrag(Math.min(MAX, Math.max(MIN, start.current.w + e.clientX - start.current.x)))
  }
  const onUp = (): void => {
    if (drag === null) return
    set({ width: Math.round(drag) })
    setDrag(null)
  }

  return (
    <motion.aside
      initial={false}
      animate={{ width: open ? shown + 8 : 0, opacity: open ? 1 : 0 }}
      transition={drag !== null ? { duration: 0 } : spring}
      className="relative h-full shrink-0 overflow-hidden"
      inert={!open}
    >
      <div className="h-full py-2 pl-2" style={{ width: shown + 8 }}>
        <div className="glass hairline flex h-full flex-col overflow-hidden rounded-[14px]">
          <div className="scroll-fade min-h-0 flex-1 overflow-y-auto p-1.5">
            <ChatList renamable max={80} />
          </div>
        </div>
      </div>
      {/* Drag to resize (double-click: back to the default width). */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the chats panel"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onDoubleClick={() => set({ width: WIDTH })}
        className="group/rs absolute inset-y-2 -right-px z-10 w-2 cursor-col-resize"
      >
        <span className={cn('absolute inset-y-6 left-1/2 w-px -translate-x-1/2 rounded-full bg-accent opacity-0 transition-opacity duration-200 group-hover/rs:opacity-60', drag !== null && 'opacity-80')} />
      </div>
    </motion.aside>
  )
}

function Drawer(): React.JSX.Element {
  const open = useWorkspacesPanel((s) => s.drawer)
  const set = useWorkspacesPanel((s) => s.set)
  const close = (): void => set({ drawer: false })
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-[75]">
          <motion.div className="absolute inset-0 bg-black/50" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} onClick={close} />
          <motion.div
            role="dialog"
            aria-label="Workspaces and chats"
            className="glass-strong absolute inset-y-0 left-0 flex w-[min(320px,86vw)] flex-col overflow-hidden rounded-r-[26px] pt-[var(--sat,0px)] pb-[var(--sab,0px)] shadow-[var(--shadow-pop)]"
            initial={{ x: '-100%' }}
            animate={{ x: 0 }}
            exit={{ x: '-100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 38, mass: 0.9 }}
            drag="x"
            dragConstraints={{ left: 0, right: 0 }}
            dragElastic={{ left: 0.9, right: 0.02 }}
            onDragEnd={(_, info) => {
              if (info.offset.x < -80 || info.velocity.x < -500) close()
            }}
          >
            <div className="scroll-fade min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              <ChatList
                renamable
                max={80}
                heading
                onOpen={close}
                trailing={
                  <IconButton label="Close" className="size-10 rounded-xl" onClick={close}>
                    <X className="size-[18px]" />
                  </IconButton>
                }
              />
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )
}
