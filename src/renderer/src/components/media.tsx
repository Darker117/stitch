// Media building blocks: thumbnails, lightbox, asset picker, drop zones, slots.
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Box, Check, Download, FastForward, Film, FolderOpen, ImageIcon, ImagePlus, Music, Pencil, Play, Plus, RefreshCw, Share2, SpellCheck, Trash2, Upload, WandSparkles, X } from 'lucide-react'
import { canRegenerate, regenerate } from '@/lib/regenerate'
import type { DownloadFile } from '@shared/ipc'
import type { Asset, AssetKind, ID } from '@shared/types'
import { errorText, fileUrl, invoke, thumbUrl } from '@/lib/api'
import { isPhone, isTouch, useCompact } from '@/lib/platform'
import { usePaged } from '@/lib/paged'
import { cn, formatDuration } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { db, useCollection, useDoc } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { Button, IconButton } from './ui/button'
import { Dialog } from './ui/overlay'
import { Segmented } from './ui/controls'
import { EmptyState } from './ui/misc'
import { NsfwBlur, NsfwReveal, useAssetNsfw } from './nsfw'
import { PromptText, useRefs } from './ref-tags'
import { useGen } from '@/stores/gen'
import { MeshArt } from './art'

/** A 3D model's live viewer (three.js arrives only when one is opened). */
const ModelPreview = lazy(() => import('@/features/studio/three/ModelPreview'))
const PictureEditor = lazy(() => import('./picture-editor'))

export const ACCEPT: Record<AssetKind, string[]> = {
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'],
  video: ['mp4', 'webm', 'mov', 'mkv', 'm4v'],
  audio: ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'opus'],
  '3d': ['glb', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'splat']
}

export async function importFiles(paths: string[], meta?: Partial<Asset>): Promise<Asset[]> {
  try {
    const assets = await invoke('assets:import', paths, meta)
    return assets
  } catch (err) {
    toast.error('Import failed', errorText(err))
    return []
  }
}

export async function pickAndImport(kind: AssetKind, multi = false, meta?: Partial<Asset>): Promise<Asset[]> {
  const paths = await invoke('sys:pickFiles', { multi, filters: [{ name: kind, extensions: ACCEPT[kind] }] })
  if (!paths.length) return []
  return importFiles(paths, meta)
}

/** "Show in folder" on the PC; on the phone the same action opens the share sheet. */
export const REVEAL_LABEL = isPhone ? 'Share' : 'Show in folder'
export const RevealIcon = isPhone ? Share2 : FolderOpen

/**
 * "Download": copies on the device in front of the user — the PC asks where to save them (renders live in the
 * library), the phone puts them in its own gallery / Music / Downloads (`sys:download`, answered there).
 */
export async function downloadFiles(files: DownloadFile[]): Promise<void> {
  if (!files.length) return
  try {
    const res = await invoke('sys:download', files)
    if (!res) return
    const failed = res.failed[0]
    if (res.saved) {
      const reveal = res.reveal
      useToasts.getState().push({
        title: res.saved === 1 ? 'Downloaded' : `Downloaded ${res.saved} files`,
        body: failed ? `${res.where} · ${res.failed.length} couldn’t be saved: ${failed.error}` : res.where,
        tone: 'success',
        ms: 6000,
        action: reveal ? { label: 'Show in folder', run: () => void invoke('sys:showInFolder', reveal) } : undefined
      })
    } else if (failed) {
      toast.error(files.length === 1 ? `Couldn’t download ${failed.name}` : 'Nothing was downloaded', failed.error)
    }
  } catch (err) {
    toast.error('Download failed', errorText(err))
  }
}

export function downloadAssets(assets: Asset[]): Promise<void> {
  return downloadFiles(assets.map((a) => ({ path: a.path, name: a.name })))
}

/** The file a thumbnail of an asset shows: a picture itself, a clip's or 3D model's poster (none until made), nothing for sound. */
export function posterPath(a: Asset): string | undefined {
  return a.kind === 'image' ? a.path : a.kind === 'audio' ? undefined : a.thumbPath
}

export function kindIcon(kind: AssetKind, className = 'size-3.5'): React.JSX.Element {
  if (kind === 'video') return <Film className={className} />
  if (kind === 'audio') return <AudioLines className={className} />
  if (kind === '3d') return <Box className={className} />
  return <ImageIcon className={className} />
}

