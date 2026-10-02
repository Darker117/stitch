// NSFW pictures, everywhere in Stitch, by one setting (`settings.stories.nsfwThumbs`: blur, the default, or show).
// What's labelled NSFW: a story's tag (`Scenario.nsfw` / `Adventure.nsfw`; unset = adult tags — its own or its Chub
// card's — or a mature rating; adventures follow their scenario), a character made from a tagged story or from an
// adult Chub card, and everything made there or of them; other services' labels (Chub items, Civitai ratings, mature
// Workshop wallpapers) through `useFlagNsfw`. One place decides — `useStoryNsfw` (a story's card), `useAssetNsfw` /
// `useAssetIdNsfw` (a picture: made in a tagged story — `origin`, or a burned-in copy — a tagged story's cover, an NSFW
// character's portrait / sheet, or anything made for or showing them), `useCharacterNsfw` (avatars, cards),
// `useJobNsfw` (a render's live preview and result) — and one look: `NsfwBlur` blurs the media, `NsfwReveal` lays the
// NSFW pill over it (tap = show that one for the rest of the session), `NsfwVeil` = both, `NsfwJobImg` /
// `NsfwCharacterImg` for the usual cases, `Avatar blur`, `NsfwBadge` marks tagged story cards. Inside a story or a
// character's own page (`NsfwScope`) their own pictures are never blurred — the user opened it on purpose.
import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Eye, EyeOff } from 'lucide-react'
import { create } from 'zustand'
import type { Adventure, Asset, Character, GenJob, ID, Scenario } from '@shared/types'
import { isNsfwTagName } from '@shared/chub'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { db, loadCollection, useDbSelect } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { IconButton } from './ui/button'
import { Segmented } from './ui/controls'
import { Badge } from './ui/misc'
import { Tooltip } from './ui/overlay'

export type StoryKind = 'adventure' | 'scenario'
export type NsfwMode = 'blur' | 'show'

/** How stories are named here (index, reveal keys, scopes): `adventure:<id>` / `scenario:<id>`. */
export const storyKey = (type: StoryKind, id: ID): string => `${type}:${id}`
/** A character in scopes (their own page shows their pictures). */
export const characterKey = (id: ID): string => `character:${id}`

// ─── The tag ─────────────────────────────────────────────────────────────────

/** Labelled adult by its tags (its own, or the Chub card it came from: "NSFW", "Breeding Kink"…). */
function taggedAdult(d: Pick<Scenario, 'tags' | 'chub'>): boolean {
  return (d.tags ?? []).some(isNsfwTagName) || (d.chub?.card?.data?.tags ?? []).some((t) => typeof t === 'string' && isNsfwTagName(t))
}

/** A scenario's tag: the user's own (on or off), else adult tags or a mature rating, else its root's (branches follow the story they belong to). */
function scenarioTag(s: Scenario | undefined, get: (id: ID) => Scenario | undefined, depth = 0): boolean {
  if (!s) return false
  if (s.nsfw !== undefined) return s.nsfw
  if (taggedAdult(s) || s.contentRating === 'mature') return true
  return !!s.parentId && depth < 16 && scenarioTag(get(s.parentId), get, depth + 1)
}

function adventureTag(a: Adventure, get: (id: ID) => Scenario | undefined): boolean {
  return a.nsfw ?? (taggedAdult(a) || a.contentRating === 'mature' || (a.scenarioId ? scenarioTag(get(a.scenarioId), get) : false))
}

/** Is this story tagged NSFW? An adventure without a tag of its own follows its scenario. */
export function storyNsfw(type: StoryKind, doc: Scenario | Adventure | undefined): boolean {
  if (!doc) return false
  const get = (id: ID): Scenario | undefined => db.get('scenarios', id)
  return type === 'scenario' ? scenarioTag(doc as Scenario, get) : adventureTag(doc as Adventure, get)
}

// ─── Index (derived from the cache; one object while nothing about the tags changes) ─────

interface NsfwIndex {
  /** Keys of the stories tagged NSFW. */
  stories: ReadonlySet<string>
  /** Cover asset → the tagged story it's the face of. */
  covers: ReadonlyMap<ID, string>
  /** Characters labelled NSFW (made from a tagged story, or an adult Chub card) → the keys whose scope shows them. */
  characters: ReadonlyMap<ID, string[]>
  /** Their portraits and sheet panels → the character. */
  faces: ReadonlyMap<ID, ID>
}

