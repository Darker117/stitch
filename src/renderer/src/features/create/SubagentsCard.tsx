// The chat's subagent card (a `spawn_subagents` call): one row per subagent — status, model, steps, time, its report
// when done, Cancel while it works — and the memory plan above them ("2 running, 1 waiting for memory"). Live from
// `useSubagents`; after a restart the call's result (or the note it left) has the reports.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Check, ChevronDown, CircleSlash, Hourglass, Square } from 'lucide-react'
import type { SubagentBatchView, SubagentRun } from '@shared/subagents'
import type { ChatToolCall, ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Loader } from '@/components/ui/loader'
import { cancelSubagents, useSubagents } from '@/lib/agent/subagents'
import { batchIdOf } from '@/lib/agent/tools/subagents'

interface Row {
  id: string
  name: string
  status: SubagentRun['status']
  waitingFor?: SubagentRun['waitingFor']
  model?: string
  steps: number
  seconds?: number
  report?: string
  error?: string
}

function elapsed(s: number): string {
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

/** From the call's result (after a restart): `{ batch, plan, subagents: [...] }`. */
function fromResult(result?: string): { batch?: string; plan?: string; rows: Row[] } {
  try {
    const j = JSON.parse(result ?? '{}') as { batch?: string; plan?: string; subagents?: { name: string; status: Row['status']; model?: string; steps?: number; seconds?: number; report?: string; error?: string }[] }
    return { batch: j.batch, plan: j.plan, rows: (j.subagents ?? []).map((r, i) => ({ id: String(i), name: r.name, status: r.status, model: r.model, steps: r.steps ?? 0, seconds: r.seconds, report: r.report, error: r.error })) }
  } catch {
    return { rows: [] }
  }
}

function rowsOf(b: SubagentBatchView): Row[] {
  return b.runs.map((r) => ({ ...r, seconds: r.startedAt ? Math.max(0, Math.round(((r.endedAt ?? Date.now()) - r.startedAt) / 1000)) : undefined }))
}

/** "2 running, 1 waiting for memory, 3 done". */
function tally(rows: Row[], mode?: string): string {
  const n = (s: Row['status']): number => rows.filter((r) => r.status === s).length
  const waiting = rows.filter((r) => r.status === 'waiting')
  const parts = [
    n('running') && `${n('running')} running`,
    waiting.length && `${waiting.length} waiting ${mode === 'sequence' || waiting[0].waitingFor === 'turn' ? 'their turn' : 'for memory'}`,
    n('done') && `${n('done')} done`,
    n('error') && `${n('error')} failed`,
    n('cancelled') && `${n('cancelled')} cancelled`
  ].filter(Boolean)
  return parts.join(', ')
}

export function SubagentsPanel({ call, chatId }: { call: ChatToolCall; chatId?: ID }): React.JSX.Element | null {
  const saved = fromResult(call.result)
  const id = saved.batch ?? (chatId ? batchIdOf(chatId, call.id) : undefined)
  const live = useSubagents((s) => (id ? s.batches[id] : undefined))
  const [, tick] = useState(0)
  const running = !!live && !live.endedAt
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => tick((x) => x + 1), 1000)
    return () => clearInterval(t)
  }, [running])
  const rows = live ? rowsOf(live) : saved.rows
  const plan = live?.plan ?? saved.plan
  if (!rows.length && !plan) return null
  return (
    <div className="border-t border-line px-2 pt-2 pb-1.5">
      <div className="flex items-center gap-2 px-1.5 pb-1.5 text-[11.5px] text-fg-3">
        <span className="font-medium text-fg-2">{tally(rows, live?.mode) || `${rows.length} subagents`}</span>
        {live?.background && !live.endedAt && <span>· in the background</span>}
      </div>
      {plan && <div className="px-1.5 pb-2 text-[11px] leading-snug text-fg-3">{plan}</div>}
      <div className="flex flex-col gap-0.5">
        {rows.map((r) => (
          <SubagentRow key={r.id} row={r} onCancel={live && (r.status === 'running' || r.status === 'waiting') ? () => cancelSubagents(live.id, r.id) : undefined} />
        ))}
      </div>
    </div>
  )
}

function SubagentRow({ row, onCancel }: { row: Row; onCancel?: () => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const body = row.report ?? row.error
  const icon =
    row.status === 'running' ? (
      <Loader size={14} />
    ) : row.status === 'waiting' ? (
      <Hourglass className="size-3.5 text-fg-3" />
    ) : row.status === 'done' ? (
      <Check className="size-3.5 text-success" />
    ) : row.status === 'error' ? (
      <AlertTriangle className="size-3.5 text-danger" />
    ) : (
      <CircleSlash className="size-3.5 text-fg-3" />
    )
  return (
    <div className="rounded-lg">
      <div className="group/sa flex min-h-8 items-center gap-2 rounded-lg px-1.5 max-md:min-h-10">
        <span className="grid size-5 shrink-0 place-items-center">{icon}</span>
        <button type="button" disabled={!body} onClick={() => setOpen((o) => !o)} className={cn('flex min-w-0 flex-1 items-center gap-2 text-left', body && 'cursor-pointer')}>
          <span className={cn('min-w-0 truncate text-[12.5px]', row.status === 'cancelled' ? 'text-fg-3' : 'text-fg')}>{row.name}</span>
          {body && <ChevronDown className={cn('size-3 shrink-0 text-fg-3 transition-transform duration-200', open && 'rotate-180')} />}
        </button>
        <span className="shrink-0 truncate text-[11px] text-fg-3 tabular-nums max-md:hidden">
          {[row.model, row.steps ? `${row.steps} ${row.steps === 1 ? 'step' : 'steps'}` : '', row.seconds !== undefined ? elapsed(row.seconds) : ''].filter(Boolean).join(' · ')}
        </span>
        {onCancel && (
          <button type="button" onClick={onCancel} aria-label={`Cancel ${row.name}`} title="Cancel" className="clay-ghost grid size-6 shrink-0 place-items-center rounded-md text-fg-3 hover:text-fg max-md:size-8">
            <Square className="size-2.5 fill-current" />
          </button>
        )}
      </div>
      <AnimatePresence initial={false}>
        {open && body && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div className={cn('selectable mx-1.5 mb-1.5 ml-8 rounded-lg px-2.5 py-2 text-[12px] leading-relaxed whitespace-pre-wrap', row.error ? 'text-danger' : 'milled text-fg-2')}>{body}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
