// DAW dialogs: Rename, Open Project, Version History, Studio Settings (Ctrl+Shift+,) and Export.
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { FolderOpen, History, RotateCcw, Save, Trash2 } from 'lucide-react'
import type { DawVersion } from '@shared/music'
import { cn, timeAgo } from '@/lib/utils'
import { errorText } from '@/lib/api'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Input, SearchField } from '@/components/ui/input'
import { Dialog, Select } from '@/components/ui/overlay'
import { Segmented, SliderField, SwitchRow } from '@/components/ui/controls'
import { Field, Kbd, ProgressBar } from '@/components/ui/misc'
import { useDaw, saveVersion, restoreVersion, AUTO_LABEL } from './store'
import { setStudioSettings, useStudioSettings, type StudioSettings } from './settings'
import { setUi, useDawUi } from './ui'
import { formatClock, projectEnd, SNAP_OPTIONS, type SnapMode } from './model'
import { renameProject } from './actions'
import { useLearn } from './learn'
import { exportMultitrack, exportToFile, exportToLibrary, type ExportFormat } from './export'

const close = (): void => setUi({ dialog: null })

// ─── Rename ──────────────────────────────────────────────────────────────────

function RenameDialog(): React.JSX.Element {
  const open = useDawUi((s) => s.dialog === 'rename')
  const name = useDaw((s) => s.project?.name ?? '')
  const [v, setV] = useState(name)
  useEffect(() => {
    if (open) setV(name)
  }, [open, name])
  const save = (): void => {
    renameProject(v)
    close()
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()} title="Rename project" width={420} footer={<><Button variant="ghost" onClick={close}>Cancel</Button><Button variant="primary" onClick={save} disabled={!v.trim()}>Rename</Button></>}>
      <div className="p-5">
        <Input autoFocus value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
      </div>
    </Dialog>
  )
}

// ─── Open project ────────────────────────────────────────────────────────────

function OpenDialog(): React.JSX.Element {
  const open = useDawUi((s) => s.dialog === 'open')
  const projects = useCollection('dawProjects')
  const current = useDaw((s) => s.project?.id)
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const [confirm, setConfirm] = useState<string | null>(null)
  const list = projects.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase()))
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()} title="Open project" description="Your Studio projects, newest first." width={520}>
      <div className="flex flex-col gap-3 p-4">
        <SearchField value={q} onChange={setQ} placeholder="Search projects" autoFocus />
        <div className="flex max-h-[52vh] flex-col gap-0.5 overflow-y-auto">
          {list.map((p) => (
            <div key={p.id} className={cn('group flex items-center gap-3 rounded-xl px-2.5 py-2 transition-colors', p.id === current ? 'bg-white/[0.07]' : 'hover:bg-white/[0.05]')}>
              <button
                className="flex min-w-0 flex-1 items-center gap-3 text-left"
                onClick={() => {
                  close()
                  navigate(`/studio/music/project/${p.id}`)
                }}
              >
                <span className="flex size-10 shrink-0 flex-col justify-center gap-[2px] overflow-hidden rounded-lg bg-black/30 px-1">
                  {p.tracks.slice(0, 8).map((t) => (
                    <span key={t.id} className="h-[3px] rounded-full" style={{ background: t.color, width: `${50 + ((t.name.length * 13) % 50)}%` }} />
                  ))}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-[13px] font-medium">{p.name}</span>
                  <span className="block text-[11.5px] text-fg-3">
                    {p.tracks.length} tracks · {formatClock(projectEnd(p)).slice(0, 5)} · {p.id === current ? 'open now' : timeAgo(p.updatedAt)}
                  </span>
                </span>
              </button>
              {p.id !== current && (
                <Button
                  size="xs"
                  variant={confirm === p.id ? 'danger' : 'ghost'}
                  icon={<Trash2 className="size-3" />}
                  className={cn(confirm !== p.id && 'opacity-0 group-hover:opacity-100')}
                  onClick={() => {
                    if (confirm !== p.id) return setConfirm(p.id)
                    setConfirm(null)
                    void db.remove('dawProjects', p.id)
                    for (const v of db.all('dawVersions').filter((x) => x.projectId === p.id)) void db.remove('dawVersions', v.id)
                  }}
                >
                  {confirm === p.id ? 'Delete' : ''}
                </Button>
              )}
            </div>
          ))}
          {!list.length && <div className="py-10 text-center text-[12px] text-fg-3">No projects match.</div>}
        </div>
      </div>
    </Dialog>
  )
}

