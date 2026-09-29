// Styles (Advanced): the style line, saved style prompts, a browsable tag library, the magic wand (AI makes it
// sharper), shuffle (a fresh style idea) and suggestion chips that append.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Library, LibraryBig, Palette, Save, Search, Shuffle, Trash2, WandSparkles } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { MusicSaved } from '@shared/music'
import { errorText } from '@/lib/api'
import { useDefaultLlm } from '@/lib/llm'
import { cn, timeAgo } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Popover } from '@/components/ui/overlay'
import { EmptyState } from '@/components/ui/misc'
import { useCreateDraft } from './draft'
import { Card, ToolButton } from './parts'
import { improveStyle } from '../engine/llm'
import { appendTag, shuffleStyle, STYLE_GROUPS, suggestTags, tagsOf, tasteWords } from '../engine/styles'

export function StylesCard({ flash }: { flash?: number }): React.JSX.Element {
  const style = useCreateDraft((s) => s.draft.style ?? '')
  const instrumental = useCreateDraft((s) => !!s.draft.instrumental || !s.draft.lyrics?.trim())
  const set = useCreateDraft((s) => s.set)
  const busy = useCreateDraft((s) => !!s.busy.style)
  const llm = useDefaultLlm()
  const songs = useCollection('songs')
  const [open, setOpen] = useState(true)
  const [spin, setSpin] = useState(0)
  // New chips when the style's tags change (not on every keystroke inside a tag) or on shuffle.
  const tagKey = tagsOf(style).join('|')
  const taste = useMemo(() => tasteWords(songs, 4), [songs])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const chips = useMemo(() => suggestTags(style, 10, taste), [tagKey, spin, taste])

  const wand = async (): Promise<void> => {
    const st = useCreateDraft.getState()
    st.setBusy('style', true)
    try {
      const out = await improveStyle(st.draft.style ?? '', { lyrics: st.draft.lyrics, instrumental: !!st.draft.instrumental })
      if (out) useCreateDraft.getState().set({ style: out })
    } catch (err) {
      toast.error('Couldn’t improve the style', errorText(err))
    } finally {
      useCreateDraft.getState().setBusy('style', false)
    }
  }

  return (
    <Card
      title="Styles"
      open={open}
      onOpen={setOpen}
      flash={flash}
      actions={<SavedStylesPopover />}
    >
      <div className="relative">
        <Textarea
          bare
          value={style}
          onChange={(e) => set({ style: e.target.value })}
          minRows={3}
          maxRows={8}
          disabled={busy}
          placeholder="groovy bassline, dreamy synth pop, breathy female vocals, 100 bpm"
          className="text-[13px] leading-relaxed"
        />
        <AnimatePresence>{busy && <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="shimmer pointer-events-none absolute inset-0 rounded-lg" />}</AnimatePresence>
      </div>
      <div className="mt-2 flex items-center gap-1">
        <TagLibraryPopover />
        <ToolButton label={llm ? 'Make it better (AI)' : 'Make it better (needs a text model)'} active={!busy && !!llm} disabled={!llm} busy={busy} onClick={() => void wand()}>
          <WandSparkles />
        </ToolButton>
        <ToolButton
          label="Shuffle — a fresh style idea"
          onClick={() => {
            set({ style: shuffleStyle({ instrumental, vocalGender: useCreateDraft.getState().draft.vocalGender }) })
            setSpin((n) => n + 1)
          }}
        >
          <motion.span animate={{ rotate: spin * 180 }} transition={spring} className="grid place-items-center">
            <Shuffle className="size-3.5" />
          </motion.span>
        </ToolButton>
        <div className="relative min-w-0 flex-1">
          <div className="flex gap-1.5 overflow-x-auto pr-6 pl-1 [mask-image:linear-gradient(to_right,black_85%,transparent)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <AnimatePresence initial={false} mode="popLayout">
              {chips.map((t) => (
                <motion.button
                  key={t}
                  layout
                  initial={{ opacity: 0, scale: 0.85 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.85 }}
                  transition={spring}
                  whileTap={{ scale: 0.94 }}
                  onClick={() => set({ style: appendTag(useCreateDraft.getState().draft.style, t) })}
                  className="h-8 shrink-0 rounded-full border border-line bg-white/[0.04] px-3 text-[12px] font-medium whitespace-nowrap text-fg-2 transition-colors hover:border-line-strong hover:bg-white/[0.08] hover:text-fg max-md:h-9"
                >
                  {t}
                </motion.button>
              ))}
            </AnimatePresence>
          </div>
        </div>
      </div>
    </Card>
  )
}

