// Settings → Memory: what Stitch remembers about you in every chat (ChatGPT-style memory, `@shared/user-memory`) —
// switch it on or off, let new chats know your other recent conversations, and see, add, edit or delete each memory
// (deleted ones go to the Trash). With Stitch's mind on, its own memories — its life story — live on the Mind page.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { useNavigate } from 'react-router'
import { BookMarked, Brain, Pencil, Plus, Trash2 } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { UserMemory } from '@shared/types'
import { sameAs } from '@shared/user-memory'
import { spring } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { SwitchRow } from '@/components/ui/controls'
import { SearchField, Textarea } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { EmptyState, SectionTitle } from '@/components/ui/misc'
import { db, useCollection } from '@/stores/db'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

const day = (t: number): string => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })

export function MemorySettings(): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const navigate = useNavigate()
  const all = useCollection('userMemories')
  const [q, setQ] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [adding, setAdding] = useState(false)
  const [fresh, setFresh] = useState('')
  const [clearing, setClearing] = useState(false)
  const on = settings.memory?.enabled !== false
  const mind = !!settings.mind?.enabled
  const list = useMemo(() => {
    const needle = q.toLowerCase().trim()
    return [...all].filter((m) => !needle || m.text.toLowerCase().includes(needle)).sort((a, b) => b.updatedAt - a.updatedAt)
  }, [all, q])

  const save = async (m: UserMemory): Promise<void> => {
    const text = draft.replace(/\s+/g, ' ').trim()
    if (!text) return
    await db.patch('userMemories', m.id, { text, updatedAt: Date.now() })
    setEditing(null)
  }
  const add = async (): Promise<void> => {
    const text = fresh.replace(/\s+/g, ' ').trim()
    if (!text) return
    const now = Date.now()
    const same = sameAs(all, text)
    if (same) await db.patch('userMemories', same.id, { text, updatedAt: now })
    else await db.put('userMemories', { id: nanoid(10), text, by: 'you', createdAt: now, updatedAt: now })
    setFresh('')
    setAdding(false)
    toast.success(same ? 'Memory updated' : 'Stitch will remember that')
  }
  const forgetAll = async (): Promise<void> => {
    for (const m of all) await db.remove('userMemories', m.id)
    setClearing(false)
    toast.success('Memories moved to the Trash', 'You can restore them from the Trash for 30 days.')
  }

  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <SectionTitle icon={<BookMarked />}>Memory</SectionTitle>
        <p className="text-[12.5px] text-fg-2">Stitch can remember things about you across every chat — what you’re working on, the people in your life, how you like things done. It saves them as you talk (you’ll see “Saved to memory”), and you can add, change or delete any of them here.</p>
        <SwitchRow label="Remember things about me" help="Saved memories go with every chat, and Stitch may save new ones. Off: nothing is used or saved (the list stays)." checked={on} onChange={(v) => void update({ memory: { ...settings.memory, enabled: v } })} />
        <SwitchRow
          label="Use my other chats"
          help="A new chat starts knowing your other recent conversations, and Stitch can look back at any of them when it helps."
          checked={settings.memory?.pastChats !== false}
          onChange={(v) => void update({ memory: { ...settings.memory, pastChats: v } })}
        />
        {mind && (
          <div className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.02] p-3 text-[12px] text-fg-2">
            <Brain className="size-4 shrink-0 text-fg-3" />
            <span className="flex-1">Stitch’s mind is on: on top of these, it has memories of its own — its whole life with you — and keeps what you save here on purpose.</span>
            <Button size="sm" variant="ghost" onClick={() => navigate('/mind')}>
              Its memories
            </Button>
          </div>
        )}
      </div>

      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <SearchField value={q} onChange={setQ} placeholder="Search memories" className="max-w-sm flex-1" />
          <Button size="sm" variant="secondary" icon={<Plus />} onClick={() => setAdding((a) => !a)}>
            Add a memory
          </Button>
          {all.length > 0 && (
            <Button size="sm" variant="ghost" icon={<Trash2 />} onClick={() => setClearing(true)}>
              Delete all
            </Button>
          )}
        </div>
        <AnimatePresence initial={false}>
          {adding && (
            <motion.div key="add" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto', transitionEnd: { overflow: 'visible' } }} exit={{ opacity: 0, height: 0 }} className="overflow-hidden">
              <div className="flex flex-col gap-2 pt-1">
                <Textarea value={fresh} onChange={(e) => setFresh(e.target.value)} rows={2} placeholder="Something Stitch should remember — “I’m vegetarian”, “my sister is called Mia”…" autoFocus />
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="primary" disabled={!fresh.trim()} onClick={() => void add()}>
                    Remember
                  </Button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        {!list.length ? (
          <EmptyState icon={<BookMarked />} title={q ? 'No memory like that' : 'Nothing remembered yet'} body={q ? 'Try other words.' : 'Tell Stitch about yourself in a chat, or add something here.'} />
        ) : (
          <ul className="flex flex-col gap-2">
            {list.map((m) => (
              <motion.li key={m.id} layout transition={spring} className="glass flex flex-col gap-2 rounded-xl border border-line p-3">
                {editing === m.id ? (
                  <div className="flex flex-col gap-2">
                    <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={2} autoFocus />
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                      <Button size="sm" variant="primary" onClick={() => void save(m)}>
                        Save
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start gap-3">
                    <p className="flex-1 text-[13px] leading-relaxed text-fg">{m.text}</p>
                    <IconButton label="Edit memory" size="sm" onClick={() => (setEditing(m.id), setDraft(m.text))}>
                      <Pencil />
                    </IconButton>
                    <IconButton label="Delete memory" size="sm" onClick={() => void db.remove('userMemories', m.id)}>
                      <Trash2 />
                    </IconButton>
                  </div>
                )}
                <span className="text-[11px] text-fg-3">
                  {m.by === 'you' ? 'Added by you' : 'Saved by Stitch'} · {day(m.updatedAt)}
                </span>
              </motion.li>
            ))}
          </ul>
        )}
      </div>

      <Dialog open={clearing} onOpenChange={setClearing} title="Delete every memory?" description="Stitch forgets all of them in every chat. They wait in the Trash for 30 days in case you change your mind.">
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setClearing(false)}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => void forgetAll()}>
            Delete all
          </Button>
        </div>
      </Dialog>
    </div>
  )
}
