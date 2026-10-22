// The Voice studio's VoiceStudio view: VoiceStudio's own app (debpalash/VoiceStudio, AGPL-3.0) in a frame, in
// Stitch's theme. Not installed → what it is and an Install button (the user's word starts the download);
// installing → the steps; installed → it starts by itself and the frame shows it.
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Check, Coffee, FolderOpen, Info, MoreHorizontal, Power, RotateCcw, ScrollText, Trash2, X } from 'lucide-react'
import { VOICESTUDIO_CREATOR, VOICESTUDIO_KOFI, VOICESTUDIO_PHASES, VOICESTUDIO_RELEASE, VOICESTUDIO_SOURCE, type VoiceStudioStatus } from '@shared/voicestudio'
import { errorText, invoke } from '@/lib/api'
import { useDecorRest } from '@/lib/idle'
import { cn } from '@/lib/utils'
import { ease, rise, spring } from '@/lib/motion'
import { MeshArt } from '@/components/art'
import { Button, IconButton } from '@/components/ui/button'
import { ProgressBar, Spinner } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { toast } from '@/stores/toast'
import { useVoiceStudio, watchVoiceStudio } from './store'
import { voiceStudioCss } from './theme'

const gb = (n?: number): string => (n === undefined ? '—' : `${(n / 1024 ** 3).toFixed(n >= 100 * 1024 ** 3 ? 0 : 1)} GB`)
const mb = (n: number): string => `${Math.round(n / 1024 ** 2)} MB`

function elapsed(since: number): string {
  const s = Math.max(0, Math.round((Date.now() - since) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

function useTick(on: boolean, ms = 1000): void {
  const [, set] = useState(0)
  useEffect(() => {
    if (!on) return
    const t = window.setInterval(() => set((n) => n + 1), ms)
    return () => window.clearInterval(t)
  }, [on, ms])
}

function LogLines({ lines, className }: { lines: string[]; className?: string }): React.JSX.Element {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight })
  }, [lines.length])
  return (
    <pre ref={ref} className={cn('milled max-h-56 overflow-auto rounded-xl px-3 py-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2', className)}>
      {lines.join('\n') || '—'}
    </pre>
  )
}

/** The creator, a thank-you and their Ko-fi: VoiceStudio is free, and it's their work. */
export function CreatorThanks({ className }: { className?: string }): React.JSX.Element {
  return (
    <div className={cn('milled flex items-start gap-3 rounded-2xl px-4 py-3', className)}>
      <span className="glow-accent mt-0.5 shrink-0 text-accent">
        <Coffee className="size-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-[12.5px] leading-relaxed text-fg-2">
          VoiceStudio is made by <span className="font-semibold text-fg">{VOICESTUDIO_CREATOR}</span>. Thank you, Palash, for all the hard work that goes into building it and keeping it free.
          If it helps you, please consider supporting them on Ko-fi — every bit keeps it going.
        </p>
        <Button size="sm" variant="primary" icon={<Coffee className="size-3.5" />} onClick={() => window.open(VOICESTUDIO_KOFI, '_blank')}>
          Support {VOICESTUDIO_CREATOR.split(' ')[0]} on Ko-fi
        </Button>
      </div>
    </div>
  )
}

export function LicenseNote({ className }: { className?: string }): React.JSX.Element {
  return (
    <p className={cn('text-[11.5px] leading-relaxed text-fg-3', className)}>
      VoiceStudio is free software by {VOICESTUDIO_CREATOR} and its contributors under the GNU AGPL-3.0. Stitch downloads the official release from GitHub and runs it unchanged, in Stitch’s theme.{' '}
      <a className="text-fg-2 underline decoration-line-strong underline-offset-2 hover:text-fg" href={VOICESTUDIO_SOURCE} target="_blank" rel="noreferrer">
        Source code
      </a>
    </p>
  )
}

// ─── Not installed ───────────────────────────────────────────────────────────

