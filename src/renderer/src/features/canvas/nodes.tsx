// The canvas's nodes (Loova's Text / Image / Video / Audio / Group / Script & Storyboard), drawn in Stitch's kit: the
// label above the node, a glass body, + handles either side (drag out to connect, drop on empty canvas to make a
// connected node), the toolbar above while selected and the generator panel under it (`Generator.tsx`).
import { Handle, NodeResizer, NodeToolbar, Position, useStore, type NodeProps } from '@xyflow/react'
import { AnimatePresence, motion } from 'motion/react'
import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  AudioLines,
  Bookmark,
  BookmarkCheck,
  Camera,
  ChevronsDownUp,
  Copy,
  Download,
  Expand,
  FileText,
  Film,
  Image as ImageIcon,
  Layers,
  Maximize2,
  Music,
  Pencil,
  Play,
  Plus,
  Scissors,
  Trash2,
  Type,
  Ungroup,
  UserSquare2,
  WandSparkles
} from 'lucide-react'
import type { CanvasNodeData, CanvasNodeType } from '@shared/canvas'
import { nodeSize } from '@shared/canvas'
import type { Asset, ID } from '@shared/types'
import { Dialog, Tooltip } from '@/components/ui/overlay'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { WavePlayer } from '@/components/audio'
import { AssetThumb, downloadAssets, posterPath } from '@/components/media'
import { NsfwJobImg, NsfwVeil, useAssetNsfw } from '@/components/nsfw'
import { fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { db, useDoc, useDocs } from '@/stores/db'
import { jobStatusText } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { Generator } from './Generator'
import { ScriptBody, ScriptTools } from './script'
import { runGroup, useNodeJob } from './run'
import { duplicateSelection, removeNodes, selectOnly, ungroupNode, updateNode, useCanvas, type FlowNode } from './store'
import { editWithWords, FrameCaptureMenu, openVideoEditor, saveAsSubject } from './tools'

export const NODE_ICON: Record<CanvasNodeType, (cls?: string) => React.JSX.Element> = {
  text: (c = 'size-3.5') => <Type className={c} />,
  image: (c = 'size-3.5') => <ImageIcon className={c} />,
  video: (c = 'size-3.5') => <Film className={c} />,
  audio: (c = 'size-3.5') => <Music className={c} />,
  group: (c = 'size-3.5') => <Layers className={c} />,
  script: (c = 'size-3.5') => <FileText className={c} />
}

/** One node is selected and nothing else (its panel and toolbar show). */
function useOnlySelected(id: ID, selected: boolean): boolean {
  const count = useStore((s) => (selected ? s.nodes.reduce((n, x) => n + (x.selected ? 1 : 0), 0) : 0))
  return selected && count === 1
}

// ———————————————————————————————————————— the frame every node shares ————————————————————————————————————————

function NodeLabel({ id, data, type }: { id: ID; data: CanvasNodeData; type: CanvasNodeType }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(data.label)
  const commit = (): void => {
    setEditing(false)
    const v = draft.trim().slice(0, 80)
    if (v && v !== data.label) updateNode(id, { label: v })
    else setDraft(data.label)
  }
  return (
    <div className="absolute -top-7 left-0 flex h-6 max-w-full items-center gap-1.5 text-[12.5px] font-medium text-fg-2" title="Double-click to rename">
      <span className="shrink-0 text-fg-3">{NODE_ICON[type]('size-3.5')}</span>
      {editing ? (
        <input
          autoFocus
          value={draft}
          maxLength={80}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            if (e.key === 'Escape') {
              setDraft(data.label)
              setEditing(false)
            }
            e.stopPropagation()
          }}
          className="nodrag h-6 min-w-0 flex-1 rounded-md bg-transparent px-1 text-[12.5px] text-fg outline-none"
        />
      ) : (
        <span className="truncate" onDoubleClick={(e) => (e.stopPropagation(), setDraft(data.label), setEditing(true))}>
          {data.label}
        </span>
      )}
    </div>
  )
}

/** The + either side: drag out to connect, or drop on empty canvas for a connected node. */
function Handles({ show }: { show: boolean }): React.JSX.Element {
  const cls = cn(
    'canvas-handle !flex !size-6 items-center justify-center !rounded-full !border-0 clay-btn text-fg-2 transition-opacity duration-150',
    show ? 'opacity-100' : 'opacity-0 group-hover/node:opacity-100'
  )
  return (
    <>
      <Handle type="target" position={Position.Left} className={cn(cls, '!-left-9')}>
        <Plus className="pointer-events-none size-3" />
      </Handle>
      <Handle type="source" position={Position.Right} className={cn(cls, '!-right-9')}>
        <Plus className="pointer-events-none size-3" />
      </Handle>
    </>
  )
}

