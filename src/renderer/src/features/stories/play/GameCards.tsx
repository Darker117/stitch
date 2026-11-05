// The story game on the page (`@shared/story-game`, `engine/game.ts`): the box under each passage (the world state,
// numbers with their level and change, flags, lists, events), the ending card when a passage reaches an ending,
// slash commands answered out of the story (asides), and fenced blocks a story's own instructions ask for, drawn as
// cards like the box.
import { createContext, useContext, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ChevronDown, Copy, Crown, EyeOff, RefreshCw, Slash, Trash2 } from 'lucide-react'
import type { Adventure, StoryAction } from '@shared/types'
import { boxText, EVENT_STATE_LABEL, eventsNow, formatValue, levelOf, shown, valuesOf, withoutStatusBoxes, type StoryAside, type StoryGame, type TrackedEvent, type VarChange } from '@shared/story-game'
import { useToasts } from '@/stores/toast'
import { Tooltip } from '@/components/ui/overlay'
import { NsfwVeil, useAssetNsfw } from '@/components/nsfw'
import { fileUrl } from '@/lib/api'
import { useDoc } from '@/stores/db'
import { Loader } from '@/components/ui/loader'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { gameOf, infoPanelOn, rewriteEpilogue, trackPassage, useGameTrack } from '../engine/game'
import type { AsideStream } from './usePlay'

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }): React.JSX.Element {
  const [done, setDone] = useState(false)
  return (
    <Tooltip content={done ? 'Copied' : label}>
      <button
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation()
          void navigator.clipboard.writeText(text).then(() => {
            setDone(true)
            setTimeout(() => setDone(false), 1400)
          })
        }}
        className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg"
      >
        {done ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      </button>
    </Tooltip>
  )
}

function ChangeBadge({ c }: { c: VarChange }): React.JSX.Element | null {
  if (typeof c.to !== 'number' || typeof c.from !== 'number') return null
  const d = c.to - c.from
  if (!d) return null
  const badge = <span className={cn('rounded-md px-1 text-[10.5px] font-semibold tabular-nums', d > 0 ? 'bg-success/12 text-success' : 'bg-danger/12 text-danger')}>{d > 0 ? `+${d}` : d}</span>
  return c.why ? <Tooltip content={c.why}>{badge}</Tooltip> : badge
}

const EVENT_DOT: Record<TrackedEvent['state'], string> = {
  due: 'bg-warning shadow-[0_0_8px_var(--warning)]',
  active: 'bg-accent shadow-[0_0_8px_var(--accent)]',
  upcoming: 'border border-fg-3',
  done: 'bg-success/70',
  failed: 'bg-danger/70',
  missed: 'bg-fg-3/50'
}

