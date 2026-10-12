// The story's memory (side panel → Memory), laid out like the user's reference: Long-term and Short-term scenes
// (titled rows that fold open one at a time or all at once, latest or oldest first), where things stand at the top
// of Short-term, Relationships and the Goal. Every part can be edited, added or forgotten, and the foot says what's
// being remembered right now (`engine/memory-run.ts`). Edits go straight to the store (`editMemory`), so they never
// race the background writer.
import { useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArchiveRestore, Brain, ChevronDown, Copy, Ellipsis, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { Adventure, StoryMemory, StoryMemoryScene, StoryRelationship } from '@shared/types'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { Input, Textarea } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { Badge } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, Select } from '@/components/ui/overlay'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { db } from '@/stores/db'
import { toast } from '@/stores/toast'
import { inOrder, memoryOf, playerName, statusLive, unremembered } from '../engine/memory'
import { editMemory, rebuildMemory, rememberAll, stopRemembering, useMemoryWork } from '../engine/memory-run'

type Tab = 'long' | 'short' | 'people' | 'goal'

const fold = { initial: { height: 0, opacity: 0 }, animate: { height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }, exit: { height: 0, opacity: 0, overflow: 'hidden' }, transition: { duration: 0.24, ease } } as const

function copy(text: string): void {
  void navigator.clipboard
    .writeText(text)
    .then(() => toast.success('Copied'))
    .catch(() => toast.error('Couldn’t copy'))
}

/** A row's small round action (the reference's pencil / bin / ⋯). */
function RowAction({ label, onClick, children, danger }: { label: string; onClick?: () => void; children: ReactNode; danger?: boolean }): React.JSX.Element {
  return (
    <IconButton label={label} size="sm" onClick={onClick} className={cn('size-7.5 rounded-full border border-line max-md:size-9', danger && 'hover:text-danger')}>
      {children}
    </IconButton>
  )
}

function SceneEditor({ scene, onSave, onCancel }: { scene: Pick<StoryMemoryScene, 'title' | 'when' | 'text'>; onSave: (s: Pick<StoryMemoryScene, 'title' | 'when' | 'text'>) => void; onCancel: () => void }): React.JSX.Element {
  const [title, setTitle] = useState(scene.title)
  const [when, setWhen] = useState(scene.when ?? '')
  const [text, setText] = useState(scene.text)
  return (
    <div className="flex flex-col gap-2 pt-1">
      <div className="flex gap-2">
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" aria-label="Title" className="flex-1" autoFocus={!scene.title} />
        <Input value={when} onChange={(e) => setWhen(e.target.value)} placeholder="When (optional)" aria-label="When it happens" className="w-[128px]" />
      </div>
      <Textarea value={text} onChange={(e) => setText(e.target.value)} minRows={3} maxRows={12} placeholder="What happened…" aria-label="What happened" className="leading-relaxed" autoFocus={!!scene.title} />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!text.trim()} onClick={() => onSave({ title: title.trim() || when.trim() || text.trim().split(/\s+/).slice(0, 4).join(' '), when: when.trim() || undefined, text: text.trim() })}>
          Save
        </Button>
      </div>
    </div>
  )
}

