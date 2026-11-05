// The story column: AI passages, player actions, streaming text and media.
import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronLeft, ChevronRight, Clapperboard, Eye, Pencil, RefreshCw, Slash, Trash2, Volume2 } from 'lucide-react'
import type { Adventure, ID, StoryAction } from '@shared/types'
import { Tooltip } from '@/components/ui/overlay'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { isTouch, useCompact } from '@/lib/platform'
import { useHasRecipeKind } from '@/stores/gen'
import { ThinkingBlock } from '@/features/create/Messages'
import { isAiAction, playerLine } from '../engine/text'
import { storyThinking, type ThinkingChoice } from '../engine/thinking'
import { ActionIcon } from './bits'
import { TurnMedia } from './TurnMedia'
import type { PlayController, Streaming } from './usePlay'
import { useRecent } from '@/lib/recent'
import type { StoryAside } from '@shared/story-game'
import { AsideCard, GameBox, ScenePicture, PassageText } from './GameCards'
import { infoPanelOn, useStoryCommands } from '../engine/game'

function norm(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n')
}

function ToolButton({ label, onClick, children, disabled }: { label: string; onClick: () => void; children: React.ReactNode; disabled?: boolean }): React.JSX.Element {
  return (
    <Tooltip content={label}>
      <button
        onClick={(e) => {
          e.stopPropagation()
          onClick()
        }}
        disabled={disabled}
        aria-label={label}
        className="grid size-7 place-items-center rounded-lg text-fg-3 transition hover:bg-[color-mix(in_oklab,var(--fg)_10%,transparent)] hover:text-fg disabled:opacity-40"
      >
        {children}
      </button>
    </Tooltip>
  )
}

type Tool = { label: string; icon: ReactNode; onClick: () => void; disabled?: boolean }

/** Touch: the passage's tools as a row of labelled chips under the tapped passage. */
function ToolRow({ tools, onDone }: { tools: Tool[]; onDone: () => void }): React.JSX.Element {
  return (
    <motion.div
      initial={{ opacity: 0, y: -6, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -4, scale: 0.98, transition: { duration: 0.14 } }}
      transition={{ duration: 0.26, ease }}
      className="flex origin-top-left flex-wrap gap-1.5 pt-2.5 pb-1 font-sans"
    >
      {tools.map((x) => (
        <button
          key={x.label}
          onClick={(e) => {
            e.stopPropagation()
            onDone()
            x.onClick()
          }}
          disabled={x.disabled}
          className="flex h-9 items-center gap-1.5 rounded-full border border-line bg-[var(--panel)] px-3.5 text-[12px] font-medium text-fg-2 backdrop-blur-xl transition-[transform,opacity] duration-150 active:scale-95 disabled:opacity-40 [&>svg]:size-3.5 [&>svg]:text-accent"
        >
          {x.icon}
          {x.label}
        </button>
      ))}
    </motion.div>
  )
}

function Editor({ text, onDone, className }: { text: string; onDone: (t: string | null) => void; className?: string }): React.JSX.Element {
  const ref = useRef<HTMLTextAreaElement>(null)
  const [v, setV] = useState(text)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [v])
  return (
    <textarea
      ref={ref}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => onDone(v)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          onDone(null)
        }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) onDone(v)
      }}
      className={cn('block w-full resize-none overflow-hidden rounded-lg bg-[color-mix(in_oklab,var(--fg)_5%,transparent)] px-2 py-1 -mx-2 -my-1 outline-none ring-1 ring-[color-mix(in_oklab,var(--accent)_45%,transparent)]', className)}
      style={{ font: 'inherit', lineHeight: 'inherit', color: 'inherit', width: 'calc(100% + 16px)' }}
    />
  )
}

/** The model's thinking above a passage: `open` = shown open from the start, `forced` = cut at its budget. */
function Thinking({ reasoning, ms, live, open, forced }: { reasoning: string; ms?: number; live: boolean; open?: boolean; forced?: boolean }): React.JSX.Element {
  return (
    <div className="mb-1.5 flex items-start gap-3 font-sans" style={{ fontSize: 13, lineHeight: 1.5 }}>
      <div className="min-w-0 flex-1">
        <ThinkingBlock reasoning={reasoning} ms={ms} live={live} defaultOpen={open} />
      </div>
      {forced && !live && (
        <Tooltip content="Stitch stopped the thinking at its budget and the passage carried on without it.">
          <span className="mt-0.5 shrink-0 rounded-full border border-line px-2 py-px text-[11px] font-medium text-fg-3 max-md:mt-1.5">Stopped at its budget</span>
        </Tooltip>
      )}
    </div>
  )
}

