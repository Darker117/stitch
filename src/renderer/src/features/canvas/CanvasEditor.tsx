// The Infinite Canvas editor (Loova's, in Stitch's look): React Flow with the canvas's nodes and connections, the
// project menu + title top-left, the Agent top-right (its panel on the right), the creation toolbar at the bottom
// (+ Add Node / Add Resource, Select / Hand, Generation History, appearance, shortcuts), Asset library / Minimap /
// connections / zoom bottom-left, double-click or right-click to create, drop a connection on empty canvas for a
// connected node, drag or paste media in, and Loova's shortcuts.
import {
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useReactFlow,
  useViewport,
  type FinalConnectionState,
  type Viewport
} from '@xyflow/react'
import '@xyflow/react/dist/base.css'
import { AnimatePresence, motion } from 'motion/react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import {
  Bot,
  Check,
  ChevronDown,
  Clock,
  Copy,
  FileText,
  Film,
  Group,
  Hand,
  Home,
  Image as ImageIcon,
  Keyboard,
  LayoutGrid,
  Library,
  Link2,
  Map as MapIcon,
  MousePointer2,
  Music,
  Palette,
  Plus,
  Spline,
  Trash2,
  Type,
  Upload,
  UserRound,
  Video
} from 'lucide-react'
import type { CanvasNodeData, CanvasNodeType } from '@shared/canvas'
import { nodeSize } from '@shared/canvas'
import type { Asset, ID } from '@shared/types'
import { ACCEPT, importFiles, pickAndImport } from '@/components/media'
import { invoke } from '@/lib/api'
import { Kbd } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuLabel, MenuSeparator, PointMenu, Tooltip } from '@/components/ui/overlay'
import { usePopouts } from '@/components/shell/popouts'
import { cn } from '@/lib/utils'
import { isPhone } from '@/lib/platform'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { AgentPanel } from './agent/AgentPanel'
import { AssetPanel } from './AssetPanel'
import { EDGE_TYPES } from './edges'
import { HistoryDialog } from './HistoryDialog'
import { NODE_TYPES } from './nodes'
import { StoryboardEditor } from './script'
import {
  addNode,
  clearCanvas,
  connect,
  copySelection,
  deleteCanvas,
  duplicateSelection,
  freeSpot,
  groupSelection,
  onEdgesChange,
  onNodesChange,
  openCanvas,
  pasteNodes,
  redo,
  removeEdge,
  removeNodes,
  selectedIds,
  selectOnly,
  setLook,
  setPanel,
  setTitle,
  setViewport,
  undo,
  ungroupNode,
  useCanvas,
  type FlowNode
} from './store'
import { SubjectDialog, VideoTrimDialog } from './tools'

const AGENT_W = 460

export function CanvasEditor({ id }: { id: ID }): React.JSX.Element {
  const [state, setState] = useState<'loading' | 'ready' | 'missing'>('loading')
  useEffect(() => {
    let live = true
    setState('loading')
    void openCanvas(id).then((ok) => live && setState(ok ? 'ready' : 'missing'))
    return () => {
      live = false
    }
  }, [id])
  if (state === 'missing') return <Missing />
  if (state === 'loading') return <div className="size-full" />
  return (
    <ReactFlowProvider>
      <Editor />
    </ReactFlowProvider>
  )
}

function Missing(): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <div className="flex size-full flex-col items-center justify-center gap-3 text-center">
      <p className="text-[14px] font-semibold text-fg">This canvas is gone</p>
      <p className="text-[12.5px] text-fg-3">It may have been deleted — look in the Trash.</p>
      <button type="button" onClick={() => navigate('/canvas')} className="clay-btn h-9 rounded-full px-4 text-[12.5px] text-fg">
        All Projects
      </button>
    </div>
  )
}

type MenuAt = { x: number; y: number; flow: { x: number; y: number }; from?: { nodeId: ID; handle: 'source' | 'target' } } | null

