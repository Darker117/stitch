// The chat's subagent card (a `spawn_subagents` call, or the note a background batch leaves): one row per subagent —
// status, model, steps, tokens, time, Cancel while it works — with its whole conversation hidden until its chevron
// reveals it (or "Show all"), and the memory plan above ("2 running, 1 waiting for memory"). Live from `useSubagents`;
// afterwards from what the call / note kept (`ChatToolCall.subagents`, `ChatMessage.subagents`).
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Check, ChevronDown, CircleSlash, Hourglass, Square } from 'lucide-react'
import { formatTokens } from '@shared/context'
import type { SubagentBatchView, SubagentRun } from '@shared/subagents'
import type { ChatToolCall, ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Loader } from '@/components/ui/loader'
import { cancelSubagents, useSubagents } from '@/lib/agent/subagents'
import { batchIdOf } from '@/lib/agent/tools/subagents'
import { TranscriptView } from './Transcript'

type Row = SubagentRun & { seconds?: number }

function elapsed(s: number): string {
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

/** From the call's result (older chats): `{ batch, plan, subagents: [...] }`. */
function fromResult(result?: string): { batch?: string; plan?: string; rows: Row[] } {
  try {
    const j = JSON.parse(result ?? '{}') as { batch?: string; plan?: string; subagents?: { name: string; status: Row['status']; model?: string; steps?: number; seconds?: number; report?: string; error?: string }[] }
    return { batch: j.batch, plan: j.plan, rows: (j.subagents ?? []).map((r, i) => ({ id: String(i), name: r.name, task: '', status: r.status, model: r.model, steps: r.steps ?? 0, seconds: r.seconds, report: r.report, error: r.error })) }
  } catch {
    return { rows: [] }
  }
}

const withTime = (runs: SubagentRun[]): Row[] => runs.map((r) => ({ ...r, seconds: r.startedAt ? Math.max(0, Math.round(((r.endedAt ?? Date.now()) - r.startedAt) / 1000)) : undefined }))

/** "2 running, 1 waiting for memory, 3 done". */
function tally(rows: Row[], mode?: string): string {
  const n = (s: Row['status']): number => rows.filter((r) => r.status === s).length
  const waiting = rows.filter((r) => r.status === 'waiting')
  return [
    n('running') && `${n('running')} running`,
    waiting.length && `${waiting.length} waiting ${mode === 'sequence' || waiting[0].waitingFor === 'turn' ? 'their turn' : 'for memory'}`,
    n('done') && `${n('done')} done`,
    n('error') && `${n('error')} failed`,
    n('cancelled') && `${n('cancelled')} cancelled`
  ]
    .filter(Boolean)
    .join(', ')
}

/** The rows of a batch — live, or as kept. */
export function SubagentsRows({ live, rows, plan, mode, background }: { live?: SubagentBatchView; rows: Row[]; plan?: string; mode?: string; background?: boolean }): React.JSX.Element | null {
  const [, tick] = useState(0)
  const [all, setAll] = useState<boolean | null>(null)
  const running = !!live && !live.endedAt
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => tick((x) => x + 1), 1000)
    return () => clearInterval(t)
  }, [running])
  if (!rows.length && !plan) return null
  const anyTranscript = rows.some((r) => r.transcript?.length || r.report || r.error)
  return (
    <div className="px-2 pt-2 pb-1.5">
      <div className="flex items-center gap-2 px-1.5 pb-1.5 text-[11.5px] text-fg-3">
        <span className="font-medium text-fg-2">{tally(rows, mode) || `${rows.length} subagents`}</span>
        {background && running && <span>· in the background</span>}
        <span className="flex-1" />
        {anyTranscript && (
          <button type="button" onClick={() => setAll((a) => !a)} className="clay-ghost rounded-md px-1.5 py-0.5 text-[11px] text-fg-3 hover:text-fg-2">
            {all ? 'Hide all' : 'Show all'}
          </button>
        )}
      </div>
      {plan && <div className="px-1.5 pb-2 text-[11px] leading-snug text-fg-3">{plan}</div>}
      <div className="flex flex-col gap-0.5">
        {rows.map((r) => (
          <SubagentRow key={r.id} row={r} force={all} onCancel={live && (r.status === 'running' || r.status === 'waiting') ? () => cancelSubagents(live.id, r.id) : undefined} />
        ))}
      </div>
    </div>
  )
}

/** The panel on a `spawn_subagents` tool card. */
export function SubagentsPanel({ call, chatId }: { call: ChatToolCall; chatId?: ID }): React.JSX.Element | null {
  const saved = fromResult(call.result)
  const id = saved.batch ?? (chatId ? batchIdOf(chatId, call.id) : undefined)
  const live = useSubagents((s) => (id ? s.batches[id] : undefined))
  const rows = live ? withTime(live.runs) : call.subagents?.length ? withTime(call.subagents) : saved.rows
  const body = <SubagentsRows live={live} rows={rows} plan={live?.plan ?? saved.plan} mode={live?.mode} background={live?.background} />
  return rows.length || saved.plan ? <div className="border-t border-line">{body}</div> : null
}

function SubagentRow({ row, onCancel, force }: { row: Row; onCancel?: () => void; force: boolean | null }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (force !== null) setOpen(force)
  }, [force])
  const items = row.transcript?.length ? row.transcript : row.report || row.error ? [{ role: 'assistant' as const, text: row.report ?? row.error ?? '' }] : []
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
  const meta = [row.model, row.steps ? `${row.steps} ${row.steps === 1 ? 'step' : 'steps'}` : '', row.usage ? `${formatTokens(row.usage.used)} tokens` : '', row.seconds !== undefined ? elapsed(row.seconds) : ''].filter(Boolean).join(' · ')
  return (
    <div className="rounded-lg">
      <div className="flex min-h-8 items-center gap-2 rounded-lg px-1.5 max-md:min-h-10">
        <span className="grid size-5 shrink-0 place-items-center">{icon}</span>
        <button type="button" disabled={!items.length} aria-expanded={open} onClick={() => setOpen((o) => !o)} className={cn('flex min-w-0 flex-1 items-center gap-2 text-left', items.length && 'cursor-pointer')}>
          <span className={cn('min-w-0 truncate text-[12.5px]', row.status === 'cancelled' ? 'text-fg-3' : 'text-fg')}>{row.name}</span>
          {items.length > 0 && <ChevronDown className={cn('size-3 shrink-0 text-fg-3 transition-transform duration-200', open && 'rotate-180')} />}
        </button>
        <span className="shrink-0 truncate text-[11px] text-fg-3 tabular-nums max-md:hidden">{meta}</span>
        {onCancel && (
          <button type="button" onClick={onCancel} aria-label={`Cancel ${row.name}`} title="Cancel" className="clay-ghost grid size-6 shrink-0 place-items-center rounded-md text-fg-3 hover:text-fg max-md:size-8">
            <Square className="size-2.5 fill-current" />
          </button>
        )}
      </div>
      <AnimatePresence initial={false}>
        {open && items.length > 0 && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div className="mx-1.5 mb-1.5 ml-8 max-md:ml-2">
              {meta && <div className="pb-1 text-[11px] text-fg-3 md:hidden">{meta}</div>}
              <TranscriptView items={items} className="milled" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
