// Image style presets in the UI: a grid of style cards (the four built-in looks and any saved ones), each with what it
// needs at a glance, and a dialog with the exact files (base model, LoRAs, sizes, licences, status), optional extras,
// one Download button and "Use this style". The host decides what using it does (a story's stills, Settings →
// Images, the Generate page) through `onApply`. Logic: `lib/image-styles.ts`; data: `@shared/image-styles`.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { BookOpen, Check, Clapperboard, Download, ExternalLink, KeyRound, Palette, Sparkles, Wand2 } from 'lucide-react'
import type { ImageStylePreset, StyleFileStatus, StyleStatus } from '@shared/image-styles'
import { errorText, invoke } from '@/lib/api'
import { installStyle, styleSize, useStyles, useStyleStatus } from '@/lib/image-styles'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { MeshArt } from '@/components/art'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/controls'
import { Badge, ProgressBar, StatusDot } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { CivitaiKeyDialog } from '@/features/models/parts'
import { useCivitai } from '@/features/models/store'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'

const GLYPHS: Record<string, React.ReactNode> = {
  anime: <Sparkles />,
  manga: <BookOpen />,
  cinematic: <Clapperboard />,
  painterly: <Palette />
}

/** One word for where a style stands: Ready / Needs 6.7 GB / Downloading 42%. */
function statusLine(st: StyleStatus | undefined): { text: string; tone: 'success' | 'warning' | 'accent' | 'default' } {
  if (!st) return { text: 'Checking…', tone: 'default' }
  if (st.downloading) {
    const busy = st.files.filter((f) => f.status === 'downloading' || f.status === 'queued')
    const pct = busy.length ? Math.round(busy.reduce((n, f) => n + (f.progress ?? 0), 0) / busy.length) : 0
    return { text: `Downloading ${pct}%`, tone: 'accent' }
  }
  if (st.ready && !st.bytes) return { text: 'Ready', tone: 'success' }
  if (st.ready) return { text: 'Ready · stand-in base', tone: 'success' }
  if (st.bytes) return { text: `Needs ${styleSize(st.bytes)}`, tone: 'warning' }
  return { text: st.recipeMissing.length ? 'Model files missing' : 'Not ready', tone: 'warning' }
}

function StyleCard({ style, active, onOpen }: { style: ImageStylePreset; active?: boolean; onOpen: () => void }): React.JSX.Element {
  const { status } = useStyleStatus(style)
  const line = statusLine(status)
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${style.name} style`}
      aria-pressed={active}
      data-on={active || undefined}
      className={cn(
        'group clay-btn relative flex min-w-0 flex-col overflow-hidden rounded-2xl text-left transition max-md:w-[168px] max-md:shrink-0',
        active && 'ring-1 ring-accent/60 glow-accent'
      )}
    >
      <MeshArt seed={`style-${style.id}`} icon={GLYPHS[style.id] ?? <Wand2 />} className="aspect-[16/8] w-full" glyphClassName="[&>svg]:size-6" />
      <div className="flex min-w-0 flex-1 flex-col gap-1 p-2.5">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-[12.5px] font-semibold text-fg">{style.name}</span>
          {active && <Check className="size-3.5 shrink-0 text-accent" />}
        </div>
        <p className="line-clamp-2 text-[11px] leading-snug text-fg-3">{style.blurb}</p>
        <div className="mt-auto pt-1">
          <Badge tone={line.tone}>{line.text}</Badge>
        </div>
      </div>
    </button>
  )
}

/** The styles as cards (two across in a side panel, four on a wide page; a scrolling row on phones). */
export function StyleGrid({ value, onOpen, wide, className }: { value?: string; onOpen: (style: ImageStylePreset) => void; wide?: boolean; className?: string }): React.JSX.Element {
  const styles = useStyles()
  return (
    <div className={cn('grid gap-2.5 max-md:-mx-4 max-md:flex max-md:overflow-x-auto max-md:px-4 max-md:pb-1', wide ? 'grid-cols-4' : 'grid-cols-2', className)}>
      {styles.map((s) => (
        <StyleCard key={s.id} style={s} active={s.id === value} onOpen={() => onOpen(s)} />
      ))}
    </div>
  )
}

function FileRow({ f, on, onToggle }: { f: StyleFileStatus; on: boolean; onToggle?: (on: boolean) => void }): React.JSX.Element {
  const state = f.status === 'installed' ? 'online' : f.status === 'alternative' ? 'warn' : f.status === 'downloading' || f.status === 'queued' ? 'busy' : 'offline'
  const role = f.role === 'model' ? 'Base model' : f.role === 'edit-lora' ? 'Image editor LoRA' : 'LoRA'
  return (
    <div className={cn('flex flex-col gap-1.5 rounded-xl px-3 py-2.5 milled', !on && 'opacity-60')}>
      <div className="flex items-center gap-2">
        <StatusDot state={state} />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg" title={f.title}>
          {f.title}
        </span>
        <span className="shrink-0 text-[11px] text-fg-3 tabular-nums">{styleSize(f.size)}</span>
        {f.optional && onToggle && <Switch size="sm" checked={on} onChange={onToggle} />}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-[11px] text-fg-3">
        <span>
          {role} · {f.baseModel}
        </span>
        {f.status === 'installed' && <span className="text-success">Installed</span>}
        {f.status === 'alternative' && <span className="text-warning">Using {f.using} for now</span>}
        {f.status === 'missing' && <span>{f.civitai ? 'From Civitai' : 'From Stitch’s catalog (no account needed)'}</span>}
        {f.status === 'error' && <span className="text-danger">{f.error ?? 'Download failed'}</span>}
        {f.license && <span>· {f.license}</span>}
        {f.page && (
          <button type="button" className="inline-flex items-center gap-0.5 text-fg-3 transition hover:text-accent" onClick={() => void invoke('sys:openExternal', f.page!)} aria-label={`Open ${f.title}'s page`}>
            Page <ExternalLink className="size-3" />
          </button>
        )}
      </div>
      {f.note && <p className="pl-4 text-[11px] leading-snug text-fg-3">{f.note}</p>}
      {(f.status === 'downloading' || f.status === 'queued') && <ProgressBar value={(f.progress ?? 0) / 100} className="ml-4" />}
    </div>
  )
}

