// Prompts saved from Generate to use again (collection `savedPrompts`, app tool `saved_prompts`): the prompt with its
// negative, per kind of media, newest used first; save what's in the box (a name optional), search, use one (the
// prompt and its negative go back into the form), delete (to the Trash).
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Bookmark, BookmarkPlus, Trash2 } from 'lucide-react'
import type { GenKind, SavedPrompt } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Input, SearchField } from '@/components/ui/input'
import { Popover } from '@/components/ui/overlay'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { savePrompt } from '@/lib/saved-prompts'

/** "Saved" next to Generate's prompt: save the prompt in the box, or put a saved one back in. */
export function SavedPromptsButton({ kind, prompt, negative, recipeId, onUse }: { kind: GenKind; prompt: string; negative?: string; recipeId?: string; onUse: (p: Pick<SavedPrompt, 'prompt' | 'negative'>) => void }): React.JSX.Element {
  const all = useCollection('savedPrompts')
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [name, setName] = useState('')
  const list = useMemo(() => {
    const t = q.trim().toLowerCase()
    return all
      .filter((p) => p.kind === kind && (!t || `${p.name ?? ''} ${p.prompt} ${p.negative ?? ''}`.toLowerCase().includes(t)))
      .sort((a, b) => (b.usedAt ?? b.updatedAt) - (a.usedAt ?? a.updatedAt))
  }, [all, kind, q])
  const saved = all.some((p) => p.kind === kind && p.prompt.trim() === prompt.trim())
  const save = async (): Promise<void> => {
    if (!prompt.trim()) return
    await savePrompt({ kind, prompt, negative, name, recipeId })
    setName('')
    toast.success(saved ? 'Saved prompt updated' : 'Prompt saved', 'Find it under Saved next to the prompt.')
  }
  const use = (p: SavedPrompt): void => {
    onUse({ prompt: p.prompt, negative: p.negative })
    void db.patch('savedPrompts', p.id, { usedAt: Date.now() })
    setOpen(false)
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      className="w-[360px] p-2.5 max-md:w-[calc(100vw-32px)]"
      trigger={
        <button className="flex items-center gap-1 text-[11.5px] font-semibold text-fg-2 transition hover:text-fg" aria-label="Saved prompts">
          <Bookmark className={cn('size-3', saved && 'fill-current text-accent')} /> Saved
        </button>
      }
    >
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center gap-1.5">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={prompt.trim() ? 'Name (optional)' : 'Write a prompt to save it'} disabled={!prompt.trim()} className="flex-1" onKeyDown={(e) => e.key === 'Enter' && void save()} />
          <Button size="sm" variant="primary" icon={<BookmarkPlus className="size-3.5" />} disabled={!prompt.trim()} onClick={() => void save()}>
            {saved ? 'Update' : 'Save'}
          </Button>
        </div>
        {negative?.trim() && prompt.trim() && <div className="-mt-1 text-[11px] text-fg-3">Saved with its negative prompt.</div>}
        {list.length > 4 && <SearchField value={q} onChange={setQ} placeholder="Search saved prompts" />}
        <div className="-mx-1 max-h-[320px] overflow-y-auto px-1">
          {list.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line px-3 py-5 text-center text-[11.5px] text-fg-3">{q ? 'No saved prompt matches.' : `No saved ${kind === '3d' ? '3D' : kind} prompts yet.`}</div>
          ) : (
            <AnimatePresence initial={false}>
              {list.map((p) => (
                <motion.div key={p.id} layout initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.18, ease }} className="group relative">
                  <button onClick={() => use(p)} className="w-full rounded-lg px-2.5 py-2 text-left transition hover:bg-white/[0.05]" title="Use this prompt">
                    {p.name && <div className="truncate text-[12px] font-semibold text-fg">{p.name}</div>}
                    <div className={cn('line-clamp-2 text-[11.5px] leading-snug', p.name ? 'text-fg-3' : 'text-fg-2')}>{p.prompt}</div>
                    {p.negative && <div className="mt-0.5 truncate text-[10.5px] text-fg-3">Negative: {p.negative}</div>}
                  </button>
                  <button
                    onClick={() => void db.remove('savedPrompts', p.id)}
                    className="absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-md text-fg-3 opacity-0 transition group-hover:opacity-100 hover:text-danger max-md:opacity-100"
                    aria-label="Delete saved prompt"
                    title="Delete (to the Trash)"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </motion.div>
              ))}
            </AnimatePresence>
          )}
        </div>
      </div>
    </Popover>
  )
}