let memo: { adv?: object; sc?: object; ch?: object; index: NsfwIndex } | null = null

function sameIndex(a: NsfwIndex, b: NsfwIndex): boolean {
  if (a.stories.size !== b.stories.size || a.covers.size !== b.covers.size || a.characters.size !== b.characters.size || a.faces.size !== b.faces.size) return false
  for (const k of a.stories) if (!b.stories.has(k)) return false
  for (const [k, v] of a.covers) if (b.covers.get(k) !== v) return false
  for (const [k, v] of a.characters) if (b.characters.get(k)?.join() !== v.join()) return false
  for (const [k, v] of a.faces) if (b.faces.get(k) !== v) return false
  return true
}

/** A character's label: made from a tagged story, Chub marked it, or adult tags (its own or its card's). */
function characterTag(c: Character, stories: ReadonlySet<string>): string[] | undefined {
  const fs = c.fromStory
  const home = [fs?.adventureId ? storyKey('adventure', fs.adventureId) : undefined, fs?.scenarioId ? storyKey('scenario', fs.scenarioId) : undefined].filter((k): k is string => !!k)
  const own = characterKey(c.id)
  if (home.some((k) => stories.has(k))) return [own, ...home]
  if (c.chub?.nsfw || (c.tags ?? []).some(isNsfwTagName) || (c.chub?.card?.data?.tags ?? []).some((t) => typeof t === 'string' && isNsfwTagName(t))) return [own, ...home]
  return undefined
}

function nsfwIndex(adv?: Record<ID, Adventure>, sc?: Record<ID, Scenario>, ch?: Record<ID, Character>): NsfwIndex {
  if (memo && memo.adv === adv && memo.sc === sc && memo.ch === ch) return memo.index
  const get = (id: ID): Scenario | undefined => sc?.[id]
  const stories = new Set<string>()
  const covers = new Map<ID, string>()
  const add = (key: string, cover?: ID): void => {
    stories.add(key)
    if (cover) covers.set(cover, key)
  }
  for (const s of Object.values(sc ?? {})) if (scenarioTag(s, get)) add(storyKey('scenario', s.id), s.coverAssetId)
  for (const a of Object.values(adv ?? {})) if (adventureTag(a, get)) add(storyKey('adventure', a.id), a.coverAssetId)
  const characters = new Map<ID, string[]>()
  const faces = new Map<ID, ID>()
  for (const c of Object.values(ch ?? {})) {
    const keys = characterTag(c, stories)
    if (!keys) continue
    characters.set(c.id, keys)
    for (const id of [c.referenceAssetId, ...Object.values(c.sheet ?? {})]) if (id) faces.set(id, c.id)
  }
  let index: NsfwIndex = { stories, covers, characters, faces }
  if (memo && sameIndex(memo.index, index)) index = memo.index
  memo = { adv, sc, ch, index }
  return index
}

function useStoriesLoaded(): void {
  useEffect(() => {
    void loadCollection('adventures').catch(() => {})
    void loadCollection('scenarios').catch(() => {})
    void loadCollection('characters').catch(() => {})
  }, [])
}

/** The story a picture belongs to: made there, or a burned-in copy (speech bubbles) of a still made there. */
function assetStory(a: Pick<Asset, 'origin' | 'params'>): string | undefined {
  const from = typeof a.params?.burnedFrom === 'string' ? a.params.burnedFrom : undefined
  const o = a.origin ?? (from ? db.get('assets', from)?.origin : undefined)
  return o && (o.type === 'adventure' || o.type === 'scenario') ? storyKey(o.type, o.id) : undefined
}

/**
 * Why a picture is NSFW, as the keys whose scope shows it, one per line (a string, so selectors stay stable), or
 * undefined: its story is tagged, it's a tagged story's cover, or it shows (or was made for) a character labelled NSFW.
 */
function verdictOf(ix: NsfwIndex, a: Pick<Asset, 'id' | 'origin' | 'params' | 'characterIds'>): string | undefined {
  const story = assetStory(a)
  if (story && ix.stories.has(story)) return story
  const cover = ix.covers.get(a.id)
  if (cover) return cover
  const face = ix.faces.get(a.id)
  const people = [face, a.origin?.type === 'character' ? a.origin.id : undefined, ...(a.characterIds ?? [])]
  for (const c of people) {
    const keys = c ? ix.characters.get(c) : undefined
    if (keys) return keys.join('\n')
  }
  return undefined
}