interface FrameProps {
  id: ID
  type: CanvasNodeType
  data: CanvasNodeData
  selected: boolean
  children: ReactNode
  tools?: ReactNode
  /** The box itself (its border, its fill). */
  className?: string
  /** No generator panel (groups, uploads without a model…). */
  panel?: boolean
  size?: { width: number; height: number }
}

function NodeFrame({ id, type, data, selected, children, tools, className, panel = true, size }: FrameProps): React.JSX.Element {
  const only = useOnlySelected(id, selected)
  // while a connection is dragged the panel steps aside, so it can be dropped on the nodes under it
  const connecting = useStore((s) => s.connection.inProgress)
  const box = size ?? nodeSize({ type, data })
  const running = data.run?.status === 'running'
  return (
    <div className="group/node relative" style={{ width: box.width, height: box.height }}>
      <NodeLabel id={id} data={data} type={type} />
      <div
        className={cn(
          'relative size-full overflow-hidden rounded-2xl border transition-[border-color,box-shadow] duration-200',
          selected ? 'border-[color-mix(in_oklab,var(--accent)_70%,transparent)] shadow-[0_0_0_1px_var(--glow-soft),0_0_28px_-6px_var(--glow)]' : 'border-line hover:border-[color-mix(in_oklab,var(--accent)_30%,var(--line))]',
          running && !selected && 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)]',
          className ?? 'glass'
        )}
      >
        {children}
      </div>
      <Handles show={selected} />
      {tools && (
        <NodeToolbar isVisible={only} position={Position.Top} offset={36}>
          <div className="glass-strong flex items-center gap-0.5 rounded-xl p-1 shadow-[var(--shadow-pop)]">{tools}</div>
        </NodeToolbar>
      )}
      {panel && (
        <NodeToolbar isVisible={only && !connecting} position={Position.Bottom} offset={14} className="nodrag nowheel nopan">
          <Generator id={id} />
        </NodeToolbar>
      )}
    </div>
  )
}

function ToolButton({ label, icon, onClick, danger, active }: { label: string; icon: ReactNode; onClick: () => void; danger?: boolean; active?: boolean }): React.JSX.Element {
  return (
    <Tooltip content={label} side="top">
      <button
        type="button"
        aria-label={label}
        onClick={(e) => (e.stopPropagation(), onClick())}
        className={cn('flex size-7 items-center justify-center rounded-lg text-fg-2 transition hover:bg-white/[0.07] hover:text-fg', danger && 'hover:text-danger', active && 'text-accent glow-accent')}
      >
        {icon}
      </button>
    </Tooltip>
  )
}

/** Save as Asset (the library's Favorites), Save as Subject, Download, Delete — what every media node offers. */
function MediaTools({ id, data, extra }: { id: ID; data: CanvasNodeData; extra?: ReactNode }): React.JSX.Element {
  const asset = useDoc('assets', data.assetId)
  return (
    <>
      {extra}
      <ToolButton
        label={asset?.favorite ? 'Saved as Asset' : 'Save as Asset'}
        active={asset?.favorite}
        icon={asset?.favorite ? <BookmarkCheck className="size-4" /> : <Bookmark className="size-4" />}
        onClick={() => {
          if (!asset) return toast.info('Nothing to save yet', 'Make or upload something in this node first.')
          void db.patch('assets', asset.id, { favorite: !asset.favorite })
          if (!asset.favorite) toast.success('Asset saved', 'It’s in Assets → Favorites.')
        }}
      />
      <ToolButton label="Save as Subject" icon={<UserSquare2 className="size-4" />} onClick={() => saveAsSubject([id])} />
      {asset && <ToolButton label="Download" icon={<Download className="size-4" />} onClick={() => void downloadAssets([asset])} />}
      <ToolButton label="Duplicate" icon={<Copy className="size-4" />} onClick={() => (selectOnly([id]), duplicateSelection())} />
      <ToolButton label="Delete" danger icon={<Trash2 className="size-4" />} onClick={() => removeNodes([id])} />
    </>
  )
}

// ———————————————————————————————————————— media bodies ————————————————————————————————————————