// ─── Version history ─────────────────────────────────────────────────────────

function VersionsDialog(): React.JSX.Element {
  const open = useDawUi((s) => s.dialog === 'versions')
  const id = useDaw((s) => s.project?.id)
  const all = useCollection('dawVersions')
  const versions = useMemo(() => all.filter((v) => v.projectId === id).sort((a, b) => b.createdAt - a.createdAt), [all, id])
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<string | null>(null)
  const save = async (): Promise<void> => {
    setBusy(true)
    await saveVersion(label.trim() || 'Saved version')
    setLabel('')
    setBusy(false)
    toast.success('Version saved')
  }
  const restore = async (v: DawVersion): Promise<void> => {
    await restoreVersion(v.id)
    toast.success('Version restored', 'Undo (Ctrl+Z) brings the previous state back.')
    close()
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()} title="Version history" description="Snapshots are taken every few minutes while you edit. Restoring keeps the current state as a version too." width={560}>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex gap-2">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name this version (optional)" onKeyDown={(e) => e.key === 'Enter' && void save()} />
          <Button variant="primary" icon={<Save className="size-3.5" />} loading={busy} onClick={() => void save()}>
            Save version
          </Button>
        </div>
        <div className="flex max-h-[52vh] flex-col gap-0.5 overflow-y-auto">
          {versions.map((v) => (
            <div key={v.id} className="group flex items-center gap-3 rounded-xl px-2.5 py-2 hover:bg-white/[0.05]">
              <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg', v.label === AUTO_LABEL ? 'bg-white/[0.05] text-fg-3' : 'bg-grad-soft text-fg')}>
                <History className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium">{v.label ?? 'Snapshot'}</span>
                <span className="block text-[11.5px] text-fg-3">
                  {new Date(v.createdAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · {v.snapshot.tracks.length} tracks · {v.snapshot.bpm} BPM
                </span>
              </span>
              <Button size="sm" variant="secondary" icon={<RotateCcw className="size-3" />} onClick={() => void restore(v)}>
                Restore
              </Button>
              <Button
                size="sm"
                variant={confirm === v.id ? 'danger' : 'ghost'}
                className={cn(confirm !== v.id && 'opacity-0 group-hover:opacity-100')}
                icon={<Trash2 className="size-3" />}
                onClick={() => {
                  if (confirm !== v.id) return setConfirm(v.id)
                  setConfirm(null)
                  void db.remove('dawVersions', v.id)
                }}
              >
                {confirm === v.id ? 'Delete' : ''}
              </Button>
            </div>
          ))}
          {!versions.length && <div className="py-10 text-center text-[12px] text-fg-3">No versions yet.</div>}
        </div>
      </div>
    </Dialog>
  )
}

// ─── Studio settings ─────────────────────────────────────────────────────────

function useDevices(open: boolean): [MediaDeviceInfo[], () => void] {
  const [list, setList] = useState<MediaDeviceInfo[]>([])
  const refresh = (): void => {
    void navigator.mediaDevices
      ?.enumerateDevices()
      .then(setList)
      .catch(() => setList([]))
  }
  useEffect(() => {
    if (!open) return
    refresh()
    navigator.mediaDevices?.addEventListener?.('devicechange', refresh)
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', refresh)
  }, [open])
  return [list, refresh]
}

function SettingsDialog(): React.JSX.Element {
  const open = useDawUi((s) => s.dialog === 'settings')
  const s = useStudioSettings()
  const [devices, refresh] = useDevices(open)
  const set = (patch: Partial<StudioSettings>): void => setStudioSettings(patch)
  const outs = devices.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications')
  const ins = devices.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications')
  const unnamed = devices.some((d) => d.kind === 'audioinput' && !d.label)
  const setDaw = useDaw((st) => st.setTransport)
  const learn = useLearn()
  const countIn = useDaw((st) => st.transport.countIn)
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()} title="Studio settings" description="Saved on this device." width={560}>
      <div className="flex flex-col gap-6 p-5">
        <section className="flex flex-col gap-4">
          <div className="label-caps text-fg-2">Audio</div>
          <Field label="Output device">
            <Select value={s.outputDevice || 'default'} onChange={(v) => set({ outputDevice: v === 'default' ? '' : v })} options={[{ value: 'default', label: 'Same as Stitch (Settings → Sound)' }, ...outs.map((d, i) => ({ value: d.deviceId, label: d.label || `Output ${i + 1}` }))]} />
          </Field>
          <Field
            label="Recording input"
            help={
              unnamed ? (
                <button
                  className="text-accent hover:brightness-125"
                  onClick={() =>
                    void navigator.mediaDevices
                      .getUserMedia({ audio: true })
                      .then((st) => {
                        for (const t of st.getTracks()) t.stop()
                        refresh()
                      })
                      .catch((err) => toast.error('No microphone', errorText(err)))
                  }
                >
                  Show device names (asks for microphone access)
                </button>
              ) : undefined
            }
          >
            <Select value={s.inputDevice || 'default'} onChange={(v) => set({ inputDevice: v === 'default' ? '' : v })} options={[{ value: 'default', label: 'Same as Stitch (Settings → Sound)' }, ...ins.map((d, i) => ({ value: d.deviceId, label: d.label || `Microphone ${i + 1}` }))]} />
          </Field>
          <Field label="Latency" help="Lower responds faster; more stable avoids crackles on a busy PC.">
            <Segmented
              value={s.latency}
              onChange={(v) => set({ latency: v })}
              items={[
                { value: 'interactive', label: 'Low' },
                { value: 'balanced', label: 'Balanced' },
                { value: 'playback', label: 'Stable' }
              ]}
            />
          </Field>
          <SliderField label="Recording offset" help="Shifts new recordings to line up with the beat (your interface's round-trip)." value={s.recordOffsetMs} onChange={(v) => set({ recordOffsetMs: v })} min={-200} max={200} step={1} defaultValue={0} format={(v) => `${v > 0 ? '+' : ''}${v} ms`} />
        </section>
        <section className="flex flex-col gap-4">
          <div className="label-caps text-fg-2">Metronome</div>
          <Field label="Sound">
            <Segmented
              value={s.metronomeSound}
              onChange={(v) => set({ metronomeSound: v })}
              items={[
                { value: 'click', label: 'Click' },
                { value: 'wood', label: 'Wood' },
                { value: 'beep', label: 'Beep' }
              ]}
            />
          </Field>
          <SliderField label="Volume" value={Math.round(s.metronomeVolume * 100)} onChange={(v) => set({ metronomeVolume: v / 100 })} min={0} max={100} defaultValue={70} format={(v) => `${v}%`} />
          <Field label="Count-in before recording">
            <Segmented
              value={String(countIn)}
              onChange={(v) => setDaw({ countIn: Number(v) })}
              items={[
                { value: '0', label: 'Off' },
                { value: '1', label: '1 bar' },
                { value: '2', label: '2 bars' }
              ]}
            />
          </Field>
        </section>
        <section className="flex flex-col gap-4">
          <div className="label-caps text-fg-2">Editing</div>
          <Field label="Snap to grid" help="Hold Shift while dragging to place freely.">
            <Select value={s.snap} onChange={(v) => set({ snap: v as SnapMode })} options={SNAP_OPTIONS} />
          </Field>
          <SwitchRow label="Hover help" help="What's This: a card explaining each control (and its shortcut) when you hover it. Also the Learn button, bottom right." checked={learn.on} onChange={learn.setOn} />
        </section>
        <section className="flex flex-col gap-2">
          <div className="label-caps text-fg-2">Shortcuts</div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-[12px] text-fg-2">
            {(
              [
                ['Play / pause', 'Space'],
                ['Record', 'R'],
                ['Loop', 'L'],
                ['Metronome', 'M'],
                ['Split at playhead', 'S'],
                ['Delete', 'Del'],
                ['Duplicate', 'Ctrl D'],
                ['Copy / paste', 'Ctrl C / V'],
                ['Undo / redo', 'Ctrl Z / Y'],
                ['Automation', 'Shift A'],
                ['Zoom', 'Ctrl wheel, + / −'],
                ['Studio settings', 'Ctrl Shift ,']
              ] as const
            ).map(([a, k]) => (
              <div key={a} className="flex items-center justify-between gap-2">
                <span>{a}</span>
                <Kbd>{k}</Kbd>
              </div>
            ))}
          </div>
        </section>
      </div>
    </Dialog>
  )
}

