// The Studio Agent: a floating input over the timeline (Suno Studio's) that can dock as a chat panel on the
// left. It sees what's selected (context chips), picks a text model, and operates the project through tools
// (agent/tools.ts): tracks, effects, clips, tempo, loop, MIDI, new audio from the music models, new plugins.
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUp, AudioLines, Check, Lightbulb, Music, PanelBottom, PanelLeft, Plus, Scissors, SlidersVertical, Sparkles, Square, SquarePen, Wand2, X } from 'lucide-react'
import type { LlmConnector } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease, spring, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { db } from '@/stores/db'
import { jobStatusText, useGen } from '@/stores/gen'
import { Menu, MenuItem, MenuLabel, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { ProgressBar, Spinner } from '@/components/ui/misc'
import { ModelPicker } from '@/components/model-picker'
import { ThinkingBlock } from '@/features/create/Messages'
import { useDaw } from '../store'
import { useDawLlm } from './llm'
import { clearConvo, loadConvo, sendToAgent, stopAgent, useAgent, type AgentCall, type AgentMsg } from './run'
import { secToBar } from './tools'

const PLACEHOLDERS = ['Ask me to generate or add something here', 'Add a warm reverb to this track', 'Generate an 8-bar drum loop and drop it here', 'Put a gritty delay on this track', 'Make the chorus louder and wider']
const IDEAS = ['Add a warm reverb to this track', 'Generate an 8-bar drum loop and drop it here', 'Put a gritty delay on this track', 'Write a 4-bar bass line on a new MIDI track', 'Master the song: glue compressor and limiter on Main']

// ─── Context ─────────────────────────────────────────────────────────────────

interface Chip {
  key: string
  label: string
  kind: 'track' | 'clip' | 'range' | 'master'
  color?: string
  /** Sent to the model. */
  note: string
}

function useContextChips(extra: string[]): Chip[] {
  const project = useDaw((s) => s.project)
  const sel = useDaw((s) => s.selection)
  return useMemo(() => {
    if (!project) return []
    const out: Chip[] = []
    const addTrack = (id: string, why: string): void => {
      if (out.some((c) => c.key === `t:${id}`)) return
      if (id === 'master') {
        out.push({ key: 't:master', label: 'Main', kind: 'master', note: `the Main bus (${why})` })
        return
      }
      const i = project.tracks.findIndex((t) => t.id === id)
      const t = project.tracks[i]
      if (t) out.push({ key: `t:${id}`, label: t.name, kind: 'track', color: t.color, note: `track ${i + 1} "${t.name}" (id ${t.id}, ${why})` })
    }
    if (sel.trackId) addTrack(sel.trackId, 'selected')
    for (const id of extra) addTrack(id, 'attached')
    for (const id of sel.clipIds.slice(0, 3)) {
      for (const t of project.tracks) {
        const c = t.clips.find((x) => x.id === id)
        if (c) out.push({ key: `c:${id}`, label: c.name ?? 'Clip', kind: 'clip', color: c.color ?? t.color, note: `clip "${c.name ?? 'clip'}" (id ${c.id}) on "${t.name}", bars ${secToBar(project, c.start)}–${secToBar(project, c.start + c.duration)}` })
      }
    }
    if (sel.range && sel.range.end - sel.range.start > 0.05) {
      const a = secToBar(project, sel.range.start)
      const b = secToBar(project, sel.range.end)
      out.push({ key: 'range', label: `Bars ${a}–${b}`, kind: 'range', note: `selected range bars ${a}–${b}` })
    }
    return out
  }, [project, sel, extra])
}

function ChipView({ chip, onRemove, small }: { chip: Chip; onRemove?: () => void; small?: boolean }): React.JSX.Element {
  const Icon = chip.kind === 'clip' ? Scissors : chip.kind === 'range' ? AudioLines : chip.kind === 'master' ? SlidersVertical : AudioLines
  return (
    <motion.span
      layout
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }}
      transition={springSoft}
      className={cn(
        'inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_16%,transparent)] font-medium text-fg',
        small ? 'h-6 pr-2 pl-0.5 text-[11px]' : 'h-8 pr-2.5 pl-1 text-[12.5px]'
      )}
    >
      <span className={cn('grid shrink-0 place-items-center rounded-full text-white', small ? 'size-5' : 'size-6')} style={{ background: chip.color ?? 'var(--accent)' }}>
        <Icon className={small ? 'size-3' : 'size-3.5'} />
      </span>
      <span className="truncate">{chip.label}</span>
      {onRemove && (
        <button onClick={onRemove} aria-label={`Remove ${chip.label}`} className="-mr-0.5 grid size-4.5 place-items-center rounded-full text-fg-2 transition-colors hover:bg-white/10 hover:text-fg">
          <X className="size-3" />
        </button>
      )}
    </motion.span>
  )
}

