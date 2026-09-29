// Lyrics (Advanced): undo / redo, rework with AI (pencil), saved lyrics (library), a full-screen editor, section
// tags, instrumental, and ✨ — write lyrics from the title / style / idea, or continue the ones there.
import { useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Brackets, Library, Maximize2, PencilLine, Redo2, Save, Search, Sparkles, Trash2, Undo2, Music2, FileText } from 'lucide-react'
import type { MusicSaved } from '@shared/music'
import { nanoid } from 'nanoid'
import { errorText } from '@/lib/api'
import { useDefaultLlm } from '@/lib/llm'
import { cn, timeAgo } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button, Chip } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Dialog, Popover, PopoverClose } from '@/components/ui/overlay'
import { EmptyState } from '@/components/ui/misc'
import { Switch } from '@/components/ui/controls'
import { lyricsTyped, useCreateDraft } from './draft'
import { Card, ToolButton } from './parts'
import { reworkLyrics, writeLyrics } from '../engine/llm'

export const SECTION_TAGS = ['[Intro]', '[Verse]', '[Pre-Chorus]', '[Chorus]', '[Post-Chorus]', '[Bridge]', '[Hook]', '[Breakdown]', '[Drop]', '[Instrumental Break]', '[Solo]', '[Outro]', '[End]']

const REWORK_IDEAS = ['Polish the flow', 'Catchier chorus', 'More rhymes', 'Make it shorter', 'Add a bridge', 'Darker tone', 'More hopeful', 'Simpler words', 'Translate to Spanish']

function insertAt(el: HTMLTextAreaElement | null, text: string, value: string): string {
  if (!el) return value ? `${value.replace(/\s+$/, '')}\n\n${text}\n` : `${text}\n`
  const a = el.selectionStart ?? value.length
  const b = el.selectionEnd ?? a
  const before = value.slice(0, a)
  const after = value.slice(b)
  const pre = before && !before.endsWith('\n') ? '\n' : ''
  const lead = before.trim() && !/\n\n$/.test(before + pre) ? '\n' : ''
  const next = `${before}${pre}${lead}${text}\n${after.replace(/^\n/, '')}`
  requestAnimationFrame(() => {
    const pos = (before + pre + lead + text + '\n').length
    el.focus()
    el.setSelectionRange(pos, pos)
  })
  return next
}

export function LyricsCard({ flash }: { flash?: number }): React.JSX.Element {
  const draft = useCreateDraft((s) => s.draft)
  const set = useCreateDraft((s) => s.set)
  const setLyrics = useCreateDraft((s) => s.setLyrics)
  const undo = useCreateDraft((s) => s.undoLyrics)
  const redo = useCreateDraft((s) => s.redoLyrics)
  const canUndo = useCreateDraft((s) => s.lyricsPast.length > 0)
  const canRedo = useCreateDraft((s) => s.lyricsFuture.length > 0)
  const busy = useCreateDraft((s) => !!s.busy.lyrics)
  const [open, setOpen] = useState(true)
  const [full, setFull] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const lyrics = draft.lyrics ?? ''
  const instrumental = !!draft.instrumental
  const lines = lyrics.split('\n').filter((l) => l.trim() && !/^\[.*\]$/.test(l.trim())).length

  return (
    <>
      <Card
        title="Lyrics"
        open={open}
        onOpen={setOpen}
        flash={flash}
        actions={
          <>
            <ToolButton label="Undo" onClick={undo} disabled={!canUndo || busy}>
              <Undo2 />
            </ToolButton>
            <ToolButton label="Redo" onClick={redo} disabled={!canRedo || busy}>
              <Redo2 />
            </ToolButton>
            <ReworkPopover disabled={!lyrics.trim() || instrumental} />
            <SavedLyricsPopover />
            <ToolButton label="Full-screen editor" onClick={() => setFull(true)}>
              <Maximize2 />
            </ToolButton>
          </>
        }
      >
        <div className={cn('relative transition-opacity duration-300', instrumental && 'opacity-45')}>
          <Textarea
            ref={area}
            bare
            value={lyrics}
            minRows={7}
            maxRows={16}
            disabled={instrumental || busy}
            onChange={(e) => lyricsTyped(e.target.value)}
            placeholder={instrumental ? 'Instrumental — no lyrics' : 'Start writing lyrics, or leave this empty for instrumental'}
            className="font-serif text-[13.5px] leading-[1.7] selectable"
          />
          <AnimatePresence>
            {busy && (
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="shimmer pointer-events-none absolute inset-0 rounded-lg" />
            )}
          </AnimatePresence>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-[11.5px] font-medium text-fg-2">
            <Switch size="sm" checked={instrumental} onChange={(v) => set({ instrumental: v })} />
            Instrumental
          </label>
          <div className="flex flex-1 justify-center">
            <WriteLyricsButton disabled={instrumental} />
          </div>
          <TagsPopover onPick={(t) => setLyrics(insertAt(area.current, t, lyrics))} disabled={instrumental} />
          <span className="w-12 text-right text-[10.5px] text-fg-3 tabular-nums">{lines ? `${lines} lines` : ''}</span>
        </div>
      </Card>
      <FullEditor open={full} onClose={() => setFull(false)} />
    </>
  )
}

