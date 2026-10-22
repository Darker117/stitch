// Pre-game setup: multiple-choice menus (nested), who the player plays (themselves, one of their
// characters or the story's own hero), the character creator and `${…}` questions — then the
// adventure is finalized and begins.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, ArrowRight, Dices, Feather, Play, UserRoundPen } from 'lucide-react'
import type { Character, CreatorField, ID, Scenario, StoryCard } from '@shared/types'
import { Button, IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Avatar } from '@/components/ui/misc'
import { fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { db, useDoc } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { CARD_TYPES } from '../engine/defaults'
import { mergeScenario, scenarioTexts } from '../engine/adventure'
import { characterKey, findPrompts, isNamePrompt, promptLabel } from '../engine/placeholders'
import { profileName, type PlayerMode, type StartPlayer } from '../engine/player'
import { CARD_ICON } from '../components/cards'
import { CharacterTiles } from '../components/cast'
import { castIds } from '../engine/cast'
import { useCharacters } from '../hooks'
import { PROFILE_CHARACTER_ID } from '@shared/profile'
import { LogoMark } from '@/components/shell/logo'

type Step = { kind: 'who' } | { kind: 'name' } | { kind: 'field'; field: CreatorField; options: StoryCard[] } | { kind: 'prompt'; key: string } | { kind: 'cast' }

/** Who the user picked to play. */
type Who = { as: PlayerMode; characterId?: ID }

function optionsFor(s: Scenario, f: CreatorField): StoryCard[] {
  return s.cards.filter((c) => c.type === f.cardType && (f.cardType !== 'custom' || (c.customType ?? '').toLowerCase() === (f.customType ?? f.label).toLowerCase()) && c.name.trim())
}

/** Opening teaser without unfilled placeholders. */
function preview(text: string): string {
  const para = text.split(/\n{2,}/).find((p) => p.trim()) ?? ''
  return (para.match(/[^.!?]+[.!?]+["”’]?\s*/g) ?? [para]).filter((s) => !s.includes('${')).join('').trim()
}

/**
 * Who first; the creator's name and name questions only for the story's own hero (yourself and your
 * characters bring their name). `cast`: the user has characters of their own — offer to bring them along (last, optional).
 */
function stepsFor(s: Scenario, who: Who, cast: boolean): Step[] {
  const steps: Step[] = [{ kind: 'who' }]
  const hero = who.as === 'story'
  if (s.openingType === 'characterCreator') {
    if (hero) steps.push({ kind: 'name' })
    for (const f of s.creatorFields) {
      const options = optionsFor(s, f)
      if (options.length) steps.push({ kind: 'field', field: f, options })
    }
  }
  for (const key of findPrompts(scenarioTexts(s))) if (hero || !isNamePrompt(key)) steps.push({ kind: 'prompt', key })
  if (cast) steps.push({ kind: 'cast' })
  return steps
}

/** A big choice card: yourself or the story's hero. */
function WhoCard({ active, onClick, onPick, art, title, body, note }: { active: boolean; onClick: () => void; onPick: () => void; art: React.ReactNode; title: string; body: string; note?: string }): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.98 }}
      onClick={onClick}
      onDoubleClick={onPick}
      aria-pressed={active}
      className={cn(
        'relative flex items-center gap-3.5 rounded-2xl border p-4 text-left backdrop-blur-xl transition-colors max-md:p-3.5',
        active ? 'border-[color-mix(in_oklab,var(--accent)_60%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,var(--panel))]' : 'border-line bg-[var(--panel)] hover:border-line-strong'
      )}
    >
      {art}
      <span className="min-w-0 flex-1">
        <span className="block font-serif text-[16px] font-semibold max-md:text-[15px]">{title}</span>
        <span className="mt-0.5 line-clamp-2 block text-[12px] leading-relaxed text-fg-2">{body}</span>
        {note && <span className="mt-1 block text-[11px] text-fg-3">{note}</span>}
      </span>
      {active && <motion.span layoutId="who-pick" className="absolute inset-0 rounded-2xl ring-2 ring-[color-mix(in_oklab,var(--accent)_55%,transparent)]" transition={spring} />}
    </motion.button>
  )
}