/** A style in full: its files, the extras, Download and Use. */
export function StyleDialog({
  style,
  open,
  onOpenChange,
  onApply,
  applyLabel = 'Use this style',
  initialExtras = []
}: {
  style: ImageStylePreset | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  onApply: (style: ImageStylePreset, optional: string[]) => Promise<void> | void
  applyLabel?: string
  initialExtras?: string[]
}): React.JSX.Element {
  const [extras, setExtras] = useState<string[]>(initialExtras)
  useEffect(() => {
    if (open) setExtras(initialExtras)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, style?.id])
  const { status, refresh } = useStyleStatus(open ? style : undefined, extras)
  const [busy, setBusy] = useState<'download' | 'apply' | null>(null)
  const setKeyDialog = useCivitai((s) => s.setKeyDialog)
  const recipe = useGen((s) => s.recipes.find((r) => r.id === style?.recipeId))
  const line = statusLine(status)

  const download = async (): Promise<void> => {
    if (!style) return
    if (status?.needsKey) return setKeyDialog(true)
    setBusy('download')
    try {
      const started = await installStyle(style, extras)
      toast.info(started.length ? `Downloading ${style.name}` : `${style.name} is already downloaded`, started.length ? `${started.length} file${started.length === 1 ? '' : 's'} · the job tray’s downloads show how far.` : undefined)
      refresh()
    } catch (err) {
      const text = errorText(err)
      if (/API key/i.test(text)) setKeyDialog(true)
      else toast.error(`Couldn’t download ${style.name}`, text)
    } finally {
      setBusy(null)
    }
  }
  const apply = async (): Promise<void> => {
    if (!style) return
    setBusy('apply')
    try {
      await onApply(style, extras)
      onOpenChange(false)
    } catch (err) {
      toast.error(`Couldn’t use ${style.name}`, errorText(err))
    } finally {
      setBusy(null)
    }
  }
  const files = status?.files ?? []
  const shown = style ? style.files.map((f) => files.find((x) => x.key === f.key)).filter((f): f is StyleFileStatus => !!f) : []
  const need = status && !status.ready && (status.bytes > 0 || status.downloading)

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        width={560}
        title={
          <span className="flex items-center gap-2.5">
            <span className="grid size-7 place-items-center overflow-hidden rounded-lg">
              <MeshArt seed={`style-${style?.id}`} icon={GLYPHS[style?.id ?? ''] ?? <Wand2 />} className="size-7" glyphClassName="[&>svg]:size-3.5" />
            </span>
            {style?.name ?? 'Style'}
            <Badge tone={line.tone}>{line.text}</Badge>
          </span>
        }
        description={style?.blurb}
        footer={
          <>
            {need && (
              <Button
                variant={status?.ready ? 'ghost' : 'secondary'}
                size="sm"
                loading={busy === 'download'}
                disabled={!!busy || status?.downloading}
                icon={status?.needsKey ? <KeyRound className="size-3.5" /> : <Download className="size-3.5" />}
                onClick={() => void download()}
              >
                {status?.needsKey ? 'Connect Civitai to download' : status?.downloading ? 'Downloading…' : `Download ${styleSize(status!.bytes)}`}
              </Button>
            )}
            <div className="flex-1" />
            <Button variant="primary" size="sm" loading={busy === 'apply'} disabled={!!busy || !status?.ready} icon={<Check className="size-3.5" />} onClick={() => void apply()}>
              {applyLabel}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 p-5">
          <p className="text-[12px] leading-relaxed text-fg-2">
            Runs on <span className="font-medium text-fg">{recipe?.name ?? style?.recipeId}</span>
            {style?.vram ? ` · about ${style.vram} GB of graphics memory` : ''}. {style?.prompt.trigger ? `Every picture gets “${style.prompt.trigger}”.` : ''}
          </p>
          <div className="flex flex-col gap-2">
            {shown.map((f) => (
              <FileRow key={f.key} f={f} on={!f.optional || extras.includes(f.key)} onToggle={f.optional ? (on) => setExtras((x) => (on ? [...x, f.key] : x.filter((k) => k !== f.key))) : undefined} />
            ))}
            {!shown.length && <p className="text-[12px] text-fg-3">Checking what’s installed…</p>}
          </div>
          <AnimatePresence initial={false}>
            {!!status?.recipeMissing.length && (
              <motion.p key="recipe" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }} className="text-[12px] text-warning">
                {recipe?.name ?? 'Its image model'} still needs: {status.recipeMissing.join(', ')} — install it from the Models page.
              </motion.p>
            )}
            {status?.needsKey && (
              <motion.p key="key" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }} className="text-[12px] text-fg-2">
                Civitai files download with your own Civitai API key (free, from civitai.com → Account → API Keys).
              </motion.p>
            )}
          </AnimatePresence>
        </div>
      </Dialog>
      <CivitaiKeyDialog />
    </>
  )
}

