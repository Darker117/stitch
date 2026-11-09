// Asset management (Loova's, lower-left): Canvas = find and locate this canvas's nodes (search, filter by kind,
// inside groups); Assets = reusable media — Favorites (what "Save as Asset" keeps) and the library; Subject = named sets
// of references (Subjects saved here, and Stitch's characters — their portrait and sheet), applied to the canvas.
import { useReactFlow } from '@xyflow/react'
import { motion } from 'motion/react'
import { useMemo, useState } from 'react'
import { Folder, Plus, Star, Trash2, UserRound, X } from 'lucide-react'
import { nanoid } from 'nanoid'
import { absolutePosition, nodeSize, type CanvasNodeData, type CanvasNodeType, type CanvasSubject } from '@shared/canvas'
import type { Asset, Character, ID } from '@shared/types'
import { MeshArt } from '@/components/art'
import { AssetThumb, pickAndImport } from '@/components/media'
import { Button } from '@/components/ui/button'
import { Tabs } from '@/components/ui/controls'
import { Input, SearchField } from '@/components/ui/input'
import { Dialog, Select } from '@/components/ui/overlay'
import { cn } from '@/lib/utils'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { NODE_ICON } from './nodes'
import { docNow, selectOnly, setPanel, useCanvas } from './store'

type Tab = 'canvas' | 'assets' | 'subject'

export function AssetPanel({ onApply }: { onApply: (assets: Asset[]) => void }): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('canvas')
  return (
    <motion.aside
      initial={{ x: -24, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      exit={{ x: -24, opacity: 0 }}
      transition={{ duration: 0.22 }}
      className="glass-strong absolute inset-y-3 left-3 z-30 flex w-[300px] flex-col overflow-hidden rounded-2xl shadow-[var(--shadow-pop)] max-md:inset-x-3 max-md:w-auto"
    >
      <div className="flex h-12 shrink-0 items-center justify-between pr-2 pl-4">
        <span className="text-[13.5px] font-semibold text-fg">Asset management</span>
        <button type="button" aria-label="Close" onClick={() => setPanel('assets', false)} className="flex size-8 items-center justify-center rounded-full text-fg-2 hover:bg-white/[0.07] hover:text-fg">
          <X className="size-4" />
        </button>
      </div>
      <div className="px-3">
        <Tabs value={tab} onChange={setTab} items={[{ value: 'canvas', label: 'Canvas' }, { value: 'assets', label: 'Assets' }, { value: 'subject', label: 'Subject' }]} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">{tab === 'canvas' ? <CanvasTab /> : tab === 'assets' ? <AssetsTab onApply={onApply} /> : <SubjectTab onApply={onApply} />}</div>
    </motion.aside>
  )
}

function CanvasTab(): React.JSX.Element {
  const nodes = useCanvas((s) => s.nodes)
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<'all' | CanvasNodeType>('all')
  const flow = useReactFlow()
  const shown = nodes.filter((n) => (kind === 'all' || n.type === kind) && (n.data as CanvasNodeData).label.toLowerCase().includes(q.toLowerCase()))
  const locate = (id: ID): void => {
    const doc = docNow()
    const n = doc.nodes.find((x) => x.id === id)
    if (!n) return
    const p = absolutePosition(n, doc.nodes)
    const s = nodeSize(n)
    selectOnly([id])
    void flow.setCenter(p.x + s.width / 2, p.y + s.height / 2, { zoom: Math.max(flow.getZoom(), 0.6), duration: 400 })
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <SearchField value={q} onChange={setQ} placeholder="Search nodes" className="min-w-0 flex-1" />
        <Select value={kind} onChange={(v) => setKind(v as typeof kind)} options={[{ value: 'all', label: 'All' }, { value: 'text', label: 'Text' }, { value: 'image', label: 'Image' }, { value: 'video', label: 'Video' }, { value: 'audio', label: 'Audio' }, { value: 'group', label: 'Group' }]} className="w-24" />
      </div>
      {!shown.length && <p className="px-2 py-6 text-center text-[12px] text-fg-3">{nodes.length ? 'No matching results' : 'No nodes on the canvas yet'}</p>}
      {shown.map((n) => {
        const d = n.data as CanvasNodeData
        const asset = d.assetId ? db.get('assets', d.assetId) : undefined
        return (
          <button key={n.id} type="button" onClick={() => locate(n.id)} className={cn('flex items-center gap-2.5 rounded-xl p-1.5 text-left transition hover:bg-white/[0.05]', n.parentId && 'ml-4', n.selected && 'bg-white/[0.06]')}>
            <span className="milled flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg text-fg-3">
              {asset && (asset.kind === 'image' || asset.kind === 'video') ? <AssetThumb asset={asset} className="size-full" rounded="rounded-lg" hoverPlay={false} /> : NODE_ICON[n.type as CanvasNodeType]('size-4')}
            </span>
            <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg">{d.label}</span>
          </button>
        )
      })}
    </div>
  )
}

function AssetsTab({ onApply }: { onApply: (assets: Asset[]) => void }): React.JSX.Element {
  const assets = useCollection('assets')
  const [q, setQ] = useState('')
  const [folder, setFolder] = useState<'favorites' | 'library' | null>(null)
  const media = useMemo(() => assets.filter((a) => (a.kind === 'image' || a.kind === 'video' || a.kind === 'audio') && !a.trashedAt), [assets])
  const favorites = media.filter((a) => a.favorite)
  const list = (folder === 'favorites' ? favorites : media).filter((a) => !q || a.name.toLowerCase().includes(q.toLowerCase()))
  const [limit, setLimit] = useState(60)
  if (!folder)
    return (
      <div className="flex flex-col gap-2">
        <SearchField value={q} onChange={setQ} placeholder="Enter a search term" />
        {(
          [
            ['favorites', 'Favorites', favorites.length, <Star key="f" className="size-4" />],
            ['library', 'All media', media.length, <Folder key="l" className="size-4" />]
          ] as const
        ).map(([k, label, count, icon]) => (
          <button key={k} type="button" onClick={() => setFolder(k)} className="flex items-center gap-2.5 rounded-xl p-2 text-left transition hover:bg-white/[0.05]">
            <span className="clay glow-accent flex size-9 items-center justify-center rounded-lg text-accent">{icon}</span>
            <span className="flex-1 text-[12.5px] text-fg">{label}</span>
            <span className="text-[11.5px] text-fg-3">{count}</span>
          </button>
        ))}
      </div>
    )
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setFolder(null)} className="text-[12px] font-semibold text-accent">
          ‹ {folder === 'favorites' ? 'Favorites' : 'All media'}
        </button>
        <span className="flex-1" />
        <span className="text-[11px] text-fg-3">{list.length} Assets</span>
      </div>
      <SearchField value={q} onChange={setQ} placeholder="Enter a search term" />
      {!list.length && <p className="px-2 py-6 text-center text-[12px] text-fg-3">{folder === 'favorites' ? 'Save a node as an Asset to keep it here.' : 'No assets in this folder'}</p>}
      <div className="grid grid-cols-2 gap-2">
        {list.slice(0, limit).map((a) => (
          <div key={a.id} className="group/a relative">
            <AssetThumb asset={a} className="aspect-square w-full rounded-xl" />
            <button type="button" onClick={() => (onApply([a]), toast.success('1 item added to canvas'))} className="clay-btn absolute inset-x-1.5 bottom-1.5 h-7 rounded-full text-[11px] text-fg opacity-0 transition group-hover/a:opacity-100">
              Apply to Canvas
            </button>
          </div>
        ))}
      </div>
      {list.length > limit && (
        <button type="button" onClick={() => setLimit((l) => l + 60)} className="clay-btn h-8 rounded-full text-[12px] text-fg-2">
          More
        </button>
      )}
    </div>
  )
}

