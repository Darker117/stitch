// Pictures for a 3D model from what the library already holds: a character (their sheet's front, profiles and back
// become the four views — `@shared/three-d sheetViews`) or any stack of pictures (a character's, a story's stills, a
// production's sheet, a chat's renders…): its pictures picked in order — front, left side, back, right side.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, Check, Layers, UserRound, UsersRound } from 'lucide-react'
import type { Character, ID } from '@shared/types'
import { sheetViews, VIEW_LABEL, VIEW_SLOTS, type Views } from '@shared/three-d'
import { cn, pluralize } from '@/lib/utils'
import { thumbUrl } from '@/lib/api'
import { characterRefs } from '@/lib/characters'
import { ease } from '@/lib/motion'
import { db, useCollection, useDocs } from '@/stores/db'
import { stackGroups, type Stack } from '@/features/assets/stacks'
import { useStackOptions } from '@/features/assets/options'
import { AssetThumb } from '@/components/media'
import { NsfwCharacterImg } from '@/components/nsfw'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { EmptyState } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'

export type ViewsSource = 'characters' | 'stacks'

/** A character's face (their reference picture), blurred like everywhere else when they're NSFW. */
function Face({ c, className }: { c: Character; className?: string }): React.JSX.Element {
  const ref = useDocs('assets', characterRefs(c, 1))[0]
  return (
    <span className={cn('relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-grad ring-1 ring-white/20', className)}>
      {ref ? <NsfwCharacterImg id={c.id} src={thumbUrl(ref.path, 96)} className="absolute inset-0 size-full object-cover" /> : <UserRound className="size-[60%] text-white" />}
    </span>
  )
}

/** A character's views, only pictures that are still there. */
function viewsOf(c: Character): Views {
  const v = sheetViews(c.sheet as Record<string, string>, c.referenceAssetId)
  return Object.fromEntries(Object.entries(v).filter(([, id]) => !!id && !!db.get('assets', id))) as Views
}

function CharacterTile({ c, onPick }: { c: Character; onPick: () => void }): React.JSX.Element {
  const views = viewsOf(c)
  const ids = VIEW_SLOTS.map((s) => views[s]).filter((x): x is ID => !!x)
  const assets = useDocs('assets', ids)
  return (
    <button onClick={onPick} className="clay-btn flex flex-col gap-2 rounded-xl p-2.5 text-left">
      <div className="flex items-center gap-2">
        <Face c={c} className="size-7" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-semibold">{c.name}</div>
          <div className="text-[10.5px] text-fg-3">{ids.length > 1 ? `${ids.length} views from the sheet` : 'One picture'}</div>
        </div>
      </div>
      <div className="grid grid-cols-4 gap-1">
        {VIEW_SLOTS.map((s, i) => {
          const a = assets.find((x) => x?.id === views[s])
          return a ? (
            <AssetThumb key={s} asset={a} className="aspect-square" rounded="rounded-md" hoverPlay={false} />
          ) : (
            <span key={s} className="milled grid aspect-square place-items-center rounded-md text-[9px] text-fg-3">
              {i ? '' : '—'}
            </span>
          )
        })}
      </div>
    </button>
  )
}

function Characters({ onPick }: { onPick: (views: Views, from: string) => void }): React.JSX.Element {
  const characters = useCollection('characters')
  const list = useMemo(() => characters.filter((c) => Object.keys(viewsOf(c)).length > 0).sort((a, b) => b.updatedAt - a.updatedAt), [characters])
  if (!list.length) return <EmptyState icon={<UsersRound />} title="No characters with pictures yet" body="Give a character a portrait or a sheet on the Characters page — its front, sides and back become the views." />
  return (
    <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
      {list.map((c) => (
        <CharacterTile key={c.id} c={c} onPick={() => onPick(viewsOf(c), `${c.name}’s sheet`)} />
      ))}
    </div>
  )
}

function StackTile({ s, onOpen }: { s: Stack; onOpen: () => void }): React.JSX.Element {
  return (
    <button onClick={onOpen} className="clay-btn flex items-center gap-3 rounded-xl p-2 text-left">
      <div className="relative size-12 shrink-0">
        {s.items.slice(0, 3).map((a, i) => (
          <AssetThumb key={a.id} asset={a} hoverPlay={false} rounded="rounded-lg" className={cn('absolute inset-0 size-12 shadow-[0_4px_10px_-4px_rgb(0_0_0/0.6)]', i === 1 && 'translate-x-1 -rotate-6', i === 2 && '-translate-x-1 rotate-6')} />
        ))}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-semibold">{s.name}</div>
        <div className="text-[10.5px] text-fg-3">{pluralize(s.items.length, 'picture')}</div>
      </div>
    </button>
  )
}

