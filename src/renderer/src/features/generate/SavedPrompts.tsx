// Prompts saved from Generate to use again (collection `savedPrompts`, app tool `saved_prompts`): the prompt with its
// negative, per kind of media, newest used first; save what's in the box (a name optional), search, use one (the
// prompt and its negative go back into the form), delete (to the Trash).
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Bookmark, BookmarkPlus, Eye, EyeOff, Trash2 } from 'lucide-react'
import { adultWords } from '@shared/civitai'
import { useHideNsfw } from '@/components/model-tags'
import { useSettings } from '@/stores/settings'
import { useCompact } from '@/lib/platform'
import type { GenKind, SavedPrompt } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Input, SearchField } from '@/components/ui/input'
import { Popover } from '@/components/ui/overlay'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { savePrompt } from '@/lib/saved-prompts'

/**
 * "Saved" next to Generate's prompt: save the prompt in the box, or put a saved one back in. `trigger` = another button
 * for it (the Infinite Canvas's pill), told whether this prompt is saved already.
 */
export function SavedPromptsButton({ kind, prompt, negative, recipeId, onUse, trigger }: { kind: GenKind; prompt: string; negative?: string; recipeId?: string; onUse: (p: Pick<SavedPrompt, 'prompt' | 'negative'>) => void; trigger?: (saved: boolean) => React.ReactElement }): React.JSX.Element {
  const all = useCollection('savedPrompts')
  const [open, setOpen] = useState(false)
  // blurred until hovered (or its eye tapped on a touch screen): every one while the switch is on, adult ones while NSFW pictures blur
  const blurAll = useSettings((s) => s.settings?.savedPrompts?.blur === true)
  const nsfwBlur = useHideNsfw()
  const compact = useCompact()
  const [shown, setShown] = useState<Set<string>>(new Set())
  const blurred = (p: SavedPrompt): boolean => !shown.has(p.id) && (blurAll || (nsfwBlur && adultWords(`${p.name ?? ''}, ${p.prompt}`)))
  const toggleShown = (id: string): void => setShown((s) => {
    const next = new Set(s)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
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
    toast.success(saved ? 'Saved prompt updated' : 'Prompt saved', 'Find it under Saved prompts, next to the prompt.')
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
        trigger?.(saved) ?? (
          <button className="flex items-center gap-1 text-[11.5px] font-semibold text-fg-2 transition hover:text-fg" aria-label="Saved prompts">
            <Bookmark className={cn('size-3', saved && 'fill-current text-accent')} /> Saved
          </button>
        )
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
        <div className="-mt-1 flex items-center justify-between gap-2 text-[11px] text-fg-3">
          <span>{list.length ? `${list.length} saved` : ''}</span>
          <button
            onClick={() => void useSettings.getState().update({ savedPrompts: { blur: !blurAll } })}
            aria-pressed={blurAll}
            className={cn('flex items-center gap-1 rounded-md px-1.5 py-0.5 font-semibold transition hover:text-fg', blurAll && 'text-accent')}
            title={blurAll ? 'Saved prompts are blurred until you hover (or tap their eye)' : 'Blur saved prompts'}
          >
            {blurAll ? <EyeOff className="size-3" /> : <Eye className="size-3" />} {blurAll ? 'Blurred' : 'Blur prompts'}
          </button>
        </div>
        {list.length > 4 && <SearchField value={q} onChange={setQ} placeholder="Search saved prompts" />}
        <div className="-mx-1 max-h-[320px] overflow-y-auto px-1">
          {list.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line px-3 py-5 text-center text-[11.5px] text-fg-3">{q ? 'No saved prompt matches.' : `No saved ${kind === '3d' ? '3D' : kind} prompts yet.`}</div>
          ) : (
            <AnimatePresence initial={false}>
              {list.map((p) => {
                const hide = blurred(p)
                // hovering shows it on a pointer; a touch screen has its eye
                const veil = hide ? cn('blur-[5px] select-none transition-[filter] duration-200', !compact && 'group-hover:blur-0') : ''
                return (
                <motion.div key={p.id} layout initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.18, ease }} className="group relative">
                  <button onClick={() => use(p)} className="w-full rounded-lg px-2.5 py-2 pr-14 text-left transition hover:bg-white/[0.05]" title="Use this prompt" aria-label={hide ? `Use saved prompt${p.name ? ` “${p.name}”` : ''} (blurred)` : undefined}>
                    {p.name && <div className={cn('truncate text-[12px] font-semibold text-fg', veil)}>{p.name}</div>}
                    <div className={cn('line-clamp-2 text-[11.5px] leading-snug', p.name ? 'text-fg-3' : 'text-fg-2', veil)}>{p.prompt}</div>
                    {p.negative && <div className={cn('mt-0.5 truncate text-[10.5px] text-fg-3', veil)}>Negative: {p.negative}</div>}
                  </button>
                  {(hide || shown.has(p.id)) && (
                    <button
                      onClick={() => toggleShown(p.id)}
                      className="absolute top-1.5 right-8 grid size-6 place-items-center rounded-md text-fg-3 transition hover:text-fg"
                      aria-label={shown.has(p.id) ? 'Blur this prompt again' : 'Show this prompt'}
                      title={shown.has(p.id) ? 'Blur it again' : 'Show it'}
                    >
                      {shown.has(p.id) ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    </button>
                  )}
                  <button
                    onClick={() => void db.remove('savedPrompts', p.id)}
                    className="absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-md text-fg-3 opacity-0 transition group-hover:opacity-100 hover:text-danger max-md:opacity-100"
                    aria-label="Delete saved prompt"
                    title="Delete (to the Trash)"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </motion.div>
                )
              })}
            </AnimatePresence>
          )}
        </div>
      </div>
    </Popover>
  )
}
