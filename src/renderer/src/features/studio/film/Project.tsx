// The lower-left panel group, as in Premiere: Project (the project's items — sequences, media, graphics, bins — drag
// them onto the timeline; New Item: bars and tone, black video, colour matte, adjustment layer, counting leader),
// Library (Stitch's library, the Media Browser), Effects (every effect and transition FilmCraft has, by folder,
// searchable: drag onto a clip or a cut, or double-click to apply to the selection), Markers and History.
import { useMemo, useState, type ReactNode } from 'react'
import { AudioLines, ChevronRight, Clapperboard, Film, Folder, Image as ImageIcon, Layers, Plus, Search, Sparkles, Type, Undo2 } from 'lucide-react'
import type { FilmEffectInfo, FilmItem } from '@shared/craft'
import { cn } from '@/lib/utils'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { EmptyState, Spinner } from '@/components/ui/misc'
import { ACCEPT, importFiles } from '@/components/media'
import { invoke } from '@/lib/api'
import { clock } from '../clock'
import { AssetsPanel } from '../AssetsPanel'
import { timecode } from '../model'
import { useEffectList } from './catalog'
import { EFFECT_MIME, ITEM_MIME } from './Timeline'
import { film, useFilm } from './store'

/** Files from this PC into the library and the project (any picture, clip or sound). */
async function importMedia(): Promise<void> {
  const paths = await invoke('sys:pickFiles', { multi: true, filters: [{ name: 'Media', extensions: [...ACCEPT.video, ...ACCEPT.image, ...ACCEPT.audio] }] })
  if (!paths.length) return
  const assets = await importFiles(paths)
  if (assets.length) await film.run([{ id: 'media.importAssets', params: { assets: assets.map((a) => a.id) } }])
}

const ICON: Record<string, ReactNode> = { Sequence: <Clapperboard />, Movie: <Film />, Audio: <AudioLines />, Still: <ImageIcon />, Image: <ImageIcon />, Graphic: <Type />, Bin: <Folder /> }

export function ProjectPanel(): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const [q, setQ] = useState('')
  const fps = Math.round(doc?.sequence.fps ?? 24)
  if (!doc) return <div className="flex-1" />
  const items = doc.items.filter((i) => !q || i.name.toLowerCase().includes(q.toLowerCase()))
  const newItem = (id: string, params: Record<string, unknown> = {}): void => void film.run([{ id, params }])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 p-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-3" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search project" aria-label="Search project" className="milled-field h-7.5 w-full rounded-lg pr-2 pl-7 text-[12px]" />
        </div>
        <Menu
          align="end"
          trigger={
            <button aria-label="New Item" className="clay-btn flex h-7.5 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-fg-2 hover:text-fg">
              <Plus className="size-3.5" /> New
            </button>
          }
        >
          <MenuItem onSelect={() => void importMedia()}>Import from this PC…</MenuItem>
          <MenuSeparator />
          <MenuItem onSelect={() => newItem('file.newAdjustmentLayer', { seconds: 5 })}>Adjustment Layer</MenuItem>
          <MenuItem onSelect={() => newItem('file.newColorMatte', { color: '#000000', seconds: 5 })}>Color Matte</MenuItem>
          <MenuItem onSelect={() => newItem('file.newBlackVideo', { seconds: 5 })}>Black Video</MenuItem>
          <MenuItem onSelect={() => newItem('file.newTransparentVideo')}>Transparent Video</MenuItem>
          <MenuItem onSelect={() => newItem('file.newBarsAndTone', { seconds: 10 })}>Bars and Tone</MenuItem>
          <MenuItem onSelect={() => newItem('file.newCountingLeader')}>Universal Counting Leader</MenuItem>
          <MenuSeparator />
          <MenuItem onSelect={() => newItem('file.newBin', { name: 'Bin' })}>Bin</MenuItem>
        </Menu>
      </div>
      <div className="grid grid-cols-[1fr_auto] gap-x-2 border-b border-line px-3 pb-1 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">
        <span>Name</span>
        <span>Duration</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {items.map((it) => (
          <ProjectRow key={it.id} it={it} fps={fps} active={it.id === doc.sequence.id} />
        ))}
        {!items.length && <p className="p-4 text-center text-[12px] text-fg-3">{q ? 'Nothing matches.' : 'Import media or drag it from the Library.'}</p>}
      </div>
    </div>
  )
}

