// The Infinite Canvas's projects page (Loova's /infinite-canvas): the hero, the quick-create box — Agent, Image
// Generation or Video Generation: it makes a canvas and sends there — and every canvas, newest first (rename,
// duplicate, delete). This page took Generate's pictures and video.
import { motion } from 'motion/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { ArrowUp, Bot, Copy, Film, Image as ImageIcon, LayoutGrid, MoreHorizontal, Paperclip, Pencil, Plus, Trash2, X } from 'lucide-react'
import type { CanvasDoc, CanvasNodeData } from '@shared/canvas'
import type { Asset, ID } from '@shared/types'
import { MeshArt } from '@/components/art'
import { AssetThumb, pickAndImport } from '@/components/media'
import { Page } from '@/components/shell/page'
import { Segmented } from '@/components/ui/controls'
import { Input, Textarea } from '@/components/ui/input'
import { Dialog, Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { Button } from '@/components/ui/button'
import { stagger, rise } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { thumbUrl } from '@/lib/api'
import { NsfwVeil, useAssetNsfw } from '@/components/nsfw'
import { areaLlm } from '@/lib/llm'
import { db, useCollection, useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { startChat } from '@/features/create/runtime'
import { createCanvas, deleteCanvas, duplicateCanvas } from './store'

type Mode = 'agent' | 'image' | 'video'

const ago = (t: number): string => {
  const s = Math.max(1, Math.round((Date.now() - t) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.round(h / 24)
  return d < 30 ? `${d} day${d === 1 ? '' : 's'} ago` : new Date(t).toLocaleDateString()
}

export function CanvasHome(): React.JSX.Element {
  const canvases = useCollection('canvases')
  const navigate = useNavigate()
  const sorted = useMemo(() => [...canvases].sort((a, b) => b.updatedAt - a.updatedAt), [canvases])
  const start = async (): Promise<void> => navigate(`/canvas/${await createCanvas()}`)
  return (
    <Page>
      <div className="relative overflow-hidden border-b border-line">
        <div className="absolute inset-0 opacity-70">
          <MeshArt seed="infinite-canvas" live className="absolute inset-0" />
        </div>
        <div className="relative z-10 flex flex-col items-center gap-3 px-6 pt-14 pb-10 text-center max-md:pt-10">
          <span className="clay glow-accent flex h-7 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-semibold text-accent">
            <LayoutGrid className="size-3.5" /> Infinite Canvas
          </span>
          <h1 className="display max-w-3xl text-[44px] leading-[1.05] uppercase max-md:text-[30px]">Your infinite space to create without limits.</h1>
          <p className="max-w-xl text-[13.5px] text-fg-2">Ideas, references, pictures, clips and sound as connected nodes — on your own GPUs.</p>
          <QuickCreate />
        </div>
      </div>
      <div className="px-8 py-7 max-md:px-4 max-md:py-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-[15px] font-semibold text-fg">All Projects</h2>
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => void start()}>
            Create New Project
          </Button>
        </div>
        {!sorted.length ? (
          <div className="glass flex flex-col items-center gap-3 rounded-3xl px-6 py-14 text-center">
            <p className="text-[16px] font-semibold text-fg">No projects yet</p>
            <p className="text-[12.5px] text-fg-3">Create a canvas to explore ideas and generate images and videos.</p>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => void start()}>
              Start creating
            </Button>
          </div>
        ) : (
          <motion.div variants={stagger()} initial="initial" animate="animate" className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-4 max-md:grid-cols-2 max-md:gap-2.5">
            <motion.button variants={rise} type="button" onClick={() => void start()} className="milled flex aspect-[4/3] flex-col items-center justify-center gap-2 rounded-2xl text-[12.5px] text-fg-2 hover:text-fg">
              <Plus className="size-5" /> New Project
            </motion.button>
            {sorted.map((c) => (
              <ProjectCard key={c.id} c={c} />
            ))}
          </motion.div>
        )}
      </div>
    </Page>
  )
}

function ProjectCard({ c }: { c: CanvasDoc }): React.JSX.Element {
  const navigate = useNavigate()
  const cover = useDoc('assets', c.coverAssetId ?? c.nodes.map((n) => (n.data as CanvasNodeData).assetId).find(Boolean))
  const [renaming, setRenaming] = useState(false)
  const [confirm, setConfirm] = useState(false)
  return (
    <motion.div variants={rise} className="group/p relative">
      <button type="button" onClick={() => navigate(`/canvas/${c.id}`)} className="glass relative block aspect-[4/3] w-full overflow-hidden rounded-2xl text-left transition hover:border-[color-mix(in_oklab,var(--accent)_40%,var(--line))]">
        {cover && (cover.kind === 'image' || cover.kind === 'video') ? <Cover asset={cover} /> : <MeshArt seed={c.id} className="absolute inset-0" icon={<LayoutGrid />} />}
        <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/30 to-transparent px-3 pt-10 pb-2.5">
          <span className="block truncate text-[13px] font-semibold text-white">{c.title}</span>
          <span className="block text-[11px] text-white/65">
            Updated {ago(c.updatedAt)} · {c.nodes.length} node{c.nodes.length === 1 ? '' : 's'}
          </span>
        </span>
      </button>
      <Menu
        align="end"
        trigger={
          <button type="button" aria-label="More actions" className="clay-btn absolute top-2 right-2 flex size-7 items-center justify-center rounded-full text-fg-2 opacity-0 transition group-hover/p:opacity-100 max-md:opacity-100">
            <MoreHorizontal className="size-4" />
          </button>
        }
      >
        <MenuItem icon={<Pencil />} onSelect={() => setTimeout(() => setRenaming(true), 0)}>
          Rename
        </MenuItem>
        <MenuItem
          icon={<Copy />}
          onSelect={async () => {
            const id = await duplicateCanvas(c.id)
            if (id) toast.success('Project duplicated')
          }}
        >
          Duplicate project
        </MenuItem>
        <MenuSeparator />
        <MenuItem danger icon={<Trash2 />} onSelect={() => setTimeout(() => setConfirm(true), 0)}>
          Delete
        </MenuItem>
      </Menu>
      <RenameDialog open={renaming} title={c.title} onClose={() => setRenaming(false)} onSave={(t) => void db.update('canvases', c.id, (cur) => ({ ...cur, title: t, updatedAt: Date.now() }))} />
      <Dialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Delete project"
        description="It goes to the Trash with everything on it; restore it from there."
        width={400}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirm(false)}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => (void deleteCanvas(c.id), setConfirm(false), toast.success('Project deleted'))}>
              Delete
            </Button>
          </>
        }
      >
        <span />
      </Dialog>
    </motion.div>
  )
}