function Editor(): React.JSX.Element {
  const nodes = useCanvas((s) => s.nodes)
  const edges = useCanvas((s) => s.edges)
  const viewport = useCanvas((s) => s.viewport)
  const tool = useCanvas((s) => s.tool)
  const background = useCanvas((s) => s.background)
  const snap = useCanvas((s) => s.snapToGrid)
  const panels = useCanvas((s) => s.panels)
  const flow = useReactFlow<FlowNode>()
  const wrap = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<MenuAt>(null)
  const [nodeMenu, setNodeMenu] = useState<{ x: number; y: number; id: ID } | null>(null)
  const [space, setSpace] = useState(false)
  const connecting = useRef(false)

  // The queue and Now Playing move left of the agent's panel.
  useEffect(() => {
    usePopouts.setState({ right: panels.agent ? AGENT_W : 0, lift: 64 })
    return () => usePopouts.setState({ right: 0, lift: 0 })
  }, [panels.agent])
  useEffect(() => {
    void useGen.getState().refreshRecipes()
  }, [])

  const toFlow = useCallback((x: number, y: number) => flow.screenToFlowPosition({ x, y }), [flow])
  // (the flow's own box already ends where the Agent panel starts)
  const centerOfView = (): { x: number; y: number } => {
    const r = wrap.current?.getBoundingClientRect()
    return toFlow((r?.left ?? 0) + (r?.width ?? 800) / 2, (r?.top ?? 0) + (r?.height ?? 600) / 2)
  }
  /** The canvas on screen in flow coordinates, less the header and the bottom bar. */
  const viewBox = (): { x: number; y: number; width: number; height: number } | undefined => {
    const r = wrap.current?.getBoundingClientRect()
    if (!r) return undefined
    const a = toFlow(r.left + 24, r.top + 96)
    const b = toFlow(r.right - 24, r.bottom - 84)
    return { x: a.x, y: a.y, width: Math.max(0, b.x - a.x), height: Math.max(0, b.y - a.y) }
  }

  /** A new node of a type: at the menu's point, else the middle of the view; from a dropped connection, connected. */
  const create = (type: CanvasNodeType, at?: MenuAt): ID => {
    const p = at?.flow ?? centerOfView()
    // Not on top of what's there: the nearest free spot on screen (a menu's point stays).
    const size0 = nodeSize({ type, data: { label: '', createdAt: 0, updatedAt: 0 } as CanvasNodeData })
    const view = at ? undefined : viewBox()
    const spot = at ? p : freeSpot({ x: p.x - size0.width / 2, y: p.y - size0.height / 2 }, size0, view)
    const id = addNode(type, at ? p : spot, undefined, { centered: !!at && !at.from, select: true })
    // no room left on screen: the view goes to where it landed
    if (view && (spot.x < view.x || spot.y < view.y || spot.x + size0.width > view.x + view.width || spot.y + size0.height > view.y + view.height))
      void flow.setCenter(spot.x + size0.width / 2, spot.y + size0.height / 2, { duration: 300, zoom: flow.getZoom() })
    if (at?.from) {
      // the dropped end is where the new node's handle goes
      const size = nodeSize({ type, data: (useCanvas.getState().nodes.find((n) => n.id === id)?.data ?? {}) as CanvasNodeData })
      if (at.from.handle === 'source') {
        useCanvas.setState((s) => ({ nodes: s.nodes.map((n) => (n.id === id ? { ...n, position: { x: p.x, y: p.y - size.height / 2 } } : n)) }))
        connect(at.from.nodeId, id)
      } else {
        useCanvas.setState((s) => ({ nodes: s.nodes.map((n) => (n.id === id ? { ...n, position: { x: p.x - size.width, y: p.y - size.height / 2 } } : n)) }))
        connect(id, at.from.nodeId)
      }
    }
    setMenu(null)
    return id
  }

  /** Media into nodes (upload, drop, paste): pictures, clips and sounds, side by side from a point. */
  // `free`: no point was chosen (the middle of the view) — each goes to the nearest free spot on screen
  const placeMedia = (assets: Asset[], at: { x: number; y: number }, free = false): void => {
    let x = at.x
    const view = free ? viewBox() : undefined
    for (const a of assets) {
      const type = a.kind === 'video' ? 'video' : a.kind === 'audio' ? 'audio' : a.kind === 'image' ? 'image' : null
      if (!type) continue
      const data = { assetId: a.id, takes: [a.id], source: 'upload' as const, label: a.name.slice(0, 60), naturalWidth: a.width, naturalHeight: a.height, duration: a.duration }
      const size = nodeSize({ type, data: { createdAt: 0, updatedAt: 0, ...data } as CanvasNodeData })
      const pos = free ? freeSpot({ x, y: at.y - size.height / 2 }, size, view) : { x, y: at.y }
      addNode(type, pos, data, { select: false })
      x = pos.x + size.width + 60
    }
    if (assets.length) toast.success(`${assets.length} file${assets.length === 1 ? '' : 's'} added to canvas`)
  }
  const upload = async (at?: { x: number; y: number }): Promise<void> => {
    const paths = await invoke('sys:pickFiles', { multi: true, filters: [{ name: 'Pictures, video and audio', extensions: [...ACCEPT.image, ...ACCEPT.video, ...ACCEPT.audio] }] })
    if (!paths.length) return
    placeMedia(await importFiles(paths), at ?? centerOfView(), !at)
  }

  // ——— keyboard (Loova's shortcuts) ———
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement | null
      if (t && (t.closest('input, textarea, [contenteditable=true], [role=dialog]') || t.isContentEditable)) return
      // A modal on top (a dialog, a menu, the picture lightbox): the canvas under it isn't being worked on.
      if (document.body.style.pointerEvents === 'none' || document.querySelector('[aria-modal="true"]')) return
      const mod = e.ctrlKey || e.metaKey
      const k = e.key.toLowerCase()
      if (e.key === ' ' && !e.repeat) setSpace(true)
      if (mod && k === 'z' && !e.shiftKey) return void (e.preventDefault(), undo())
      if ((mod && k === 'z' && e.shiftKey) || (mod && k === 'y')) return void (e.preventDefault(), redo())
      if (mod && k === 'a') return void (e.preventDefault(), selectOnly(useCanvas.getState().nodes.map((n) => n.id)))
      if (mod && k === 'c') {
        const n = copySelection()
        if (n) toast.info(`${n} node${n === 1 ? '' : 's'} copied`)
        return
      }
      if (mod && k === 'v') return void pasteNodes()
      if ((mod || e.altKey) && k === 'g') return void (e.preventDefault(), groupSelection())
      if (e.shiftKey && k === 'g') {
        const g = useCanvas.getState().nodes.find((n) => n.selected && n.type === 'group')
        if (g) ungroupNode(g.id)
        return
      }
      // Delete / Backspace: the selected nodes and connections (handled here with the other shortcuts, so a quick tap
      // counts like a held key)
      if (k === 'delete' || k === 'backspace') {
        const s = useCanvas.getState()
        const ns = s.nodes.filter((n) => n.selected).map((n) => n.id)
        const es = s.edges.filter((x) => x.selected).map((x) => x.id)
        if (!ns.length && !es.length) return
        e.preventDefault()
        if (ns.length) removeNodes(ns)
        for (const x of es) removeEdge(x)
        return
      }
      if (mod) return
      if (k === 'd') return void duplicateSelection()
      if (k === 'h') return void useCanvas.setState({ tool: 'hand' })
      if (k === 'v') return void useCanvas.setState({ tool: 'select' })
      if (k === '=' || k === '+') return void flow.zoomIn({ duration: 200 })
      if (k === '-' || k === '_') return void flow.zoomOut({ duration: 200 })
      if (k === '0') return void flow.fitView({ duration: 300, padding: 0.15 })
      if (k === 'tab') {
        e.preventDefault()
        const r = wrap.current!.getBoundingClientRect()
        const c = { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        setMenu({ x: c.x, y: c.y, flow: toFlow(c.x, c.y) })
      }
    }
    const onUp = (e: KeyboardEvent): void => {
      if (e.key === ' ') setSpace(false)
    }
    // Pictures pasted from the clipboard become nodes.
    const onPaste = async (e: ClipboardEvent): Promise<void> => {
      const t = e.target as HTMLElement | null
      if (t?.closest('input, textarea, [contenteditable=true]')) return
      const files = [...(e.clipboardData?.files ?? [])].map((f) => window.stitch.pathForFile(f)).filter(Boolean)
      if (!files.length) return
      e.preventDefault()
      placeMedia(await importFiles(files), centerOfView(), true)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onUp)
    window.addEventListener('paste', onPaste)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onUp)
      window.removeEventListener('paste', onPaste)
    }
  }, [flow, toFlow]) // eslint-disable-line react-hooks/exhaustive-deps

  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      connecting.current = false
      if (state.isValid || !state.fromNode) return
      const p = 'changedTouches' in event ? event.changedTouches[0] : event
      // Dropped on another node (not just its handle): connect to it, like Loova.
      const over = (document.elementFromPoint(p.clientX, p.clientY) as HTMLElement | null)?.closest('.react-flow__node')?.getAttribute('data-id')
      if (over && over !== state.fromNode.id) {
        const r = state.fromHandle?.type === 'target' ? connect(over, state.fromNode.id) : connect(state.fromNode.id, over)
        if (!r.ok) toast.info(r.why)
        return
      }
      setMenu({ x: p.clientX, y: p.clientY, flow: toFlow(p.clientX, p.clientY), from: { nodeId: state.fromNode.id, handle: state.fromHandle?.type === 'target' ? 'target' : 'source' } })
    },
    [toFlow]
  )

  const empty = nodes.length === 0
  const hand = tool === 'hand' || space
  return (
    <div className="relative flex size-full overflow-hidden" data-agent-ignore-canvas>
      <div
        ref={wrap}
        className={cn('canvas-flow relative min-w-0 flex-1', hand && 'canvas-hand')}
        onDragOver={(e) => e.preventDefault()}
        onDrop={async (e) => {
          // a library item dragged in (Studio / Assets drags)
          const raw = e.dataTransfer.getData('application/x-stitch-asset')
          const at = toFlow(e.clientX, e.clientY)
          if (raw) {
            e.preventDefault()
            const ids = (JSON.parse(raw) as ID[] | ID) ?? []
            placeMedia(([] as ID[]).concat(ids).map((x) => db.get('assets', x)).filter((a): a is Asset => !!a), at)
            return
          }
          const files = [...e.dataTransfer.files].map((f) => window.stitch.pathForFile(f)).filter(Boolean)
          if (!files.length) return
          e.preventDefault()
          const got = await importFiles(files)
          const ok = got.filter((a) => a.kind === 'image' || a.kind === 'video' || a.kind === 'audio')
          if (ok.length < got.length) toast.info('Only image, video, and audio files are supported')
          placeMedia(ok, at)
        }}
      >
        <ReactFlow<FlowNode>
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          defaultViewport={viewport}
          onMoveEnd={(_, v: Viewport) => setViewport({ x: v.x, y: v.y, zoom: v.zoom })}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={(c) => {
            const r = connect(c.source, c.target)
            if (!r.ok) toast.info(r.why)
          }}
          onConnectStart={() => (connecting.current = true)}
          onConnectEnd={onConnectEnd}
          isValidConnection={(c) => c.source !== c.target}
          onPaneClick={() => {
            setMenu(null)
            // The pane swallows the mousedown (it pans), so a text box would keep the focus and take the canvas's
            // shortcuts (Ctrl+Z, Delete) as typing: clicking the empty canvas lets go of it, like clicking anywhere else.
            const a = document.activeElement as HTMLElement | null
            if (a && a !== document.body && a.closest('input, textarea, select, [contenteditable=true]')) a.blur()
          }}
          onDoubleClick={(e) => {
            const t = e.target as HTMLElement
            if (!t.classList.contains('react-flow__pane')) return
            setMenu({ x: e.clientX, y: e.clientY, flow: toFlow(e.clientX, e.clientY) })
          }}
          onPaneContextMenu={(e) => {
            e.preventDefault()
            setMenu({ x: e.clientX, y: e.clientY, flow: toFlow(e.clientX, e.clientY) })
          }}
          onNodeContextMenu={(e, n) => {
            e.preventDefault()
            if (!n.selected) selectOnly([n.id])
            setNodeMenu({ x: e.clientX, y: e.clientY, id: n.id })
          }}
          onNodeDragStart={(e, n) => {
            // Option / Alt + drag leaves a copy where it was
            if (e.altKey) {
              selectOnly([n.id])
              pasteNodes(null, { x: 0, y: 0 })
              selectOnly([n.id])
            }
          }}
          zoomOnDoubleClick={false}
          minZoom={0.05}
          maxZoom={4}
          panOnDrag={hand ? true : [1, 2]}
          selectionOnDrag={!hand}
          selectionMode={SelectionMode.Partial}
          panOnScroll={false}
          zoomOnScroll
          multiSelectionKeyCode={['Shift', 'Meta', 'Control']}
          deleteKeyCode={null}
          snapToGrid={snap}
          snapGrid={[20, 20]}
          elevateNodesOnSelect
          proOptions={{ hideAttribution: true }}
          className="canvas-surface"
        >
          {background !== 'blank' && (
            <Background
              variant={background === 'grid' ? BackgroundVariant.Lines : BackgroundVariant.Dots}
              gap={background === 'grid' ? 40 : 22}
              size={background === 'grid' ? 1 : 1.4}
              color="color-mix(in oklab, var(--fg) 13%, transparent)"
            />
          )}
          {panels.minimap && (
            <MiniMap
              pannable
              zoomable
              position="bottom-left"
              className="canvas-minimap glass !bottom-16 !left-3 !m-0 overflow-hidden rounded-2xl"
              bgColor="transparent"
              maskColor="color-mix(in oklab, var(--bg) 55%, transparent)"
              nodeColor={(n) => (n.type === 'group' ? 'color-mix(in oklab, var(--accent) 12%, transparent)' : 'color-mix(in oklab, var(--accent) 55%, var(--fg) 20%)')}
              nodeBorderRadius={6}
            />
          )}
        </ReactFlow>
        <AnimatePresence>{empty && <EmptyState onCreate={(t) => create(t)} />}</AnimatePresence>
        <Header />
        {!panels.agent && <AgentToggle />}
        <BottomBar onAdd={(t) => create(t)} onUpload={() => void upload()} />
        <CornerControls />
        <SelectionBar />
      </div>
      <AnimatePresence initial={false}>
        {panels.agent && (
          <motion.aside key="agent" initial={{ width: 0, opacity: 0 }} animate={{ width: isPhone ? '100%' : AGENT_W, opacity: 1 }} exit={{ width: 0, opacity: 0 }} transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }} className="shrink-0 overflow-hidden border-l border-line max-md:absolute max-md:inset-0 max-md:z-30 max-md:border-l-0">
            <div className="h-full" style={{ width: isPhone ? '100%' : AGENT_W }}>
              <AgentPanel />
            </div>
          </motion.aside>
        )}
      </AnimatePresence>
      <AnimatePresence>{panels.assets && <AssetPanel onApply={(assets) => placeMedia(assets, centerOfView(), true)} />}</AnimatePresence>
      <PointMenu at={menu ? { x: menu.x, y: menu.y } : null} onClose={() => setMenu(null)}>
        {menu?.from ? <MenuLabel>Generate from This Node</MenuLabel> : <MenuLabel>Add Node</MenuLabel>}
        <AddItems onPick={(t) => create(t, menu)} order={menu?.from ? ['image', 'video', 'audio', 'text', 'script'] : ['text', 'image', 'audio', 'video', 'script']} prefix={menu?.from ? '' : 'New '} />
        {!menu?.from && (
          <>
            <MenuSeparator />
            <MenuItem icon={<Upload />} onSelect={() => void upload(menu?.flow)}>
              Upload
            </MenuItem>
            <MenuItem icon={<Copy />} hint={<Kbd>Ctrl V</Kbd>} disabled={!useCanvas.getState().clipboard} onSelect={() => pasteNodes()}>
              Paste
            </MenuItem>
          </>
        )}
      </PointMenu>
      <PointMenu at={nodeMenu} onClose={() => setNodeMenu(null)}>
        <MenuItem icon={<Copy />} hint={<Kbd>D</Kbd>} onSelect={() => duplicateSelection()}>
          Duplicate
        </MenuItem>
        <MenuItem icon={<Copy />} hint={<Kbd>Ctrl C</Kbd>} onSelect={() => copySelection()}>
          Copy
        </MenuItem>
        {selectedIds().length > 1 && (
          <MenuItem icon={<Group />} hint={<Kbd>Ctrl G</Kbd>} onSelect={() => groupSelection()}>
            Group
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem danger icon={<Trash2 />} onSelect={() => removeNodes(selectedIds())}>
          Delete
        </MenuItem>
      </PointMenu>
      <HistoryDialog onUse={(a) => placeMedia([a], centerOfView(), true)} />
      <ShortcutsDialog />
      <VideoTrimDialog />
      <SubjectDialog />
      <AnimatePresence>
        <StoryboardEditor />
      </AnimatePresence>
    </div>
  )
}