// ─── Composer ────────────────────────────────────────────────────────────────

function Composer({ projectId, docked, onDock, onClose, count, seed, onSeeded }: { projectId: string; docked: boolean; onDock: (d: boolean) => void; onClose: () => void; count: number; seed?: string | null; onSeeded?: () => void }): React.JSX.Element {
  const [text, setText] = useState('')
  const [focus, setFocus] = useState(false)
  const [hidden, setHidden] = useState<string[]>([])
  const [extra, setExtra] = useState<string[]>([])
  const [ph, setPh] = useState(0)
  const [llm, setLlm] = useDawLlm()
  const busy = useAgent((s) => !!s.busy[projectId])
  const tracks = useDaw((s) => s.project?.tracks)
  const selKey = useDaw((s) => `${s.selection.trackId}|${s.selection.clipIds.join(',')}|${s.selection.range?.start ?? ''}`)
  const chips = useContextChips(extra).filter((c) => !hidden.includes(c.key))
  const ta = useRef<HTMLTextAreaElement>(null)
  const compact = useCompact()

  // A new selection brings its chips back.
  useEffect(() => setHidden([]), [selKey])
  // Filled from outside (the empty conversation's idea buttons).
  useEffect(() => {
    if (seed == null) return
    setText(seed)
    ta.current?.focus()
    onSeeded?.()
  }, [seed, onSeeded])
  useEffect(() => {
    if (text) return
    const t = setInterval(() => setPh((i) => (i + 1) % PLACEHOLDERS.length), 3600)
    return () => clearInterval(t)
  }, [text])
  useEffect(() => {
    const el = ta.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(140, el.scrollHeight)}px`
  }, [text])

  const suggestion = ph > 0 ? PLACEHOLDERS[ph] : undefined
  const send = (): void => {
    const t = text.trim()
    if (!t || !llm || busy) return
    const kind = (db.get('connectors', llm.connectorId) as LlmConnector | undefined)?.kind
    void sendToAgent(projectId, t, chips.map((c) => c.note), llm, kind)
    setText('')
    setExtra([])
  }

  return (
    <div className={cn('relative flex flex-col gap-2', docked ? 'glass hairline rounded-2xl p-3' : 'p-3.5 pt-3')}>
      <div className="flex min-h-8 items-center gap-1.5">
        <Menu
          side="top"
          trigger={
            <button aria-label="Add context or an idea" className="grid size-8 shrink-0 place-items-center rounded-full bg-white/[0.07] text-fg-2 transition-colors hover:bg-white/[0.12] hover:text-fg">
              <Plus className="size-4" />
            </button>
          }
        >
          <MenuLabel>Attach a track</MenuLabel>
          <MenuItem icon={<SlidersVertical />} onSelect={() => setExtra((x) => [...new Set([...x, 'master'])])}>
            Main
          </MenuItem>
          {(tracks ?? []).slice(0, 12).map((t) => (
            <MenuItem key={t.id} icon={<span className="size-2.5 rounded-sm" style={{ background: t.color }} />} onSelect={() => setExtra((x) => [...new Set([...x, t.id])])}>
              {t.name}
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuLabel>Ideas</MenuLabel>
          {IDEAS.map((i) => (
            <MenuItem key={i} icon={<Lightbulb />} onSelect={() => setText(i)}>
              {i}
            </MenuItem>
          ))}
        </Menu>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <AnimatePresence initial={false}>
            {chips.map((c) => (
              <ChipView key={c.key} chip={c} onRemove={() => (extra.includes(c.key.slice(2)) ? setExtra((x) => x.filter((id) => `t:${id}` !== c.key)) : setHidden((h) => [...h, c.key]))} />
            ))}
          </AnimatePresence>
        </div>
        {!compact && (
          <Tooltip content={docked ? 'Float the agent over the timeline' : count ? `Open conversation · ${count}` : 'Dock as a chat panel'}>
            <button onClick={() => onDock(!docked)} aria-label={docked ? 'Undock' : 'Open conversation'} className="relative grid size-8 shrink-0 place-items-center rounded-full text-fg-2 transition-colors hover:bg-white/[0.08] hover:text-fg">
              {docked ? <PanelBottom className="size-4" /> : <PanelLeft className="size-4" />}
              {!docked && count > 0 && <span className="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-grad px-1 text-[9px] font-bold text-white tabular-nums">{count}</span>}
            </button>
          </Tooltip>
        )}
        {!docked && (
          <button onClick={onClose} aria-label="Close the agent" className="grid size-8 shrink-0 place-items-center rounded-full text-fg-2 transition-colors hover:bg-white/[0.08] hover:text-fg">
            <X className="size-4" />
          </button>
        )}
      </div>
      <div className={cn('flex gap-2', docked ? 'flex-col' : 'items-end')}>
        <div className="relative min-w-0 flex-1">
          <textarea
            ref={ta}
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onFocus={() => setFocus(true)}
            onBlur={() => setFocus(false)}
            onKeyDown={(e) => {
              if (e.key === 'Tab' && !text && suggestion) {
                e.preventDefault()
                setText(suggestion)
              } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                send()
              } else if (e.key === 'Escape') (e.target as HTMLTextAreaElement).blur()
            }}
            className="block max-h-[140px] min-h-[26px] w-full resize-none bg-transparent py-1 text-[13.5px] leading-snug text-fg outline-none"
            aria-label="Ask the Studio Agent"
          />
          {!text && (
            <div className="pointer-events-none absolute inset-0 flex items-center gap-2 overflow-hidden py-1">
              <AnimatePresence mode="wait" initial={false}>
                <motion.span
                  key={ph}
                  initial={{ opacity: 0, y: 8, filter: 'blur(3px)' }}
                  animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                  exit={{ opacity: 0, y: -8, filter: 'blur(3px)' }}
                  transition={{ duration: 0.35, ease }}
                  className="truncate text-[13.5px] text-fg-3"
                >
                  {PLACEHOLDERS[ph]}
                </motion.span>
              </AnimatePresence>
              {suggestion && focus && <span className="shrink-0 rounded-md border border-line-strong px-1.5 py-px text-[10.5px] font-medium text-fg-3">Tab</span>}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2">
          <ModelPicker value={llm} onChange={setLlm} align="end" className="h-7 max-w-[150px] border-transparent bg-transparent px-1.5 text-[12px] hover:bg-white/[0.06] max-md:max-w-[110px]" />
          {busy ? (
            <motion.button whileTap={{ scale: 0.9 }} onClick={() => stopAgent(projectId)} aria-label="Stop" className="grid size-8 shrink-0 place-items-center rounded-full bg-white/[0.12] text-fg transition-colors hover:bg-white/[0.18]">
              <Square className="size-3 fill-current" />
            </motion.button>
          ) : (
            <motion.button
              whileTap={{ scale: 0.9 }}
              onClick={send}
              disabled={!text.trim() || !llm}
              aria-label="Send"
              className={cn('grid size-8 shrink-0 place-items-center rounded-full transition-[background,color,box-shadow] duration-200', text.trim() && llm ? 'bg-grad text-white shadow-[0_6px_16px_-6px_color-mix(in_oklab,var(--accent)_80%,transparent)]' : 'bg-white/[0.07] text-fg-3')}
            >
              <ArrowUp className="size-4" strokeWidth={2.5} />
            </motion.button>
          )}
        </div>
      </div>
      {!llm && <div className="text-[11px] text-warning">Add a text model in Connectors to talk to the agent.</div>}
    </div>
  )
}

// ─── Messages ────────────────────────────────────────────────────────────────

const Md = memo(function Md({ text }: { text: string }) {
  return (
    <div className="prose-stitch selectable text-[12.5px] max-md:break-words">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  )
})

function callIcon(name: string): React.JSX.Element {
  if (name === 'generate_audio') return <Sparkles />
  if (name === 'create_plugin') return <Wand2 />
  if (name.includes('effect')) return <SlidersVertical />
  if (name.includes('midi')) return <Music />
  if (name.includes('clip')) return <Scissors />
  return <AudioLines />
}

const CALL_LABEL: Record<string, string> = {
  get_project: 'Reading the project',
  list_effect_types: 'Looking up effects',
  add_track: 'Adding a track',
  remove_track: 'Removing a track',
  update_track: 'Changing a track',
  add_effect: 'Adding an effect',
  update_effect: 'Tweaking an effect',
  remove_effect: 'Removing an effect',
  set_tempo: 'Setting the tempo',
  set_loop: 'Setting the loop',
  move_clip: 'Moving a clip',
  split_clip: 'Splitting a clip',
  delete_clips: 'Deleting clips',
  add_midi_clip: 'Writing MIDI',
  generate_audio: 'Generating audio',
  create_plugin: 'Designing a plugin',
  transport: 'Transport',
  undo: 'Undo'
}

function JobLine({ id }: { id: string }): React.JSX.Element | null {
  const job = useGen((s) => s.jobs[id])
  if (!job) return null
  const p = job.progress?.max ? job.progress.value / job.progress.max : undefined
  return (
    <div className="mt-1.5 flex flex-col gap-1">
      <div className="text-[10.5px] text-fg-3">{jobStatusText(job)}</div>
      {(job.status === 'queued' || job.status === 'running') && <ProgressBar value={p} />}
    </div>
  )
}

function CallRow({ call }: { call: AgentCall }): React.JSX.Element {
  return (
    <motion.div layout initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={springSoft} className="rounded-xl border border-line bg-white/[0.03] px-2.5 py-2">
      <div className="flex items-center gap-2 text-[11.5px]">
        <span className={cn('grid size-5 shrink-0 place-items-center rounded-md [&>svg]:size-3', call.status === 'error' ? 'bg-danger/15 text-danger' : 'bg-[color-mix(in_oklab,var(--accent)_18%,transparent)] text-accent')}>{callIcon(call.name)}</span>
        <span className={cn('min-w-0 flex-1', call.status === 'error' ? 'text-danger' : 'text-fg-2')}>{call.status === 'running' ? (call.status_text ?? `${CALL_LABEL[call.name] ?? call.name}…`) : (call.summary ?? CALL_LABEL[call.name] ?? call.name)}</span>
        {call.status === 'running' ? <Spinner className="size-3.5 text-accent" /> : call.status === 'done' ? <Check className="size-3.5 text-success" /> : <X className="size-3.5 text-danger" />}
      </div>
      {call.status === 'running' && call.jobIds?.map((id) => <JobLine key={id} id={id} />)}
    </motion.div>
  )
}

function MessageView({ m, live }: { m: AgentMsg; live: boolean }): React.JSX.Element | null {
  if (m.role === 'tool') return null
  if (m.role === 'user')
    return (
      <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={springSoft} className="flex flex-col items-end gap-1">
        <div className="selectable max-w-[88%] rounded-2xl rounded-br-md border border-line bg-white/[0.07] px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap">{m.content}</div>
        {!!m.context?.length && <div className="max-w-[88%] truncate text-right text-[10px] text-fg-3">{m.context.map((c) => c.replace(/\s*\(id [^)]*\)|, selected|, attached/g, '')).join(' · ')}</div>}
      </motion.div>
    )
  const thinking = live && !m.content && !m.calls?.length
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={springSoft} className="flex flex-col gap-1.5">
      {m.reasoning && <ThinkingBlock reasoning={m.reasoning} live={live && !m.content} />}
      {thinking && !m.reasoning && (
        <div className="flex items-center gap-2 text-[12px] text-fg-3">
          <Spinner className="size-3.5" /> Thinking…
        </div>
      )}
      {m.content && <Md text={m.content} />}
      {m.calls?.map((c) => <CallRow key={c.id} call={c} />)}
    </motion.div>
  )
}

function Conversation({ projectId, onIdea }: { projectId: string; onIdea: (t: string) => void }): React.JSX.Element {
  const msgs = useAgent((s) => s.convos[projectId]) ?? []
  const busy = useAgent((s) => !!s.busy[projectId])
  const end = useRef<HTMLDivElement>(null)
  const last = msgs[msgs.length - 1]
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })
  }, [msgs.length, last?.content, last?.calls?.length])
  if (!msgs.length)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
        <p className="max-w-[240px] text-[12.5px] leading-relaxed text-fg-3">Describe a section or ask for ideas to start a conversation with the Studio Agent.</p>
        <div className="flex flex-col items-center gap-1.5">
          {IDEAS.slice(0, 3).map((i) => (
            <button key={i} onClick={() => onIdea(i)} className="rounded-full border border-line bg-white/[0.03] px-3 py-1 text-[11.5px] text-fg-2 transition-colors hover:border-line-strong hover:text-fg">
              {i}
            </button>
          ))}
        </div>
      </div>
    )
  const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant')
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3.5 py-3">
      {msgs.map((m) => (
        <MessageView key={m.id} m={m} live={busy && m.id === lastAssistant?.id} />
      ))}
      <div ref={end} />
    </div>
  )
}

/** Floating mode: the latest exchange, compact, above the input. */
function LatestStrip({ projectId, onOpen }: { projectId: string; onOpen: () => void }): React.JSX.Element | null {
  const msgs = useAgent((s) => s.convos[projectId])
  const busy = useAgent((s) => !!s.busy[projectId])
  const [shown, setShown] = useState(true)
  const lastUser = msgs ? [...msgs].reverse().findIndex((m) => m.role === 'user') : -1
  const recent = msgs && lastUser >= 0 ? msgs.slice(msgs.length - 1 - lastUser) : []
  const calls = recent.flatMap((m) => m.calls ?? [])
  const reply = [...recent].reverse().find((m) => m.role === 'assistant' && m.content)?.content
  useEffect(() => setShown(true), [msgs?.length])
  if (!recent.length || !shown || (!busy && !reply && !calls.length)) return null
  return (
    <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
      <div className="mx-3.5 mt-3 flex max-h-[180px] flex-col gap-1.5 overflow-y-auto rounded-xl border border-line bg-black/20 p-2.5">
        {calls.slice(-4).map((c) => (
          <CallRow key={c.id} call={c} />
        ))}
        {reply ? <Md text={reply} /> : busy && !calls.length ? <div className="flex items-center gap-2 text-[12px] text-fg-3"><Spinner className="size-3.5" /> Thinking…</div> : null}
        <div className="flex justify-end gap-3 pt-0.5">
          <button onClick={onOpen} className="text-[11px] font-medium text-fg-3 hover:text-fg">
            Open conversation
          </button>
          {!busy && (
            <button onClick={() => setShown(false)} className="text-[11px] font-medium text-fg-3 hover:text-fg">
              Hide
            </button>
          )}
        </div>
      </div>
    </motion.div>
  )
}

// ─── The agent ───────────────────────────────────────────────────────────────

function Beta(): React.JSX.Element {
  return <span className="rounded-full border border-[color-mix(in_oklab,var(--accent)_60%,transparent)] bg-[var(--panel-solid)] px-1.5 py-px text-[9px] font-bold tracking-[0.12em] text-accent">BETA</span>
}

/** The Studio Agent chat: floating over the timeline, or docked as a panel (`docked`). */
export function StudioAgent({ docked, onDock, onClose }: { docked: boolean; onDock: (docked: boolean) => void; onClose: () => void }): React.JSX.Element {
  const projectId = useDaw((s) => s.project?.id)
  const msgs = useAgent((s) => (projectId ? s.convos[projectId] : undefined))
  const busy = useAgent((s) => (projectId ? !!s.busy[projectId] : false))
  const [seed, setSeed] = useState<string | null>(null)
  useEffect(() => {
    if (projectId) loadConvo(projectId)
  }, [projectId])
  const count = (msgs ?? []).filter((m) => m.role === 'user').length
  if (!projectId) return <div />

  if (docked)
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col">
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3.5">
          <Sparkles className="size-4 text-accent" />
          <span className="text-[13px] font-semibold tracking-tight">Studio Agent</span>
          <Beta />
          <div className="ml-auto flex items-center gap-0.5">
            <Tooltip content="New conversation">
              <button disabled={busy || !count} onClick={() => clearConvo(projectId)} aria-label="New conversation" className="grid size-7.5 place-items-center rounded-lg text-fg-3 transition-colors hover:bg-white/[0.07] hover:text-fg disabled:opacity-40">
                <SquarePen className="size-3.5" />
              </button>
            </Tooltip>
            <Tooltip content="Close">
              <button onClick={onClose} aria-label="Close the agent" className="grid size-7.5 place-items-center rounded-lg text-fg-3 transition-colors hover:bg-white/[0.07] hover:text-fg">
                <X className="size-3.5" />
              </button>
            </Tooltip>
          </div>
        </div>
        <Conversation projectId={projectId} onIdea={(t) => setSeed(t)} />
        <div className="shrink-0 p-3">
          <Composer seed={seed} onSeeded={() => setSeed(null)} projectId={projectId} docked onDock={onDock} onClose={onClose} count={count} />
        </div>
      </div>
    )

  return (
    <motion.div layout transition={spring} className="glass-strong relative w-full rounded-[22px] shadow-[0_24px_60px_-18px_rgb(0_0_0/0.75),0_0_0_1px_var(--line)]">
      <div className="absolute -top-2.5 right-12">
        <Beta />
      </div>
      <AnimatePresence initial={false}>
        <LatestStrip projectId={projectId} onOpen={() => onDock(true)} />
      </AnimatePresence>
      <Composer projectId={projectId} docked={false} onDock={onDock} onClose={onClose} count={count} />
    </motion.div>
  )
}