// ─── Export ──────────────────────────────────────────────────────────────────

function ExportDialog(): React.JSX.Element {
  const open = useDawUi((s) => s.dialog === 'export')
  const kind = useDawUi((s) => s.exportKind)
  const p = useDaw((s) => s.project)
  const range = useDaw((s) => s.selection.range)
  const [format, setFormat] = useState<ExportFormat>('wav')
  const [name, setName] = useState('')
  const [progress, setProgress] = useState<number | null>(null)
  const [note, setNote] = useState('')
  useEffect(() => {
    if (open && p) setName(kind === 'range' ? `${p.name} (${formatClock(range?.start ?? 0).slice(0, 5)}–${formatClock(range?.end ?? 0).slice(0, 5)})` : p.name)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!p) return <></>
  const opts = kind === 'range' && range ? { range } : {}
  const run = async (fn: () => Promise<unknown>, done: (r: unknown) => void): Promise<void> => {
    setProgress(0)
    try {
      await useDaw.getState().flush()
      const r = await fn()
      if (r !== null) done(r)
      close()
    } catch (err) {
      toast.error('Export failed', errorText(err))
    } finally {
      setProgress(null)
      setNote('')
    }
  }
  const seconds = kind === 'range' && range ? range.end - range.start : projectEnd(p)
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && progress === null && close()}
      title={kind === 'multitrack' ? 'Export multitrack' : kind === 'range' ? 'Export selected range' : 'Export full song'}
      description={kind === 'multitrack' ? `One file per track (${p.tracks.filter((t) => t.clips.length).length}), before the Main bus.` : `${formatClock(seconds).slice(0, 8)} of audio, mixed through the Main bus.`}
      width={480}
      footer={
        kind === 'multitrack' ? (
          <Button variant="primary" icon={<FolderOpen className="size-3.5" />} loading={progress !== null} onClick={() => void run(() => exportMultitrack(p, format, (f, t) => (setProgress(f), setNote(t))), (dir) => toast.success('Tracks exported', String(dir)))}>
            Save to folder…
          </Button>
        ) : (
          <>
            <Button variant="secondary" disabled={progress !== null} onClick={() => void run(() => exportToLibrary(p, { ...opts, name, onProgress: setProgress }), () => toast.success('Added to your library', name))}>
              Add to library
            </Button>
            <Button variant="primary" loading={progress !== null} onClick={() => void run(() => exportToFile(p, format, { ...opts, name, onProgress: setProgress }), (path) => toast.success('Exported', String(path)))}>
              Save file…
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4 p-5">
        {kind !== 'multitrack' && (
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        )}
        <Field label="Format" help={format === 'wav' ? '24-bit, 48 kHz — lossless.' : format === 'flac' ? 'Lossless and smaller than WAV.' : 'Small files for sharing.'}>
          <Segmented
            value={format}
            onChange={setFormat}
            items={[
              { value: 'wav', label: 'WAV' },
              { value: 'mp3', label: 'MP3' },
              { value: 'flac', label: 'FLAC' }
            ]}
          />
        </Field>
        {progress !== null && (
          <div className="flex flex-col gap-1.5">
            <ProgressBar value={progress} />
            <div className="text-[11.5px] text-fg-3">
              Rendering{note ? ` ${note}` : ''}… {Math.round(progress * 100)}%
            </div>
          </div>
        )}
      </div>
    </Dialog>
  )
}

export function DawDialogs(): React.JSX.Element {
  return (
    <>
      <RenameDialog />
      <OpenDialog />
      <VersionsDialog />
      <SettingsDialog />
      <ExportDialog />
    </>
  )
}