function InstallCard({ s, onTts }: { s: VoiceStudioStatus; onTts: () => void }): React.JSX.Element {
  const short = s.freeBytes !== undefined && s.freeBytes < s.needBytes
  return (
    <motion.div variants={rise} initial="initial" animate="animate" className="glass mx-auto w-full max-w-[640px] overflow-hidden rounded-3xl border border-line">
      <MeshArt seed="voicestudio" live icon={<AudioLines />} className="h-40" />
      <div className="space-y-4 p-6">
        <div>
          <div className="text-[19px] font-semibold tracking-tight">VoiceStudio</div>
          <p className="mt-1 text-[13px] leading-relaxed text-fg-2">
            Clone and design voices, direct their delivery, dub videos, make audiobooks and transcribe — with its 30-odd voice engines, all on your own GPU. It runs here inside Stitch, and the
            voices you make in it work everywhere Stitch speaks.
          </p>
        </div>
        <div className="milled grid gap-2 rounded-2xl px-4 py-3 text-[12.5px]">
          <Row label="Download">
            VoiceStudio {VOICESTUDIO_RELEASE.version} · {mb(VOICESTUDIO_RELEASE.size)} from GitHub
          </Row>
          <Row label="Its runtime">≈ 9 GB (Python 3.11 and PyTorch), installed once</Row>
          <Row label="Voice models">downloaded inside VoiceStudio when you pick them</Row>
          <Row label="Folder">
            <span className="font-mono text-[11.5px]">{s.dir}</span>
          </Row>
          <Row label="Free there">
            <span className={cn(short && 'text-danger')}>{gb(s.freeBytes)}</span> <span className="text-fg-3">· about {gb(s.needBytes)} needed</span>
          </Row>
        </div>
        {s.error && <p className="rounded-xl bg-danger/10 px-3 py-2 text-[12.5px] text-danger">{s.error}</p>}
        <CreatorThanks />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" icon={<AudioLines className="size-4" />} disabled={short} onClick={() => void invoke('voicestudio:install').catch((err: unknown) => toast.error('Couldn’t install VoiceStudio', errorText(err)))}>
            Install VoiceStudio
          </Button>
          <Button variant="ghost" onClick={onTts}>
            Text to speech instead
          </Button>
        </div>
        <LicenseNote />
      </div>
    </motion.div>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex gap-3">
      <span className="label-caps w-24 shrink-0 pt-px">{label}</span>
      <span className="min-w-0 text-fg">{children}</span>
    </div>
  )
}

// ─── Installing ──────────────────────────────────────────────────────────────

function Installing({ s }: { s: VoiceStudioStatus }): React.JSX.Element {
  useTick(true)
  const inst = s.install
  const at = VOICESTUDIO_PHASES.findIndex((p) => p.id === inst?.phase)
  const frac = inst?.total ? Math.min(1, (inst.done ?? 0) / inst.total) : undefined
  const [showLog, setShowLog] = useState(false)
  return (
    <motion.div variants={rise} initial="initial" animate="animate" className="glass mx-auto w-full max-w-[600px] space-y-5 rounded-3xl border border-line p-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[17px] font-semibold tracking-tight">Installing VoiceStudio</div>
          <div className="mt-0.5 text-[12.5px] text-fg-3">{inst ? `${elapsed(inst.startedAt)} so far · the runtime step takes a while` : 'Starting'}</div>
        </div>
        <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={() => void invoke('voicestudio:cancel')}>
          Cancel
        </Button>
      </div>
      <ol className="space-y-2.5">
        {VOICESTUDIO_PHASES.map((p, i) => {
          const done = i < at
          const now = i === at
          return (
            <li key={p.id} className="flex items-center gap-3">
              <span className={cn('grid size-6 shrink-0 place-items-center rounded-full', done ? 'bg-grad text-white' : now ? 'milled' : 'milled opacity-50')}>
                {done ? <Check className="size-3.5" /> : now ? <Spinner className="size-3.5" /> : <span className="size-1.5 rounded-full bg-fg-3" />}
              </span>
              <div className="min-w-0 flex-1">
                <div className={cn('text-[13px]', now ? 'text-fg' : done ? 'text-fg-2' : 'text-fg-3')}>{p.label}</div>
                {now && (
                  <div className="mt-1.5 space-y-1.5">
                    <ProgressBar value={frac} />
                    <div className="truncate text-[11.5px] text-fg-3">
                      {inst?.phase === 'download' && inst.total ? `${mb(inst.done ?? 0)} of ${mb(inst.total)}` : (inst?.label ?? '')}
                    </div>
                  </div>
                )}
              </div>
            </li>
          )
        })}
      </ol>
      <div>
        <button type="button" className="text-[12px] text-fg-3 hover:text-fg-2" onClick={() => setShowLog((v) => !v)}>
          {showLog ? 'Hide details' : 'Show details'}
        </button>
        <AnimatePresence initial={false}>
          {showLog && (
            <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.24, ease }} className="overflow-hidden">
              <LogLines lines={s.log} className="mt-2" />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  )
}

