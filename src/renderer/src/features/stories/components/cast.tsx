// The story's cast: the user's own characters brought into a scenario or an
// adventure — the list (side panel, scenario editor), the picker, the play
// screen's quick-add button, the start flow's tiles and the sync hook that
// keeps following cards up to date with their characters.
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Check, Mic, RefreshCw, ScanFace, SquareArrowOutUpRight, Trash2, UserPlus, UsersRound } from 'lucide-react'
import type { Character, ID, StoryCard } from '@shared/types'
import { AssetThumb } from '@/components/media'
import { Button, IconButton } from '@/components/ui/button'
import { Switch } from '@/components/ui/controls'
import { SearchField } from '@/components/ui/input'
import { Dialog, Popover, Tooltip } from '@/components/ui/overlay'
import { Avatar, EmptyState } from '@/components/ui/misc'
import { characterRefs } from '@/lib/characters'
import { cn } from '@/lib/utils'
import { pop, spring, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useCollection, useDoc } from '@/stores/db'
import { useToasts } from '@/stores/toast'
import { addToCast, castIds, castMembers, castOutdated, isCastCard, refreshCastCard, removeFromCast, syncCast } from '../engine/cast'
import { hasVoice } from '../engine/voices'
import { faceAssetId, useCharacterFace, useCharacters } from '../hooks'

type CardsChange = (fn: (cur: StoryCard[]) => StoryCard[]) => void

/** Keep cast cards that follow their character in step with profile edits. */
export function useCastSync(cards: StoryCard[] | undefined, apply: CardsChange): void {
  const characters = useCollection('characters')
  useEffect(() => {
    if (!cards?.length) return
    const byId = new Map(characters.map((c) => [c.id, c]))
    const get = (id: ID): Character | undefined => byId.get(id)
    if (syncCast(cards, get)) apply((cur) => syncCast(cur, get) ?? cur)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [characters, cards])
}

/** Name for avatar initials: a quoted nickname is left out (`Jonas "Jax" Reed` → JR). */
export function initialsName(name: string): string {
  return name.replace(/["“”][^"“”]*["“”]/g, ' ').replace(/["“”]/g, '').replace(/\s+/g, ' ').trim() || name
}

function Face({ id, size, className }: { id: ID; size: number; className?: string }): React.JSX.Element {
  const { character, src } = useCharacterFace(id)
  return <Avatar src={src} name={initialsName(character?.name ?? '?')} size={size} className={className} />
}

// ─── Tiles (picker + start flow) ─────────────────────────────────────────────

function CharacterTile({ c, selected, inStory, onToggle }: { c: Character; selected: boolean; inStory: boolean; onToggle: () => void }): React.JSX.Element {
  const face = useDoc('assets', faceAssetId(c))
  const refs = characterRefs(c, 1).length > 0
  const voiced = hasVoice(c.voice)
  return (
    <motion.button
      layout="position"
      variants={pop}
      whileTap={inStory ? undefined : { scale: 0.97 }}
      onClick={inStory ? undefined : onToggle}
      aria-pressed={selected}
      aria-disabled={inStory}
      className={cn('group relative flex flex-col overflow-hidden rounded-2xl border bg-white/[0.03] text-left transition-colors duration-200', inStory ? 'cursor-default border-line' : selected ? 'border-transparent' : 'border-line hover:border-line-strong')}
    >
      <div className="relative aspect-[4/5] w-full overflow-hidden">
        {face ? (
          <AssetThumb asset={face} rounded="rounded-none" hoverPlay={false} className={cn('size-full ring-0', inStory && 'opacity-45')} />
        ) : (
          <div className={cn('grid size-full place-items-center bg-grad-soft', inStory && 'opacity-45')}>
            <Avatar name={initialsName(c.name)} size={56} />
          </div>
        )}
        <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,rgb(0_0_0/0.72),transparent_55%)]" />
        <div className="absolute inset-x-0 bottom-0 p-2.5">
          <div className="truncate text-[13px] font-semibold text-white">{c.name || 'Unnamed'}</div>
          <div className="mt-1 flex items-center gap-1.5 text-white/75 [&_svg]:size-3">
            {refs && (
              <span title="Scenes keep their face">
                <ScanFace />
              </span>
            )}
            {voiced && (
              <span title="Has a voice">
                <Mic />
              </span>
            )}
            <span className="truncate text-[10.5px]">{inStory ? 'In the story' : c.locked ? 'Locked sheet' : refs ? 'Has references' : 'Described in text'}</span>
          </div>
        </div>
        <AnimatePresence>
          {(selected || inStory) && (
            <motion.span
              initial={{ scale: 0.4, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.4, opacity: 0 }}
              transition={spring}
              className={cn('absolute top-2 right-2 grid size-6 place-items-center rounded-full', inStory ? 'bg-white/20 text-white backdrop-blur' : 'bg-accent text-accent-fg')}
            >
              <Check className="size-3.5" strokeWidth={3} />
            </motion.span>
          )}
        </AnimatePresence>
      </div>
      <AnimatePresence>
        {selected && (
          <motion.span
            key="ring"
            initial={{ opacity: 0, scale: 1.04 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 1.04 }}
            transition={spring}
            className="pointer-events-none absolute inset-0 rounded-2xl ring-2 ring-[color-mix(in_oklab,var(--accent)_70%,transparent)]"
          />
        )}
      </AnimatePresence>
    </motion.button>
  )
}