/** The box's contents: text values first (a grid), then numbers, flags and lists, then the events in play. */
function BoxBody({ game, values, changes, events }: { game: StoryGame; values: ReturnType<typeof valuesOf>; changes: VarChange[]; events: TrackedEvent[] }): React.JSX.Element {
  const vars = game.vars.filter(shown)
  const texts = vars.filter((v) => v.kind === 'text')
  const nums = vars.filter((v) => v.kind === 'number')
  const rest = vars.filter((v) => v.kind === 'flag' || v.kind === 'list')
  const changeOf = (id: string): VarChange | undefined => changes.find((c) => c.id === id)
  const live = events.filter((e) => e.state === 'due' || e.state === 'active' || e.state === 'upcoming').slice(0, 6)
  return (
    <div className="flex flex-col gap-2.5 px-3.5 pt-1 pb-3">
      {texts.length > 0 && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-x-4 gap-y-1.5">
          {texts.map((v) => {
            const ch = changeOf(v.id)
            return (
              <div key={v.id} className="min-w-0">
                <div className="label-caps truncate !text-[9.5px]">{v.name}</div>
                <div className={cn('text-[12.5px] leading-snug break-words text-fg', ch && 'text-accent')}>{formatValue(v, values[v.id])}</div>
              </div>
            )
          })}
        </div>
      )}
      {nums.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {nums.map((v) => {
            const val = values[v.id] as number
            const lo = v.min ?? 0
            const hi = v.max ?? Math.max(100, val)
            const pct = hi > lo ? Math.max(0, Math.min(1, (val - lo) / (hi - lo))) : 0
            const lv = levelOf(v, val)
            const ch = changeOf(v.id)
            return (
              <div key={v.id} className="flex items-center gap-2.5">
                <span className="w-[34%] min-w-0 truncate text-[11.5px] text-fg-2">{v.name}</span>
                <span className="milled relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full">
                  <motion.span initial={false} animate={{ scaleX: pct }} transition={{ duration: 0.7, ease }} className="absolute inset-0 origin-left rounded-full bg-grad" />
                </span>
                <span className="shrink-0 text-[11.5px] text-fg tabular-nums">{formatValue(v, val)}</span>
                {lv && <span className="hidden shrink-0 text-[11px] text-accent sm:inline">{lv.name}</span>}
                {ch && <ChangeBadge c={ch} />}
              </div>
            )
          })}
        </div>
      )}
      {rest.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px]">
          {rest.map((v) => {
            const val = values[v.id]
            const ch = changeOf(v.id)
            return (
              <span key={v.id} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="text-fg-3">{v.name}</span>
                {v.kind === 'flag' ? (
                  <span className={cn('rounded-full px-2 py-px text-[11px] font-medium', val ? 'bg-[color-mix(in_oklab,var(--accent)_16%,transparent)] text-accent' : 'bg-white/[0.06] text-fg-3', ch && 'ring-1 ring-accent/50')}>{val ? 'Yes' : 'No'}</span>
                ) : Array.isArray(val) && val.length ? (
                  val.map((it) => (
                    <span key={it} className="rounded-full border border-line bg-white/[0.04] px-2 py-px text-[11px] text-fg-2">
                      {it}
                    </span>
                  ))
                ) : (
                  <span className="text-fg-3">None</span>
                )}
              </span>
            )
          })}
        </div>
      )}
      {live.length > 0 && (
        <div className="flex flex-col gap-1 border-t border-line pt-2">
          {live.map((e) => (
            <div key={e.id} className="flex items-center gap-2 text-[11.5px]">
              <span className={cn('size-1.5 shrink-0 rounded-full', EVENT_DOT[e.state])} />
              <span className="shrink-0 text-fg-3">{EVENT_STATE_LABEL[e.state]}</span>
              <span className="min-w-0 truncate text-fg-2">
                {e.name}
                {e.state === 'upcoming' && e.when ? <span className="text-fg-3"> · {e.when}</span> : null}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** The game's box under a passage: open under the latest one, one line (tap to open) under older ones. */
export function GameBox({ adv, action, turn, latest }: { adv: Adventure; action: StoryAction; turn: number; latest: boolean }): React.JSX.Element | null {
  const game = gameOf(adv)
  const busy = useGameTrack((s) => !!s.busy[action.id])
  const [open, setOpen] = useState<boolean | null>(null)
  if (!game || !game.vars.some(shown) && !game.events.length && game.storyEvents === false) return null
  const state = action.state
  if (!state && !busy) return null
  // The info panel off: the game runs on unseen — only an ending reached still shows.
  if (!infoPanelOn(adv)) {
    if (!state?.ending) return null
    return (
      <div className="mt-3 font-sans" data-game-ending>
        <EndingCard adv={adv} game={game} endingId={state.ending.id} epilogue={state.ending.epilogue} />
      </div>
    )
  }
  const expanded = open ?? latest
  const title = game.title?.trim() || 'Info'
  if (!state) {
    return (
      <div className="mt-3 flex items-center gap-2 font-sans text-[12px] text-fg-3">
        <Loader size={14} />
        <span>Updating the game…</span>
      </div>
    )
  }
  const values = valuesOf(game, state)
  const events = eventsNow(game, state, turn)
  const head = game.vars
    .filter((v) => shown(v) && v.kind === 'text' && String(values[v.id]).trim())
    .slice(0, 3)
    .map((v) => formatValue(v, values[v.id]))
  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease }}
      className="mt-3 overflow-hidden rounded-2xl border border-line bg-[color-mix(in_oklab,var(--fg)_3.5%,transparent)] font-sans shadow-[inset_0_1px_0_rgb(255_255_255/0.04)]"
      data-game-box
    >
      <div className="flex items-center gap-2 px-3.5 py-2">
        <button onClick={() => setOpen(!expanded)} className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={expanded} aria-label={`${title} — turn ${turn}`}>
          <span className="text-[10.5px] font-bold tracking-[0.12em] text-accent uppercase [text-shadow:0_0_10px_var(--glow-soft)]">{title}</span>
          <span className="text-[11px] text-fg-3 tabular-nums">Turn {turn}</span>
          {!expanded && head.length > 0 && <span className="min-w-0 truncate text-[11.5px] text-fg-3">· {head.join(' · ')}</span>}
        </button>
        <CopyButton text={boxText(game, values, turn)} label="Copy the box" />
        <HidePanelButton />
        {latest && (
          <Tooltip content="Read this passage again">
            <button aria-label="Update the game from this passage" onClick={() => void trackPassage(adv.id, action.id, { force: true })} disabled={busy} className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg disabled:opacity-40">
              {busy ? <Loader size={13} /> : <RefreshCw className="size-3.5" />}
            </button>
          </Tooltip>
        )}
        <motion.button onClick={() => setOpen(!expanded)} animate={{ rotate: expanded ? 180 : 0 }} transition={{ duration: 0.25, ease }} className="grid size-6 place-items-center rounded-md text-fg-3 hover:text-fg" aria-label={expanded ? 'Fold' : 'Open'}>
          <ChevronDown className="size-3.5" />
        </motion.button>
      </div>
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }}>
            <BoxBody game={game} values={values} changes={state.changes ?? []} events={events} />
          </motion.div>
        )}
      </AnimatePresence>
      {state.ending && <EndingCard adv={adv} game={game} endingId={state.ending.id} epilogue={state.ending.epilogue} />}
    </motion.div>
  )
}