function StreamingText({ s, animate, show, boxes }: { s: Streaming; animate: boolean; show: ThinkingChoice['show']; boxes: boolean }): React.JSX.Element {
  // Hidden thinking: the waiting dots until the passage starts.
  const thinking = show !== 'hidden' && !!s.reasoning
  if (!s.text && thinking) return <Thinking reasoning={s.reasoning} live open={show === 'open'} />
  if (!s.text) {
    return (
      <span className="inline-flex items-center gap-1.5 py-2 text-[0.85em] text-fg-3">
        {[0, 1, 2].map((i) => (
          <span key={i} className="typing-dot size-1.5 rounded-full bg-accent" style={{ animationDelay: `${i * 0.15}s`, animationDuration: '1s', '--td-lo': 0.2, '--td-y': '-3px' } as React.CSSProperties} />
        ))}
      </span>
    )
  }
  return (
    <>
      {thinking && <Thinking reasoning={s.reasoning} ms={s.thinkMs} live={false} open={show === 'open'} />}
      <span className="whitespace-pre-wrap">
      {s.text.includes('```') ? (
        // A status box being written: a card as it fills (or left out while the info panel is off).
        <PassageText text={s.text} boxes={boxes} />
      ) : animate
        ? s.chunks.map((c, i) => (
            <span key={i} className="st-token">
              {c}
            </span>
          ))
        : s.text}
      <span className="st-caret" />
      </span>
    </>
  )
}

