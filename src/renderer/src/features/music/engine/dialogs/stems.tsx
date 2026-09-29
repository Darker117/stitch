// Get Stems / MIDI: pick a split (2 / 4 / 6 / full), see what a first run downloads, follow the run live
// (`music:tool`), play each stem, open them in the Studio; MIDI transcribes the song or one of its stems.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, Download, FolderOpen, KeyboardMusic, Layers, Play, SlidersHorizontal, X } from 'lucide-react'
import type { MusicToolRun, SongStem, StemOptions } from '@shared/music'
import type { ID } from '@shared/types'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/overlay'
import { ProgressBar } from '@/components/ui/misc'
import { EqBars, playPreview, stopPreview, usePreviewKey } from '@/components/audio'
import { REVEAL_LABEL } from '@/components/media'
import { isFinished, SPLITS, useLatestRun, useToolRun, useToolsStatus } from '../tools'
import { SongHeader, type ActionDialogProps } from './common'
import { openInStudio } from './nav'

/** A tool run's line: state, activity, progress; cancel while it runs. */
export function ToolProgress({ run }: { run: MusicToolRun }): React.JSX.Element {
  const busy = !isFinished(run)
  const label =
    run.state === 'installing' ? (run.activity ?? 'Installing the tool…') : run.state === 'queued' ? (run.activity ?? 'Waiting…') : run.state === 'running' ? (run.activity ?? 'Working…') : run.state === 'done' ? 'Done' : run.state === 'canceled' ? 'Canceled' : (run.error ?? 'Failed')
  return (
    <div className={cn('rounded-xl border p-3', run.state === 'error' ? 'border-danger/30 bg-danger/8' : 'border-line bg-black/15')}>
      <div className="mb-2 flex items-center gap-2 text-[12.5px]">
        <span className={cn('min-w-0 flex-1 truncate', run.state === 'error' ? 'text-danger' : 'text-fg')}>{label}</span>
        {busy && run.progress !== undefined && <span className="text-[11.5px] text-fg-3 tabular-nums">{Math.round(run.progress * 100)}%</span>}
        {busy && (
          <button aria-label="Cancel" onClick={() => void invoke('music:cancelTool', run.id)} className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg">
            <X className="size-3.5" />
          </button>
        )}
      </div>
      {busy && <ProgressBar value={run.state === 'running' ? run.progress : undefined} />}
    </div>
  )
}

function StemRow({ stem }: { stem: SongStem }): React.JSX.Element {
  const asset = useDoc('assets', stem.assetId)
  const key = `stem:${stem.assetId}`
  const playing = usePreviewKey() === key
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.03] px-2.5 py-2">
      <button
        aria-label={playing ? 'Stop' : `Play ${stem.label}`}
        disabled={!asset}
        onClick={() => (playing ? stopPreview() : asset && void playPreview(fileUrl(asset.path), key))}
        className="grid size-8 shrink-0 place-items-center rounded-full bg-white/[0.08] text-fg transition hover:bg-white/[0.14] disabled:opacity-40"
      >
        {playing ? <EqBars className="h-3" /> : <Play className="size-3.5 fill-current" />}
      </button>
      <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold">{stem.label}</span>
      {asset && (
        <button onClick={() => void invoke('sys:showInFolder', asset.path)} className="text-[11px] font-medium text-fg-3 transition hover:text-fg">
          {REVEAL_LABEL}
        </button>
      )}
    </div>
  )
}