const ADD: Record<CanvasNodeType, { label: string; icon: ReactNode }> = {
  text: { label: 'Text', icon: <Type /> },
  image: { label: 'Image', icon: <ImageIcon /> },
  audio: { label: 'Audio', icon: <Music /> },
  video: { label: 'Video', icon: <Film /> },
  script: { label: 'Script & Storyboard', icon: <FileText /> },
  group: { label: 'Group', icon: <Group /> }
}

function AddItems({ onPick, order, prefix = '' }: { onPick: (t: CanvasNodeType) => void; order: CanvasNodeType[]; prefix?: string }): React.JSX.Element {
  return (
    <>
      {order.map((t) => (
        <MenuItem key={t} icon={ADD[t].icon} onSelect={() => onPick(t)}>
          {t === 'script' ? ADD[t].label : `${prefix}${ADD[t].label}`}
        </MenuItem>
      ))}
    </>
  )
}

// ———————————————————————————————————————— chrome ————————————————————————————————————————

function Header(): React.JSX.Element {
  const navigate = useNavigate()
  const title = useCanvas((s) => s.title)
  const id = useCanvas((s) => s.id)
  const saving = useCanvas((s) => s.saving)
  const [editing, setEditing] = useState(false)
  const [confirm, setConfirm] = useState(false)
  return (
    <div className="pointer-events-none absolute top-3 left-3 z-20 flex items-center gap-2">
      <div className="glass pointer-events-auto flex h-10 items-center gap-1 rounded-xl pr-3 pl-1">
        <Menu
          trigger={
            <button type="button" aria-label="Project menu" className="flex h-8 items-center gap-1 rounded-lg px-2 text-fg-2 hover:bg-white/[0.06] hover:text-fg">
              <LayoutGrid className="size-4 text-accent glow-accent" />
              <ChevronDown className="size-3" />
            </button>
          }
        >
          <MenuItem icon={<Home />} onSelect={() => navigate('/')}>
            Back to Home
          </MenuItem>
          <MenuItem icon={<LayoutGrid />} onSelect={() => navigate('/canvas')}>
            All Projects
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon={<Plus />}
            onSelect={async () => {
              const { createCanvas } = await import('./store')
              navigate(`/canvas/${await createCanvas()}`)
            }}
          >
            Create New Project
          </MenuItem>
          <MenuItem danger icon={<Trash2 />} onSelect={() => setTimeout(() => setConfirm(true), 0)}>
            Delete project
          </MenuItem>
        </Menu>
        {editing ? (
          <input
            autoFocus
            defaultValue={title}
            maxLength={120}
            onBlur={(e) => (setTitle(e.target.value), setEditing(false))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              if (e.key === 'Escape') setEditing(false)
            }}
            className="h-8 w-56 bg-transparent text-[12.5px] font-semibold text-fg outline-none"
          />
        ) : (
          <button type="button" title="Click to rename workflow" onClick={() => setEditing(true)} className="max-w-[260px] truncate text-[12.5px] font-semibold text-fg">
            {title}
          </button>
        )}
        <span className={cn('ml-2 text-[11px]', saving === 'failed' ? 'text-danger' : 'text-fg-3')}>{saving === 'saving' ? 'Saving' : saving === 'failed' ? 'Save failed' : 'Saved'}</span>
      </div>
      <Dialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Delete project"
        description="It goes to the Trash with everything on it; restore it from there."
        width={400}
        footer={
          <>
            <button type="button" onClick={() => setConfirm(false)} className="clay-btn h-9 rounded-xl px-4 text-[12.5px] text-fg">
              Cancel
            </button>
            <button
              type="button"
              onClick={async () => {
                if (id) await deleteCanvas(id)
                toast.success('Project deleted')
                navigate('/canvas')
              }}
              className="clay-danger h-9 rounded-xl px-4 text-[12.5px] font-semibold"
            >
              Delete
            </button>
          </>
        }
      >
        <span />
      </Dialog>
    </div>
  )
}

