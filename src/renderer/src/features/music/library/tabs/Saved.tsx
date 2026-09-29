// Library → Lyrics / Styles: saved lyrics and style prompts. New, edit, copy, delete, and "Use" puts one into
// the Create form.
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Copy, FileText, MoreHorizontal, Palette, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { MusicSaved } from '@shared/music'
import { cn, timeAgo } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Input, SearchField, Textarea } from '@/components/ui/input'
import { EmptyState, Field } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { useCreateDraft } from '../../create/draft'
import { openLibraryDialog } from '../dialogs'

type Kind = MusicSaved['kind']

export function useSavedText(kind: Kind): (text: string) => void {
  const navigate = useNavigate()
  return (text) => {
    const d = useCreateDraft.getState()
    if (kind === 'lyrics') d.prefill({ ...d.draft, mode: 'advanced', lyrics: text, instrumental: false })
    else d.prefill({ ...d.draft, mode: d.draft.mode === 'simple' ? 'advanced' : d.draft.mode, style: text })
    navigate('/studio/music')
  }
}

export function SavedTab({ kind }: { kind: Kind }): React.JSX.Element {
  const all = useCollection('musicSaved')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<MusicSaved | 'new' | null>(null)
  const use = useSavedText(kind)
  const list = useMemo(() => {
    const q = query.trim().toLowerCase()
    return all.filter((s) => s.kind === kind && (!q || `${s.title}\n${s.text}`.toLowerCase().includes(q)))
  }, [all, kind, query])
  const noun = kind === 'lyrics' ? 'lyrics' : 'style'
  const hasAny = all.some((s) => s.kind === kind)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-6 pt-4 pb-3 max-md:px-3">
        <SearchField value={query} onChange={setQuery} placeholder={kind === 'lyrics' ? 'Search lyrics' : 'Search styles'} className="min-w-0 flex-1 [&_input]:h-8.5 [&_input]:rounded-full" />
        <Button variant="primary" className="rounded-full" icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>
          {kind === 'lyrics' ? 'New lyrics' : 'New style'}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 max-md:px-3">
        {!hasAny ? (
          <EmptyState
            icon={kind === 'lyrics' ? <FileText /> : <Palette />}
            title={kind === 'lyrics' ? 'No saved lyrics yet' : 'No saved styles yet'}
            body={kind === 'lyrics' ? 'Save lyrics from the Create form’s Lyrics box, or write some here to use later.' : 'Save a style prompt from Create’s Styles box, or add one here — genres, moods, instruments, vocals.'}
            action={
              <Button icon={<Plus className="size-3.5" />} onClick={() => setEditing('new')}>
                Add {noun}
              </Button>
            }
          />
        ) : !list.length ? (
          <EmptyState title="Nothing matches" body={`No saved ${noun} with “${query}”.`} />
        ) : (
          <div className={cn('grid gap-3', kind === 'lyrics' ? 'grid-cols-[repeat(auto-fill,minmax(280px,1fr))]' : 'grid-cols-[repeat(auto-fill,minmax(320px,1fr))]', 'max-md:grid-cols-1')}>
            <AnimatePresence mode="popLayout">
              {list.map((s, i) => (
                <motion.div
                  key={s.id}
                  layout
                  initial={{ opacity: 0, y: 14 }}
                  animate={{ opacity: 1, y: 0, transition: { duration: 0.45, ease, delay: Math.min(i, 12) * 0.03 } }}
                  exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.18, ease } }}
                  className="group relative flex min-w-0 flex-col gap-2 rounded-2xl border border-line bg-white/[0.03] p-4 hairline transition-[border-color,background] duration-300 hover:border-line-strong hover:bg-white/[0.05]"
                >
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold tracking-tight">{s.title || (kind === 'lyrics' ? 'Untitled lyrics' : 'Untitled style')}</div>
                      <div className="text-[11px] text-fg-3">{timeAgo(s.updatedAt)}</div>
                    </div>
                    <Menu
                      align="end"
                      trigger={
                        <button aria-label="More" className="grid size-7 place-items-center rounded-full text-fg-3 transition-colors hover:bg-white/[0.08] hover:text-fg data-[state=open]:bg-white/[0.08]">
                          <MoreHorizontal className="size-4" />
                        </button>
                      }
                    >
                      <MenuItem icon={<Sparkles />} onSelect={() => use(s.text)}>
                        Use in Create
                      </MenuItem>
                      <MenuItem icon={<Copy />} onSelect={() => void navigator.clipboard.writeText(s.text).then(() => toast.success('Copied'))}>
                        Copy
                      </MenuItem>
                      <MenuItem icon={<Pencil />} onSelect={() => setEditing(s)}>
                        Edit
                      </MenuItem>
                      <MenuSeparator />
                      <MenuItem icon={<Trash2 />} danger onSelect={() => openLibraryDialog({ kind: 'confirm', title: `Delete “${s.title || noun}”?`, run: () => void db.remove('musicSaved', s.id) })}>
                        Delete
                      </MenuItem>
                    </Menu>
                  </div>
                  <p className={cn('selectable text-[12px] leading-relaxed whitespace-pre-wrap text-fg-2', kind === 'lyrics' ? 'line-clamp-6 font-mono text-[11.5px]' : 'line-clamp-3')}>{s.text}</p>
                  <div className="mt-auto flex gap-2 pt-1">
                    <Button size="sm" variant="secondary" className="rounded-full" icon={<Sparkles className="size-3.5" />} onClick={() => use(s.text)}>
                      Use
                    </Button>
                    <Button size="sm" variant="ghost" className="rounded-full" icon={<Pencil className="size-3.5" />} onClick={() => setEditing(s)}>
                      Edit
                    </Button>
                  </div>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        )}
      </div>
      <SavedEditor kind={kind} doc={editing} onClose={() => setEditing(null)} />
    </div>
  )
}