function SubjectTab({ onApply }: { onApply: (assets: Asset[]) => void }): React.JSX.Element {
  const subjects = useCollection('canvasSubjects')
  const characters = useCollection('characters')
  const [q, setQ] = useState('')
  const [creating, setCreating] = useState(false)
  const [open, setOpen] = useState<{ subject?: CanvasSubject; character?: Character } | null>(null)
  const hit = (name: string): boolean => !q || name.toLowerCase().includes(q.toLowerCase())
  const withPictures = characters.filter((c) => c.referenceAssetId || Object.values(c.sheet ?? {}).some(Boolean))
  return (
    <div className="flex flex-col gap-3">
      <SearchField value={q} onChange={setQ} placeholder="Enter a search term" />
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => setCreating(true)} className="milled flex aspect-square flex-col items-center justify-center gap-1.5 rounded-xl text-[11.5px] text-fg-3 hover:text-fg">
          <Plus className="size-4" /> Create New Subject
        </button>
        {subjects.filter((s) => hit(s.name)).map((s) => (
          <SubjectTile key={s.id} name={s.name} assetId={s.items.find((i) => i.assetId)?.assetId} seed={s.id} count={s.items.length} onClick={() => setOpen({ subject: s })} />
        ))}
        {withPictures.filter((c) => hit(c.name)).map((c) => (
          <SubjectTile key={c.id} name={c.name} assetId={c.referenceAssetId ?? Object.values(c.sheet ?? {}).find(Boolean)} seed={c.id} count={1 + Object.values(c.sheet ?? {}).filter(Boolean).length} character onClick={() => setOpen({ character: c })} />
        ))}
      </div>
      <SubjectEditor open={creating} onClose={() => setCreating(false)} />
      <SubjectView view={open} onClose={() => setOpen(null)} onApply={onApply} />
    </div>
  )
}

