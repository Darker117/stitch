// Speech / thought bubbles over a story still or clip, lettered by Stitch with the story's exact words
// (layout and shapes in `engine/bubbles.ts`, shared with the burned-in export), placed where the picture
// is emptiest near each speaker and off every face (`engine/bubble-map.ts` reads the still, or the clip's
// frame at each line). Clips show each line's bubble while it's heard.
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import type { Asset, ShotLine } from '@shared/types'
import type { BubbleMap } from '../engine/bubble-map'
import { frameMap, stillMap } from '../engine/bubble-maps'
import { BUBBLE_FONT, SFX_FONT, bubbleWindows, layoutBubbles, letteringBase, nativeBoxes, storyPeopleAt, windowFrame, type BubbleShape } from '../engine/bubbles'

function Bubble({ s }: { s: BubbleShape }): React.JSX.Element {
  return (
    <motion.g
      initial={{ opacity: 0, scale: 0.82 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }}
      transition={{ type: 'spring', stiffness: 520, damping: 30, mass: 0.7 }}
      style={{ transformBox: 'fill-box', transformOrigin: 'center' }}
    >
      {s.sfx !== undefined && (
        // a sound effect: white letters in a heavy black outline, turned
        <text x={s.text.x} y={s.text.y} textAnchor="middle" fill="#fff" stroke="#111" strokeWidth={s.stroke * 2} strokeLinejoin="round" paintOrder="stroke" fontFamily={SFX_FONT} fontWeight={900} fontSize={s.text.size} transform={`rotate(${s.sfx} ${s.cx} ${s.cy})`}>
          {s.text.lines[0]}
        </text>
      )}
      {s.outline.map((d, i) => (
        <path key={`s${i}`} d={d} fill="none" stroke="#111" strokeWidth={s.stroke * 2} strokeLinejoin="round" strokeDasharray={s.dash ? `${s.stroke * 3} ${s.stroke * 2.5}` : undefined} />
      ))}
      {s.outline.map((d, i) => (
        <path key={`f${i}`} d={d} fill={s.dark ? '#151515' : '#fff'} />
      ))}
      {s.dots.map((d, i) => (
        <ellipse key={`d${i}`} cx={d.cx} cy={d.cy} rx={d.r} ry={d.r * 0.85} fill="#fff" stroke="#111" strokeWidth={s.stroke} />
      ))}
      {s.sfx === undefined && <text x={s.text.x} y={s.text.y} textAnchor="middle" fill={s.dark ? '#f2f2f2' : '#111'} fontFamily={BUBBLE_FONT} fontWeight={700} fontSize={s.text.size} fontStyle={s.line.kind === 'thought' || s.dark ? 'italic' : undefined}>
        {s.text.lines.map((row, i) => (
          <tspan key={i} x={s.text.x} dy={i ? s.text.lineHeight : 0}>
            {row}
          </tspan>
        ))}
      </text>}
    </motion.g>
  )
}

const keyOf = (l: ShotLine, i: number): string => `${i}:${l.text.slice(0, 24)}`

/**
 * Bubbles over a story still or clip (the overlay scales with it). Pass `video` for a clip: bubbles then
 * follow its playback time. Nothing is drawn until the picture has been read, so bubbles never jump.
 */
export function BubbleOverlay({ asset, lines, video }: { asset: Asset; lines: ShotLine[]; video?: RefObject<HTMLVideoElement | null> }): React.JSX.Element | null {
  const W = asset.width && asset.width > 0 ? asset.width : 1280
  const H = asset.height && asset.height > 0 ? asset.height : 720
  const clip = !!video
  const people = useMemo(() => storyPeopleAt(asset), [asset])
  const windows = useMemo(() => (clip ? bubbleWindows(lines, asset.duration) : []), [clip, lines, asset.duration])
  // The picture's map per bubble layout: undefined while it's being read, null when it can't be (plain layout).
  const [maps, setMaps] = useState<(BubbleMap | null | undefined)[]>([])
  useEffect(() => {
    let live = true
    const jobs = clip ? windows.map((w) => frameMap(asset.id, windowFrame(w))) : [stillMap(asset)]
    setMaps(jobs.map(() => undefined))
    jobs.forEach((job, i) => void job.then((m) => live && setMaps((cur) => cur.map((v, k) => (k === i ? m : v)))))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asset.id, asset.path, clip, windows])
  const avoid = useMemo(() => nativeBoxes(asset), [asset])
  const base = letteringBase(asset)
  const still = useMemo(() => (clip || maps[0] === undefined ? [] : layoutBubbles(lines, W, H, true, maps[0], people, avoid, base)), [clip, lines, W, H, maps, people, avoid, base])
  const alone = useMemo(() => windows.map((w, i) => (maps[i] === undefined ? undefined : layoutBubbles([w.line], W, H, false, maps[i], people)[0])), [windows, W, H, maps, people])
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