/**
 * The creator's own picture the tracker picked for this passage (`StoryGame.pictures`, `TurnState.picture`): only a
 * picture registered for the story, never one from the passage's words.
 */
export function ScenePicture({ adv, action, onOpen }: { adv: Adventure; action: StoryAction; onOpen: (id: string) => void }): React.JSX.Element | null {
  const game = gameOf(adv)
  const pic = action.state?.picture ? game?.pictures?.find((p) => p.id === action.state!.picture) : undefined
  const asset = useDoc('assets', pic?.assetId)
  const nsfw = useAssetNsfw(asset)
  if (!pic || !asset || asset.kind !== 'image') return null
  const ratio = asset.width && asset.height ? asset.width / asset.height : 4 / 3
  return (
    <motion.figure initial={{ opacity: 0, y: 6, filter: 'blur(10px)' }} animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }} transition={{ duration: 0.6, ease }} className="mt-3 font-sans" data-scene-picture>
      <div className="relative mx-auto w-full max-w-[560px] overflow-hidden rounded-2xl ring-1 ring-line" style={{ aspectRatio: String(ratio), maxHeight: 420 }}>
        <NsfwVeil state={nsfw}>
          <img src={fileUrl(asset.path)} alt={pic.name} draggable={false} onClick={() => onOpen(asset.id)} className="absolute inset-0 size-full cursor-zoom-in object-cover" />
        </NsfwVeil>
      </div>
      <figcaption className="mt-1 text-center text-[11px] text-fg-3">{pic.name}</figcaption>
    </motion.figure>
  )
}

const RARITY: Record<string, string> = { common: 'Common', rare: 'Rare', epic: 'Epic', legendary: 'Legendary' }

