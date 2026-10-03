// Chat transcript: markdown replies, attachments and live tool cards.
import { memo, useEffect, useRef, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, AudioLines, BookOpen, Brain, Check, ChevronDown, Clapperboard, FileText, GitFork, Globe, ImageIcon, Mic2, Minimize2, PenLine, Puzzle, ScanFace, Users, X } from 'lucide-react'
import { useNavigate } from 'react-router'
import type { ChatMessage, ChatToolCall, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { searchSources } from '@/lib/web'
import { skillCallMeta } from '@/lib/skills-tools'
import { appTool } from '@/lib/agent/registry'
import { ease, spring } from '@/lib/motion'
import { AssetLightbox, AssetThumb } from '@/components/media'
import { NsfwJobImg } from '@/components/nsfw'
import { Button } from '@/components/ui/button'
import { ProgressBar, Spinner } from '@/components/ui/misc'
import { Orb } from '@/components/ui/orb'
import { useCollection } from '@/stores/db'
import { useGen } from '@/stores/gen'
import type { AgentPlanEntry } from '@shared/agents'
import { useAgents, withLive } from '@/stores/agents'
import { AgentIntro, HarnessToolCard, PermissionCard, PlanCard, RunEnd } from '@/features/agents/chat'
import { SubagentsPanel, SubagentsRows } from './SubagentsCard'
import { QuestionCard } from './QuestionCard'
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

function ToolCard({ call, onApprove, pending, onOpen, chatId }: { call: ChatToolCall; onApprove?: (ok: boolean) => void; pending: boolean; onOpen: (id: ID) => void; chatId?: ID }): React.JSX.Element {
  const jobs = useGen((s) => s.jobs)
  const assets = useCollection('assets')
  const navigate = useNavigate()
  // App tools name themselves (`lib/agent` ui); skill calls (load_skill, a skill's tools) come from `lib/skills-tools.ts`.
  const app = appTool(call.name)?.ui
  const skill = TOOL_META[call.name] || app ? null : skillCallMeta(call.name, call.args)
  const AppIcon = app?.icon
  const meta = app && AppIcon ? { label: call.status === 'done' ? app.done : app.running, icon: <AppIcon /> } : (TOOL_META[call.name] ?? (skill ? { label: skill.label, icon: <Puzzle /> } : { label: call.name, icon: <Check /> }))
  const callJobs = (call.jobIds ?? []).map((id) => jobs[id]).filter(Boolean)
  const outputs = callJobs.flatMap((j) => j.outputs).map((id) => assets.find((a) => a.id === id)).filter(Boolean)
  const res = parseResult(call.result)
  const detailArg = app?.detail ? call.args[app.detail] : undefined
  const prompt = skill?.detail ?? String(detailArg ?? call.args.prompt ?? call.args.instruction ?? call.args.text ?? call.args.name ?? call.args.title ?? call.args.query ?? call.args.url ?? '')
  const sources = call.name === 'web_search' && call.status === 'done' ? searchSources(call.result).slice(0, 5) : []
  const running = call.status === 'running'
  const active = callJobs.find((j) => j.status === 'running') ?? callJobs.find((j) => j.status === 'queued')
  const pct = active?.progress?.max ? active.progress.value / active.progress.max : undefined
  // Things a call made or means that no render card shows (a spoken line, a designed voice…), when there are few.
  const fromJobs = new Set(callJobs.flatMap((j) => j.outputs))
  const extras = call.status === 'done' && (call.assets?.length ?? 0) <= 4 ? (call.assets ?? []).filter((id) => !fromJobs.has(id)).map((id) => assets.find((a) => a.id === id)).filter((a) => !!a) : []
  const voiceAsset = !extras.length && call.name === 'speak' && call.status === 'done' ? assets.find((a) => res && call.result?.includes(a.id)) : undefined

  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline overflow-hidden rounded-2xl">
      <div className="flex items-center gap-2.5 px-3.5 py-2.5 max-md:px-3">
        <span className={cn('clay grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5', call.status === 'error' ? 'clay-danger text-danger' : 'glow-accent')}>{meta.icon}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[12.5px] font-medium">
            {call.status === 'done' ? meta.label.replace(/^(\w+)ing\b/, (m) => ({ Generating: 'Generated', Editing: 'Edited', Voicing: 'Voiced', Checking: 'Checked', Creating: 'Created', Writing: 'Wrote', Searching: 'Searched', Reading: 'Read', Using: 'Used' })[m] ?? m) : meta.label}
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
              const out = assets.find((a) => a.id === j.outputs[0])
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
function NoteCard({ text, subagents }: { text: string; subagents?: ChatMessage['subagents'] }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [head, ...rest] = text.split('\n')
  const body = rest.join('\n').trim()
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="glass hairline mx-auto w-full max-w-[640px] overflow-hidden rounded-2xl">
      <button type="button" disabled={!body} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left max-md:px-3">
        <span className="clay glow-accent grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5">
          <GitFork />
        </span>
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
export function ThinkingBlock({ reasoning, ms, live }: { reasoning: string; ms?: number; live: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false)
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
  const assets = useCollection('assets')
  const [lightbox, setLightbox] = useState<string | null>(null)
  const run = useAgents((s) => (chatId ? s.runs[chatId] : undefined))
  const visible = withLive(messages, run).filter((m) => m.role !== 'tool')
  const last = visible[visible.length - 1]
  const thinking = running && last?.role === 'assistant' && !last.content && !last.toolCalls?.length && !last.reasoning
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

  return (
    <div className={cn('mx-auto flex w-full flex-col', compact ? 'gap-4 px-3.5 pt-3.5 pb-4' : 'max-w-[760px] gap-6 px-6 pt-6 pb-10 max-md:gap-5 max-md:px-4 max-md:pt-4 max-md:pb-4')}>
      {chatId && !visible.length && <AgentIntro chatId={chatId} />}
      <AnimatePresence initial={false}>
        {visible.map((m, i) =>
          m.note ? (
            <NoteCard key={m.id} text={m.content} subagents={m.subagents} />
          ) : m.compaction ? (
            <CompactionCard key={m.id} m={m} />
          ) : m.role === 'user' ? (
            <motion.div key={m.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="flex flex-col items-end gap-2">
              {(m.attachments?.length ?? 0) > 0 && (
                <div className="flex flex-wrap justify-end gap-2">
                  {m.attachments!.map((id) => {
                    const a = assets.find((x) => x.id === id)
                    return a ? <AssetThumb key={id} asset={a} className="size-20 max-md:size-24" onClick={() => setLightbox(id)} /> : null
                  })}
                </div>
              )}
              {m.content && <div className="selectable max-w-[85%] rounded-2xl rounded-br-md border border-line bg-white/[0.07] px-4 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap max-md:max-w-[88%] max-md:px-3.5 max-md:break-words">{m.content}</div>}
            </motion.div>
          ) : (
            <motion.div key={m.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="flex gap-3 max-md:gap-2.5">
              <div className="mt-0.5 shrink-0">
                <Orb size={22} density={0.25} state={running && m.id === last?.id ? 'thinking' : 'idle'} />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-3 pt-0.5">
                {m.reasoning && <ThinkingBlock reasoning={m.reasoning} ms={m.thinkingMs} live={running && m.id === last?.id && !m.content && !m.toolCalls?.length} />}
                {m.content && <Markdown text={m.content} />}
                {m.toolCalls?.map((t) =>
                  t.harness ? (
                    <HarnessToolCard key={t.id} call={t} chatId={chatId} />
                  ) : t.name === 'ask_user' && t.status === 'done' ? (
                    // The answer is the user's next message.
                    <QuestionCard key={t.id} call={t} chatId={chatId} answer={visible.slice(i + 1).find((x) => x.role === 'user')?.content} />
                  ) : (
                    <ToolCard key={t.id} call={t} pending={approvalFor === t.id} onApprove={onApprove} onOpen={setLightbox} chatId={chatId} />
                  )
                )}
                {plans[m.id] && <PlanCard entries={plans[m.id]} live={running && m.id === last?.id} />}
                {thinking && m.id === last?.id && (
                  <div className="flex items-center gap-1.5 pt-1.5">
                    {[0, 1, 2].map((i) => (
                      <motion.span key={i} className="size-1.5 rounded-full bg-fg-3" animate={{ opacity: [0.25, 1, 0.25], y: [0, -2, 0] }} transition={{ duration: 1.1, repeat: Infinity, delay: i * 0.15 }} />
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          )
        )}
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