function Running({ data, kind }: { data: CanvasNodeData; kind: 'image' | 'video' | 'audio' | 'text' }): React.JSX.Element | null {
  const job = useNodeJob(data)
  if (data.run?.status !== 'running') return null
  const pct = job?.progress && job.progress.max > 0 ? Math.round((job.progress.value / job.progress.max) * 100) : undefined
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3">
      {job?.preview && kind !== 'audio' && <NsfwJobImg job={job} src={job.preview} className="absolute inset-0 size-full object-cover opacity-70" pill={false} />}
      <div className="relative flex flex-col items-center gap-2 rounded-2xl px-4 py-3 [background:color-mix(in_oklab,var(--panel)_70%,transparent)] backdrop-blur-md">
        <Loader size={28} />
        <span className="max-w-[220px] truncate text-[11.5px] text-fg-2">{job ? `${jobStatusText(job)}${pct !== undefined ? ` · ${pct}%` : ''}` : kind === 'text' ? 'Writing…' : 'Generating…'}</span>
      </div>
    </div>
  )
}

function Failed({ data }: { data: CanvasNodeData }): React.JSX.Element | null {
  if (data.run?.status !== 'error' || !data.run.error) return null
  return <div className="absolute inset-x-2 bottom-2 z-10 rounded-xl border border-[color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color-mix(in_oklab,var(--danger)_12%,var(--panel))] px-2.5 py-1.5 text-[11px] leading-snug text-danger">{data.run.error}</div>
}

function Empty({ type }: { type: CanvasNodeType }): React.JSX.Element {
  return <div className="flex size-full items-center justify-center text-fg-3 [&>svg]:opacity-60">{NODE_ICON[type]('size-9 stroke-[1.25]')}</div>
}

/** A picture: the main result, a stack to compare and pick from. */
function ImageBody({ id, data }: { id: ID; data: CanvasNodeData }): React.JSX.Element {
  const asset = useDoc('assets', data.assetId)
  const nsfw = useAssetNsfw(asset)
  const [stack, setStack] = useState(false)
  const takes = (data.takes ?? []).filter(Boolean)
  // the node takes the picture's shape once it's in
  useNatural(id, data, asset)
  return (
    <>
      {asset ? (
        <NsfwVeil state={nsfw} className="size-full">
          <img src={fileUrl(asset.path)} alt="" draggable={false} className="size-full object-cover" />
        </NsfwVeil>
      ) : (
        <Empty type="image" />
      )}
      {takes.length > 1 && !stack && (
        <button type="button" onClick={(e) => (e.stopPropagation(), setStack(true))} className="nodrag clay-btn absolute top-2 right-2 z-10 flex h-6 items-center gap-1 rounded-full px-2 text-[11px] text-fg-2 hover:text-fg">
          <Layers className="size-3" /> {takes.length}
        </button>
      )}
      <AnimatePresence>{stack && <TakeStack id={id} data={data} takes={takes} onClose={() => setStack(false)} />}</AnimatePresence>
      <Running data={data} kind="image" />
      <Failed data={data} />
    </>
  )
}

/** Several results in one node: compare them, set the main one, download one. */
function TakeStack({ id, data, takes, onClose }: { id: ID; data: CanvasNodeData; takes: ID[]; onClose: () => void }): React.JSX.Element {
  const assets = useDocs('assets', takes)
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="nodrag nowheel absolute inset-0 z-20 flex flex-col gap-2 p-2 [background:color-mix(in_oklab,var(--panel)_88%,transparent)] backdrop-blur-md">
      <div className="flex items-center justify-between px-1">
        <span className="label-caps">{takes.length} pieces</span>
        <button type="button" onClick={onClose} className="flex items-center gap-1 text-[11px] font-semibold text-fg-2 hover:text-fg">
          <ChevronsDownUp className="size-3" /> Collapse
        </button>
      </div>
      <div className="grid min-h-0 flex-1 auto-rows-min grid-cols-2 gap-1.5 overflow-y-auto">
        {assets.map((a, k) =>
          a ? (
            <div key={a.id} className={cn('group/take relative aspect-square overflow-hidden rounded-xl border', a.id === data.assetId ? 'border-accent shadow-[0_0_14px_-4px_var(--glow)]' : 'border-line')}>
              <AssetThumb asset={a} className="size-full" rounded="rounded-none" hoverPlay={false} />
              <div className="absolute inset-x-1 bottom-1 flex gap-1 opacity-0 transition group-hover/take:opacity-100">
                {a.id !== data.assetId && (
                  <button type="button" onClick={() => updateNode(id, { assetId: a.id, naturalWidth: a.width, naturalHeight: a.height })} className="clay-btn h-6 flex-1 rounded-full px-1.5 text-[10.5px] text-fg">
                    Set as main
                  </button>
                )}
                <button type="button" aria-label="Download" onClick={() => void downloadAssets([a])} className="clay-btn flex size-6 items-center justify-center rounded-full text-fg-2">
                  <Download className="size-3" />
                </button>
              </div>
            </div>
          ) : (
            <div key={takes[k]} className="aspect-square rounded-xl bg-white/[0.03]" />
          )
        )}
      </div>
    </motion.div>
  )
}

