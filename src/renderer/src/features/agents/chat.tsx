// What harness agents add to a chat transcript: their own tool calls (shell, files, web… with output, diffs and the
// places they touched), the agent's plan, permission prompts, the run's end, and an intro for an empty agent chat.
import { useEffect, useMemo, useState } from 'react'
import type { TranscriptItem } from '@shared/subagents'
import { TranscriptView } from '@/features/create/Transcript'
import { AnimatePresence, motion } from 'motion/react'
import {
  AlertTriangle,
  ArrowRightLeft,
  Brain,
  Check,
  ChevronDown,
  FilePen,
  FileText,
  FolderOpen,
  Globe,
  ListChecks,
  Search,
  ShieldQuestion,
  SquareTerminal,
  Trash2,
  Wrench,
  X
} from 'lucide-react'
import type { AgentPermissionOption, AgentPermissionRequest, AgentPlanEntry, AgentToolKind, HarnessToolInfo } from '@shared/agents'
import type { ChatToolCall, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Badge, ProgressBar, Spinner } from '@/components/ui/misc'
import { answerPermission, useAgent } from '@/stores/agents'
import { useDoc } from '@/stores/db'
import { AgentGlyph, EngineLine } from './parts'

// ─── Tool calls ──────────────────────────────────────────────────────────────

const KIND: Record<AgentToolKind, { icon: React.ReactNode; label: string }> = {
  read: { icon: <FileText />, label: 'Read' },
  edit: { icon: <FilePen />, label: 'Edit' },
  delete: { icon: <Trash2 />, label: 'Delete' },
  move: { icon: <ArrowRightLeft />, label: 'Move' },
  search: { icon: <Search />, label: 'Search' },
  execute: { icon: <SquareTerminal />, label: 'Command' },
  think: { icon: <Brain />, label: 'Think' },
  fetch: { icon: <Globe />, label: 'Web' },
  switch_mode: { icon: <ArrowRightLeft />, label: 'Mode' },
  other: { icon: <Wrench />, label: 'Tool' }
}

interface DiffRow {
  t: ' ' | '+' | '-' | 'gap'
  text: string
  /** Old / new line number. */
  n?: number
  gap?: number
}

const lines = (s: string | undefined): string[] => (s ? s.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : [])

/** Line diff: common head / tail trimmed, LCS on the rest (a plain replace past ~400×400 changed lines). */
function lineDiff(oldText: string | undefined, newText: string): { rows: DiffRow[]; add: number; del: number } {
  const a = lines(oldText)
  const b = lines(newText)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const am = a.slice(pre, a.length - suf)
  const bm = b.slice(pre, b.length - suf)
  const mid: { t: ' ' | '+' | '-'; text: string }[] = []
  if (am.length * bm.length <= 160_000) {
    const n = am.length
    const m = bm.length
    const L = new Int32Array((n + 1) * (m + 1))
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) L[i * (m + 1) + j] = am[i] === bm[j] ? L[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(L[(i + 1) * (m + 1) + j], L[i * (m + 1) + j + 1])
    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) {
        mid.push({ t: ' ', text: am[i] })
        i++
        j++
      } else if (j < m && (i >= n || L[i * (m + 1) + j + 1] >= L[(i + 1) * (m + 1) + j])) mid.push({ t: '+', text: bm[j++] })
      else mid.push({ t: '-', text: am[i++] })
    }
  } else {
    for (const t of am) mid.push({ t: '-', text: t })
    for (const t of bm) mid.push({ t: '+', text: t })
  }
  const all = [...a.slice(0, pre).map((text) => ({ t: ' ' as const, text })), ...mid, ...a.slice(a.length - suf).map((text) => ({ t: ' ' as const, text }))]
  // Numbers, then only changes with two lines of context around them.
  let na = 0
  let nb = 0
  const numbered = all.map((r) => (r.t === '-' ? { ...r, n: ++na } : r.t === '+' ? { ...r, n: ++nb } : (na++, { ...r, n: ++nb })))
  const keep = numbered.map(() => false)
  numbered.forEach((r, i) => {
    if (r.t !== ' ') for (let k = Math.max(0, i - 2); k <= Math.min(numbered.length - 1, i + 2); k++) keep[k] = true
  })
  const rows: DiffRow[] = []
  let gap = 0
  numbered.forEach((r, i) => {
    if (keep[i]) {
      if (gap) rows.push({ t: 'gap', text: '', gap })
      gap = 0
      rows.push(r)
    } else gap++
  })
  if (gap && rows.length) rows.push({ t: 'gap', text: '', gap })
  return { rows, add: mid.filter((r) => r.t === '+').length, del: mid.filter((r) => r.t === '-').length }
}