const Passage = memo(function Passage({
  adv,
  a,
  isLast,
  fresh,
  streaming,
  ctl,
  animateText,
  onOpen,
  touch,
  selected,
  onSelect,
  turn,
  latestAi
}: {
  adv: Adventure
  a: StoryAction
  /** The story game's turn number at this passage, and whether it's the newest AI passage (its box opens). */
  turn: number
  latestAi: boolean
  isLast: boolean
  fresh: boolean
  streaming: Streaming | null
  ctl: PlayController
  animateText: boolean
  onOpen: (id: ID) => void
  /** Touch layout: tap selects the passage and shows its tools (no hover). */
  touch: boolean
  selected: boolean
  onSelect: (id: ID | null) => void
}): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  // Clips only where a video recipe exists (not on the phone offline).
  const clips = useHasRecipeKind('video')
  const ai = isAiAction(a)
  const live = streaming?.retry && streaming.targetId === a.id
  const pending = ctl.pending[a.id]
  const alts = a.alternates ?? []
  const altIdx = alts.indexOf(a.text)
  // Session thoughts first, then whatever was saved with the passage (shown on the newest, or on every passage that
  // kept it when the story keeps all of it).
  const { show, keep } = storyThinking(adv.settings)
  const thought = ctl.thoughts[a.id] ?? (a.reasoning ? { text: a.reasoning, ms: a.thinkingMs ?? 0, forced: a.thinkingForced } : undefined)

  const done = (t: string | null): void => {
    setEditing(false)
    if (t === null || t === a.text) return
    if (!t.trim()) void ctl.remove(a.id)
    else void ctl.edit(a.id, t)
  }

  const tools: Tool[] = [
    ...(ai
      ? [
          { label: 'See this moment', icon: <Eye className="size-3.5" />, onClick: () => void ctl.see(a.id), disabled: !!pending?.see },
          ...(clips ? [{ label: 'Animate', icon: <Clapperboard className="size-3.5" />, onClick: () => void ctl.animate(a.id), disabled: !!pending?.animate }] : []),
          { label: 'Narrate', icon: <Volume2 className="size-3.5" />, onClick: () => void ctl.narrate(a.id), disabled: !!pending?.narrate }
        ]
      : []),
    ...(a.type === 'see' ? [{ label: 'See again', icon: <RefreshCw className="size-3.5" />, onClick: () => void ctl.see(a.id, a.text || undefined), disabled: !!pending?.see }] : []),
    ...(a.type !== 'see' ? [{ label: 'Edit', icon: <Pencil className="size-3.5" />, onClick: () => setEditing(true) }] : []),
    { label: 'Delete', icon: <Trash2 className="size-3.5" />, onClick: () => void ctl.remove(a.id) }
  ]

  const toolbar = touch ? null : (
    <div className="pointer-events-none absolute -top-3 right-0 z-10 flex items-center gap-0.5 rounded-xl border border-line bg-[var(--panel)] p-0.5 opacity-0 shadow-[0_10px_30px_-12px_rgb(0_0_0/0.6)] backdrop-blur-xl transition-all duration-200 group-hover:pointer-events-auto group-hover:-translate-y-1 group-hover:opacity-100">
      {tools.map((x) => (
        <ToolButton key={x.label} label={x.label} onClick={x.onClick} disabled={x.disabled}>
          {x.icon}
        </ToolButton>
      ))}
    </div>
  )
  const toolRow = <AnimatePresence initial={false}>{touch && selected && !editing && <ToolRow key="tools" tools={tools} onDone={() => onSelect(null)} />}</AnimatePresence>
  // Desktop: click edits in place. Touch: tap selects (tools appear), Edit is one of the tools.
  const tap = (edit: () => void): void => {
    if (!touch) return edit()
    if (!editing) onSelect(selected ? null : a.id)
  }

  if (!ai) {
    return (
      <motion.div layout="position" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="group relative my-5" data-passage={a.id}>
        {toolbar}
        <div className="flex items-start gap-2.5" style={{ color: 'var(--st-muted)' }}>
          <span className="mt-[0.3em] h-[1.35em] w-[7px] shrink-0 rounded-l-[4px] border-y-2 border-l-2 border-[color-mix(in_oklab,var(--accent)_75%,transparent)]" />
          <span className="mt-[0.38em] shrink-0 text-accent">
            <ActionIcon type={a.type} className="size-[0.95em]" />
          </span>
          <div className="min-w-0 flex-1 cursor-text" onClick={() => tap(() => a.type !== 'see' && setEditing(true))}>
            {editing ? (
              <Editor text={a.text} onDone={done} />
            ) : a.command ? (
              <p className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] px-2 py-0.5 font-sans text-[0.8em] font-semibold text-accent">
                  <Slash className="size-[0.85em]" />
                  {a.command.name}
                </span>
                {a.command.input && <span className="whitespace-pre-wrap">{a.command.input}</span>}
              </p>
            ) : (
              <p className="whitespace-pre-wrap">{a.type === 'see' ? (a.text ? `You see ${a.text.replace(/^you see\s+/i, '')}` : 'You look around.') : playerLine(a.type, a.text)}</p>
            )}
          </div>
        </div>
        <div className="pl-[34px]">
          {toolRow}
          <TurnMedia adv={adv} action={a} pending={pending} onOpen={onOpen} onAnimate={() => void ctl.animate(a.id)} autoplay={ctl.autoplay} />
        </div>
      </motion.div>
    )
  }

  return (
    <motion.div layout="position" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.5, ease }} className="group relative my-3" data-passage={a.id}>
      {!live && toolbar}
      <div
        className={cn(
          '-mx-4 rounded-2xl px-4 py-2 transition-[background-color,box-shadow] duration-700 max-md:-mx-3 max-md:px-3',
          (fresh || live) && 'bg-[color-mix(in_oklab,var(--accent)_7%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_12%,transparent)]',
          touch && selected && !fresh && !live && 'bg-[color-mix(in_oklab,var(--fg)_5%,transparent)] duration-300'
        )}
      >
        {thought && !live && show !== 'hidden' && (isLast || keep === 'all') && <Thinking reasoning={thought.text} ms={thought.ms} live={false} forced={thought.forced} />}
        <div className="cursor-text" onClick={() => !live && tap(() => setEditing(true))} style={{ color: 'var(--st-text)' }}>
          {live && streaming ? (
            <StreamingText s={streaming} animate={animateText} show={show} boxes={infoPanelOn(adv)} />
          ) : editing ? (
            <Editor text={a.text} onDone={done} className="whitespace-pre-wrap" />
          ) : (
            <PassageText text={norm(a.text)} boxes={infoPanelOn(adv)} className={cn('whitespace-pre-wrap', fresh ? 'st-fresh-line' : 'st-stale-line')} />
          )}
        </div>
        {isLast && alts.length > 1 && !live && (
          <div className="mt-2 flex items-center gap-1 text-[12px] text-fg-3 max-md:-ml-2 max-md:gap-0.5 max-md:font-sans">
            <button onClick={() => void ctl.cycle(a.id, -1)} className="grid size-6 place-items-center rounded-md hover:bg-white/10 hover:text-fg max-md:size-9 max-md:rounded-full max-md:active:bg-white/10" aria-label="Previous version">
              <ChevronLeft className="size-3.5 max-md:size-4" />
            </button>
            <span className="tabular-nums">
              {altIdx < 0 ? '·' : altIdx + 1} / {alts.length}
            </span>
            <button onClick={() => void ctl.cycle(a.id, 1)} className="grid size-6 place-items-center rounded-md hover:bg-white/10 hover:text-fg max-md:size-9 max-md:rounded-full max-md:active:bg-white/10" aria-label="Next version">
              <ChevronRight className="size-3.5 max-md:size-4" />
            </button>
          </div>
        )}
        {toolRow}
        {!live && <ScenePicture adv={adv} action={a} onOpen={onOpen} />}
        {!live && <GameBox adv={adv} action={a} turn={turn} latest={latestAi} />}
      </div>
      <TurnMedia adv={adv} action={a} pending={pending} onOpen={onOpen} onAnimate={() => void ctl.animate(a.id)} autoplay={ctl.autoplay} />
    </motion.div>
  )
})

