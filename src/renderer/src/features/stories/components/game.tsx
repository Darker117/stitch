// The story's game (`@shared/story-game`) — the scenario editor's Game tab and the play side panel's Adventure → Game:
// the box and what it keeps (world state, numbers with levels, yes / no flags, lists), planned events, endings and the
// story's own slash commands; in play also where things stand now (editable), the events' states, endings reached
// and your own commands (every story). "Set up with AI" has the story model propose all of it from the story.
import { useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { nanoid } from 'nanoid'
import { ArrowUp, CalendarClock, ChevronDown, Crown, Eye, EyeOff, Flag, Gamepad2, Hash, ImageIcon, List, Plus, RefreshCw, Slash, Sparkles, Trash2, Type } from 'lucide-react'
import type { Adventure } from '@shared/types'
import {
  BUILTIN_COMMANDS,
  commandName,
  coerce,
  DEFAULT_ENDING_EVERY,
  DEFAULT_ENDING_TURN,
  emptyGame,
  endingsFound,
  EVENT_STATE_LABEL,
  EVENT_STATES,
  eventsNow,
  formatValue,
  rulesText,
  stateBefore,
  turnAt,
  valuesOf,
  worldPreset,
  type EndingCond,
  type EndingOp,
  type EventState,
  type StoryCommand,
  type StoryEnding,
  type StoryPicture,
  type StoryEvent,
  type StoryGame,
  type StoryLevel,
  type StoryVar,
  type VarKind,
  type VarValue
} from '@shared/story-game'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, Switch, SwitchRow } from '@/components/ui/controls'
import { Input, Textarea } from '@/components/ui/input'
import { Dialog, Select, Tooltip } from '@/components/ui/overlay'
import { Badge, Field } from '@/components/ui/misc'
import { errorText } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { db, useCollection, useDoc } from '@/stores/db'
import { AssetPicker, AssetThumb, MediaSlot } from '@/components/media'
import { toast } from '@/stores/toast'
import type { StoryInfo } from '../engine/ai'
import { setEventState, setValues, suggestGame, trackPassage, useGameTrack } from '../engine/game'
import { storyModel } from '../engine/llm'
import { isAiAction } from '../engine/text'
import { Accordion } from '../play/bits'

const KINDS: { value: VarKind; label: string; icon: ReactNode; hint: string }[] = [
  { value: 'text', label: 'Text', icon: <Type className="size-3.5" />, hint: 'A date, a place, a rank…' },
  { value: 'number', label: 'Number', icon: <Hash className="size-3.5" />, hint: 'Health, money, trust — with levels' },
  { value: 'flag', label: 'Yes / no', icon: <Flag className="size-3.5" />, hint: 'Has the key, met the king…' },
  { value: 'list', label: 'List', icon: <List className="size-3.5" />, hint: 'Inventory, allies, secrets…' }
]

const RARITIES = [
  { value: '', label: 'No rarity' },
  { value: 'common', label: 'Common' },
  { value: 'rare', label: 'Rare' },
  { value: 'epic', label: 'Epic' },
  { value: 'legendary', label: 'Legendary' }
]