/** ✨ — write new lyrics, or continue the ones there. */
function WriteLyricsButton({ disabled, big = true }: { disabled?: boolean; big?: boolean }): React.JSX.Element {
  const draft = useCreateDraft((s) => s.draft)
  const busy = useCreateDraft((s) => !!s.busy.lyrics)
  const llm = useDefaultLlm()
  const [open, setOpen] = useState(false)
  const [idea, setIdea] = useState('')
  const has = !!draft.lyrics?.trim()
  const run = async (mode: 'new' | 'continue'): Promise<void> => {
    setOpen(false)
    const st = useCreateDraft.getState()
    st.setBusy('lyrics', true)
    try {
      const d = st.draft
      const text = await writeLyrics({ mode, existing: d.lyrics, style: d.style, title: d.title, idea: idea.trim() || d.description, language: d.language, duration: d.duration })
      const cur = useCreateDraft.getState().draft.lyrics ?? ''
      useCreateDraft.getState().setLyrics(mode === 'continue' && cur.trim() ? `${cur.replace(/\s+$/, '')}\n\n${text}` : text)
    } catch (err) {
      toast.error('Couldn’t write lyrics', errorText(err))
    } finally {
      useCreateDraft.getState().setBusy('lyrics', false)
    }
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="center"
      className="w-[300px] p-3"
      trigger={
        <motion.button
          type="button"
          aria-label="Write lyrics with AI"
          title={llm ? 'Write lyrics with AI' : 'Add a text model under Connectors to write lyrics'}
          whileTap={{ scale: 0.9 }}
          whileHover={{ scale: 1.06 }}
          transition={spring}
          disabled={disabled || busy || !llm}
          className={cn(
            'relative grid place-items-center rounded-full border border-line-strong bg-white/[0.05] text-fg shadow-[0_0_0_0_transparent] transition-[background,box-shadow] duration-300 hover:bg-white/[0.1] hover:shadow-[0_0_24px_-4px_color-mix(in_oklab,var(--accent)_60%,transparent)] disabled:opacity-40',
            big ? 'size-10' : 'size-8'
          )}
        >
          {busy ? <span className="size-4 animate-spin rounded-full border-2 border-accent border-t-transparent" /> : <Sparkles className="size-4 text-accent" />}
        </motion.button>
      }
    >
      <div className="space-y-2.5">
        <div className="text-[12.5px] font-semibold">Write lyrics with AI</div>
        <Input value={idea} onChange={(e) => setIdea(e.target.value)} placeholder="What’s it about? (optional)" autoFocus onKeyDown={(e) => e.key === 'Enter' && void run('new')} />
        <p className="text-[11px] leading-snug text-fg-3">Uses your title, style{draft.description ? ' and description' : ''} too.</p>
        <div className="flex gap-2">
          <Button size="sm" variant="primary" className="flex-1" icon={<Sparkles className="size-3.5" />} onClick={() => void run('new')}>
            {has ? 'Write new' : 'Write lyrics'}
          </Button>
          {has && (
            <Button size="sm" className="flex-1" onClick={() => void run('continue')}>
              Continue
            </Button>
          )}
        </div>
      </div>
    </Popover>
  )
}