function AgentToggle(): React.JSX.Element {
  return (
    <button type="button" onClick={() => setPanel('agent', true)} className="clay-btn absolute top-3 right-3 z-20 flex h-10 items-center gap-2 rounded-xl px-3.5 text-[12.5px] font-semibold text-fg">
      <Bot className="size-4 text-accent glow-accent" /> Agent
    </button>
  )
}

const QUICK: { key: string; label: string; icon: ReactNode }[] = [
  { key: 'text-to-image', label: 'Text to Image', icon: <ImageIcon className="size-4" /> },
  { key: 'character-views', label: 'Character Views', icon: <UserRound className="size-4" /> },
  { key: 'frame-to-video', label: 'Frame to Video', icon: <Video className="size-4" /> },
  { key: 'edit-video', label: 'Edit Video Segments', icon: <Film className="size-4" /> }
]

/** Nothing on the canvas yet: how to start, and four quick starts (Loova's). */
function EmptyState({ onCreate }: { onCreate: (t: CanvasNodeType) => ID }): React.JSX.Element {
  const quick = async (key: string): Promise<void> => {
    if (key === 'text-to-image') return void onCreate('image')
    if (key === 'character-views') {
      const ref = onCreate('image')
      useCanvas.setState((s) => ({ nodes: s.nodes.map((n) => (n.id === ref ? { ...n, position: { x: n.position.x - 220, y: n.position.y }, data: { ...n.data, label: 'Character' } } : n)) }))
      const out = addNode('image', { x: (useCanvas.getState().nodes.find((n) => n.id === ref)?.position.x ?? 0) + 440, y: useCanvas.getState().nodes.find((n) => n.id === ref)?.position.y ?? 0 }, { label: 'Character Views', gen: { prompt: 'Character sheet of the character in @image1: full body, front, side and back views, plain background, same face, hair and outfit.', params: { aspect: '16:9' }, count: 1 } })
      connect(ref, out)
      selectOnly([ref])
      return
    }
    if (key === 'frame-to-video') {
      const frame = onCreate('image')
      useCanvas.setState((s) => ({ nodes: s.nodes.map((n) => (n.id === frame ? { ...n, position: { x: n.position.x - 300, y: n.position.y }, data: { ...n.data, label: 'First Frame' } } : n)) }))
      const p = useCanvas.getState().nodes.find((n) => n.id === frame)!.position
      const v = addNode('video', { x: p.x + 440, y: p.y + 50 }, { gen: { prompt: '', params: {}, mode: 'frames' } })
      connect(frame, v)
      selectOnly([frame])
      return
    }
    const got = await pickAndImport('video')
    if (!got.length) return
    const id = addNode('video', { x: 0, y: 0 }, { assetId: got[0].id, takes: [got[0].id], source: 'upload', label: got[0].name.slice(0, 60), naturalWidth: got[0].width, naturalHeight: got[0].height, duration: got[0].duration })
    useCanvas.setState({ videoEdit: id })
  }
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-5">
      <p className="flex items-center gap-2 text-[13px] text-fg-3">
        <MousePointer2 className="size-4" /> Double-click the canvas to freely create nodes
      </p>
      <div className="pointer-events-auto flex flex-wrap justify-center gap-3 px-4">
        {QUICK.map((q) => (
          <button key={q.key} type="button" onClick={() => void quick(q.key)} className="clay-btn flex h-14 w-[200px] items-center gap-3 rounded-2xl px-2.5 text-left text-[12.5px] font-medium text-fg">
            <span className="clay glow-accent flex size-10 shrink-0 items-center justify-center rounded-xl text-accent">{q.icon}</span>
            {q.label}
          </button>
        ))}
      </div>
    </motion.div>
  )
}

