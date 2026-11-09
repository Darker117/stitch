// Generation History (Loova's): every picture, clip and sound made on a canvas, newest first — Use puts one on this
// canvas, Download keeps a copy, Delete takes it out of the library (asks first, like everywhere in Stitch).
import { useMemo, useState } from 'react'
import { Download, Plus, Trash2 } from 'lucide-react'
import type { Asset } from '@shared/types'
import { AssetThumb, downloadAssets } from '@/components/media'
import { Segmented } from '@/components/ui/controls'
import { Dialog, Tooltip } from '@/components/ui/overlay'
import { askToDelete } from '@/features/assets/ask-delete'
import { useCollection } from '@/stores/db'
import { setPanel, useCanvas } from './store'

export function HistoryDialog({ onUse }: { onUse: (a: Asset) => void }): React.JSX.Element {
  const open = useCanvas((s) => s.panels.history)
  const assets = useCollection('assets', open)
  const [kind, setKind] = useState<'all' | 'image' | 'video' | 'audio'>('all')
  const [limit, setLimit] = useState(60)
  const made = useMemo(() => assets.filter((a) => a.origin?.type === 'canvas' && (kind === 'all' || a.kind === kind)).sort((a, b) => b.createdAt - a.createdAt), [assets, kind])
  return (
    <Dialog open={open} onOpenChange={(o) => setPanel('history', o)} title="Generation History" width={760}>
      <div className="flex flex-col gap-3 p-5 max-md:p-4">
        <Segmented size="sm" value={kind} onChange={setKind} items={[{ value: 'all', label: 'All' }, { value: 'image', label: 'Images' }, { value: 'video', label: 'Videos' }, { value: 'audio', label: 'Audio' }]} />
        {!made.length && <p className="py-16 text-center text-[12.5px] text-fg-3">No assets</p>}
        <div className="grid max-h-[60vh] grid-cols-4 gap-2 overflow-y-auto max-md:grid-cols-2">
          {made.slice(0, limit).map((a) => (
            <div key={a.id} className="group/h relative">
              <AssetThumb asset={a} className="aspect-square w-full" />
              <div className="absolute inset-x-1.5 bottom-1.5 flex gap-1 opacity-0 transition group-hover/h:opacity-100 max-md:opacity-100">
                <button type="button" onClick={() => (onUse(a), setPanel('history', false))} className="clay-btn flex h-7 flex-1 items-center justify-center gap-1 rounded-full text-[11px] text-fg">
                  <Plus className="size-3" /> Use
                </button>
                <Tooltip content="Download">
                  <button type="button" aria-label="Download" onClick={() => void downloadAssets([a])} className="clay-btn flex size-7 items-center justify-center rounded-full text-fg-2">
                    <Download className="size-3" />
                  </button>
                </Tooltip>
                <Tooltip content="Delete">
                  <button type="button" aria-label="Delete" onClick={() => void askToDelete([a.id])} className="clay-btn flex size-7 items-center justify-center rounded-full text-fg-2 hover:text-danger">
                    <Trash2 className="size-3" />
                  </button>
                </Tooltip>
              </div>
            </div>
          ))}
        </div>
        {made.length > limit && (
          <button type="button" onClick={() => setLimit((l) => l + 60)} className="clay-btn h-8 self-center rounded-full px-4 text-[12px] text-fg-2">
            More
          </button>
        )}
      </div>
    </Dialog>
  )
}