// ─── The setting, the session's reveals and story scopes ─────────────────────

export function useNsfwMode(): NsfwMode {
  return useSettings((s) => s.settings?.stories?.nsfwThumbs ?? 'blur')
}

/** Pictures the user chose to see this session (reveal key → true). */
const useRevealed = create<{ keys: Record<string, true> }>(() => ({ keys: {} }))

function revealKey(key: string): void {
  if (key) useRevealed.setState((s) => ({ keys: { ...s.keys, [key]: true } }))
}

/** Blur or show NSFW stories' pictures. Back to blur also hides what was shown one by one. */
export async function setNsfwMode(mode: NsfwMode): Promise<void> {
  if (mode === 'blur') useRevealed.setState({ keys: {} })
  await useSettings.getState().update({ stories: { nsfwThumbs: mode } })
}

const Scope = createContext<ReadonlySet<string> | null>(null)

/** Inside these stories (keys from `storyKey`) their own pictures always show: the play screen, the scenario editor. */
export function NsfwScope({ stories, children }: { stories: (string | undefined)[]; children: ReactNode }): React.JSX.Element {
  const parent = useContext(Scope)
  const list = stories.filter((s): s is string => !!s).join('\n')
  const value = useMemo(() => new Set([...(parent ?? []), ...(list ? list.split('\n') : [])]), [parent, list])
  return <Scope.Provider value={value}>{children}</Scope.Provider>
}

/** `NsfwScope` for an adventure and the scenario it was started from (the play screen, and the job tray beside it). */
export function AdventureScope({ id, children }: { id: ID | undefined; children: ReactNode }): React.JSX.Element {
  const scenarioId = useDbSelect((d) => (id ? d.adventures?.[id]?.scenarioId : undefined))
  return <NsfwScope stories={[id ? storyKey('adventure', id) : undefined, scenarioId ? storyKey('scenario', scenarioId) : undefined]}>{children}</NsfwScope>
}

export interface NsfwState {
  /** Tagged NSFW (whatever the setting says). */
  nsfw: boolean
  /** Blurred here and now: the setting says blur, it wasn't shown by hand, and this isn't inside its story. */
  blur: boolean
  /** Show it for the rest of the session. */
  reveal: () => void
}

/** `hit` = why it's NSFW: the keys (story, character) whose scope shows it, one per line; undefined = not NSFW. */
function useVerdict(hit: string | undefined, key: string): NsfwState {
  const mode = useNsfwMode()
  const scope = useContext(Scope)
  const shown = useRevealed((s) => !!s.keys[key])
  const inside = !!hit && !!scope && hit.split('\n').some((k) => scope.has(k))
  return { nsfw: !!hit, blur: !!hit && mode === 'blur' && !shown && !inside, reveal: () => revealKey(key) }
}

/**
 * A story's card (Stories home, pickers): tagged, and blurred here? `reveal` defaults to the story itself, so its
 * card stays shown wherever it appears this session.
 */
export function useStoryNsfw(type: StoryKind | undefined, id: ID | undefined, reveal?: string): NsfwState {
  useStoriesLoaded()
  const key = type && id ? storyKey(type, id) : undefined
  const hit = useDbSelect((d) => (key && nsfwIndex(d.adventures, d.scenarios, d.characters).stories.has(key) ? key : undefined))
  return useVerdict(hit, reveal ?? key ?? '')
}

/** A picture (thumbnails, stacks, viewers): labelled NSFW (its story, its character), and blurred here? Sound never is. */
export function useAssetNsfw(asset: Asset | undefined, reveal?: string): NsfwState {
  useStoriesLoaded()
  const pic = asset && asset.kind !== 'audio' ? asset : undefined
  const hit = useDbSelect((d) => (pic ? verdictOf(nsfwIndex(d.adventures, d.scenarios, d.characters), pic) : undefined))
  return useVerdict(hit, reveal ?? pic?.id ?? '')
}