/** Browse the style vocabulary by group; a click appends. */
function TagLibraryPopover(): React.JSX.Element {
  const style = useCreateDraft((s) => s.draft.style ?? '')
  const set = useCreateDraft((s) => s.set)
  const [group, setGroup] = useState(STYLE_GROUPS[0].label)
  const have = new Set(tagsOf(style))
  const tags = STYLE_GROUPS.find((g) => g.label === group)?.tags ?? []
  return (
    <Popover
      side="top"
      align="start"
      className="w-[360px] p-2.5"
      trigger={
        <span>
          <ToolButton label="Browse styles">
            <Palette />
          </ToolButton>
        </span>
      }
    >
      <div className="mb-2 flex flex-wrap gap-1">
        {STYLE_GROUPS.map((g) => (
          <button
            key={g.label}
            onClick={() => setGroup(g.label)}
            className={cn('h-6.5 rounded-lg px-2 text-[11.5px] font-semibold transition-colors', group === g.label ? 'bg-white/[0.1] text-fg' : 'text-fg-3 hover:text-fg-2')}
          >
            {g.label}
          </button>
        ))}
      </div>
      <div className="flex max-h-[260px] flex-wrap gap-1.5 overflow-y-auto">
        {tags.map((t) => (
          <button
            key={t}
            onClick={() => set({ style: appendTag(useCreateDraft.getState().draft.style, t) })}
            className={cn(
              'h-7 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors',
              have.has(t) ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] text-fg' : 'border-line bg-white/[0.035] text-fg-2 hover:bg-white/[0.08] hover:text-fg'
            )}
          >
            {t}
          </button>
        ))}
      </div>
    </Popover>
  )
}

/** "View saved style prompts": save the current style, search, pick, delete. */
export function SavedStylesPopover({ onPick }: { onPick?: (text: string) => void } = {}): React.JSX.Element {
  const saved = useCollection('musicSaved').filter((s) => s.kind === 'style')
  const style = useCreateDraft((s) => s.draft.style ?? '')
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const list = useMemo(() => {
    const t = q.trim().toLowerCase()
    return t ? saved.filter((s) => s.title.toLowerCase().includes(t) || s.text.toLowerCase().includes(t)) : saved
  }, [saved, q])
  const save = async (): Promise<void> => {
    const now = Date.now()
    const doc: MusicSaved = { id: nanoid(10), kind: 'style', title: tagsOf(style).slice(0, 3).join(', ') || 'Style', text: style.trim(), createdAt: now, updatedAt: now }
    await db.put('musicSaved', doc)
    toast.success('Style saved', doc.title)
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      className="flex w-[340px] flex-col p-2"
      trigger={
        <span>
          <ToolButton label="View saved style prompts">
            <Library />
          </ToolButton>
        </span>
      }
    >
      <div className="flex items-center gap-1.5">
        <Input icon={<Search />} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search styles" className="flex-1" />
        <Button size="sm" variant="secondary" className="h-9" icon={<Save className="size-3.5" />} disabled={!style.trim()} onClick={() => void save()}>
          Save
        </Button>
      </div>
      <div className="mt-1.5 max-h-[320px] overflow-y-auto">
        {list.length ? (
          list.map((s) => (
            <div key={s.id} className="group flex items-start gap-2.5 rounded-xl px-2 py-2 transition-colors hover:bg-white/[0.06]">
              <button
                className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                onClick={() => {
                  if (onPick) onPick(s.text)
                  else useCreateDraft.getState().set({ style: s.text })
                  setOpen(false)
                }}
              >
                <LibraryBig className="mt-0.5 size-4 shrink-0 text-fg-3" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-semibold text-fg">{s.title}</span>
                  <span className="line-clamp-2 text-[11.5px] leading-snug text-fg-2">{s.text}</span>
                  <span className="text-[10.5px] text-fg-3">{timeAgo(s.updatedAt)}</span>
                </span>
              </button>
              <button
                aria-label="Delete"
                onClick={() => void db.remove('musicSaved', s.id)}
                className="grid size-7 shrink-0 place-items-center rounded-lg text-fg-3 opacity-0 transition group-hover:opacity-100 hover:bg-white/10 hover:text-danger max-md:opacity-100"
              >
                <Trash2 className="size-3.5" />
              </button>
            </div>
          ))
        ) : (
          <EmptyState className="py-8" icon={<Palette />} title={q ? 'Nothing matches' : 'No saved styles'} body={q ? undefined : 'Save a style you like to reach for it again.'} />
        )}
      </div>
    </Popover>
  )
}
