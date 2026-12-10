// Content sync between linked PCs (Settings → Computers; main side `services/cluster/sync/engine.ts`): a linked PC's
// sync panel, the first sync's choice (whose content to keep), and a node's view of the main that syncs with it.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeftRight, Boxes, Check, CloudOff, Monitor, Pause, Play, RefreshCw, Server, TriangleAlert } from 'lucide-react'
import type { SyncChoice, SyncCounts, SyncPreview, SyncView } from '@shared/cluster-sync'
import { errorText, invoke } from '@/lib/api'
import { cn, formatBytes, timeAgo } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { RadioCards, Switch, SwitchRow } from '@/components/ui/controls'
import { Badge, ProgressBar, Spinner } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useSync } from '@/stores/cluster'
import { toast } from '@/stores/toast'

const PHASE: Record<SyncView['phase'], { label: string; tone: 'success' | 'accent' | 'outline' | 'warning' | 'danger' }> = {
  off: { label: 'Off', tone: 'outline' },
  first: { label: 'First sync', tone: 'accent' },
  idle: { label: 'In step', tone: 'success' },
  working: { label: 'Syncing', tone: 'accent' },
  waiting: { label: 'Waiting for it', tone: 'warning' },
  error: { label: 'Stopped', tone: 'danger' }
}

