// New workspace: a fresh folder under Documents\Stitch Workspaces, or a folder the user already has.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { FolderOpen, FolderPlus } from 'lucide-react'
import type { Workspace } from '@shared/agents'
import { errorText, invoke } from '@/lib/api'
import { ease } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { Field } from '@/components/ui/misc'
import { Dialog, Select } from '@/components/ui/overlay'
import { useAgentList } from '@/stores/agents'
import { toast } from '@/stores/toast'

export function NewWorkspaceDialog({
  open,
  onClose,
  onCreated,
  mode: startMode = 'new'
}: {
  open: boolean
  onClose: () => void
  onCreated: (w: Workspace) => void
  /** Which kind it opens on (the composer's “Add a folder you have” opens on existing). */
  mode?: 'new' | 'existing'
}): React.JSX.Element {
  const agents = useAgentList()
  const [mode, setMode] = useState<'new' | 'existing'>('new')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [path, setPath] = useState('')
  const [agentId, setAgentId] = useState('coder')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    setMode(startMode)
    setName('')
    setDescription('')
    setPath('')
    setAgentId('coder')
  }, [open, startMode])

  const pick = async (): Promise<void> => {
    const p = await invoke('sys:pickFolder', { title: 'Choose the workspace folder' }).catch(() => null)
    if (!p) return
    setPath(p)
    if (!name.trim()) setName(p.split(/[\\/]/).filter(Boolean).pop() ?? '')
  }

  const create = async (): Promise<void> => {
    if (mode === 'existing' && !path) return toast.error('Choose a folder first')
    if (mode === 'new' && !name.trim()) return toast.error('Give the workspace a name')
    setBusy(true)
    try {
      const w = await invoke('agents:newWorkspace', {
        name: name.trim(),
        ...(mode === 'existing' ? { path } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        agentId
      })
      onCreated(w)
      onClose()
    } catch (err) {
      toast.error('Couldn’t make the workspace', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="New workspace"
      description="A folder agents work in — code, documents, anything."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} className="max-md:h-11 max-md:flex-1">
            Cancel
          </Button>
          <Button variant="primary" loading={busy} icon={<FolderPlus className="size-3.5" />} onClick={() => void create()} className="max-md:h-11 max-md:flex-[2]">
            Create workspace
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <Segmented
          value={mode}
          onChange={setMode}
          className="self-start max-md:self-stretch max-md:[&>button]:flex-1 max-md:[&>button]:justify-center"
          items={[
            { value: 'new', label: 'New folder', icon: <FolderPlus /> },
            { value: 'existing', label: 'A folder I have', icon: <FolderOpen /> }
          ]}
        />
        <AnimatePresence mode="wait" initial={false}>
          {mode === 'existing' ? (
            <motion.div key="existing" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }}>
              <Field label="Folder" help="Agents work in it as it is — Stitch never moves or deletes it.">
                <div className="flex items-center gap-2">
                  <div className="milled-field flex h-9 min-w-0 flex-1 items-center rounded-[10px] border px-3 font-mono text-[12px] text-fg-2">
                    <span className="truncate">{path || <span className="font-sans text-fg-3">No folder chosen</span>}</span>
                  </div>
                  <Button variant="secondary" icon={<FolderOpen className="size-3.5" />} onClick={() => void pick()}>
                    Choose…
                  </Button>
                </div>
              </Field>
            </motion.div>
          ) : (
            <motion.p key="new" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="text-[12px] leading-snug text-fg-3">
              Stitch makes the folder under <span className="font-mono text-[11.5px] text-fg-2">Documents\Stitch Workspaces\{name.trim() || '…'}</span>.
            </motion.p>
          )}
        </AnimatePresence>
        <Field label="Name">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Portfolio site" onKeyDown={(e) => e.key === 'Enter' && void create()} />
        </Field>
        <Field label="What it’s for" help="Optional — agents read it when they start in this workspace.">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Astro site for my renders, deployed to GitHub Pages" />
        </Field>
        <Field label="Agent for new sessions">
          <Select value={agentId} onChange={setAgentId} options={agents.map((a) => ({ value: a.id, label: a.name, hint: a.description }))} />
        </Field>
      </div>
    </Dialog>
  )
}