/** "Who are you playing?": yourself (the profile), the story's own hero, or one of your characters. */
function WhoStep({ scenario, who, onWho, onPick, hasCharacters }: { scenario: Scenario; who: Who; onWho: (w: Who) => void; onPick: () => void; hasCharacters: boolean }): React.JSX.Element {
  const settings = useSettings((s) => s.settings)
  const avatar = useDoc('assets', settings?.persona?.avatarAssetId || undefined)
  const me = profileName(settings) || 'You'
  const personality = settings?.persona?.personality?.trim()
  const creator = scenario.openingType === 'characterCreator'
  return (
    <>
      <h2 className="font-serif text-[26px] font-semibold tracking-tight max-md:text-[23px] max-md:leading-snug" style={{ color: 'var(--st-text)' }}>
        Who are you playing?
      </h2>
      <p className="mt-2 text-[13px] leading-relaxed text-fg-2">The story, its scenes and its voices follow whoever you pick. You can switch any time from Now Playing.</p>
      <div className="mt-6 grid grid-cols-2 gap-2.5 max-md:mt-5 max-md:grid-cols-1 max-md:gap-2">
        <WhoCard
          active={who.as === 'persona'}
          onClick={() => onWho({ as: 'persona' })}
          onPick={onPick}
          art={<Avatar src={avatar ? fileUrl(avatar.path) : undefined} name={me} size={48} className="shrink-0 ring-2 ring-[color-mix(in_oklab,var(--accent)_40%,transparent)]" />}
          title={`Yourself · ${me}`}
          body={personality || 'Your profile’s name and avatar. Add a personality in Settings → General.'}
          note={avatar ? 'Scenes show you from your avatar' : 'No avatar — scenes keep you behind the camera'}
        />
        <WhoCard
          active={who.as === 'story'}
          onClick={() => onWho({ as: 'story' })}
          onPick={onPick}
          art={<span className="grid size-12 shrink-0 place-items-center rounded-full bg-grad-soft text-accent">{creator ? <UserRoundPen className="size-5" /> : <Feather className="size-5" />}</span>}
          title={creator ? 'Create a hero' : 'The story’s own hero'}
          body={creator ? 'Name them and pick from the story’s options.' : 'Play whoever the scenario has in mind — no profile, no character sheet.'}
        />
      </div>
      {hasCharacters && (
        <>
          <div className="label-caps mt-7 mb-3 max-md:mt-6">Or one of your characters</div>
          <CharacterTiles hide={HIDE_PROFILE} selected={who.as === 'character' && who.characterId ? [who.characterId] : []} onToggle={(id) => onWho({ as: 'character', characterId: id })} />
        </>
      )}
    </>
  )
}

const HIDE_PROFILE = [PROFILE_CHARACTER_ID]
const NO_HIDE: string[] = []

const slide = {
  initial: (d: number) => ({ opacity: 0, x: d * 28, filter: 'blur(4px)' }),
  animate: { opacity: 1, x: 0, filter: 'blur(0px)', transition: { duration: 0.42, ease } },
  exit: (d: number) => ({ opacity: 0, x: d * -28, filter: 'blur(4px)', transition: { duration: 0.2, ease } })
}