// ─── Starting / failed ───────────────────────────────────────────────────────

function Starting({ s }: { s: VoiceStudioStatus }): React.JSX.Element {
  return (
    <motion.div variants={rise} initial="initial" animate="animate" className="flex flex-col items-center gap-4 text-center">
      <Spinner className="size-14" />
      <div>
        <div className="text-[15px] font-medium">{s.stage === 'stopping' ? 'Stopping VoiceStudio' : 'Starting VoiceStudio'}</div>
        <div className="mt-1 text-[12.5px] text-fg-3">{[s.starting, s.device].filter(Boolean).join(' · ') || 'One moment'}</div>
      </div>
    </motion.div>
  )
}

function Stopped(): React.JSX.Element {
  return (
    <motion.div variants={rise} initial="initial" animate="animate" className="flex flex-col items-center gap-4 text-center">
      <MeshArt seed="voicestudio" icon={<AudioLines />} className="size-20 rounded-2xl" />
      <div>
        <div className="text-[15px] font-medium">VoiceStudio is stopped</div>
        <div className="mt-1 text-[12.5px] text-fg-3">Its GPU memory is free. It starts again when you open it or a VoiceStudio voice speaks.</div>
      </div>
      <Button variant="primary" icon={<Power className="size-4" />} onClick={() => void invoke('voicestudio:start').catch(() => {})}>
        Start VoiceStudio
      </Button>
    </motion.div>
  )
}

function Failed({ s }: { s: VoiceStudioStatus }): React.JSX.Element {
  return (
    <motion.div variants={rise} initial="initial" animate="animate" className="glass mx-auto w-full max-w-[640px] space-y-4 rounded-3xl border border-line p-6">
      <div>
        <div className="text-[16px] font-semibold">VoiceStudio didn’t start</div>
        <p className="mt-1 text-[12.5px] text-danger">{s.error}</p>
      </div>
      <LogLines lines={s.log} />
      <div className="flex gap-2">
        <Button variant="primary" icon={<RotateCcw className="size-4" />} onClick={() => void invoke('voicestudio:start').catch(() => {})}>
          Try again
        </Button>
        {!s.installed && (
          <Button variant="secondary" onClick={() => void invoke('voicestudio:install')}>
            Install again
          </Button>
        )}
      </div>
    </motion.div>
  )
}

// ─── Running: the frame ──────────────────────────────────────────────────────