/** Pencil: rework the lyrics by an instruction. */
function ReworkPopover({ disabled }: { disabled?: boolean }): React.JSX.Element {
  const llm = useDefaultLlm()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const busy = useCreateDraft((s) => !!s.busy.lyrics)
  const apply = async (instruction: string): Promise<void> => {
    if (!instruction.trim()) return
    setOpen(false)
    const st = useCreateDraft.getState()
    st.setBusy('lyrics', true)
    try {
      const out = await reworkLyrics(st.draft.lyrics ?? '', instruction, { style: st.draft.style })
      useCreateDraft.getState().setLyrics(out)
      setText('')
    } catch (err) {
      toast.error('Couldn’t rework the lyrics', errorText(err))
    } finally {
      useCreateDraft.getState().setBusy('lyrics', false)
    }
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      className="w-[310px] p-3"
      trigger={
        <span>
          <ToolButton label={llm ? 'Rework with AI' : 'Rework with AI (needs a text model)'} disabled={disabled || !llm} busy={busy}>
            <PencilLine />
          </ToolButton>
        </span>
      }
    >
      <div className="space-y-2.5">
        <div className="text-[12.5px] font-semibold">Rework the lyrics</div>
        <Textarea value={text} onChange={(e) => setText(e.target.value)} minRows={2} maxRows={5} placeholder="How should they change?" autoFocus />
        <div className="flex flex-wrap gap-1.5">
          {REWORK_IDEAS.map((i) => (
            <Chip key={i} className="h-6.5 px-2 text-[11px]" onClick={() => void apply(i)}>
              {i}
            </Chip>
          ))}
        </div>
        <Button size="sm" variant="primary" className="w-full" disabled={!text.trim()} icon={<PencilLine className="size-3.5" />} onClick={() => void apply(text)}>
          Rework
        </Button>
      </div>
    </Popover>
  )
}

function TagsPopover({ onPick, disabled }: { onPick: (tag: string) => void; disabled?: boolean }): React.JSX.Element {
  return (
    <Popover
      side="top"
      align="end"
      className="w-[250px] p-2"
      trigger={
        <span>
          <ToolButton label="Insert a section tag" disabled={disabled}>
            <Brackets />
          </ToolButton>
        </span>
      }
    >
      <div className="label-caps px-1 pb-1.5">Sections</div>
      <div className="flex flex-wrap gap-1.5">
        {SECTION_TAGS.map((t) => (
          <PopoverClose asChild key={t}>
            <Chip className="h-6.5 px-2 font-mono text-[11px]" onClick={() => onPick(t)}>
              {t}
            </Chip>
          </PopoverClose>
        ))}
      </div>
    </Popover>
  )
}

