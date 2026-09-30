// Chub → Stitch: every import runs here (from chub.ai by `fullPath`, or from a card file by path), with the
// dialogs that choose where it goes — Add to a story (an adventure being played or a scenario) and New story
// (which greeting opens it, whether the character is saved too) — and what happens after (toast, open it).
import { useEffect, useMemo, useState } from 'react'
import { useNavigate, type NavigateFunction } from 'react-router'
import { motion } from 'motion/react'
import { BookOpen, Check, Layers, Play, Pencil, Shuffle, UserPlus } from 'lucide-react'
import type { ChubDetails, ChubImportOptions, ChubImportResult, ChubItem } from '@shared/chub'
import type { Adventure, ID, Scenario } from '@shared/types'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/ui/input'
import { EmptyState } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { Segmented, SwitchRow } from '@/components/ui/controls'
import { errorText } from '@/lib/api'
import { cn, pluralize, timeAgo } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { db, loadCollection } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { useStoryNsfw } from '@/components/nsfw'
import { CoverArt } from '../stories/components/art'
import { startAdventure } from '../stories/engine/adventure'
import { useAdventures, useScenarios } from '../stories/hooks'
import { chubCall } from './api'
import { Macros } from './text'

/** Where an item comes from: chub.ai, or a card / lorebook / preset file already read with `chub:readFile`. */
export type ChubSrc = { type: 'chub'; item: ChubItem } | { type: 'file'; path: string; item: ChubItem }

export function srcOf(item: ChubItem, file?: string): ChubSrc {
  return file ? { type: 'file', path: file, item } : { type: 'chub', item }
}

export function runImport(src: ChubSrc, opts: ChubImportOptions): Promise<ChubImportResult> {
  return src.type === 'file' ? chubCall('chub:importFile', src.path, opts) : chubCall('chub:import', src.item.kind, src.item.fullPath, opts)
}

function notesText(r: ChubImportResult): string | undefined {
  return r.notes.length ? r.notes.slice(0, 2).join(' · ') : undefined
}

async function scenarioDoc(id: ID): Promise<Scenario | undefined> {
  let s = db.get('scenarios', id)
  if (!s) {
    await loadCollection('scenarios', true)
    s = db.get('scenarios', id)
  }
  return s
}

/** A new story from a card; `play` starts an adventure right away, otherwise the scenario editor opens. */
export async function newStoryFrom(src: ChubSrc, opts: { both: boolean; greeting?: number; play: boolean; /** Tag it NSFW (unset = as Chub / the card marks it). */ nsfw?: boolean }, navigate: NavigateFunction): Promise<boolean> {
  try {
    const r = await runImport(src, { as: opts.both ? 'both' : 'scenario', greeting: opts.greeting, nsfw: opts.nsfw })
    if (!r.scenarioId) throw new Error(notesText(r) ?? 'Chub sent nothing Stitch could build a story from.')
    const s = await scenarioDoc(r.scenarioId)
    if (!s) throw new Error('The new scenario did not arrive.')
    if (opts.play) {
      const adv = await startAdventure(s)
      navigate(`/play/${adv.id}`)
    } else navigate(`/stories/scenario/${s.id}`)
    const body = [opts.both && r.characterId ? `${src.item.name} is in your characters too` : '', notesText(r) ?? ''].filter(Boolean).join(' · ')
    toast.success(`“${s.title || src.item.name}” is ready`, body || undefined)
    return true
  } catch (err) {
    toast.error('Could not make a story from it', errorText(err))
    return false
  }
}

export async function saveAsCharacter(src: ChubSrc, navigate: NavigateFunction, open = false): Promise<boolean> {
  try {
    const r = await runImport(src, { as: 'character' })
    if (!r.characterId) throw new Error(notesText(r) ?? 'Chub sent no character.')
    const id = r.characterId
    if (open) navigate(`/characters/${id}`)
    useToasts.getState().push({ title: `${src.item.name} saved to your characters`, body: notesText(r), tone: 'success', ms: 6000, action: open ? undefined : { label: 'Open', run: () => navigate(`/characters/${id}`) } })
    return true
  } catch (err) {
    toast.error('Could not save the character', errorText(err))
    return false
  }
}

export async function applyPreset(src: ChubSrc, adventureId?: ID): Promise<boolean> {
  try {
    const r = await runImport(src, { as: 'preset', adventureId })
    toast.success(r.presetName ? `Preset “${r.presetName}” saved` : 'Preset saved', notesText(r) ?? (adventureId ? 'The story uses it from the next turn.' : undefined))
    return true
  } catch (err) {
    toast.error('Could not use the preset', errorText(err))
    return false
  }
}

