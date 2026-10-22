// Who the player is while playing — yourself (your profile), one of your characters or the story's own
// hero — shown in Now Playing and the side panel's Details, and switchable mid-story. The choice
// flows through `engine/player.ts`: the context's player block, scene references and voices.
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ChevronDown, Feather, Pencil, UserRound } from 'lucide-react'
import type { Adventure, Character, StoryCard } from '@shared/types'
import { IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Avatar } from '@/components/ui/misc'
import { fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast, useToasts } from '@/stores/toast'
import { faceAssetId, useCharacterFace, useCharacters } from '../hooks'
import { initialsName } from '../components/cast'
import { playerFields, playerLabel, playerMode, profileName, withoutCastMember, type PlayerMode } from '../engine/player'
import { useCharacterNsfw } from '@/components/nsfw'
import { PROFILE_CHARACTER_ID } from '@shared/profile'

type PlayerPatch = Partial<Adventure['player']>

/** The profile avatar (persona). */
function usePersonaFace(): { name: string; src?: string } {
  const settings = useSettings((s) => s.settings)
  const avatar = useDoc('assets', settings?.persona?.avatarAssetId || undefined)
  return { name: profileName(settings) || 'You', src: avatar ? fileUrl(avatar.path) : undefined }
}

function CharacterFace({ c, size }: { c: Character; size: number }): React.JSX.Element {
  const face = useDoc('assets', faceAssetId(c))
  const nsfw = useCharacterNsfw(c.id)
  return <Avatar src={face ? fileUrl(face.path) : undefined} name={initialsName(c.name)} size={size} blur={nsfw.blur} />
}

function Option({ active, onClick, art, title, sub }: { active: boolean; onClick: () => void; art: React.ReactNode; title: string; sub: string }): React.JSX.Element {
  return (
    <button onClick={onClick} aria-pressed={active} className={cn('flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-white/[0.06] max-md:py-2', active && 'bg-white/[0.07]')}>
      {art}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium">{title}</span>
        <span className="block truncate text-[11px] text-fg-3">{sub}</span>
      </span>
      {active && <Check className="size-3.5 shrink-0 text-accent" />}
    </button>
  )
}

/**
 * The player row with a "Change" list: yourself, the story's hero, or one of your characters.
 * `open`: start with the list showing (the Details section).
 */
