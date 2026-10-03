// Files on their way to the PC (uploads) or onto this phone (downloads): a pill over the bottom of the screen, in
// the phone shell (above the tab bar) and the tablet shell.
import { AnimatePresence, motion } from 'motion/react'
import { ArrowDownToLine, ArrowUpFromLine } from 'lucide-react'
import { ProgressRing } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { useUploads } from '@mobile/bridge/system'

export function UploadPill({ bottom = 'bottom-[calc(var(--tabbar)+var(--sab)+24px)]' }: { bottom?: string }): React.JSX.Element {
  const active = useUploads((s) => s.active)
  const cur = active[0]
  return (
    <AnimatePresence>
      {cur && (
        <motion.div initial={{ y: 30, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 30, opacity: 0 }} transition={spring} className={cn('pointer-events-none fixed inset-x-0 z-[60] flex justify-center', bottom)}>
          <div className="glass-strong flex items-center gap-2.5 rounded-full py-2 pr-4 pl-2.5 text-[12px] font-medium shadow-[var(--shadow-pop)]">
            <ProgressRing value={cur.progress} size={20} />
            {cur.dir === 'down' ? (
              <ArrowDownToLine className="size-3.5 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
            ) : (
              <ArrowUpFromLine className="size-3.5 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
            )}
            <span className="max-w-[180px] truncate">{cur.dir === 'down' ? `Saving ${cur.name} to this phone` : `Sending ${cur.name} to your PC`}</span>
            {active.length > 1 && <span className="text-fg-3">+{active.length - 1}</span>}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