/** Thumbnail for any asset. Videos preview on hover. Pictures of stories tagged NSFW blur as Settings say (`./nsfw`). */
export function AssetThumb({
  asset,
  className,
  onClick,
  selected,
  children,
  fit = 'cover',
  hoverPlay = true,
  rounded = 'rounded-xl',
  nsfwKey
}: {
  asset: Asset
  className?: string
  onClick?: (e: React.MouseEvent) => void
  selected?: boolean
  children?: ReactNode
  fit?: 'cover' | 'contain'
  hoverPlay?: boolean
  rounded?: string
  /** What showing a blurred NSFW picture reveals (default: this asset; a stack's cover passes its stack). */
  nsfwKey?: string
}): React.JSX.Element {
  const video = useRef<HTMLVideoElement>(null)
  const [hover, setHover] = useState(false)
  const nsfw = useAssetNsfw(asset, nsfwKey)
  return (
    <motion.div
      layout="position"
      onClick={onClick}
      onHoverStart={() => {
        setHover(true)
        if (hoverPlay) void video.current?.play().catch(() => {})
      }}
      onHoverEnd={() => {
        setHover(false)
        if (video.current) {
          video.current.pause()
          video.current.currentTime = 0
        }
      }}
      className={cn('group relative overflow-hidden bg-white/[0.03] ring-1 ring-line', rounded, selected && 'ring-2 ring-accent', onClick && 'cursor-pointer', className)}
    >
      {asset.kind === 'image' && (
        <NsfwBlur state={nsfw}>
          <img src={thumbUrl(asset.path)} alt={asset.name} loading="lazy" draggable={false} className={cn('size-full transition-transform duration-700 ease-out group-hover:scale-[1.03]', fit === 'cover' ? 'object-cover' : 'object-contain')} />
        </NsfwBlur>
      )}
      {asset.kind === 'video' && (
        <>
          <NsfwBlur state={nsfw}>
            <video
              ref={video}
              src={fileUrl(asset.path)}
              poster={asset.thumbPath ? thumbUrl(asset.thumbPath) : undefined}
              muted
              loop
              playsInline
              preload={isTouch && asset.thumbPath ? 'none' : 'metadata'}
              className={cn('size-full', fit === 'cover' ? 'object-cover' : 'object-contain')}
            />
          </NsfwBlur>
          <div className={cn('pointer-events-none absolute bottom-2 left-2 flex items-center gap-1 rounded-md bg-black/55 px-1.5 py-0.5 text-[10.5px] font-medium text-white/90 backdrop-blur transition-opacity', hover && 'opacity-0')}>
            <Play className="size-2.5 fill-current" /> {formatDuration(asset.duration)}
          </div>
        </>
      )}
      <NsfwReveal state={nsfw} />
      {asset.kind === '3d' &&
        (asset.thumbPath ? (
          <div className="relative size-full">
            <div aria-hidden className="absolute inset-0 bg-[radial-gradient(ellipse_70%_60%_at_50%_60%,color-mix(in_oklab,var(--accent)_12%,transparent),transparent_70%)]" />
            <img src={thumbUrl(asset.thumbPath)} alt={asset.name} loading="lazy" draggable={false} className="relative size-full object-contain p-2 transition-transform duration-700 ease-out group-hover:scale-[1.04]" />
          </div>
        ) : (
          <MeshArt seed={asset.id} icon={<Box />} className="size-full" />
        ))}
      {asset.kind === '3d' && (
        <div className="pointer-events-none absolute bottom-2 left-2 flex items-center gap-1 rounded-md bg-black/55 px-1.5 py-0.5 text-[10.5px] font-medium text-white/90 backdrop-blur">
          <Box className="size-2.5" /> 3D
        </div>
      )}
      {asset.kind === 'audio' && (
        <div className="flex size-full flex-col items-center justify-center gap-2 bg-grad-soft p-3">
          <AudioWaveGlyph />
          <div className="line-clamp-2 text-center text-[11px] font-medium text-fg-2">{asset.name}</div>
          {asset.duration && <div className="text-[10.5px] text-fg-3">{formatDuration(asset.duration)}</div>}
        </div>
      )}
      {selected && (
        <motion.div initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring} className="absolute top-2 right-2 grid size-5 place-items-center rounded-full bg-accent text-accent-fg">
          <Check className="size-3" strokeWidth={3} />
        </motion.div>
      )}
      {children}
    </motion.div>
  )
}

