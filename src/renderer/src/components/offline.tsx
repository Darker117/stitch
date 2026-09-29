// What pages show while the Stitch phone app runs without its PC (`lib/offline.ts`). Everything here
// renders nothing unless the phone set `offline`, so the desktop never sees it.
import { AnimatePresence, motion } from 'motion/react'
import { Download, Laptop, Smartphone } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { NEEDS_PC, useOffline } from '@/lib/offline'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/misc'

/** A small "Offline — using this phone" line for pages that keep working offline. */
export function OfflineNote({ className, children }: { className?: string; children?: React.ReactNode }): React.JSX.Element {
  const offline = useOffline((s) => s.offline)
  return (
    <AnimatePresence initial={false}>
      {offline && (
        <motion.div
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.3, ease }}
          className={cn('milled flex items-center gap-2 rounded-full py-1.5 pr-3 pl-2.5 text-[11.5px] font-medium text-fg-2', className)}
        >
          <Smartphone className="size-3.5 shrink-0 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
          <span className="min-w-0 truncate">{children ?? 'Offline — using this phone · syncs when your PC is back'}</span>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** Calm stand-in for a page (or part of one) that needs the PC. */
export function NeedsPc({ title, body, className }: { title?: string; body?: string; className?: string }): React.JSX.Element {
  return <EmptyState className={className} icon={<Laptop />} title={title ?? 'Needs your PC'} body={body ?? `${NEEDS_PC} Stories, characters and settings keep working on this phone meanwhile.`} />
}

/**
 * Where story text runs while offline: the on-device model, or a one-tap way to get one. Shown in the
 * story's model picker (and anywhere a model is chosen) only while the phone is offline.
 */
export function PhoneModelNote({ className }: { className?: string }): React.JSX.Element | null {
  const { offline, phoneModel, suggest, openModels } = useOffline()
  if (!offline) return null
  return (
    <div className={cn('flex items-start gap-2.5 rounded-xl border border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)] p-2.5', className)}>
      <span className="clay-pressed glow-accent grid size-7 shrink-0 place-items-center rounded-lg">
        <Smartphone className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        {phoneModel ? (
          <>
            <div className="text-[12.5px] font-semibold">On this phone · {phoneModel}</div>
            <div className="text-[11.5px] leading-snug text-fg-3">Your PC is away, so the story is written on this phone. It switches back when the PC is reachable.</div>
          </>
        ) : (
          <>
            <div className="text-[12.5px] font-semibold">No text model on this phone yet</div>
            <div className="text-[11.5px] leading-snug text-fg-3">Your PC is away. Download a small model to keep playing{suggest ? ` — ${suggest.name} (${suggest.size}) is a good start` : ''}.</div>
            {openModels && (
              <Button size="xs" variant="primary" className="mt-2" icon={<Download className="size-3" />} onClick={() => openModels('text')}>
                Get a model
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