function Stacks({ onPick }: { onPick: (views: Views, from: string) => void }): React.JSX.Element {
  const assets = useCollection('assets')
  const characters = useCollection('characters')
  const flows = useCollection('flows')
  const opts = useStackOptions()
  const [open, setOpen] = useState<string | null>(null)
  const [order, setOrder] = useState<ID[]>([])
  const stacks = useMemo(() => {
    const pictures = assets.filter((a) => a.kind === 'image' && !a.hidden)
    const { groups } = stackGroups(pictures, characters, flows, opts)
    return [...groups.values()].filter((s) => s.items.length > 0).sort((a, b) => b.items[0].createdAt - a.items[0].createdAt)
  }, [assets, characters, flows, opts])
  const stack = stacks.find((s) => s.key === open)

  if (stack) {
    const toggle = (id: ID): void => setOrder((o) => (o.includes(id) ? o.filter((x) => x !== id) : o.length < 4 ? [...o, id] : o))
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Button size="xs" variant="ghost" icon={<ArrowLeft className="size-3" />} onClick={() => (setOpen(null), setOrder([]))}>
            Stacks
          </Button>
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold">{stack.name}</span>
        </div>
        <p className="text-[11.5px] text-fg-3">Pick the pictures in order: {VIEW_SLOTS.map((s) => VIEW_LABEL[s].toLowerCase()).join(', ')} — one is enough, four make every side.</p>
        <div className="grid max-h-[46vh] grid-cols-5 gap-1.5 overflow-y-auto pr-1 max-md:grid-cols-3">
          {stack.items.slice(0, 240).map((a) => {
            const at = order.indexOf(a.id)
            return (
              <AssetThumb key={a.id} asset={a} className="aspect-square" hoverPlay={false} selected={at >= 0} onClick={() => toggle(a.id)}>
                {at >= 0 && <span className="absolute top-1 left-1 rounded-full bg-grad px-1.5 py-0.5 text-[9.5px] font-semibold text-white">{VIEW_LABEL[VIEW_SLOTS[at]]}</span>}
              </AssetThumb>
            )
          })}
        </div>
        <div className="flex justify-end">
          <Button variant="primary" size="sm" disabled={!order.length} icon={<Check className="size-3.5" />} onClick={() => onPick(Object.fromEntries(order.map((id, i) => [VIEW_SLOTS[i], id])) as Views, stack.name)}>
            {order.length > 1 ? `Use these ${order.length} views` : 'Use this picture'}
          </Button>
        </div>
      </div>
    )
  }
  if (!stacks.length) return <EmptyState icon={<Layers />} title="No stacks of pictures yet" body="Pictures made for a character, a story, a production or a chat gather in stacks on the Assets page." />
  return (
    <div className="grid max-h-[52vh] grid-cols-2 gap-2 overflow-y-auto pr-1 max-md:grid-cols-1">
      {stacks.map((s) => (
        <StackTile key={s.key} s={s} onOpen={() => (setOpen(s.key), setOrder([]))} />
      ))}
    </div>
  )
}

export function ViewsDialog({ open, onOpenChange, source, onSource, onPick }: { open: boolean; onOpenChange: (o: boolean) => void; source: ViewsSource; onSource: (s: ViewsSource) => void; onPick: (views: Views, from: string) => void }): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} width={620} title="Pictures to model" description="A character’s sheet gives the front, both sides and the back; from a stack, pick the pictures in that order.">
      <div className="flex flex-col gap-3 px-5 pb-5">
        <Segmented
          value={source}
          onChange={onSource}
          items={[
            { value: 'characters', label: 'Characters', icon: <UsersRound /> },
            { value: 'stacks', label: 'Stacks', icon: <Layers /> }
          ]}
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
        />
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={source} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.18, ease }}>
            {open && (source === 'characters' ? <Characters onPick={onPick} /> : <Stacks onPick={onPick} />)}
          </motion.div>
        </AnimatePresence>
      </div>
    </Dialog>
  )
}
