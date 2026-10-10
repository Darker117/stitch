// The ComfyUI page (`/comfyui`, and the Characters page's ComfyUI tab): the real ComfyUI of a ComfyUI Stitch runs, with
// Stitch's own bar over it — which ComfyUI, the workflows saved into Stitch (open one on the canvas, open it in Generate,
// delete it), Save to Stitch, and the Workflow Builder: an agent that builds and fixes workflows on this canvas. Saved
// workflows become models for every picker of their kind (`comfy/saved-workflows.ts`). Phones get the saved list only:
// the canvas lives on the PC.
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, Check, ChevronDown, FolderOpen, ImageIcon, Maximize2, PanelRightClose, Save, Sparkles, Trash2, Workflow } from 'lucide-react'
import { workflowRecipeId, type ComfyWorkflowDoc } from '@shared/comfy-workflows'
import { errorText, invoke } from '@/lib/api'
import { ease } from '@/lib/motion'
import { isPhone } from '@/lib/platform'
import { cn, timeAgo } from '@/lib/utils'
import { Page } from '@/components/shell/page'
import { Button, IconButton } from '@/components/ui/button'
import { Badge, EmptyState, StatusDot } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { usePopouts } from '@/components/shell/popouts'
import { useGenerateForm } from '@/features/generate/form'
import { ChatMenu, ChatPane, type PaneIntro } from '@/features/system/SystemWindow'
import { db, useCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { ComfyCanvas, useCanvasInstance } from './ComfyCanvas'
import { MAKES, SaveWorkflowDialog } from './SaveWorkflow'
import { useComfyPage } from './store'

export function ComfyPage(): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <Page scroll={false} className="flex flex-col">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-[color-mix(in_oklab,var(--panel-solid)_75%,transparent)] px-4 backdrop-blur-xl max-md:px-2">
        <IconButton label="Back" className="max-md:size-10" onClick={() => navigate(-1)}>
          <ArrowLeft className="size-4" />
        </IconButton>
        <span className="clay glow-accent grid size-8 shrink-0 place-items-center rounded-lg max-md:hidden">
          <Workflow className="size-4" />
        </span>
        <div className="mr-2 min-w-0">
          <div className="truncate text-[15px] font-semibold tracking-tight">ComfyUI</div>
          <div className="truncate text-[11.5px] text-fg-3 max-md:hidden">Build workflows — save them into Stitch to use anywhere</div>
        </div>
        {!isPhone && <Toolbar />}
      </div>
      {isPhone ? <PhoneWorkflows /> : <Workspace docked className="min-h-0 flex-1" />}
    </Page>
  )
}

/** The ComfyUI tab inside another page (Characters): the same canvas and bar in a framed box. */
export function ComfyTab(): React.JSX.Element {
  const navigate = useNavigate()
  if (isPhone) return <PhoneWorkflows />
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[12.5px] text-fg-3">Your ComfyUI, right here: build a workflow (or have the Workflow Builder make one), save it into Stitch and pick it anywhere — characters’ portraits and sheets, story pictures, Generate.</p>
        <Toolbar />
        <IconButton label="Open full page" onClick={() => navigate('/comfyui')}>
          <Maximize2 className="size-4" />
        </IconButton>
      </div>
      {/* Ends above the window's bottom edge, where the queue's card rests. */}
      <Workspace className="h-[calc(100vh-380px)] min-h-[440px] overflow-hidden rounded-2xl border border-line" />
    </div>
  )
}

const BUILDER_W = 400

function Workspace({ className, docked }: { className?: string; docked?: boolean }): React.JSX.Element {
  const builder = useComfyPage((s) => s.builder)
  // Full page: the panel meets the window's right edge, so the queue and Now Playing move left of it, and above
  // ComfyUI's own toolbar at the canvas's bottom.
  useEffect(() => {
    if (!docked) return
    usePopouts.setState({ right: builder ? BUILDER_W : 0, lift: 56 })
    return () => usePopouts.setState({ right: 0, lift: 0 })
  }, [builder, docked])
  return (
    <div className={cn('flex', className)}>
      <ComfyCanvas className="min-w-0 flex-1" />
      <AnimatePresence initial={false}>
        {builder && (
          <motion.aside
            key="builder"
            initial={{ x: 32, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 32, opacity: 0 }}
            transition={{ duration: 0.32, ease }}
            style={{ width: BUILDER_W }}
            className="glass-strong relative flex shrink-0 flex-col overflow-hidden border-l border-line"
          >
            <Builder />
          </motion.aside>
        )}
      </AnimatePresence>
    </div>
  )
}

