// Studio Projects (Library tab and the Projects page): DAW projects as cards previewing each track's coloured
// lane with its clips; New Project, open, rename, duplicate, delete.
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowDownWideNarrow, Check, ChevronDown, Copy, FolderOpen, Pencil, SlidersHorizontal, Trash2 } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { DawProject } from '@shared/music'
import { errorText } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { db, useCollection, useCollectionLoaded } from '@/stores/db'
import { toast } from '@/stores/toast'
import { SearchField } from '@/components/ui/input'
import { EmptyState, Skeleton } from '@/components/ui/misc'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { newDawProject } from '../../daw/open'
import { NameDialog, openLibraryDialog } from '../dialogs'
import { Pill } from '../SongList'
import { clock } from '../song-utils'
import { Card, CardGrid, NewCard } from './common'

type ProjectSort = 'updated' | 'newest' | 'oldest' | 'name'
const SORTS: { value: ProjectSort; label: string }[] = [
  { value: 'updated', label: 'Recently edited' },
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name' }
]

function projectLength(p: DawProject): number {
  let end = 0
  for (const t of p.tracks) for (const c of t.clips) end = Math.max(end, c.start + c.duration)
  return end
}

export function ProjectsGrid({ className }: { className?: string }): React.JSX.Element {
  const projects = useCollection('dawProjects')
  const loaded = useCollectionLoaded('dawProjects')
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<ProjectSort>('updated')
  const [renaming, setRenaming] = useState<DawProject | null>(null)
  const [busy, setBusy] = useState(false)

  const list = useMemo(() => {
    const q = query.trim().toLowerCase()
    const l = q ? projects.filter((p) => p.name.toLowerCase().includes(q) || p.tracks.some((t) => t.name.toLowerCase().includes(q))) : [...projects]
    if (sort === 'newest') l.sort((a, b) => b.createdAt - a.createdAt)
    else if (sort === 'oldest') l.sort((a, b) => a.createdAt - b.createdAt)
    else if (sort === 'name') l.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    else l.sort((a, b) => b.updatedAt - a.updatedAt)
    return l
  }, [projects, query, sort])

  const create = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      navigate(`/studio/music/project/${await newDawProject()}`)
    } catch (err) {
      toast.error('Could not start a project', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const duplicate = (p: DawProject): void => {
    const now = Date.now()
    const copy: DawProject = { ...structuredClone(p), id: nanoid(10), name: `${p.name} copy`, createdAt: now, updatedAt: now }
    void db.put('dawProjects', copy)
    toast.success('Duplicated', copy.name)
  }

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      <div className="flex shrink-0 items-center gap-2 px-6 pt-4 pb-3 max-md:px-3">
        <SearchField value={query} onChange={setQuery} placeholder="Search projects" className="min-w-0 flex-1 [&_input]:h-8.5 [&_input]:rounded-full" />
        <Menu
          align="end"
          trigger={
            <Pill icon={<ArrowDownWideNarrow />}>
              <span className="max-md:hidden">{SORTS.find((s) => s.value === sort)?.label}</span>
              <ChevronDown className="-mr-1 text-fg-3" />
            </Pill>
          }
        >
          {SORTS.map((s) => (
            <MenuItem key={s.value} onSelect={() => setSort(s.value)} right={sort === s.value ? <Check className="size-3.5 text-accent" /> : undefined}>
              {s.label}
            </MenuItem>
          ))}
        </Menu>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 max-md:px-3">
        {!loaded ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4 max-md:grid-cols-1">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="aspect-[16/11] rounded-2xl" />
            ))}
          </div>
        ) : list.length === 0 && query ? (
          <EmptyState icon={<SlidersHorizontal />} title="No projects match" body={`Nothing called “${query}”.`} />
        ) : (
          <CardGrid min={260} className="max-md:grid-cols-1">
            <NewCard label={busy ? 'Opening…' : 'New Project'} hint="A blank multitrack session" onClick={() => void create()} className="min-h-[220px]" />
            <AnimatePresence mode="popLayout">
              {list.map((p) => (
                <ProjectCard
                  key={p.id}
                  p={p}
                  onOpen={() => navigate(`/studio/music/project/${p.id}`)}
                  onRename={() => setRenaming(p)}
                  onDuplicate={() => duplicate(p)}
                  onDelete={() =>
                    openLibraryDialog({
                      kind: 'confirm',
                      title: `Delete “${p.name}”?`,
                      body: 'The project goes. Songs and audio in your library stay.',
                      run: () => void import('../../daw/open').then((m) => m.deleteDawProject(p.id))
                    })
                  }
                />
              ))}
            </AnimatePresence>
          </CardGrid>
        )}
      </div>
      <NameDialog
        open={!!renaming}
        title="Rename project"
        initial={renaming?.name ?? ''}
        onClose={() => setRenaming(null)}
        onSave={(name) => renaming && void db.update('dawProjects', renaming.id, (p) => ({ ...p, name, updatedAt: Date.now() }))}
      />
    </div>
  )
}