/** An ending reached: its name, how rare, the two numbers it ended on, and its epilogue. */
function EndingCard({ adv, game, endingId, epilogue }: { adv: Adventure; game: StoryGame; endingId: string; epilogue?: string }): React.JSX.Element | null {
  const def = game.endings.find((e) => e.id === endingId)
  const reached = adv.endings?.find((e) => e.id === endingId)
  const [writing, setWriting] = useState(false)
  if (!def && !reached) return null
  const name = def?.name ?? reached?.name ?? 'Ending'
  const text = epilogue ?? reached?.epilogue
  const rarity = def?.rarity ?? reached?.rarity
  return (
    <motion.div initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.5, ease }} className="relative m-2 mt-0 overflow-hidden rounded-xl border border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-grad-soft p-4">
      <span aria-hidden className="st-glow pointer-events-none absolute -top-10 -right-10 size-32 rounded-full bg-grad opacity-30 blur-2xl" />
      <div className="relative flex items-center gap-2">
        <Crown className="size-4 text-accent" />
        <span className="label-caps !text-accent">Ending reached</span>
        {rarity && <span className="rounded-full border border-line px-2 py-px text-[10.5px] text-fg-2">{RARITY[rarity]}</span>}
        <span className="flex-1" />
        {reached && <span className="text-[11px] text-fg-2 tabular-nums">Turn {reached.turn}</span>}
      </div>
      <div className="relative mt-1.5 font-serif text-[20px] leading-tight font-semibold text-grad">{name}</div>
      {reached?.top?.length ? (
        <div className="relative mt-2 flex flex-wrap gap-3 text-[11.5px] text-fg-2">
          {reached.top.map((t) => (
            <span key={t.name}>
              {t.name} <b className="text-fg tabular-nums">{t.value}</b>
              {t.max ? <span className="text-fg-3">/{t.max}</span> : null}
            </span>
          ))}
        </div>
      ) : null}
      <div className="relative mt-3 font-serif text-[14px] leading-relaxed whitespace-pre-wrap text-[var(--st-text,var(--fg))]">
        {text ? (
          text
        ) : (
          <span className="flex items-center gap-2 font-sans text-[12px] text-fg-3">
            <Loader size={14} /> Writing the epilogue…
          </span>
        )}
      </div>
      {text && (
        <div className="relative mt-3 flex items-center gap-1">
          <CopyButton text={`${name}\n\n${text}`} label="Copy the epilogue" />
          <Tooltip content="Write the epilogue again">
            <button
              aria-label="Write the epilogue again"
              disabled={writing}
              onClick={() => {
                setWriting(true)
                void rewriteEpilogue(adv.id, endingId).finally(() => setWriting(false))
              }}
              className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg disabled:opacity-40"
            >
              {writing ? <Loader size={13} /> : <RefreshCw className="size-3.5" />}
            </button>
          </Tooltip>
          <span className="ml-1 text-[11px] text-fg-3">The story goes on — keep playing whenever you like.</span>
        </div>
      )}
    </motion.div>
  )
}

/** A slash command answered out of the story: shown apart, never read back into it. */
export function AsideCard({ aside, live, onRemove, onRetry }: { aside: StoryAside | AsideStream; live?: boolean; onRemove?: () => void; onRetry?: () => void }): React.JSX.Element {
  const name = 'command' in aside ? aside.command.name : aside.name
  const input = aside.input
  return (
    <motion.div layout="position" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className="group/aside relative my-4 overflow-hidden rounded-2xl border border-line border-dashed bg-[color-mix(in_oklab,var(--fg)_3%,transparent)] font-sans" data-aside={aside.id}>
      <div className="flex items-center gap-2 px-3.5 py-2">
        <span className="flex items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] px-2 py-0.5 text-[11.5px] font-semibold text-accent">
          <Slash className="size-3" />
          {name}
        </span>
        {input && <span className="min-w-0 truncate text-[12px] text-fg-2">{input}</span>}
        <span className="flex-1" />
        <span className="text-[10.5px] tracking-wide text-fg-3 uppercase">Out of the story</span>
        {!live && (
          <span className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/aside:opacity-100 max-md:opacity-100">
            <CopyButton text={aside.text} />
            {onRetry && (
              <Tooltip content="Ask again">
                <button aria-label="Ask again" onClick={onRetry} className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg">
                  <RefreshCw className="size-3.5" />
                </button>
              </Tooltip>
            )}
            {onRemove && (
              <Tooltip content="Remove">
                <button aria-label="Remove" onClick={onRemove} className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-danger">
                  <Trash2 className="size-3.5" />
                </button>
              </Tooltip>
            )}
          </span>
        )}
      </div>
      <div className="px-3.5 pb-3 font-serif text-[0.95em] leading-relaxed whitespace-pre-wrap" style={{ color: 'var(--st-text)' }}>
        {aside.text ? (
          aside.text
        ) : (
          <span className="flex items-center gap-2 py-1 font-sans text-[12px] text-fg-3">
            <Loader size={14} /> Writing…
          </span>
        )}
        {live && aside.text && <span className="st-caret" />}
      </div>
    </motion.div>
  )
}

