// A bento grid that shows things off (the user's "bento box" reference). Two rows of tiles; each row is a strip
// running on past the right edge. Every few seconds the grid moves on its own, the way the reference does: a row
// slides one tile to the left (the first leaves on the left, the strip brings the next in from the right, and the
// one that left joins the end, out of sight), or one tile's picture rolls down to the next thing waiting. Both use the
// reference's strong ease-in-out (most of the travel in the middle third, then a long soft settle).
// Hovering holds it still. Tiles can be picked up and dropped on another to swap them (both roll over to their new
// picture); a click opens one. Coarse pointers (phones) don't drag — the page scrolls instead.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion, useReducedMotion, type Transition } from 'motion/react'
import { cn } from '@/lib/utils'
import { decorResting } from '@/lib/idle'

export interface BentoItem {
  key: string
  /** For screen readers and the tile's title. */
  label: string
  /**
   * Fills the tile (lay it out `absolute inset-0`). The tile carries `data-size` — s (short), n (narrow), l — so
   * content can drop what won't fit: `group-data-[size=s]/tile:hidden`.
   */
  content: ReactNode
  onOpen?: () => void
}

const GAP = 8
const MOVE: Transition = { duration: 0.46, ease: [0.62, 0, 0.1, 1] }
const INSTANT: Transition = { duration: 0 }

interface Col {
  uid: number
  w: number
  /** Two half-height tiles stacked. */
  split: boolean
  /** Tile tokens (`<item key>#<n>`: an item can show in more than one tile when there are few). */
  tiles: string[]
}
interface Row {
  y: number
  h: number
  cols: Col[]
}
interface Grid {
  rows: Row[]
  /** Tokens waiting to roll in. */
  queue: string[]
}

let uidSeq = 0

/**
 * The strips for a W × H box: the top row is tiles of one size, about square, with one more waiting off the right
 * edge; the bottom row mixes a square, a narrow tile and a column of two small ones (the reference's shapes), filled
 * to the edge, plus one waiting.
 */
function buildGrid(W: number, H: number, keys: string[]): Grid {
  const u = (H - GAP) / 2
  const k = Math.max(1, Math.round((W + GAP) / (u + GAP)))
  const topW = (W - (k - 1) * GAP) / k
  const top: Omit<Col, 'tiles'>[] = Array.from({ length: k + 1 }, () => ({ uid: ++uidSeq, w: topW, split: false }))
  const pattern: [number, boolean][] = [
    [1, false],
    [0.5, false],
    [1, true]
  ]
  const bottom: Omit<Col, 'tiles'>[] = []
  let x = 0
  for (const [units, split] of pattern) {
    const w = units * u
    if (x + w > W + 0.5) break
    bottom.push({ uid: ++uidSeq, w, split })
    x += w + GAP
  }
  const rest = W - x
  if (rest >= 0.6 * u) bottom.push({ uid: ++uidSeq, w: rest, split: false })
  else if (bottom.length) bottom[0].w += Math.max(0, rest + GAP)
  if (!bottom.length) bottom.push({ uid: ++uidSeq, w: W, split: false })
  bottom.push({ uid: ++uidSeq, w: u, split: false })

  const slots = top.length + bottom.reduce((n, c) => n + (c.split ? 2 : 1), 0)
  const list = keys.length ? keys : []
  const tokens: string[] = []
  for (let i = 0; i < Math.max(slots + 2, list.length); i++) if (list.length) tokens.push(`${list[i % list.length]}#${Math.floor(i / list.length)}`)
  let n = 0
  const take = (): string => tokens[n++] ?? ''
  const fill = (c: Omit<Col, 'tiles'>): Col => ({ ...c, tiles: c.split ? [take(), take()] : [take()] })
  const rows: Row[] = [
    { y: 0, h: u, cols: top.map(fill) },
    { y: u + GAP, h: u, cols: bottom.map(fill) }
  ]
  return { rows, queue: tokens.slice(n) }
}

const itemKey = (token: string): string => token.slice(0, token.lastIndexOf('#'))