function AudioWaveGlyph(): React.JSX.Element {
  const bars = useMemo(() => Array.from({ length: 18 }, (_, i) => 0.25 + Math.abs(Math.sin(i * 1.7)) * 0.75), [])
  return (
    <div className="flex h-8 items-center gap-[3px]">
      {bars.map((h, i) => (
        <span key={i} className="w-[3px] rounded-full bg-grad" style={{ height: `${h * 100}%` }} />
      ))}
    </div>
  )
}

/** The viewer's picture or clip — blurred behind the NSFW pill when it's labelled NSFW and the setting says blur. */
function LightboxMedia({ asset }: { asset: Asset }): React.JSX.Element {
  const nsfw = useAssetNsfw(asset)
  const media =
    asset.kind === 'image' ? (
      <img src={fileUrl(asset.path)} className="block max-h-[calc(100vh-120px)] max-w-full object-contain max-md:max-h-[58vh]" />
    ) : (
      <video src={fileUrl(asset.path)} controls autoPlay loop playsInline className="block max-h-[calc(100vh-120px)] max-w-full max-md:max-h-[58vh]" />
    )
  return (
    <div className="relative overflow-hidden rounded-xl shadow-2xl">
      {nsfw.nsfw ? (
        <NsfwBlur state={nsfw} className="size-auto">
          {media}
        </NsfwBlur>
      ) : (
        media
      )}
      <NsfwReveal state={nsfw} />
    </div>
  )
}

