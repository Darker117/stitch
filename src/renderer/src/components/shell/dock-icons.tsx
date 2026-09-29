// The dock toggle's "four rings ⇄ X" morph.
//
// Four rings sit in a diamond around the centre. Opening squashes each ring sideways into a petal (stretching it
// outward a little), thins the petal down to a short radial stroke and spins the whole flower by 225°: the four
// strokes land on the diagonals as an "X" of inward strokes. Closing plays it back: strokes swell into petals, round
// out into rings and unwind to the diamond.
//
// Only transforms move. Every ring is the same stroked circle scaled per axis — `vector-effect: non-scaling-stroke`
// keeps its line width constant, so a ring scaled to zero width *is* a round-ended stroke — and the flower spins as
// one group.
import { motion, type Transition } from 'motion/react'

/** Ring centres sit this far from the middle of the 24-unit box. */
const D = 5.6
/** Ring radius: "almost touching" rings, and X strokes from r ≈ 3 to r ≈ 8 like the reference. */
const R = 2.75

const SPIN: Transition = { duration: 0.62, ease: [0.42, 0, 0.18, 1] }
const SPIN_BACK: Transition = { duration: 0.7, ease: [0.3, 0, 0.16, 1] }

// Petal keyframes: ring → squashed ring → solid petal → stroke, and back. `null` = start from wherever it is now,
// so a click mid-morph turns around without a jump.
const OPEN: Petal = {
  scaleX: [null, 0.6, 0.3, 0.14, 0.06],
  scaleY: [null, 1.18, 1.26, 1.16, 1.06],
  transition: { duration: 0.56, times: [0, 0.16, 0.36, 0.62, 1], ease: 'easeOut' }
}
const CLOSE: Petal = {
  scaleX: [null, 0.26, 0.62, 1.08, 1],
  scaleY: [null, 1.26, 1.14, 0.96, 1],
  transition: { duration: 0.62, times: [0, 0.2, 0.46, 0.76, 1], ease: 'easeOut' }
}

interface Petal {
  scaleX: (number | null)[]
  scaleY: (number | null)[]
  transition: Transition
}

export function DockToggleIcon({ open, size = 22 }: { open: boolean; size?: number }): React.JSX.Element {
  const petal = open ? OPEN : CLOSE
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden overflow="visible">
      <motion.g initial={false} animate={{ rotate: open ? 225 : 0 }} transition={open ? SPIN : SPIN_BACK} style={{ transformBox: 'view-box', transformOrigin: '12px 12px' }}>
        {[0, 90, 180, 270].map((a) => (
          <g key={a} transform={`rotate(${a} 12 12)`}>
            <motion.circle
              cx={12}
              cy={12 - D}
              r={R}
              vectorEffect="non-scaling-stroke"
              initial={false}
              animate={{ scaleX: petal.scaleX, scaleY: petal.scaleY }}
              transition={petal.transition}
              style={{ transformBox: 'fill-box', transformOrigin: '50% 50%' }}
            />
          </g>
        ))}
      </motion.g>
    </svg>
  )
}