/** Saved lyrics (library icon): save the current ones, search, open, delete. */
export function SavedLyricsPopover(): React.JSX.Element {
  const saved = useCollection('musicSaved').filter((s) => s.kind === 'lyrics')
  const lyrics = useCreateDraft((s) => s.draft.lyrics ?? '')
  const title = useCreateDraft((s) => s.draft.title ?? '')
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const list = useMemo(() => {
    const t = q.trim().toLowerCase()
    return t ? saved.filter((s) => s.title.toLowerCase().includes(t) || s.text.toLowerCase().includes(t)) : saved
  }, [saved, q])
  const save = async (): Promise<void> => {
    const now = Date.now()
    const first = lyrics.split('\n').find((l) => l.trim() && !/^\[.*\]$/.test(l.trim())) ?? 'Lyrics'
    const doc: MusicSaved = { id: nanoid(10), kind: 'lyrics', title: title.trim() || first.slice(0, 40), text: lyrics, createdAt: now, updatedAt: now }
    await db.put('musicSaved', doc)
    toast.success('Lyrics saved', doc.title)
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      className="flex w-[340px] flex-col p-2"
      trigger={
        <span>
          <ToolButton label="Lyrics library">
            <Library />
          </ToolButton>
        </span>
      }
    >
      <div className="flex items-center gap-1.5">
        <Input icon={<Search />} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search lyrics" className="flex-1" />
        <Button size="sm" variant="secondary" className="h-9" icon={<Save className="size-3.5" />} disabled={!lyrics.trim()} onClick={() => void save()}>
          Save
        </Button>
      </div>
      <div className="mt-1.5 max-h-[340px] overflow-y-auto">
        {list.length ? (
          list.map((s) => (
            <div key={s.id} className="group flex items-start gap-2.5 rounded-xl px-2 py-2 transition-colors hover:bg-white/[0.06]">
              <button
                className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                onClick={() => {
                  useCreateDraft.getState().setLyrics(s.text)
                  useCreateDraft.getState().set({ instrumental: false })
                  setOpen(false)
                }}
              >
                <FileText className="mt-0.5 size-4 shrink-0 text-fg-3" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-semibold text-fg">{s.title}</span>
                  <span className="line-clamp-2 text-[11.5px] leading-snug whitespace-pre-line text-fg-2">{s.text.slice(0, 160)}</span>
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
          <EmptyState className="py-8" icon={<Music2 />} title={q ? 'Nothing matches' : 'No saved lyrics'} body={q ? undefined : 'Save lyrics you like to reuse them in any song.'} />
        )}
      </div>
    </Popover>
  )
}

function FullEditor({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const lyrics = useCreateDraft((s) => s.draft.lyrics ?? '')
  const setLyrics = useCreateDraft((s) => s.setLyrics)
  const undo = useCreateDraft((s) => s.undoLyrics)
  const redo = useCreateDraft((s) => s.redoLyrics)
  const canUndo = useCreateDraft((s) => s.lyricsPast.length > 0)
  const canRedo = useCreateDraft((s) => s.lyricsFuture.length > 0)
  const busy = useCreateDraft((s) => !!s.busy.lyrics)
  const area = useRef<HTMLTextAreaElement>(null)
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Lyrics"
      width={820}
      headerAction={
        <div className="flex items-center gap-0.5">
          <ToolButton label="Undo" onClick={undo} disabled={!canUndo}>
            <Undo2 />
          </ToolButton>
          <ToolButton label="Redo" onClick={redo} disabled={!canRedo}>
            <Redo2 />
          </ToolButton>
        </div>
      }
      footer={
        <>
          <div className="mr-auto flex items-center gap-2">
            <WriteLyricsButton big={false} />
            <span className="text-[11px] text-fg-3">Write or continue with AI</span>
          </div>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 p-5 max-md:p-4">
        <div className="flex flex-wrap gap-1.5">
          {SECTION_TAGS.map((t) => (
            <Chip key={t} className="h-6.5 px-2 font-mono text-[11px]" onClick={() => setLyrics(insertAt(area.current, t, lyrics))}>
              {t}
            </Chip>
          ))}
        </div>
        <Textarea
          ref={area}
          value={lyrics}
          disabled={busy}
          onChange={(e) => lyricsTyped(e.target.value)}
          minRows={18}
          maxRows={40}
          placeholder="Start writing lyrics…"
          className="font-serif text-[15px] leading-[1.8] selectable"
          autoFocus
        />
      </div>
    </Dialog>
  )
}