export function PlayerChoice({
  adv,
  onPlayer,
  onCards,
  open: startOpen = false,
  className
}: {
  adv: Adventure
  onPlayer: (p: PlayerPatch) => void
  /** Edit the story's cards: the character you start playing leaves the cast. */
  onCards?: (fn: (cur: StoryCard[]) => StoryCard[]) => void
  open?: boolean
  className?: string
}): React.JSX.Element {
  const characters = useCharacters()
  const persona = usePersonaFace()
  const { character, src } = useCharacterFace(adv.player.characterId)
  const mode = playerMode(adv.player)
  const [open, setOpen] = useState(startOpen)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const hero = adv.player.choices?.['character.name']?.trim()
  const shown = mode === 'persona' ? persona.name : mode === 'character' ? character?.name || adv.player.name : adv.player.name?.trim() || 'You'
  const face = mode === 'persona' ? persona.src : mode === 'character' ? src : undefined
  // Your own characters first, then the ones stories made.
  const list = characters.filter((c) => c.id !== PROFILE_CHARACTER_ID).sort((a, b) => Number(!!a.fromStory) - Number(!!b.fromStory) || b.updatedAt - a.updatedAt)

  const pick = (as: PlayerMode, c?: Character): void => {
    const same = as === mode && (as !== 'character' || c?.id === adv.player.characterId)
    if (!same) {
      const fields = as === 'story' ? playerFields({ as: 'story', name: hero || (mode === 'story' ? adv.player.name : '') }) : playerFields({ as, characterId: c?.id })
      onPlayer(fields)
      // Playing a cast member: they leave the cast (one person, not two).
      const wasCast = !!c && adv.cards.some((x) => x.cast && x.characterId === c.id)
      if (c && wasCast && onCards) {
        let removed: StoryCard[] = []
        onCards((cur) => {
          removed = cur.filter((x) => x.cast && x.characterId === c.id)
          return withoutCastMember(cur, c.id)
        })
        useToasts.getState().push({
          title: `You play as ${c.name || 'them'} now`,
          body: 'They left the cast — from your next turn, scenes and voices follow.',
          action: {
            label: 'Undo',
            run: () => {
              const was = adv.player
              onPlayer({ as: was.as, name: was.name, characterId: was.characterId, persona: was.persona, appearance: was.appearance })
              onCards((cur) => [...cur, ...removed.filter((r) => !cur.some((x) => x.id === r.id))])
            }
          }
        })
      } else {
        toast.info(as === 'persona' ? 'You play as yourself now' : as === 'character' ? `You play as ${c?.name || 'them'} now` : 'You play the story’s own hero now', 'From your next turn — scenes and voices follow.')
      }
    }
    setOpen(false)
  }

  const saveName = (): void => {
    onPlayer({ name: draft.trim() })
    setEditing(false)
  }

  return (
    <div className={cn('rounded-xl border border-line bg-white/[0.03]', className)}>
      <div className="flex items-center gap-2.5 p-2.5">
        <Avatar src={face} name={initialsName(shown)} size={34} className="ring-2 ring-[color-mix(in_oklab,var(--accent)_40%,transparent)]" />
        <div className="min-w-0 flex-1">
          {editing ? (
            <Input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && saveName()} onBlur={saveName} placeholder="Your hero's name" className="h-8" />
          ) : (
            <>
              <div className="truncate text-[13px] font-semibold">{shown}</div>
              <div className="truncate text-[11px] text-fg-3">{playerLabel(adv)}</div>
            </>
          )}
        </div>
        {mode === 'story' && !editing && (
          <IconButton
            label="Name your hero"
            size="sm"
            className="max-md:size-9"
            onClick={() => {
              setDraft(adv.player.name ?? '')
              setEditing(true)
            }}
          >
            <Pencil className="size-3.5" />
          </IconButton>
        )}
        <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-fg-2 transition hover:bg-white/[0.07] hover:text-fg max-md:h-9 max-md:px-2.5">
          Change
          <motion.span animate={{ rotate: open ? 180 : 0 }} transition={spring} className="grid">
            <ChevronDown className="size-3.5" />
          </motion.span>
        </button>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="list" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22, ease }} className="overflow-hidden">
            <div className="border-t border-line p-1.5">
              <Option active={mode === 'persona'} onClick={() => pick('persona')} art={<Avatar src={persona.src} name={initialsName(persona.name)} size={30} />} title={`Yourself · ${persona.name}`} sub={persona.src ? 'Your profile — scenes use your avatar' : 'Your profile (no avatar yet)'} />
              <Option
                active={mode === 'story'}
                onClick={() => pick('story')}
                art={
                  <span className="grid size-[30px] shrink-0 place-items-center rounded-full bg-grad-soft text-accent">
                    <Feather className="size-3.5" />
                  </span>
                }
                title={hero ? `The hero you created · ${hero}` : 'The story’s own hero'}
                sub="No profile, no character sheet"
              />
              {list.length > 0 && <div className="label-caps px-2 pt-2.5 pb-1">Your characters</div>}
              <div className="max-h-[240px] overflow-y-auto max-md:max-h-[40vh]">
                {list.map((c) => (
                  <Option key={c.id} active={mode === 'character' && adv.player.characterId === c.id} onClick={() => pick('character', c)} art={<CharacterFace c={c} size={30} />} title={c.name || 'Unnamed'} sub={c.appearance || c.description || 'No description yet'} />
                ))}
              </div>
              {!list.length && (
                <div className="flex items-center gap-2 px-2 py-2 text-[11.5px] text-fg-3">
                  <UserRound className="size-3.5" /> Make characters in Characters to play as them.
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