const MAX_ROWS = 400

function DiffView({ path, rows }: { path: string; rows: DiffRow[] }): React.JSX.Element {
  const shown = rows.slice(0, MAX_ROWS)
  return (
    <div className="milled overflow-hidden rounded-xl">
      <div className="truncate border-b border-line px-3 py-1.5 font-mono text-[11px] text-fg-2" title={path}>
        {path}
      </div>
      <div className="max-h-80 overflow-auto">
        <div className="min-w-max py-1 font-mono text-[11.5px] leading-[1.6]">
          {shown.map((r, i) =>
            r.t === 'gap' ? (
              <div key={i} className="px-3 py-0.5 text-[10.5px] text-fg-3/80 select-none">
                ⋯ {r.gap} unchanged {r.gap === 1 ? 'line' : 'lines'}
              </div>
            ) : (
              <div
                key={i}
                className={cn(
                  'flex',
                  r.t === '+' && 'bg-[color-mix(in_oklab,var(--success)_11%,transparent)]',
                  r.t === '-' && 'bg-[color-mix(in_oklab,var(--danger)_11%,transparent)]'
                )}
              >
                <span className="w-10 shrink-0 pr-2 text-right text-fg-3/60 select-none">{r.n}</span>
                <span className={cn('w-4 shrink-0 select-none', r.t === '+' ? 'text-success' : r.t === '-' ? 'text-danger' : '')}>{r.t === '+' ? '+' : r.t === '-' ? '−' : ''}</span>
                <span className={cn('pr-4 whitespace-pre', r.t === ' ' ? 'text-fg-3' : 'text-fg')}>{r.text || ' '}</span>
              </div>
            )
          )}
          {rows.length > MAX_ROWS && <div className="px-3 py-1 text-[10.5px] text-fg-3">… {rows.length - MAX_ROWS} more lines</div>}
        </div>
      </div>
    </div>
  )
}

const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p
const isAbs = (p: string): boolean => /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(p)

/** A harness's own tool call (`ChatToolCall.harness`): title, kind, status, and a collapsible body. */
/** Helper agents dsh runs (their conversation comes from dsh's session logs, `agents:subagentLog`). */
const HELPER_TOOLS = new Set(['subagent', 'subagent_fork'])

/** A DeepSeek Harness helper agent's whole conversation (hidden until the card opens). */
function HelperConversation({ chatId, call, running }: { chatId: ID; call: ChatToolCall; running: boolean }): React.JSX.Element {
  const [items, setItems] = useState<TranscriptItem[] | null | undefined>(undefined)
  const prompt = typeof call.args.prompt === 'string' ? call.args.prompt : undefined
  const description = typeof call.args.description === 'string' ? call.args.description : undefined
  useEffect(() => {
    let live = true
    const load = (): void => void invoke('agents:subagentLog', chatId, { prompt, description }).then((r) => live && setItems(r)).catch(() => live && setItems(null))
    load()
    // While it works, its log grows.
    const t = running ? setInterval(load, 3000) : undefined
    return () => {
      live = false
      if (t) clearInterval(t)
    }
  }, [chatId, prompt, description, running])
  if (items === undefined) return <div className="px-1 text-[11.5px] text-fg-3">Reading its conversation…</div>
  if (!items) return <div className="px-1 text-[11.5px] text-fg-3">Its conversation isn’t available (DeepSeek Harness keeps it in its own session logs).</div>
  return <TranscriptView items={items} className="milled" />
}

