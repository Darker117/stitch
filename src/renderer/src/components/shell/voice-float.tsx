// Voice chat, floating: while a call is on and its full view isn't showing (collapsed, or the user went to another
// page), a capsule rides over every page until the user hangs up — a round clay button back to the chat (or, on the
// chat, back to the full view) next to a dark pill with mute, the orb, microphone & speaker and end. Drag it anywhere
// (the spot is remembered as fractions of the room it has, so it stays inside the window when that resizes); a small
// bubble shows who's talking and their last words. Mounted once by each shell (desktop Shell / Immersive, the phone's
// MobileShell / MobileImmersive); the call is `lib/voice-chat/conversation.ts`, the view state `lib/voice-chat/view.ts`.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { animate, AnimatePresence, motion, useMotionValue, useMotionValueEvent } from 'motion/react'
import { Maximize2, MessageSquareText, Mic, MicOff, Volume2, X } from 'lucide-react'
import type { ID } from '@shared/types'
import { on } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useOffline, voiceAway } from '@/lib/offline'
import { useVoiceChat, voiceLevels } from '@/lib/voice-chat/conversation'
import { chatPath, endVoiceChat, tail, useVoiceView, VOICE_LABEL } from '@/lib/voice-chat/view'
import { VoiceOrb } from '@/components/voice-orb'
import { AudioDeviceFields } from '@/components/audio-devices'
import { IconButton } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { Popover } from '@/components/ui/overlay'

export function VoiceFloat(): React.JSX.Element {
  const { pathname } = useLocation()
  const phase = useVoiceChat((s) => s.phase)
  const callChat = useVoiceChat((s) => s.chatId)
  const expanded = useVoiceView((s) => s.expanded)
  const viewChat = useVoiceView((s) => s.chatId)
  const offline = useOffline((s) => s.offline)
  const away = useOffline(voiceAway)

  // Leaving the chat folds its full view into the capsule (voice mode that never started a call just closes).
  useEffect(() => {
    const view = useVoiceView.getState()
    if (!view.chatId || pathname === chatPath(view.chatId)) return
    const vc = useVoiceChat.getState()
    if (vc.phase !== 'off' && vc.chatId === view.chatId) {
      if (view.expanded) view.collapse()
    } else view.close()
  }, [pathname])

  // A phone that lost its PC can't go on talking through it (a call the phone holds itself goes on).
  useEffect(() => {
    const vc = useVoiceChat.getState()
    if (offline && vc.voice?.engine !== 'phone' && (vc.phase !== 'off' || useVoiceView.getState().chatId)) endVoiceChat()
  }, [offline])

  // The call's chat was deleted: hang up (its next turn would write the chat back).
  useEffect(
    () =>
      on('db:changed', (ch) => {
        if (ch.collection !== 'chats' || ch.op !== 'delete') return
        const vc = useVoiceChat.getState()
        if ((vc.phase !== 'off' && vc.chatId === ch.id) || useVoiceView.getState().chatId === ch.id) endVoiceChat()
      }),
    []
  )

  const full = expanded && !!viewChat && pathname === chatPath(viewChat) && !away
  const show = phase !== 'off' && !!callChat && !full
  return <AnimatePresence>{show && callChat && <Capsule key="voice-capsule" chatId={callChat} pathname={pathname} />}</AnimatePresence>
}

/** A root CSS length in px (0 when unset) — the phone shell's `--tabbar`. */
function rootPx(name: string): number {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name))
  return Number.isFinite(v) ? v : 0
}

type Align = 'start' | 'center' | 'end'

interface Bubble {
  key: string
  who?: string
  text: string
  ai?: boolean
  danger?: boolean
  busy?: boolean
}

