// The prompt box from the reference: add (+) / ask-first / approvals on the left, mic + send on the right, a live
// waveform bar while recording, and the tray under it (Choose project · Files · Plugins, `ComposerTools.tsx`). On
// phones the left-hand controls fold into a "+" sheet and only active options stay visible as chips.
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUp, AudioLines, Check, CircleOff, FileText, FolderOpen, Hand, Layers, Mic, Paperclip, Plus, Square, Upload, X } from 'lucide-react'
import type { ApprovalMode } from '@shared/approvals'
import type { Asset, ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { rise, spring, springSnappy, stagger } from '@/lib/motion'
import { isTouch, useCompact } from '@/lib/platform'
import { ACCEPT, AssetPicker, AssetThumb, DropZone, importFiles } from '@/components/media'
import { Switch } from '@/components/ui/controls'
import { Textarea } from '@/components/ui/input'
import { Dialog, Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { invoke } from '@/lib/api'
import { micStream } from '@/lib/audio-devices'
import { useCollection, useDocs } from '@/stores/db'
import { toast } from '@/stores/toast'
import { ApprovalPill, ComposerTray, type TrayProps } from './ComposerTools'
import { GlowRing } from '@/components/ui/misc'

/**
 * The box's animated glow outline (`.glow-border`'s light: the same conic gradient and turn, `.glow-turn`) drawn once
 * around the box and the tray under it together, so the two read as one lit shape. The outline is an SVG mask of their
 * joined shape, re-measured whenever either changes size.
 */
function JoinedGlow({ box, tray, active }: { box: RefObject<HTMLDivElement | null>; tray: RefObject<HTMLDivElement | null>; active: boolean }): React.JSX.Element {
  const [mask, setMask] = useState<string>()
  // After the commit (the box and tray refs are set by then, whatever their order).
  useEffect(() => {
    const b = box.current
    const t = tray.current
    if (!b || !t) return
    const measure = (): void => {
      const W = b.offsetWidth
      const Hb = b.offsetHeight
      const tl = t.offsetLeft - b.offsetLeft
      const tt = t.offsetTop - b.offsetTop
      const Wt = t.offsetWidth
      const Ht = t.offsetHeight
      if (!W || !Hb || !Wt) return
      // The light sits in the 1px just outside the edge (like .glow-border): the path runs 0.5px out, 1px wide, in the
      // overlay's coordinates (the overlay starts 1px above / left of the box).
      const e = 0.5
      const o = 1
      const R = 18 + e
      const r = 14 + e
      const x0 = -e + o
      const y0 = -e + o
      const x1 = W + e + o
      const y1 = Hb + e + o
      const tx0 = tl - e + o
      const tx1 = tl + Wt + e + o
      const ty1 = tt + Ht + e + o
      const f = (n: number): string => n.toFixed(2)
      // Where each side of the tray meets the box's bottom corner (on its arc, or on the straight bottom edge).
      const dxR = tx1 - (x1 - R)
      const dxL = x0 + R - tx0
      const right = dxR > 0 && dxR < R ? `A ${f(R)} ${f(R)} 0 0 1 ${f(tx1)} ${f(y1 - R + Math.sqrt(R * R - dxR * dxR))}` : `A ${f(R)} ${f(R)} 0 0 1 ${f(x1 - R)} ${f(y1)} L ${f(tx1)} ${f(y1)}`
      const left = dxL > 0 && dxL < R ? `L ${f(tx0)} ${f(y1 - R + Math.sqrt(R * R - dxL * dxL))} A ${f(R)} ${f(R)} 0 0 1 ${f(x0)} ${f(y1 - R)}` : `L ${f(tx0)} ${f(y1)} L ${f(x0 + R)} ${f(y1)} A ${f(R)} ${f(R)} 0 0 1 ${f(x0)} ${f(y1 - R)}`
      const d = [
        `M ${f(x0 + R)} ${f(y0)}`,
        `L ${f(x1 - R)} ${f(y0)}`,
        `A ${f(R)} ${f(R)} 0 0 1 ${f(x1)} ${f(y0 + R)}`,
        `L ${f(x1)} ${f(y1 - R)}`,
        right,
        `L ${f(tx1)} ${f(ty1 - r)}`,
        `A ${f(r)} ${f(r)} 0 0 1 ${f(tx1 - r)} ${f(ty1)}`,
        `L ${f(tx0 + r)} ${f(ty1)}`,
        `A ${f(r)} ${f(r)} 0 0 1 ${f(tx0)} ${f(ty1 - r)}`,
        left,
        `L ${f(x0)} ${f(y0 + R)}`,
        `A ${f(R)} ${f(R)} 0 0 1 ${f(x0 + R)} ${f(y0)}`,
        'Z'
      ].join(' ')
      const w = W + 2
      const h = Math.max(Hb, tt + Ht) + 2
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><path d="${d}" fill="none" stroke="#000" stroke-width="1"/></svg>`
      setMask(`url("data:image/svg+xml,${encodeURIComponent(svg)}")`)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(b)
    ro.observe(t)
    return () => ro.disconnect()
  }, [box, tray])
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute -inset-px z-10 overflow-hidden transition-opacity duration-500 ease-out [container-type:size]"
      style={{
        opacity: active && mask ? 1 : 0,
        WebkitMaskImage: mask,
        maskImage: mask,
        WebkitMaskSize: '100% 100%',
        maskSize: '100% 100%',
        WebkitMaskRepeat: 'no-repeat',
        maskRepeat: 'no-repeat'
      }}
    >
      {/* Only while it shows. The light is a square of the same conic gradient turning about the box's centre (a
          transform the compositor runs on its own) — the same picture as turning the gradient's start angle, which
          made the page restyle and repaint the outline every frame while you typed. */}
      {active && mask && <span data-idle-pause className="glow-turn" />}
    </span>
  )
}

export interface ComposerHandle {
  focus: () => void
  setText: (t: string) => void
  /** Pick files to attach (media become attachments; other files are read by the agent). */
  pickFiles: () => void
}

/** A non-media file attached to the message: its path (and, for small text files, its text) goes with it. */
interface FileRef {
  path: string
  name: string
}

const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|csv|tsv|js|mjs|cjs|ts|tsx|jsx|py|html?|css|scss|xml|ya?ml|toml|ini|cfg|conf|log|sql|sh|ps1|bat|cmd|c|cc|cpp|h|hpp|cs|rs|go|java|kt|swift|rb|php|lua|r|tex|srt|vtt)$/i
const TEXT_EACH = 24_000
const TEXT_TOTAL = 60_000

/** The message's file block: every path, plus the text of small text files (so any model can read them). */
async function filesBlock(files: FileRef[]): Promise<string> {
  let budget = TEXT_TOTAL
  const parts: string[] = ['Attached files:', ...files.map((f) => `- ${f.path}`)]
  for (const f of files) {
    if (!TEXT_EXT.test(f.name) || budget <= 0) continue
    const text = await invoke('sys:readText', f.path).catch(() => '')
    if (!text || text.includes('\u0000')) continue
    const body = text.length > Math.min(TEXT_EACH, budget) ? `${text.slice(0, Math.min(TEXT_EACH, budget))}\n…(cut)` : text
    budget -= body.length
    parts.push(`<file path="${f.path}">\n${body}\n</file>`)
  }
  return parts.join('\n')
}

function Pill({ icon, children, active, onClick, className }: { icon: React.ReactNode; children?: React.ReactNode; active?: boolean; onClick?: () => void; className?: string }): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.95 }}
      transition={springSnappy}
      onClick={onClick}
      data-on={active ? 'true' : undefined}
      className={cn('clay-btn inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium [&>svg]:size-3.5', active ? 'glow-accent' : 'text-fg-3 hover:text-fg-2', className)}
    >
      {icon}
      {children}
    </motion.button>
  )
}

function SheetRow({ icon, title, body, onClick, right, active, plain }: { icon: React.ReactNode; title: React.ReactNode; body?: React.ReactNode; onClick?: () => void; right?: React.ReactNode; active?: boolean; plain?: boolean }): React.JSX.Element {
  return (
    <motion.button
      variants={rise}
      whileTap={{ scale: 0.98 }}
      transition={springSnappy}
      onClick={onClick}
      className={cn('clay-ghost flex min-h-13 w-full items-center gap-3 rounded-2xl px-2.5 py-2 text-left', active && 'clay-pressed')}
    >
      <span className={cn('clay grid size-9 shrink-0 place-items-center rounded-xl [&>svg]:size-4', active && !plain ? 'glow-accent' : 'text-fg-2')}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px] font-medium">{title}</span>
        {body && <span className="block truncate text-[11.5px] text-fg-3">{body}</span>}
      </span>
      {right}
    </motion.button>
  )
}

/** Phone: attach / project / ask-first live in one bottom sheet behind the "+" button. */
function OptionsSheet({
  open,
  onClose,
  onLibrary,
  onUpload,
  askFirst,
  onAskFirst,
  projectId,
  onProject
}: {
  open: boolean
  onClose: () => void
  onLibrary: () => void
  onUpload: () => void
  askFirst: boolean
  onAskFirst: (v: boolean) => void
  projectId?: ID
  onProject?: (id: ID | undefined) => void
}): React.JSX.Element {
  const projects = useCollection('projects')
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title="Add to your message">
      <motion.div variants={stagger(0.03, 0.08)} initial="initial" animate="animate" className="flex flex-col gap-1 px-2.5 pt-2 pb-4">
        <SheetRow icon={<FolderOpen />} title="Choose from your library" body="Images, videos and audio on your PC" onClick={onLibrary} />
        <SheetRow icon={<Upload />} title="Upload a file" body="Send a photo, clip or recording" onClick={onUpload} />
        <motion.label variants={rise} className="flex min-h-13 items-center gap-3 rounded-2xl px-2.5 py-2">
          <span className={cn('clay grid size-9 shrink-0 place-items-center rounded-xl transition-colors [&>svg]:size-4', askFirst ? 'glow-accent' : 'text-fg-2')}>
            <Hand />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13.5px] font-medium">Ask before generating</span>
            <span className="block text-[11.5px] text-fg-3">Approve each image, video or voice line first</span>
          </span>
          <Switch checked={askFirst} onChange={onAskFirst} />
        </motion.label>
        {onProject && (
          <>
            <motion.div variants={rise} className="label-caps px-2.5 pt-3 pb-1">
              Project
            </motion.div>
            <SheetRow icon={<CircleOff />} title="No project" body="Results go to your general library" plain active={!projectId} right={!projectId && <Check className="size-4 text-accent" />} onClick={() => onProject(undefined)} />
            {projects.map((p) => (
              <SheetRow key={p.id} icon={<Layers />} title={p.name} active={projectId === p.id} right={projectId === p.id && <Check className="size-4 text-accent" />} onClick={() => onProject(p.id)} />
            ))}
          </>
        )}
      </motion.div>
    </Dialog>
  )
}

/** Mic capture with an analyser-driven waveform; saves the take as an audio asset. */
function useRecorder(onDone: (asset: Asset) => void): { recording: boolean; levels: number[]; start: () => void; stop: (keep: boolean) => void } {
  const [recording, setRecording] = useState(false)
  const [levels, setLevels] = useState<number[]>(() => Array(48).fill(0.05))
  const rec = useRef<{ mr: MediaRecorder; stream: MediaStream; ctx: AudioContext; raf: number; chunks: Blob[]; keep: boolean } | null>(null)

  const start = async (): Promise<void> => {
    try {
      const stream = await micStream()
      const ctx = new AudioContext()
      const src = ctx.createMediaStreamSource(stream)
      const an = ctx.createAnalyser()
      an.fftSize = 256
      src.connect(an)
      const data = new Uint8Array(an.frequencyBinCount)
      // WebM on Chromium; the iPhone app's WebKit records MP4 (AAC).
      const mime = ['audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m))
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
      const state = { mr, stream, ctx, raf: 0, chunks: [] as Blob[], keep: true }
      rec.current = state
      mr.ondataavailable = (e) => e.data.size && state.chunks.push(e.data)
      mr.onstop = async () => {
        cancelAnimationFrame(state.raf)
        stream.getTracks().forEach((t) => t.stop())
        void ctx.close()
        setRecording(false)
        if (!state.keep || !state.chunks.length) return
        const type = mr.mimeType || mime || 'audio/webm'
        const bytes = new Uint8Array(await new Blob(state.chunks, { type }).arrayBuffer())
        const asset = await invoke('assets:saveBytes', bytes, 'audio', /mp4|aac/.test(type) ? 'm4a' : 'webm', { name: 'Voice memo', source: 'imported' })
        onDone(asset)
      }
      mr.start()
      setRecording(true)
      let t = 0
      const tick = (): void => {
        state.raf = requestAnimationFrame(tick)
        if (++t % 3) return
        an.getByteTimeDomainData(data)
        let peak = 0
        for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128)
        setLevels((l) => [...l.slice(1), Math.max(0.05, Math.min(1, peak * 2.4))])
      }
      tick()
    } catch {
      toast.error('Microphone unavailable', 'Allow microphone access in Windows privacy settings.')
    }
  }
  const stop = (keep: boolean): void => {
    if (!rec.current) return
    rec.current.keep = keep
    rec.current.mr.stop()
    rec.current = null
  }
  useEffect(() => () => stop(false), [])
  return { recording, levels, start: () => void start(), stop }
}

export const Composer = forwardRef<
  ComposerHandle,
  {
    onSend: (text: string, attachments: ID[]) => void
    running?: boolean
    onStop?: () => void
    askFirst: boolean
    onAskFirst: (v: boolean) => void
    projectId?: ID
    onProject?: (id: ID | undefined) => void
    placeholder?: string
    autoFocus?: boolean
    className?: string
    /** Docked under a chat transcript: starts as a single line on phones. */
    docked?: boolean
    /** A narrow box (the Director window): shorter chip labels. */
    slim?: boolean
    /** Voice chat: while the box is empty, the send button starts it. */
    onVoice?: () => void
    /** How the agent's actions are approved in this chat (the approval pill). */
    approvals?: ApprovalMode
    onApprovals?: (m: ApprovalMode) => void
    agentName?: string
    /** The tray under the box: project / workspace, files, plugins (the composer supplies Files). */
    tray?: Omit<TrayProps, 'onFiles' | 'fileCount'>
    /** Anything else in that strip under the box instead of the tray (the Director window: its model and effort). */
    footer?: React.ReactNode
  }
>(function Composer({ onSend, running, onStop, askFirst, onAskFirst, projectId, onProject, placeholder = 'Ask anything, or describe what to create…', autoFocus, className, docked, slim, onVoice, approvals, onApprovals, agentName = 'the agent', tray, footer }, ref) {
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<ID[]>([])
  const attachedById = new Map(useDocs('assets', attachments).flatMap((x) => (x && !x.hidden ? [[x.id, x] as const] : [])))
  const [files, setFiles] = useState<FileRef[]>([])
  const [picker, setPicker] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [focused, setFocused] = useState(false)
  // Focus anywhere in the box or the tray lights the joined outline.
  const [within, setWithin] = useState(false)
  const compact = useCompact()
  const input = useRef<HTMLTextAreaElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const trayRef = useRef<HTMLDivElement>(null)
  const projects = useCollection('projects')
  const project = projects.find((p) => p.id === projectId)
  const recorder = useRecorder((a) => setAttachments((x) => [...x, a.id]))
  // The strip under the box: the chat's tray, or a caller's own footer.
  const strip = !!tray || !!footer

  /** Any files: media join the attachments (the library), the rest go with the message as paths / text. */
  const pickFiles = async (): Promise<void> => {
    const paths = await invoke('sys:pickFiles', { multi: true, title: 'Attach files' }).catch(() => [] as string[])
    if (!paths.length) return
    const media = new Set([...ACCEPT.image, ...ACCEPT.video, ...ACCEPT.audio])
    const ext = (p: string): string => p.split('.').pop()?.toLowerCase() ?? ''
    const isMedia = paths.filter((p) => media.has(ext(p)))
    const other = paths.filter((p) => !media.has(ext(p)))
    if (isMedia.length) {
      const imported = await importFiles(isMedia)
      setAttachments((x) => [...x, ...imported.map((a) => a.id)])
    }
    if (other.length) setFiles((x) => [...x, ...other.filter((p) => !x.some((f) => f.path === p)).map((p) => ({ path: p, name: p.split(/[\\/]/).pop() ?? p }))])
  }

  useImperativeHandle(ref, () => ({
    pickFiles: () => void pickFiles(),
    focus: () => input.current?.focus(),
    setText: (t) => {
      setText(t)
      requestAnimationFrame(() => {
        input.current?.focus()
        input.current?.setSelectionRange(t.length, t.length)
      })
    }
  }))

  const submit = (): void => {
    const t = text.trim()
    if (!t && !attachments.length && !files.length) return
    const sent = files
    setText('')
    setAttachments([])
    setFiles([])
    if (!sent.length) return onSend(t, attachments)
    void filesBlock(sent).then((block) => onSend([t, block].filter(Boolean).join('\n\n'), attachments))
  }

  const upload = async (): Promise<void> => {
    const paths = await invoke('sys:pickFiles', { multi: true, filters: [{ name: 'Media', extensions: [...ACCEPT.image, ...ACCEPT.video, ...ACCEPT.audio] }] })
    if (!paths.length) return
    const imported = await importFiles(paths)
    setAttachments((x) => [...x, ...imported.map((a) => a.id)])
  }

  const micButton = (
    <motion.button
      whileTap={{ scale: 0.9 }}
      onClick={() => (recorder.recording ? recorder.stop(true) : recorder.start())}
      data-on={recorder.recording ? 'true' : undefined}
      className={cn('clay-btn grid size-8.5 place-items-center rounded-full max-md:size-9.5 max-md:shrink-0', recorder.recording ? 'clay-danger text-danger' : 'text-fg-2 hover:text-fg')}
      title="Record audio"
    >
      <Mic className="size-4" />
    </motion.button>
  )

  const sendButton = (
    <AnimatePresence mode="popLayout" initial={false}>
      {running ? (
        <motion.button key="stop" initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.6, opacity: 0 }} transition={springSnappy} onClick={onStop} className="clay-btn grid size-8.5 place-items-center rounded-full text-fg max-md:size-9.5 max-md:shrink-0" title="Stop">
          <Square className="size-3 fill-current" />
        </motion.button>
      ) : onVoice && !text.trim() && !attachments.length && !files.length ? (
        <motion.button
          key="voice"
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.6, opacity: 0 }}
          whileTap={{ scale: 0.9 }}
          transition={springSnappy}
          onClick={onVoice}
          className="clay-accent bg-grad grid size-8.5 place-items-center rounded-full text-white max-md:size-9.5 max-md:shrink-0"
          title="Voice chat"
        >
          <AudioLines className="size-4" strokeWidth={2.4} />
        </motion.button>
      ) : (
        <motion.button
          key="send"
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          exit={{ scale: 0.6, opacity: 0 }}
          whileTap={{ scale: 0.9 }}
          transition={springSnappy}
          onClick={submit}
          disabled={!text.trim() && !attachments.length && !files.length}
          className="clay-accent bg-grad grid size-8.5 place-items-center rounded-full text-white disabled:opacity-35 max-md:size-9.5 max-md:shrink-0"
          title="Send (Enter)"
        >
          <ArrowUp className="size-4" strokeWidth={2.5} />
        </motion.button>
      )}
    </AnimatePresence>
  )

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <AnimatePresence initial={false}>
        {recorder.recording && (
          <motion.div
            initial={{ opacity: 0, y: 8, height: 0 }}
            animate={{ opacity: 1, y: 0, height: compact ? 48 : 44 }}
            exit={{ opacity: 0, y: 6, height: 0 }}
            transition={spring}
            className="glass hairline flex items-center gap-3 overflow-hidden rounded-xl px-3"
          >
            <span className="flex items-center gap-2 text-[12px] text-fg-2">
              <span className="size-2 animate-pulse rounded-full bg-danger" /> Recording…
            </span>
            <div className="flex h-6 min-w-0 flex-1 items-center justify-center gap-[2px] overflow-hidden">
              {recorder.levels.map((l, i) => (
                <span key={i} className="w-[3px] rounded-full bg-gradient-to-t from-[var(--accent-2)] to-[var(--accent)] transition-[height] duration-75" style={{ height: `${Math.round(l * 100)}%`, opacity: 0.35 + l * 0.65 }} />
              ))}
            </div>
            <button onClick={() => recorder.stop(false)} className="clay-ghost grid size-7 shrink-0 place-items-center rounded-full text-fg-3 hover:text-fg max-md:size-9" title="Discard">
              <X className="size-3.5" />
            </button>
            <button onClick={() => recorder.stop(true)} className="clay-btn grid size-7 shrink-0 place-items-center rounded-full text-fg max-md:size-9" title="Attach recording">
              <Square className="size-3 fill-current" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <DropZone kinds={['image', 'video', 'audio']} onAssets={(a) => setAttachments((x) => [...x, ...a.map((y) => y.id)])} className="rounded-[18px]">
        <div
          className="relative"
          // DOM focus only, like :focus-within (menus opened from the box live in portals; React bubbles their focus here).
          onFocus={(e) => setWithin(e.currentTarget.contains(e.target as Node))}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setWithin(false)
          }}
        >
          {strip && <JoinedGlow box={boxRef} tray={trayRef} active={focused || within} />}
          <div
            ref={boxRef}
            data-active={focused || undefined}
            className={cn('glass hairline relative z-[1] rounded-[18px] transition-[box-shadow] duration-500', !strip && 'glow-border', (focused || (strip && within)) && 'shadow-[0_18px_60px_-20px_color-mix(in_oklab,var(--accent)_45%,transparent)]')}
          >
            {!strip && <GlowRing />}
            <AnimatePresence initial={false}>
              {files.length > 0 && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={spring} className="overflow-hidden">
                  <div className="flex flex-wrap gap-1.5 px-3.5 pt-3">
                    {files.map((f) => (
                      <motion.span key={f.path} layout initial={{ scale: 0.85, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring} title={f.path} className="clay inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-lg pr-1 pl-2 text-[11.5px] text-fg-2">
                        <FileText className="size-3.5 shrink-0 text-fg-3" />
                        <span className="truncate">{f.name}</span>
                        <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((x) => x.filter((y) => y.path !== f.path))} className="grid size-5 place-items-center rounded-md text-fg-3 hover:text-fg">
                          <X className="size-3" />
                        </button>
                      </motion.span>
                    ))}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
            <AnimatePresence initial={false}>
              {attachments.length > 0 && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={spring} className="overflow-hidden">
                  <div className="flex flex-wrap gap-2 px-3.5 pt-3">
                    {attachments.map((id) => {
                      const a = attachedById.get(id)
                      if (!a) return null
                      return (
                        <motion.div key={id} layout initial={{ scale: 0.8, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring}>
                          <AssetThumb asset={a} className="size-14" rounded="rounded-lg" hoverPlay={false}>
                            <button onClick={() => setAttachments((x) => x.filter((y) => y !== id))} className="absolute top-0.5 right-0.5 grid size-5 place-items-center rounded-md bg-black/60 text-white opacity-0 transition group-hover:opacity-100 max-md:size-6 max-md:rounded-full max-md:opacity-100">
                              <X className="size-3" />
                            </button>
                          </AssetThumb>
                        </motion.div>
                      )
                    })}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
            <Textarea
              ref={input}
              bare
              autoFocus={autoFocus}
              minRows={compact && docked ? 1 : 2}
              maxRows={compact ? 7 : 12}
              value={text}
              placeholder={placeholder}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                // Touch keyboards have no Shift+Enter: there Enter adds a line and the send button sends.
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !isTouch) {
                  e.preventDefault()
                  if (!running) submit()
                }
              }}
              className="px-4 pt-3.5 text-[14px] leading-relaxed max-md:px-3.5 max-md:pt-3 max-md:text-[15px]"
            />
            {compact ? (
              <div className="flex items-center gap-1.5 px-2.5 pt-1 pb-2.5">
                <motion.button
                  whileTap={{ scale: 0.9 }}
                  transition={springSnappy}
                  onClick={() => setSheet(true)}
                  aria-label="Attach, project and options"
                  data-on={sheet ? 'true' : undefined}
                  className={cn('clay-btn grid size-9.5 shrink-0 place-items-center rounded-full', sheet ? 'glow-accent' : 'text-fg-2')}
                >
                  <motion.span animate={{ rotate: sheet ? 45 : 0 }} transition={springSnappy} className="grid place-items-center">
                    <Plus className="size-[18px]" />
                  </motion.span>
                </motion.button>
                <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none]! [mask-image:linear-gradient(90deg,#000_calc(100%-14px),transparent)] [&::-webkit-scrollbar]:hidden">
                  <AnimatePresence initial={false} mode="popLayout">
                    {project && (
                      <motion.span key="project" layout initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }} transition={springSnappy} className="shrink-0">
                        <Pill icon={<Layers />} active onClick={() => setSheet(true)} className="h-8 max-w-[150px]">
                          <span className="truncate">{project.name}</span>
                        </Pill>
                      </motion.span>
                    )}
                    {approvals && onApprovals && (
                      <motion.span key="approvals" layout initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }} transition={springSnappy} className="shrink-0">
                        <ApprovalPill value={approvals} onChange={onApprovals} agentName={agentName} className="h-8" />
                      </motion.span>
                    )}
                    {askFirst && (
                      <motion.span key="ask" layout initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.85 }} transition={springSnappy} className="shrink-0">
                        <Pill icon={<Hand />} active onClick={() => onAskFirst(false)} className="h-8 whitespace-nowrap">
                          Ask first
                          <X className="text-fg-3" />
                        </Pill>
                      </motion.span>
                    )}
                  </AnimatePresence>
                </div>
                {micButton}
                {sendButton}
              </div>
            ) : (
              <div className="flex items-center gap-1.5 px-3 pt-1 pb-3">
                <Menu
                  align="start"
                  side="top"
                  trigger={
                    <motion.button type="button" whileTap={{ scale: 0.9 }} transition={springSnappy} aria-label="Add photos, clips and files" className="clay-btn grid size-7 shrink-0 place-items-center rounded-lg text-fg-2 hover:text-fg">
                      <Plus className="size-4" />
                    </motion.button>
                  }
                >
                  <MenuItem icon={<FolderOpen />} description="Pictures, clips and sounds you made" onSelect={() => setPicker(true)}>
                    From your library
                  </MenuItem>
                  <MenuItem icon={<Paperclip />} description="Any file — the agent reads it" onSelect={() => void pickFiles()}>
                    Files from this PC
                  </MenuItem>
                </Menu>
                {onProject && !tray && (
                  <Menu
                    trigger={
                      <span>
                        <Pill icon={<Layers />} active={!!project}>
                          {project?.name ?? 'No project'}
                        </Pill>
                      </span>
                    }
                  >
                    <MenuItem onSelect={() => onProject(undefined)}>No project</MenuItem>
                    {projects.length > 0 && <MenuSeparator />}
                    {projects.map((p) => (
                      <MenuItem key={p.id} onSelect={() => onProject(p.id)}>
                        {p.name}
                      </MenuItem>
                    ))}
                  </Menu>
                )}
                <Pill icon={<Hand />} active={askFirst} onClick={() => onAskFirst(!askFirst)}>
                  {slim ? 'Ask first' : 'Ask before generating'}
                </Pill>
                {approvals && onApprovals && <ApprovalPill value={approvals} onChange={onApprovals} agentName={agentName} className={slim ? 'max-w-[128px]' : undefined} />}
                <div className="flex-1" />
                {micButton}
                {sendButton}
              </div>
            )}
          </div>
          {strip && (
            <div ref={trayRef} className="milled relative z-0 mx-3 -mt-px rounded-b-[14px] border-t-0 max-md:mx-2">
              {tray ? <ComposerTray {...tray} onFiles={() => void pickFiles()} fileCount={files.length} /> : footer}
            </div>
          )}
        </div>
      </DropZone>
      <AssetPicker open={picker} onClose={() => setPicker(false)} kinds={['image', 'video', 'audio']} multiple onPick={(a) => setAttachments((x) => [...x, ...a.map((y) => y.id)])} />
      {compact && (
        <OptionsSheet
          open={sheet}
          onClose={() => setSheet(false)}
          onLibrary={() => {
            setSheet(false)
            setTimeout(() => setPicker(true), 180)
          }}
          onUpload={() => {
            setSheet(false)
            void upload()
          }}
          askFirst={askFirst}
          onAskFirst={onAskFirst}
          projectId={projectId}
          onProject={
            onProject && !tray
              ? (id) => {
                  onProject(id)
                  setSheet(false)
                }
              : undefined
          }
        />
      )}
    </div>
  )
})
