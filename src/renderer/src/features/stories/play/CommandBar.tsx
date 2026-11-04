// Bottom command row (Take a Turn / Continue / Retry / Erase) and the turn
// input with Do / Say / Story / See modes and the narrator's thinking effort.
import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUp, ChevronDown, Eraser, FastForward, PenLine, RotateCcw, Slash, Square, TriangleAlert, X } from 'lucide-react'
import type { AdventureSettings } from '@shared/types'
import { parseSlash, type StoryCommand } from '@shared/story-game'
import { filterCommands, SlashMenu } from './SlashMenu'
import { SuggestedReplies } from './Replies'
import { Menu, MenuItem, Popover, Tooltip } from '@/components/ui/overlay'
import { LiquidGroup } from '@/components/ui/liquid'
import type { LlmChoice } from '@/lib/llm'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { ActionIcon, CmdButton, useTheme } from './bits'
import { StoryEffortPill } from './StoryThinking'
import type { PlayController, TurnMode } from './usePlay'
import { GlowRing } from '@/components/ui/misc'

const MODES: { value: TurnMode; label: string; hint: string; placeholder: string }[] = [
  { value: 'do', label: 'Do', hint: 'Take an action', placeholder: 'What do you do?' },
  { value: 'say', label: 'Say', hint: 'Speak out loud', placeholder: 'What do you say?' },
  { value: 'story', label: 'Story', hint: 'Write what happens next', placeholder: 'What happens next?' },
  { value: 'see', label: 'See', hint: 'Render an image of the moment', placeholder: 'What do you want to see? (empty = this moment)' }
]

/** Keeps the keyboard up: tapping these controls must not blur the turn input. */
const keepFocus = (e: React.MouseEvent): void => e.preventDefault()

/** Phones: the four modes as a thumb-sized segmented row above the input. */
function ModeTabs({ mode, onChange, className }: { mode: TurnMode; onChange: (m: TurnMode) => void; className?: string }): React.JSX.Element {
  const t = useTheme()
  const r = t.id === 'cyber' ? 0 : 14
  return (
    <LiquidGroup
      active={mode}
      round={r}
      surface="bg-[color-mix(in_oklab,var(--accent)_16%,transparent)]"
      rim="stroke-[color-mix(in_oklab,var(--accent)_38%,transparent)]"
      className={cn('grid grid-cols-4 gap-1 border border-line bg-[var(--panel)] p-1 shadow-[0_18px_40px_-20px_rgb(0_0_0/0.7)] backdrop-blur-2xl', className)}
      style={{ borderRadius: r + 4 }}
    >
      {MODES.map((x) => {
        const active = x.value === mode
        return (
          <button
            key={x.value}
            data-liquid={x.value}
            onMouseDown={keepFocus}
            onClick={() => onChange(x.value)}
            aria-pressed={active}
            className={cn('relative flex h-10 items-center justify-center gap-1.5 text-[12.5px] font-semibold transition-colors duration-200', active ? 'text-fg' : 'text-fg-3')}
            style={{ borderRadius: r }}
          >
            <span className={cn('relative transition-colors', active && 'text-accent')}>
              <ActionIcon type={x.value} className="size-3.5" />
            </span>
            <span className="relative">{x.label}</span>
          </button>
        )
      })}
    </LiquidGroup>
  )
}