export async function chatAsAdventure(src: ChubSrc, navigate: NavigateFunction): Promise<boolean> {
  try {
    const r = await runImport(src, { as: 'adventure' })
    if (!r.adventureId) throw new Error(notesText(r) ?? 'Chub sent no messages.')
    await loadCollection('adventures', true)
    navigate(`/play/${r.adventureId}`)
    toast.success('Chat imported as an adventure', notesText(r))
    return true
  } catch (err) {
    toast.error('Could not import the chat', errorText(err))
    return false
  }
}

export async function favorite(item: ChubItem, on: boolean): Promise<boolean> {
  try {
    await chubCall('chub:favorite', item.kind, item.fullPath, on)
    toast.success(on ? `Added ${item.name} to your Chub favourites` : `Removed ${item.name} from your Chub favourites`)
    return true
  } catch (err) {
    toast.error('Could not change the favourite', errorText(err))
    return false
  }
}

/**
 * What adding to a story brings: 'character' = the character joins the cast and their character book (and linked
 * lorebooks) join the story cards — main does both in one go; 'cards' = only the book's entries as story cards.
 */
export type AddWhat = 'character' | 'cards'

export interface StoryTarget {
  kind: 'adventure' | 'scenario'
  id: ID
  title: string
}

/**
 * Add a Chub character / lorebook to a scenario or adventure (main writes the doc). Open editors should flush
 * first (`beforeWrite`) so their pending edits don't overwrite the new cast / cards.
 */
export async function addToStory(src: ChubSrc, target: StoryTarget, what: AddWhat, navigate?: NavigateFunction, beforeWrite?: () => Promise<void>): Promise<ChubImportResult | null> {
  const where = target.kind === 'adventure' ? { adventureId: target.id } : { scenarioId: target.id }
  try {
    await beforeWrite?.()
    const result = await runImport(src, { as: what, ...where })
    const n = result.cardIds?.length ?? 0
    const title = what === 'cards' ? `${pluralize(n, 'story card')} added to “${target.title}”` : `${src.item.name} joined “${target.title}”${n ? ` with ${pluralize(n, 'card')}` : ''}`
    const to = target.kind === 'adventure' ? `/play/${target.id}` : `/stories/scenario/${target.id}`
    useToasts.getState().push({ title, body: notesText(result), tone: 'success', ms: 6000, action: navigate ? { label: 'Open', run: () => navigate(to) } : undefined })
    return result
  } catch (err) {
    toast.error('Could not add it to the story', errorText(err))
    return null
  }
}

/** Default "what" for an item: characters join the cast (with their lorebook), lorebooks become cards. */
export function defaultWhat(item: ChubItem): AddWhat {
  return item.kind === 'character' ? 'character' : 'cards'
}

// ─── Add to a story ──────────────────────────────────────────────────────────

function StoryRow({ story, cover, template, title, meta, active, onClick }: { story: StoryTarget; cover?: ID; template?: string; title: string; meta: string; active: boolean; onClick: () => void }): React.JSX.Element {
  const nsfw = useStoryNsfw(story.kind, story.id)
  return (
    <motion.button
      whileTap={{ scale: 0.99 }}
      onClick={onClick}
      aria-pressed={active}
      className={cn('flex w-full items-center gap-3 rounded-xl border p-2 text-left transition-colors duration-200', active ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_9%,transparent)]' : 'border-line bg-white/[0.03] hover:bg-white/[0.06]')}
    >
      <CoverArt coverAssetId={cover} template={template} title={title} compact nsfw={nsfw} pill={false} className="h-11 w-[70px] shrink-0 rounded-lg ring-1 ring-line" />
      <div className="min-w-0 flex-1">
        <div className="truncate font-serif text-[14px] font-semibold">{title || 'Untitled'}</div>
        <div className="truncate text-[11.5px] text-fg-3">{meta}</div>
      </div>
      <span className={cn('grid size-5.5 shrink-0 place-items-center rounded-full border transition-all duration-300', active ? 'border-transparent bg-grad' : 'border-line-strong')}>
        <motion.span initial={false} animate={{ opacity: active ? 1 : 0, scale: active ? 1 : 0.5 }} transition={spring}>
          <Check className="size-3 text-white" strokeWidth={3} />
        </motion.span>
      </span>
    </motion.button>
  )
}