function SavedEditor({ kind, doc, onClose }: { kind: Kind; doc: MusicSaved | 'new' | null; onClose: () => void }): React.JSX.Element {
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  useEffect(() => {
    if (!doc) return
    setTitle(doc === 'new' ? '' : doc.title)
    setText(doc === 'new' ? '' : doc.text)
  }, [doc])
  const save = (): void => {
    if (!text.trim()) return
    const now = Date.now()
    const t = title.trim() || text.trim().split('\n').find((l) => l.trim() && !/^\[.*\]$/.test(l.trim()))?.slice(0, 40) || (kind === 'lyrics' ? 'Lyrics' : 'Style')
    if (doc === 'new') void db.put('musicSaved', { id: nanoid(10), kind, title: t, text, createdAt: now, updatedAt: now })
    else if (doc) void db.patch('musicSaved', doc.id, { title: t, text, updatedAt: now })
    onClose()
  }
  return (
    <Dialog
      open={!!doc}
      onOpenChange={(o) => !o && onClose()}
      title={doc === 'new' ? (kind === 'lyrics' ? 'New lyrics' : 'New style') : kind === 'lyrics' ? 'Edit lyrics' : 'Edit style'}
      width={kind === 'lyrics' ? 560 : 480}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!text.trim()} onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <Field label="Name">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={kind === 'lyrics' ? 'e.g. Rainy city chorus' : 'e.g. Dreamy lo-fi'} />
        </Field>
        <Field label={kind === 'lyrics' ? 'Lyrics' : 'Style'}>
          <Textarea
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            minRows={kind === 'lyrics' ? 10 : 3}
            maxRows={kind === 'lyrics' ? 20 : 8}
            className={kind === 'lyrics' ? 'font-mono text-[12px]' : undefined}
            placeholder={kind === 'lyrics' ? '[Verse]\n…\n\n[Chorus]\n…' : 'lo-fi hip hop, dusty drums, warm Rhodes, vinyl crackle, mellow'}
          />
        </Field>
      </div>
    </Dialog>
  )
}