/** Once a node holds a picture or clip, it takes that shape. */
function useNatural(id: ID, data: CanvasNodeData, asset: Asset | undefined): void {
  useEffect(() => {
    if (!asset?.width || !asset.height) return
    if (data.naturalWidth === asset.width && data.naturalHeight === asset.height) return
    updateNode(id, { naturalWidth: asset.width, naturalHeight: asset.height, duration: asset.duration ?? data.duration }, { history: false })
  }, [id, asset?.id, asset?.width, asset?.height]) // eslint-disable-line react-hooks/exhaustive-deps
}

function VideoBody({ id, data }: { id: ID; data: CanvasNodeData }): React.JSX.Element {
  const asset = useDoc('assets', data.assetId)
  const nsfw = useAssetNsfw(asset)
  const ref = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  useNatural(id, data, asset)
  return (
    <>
      {asset ? (
        <NsfwVeil state={nsfw} className="size-full">
          <video
            ref={ref}
            src={fileUrl(asset.path)}
            poster={posterPath(asset) ? fileUrl(posterPath(asset)) : undefined}
            className="size-full object-cover"
            playsInline
            loop
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            // a click selects the node like anywhere on it (and pauses a playing clip); the button plays it
            onClick={(e) => {
              if (!e.currentTarget.paused) e.currentTarget.pause()
            }}
          />
          {!playing && (
            <button type="button" aria-label="Play video" onClick={(e) => (e.stopPropagation(), void ref.current?.play())} className="nodrag clay-btn absolute top-1/2 left-1/2 z-10 flex size-11 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-fg">
              <Play className="ml-0.5 size-4" />
            </button>
          )}
        </NsfwVeil>
      ) : (
        <div className="flex size-full items-center justify-center">
          <span className="milled flex size-11 items-center justify-center rounded-xl text-fg-3">
            <Play className="ml-0.5 size-4" />
          </span>
        </div>
      )}
      <Running data={data} kind="video" />
      <Failed data={data} />
    </>
  )
}

function AudioBody({ data }: { data: CanvasNodeData }): React.JSX.Element {
  const asset = useDoc('assets', data.assetId)
  const running = data.run?.status === 'running'
  return (
    <>
      {asset && !running ? (
        <div className="nodrag flex size-full flex-col justify-center gap-2 px-4">
          <div className="flex items-center gap-2 text-[11.5px] text-fg-3">
            <AudioLines className="size-3.5 text-accent" />
            <span className="truncate">{asset.name}</span>
          </div>
          <WavePlayer src={fileUrl(asset.path)} seed={asset.id} duration={asset.duration} bars={40} height={30} size="sm" />
        </div>
      ) : (
        !running && <Empty type="audio" />
      )}
      <Running data={data} kind="audio" />
      <Failed data={data} />
    </>
  )
}

// ———————————————————————————————————————— the node types ————————————————————————————————————————

export const ImageNode = memo(function ImageNode({ id, data, selected }: NodeProps<FlowNode>): React.JSX.Element {
  const d = data as CanvasNodeData
  return (
    <NodeFrame id={id} type="image" data={d} selected={!!selected} tools={<MediaTools id={id} data={d} />}>
      <ImageBody id={id} data={d} />
    </NodeFrame>
  )
})