function ProjectRow({ it, fps, active }: { it: FilmItem; fps: number; active: boolean }): React.JSX.Element {
  return (
    <div
      draggable={it.type !== 'Sequence'}
      onDragStart={(e) => {
        e.dataTransfer.setData(ITEM_MIME, String(it.id))
        e.dataTransfer.effectAllowed = 'copy'
      }}
      onDoubleClick={() => it.assetId && useFilm.setState({ source: { assetId: it.assetId }, upper: 'source' })}
      className={cn('grid h-8 cursor-default grid-cols-[1fr_auto] items-center gap-x-2 px-3 text-[12px] hover:bg-white/[0.04]', active && 'text-accent')}
      title={it.path ?? it.name}
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="grid size-4 shrink-0 place-items-center text-fg-3 [&>svg]:size-3.5">{ICON[it.type] ?? <Layers />}</span>
        <span className="truncate">{it.name}</span>
      </span>
      <span className="font-mono text-[10.5px] text-fg-3 tabular-nums">{it.duration !== undefined && it.duration < 3000 ? timecode(it.duration, fps) : ''}</span>
    </div>
  )
}

/** Stitch's library as the Media Browser: drag anything onto the timeline. */
export function LibraryPanel(): React.JSX.Element {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AssetsPanel />
    </div>
  )
}

// ─── Effects ─────────────────────────────────────────────────────────────────

const ROOTS = ['Lumetri Presets', 'Audio Effects', 'Audio Transitions', 'Video Effects', 'Video Transitions']

export function EffectsPanel(): React.JSX.Element {
  const list = useEffectList()
  const [q, setQ] = useState('')
  const [open, setOpen] = useState<Set<string>>(new Set(['Video Transitions', 'Video Effects']))
  const tree = useMemo(() => {
    const out = new Map<string, Map<string, FilmEffectInfo[]>>()
    for (const e of list ?? []) {
      // Legacy and obsolete effects stay in projects that use them, but aren't offered (Premiere hides them too).
      if (!e.path || /(^|\/)(Legacy|Obsolete)(\/|$)/.test(e.path)) continue
      if (q && !`${e.name} ${e.path}`.toLowerCase().includes(q.toLowerCase())) continue
      const [root, ...rest] = e.path.split('/')
      const sub = rest.join(' / ') || '—'
      if (!out.has(root)) out.set(root, new Map())
      const m = out.get(root)!
      if (!m.has(sub)) m.set(sub, [])
      m.get(sub)!.push(e)
    }
    return out
  }, [list, q])
  const toggle = (k: string): void => setOpen((s) => (s.has(k) ? new Set([...s].filter((x) => x !== k)) : new Set([...s, k])))
  if (!list) return <div className="grid flex-1 place-items-center"><Spinner className="size-6" /></div>
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-3" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search effects" aria-label="Search effects" className="milled-field h-7.5 w-full rounded-lg pr-2 pl-7 text-[12px]" />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-4 text-[12px]">
        {ROOTS.filter((r) => tree.has(r)).map((root) => (
          <div key={root}>
            <FolderRow name={root} open={q !== '' || open.has(root)} onToggle={() => toggle(root)} depth={0} />
            {(q !== '' || open.has(root)) &&
              [...tree.get(root)!.entries()].map(([sub, items]) => (
                <div key={sub}>
                  {sub !== '—' && <FolderRow name={sub} open={q !== '' || open.has(`${root}/${sub}`)} onToggle={() => toggle(`${root}/${sub}`)} depth={1} />}
                  {(sub === '—' || q !== '' || open.has(`${root}/${sub}`)) && items.map((e) => <EffectRow key={e.id} e={e} depth={sub === '—' ? 1 : 2} />)}
                </div>
              ))}
          </div>
        ))}
        {!tree.size && <EmptyState icon={<Sparkles />} title="No effects match" body="Try another word." />}
      </div>
    </div>
  )
}

function FolderRow({ name, open, onToggle, depth }: { name: string; open: boolean; onToggle: () => void; depth: number }): React.JSX.Element {
  return (
    <button onClick={onToggle} aria-expanded={open} className="flex h-7 w-full items-center gap-1.5 text-left text-fg-2 hover:bg-white/[0.03] hover:text-fg" style={{ paddingLeft: 8 + depth * 14 }}>
      <ChevronRight className={cn('size-3 shrink-0 transition-transform duration-200', open && 'rotate-90')} />
      <Folder className="size-3.5 shrink-0 text-fg-3" />
      <span className="truncate">{name}</span>
    </button>
  )
}

