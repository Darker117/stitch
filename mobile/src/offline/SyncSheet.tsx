// Back online: which version of each story to keep. One row per item that differs — its title, when each side
// last changed and a line of its newest passage on each side — with a choice per row (conflicts must be
// decided), "All from this phone" / "All from the PC", and "Later" (the PC pill offers it again).
import { useId } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, BookOpen, Check, Code2, Laptop, MessageSquare, RefreshCw, ScanFace, ScrollText, Smartphone } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge, Loader } from '@/components/ui/misc'
import { LiquidGroup } from '@/components/ui/liquid'
import { cn, timeAgo } from '@/lib/utils'
import { rise, spring, stagger } from '@/lib/motion'
import { Sheet } from '@mobile/shell/Sheet'
import { tap } from '@mobile/shell/haptics'
import { useOfflineMode } from './state'
import { applyChoices, choose, chooseAll, later, useSync, type SyncChoice, type SyncItem, type SyncKind } from './sync'
import { KIND_LABEL, type WritableCol } from './util'

const ICON: Record<WritableCol, React.ReactNode> = {
  adventures: <BookOpen />,
  scenarios: <ScrollText />,
  characters: <ScanFace />,
  chats: <MessageSquare />,
  scripts: <Code2 />
}

const BADGE: Record<SyncKind, { label: string; tone: 'default' | 'accent' | 'warning' | 'danger' | 'outline' }> = {
  both: { label: 'Changed on both', tone: 'warning' },
  'deleted-pc': { label: 'Deleted on PC', tone: 'danger' },
  'deleted-phone': { label: 'Deleted on this phone', tone: 'danger' },
  phone: { label: 'Changed on this phone', tone: 'accent' },
  new: { label: 'New on this phone', tone: 'accent' },
  pc: { label: 'Changed on PC', tone: 'outline' }
}

/** The choices a row offers, in its own words. */
function options(i: SyncItem): { value: SyncChoice; label: string }[] {
  switch (i.kind) {
    case 'deleted-phone':
      return [
        { value: 'phone', label: 'Delete on PC' },
        { value: 'pc', label: 'Keep it' }
      ]
    case 'deleted-pc':
      return [
        { value: 'phone', label: 'Restore phone’s' },
        { value: 'pc', label: 'Leave deleted' }
      ]
    case 'new':
      return [
        { value: 'phone', label: 'Add to PC' },
        { value: 'pc', label: 'Discard' }
      ]
    default:
      return [
        { value: 'phone', label: 'This phone’s' },
        { value: 'pc', label: 'The PC’s' },
        { value: 'both', label: 'Keep both' }
      ]
  }
}

function Choice({ item, disabled }: { item: SyncItem; disabled: boolean }): React.JSX.Element {
  const opts = options(item)
  return (
    <LiquidGroup
      active={item.choice}
      round={8}
      surface="clay"
      lift
      deps={[opts.length]}
      className={cn(
        'milled grid gap-1 rounded-xl p-1 transition-shadow duration-300',
        opts.length === 3 ? 'grid-cols-3' : 'grid-cols-2',
        !item.choice && item.ask && 'shadow-[var(--milled-shadow),0_0_0_1px_color-mix(in_oklab,var(--warning)_45%,transparent)]'
      )}
    >
      {opts.map((o) => {
        const on = item.choice === o.value
        return (
          <button
            key={o.value}
            data-liquid={o.value}
            disabled={disabled}
            onClick={() => {
              tap()
              choose(item.key, o.value)
            }}
            className={cn('relative h-8 rounded-lg px-1.5 text-[11.5px] font-semibold transition-[color,text-shadow] duration-200 disabled:opacity-60', on ? 'glow-accent' : 'text-fg-2 active:text-fg')}
          >
            <span className="relative truncate">{o.label}</span>
          </button>
        )
      })}
    </LiquidGroup>
  )
}

function Side({ icon, label, at, preview, missing }: { icon: React.ReactNode; label: string; at: number; preview: string; missing?: string }): React.JSX.Element {
  return (
    <div className="milled min-w-0 rounded-xl px-2.5 py-2">
      <div className="flex items-center gap-1.5 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase [&>svg]:size-3">
        {icon}
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-0.5 text-[11.5px] font-medium text-fg-2">{missing ?? (at ? timeAgo(at) : '—')}</div>
      {preview && !missing && <p className="mt-1 line-clamp-2 font-serif text-[12px] leading-snug text-fg-2">{preview}</p>}
    </div>
  )
}

