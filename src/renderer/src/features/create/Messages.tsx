// Chat transcript: markdown replies, attachments and live tool cards. Each assistant turn's work (thinking, what it
// said along the way, every action) folds into one line above its answer — open it to see each action's input and result.
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, AudioLines, BookOpen, Brain, Check, ChevronDown, Clapperboard, FileText, GitFork, Globe, ImageIcon, ListChecks, Mic2, Minimize2, PenLine, Puzzle, ScanFace, Users, Workflow, Wrench, X } from 'lucide-react'
import { useNavigate } from 'react-router'
import type { ChatMessage, ChatToolCall, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { searchSources } from '@/lib/web'
import { skillCallMeta } from '@/lib/skills-tools'
import { appTool, useCatalogue } from '@/lib/agent/registry'
import { ease, spring } from '@/lib/motion'
import { AssetLightbox, AssetThumb } from '@/components/media'
import { NsfwJobImg } from '@/components/nsfw'
import { Button } from '@/components/ui/button'
import { ProgressBar, Spinner } from '@/components/ui/misc'
import { Loader } from '@/components/ui/loader'
import { Orb } from '@/components/ui/orb'
import { loadCollection, useDbSelect, useDocs } from '@/stores/db'
import { useGen } from '@/stores/gen'
import type { AgentPlanEntry } from '@shared/agents'
import { useAgents, withLive } from '@/stores/agents'
import { AgentIntro, HarnessToolCard, PermissionCard, PlanCard, RunEnd } from '@/features/agents/chat'
import { SubagentsPanel, SubagentsRows } from './SubagentsCard'
import { isWorkflowRun, workflowCallMeta, WorkflowCallCard, WorkflowNoteCard } from './WorkflowCard'
import { QuestionCard } from './QuestionCard'
import { CutOffNote } from './CutOffNote'
import { formatTokens } from '@shared/context'

const TOOL_META: Record<string, { label: string; icon: React.ReactNode }> = {
  generate_image: { label: 'Generating image', icon: <ImageIcon /> },
  edit_image: { label: 'Editing image', icon: <PenLine /> },
  generate_video: { label: 'Generating video', icon: <Clapperboard /> },
  generate_audio: { label: 'Generating audio', icon: <AudioLines /> },
  speak: { label: 'Voicing line', icon: <Mic2 /> },
  list_characters: { label: 'Checking characters', icon: <Users /> },
  create_character: { label: 'Creating character', icon: <ScanFace /> },
  create_story: { label: 'Writing a story', icon: <BookOpen /> },
  web_search: { label: 'Searching the web', icon: <Globe /> },
  open_page: { label: 'Reading a page', icon: <FileText /> },
  load_tools: { label: 'Getting tools ready', icon: <Puzzle /> }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

function parseResult(r?: string): { ok?: boolean; id?: string; title?: string; name?: string; error?: string } {
  try {
    return r ? JSON.parse(r) : {}
  } catch {
    return {}
  }
}

const PAST: Record<string, string> = { Generating: 'Generated', Editing: 'Edited', Voicing: 'Voiced', Checking: 'Checked', Creating: 'Created', Writing: 'Wrote', Searching: 'Searched', Reading: 'Read', Using: 'Used' }

/** How a tool call names itself: its label (past tense once done), icon and the one argument that says what it's about. */
function toolMeta(call: ChatToolCall): { label: string; icon: React.ReactNode; detail: string } {
  if (call.harness) return { label: call.harness.title || call.name, icon: <Wrench />, detail: '' }
  // Workflow calls: what they do to which run ("Ran workflow · fox-research", "Waited for workflow · …").
  if (call.name === 'workflow') return { ...workflowCallMeta(call), icon: <Workflow /> }
  // App tools name themselves (`lib/agent` ui); skill calls (load_skill, a skill's tools) come from `lib/skills-tools.ts`.
  const app = appTool(call.name)?.ui
  const skill = TOOL_META[call.name] || app ? null : skillCallMeta(call.name, call.args)
  const AppIcon = app?.icon
  const meta = app && AppIcon ? { label: call.status === 'done' ? app.done : app.running, icon: <AppIcon /> } : (TOOL_META[call.name] ?? (skill ? { label: skill.label, icon: <Puzzle /> } : { label: call.name, icon: <Check /> }))
  const detailArg = app?.detail ? call.args[app.detail] : undefined
  const raw = skill?.detail ?? detailArg ?? call.args.prompt ?? call.args.instruction ?? call.args.text ?? call.args.name ?? call.args.title ?? call.args.query ?? call.args.url ?? ''
  const label = call.status === 'done' ? meta.label.replace(/^(\w+)ing\b/, (m) => PAST[m] ?? m) : meta.label
  return { label, icon: meta.icon, detail: typeof raw === 'string' ? raw : JSON.stringify(raw) }
}

function ToolCard({ call, onApprove, pending, onOpen, chatId }: { call: ChatToolCall; onApprove?: (ok: boolean) => void; pending: boolean; onOpen: (id: ID) => void; chatId?: ID }): React.JSX.Element {
  useCatalogue() // labels and icons come from the tools, which load on first use
  // This call's renders only (a chat has a card per call; every job's progress re-rendered all of them).
  const callJobs = useGen(useShallow((s) => (call.jobIds ?? []).map((id) => s.jobs[id]).filter(Boolean)))
  const navigate = useNavigate()
  const meta = toolMeta(call)
  // The few library items this card shows, by id (not the whole library: a chat has a card per call).
  const jobOutputs = callJobs.flatMap((j) => j.outputs)
  const madeIds = call.status === 'done' && (call.assets?.length ?? 0) <= 4 ? (call.assets ?? []) : []
  const shown = useDocs('assets', [...jobOutputs, ...madeIds])
  const byId = new Map(shown.filter((a) => !!a && !a.hidden).map((a) => [a!.id, a!]))
  const outputs = jobOutputs.map((id) => byId.get(id)).filter(Boolean)
  const res = parseResult(call.result)
  const prompt = meta.detail
  const sources = call.name === 'web_search' && call.status === 'done' ? searchSources(call.result).slice(0, 5) : []
  const running = call.status === 'running'
  const active = callJobs.find((j) => j.status === 'running') ?? callJobs.find((j) => j.status === 'queued')
  const pct = active?.progress?.max ? active.progress.value / active.progress.max : undefined
  // Things a call made or means that no render card shows (a spoken line, a designed voice…), when there are few.
  const fromJobs = new Set(jobOutputs)
  const extras = madeIds.filter((id) => !fromJobs.has(id)).map((id) => byId.get(id)).filter((a) => !!a)
  // A spoken line names its asset in the result: found by that (only for these cards).
  const speakDone = !extras.length && call.name === 'speak' && call.status === 'done' && !!res
  const voiceAsset = useDbSelect((d) => (speakDone ? Object.values(d.assets ?? {}).find((a) => !a.hidden && call.result?.includes(a.id)) : undefined))
  useEffect(() => {
    if (speakDone) void loadCollection('assets')
  }, [speakDone])

  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline overflow-hidden rounded-2xl">
      <div className="flex items-center gap-2.5 px-3.5 py-2.5 max-md:px-3">
        <span className={cn('clay grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5', call.status === 'error' ? 'clay-danger text-danger' : 'glow-accent')}>{meta.icon}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[12.5px] font-medium">
            {meta.label}
            {running && <Spinner className="size-3 text-fg-3" />}
            {call.status === 'done' && <Check className="size-3.5 text-success" />}
            {call.status === 'rejected' && <span className="text-[11px] text-fg-3">skipped</span>}
          </div>
          {prompt && <div className="truncate text-[11.5px] text-fg-3">{prompt}</div>}
        </div>
      </div>

      {call.name === 'spawn_subagents' && <SubagentsPanel call={call} chatId={chatId} />}

      {pending && onApprove && (
        // data-agent-block: agents operating the screen (ui_act) never answer the user's own approvals.
        <div data-agent-block="approval" className="flex items-center gap-2 border-t border-line px-3.5 py-2.5 max-md:flex-wrap max-md:px-3">
          <span className="flex-1 text-[12px] text-fg-2 max-md:basis-full max-md:pb-0.5">Run this generation?</span>
          <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={() => onApprove(false)} className="max-md:h-10 max-md:flex-1 max-md:rounded-xl max-md:border max-md:border-line">
            Skip
          </Button>
          <Button size="sm" variant="primary" icon={<Check className="size-3.5" />} onClick={() => onApprove(true)} className="max-md:h-10 max-md:flex-[2] max-md:rounded-xl">
            Generate
          </Button>
        </div>
      )}

      {(running || outputs.length > 0) && callJobs.length > 0 && (
        <div className="border-t border-line p-2.5">
          <div className={cn('grid gap-2', outputs.length > 1 || callJobs.length > 1 ? 'grid-cols-2' : 'grid-cols-1')}>
            {callJobs.map((j) => {
              const out = byId.get(j.outputs[0])
              if (out) return <AssetThumb key={j.id} asset={out} className={out.kind === 'audio' ? 'h-24' : 'aspect-video max-h-[360px]'} fit="cover" onClick={() => onOpen(out.id)} />
              return (
                <div key={j.id} className="relative aspect-video overflow-hidden rounded-xl bg-white/[0.03] ring-1 ring-line">
                  {j.preview ? <NsfwJobImg job={j} src={j.preview} className="size-full object-cover blur-[1px]" /> : <div className="shimmer size-full" />}
                  <div className="absolute inset-x-3 bottom-3">
                    <div className="mb-1.5 text-[11px] font-medium text-white/85 drop-shadow">
                      {j.status === 'queued' ? 'Queued' : j.progress ? `Step ${j.progress.value}/${j.progress.max}` : j.status === 'error' ? j.error : 'Loading models…'}
                    </div>
                    {(j.status === 'running' || j.status === 'queued') && <ProgressBar value={j === active ? pct : undefined} />}
                  </div>
                  {j.status === 'error' && (
                    <div className="absolute inset-0 grid place-items-center bg-black/50 p-4 text-center text-[11.5px] text-danger">
                      <AlertTriangle className="mx-auto mb-1 size-4" />
                      {j.error}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {voiceAsset && (
        <div className="border-t border-line p-2.5">
          <AssetThumb asset={voiceAsset} className="h-20" onClick={() => onOpen(voiceAsset.id)} />
        </div>
      )}

      {extras.length > 0 && (
        <div className="border-t border-line p-2.5">
          <div className={cn('grid gap-2', extras.length > 1 ? 'grid-cols-2' : 'grid-cols-1')}>
            {extras.map((a) => (
              <AssetThumb key={a.id} asset={a} className={a.kind === 'audio' ? 'h-20' : 'aspect-video max-h-[260px]'} fit="cover" onClick={() => onOpen(a.id)} />
            ))}
          </div>
        </div>
      )}

      {sources.length > 0 && (
        <div className="border-t border-line px-2 py-1.5">
          {sources.map((s, i) => (
            <button
              key={s.url}
              onClick={() => void invoke('sys:openExternal', s.url)}
              className="clay-ghost flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1.5 text-left max-md:py-2"
            >
              <span className="milled grid size-5 shrink-0 place-items-center rounded-md font-mono text-[10px] text-fg-3">{i + 1}</span>
              <span className="min-w-0 flex-1 truncate text-[12px] text-fg-2">{s.title}</span>
              <span className="shrink-0 text-[11px] text-fg-3">{hostOf(s.url)}</span>
            </button>
          ))}
        </div>
      )}

      {call.status === 'error' && <div className="border-t border-line px-3.5 py-2 text-[11.5px] text-danger">{call.result}</div>}
      {call.status === 'done' && (call.name === 'create_character' || call.name === 'create_story') && res.id && (
        <div className="border-t border-line px-3.5 py-2.5 max-md:px-3">
          <Button size="sm" className="max-md:h-9 max-md:w-full" onClick={() => navigate(call.name === 'create_character' ? `/characters/${res.id}` : `/stories/scenario/${res.id}`)}>
            Open {call.name === 'create_character' ? 'character' : 'story'}
          </Button>
        </div>
      )}
    </motion.div>
  )
}

/** The summary a compacted conversation was folded into (models read it instead of what came before). */
function CompactionCard({ m }: { m: ChatMessage }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const c = m.compaction!
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="glass hairline mx-auto w-full max-w-[640px] overflow-hidden rounded-2xl">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left max-md:px-3">
        <span className="clay glow-accent grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5">
          <Minimize2 />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-medium">{c.auto ? 'Compacted automatically' : 'Session compacted'}</span>
          <span className="block truncate text-[11px] text-fg-3">
            {c.messages} earlier messages folded into a summary{c.tokensBefore ? ` · was ${formatTokens(c.tokensBefore)} tokens` : ''}
          </span>
        </span>
        <ChevronDown className={cn('size-3.5 shrink-0 text-fg-3 transition-transform duration-300', open && 'rotate-180')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="border-t border-line px-3.5 py-2.5 max-md:px-3">
              <Markdown text={m.content} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

/** A note from Stitch itself (subagents finished…): its first line, the rest (or the subagents' rows) behind a toggle. */
function NoteCard({ text, subagents, icon = <GitFork /> }: { text: string; subagents?: ChatMessage['subagents']; icon?: React.ReactNode }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [head, ...rest] = text.split('\n')
  const body = rest.join('\n').trim()
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="glass hairline mx-auto w-full max-w-[640px] overflow-hidden rounded-2xl">
      <button type="button" disabled={!body} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left max-md:px-3">
        <span className="clay glow-accent grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{head}</span>
        {body && <ChevronDown className={cn('size-3.5 shrink-0 text-fg-3 transition-transform duration-300', open && 'rotate-180')} />}
      </button>
      <AnimatePresence initial={false}>
        {open && body && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            {subagents?.length ? (
              <div className="border-t border-line">
                <SubagentsRows rows={subagents.map((r) => ({ ...r, seconds: r.startedAt ? Math.max(0, Math.round(((r.endedAt ?? r.startedAt) - r.startedAt) / 1000)) : undefined }))} />
              </div>
            ) : (
              <div className="border-t border-line px-3.5 py-2.5 max-md:px-3">
                <Markdown text={body} />
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

/** Collapsed-by-default view of the model's hidden thinking. */
export function ThinkingBlock({ reasoning, ms, live, defaultOpen = false }: { reasoning: string; ms?: number; live: boolean; defaultOpen?: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open && live && body.current) body.current.scrollTop = body.current.scrollHeight
  }, [reasoning, open, live])
  const seconds = ms ? Math.max(1, Math.round(ms / 1000)) : undefined
  return (
    <div className="flex flex-col">
      <button onClick={() => setOpen((o) => !o)} className="group flex w-fit items-center gap-1.5 rounded-lg py-0.5 pr-2 text-[12.5px] font-medium text-fg-3 transition-colors hover:text-fg-2 max-md:-my-1.5 max-md:min-h-9 max-md:py-1.5">
        <Brain className={cn('size-3.5', live && 'text-accent')} />
        {live ? (
          <span className="bg-[linear-gradient(90deg,var(--fg-3)_0%,var(--fg)_50%,var(--fg-3)_100%)] bg-[length:200%_100%] bg-clip-text text-transparent [animation:shimmer_1.8s_linear_infinite]">Thinking…</span>
        ) : (
          <span>{seconds ? `Thought for ${seconds}s` : 'Thoughts'}</span>
        )}
        <span className="text-fg-3/80 group-hover:text-fg-3">· {open ? 'Hide thinking' : 'Show thinking'}</span>
        <ChevronDown className={cn('size-3.5 transition-transform duration-300', open && 'rotate-180')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div ref={body} className="selectable mt-1.5 max-h-[320px] overflow-y-auto max-md:max-h-[260px] max-md:pl-3 border-l-2 border-[color-mix(in_oklab,var(--accent)_35%,transparent)] py-1 pl-3.5 text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg-3">
              {reasoning}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// Wide tables scroll inside their own box on phones instead of pushing the page sideways.
const MD_COMPONENTS: Components = {
  table: ({ node: _node, ...props }) => (
    <div className="max-md:overflow-x-auto">
      <table {...props} />
    </div>
  )
}

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="prose-stitch selectable max-md:break-words">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  )
})

// ─── A turn's actions (ChatGPT's "Worked for 1m 12s ⌄") ─────────────────────────

/** A step of an assistant turn, in order: its thinking, what it said between tool calls, each call. */
type Step = { kind: 'thought'; id: string; text: string; ms?: number; live: boolean } | { kind: 'say'; id: string; text: string } | { kind: 'call'; call: ChatToolCall }

/** Calls whose card stays in view under the actions: renders, approvals, questions, subagents, workflow runs, things they made. */
function showsCard(call: ChatToolCall, pending: boolean): boolean {
  if (call.harness) return false
  if (pending || call.name === 'ask_user' || call.name === 'spawn_subagents' || isWorkflowRun(call)) return true
  if (call.jobIds?.length) return true
  if (call.status === 'done' && call.name === 'speak') return true
  if (call.status === 'done' && (call.name === 'create_character' || call.name === 'create_story')) return true
  return call.status === 'done' && (call.assets?.length ?? 0) > 0 && (call.assets?.length ?? 0) <= 4
}

function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
}

/** Seconds since `since`, ticking while it's shown. */
function Elapsed({ since }: { since: number }): React.JSX.Element {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  return <span className="tabular-nums">{duration(Math.max(1000, now - since))}</span>
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** An argument's value as text: strings as they are, short lists joined, the rest as JSON. */
function valueText(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v) && v.every((x) => typeof x !== 'object' || x === null)) return v.join(', ')
  return JSON.stringify(v, null, 2)
}

function resultText(r: string | undefined): { text: string; error?: string } {
  if (!r) return { text: '' }
  try {
    const j = JSON.parse(r) as unknown
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      const o = j as Record<string, unknown>
      const error = typeof o.error === 'string' && o.ok === false ? o.error : undefined
      return { text: JSON.stringify(j, null, 2), error }
    }
    return { text: JSON.stringify(j, null, 2) }
  } catch {
    return { text: r }
  }
}

/** One action in the list: what it is, and — opened — what it was given and what came back. */
function ActionRow({ call, chatId }: { call: ChatToolCall; chatId?: ID }): React.JSX.Element {
  useCatalogue() // labels and icons come from the tools, which load on first use
  const [open, setOpen] = useState(false)
  if (call.harness) return <HarnessToolCard call={call} chatId={chatId} />
  const meta = toolMeta(call)
  const running = call.status === 'running' || call.status === 'pending' || call.status === 'approved'
  const args = Object.entries(call.args ?? {}).filter(([k, v]) => v !== undefined && v !== null && v !== '' && k !== '__stitchHelper')
  const res = resultText(call.result)
  return (
    <div className="flex flex-col">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="group flex w-full items-center gap-2.5 rounded-lg py-1 text-left">
        <span className={cn('clay grid size-6 shrink-0 place-items-center rounded-md [&>svg]:size-3', call.status === 'error' ? 'clay-danger text-danger' : running ? 'glow-accent' : 'text-fg-2')}>{meta.icon}</span>
        <span className="min-w-0 flex-1 truncate text-[12.5px]">
          <span className="font-medium text-fg">{meta.label}</span>
          {meta.detail && <span className="text-fg-3"> · {clip(meta.detail.replace(/\s+/g, ' '), 140)}</span>}
        </span>
        {running && <Spinner className="size-3 shrink-0 text-fg-3" />}
        {call.status === 'done' && <Check className="size-3.5 shrink-0 text-success" />}
        {call.status === 'error' && <AlertTriangle className="size-3.5 shrink-0 text-danger" />}
        {call.status === 'rejected' && <span className="shrink-0 text-[11px] text-fg-3">skipped</span>}
        <ChevronDown className={cn('size-3.5 shrink-0 text-fg-3 opacity-60 transition-[transform,opacity] duration-300 group-hover:opacity-100', open && 'rotate-180')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.26, ease }} className="overflow-hidden">
            <div className="mt-1 mb-1.5 ml-8.5 flex flex-col gap-2 text-[11.5px]">
              <div className="font-mono text-[10.5px] text-fg-3">{call.name}</div>
              {args.length > 0 && (
                <div className="flex flex-col gap-1">
                  <span className="label-caps">Input</span>
                  <dl className="milled selectable grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg px-2.5 py-2">
                    {args.map(([k, v]) => (
                      <div key={k} className="contents">
                        <dt className="text-fg-3">{k}</dt>
                        <dd className="max-h-40 overflow-y-auto break-words whitespace-pre-wrap text-fg-2">{clip(valueText(v), 4000)}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
              {(res.text || running) && (
                <div className="flex flex-col gap-1">
                  <span className="label-caps">{call.status === 'error' || res.error ? 'Error' : 'Result'}</span>
                  {res.error && <p className="text-danger">{res.error}</p>}
                  {res.text ? (
                    <pre className={cn('milled selectable max-h-64 overflow-auto rounded-lg px-2.5 py-2 font-mono text-[10.5px] leading-relaxed break-words whitespace-pre-wrap', call.status === 'error' ? 'text-danger' : 'text-fg-2')}>{clip(res.text, 12000)}</pre>
                  ) : (
                    <p className="text-fg-3">Still running…</p>
                  )}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/**
 * The turn's work behind one line: live, what it's doing now and for how long; done, "Worked for 1m 12s · 8 actions"
 * (or "Thought for 6s"). Opened, every step in order — thinking, what it said along the way, each action.
 */
function ActivityGroup({ steps, running, since, until, chatId }: { steps: Step[]; running: boolean; since: number; until: number; chatId?: ID }): React.JSX.Element {
  useCatalogue() // labels and icons come from the tools, which load on first use
  const [open, setOpen] = useState(false)
  const calls = steps.flatMap((x) => (x.kind === 'call' ? [x.call] : []))
  const failed = calls.filter((c) => c.status === 'error').length
  const thoughtMs = steps.reduce((n, x) => n + (x.kind === 'thought' ? (x.ms ?? 0) : 0), 0)
  const last = steps[steps.length - 1]
  const now = running ? [...calls].reverse().find((c) => c.status === 'running' || c.status === 'pending' || c.status === 'approved') : undefined
  const nowMeta = now ? toolMeta(now) : undefined
  const liveText = nowMeta ? `${nowMeta.label}${nowMeta.detail ? ` · ${clip(nowMeta.detail.replace(/\s+/g, ' '), 90)}` : ''}` : last?.kind === 'thought' && last.live ? 'Thinking' : 'Working'
  const doneText = calls.length ? `Worked for ${duration(Math.max(until - since, thoughtMs, 1000))}` : `Thought for ${duration(thoughtMs || until - since)}`
  return (
    <div className="flex flex-col">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={open ? 'Hide the actions' : 'Show the actions'} className="group flex w-fit max-w-full items-center gap-1.5 rounded-lg py-0.5 pr-2 text-[12.5px] font-medium text-fg-3 transition-colors hover:text-fg-2 max-md:-my-1.5 max-md:min-h-9 max-md:py-1.5">
        {running ? <Loader size={14} className="shrink-0" /> : <ListChecks className="size-3.5 shrink-0" />}
        {running ? (
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate bg-[linear-gradient(90deg,var(--fg-3)_0%,var(--fg)_50%,var(--fg-3)_100%)] bg-[length:200%_100%] bg-clip-text text-transparent [animation:shimmer_1.8s_linear_infinite]">{liveText}…</span>
            <span className="shrink-0 text-fg-3/80">
              · <Elapsed since={since} />
            </span>
          </span>
        ) : (
          <span className="min-w-0 truncate">
            {doneText}
            {calls.length > 0 && <span className="text-fg-3/80"> · {calls.length === 1 ? '1 action' : `${calls.length} actions`}</span>}
            {failed > 0 && <span className="text-danger"> · {failed} failed</span>}
          </span>
        )}
        <ChevronDown className={cn('size-3.5 shrink-0 transition-transform duration-300', open && 'rotate-180')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="mt-1.5 flex flex-col gap-1.5 border-l-2 border-[color-mix(in_oklab,var(--accent)_35%,transparent)] py-1 pl-3.5 max-md:pl-3">
              {steps.map((x) =>
                x.kind === 'thought' ? (
                  <ThinkingBlock key={`t-${x.id}`} reasoning={x.text} ms={x.ms} live={x.live} />
                ) : x.kind === 'say' ? (
                  <div key={`s-${x.id}`} className="text-[12.5px] text-fg-2 [&_.prose-stitch]:text-[12.5px]">
                    <Markdown text={x.text} />
                  </div>
                ) : (
                  <ActionRow key={x.call.id} call={x.call} chatId={chatId} />
                )
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

type Block = { kind: 'user'; m: ChatMessage } | { kind: 'note'; m: ChatMessage } | { kind: 'compaction'; m: ChatMessage } | { kind: 'turn'; id: ID; messages: ChatMessage[]; since: number }

/** The transcript as blocks: the user's messages, Stitch's notes, and each assistant turn (its messages together). */
/** Blocks a long chat shows when it opens; earlier ones come in as you scroll up. */
const RECENT = 40

/**
 * A long chat opens on its latest stretch: a 400-message chat rendered every message before it could show (seconds on
 * a phone). The blocks before the last `RECENT` come in a stretch at a time as the top of the transcript scrolls near,
 * and the scroll position stays on what you were reading. Returns the first block shown and the sentinel's ref.
 */
function useRecent(count: number, chatId?: ID): { start: number; top: React.RefObject<HTMLDivElement | null> } {
  // Frozen once there are blocks, so replies coming in don't push older ones out from under you.
  const [from, setFrom] = useState<{ chat?: ID; start: number } | null>(null)
  // (A chat that got shorter — a reply undone, history edited — starts over from its latest stretch.)
  const kept = from && from.chat === chatId && from.start < count
  const start = kept ? from.start : Math.max(0, count - RECENT)
  useEffect(() => {
    if (count && !kept) setFrom({ chat: chatId, start: Math.max(0, count - RECENT) })
  }, [count, chatId, kept])
  const top = useRef<HTMLDivElement>(null)
  const keep = useRef<{ el: HTMLElement; fromBottom: number } | null>(null)
  useEffect(() => {
    const el = top.current
    if (!el || start <= 0) return
    let scroller: HTMLElement | null = null
    for (let p = el.parentElement; p; p = p.parentElement) {
      const y = getComputedStyle(p).overflowY
      if (y === 'auto' || y === 'scroll') {
        scroller = p
        break
      }
    }
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e?.isIntersecting || !scroller) return
        keep.current = { el: scroller, fromBottom: scroller.scrollHeight - scroller.scrollTop }
        setFrom({ chat: chatId, start: Math.max(0, start - RECENT) })
      },
      { root: scroller, rootMargin: '1200px 0px 0px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [start, chatId])
  // Earlier blocks went in above: stay on the same messages (WebKit has no scroll anchoring of its own).
  useLayoutEffect(() => {
    const k = keep.current
    if (!k) return
    keep.current = null
    k.el.scrollTop = k.el.scrollHeight - k.fromBottom
  }, [start])
  return { start, top }
}

function blocksOf(visible: ChatMessage[]): Block[] {
  const out: Block[] = []
  let lastUser: ChatMessage | undefined
  for (const m of visible) {
    if (m.note) out.push({ kind: 'note', m })
    else if (m.compaction) out.push({ kind: 'compaction', m })
    else if (m.role === 'user') {
      out.push({ kind: 'user', m })
      lastUser = m
    } else {
      const prev = out[out.length - 1]
      if (prev?.kind === 'turn') prev.messages.push(m)
      else out.push({ kind: 'turn', id: m.id, messages: [m], since: lastUser?.createdAt ?? m.createdAt })
    }
  }
  return out
}

export function Messages({
  messages,
  running,
  approvalFor,
  onApprove,
  chatId,
  compact
}: {
  messages: ChatMessage[]
  running: boolean
  approvalFor?: string
  onApprove: (ok: boolean) => void
  /** The chat — its harness turn (`stores/agents`) streams, plans and asks permission here. */
  chatId?: ID
  /** A narrow panel (the Director window): tighter spacing, the full width. */
  compact?: boolean
}): React.JSX.Element {
  const [lightbox, setLightbox] = useState<string | null>(null)
  const run = useAgents((s) => (chatId ? s.runs[chatId] : undefined))
  const visible = withLive(messages, run).filter((m) => m.role !== 'tool')
  // The pictures people attached, by id (the transcript doesn't need the whole library).
  const attached = useDocs('assets', visible.flatMap((m) => (m.role === 'user' ? (m.attachments ?? []) : [])))
  const attachedById = new Map(attached.filter((a) => !!a && !a.hidden).map((a) => [a!.id, a!]))
  const last = visible[visible.length - 1]
  const busy = running || !!run?.running
  // An agent's plan as it stood at the end of each turn (live during the running one), on that turn's last reply.
  const plans: Record<ID, AgentPlanEntry[]> = {}
  let turnLast: ID | undefined
  let turnPlan: AgentPlanEntry[] | undefined
  const flushPlan = (): void => {
    if (turnLast && turnPlan?.length) plans[turnLast] = turnPlan
  }
  for (const m of visible) {
    if (m.role === 'user') {
      flushPlan()
      turnLast = turnPlan = undefined
    } else {
      turnLast = m.id
      if (m.plan?.length) turnPlan = m.plan
    }
  }
  if (run?.running && run.plan?.length) turnPlan = run.plan
  flushPlan()
  const blocks = blocksOf(visible)
  const { start, top } = useRecent(blocks.length, chatId)

  return (
    <div className={cn('mx-auto flex w-full flex-col', compact ? 'gap-4 px-3.5 pt-3.5 pb-4' : 'max-w-[760px] gap-6 px-6 pt-6 pb-10 max-md:gap-5 max-md:px-4 max-md:pt-4 max-md:pb-4')}>
      {chatId && !visible.length && <AgentIntro chatId={chatId} />}
      {start > 0 && <div ref={top} aria-hidden className="h-px" />}
      <AnimatePresence initial={false}>
        {blocks.slice(start).map((b, i) => {
          const bi = start + i
          if (b.kind === 'note')
            return b.m.workflow ? (
              // A background workflow run's note: its line, then the run's card.
              <div key={b.m.id} className="mx-auto flex w-full max-w-[640px] flex-col gap-2">
                <NoteCard text={b.m.content} icon={<Workflow />} />
                <WorkflowNoteCard run={b.m.workflow} />
              </div>
            ) : (
              <NoteCard key={b.m.id} text={b.m.content} subagents={b.m.subagents} />
            )
          if (b.kind === 'compaction') return <CompactionCard key={b.m.id} m={b.m} />
          if (b.kind === 'user') {
            const m = b.m
            return (
              <motion.div key={m.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="flex flex-col items-end gap-2">
                {(m.attachments?.length ?? 0) > 0 && (
                  <div className="flex flex-wrap justify-end gap-2">
                    {m.attachments!.map((id) => {
                      const a = attachedById.get(id)
                      return a ? <AssetThumb key={id} asset={a} className="size-20 max-md:size-24" onClick={() => setLightbox(id)} /> : null
                    })}
                  </div>
                )}
                {m.content && <div className="selectable max-w-[85%] rounded-2xl rounded-br-md border border-line bg-white/[0.07] px-4 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap max-md:max-w-[88%] max-md:px-3.5 max-md:break-words">{m.content}</div>}
              </motion.div>
            )
          }
          const live = busy && bi === blocks.length - 1
          const ms = b.messages
          const end = ms[ms.length - 1]
          const steps: Step[] = []
          const cards: ChatToolCall[] = []
          /** When each card's call was written (a workflow card's live run started after it). */
          const writtenAt = new Map<string, number>()
          for (const m of ms) {
            if (m.reasoning) steps.push({ kind: 'thought', id: m.id, text: m.reasoning, ms: m.thinkingMs, live: live && m.id === last?.id && !m.content && !m.toolCalls?.length })
            // What it said along the way (a reply that went on to call tools); the last reply is the answer.
            if (m.content && (m.toolCalls?.length || m !== end)) steps.push({ kind: 'say', id: m.id, text: m.content })
            for (const t of m.toolCalls ?? []) {
              steps.push({ kind: 'call', call: t })
              if (showsCard(t, approvalFor === t.id)) {
                cards.push(t)
                writtenAt.set(t.id, m.createdAt)
              }
            }
          }
          const answer = end.content && !end.toolCalls?.length ? end.content : ''
          // A lone render needs no list above its own card; anything more (or any thinking) gets one.
          const group = steps.some((x) => x.kind !== 'call' || !cards.includes(x.call))
          const nextUser = blocks.slice(bi + 1).find((x) => x.kind === 'user')
          return (
            <motion.div key={b.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="flex gap-3 max-md:gap-2.5">
              <div className="mt-0.5 shrink-0">
                <Orb size={22} density={0.25} state={live ? 'thinking' : 'idle'} />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-3 pt-0.5">
                {group && <ActivityGroup steps={steps} running={live && !answer} since={b.since} until={end.createdAt} chatId={chatId} />}
                {cards.map((t) =>
                  t.name === 'ask_user' && t.status === 'done' ? (
                    // The answer is the user's next message.
                    <QuestionCard key={t.id} call={t} chatId={chatId} answer={nextUser?.kind === 'user' ? nextUser.m.content : undefined} />
                  ) : isWorkflowRun(t) && approvalFor !== t.id ? (
                    // The run by its phases and threads, live while it runs; folded to a line once the turn is over.
                    <WorkflowCallCard key={t.id} call={t} chatId={chatId} turn={live} since={writtenAt.get(t.id)} />
                  ) : (
                    <ToolCard key={t.id} call={t} pending={approvalFor === t.id} onApprove={onApprove} onOpen={setLightbox} chatId={chatId} />
                  )
                )}
                {answer && <Markdown text={answer} />}
                {end.cutOff && !live && <CutOffNote cut={end.cutOff} chatId={chatId} voice={!!end.voice} actions={bi === blocks.length - 1} />}
                {plans[end.id] && <PlanCard entries={plans[end.id]} live={live} />}
                {live && !group && !cards.length && !answer && (
                  <div className="flex items-center gap-1.5 pt-1.5">
                    {[0, 1, 2].map((i) => (
                      <motion.span key={i} className="size-1.5 rounded-full bg-fg-3" animate={{ opacity: [0.25, 1, 0.25], y: [0, -2, 0] }} transition={{ duration: 1.1, repeat: Infinity, delay: i * 0.15 }} />
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          )
        })}
      </AnimatePresence>
      {chatId && (
        <AnimatePresence initial={false}>
          {run?.permissions.map((p) => (
            <PermissionCard key={p.requestId} chatId={chatId} request={p} />
          ))}
        </AnimatePresence>
      )}
      {run && !run.running && <RunEnd error={run.error} stopReason={run.stopReason} />}
      <AssetLightbox assetId={lightbox} onClose={() => setLightbox(null)} />
    </div>
  )
}
