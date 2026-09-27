// Speech / thought bubbles over a story still or clip, lettered by Stitch with the story's exact words
// (layout and shapes in `engine/bubbles.ts`, shared with the burned-in export). Clips show each
// line's bubble while it's heard.
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import type { ShotLine } from '@shared/types'
import { BUBBLE_FONT, bubbleWindows, layoutBubbles, type BubbleShape } from '../engine/bubbles'

function Bubble({ s }: { s: BubbleShape }): React.JSX.Element {
  return (
    <motion.g
      initial={{ opacity: 0, scale: 0.82 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }}
      transition={{ type: 'spring', stiffness: 520, damping: 30, mass: 0.7 }}
      style={{ transformBox: 'fill-box', transformOrigin: 'center' }}
    >
      {s.outline.map((d, i) => (
        <path key={`s${i}`} d={d} fill="none" stroke="#111" strokeWidth={s.stroke * 2} strokeLinejoin="round" />
      ))}
      {s.outline.map((d, i) => (
        <path key={`f${i}`} d={d} fill="#fff" />
      ))}
      {s.dots.map((d, i) => (
        <ellipse key={`d${i}`} cx={d.cx} cy={d.cy} rx={d.r} ry={d.r * 0.85} fill="#fff" stroke="#111" strokeWidth={s.stroke} />
      ))}
      <text x={s.text.x} y={s.text.y} textAnchor="middle" fill="#111" fontFamily={BUBBLE_FONT} fontWeight={700} fontSize={s.text.size} fontStyle={s.line.kind === 'thought' ? 'italic' : undefined}>
        {s.text.lines.map((row, i) => (
          <tspan key={i} x={s.text.x} dy={i ? s.text.lineHeight : 0}>
            {row}
          </tspan>
        ))}
      </text>
    </motion.g>
  )
}

const keyOf = (l: ShotLine, i: number): string => `${i}:${l.text.slice(0, 24)}`

/**
 * Bubbles over media of `width`×`height` px (the overlay scales with it). Pass `video` for a clip:
 * bubbles then follow its playback time.
 */
export function BubbleOverlay({ lines, width, height, video, duration }: { lines: ShotLine[]; width: number; height: number; video?: RefObject<HTMLVideoElement | null>; duration?: number }): React.JSX.Element | null {
  const W = width > 0 ? width : 1280
  const H = height > 0 ? height : 720
  const still = useMemo(() => (video ? [] : layoutBubbles(lines, W, H)), [video, lines, W, H])
  const windows = useMemo(() => (video ? bubbleWindows(lines, duration) : []), [video, lines, duration])
  const alone = useMemo(() => windows.map((w) => layoutBubbles([w.line], W, H, false)[0]), [windows, W, H])
  const [on, setOn] = useState<number[]>([])
  const last = useRef('')
  useEffect(() => {
    const el = video?.current
    if (!el || !windows.length) return
    let raf = 0
    const tick = (): void => {
      const t = el.currentTime
      const now = windows.flatMap((w, i) => (t >= w.start && t < w.end ? [i] : []))
      const k = now.join(',')
      if (k !== last.current) {
        last.current = k
        setOn(now)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [video, windows])
  if (!lines.length) return null
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid slice" className="pointer-events-none absolute inset-0 size-full select-none" aria-label={lines.map((l) => l.text).join(' ')}>
      <AnimatePresence>
        {video ? on.map((i) => alone[i] && <Bubble key={keyOf(windows[i].line, i)} s={alone[i]} />) : still.map((s, i) => <Bubble key={keyOf(s.line, i)} s={s} />)}
      </AnimatePresence>
    </svg>
  )
}