function SubjectTile({ name, assetId, seed, count, character, onClick }: { name: string; assetId?: ID; seed: string; count: number; character?: boolean; onClick: () => void }): React.JSX.Element {
  const asset = assetId ? db.get('assets', assetId) : undefined
  return (
    <button type="button" onClick={onClick} className="group/s relative aspect-square overflow-hidden rounded-xl border border-line text-left">
      {asset ? (
        <span className="absolute inset-0">
          <AssetThumb asset={asset} className="size-full" rounded="rounded-none" hoverPlay={false} />
        </span>
      ) : (
        <MeshArt seed={seed} className="absolute inset-0" />
      )}
      <span className="absolute inset-x-0 bottom-0 flex items-center gap-1 bg-gradient-to-t from-black/75 to-transparent px-2 pt-6 pb-1.5 text-[11.5px] text-white">
        {character && <UserRound className="size-3 shrink-0" />}
        <span className="truncate">{name}</span>
        <span className="ml-auto text-white/60">{count}</span>
      </span>
    </button>
  )
}

/** Create a Subject: a name and its items — uploads, or nodes picked on the canvas. */
function SubjectEditor({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const [name, setName] = useState('')
  const [items, setItems] = useState<ID[]>([])
  const fromCanvas = useCanvas((s) => s.nodes.filter((n) => n.selected && (n.data as CanvasNodeData).assetId).map((n) => (n.data as CanvasNodeData).assetId as ID).join(','))
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Create New Subject"
      width={460}
      footer={
        <Button
          variant="primary"
          disabled={!name.trim() || !items.length}
          onClick={async () => {
            await db.put('canvasSubjects', { id: nanoid(), name: name.trim().slice(0, 120), items: items.map((assetId) => ({ assetId })), createdAt: Date.now(), updatedAt: Date.now() })
            toast.success('Subject saved')
            setName('')
            setItems([])
            onClose()
          }}
        >
          Save
        </Button>
      }
    >
      <div className="flex flex-col gap-3 p-5 max-md:p-4">
        <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Enter a subject name" maxLength={120} />
        <div className="flex flex-wrap gap-2">
          {items.map((id) => {
            const a = db.get('assets', id)
            return (
              <div key={id} className="group/i relative size-16 overflow-hidden rounded-lg border border-line">
                {a && <AssetThumb asset={a} className="size-full" rounded="rounded-none" hoverPlay={false} />}
                <button type="button" aria-label="Remove item" onClick={() => setItems((l) => l.filter((x) => x !== id))} className="absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full bg-black/60 text-white opacity-0 group-hover/i:opacity-100">
                  <X className="size-2.5" />
                </button>
              </div>
            )
          })}
        </div>
        <div className="flex gap-2">
          <Button
            variant="secondary"
            onClick={async () => {
              const got = await pickAndImport('image', true)
              setItems((l) => [...l, ...got.map((a) => a.id).filter((x) => !l.includes(x))])
            }}
          >
            Upload
          </Button>
          <Button variant="secondary" disabled={!fromCanvas} onClick={() => setItems((l) => [...l, ...fromCanvas.split(',').filter((x) => x && !l.includes(x))])}>
            Add selected nodes
          </Button>
        </div>
        <p className="text-[11.5px] text-fg-3">Select nodes on the canvas, then “Add selected nodes”.</p>
      </div>
    </Dialog>
  )
}

function SubjectView({ view, onClose, onApply }: { view: { subject?: CanvasSubject; character?: Character } | null; onClose: () => void; onApply: (assets: Asset[]) => void }): React.JSX.Element {
  const ids: ID[] = view?.subject ? view.subject.items.map((i) => i.assetId).filter((x): x is ID => !!x) : view?.character ? [view.character.referenceAssetId, ...Object.values(view.character.sheet ?? {})].filter((x): x is ID => !!x) : []
  const name = view?.subject?.name ?? view?.character?.name ?? ''
  return (
    <Dialog
      open={!!view}
      onOpenChange={(o) => !o && onClose()}
      title={name}
      width={520}
      footer={
        <div className="flex w-full items-center gap-2">
          {view?.subject && (
            <Button
              variant="ghost"
              icon={<Trash2 className="size-3.5" />}
              onClick={async () => {
                await db.remove('canvasSubjects', view.subject!.id)
                onClose()
              }}
            >
              Delete
            </Button>
          )}
          <span className="flex-1" />
          <Button
            variant="primary"
            disabled={!ids.length}
            onClick={() => {
              const assets = [...new Set(ids)].map((id) => db.get('assets', id)).filter((a): a is Asset => !!a)
              onApply(assets)
              onClose()
            }}
          >
            Apply to Canvas
          </Button>
        </div>
      }
    >
      <div className="grid grid-cols-3 gap-2 p-5 max-md:p-4">
        {[...new Set(ids)].map((id) => {
          const a = db.get('assets', id)
          return a ? <AssetThumb key={id} asset={a} className="aspect-square w-full rounded-xl" /> : null
        })}
        {!ids.length && <p className="col-span-3 py-6 text-center text-[12px] text-fg-3">Nothing in it yet.</p>}
      </div>
    </Dialog>
  )
}