/**
 * Switches the story's info panel (the play screen provides it, through its own pending edits): the box's and a status
 * box's Hide button. Unset = no button (a preview, the scenario editor).
 */
export const InfoPanelSwitch = createContext<((on: boolean) => void) | null>(null)

/** The info panel's Hide button: off for this story, with the way back named and Undo. */
function HidePanelButton(): React.JSX.Element | null {
  const set = useContext(InfoPanelSwitch)
  if (!set) return null
  return (
    <Tooltip content="Hide the info panel in this story">
      <button
        aria-label="Hide the info panel"
        onClick={(e) => {
          e.stopPropagation()
          set(false)
          useToasts.getState().push({ title: 'Info panel hidden', body: 'The narrator writes only the story now. Turn it back on in Settings → Gameplay → Storytelling.', action: { label: 'Undo', run: () => set(true) }, ms: 6000 })
        }}
        className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg"
      >
        <EyeOff className="size-3.5" />
      </button>
    </Tooltip>
  )
}

/**
 * A passage's text with its fenced blocks (a status box its own instructions ask for) drawn as cards — one still being
 * written too. `boxes` false = the info panel is off: they're left out.
 */
export function PassageText({ text, className, boxes = true }: { text: string; className?: string; boxes?: boolean }): React.JSX.Element {
  if (!text.includes('```')) return <span className={className}>{text}</span>
  // A fence just starting (no line break after its label yet) isn't shown as text in the meantime.
  const t = text.replace(/```[^\n`]*$/, '')
  if (!boxes) return <span className={className}>{withoutStatusBoxes(t)}</span>
  const parts: React.ReactNode[] = []
  const re = /```([^\n`]*)\n([\s\S]*?)(?:\n?```|$)/g
  let at = 0
  let m: RegExpExecArray | null
  let k = 0
  while ((m = re.exec(t))) {
    if (!m[0]) break
    if (m.index > at) parts.push(<span key={k++}>{t.slice(at, m.index).replace(/\n+$/, '')}</span>)
    const label = m[1].trim() || 'Info'
    const body = m[2].replace(/\s+$/, '')
    parts.push(
      <span key={k++} className="my-2.5 block overflow-hidden rounded-2xl border border-line bg-[color-mix(in_oklab,var(--fg)_3.5%,transparent)] font-sans not-italic" data-status-box>
        <span className="flex items-center gap-1 px-3.5 pt-2">
          <span className="flex-1 text-[10.5px] font-bold tracking-[0.12em] text-accent uppercase">{label}</span>
          <CopyButton text={body} />
          <HidePanelButton />
        </span>
        <span className="block px-3.5 pt-1 pb-3 text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg-2 [overflow-wrap:anywhere]">{body}</span>
      </span>
    )
    at = m.index + m[0].length
  }
  if (at < t.length) parts.push(<span key={k++}>{t.slice(at).replace(/^\n+/, '')}</span>)
  return <span className={className}>{parts}</span>
}