function ProjectCard({ p, onOpen, onRename, onDuplicate, onDelete }: { p: DawProject; onOpen: () => void; onRename: () => void; onDuplicate: () => void; onDelete: () => void }): React.JSX.Element {
  const len = projectLength(p)
  const tracks = p.tracks.slice(0, 9)
  const date = new Date(p.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  return (
    <Card
      onOpen={onOpen}
      menu={
        <>
          <MenuItem icon={<FolderOpen />} onSelect={onOpen}>
            Open
          </MenuItem>
          <MenuItem icon={<Pencil />} onSelect={onRename}>
            Rename
          </MenuItem>
          <MenuItem icon={<Copy />} onSelect={onDuplicate}>
            Duplicate
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={<Trash2 />} danger onSelect={onDelete}>
            Delete
          </MenuItem>
        </>
      }
    >
      {/* the lanes */}
      <div className="relative aspect-[16/10] overflow-hidden bg-[color-mix(in_oklab,var(--panel-solid)_70%,black)]">
        <motion.div className="flex size-full flex-col gap-[3px] p-2" variants={{ hover: { scale: 1.02 } }} transition={{ duration: 0.6, ease }}>
          <div className="flex h-3 shrink-0 items-center gap-1 opacity-60">
            {Array.from({ length: 8 }, (_, i) => (
              <span key={i} className="h-px flex-1 bg-white/10" />
            ))}
          </div>
          {tracks.length === 0 ? (
            <div className="grid flex-1 place-items-center text-fg-3">
              <SlidersHorizontal className="size-6 opacity-50" />
            </div>
          ) : (
            tracks.map((t) => (
              <div key={t.id} className="flex min-h-0 flex-1 items-stretch gap-[3px]" style={{ maxHeight: 22 }}>
                <span className="w-3 shrink-0 rounded-[3px]" style={{ background: t.color, opacity: t.mute ? 0.35 : 0.9 }} />
                <div className="milled relative min-w-0 flex-1 rounded-[3px]">
                  {t.clips.length > 0 && len > 0 ? (
                    t.clips.map((c) => (
                      <span
                        key={c.id}
                        className="absolute inset-y-0 overflow-hidden rounded-[3px] px-1 text-[7.5px] leading-[1.9] font-semibold tracking-wide whitespace-nowrap text-black/70 uppercase"
                        style={{ left: `${(c.start / len) * 100}%`, width: `${Math.max(1.5, (c.duration / len) * 100)}%`, background: t.color, opacity: t.mute || c.muted ? 0.4 : 0.92 }}
                      >
                        {c.name ?? t.name}
                      </span>
                    ))
                  ) : (
                    <span className="absolute inset-y-0 left-1 text-[7.5px] leading-[1.9] font-semibold tracking-wide text-fg-3 uppercase">{t.name}</span>
                  )}
                </div>
              </div>
            ))
          )}
        </motion.div>
        <span className="absolute right-2 bottom-2 rounded-md bg-black/60 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white/80 backdrop-blur-sm">
          {p.bpm} BPM{p.tracks.length > 9 ? ` · +${p.tracks.length - 9} tracks` : ''}
        </span>
      </div>
      <div className="flex items-center gap-3 px-3 pt-2.5 pb-3">
        <span className="grid size-9 shrink-0 grid-cols-2 gap-px overflow-hidden rounded-lg ring-1 ring-white/10">
          {[0, 1, 2, 3].map((i) => (
            <span key={i} style={{ background: p.tracks[i]?.color ?? 'var(--panel-hi)' }} />
          ))}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold tracking-tight">{p.name}</div>
          <div className="truncate text-[11.5px] text-fg-3">
            {date} · {p.tracks.length} {p.tracks.length === 1 ? 'track' : 'tracks'}
            {len > 0 && ` · ${clock(len)}`}
          </div>
        </div>
      </div>
    </Card>
  )
}