/** A row that folds open for its details. */
function Row({ head, children, onRemove, removeLabel }: { head: ReactNode; children?: ReactNode; onRemove?: () => void; removeLabel: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-xl border border-line bg-white/[0.02]">
      <div className="flex items-center gap-1.5 p-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">{head}</div>
        {children && (
          <motion.button onClick={() => setOpen((o) => !o)} animate={{ rotate: open ? 180 : 0 }} transition={{ duration: 0.25, ease }} className="grid size-8 shrink-0 place-items-center rounded-lg text-fg-3 hover:text-fg" aria-label={open ? 'Fewer details' : 'More details'} aria-expanded={open}>
            <ChevronDown className="size-4" />
          </motion.button>
        )}
        {onRemove && (
          <IconButton label={removeLabel} size="sm" variant="ghost" onClick={onRemove}>
            <Trash2 className="size-3.5" />
          </IconButton>
        )}
      </div>
      <AnimatePresence initial={false}>
        {open && children && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div className="flex flex-col gap-3 border-t border-line px-3 pt-3 pb-3.5">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

const numOr = (s: string): number | undefined => (s.trim() === '' || !Number.isFinite(Number(s)) ? undefined : Number(s))

/** A value of the variable's kind, edited in place (`commit` on blur / toggle). */
function ValueInput({ v, value, onCommit, placeholder }: { v: StoryVar; value: VarValue | undefined; onCommit: (val: VarValue | undefined) => void; placeholder?: string }): React.JSX.Element {
  const shown = value === undefined ? '' : v.kind === 'list' ? (Array.isArray(value) ? value.join(', ') : '') : v.kind === 'flag' ? '' : String(value)
  const [draft, setDraft] = useState<string | null>(null)
  if (v.kind === 'flag') return <Switch size="sm" checked={!!value} onChange={(on) => onCommit(on)} />
  const commit = (): void => {
    if (draft === null) return
    const out = draft.trim() === '' ? undefined : coerce(v, draft)
    setDraft(null)
    onCommit(out)
  }
  return (
    <Input
      value={draft ?? shown}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      placeholder={placeholder ?? (v.kind === 'list' ? 'Comma, separated' : v.kind === 'number' ? '0' : '—')}
      inputMode={v.kind === 'number' ? 'numeric' : undefined}
      className="h-8 text-[12.5px]"
    />
  )
}

function LevelsEditor({ v, onChange }: { v: StoryVar; onChange: (levels: StoryLevel[]) => void }): React.JSX.Element {
  const levels = v.levels ?? []
  const set = (i: number, p: Partial<StoryLevel>): void => onChange(levels.map((l, k) => (k === i ? { ...l, ...p } : l)))
  const lo = v.min ?? 0
  const hi = v.max ?? 100
  return (
    <Field label="Levels" help="While the number is in a level's range, its note goes to the narrator — the story branches by level.">
      <div className="flex flex-col gap-2">
        {levels.map((l, i) => (
          <div key={l.id} className="flex flex-col gap-1.5 rounded-lg border border-line p-2">
            <div className="flex items-center gap-1.5">
              <Input value={l.name} onChange={(e) => set(i, { name: e.target.value })} placeholder="Level name" className="h-8 min-w-0 flex-1 text-[12.5px]" />
              <Input value={String(l.min)} onChange={(e) => set(i, { min: numOr(e.target.value) ?? lo })} inputMode="numeric" className="h-8 w-16 text-center text-[12.5px]" aria-label="From" />
              <span className="text-fg-3">–</span>
              <Input value={String(l.max)} onChange={(e) => set(i, { max: numOr(e.target.value) ?? hi })} inputMode="numeric" className="h-8 w-16 text-center text-[12.5px]" aria-label="To" />
              <IconButton label="Remove level" size="sm" variant="ghost" onClick={() => onChange(levels.filter((_, k) => k !== i))}>
                <Trash2 className="size-3.5" />
              </IconButton>
            </div>
            <Textarea value={l.prompt} onChange={(e) => set(i, { prompt: e.target.value })} minRows={1} maxRows={5} placeholder="What the narrator should know while it's here (how someone acts, what opens up…)" className="text-[12.5px]" />
          </div>
        ))}
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus className="size-3.5" />}
          className="self-start"
          onClick={() => {
            const last = levels[levels.length - 1]
            const from = last ? Math.min(hi, last.max + 1) : lo
            onChange([...levels, { id: nanoid(8), name: '', min: from, max: hi, prompt: '' }])
          }}
        >
          Add level
        </Button>
      </div>
    </Field>
  )
}

function VarRow({ v, onChange, onRemove }: { v: StoryVar; onChange: (p: Partial<StoryVar>) => void; onRemove: () => void }): React.JSX.Element {
  const visible = v.show ?? v.kind !== 'list'
  return (
    <Row
      removeLabel={`Remove ${v.name || 'this'}`}
      onRemove={onRemove}
      head={
        <>
          <Input value={v.name} onChange={(e) => onChange({ name: e.target.value })} placeholder="Name" className="h-8 min-w-0 flex-1 text-[12.5px]" />
          <Select
            size="sm"
            value={v.kind}
            onChange={(k) => onChange({ kind: k as VarKind, start: undefined, ...(k === 'number' ? { min: v.min ?? 0, max: v.max ?? 100 } : {}) })}
            options={KINDS.map((k) => ({ value: k.value, label: k.label, icon: k.icon, hint: k.hint }))}
            className="w-[124px] shrink-0"
          />
          <Tooltip content={visible ? 'Shown in the box' : 'Kept, not shown in the box'}>
            <button onClick={() => onChange({ show: !visible })} aria-label={visible ? 'Hide from the box' : 'Show in the box'} aria-pressed={visible} className={cn('grid size-8 shrink-0 place-items-center rounded-lg transition', visible ? 'text-accent' : 'text-fg-3 hover:text-fg')}>
              {visible ? <Eye className="size-4" /> : <EyeOff className="size-4" />}
            </button>
          </Tooltip>
        </>
      }
    >
      <Field label="What it is and what moves it" help="The game reads every passage by this.">
        <Textarea value={v.hint ?? ''} onChange={(e) => onChange({ hint: e.target.value || undefined })} minRows={1} maxRows={4} placeholder={v.kind === 'number' ? 'Rises when Nina is treated kindly, falls when she is lied to' : 'The story’s own calendar, e.g. 05/07/2323'} className="text-[12.5px]" />
      </Field>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="At the start" className="min-w-[140px] flex-1">
          <ValueInput v={v} value={v.start} onCommit={(val) => onChange({ start: val })} />
        </Field>
        {v.kind === 'number' && (
          <>
            <Field label="Lowest" className="w-20">
              <Input value={v.min === undefined ? '' : String(v.min)} onChange={(e) => onChange({ min: numOr(e.target.value) })} inputMode="numeric" className="h-8 text-[12.5px]" />
            </Field>
            <Field label="Highest" className="w-20">
              <Input value={v.max === undefined ? '' : String(v.max)} onChange={(e) => onChange({ max: numOr(e.target.value) })} inputMode="numeric" className="h-8 text-[12.5px]" />
            </Field>
            <Field label="Most a turn" className="w-24">
              <Input value={v.step === undefined ? '' : String(v.step)} onChange={(e) => onChange({ step: numOr(e.target.value) })} inputMode="numeric" placeholder="auto" className="h-8 text-[12.5px]" />
            </Field>
          </>
        )}
      </div>
      {v.kind === 'number' && <LevelsEditor v={v} onChange={(levels) => onChange({ levels: levels.length ? levels : undefined })} />}
    </Row>
  )
}

function EventRow({ e, onChange, onRemove }: { e: StoryEvent; onChange: (p: Partial<StoryEvent>) => void; onRemove: () => void }): React.JSX.Element {
  return (
    <Row
      removeLabel={`Remove ${e.name || 'event'}`}
      onRemove={onRemove}
      head={
        <>
          <Input value={e.name} onChange={(x) => onChange({ name: x.target.value })} placeholder="Event" className="h-8 min-w-0 flex-1 text-[12.5px]" />
          <Input value={e.when ?? ''} onChange={(x) => onChange({ when: x.target.value || undefined })} placeholder="When (Day 5 at noon, turn 12…)" className="h-8 min-w-0 flex-1 text-[12.5px] max-md:hidden" />
        </>
      }
    >
      <Field label="When" help="In the story's own terms, or “turn 12”. Empty = whenever it fits.">
        <Input value={e.when ?? ''} onChange={(x) => onChange({ when: x.target.value || undefined })} placeholder="Day 5 at noon" className="h-8 text-[12.5px]" />
      </Field>
      <Field label="What happens" help="Once it's due, the narrator weaves it into the story.">
        <Textarea value={e.what} onChange={(x) => onChange({ what: x.target.value })} minRows={2} maxRows={6} placeholder="Every hero in the city gathers at the tower for the Founders’ Gala…" className="text-[12.5px]" />
      </Field>
    </Row>
  )
}

/** Which rules each kind of value takes. */
const OPS: Record<VarKind, { value: EndingOp; label: string }[]> = {
  number: [
    { value: 'at-least', label: 'at least' },
    { value: 'at-most', label: 'at most' },
    { value: 'is', label: 'is' },
    { value: 'is-not', label: 'is not' }
  ],
  flag: [
    { value: 'is', label: 'is' },
    { value: 'is-not', label: 'is not' }
  ],
  text: [
    { value: 'has', label: 'has' },
    { value: 'lacks', label: 'lacks' },
    { value: 'is', label: 'is' },
    { value: 'is-not', label: 'is not' }
  ],
  list: [
    { value: 'has', label: 'has' },
    { value: 'lacks', label: 'lacks' }
  ]
}

/** One rule: a value, how it's compared, what to. */
function CondRow({ c, vars, onChange, onRemove }: { c: EndingCond; vars: StoryVar[]; onChange: (p: Partial<EndingCond>) => void; onRemove: () => void }): React.JSX.Element {
  const v = vars.find((x) => x.id === c.var)
  const ops = v ? OPS[v.kind] : OPS.text
  return (
    <div className="flex flex-wrap items-center gap-1.5 max-md:gap-1">
      <Select
        size="sm"
        value={v ? c.var : ''}
        onChange={(id) => {
          const nv = vars.find((x) => x.id === id)
          if (!nv) return
          onChange({ var: id, op: OPS[nv.kind][0].value, value: nv.kind === 'flag' ? true : nv.kind === 'number' ? (nv.max ?? 1) : '' })
        }}
        options={[...(v ? [] : [{ value: '', label: 'Pick a value' }]), ...vars.map((x) => ({ value: x.id, label: x.name || 'Unnamed' }))]}
        className="w-[150px] max-md:min-w-0 max-md:flex-1"
      />
      <Select size="sm" value={c.op} onChange={(op) => onChange({ op: op as EndingOp })} options={ops} className="w-[104px]" />
      {v?.kind === 'flag' ? (
        <Select size="sm" value={c.value === true || /^(true|yes)$/i.test(String(c.value)) ? 'yes' : 'no'} onChange={(x) => onChange({ value: x === 'yes' })} options={[{ value: 'yes', label: 'yes' }, { value: 'no', label: 'no' }]} className="w-[80px]" />
      ) : (
        <Input
          value={String(c.value ?? '')}
          onChange={(x) => onChange({ value: v?.kind === 'number' ? (numOr(x.target.value) ?? x.target.value) : x.target.value })}
          inputMode={v?.kind === 'number' ? 'numeric' : undefined}
          placeholder={v?.kind === 'number' ? '70' : v?.kind === 'list' ? 'the crown' : 'a word'}
          className="h-8 min-w-[90px] flex-1 text-[12.5px]"
        />
      )}
      <IconButton label="Remove this rule" size="sm" variant="ghost" onClick={onRemove}>
        <Trash2 className="size-3.5" />
      </IconButton>
    </div>
  )
}

function EndingRow({ e, vars, onChange, onRemove, onUp }: { e: StoryEnding; vars: StoryVar[]; onChange: (p: Partial<StoryEnding>) => void; onRemove: () => void; onUp?: () => void }): React.JSX.Element {
  const rules = e.requires ?? { match: 'all' as const, conds: [] }
  const setRules = (p: Partial<typeof rules>): void => {
    const next = { ...rules, ...p }
    onChange({ requires: next.conds.length ? next : undefined })
  }
  return (
    <Row
      removeLabel={`Remove ${e.name || 'ending'}`}
      onRemove={onRemove}
      head={
        <>
          <Input value={e.name} onChange={(x) => onChange({ name: x.target.value })} placeholder="Ending" className="h-8 min-w-0 flex-1 text-[12.5px]" />
          {e.requires?.conds.length ? <Badge>{e.requires.conds.length} rule{e.requires.conds.length === 1 ? '' : 's'}</Badge> : null}
          {onUp && (
            <IconButton label={`Move ${e.name || 'this ending'} up (it wins over the ones below when several are met)`} size="sm" variant="ghost" onClick={onUp}>
              <ArrowUp className="size-3.5" />
            </IconButton>
          )}
        </>
      }
    >
      <Field label="Conditions" help="What has to have happened, in words — the game is strict about it. Leave it empty when the rules below say it all.">
        <Textarea value={e.conditions} onChange={(x) => onChange({ conditions: x.target.value })} minRows={2} maxRows={6} placeholder="The player rules the city openly, with the council's support" className="text-[12.5px]" />
      </Field>
      <Field
        label="Only while"
        help={
          vars.length
            ? 'Rules on the game’s state, checked after each passage. While they don’t hold the ending can’t be reached, whatever the story says; with rules and no conditions in words it’s reached as soon as they hold.'
            : 'Add values to the box (a number, a yes / no, a list) to make rules on them.'
        }
      >
        {vars.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {rules.conds.length > 1 && (
              <Segmented
                size="sm"
                value={rules.match}
                onChange={(m) => setRules({ match: m as 'all' | 'any' })}
                items={[
                  { value: 'all', label: 'All of these' },
                  { value: 'any', label: 'Any of these' }
                ]}
                className="self-start"
              />
            )}
            {rules.conds.map((c, i) => (
              <CondRow
                key={i}
                c={c}
                vars={vars}
                onChange={(p) => setRules({ conds: rules.conds.map((x, j) => (j === i ? { ...x, ...p } : x)) })}
                onRemove={() => setRules({ conds: rules.conds.filter((_, j) => j !== i) })}
              />
            ))}
            <Button
              size="sm"
              variant="ghost"
              icon={<Plus className="size-3.5" />}
              className="self-start"
              onClick={() => {
                const v = vars.find((x) => x.kind === 'number') ?? vars[0]
                setRules({ conds: [...rules.conds, { var: v.id, op: OPS[v.kind][0].value, value: v.kind === 'flag' ? true : v.kind === 'number' ? (v.max ?? 1) : '' }] })
              }}
            >
              Add a rule
            </Button>
          </div>
        )}
      </Field>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Not before turn" className="w-28">
          <Input value={e.minTurn === undefined ? '' : String(e.minTurn)} onChange={(x) => onChange({ minTurn: numOr(x.target.value) })} inputMode="numeric" placeholder={String(DEFAULT_ENDING_TURN)} className="h-8 text-[12.5px]" />
        </Field>
        <Field label="Rarity" className="min-w-[140px] flex-1">
          <Select size="sm" value={e.rarity ?? ''} onChange={(r) => onChange({ rarity: (r || undefined) as StoryEnding['rarity'] })} options={RARITIES} />
        </Field>
      </div>
      <Field label="Hint while it's locked">
        <Input value={e.hint ?? ''} onChange={(x) => onChange({ hint: x.target.value || undefined })} placeholder="Find out what the king hides" className="h-8 text-[12.5px]" />
      </Field>
      <Field label="For its epilogue">
        <Textarea value={e.epilogue ?? ''} onChange={(x) => onChange({ epilogue: x.target.value || undefined })} minRows={1} maxRows={4} placeholder="Bittersweet; say what became of Nina" className="text-[12.5px]" />
      </Field>
    </Row>
  )
}

/** One of the creator's scene pictures: the picture, what it's called, when it fits. */
function PictureRow({ p, onChange, onRemove }: { p: StoryPicture; onChange: (x: Partial<StoryPicture>) => void; onRemove: () => void }): React.JSX.Element {
  const asset = useDoc('assets', p.assetId)
  return (
    <Row
      removeLabel={`Remove ${p.name || 'picture'}`}
      onRemove={onRemove}
      head={
        <>
          <span className="size-8 shrink-0 overflow-hidden rounded-lg ring-1 ring-line">{asset ? <AssetThumb asset={asset} className="size-8" rounded="rounded-lg" hoverPlay={false} /> : <ImageIcon className="m-2 size-4 text-fg-3" />}</span>
          <Input value={p.name} onChange={(x) => onChange({ name: x.target.value })} placeholder="Name (Nina smiling, the tower at night)" className="h-8 min-w-0 flex-1 text-[12.5px]" />
        </>
      }
    >
      <Field label="When it fits" help="Helps the game pick it: who or what it shows, the mood, the place.">
        <Input value={p.when ?? ''} onChange={(x) => onChange({ when: x.target.value || undefined })} placeholder="Nina is happy with the player" className="h-8 text-[12.5px]" />
      </Field>
      <MediaSlot value={p.assetId} onChange={(id) => id && onChange({ assetId: id })} kind="image" label="The picture" aspect="aspect-[4/3]" className="max-w-[260px]" />
    </Row>
  )
}

/** A slash command's fields (the story's own, or yours). */
function CommandRow({ c, onChange, onRemove }: { c: StoryCommand; onChange: (p: Partial<StoryCommand>) => void; onRemove: () => void }): React.JSX.Element {
  return (
    <Row
      removeLabel={`Remove /${c.name || 'command'}`}
      onRemove={onRemove}
      head={
        <>
          <span className="pl-1 text-[13px] font-semibold text-accent">/</span>
          <Input value={c.name} onChange={(x) => onChange({ name: commandName(x.target.value) })} placeholder="name" className="h-8 w-[120px] shrink-0 text-[12.5px]" />
          <Input value={c.description} onChange={(x) => onChange({ description: x.target.value })} placeholder="What it does" className="h-8 min-w-0 flex-1 text-[12.5px]" />
        </>
      }
    >
      <Field label="Instruction" help="Goes to the narrator for that turn. {{input}} = what's typed after the command ({{input|…}} says what to use without it), {{user}} = the player.">
        <Textarea value={c.prompt} onChange={(x) => onChange({ prompt: x.target.value })} minRows={2} maxRows={8} placeholder="Show what {{input|Nina}} is really thinking right now, as an inner monologue." className="text-[12.5px]" />
      </Field>
      <SwitchRow label="Out of the story" help="Its answer is shown apart and never read back into the story (recaps, inner thoughts, a diary). Off = it's the next turn." checked={!!c.aside} onChange={(aside) => onChange({ aside })} />
    </Row>
  )
}

/** Your own commands — in every story (collection `storyCommands`). */
export function MyCommandsDialog({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const mine = useCollection('storyCommands')
  const put = (c: (typeof mine)[number]): void => void db.put('storyCommands', { ...c, updatedAt: Date.now() })
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title="Your slash commands" description="In every story you play, next to each story's own and the built-in ones.">
      <div className="flex flex-col gap-2">
        {mine.map((c) => (
          <CommandRow key={c.id} c={c} onChange={(p) => put({ ...c, ...p })} onRemove={() => void db.remove('storyCommands', c.id)} />
        ))}
        <Button
          variant="secondary"
          icon={<Plus className="size-4" />}
          onClick={() => {
            const now = Date.now()
            void db.put('storyCommands', { id: nanoid(10), name: '', description: '', prompt: '', aside: true, createdAt: now, updatedAt: now })
          }}
        >
          New command
        </Button>
        <div className="mt-2">
          <div className="label-caps mb-1.5">Built in</div>
          <div className="flex flex-col gap-1">
            {BUILTIN_COMMANDS.map((c) => (
              <div key={c.id} className="flex items-center gap-2 text-[12.5px]">
                <span className="font-semibold text-fg">/{c.name}</span>
                <span className="min-w-0 flex-1 truncate text-fg-3">{c.description}</span>
                {c.aside && <Badge>Out of the story</Badge>}
              </div>
            ))}
          </div>
        </div>
      </div>
    </Dialog>
  )
}

/** Where things stand now (play): values to correct by hand, the events' states, endings reached. */
function NowSection({ adv, game }: { adv: Adventure; game: StoryGame }): React.JSX.Element {
  const state = stateBefore(adv.actions)
  const values = valuesOf(game, state)
  const turn = turnAt(adv.actions)
  const events = eventsNow(game, state, turn)
  const last = [...adv.actions].reverse().find((a) => isAiAction(a) && a.text.trim())
  const busy = useGameTrack((s) => (last ? !!s.busy[last.id] : false))
  // Endings found in any playthrough of this story (the collection); this one's own are marked by turn.
  const runs = useCollection('adventures')
  const found = endingsFound(adv.scenarioId ? runs.filter((r) => r.scenarioId === adv.scenarioId) : [adv])
  const foundIds = new Set(found.map((e) => e.id))
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <span className="text-[12px] text-fg-2">
          Turn <b className="text-fg tabular-nums">{turn}</b>
          {state?.byUser && <span className="text-fg-3"> · set by you</span>}
        </span>
        <span className="flex-1" />
        {last && (
          <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} loading={busy} onClick={() => void trackPassage(adv.id, last.id, { force: true })}>
            Read the latest passage again
          </Button>
        )}
      </div>
      {game.vars.length > 0 && (
        <div className="grid grid-cols-[minmax(0,40%)_1fr] items-center gap-x-3 gap-y-2">
          {game.vars.map((v) => (
            <div key={v.id} className="contents">
              <span className="truncate text-[12px] text-fg-2" title={v.hint}>
                {v.name || 'Unnamed'}
              </span>
              <ValueInput key={`${v.id}:${formatValue(v, values[v.id])}`} v={v} value={values[v.id]} onCommit={(val) => val !== undefined && void setValues(adv.id, { [v.id]: val })} />
            </div>
          ))}
        </div>
      )}
      {events.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="label-caps">Events</div>
          {events.map((e) => (
            <div key={e.id} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[12.5px]" title={e.note}>
                {e.name}
                {e.when && <span className="text-fg-3"> · {e.when}</span>}
                {!e.planned && <span className="text-fg-3"> · the story set this up</span>}
              </span>
              <Select size="sm" value={e.state} onChange={(s) => void setEventState(adv.id, e.id, s as EventState)} options={EVENT_STATES.map((s) => ({ value: s, label: EVENT_STATE_LABEL[s] }))} className="w-[128px] shrink-0" />
              {!e.planned && (
                <IconButton label="Forget this event" size="sm" variant="ghost" onClick={() => void setEventState(adv.id, e.id, 'remove')}>
                  <Trash2 className="size-3.5" />
                </IconButton>
              )}
            </div>
          ))}
        </div>
      )}
      {game.endings.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline gap-2">
            <div className="label-caps">Endings</div>
            <span className="text-[11px] text-fg-3 tabular-nums">
              {game.endings.filter((e) => foundIds.has(e.id)).length} of {game.endings.length} found{adv.scenarioId ? ' across your playthroughs' : ''}
            </span>
          </div>
          {game.endings.map((e) => {
            const got = adv.endings?.find((r) => r.id === e.id)
            const elsewhere = !got && foundIds.has(e.id)
            const rules = e.requires?.conds.length ? rulesText(game, e.requires) : ''
            return (
              <div key={e.id} className="flex items-center gap-2 text-[12.5px]">
                <Crown className={cn('size-3.5 shrink-0', got ? 'text-accent' : elsewhere ? 'text-accent/50' : 'text-fg-3/50')} />
                <span className={cn('min-w-0 flex-1 truncate', !got && 'text-fg-3')} title={got || elsewhere ? rules || undefined : undefined}>
                  {got || elsewhere ? e.name : e.hint || 'Locked'}
                </span>
                {got ? <span className="text-[11px] text-fg-3 tabular-nums">turn {got.turn}</span> : elsewhere ? <span className="text-[11px] text-fg-3">another playthrough</span> : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * The game editor. `game` unset = no game yet. `adv` = in play (adds Now and your own commands).
 */
export function GameEditor({ game, onChange, info, adv, className }: { game: StoryGame | undefined; onChange: (g: StoryGame) => void; info: StoryInfo; adv?: Adventure; className?: string }): React.JSX.Element {
  const [suggesting, setSuggesting] = useState(false)
  const [mine, setMine] = useState(false)
  const g = game ?? emptyGame()
  const set = (p: Partial<StoryGame>): void => onChange({ ...g, ...p })
  const on = !!game && g.enabled !== false
  const has = g.vars.length + g.events.length + g.endings.length + g.commands.length + (g.pictures?.length ?? 0) > 0

  const suggest = async (): Promise<void> => {
    setSuggesting(true)
    try {
      const got = await suggestGame(info, storyModel(adv))
      // What's there stays; the proposal adds what's missing (by name).
      const named = <T extends { name: string }>(have: T[], add: T[]): T[] => [...have, ...add.filter((x) => !have.some((h) => h.name.trim().toLowerCase() === x.name.trim().toLowerCase()))]
      onChange({ ...g, enabled: true, title: g.title || got.title, vars: named(g.vars, got.vars), events: named(g.events, got.events), endings: named(g.endings, got.endings) })
      toast.success('Game set up', `${got.vars.length} things to keep, ${got.events.length} events, ${got.endings.length} endings — change anything you like.`)
    } catch (err) {
      toast.error('Couldn’t set up the game', errorText(err))
    } finally {
      setSuggesting(false)
    }
  }

  const [picking, setPicking] = useState(false)
  const pictures = g.pictures ?? []
  const list = <K extends 'vars' | 'events' | 'endings' | 'commands'>(key: K) => ({
    change: (id: string, p: Partial<StoryGame[K][number]>) => set({ [key]: (g[key] as StoryGame[K][number][]).map((x) => (x.id === id ? { ...x, ...p } : x)) } as Partial<StoryGame>),
    remove: (id: string) => set({ [key]: (g[key] as StoryGame[K][number][]).filter((x) => x.id !== id) } as Partial<StoryGame>)
  })
  const vars = list('vars')
  const events = list('events')
  const endings = list('endings')
  const commands = list('commands')

  return (
    <div className={cn('flex flex-col gap-3', className)}>
      <div className="rounded-2xl border border-line bg-grad-soft p-4">
        <div className="flex items-start gap-3">
          <span className="clay grid size-10 shrink-0 place-items-center rounded-xl text-accent">
            <Gamepad2 className="size-4.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold">Story game</div>
            <p className="mt-0.5 text-[11.5px] leading-snug text-fg-2">
              A box under every passage with the story’s state — the date, where you are, numbers that steer it, what you carry — plus events that happen on time, endings to reach and slash commands. Stitch keeps it after each passage, so it stays right on any model.
            </p>
          </div>
          {game && <Switch checked={on} onChange={(enabled) => set({ enabled })} />}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="primary" icon={<Sparkles className="size-3.5" />} loading={suggesting} onClick={() => void suggest()}>
            {has ? 'Add more with AI' : 'Set it up with AI'}
          </Button>
          {!g.vars.some((v) => /^date$/i.test(v.name)) && (
            <Button size="sm" variant="secondary" icon={<CalendarClock className="size-3.5" />} onClick={() => set({ enabled: true, vars: [...worldPreset(() => nanoid(8)), ...g.vars] })}>
              Date, time, place, weather
            </Button>
          )}
        </div>
      </div>

      {adv && on && has && (
        <Accordion title="Now" icon={<RefreshCw />} defaultOpen>
          <NowSection adv={adv} game={g} />
        </Accordion>
      )}

      <Accordion title="The box and what it keeps" icon={<Hash />} defaultOpen={!adv} aside={g.vars.length ? <Badge>{g.vars.length}</Badge> : undefined}>
        <Field label="The box's title">
          <Input value={g.title ?? ''} onChange={(e) => set({ title: e.target.value || undefined })} placeholder="INFO" className="h-8 max-w-[220px] text-[12.5px]" />
        </Field>
        <div className="flex flex-col gap-2">
          {g.vars.map((v) => (
            <VarRow key={v.id} v={v} onChange={(p) => vars.change(v.id, p)} onRemove={() => vars.remove(v.id)} />
          ))}
          <div className="flex flex-wrap gap-1.5">
            {KINDS.map((k) => (
              <Tooltip key={k.value} content={k.hint}>
                <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => set({ enabled: game ? g.enabled : true, vars: [...g.vars, { id: nanoid(8), name: '', kind: k.value, ...(k.value === 'number' ? { min: 0, max: 100 } : {}) }] })}>
                  {k.label}
                </Button>
              </Tooltip>
            ))}
          </div>
        </div>
      </Accordion>

      <Accordion title="Events" icon={<CalendarClock />} aside={g.events.length ? <Badge>{g.events.length}</Badge> : undefined}>
        <p className="-mt-1 text-[11.5px] text-fg-3">Things planned to happen. When one is due, the next passage weaves it in; the game marks it under way, done or missed.</p>
        <div className="flex flex-col gap-2">
          {g.events.map((e) => (
            <EventRow key={e.id} e={e} onChange={(p) => events.change(e.id, p)} onRemove={() => events.remove(e.id)} />
          ))}
          <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} className="self-start" onClick={() => set({ enabled: game ? g.enabled : true, events: [...g.events, { id: nanoid(8), name: '', what: '' }] })}>
            Add event
          </Button>
        </div>
        <SwitchRow label="Keep the story's own events too" help="Appointments, promises, threats and deadlines the story sets up are kept and come back when it's time." checked={g.storyEvents !== false} onChange={(storyEvents) => set({ storyEvents })} />
      </Accordion>

      <Accordion title="Endings" icon={<Crown />} aside={g.endings.length ? <Badge>{g.endings.length}</Badge> : undefined}>
        <p className="-mt-1 text-[11.5px] text-fg-3">Checked from each ending’s turn on, every few turns. When several are met, the one highest in this list wins: an ending card with its epilogue — and the story can go on.</p>
        <div className="flex flex-col gap-2">
          {g.endings.map((e, i) => (
            <EndingRow
              key={e.id}
              e={e}
              vars={g.vars.filter((v) => v.name.trim())}
              onChange={(p) => endings.change(e.id, p)}
              onRemove={() => endings.remove(e.id)}
              onUp={i > 0 ? () => set({ endings: [...g.endings.slice(0, i - 1), e, g.endings[i - 1], ...g.endings.slice(i + 1)] }) : undefined}
            />
          ))}
          <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} className="self-start" onClick={() => set({ enabled: game ? g.enabled : true, endings: [...g.endings, { id: nanoid(8), name: '', conditions: '' }] })}>
            Add ending
          </Button>
        </div>
        <Field label="Check every" className="w-36">
          <Input value={g.endingEvery === undefined ? '' : String(g.endingEvery)} onChange={(e) => set({ endingEvery: numOr(e.target.value) })} inputMode="numeric" placeholder={`${DEFAULT_ENDING_EVERY} turns`} className="h-8 text-[12.5px]" />
        </Field>
      </Accordion>

      <Accordion title="Scene pictures" icon={<ImageIcon />} aside={pictures.length ? <Badge>{pictures.length}</Badge> : undefined}>
        <p className="-mt-1 text-[11.5px] text-fg-3">Your own pictures for this story — nothing is rendered. After each passage the game picks the one that fits (or none) and shows it under the passage.</p>
        <div className="flex flex-col gap-2">
          {pictures.map((p) => (
            <PictureRow key={p.id} p={p} onChange={(x) => set({ pictures: pictures.map((y) => (y.id === p.id ? { ...y, ...x } : y)) })} onRemove={() => set({ pictures: pictures.filter((y) => y.id !== p.id) })} />
          ))}
          <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} className="self-start" onClick={() => setPicking(true)}>
            Add pictures
          </Button>
        </div>
        <AssetPicker
          open={picking}
          onClose={() => setPicking(false)}
          kinds={['image']}
          multiple
          title="Scene pictures"
          onPick={(assets) => {
            setPicking(false)
            const add = assets.filter((a) => !pictures.some((p) => p.assetId === a.id)).map((a) => ({ id: nanoid(8), name: (a.name ?? 'Picture').replace(/\.[a-z0-9]{2,5}$/i, ''), assetId: a.id }))
            if (add.length) set({ enabled: game ? g.enabled : true, pictures: [...pictures, ...add] })
          }}
        />
      </Accordion>

      <Accordion title="Slash commands" icon={<Slash />} aside={g.commands.length ? <Badge>{g.commands.length}</Badge> : undefined}>
        <p className="-mt-1 text-[11.5px] text-fg-3">
          Type <b className="text-fg-2">/</b> in the turn box. Every story has {BUILTIN_COMMANDS.map((c) => `/${c.name}`).join(', ')}; add this story’s own here.
        </p>
        <div className="flex flex-col gap-2">
          {g.commands.map((c) => (
            <CommandRow key={c.id} c={c} onChange={(p) => commands.change(c.id, p)} onRemove={() => commands.remove(c.id)} />
          ))}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => set({ commands: [...g.commands, { id: nanoid(8), name: '', description: '', prompt: '', aside: true }] })}>
              Add command
            </Button>
            <Button size="sm" variant="ghost" icon={<Slash className="size-3.5" />} onClick={() => setMine(true)}>
              Your commands (every story)
            </Button>
          </div>
        </div>
      </Accordion>
      <MyCommandsDialog open={mine} onClose={() => setMine(false)} />
    </div>
  )
}