/** Grid of the user's characters to pick from. */
export function CharacterTiles({ selected, onToggle, inStory = [], query = '', className }: { selected: ID[]; onToggle: (id: ID) => void; inStory?: ID[]; query?: string; className?: string }): React.JSX.Element {
  const characters = useCharacters()
  const q = query.trim().toLowerCase()
  const list = useMemo(
    () =>
      characters
        .filter((c) => !q || c.name.toLowerCase().includes(q) || c.tags.some((t) => t.toLowerCase().includes(q)))
        .sort((a, b) => Number(inStory.includes(a.id)) - Number(inStory.includes(b.id)) || b.updatedAt - a.updatedAt),
    [characters, q, inStory]
  )
  if (!list.length) return <div className="px-2 py-10 text-center text-[12.5px] text-fg-3">{characters.length ? 'No characters match.' : 'No characters yet.'}</div>
  return (
    <motion.div initial="initial" animate="animate" className={cn('grid grid-cols-4 gap-2.5 max-md:grid-cols-2 max-md:gap-2', className)}>
      {list.map((c) => (
        <CharacterTile key={c.id} c={c} selected={selected.includes(c.id)} inStory={inStory.includes(c.id)} onToggle={() => onToggle(c.id)} />
      ))}
    </motion.div>
  )
}

// ─── Picker ──────────────────────────────────────────────────────────────────

export function CastPicker({
  open,
  onClose,
  cards,
  onAdd,
  join
}: {
  open: boolean
  onClose: () => void
  cards: StoryCard[]
  onAdd: (characters: Character[], announce: boolean) => void
  /** Offer the opt-in "… joins the story" line (while playing). `busy`: a turn is being written. */
  join?: { busy?: boolean }
}): React.JSX.Element {
  const navigate = useNavigate()
  const characters = useCharacters()
  const [q, setQ] = useState('')
  const [picked, setPicked] = useState<ID[]>([])
  const [announce, setAnnounce] = useState(false)
  useEffect(() => {
    if (!open) return
    setQ('')
    setPicked([])
    setAnnounce(false)
  }, [open])
  const inStory = useMemo(() => castIds(cards), [cards])
  const add = (): void => {
    const chosen = picked.map((id) => characters.find((c) => c.id === id)).filter((c): c is Character => !!c)
    if (!chosen.length) return
    onAdd(chosen, !!join && announce && !join.busy)
    onClose()
  }
  const n = picked.length
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Add characters to the story"
      description="The AI learns who they are; scenes keep their face and narration uses their voice."
      width={640}
      footer={
        characters.length ? (
          <>
            {join && (
              <label className={cn('mr-auto flex min-w-0 cursor-default items-center gap-2.5', join.busy && 'opacity-50')}>
                <Switch size="sm" checked={announce && !join.busy} onChange={setAnnounce} disabled={join.busy} />
                <span className="min-w-0">
                  <span className="block text-[12.5px] font-medium">Write them in</span>
                  <span className="block truncate text-[11px] text-fg-3">{join.busy ? 'Available once this turn is written' : 'Adds “… joins the story.” as your next turn'}</span>
                </span>
              </label>
            )}
            <Button variant="ghost" onClick={onClose} className="max-md:hidden">
              Cancel
            </Button>
            <Button variant="primary" icon={<UserPlus className="size-3.5" />} disabled={!n} onClick={add}>
              {n > 1 ? `Add ${n}` : 'Add'}
            </Button>
          </>
        ) : undefined
      }
    >
      {characters.length ? (
        <div className="flex flex-col gap-3 p-4 max-md:p-3">
          <SearchField value={q} onChange={setQ} placeholder="Search your characters" />
          <CharacterTiles selected={picked} inStory={inStory} query={q} onToggle={(id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]))} />
        </div>
      ) : (
        <EmptyState
          icon={<UsersRound />}
          title="No characters yet"
          body="Create a character — a reference image, a sheet and a voice — and bring them into any story."
          action={
            <Button
              variant="primary"
              onClick={() => {
                onClose()
                navigate('/characters')
              }}
            >
              Open Characters
            </Button>
          }
          className="py-10"
        />
      )}
    </Dialog>
  )
}

