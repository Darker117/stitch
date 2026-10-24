// Slash commands in the turn bar (`@shared/story-game`): the list above the box ("/" typed or the slash button),
// filtered as you type, grouped by where each comes from — this story's own, yours, built in.
import { useEffect, useRef } from 'react'
import { motion } from 'motion/react'
import { Settings2, Slash } from 'lucide-react'
import type { StoryCommand } from '@shared/story-game'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'

export type CommandGroup = 'story' | 'mine' | 'builtin'
const GROUP_LABEL: Record<CommandGroup, string> = { story: 'This story', mine: 'Yours', builtin: 'Built in' }

export function commandGroup(c: StoryCommand, storyIds: Set<string>): CommandGroup {
  if (c.id.startsWith('builtin:')) return 'builtin'
  return storyIds.has(c.id) ? 'story' : 'mine'
}

/** The commands matching `query`: names starting with it first, then ones containing it, then descriptions. */
export function filterCommands(commands: StoryCommand[], query: string): StoryCommand[] {
  const q = query.trim().toLowerCase()
  if (!q) return commands
  const starts = commands.filter((c) => c.name.startsWith(q))
  const has = commands.filter((c) => !c.name.startsWith(q) && c.name.includes(q))
  const desc = commands.filter((c) => !c.name.includes(q) && c.description.toLowerCase().includes(q))
  return [...starts, ...has, ...desc]
}

export function SlashMenu({
  commands,
  storyIds,
  active,
  onActive,
  onPick,
  onManage
}: {
  /** Already filtered, in order. */
  commands: StoryCommand[]
  storyIds: Set<string>
  active: number
  onActive: (i: number) => void
  onPick: (c: StoryCommand) => void
  onManage?: () => void
}): React.JSX.Element {
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active])
  let last: CommandGroup | undefined
  return (
    <motion.div
      initial={{ opacity: 0, y: 8, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 6, scale: 0.98, transition: { duration: 0.12 } }}
      transition={{ duration: 0.22, ease }}
      // Over the story's text: the theme's panel laid on the story's own page colour, so it reads whatever the glass setting.
      className="absolute right-0 bottom-full left-0 z-30 mb-2 overflow-hidden rounded-2xl border border-line-strong shadow-[var(--shadow-pop),inset_0_1px_0.5px_rgb(255_255_255/0.07)]"
      style={{ background: 'linear-gradient(var(--panel-strong), var(--panel-strong)), var(--st-bg, var(--bg))' }}
      role="listbox"
      aria-label="Slash commands"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div ref={list} className="max-h-[300px] overflow-y-auto p-1.5 max-md:max-h-[240px]">
        {commands.length === 0 && <div className="px-3 py-4 text-center text-[12.5px] text-fg-3">No command by that name.</div>}
        {commands.map((c, i) => {
          const g = commandGroup(c, storyIds)
          const head = g !== last
          last = g
          return (
            <div key={c.id}>
              {head && <div className="label-caps px-2.5 pt-2 pb-1">{GROUP_LABEL[g]}</div>}
              <button
                data-i={i}
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => onActive(i)}
                onClick={() => onPick(c)}
                className={cn('flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors', i === active ? 'bg-[color-mix(in_oklab,var(--accent)_14%,transparent)]' : 'hover:bg-white/[0.05]')}
              >
                <span className={cn('grid size-7 shrink-0 place-items-center rounded-lg', i === active ? 'bg-grad text-white' : 'clay text-fg-2')}>
                  <Slash className="size-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-semibold text-fg">/{c.name}</span>
                  <span className="block truncate text-[11.5px] text-fg-3">{c.description || c.prompt}</span>
                </span>
                {c.aside && <span className="shrink-0 rounded-full border border-line px-2 py-px text-[10px] tracking-wide text-fg-3 uppercase">Out of the story</span>}
              </button>
            </div>
          )
        })}
      </div>
      {onManage && (
        <button onClick={onManage} className="flex w-full items-center gap-2 border-t border-line px-4 py-2.5 text-left text-[12px] text-fg-2 transition-colors hover:bg-white/[0.04] hover:text-fg">
          <Settings2 className="size-3.5" />
          Make your own commands…
        </button>
      )}
    </motion.div>
  )
}