function Frame({ url }: { url: string }): React.JSX.Element {
  const ref = useRef<HTMLIFrameElement>(null)
  const [ready, setReady] = useState(false)
  const origin = new URL(url).origin
  const idle = useDecorRest()
  const navigate = useNavigate()

  // Stitch idle (not the active window, or hidden): the page's own decorative loops rest too (bridge.js setIdle).
  useEffect(() => {
    ref.current?.contentWindow?.postMessage({ type: 'stitch:idle', idle }, origin)
  }, [idle, ready, origin])

  // Stitch's theme into the page: now, on every load, and whenever the theme changes.
  useEffect(() => {
    let last = ''
    const push = (): void => {
      const css = voiceStudioCss()
      if (css !== last) {
        last = css
        void invoke('voicestudio:theme', css).catch(() => {})
      }
      ref.current?.contentWindow?.postMessage({ type: 'stitch:theme', css }, origin)
    }
    push()
    let t = 0
    const obs = new MutationObserver(() => {
      window.clearTimeout(t)
      t = window.setTimeout(push, 250)
    })
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-bg', 'data-clay', 'data-see'] })
    const onMsg = (e: MessageEvent): void => {
      if (e.origin !== origin) return
      const d = e.data as { type?: string; hash?: string; title?: string; to?: string }
      if (d?.type === 'voicestudio:where') useVoiceStudio.setState({ where: { hash: String(d.hash ?? ''), title: String(d.title ?? '') } })
      // Its notes' buttons (keys, the text model and its AI features are Stitch's): only these pages of Stitch.
      if (d?.type === 'voicestudio:open' && typeof d.to === 'string' && /^\/(connectors(\?tab=keys)?|settings\?tab=general|skills)$/.test(d.to)) navigate(d.to)
    }
    window.addEventListener('message', onMsg)
    const frame = ref.current
    frame?.addEventListener('load', push)
    useVoiceStudio.setState({ mounted: true })
    return () => {
      obs.disconnect()
      window.clearTimeout(t)
      window.removeEventListener('message', onMsg)
      frame?.removeEventListener('load', push)
      useVoiceStudio.setState({ mounted: false })
    }
  }, [origin])

  return (
    <div className="glass absolute inset-3 overflow-hidden rounded-2xl border border-line max-md:inset-1.5">
      <AnimatePresence>
        {!ready && (
          <motion.div key="wait" className="absolute inset-0 grid place-items-center" exit={{ opacity: 0 }} transition={{ duration: 0.3 }}>
            <Spinner className="size-12" label="Opening VoiceStudio" />
          </motion.div>
        )}
      </AnimatePresence>
      <motion.iframe
        ref={ref}
        title="VoiceStudio"
        src={`${url}/`}
        className="absolute inset-0 size-full border-0 bg-transparent"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"
        allow="microphone; clipboard-write; autoplay; fullscreen"
        referrerPolicy="no-referrer"
        initial={{ opacity: 0 }}
        animate={{ opacity: ready ? 1 : 0 }}
        transition={{ duration: 0.35, ease }}
        onLoad={() => setReady(true)}
      />
    </div>
  )
}

// ─── The view ────────────────────────────────────────────────────────────────

