// Open in Editor: the song on a big waveform — play / seek, select a part, and crop, remove, replace, fade or extend
// from there. Quick edits save new songs at once; the rest open their dialog over the editor with the selection.
import { useEffect, useState } from 'react'
import { Crop, FastForward, Gauge, Layers, Pause, Play, Replace, Rewind, Scissors, SkipBack, TrendingDown, TrendingUp } from 'lucide-react'
import type { Song } from '@shared/music'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog, Tooltip } from '@/components/ui/overlay'
import { SectionPicker } from '../../components/SectionPicker'
import { fmtTime, useSongAudio } from '../../components/Waveform'
import { editSong, songSeconds } from '../songs'
import { openAction, SongHeader } from './common'

export function SongEditor({ open, song, onClose }: { open: boolean; song: Song; onClose: () => void }): React.JSX.Element {
  const secs = songSeconds(song)
  const audio = useSongAudio(open ? song.assetId : undefined, secs)
  const d = secs || audio.duration
  const [sel, setSel] = useState({ start: 0, end: 0 })
  const [busy, setBusy] = useState<string | null>(null)
  useEffect(() => {
    if (open && d) setSel({ start: Math.round(d * 0.25 * 10) / 10, end: Math.round(d * 0.5 * 10) / 10 })
  }, [open, song.id, d > 0]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement
      if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.getAttribute('role') === 'slider') return
      if (e.key === ' ') {
        e.preventDefault()
        audio.toggle()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, audio.toggle]) // eslint-disable-line react-hooks/exhaustive-deps
  const quick = async (key: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(key)
    audio.pause()
    try {
      await fn()
    } finally {
      setBusy(null)
    }
  }
  const whole = sel.start <= 0.05 && sel.end >= d - 0.05
  const tools: { key: string; label: string; icon: React.ReactNode; hint: string; run: () => void; disabled?: boolean }[] = [
    { key: 'crop', label: 'Crop', icon: <Crop />, hint: 'Keep only the selection', disabled: whole, run: () => void quick('crop', () => editSong(song, { op: 'crop', assetId: song.assetId!, start: sel.start, end: sel.end }, 'crop')) },
    { key: 'remove', label: 'Remove', icon: <Scissors />, hint: 'Cut the selection out', disabled: whole, run: () => void quick('remove', () => editSong(song, { op: 'remove', assetId: song.assetId!, start: sel.start, end: sel.end, crossfade: 0.08 }, 'remove-section')) },
    { key: 'replace', label: 'Replace…', icon: <Replace />, hint: 'Regenerate the selection with new words', run: () => openAction('replace-section', song.id, { range: sel }) },
    { key: 'extend', label: 'Extend…', icon: <FastForward />, hint: `Continue from ${fmtTime(audio.time > 0.2 ? audio.time : sel.end)}`, run: () => openAction('extend', song.id, { at: audio.time > 0.2 ? audio.time : sel.end }) },
    { key: 'fade-in', label: 'Fade in…', icon: <TrendingUp />, hint: 'Fade the start in', run: () => openAction('fade-in', song.id) },
    { key: 'fade-out', label: 'Fade out…', icon: <TrendingDown />, hint: 'Fade the end out', run: () => openAction('fade-out', song.id) },
    { key: 'speed', label: 'Speed…', icon: <Gauge />, hint: 'Faster or slower', run: () => openAction('adjust-speed', song.id) },
    { key: 'reverse', label: 'Reverse', icon: <Rewind />, hint: 'Play it backwards (a new song)', run: () => void quick('reverse', () => editSong(song, { op: 'reverse', assetId: song.assetId! }, 'reverse')) },
    { key: 'stems', label: 'Stems…', icon: <Layers />, hint: 'Split into parts', run: () => openAction('get-stems', song.id) }
  ]
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          audio.pause()
          onClose()
        }
      }}
      title="Editor"
      width={1000}
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song} />
        <div className="flex items-center gap-3">
          <button
            onClick={() => audio.toggle()}
            aria-label={audio.playing ? 'Pause' : 'Play'}
            className="grid size-11 shrink-0 place-items-center rounded-full bg-grad text-white shadow-[0_10px_28px_-10px_var(--accent)] transition hover:brightness-110"
          >
            {audio.playing ? <Pause className="size-4.5 fill-current" /> : <Play className="size-4.5 translate-x-px fill-current" />}
          </button>
          <Tooltip content="Back to the start">
            <button onClick={() => audio.seek(0)} aria-label="Back to the start" className="grid size-9 place-items-center rounded-full text-fg-2 transition hover:bg-white/[0.08] hover:text-fg">
              <SkipBack className="size-4" />
            </button>
          </Tooltip>
          <span className="font-mono text-[13px] tabular-nums">
            {fmtTime(audio.time, true)} <span className="text-fg-3">/ {fmtTime(d)}</span>
          </span>
          <div className="flex-1" />
          <Button size="sm" variant="ghost" onClick={() => setSel({ start: 0, end: Math.round(d * 10) / 10 })}>
            Select all
          </Button>
        </div>
        {song.assetId && d > 0 && <SectionPicker assetId={song.assetId} duration={d} value={sel} onChange={setSel} audio={audio} height={150} />}
        <div className="flex flex-wrap gap-1.5">
          {tools.map((t) => (
            <Tooltip key={t.key} content={t.hint}>
              <Button size="sm" variant="secondary" icon={<span className="[&>svg]:size-3.5">{t.icon}</span>} loading={busy === t.key} disabled={!song.assetId || t.disabled || (!!busy && busy !== t.key)} onClick={t.run} className={cn('max-md:h-9')}>
                {t.label}
              </Button>
            </Tooltip>
          ))}
        </div>
        <p className="text-[11.5px] text-fg-3">Edits save as new songs — the original stays as it is. Drag on the waveform to select, click to move the playhead, Space to play.</p>
      </div>
    </Dialog>
  )
}