/** The rows with one tile's token replaced. */
function put(rows: Row[], [r, ci, ti]: [number, number, number], token: string): Row[] {
  return rows.map((row, i) => (i !== r ? row : { ...row, cols: row.cols.map((c, j) => (j !== ci ? c : { ...c, tiles: c.tiles.map((t, k) => (k === ti ? token : t)) })) }))
}

export function Bento({ items, className, every = 3000, label = 'Featured' }: { items: BentoItem[]; className?: string; every?: number; label?: string }): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const keys = items.map((i) => i.key).join('\u0000')
  const byKey = useMemo(() => new Map(items.map((i) => [i.key, i])), [items])
  const [grid, setGrid] = useState<Grid | null>(null)
  /** A column sliding out on the left (it then jumps to the end of its strip, out of sight). */
  const [leaving, setLeaving] = useState<number | null>(null)
  const [jumping, setJumping] = useState<number | null>(null)
  const [dragging, setDragging] = useState<number | null>(null)
  const held = useRef(false)
  /** A drag is on (or just ended): the tile under the pointer still sees a tap on release — that isn't a click. */
  const moved = useRef(false)
  const step = useRef(0)
  const onScreen = useRef(true)
  const reduce = useReducedMotion()
  const [fine, setFine] = useState(true)

  useEffect(() => {
    setFine(window.matchMedia('(pointer: fine)').matches)
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => {
      const w = Math.round(e.contentRect.width)
      const h = Math.round(e.contentRect.height)
      setSize((s) => (s && s.w === w && s.h === h ? s : { w, h }))
    })
    ro.observe(el)
    // Off screen (scrolled past the hero), it holds still.
    const io = new IntersectionObserver(([e]) => (onScreen.current = !!e?.isIntersecting))
    io.observe(el)
    return () => {
      ro.disconnect()
      io.disconnect()
    }
  }, [])

  useEffect(() => {
    if (size && size.w > 40 && size.h > 40) setGrid(buildGrid(size.w, size.h, keys ? keys.split('\u0000') : []))
  }, [size, keys])

  // The grid moves on its own: a row slides, a tile rolls over, the other row slides, another tile rolls.
  useEffect(() => {
    if (!grid || reduce || !size) return
    const t = setInterval(() => {
      // Resting while nobody's looking (hidden, the window idle, scrolled away), like the other decorative loops.
      if (held.current || document.hidden || decorResting() || !onScreen.current) return
      const kind = step.current++ % 4
      if (kind === 0 || kind === 2) slideRow(kind === 0 ? 0 : 1)
      else roll()
    }, every)
    return () => clearInterval(t)
  }, [grid !== null, reduce, size, every])

  const gridRef = useRef(grid)
  gridRef.current = grid
  const slideRow = (r: number): void => {
    const g = gridRef.current
    const row = g?.rows[r]
    if (!g || !row || row.cols.length < 2) return
    const [first, ...rest] = row.cols
    setLeaving(first.uid)
    setGrid({ ...g, rows: g.rows.map((x, i) => (i === r ? { ...x, cols: [...rest, first] } : x)) })
    // Off the left edge: it joins the end of the strip (out of sight on the right) without travelling back across.
    setTimeout(() => {
      setLeaving(null)
      setJumping(first.uid)
      requestAnimationFrame(() => setJumping(null))
    }, 520)
  }

  /** The visible tiles (left edge inside the box), as [row, col, tile]. */
  const visibleTiles = (g: Grid): [number, number, number][] => {
    const out: [number, number, number][] = []
    g.rows.forEach((row, r) => {
      let x = 0
      row.cols.forEach((c, ci) => {
        if (x + c.w <= (size?.w ?? 0) + 1) c.tiles.forEach((_, ti) => out.push([r, ci, ti]))
        x += c.w + GAP
      })
    })
    return out
  }

  const roll = (): void => {
    const g = gridRef.current
    if (!g || !g.queue.length) return
    const vis = visibleTiles(g)
    if (!vis.length) return
    const [r, ci, ti] = vis[Math.floor(Math.random() * vis.length)]
    const [next, ...queue] = g.queue
    const old = g.rows[r].cols[ci].tiles[ti]
    setGrid({ rows: put(g.rows, [r, ci, ti], next), queue: [...queue, old] })
  }

  /** A tile dropped on another: the two trade places (each rolls over to its new picture). */
  const swap = (a: [number, number, number], b: [number, number, number]): void => {
    const g = gridRef.current
    if (!g) return
    const ta = g.rows[a[0]].cols[a[1]].tiles[a[2]]
    const tb = g.rows[b[0]].cols[b[1]].tiles[b[2]]
    setGrid({ ...g, rows: put(put(g.rows, a, tb), b, ta) })
  }

  return (
    <div
      ref={box}
      role="region"
      aria-label={label}
      className={cn('relative overflow-hidden', className)}
      onPointerEnter={() => (held.current = true)}
      onPointerLeave={() => !dragging && (held.current = false)}
    >
      {grid?.rows.map((row, r) => {
        let x = 0
        return row.cols.map((col, ci) => {
          const at = x
          x += col.w + GAP
          const out = leaving === col.uid
          const tileH = col.split ? (row.h - GAP) / 2 : row.h
          return (
            <motion.div
              key={col.uid}
              className="absolute top-0 left-0"
              style={{ width: col.w, height: row.h, y: row.y, zIndex: dragging === col.uid ? 30 : 1 }}
              initial={false}
              animate={{ x: out ? -(col.w + GAP) : at }}
              transition={jumping === col.uid ? INSTANT : MOVE}
            >
              {col.tiles.map((token, ti) => {
                const item = byKey.get(itemKey(token))
                return (
                  <motion.div
                    key={ti}
                    data-bento-tile={`${r}:${ci}:${ti}`}
                    data-size={tileH < 90 ? 's' : col.w < 110 ? 'n' : 'l'}
                    role="button"
                    tabIndex={0}
                    aria-label={item?.label}
                    title={item?.label}
                    className="group/tile absolute inset-x-0 cursor-pointer overflow-hidden rounded-[16px] bg-[var(--panel-solid)] shadow-[0_18px_40px_-22px_rgb(0_0_0/0.9)] ring-1 ring-white/10 outline-none focus-visible:ring-2 focus-visible:ring-[color-mix(in_oklab,var(--accent)_60%,transparent)]"
                    style={{ top: ti * (tileH + GAP), height: tileH }}
                    drag={fine}
                    dragSnapToOrigin
                    dragElastic={0.18}
                    dragMomentum={false}
                    whileHover={{ scale: 1.015 }}
                    whileDrag={{ scale: 1.05, boxShadow: '0 30px 60px -20px rgb(0 0 0 / 0.9)', cursor: 'grabbing' }}
                    transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                    onTap={() => !moved.current && item?.onOpen?.()}
                    onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), item?.onOpen?.())}
                    onDragStart={() => {
                      moved.current = true
                      held.current = true
                      setDragging(col.uid)
                    }}
                    onDragEnd={(_, info) => {
                      setTimeout(() => (moved.current = false), 80)
                      setDragging(null)
                      const el = document
                        .elementsFromPoint(info.point.x - window.scrollX, info.point.y - window.scrollY)
                        .map((n) => (n as HTMLElement).closest?.('[data-bento-tile]') as HTMLElement | null)
                        .find((n) => n && n.dataset.bentoTile !== `${r}:${ci}:${ti}`)
                      if (el?.dataset.bentoTile) {
                        const [br, bc, bt] = el.dataset.bentoTile.split(':').map(Number)
                        swap([r, ci, ti], [br, bc, bt])
                      }
                      held.current = !!box.current?.matches(':hover')
                    }}
                  >
                    <AnimatePresence initial={false}>
                      <motion.div key={token} className="absolute inset-0" initial={{ y: '-100%' }} animate={{ y: '0%' }} exit={{ y: '100%' }} transition={MOVE}>
                        {item?.content}
                      </motion.div>
                    </AnimatePresence>
                  </motion.div>
                )
              })}
            </motion.div>
          )
        })
      })}
    </div>
  )
}
