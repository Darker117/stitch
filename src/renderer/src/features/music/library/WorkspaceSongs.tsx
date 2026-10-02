// The Create view's song list: "Workspaces › name ✏️" (switch workspace, rename in place) over the songs
// of the workspace Create files into.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ChevronRight, FolderOpen, LayoutGrid, Pencil, Plus, Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import { db, useCollection } from '@/stores/db'
import { EmptyState } from '@/components/ui/misc'
import { Popover, PopoverClose } from '@/components/ui/overlay'
import { openLibraryDialog } from './dialogs'
import { SongList } from './SongList'
import { useWorkspaces } from './workspaces'

export function WorkspaceSongs(): React.JSX.Element {
  const all = useCollection('songs')
  const { spaces, current, defaultId, select, songsIn } = useWorkspaces()
  const songs = useMemo(() => songsIn(all, current?.id ?? defaultId), [songsIn, all, current?.id, defaultId])
  return (
    <SongList
      songs={songs}
      listKey="create"
      workspaceId={current?.id}
      dropInto={{ workspaceId: current?.id }}
      inset="px-5 max-md:px-3"
      title={<Breadcrumb name={current?.name ?? 'My Workspace'} id={current?.id} spaces={spaces} counts={(id) => songsIn(all, id).filter((s) => !s.trashedAt).length} onPick={select} />}
      empty={<EmptyState icon={<Sparkles />} title="Your songs land here" body="Describe a song on the left and press Create — or drop audio files here to upload them." />}
    />
  )
}

function Breadcrumb({
  name,
  id,
  spaces,
  counts,
  onPick
}: {
  name: string
  id?: string
  spaces: { id: string; name: string; createdAt: number }[]
  counts: (id: string) => number
  onPick: (id: string) => void
}): React.JSX.Element {
  const navigate = useNavigate()
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(name)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => setText(name), [name])
  useEffect(() => {
    if (editing) input.current?.select()
  }, [editing])
  const save = (): void => {
    const v = text.trim()
    if (v && id && v !== name) void db.update('musicSpaces', id, (w) => ({ ...w, name: v, updatedAt: Date.now() }))
    else setText(name)
    setEditing(false)
  }
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-[15px] tracking-tight">
      <Popover
        align="start"
        className="w-[280px]"
        trigger={
          <button className="clay-ghost shrink-0 rounded-lg px-1.5 py-0.5 font-semibold text-fg">Workspaces</button>
        }
      >
        <div className="flex max-h-[360px] flex-col overflow-y-auto">
          <div className="label-caps px-2.5 pt-1.5 pb-1">Switch workspace</div>
          {[...spaces]
            .sort((a, b) => a.createdAt - b.createdAt)
            .map((w) => (
              <PopoverClose asChild key={w.id}>
                <button onClick={() => onPick(w.id)} className={cn('flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] transition-colors hover:bg-white/[0.07]', w.id === id && 'bg-white/[0.05]')}>
                  <FolderOpen className="size-3.5 shrink-0 text-fg-2" />
                  <span className="min-w-0 flex-1 truncate">{w.name}</span>
                  <span className="text-[11px] text-fg-3 tabular-nums">{counts(w.id)}</span>
                  {w.id === id && <Check className="size-3.5 text-accent" />}
                </button>
              </PopoverClose>
            ))}
          <div className="my-1 h-px bg-line" />
          <PopoverClose asChild>
            <button onClick={() => openLibraryDialog({ kind: 'new-workspace' }, onPick)} className="flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] transition-colors hover:bg-white/[0.07]">
              <Plus className="size-3.5 text-fg-2" />
              New workspace…
            </button>
          </PopoverClose>
          <PopoverClose asChild>
            <button onClick={() => navigate('/studio/music/library/workspaces')} className="flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] transition-colors hover:bg-white/[0.07]">
              <LayoutGrid className="size-3.5 text-fg-2" />
              All workspaces
            </button>
          </PopoverClose>
        </div>
      </Popover>
      <ChevronRight className="size-3.5 shrink-0 text-fg-3" />
      <AnimatePresence mode="wait" initial={false}>
        {editing ? (
          <motion.input
            key="edit"
            ref={input}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === 'Enter') save()
              if (e.key === 'Escape') {
                setText(name)
                setEditing(false)
              }
            }}
            className="milled-field h-7 min-w-0 max-w-[280px] flex-1 rounded-lg px-2 text-[15px] text-fg outline-none"
          />
        ) : (
          <motion.button
            key="name"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => id && setEditing(true)}
            className="clay-ghost group flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-fg-2 hover:text-fg"
            title={id ? 'Rename workspace' : undefined}
          >
            <span className="truncate">{name}</span>
            {id && (
              <motion.span whileHover={{ rotate: -12 }} transition={springSnappy}>
                <Pencil className="size-3.5 text-fg-3 group-hover:text-fg-2" />
              </motion.span>
            )}
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  )
}