export function HarnessToolCard({ call, chatId }: { call: ChatToolCall; chatId?: ID }): React.JSX.Element {
  const info = call.harness as HarnessToolInfo
  const helper = !!chatId && HELPER_TOOLS.has(info.tool ?? '')
  const kind = KIND[info.kind] ?? KIND.other
  const [open, setOpen] = useState(call.status === 'error')
  const diffs = useMemo(() => (info.diffs ?? []).map((d) => ({ path: d.path, ...lineDiff(d.oldText, d.newText) })), [info.diffs])
  const add = diffs.reduce((n, d) => n + d.add, 0)
  const del = diffs.reduce((n, d) => n + d.del, 0)
  const output = info.output?.trim()
  const locations = info.locations ?? []
  const hasBody = helper || !!(output || diffs.length || locations.length || (call.status === 'error' && call.result))
  const running = call.status === 'running' || call.status === 'pending' || call.status === 'approved'
  const paths = diffs.length ? diffs.map((d) => d.path) : locations.map((l) => (l.line ? `${l.path}:${l.line}` : l.path))
  const sub = paths.length ? `${baseName(paths[0])}${paths.length > 1 ? ` +${paths.length - 1} more` : ''}` : kind.label
  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline overflow-hidden rounded-2xl">
      <button
        onClick={() => hasBody && setOpen((o) => !o)}
        aria-expanded={hasBody ? open : undefined}
        className={cn('flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left max-md:px-3', hasBody ? 'cursor-pointer' : 'cursor-default')}
      >
        <span
          className={cn(
            'clay grid size-7 shrink-0 place-items-center rounded-lg transition-[color,filter] duration-200 [&>svg]:size-3.5',
            call.status === 'error' ? 'clay-danger text-danger' : running ? 'glow-accent' : 'text-fg-2'
          )}
        >
          {kind.icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[12.5px] font-medium">
            <span className="min-w-0 truncate">{info.title || kind.label}</span>
            {running && <Spinner className="size-3 shrink-0 text-fg-3" />}
            {call.status === 'done' && <Check className="size-3.5 shrink-0 text-success" />}
            {call.status === 'rejected' && <span className="shrink-0 text-[11px] font-normal text-fg-3">not allowed</span>}
          </div>
          <div className="truncate text-[11.5px] text-fg-3" title={paths.join('\n') || undefined}>
            {sub}
          </div>
        </div>
        {(add > 0 || del > 0) && (
          <span className="shrink-0 font-mono text-[11px] tabular-nums">
            <span className="text-success">+{add}</span> <span className="text-danger">−{del}</span>
          </span>
        )}
        {hasBody && <ChevronDown className={cn('size-3.5 shrink-0 text-fg-3 transition-transform duration-300', open && 'rotate-180')} />}
      </button>
      <AnimatePresence initial={false}>
        {open && hasBody && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
            <div className="flex flex-col gap-2.5 border-t border-line p-2.5">
              {locations.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {locations.slice(0, 12).map((l, i) => (
                    <button
                      key={i}
                      disabled={isPhone || !isAbs(l.path)}
                      onClick={() => void invoke('sys:showInFolder', l.path).catch(() => {})}
                      title={isPhone ? l.path : `Show ${l.path} in Explorer`}
                      className={cn(
                        'inline-flex h-6 max-w-full items-center gap-1 rounded-md px-2 font-mono text-[10.5px] text-fg-2',
                        isPhone || !isAbs(l.path) ? 'milled' : 'clay-btn hover:text-fg'
                      )}
                    >
                      <span className="truncate">
                        {baseName(l.path)}
                        {l.line ? `:${l.line}` : ''}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {diffs.map((d, i) => (
                <DiffView key={i} path={d.path} rows={d.rows} />
              ))}
              {output && (
                <pre className="selectable milled max-h-72 overflow-auto rounded-xl px-3 py-2.5 font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap text-fg-2">{output}</pre>
              )}
              {call.status === 'error' && call.result && !output && <div className="px-1 text-[11.5px] text-danger">{call.result}</div>}
              {helper && chatId && <HelperConversation chatId={chatId} call={call} running={running} />}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

// ─── Plan ────────────────────────────────────────────────────────────────────

function StepMark({ status, live }: { status: AgentPlanEntry['status']; live?: boolean }): React.JSX.Element {
  return (
    <span className="milled mt-[1px] grid size-4 shrink-0 place-items-center rounded-full">
      {status === 'completed' && <Check className="size-2.5 text-accent drop-shadow-[0_0_4px_var(--glow)]" strokeWidth={3.5} />}
      {status === 'in_progress' && (
        <motion.span
          className="size-2 rounded-full bg-[image:var(--orb)] shadow-[0_0_8px_var(--glow)]"
          animate={live ? { opacity: [0.45, 1, 0.45], scale: [0.8, 1, 0.8] } : undefined}
          transition={live ? { duration: 1.6, repeat: Infinity, ease: 'easeInOut' } : undefined}
        />
      )}
    </span>
  )
}

export function PlanCard({ entries, live }: { entries: AgentPlanEntry[]; live?: boolean }): React.JSX.Element {
  const done = entries.filter((e) => e.status === 'completed').length
  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline rounded-2xl px-3.5 py-3 max-md:px-3">
      <div className="flex items-center gap-2">
        <span className="glow-accent grid place-items-center [&>svg]:size-3.5">
          <ListChecks />
        </span>
        <span className="label-caps">Plan</span>
        <span className="text-[11px] text-fg-3 tabular-nums">
          {done} of {entries.length}
        </span>
        <span className="flex-1" />
        <ProgressBar value={entries.length ? done / entries.length : 0} className="w-20" />
      </div>
      <ol className="mt-2.5 flex flex-col gap-1.5">
        {entries.map((e, i) => (
          <li key={i} className="flex items-start gap-2.5 text-[12.5px] leading-snug">
            <StepMark status={e.status} live={live} />
            <span className={cn('min-w-0 flex-1', e.status === 'completed' ? 'text-fg-3 line-through decoration-fg-3/40' : e.status === 'in_progress' ? 'font-medium text-fg' : 'text-fg-2')}>{e.content}</span>
            {e.priority === 'high' && e.status !== 'completed' && <Badge tone="warning">high</Badge>}
          </li>
        ))}
      </ol>
    </motion.div>
  )
}

// ─── Permission prompts ──────────────────────────────────────────────────────

const OPTION_ORDER: Record<AgentPermissionOption['kind'], number> = { allow_once: 0, allow_always: 1, reject_once: 2, reject_always: 3 }

export function PermissionCard({ chatId, request }: { chatId: ID; request: AgentPermissionRequest }): React.JSX.Element {
  const [busy, setBusy] = useState<string | null>(null)
  const options = [...request.options].sort((a, b) => OPTION_ORDER[a.kind] - OPTION_ORDER[b.kind])
  const kind = request.kind ? KIND[request.kind] : undefined
  const answer = async (optionId: string | null): Promise<void> => {
    setBusy(optionId ?? 'dismiss')
    await answerPermission(chatId, request.requestId, optionId)
    setBusy(null)
  }
  return (
    <motion.div
      layout
      // Agents operating the screen (ui_act) never answer a harness's permission prompt — the user does.
      data-agent-block="approval"
      initial={{ opacity: 0, y: 10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.98 }}
      transition={spring}
      className="glass-strong ml-[42px] overflow-hidden rounded-2xl shadow-[0_0_32px_-14px_var(--glow)] outline-1 -outline-offset-1 outline-[color-mix(in_oklab,var(--accent)_45%,transparent)] outline-solid max-md:ml-10"
    >
      <div className="flex items-start gap-2.5 px-3.5 pt-3 max-md:px-3">
        <span className="clay-pressed glow-accent grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5">{kind?.icon ?? <ShieldQuestion />}</span>
        <div className="min-w-0 flex-1">
          <div className="label-caps text-accent!">Allow this?</div>
          <div className="mt-0.5 text-[13px] leading-snug font-medium break-words">{request.title}</div>
          {request.reason && <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">{request.reason}</div>}
        </div>
      </div>
      {request.detail && <pre className="selectable milled mx-3.5 mt-2.5 max-h-44 overflow-auto rounded-xl px-3 py-2 font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap text-fg-2 max-md:mx-3">{request.detail}</pre>}
      <div className="flex flex-wrap items-center gap-2 px-3.5 py-3 max-md:px-3">
        {options.map((o) => (
          <Button
            key={o.optionId}
            size="sm"
            variant={o.kind === 'allow_once' ? 'primary' : o.kind === 'allow_always' ? 'secondary' : 'ghost'}
            icon={o.kind.startsWith('allow') ? <Check className="size-3.5" /> : <X className="size-3.5" />}
            loading={busy === o.optionId}
            disabled={!!busy}
            onClick={() => void answer(o.optionId)}
            className="max-md:h-10 max-md:flex-1 max-md:rounded-xl"
          >
            {o.name}
          </Button>
        ))}
        {!options.length && (
          <Button size="sm" variant="ghost" onClick={() => void answer(null)} loading={busy === 'dismiss'}>
            Dismiss
          </Button>
        )}
      </div>
    </motion.div>
  )
}

// ─── Run end, intro ──────────────────────────────────────────────────────────

const STOP_NOTE: Record<string, string> = {
  max_tokens: 'Stopped: the reply reached its length limit.',
  max_turn_requests: 'Stopped: it reached its step limit for one turn — say “go on” to continue.',
  refusal: 'The model declined to go on.'
}

export function RunEnd({ error, stopReason }: { error?: string; stopReason?: string }): React.JSX.Element | null {
  if (error)
    return (
      <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="ml-[42px] flex items-start gap-2.5 rounded-2xl border border-[color-mix(in_oklab,var(--danger)_30%,transparent)] bg-[color-mix(in_oklab,var(--danger)_8%,transparent)] px-3.5 py-2.5 max-md:ml-10">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-danger" />
        <div className="min-w-0">
          <div className="text-[12.5px] font-medium text-danger">The agent stopped</div>
          <div className="selectable mt-0.5 text-[12px] leading-snug break-words text-fg-2">{error}</div>
        </div>
      </motion.div>
    )
  const note = stopReason ? STOP_NOTE[stopReason] : undefined
  return note ? <div className="pl-[42px] text-[11.5px] text-fg-3 max-md:pl-10">{note}</div> : null
}

/** An agent chat before its first message: who you're talking to and where it works. */
export function AgentIntro({ chatId }: { chatId: ID }): React.JSX.Element | null {
  const chat = useDoc('chats', chatId)
  const agent = useAgent(chat?.agent?.agentId)
  const ws = useDoc('workspaces', chat?.agent?.workspaceId)
  if (!chat || (!chat.agent && !ws)) return null
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5, ease }} className="flex flex-col items-center py-14 text-center max-md:py-10">
      <AgentGlyph agent={agent} size="lg" />
      <div className="display mt-3 text-[20px]">{agent.name}</div>
      {agent.description && <p className="mt-1 max-w-sm text-[12.5px] leading-snug text-fg-3">{agent.description}</p>}
      <EngineLine agent={agent} className="mt-2 justify-center" />
      {ws && (
        <span className="milled mt-3 inline-flex h-6.5 max-w-full items-center gap-1.5 rounded-full px-2.5 text-[11.5px] text-fg-2 [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-fg-3">
          <FolderOpen /> <span className="truncate">Working in {ws.name}</span>
        </span>
      )}
    </motion.div>
  )
}