export function AddToStoryDialog({ open, onClose, src, onAdded, cardsOnly }: { open: boolean; onClose: () => void; src: ChubSrc | null; onAdded?: () => void; /** Only a character's lorebook, as story cards. */ cardsOnly?: boolean }): React.JSX.Element {
  const navigate = useNavigate()
  const adventures = useAdventures()
  const scenarios = useScenarios()
  const [tab, setTab] = useState<'adventure' | 'scenario'>('adventure')
  const [q, setQ] = useState('')
  const [picked, setPicked] = useState<StoryTarget | null>(null)
  const [busy, setBusy] = useState(false)
  const item = src?.item
  useEffect(() => {
    if (!open || !item) return
    setQ('')
    setPicked(null)
    setTab(adventures.length ? 'adventure' : 'scenario')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, item?.fullPath])
  const ql = q.trim().toLowerCase()
  const advList = useMemo(() => adventures.filter((a) => !ql || a.title.toLowerCase().includes(ql)), [adventures, ql])
  const scList = useMemo(() => scenarios.filter((s) => !ql || s.title.toLowerCase().includes(ql)), [scenarios, ql])
  const isChar = item?.kind === 'character' && !cardsOnly
  const go = async (): Promise<void> => {
    if (!src || !picked) return
    setBusy(true)
    const ok = await addToStory(src, picked, isChar ? 'character' : 'cards', navigate)
    setBusy(false)
    if (ok) {
      onAdded?.()
      onClose()
    }
  }
  const advMeta = (a: Adventure): string => `${a.actions.length ? pluralize(a.actions.filter((x) => x.type !== 'start').length, 'turn') : 'Not started'} · ${timeAgo(a.lastPlayedAt || a.updatedAt)}`
  const scMeta = (s: Scenario): string => `${pluralize(s.cards.length, 'card')} · ${timeAgo(s.updatedAt)}`
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !busy && onClose()}
      title={item ? (cardsOnly ? `${item.name}’s lorebook → a story` : `Add ${item.name} to a story`) : 'Add to a story'}
      description={isChar ? 'They join the story’s cast — the AI learns who they are and scenes keep their face.' : 'Its entries become story cards that come in when their keywords appear.'}
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy} className="max-md:hidden">
            Cancel
          </Button>
          <Button variant="primary" icon={isChar ? <UserPlus className="size-3.5" /> : <Layers className="size-3.5" />} disabled={!picked} loading={busy} onClick={() => void go()} className="max-md:flex-1">
            {picked ? `Add to “${picked.title.length > 26 ? picked.title.slice(0, 25) + '…' : picked.title || 'Untitled'}”` : 'Pick a story'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 p-4 max-md:p-3">
        <div className="flex items-center gap-2 max-md:flex-col max-md:items-stretch">
          <Segmented
            value={tab}
            onChange={setTab}
            size="sm"
            items={[
              { value: 'adventure', label: 'Playing', icon: <Play />, count: adventures.length },
              { value: 'scenario', label: 'Scenarios', icon: <BookOpen />, count: scenarios.length }
            ]}
            className="max-md:flex max-md:[&>button]:flex-1 max-md:[&>button]:justify-center"
          />
          <SearchField value={q} onChange={setQ} placeholder="Search stories" className="min-w-0 flex-1" />
        </div>
        <div className="flex max-h-[340px] flex-col gap-1.5 overflow-y-auto pr-0.5 max-md:max-h-[42vh]">
          {tab === 'adventure' &&
            (advList.length ? (
              advList.map((a) => (
                <StoryRow key={a.id} story={{ kind: 'adventure', id: a.id, title: a.title }} cover={a.coverAssetId ?? (a.scenarioId ? db.get('scenarios', a.scenarioId)?.coverAssetId : undefined)} title={a.title} meta={advMeta(a)} active={picked?.id === a.id} onClick={() => setPicked({ kind: 'adventure', id: a.id, title: a.title })} />
              ))
            ) : (
              <EmptyState className="py-8" icon={<Play />} title={adventures.length ? 'No stories match' : 'Nothing being played'} body={adventures.length ? undefined : 'Start a story first — or add it to a scenario.'} />
            ))}
          {tab === 'scenario' &&
            (scList.length ? (
              scList.map((s) => <StoryRow key={s.id} story={{ kind: 'scenario', id: s.id, title: s.title }} cover={s.coverAssetId} template={s.template} title={s.title} meta={scMeta(s)} active={picked?.id === s.id} onClick={() => setPicked({ kind: 'scenario', id: s.id, title: s.title })} />)
            ) : (
              <EmptyState className="py-8" icon={<BookOpen />} title={scenarios.length ? 'No scenarios match' : 'No scenarios yet'} />
            ))}
        </div>
        {isChar && item?.hasLorebook && (
          <p className="flex items-start gap-2 rounded-xl border border-line bg-white/[0.025] px-3 py-2.5 text-[12px] leading-snug text-fg-2">
            <Layers className="mt-0.5 size-3.5 shrink-0 text-accent" /> Their lorebook comes along as story cards — they come in when their keywords appear.
          </p>
        )}
      </div>
    </Dialog>
  )
}

// ─── New story ───────────────────────────────────────────────────────────────

export function greetingsOf(d: ChubDetails | null | undefined): string[] {
  const c = d?.card?.data
  if (!c) return []
  return [c.first_mes, ...(c.alternate_greetings ?? [])].filter((g) => g && g.trim())
}

