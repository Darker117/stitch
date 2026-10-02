// Song title and "Save to <workspace>" (Advanced), as one card like Suno's.
import { useEffect, useState } from 'react'
import { Check, Folder, Music, Plus } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useCollection } from '@/stores/db'
import { Input } from '@/components/ui/input'
import { Popover } from '@/components/ui/overlay'
import { useCreateDraft } from './draft'
import { createWorkspace } from '../engine/songs'

export function TitleAndSaveTo(): React.JSX.Element {
  const title = useCreateDraft((s) => s.draft.title ?? '')
  const set = useCreateDraft((s) => s.set)
  return (
    <div className="glass space-y-2 rounded-2xl p-2 shadow-[0_18px_40px_-28px_rgb(0_0_0/0.8),inset_0_1px_0_rgb(255_255_255/0.06)]">
      <label className="milled-field flex h-11 items-center gap-2.5 rounded-xl px-3">
        <Music className="size-3.5 shrink-0 text-fg-3" />
        <input value={title} onChange={(e) => set({ title: e.target.value || undefined })} placeholder="Song Title (Optional)" className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-fg-3" maxLength={120} />
      </label>
      <SaveTo />
    </div>
  )
}

export function SaveTo({ compact }: { compact?: boolean }): React.JSX.Element {
  const spaces = useCollection('musicSpaces')
  const workspaceId = useCreateDraft((s) => s.draft.workspaceId)
  const set = useCreateDraft((s) => s.set)
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const current = spaces.find((w) => w.id === workspaceId) ?? spaces[0]
  // Remember a workspace once there is one, so new songs land where the user looks.
  useEffect(() => {
    if (!workspaceId && spaces[0]) set({ workspaceId: spaces[0].id })
  }, [workspaceId, spaces, set])
  const add = async (): Promise<void> => {
    const ws = await createWorkspace(name || 'New workspace')
    set({ workspaceId: ws.id })
    setName('')
    setOpen(false)
  }
  return (
    <div className={cn('flex items-center gap-2.5', compact ? '' : 'h-12 px-3.5')}>
      {!compact && (
        <>
          <Folder className="size-3.5 shrink-0 fill-current text-fg-2" />
          <span className="flex-1 text-[13px] font-medium text-fg">Save to…</span>
        </>
      )}
      <Popover
        open={open}
        onOpenChange={setOpen}
        align="end"
        side="top"
        className="w-[260px] p-1.5"
        trigger={
          <button className="clay-btn h-8 max-w-[180px] truncate rounded-full px-3 text-[12px] font-semibold text-fg max-md:h-9">
            {current?.name ?? 'My Workspace'}
          </button>
        }
      >
        <div className="label-caps px-2 pt-1 pb-1">Workspaces</div>
        <div className="max-h-[240px] overflow-y-auto">
          {spaces.map((w) => (
            <button
              key={w.id}
              onClick={() => {
                set({ workspaceId: w.id })
                setOpen(false)
              }}
              className="flex h-8.5 w-full items-center gap-2 rounded-lg px-2 text-left text-[12.5px] transition-colors hover:bg-white/[0.07]"
            >
              <Folder className="size-3.5 text-fg-3" />
              <span className="min-w-0 flex-1 truncate">{w.name}</span>
              {current?.id === w.id && <Check className="size-3.5 text-accent" />}
            </button>
          ))}
          {!spaces.length && <div className="px-2 py-1.5 text-[12px] text-fg-3">“My Workspace” is made with your first song.</div>}
        </div>
        <div className="mt-1 flex items-center gap-1.5 border-t border-line pt-1.5">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="New workspace" className="h-8 flex-1 text-[12px]" onKeyDown={(e) => e.key === 'Enter' && void add()} />
          <button onClick={() => void add()} aria-label="Add workspace" className="clay-btn grid size-8 place-items-center rounded-lg text-fg">
            <Plus className="size-3.5" />
          </button>
        </div>
      </Popover>
    </div>
  )
}