// ─── List ────────────────────────────────────────────────────────────────────

function statusOf(card: StoryCard, c: Character | undefined): string {
  if (!c) return 'Character deleted — their card stays in the story'
  if (!isCastCard(card)) return 'From a story card linked to them'
  if (card.cast?.syncedAt === undefined) return 'Card edited for this story'
  if (castOutdated(card, c)) return 'Updating from their profile…'
  return 'Follows their profile'
}

function CastRow({ card, characterId, onChange, dense }: { card: StoryCard; characterId: ID; onChange: CardsChange; dense?: boolean }): React.JSX.Element {
  const navigate = useNavigate()
  const { character, src } = useCharacterFace(characterId)
  const refs = character ? characterRefs(character, 1).length > 0 : false
  const voiced = hasVoice(character?.voice)
  const name = character?.name || card.name || 'Unknown character'
  const canRefresh = !!character && isCastCard(card) && card.cast?.syncedAt === undefined
  const remove = (): void => {
    let removed: StoryCard[] = []
    onChange((cur) => {
      removed = cur.filter((c) => c.characterId === characterId)
      return removeFromCast(cur, characterId)
    })
    useToasts.getState().push({ title: `${name} left the story`, action: { label: 'Undo', run: () => onChange((cur) => [...cur, ...removed.filter((r) => !cur.some((c) => c.id === r.id))]) } })
  }
  return (
    <motion.div layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: -12, transition: { duration: 0.16 } }} transition={springSoft} className={cn('group/cast flex items-center gap-3 rounded-xl border border-line bg-white/[0.03] p-2.5', dense && 'p-2')}>
      <Avatar src={src} name={initialsName(name)} size={dense ? 32 : 38} className="ring-2 ring-[color-mix(in_oklab,var(--accent)_40%,transparent)]" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-[13px] font-semibold">{name}</span>
          {refs && (
            <Tooltip content="Scenes keep their face">
              <ScanFace className="size-3 shrink-0 text-accent" />
            </Tooltip>
          )}
          {voiced && (
            <Tooltip content="Narration uses their voice">
              <Mic className="size-3 shrink-0 text-accent" />
            </Tooltip>
          )}
        </div>
        <div className="truncate text-[11px] text-fg-3">{statusOf(card, character)}</div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {canRefresh && (
          <IconButton label="Rebuild from their profile" size="sm" className="max-md:size-9" onClick={() => onChange((cur) => cur.map((c) => (c.id === card.id && character ? refreshCastCard(c, character) : c)))}>
            <RefreshCw className="size-3.5" />
          </IconButton>
        )}
        {character && (
          <IconButton label="Open character" size="sm" className="max-md:size-9" onClick={() => navigate(`/characters/${character.id}`)}>
            <SquareArrowOutUpRight className="size-3.5" />
          </IconButton>
        )}
        <IconButton label={`Remove ${name} from the story`} size="sm" className="hover:text-danger max-md:size-9" onClick={remove}>
          <Trash2 className="size-3.5" />
        </IconButton>
      </div>
    </motion.div>
  )
}