export function StoryView({ adv, ctl, animateText, onOpen }: { adv: Adventure; ctl: PlayController; animateText: boolean; onOpen: (id: ID) => void }): React.JSX.Element {
  const s = ctl.streaming
  const newStream = s && !s.retry
  const { show } = storyThinking(adv.settings)
  const touch = useCompact() || isTouch
  const [sel, setSel] = useState<ID | null>(null)
  // Tapping anywhere outside the selected passage puts its tools away.
  useEffect(() => {
    if (!sel) return
    const away = (e: PointerEvent): void => {
      if (!(e.target as HTMLElement | null)?.closest?.(`[data-passage="${sel}"]`)) setSel(null)
    }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [sel])
  // A long story opens on its latest stretch; earlier passages come in as you scroll up (`lib/recent`).
  const { start, top } = useRecent(adv.actions.length, adv.id)
  // The story game: each passage's turn number, the newest AI passage (its box opens), and the slash commands answered
  // out of the story, each after the passage it followed (one whose passage is gone goes at the end).
  const turns: number[] = []
  let count = 0
  let latestAi = -1
  adv.actions.forEach((a, i) => {
    if (a.type === 'continue') count++
    turns.push(count)
    if ((a.type === 'continue' || a.type === 'start') && a.text.trim()) latestAi = i
  })
  const commands = useStoryCommands(adv)
  const ids = new Set(adv.actions.map((a) => a.id))
  const asides = new Map<string, StoryAside[]>()
  const loose: StoryAside[] = []
  for (const x of adv.asides ?? []) {
    if (ctl.aside?.id === x.id) continue
    if (x.after && ids.has(x.after)) asides.set(x.after, [...(asides.get(x.after) ?? []), x])
    else loose.push(x)
  }
  const retryAside = (x: StoryAside): void => {
    const cmd = commands.find((c) => c.id === x.command.id) ?? commands.find((c) => c.name === x.command.name)
    if (cmd) void ctl.command(cmd, x.input ?? '', x.id)
  }
  const asideCard = (x: StoryAside): React.JSX.Element => <AsideCard key={x.id} aside={x} onRemove={() => void ctl.removeAside(x.id)} onRetry={ctl.busy ? undefined : () => retryAside(x)} />
  return (
    <div>
      {start > 0 && <div ref={top} aria-hidden className="h-px" />}
      <AnimatePresence initial={false}>
        {adv.actions.slice(start).flatMap((a, i) => [
          <Passage
            key={a.id}
            adv={adv}
            a={a}
            isLast={start + i === adv.actions.length - 1}
            fresh={ctl.freshId === a.id}
            streaming={s?.retry && s.targetId === a.id ? s : null}
            ctl={ctl}
            animateText={animateText}
            onOpen={onOpen}
            touch={touch}
            selected={sel === a.id}
            onSelect={setSel}
            turn={turns[start + i]}
            latestAi={start + i === latestAi}
          />,
          ...(asides.get(a.id) ?? []).map(asideCard)
        ])}
        {loose.map(asideCard)}
        {ctl.aside && <AsideCard key={ctl.aside.id} aside={ctl.aside} live />}
      </AnimatePresence>
      {newStream && s && (
        <motion.div key={s.targetId} layout="position" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.3 }} className="my-3">
          <div className="-mx-4 rounded-2xl bg-[color-mix(in_oklab,var(--accent)_7%,transparent)] px-4 py-2 max-md:-mx-3 max-md:px-3 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_12%,transparent)]" style={{ color: 'var(--st-text)' }}>
            <StreamingText s={s} animate={animateText} show={show} boxes={infoPanelOn(adv)} />
          </div>
        </motion.div>
      )}
    </div>
  )
}