/** A picture by id (covers, avatars, artwork) — `useAssetNsfw` once it's loaded. */
export function useAssetIdNsfw(id: ID | undefined, reveal?: string): NsfwState {
  useStoriesLoaded()
  const hit = useDbSelect((d) => {
    const a = id ? d.assets?.[id] : undefined
    return a && a.kind !== 'audio' ? verdictOf(nsfwIndex(d.adventures, d.scenarios, d.characters), a) : undefined
  })
  return useVerdict(hit, reveal ?? id ?? '')
}

/** A character (cards, avatars, cast chips): labelled NSFW, and blurred here? Their own page and their story show them. */
export function useCharacterNsfw(id: ID | undefined, reveal?: string): NsfwState {
  useStoriesLoaded()
  const hit = useDbSelect((d) => (id ? nsfwIndex(d.adventures, d.scenarios, d.characters).characters.get(id)?.join('\n') : undefined))
  return useVerdict(hit, reveal ?? (id ? characterKey(id) : ''))
}

/** A render in progress or done (its live preview, its result): made for a tagged story or an NSFW character, or its picture is. */
export function useJobNsfw(job: Pick<GenJob, 'id' | 'origin' | 'characterIds' | 'outputs'> | undefined): NsfwState {
  useStoriesLoaded()
  const hit = useDbSelect((d) => {
    if (!job) return undefined
    const ix = nsfwIndex(d.adventures, d.scenarios, d.characters)
    const own = verdictOf(ix, { id: job.id, origin: job.origin, params: undefined, characterIds: job.characterIds })
    if (own) return own
    for (const out of job.outputs ?? []) {
      const a = d.assets?.[out]
      const v = a && a.kind !== 'audio' ? verdictOf(ix, a) : undefined
      if (v) return v
    }
    return undefined
  })
  return useVerdict(hit, job?.outputs?.[0] ?? job?.id ?? '')
}

/** Something another service labelled NSFW (a Chub card, a Civitai picture, a mature wallpaper), by the same switch. */
export function useFlagNsfw(nsfw: boolean, reveal: string): NsfwState {
  return useVerdict(nsfw ? 'flag' : undefined, reveal)
}

// ─── The look ────────────────────────────────────────────────────────────────

const BLURRED = { filter: 'blur(24px)', scale: 1.2 }
const CLEAR = { filter: 'blur(0px)', scale: 1 }

/**
 * Wraps media (an img / video filling its box): a heavy blur, scaled up a little so the edges stay filled, eased
 * in and out. Anything that isn't tagged renders as it is.
 */
export function NsfwBlur({ state, children, className }: { state: NsfwState; children: ReactNode; className?: string }): React.JSX.Element {
  if (!state.nsfw) return <>{children}</>
  return (
    <motion.div className={cn('relative size-full', className)} initial={false} animate={state.blur ? BLURRED : CLEAR} transition={{ duration: 0.45, ease }}>
      {children}
    </motion.div>
  )
}

/**
 * The NSFW pill over blurred media (place it inside the media's positioned box, after anything that covers the whole
 * box): tap it to show this one picture for the session. Small boxes get just the eye; `pill={false}` = no control
 * (tiny avatars — they follow what their tile does). `scrim={false}` when the box has its own shading (story cards);
 * `at="corner"` (top left, where a card's NSFW badge sits) keeps the pill clear of text laid over the picture.
 */