/**
 * The cast with an Add button. `onAdd` handles picked characters (defaults to
 * adding their cards); `join` offers the "joins the story" line while playing.
 */
export function CastList({
  cards,
  onChange,
  onAdd,
  join,
  dense,
  className,
  onPick
}: {
  cards: StoryCard[]
  onChange: CardsChange
  onAdd?: (characters: Character[], announce: boolean) => void
  join?: { busy?: boolean }
  dense?: boolean
  className?: string
  /** Open the picker somewhere else (e.g. when the list lives in a popover that closes first). */
  onPick?: () => void
}): React.JSX.Element {
  const [picking, setPicking] = useState(false)
  const members = castMembers(cards)
  const add = onAdd ?? ((chars: Character[]) => onChange((cur) => addToCast(cur, chars)))
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div className="flex items-center gap-2">
        <div className="label-caps flex-1">
          Cast{members.length ? <span className="ml-1.5 text-fg-3">{members.length}</span> : null}
        </div>
        <Button size="sm" variant="secondary" icon={<UserPlus className="size-3.5" />} onClick={() => (onPick ? onPick() : setPicking(true))} className="max-md:h-9">
          Add character
        </Button>
      </div>
      <AnimatePresence initial={false} mode="popLayout">
        {members.map((m) => (
          <CastRow key={m.characterId} card={m.card} characterId={m.characterId} onChange={onChange} dense={dense} />
        ))}
      </AnimatePresence>
      {!members.length && <p className="px-1 text-[12px] leading-relaxed text-fg-3">Bring your own characters into this story. The AI gets a card for each, scenes keep their face and narration speaks their lines in their voice.</p>}
      {!onPick && <CastPicker open={picking} onClose={() => setPicking(false)} cards={cards} onAdd={add} join={join} />}
    </div>
  )
}

// ─── Play screen quick add ───────────────────────────────────────────────────

export function CastButton({ cards, onChange, onAdd, busy }: { cards: StoryCard[]; onChange: CardsChange; onAdd: (characters: Character[], announce: boolean) => void; busy?: boolean }): React.JSX.Element {
  const phone = useCompact()
  const [open, setOpen] = useState(false)
  const [picking, setPicking] = useState(false)
  const members = castMembers(cards)
  const shown = members.slice(0, phone ? 2 : 3)
  return (
    <>
      <Popover
        open={open}
        onOpenChange={setOpen}
        side="bottom"
        align="end"
        className="w-[340px] p-3"
        trigger={
          <button
            aria-label={members.length ? `Cast: ${members.length} character${members.length === 1 ? '' : 's'}` : 'Add a character to the story'}
            className="flex h-8 items-center gap-1.5 rounded-[10px] px-2 text-[12px] font-medium text-fg-2 transition hover:bg-white/[0.07] hover:text-fg max-md:size-9 max-md:justify-center max-md:px-0"
          >
            {shown.length ? (
              <span className="flex -space-x-1.5">
                <AnimatePresence initial={false}>
                  {shown.map((m) => (
                    <motion.span key={m.characterId} layout initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.4, opacity: 0 }} transition={spring} className="rounded-full ring-2 ring-[var(--panel-strong)]">
                      <Face id={m.characterId} size={phone ? 18 : 20} />
                    </motion.span>
                  ))}
                </AnimatePresence>
              </span>
            ) : (
              <UserPlus className="size-3.5 max-md:size-4" />
            )}
            <span className="max-md:hidden">{members.length > shown.length ? `+${members.length - shown.length}` : members.length ? 'Cast' : 'Add character'}</span>
          </button>
        }
      >
        <CastList
          cards={cards}
          onChange={onChange}
          dense
          onPick={() => {
            setOpen(false)
            setPicking(true)
          }}
        />
      </Popover>
      <CastPicker open={picking} onClose={() => setPicking(false)} cards={cards} onAdd={onAdd} join={{ busy }} />
    </>
  )
}