function BottomBar({ onAdd, onUpload }: { onAdd: (t: CanvasNodeType) => void; onUpload: () => void }): React.JSX.Element {
  const tool = useCanvas((s) => s.tool)
  const background = useCanvas((s) => s.background)
  const snap = useCanvas((s) => s.snapToGrid)
  const btn = 'flex size-8 items-center justify-center rounded-full text-fg-2 transition hover:bg-white/[0.07] hover:text-fg'
  return (
    <div className="glass absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full p-1.5 shadow-[var(--shadow-pop)]">
      <Menu
        side="top"
        align="center"
        trigger={
          <button type="button" aria-label="Add Node" className="clay-accent flex size-8 items-center justify-center rounded-full">
            <Plus className="size-4" />
          </button>
        }
      >
        <MenuLabel>Add Node</MenuLabel>
        <AddItems onPick={onAdd} order={['text', 'image', 'audio', 'video', 'script']} />
        <MenuSeparator />
        <MenuLabel>Add Resource</MenuLabel>
        <MenuItem icon={<Upload />} onSelect={onUpload}>
          Upload
        </MenuItem>
        <MenuItem icon={<Clock />} onSelect={() => setPanel('history', true)}>
          Generation History
        </MenuItem>
      </Menu>
      <Menu
        side="top"
        align="center"
        trigger={
          <button type="button" aria-label="Select / Hand Tool" className={cn(btn, 'w-10 gap-0.5')}>
            {tool === 'hand' ? <Hand className="size-4" /> : <MousePointer2 className="size-4" />}
            <ChevronDown className="size-2.5" />
          </button>
        }
      >
        <MenuItem icon={<MousePointer2 />} hint={<Kbd>V</Kbd>} right={tool === 'select' ? <Check className="size-3.5 text-accent" /> : undefined} onSelect={() => useCanvas.setState({ tool: 'select' })}>
          Select
        </MenuItem>
        <MenuItem icon={<Hand />} hint={<Kbd>H</Kbd>} right={tool === 'hand' ? <Check className="size-3.5 text-accent" /> : undefined} onSelect={() => useCanvas.setState({ tool: 'hand' })}>
          Hand Tool
        </MenuItem>
      </Menu>
      <Tooltip content="Generation History">
        <button type="button" aria-label="Generation History" onClick={() => setPanel('history', true)} className={btn}>
          <Clock className="size-4" />
        </button>
      </Tooltip>
      <span className="mx-0.5 h-5 w-px bg-line" />
      <Menu
        side="top"
        align="center"
        trigger={
          <button type="button" aria-label="Canvas appearance" className={btn}>
            <Palette className="size-4" />
          </button>
        }
      >
        <MenuLabel>Background</MenuLabel>
        {(['dots', 'grid', 'blank'] as const).map((b) => (
          <MenuItem key={b} onSelect={() => setLook({ background: b })} right={background === b ? <Check className="size-3.5 text-accent" /> : undefined}>
            {b === 'dots' ? 'Dots' : b === 'grid' ? 'Grid' : 'Blank'}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem onSelect={() => setLook({ snapToGrid: !snap })} right={snap ? <Check className="size-3.5 text-accent" /> : undefined}>
          Snap to grid
        </MenuItem>
        <MenuSeparator />
        <MenuItem danger icon={<Trash2 />} onSelect={() => clearCanvas()}>
          Clear canvas
        </MenuItem>
      </Menu>
      <Tooltip content="Canvas keyboard shortcuts">
        <button type="button" aria-label="Canvas keyboard shortcuts" onClick={() => setPanel('shortcuts', true)} className={btn}>
          <Keyboard className="size-4" />
        </button>
      </Tooltip>
    </div>
  )
}

function CornerControls(): React.JSX.Element {
  const panels = useCanvas((s) => s.panels)
  const hide = useCanvas((s) => s.hideConnections)
  const { zoom } = useViewport()
  const flow = useReactFlow()
  const btn = 'flex size-8 items-center justify-center rounded-full text-fg-2 transition hover:bg-white/[0.07] hover:text-fg'
  return (
    <div className="glass absolute bottom-4 left-3 z-20 flex items-center gap-1 rounded-xl p-1">
      <button type="button" onClick={() => setPanel('assets')} className={cn('flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] text-fg-2 hover:bg-white/[0.07] hover:text-fg', panels.assets && 'text-accent glow-accent')}>
        <Library className="size-3.5" /> Asset library
      </button>
      <Tooltip content="Minimap">
        <button type="button" aria-label="Minimap" onClick={() => setPanel('minimap')} className={cn(btn, panels.minimap && 'text-accent glow-accent')}>
          <MapIcon className="size-3.5" />
        </button>
      </Tooltip>
      <Tooltip content={hide ? 'Show all connections' : 'Hide connections'}>
        <button type="button" aria-label={hide ? 'Show all connections' : 'Hide connections'} onClick={() => setLook({ hideConnections: !hide })} className={cn(btn, hide && 'text-accent glow-accent')}>
          <Spline className="size-3.5" />
        </button>
      </Tooltip>
      <Tooltip content="Fit all content">
        <button type="button" aria-label="Fit all content" onClick={() => void flow.fitView({ duration: 300, padding: 0.15 })} className="h-7 min-w-11 rounded-md px-1.5 text-[11px] text-fg tabular-nums hover:bg-white/[0.07]">
          {Math.round(zoom * 100)}%
        </button>
      </Tooltip>
    </div>
  )
}

/** Several nodes selected: how many, Group, connect them in a row, delete. */
function SelectionBar(): React.JSX.Element | null {
  const count = useCanvas((s) => s.nodes.reduce((n, x) => n + (x.selected ? 1 : 0), 0))
  if (count < 2) return null
  const connectRow = (): void => {
    const sel = useCanvas
      .getState()
      .nodes.filter((n) => n.selected && n.type !== 'group')
      .sort((a, b) => a.position.x - b.position.x)
    for (let k = 1; k < sel.length; k++) connect(sel[k - 1].id, sel[k].id)
  }
  return (
    <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} className="glass absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full p-1 pl-3.5 shadow-[var(--shadow-pop)]">
      <span className="mr-1 text-[12px] text-fg-2">{count} nodes selected</span>
      <button type="button" onClick={() => groupSelection()} className="clay-btn flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] text-fg">
        <Group className="size-3.5" /> Group
      </button>
      <button type="button" onClick={connectRow} className="clay-btn flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] text-fg">
        <Link2 className="size-3.5" /> Connect
      </button>
      <button type="button" aria-label="Delete selected" onClick={() => removeNodes(selectedIds())} className="clay-btn flex size-7 items-center justify-center rounded-full text-fg-2 hover:text-danger">
        <Trash2 className="size-3.5" />
      </button>
    </motion.div>
  )
}

const SHORTCUTS: { group: string; rows: [string, string][] }[] = [
  { group: 'Create', rows: [['Group', 'Ctrl / Alt + G'], ['Ungroup', 'Shift + G'], ['Copy', 'Ctrl + C'], ['Paste', 'Ctrl + V'], ['Duplicate', 'D'], ['Copy while moving', 'Alt + drag node'], ['Node menu', 'Tab']] },
  { group: 'Zoom', rows: [['Zoom in', '+'], ['Zoom out', '−'], ['Fit to canvas', '0']] },
  { group: 'Mouse', rows: [['Move canvas', 'Space + drag · middle mouse'], ['Zoom', 'Wheel']] },
  { group: 'Keyboard', rows: [['Hand tool', 'H'], ['Select', 'V']] },
  { group: 'Other', rows: [['Undo', 'Ctrl + Z'], ['Redo', 'Ctrl + Shift + Z'], ['Select all', 'Ctrl + A'], ['Delete', 'Delete / Backspace']] }
]

function ShortcutsDialog(): React.JSX.Element {
  const open = useCanvas((s) => s.panels.shortcuts)
  return (
    <Dialog open={open} onOpenChange={(o) => setPanel('shortcuts', o)} title="Canvas keyboard shortcuts" width={460}>
      <div className="grid grid-cols-1 gap-5 p-5 max-md:p-4">
        {SHORTCUTS.map((g) => (
          <div key={g.group} className="flex flex-col gap-1.5">
            <span className="label-caps">{g.group}</span>
            {g.rows.map(([what, keys]) => (
              <div key={what} className="flex items-center justify-between text-[12.5px] text-fg-2">
                {what}
                <Kbd>{keys}</Kbd>
              </div>
            ))}
          </div>
        ))}
      </div>
    </Dialog>
  )
}