export function NsfwReveal({ state, className, pill = true, scrim = true, at = 'center' }: { state: NsfwState; className?: string; pill?: boolean; scrim?: boolean; at?: 'center' | 'corner' }): React.JSX.Element {
  const show = (e: React.SyntheticEvent): void => {
    e.stopPropagation()
    e.preventDefault()
    state.reveal()
  }
  return (
    <AnimatePresence>
      {state.blur && (
        <motion.div
          key="nsfw"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.35, ease }}
          className={cn('@container pointer-events-none absolute inset-0 grid', at === 'corner' ? 'place-items-start justify-start p-2' : 'place-items-center', scrim && 'bg-black/25', className)}
        >
          {pill && (
            <motion.span
              role="button"
              tabIndex={0}
              aria-label="NSFW — show this picture"
              title="NSFW — show this picture"
              draggable={false}
              initial={{ scale: 0.85, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              whileTap={{ scale: 0.92 }}
              transition={spring}
              onClick={show}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && show(e)}
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onDragStart={(e) => e.preventDefault()}
              className="clay-btn group/nsfw pointer-events-auto inline-flex h-7 min-w-7 cursor-pointer items-center justify-center gap-1.5 rounded-full px-1.5 text-[10.5px] font-semibold tracking-[0.08em] text-fg select-none max-md:h-8 max-md:min-w-8 @min-[130px]:px-3"
            >
              <EyeOff className="size-3.5 group-hover/nsfw:hidden" />
              <Eye className="hidden size-3.5 group-hover/nsfw:block" />
              <span className="hidden @min-[130px]:inline">NSFW</span>
            </motion.span>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** "NSFW" on a tagged story's card, with the card's other cover badges. */
export function NsfwBadge({ className }: { className?: string }): React.JSX.Element {
  return (
    <Badge className={cn('gap-1.5 bg-black/45 text-white/90 backdrop-blur-md', className)}>
      <span className="size-1.5 rounded-full bg-danger shadow-[0_0_6px_var(--danger)]" />
      NSFW
    </Badge>
  )
}

/** Blur ⇄ show NSFW stories' pictures in one tap (the Stories header). */
export function NsfwToggle({ className, size, variant = 'secondary' }: { className?: string; size?: 'sm' | 'md' | 'lg'; variant?: 'secondary' | 'glass' }): React.JSX.Element {
  const mode = useNsfwMode()
  const blur = mode === 'blur'
  return (
    <Tooltip content={blur ? 'NSFW pictures are blurred everywhere — click to show them' : 'NSFW pictures are shown — click to blur them everywhere'}>
      <IconButton label={blur ? 'Show NSFW pictures' : 'Blur NSFW pictures'} size={size} variant={variant} active={!blur} className={className} onClick={() => void setNsfwMode(blur ? 'show' : 'blur')}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.span key={mode} initial={{ opacity: 0, scale: 0.7, filter: 'blur(3px)' }} animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }} exit={{ opacity: 0, scale: 0.7, filter: 'blur(3px)' }} transition={{ duration: 0.18, ease }} className="grid place-items-center">
            {blur ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
          </motion.span>
        </AnimatePresence>
      </IconButton>
    </Tooltip>
  )
}

/** The setting as a Blur / Show switch (Settings → General → Stories). */
export function NsfwModeField({ className }: { className?: string }): React.JSX.Element {
  const mode = useNsfwMode()
  return (
    <Segmented
      className={className}
      value={mode}
      onChange={(m) => void setNsfwMode(m)}
      items={[
        { value: 'blur', label: 'Blur', icon: <EyeOff /> },
        { value: 'show', label: 'Show', icon: <Eye /> }
      ]}
    />
  )
}

/** Media filling a positioned box: as it is, or blurred with the NSFW pill (`pill={false}` for tiny ones). */
export function NsfwVeil({ state, children, pill = true, scrim = true, className }: { state: NsfwState; children: ReactNode; pill?: boolean; scrim?: boolean; className?: string }): React.JSX.Element {
  if (!state.nsfw) return <>{children}</>
  return (
    <>
      <NsfwBlur state={state} className={className}>
        {children}
      </NsfwBlur>
      <NsfwReveal state={state} pill={pill} scrim={scrim} />
    </>
  )
}

/** A render's picture (its result or live preview) in a positioned box, veiled when the render is labelled NSFW. */
export function NsfwJobImg({ job, src, className, pill = true }: { job: Pick<GenJob, 'id' | 'origin' | 'characterIds' | 'outputs'>; src: string; className?: string; pill?: boolean }): React.JSX.Element {
  const state = useJobNsfw(job)
  return (
    <NsfwVeil state={state} pill={pill} className="absolute inset-0">
      <img src={src} alt="" draggable={false} className={className} />
    </NsfwVeil>
  )
}

/** A character's picture (avatar, portrait) in a positioned box, veiled when they're labelled NSFW. */
export function NsfwCharacterImg({ id, src, className, pill = false }: { id: ID | undefined; src: string; className?: string; pill?: boolean }): React.JSX.Element {
  const state = useCharacterNsfw(id)
  return (
    <NsfwVeil state={state} pill={pill} scrim={pill} className="absolute inset-0">
      <img src={src} alt="" draggable={false} className={className} />
    </NsfwVeil>
  )
}