/** The bar's controls: which ComfyUI, saved workflows, Save to Stitch, the Workflow Builder. */
function Toolbar(): React.JSX.Element {
  const { list, chosen } = useCanvasInstance()
  const builder = useComfyPage((s) => s.builder)
  const set = useComfyPage((s) => s.set)
  const [saving, setSaving] = useState(false)
  return (
    <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
      {list.length > 1 && (
        <Menu
          align="end"
          trigger={
            <button type="button" className="clay-btn flex h-8 max-w-[220px] items-center gap-2 rounded-full px-3 text-[12px] text-fg-2 hover:text-fg">
              <StatusDot state={chosen?.online ? 'online' : chosen?.processState === 'starting' ? 'busy' : 'offline'} />
              <span className="truncate">{chosen?.name ?? 'ComfyUI'}</span>
              <ChevronDown className="size-3 shrink-0 text-fg-3" />
            </button>
          }
        >
          <MenuLabel>Show the canvas of</MenuLabel>
          {list.map((c) => (
            <MenuItem key={c.connectorId} icon={c.connectorId === chosen?.connectorId ? <Check /> : <Workflow />} onSelect={() => set({ connectorId: c.connectorId })} description={[c.gpu, c.node ? c.node.name : c.managed ? 'Started by Stitch' : 'Started elsewhere', c.online ? 'running' : c.processState].filter(Boolean).join(' · ')}>
              {c.name}
            </MenuItem>
          ))}
        </Menu>
      )}
      <SavedMenu connectorId={chosen?.online ? chosen.connectorId : undefined} />
      <Button variant="secondary" size="sm" icon={<Save className="size-3.5" />} disabled={!chosen?.online} onClick={() => setSaving(true)}>
        Save to Stitch
      </Button>
      <Button variant={builder ? 'primary' : 'secondary'} size="sm" icon={builder ? <PanelRightClose className="size-3.5" /> : <Sparkles className="size-3.5" />} onClick={() => set({ builder: !builder })}>
        {builder ? 'Hide builder' : 'Build with AI'}
      </Button>
      <SaveWorkflowDialog open={saving} onOpenChange={setSaving} connectorId={chosen?.connectorId} />
    </div>
  )
}

/** Workflows saved into Stitch: open one on the canvas, open it in Generate, delete it. */
function SavedMenu({ connectorId }: { connectorId?: string }): React.JSX.Element {
  const saved = useCollection('comfyWorkflows')
  const recipes = useGen((s) => s.recipes)
  const navigate = useNavigate()
  const [deleting, setDeleting] = useState<ComfyWorkflowDoc | null>(null)
  const list = [...saved].sort((a, b) => b.updatedAt - a.updatedAt)
  const open = async (w: ComfyWorkflowDoc): Promise<void> => {
    if (!connectorId) return void toast.info('Start ComfyUI first', 'The canvas opens a saved workflow once ComfyUI is running.')
    try {
      await invoke('comfy:canvasLoad', connectorId, { ui: w.ui, graph: w.graph, name: w.name })
    } catch (err) {
      toast.error('Couldn’t open it', errorText(err))
    }
  }
  return (
    <>
      <Menu
        align="end"
        trigger={
          <Button variant="ghost" size="sm" icon={<FolderOpen className="size-3.5" />}>
            My workflows{list.length ? ` · ${list.length}` : ''}
          </Button>
        }
      >
        {list.length === 0 && <div className="max-w-[260px] px-2.5 py-2 text-[12px] text-fg-3">Nothing saved yet. Build a workflow on the canvas, then Save to Stitch.</div>}
        {list.length > 0 && <MenuLabel>Open on the canvas</MenuLabel>}
        {list.slice(0, 14).map((w) => {
          const r = recipes.find((x) => x.id === workflowRecipeId(w.id))
          return (
            <MenuItem key={w.id} icon={<Workflow />} onSelect={() => void open(w)} disabled={!connectorId} description={`${MAKES[`${w.kind}:${w.mode}`] ?? w.kind} · ${timeAgo(w.updatedAt)}${r && !r.available ? ` · needs ${r.missing?.slice(0, 2).join(', ')}` : ''}`}>
              {w.name}
            </MenuItem>
          )
        })}
        {list.length > 0 && <MenuSeparator />}
        {list.slice(0, 6).map((w) => (
          <MenuItem
            key={`gen-${w.id}`}
            icon={<ImageIcon />}
            onSelect={() => {
              useGenerateForm.getState().set((f) => ({ recipe: { ...f.recipe, [w.kind]: workflowRecipeId(w.id) } }))
              navigate(`/generate/${w.kind}`)
            }}
          >
            Open “{w.name}” in Generate
          </MenuItem>
        ))}
        {list.length > 0 && <MenuSeparator />}
        {list.slice(0, 6).map((w) => (
          <MenuItem key={`del-${w.id}`} icon={<Trash2 />} danger onSelect={() => setDeleting(w)}>
            Delete “{w.name}”…
          </MenuItem>
        ))}
      </Menu>
      <Dialog
        open={!!deleting}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={`Delete “${deleting?.name}”?`}
        description="It goes from Stitch’s model lists; what it made stays in your library. Anything set to use it goes back to Automatic. (Restore points keep a copy.)"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>
              Keep it
            </Button>
            <Button
              variant="danger"
              icon={<Trash2 className="size-3.5" />}
              onClick={() => {
                if (deleting) void db.remove('comfyWorkflows', deleting.id)
                setDeleting(null)
              }}
            >
              Delete
            </Button>
          </>
        }
      >
        {null}
      </Dialog>
    </>
  )
}