export const VideoNode = memo(function VideoNode({ id, data, selected }: NodeProps<FlowNode>): React.JSX.Element {
  const d = data as CanvasNodeData
  const has = !!d.assetId
  return (
    <NodeFrame
      id={id}
      type="video"
      data={d}
      selected={!!selected}
      tools={
        <MediaTools
          id={id}
          data={d}
          extra={
            has && (
              <>
                <ToolButton label="Edit Video" icon={<Scissors className="size-4" />} onClick={() => openVideoEditor(id)} />
                <ToolButton label="Edit with Words" icon={<WandSparkles className="size-4" />} onClick={() => editWithWords(id)} />
                <FrameCaptureMenu nodeId={id} trigger={<span><ToolButton label="Frame Capture" icon={<Camera className="size-4" />} onClick={() => undefined} /></span>} />
              </>
            )
          }
        />
      }
    >
      <VideoBody id={id} data={d} />
    </NodeFrame>
  )
})

export const AudioNode = memo(function AudioNode({ id, data, selected }: NodeProps<FlowNode>): React.JSX.Element {
  const d = data as CanvasNodeData
  return (
    <NodeFrame id={id} type="audio" data={d} selected={!!selected} tools={<MediaTools id={id} data={d} />}>
      <AudioBody data={d} />
    </NodeFrame>
  )
})

export const TextNode = memo(function TextNode({ id, data, selected }: NodeProps<FlowNode>): React.JSX.Element {
  const d = data as CanvasNodeData
  const [editing, setEditing] = useState(false)
  const [full, setFull] = useState(false)
  const [draft, setDraft] = useState(d.content ?? '')
  useEffect(() => {
    if (!editing) setDraft(d.content ?? '')
  }, [d.content, editing])
  const save = (text: string): void => {
    if (text !== (d.content ?? '')) updateNode(id, { content: text })
  }
  const running = d.run?.status === 'running'
  return (
    <>
      <NodeFrame
        id={id}
        type="text"
        data={d}
        selected={!!selected}
        tools={
          <>
            <ToolButton label="Save as Subject" icon={<UserSquare2 className="size-4" />} onClick={() => saveAsSubject([id])} />
            <ToolButton label="Open the full editor" icon={<Maximize2 className="size-4" />} onClick={() => setFull(true)} />
            <ToolButton label="Edit text" icon={<Pencil className="size-4" />} onClick={() => setEditing(true)} />
            <ToolButton label="Duplicate" icon={<Copy className="size-4" />} onClick={() => (selectOnly([id]), duplicateSelection())} />
            <ToolButton label="Delete" danger icon={<Trash2 className="size-4" />} onClick={() => removeNodes([id])} />
          </>
        }
      >
        {editing ? (
          <textarea
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => (save(draft), setEditing(false))}
            onKeyDown={(e) => {
              if (e.key === 'Escape') (save(draft), setEditing(false))
              e.stopPropagation()
            }}
            className="nodrag nowheel selectable size-full resize-none bg-transparent p-4 text-[13px] leading-relaxed text-fg outline-none"
          />
        ) : (
          <div className={cn('nowheel size-full overflow-y-auto p-4 text-[13px] leading-relaxed', running && 'opacity-80')} onDoubleClick={(e) => (e.stopPropagation(), setEditing(true))}>
            {d.content ? (
              <div className="prose-stitch">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{d.content}</ReactMarkdown>
              </div>
            ) : (
              <span className="text-fg-3">Double click to start editing…</span>
            )}
          </div>
        )}
        {running && !d.content && <Running data={d} kind="text" />}
        <Failed data={d} />
      </NodeFrame>
      <Dialog open={full} onOpenChange={(o) => (!o && save(draft), setFull(o))} title="Edit text" width={720} footer={<Button variant="primary" onClick={() => (save(draft), setFull(false))}>Save</Button>}>
        <div className="p-5 max-md:p-4">
          <Textarea autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} className="min-h-[50vh] text-[13.5px] leading-relaxed" />
        </div>
      </Dialog>
    </>
  )
})

const GROUP_TINT: Record<string, string> = {
  accent: 'var(--accent)',
  'accent-2': 'var(--accent-2)',
  success: 'var(--success)',
  warning: 'var(--warning)',
  danger: 'var(--danger)',
  neutral: 'var(--fg-3)'
}

