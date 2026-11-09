// While Strata loads its model (a minute or several: tens of GB into RAM, then the GPUs), a pop-out in the bottom-right
// stack (above the generation queue, below Now Playing) says which step it's at — a chat or story waiting for it isn't
// left wondering. At rest: the step and its progress; open: the steps still to come, Details (its settings page) and
// Hide (until the next load). Not on Strata's own settings page (it shows every step there).
import { useEffect, useLayoutEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { Check, Timer } from 'lucide-react'
import { STRATA_LOAD_STEPS, type StrataLoad } from '@shared/strata'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { ProgressBar, Spinner } from '@/components/ui/misc'
import { useStrata } from '@/stores/strata'
import { CARD_H, CardStack, stackHeight, StackCardBody, StackLink, type StackCard } from './card-stack'
import { POPOUT_GAP, usePopouts } from './popouts'

function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s} s`
}

function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [on])
  return now
}

/** The load, step by step (also Settings → Text engine → Strata): done steps with their time, the one running with what the engine says, the rest waiting. */
export function StrataLoadSteps({ load, compact }: { load: StrataLoad; compact?: boolean }): React.JSX.Element {
  const now = useNow(true)
  const at = STRATA_LOAD_STEPS.findIndex((s) => s.id === load.step)
  return (
    <div className={cn('space-y-1.5', compact && 'space-y-1')}>
      {STRATA_LOAD_STEPS.map((s, i) => {
        const done = load.done.find((d) => d.step === s.id)
        const current = i === at
        if (compact && !current && i !== at - 1 && i !== at + 1) return null
        return (
          <motion.div key={s.id} layout transition={spring} className={cn('flex items-start gap-2.5 text-[12px]', i > at && 'opacity-45')}>
            <span className="mt-[1px] grid size-4 shrink-0 place-items-center">
              {current ? <Spinner className="size-3.5" /> : done || i < at ? <Check className="size-3.5 text-success" /> : <span className="size-1.5 rounded-full bg-fg-3/60" />}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className={cn('font-medium', current ? 'text-fg' : 'text-fg-2')}>{s.label}</span>
                {done && <span className="text-[11px] text-fg-3 tabular-nums">{elapsed(done.ms)}</span>}
                {current && <span className="text-[11px] text-fg-3 tabular-nums">{elapsed(now - load.stepAt)}</span>}
              </div>
              {current && load.detail && <div className="mt-0.5 truncate text-[11.5px] text-fg-3">{load.detail}</div>}
              {current && load.progress !== undefined && (
                <div className="mt-1.5 flex items-center gap-2">
                  <ProgressBar value={load.progress} className="flex-1" />
                  <span className="text-[11px] text-fg-3 tabular-nums">{Math.round(load.progress * 100)}%</span>
                </div>
              )}
            </div>
          </motion.div>
        )
      })}
      {!compact && (
        <div className="flex items-center gap-1.5 pt-1 text-[11px] text-fg-3">
          <Timer className="size-3.5" /> {elapsed(now - load.startedAt)} so far{load.step === 'experts' ? ' — the PC can be slow while the experts are read into RAM' : ''}
        </div>
      )}
    </div>
  )
}

/** The pop-out (desktop, tablet and phone shells). */
export function StrataLoadingFloat({ phone }: { phone?: boolean }): React.JSX.Element | null {
  const s = useStrata()
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const [hidden, setHidden] = useState<number | null>(null)
  const [open, setOpen] = useState(false)
  const tray = usePopouts((x) => x.tray)
  const dock = usePopouts((x) => x.dock)
  const right = usePopouts((x) => x.right)
  const lift = usePopouts((x) => x.lift)
  const now = useNow(!!s?.load || !!s?.reading)
  const load = s?.load
  const reading = !load ? s?.reading : undefined
  const onPage = pathname.startsWith('/settings') && /part=strata/.test(search)
  // A long prompt (thousands of tokens still to read) shows too, once it has taken a moment.
  const left = reading ? reading.total - reading.cached : 0
  const readShown = !!reading && left > 3000 && now - reading.startedAt > 2500 && hidden !== reading.startedAt
  const show = ((!!load && hidden !== load.startedAt) || readShown) && !onPage
  const at = load ? Math.max(0, STRATA_LOAD_STEPS.findIndex((x) => x.id === load.step)) : 0
  const later = load ? STRATA_LOAD_STEPS.slice(at + 1, at + 4) : []
  const cardsN = 1 + later.length
  // Now Playing sits above this one.
  useLayoutEffect(() => {
    usePopouts.setState({ strata: show ? stackHeight(cardsN, open, true) : 0 })
  }, [show, cardsN, open])
  useEffect(() => () => usePopouts.setState({ strata: 0 }), [])
  if (!show) return null
  if (!load && reading) return <ReadingCard reading={reading} now={now} phone={phone} tray={tray} dock={dock} right={right} lift={lift} onHide={() => setHidden(reading.startedAt)} />
  if (!load) return null

  const step = STRATA_LOAD_STEPS[at]
  const overall = (at + (load.progress ?? 0.35)) / STRATA_LOAD_STEPS.length
  const cards: StackCard[] = [
    {
      key: 'now',
      onClick: () => setOpen((o) => !o),
      content: (
        <StackCardBody
          thumb={
            <div className="grid size-full place-items-center bg-grad">
              <Spinner tone="current" className="size-5 text-white" />
            </div>
          }
          caption={
            <span className="tabular-nums">
              Strata is loading · {at + 1}/{STRATA_LOAD_STEPS.length} · {elapsed(now - load.startedAt)}
            </span>
          }
          title={step.label}
          right={load.progress !== undefined ? <span className="shrink-0 text-[11px] text-fg-3 tabular-nums">{Math.round(load.progress * 100)}%</span> : undefined}
          bottom={<ProgressBar value={overall} className="absolute inset-x-3 bottom-1.5 h-[3px]" />}
        />
      )
    },
    ...later.map((x, i) => ({
      key: x.id,
      content: (
        <StackCardBody
          thumb={
            <div className="grid size-full place-items-center bg-black/30 text-[12px] font-semibold text-fg-3 tabular-nums">{at + i + 2}</div>
          }
          caption="Then"
          title={<span className="text-fg-2">{x.label}</span>}
        />
      )
    }))
  ]
  return (
    <motion.div
      data-popout="strata"
      className={cn('fixed z-40', phone ? 'inset-x-3' : 'right-[calc(var(--sar,0px)+16px)] w-[300px]')}
      style={phone ? { bottom: `calc(var(--tabbar, 64px) + var(--sab, 0px) + 10px)` } : { bottom: 'calc(var(--sab, 0px) + 16px)' }}
      initial={{ opacity: 0, y: 24, scale: 0.96 }}
      animate={{ opacity: 1, y: phone ? -dock : -(tray ? tray + POPOUT_GAP : 0) - lift, x: phone ? 0 : -right, scale: 1 }}
      exit={{ opacity: 0, y: 24, scale: 0.96 }}
      transition={spring}
      role="status"
      aria-label={`Strata is loading: ${step.label}`}
    >
      <CardStack
        label="Strata is loading"
        cards={cards}
        open={open}
        onOpenChange={setOpen}
        max={4}
        cardH={CARD_H}
        footer={
          <>
            <StackLink onClick={() => navigate('/settings?tab=engine&part=strata')}>Details</StackLink>
            <span className="size-0.5 rounded-full bg-fg-3/60" />
            <StackLink
              onClick={() => {
                setHidden(load.startedAt)
                setOpen(false)
              }}
            >
              Hide
            </StackLink>
          </>
        }
      />
    </motion.div>
  )
}

const k = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n))

/** Strata reading a long prompt: how far, of how much (what its cache held isn't read again). */
function ReadingCard({ reading, now, phone, tray, dock, right, lift, onHide }: { reading: import('@shared/strata').StrataReading; now: number; phone?: boolean; tray: number; dock: number; right: number; lift: number; onHide: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const todo = Math.max(1, reading.total - reading.cached)
  const done = Math.max(0, reading.done - reading.cached)
  const p = Math.min(1, done / todo)
  const cards: StackCard[] = [
    {
      key: 'reading',
      onClick: () => setOpen((o) => !o),
      content: (
        <StackCardBody
          thumb={
            <div className="grid size-full place-items-center bg-grad">
              <Spinner tone="current" className="size-5 text-white" />
            </div>
          }
          caption={
            <span className="tabular-nums">
              Strata · {reading.estimate ? `about ${k(todo)} tokens` : `${k(done)} of ${k(todo)} tokens`} · {elapsed(now - reading.startedAt)}
            </span>
          }
          title="Reading the conversation"
          right={reading.estimate ? undefined : <span className="shrink-0 text-[11px] text-fg-3 tabular-nums">{Math.round(p * 100)}%</span>}
          bottom={<ProgressBar value={reading.estimate ? undefined : p} className="absolute inset-x-3 bottom-1.5 h-[3px]" />}
        />
      )
    },
    {
      key: 'why',
      content: (
        <StackCardBody
          thumb={<div className="grid size-full place-items-center bg-black/30 text-[13px] font-semibold text-fg-3">i</div>}
          caption="A new conversation is read once"
          title={<span className="text-fg-2">{reading.cached ? `${k(reading.cached)} tokens came from its cache` : 'Its next turns start in seconds'}</span>}
        />
      )
    }
  ]
  return (
    <motion.div
      data-popout="strata"
      className={cn('fixed z-40', phone ? 'inset-x-3' : 'right-[calc(var(--sar,0px)+16px)] w-[300px]')}
      style={phone ? { bottom: `calc(var(--tabbar, 64px) + var(--sab, 0px) + 10px)` } : { bottom: 'calc(var(--sab, 0px) + 16px)' }}
      initial={{ opacity: 0, y: 24, scale: 0.96 }}
      animate={{ opacity: 1, y: phone ? -dock : -(tray ? tray + POPOUT_GAP : 0) - lift, x: phone ? 0 : -right, scale: 1 }}
      transition={spring}
      role="status"
      aria-label={`Strata is reading the conversation: ${Math.round(p * 100)}%`}
    >
      <CardStack
        label="Strata is reading"
        cards={cards}
        open={open}
        onOpenChange={setOpen}
        max={2}
        cardH={CARD_H}
        footer={
          <>
            <StackLink onClick={() => navigate('/settings?tab=engine&part=strata')}>Details</StackLink>
            <span className="size-0.5 rounded-full bg-fg-3/60" />
            <StackLink onClick={onHide}>Hide</StackLink>
          </>
        }
      />
    </motion.div>
  )
}