/** Full-screen viewer with metadata and actions. */
export function AssetLightbox({ assetId, onClose, actions }: { assetId: ID | null; onClose: () => void; actions?: (a: Asset) => ReactNode }): React.JSX.Element {
  const asset = useDoc('assets', assetId)
  const shown = !!(assetId && asset)
  // Escape closes it, like every other overlay
  useEffect(() => {
    if (!shown) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      // a menu or dialog opened from the lightbox closes first
      if (document.querySelector('[role=menu], [data-radix-popper-content-wrapper]')) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shown, onClose])
  return (
    <AnimatePresence>
      {assetId && asset && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label={asset.name || 'Picture'}
          className="fixed inset-0 z-50 flex bg-black/80 backdrop-blur-md max-md:flex-col"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.25, ease }}
          onClick={onClose}
        >
          <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-10 pt-14 max-md:p-3 max-md:pt-[calc(var(--sat,0px)+12px)]" onClick={(e) => e.stopPropagation()}>
            <motion.div initial={{ scale: 0.96, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring} className="max-h-full max-w-full">
              {asset.kind === '3d' && (
                <Suspense fallback={<div className="glass-strong grid size-[min(70vh,720px)] place-items-center rounded-2xl" />}>
                  <ModelPreview asset={asset} className="glass-strong size-[min(70vh,720px)] overflow-hidden rounded-2xl max-md:size-[min(56vh,92vw)]" />
                </Suspense>
              )}
              {asset.kind !== 'audio' && asset.kind !== '3d' && <LightboxMedia asset={asset} />}
              {asset.kind === 'audio' && (
                <div className="glass-strong flex w-[520px] max-w-[calc(100vw-24px)] flex-col items-center gap-5 rounded-2xl p-8 max-md:p-6">
                  <AudioWaveGlyph />
                  <div className="font-medium">{asset.name}</div>
                  <audio src={fileUrl(asset.path)} controls autoPlay className="w-full" />
                </div>
              )}
            </motion.div>
          </div>
          <motion.aside
            initial={{ x: 40, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            transition={{ ...spring, delay: 0.05 }}
            className="glass-strong flex w-[320px] shrink-0 flex-col gap-4 overflow-y-auto border-y-0 border-r-0 p-5 pt-14 max-md:max-h-[40vh] max-md:w-full max-md:rounded-t-[22px] max-md:border-x-0 max-md:border-t max-md:pt-4 max-md:pb-[calc(var(--sab,0px)+16px)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="font-semibold">{asset.name}</div>
                <div className="mt-0.5 text-[11.5px] text-fg-3">
                  {asset.width && asset.height ? `${asset.width}×${asset.height} · ` : ''}
                  {asset.duration ? `${formatDuration(asset.duration)} · ` : ''}
                  {new Date(asset.createdAt).toLocaleString()}
                </div>
              </div>
              <IconButton label="Close" onClick={onClose}>
                <X className="size-4" />
              </IconButton>
            </div>
            {asset.prompt && (
              <div>
                <div className="label-caps mb-1.5">Prompt</div>
                <p className="selectable rounded-xl border border-line bg-white/[0.03] p-3 text-[12.5px] leading-relaxed text-fg-2">
                  <AssetPrompt asset={asset} />
                </p>
              </div>
            )}
            <LetteringNote asset={asset} />
            <div className="flex flex-wrap gap-2">
              {canRegenerate(asset) && <RegenerateButton asset={asset} />}
              {asset.kind === 'image' && <EditPictureButton asset={asset} />}
              {asset.kind === 'video' && <ExtendButton asset={asset} onDone={onClose} />}
              {asset.kind === 'video' && <EditWithWordsButton asset={asset} onDone={onClose} />}
              <Button size="sm" icon={<Download className="size-3.5" />} onClick={() => void downloadAssets([asset])}>
                Download
              </Button>
              <Button size="sm" icon={<RevealIcon className="size-3.5" />} onClick={() => invoke('sys:showInFolder', asset.path)}>
                {REVEAL_LABEL}
              </Button>
              <Button
                size="sm"
                variant="danger"
                icon={<Trash2 className="size-3.5" />}
                onClick={() => {
                  onClose()
                  // Asks first (what uses it; Delete or Remove from library instead).
                  void import('@/features/assets/ask-delete').then((m) => m.askToDelete([asset.id]))
                }}
              >
                Delete
              </Button>
              {actions?.(asset)}
            </div>
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** Make it again with new seeds — it lands where this one did (its turn, its sheet slot, Generate's feed…). */
function RegenerateButton({ asset }: { asset: Asset }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      size="sm"
      icon={<RefreshCw className="size-3.5" />}
      loading={busy}
      onClick={async () => {
        setBusy(true)
        try {
          const jobs = await regenerate(asset)
          toast.success(asset.kind === 'image' ? 'Painting it again' : 'Making it again', jobs.length > 1 ? `${jobs.length} renders queued — the new one lands where this one is.` : 'The new one lands where this one is.')
        } catch (err) {
          toast.error('Couldn’t make it again', errorText(err))
        } finally {
          setBusy(false)
        }
      }}
    >
      Regenerate
    </Button>
  )
}

/** Extend a clip on the Infinite Canvas: a Video Extend node wired from it (its last frame, its end as the reference clip), joined onto it when done. */
function ExtendButton({ asset, onDone }: { asset: Asset; onDone: () => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      size="sm"
      icon={<FastForward className="size-3.5" />}
      loading={busy}
      onClick={async () => {
        setBusy(true)
        try {
          const { extendOnCanvas } = await import('@/features/canvas/entry')
          await extendOnCanvas(asset)
          onDone()
        } catch (err) {
          toast.error('Couldn’t set up the extension', errorText(err))
        } finally {
          setBusy(false)
        }
      }}
    >
      Extend
    </Button>
  )
}

/** Edit a clip with words on the Infinite Canvas: a Video Edit node (Ditto) wired from it, ready for the instruction. */
function EditWithWordsButton({ asset, onDone }: { asset: Asset; onDone: () => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      size="sm"
      icon={<WandSparkles className="size-3.5" />}
      loading={busy}
      onClick={async () => {
        setBusy(true)
        try {
          const { editOnCanvas } = await import('@/features/canvas/entry')
          await editOnCanvas(asset)
          onDone()
        } catch (err) {
          toast.error('Couldn’t set up the edit', errorText(err))
        } finally {
          setBusy(false)
        }
      }}
    >
      Edit with words
    </Button>
  )
}

/** The lightbox's Edit picture: boxes over the picture → the image editor (or the layout model it was made on). */
function EditPictureButton({ asset }: { asset: Asset }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => setOpen(true)}>
        Edit picture
      </Button>
      {open && (
        <Suspense fallback={null}>
          <PictureEditor assetId={asset.id} open={open} onOpenChange={setOpen} />
        </Suspense>
      )}
    </>
  )
}

interface LetteringNoteData {
  summary: string
  checks: { id: string; status: string }[]
}

/** How the words a lettering model was asked for came out (main `ocr/lettering.ts`), and a fix for what didn't. */
function LetteringNote({ asset }: { asset: Asset }): React.JSX.Element | null {
  const [busy, setBusy] = useState(false)
  const l = asset.params?.lettering as LetteringNoteData | undefined
  if (!l?.summary) return null
  // Story pages letter what the model got wrong in Stitch's own bubbles — nothing to fix there.
  const fixable = !asset.params?.storyLettering && l.checks.some((c) => c.status === 'misspelled' || c.status === 'missing')
  const fix = async (): Promise<void> => {
    setBusy(true)
    try {
      const [{ letteringBoxes, fixLetteringRequest }, { textToFix }] = await Promise.all([import('@/lib/lettering'), import('@shared/text-layout')])
      const boxes = letteringBoxes(asset.params, asset.prompt)
      const wrong = textToFix(boxes, l.checks as never).filter((b) => b.w < 0.99 || b.h < 0.99)
      const req = wrong.length ? fixLetteringRequest(asset.id, wrong, { origin: asset.origin }) : undefined
      if (!req) return void toast.info('Nothing Stitch can letter again', wrong.length ? 'No image editor is installed — Models → Image has Qwen Image 2.1 Edit.' : 'Words asked for without a box can be placed with Edit picture.')
      await useGen.getState().submit(req)
      toast.success('Lettering it again', 'The fixed picture goes into the library next to this one.')
    } catch (err) {
      toast.error('Couldn’t fix the lettering', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div>
      <div className="label-caps mb-1.5">Lettering</div>
      <div className="flex items-start gap-2 rounded-xl border border-line bg-white/[0.03] p-3 text-[12px] leading-relaxed text-fg-2">
        <SpellCheck className="mt-0.5 size-3.5 shrink-0 text-fg-3" />
        <span className="min-w-0 flex-1">{l.summary}</span>
      </div>
      {fixable && (
        <Button size="sm" variant="ghost" className="mt-2" loading={busy} onClick={() => void fix()}>
          Fix the lettering
        </Button>
      )}
    </div>
  )
}

/** Drop files anywhere inside; imports them and hands back assets. */
export function DropZone({
  kinds,
  onAssets,
  children,
  className,
  meta
}: {
  kinds: AssetKind[]
  onAssets: (assets: Asset[]) => void
  children: ReactNode
  className?: string
  meta?: Partial<Asset>
}): React.JSX.Element {
  const [over, setOver] = useState(false)
  const depth = useRef(0)
  const accepted = useMemo(() => new Set(kinds.flatMap((k) => ACCEPT[k])), [kinds])
  const onDrop = useCallback(
    async (e: DragEvent) => {
      e.preventDefault()
      depth.current = 0
      setOver(false)
      const paths = [...e.dataTransfer.files]
        .filter((f) => accepted.has(f.name.split('.').pop()?.toLowerCase() ?? ''))
        .map((f) => window.stitch.pathForFile(f))
        .filter(Boolean)
      const assetId = e.dataTransfer.getData('application/x-stitch-asset')
      if (assetId) {
        const a = db.get('assets', assetId)
        if (a && kinds.includes(a.kind)) onAssets([a])
        return
      }
      if (paths.length) onAssets(await importFiles(paths, meta))
    },
    [accepted, kinds, meta, onAssets]
  )
  return (
    <div
      className={cn('relative', className)}
      onDragEnter={(e) => {
        e.preventDefault()
        depth.current++
        setOver(true)
      }}
      onDragLeave={() => {
        depth.current--
        if (depth.current <= 0) setOver(false)
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
    >
      {children}
      <AnimatePresence>
        {over && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-[inherit] border-2 border-dashed border-[color-mix(in_oklab,var(--accent)_60%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] backdrop-blur-sm"
          >
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <Upload className="size-4" /> Drop to add
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/** Pick assets from the library or import from disk. */
export function AssetPicker({
  open,
  onClose,
  kinds,
  multiple,
  onPick,
  title
}: {
  open: boolean
  onClose: () => void
  kinds: AssetKind[]
  multiple?: boolean
  onPick: (assets: Asset[]) => void
  title?: string
}): React.JSX.Element {
  const assets = useCollection('assets')
  const compact = useCompact()
  const [kind, setKind] = useState<AssetKind>(kinds[0])
  const [sel, setSel] = useState<ID[]>([])
  // Only while it's open (it stays mounted closed in many forms); a big library shows a page of thumbnails at a time.
  const list = useMemo(() => (open ? assets.filter((a) => a.kind === kind) : []), [open, assets, kind])
  const { shown, more } = usePaged(list.length, { first: 120, page: 120, reset: `${open}|${kind}` })
  const done = (picked: Asset[]): void => {
    onPick(picked)
    setSel([])
    onClose()
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={title ?? (multiple ? 'Choose media' : `Choose ${kinds[0] === 'audio' ? 'audio' : kinds[0]}`)}
      width={880}
      headerAction={
        kinds.length > 1 ? (
          <Segmented size="sm" value={kind} onChange={setKind} items={kinds.map((k) => ({ value: k, label: k[0].toUpperCase() + k.slice(1), icon: compact ? undefined : kindIcon(k) }))} />
        ) : undefined
      }
      footer={
        <>
          <Button
            variant="ghost"
            icon={<Upload className="size-3.5" />}
            onClick={async () => {
              const imported = await pickAndImport(kind, multiple)
              if (imported.length) done(imported)
            }}
          >
            Import<span className="contents max-md:hidden"> from disk</span>
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {multiple && (
            <Button variant="primary" disabled={!sel.length} onClick={() => done(sel.map((id) => db.get('assets', id)!).filter(Boolean))}>
              Add {sel.length || ''}
            </Button>
          )}
        </>
      }
    >
      <DropZone kinds={kinds} onAssets={done} className="min-h-[360px] p-4 max-md:min-h-[280px] max-md:p-3">
        {list.length ? (
          <div className="grid grid-cols-5 gap-2.5 max-md:grid-cols-3 max-md:gap-2">
            {list.slice(0, shown).map((a) => (
              <AssetThumb
                key={a.id}
                asset={a}
                className="aspect-square"
                selected={sel.includes(a.id)}
                onClick={() => (multiple ? setSel((s) => (s.includes(a.id) ? s.filter((x) => x !== a.id) : [...s, a.id])) : done([a]))}
              />
            ))}
            {shown < list.length && <div ref={more} className="col-span-full h-px" />}
          </div>
        ) : (
          <EmptyState icon={kind === 'audio' ? <Music /> : <ImagePlus />} title={`No ${kind}s yet`} body={<><span className="max-md:hidden">Import from disk or drop files here.</span><span className="md:hidden">Tap Import to add one.</span></>} />
        )}
      </DropZone>
    </Dialog>
  )
}

/** Compact slot for a single media input (e.g. first frame). */
export function MediaSlot({
  value,
  onChange,
  kind,
  label,
  className,
  aspect = 'aspect-video'
}: {
  value: ID | undefined
  onChange: (id: ID | undefined) => void
  kind: AssetKind
  label: string
  className?: string
  aspect?: string
}): React.JSX.Element {
  const asset = useDoc('assets', value)
  const [picker, setPicker] = useState(false)
  return (
    <>
      <DropZone kinds={[kind]} onAssets={(a) => a[0] && onChange(a[0].id)} className={className}>
        {asset ? (
          <AssetThumb asset={asset} className={cn('w-full', kind !== 'audio' ? aspect : 'h-20')} onClick={() => setPicker(true)}>
            <button
              onClick={(e) => {
                e.stopPropagation()
                onChange(undefined)
              }}
              className="absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-md bg-black/55 text-white opacity-0 backdrop-blur transition group-hover:opacity-100 hover:bg-black/75 max-md:size-7 max-md:opacity-100"
            >
              <X className="size-3.5" />
            </button>
          </AssetThumb>
        ) : (
          <button
            onClick={() => setPicker(true)}
            className={cn(
              'flex w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-line-strong bg-white/[0.02] text-fg-3 transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:bg-white/[0.04] hover:text-fg-2',
              kind !== 'audio' ? aspect : 'h-20'
            )}
          >
            {kind === 'audio' ? <Music className="size-4.5" /> : <ImagePlus className="size-4.5" />}
            <span className="text-[11.5px] font-medium">{label}</span>
          </button>
        )}
      </DropZone>
      <AssetPicker open={picker} onClose={() => setPicker(false)} kinds={[kind]} onPick={(a) => a[0] && onChange(a[0].id)} />
    </>
  )
}

/** Row of media inputs (reference images / voice clips). */
export function MediaList({
  value,
  onChange,
  kind,
  max = 9,
  label = 'Add',
  tags,
  onRemoved
}: {
  value: ID[]
  onChange: (ids: ID[]) => void
  kind: AssetKind
  max?: number
  label?: string
  /** Number them as the prompt's tags (`@image 1`…): their place in the request. */
  tags?: 'image' | 'audio'
  /** One was taken out (its 1-based place): prompts move their tags along (`remapRefTags`). */
  onRemoved?: (n: number) => void
}): React.JSX.Element {
  useCollection('assets')
  const [picker, setPicker] = useState(false)
  // By id, so an input that was deleted from the library while in use (`Asset.hidden`) still shows.
  const items = value.map((id) => db.get('assets', id)).filter(Boolean) as Asset[]
  return (
    <DropZone kinds={[kind]} onAssets={(a) => onChange([...value, ...a.map((x) => x.id)].slice(0, max))}>
      <div className={cn('grid gap-2', kind === 'audio' ? 'grid-cols-2' : 'grid-cols-4')}>
        <AnimatePresence initial={false}>
          {items.map((a, i) => (
            <motion.div key={a.id} layout initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9 }} transition={spring}>
              <AssetThumb asset={a} className={kind === 'audio' ? 'h-16' : 'aspect-square'} hoverPlay={false}>
                {tags ? (
                  <span className="absolute top-1 left-1 rounded-full bg-[color-mix(in_oklab,var(--accent)_70%,rgb(0_0_0/0.5))] px-1.5 text-[9.5px] leading-[15px] font-semibold text-white shadow-[0_1px_4px_rgb(0_0_0/0.5)]" title={`Write @${tags}${value.indexOf(a.id) + 1} in the prompt to point at it`}>
                    @{tags} {value.indexOf(a.id) + 1}
                  </span>
                ) : (
                  <span className="absolute top-1 left-1 rounded bg-black/60 px-1 font-mono text-[9.5px] text-white/90">{i + 1}</span>
                )}
                <button
                  aria-label="Remove"
                  onClick={() => {
                    const n = value.indexOf(a.id) + 1
                    onChange(value.filter((x) => x !== a.id))
                    if (n) onRemoved?.(n)
                  }}
                  className="absolute top-1 right-1 grid size-5 place-items-center rounded bg-black/60 text-white opacity-0 transition group-hover:opacity-100 max-md:size-6 max-md:opacity-100"
                >
                  <X className="size-3" />
                </button>
              </AssetThumb>
            </motion.div>
          ))}
        </AnimatePresence>
        {items.length < max && (
          <button
            onClick={() => setPicker(true)}
            className={cn(
              'flex flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-line-strong text-fg-3 transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:text-fg-2',
              kind === 'audio' ? 'h-16' : 'aspect-square'
            )}
          >
            <Plus className="size-4" />
            <span className="text-[10.5px] font-medium">{label}</span>
          </button>
        )}
      </div>
      <AssetPicker open={picker} onClose={() => setPicker(false)} kinds={[kind]} multiple onPick={(a) => onChange([...value, ...a.map((x) => x.id)].slice(0, max))} />
    </DropZone>
  )
}

/** An asset's prompt with its picture / sound tags as chips, resolved against what its render was given. */
function AssetPrompt({ asset }: { asset: Asset }): React.JSX.Element {
  const recipe = useGen((s) => s.recipes.find((r) => r.id === asset.recipeId))
  const refs = useRefs(recipe, asset.params)
  return <PromptText text={asset.prompt ?? ''} refs={refs} />
}