/** The grid with its dialog: pick a card, see what it needs, download, use it. */
export function StylePicker({
  value,
  onApply,
  applyLabel,
  extras,
  wide,
  className
}: {
  /** The style in use. */
  value?: string
  onApply: (style: ImageStylePreset, optional: string[]) => Promise<void> | void
  applyLabel?: string
  /** The style in use's extras switched on. */
  extras?: string[]
  wide?: boolean
  className?: string
}): React.JSX.Element {
  const [open, setOpen] = useState<ImageStylePreset | undefined>()
  const [shown, setShown] = useState(false)
  return (
    <>
      <StyleGrid
        value={value}
        wide={wide}
        className={className}
        onOpen={(s) => {
          setOpen(s)
          setShown(true)
        }}
      />
      <StyleDialog style={open} open={shown} onOpenChange={setShown} onApply={onApply} applyLabel={applyLabel} initialExtras={open?.id === value ? (extras ?? []) : []} />
    </>
  )
}

/** A compact button with the style in use that opens the grid (for pages without room for it). */
export function StyleButton({ value, onApply, applyLabel, className }: { value?: string; onApply: (style: ImageStylePreset, optional: string[]) => Promise<void> | void; applyLabel?: string; className?: string }): React.JSX.Element {
  const styles = useStyles()
  const current = styles.find((s) => s.id === value)
  const [gridOpen, setGridOpen] = useState(false)
  const [pick, setPick] = useState<ImageStylePreset | undefined>()
  const [detail, setDetail] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setGridOpen(true)}
        aria-label="Image style"
        className={cn('clay-btn flex w-full items-center gap-2.5 rounded-xl p-2 text-left', className)}
      >
        <span className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg">
          <MeshArt seed={`style-${current?.id ?? 'none'}`} icon={GLYPHS[current?.id ?? ''] ?? <Wand2 />} className="size-8" glyphClassName="[&>svg]:size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-semibold text-fg">{current ? current.name : 'Choose a style'}</span>
          <span className="block truncate text-[11px] text-fg-3">{current ? current.blurb : 'Anime, manga, cinematic or painterly — the exact models and LoRAs, set up for you'}</span>
        </span>
      </button>
      <Dialog open={gridOpen} onOpenChange={setGridOpen} width={760} title="Image styles" description="Each style is an exact base model, its LoRAs and the settings they want. Pick one to see what it needs.">
        <div className="p-5">
          <StyleGrid
            value={value}
            wide
            onOpen={(s) => {
              setPick(s)
              setGridOpen(false)
              setDetail(true)
            }}
          />
        </div>
      </Dialog>
      <StyleDialog style={pick} open={detail} onOpenChange={setDetail} onApply={onApply} applyLabel={applyLabel} />
    </>
  )
}
