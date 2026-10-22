// The story's cast: the user's own characters brought into a scenario or an
// adventure — the list (side panel, scenario editor), the picker, the play
// screen's quick-add button, the start flow's tiles and the sync hook that
// keeps following cards up to date with their characters.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Check, ChevronDown, Globe, ImagePlus, Mic, RefreshCw, ScanFace, Sparkles, SquareArrowOutUpRight, Trash2, UserPlus, UsersRound, Volume2, WandSparkles } from 'lucide-react'
import type { Character, ID, StoryCard, StoryCastSettings } from '@shared/types'
import { profileFirst } from '@shared/profile'
import { EqBars, playPreview, stopPreview, usePreviewKey } from '@/components/audio'
import { AssetThumb } from '@/components/media'
import { useCharacterNsfw } from '@/components/nsfw'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, Switch, SwitchRow } from '@/components/ui/controls'
import { SearchField } from '@/components/ui/input'
import { Dialog, MenuItem, MenuSeparator, Popover, Tooltip } from '@/components/ui/overlay'
import { Avatar, EmptyState, ProgressRing } from '@/components/ui/misc'
import { errorText, fileUrl } from '@/lib/api'
import { characterRefs } from '@/lib/characters'
import { cn } from '@/lib/utils'
import { ease, pop, spring, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useCollection, useDoc } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { addToCast, castIds, castMembers, castOutdated, isCastCard, refreshCastCard, removeFromCast, syncCast } from '../engine/cast'
import {
  isUnfinished,
  makeAllStoryCharacters,
  makeStoryCharacter,
  makeStoryVoice,
  ownedBy,
  PHASE_LABEL,
  refreshStoryLook,
  storyCastOf,
  storyCharacterCandidates,
  useStoryCardStatus,
  useStoryCharRuns,
  type StoryCardStatus,
  type StoryDoc,
  type StoryRef
} from '../engine/story-characters'
import { hasVoice } from '../engine/voices'
import { ChubCastTab } from '../../chub/CastChub'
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
  const nsfw = useCharacterNsfw(id)
  return <Avatar src={src} name={initialsName(character?.name ?? '?')} size={size} className={className} blur={nsfw.blur} />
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
/** `hide`: characters not to offer here (the profile's own where "Yourself" is a choice of its own). */
export function CharacterTiles({ selected, onToggle, inStory = [], hide = [], query = '', className }: { selected: ID[]; onToggle: (id: ID) => void; inStory?: ID[]; hide?: ID[]; query?: string; className?: string }): React.JSX.Element {
  const all = useCharacters()
  const characters = useMemo(() => (hide.length ? all.filter((c) => !hide.includes(c.id)) : all), [all, hide])
  const q = query.trim().toLowerCase()
  const list = useMemo(
    () =>
      profileFirst(
        characters
          .filter((c) => !q || c.name.toLowerCase().includes(q) || c.tags.some((t) => t.toLowerCase().includes(q)))
          .sort((a, b) => Number(inStory.includes(a.id)) - Number(inStory.includes(b.id)) || b.updatedAt - a.updatedAt)
      ),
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
  // Your own characters, or one from Chub (saved to your characters as it joins).
  const [from, setFrom] = useState<'mine' | 'chub'>('mine')
  useEffect(() => {
    if (!open) return
    setQ('')
    setPicked([])
    setAnnounce(false)
    setFrom('mine')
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
      width={from === 'chub' ? 880 : 640}
      footer={
        characters.length || from === 'chub' ? (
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
            {from === 'mine' && (
              <Button variant="primary" icon={<UserPlus className="size-3.5" />} disabled={!n} onClick={add}>
                {n > 1 ? `Add ${n}` : 'Add'}
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      <div className="px-4 pt-4 max-md:px-3 max-md:pt-3">
        <Segmented
          size="sm"
          value={from}
          onChange={setFrom}
          items={[
            { value: 'mine', label: 'Your characters', icon: <UsersRound />, count: characters.length || undefined },
            { value: 'chub', label: 'From Chub', icon: <Globe /> }
          ]}
          className="max-md:flex max-md:[&>button]:flex-1 max-md:[&>button]:justify-center"
        />
      </div>
      {from === 'chub' ? (
        <div className="p-4 max-md:p-3">
          <ChubCastTab
            onPick={(c) => {
              onAdd([c], !!join && announce && !join.busy)
              onClose()
            }}
          />
        </div>
      ) : characters.length ? (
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
  const nsfw = useCharacterNsfw(characterId)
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
      <Avatar src={src} name={initialsName(name)} size={dense ? 32 : 38} className="ring-2 ring-[color-mix(in_oklab,var(--accent)_40%,transparent)]" blur={nsfw.blur} />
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

// ─── Story characters ────────────────────────────────────────────────────────
// Character cards the story made into Stitch characters (engine/story-characters.ts): the chip on
// each card tile, its menu items, the actions in the card editor and the settings panel.

/** Play / stop a character's voice sample. */
export function VoiceSampleButton({ character, size = 'sm', className }: { character: Character; size?: 'xs' | 'sm'; className?: string }): React.JSX.Element | null {
  const asset = useDoc('assets', character.voice?.sampleAssetId)
  const playingKey = usePreviewKey()
  if (!asset) return null
  const key = `story-voice:${asset.id}`
  const playing = playingKey === key
  return (
    <IconButton
      label={playing ? 'Stop' : `Play ${character.name}'s voice`}
      size={size}
      onClick={(e) => {
        e.stopPropagation()
        if (playing) stopPreview()
        else void playPreview(fileUrl(asset.path), key)
      }}
      className={cn('max-md:size-8', playing && 'text-accent', className)}
    >
      {playing ? <EqBars className="h-3" /> : <Volume2 className="size-3.5" />}
    </IconButton>
  )
}

function useStoryActions(
  story: StoryRef,
  card: StoryCard
): {
  make: () => Promise<Character | undefined>
  refresh: (id: ID, reroll?: boolean) => void
  voice: (id: ID) => void
} {
  return {
    make: async () => {
      try {
        const r = await makeStoryCharacter(story, card.id, { card })
        r?.done.catch((err) => toast.error(`${card.name.trim() || 'The character'} isn't finished`, errorText(err)))
        return r?.character
      } catch (err) {
        toast.error('Could not make the character', errorText(err))
        return undefined
      }
    },
    refresh: (id, reroll) => void refreshStoryLook(story, id, { reroll }).catch((err) => toast.error('Could not refresh the sheet', errorText(err))),
    voice: (id) => void makeStoryVoice(story, id).catch((err) => toast.error('Could not make the voice', errorText(err)))
  }
}

const CHIP = 'inline-flex h-6 min-w-0 items-center gap-1 rounded-full border px-2 text-[11px] font-semibold whitespace-nowrap transition-colors [&>svg]:size-3 [&>svg]:shrink-0 max-md:h-8 max-md:px-2.5'
const CHIP_ACCENT = 'border-[color-mix(in_oklab,var(--accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] text-accent hover:bg-[color-mix(in_oklab,var(--accent)_17%,transparent)]'

function phaseText(st: StoryCardStatus): string {
  if (!st.phase) return ''
  if ((st.phase === 'sheet' || st.phase === 'portrait') && st.progress && st.progress.total > 1) return `${PHASE_LABEL[st.phase]} ${st.progress.done}/${st.progress.total}`
  return PHASE_LABEL[st.phase]
}

/** Status / quick action on a character card tile: Make character, render progress, problems, a changed look, the voice. */
export function StoryCharChip({ story, card }: { story: StoryRef; card: StoryCard }): React.JSX.Element | null {
  const st = useStoryCardStatus(story, card)
  const act = useStoryActions(story, card)
  const [starting, setStarting] = useState(false)
  if (card.type !== 'character' || card.cast) return null
  let key = ''
  let body: ReactNode = null
  if (!st.character) {
    key = 'make'
    body = (
      <button
        onClick={(e) => {
          e.stopPropagation()
          setStarting(true)
          void act.make().finally(() => setStarting(false))
        }}
        disabled={starting}
        className={cn(CHIP, CHIP_ACCENT, 'disabled:opacity-60')}
      >
        {starting ? <ProgressRing size={12} stroke={2} /> : <WandSparkles />}
        <span className="truncate">Make character</span>
      </button>
    )
  } else if (st.phase) {
    key = `phase-${st.phase}`
    body = (
      <span className={cn(CHIP, 'border-line bg-white/[0.04] text-fg-2')}>
        <ProgressRing value={st.progress?.value ? st.progress.value : undefined} size={12} stroke={2} />
        <span className="truncate">{phaseText(st)}</span>
      </span>
    )
  } else if (st.error && st.ours) {
    key = 'error'
    body = (
      <Tooltip content={st.error}>
        <span className={cn(CHIP, 'border-warning/30 bg-warning/10 text-warning')}>
          <AlertTriangle />
          <span className="truncate">{st.error.split(':')[0] || 'Problem'}</span>
        </span>
      </Tooltip>
    )
  } else if (st.lookChanged && st.ours) {
    key = 'look'
    body = (
      <Tooltip content="The story changed how they look — update the portrait and sheet">
        <button
          onClick={(e) => {
            e.stopPropagation()
            act.refresh(st.character!.id)
          }}
          className={cn(CHIP, CHIP_ACCENT)}
        >
          <RefreshCw />
          <span className="truncate">Look changed</span>
        </button>
      </Tooltip>
    )
  }
  return (
    <span className="ml-auto flex min-w-0 items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
      <AnimatePresence mode="wait" initial={false}>
        {body && (
          <motion.span key={key} initial={{ opacity: 0, y: 3, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -3, scale: 0.97 }} transition={{ duration: 0.18, ease }} className="flex min-w-0">
            {body}
          </motion.span>
        )}
      </AnimatePresence>
      {st.character && <VoiceSampleButton character={st.character} size="xs" />}
    </span>
  )
}

/** Card menu entries for a character card in a story. */
export function StoryCharMenuItems({ story, card }: { story: StoryRef; card: StoryCard }): React.JSX.Element | null {
  const navigate = useNavigate()
  const st = useStoryCardStatus(story, card)
  const act = useStoryActions(story, card)
  const sample = useDoc('assets', st.character?.voice?.sampleAssetId)
  if (card.type !== 'character') return null
  const c = st.character
  if (!c) {
    if (card.cast) return null
    return (
      <>
        <MenuItem icon={<WandSparkles />} onSelect={() => void act.make()} description="Portrait, sheet and voice from how the story describes them">
          Make character
        </MenuItem>
        <MenuSeparator />
      </>
    )
  }
  const busy = !!st.phase
  return (
    <>
      {st.ours && (
        <>
          <MenuItem icon={<RefreshCw />} disabled={busy} onSelect={() => act.refresh(c.id)} description={st.lookChanged ? 'Apply the story’s changes to their look' : undefined}>
            {st.lookChanged ? 'Update sheet' : 'Refresh sheet'}
          </MenuItem>
          <MenuItem icon={<ImagePlus />} disabled={busy} onSelect={() => act.refresh(c.id, true)}>
            New portrait &amp; sheet
          </MenuItem>
          <MenuItem icon={<Mic />} disabled={st.phase === 'voice'} onSelect={() => act.voice(c.id)}>
            {c.voice?.sampleAssetId ? 'Redo voice' : 'Make voice'}
          </MenuItem>
        </>
      )}
      {sample && (
        <MenuItem icon={<Volume2 />} onSelect={() => void playPreview(fileUrl(sample.path), `story-voice:${sample.id}`)}>
          Play voice sample
        </MenuItem>
      )}
      <MenuItem icon={<SquareArrowOutUpRight />} onSelect={() => navigate(`/characters/${c.id}`)}>
        Open character
      </MenuItem>
      <MenuSeparator />
    </>
  )
}

/** Card editor: make the card's character, or its status and actions once it's linked. */
export function StoryCharEditor({ story, card, onMade }: { story: StoryRef; card: StoryCard; onMade: (c: Character) => void }): React.JSX.Element | null {
  const st = useStoryCardStatus(story, card)
  const act = useStoryActions(story, card)
  const [starting, setStarting] = useState(false)
  if (card.cast) return null
  const c = st.character
  if (!c) {
    return (
      <div className="mt-3 flex items-start gap-3 rounded-xl border border-[color-mix(in_oklab,var(--accent)_25%,transparent)] bg-[color-mix(in_oklab,var(--accent)_6%,transparent)] p-3 max-md:flex-col max-md:items-stretch">
        <p className="min-w-0 flex-1 text-[12px] leading-snug text-fg-2">Let the story model read how they look and sound, then render a portrait in this story’s image style, a character sheet and a voice.</p>
        <Button
          size="sm"
          variant="primary"
          icon={<WandSparkles className="size-3.5" />}
          loading={starting}
          disabled={!card.name.trim()}
          onClick={() => {
            setStarting(true)
            void act
              .make()
              .then((made) => made && onMade(made))
              .finally(() => setStarting(false))
          }}
          className="max-md:h-9"
        >
          Make character
        </Button>
      </div>
    )
  }
  const busy = !!st.phase
  return (
    <div className="mt-3 flex flex-col gap-2.5">
      <AnimatePresence mode="wait" initial={false}>
        {(st.phase || st.error || st.lookChanged) && (
          <motion.div
            key={st.phase ?? (st.error ? 'error' : 'look')}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.2, ease }}
            className={cn('flex items-center gap-2 text-[12px] leading-snug', st.phase ? 'text-fg-2' : st.error ? 'text-warning' : 'text-accent')}
          >
            {st.phase ? (
              <ProgressRing value={st.progress?.value ? st.progress.value : undefined} size={14} stroke={2} />
            ) : st.error ? (
              <AlertTriangle className="size-3.5 shrink-0" />
            ) : (
              <RefreshCw className="size-3.5 shrink-0" />
            )}
            <span className="min-w-0">{st.phase ? `${phaseText(st)}…` : st.error ? st.error : 'The story changed how they look — update the sheet to match.'}</span>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="flex flex-wrap items-center gap-1.5">
        {st.ours && (
          <>
            <Button size="sm" variant="secondary" icon={<RefreshCw className="size-3.5" />} disabled={busy} onClick={() => act.refresh(c.id)} className="max-md:h-9">
              {st.lookChanged ? 'Update sheet' : 'Refresh sheet'}
            </Button>
            <Button size="sm" variant="ghost" icon={<ImagePlus className="size-3.5" />} disabled={busy} onClick={() => act.refresh(c.id, true)} className="max-md:h-9">
              New portrait
            </Button>
            <Button size="sm" variant="ghost" icon={<Mic className="size-3.5" />} disabled={st.phase === 'voice'} onClick={() => act.voice(c.id)} className="max-md:h-9">
              {c.voice?.sampleAssetId ? 'Redo voice' : 'Make voice'}
            </Button>
          </>
        )}
        <VoiceSampleButton character={c} />
      </div>
    </div>
  )
}

/** "Story characters": what the story made, Make all, and the automatic settings. */
export function StoryCharactersPanel({ story, doc, onSettings, className }: { story: StoryRef; doc: StoryDoc; onSettings: (s: StoryCastSettings) => void; className?: string }): React.JSX.Element {
  const s = storyCastOf(doc)
  const characters = useCollection('characters')
  const runs = useStoryCharRuns((st) => st.runs)
  const ours = useMemo(() => characters.filter((c) => ownedBy(c, story)).sort((a, b) => a.createdAt - b.createdAt), [characters, story.kind, story.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const candidates = storyCharacterCandidates(doc)
  const working = (c: Character): boolean => !!(runs[c.id] || c.fromStory?.pending || c.fromStory?.voicePending)
  const busy = ours.filter(working).length
  // Linked but missing their portrait, sheet or voice (say ComfyUI was off): Make all tries them again.
  const unfinished = ours.filter((c) => !working(c) && isUnfinished(c, s) && doc.cards.some((card) => card.characterId === c.id && card.id === c.fromStory?.cardId && !card.cast)).length
  const todo = candidates.length + unfinished
  const [open, setOpen] = useState(false)
  const set = (patch: Partial<StoryCastSettings>): void => onSettings({ ...s, ...patch })
  const summary = [ours.length ? `${ours.length} made` : 'None yet', busy ? `${busy} in progress` : '', s.auto ? 'automatic' : ''].filter(Boolean).join(' · ')
  const makeAll = (): void => {
    void makeAllStoryCharacters(story, (name, err) => toast.error(`${name} isn't finished`, errorText(err))).then((n) => {
      if (n) toast.info(n === 1 ? 'Making 1 character' : `Making ${n} characters`, 'Portraits, sheets and voices render in the background.')
    })
  }
  return (
    <div className={cn('rounded-2xl border border-line bg-white/[0.025] p-3', className)}>
      <div className="flex items-center gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-grad-soft text-accent [&>svg]:size-4">
          <WandSparkles />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold">Story characters</div>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
            {ours.length > 0 && (
              <span className="flex shrink-0 -space-x-1">
                <AnimatePresence initial={false}>
                  {ours.slice(-5).map((c) => (
                    <motion.span key={c.id} layout initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.4, opacity: 0 }} transition={spring} className="relative rounded-full ring-[1.5px] ring-[var(--panel-strong)]">
                      <Face id={c.id} size={16} />
                      {working(c) && <span className="absolute -inset-0.5 animate-pulse rounded-full ring-2 ring-[color-mix(in_oklab,var(--accent)_65%,transparent)]" />}
                    </motion.span>
                  ))}
                </AnimatePresence>
              </span>
            )}
            <span className="truncate text-[11px] text-fg-3">{summary}</span>
          </div>
        </div>
        <Button size="sm" variant="secondary" icon={<Sparkles className="size-3.5" />} disabled={!todo} onClick={makeAll} className="max-md:h-9">
          {todo ? `Make all · ${todo}` : 'Make all'}
        </Button>
        <IconButton label={open ? 'Hide settings' : 'Story characters settings'} size="sm" onClick={() => setOpen((o) => !o)} className="max-md:size-9">
          <ChevronDown className={cn('size-4 transition-transform duration-300', open && 'rotate-180')} />
        </IconButton>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
            <div className="mt-3 flex flex-col gap-3.5 border-t border-line pt-3.5">
              <SwitchRow
                label="Make them automatically"
                help="New character cards and people the story names become characters, and follow the story when it changes how they look."
                checked={s.auto}
                onChange={(auto) => {
                  set({ auto })
                  if (auto && candidates.length) toast.info(`${candidates.length} character card${candidates.length === 1 ? '' : 's'} will become characters`, 'Turn this off to make them one by one instead.')
                }}
              />
              <SwitchRow label="Portrait & sheet" help="A portrait in this story’s image style, then the sheet’s angles from it." checked={s.sheets} onChange={(sheets) => set({ sheets })} />
              <AnimatePresence initial={false}>
                {s.sheets && (
                  <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22, ease }} className="-mt-1 overflow-hidden">
                    <Segmented
                      size="sm"
                      className="w-full [&>button]:flex-1 [&>button]:justify-center max-md:[&>button]:h-8"
                      value={s.sheetDetail ?? 'angles'}
                      onChange={(sheetDetail) => set({ sheetDetail })}
                      items={[
                        { value: 'quick', label: 'Quick · 4' },
                        { value: 'angles', label: 'Angles · 9' },
                        { value: 'full', label: 'Full · 19' }
                      ]}
                    />
                  </motion.div>
                )}
              </AnimatePresence>
              <SwitchRow label="Voice" help="Designed from how the story says they sound — narration, dialogue and clips use it." checked={s.voices} onChange={(voices) => set({ voices })} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