const BUILDER_INTRO: PaneIntro = {
  title: 'What should the workflow do?',
  body: 'Describe the picture, clip or sound you’re after. I read the nodes and models your ComfyUI really has, build the workflow on this canvas (or fix the one that’s there), test it, and save it into Stitch — so you can pick it for characters, story pictures, covers or Generate.',
  icon: <Workflow />,
  seed: 'workflow-builder',
  starts: ['An anime text-to-image workflow with a hires fix', 'Turn this into image to image', 'Why won’t this workflow run?', 'Save this for my story pictures'],
  placeholder: 'Describe the workflow you want…'
}

/** The Workflow Builder: the built-in `workflows` agent, which sees and edits this canvas. */
function Builder(): React.JSX.Element {
  const chatId = useComfyPage((s) => s.chatId)
  const set = useComfyPage((s) => s.set)
  const chat = useDoc('chats', chatId)
  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line pr-2 pl-3">
        <span className="clay glow-accent grid size-7 shrink-0 place-items-center rounded-lg">
          <Sparkles className="size-3.5" />
        </span>
        <ChatMenu chat={chat} agentId="workflows" title="Workflow Builder" onPick={(id) => set({ chatId: id })} />
        <div className="flex-1" />
        <IconButton label="Hide the builder" size="sm" onClick={() => set({ builder: false })}>
          <PanelRightClose className="size-4" />
        </IconButton>
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <ChatPane chat={chat} onChat={(id) => set({ chatId: id })} agentId="workflows" agentName="the Workflow Builder" intro={BUILDER_INTRO} />
      </div>
    </>
  )
}

/** Phones: the canvas is the PC's; the saved workflows work here too. */
function PhoneWorkflows(): React.JSX.Element {
  const saved = useCollection('comfyWorkflows')
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10">
      <EmptyState icon={<Workflow />} title="ComfyUI opens on the PC" body="Build workflows in Stitch on your PC. The ones you save work here too — pick them in Generate and in a story’s settings." />
      <div className="mt-4 flex flex-col gap-2">
        {saved.map((w) => (
          <div key={w.id} className="glass flex items-center gap-3 rounded-2xl border border-line px-3.5 py-3">
            <Workflow className="size-4 shrink-0 text-fg-2" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium text-fg">{w.name}</div>
              <div className="truncate text-[11.5px] text-fg-3">{MAKES[`${w.kind}:${w.mode}`] ?? w.kind}</div>
            </div>
            <Badge>{w.kind}</Badge>
          </div>
        ))}
      </div>
    </div>
  )
}
