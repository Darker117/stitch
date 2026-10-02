// Building blocks for the library's card grids: the grid, the dashed "New …" card, a card shell with a
// hover menu, and a 2×2 cover mosaic.
import type { ReactNode } from 'react'
import { motion } from 'motion/react'
import { MoreHorizontal, Plus } from 'lucide-react'
import type { Song } from '@shared/music'
import { cn } from '@/lib/utils'
import { ease, rise, spring, stagger } from '@/lib/motion'
import { Menu } from '@/components/ui/overlay'
import { SongArt } from '../Cover'
import { MeshArt } from '@/components/art'

export function CardGrid({ children, className, min = 220 }: { children: ReactNode; className?: string; min?: number }): React.JSX.Element {
  return (
    <motion.div
      variants={stagger(0.035, 0.03)}
      initial="initial"
      animate="animate"
      className={cn('grid gap-4 max-md:grid-cols-2 max-md:gap-2.5', className)}
      style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))` }}
    >
      {children}
    </motion.div>
  )
}

export function NewCard({ label, hint, onClick, className }: { label: string; hint?: string; onClick: () => void; className?: string }): React.JSX.Element {
  return (
    <motion.button
      variants={rise}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.985 }}
      transition={spring}
      onClick={onClick}
      className={cn(
        'milled group relative flex min-h-[180px] flex-col items-center justify-center gap-2.5 overflow-hidden rounded-2xl text-fg-3 transition-colors duration-300 hover:text-fg max-md:min-h-[140px]',
        className
      )}
    >
      <div className="absolute inset-0 bg-grad-soft opacity-0 transition-opacity duration-500 group-hover:opacity-100" />
      <span className="clay-accent relative grid size-11 place-items-center rounded-2xl bg-grad text-white transition-transform duration-500 ease-[var(--ease-out)] group-hover:scale-110 group-hover:rotate-90">
        <Plus className="size-5" />
      </span>
      <span className="relative text-[13px] font-semibold">{label}</span>
      {hint && <span className="relative -mt-1.5 px-3 text-center text-[11.5px]">{hint}</span>}
    </motion.button>
  )
}

/** A clickable card with a ⋯ menu that shows on hover (always on phones). */
export function Card({ children, menu, onOpen, className }: { children: ReactNode; menu?: ReactNode; onOpen?: () => void; className?: string }): React.JSX.Element {
  return (
    <motion.div
      layout
      variants={rise}
      exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.2, ease } }}
      whileHover="hover"
      onClick={onOpen}
      className={cn(
        'glass rounded-2xl shadow-[0_18px_40px_-28px_rgb(0_0_0/0.8),inset_0_1px_0_rgb(255_255_255/0.06)] group relative flex min-w-0 cursor-default flex-col overflow-hidden transition-[background,box-shadow] duration-300 hover:bg-white/[0.04] hover:shadow-[0_24px_50px_-26px_rgb(0_0_0/0.9),inset_0_1px_0_rgb(255_255_255/0.08)]',
        className
      )}
    >
      {children}
      {menu && (
        <div className="absolute top-2 right-2 opacity-0 transition-opacity duration-200 group-hover:opacity-100 has-[[data-state=open]]:opacity-100 max-md:opacity-100" onClick={(e) => e.stopPropagation()}>
          <Menu
            align="end"
            trigger={
              <button className="clay-btn grid size-7 place-items-center rounded-lg text-fg max-md:size-8" aria-label="Menu">
                <MoreHorizontal className="size-4" />
              </button>
            }
          >
            {menu}
          </Menu>
        </div>
      )}
    </motion.div>
  )
}

/** Up to four song covers in a 2×2 (one fills the square; none = a gradient). */
export function Mosaic({ songs, seed, className, children }: { songs: Song[]; seed: string; className?: string; children?: ReactNode }): React.JSX.Element {
  const four = songs.slice(0, 4)
  return (
    <div className={cn('relative aspect-square w-full overflow-hidden bg-white/[0.04]', className)}>
      {four.length === 0 ? (
        <MeshArt seed={`cover:${seed}`} className="size-full" />
      ) : four.length < 4 ? (
        <SongArt song={four[0]} className="size-full" />
      ) : (
        <div className="grid size-full grid-cols-2 grid-rows-2">
          {four.map((s) => (
            <SongArt key={s.id} song={s} className="size-full" />
          ))}
        </div>
      )}
      <motion.div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/50 via-transparent to-transparent" variants={{ hover: { opacity: 0.6 } }} />
      {children}
    </div>
  )
}
