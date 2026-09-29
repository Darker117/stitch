// Settings → Phone, the phone's own part (plugged in through `phoneSlots.settings`, so it shows online and
// offline): which phone models stand in for the PC's, where each kind of model runs, web search routing, the
// offline copy (pictures kept, size limit) and offline changes waiting to sync.
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { CloudOff, Cpu, HardDrive, ImageIcon, MessageSquare, RefreshCw, Trash2 } from 'lucide-react'
import type { WebRoute, WebStatus } from '@shared/ipc'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { Badge, Field, SectionTitle } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'
import { invoke } from '@/lib/api'
import { cn, timeAgo } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { toast } from '@/stores/toast'
import { useLink } from '@mobile/bridge/connection'
import { BackendPicker, TokenField } from '@mobile/device/DevicePage'
import { readyModels, setPrefs, useDevice } from '@mobile/device/store'
import type { DeviceTask } from '@mobile/device/plugin'
import { clearCache, setCacheLimit, totalBytes, useMediaCache } from './media-cache'
import { mirror } from './mirror'
import { useOfflineMode } from './state'
import { reopen } from './sync'
import { sizeLabel } from './util'

const LIMITS = [100, 300, 600, 1000, 2000]

function ModelChoice({ task, label, help }: { task: Extract<DeviceTask, 'text' | 'image'>; label: string; help: string }): React.JSX.Element {
  const navigate = useNavigate()
  useDevice((s) => s.status)
  const pref = useDevice((s) => (task === 'text' ? s.prefs.textModel : s.prefs.imageModel))
  const ready = readyModels(task)
  if (!ready.length) {
    return (
      <Field label={label} help={help}>
        <button onClick={() => navigate(`/phone?task=${task}`)} className="clay-ghost flex h-9 w-full items-center gap-2 rounded-[10px] border border-dashed border-line px-3 text-left text-[12.5px] text-fg-2 hover:border-transparent">
          {task === 'text' ? <MessageSquare className="size-3.5 text-accent" /> : <ImageIcon className="size-3.5 text-accent" />}
          <span className="flex-1">None downloaded — get one</span>
          <span className="text-accent">→</span>
        </button>
      </Field>
    )
  }
  return (
    <Field label={label} help={help}>
      <Select
        value={pref && ready.some((m) => m.id === pref) ? pref : '__auto'}
        onChange={(v) => void setPrefs(task === 'text' ? { textModel: v === '__auto' ? undefined : v } : { imageModel: v === '__auto' ? undefined : v })}
        options={[{ value: '__auto', label: 'Automatic', hint: 'recommended first' }, ...ready.map((m) => ({ value: m.id, label: m.name, hint: m.family }))]}
      />
    </Field>
  )
}

function WebRouteRow(): React.JSX.Element {
  const [status, setStatus] = useState<WebStatus | null>(null)
  useEffect(() => {
    invoke('web:status').then(setStatus, () => setStatus(null))
  }, [])
  const route = status?.route ?? 'auto'
  return (
    <Field label="Web search runs on" help="Auto uses your PC's search while it's reachable and this phone's own SearXNG when it isn't — so the composer and chats can still look things up offline.">
      <Segmented
        className="w-full [&>button]:flex-1 [&>button]:justify-center"
        value={route}
        onChange={(r: WebRoute) => void invoke('web:setRoute', r).then(setStatus, (e) => toast.error('Web search', String(e?.message ?? e)))}
        items={[
          { value: 'auto', label: 'Auto' },
          { value: 'phone', label: 'This phone' },
          { value: 'pc', label: 'PC' }
        ]}
      />
    </Field>
  )
}

function OfflineCopy(): React.JSX.Element {
  const [, bump] = useState(0)
  useEffect(() => mirror.onChange(() => bump((n) => n + 1)), [])
  const entries = useMediaCache((s) => s.entries)
  const limit = useMediaCache((s) => s.limitMb)
  const queued = useMediaCache((s) => s.queued)
  const pending = useOfflineMode((s) => s.pending)
  const engaged = useOfflineMode((s) => s.engaged)
  const ready = useLink((s) => s.state === 'ready')
  const used = totalBytes()
  void entries
  const counts = [
    [mirror.count('adventures'), 'story', 'stories'],
    [mirror.count('scenarios'), 'scenario', 'scenarios'],
    [mirror.count('characters'), 'character', 'characters']
  ] as const
  const synced = mirror.meta?.syncedAt
  return (
    <div className="space-y-3 rounded-2xl border border-line bg-white/[0.02] p-4">
      <div className="flex items-start gap-3">
        <div className={cn('grid size-10 shrink-0 place-items-center rounded-xl', engaged ? 'clay-pressed glow-accent' : 'clay text-fg-2')}>
          <CloudOff className="size-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold">Offline copy</div>
          <div className="mt-0.5 text-[12px] leading-snug text-fg-3">
            {counts
              .filter(([n]) => n > 0)
              .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`)
              .join(' · ') || 'Nothing yet'}
            {synced ? ` · updated ${timeAgo(synced)}` : ''}
          </div>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-fg-3">When your PC is away, stories, the composer, characters and these settings keep working here, with text and stills made on this phone. Changes sync when it’s back — you choose which version wins.</p>
        </div>
      </div>
      <AnimatePresence initial={false}>
        {pending > 0 && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div className="flex items-center gap-2 rounded-xl border border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)] px-3 py-2">
              <RefreshCw className="size-3.5 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
              <span className="flex-1 text-[12px] font-medium">
                {pending} change{pending === 1 ? '' : 's'} from this phone to sync
              </span>
              <Button size="xs" variant="primary" disabled={!ready} onClick={() => void reopen()}>
                {ready ? 'Review' : 'When online'}
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="flex items-center gap-2 text-[12px] text-fg-2">
        <HardDrive className="size-3.5 text-fg-3" />
        <span className="flex-1">
          Pictures kept offline: {sizeLabel(used)} of {limit >= 1000 ? `${limit / 1000} GB` : `${limit} MB`}
          {queued > 0 && <span className="text-fg-3"> · {queued} to fetch</span>}
        </span>
        <Badge>{Object.keys(entries).length}</Badge>
      </div>
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <Select
          size="sm"
          value={String(limit)}
          onChange={(v) => void setCacheLimit(Number(v))}
          options={LIMITS.map((mb) => ({ value: String(mb), label: mb >= 1000 ? `Up to ${mb / 1000} GB` : `Up to ${mb} MB` }))}
        />
        <Button
          size="sm"
          variant="ghost"
          icon={<Trash2 className="size-3.5" />}
          onClick={() =>
            void clearCache().then(() => {
              bump((n) => n + 1)
              toast.success('Offline pictures cleared', 'They download again while your PC is reachable.')
            })
          }
        >
          Clear
        </Button>
      </div>
    </div>
  )
}

export function PhoneOfflineSettings(): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <div className="space-y-6">
      <OfflineCopy />
      <div className="space-y-4">
        <SectionTitle icon={<Cpu />} action={<button onClick={() => navigate('/phone')} className="text-[12px] font-semibold text-accent">Browse models →</button>}>
          Generation on this phone
        </SectionTitle>
        <ModelChoice task="text" label="Story & chat model" help="Writes stories, the composer and chats when your PC is away (and with Only this phone)." />
        <ModelChoice task="image" label="Still images" help="Paints story stills and covers when your PC is away. Video needs the PC." />
        <BackendPicker task="text" label="Text runs on" />
        <BackendPicker task="image" label="Images run on" />
        <WebRouteRow />
        <TokenField />
      </div>
    </div>
  )
}