export function VoiceStudioPane({ onTts }: { onTts: () => void }): React.JSX.Element {
  const s = useVoiceStudio((x) => x.status)
  const asked = useRef(false)
  useEffect(() => watchVoiceStudio(), [])
  // Installed and stopped: it starts when the view opens (once; a failure waits for Try again).
  useEffect(() => {
    if (!s || asked.current) return
    if (s.installed && s.stage === 'stopped') {
      asked.current = true
      void invoke('voicestudio:start').catch(() => {})
    }
  }, [s])

  let body: React.ReactNode
  if (!s) body = <Spinner className="size-12" />
  else if (s.stage === 'running' && s.url) body = <Frame url={s.url} />
  else if (s.stage === 'installing') body = <Installing s={s} />
  else if (s.installed && s.stage === 'stopped' && asked.current) body = <Stopped />
  else if (s.stage === 'starting' || s.stage === 'stopping' || (s.installed && s.stage === 'stopped')) body = <Starting s={s} />
  else if (s.stage === 'error' && s.installed) body = <Failed s={s} />
  else body = <InstallCard s={s} onTts={onTts} />

  const framed = s?.stage === 'running' && !!s.url
  return (
    <div className={cn('absolute inset-0', !framed && 'grid place-items-center overflow-y-auto p-5 max-md:p-3')}>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={framed ? 'frame' : (s?.stage ?? 'none')} className={framed ? 'absolute inset-0' : 'w-full'} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={spring}>
          {body}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

/** The ⋯ menu next to the Voice studio's switch: stop, folders, log, remove, about. */
export function VoiceStudioMenu(): React.JSX.Element | null {
  const s = useVoiceStudio((x) => x.status)
  const [log, setLog] = useState(false)
  const [about, setAbout] = useState(false)
  const [remove, setRemove] = useState(false)
  if (!s?.installed && s?.stage !== 'installing') return null
  return (
    <>
      <Menu align="end" trigger={<IconButton label="VoiceStudio options" size="sm"><MoreHorizontal className="size-4" /></IconButton>}>
        {s.stage === 'running' ? (
          <MenuItem icon={<Power />} onSelect={() => void invoke('voicestudio:stop')} description="Frees its GPU memory; it starts again when you open it">
            Stop VoiceStudio
          </MenuItem>
        ) : (
          s.installed && (
            <MenuItem icon={<Power />} onSelect={() => void invoke('voicestudio:start').catch(() => {})}>
              Start VoiceStudio
            </MenuItem>
          )
        )}
        <MenuItem icon={<ScrollText />} onSelect={() => setLog(true)}>
          Its log
        </MenuItem>
        <MenuItem icon={<FolderOpen />} onSelect={() => void invoke('voicestudio:openFolder', 'data')} description="Voices, projects and history">
          Open its data folder
        </MenuItem>
        <MenuItem icon={<FolderOpen />} onSelect={() => void invoke('voicestudio:openFolder', 'engine')} description="App, runtime and models">
          Open its engine folder
        </MenuItem>
        <MenuItem icon={<Info />} onSelect={() => setAbout(true)}>
          About VoiceStudio
        </MenuItem>
        <MenuItem icon={<Coffee />} onSelect={() => window.open(VOICESTUDIO_KOFI, '_blank')} description={`VoiceStudio's creator — thank them on Ko-fi`}>
          Support {VOICESTUDIO_CREATOR}
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<Trash2 />} danger onSelect={() => setRemove(true)}>
          Remove VoiceStudio…
        </MenuItem>
      </Menu>
      <Dialog open={log} onOpenChange={setLog} title="VoiceStudio’s log" width={720}>
        <div className="p-5">
          <LogLines lines={s.log} className="max-h-[60vh]" />
        </div>
      </Dialog>
      <Dialog open={about} onOpenChange={setAbout} title="About VoiceStudio" width={520}>
        <div className="space-y-3.5 p-5 text-[13px] leading-relaxed text-fg-2">
          <p>
            VoiceStudio {s.version ?? VOICESTUDIO_RELEASE.version} by {VOICESTUDIO_CREATOR} (debpalash) and its contributors — local voice cloning, design, dubbing, audiobooks and
            transcription. Stitch runs the official release as it is, with its backend on this PC only and its analytics off, and lays Stitch’s theme over its page.
          </p>
          <CreatorThanks />
          <LicenseNote />
        </div>
      </Dialog>
      <RemoveDialog open={remove} onOpenChange={setRemove} />
    </>
  )
}

function RemoveDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const go = async (data: boolean): Promise<void> => {
    setBusy(true)
    try {
      await invoke('voicestudio:remove', { data })
      toast.success('VoiceStudio removed', data ? 'Its app, runtime and your VoiceStudio voices are in the Recycle Bin.' : 'Its app and runtime are in the Recycle Bin; your VoiceStudio voices stay.')
      onOpenChange(false)
    } catch (err) {
      toast.error('Couldn’t remove VoiceStudio', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Remove VoiceStudio?"
      description="Its app and runtime go to the Recycle Bin. Voice models it downloaded stay in its models folder."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Keep it
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => void go(false)}>
            Remove, keep my voices
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void go(true)}>
            Remove with my voices
          </Button>
        </>
      }
    >
      <p className="px-5 py-4 text-[12.5px] text-fg-3">Characters that speak with a VoiceStudio voice need it installed again to keep that voice.</p>
    </Dialog>
  )
}
