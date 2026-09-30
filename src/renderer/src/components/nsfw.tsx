// NSFW stories: the user's tag (`Scenario.nsfw` / `Adventure.nsfw`) and how their pictures look in lists and grids
// (`settings.stories.nsfwThumbs`: blur, the default, or show). One place decides — `useStoryNsfw` for a story's card,
// `useAssetNsfw` for a picture (made in a story: `origin` adventure / scenario, a burned-in copy of one, or a tagged
// story's cover) — and one look: `NsfwBlur` blurs the media, `NsfwReveal` lays the NSFW pill over it (tap = show that
// one picture for the rest of the session), `NsfwBadge` marks tagged story cards. Inside a story (`NsfwScope`: the
// play screen, the scenario editor) its own pictures are never blurred — the user opened it on purpose.
import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Eye, EyeOff } from 'lucide-react'
import { create } from 'zustand'
import type { Adventure, Asset, ID, Scenario } from '@shared/types'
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

// ─── The tag ─────────────────────────────────────────────────────────────────

/** A scenario's tag: its own, else its root's (multiple-choice branches follow the story they belong to). */
function scenarioTag(s: Scenario | undefined, get: (id: ID) => Scenario | undefined, depth = 0): boolean {
  if (!s) return false
  if (s.nsfw !== undefined) return s.nsfw
  return !!s.parentId && depth < 16 && scenarioTag(get(s.parentId), get, depth + 1)
}

function adventureTag(a: Adventure, get: (id: ID) => Scenario | undefined): boolean {
  return a.nsfw ?? (a.scenarioId ? scenarioTag(get(a.scenarioId), get) : false)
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
}

let memo: { adv?: object; sc?: object; index: NsfwIndex } | null = null

function sameIndex(a: NsfwIndex, b: NsfwIndex): boolean {
  if (a.stories.size !== b.stories.size || a.covers.size !== b.covers.size) return false
  for (const k of a.stories) if (!b.stories.has(k)) return false
  for (const [k, v] of a.covers) if (b.covers.get(k) !== v) return false
  return true
}

function nsfwIndex(adv?: Record<ID, Adventure>, sc?: Record<ID, Scenario>): NsfwIndex {
  if (memo && memo.adv === adv && memo.sc === sc) return memo.index
  const get = (id: ID): Scenario | undefined => sc?.[id]
  const stories = new Set<string>()
  const covers = new Map<ID, string>()
  const add = (key: string, cover?: ID): void => {
    stories.add(key)
    if (cover) covers.set(cover, key)
  }
  for (const s of Object.values(sc ?? {})) if (scenarioTag(s, get)) add(storyKey('scenario', s.id), s.coverAssetId)
  for (const a of Object.values(adv ?? {})) if (adventureTag(a, get)) add(storyKey('adventure', a.id), a.coverAssetId)
  let index: NsfwIndex = { stories, covers }
  if (memo && sameIndex(memo.index, index)) index = memo.index
  memo = { adv, sc, index }
  return index
}

function useStoriesLoaded(): void {
  useEffect(() => {
    void loadCollection('adventures').catch(() => {})
    void loadCollection('scenarios').catch(() => {})
  }, [])
}

/** The story a picture belongs to: made there, or a burned-in copy (speech bubbles) of a still made there. */
function assetStory(a: Asset): string | undefined {
  const from = typeof a.params?.burnedFrom === 'string' ? a.params.burnedFrom : undefined
  const o = a.origin ?? (from ? db.get('assets', from)?.origin : undefined)
  return o && (o.type === 'adventure' || o.type === 'scenario') ? storyKey(o.type, o.id) : undefined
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

function useVerdict(story: string | undefined, key: string): NsfwState {
  const mode = useNsfwMode()
  const scope = useContext(Scope)
  const shown = useRevealed((s) => !!s.keys[key])
  const inside = !!story && !!scope?.has(story)
  return { nsfw: !!story, blur: !!story && mode === 'blur' && !shown && !inside, reveal: () => revealKey(key) }
}

/**
 * A story's card (Stories home, pickers): tagged, and blurred here? `reveal` defaults to the story itself, so its
 * card stays shown wherever it appears this session.
 */
export function useStoryNsfw(type: StoryKind | undefined, id: ID | undefined, reveal?: string): NsfwState {
  useStoriesLoaded()
  const key = type && id ? storyKey(type, id) : undefined
  const hit = useDbSelect((d) => (key && nsfwIndex(d.adventures, d.scenarios).stories.has(key) ? key : undefined))
  return useVerdict(hit, reveal ?? key ?? '')
}

/** A picture (thumbnails, stacks): does it belong to a tagged story, and is it blurred here? Sound never is. */
export function useAssetNsfw(asset: Asset | undefined, reveal?: string): NsfwState {
  useStoriesLoaded()
  const id = asset && asset.kind !== 'audio' ? asset.id : undefined
  const story = asset && id ? assetStory(asset) : undefined
  const hit = useDbSelect((d) => {
    if (!id) return undefined
    const ix = nsfwIndex(d.adventures, d.scenarios)
    return story && ix.stories.has(story) ? story : ix.covers.get(id)
  })
  return useVerdict(hit, reveal ?? id ?? '')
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
    <Tooltip content={blur ? 'Pictures of NSFW stories are blurred — click to show them' : 'Pictures of NSFW stories are shown — click to blur them'}>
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