function Capsule({ chatId, pathname }: { chatId: ID; pathname: string }): React.JSX.Element {
  const onChat = pathname === chatPath(chatId)
  const navigate = useNavigate()
  const phase = useVoiceChat((s) => s.phase)
  const muted = useVoiceChat((s) => s.muted)
  const heard = useVoiceChat((s) => s.heard)
  const said = useVoiceChat((s) => s.said)
  const voiceName = useVoiceChat((s) => s.voice?.name)
  const error = useVoiceChat((s) => s.error)

  const bounds = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  /** Room the capsule can move in (bounds minus its own size). */
  const [room, setRoom] = useState({ w: 0, h: 0 })
  const [below, setBelow] = useState(false)
  const [align, setAlign] = useState<Align>('center')
  const [upper, setUpper] = useState(false)
  const moved = useRef(false)
  const dragging = useRef(false)

  const measure = (): { w: number; h: number } => {
    const b = bounds.current
    const c = box.current
    if (!b || !c) return { w: 0, h: 0 }
    return { w: Math.max(0, b.clientWidth - c.offsetWidth), h: Math.max(0, b.clientHeight - c.offsetHeight) }
  }

  /**
   * Where it goes: the user's spot, else bottom centre (above the phone's tab bar) — lifted over what a page marks
   * `data-voice-float-avoid` (the chat's composer), so it never lands on the text box or the chat's title.
   */
  const target = (r: { w: number; h: number }): { x: number; y: number } => {
    const pos = useVoiceView.getState().pos
    if (pos) return { x: pos.fx * r.w, y: pos.fy * r.h }
    const tabbar = rootPx('--tabbar')
    const x = r.w / 2
    let y = Math.max(0, r.h - (tabbar ? tabbar + 18 : 10))
    const b = bounds.current?.getBoundingClientRect()
    const c = box.current
    if (b && c) {
      const avoid = [...document.querySelectorAll<HTMLElement>('[data-voice-float-avoid]')]
        .map((el) => el.getBoundingClientRect())
        .filter((a) => a.width > 0 && a.height > 0)
        .sort((p, q) => q.bottom - p.bottom)
      for (const a of avoid) {
        const left = b.left + x
        const top = b.top + y
        if (left < a.right && left + c.offsetWidth > a.left && top < a.bottom && top + c.offsetHeight > a.top) y = Math.max(0, a.top - b.top - c.offsetHeight - 10)
      }
    }
    return { x, y }
  }

  const place = (smooth: boolean): void => {
    if (dragging.current) return
    const r = measure()
    setRoom((cur) => (cur.w === r.w && cur.h === r.h ? cur : r))
    const t = target(r)
    if (smooth) {
      animate(x, t.x, spring)
      animate(y, t.y, spring)
    } else {
      x.set(t.x)
      y.set(t.y)
    }
  }

  useLayoutEffect(() => {
    place(false)
    const ro = new ResizeObserver(() => place(true))
    if (bounds.current) ro.observe(bounds.current)
    return () => ro.disconnect()
  }, [])
  // Another page: its composer may sit somewhere else (only matters for the default spot). After its transition.
  const firstPath = useRef(pathname)
  useEffect(() => {
    if (pathname === firstPath.current) return
    firstPath.current = pathname
    const t = setTimeout(() => place(true), 320)
    return () => clearTimeout(t)
  }, [pathname])

  const save = (): void => {
    const r = measure()
    useVoiceView.getState().setPos({ fx: r.w ? x.get() / r.w : 0.5, fy: r.h ? y.get() / r.h : 0.5 })
  }

  // The bubble goes under the capsule near the top and hugs its side near an edge; popovers open away from the edge.
  const sync = (): void => {
    const fx = room.w ? x.get() / room.w : 0.5
    setAlign(fx < 0.22 ? 'start' : fx > 0.78 ? 'end' : 'center')
    setBelow(y.get() < 72)
    setUpper(room.h ? y.get() < room.h / 2 : true)
  }
  useMotionValueEvent(x, 'change', sync)
  useMotionValueEvent(y, 'change', sync)
  useEffect(sync, [room])

  const expand = (): void => {
    useVoiceView.setState({ chatId, expanded: true })
    if (!onChat) navigate(chatPath(chatId))
  }
  const toggleMute = (): void => useVoiceChat.getState().setMuted(!useVoiceChat.getState().muted)

  const status = phase === 'error' ? VOICE_LABEL.error : muted ? 'Muted' : VOICE_LABEL[phase]
  const bubble: Bubble | null =
    phase === 'error'
      ? { key: 'error', who: VOICE_LABEL.error, text: error || 'Something went wrong.', danger: true }
      : phase === 'connecting'
        ? { key: 'connecting', text: 'Connecting…', busy: true }
        : phase === 'speaking' && said.trim()
          ? { key: 'ai', who: voiceName || 'Stitch', text: tail(said, 9), ai: true }
          : heard.trim()
            ? { key: 'you', who: muted ? 'You · muted' : 'You', text: tail(heard, 9) }
            : phase === 'thinking'
              ? { key: 'thinking', text: 'Thinking…', busy: true }
              : null
  // The last words stay up a moment after a turn ends, then fade.
  const last = useRef<Bubble | null>(bubble)
  if (bubble) last.current = bubble
  const [linger, setLinger] = useState(!!bubble)
  useEffect(() => {
    if (bubble) {
      setLinger(true)
      return
    }
    const t = setTimeout(() => setLinger(false), 1400)
    return () => clearTimeout(t)
  }, [!!bubble])
  const shown = bubble ?? (linger ? last.current : null)

  return (
    <div
      ref={bounds}
      className="pointer-events-none fixed z-[45]"
      style={{ top: 'calc(var(--titlebar, 0px) + 8px)', bottom: 'calc(var(--sab, 0px) + 8px)', left: 'calc(var(--sal, 0px) + 8px)', right: 'calc(var(--sar, 0px) + 8px)' }}
    >
      <motion.div
        ref={box}
        role="region"
        aria-label={`Voice chat · ${status}`}
        drag
        dragConstraints={{ left: 0, top: 0, right: room.w, bottom: room.h }}
        dragElastic={0.16}
        dragMomentum
        dragTransition={{ power: 0.22, timeConstant: 240, bounceStiffness: 460, bounceDamping: 30 }}
        whileDrag={{ scale: 1.035 }}
        onPointerDownCapture={() => (moved.current = false)}
        onDragStart={() => {
          moved.current = true
          dragging.current = true
        }}
        onDragEnd={() => {
          dragging.current = false
          save()
        }}
        onDragTransitionEnd={save}
        // A drag that ends over a button isn't a tap on it.
        onClickCapture={(e) => {
          if (!moved.current) return
          e.stopPropagation()
          e.preventDefault()
          moved.current = false
        }}
        initial={{ opacity: 0, scale: 0.82 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.86, transition: { duration: 0.2, ease } }}
        transition={{ ...spring, opacity: { duration: 0.25, ease } }}
        style={{ x, y }}
        className="pointer-events-auto absolute top-0 left-0 cursor-grab touch-none select-none active:cursor-grabbing"
      >
        <AnimatePresence>
          {shown && (
            <motion.div
              key={shown.key}
              role="status"
              initial={{ opacity: 0, y: below ? -6 : 6, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: below ? -4 : 4, scale: 0.97, transition: { duration: 0.25, ease } }}
              transition={{ ...spring, opacity: { duration: 0.2, ease } }}
              className={cn(
                'glass-strong pointer-events-none absolute w-max max-w-[min(260px,calc(100vw-32px))] rounded-2xl px-3 py-1.5 text-[12.5px] leading-snug shadow-[var(--shadow-pop)]',
                below ? 'top-full mt-2' : 'bottom-full mb-2',
                align === 'start' ? 'left-0' : align === 'end' ? 'right-0' : 'left-1/2 -translate-x-1/2'
              )}
            >
              {shown.who && <div className={cn('label-caps mb-0.5 truncate', shown.ai ? 'glow-accent' : shown.danger ? 'text-danger' : 'text-fg-3')}>{shown.who}</div>}
              <div className={cn('flex items-center gap-2', shown.ai ? 'text-fg' : 'text-fg-2')}>
                {shown.busy && <Loader className="size-3.5 shrink-0" />}
                <span className="line-clamp-2">{shown.text}</span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="flex items-center gap-2">
          <IconButton label={onChat ? 'Open voice mode' : 'Back to the chat'} variant="secondary" onClick={onChat ? expand : () => navigate(chatPath(chatId))} className="size-12 rounded-full">
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={onChat ? 'full' : 'chat'}
                initial={{ opacity: 0, scale: 0.6 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.6 }}
                transition={{ duration: 0.2, ease }}
                className="grid place-items-center"
              >
                {onChat ? <Maximize2 className="size-[18px]" /> : <MessageSquareText className="size-5" />}
              </motion.span>
            </AnimatePresence>
          </IconButton>

          <div className="milled flex h-12 items-center gap-1 rounded-full px-1 shadow-[var(--milled-shadow),var(--shadow-pop)] backdrop-blur-xl">
            <IconButton label={muted ? 'Unmute' : 'Mute'} variant="secondary" active={muted} onClick={toggleMute} className="size-10 rounded-full">
              {muted ? <MicOff className="size-[18px]" /> : <Mic className="size-[18px]" />}
            </IconButton>
            <button
              type="button"
              onClick={expand}
              aria-label={`${status} — open voice mode`}
              title={`${status} — open voice mode`}
              className="relative size-12 shrink-0 rounded-full outline-none focus-visible:shadow-[var(--ring)]"
            >
              <VoiceOrb size={68} phase={phase} levels={voiceLevels} muted={muted} className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2" />
            </button>
            <Popover
              side={upper ? 'bottom' : 'top'}
              align="center"
              sideOffset={10}
              className="w-[320px] max-w-[calc(100vw-24px)] p-4"
              trigger={
                <IconButton label="Microphone and speaker" variant="secondary" className="size-10 rounded-full">
                  <Volume2 className="size-[18px]" />
                </IconButton>
              }
            >
              <div className="mb-3 label-caps text-fg-3">Microphone & speaker</div>
              <AudioDeviceFields compact />
            </Popover>
            <IconButton label="End voice chat" variant="secondary" onClick={endVoiceChat} className="clay-danger size-10 rounded-full text-danger hover:text-danger">
              <X className="size-[18px]" />
            </IconButton>
          </div>
        </div>
      </motion.div>
    </div>
  )
}
