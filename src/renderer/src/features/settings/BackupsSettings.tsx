// Settings → Backups: restore points (`@shared/backups`, main `services/backups.ts`) — made before an agent changes
// anything in a turn, after it, once a day and whenever you ask. The list by day; a point's dialog shows what restoring
// it would change, area by area (chats off unless you tick them), and puts it back. Restoring makes a point of how
// things are first, so a restore can always be undone.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Bot, FolderOpen, History, Pin, PinOff, Plus, RotateCcw, Trash2, User } from 'lucide-react'
import { BACKUP_AREAS, type BackupArea, type RestoreDiff, type RestorePoint } from '@shared/backups'
import { errorText, invoke, on } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { Checkbox, SliderField, SwitchRow } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { Badge, SectionTitle, Spinner } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

const KIND_LABEL: Record<RestorePoint['kind'], string> = { auto: 'Before an agent', after: 'After an agent', manual: 'Made by you', daily: 'Daily', 'before-restore': 'Before a restore' }
const areaLabel = (a: BackupArea): string => BACKUP_AREAS.find((x) => x.area === a)?.label.replace(/ \(.*\)$/, '') ?? a
const size = (b: number): string => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= 1024 ** 2 ? `${Math.round(b / 1024 ** 2)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`)

function useRestorePoints(): { points: RestorePoint[] | undefined; reload: () => void } {
  const [points, setPoints] = useState<RestorePoint[]>()
  const reload = (): void => void invoke('backup:list').then(setPoints).catch(() => setPoints([]))
  useEffect(() => {
    reload()
    return on('backup:changed', setPoints)
  }, [])
  return { points, reload }
}