function EffectRow({ e, depth }: { e: FilmEffectInfo; depth: number }): React.JSX.Element {
  const transition = e.kind === 'VideoTransition' || e.kind === 'AudioTransition'
  const apply = (): void => {
    const sel = useFilm.getState().selection
    if (!sel.length) return
    if (transition) void film.run([{ id: e.kind === 'VideoTransition' ? 'sequence.applyVideoTransition' : 'sequence.applyAudioTransition', params: { clip: sel[0], effect: e.id, edge: 'in' } }])
    else void film.run([{ id: 'effects.apply', params: { clips: sel, effect: e.id } }])
  }
  return (
    <div
      draggable
      onDragStart={(ev) => {
        ev.dataTransfer.setData(EFFECT_MIME, JSON.stringify({ id: e.id, kind: e.kind }))
        ev.dataTransfer.effectAllowed = 'copy'
      }}
      onDoubleClick={apply}
      title={e.params?.length ? e.params.join(', ') : e.name}
      className="flex h-7 cursor-default items-center gap-1.5 pr-2 text-fg hover:bg-white/[0.04]"
      style={{ paddingLeft: 12 + depth * 14 }}
    >
      <span className={cn('grid h-4 w-5 shrink-0 place-items-center rounded-[4px] text-[8.5px] font-bold', transition ? 'bg-[color-mix(in_oklab,var(--accent-2)_30%,transparent)] text-fg' : 'bg-[color-mix(in_oklab,var(--accent)_30%,transparent)] text-fg')}>
        {transition ? '⇆' : 'fx'}
      </span>
      <span className="truncate">{e.name}</span>
      {e.accelerated && <span className="ml-auto shrink-0 text-[9px] font-semibold tracking-wide text-fg-3 uppercase" title="GPU accelerated">GPU</span>}
    </div>
  )
}

// ─── Markers / History ───────────────────────────────────────────────────────

export function MarkersPanel(): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const fps = Math.round(doc?.sequence.fps ?? 24)
  if (!doc?.markers.length)
    return (
      <div className="grid flex-1 place-items-center p-4">
        <EmptyState icon={<Sparkles />} title="No markers" body="Press M on the timeline or in the Program monitor." />
      </div>
    )
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      {doc.markers.map((m, i) => (
        <button key={m.id ?? i} onClick={() => (clock.pause(), clock.seek(m.time))} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-white/[0.04]">
          <span className="h-3 w-2.5 shrink-0 rounded-b-[3px] rounded-t-[1px] bg-accent-2 shadow-[0_0_6px_var(--accent-2)]" />
          <span className="font-mono text-[10.5px] text-fg-3 tabular-nums">{timecode(m.time, fps)}</span>
          <span className="min-w-0 flex-1 truncate text-[12px]">{m.name || 'Marker'}</span>
          {m.comment && <span className="truncate text-[11px] text-fg-3">{m.comment}</span>}
        </button>
      ))}
    </div>
  )
}

export function HistoryPanel(): React.JSX.Element {
  const undo = useFilm((s) => s.doc?.undo ?? [])
  const redo = useFilm((s) => s.doc?.redo ?? [])
  const steps = async (n: number, id: 'edit.undo' | 'edit.redo'): Promise<void> => {
    if (n > 0) await film.run(Array.from({ length: n }, () => ({ id })), { quiet: true })
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2 text-[12px]">
      {!undo.length && !redo.length && <EmptyState icon={<Undo2 />} title="Nothing yet" body="Every edit lands here; click one to go back to it." />}
      {undo.map((u, i) => (
        <button key={`u${i}`} onClick={() => void steps(undo.length - 1 - i, 'edit.undo')} className={cn('flex h-7 w-full items-center rounded-md px-2 text-left hover:bg-white/[0.04]', i === undo.length - 1 && 'clay-btn glow-accent')}>
          <span className="truncate">{u}</span>
        </button>
      ))}
      {[...redo].map((r, i) => (
        <button key={`r${i}`} onClick={() => void steps(i + 1, 'edit.redo')} className="flex h-7 w-full items-center rounded-md px-2 text-left text-fg-3 hover:bg-white/[0.04]">
          <span className="truncate">{r}</span>
        </button>
      ))}
    </div>
  )
}
