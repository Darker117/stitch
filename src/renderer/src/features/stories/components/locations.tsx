// Location sheets in the UI (engine: `engine/location-sheets.ts`): the panel next to Story characters (Paint all,
// automatic mode, the model they're painted with), the chip on a location card, and the views in the card editor.
import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, ChevronDown, Map as MapIcon, RefreshCw, RotateCcw, Sparkles, Trash2, WandSparkles } from 'lucide-react'
import type { GenJob, ID, LocationView, StoryCard, StoryCastSettings } from '@shared/types'
import { Button, IconButton } from '@/components/ui/button'
import { SwitchRow } from '@/components/ui/controls'
import { ProgressRing } from '@/components/ui/misc'
import { MenuItem, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { AssetLightbox } from '@/components/media'
import { ImageUseButton } from '@/components/image-settings'
import { errorText, thumbUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { isActive, useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { cardSetting, clearLocationSheet, isLocationCard, locationSheetCandidates, locationSig, makeAllLocationSheets, makeLocationSheet, useLocationRuns, viewsFor } from '../engine/location-sheets'
import { storyCastOf, type StoryDoc, type StoryRef } from '../engine/story-characters'

const CHIP = 'inline-flex h-6 min-w-0 items-center gap-1 rounded-full border px-2 text-[11px] font-semibold whitespace-nowrap transition-colors [&>svg]:size-3 [&>svg]:shrink-0 max-md:h-8 max-md:px-2.5'
const CHIP_ACCENT = 'border-[color-mix(in_oklab,var(--accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] text-accent hover:bg-[color-mix(in_oklab,var(--accent)_17%,transparent)]'

/** A card's sheet state: views in, rendering (with progress), outdated, failed. */
function useSheetState(card: StoryCard): { views: number; running: boolean; progress?: number; outdated: boolean; error?: string; jobs: GenJob[] } {
  const phase = useLocationRuns((s) => s.cards[card.id])
  const pending = card.sheet?.pending
  // Only this card's renders.
  const jobs = useGen(useShallow((s) => (Object.values(pending?.jobs ?? {}).filter(Boolean) as ID[]).map((id) => s.jobs[id]).filter((j): j is GenJob => !!j)))
  const views = Object.values(card.sheet?.views ?? {}).filter(Boolean).length
  const live = jobs.filter(isActive)
  const progress = live.length ? live.reduce((n, j) => n + (j.progress?.max ? j.progress.value / j.progress.max : 0), 0) / live.length : undefined
  return { views, running: !!phase || !!card.sheet?.pending, progress, outdated: views > 0 && card.sheet?.sourceSig !== locationSig(card), error: card.sheet?.error, jobs }
}

function paint(story: StoryRef, card: StoryCard, only?: LocationView[]): void {
  void makeLocationSheet(story, card.id, { only })
    .then((started) => started && !only && toast.info(`Painting ${card.name || 'the place'}`, 'Six views — the establishing one first, then the rest from it.'))
    .catch((err) => toast.error(`Couldn’t paint ${card.name || 'the place'}`, errorText(err)))
}

/** On a location card's tile: Paint sheet, its progress, "Card changed", or the views it has. */
export function LocationSheetChip({ story, card }: { story: StoryRef; card: StoryCard }): React.JSX.Element | null {
  const st = useSheetState(card)
  if (!isLocationCard(card)) return null
  let key = 'none'
  let body: React.ReactNode
  if (st.running) {
    key = 'run'
    body = (
      <span className={cn(CHIP, 'border-line bg-white/[0.04] text-fg-2')}>
        <ProgressRing value={st.progress} size={12} stroke={2} />
        <span className="truncate">Painting views</span>
      </span>
    )
  } else if (st.error && !st.views) {
    key = 'err'
    body = (
      <Tooltip content={st.error}>
        <button onClick={() => paint(story, card)} className={cn(CHIP, 'border-warning/30 bg-warning/10 text-warning')}>
          <AlertTriangle />
          <span className="truncate">Try again</span>
        </button>
      </Tooltip>
    )
  } else if (!st.views) {
    key = 'make'
    body = (
      <button onClick={() => paint(story, card)} disabled={!card.name.trim()} className={cn(CHIP, CHIP_ACCENT, 'disabled:opacity-50')}>
        <WandSparkles />
        <span className="truncate">Paint sheet</span>
      </button>
    )
  } else if (st.outdated) {
    key = 'old'
    body = (
      <Tooltip content="The card changed since its views were painted — paint them again">
        <button onClick={() => paint(story, card)} className={cn(CHIP, CHIP_ACCENT)}>
          <RefreshCw />
          <span className="truncate">Card changed</span>
        </button>
      </Tooltip>
    )
  } else {
    key = 'done'
    body = (
      <span className={cn(CHIP, 'border-line bg-white/[0.04] text-fg-2')}>
        <MapIcon />
        <span className="truncate">{st.views} views</span>
      </span>
    )
  }
  return (
    <span className="ml-auto flex min-w-0 items-center" onClick={(e) => e.stopPropagation()}>
      <AnimatePresence mode="wait" initial={false}>
        <motion.span key={key} initial={{ opacity: 0, y: 3, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -3, scale: 0.97 }} transition={{ duration: 0.18, ease }} className="flex min-w-0">
          {body}
        </motion.span>
      </AnimatePresence>
    </span>
  )
}

function ViewTile({ assetId, label, hint, job, onOpen, onRedo, busy }: { assetId?: ID; label: string; hint: string; job?: GenJob; onOpen: () => void; onRedo: () => void; busy: boolean }): React.JSX.Element {
  const asset = useDoc('assets', assetId)
  const rendering = !!job && isActive(job)
  return (
    <div className="group relative overflow-hidden rounded-xl bg-white/[0.03] ring-1 ring-line">
      <button onClick={onOpen} disabled={!asset} className="block aspect-video w-full">
        <AnimatePresence mode="wait" initial={false}>
          {rendering && job?.preview ? (
            <motion.img key="preview" src={job.preview} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="size-full object-cover blur-[1px]" />
          ) : asset ? (
            <motion.img key={asset.id} src={thumbUrl(asset.path, 480)} draggable={false} initial={{ opacity: 0, scale: 1.03 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={spring} className="size-full object-cover" />
          ) : (
            <motion.span key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="grid size-full place-items-center text-[10.5px] text-fg-3">
              {hint}
            </motion.span>
          )}
        </AnimatePresence>
      </button>
      {rendering && (
        <span className="absolute inset-0 grid place-items-center bg-black/25">
          <ProgressRing value={job?.progress?.max ? job.progress.value / job.progress.max : undefined} size={26} />
        </span>
      )}
      <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent px-2 pt-4 pb-1.5 text-[10.5px] font-semibold text-white">{label}</span>
      {asset && !busy && (
        <IconButton label={`Paint the ${label.toLowerCase()} again`} size="sm" variant="glass" onClick={onRedo} className="absolute top-1.5 right-1.5 size-7 opacity-0 transition-opacity group-hover:opacity-100 max-md:opacity-100">
          <RotateCcw className="size-3.5" />
        </IconButton>
      )}
    </div>
  )
}

/** In the card editor: the place's views, and painting them (all, again, one by one). */
export function LocationSheetEditor({ story, card }: { story: StoryRef; card: StoryCard }): React.JSX.Element {
  const st = useSheetState(card)
  const [open, setOpen] = useState<ID | null>(null)
  const views = card.sheet?.views ?? {}
  const pending = card.sheet?.pending?.jobs ?? {}
  return (
    <motion.div layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="rounded-2xl border border-line bg-white/[0.025] p-3.5">
      <div className="mb-2.5 flex items-center gap-2">
        <div className="label-caps flex flex-1 items-center gap-1.5">
          <MapIcon className="size-3.5" /> Location sheet
        </div>
        <ImageUseButton use="locations" title="Location sheet model & settings" icon />
        {st.views > 0 && !st.running && (
          <IconButton label="Remove the sheet" size="sm" onClick={() => void clearLocationSheet(story, card.id)}>
            <Trash2 className="size-3.5" />
          </IconButton>
        )}
        <Button size="sm" variant={st.views ? 'secondary' : 'primary'} icon={st.views ? <RefreshCw className="size-3.5" /> : <Sparkles className="size-3.5" />} loading={st.running} disabled={!card.name.trim()} onClick={() => paint(story, card)}>
          {st.views ? 'Paint again' : 'Paint sheet'}
        </Button>
      </div>
      <p className="mb-3 text-[11.5px] leading-snug text-fg-3">
        {st.outdated
          ? 'The card changed since these were painted. Paint again to match it.'
          : cardSetting(card) === 'both'
            ? 'Views of the place with nobody in it — outside and its main room inside — painted from this card in the story’s style. Stills and clips set here use the view of their own side that fits the shot, so the place looks the same every time.'
            : 'Views of the place with nobody in it, painted from this card in the story’s style. Stills and clips set here use the view that fits the shot, so the place looks the same every time.'}
      </p>
      <div className="grid grid-cols-3 gap-2 max-md:grid-cols-2">
        {viewsFor(cardSetting(card)).map((v) => (
          <ViewTile
            key={v.view}
            assetId={views[v.view]}
            label={v.label}
            hint={v.hint}
            job={st.jobs.find((j) => j.id === pending[v.view])}
            busy={st.running}
            onOpen={() => views[v.view] && setOpen(views[v.view]!)}
            onRedo={() => paint(story, card, [v.view])}
          />
        ))}
      </div>
      {st.error && <p className="mt-2.5 text-[11.5px] leading-snug text-warning">{st.error}</p>}
      <AssetLightbox assetId={open} onClose={() => setOpen(null)} />
    </motion.div>
  )
}

/** Next to Story characters: every location card's sheet at once, automatic mode, and the model they're painted with. */
export function LocationSheetsPanel({ story, doc, onSettings, className }: { story: StoryRef; doc: StoryDoc; onSettings: (s: StoryCastSettings) => void; className?: string }): React.JSX.Element | null {
  const s = storyCastOf(doc)
  const runs = useLocationRuns((r) => r.cards)
  const places = useMemo(() => doc.cards.filter(isLocationCard), [doc.cards])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const todo = locationSheetCandidates(doc).length
  const done = places.filter((c) => Object.values(c.sheet?.views ?? {}).some(Boolean)).length
  const working = places.filter((c) => runs[c.id] || c.sheet?.pending).length
  if (!places.length) return null
  const summary = [`${done} of ${places.length} place${places.length === 1 ? '' : 's'}`, working ? `${working} painting` : '', s.locations ? 'automatic' : ''].filter(Boolean).join(' · ')
  const all = (): void => {
    setBusy(true)
    void makeAllLocationSheets(story)
      .then((n) => n && toast.success(n === 1 ? '1 location sheet painted' : `${n} location sheets painted`))
      .finally(() => setBusy(false))
  }
  return (
    <div className={cn('rounded-2xl border border-line bg-white/[0.025] p-3', className)}>
      <div className="flex items-center gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-grad-soft text-accent [&>svg]:size-4">
          <MapIcon />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold">Location sheets</div>
          <div className="mt-0.5 truncate text-[11px] text-fg-3">{summary}</div>
        </div>
        <Button size="sm" variant="secondary" icon={<Sparkles className="size-3.5" />} disabled={!todo || busy} loading={busy} onClick={all} className="max-md:h-9">
          {todo ? `Paint all · ${todo}` : 'Paint all'}
        </Button>
        <IconButton label={open ? 'Hide settings' : 'Location sheets settings'} size="sm" onClick={() => setOpen((o) => !o)} className="max-md:size-9">
          <ChevronDown className={cn('size-4 transition-transform duration-300', open && 'rotate-180')} />
        </IconButton>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
            <div className="mt-3 flex flex-col gap-3.5 border-t border-line pt-3.5">
              <SwitchRow
                label="Paint them automatically"
                help="Each location card with no sheet gets one: six views of the place that stills and clips set there are made from."
                checked={!!s.locations}
                onChange={(locations) => onSettings({ ...s, locations })}
              />
              <div className="flex flex-col gap-1.5">
                <span className="label-caps">Painted with</span>
                <ImageUseButton use="locations" title="Location sheet model & settings" />
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/** Card menu entries for a location card in a story. */
export function LocationSheetMenuItems({ story, card }: { story: StoryRef; card: StoryCard }): React.JSX.Element | null {
  const st = useSheetState(card)
  if (!isLocationCard(card)) return null
  return (
    <>
      <MenuItem icon={st.views ? <RefreshCw /> : <WandSparkles />} disabled={st.running || !card.name.trim()} onSelect={() => paint(story, card)} description="Six views of the place for stills and clips set there">
        {st.views ? 'Paint location sheet again' : 'Paint location sheet'}
      </MenuItem>
      <MenuSeparator />
    </>
  )
}