/** A project's picture: its newest result (a clip by its poster), veiled when it's NSFW. */
function Cover({ asset }: { asset: Asset }): React.JSX.Element {
  const nsfw = useAssetNsfw(asset)
  const src = asset.kind === 'video' ? (asset.thumbPath ? thumbUrl(asset.thumbPath, 640) : '') : thumbUrl(asset.path, 640)
  return (
    <span className="absolute inset-0">
      <NsfwVeil state={nsfw} className="size-full">
        {src ? <img src={src} alt="" draggable={false} className="size-full object-cover transition-transform duration-700 ease-out group-hover/p:scale-[1.03]" /> : <MeshArt seed={asset.id} className="size-full" />}
      </NsfwVeil>
    </span>
  )
}

function RenameDialog({ open, title, onClose, onSave }: { open: boolean; title: string; onClose: () => void; onSave: (t: string) => void }): React.JSX.Element {
  const [v, setV] = useState(title)
  // each time it opens, it starts from the name as it is now
  useEffect(() => {
    if (open) setV(title)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Rename"
      width={380}
      footer={
        <Button variant="primary" disabled={!v.trim()} onClick={() => (onSave(v.trim().slice(0, 120)), onClose())}>
          Save
        </Button>
      }
    >
      <div className="p-5">
        <Input autoFocus value={v} onChange={(e) => setV(e.target.value)} placeholder="Enter a name" maxLength={120} onKeyDown={(e) => e.key === 'Enter' && v.trim() && (onSave(v.trim()), onClose())} />
      </div>
    </Dialog>
  )
}

/**
 * Loova's quick create: Agent (the Canvas Agent takes the idea), Image Generation or Video Generation (a node with the
 * prompt, rendered) — "Create canvas and send". Attached files go on the canvas as references.
 */
function QuickCreate(): React.JSX.Element {
  const navigate = useNavigate()
  const [mode, setMode] = useState<Mode>('agent')
  const [text, setText] = useState('')
  const [files, setFiles] = useState<Asset[]>([])
  const [busy, setBusy] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const send = async (): Promise<void> => {
    const prompt = text.trim()
    if (!prompt) return
    setBusy(true)
    try {
      const id = await createCanvas(prompt.split(/\s+/).slice(0, 6).join(' ').slice(0, 60) || 'Untitled Canvas')
      const { openCanvas, addNode, connect, saveNow, setAgentChat, setPanel } = await import('./store')
      await openCanvas(id)
      // attached files on the canvas first
      const refs: ID[] = files.map((a, k) => addNode(a.kind === 'video' ? 'video' : a.kind === 'audio' ? 'audio' : 'image', { x: 100, y: 100 + k * 400 }, { assetId: a.id, takes: [a.id], source: 'upload', label: a.name.slice(0, 60), naturalWidth: a.width, naturalHeight: a.height }, { select: false }))
      if (mode === 'agent') {
        setPanel('agent', true)
        const chatId = await startChat(prompt, files.map((a) => a.id), { askBeforeGenerating: false, agent: { agentId: 'canvas' }, llm: areaLlm('canvas') })
        setAgentChat(chatId)
      } else {
        const nid = addNode(mode, { x: refs.length ? 560 : 100, y: 100 }, { gen: { prompt, params: {}, ...(mode === 'image' ? { count: 1 } : {}) } })
        for (const r of refs) connect(r, nid)
        await saveNow()
        const { runNode } = await import('./run')
        await runNode(nid)
      }
      await saveNow()
      navigate(`/canvas/${id}`)
    } catch (err) {
      toast.error('The canvas was created, but generation could not start. You can retry from the canvas.', String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="glass-strong mt-4 flex w-full max-w-[640px] flex-col gap-2 rounded-[24px] p-3 text-left shadow-[var(--shadow-pop)]">
      {files.length > 0 && (
        <div className="flex gap-2">
          {files.map((a) => (
            <div key={a.id} className="group/f relative size-14 overflow-hidden rounded-xl border border-line">
              <AssetThumb asset={a} className="size-full" rounded="rounded-none" hoverPlay={false} />
              <button type="button" aria-label="Remove attachment" onClick={() => setFiles((l) => l.filter((x) => x.id !== a.id))} className="absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full bg-black/60 text-white opacity-0 group-hover/f:opacity-100">
                <X className="size-2.5" />
              </button>
            </div>
          ))}
        </div>
      )}
      <Textarea
        ref={area}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={mode === 'agent' ? 'Describe what you want to create…' : mode === 'image' ? 'Describe the picture…' : 'Describe the clip — its shots, motion and sound…'}
        className="max-h-[200px] min-h-[52px] border-0 bg-transparent px-1.5 text-[13.5px] shadow-none"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            void send()
          }
        }}
      />
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label="Upload reference files"
          onClick={async () => {
            const got = await pickAndImport('image', true)
            setFiles((l) => [...l, ...got.filter((a) => !l.some((x) => x.id === a.id))].slice(0, 8))
          }}
          className="clay-btn flex size-9 items-center justify-center rounded-full text-fg-2 hover:text-fg"
        >
          <Paperclip className="size-4" />
        </button>
        <Segmented
          size="sm"
          value={mode}
          onChange={setMode}
          items={[
            { value: 'agent', label: 'Agent', icon: <Bot className="size-3.5" /> },
            { value: 'image', label: 'Image Generation', icon: <ImageIcon className="size-3.5" /> },
            { value: 'video', label: 'Video Generation', icon: <Film className="size-3.5" /> }
          ]}
        />
        <span className="flex-1" />
        <button type="button" aria-label="Create canvas and send" disabled={busy || !text.trim()} onClick={() => void send()} className={cn('clay-accent flex size-9 items-center justify-center rounded-full disabled:opacity-50')}>
          <ArrowUp className="size-4" />
        </button>
      </div>
    </div>
  )
}