export function StartFlow({
  root,
  defaultName,
  onDone
}: {
  root: Scenario
  /** The hero's name when the story's own hero is played and nothing else names them. */
  defaultName: string
  /** `player`: who the user plays; `cast`: the user's own characters picked to come along. */
  onDone: (resolved: Scenario, values: Record<string, string>, player: StartPlayer, cast: Character[]) => void
}): React.JSX.Element {
  const characters = useCharacters()
  const [path, setPath] = useState<Scenario[]>([root])
  const [resolved, setResolved] = useState<Scenario | null>(() => (root.openingType === 'multipleChoice' && root.choices.length ? null : root))
  const [step, setStep] = useState(0)
  const [dir, setDir] = useState(1)
  const [values, setValues] = useState<Record<string, string>>({ 'character.name': '' })
  const [cast, setCast] = useState<ID[]>([])
  // Yourself by default; a character-creator story starts on its own hero.
  const [who, setWho] = useState<Who>(() => ({ as: root.openingType === 'characterCreator' ? 'story' : 'persona' }))
  // "Yourself" is its own choice: the profile's character doesn't count as one of theirs here.
  const hasCharacters = characters.some((c) => c.id !== PROFILE_CHARACTER_ID)
  const steps = useMemo(() => (resolved ? stepsFor(resolved, who, hasCharacters) : []), [resolved, who, hasCharacters])
  const self = who.as === 'character' ? who.characterId : undefined
  const picked = (): Character[] => cast.filter((id) => id !== self).map((id) => characters.find((c) => c.id === id)).filter((c): c is Character => !!c)
  // Characters the scenario already links to cards are in the story from the start (and the one you play is you).
  const inStory = useMemo(() => [...castIds(resolved?.cards ?? []), ...(self ? [self] : [])], [resolved, self])

  const node = path[path.length - 1]
  const merged = path.slice(1).reduce((acc, s) => mergeScenario(acc, s), path[0])

  const choose = (child: Scenario): void => {
    setDir(1)
    const nextPath = [...path, child]
    setPath(nextPath)
    if (child.openingType === 'multipleChoice' && child.choices.length) return
    setResolved(mergeScenario(merged, child))
    setStep(0)
  }

  const back = (): void => {
    setDir(-1)
    if (resolved && step > 0) return setStep((s) => s - 1)
    if (resolved && path.length > 1) {
      setResolved(null)
      setPath((p) => p.slice(0, -1))
      return
    }
    if (!resolved && path.length > 1) setPath((p) => p.slice(0, -1))
  }

  const finish = (): void => {
    if (!resolved) return
    if (who.as === 'story') {
      const nameKey = steps.find((s) => s.kind === 'prompt' && isNamePrompt(s.key))
      const name = values['character.name']?.trim() || (nameKey && nameKey.kind === 'prompt' ? values[nameKey.key]?.trim() : '') || (resolved.openingType === 'characterCreator' ? defaultName : '')
      onDone(resolved, values, { as: 'story', name }, picked())
      return
    }
    // Yourself / your character: their name fills the creator's `${character.name}` and any name question.
    const c = who.as === 'character' ? characters.find((x) => x.id === who.characterId) : undefined
    const name = (c ? c.name.trim() : profileName()) || 'You'
    const filled: Record<string, string> = { ...values, 'character.name': name }
    for (const key of findPrompts(scenarioTexts(resolved))) if (isNamePrompt(key)) filled[key] = name
    onDone(resolved, filled, c ? { as: 'character', characterId: c.id } : { as: 'persona' }, picked())
  }

  const next = (): void => {
    setDir(1)
    if (step >= steps.length - 1) finish()
    else setStep((s) => s + 1)
  }

  const cur = resolved ? steps[step] : undefined
  const canBack = (resolved && step > 0) || path.length > 1
  const set = (k: string, v: string): void => setValues((x) => ({ ...x, [k]: v }))
  const valueOf = (s: Step): string =>
    s.kind === 'name' ? (values['character.name'] ?? '') : s.kind === 'field' ? (values[characterKey(s.field.label)] ?? '') : s.kind === 'prompt' ? (values[s.key] ?? '') : s.kind === 'who' ? (who.as !== 'character' || who.characterId ? who.as : '') : 'optional'
  const ready = cur ? valueOf(cur).trim().length > 0 : false

  const menu = !resolved ? node : null
  const menuChoices = menu ? menu.choices.map((id) => db.get('scenarios', id)).filter((s): s is Scenario => !!s) : []

  return (
    <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -10 }} transition={{ duration: 0.5, ease }} className="mx-auto flex min-h-screen w-full max-w-[640px] flex-col justify-center py-24 max-md:justify-start max-md:pt-[calc(var(--sat,0px)+76px)] max-md:pb-0">
      <div className="mb-6 flex items-center gap-3 max-md:mb-5">
        <LogoMark size={30} />
        <div className="min-w-0">
          <div className="label-caps">{menu ? 'Choose your path' : 'Before you begin'}</div>
          <div className="truncate font-serif text-[15px] font-semibold" style={{ color: 'var(--st-text)' }}>
            {root.title || 'Untitled adventure'}
          </div>
        </div>
        {resolved && steps.length > 1 && (
          <div className="ml-auto flex items-center gap-1.5">
            {steps.map((_, i) => (
              <motion.span key={i} animate={{ width: i === step ? 18 : 6, opacity: i <= step ? 1 : 0.35 }} transition={spring} className="h-1.5 rounded-full bg-accent" />
            ))}
          </div>
        )}
      </div>

      <div className="relative">
        <AnimatePresence mode="wait" custom={dir} initial={false}>
          {menu ? (
            <motion.div key={`menu-${menu.id}`} custom={dir} variants={slide} initial="initial" animate="animate" exit="exit">
              <h2 className="font-serif text-[26px] leading-snug font-semibold tracking-tight max-md:text-[23px]" style={{ color: 'var(--st-text)' }}>
                {menu.opening.trim() || 'Choose your scenario:'}
              </h2>
              <div className="mt-6 flex flex-col gap-2.5">
                {menuChoices.map((c, i) => (
                  <motion.button
                    key={c.id}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0, transition: { delay: 0.06 * i + 0.1, duration: 0.4, ease } }}
                    whileHover={{ x: 4 }}
                    whileTap={{ scale: 0.99 }}
                    onClick={() => choose(c)}
                    className="group flex items-center gap-4 rounded-2xl border border-line bg-[var(--panel)] px-4 py-3.5 text-left backdrop-blur-xl transition-colors hover:border-[color-mix(in_oklab,var(--accent)_45%,transparent)] max-md:gap-3 max-md:px-3.5 max-md:py-3"
                  >
                    <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-grad font-serif text-[15px] font-semibold text-white">{i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <div className="font-serif text-[16.5px] font-semibold max-md:leading-snug">{c.title || `Choice ${i + 1}`}</div>
                      {c.description && <div className="mt-0.5 line-clamp-2 text-[12.5px] text-fg-2">{c.description}</div>}
                    </div>
                    <ArrowRight className="size-4 shrink-0 text-fg-3 transition group-hover:translate-x-0.5 group-hover:text-accent" />
                  </motion.button>
                ))}
                {!menuChoices.length && <div className="text-[13px] text-fg-3">This menu has no choices yet.</div>}
              </div>
            </motion.div>
          ) : cur ? (
            <motion.div key={`step-${step}`} custom={dir} variants={slide} initial="initial" animate="animate" exit="exit">
              {cur.kind === 'who' && resolved && (
                <WhoStep
                  scenario={resolved}
                  who={who}
                  hasCharacters={hasCharacters}
                  onWho={(w) => {
                    setWho(w)
                    // The character you play isn't also brought along.
                    if (w.characterId) setCast((c) => c.filter((x) => x !== w.characterId))
                  }}
                  onPick={next}
                />
              )}
              {cur.kind === 'name' && (
                <>
                  <h2 className="font-serif text-[26px] font-semibold tracking-tight max-md:text-[23px] max-md:leading-snug" style={{ color: 'var(--st-text)' }}>
                    What is your name?
                  </h2>
                  {resolved?.opening && preview(resolved.opening) && <p className="mt-2 line-clamp-3 text-[13px] leading-relaxed text-fg-2">{preview(resolved.opening)}</p>}
                  <Input autoFocus value={valueOf(cur)} onChange={(e) => set('character.name', e.target.value)} onKeyDown={(e) => e.key === 'Enter' && ready && next()} placeholder="Your character's name" className="mt-6 h-12 font-serif text-[17px]" />
                </>
              )}
              {cur.kind === 'field' && (
                <>
                  <h2 className="font-serif text-[26px] font-semibold tracking-tight max-md:text-[23px] max-md:leading-snug" style={{ color: 'var(--st-text)' }}>
                    Choose your {cur.field.label.toLowerCase()}
                  </h2>
                  <div className="mt-6 grid grid-cols-2 gap-2.5 max-md:mt-5 max-md:gap-2">
                    {cur.options.map((o) => {
                      const k = characterKey(cur.field.label)
                      const active = values[k] === o.name
                      return (
                        <motion.button
                          key={o.id}
                          whileTap={{ scale: 0.98 }}
                          onClick={() => set(k, o.name)}
                          onDoubleClick={() => {
                            set(k, o.name)
                            next()
                          }}
                          className={cn(
                            'relative flex flex-col gap-1 rounded-2xl border p-4 text-left backdrop-blur-xl transition-colors max-md:p-3.5',
                            active ? 'border-[color-mix(in_oklab,var(--accent)_60%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,var(--panel))]' : 'border-line bg-[var(--panel)] hover:border-line-strong'
                          )}
                        >
                          <div className="flex items-center gap-2">
                            <span className="text-fg-3 [&>svg]:size-3.5">{CARD_ICON[o.type]}</span>
                            <span className="min-w-0 font-serif text-[16px] font-semibold max-md:text-[15px] max-md:leading-snug">{o.name}</span>
                          </div>
                          <p className="line-clamp-3 text-[12px] leading-relaxed text-fg-2">{o.notes || o.entry}</p>
                          {active && <motion.span layoutId="creator-pick" className="absolute inset-0 rounded-2xl ring-2 ring-[color-mix(in_oklab,var(--accent)_55%,transparent)]" transition={spring} />}
                        </motion.button>
                      )
                    })}
                  </div>
                  <button
                    onClick={() => set(characterKey(cur.field.label), cur.options[Math.floor(Math.random() * cur.options.length)].name)}
                    className="mt-3 flex items-center gap-1.5 text-[12px] font-medium text-fg-3 transition hover:text-fg-2 max-md:-ml-1 max-md:mt-2 max-md:h-10 max-md:px-1"
                  >
                    <Dices className="size-3.5" /> Surprise me
                  </button>
                </>
              )}
              {cur.kind === 'prompt' && (
                <>
                  <h2 className="font-serif text-[26px] font-semibold tracking-tight max-md:text-[23px] max-md:leading-snug" style={{ color: 'var(--st-text)' }}>
                    {promptLabel(cur.key)}
                  </h2>
                  <Input autoFocus value={valueOf(cur)} onChange={(e) => set(cur.key, e.target.value)} onKeyDown={(e) => e.key === 'Enter' && ready && next()} placeholder="Type your answer" className="mt-6 h-12 font-serif text-[17px]" />
                </>
              )}
              {cur.kind === 'cast' && (
                <>
                  <h2 className="font-serif text-[26px] font-semibold tracking-tight max-md:text-[23px] max-md:leading-snug" style={{ color: 'var(--st-text)' }}>
                    Bring anyone along?
                  </h2>
                  <p className="mt-2 text-[13px] leading-relaxed text-fg-2">Pick characters of your own to join this story — or just begin. You can add or remove them any time while you play.</p>
                  <CharacterTiles
                    className="mt-6 max-md:mt-5"
                    selected={cast}
                    inStory={inStory}
                    hide={who.as === 'persona' ? HIDE_PROFILE : NO_HIDE}
                    onToggle={(id) => setCast((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]))}
                  />
                </>
              )}
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>

      {resolved?.openingType === 'characterCreator' && cur?.kind === 'field' && (
        <div className="order-last mt-3 text-right text-[11px] text-fg-3 max-md:order-none max-md:mt-4 max-md:text-left">
          {CARD_TYPES.find((t) => t.value === cur.field.cardType)?.label} options come from this story&apos;s cards
        </div>
      )}
      <div className={cn('mt-8 flex items-center gap-2 max-md:sticky max-md:bottom-0 max-md:z-10 max-md:mt-auto max-md:-mx-5 max-md:bg-[linear-gradient(to_top,var(--st-bg)_55%,transparent)] max-md:px-5 max-md:pt-8 max-md:pb-[calc(var(--sab,0px)+14px)]', !canBack && !cur && 'max-md:hidden')}>
        {canBack && (
          <IconButton label="Back" variant="secondary" onClick={back} className="max-md:size-12 max-md:rounded-2xl">
            <ArrowLeft className="size-4" />
          </IconButton>
        )}
        <div className="flex-1 max-md:hidden" />
        {cur && (
          <Button variant="primary" size="lg" disabled={!ready} onClick={next} className="max-md:h-12 max-md:flex-1 max-md:rounded-2xl" iconRight={step >= steps.length - 1 ? <Play className="size-3.5 fill-current" /> : <ArrowRight className="size-4" />}>
            {step >= steps.length - 1 ? 'Begin' : 'Next'}
          </Button>
        )}
      </div>
    </motion.div>
  )
}
