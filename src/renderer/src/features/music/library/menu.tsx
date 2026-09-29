// Submenus (Remix ▸, Edit ▸, Share ▸…) in the look of components/ui/overlay's Menu.
import type { ReactNode } from 'react'
import { motion } from 'motion/react'
import { DropdownMenu as M } from 'radix-ui'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { springSoft } from '@/lib/motion'

export function MenuSub({ icon, label, children, disabled, className }: { icon?: ReactNode; label: ReactNode; children: ReactNode; disabled?: boolean; className?: string }): React.JSX.Element {
  return (
    <M.Sub>
      <M.SubTrigger
        disabled={disabled}
        className="flex h-8.5 cursor-default items-center gap-2.5 rounded-lg px-2.5 text-[12.5px] text-fg outline-none transition-colors data-[disabled]:opacity-40 data-[highlighted]:bg-white/[0.08] data-[state=open]:bg-white/[0.08]"
      >
        {icon && <span className="grid size-4 place-items-center text-fg-2 [&>svg]:size-3.5">{icon}</span>}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ChevronRight className="size-3.5 text-fg-3" />
      </M.SubTrigger>
      <M.Portal>
        <M.SubContent sideOffset={6} alignOffset={-5} collisionPadding={12} className="z-50 outline-none">
          <motion.div
            initial={{ opacity: 0, scale: 0.97, x: -4 }}
            animate={{ opacity: 1, scale: 1, x: 0 }}
            transition={springSoft}
            className={cn('glass-strong max-h-[min(70vh,var(--radix-dropdown-menu-content-available-height))] max-w-[calc(100vw-24px)] min-w-[200px] overflow-y-auto rounded-xl p-1 shadow-[var(--shadow-pop)]', className)}
            style={{ transformOrigin: 'var(--radix-dropdown-menu-content-transform-origin)' }}
          >
            {children}
          </motion.div>
        </M.SubContent>
      </M.Portal>
    </M.Sub>
  )
}

/** A quiet line inside a menu (empty lists, hints). */
export function MenuNote({ children }: { children: ReactNode }): React.JSX.Element {
  return <div className="px-2.5 py-2 text-[11.5px] leading-snug text-fg-3">{children}</div>
}