export const GroupNode = memo(function GroupNode({ id, data, selected }: NodeProps<FlowNode>): React.JSX.Element {
  const d = data as CanvasNodeData
  const tint = GROUP_TINT[d.color ?? 'accent'] ?? 'var(--accent)'
  const [running, setRunning] = useState(false)
  const count = useCanvas((s) => s.nodes.filter((n) => n.parentId === id).length)
  const only = useOnlySelected(id, !!selected)
  const media = useCanvas(useShallow((s) => s.nodes.filter((n) => n.parentId === id).map((n) => (n.data as CanvasNodeData).assetId).filter((a): a is ID => !!a)))
  const [editing, setEditing] = useState(false)
  return (
    <div className="relative size-full">
      <NodeResizer isVisible={!!selected} minWidth={240} minHeight={160} lineClassName="!border-[color-mix(in_oklab,var(--accent)_50%,transparent)]" handleClassName="!size-2.5 !rounded-full !border-0 !bg-[var(--accent)]" onResizeEnd={(_, p) => updateNode(id, { width: p.width, height: p.height })} />
      <div
        className={cn('size-full rounded-3xl border transition-[border-color]', selected ? 'border-[color-mix(in_oklab,var(--accent)_55%,transparent)]' : 'border-[color-mix(in_oklab,var(--fg)_10%,transparent)]')}
        style={{ background: `color-mix(in oklab, ${tint} 7%, transparent)` }}
      >
        <div className="canvas-group-handle flex h-10 cursor-grab items-center gap-2 px-4 active:cursor-grabbing">
          <span className="size-2.5 shrink-0 rounded-full" style={{ background: tint, boxShadow: `0 0 8px ${tint}` }} />
          {editing ? (
            <input
              autoFocus
              defaultValue={d.label}
              maxLength={80}
              onBlur={(e) => (updateNode(id, { label: e.target.value.trim() || 'Group' }), setEditing(false))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                e.stopPropagation()
              }}
              className="nodrag h-7 min-w-0 flex-1 bg-transparent text-[13px] font-semibold text-fg outline-none"
            />
          ) : (
            <span className="truncate text-[13px] font-semibold text-fg" onDoubleClick={() => setEditing(true)} title="Double-click to rename">
              {d.label}
            </span>
          )}
          <span className="text-[11.5px] text-fg-3">{count}</span>
        </div>
      </div>
      <NodeToolbar isVisible={only} position={Position.Top} offset={10}>
        <div className="glass-strong flex items-center gap-0.5 rounded-xl p-1 shadow-[var(--shadow-pop)]">
          <button
            type="button"
            disabled={running}
            onClick={async () => {
              setRunning(true)
              try {
                await runGroup(id)
              } finally {
                setRunning(false)
              }
            }}
            className="clay-accent flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-semibold disabled:opacity-60"
          >
            {running ? <Loader size={14} tone="current" /> : <Play className="size-3.5" />} Run Entire Group
          </button>
          <div className="mx-1 flex items-center gap-1">
            {Object.keys(GROUP_TINT).map((c) => (
              <button key={c} type="button" aria-label={`Colour ${c}`} onClick={() => updateNode(id, { color: c })} className={cn('size-4 rounded-full ring-offset-1 ring-offset-transparent transition', d.color === c && 'ring-2 ring-fg/70')} style={{ background: GROUP_TINT[c] }} />
            ))}
          </div>
          {media.length > 0 && (
            <ToolButton
              label="Download"
              icon={<Download className="size-4" />}
              onClick={() => {
                const list = media.map((a) => db.get('assets', a)).filter((a): a is Asset => !!a)
                void downloadAssets(list)
              }}
            />
          )}
          <ToolButton label="Ungroup" icon={<Ungroup className="size-4" />} onClick={() => ungroupNode(id)} />
          <ToolButton label="Delete" danger icon={<Trash2 className="size-4" />} onClick={() => removeNodes([id])} />
        </div>
      </NodeToolbar>
    </div>
  )
})

export const ScriptNode = memo(function ScriptNode({ id, data, selected }: NodeProps<FlowNode>): React.JSX.Element {
  const d = data as CanvasNodeData
  return (
    <NodeFrame
      id={id}
      type="script"
      data={d}
      selected={!!selected}
      panel={(d.script?.phase ?? 'initial') === 'initial'}
      tools={
        <>
          {d.script?.phase === 'ready' && <ScriptTools id={id} />}
          <ToolButton label="Open Node" icon={<Expand className="size-4" />} onClick={() => useCanvas.setState({ scriptOpen: id })} />
          <ToolButton label="Delete" danger icon={<Trash2 className="size-4" />} onClick={() => removeNodes([id])} />
        </>
      }
    >
      <ScriptBody id={id} data={d} />
    </NodeFrame>
  )
})

export const NODE_TYPES = { text: TextNode, image: ImageNode, video: VideoNode, audio: AudioNode, group: GroupNode, script: ScriptNode }