function Row({ item, busy }: { item: SyncItem; busy: boolean }): React.JSX.Element {
  const badge = BADGE[item.kind]
  const phoneMissing = item.kind === 'deleted-phone' ? 'Deleted here' : undefined
  const pcMissing = item.kind === 'deleted-pc' ? 'Deleted on the PC' : item.kind === 'new' ? 'Not on the PC' : undefined
  return (
    <motion.div variants={rise} layout className={cn('rounded-2xl border p-3', item.status === 'error' ? 'border-danger/30 bg-danger/[0.05]' : 'border-line bg-white/[0.03]')}>
      <div className="flex items-center gap-2.5">
        <span className="clay grid size-8 shrink-0 place-items-center rounded-xl text-fg-2 [&>svg]:size-4">{ICON[item.col]}</span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] font-semibold">{item.title}</div>
          <div className="mt-0.5 flex items-center gap-1.5">
            <span className="text-[11px] text-fg-3">{KIND_LABEL[item.col]}</span>
            <Badge tone={badge.tone}>
              {item.kind === 'both' && <AlertTriangle className="size-3" />}
              {badge.label}
            </Badge>
          </div>
        </div>
        <AnimatePresence mode="wait" initial={false}>
          {item.status === 'working' ? (
            <motion.span key="w" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              <Loader size={18} label="Syncing" />
            </motion.span>
          ) : item.status === 'done' ? (
            <motion.span key="d" initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring} className="grid size-6 place-items-center rounded-full bg-success/15 text-success drop-shadow-[0_0_5px_color-mix(in_oklab,var(--success)_55%,transparent)]">
              <Check className="size-3.5" />
            </motion.span>
          ) : null}
        </AnimatePresence>
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-2">
        <Side icon={<Smartphone />} label="This phone" at={item.phone.at} preview={item.phone.preview} missing={phoneMissing} />
        <Side icon={<Laptop />} label="Your PC" at={item.pc.at} preview={item.pc.preview} missing={pcMissing} />
      </div>
      {item.status !== 'done' && (
        <div className="mt-2.5">
          <Choice item={item} disabled={busy} />
        </div>
      )}
      {(item.note || (item.ask && !item.choice)) && (
        <div className={cn('mt-2 text-[11.5px] leading-snug', item.status === 'error' ? 'text-danger' : item.ask && !item.choice ? 'text-warning' : 'text-fg-3')}>
          {item.note ?? (item.kind === 'both' ? 'Both sides changed — pick one, or keep both (the phone’s is saved as a copy).' : 'Choose what happens to it.')}
        </div>
      )}
    </motion.div>
  )
}

export function SyncSheet(): React.JSX.Element {
  const open = useOfflineMode((s) => s.sheet)
  const phase = useOfflineMode((s) => s.sync)
  const items = useSync((s) => s.items)
  const busy = phase === 'applying'
  const todo = items.filter((i) => i.status !== 'done')
  const undecided = todo.filter((i) => i.ask && !i.choice).length
  const fromPhone = items.filter((i) => i.kind !== 'pc').length
  const conflicts = items.filter((i) => i.kind === 'both' || i.kind === 'deleted-pc').length
  return (
    <Sheet open={open} onClose={() => (busy ? undefined : void later())} full={items.length > 2}>
      <div className="flex min-h-full flex-col">
        <div className="px-5 pt-1 pb-3">
          <div className="flex items-center gap-3">
            <div className="clay-pressed glow-accent grid size-11 shrink-0 place-items-center rounded-2xl">
              <RefreshCw className="size-5" />
            </div>
            <div className="min-w-0">
              <div className="text-[16px] font-semibold">Your PC is back</div>
              <div className="text-[12px] leading-snug text-fg-3">
                {fromPhone} change{fromPhone === 1 ? '' : 's'} from this phone{conflicts ? ` · ${conflicts} changed on both` : ''}. Choose which version to keep.
              </div>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Button size="sm" variant="secondary" disabled={busy} icon={<Smartphone className="size-3.5" />} onClick={() => chooseAll('phone')} className="h-9 rounded-xl">
              All from this phone
            </Button>
            <Button size="sm" variant="secondary" disabled={busy} icon={<Laptop className="size-3.5" />} onClick={() => chooseAll('pc')} className="h-9 rounded-xl">
              All from the PC
            </Button>
          </div>
        </div>
        <motion.div variants={stagger(0.04, 0.05)} initial="initial" animate="animate" className="flex flex-1 flex-col gap-2.5 px-4 pb-4">
          {items.map((i) => (
            <Row key={i.key} item={i} busy={busy} />
          ))}
        </motion.div>
        <div className="glass-strong sticky bottom-0 flex items-center gap-2 border-t border-line px-4 py-3">
          <Button variant="ghost" disabled={busy} onClick={() => void later()} className="h-11 rounded-xl px-4">
            Later
          </Button>
          <Button variant="primary" size="lg" className="flex-1 rounded-xl" disabled={busy || undecided > 0 || !todo.length} loading={busy} icon={busy ? undefined : <Check className="size-4" />} onClick={() => void applyChoices()}>
            {busy ? 'Syncing…' : undecided ? `Choose for ${undecided} more` : `Sync ${todo.length} item${todo.length === 1 ? '' : 's'}`}
          </Button>
        </div>
      </div>
    </Sheet>
  )
}