export function NewStoryDialog({ open, onClose, src, details }: { open: boolean; onClose: () => void; src: ChubSrc | null; details: ChubDetails | null }): React.JSX.Element {
  const navigate = useNavigate()
  const item = src?.item
  const greetings = greetingsOf(details)
  /** -1 = all greetings as the opening's choices (picked when the adventure starts). */
  const [greeting, setGreeting] = useState(0)
  const [both, setBoth] = useState(true)
  const [nsfw, setNsfw] = useState(false)
  const [busy, setBusy] = useState<'play' | 'edit' | null>(null)
  useEffect(() => {
    if (!open) return
    setGreeting(0)
    setBoth(item?.kind === 'character')
    setNsfw(!!item?.nsfw)
    setBusy(null)
  }, [open, item?.kind, item?.nsfw])
  const go = async (play: boolean): Promise<void> => {
    if (!src) return
    setBusy(play ? 'play' : 'edit')
    const ok = await newStoryFrom(src, { both: both && item?.kind === 'character', greeting: greetings.length && greeting >= 0 ? greeting : undefined, play, nsfw }, navigate)
    setBusy(null)
    if (ok) onClose()
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !busy && onClose()}
      title={item ? `New story from ${item.name}` : 'New story'}
      description={greetings.length > 1 ? 'Pick the greeting that opens it. Everything stays editable.' : 'The card’s scenario, greeting, prompts and lorebook become a scenario you can play and edit.'}
      width={620}
      footer={
        <>
          <Button variant="secondary" icon={<Pencil className="size-3.5" />} loading={busy === 'edit'} disabled={!!busy} onClick={() => void go(false)} className="max-md:flex-1">
            Edit first
          </Button>
          <Button variant="primary" icon={<Play className="size-3.5 fill-current" />} loading={busy === 'play'} disabled={!!busy} onClick={() => void go(true)} className="max-md:flex-1">
            Play now
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 p-4 max-md:p-3">
        {greetings.length > 0 && (
          <div className="flex max-h-[380px] flex-col gap-2 overflow-y-auto pr-0.5 max-md:max-h-[46vh]">
            {greetings.length > 1 && (
              <motion.button
                whileTap={{ scale: 0.99 }}
                onClick={() => setGreeting(-1)}
                aria-pressed={greeting === -1}
                className={cn('flex items-center gap-3 rounded-xl border p-3 text-left transition-colors duration-200', greeting === -1 ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)]' : 'border-line bg-white/[0.03] hover:bg-white/[0.06]')}
              >
                <span className={cn('grid size-5.5 shrink-0 place-items-center rounded-full border transition-all', greeting === -1 ? 'border-transparent bg-grad text-white' : 'border-line-strong text-fg-3')}>
                  <Shuffle className="size-3" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold">Choose when playing</div>
                  <div className="text-[11.5px] text-fg-3">All {greetings.length} greetings become the opening’s choices.</div>
                </div>
              </motion.button>
            )}
            {greetings.map((g, i) => {
              const active = greeting === i
              return (
                <motion.button
                  key={i}
                  whileTap={{ scale: 0.99 }}
                  onClick={() => setGreeting(i)}
                  aria-pressed={active}
                  className={cn('flex gap-3 rounded-xl border p-3 text-left transition-colors duration-200', active ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)]' : 'border-line bg-white/[0.03] hover:bg-white/[0.06]')}
                >
                  <span className={cn('mt-0.5 grid size-5.5 shrink-0 place-items-center rounded-full border text-[10.5px] font-semibold tabular-nums transition-all', active ? 'border-transparent bg-grad text-white' : 'border-line-strong text-fg-3')}>{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="label-caps mb-1">{i === 0 ? 'First message' : `Alternate greeting ${i}`}</div>
                    <div className={cn('font-serif text-[13px] leading-relaxed whitespace-pre-wrap text-fg-2', active ? 'line-clamp-[8]' : 'line-clamp-3')}>
                      <Macros text={g} />
                    </div>
                  </div>
                </motion.button>
              )
            })}
          </div>
        )}
        <div className="flex flex-col gap-3 rounded-xl border border-line bg-white/[0.025] p-3">
          {item?.kind === 'character' && (
            <SwitchRow label={`Save ${item.name} as a character too`} help="Their avatar becomes the reference, so stills and clips keep their face. Otherwise they live only in the story’s cards." checked={both} onChange={setBoth} />
          )}
          <SwitchRow label="NSFW" help={item?.nsfw ? 'It’s marked NSFW, so the story is tagged: its pictures blur in your lists (Settings → General → Stories).' : 'Tag the story NSFW to blur its pictures in your lists (Settings → General → Stories).'} checked={nsfw} onChange={setNsfw} />
        </div>
      </div>
    </Dialog>
  )
}