function SceneRow({ scene, open, onToggle, advId }: { scene: StoryMemoryScene; open: boolean; onToggle: () => void; advId: string }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const save = (patch: Pick<StoryMemoryScene, 'title' | 'when' | 'text'>): void => {
    setEditing(false)
    void editMemory(advId, (m) => ({ ...m, scenes: m.scenes.map((s) => (s.id === scene.id ? { ...s, ...patch, ...(patch.when ? {} : { when: undefined }), byUser: true, updatedAt: Date.now() } : s)) }))
  }
  const forget = (): void => void editMemory(advId, (m) => ({ ...m, scenes: m.scenes.filter((s) => s.id !== scene.id) }))
  const move = (tier: StoryMemoryScene['tier']): void => void editMemory(advId, (m) => ({ ...m, scenes: m.scenes.map((s) => (s.id === scene.id ? { ...s, tier } : s)) }))
  return (
    <div className="border-b border-line last:border-b-0">
      <button onClick={onToggle} aria-expanded={open} className="flex w-full items-center gap-2 py-3 text-left max-md:py-3.5">
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-fg">{scene.title}</span>
        {scene.when && <span className="max-w-[45%] shrink-0 truncate rounded-full border border-line px-2 py-0.5 text-[10.5px] text-fg-3 tabular-nums">{scene.when}</span>}
        <ChevronDown className={cn('size-4 shrink-0 text-fg-3 transition-transform duration-200', open && 'rotate-180')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="body" {...fold} className="overflow-hidden">
            <div className="pb-3.5">
              {editing ? (
                <SceneEditor scene={scene} onSave={save} onCancel={() => setEditing(false)} />
              ) : (
                <>
                  <p className="text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg-2">{scene.text}</p>
                  <div className="mt-2.5 flex items-center gap-1.5">
                    <RowAction label="Edit" onClick={() => setEditing(true)}>
                      <Pencil className="size-3.5" />
                    </RowAction>
                    <RowAction label="Forget" onClick={forget} danger>
                      <Trash2 className="size-3.5" />
                    </RowAction>
                    <Menu
                      align="start"
                      trigger={
                        <span>
                          <RowAction label="More">
                            <Ellipsis className="size-3.5" />
                          </RowAction>
                        </span>
                      }
                    >
                      {scene.tier === 'short' ? (
                        <MenuItem icon={<ArchiveRestore />} onSelect={() => move('long')}>
                          Move to long-term
                        </MenuItem>
                      ) : (
                        scene.manual && (
                          <MenuItem icon={<ArchiveRestore />} onSelect={() => move('short')}>
                            Move to short-term
                          </MenuItem>
                        )
                      )}
                      <MenuItem icon={<Copy />} onSelect={() => copy(`${scene.title}${scene.when ? ` (${scene.when})` : ''}\n${scene.text}`)}>
                        Copy
                      </MenuItem>
                    </Menu>
                    {scene.byUser && <span className="ml-auto text-[10.5px] text-fg-3">{scene.manual ? 'Added by you' : 'Edited by you'}</span>}
                  </div>
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/** Where things stand (top of Short-term). */
function StatusBlock({ adv }: { adv: Adventure }): React.JSX.Element | null {
  const m = memoryOf(adv)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  if (!m.status?.text.trim() && !editing) return null
  const live = statusLive(m, adv.actions)
  const save = (): void => {
    setEditing(false)
    const t = text.trim()
    void editMemory(adv.id, (cur) => {
      if (!t) {
        const { status: _drop, ...rest } = cur
        return rest
      }
      const st = cur.status ?? { from: 0, upTo: Math.max(0, adv.actions.length - 1), sig: '' }
      return { ...cur, status: { ...st, text: t, updatedAt: Date.now(), byUser: true } }
    })
  }
  return (
    <div className="border-b border-line py-3">
      <div className="flex items-center gap-2">
        <span className="text-[13.5px] font-semibold text-fg">Status</span>
        {!live && !editing && (
          <Badge tone="warning" className="cursor-help" >
            <span title="The passages it was written from changed. It’s written again after the next turns.">Out of date</span>
          </Badge>
        )}
        {!editing && (
          <IconButton
            label="Edit status"
            size="sm"
            className="ml-auto max-md:size-9"
            onClick={() => {
              setText(m.status?.text ?? '')
              setEditing(true)
            }}
          >
            <Pencil className="size-3.5" />
          </IconButton>
        )}
      </div>
      {editing ? (
        <div className="mt-2 flex flex-col gap-2">
          <Textarea value={text} onChange={(e) => setText(e.target.value)} minRows={3} maxRows={10} aria-label="Status" className="leading-relaxed" autoFocus />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" onClick={save}>
              Save
            </Button>
          </div>
        </div>
      ) : (
        <p className={cn('mt-1 text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg-2', !live && 'opacity-60')}>{m.status?.text}</p>
      )}
    </div>
  )
}

function Scenes({ adv, tier }: { adv: Adventure; tier: StoryMemoryScene['tier'] }): React.JSX.Element {
  const m = memoryOf(adv)
  const [latest, setLatest] = useState(true)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [all, setAll] = useState(false)
  const [adding, setAdding] = useState(false)
  const list = inOrder(m.scenes.filter((s) => s.tier === tier))
  const shown = latest ? [...list].reverse() : list
  const isOpen = (id: string): boolean => all !== open.has(id)
  const toggle = (id: string): void =>
    setOpen((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const add = (s: Pick<StoryMemoryScene, 'title' | 'when' | 'text'>): void => {
    setAdding(false)
    const at = Math.max(0, adv.actions.length - 1)
    const now = Date.now()
    void editMemory(adv.id, (cur) => ({ ...cur, scenes: [...cur.scenes, { id: nanoid(8), ...s, from: at, upTo: at, sig: '', tier, manual: true, byUser: true, createdAt: now, updatedAt: now }] }))
  }
  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-end gap-1 pb-1">
        <Select
          size="sm"
          align="end"
          className="w-[104px]"
          value={latest ? 'latest' : 'oldest'}
          onChange={(v) => setLatest(v === 'latest')}
          options={[
            { value: 'latest', label: 'Latest' },
            { value: 'oldest', label: 'Oldest' }
          ]}
        />
        {list.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setAll((a) => !a)
              setOpen(new Set())
            }}
          >
            {all ? 'Fold all' : 'View all'}
          </Button>
        )}
        <IconButton label={tier === 'long' ? 'Add a long-term memory' : 'Add a short-term memory'} size="sm" onClick={() => setAdding(true)} className="max-md:size-9">
          <Plus className="size-4" />
        </IconButton>
      </div>
      <AnimatePresence initial={false}>
        {adding && (
          <motion.div key="add" {...fold} className="overflow-hidden">
            <div className="border-b border-line pb-3">
              <SceneEditor scene={{ title: '', text: '' }} onSave={add} onCancel={() => setAdding(false)} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {tier === 'short' && <StatusBlock adv={adv} />}
      {shown.map((s) => (
        <SceneRow key={s.id} scene={s} open={isOpen(s.id)} onToggle={() => toggle(s.id)} advId={adv.id} />
      ))}
      {!shown.length && !adding && (
        <p className="py-6 text-center text-[12px] leading-relaxed text-fg-3">
          {tier === 'long' ? 'Older scenes move here as newer ones are remembered.' : 'Every few turns, the scenes you’ve played are remembered here.'}
        </p>
      )}
    </div>
  )
}

function PersonEditor({ person, onSave, onCancel }: { person: Pick<StoryRelationship, 'name' | 'role' | 'text'>; onSave: (p: Pick<StoryRelationship, 'name' | 'role' | 'text'>) => void; onCancel: () => void }): React.JSX.Element {
  const [name, setName] = useState(person.name)
  const [role, setRole] = useState(person.role)
  const [text, setText] = useState(person.text)
  return (
    <div className="flex flex-col gap-2 py-2">
      <div className="flex gap-2">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Name" className="flex-1" autoFocus={!person.name} />
        <Input value={role} onChange={(e) => setRole(e.target.value)} placeholder="Role (Roommate…)" aria-label="Role" className="w-[140px]" />
      </div>
      <Textarea value={text} onChange={(e) => setText(e.target.value)} minRows={2} maxRows={8} placeholder="Who they are to the player and how things stand…" aria-label="About them" className="leading-relaxed" />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!name.trim()} onClick={() => onSave({ name: name.trim(), role: role.trim(), text: text.trim() })}>
          Save
        </Button>
      </div>
    </div>
  )
}

function People({ adv }: { adv: Adventure }): React.JSX.Element {
  const m = memoryOf(adv)
  const [editing, setEditing] = useState<string | null>(null)
  const save = (id: string | null, p: Pick<StoryRelationship, 'name' | 'role' | 'text'>): void => {
    setEditing(null)
    const now = Date.now()
    void editMemory(adv.id, (cur) => ({
      ...cur,
      relationships: id && id !== 'new' ? cur.relationships.map((r) => (r.id === id ? { ...r, ...p, byUser: true, updatedAt: now } : r)) : [...cur.relationships, { id: nanoid(8), ...p, byUser: true, updatedAt: now }]
    }))
  }
  const forget = (id: string): void => void editMemory(adv.id, (cur) => ({ ...cur, relationships: cur.relationships.filter((r) => r.id !== id) }))
  return (
    <div className="flex flex-col">
      <div className="flex justify-end pb-1">
        <IconButton label="Add someone" size="sm" onClick={() => setEditing('new')} className="max-md:size-9">
          <Plus className="size-4" />
        </IconButton>
      </div>
      <AnimatePresence initial={false}>
        {editing === 'new' && (
          <motion.div key="add" {...fold} className="overflow-hidden border-b border-line">
            <PersonEditor person={{ name: '', role: '', text: '' }} onSave={(p) => save('new', p)} onCancel={() => setEditing(null)} />
          </motion.div>
        )}
      </AnimatePresence>
      {m.relationships.map((r) =>
        editing === r.id ? (
          <div key={r.id} className="border-b border-line last:border-b-0">
            <PersonEditor person={r} onSave={(p) => save(r.id, p)} onCancel={() => setEditing(null)} />
          </div>
        ) : (
          <div key={r.id} className="group/p border-b border-line py-3 last:border-b-0">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-fg">
                {r.name}
                {r.role && <span className="font-normal text-fg-2"> ({r.role})</span>}
              </span>
              <span className="flex gap-1 opacity-0 transition-opacity group-hover/p:opacity-100 focus-within:opacity-100 max-md:opacity-100">
                <IconButton label={`Edit ${r.name}`} size="sm" onClick={() => setEditing(r.id)} className="max-md:size-9">
                  <Pencil className="size-3.5" />
                </IconButton>
                <IconButton label={`Forget ${r.name}`} size="sm" onClick={() => forget(r.id)} className="hover:text-danger max-md:size-9">
                  <Trash2 className="size-3.5" />
                </IconButton>
              </span>
            </div>
            {r.text && <p className="mt-1 text-[12.5px] leading-relaxed text-fg-2">{r.text}</p>}
          </div>
        )
      )}
      {!m.relationships.length && editing !== 'new' && <p className="py-6 text-center text-[12px] leading-relaxed text-fg-3">The people who matter to {playerName(adv.player.name)} show up here as the story brings them in.</p>}
    </div>
  )
}

function Goal({ adv }: { adv: Adventure }): React.JSX.Element {
  const goal = memoryOf(adv).goal
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const save = (): void => {
    setEditing(false)
    const t = text.trim()
    void editMemory(adv.id, (cur) => {
      const { goal: _drop, ...rest } = cur
      return t ? { ...rest, goal: { text: t, updatedAt: Date.now(), byUser: true } } : rest
    })
  }
  const start = (): void => {
    setText(goal?.text ?? '')
    setEditing(true)
  }
  if (editing) {
    return (
      <div className="flex flex-col gap-2 pt-1">
        <Textarea value={text} onChange={(e) => setText(e.target.value)} minRows={2} maxRows={8} placeholder={`What ${playerName(adv.player.name)} is working towards…`} aria-label="Goal" className="leading-relaxed" autoFocus />
        <p className="text-[11px] leading-snug text-fg-3">A goal you write stays as it is; leave it empty to let the story set it.</p>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" onClick={save}>
            Save
          </Button>
        </div>
      </div>
    )
  }
  if (!goal?.text.trim()) {
    return (
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        <p className="text-[12px] leading-relaxed text-fg-3">No goal yet. It’s set once the story makes clear what {playerName(adv.player.name)} is after, or write one.</p>
        <Button size="sm" variant="glass" icon={<Pencil className="size-3.5" />} onClick={start}>
          Write a goal
        </Button>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2 pt-1">
      <p className="text-[13px] leading-relaxed text-fg-2">{goal.text}</p>
      <div className="flex items-center gap-1.5">
        <RowAction label="Edit goal" onClick={start}>
          <Pencil className="size-3.5" />
        </RowAction>
        {goal.byUser && (
          <>
            <span className="text-[10.5px] text-fg-3">Set by you</span>
            <Button size="xs" variant="ghost" className="ml-auto" onClick={() => void editMemory(adv.id, (cur) => ({ ...cur, goal: { ...goal, byUser: false } }))}>
              Let the story change it
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

/** The foot: what's being remembered, what's waiting, or that memory is off. */
function MemoryFoot({ adv, onEnable }: { adv: Adventure; onEnable: () => void }): React.JSX.Element {
  const work = useMemoryWork((s) => s.work[adv.id])
  const error = useMemoryWork((s) => s.error[adv.id])
  const m = memoryOf(adv)
  const waiting = unremembered(adv.actions, m.scenes)
  const [ask, setAsk] = useState(false)
  if (!adv.settings.memoryBank) {
    return (
      <div className="flex items-center gap-3 rounded-2xl border border-line bg-white/[0.03] p-3">
        <Brain className="size-4 shrink-0 text-fg-3" />
        <span className="flex-1 text-[12px] leading-snug text-fg-2">Memory is off for this story: nothing new is remembered, and the AI doesn’t read it.</span>
        <Button size="sm" variant="primary" onClick={onEnable}>
          Turn on
        </Button>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-9 items-center gap-2.5 rounded-2xl border border-line bg-white/[0.03] px-3 py-2">
        {work ? (
          <>
            <Loader size={16} />
            <span className="flex-1 text-[12px] leading-snug text-fg-2">
              Remembering passages {(work.from ?? 0) + 1}–{(work.upTo ?? 0) + 1}
              {work.kind === 'all' && work.left > 0 ? ` · ${work.left} to go` : ''}
            </span>
            {work.kind === 'all' && (
              <Button size="xs" variant="ghost" onClick={() => stopRemembering(adv.id)}>
                Stop
              </Button>
            )}
          </>
        ) : waiting > 0 ? (
          <>
            <Brain className="size-4 shrink-0 text-fg-3" />
            <span className="flex-1 text-[12px] leading-snug text-fg-2">
              {waiting} passage{waiting === 1 ? '' : 's'} not remembered yet
            </span>
            <Button size="xs" variant="glass" onClick={() => void rememberAll(adv.id)}>
              Remember now
            </Button>
          </>
        ) : (
          <>
            <Brain className="size-4 shrink-0 text-fg-3" />
            <span className="flex-1 text-[12px] leading-snug text-fg-3">{m.scenes.length ? 'Up to date. The newest turns are remembered after a few more.' : 'Scenes are remembered after a few turns.'}</span>
          </>
        )}
        <Menu
          align="end"
          trigger={
            <span>
              <IconButton label="Memory options" size="sm" className="max-md:size-9">
                <Ellipsis className="size-4" />
              </IconButton>
            </span>
          }
        >
          <MenuItem icon={<RefreshCw />} disabled={!!work || adv.actions.length < 2} onSelect={() => setAsk(true)}>
            Remember the whole story again…
          </MenuItem>
        </Menu>
      </div>
      {error && <p className="px-1 text-[11.5px] leading-snug text-danger">{error}</p>}
      <Dialog
        open={ask}
        onOpenChange={setAsk}
        title="Remember the whole story again?"
        width={440}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsk(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setAsk(false)
                void rebuildMemory(adv.id)
              }}
            >
              Remember again
            </Button>
          </>
        }
      >
        <p className="px-5 py-4 text-[12.5px] leading-relaxed text-fg-2">The story model reads every passage again and writes the scenes, status, relationships and goal from scratch. What you wrote or edited yourself stays. On a long story this takes a while; it stops when you play a turn.</p>
      </Dialog>
    </div>
  )
}

export function MemoryPanel({ adv, onEnable }: { adv: Adventure; onEnable: () => void }): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('short')
  const m: StoryMemory = memoryOf(adv)
  const long = m.scenes.filter((s) => s.tier === 'long').length
  const short = m.scenes.filter((s) => s.tier === 'short').length
  return (
    <div className="flex flex-col gap-3">
      <Segmented
        size="sm"
        className="w-full [&>button]:flex-auto [&>button]:justify-center [&>button]:px-1.5 [&>button]:whitespace-nowrap"
        value={tab}
        onChange={setTab}
        items={[
          { value: 'long', label: 'Long-term', count: long },
          { value: 'short', label: 'Short-term', count: short },
          { value: 'people', label: 'Relationships', count: m.relationships.length || undefined },
          { value: 'goal', label: 'Goal' }
        ]}
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={tab} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.2, ease }}>
          {tab === 'long' && <Scenes adv={adv} tier="long" />}
          {tab === 'short' && <Scenes adv={adv} tier="short" />}
          {tab === 'people' && <People adv={adv} />}
          {tab === 'goal' && <Goal adv={adv} />}
        </motion.div>
      </AnimatePresence>
      <MemoryFoot adv={adv} onEnable={onEnable} />
      {adv.memories.length > 0 && <OlderFacts adv={adv} />}
    </div>
  )
}

/** The older memory bank's facts (stories from before the scene memory): still read, no longer written. */
function OlderFacts({ adv }: { adv: Adventure }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-2xl border border-line bg-white/[0.02] px-3">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-2 py-2.5 text-left">
        <span className="flex-1 text-[12px] font-semibold text-fg-2">Older facts</span>
        <Badge>{adv.memories.length}</Badge>
        <ChevronDown className={cn('size-4 text-fg-3 transition-transform duration-200', open && 'rotate-180')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="facts" {...fold} className="overflow-hidden">
            <p className="pb-2 text-[11px] leading-snug text-fg-3">From the memory bank this story had before. The AI still reads the ones that come up.</p>
            <div className="flex flex-col gap-1.5 pb-3">
              {[...adv.memories].reverse().map((f) => (
                <div key={f.id} className="group/f flex items-start gap-2 rounded-lg bg-white/[0.03] px-2.5 py-2 text-[12px] leading-snug text-fg-2">
                  <span className="mt-1.5 size-1 shrink-0 rounded-full bg-accent" />
                  <span className="flex-1">{f.text}</span>
                  <button
                    onClick={() => void editFacts(adv.id, f.id)}
                    aria-label="Forget"
                    className="text-fg-3 opacity-0 transition group-hover/f:opacity-100 hover:text-danger max-md:-m-2 max-md:grid max-md:size-8 max-md:shrink-0 max-md:place-items-center max-md:opacity-100"
                  >
                    <Trash2 className="size-3 max-md:size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function editFacts(advId: string, forget: string): Promise<unknown> {
  return db.update('adventures', advId, (cur) => ({ ...cur, memories: cur.memories.filter((x) => x.id !== forget) }))
}