/** Restoring a point: what it changes per area, which areas to put back, and the button that does it. */
function RestoreDialog({ point, onClose }: { point: RestorePoint | undefined; onClose: () => void }): React.JSX.Element {
  const [diff, setDiff] = useState<RestoreDiff>()
  const [areas, setAreas] = useState<Set<BackupArea>>(new Set())
  const [removeNew, setRemoveNew] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setDiff(undefined)
    setRemoveNew(false)
    if (!point) return
    void invoke('backup:diff', point.id)
      .then((d) => {
        setDiff(d)
        // Everything that differs, except chats (ticked by hand).
        setAreas(new Set([...d.areas.map((a) => a.area), ...(d.settings.length ? (['settings'] as BackupArea[]) : [])].filter((a) => a !== 'chats')))
      })
      .catch((err) => toast.error('Couldn’t read that restore point', errorText(err)))
  }, [point])
  const rows = useMemo(() => {
    if (!diff) return []
    const list = [...diff.areas]
    if (diff.settings.length && !list.some((a) => a.area === 'settings')) list.unshift({ area: 'settings', changed: diff.settings.length, deleted: 0, added: 0, names: diff.settings })
    else if (diff.settings.length) list.forEach((a) => a.area === 'settings' && (a.names = [...diff.settings, ...a.names].slice(0, 6)))
    return list
  }, [diff])
  const restore = async (): Promise<void> => {
    if (!point) return
    setBusy(true)
    try {
      const r = await invoke('backup:restore', point.id, { areas: [...areas], removeNew })
      toast.success('Restored', [`${r.restored} put back${r.removed ? `, ${r.removed} removed` : ''}${r.settings ? ', settings too' : ''}.`, ...r.warnings].join(' '))
      onClose()
    } catch (err) {
      toast.error('Couldn’t restore', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={!!point}
      onOpenChange={(o) => !o && onClose()}
      width={560}
      title={point ? `Restore ${new Date(point.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : 'Restore'}
      description={point ? (point.label ?? point.reason) : undefined}
      footer={
        <div className="flex w-full items-center gap-2" data-agent-block="approval">
          <span className="text-[11.5px] text-fg-3">A restore point of how things are now is made first.</span>
          <div className="flex-1" />
          <Button variant="primary" size="sm" loading={busy} disabled={!diff || !areas.size} icon={<RotateCcw className="size-3.5" />} onClick={() => void restore()}>
            Restore
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3 p-5">
        {!diff && (
          <div className="flex items-center gap-2 text-[12.5px] text-fg-3">
            <Spinner className="size-3.5" /> Comparing with how things are now…
          </div>
        )}
        {diff && !rows.length && <p className="text-[12.5px] text-fg-2">Nothing differs from how things are now.</p>}
        {rows.map((a) => (
          <label key={a.area} className={cn('flex cursor-default items-start gap-3 rounded-xl px-3 py-2.5 milled', !areas.has(a.area) && 'opacity-70')}>
            <Checkbox
              checked={areas.has(a.area)}
              onChange={(on) =>
                setAreas((s) => {
                  const n = new Set(s)
                  if (on) n.add(a.area)
                  else n.delete(a.area)
                  return n
                })
              }
            />
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-semibold text-fg">{areaLabel(a.area)}</div>
              <div className="mt-0.5 text-[11.5px] text-fg-3">
                {[a.changed && `${a.changed} changed`, a.deleted && `${a.deleted} deleted since — they come back`, a.added && `${a.added} made since`].filter(Boolean).join(' · ')}
                {a.names.length ? ` — ${a.names.join(', ')}` : ''}
              </div>
            </div>
          </label>
        ))}
        {rows.some((a) => a.added) && <SwitchRow label="Also remove what was made since" help="Never chats, characters, productions, timelines, DAW projects or library items." checked={removeNew} onChange={setRemoveNew} />}
        {diff?.warnings.map((w) => (
          <p key={w} className="text-[12px] text-warning">
            {w}
          </p>
        ))}
      </div>
    </Dialog>
  )
}

export function BackupsSettings(): React.JSX.Element {
  const { points, reload } = useRestorePoints()
  const settings = useSettings((s) => s.settings?.backups)
  const update = useSettings((s) => s.update)
  const [usage, setUsage] = useState<{ bytes: number; points: number }>()
  const [label, setLabel] = useState('')
  const [making, setMaking] = useState(false)
  const [open, setOpen] = useState<RestorePoint>()
  useEffect(() => void invoke('backup:usage').then(setUsage).catch(() => {}), [points])
  const days = useMemo(() => {
    const out: { day: string; items: RestorePoint[] }[] = []
    for (const p of points ?? []) {
      const day = new Date(p.at).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
      const g = out.find((x) => x.day === day)
      if (g) g.items.push(p)
      else out.push({ day, items: [p] })
    }
    return out
  }, [points])
  const create = async (): Promise<void> => {
    setMaking(true)
    try {
      await invoke('backup:create', label.trim() ? { label: label.trim() } : {})
      setLabel('')
      toast.success('Restore point made')
      reload()
    } catch (err) {
      toast.error('Couldn’t make a restore point', errorText(err))
    } finally {
      setMaking(false)
    }
  }
  const set = (patch: Record<string, unknown>): void => void update({ backups: patch } as never)
  return (
    <div className="space-y-6">
      <div>
        <SectionTitle icon={<History />}>Backups</SectionTitle>
        <p className="mt-1 text-[12.5px] leading-relaxed text-fg-3">
          Restore points of your stories, characters, chats, music, studio projects, agents, library and settings — never your API keys. One is made before an agent changes anything, after it, and once a day. Restore any of them, or ask an agent to “undo that”.
        </p>
      </div>
      <div className="space-y-4 rounded-2xl border border-line p-4">
        <SwitchRow label="Before agents change things" help="A restore point before an agent’s first change in each reply, and one after it, so that reply can be undone on its own." checked={settings?.auto !== false} onChange={(auto) => set({ auto })} />
        <SliderField label="Keep agent points for" value={settings?.keepDays ?? 7} min={1} max={90} step={1} onChange={(keepDays) => set({ keepDays })} format={(v) => `${v} day${v === 1 ? '' : 's'}`} />
        <SliderField label="Space they may use" value={settings?.maxGb ?? 2} min={0.5} max={20} step={0.5} onChange={(maxGb) => set({ maxGb })} format={(v) => `${v} GB`} />
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-fg-3">
          {usage && (
            <span>
              {usage.points} point{usage.points === 1 ? '' : 's'} · {size(usage.bytes)}
            </span>
          )}
          <div className="flex-1" />
          {!isPhone && (
            <Button variant="ghost" size="sm" icon={<FolderOpen className="size-3.5" />} onClick={() => void invoke('backup:openFolder')}>
              Open folder
            </Button>
          )}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name it (optional) — e.g. Before trying new styles" onKeyDown={(e) => e.key === 'Enter' && void create()} />
        <Button variant="secondary" loading={making} icon={<Plus className="size-3.5" />} onClick={() => void create()} className="shrink-0">
          Make a restore point
        </Button>
      </div>
      {!points && (
        <div className="flex items-center gap-2 text-[12.5px] text-fg-3">
          <Spinner className="size-3.5" /> Reading restore points…
        </div>
      )}
      {points && !points.length && <p className="text-[12.5px] text-fg-3">No restore points yet — the first one is made a minute after Stitch starts, and before an agent’s first change.</p>}
      <div className="space-y-5">
        {days.map((g) => (
          <div key={g.day} className="space-y-1.5">
            <div className="label-caps">{g.day}</div>
            <AnimatePresence initial={false}>
              {g.items.map((p) => (
                <motion.div key={p.id} layout initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2, ease }} className="flex items-center gap-3 rounded-xl border border-line px-3 py-2">
                  <span className={cn('grid size-7 shrink-0 place-items-center rounded-lg clay-btn [&>svg]:size-3.5', p.who === 'agent' && 'glow-accent')}>{p.who === 'agent' ? <Bot /> : p.who === 'user' ? <User /> : <History />}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[12.5px] font-medium text-fg tabular-nums">{new Date(p.at).toLocaleTimeString(undefined, { timeStyle: 'short' })}</span>
                      <Badge>{KIND_LABEL[p.kind]}</Badge>
                      {p.pinned && <Badge tone="accent">Kept</Badge>}
                    </div>
                    <div className="truncate text-[11.5px] text-fg-3" title={p.label ?? p.reason}>
                      {p.label ?? p.reason}
                      {p.changed?.length ? ` · ${p.changed.map(areaLabel).join(', ')}` : ''}
                    </div>
                  </div>
                  <IconButton size="sm" label={p.pinned ? 'Stop keeping it' : 'Keep it until deleted'} onClick={() => void invoke('backup:pin', p.id, !p.pinned)}>
                    {p.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                  </IconButton>
                  <IconButton size="sm" label="Delete this restore point" onClick={() => void invoke('backup:delete', p.id).catch((err) => toast.error('Couldn’t delete it', errorText(err)))}>
                    <Trash2 className="size-3.5" />
                  </IconButton>
                  <Button variant="secondary" size="sm" icon={<RotateCcw className="size-3.5" />} onClick={() => setOpen(p)}>
                    Restore…
                  </Button>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        ))}
      </div>
      <RestoreDialog point={open} onClose={() => setOpen(undefined)} />
    </div>
  )
}
