// Every tag on Chub: the site's tag directory (100 000+ tags, most used first), searched across all of them and
// loaded a page at a time while scrolling. Click includes a tag, Alt-click or right-click leaves it out.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Tags } from 'lucide-react'
import type { ChubTag } from '@shared/chub'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { Spinner } from '@/components/ui/misc'
import { errorText } from '@/lib/api'
import { chubCall, useChub } from './api'
import { useDebounced, withTag, withoutTag, type ChubFilters } from './search'
import { TagChip } from './tags'

const PAGE = 300

export function AllTagsDialog({ open, onClose, f, set }: { open: boolean; onClose: () => void; f: ChubFilters; set: (f: ChubFilters) => void }): React.JSX.Element {
  const nsfw = useChub((s) => !!s.status?.nsfw)
  const [text, setText] = useState('')
  const q = useDebounced(text.trim(), 300)
  const [tags, setTags] = useState<ChubTag[]>([])
  const [more, setMore] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Pages of an older search/NSFW setting are dropped when they land.
  const gen = useRef(0)
  const offset = useRef(0)

  const load = useCallback(
    (reset: boolean) => {
      if (reset) {
        gen.current++
        offset.current = 0
      }
      const mine = gen.current
      setBusy(true)
      setError(null)
      chubCall('chub:tags', { query: q || undefined, limit: PAGE, offset: offset.current })
        .then((page) => {
          if (mine !== gen.current) return
          offset.current += PAGE
          setTags((prev) => {
            const base = reset ? [] : prev
            const have = new Set(base.map((t) => t.name.toLowerCase()))
            return [...base, ...page.filter((t) => !have.has(t.name.toLowerCase()))]
          })
          setMore(page.length > 0)
        })
        .catch((e) => mine === gen.current && setError(errorText(e)))
        .finally(() => mine === gen.current && setBusy(false))
    },
    [q]
  )

  useEffect(() => {
    if (!open) return
    setTags([])
    setMore(true)
    load(true)
  }, [open, q, nsfw, load])

  // Load the next page as the end of the list comes into view.
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = end.current
    if (!el || !open) return
    const io = new IntersectionObserver((e) => {
      if (e[0]?.isIntersecting && more && !busy && !error) load(false)
    })
    io.observe(el)
    return () => io.disconnect()
  }, [open, more, busy, error, load])

  const state = (t: string): 'include' | 'exclude' | undefined => {
    const k = t.toLowerCase()
    if (f.tags.some((x) => x.toLowerCase() === k)) return 'include'
    if (f.excludeTags.some((x) => x.toLowerCase() === k)) return 'exclude'
    return undefined
  }
  const toggle = (t: string, mode: 'include' | 'exclude'): void => set(state(t) === mode ? withoutTag(f, t) : withTag(f, t, mode))

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="All Chub tags"
      description="Every tag on chub.ai, most used first. Click to include, Alt-click or right-click to leave out."
      width={720}
      footer={
        <Button variant="primary" onClick={onClose} className="max-md:flex-1">
          Done
        </Button>
      }
    >
      <div className="flex flex-col gap-3 p-4 max-md:p-3">
        <SearchField value={text} onChange={setText} placeholder="Search all tags on Chub" />
        {(f.tags.length > 0 || f.excludeTags.length > 0) && (
          <div className="flex flex-wrap gap-1">
            {f.tags.map((t) => (
              <TagChip key={`i-${t}`} tag={t} state="include" onRemove={(x) => set(withoutTag(f, x))} />
            ))}
            {f.excludeTags.map((t) => (
              <TagChip key={`e-${t}`} tag={t} state="exclude" onRemove={(x) => set(withoutTag(f, x))} />
            ))}
          </div>
        )}
        <div className="flex max-h-[min(56vh,520px)] flex-wrap content-start gap-1 overflow-y-auto pr-1">
          {tags.map((t) => (
            <TagChip key={t.name} tag={t.name} size="xs" count={t.count} state={state(t.name)} onInclude={(x) => toggle(x, 'include')} onExclude={(x) => toggle(x, 'exclude')} />
          ))}
          <div ref={end} className="flex w-full items-center justify-center py-2 text-[11.5px] text-fg-3">
            {busy ? (
              <Spinner className="size-4" />
            ) : error ? (
              <span>
                {error}{' '}
                <button className="underline" onClick={() => load(tags.length === 0)}>
                  Try again
                </button>
              </span>
            ) : !tags.length ? (
              <span className="flex items-center gap-1.5">
                <Tags className="size-3.5" /> No tags match “{q}”.
              </span>
            ) : !more ? (
              <span>That’s every tag{q ? ` matching “${q}”` : ''}.</span>
            ) : null}
          </div>
        </div>
      </div>
    </Dialog>
  )
}