function n(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`
}

/** "Sent 120 · got 45 · 1.2 GB of files" */
function totals(v: SyncView): string {
  const parts: string[] = []
  if (v.docsSent || v.docsGot) parts.push(`${v.docsSent.toLocaleString()} sent · ${v.docsGot.toLocaleString()} received`)
  if (v.filesSent || v.filesGot) parts.push(`${n(v.filesSent + v.filesGot, 'file')} (${formatBytes(v.bytesSent + v.bytesGot)})`)
  return parts.join(' · ')
}

// ─── The main: a linked PC's sync ────────────────────────────────────────────

/** Under a linked PC's card: sync it (the first time asks whose content to keep), what's going on, the switches. */
export function NodeSyncPanel({ node }: { node: { id: string; name: string; state: string } }): React.JSX.Element {
  const v = useSync(node.id)
  const [choosing, setChoosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const online = node.state === 'online'
  const on = !!v?.on
  const phase = v?.phase ?? 'off'

  const act = async (what: 'now' | 'stop' | 'models', value?: boolean): Promise<void> => {
    setBusy(true)
    try {
      if (what === 'now') await invoke('cluster:syncNow', node.id)
      else if (what === 'stop') {
        await invoke('cluster:syncStop', node.id)
        toast.info('Content sync stopped', `${node.name} keeps what it has; nothing more goes back and forth.`)
      } else await invoke('cluster:syncModels', node.id, !!value)
    } catch (err) {
      toast.error('Content sync', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="relative mt-3 rounded-xl border border-line bg-white/[0.02] p-3.5 max-md:p-3" data-learn-title="Content sync">
      <div className="flex flex-wrap items-center gap-2">
        <ArrowLeftRight className={cn('size-4', on ? 'text-accent glow-accent' : 'text-fg-3')} />
        <span className="text-[12.5px] font-medium">Content sync</span>
        <Badge tone={PHASE[phase].tone}>{PHASE[phase].label}</Badge>
        {(phase === 'working' || phase === 'first') && <Spinner className="size-3.5 text-accent" />}
        <div className="ml-auto flex flex-wrap gap-1.5 max-md:ml-0 max-md:w-full">
          {on ? (
            <>
              <Button size="sm" variant="ghost" className="max-md:h-9" icon={<RefreshCw className="size-3.5" />} disabled={!online || busy} onClick={() => void act('now')}>
                Sync now
              </Button>
              <Button size="sm" variant="ghost" className="max-md:h-9" icon={<Pause className="size-3.5" />} disabled={busy} onClick={() => void act('stop')}>
                Stop syncing
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" className="max-md:h-9 max-md:flex-1" icon={<Play className="size-3.5" />} disabled={!online} onClick={() => setChoosing(true)}>
              Sync content…
            </Button>
          )}
        </div>
      </div>
      {!on ? (
        <p className="mt-2 text-[12px] leading-relaxed text-fg-3">
          {online
            ? `Keep both PCs the same: stories, characters, chats, pictures, clips, music, canvases, productions, model files and LoRAs — made or changed on either one, on both. Each sees everything the other has.`
            : `${node.name} is offline — turn it on and open Stitch there to sync.`}
        </p>
      ) : (
        <div className="mt-2 space-y-2 text-[12px] text-fg-2">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={v?.activity ?? phase} initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }} className="leading-relaxed">
              {v?.error ? (
                <span className="text-danger">{v.error}</span>
              ) : v?.activity ? (
                <span>{v.activity}…</span>
              ) : phase === 'waiting' ? (
                <span>Waits for {node.name} to come back — changes made meanwhile go over then.</span>
              ) : (
                <span>
                  {v?.lastAt ? `Last synced ${timeAgo(v.lastAt)}` : 'Starting…'}
                  {v && totals(v) && <span className="text-fg-3"> · {totals(v)}</span>}
                </span>
              )}
            </motion.div>
          </AnimatePresence>
          {!!v?.bytesPending && (
            <div className="space-y-1">
              <ProgressBar />
              <div className="text-[11.5px] text-fg-3">
                {n(v.filesPending, 'file')} on their way · {formatBytes(v.bytesPending)} left
              </div>
            </div>
          )}
          {(!!v?.held || !!v?.conflicts || !!v?.modelsPending) && (
            <div className="flex flex-wrap gap-1.5">
              {!!v?.modelsPending && (
                <Badge tone="accent">
                  <Boxes className="size-3" />
                  {n(v.modelsPending, 'model file')} moving (Models)
                </Badge>
              )}
              {!!v?.held && <Badge tone="outline">{n(v.held, 'item')} wait for renders to finish</Badge>}
              {!!v?.conflicts && <Badge tone="outline">{n(v.conflicts, 'older copy', 'older copies')} kept in the Trash</Badge>}
            </div>
          )}
          {v?.notes.map((note) => (
            <div key={note} className="flex items-start gap-2 text-[11.5px] text-warning">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
              {note}
            </div>
          ))}
          <label className="flex items-center justify-between gap-3 pt-1">
            <span className="text-[12px] text-fg-2">
              Model files and LoRAs too
              <span className="block text-[11.5px] text-fg-3">Copied to whichever PC lacks them. Removing one on a PC never removes it from the other.</span>
            </span>
            <Switch size="sm" checked={v?.models !== false} disabled={busy} onChange={(on) => void act('models', on)} />
          </label>
        </div>
      )}
      <FirstSyncDialog node={choosing ? node : null} onClose={() => setChoosing(false)} />
    </div>
  )
}

const ROWS: { key: keyof Omit<SyncCounts, 'modelBytes'>; label: string }[] = [
  { key: 'stories', label: 'Stories' },
  { key: 'characters', label: 'Characters' },
  { key: 'chats', label: 'Chats' },
  { key: 'media', label: 'Pictures, clips & sounds' },
  { key: 'songs', label: 'Songs' },
  { key: 'other', label: 'Everything else' },
  { key: 'models', label: 'Model files' }
]

function Counts({ title, icon, c }: { title: string; icon: React.ReactNode; c: SyncCounts }): React.JSX.Element {
  return (
    <div className="min-w-0 flex-1 rounded-xl border border-line bg-white/[0.02] p-3">
      <div className="flex items-center gap-2 text-[12.5px] font-medium">
        <span className="text-fg-3 [&>svg]:size-3.5">{icon}</span>
        <span className="truncate">{title}</span>
      </div>
      <div className="mt-2 space-y-1 text-[12px]">
        {ROWS.map((r) => (
          <div key={r.key} className="flex justify-between gap-2 text-fg-2">
            <span className="truncate text-fg-3">{r.label}</span>
            <span className="tabular-nums">
              {c[r.key].toLocaleString()}
              {r.key === 'models' && c.modelBytes > 0 && <span className="text-fg-3"> · {formatBytes(c.modelBytes)}</span>}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

/** The first sync: what each PC has, and whose content to keep (merge = nothing lost). */
export function FirstSyncDialog({ node, onClose }: { node: { id: string; name: string } | null; onClose: () => void }): React.JSX.Element {
  const [preview, setPreview] = useState<SyncPreview | null>(null)
  const [error, setError] = useState<string>()
  const [choice, setChoice] = useState<SyncChoice>('merge')
  const [models, setModels] = useState(true)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!node) return
    setPreview(null)
    setError(undefined)
    setChoice('merge')
    setModels(true)
    invoke('cluster:syncPreview', node.id)
      .then(setPreview)
      .catch((err) => setError(errorText(err)))
  }, [node?.id])

  const start = async (): Promise<void> => {
    if (!node) return
    setBusy(true)
    try {
      await invoke('cluster:syncStart', node.id, choice, { models })
      toast.success(
        'Syncing content',
        choice === 'merge'
          ? `Everything on either PC is going to both. Big libraries take a while — it carries on in the background.`
          : choice === 'main'
            ? `${node.name} becomes a copy of this PC. What only it had is in its Trash for 30 days.`
            : `This PC becomes a copy of ${node.name}. What only this PC had is in its Trash for 30 days.`
      )
      onClose()
    } catch (err) {
      toast.error('Content sync', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const name = node?.name ?? 'the other PC'
  return (
    <Dialog open={!!node} onOpenChange={(o) => !o && onClose()} title={`Sync content with ${name}`} description="The first sync decides whose content the two PCs start from. From then on, anything made or changed on either one goes to the other." width={620}>
      <div className="space-y-4 p-5 max-md:px-4">
        {error ? (
          <div className="flex items-start gap-2 rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2.5 text-[12px] text-danger">
            <CloudOff className="mt-0.5 size-3.5 shrink-0" />
            {error}
          </div>
        ) : !preview ? (
          <div className="flex items-center gap-2 py-6 text-[12.5px] text-fg-3">
            <Spinner className="size-4" /> Reading what each PC has…
          </div>
        ) : (
          <>
            <div className="flex gap-3 max-md:flex-col">
              <Counts title="This PC" icon={<Monitor />} c={preview.local} />
              <Counts title={preview.peerName} icon={<Server />} c={preview.remote} />
            </div>
            {(preview.same > 0 || preview.differ > 0) && (
              <p className="text-[11.5px] text-fg-3">
                {n(preview.same, 'item')} already the same on both{preview.differ > 0 && `, ${n(preview.differ, 'item')} on both but different`}.
              </p>
            )}
            <RadioCards
              value={choice}
              onChange={setChoice}
              items={[
                {
                  value: 'merge',
                  icon: <ArrowLeftRight />,
                  title: 'Merge both (recommended)',
                  description: `Nothing is lost: everything on either PC ends up on both. Something on both that differs keeps its newer version; the older one goes to that PC’s Trash as a copy.`
                },
                {
                  value: 'main',
                  icon: <Monitor />,
                  title: 'Keep this PC’s content',
                  description: `${name} becomes a copy of this PC. What only ${name} has goes to its Trash (kept 30 days), and this PC’s version wins where they differ.`
                },
                {
                  value: 'node',
                  icon: <Server />,
                  title: `Keep ${name}’s content`,
                  description: `This PC becomes a copy of ${name}. What only this PC has goes to its Trash (kept 30 days), and ${name}’s version wins where they differ.`
                }
              ]}
            />
            <SwitchRow
              label="Model files and LoRAs too"
              help={
                preview.local.models + preview.remote.models > 0
                  ? `This PC has ${n(preview.local.models, 'model file')} (${formatBytes(preview.local.modelBytes)}), ${preview.peerName} ${n(preview.remote.models, 'model file')} (${formatBytes(preview.remote.modelBytes)}). Whichever PC lacks one gets a copy, while its drive has room — that can be a lot to copy over the network. Switch it on or off later on the PC’s card.`
                  : `Models installed later on either PC are copied to the other, while its drive has room. Switch it on or off later on the PC’s card.`
              }
              checked={models}
              onChange={setModels}
            />
            <div className="flex items-start gap-2 rounded-xl border border-line bg-white/[0.02] p-3 text-[11.5px] leading-relaxed text-fg-3">
              <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
              <span>
                Both PCs make a restore point first. Model files are never deleted by syncing, whatever you pick. {name}’s GPUs join this PC’s GPU layout, and this PC sets which work runs on them (Settings → GPUs). Settings for folders, GPUs, engines and connections stay each PC’s own.
              </span>
            </div>
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Not now
          </Button>
          <Button variant={choice === 'merge' ? 'primary' : 'danger'} loading={busy} disabled={!preview} icon={<Play className="size-3.5" />} onClick={() => void start()} className="max-md:flex-1">
            {choice === 'merge' ? 'Start syncing' : choice === 'main' ? `Replace ${name}’s content` : 'Replace this PC’s content'}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

// ─── A node: the main that syncs with it ─────────────────────────────────────

/** Under a main in a node's list: its content sync, and the switch this PC's user has over it. */
export function MainSyncLine({ main }: { main: { id: string; name: string } }): React.JSX.Element | null {
  const v = useSync(main.id)
  const [busy, setBusy] = useState(false)
  if (!v) return null
  const refused = !v.on
  const toggle = async (): Promise<void> => {
    setBusy(true)
    try {
      if (refused) await invoke('cluster:syncAllow', main.id)
      else await invoke('cluster:syncStop', main.id)
    } catch (err) {
      toast.error('Content sync', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-[11.5px] text-fg-3">
      <ArrowLeftRight className={cn('size-3.5', refused ? 'text-fg-3' : 'text-accent')} />
      <span className="min-w-0 flex-1">
        {refused ? v.notes[0] : `Content synced with ${main.name}${v.lastAt ? ` · last ${timeAgo(v.lastAt)}` : ''}${totals(v) ? ` · ${totals(v)}` : ''}`}
      </span>
      <Button size="sm" variant="ghost" className="max-md:h-9" loading={busy} onClick={() => void toggle()}>
        {refused ? 'Allow sync' : 'Turn sync off here'}
      </Button>
    </div>
  )
}