export function CommandBar({
  ctl,
  settings,
  open,
  setOpen,
  onDraft,
  model,
  onSettings,
  commands = [],
  storyCommandIds,
  onManageCommands,
  replies = []
}: {
  ctl: PlayController
  settings: AdventureSettings
  open: boolean
  setOpen: (o: boolean) => void
  /** Whether a turn is typed but not sent (the bar stays put while it is). */
  onDraft?: (has: boolean) => void
  /** The story model and a settings setter: the narrator's thinking effort pill (models that think). */
  model?: LlmChoice
  onSettings?: (p: Partial<AdventureSettings>) => void
  /** Slash commands this story offers (`@shared/story-game`), and which of them are its own. */
  commands?: StoryCommand[]
  storyCommandIds?: Set<string>
  onManageCommands?: () => void
  /** Suggested replies for the newest passage (chips over the box). */
  replies?: string[]
}): React.JSX.Element {
  const t = useTheme()
  const phone = useCompact()
  const [mode, setMode] = useState<TurnMode>('do')
  const [text, setText] = useState('')
  // A slash command picked (a chip in the box), and the list above the box while "/" is typed.
  const [cmd, setCmd] = useState<StoryCommand | null>(null)
  const [slash, setSlash] = useState<{ query: string; active: number } | null>(null)
  const matches = slash ? filterCommands(commands, slash.query) : []
  const hasDraft = text.trim().length > 0 || !!cmd
  useEffect(() => onDraft?.(hasDraft), [hasDraft, onDraft])
  const area = useRef<HTMLTextAreaElement>(null)
  const compact = settings.compactButtons
  const m = MODES.find((x) => x.value === mode)!
  const warn = settings.contextWarning && ctl.lastCtx && (ctl.lastCtx.droppedCards > 0 || ctl.lastCtx.tokens > ctl.lastCtx.budget)

  useEffect(() => {
    if (open) requestAnimationFrame(() => area.current?.focus())
  }, [open, mode])

  useEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, phone ? 140 : 180)}px`
  }, [text, open, phone])

  const send = async (): Promise<void> => {
    if (ctl.busy) return
    const v = text
    const picked = cmd ?? undefined
    // "/recap" typed out in full counts as the command too.
    const typed = picked ? undefined : parseSlash(v, commands)
    setText('')
    setCmd(null)
    setSlash(null)
    if (!settings.stickyInput) setOpen(false)
    if (picked) await ctl.command(picked, v.trim())
    else if (typed) await ctl.command(typed.command, typed.input)
    else await ctl.submit(mode, v)
  }

  const pick = (c: StoryCommand): void => {
    setCmd(c)
    setSlash(null)
    setText((v) => v.replace(/^\/[\p{L}\p{N}_-]*\s*/u, ''))
    requestAnimationFrame(() => area.current?.focus())
  }

  const typing = (v: string): void => {
    setText(v)
    if (cmd || !commands.length) return
    const m = v.match(/^\/([\p{L}\p{N}_-]*)(\s)?/u)
    if (!m) return setSlash(null)
    const exact = commands.find((c) => c.name === m[1].toLowerCase())
    // "/inner " — a space after a whole name makes it the chip.
    if (m[2] && exact) {
      setCmd(exact)
      setSlash(null)
      setText(v.slice(m[0].length))
      return
    }
    setSlash(m[2] ? null : { query: m[1], active: 0 })
  }

  const cycle = (dir: 1 | -1): void => {
    const i = MODES.findIndex((x) => x.value === mode)
    setMode(MODES[(i + dir + MODES.length) % MODES.length].value)
  }

  const warnText = ctl.lastCtx
    ? ctl.lastCtx.droppedCards > 0
      ? `${ctl.lastCtx.droppedCards} triggered story card${ctl.lastCtx.droppedCards === 1 ? '' : 's'} didn't fit in the context`
      : 'The context is over budget'
    : ''
  const warnBadge = (
    <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} transition={spring} className={cn('grid size-8 shrink-0 place-items-center rounded-full bg-warning/15 text-warning', phone && 'size-9 border border-warning/25 backdrop-blur-xl')}>
      <TriangleAlert className="size-4" />
    </motion.span>
  )

  const radius = t.button.radius
  // Taps on the pill keep the keyboard up on phones.
  const effort = onSettings ? (
    <span onMouseDown={keepFocus} className="contents">
      <StoryEffortPill settings={settings} model={model} onSettings={onSettings} className={phone ? 'max-md:h-10 rounded-xl px-3' : 'mb-1.5'} />
    </span>
  ) : null
  const showReplies = !ctl.busy && !hasDraft && !slash ? replies : []
  return (
    <div className="pointer-events-auto flex w-full flex-col items-center gap-2">
      <SuggestedReplies
        replies={showReplies}
        onSend={(mode, v) => {
          if (ctl.busy) return
          if (!settings.stickyInput) setOpen(false)
          void ctl.submit(mode, v)
        }}
        onEdit={(mode, v) => {
          setMode(mode)
          setText(v)
          setOpen(true)
          requestAnimationFrame(() => area.current?.focus())
        }}
      />
      <AnimatePresence mode="wait" initial={false}>
        {open ? (
          <motion.div
            key="input"
            initial={{ opacity: 0, y: 14, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.98, transition: { duration: 0.16 } }}
            transition={spring}
            className="w-full"
            // Phones: the Android back button closes open layers via Escape.
            {...(phone ? { role: 'dialog', 'aria-label': 'Take a turn', 'data-state': 'open' } : {})}
          >
            {phone && (
              <div className="mb-2 flex items-center gap-2">
                <ModeTabs mode={mode} onChange={setMode} className="min-w-0 flex-1" />
                {effort}
              </div>
            )}
            <div className="relative">
              <AnimatePresence>
                {slash && (
                  <SlashMenu
                    commands={matches}
                    storyIds={storyCommandIds ?? new Set()}
                    active={Math.min(slash.active, Math.max(0, matches.length - 1))}
                    onActive={(i) => setSlash((s) => (s ? { ...s, active: i } : s))}
                    onPick={pick}
                    onManage={
                      onManageCommands &&
                      (() => {
                        setSlash(null)
                        onManageCommands()
                      })
                    }
                  />
                )}
              </AnimatePresence>
            <div className="relative" style={{ borderRadius: t.id === 'cyber' ? 0 : 20, clipPath: t.button.clip }}>
              {/* The lit outline (`.glow-border`'s light) while the turn is typed. */}
              <GlowRing />
            <div className="flex items-end gap-2 border border-line-strong bg-[var(--panel)] p-2 shadow-[0_24px_60px_-20px_rgb(0_0_0/0.7)] backdrop-blur-2xl max-md:gap-1.5 max-md:p-1.5" style={{ borderRadius: t.id === 'cyber' ? 0 : 20 }}>
              {!phone && (
                <Menu
                  side="top"
                  trigger={
                    <button className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl border border-line bg-[color-mix(in_oklab,var(--fg)_6%,transparent)] px-3 text-[13px] font-semibold text-fg transition hover:border-line-strong">
                      <span className="text-accent">
                        <ActionIcon type={mode} />
                      </span>
                      {m.label}
                      <ChevronDown className="size-3.5 text-fg-3" />
                    </button>
                  }
                >
                  {MODES.map((x) => (
                    <MenuItem key={x.value} icon={<ActionIcon type={x.value} />} hint={x.hint} onSelect={() => setMode(x.value)}>
                      {x.label}
                    </MenuItem>
                  ))}
                </Menu>
              )}
              {!phone && effort}
              {commands.length > 0 && !cmd && (
                <Tooltip content="Slash commands">
                  <button
                    onMouseDown={keepFocus}
                    onClick={() => setSlash((s) => (s ? null : { query: '', active: 0 }))}
                    aria-label="Slash commands"
                    aria-pressed={!!slash}
                    className={cn('grid size-10 shrink-0 place-items-center rounded-xl text-fg-3 transition hover:bg-white/10 hover:text-fg', slash && 'bg-white/10 text-accent')}
                  >
                    <Slash className="size-4" />
                  </button>
                </Tooltip>
              )}
              {cmd && (
                <button
                  onMouseDown={keepFocus}
                  onClick={() => {
                    setCmd(null)
                    area.current?.focus()
                  }}
                  aria-label={`Remove /${cmd.name}`}
                  title={cmd.description}
                  className="mb-1.5 flex h-7 shrink-0 items-center gap-1 self-end rounded-full bg-[color-mix(in_oklab,var(--accent)_16%,transparent)] pr-2 pl-2.5 text-[12.5px] font-semibold text-accent"
                >
                  /{cmd.name}
                  <X className="size-3 opacity-70" />
                </button>
              )}
              <textarea
                ref={area}
                value={text}
                rows={1}
                enterKeyHint="send"
                onChange={(e) => typing(e.target.value)}
                onKeyDown={(e) => {
                  // The command list: arrows move, Enter / Tab pick, Escape closes it (not the bar).
                  if (slash && matches.length) {
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault()
                      const d = e.key === 'ArrowDown' ? 1 : -1
                      setSlash((s) => (s ? { ...s, active: (Math.min(s.active, matches.length - 1) + d + matches.length) % matches.length } : s))
                      return
                    }
                    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
                      e.preventDefault()
                      pick(matches[Math.min(slash.active, matches.length - 1)])
                      return
                    }
                  }
                  if (slash && e.key === 'Escape') {
                    e.stopPropagation()
                    setSlash(null)
                    return
                  }
                  if (e.key === 'Backspace' && cmd && !text && area.current?.selectionStart === 0) {
                    e.preventDefault()
                    setCmd(null)
                    return
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    void send()
                  } else if (e.key === 'Escape') {
                    e.stopPropagation()
                    setOpen(false)
                  } else if (e.key === 'Tab') {
                    e.preventDefault()
                    cycle(e.shiftKey ? -1 : 1)
                  }
                }}
                placeholder={cmd ? (/\{\{input/i.test(cmd.prompt) ? `${cmd.description} — who or what? (optional)` : `${cmd.description} — add a note (optional)`) : phone && mode === 'see' ? 'See what? (empty = this moment)' : m.placeholder}
                className="max-h-[180px] min-h-10 flex-1 resize-none bg-transparent px-1 py-2.5 text-[15px] leading-snug text-fg outline-none placeholder:text-fg-3 max-md:max-h-[140px] max-md:min-w-0 max-md:px-2 max-md:text-[16px]"
              />
              <button onMouseDown={phone ? keepFocus : undefined} onClick={() => setOpen(false)} className="grid size-10 shrink-0 place-items-center rounded-xl text-fg-3 transition hover:bg-white/10 hover:text-fg" aria-label="Close">
                <X className="size-4" />
              </button>
              <motion.button
                whileTap={{ scale: 0.92 }}
                onMouseDown={phone ? keepFocus : undefined}
                onClick={() => void send()}
                disabled={ctl.busy}
                className="grid size-10 shrink-0 place-items-center rounded-xl bg-grad text-white shadow-[0_8px_20px_-8px_color-mix(in_oklab,var(--accent)_80%,transparent)] disabled:opacity-50"
                aria-label="Submit"
              >
                <ArrowUp className="size-4.5" />
              </motion.button>
            </div>
            </div>
            </div>
            <div className="mt-1.5 flex justify-center gap-3 text-[11px] text-fg-3 max-md:hidden">
              <span>
                <b className="font-semibold text-fg-2">Enter</b> to send
              </span>
              <span>
                <b className="font-semibold text-fg-2">Tab</b> to switch mode
              </span>
              {commands.length > 0 && (
                <span>
                  <b className="font-semibold text-fg-2">/</b> for commands
                </span>
              )}
              <span>
                <b className="font-semibold text-fg-2">Esc</b> to close
              </span>
            </div>
          </motion.div>
        ) : (
          <motion.div
            key="buttons"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8, transition: { duration: 0.14 } }}
            transition={{ duration: 0.3, ease }}
            className={cn('flex items-center gap-2.5', phone && !compact && 'relative w-full gap-2')}
          >
            {ctl.busy ? (
              <motion.div initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} className={cn('flex items-center gap-3', phone && 'w-full gap-2')}>
                <div className="flex h-11 items-center gap-2.5 border border-line bg-[var(--panel)] px-4 text-[12.5px] text-fg-2 backdrop-blur-xl max-md:h-[54px] max-md:min-w-0 max-md:flex-1" style={{ borderRadius: radius, clipPath: t.button.clip }}>
                  <span className="flex shrink-0 gap-1">
                    {[0, 1, 2].map((i) => (
                      <span key={i} className="typing-dot size-1.5 rounded-full bg-accent" style={{ animationDelay: `${i * 0.15}s`, animationDuration: '1s', '--td-lo': 0.2, '--td-y': '0px' } as React.CSSProperties} />
                    ))}
                  </span>
                  <span className="truncate">The story is being written…</span>
                </div>
                {phone && !compact ? (
                  <div className="flex w-[76px] shrink-0">
                    <CmdButton label="Stop" icon={<Square className="size-3.5 fill-current" />} onClick={ctl.stop} stacked />
                  </div>
                ) : (
                  <CmdButton label="Stop" icon={<Square className="size-3.5 fill-current" />} onClick={ctl.stop} compact={compact} stacked={phone} />
                )}
              </motion.div>
            ) : (
              <>
                <CmdButton tone="primary" label="Take a turn" icon={<PenLine className="size-4" />} onClick={() => setOpen(true)} compact={compact} stacked={phone} />
                <CmdButton label="Continue" icon={<FastForward className="size-4" />} onClick={() => void ctl.continueStory()} compact={compact} stacked={phone} />
                <CmdButton label="Retry" icon={<RotateCcw className="size-4" />} onClick={() => void ctl.retry()} compact={compact} stacked={phone} />
                <CmdButton label="Erase" icon={<Eraser className="size-4" />} onClick={() => void ctl.erase()} compact={compact} stacked={phone} />
                {warn &&
                  ctl.lastCtx &&
                  (phone ? (
                    // No hover on touch: tap the badge for the explanation. It floats above the row so the tiles keep their width.
                    <Popover
                      side="top"
                      align="end"
                      className="w-[240px] p-3 text-[12px] leading-snug text-fg-2"
                      trigger={
                        <button aria-label="Context warning" className={cn('shrink-0', !compact && 'absolute right-0 bottom-full mb-2.5')}>
                          {warnBadge}
                        </button>
                      }
                    >
                      {warnText}
                    </Popover>
                  ) : (
                    <Tooltip content={warnText}>{warnBadge}</Tooltip>
                  ))}
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