export function StemsDialog({ open, song, onClose, tool }: ActionDialogProps & { tool: 'stems' | 'midi' }): React.JSX.Element {
  const [split, setSplit] = useState<StemOptions['split']>(4)
  const [source, setSource] = useState<ID | undefined>(song.assetId)
  const [runId, setRunId] = useState<string>()
  const latest = useLatestRun(tool, tool === 'stems' ? song.assetId : source)
  const tracked = useToolRun(runId)
  const run = tracked ?? (latest && !isFinished(latest) ? latest : undefined)
  const { status, refresh } = useToolsStatus()
  const stems = song.stems ?? []
  const [starting, setStarting] = useState(false)
  useEffect(() => {
    if (!open) return
    setRunId(undefined)
    setSource(song.assetId)
    refresh()
  }, [open, song.id]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (tracked?.state === 'done') {
      refresh()
      toast.success(tool === 'stems' ? 'Stems ready' : 'MIDI ready', song.title)
    }
  }, [tracked?.state]) // eslint-disable-line react-hooks/exhaustive-deps
  const ready = tool === 'stems' ? status?.stems === 'ready' : status?.midi === 'ready'
  const bytes = tool === 'stems' ? status?.stemsBytes : status?.midiBytes
  const start = async (): Promise<void> => {
    const asset = tool === 'stems' ? song.assetId : source
    if (!asset) return
    setStarting(true)
    try {
      const r = tool === 'stems' ? await invoke('music:stems', asset, { split, songId: song.id }) : await invoke('music:midi', asset, { songId: song.id })
      setRunId(r.id)
    } catch (err) {
      toast.error(tool === 'stems' ? 'Couldn’t split the song' : 'Couldn’t make MIDI', errorText(err))
    } finally {
      setStarting(false)
    }
  }
  const busy = !!run && !isFinished(run)
  const doneRun = tracked && tracked.state === 'done' ? tracked : undefined
  const midiPath = doneRun?.midiPath ?? (tool === 'midi' ? song.midiPath : undefined)
  const shownStems = doneRun?.stems ?? stems
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={tool === 'stems' ? 'Get Stems' : 'Get MIDI'}
      description={tool === 'stems' ? 'Split the song into its parts — vocals, drums, bass and more — as separate tracks.' : 'Transcribe the notes into a MIDI file for the Studio or any DAW.'}
      width={560}
      footer={
        <>
          {(shownStems.length > 0 || midiPath) && (
            <Button variant="ghost" className="mr-auto" icon={<SlidersHorizontal className="size-3.5" />} onClick={() => void openInStudio(song.id).then(onClose)}>
              Open in Studio
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            {busy ? 'Keep running' : 'Close'}
          </Button>
          <Button variant="primary" icon={ready ? (tool === 'stems' ? <Layers className="size-3.5" /> : <KeyboardMusic className="size-3.5" />) : <Download className="size-3.5" />} loading={starting} disabled={busy || !status} onClick={() => void start()}>
            {ready ? (tool === 'stems' ? (shownStems.length ? 'Split again' : 'Split') : midiPath ? 'Transcribe again' : 'Transcribe') : `Install & ${tool === 'stems' ? 'split' : 'transcribe'}`}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song} />
        {tool === 'stems' ? (
          <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
            {SPLITS.map((s) => {
              const on = split === s.value
              return (
                <motion.button
                  key={String(s.value)}
                  whileTap={{ scale: 0.98 }}
                  transition={spring}
                  onClick={() => setSplit(s.value)}
                  disabled={busy}
                  className={cn('flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2.5 text-left transition-colors', on ? 'border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]' : 'border-line bg-white/[0.03] hover:bg-white/[0.06]')}
                >
                  <span className="flex w-full items-center justify-between text-[13px] font-semibold">
                    {s.title}
                    {on && <Check className="size-3.5 text-accent" />}
                  </span>
                  <span className="text-[11.5px] leading-snug text-fg-3">{s.parts}</span>
                </motion.button>
              )
            })}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <span className="label-caps">Transcribe</span>
            <div className="flex flex-wrap gap-1.5">
              {[{ label: 'Whole song', assetId: song.assetId }, ...stems.map((s) => ({ label: s.label, assetId: s.assetId }))].map((o) => (
                <button
                  key={o.assetId}
                  onClick={() => setSource(o.assetId)}
                  className={cn('h-8 rounded-full border px-3 text-[12px] font-medium transition-colors', source === o.assetId ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] text-fg' : 'border-line bg-white/[0.04] text-fg-2 hover:text-fg')}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <p className="text-[11.5px] text-fg-3">{stems.length ? 'A single instrument (bass, piano, vocals) transcribes most cleanly.' : 'Tip: split the song into stems first — one instrument at a time transcribes most cleanly.'}</p>
          </div>
        )}
        {status && !ready && (
          <div className="flex items-start gap-3 rounded-xl border border-line bg-white/[0.03] p-3">
            <Download className="mt-0.5 size-4 shrink-0 text-accent" />
            <div className="text-[12px] leading-snug text-fg-2">
              <div className="font-semibold text-fg">{tool === 'stems' ? 'Stem separation' : 'Audio to MIDI'} installs on first use</div>
              {status.runtime === 'missing' ? 'With the voice engine’s Python runtime' : 'Into the voice engine’s Python'}
              {bytes ? ` — up to ${formatBytes(bytes)} to download` : ''}
              {tool === 'stems' ? ', plus the separation model for the split you pick.' : '.'} It runs on your GPU (or the CPU).
            </div>
          </div>
        )}
        <AnimatePresence initial={false}>
          {run && run.state !== 'done' && (
            <motion.div key={run.id} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
              <ToolProgress run={run} />
            </motion.div>
          )}
        </AnimatePresence>
        {tool === 'stems' && shownStems.length > 0 && !busy && (
          <div className="flex flex-col gap-1.5">
            <span className="label-caps">{doneRun ? 'Stems' : 'Stems from before'}</span>
            {shownStems.map((s) => (
              <StemRow key={s.assetId} stem={s} />
            ))}
          </div>
        )}
        {tool === 'midi' && midiPath && !busy && (
          <div className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.03] px-3 py-2.5">
            <KeyboardMusic className="size-4 text-accent" />
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg-2">{midiPath.split(/[\\/]/).pop()}</span>
            <Button size="xs" variant="ghost" icon={<FolderOpen className="size-3" />} onClick={() => void invoke('sys:showInFolder', midiPath)}>
              {REVEAL_LABEL}
            </Button>
          </div>
        )}
      </div>
    </Dialog>
  )
}

