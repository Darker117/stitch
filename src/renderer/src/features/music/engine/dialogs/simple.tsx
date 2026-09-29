// Adjust Speed (with a live preview, pitch kept or not), Fade In / Fade Out (seconds, drawn on the waveform) and
// Remaster (a cleaner, fuller re-render, loudness-normalized).
import { useEffect, useState } from 'react'
import { Gauge, Pause, Play, Sparkles, TrendingDown, TrendingUp } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button, Chip } from '@/components/ui/button'
import { Dialog } from '@/components/ui/overlay'
import { Slider, SwitchRow } from '@/components/ui/controls'
import { fmtTime, useSongAudio, Waveform } from '../../components/Waveform'
import { editSong, songSeconds } from '../songs'
import { anyCan, modelWith } from '../models'
import { CountChoice, inputFrom, SongHeader, startRework, type ActionDialogProps } from './common'

const RATES = [0.5, 0.75, 0.9, 1.1, 1.25, 1.5, 2]

export function SpeedDialog({ open, song, onClose }: ActionDialogProps): React.JSX.Element {
  const secs = songSeconds(song)
  const audio = useSongAudio(open ? song.assetId : undefined, secs)
  const [rate, setRate] = useState(1.1)
  const [keepPitch, setKeepPitch] = useState(true)
  const [busy, setBusy] = useState(false)
  // Live preview: the element plays at the chosen rate, pitch kept or not.
  useEffect(() => {
    const el = audio.el
    if (!el) return
    el.defaultPlaybackRate = rate
    el.playbackRate = rate
    el.preservesPitch = keepPitch
  }, [audio.el, rate, keepPitch])
  const go = async (): Promise<void> => {
    if (!song.assetId) return
    setBusy(true)
    audio.pause()
    const r = Math.round(rate * 100) / 100
    const ok = await editSong(song, { op: 'speed', assetId: song.assetId, rate: r, keepPitch }, 'speed', { suffix: `${r}×${keepPitch ? '' : ' pitch'}` })
    setBusy(false)
    if (ok) onClose()
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Adjust Speed"
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Gauge className="size-3.5" />} loading={busy} disabled={Math.abs(rate - 1) < 0.01} onClick={() => void go()}>
            Save at {Math.round(rate * 100) / 100}×
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song}>
          <Button size="sm" variant="secondary" icon={audio.playing ? <Pause className="size-3.5 fill-current" /> : <Play className="size-3.5 fill-current" />} onClick={audio.toggle}>
            Preview
          </Button>
        </SongHeader>
        <div className="rounded-2xl border border-line bg-black/15 p-4">
          <div className="mb-3 flex items-baseline justify-between">
            <span className="display text-[28px] tabular-nums">{(Math.round(rate * 100) / 100).toFixed(2)}×</span>
            <span className="text-[12px] text-fg-3 tabular-nums">
              {fmtTime(secs)} → {fmtTime(secs / rate)}
            </span>
          </div>
          <Slider value={rate} min={0.5} max={2} step={0.01} onChange={setRate} />
          <div className="mt-3 flex flex-wrap gap-1.5">
            {RATES.map((r) => (
              <Chip key={r} active={Math.abs(rate - r) < 0.005} className="h-7 px-2.5 text-[11.5px]" onClick={() => setRate(r)}>
                {r}×
              </Chip>
            ))}
            <Chip className="h-7 px-2.5 text-[11.5px]" active={Math.abs(rate - 1) < 0.005} onClick={() => setRate(1)}>
              Normal
            </Chip>
          </div>
        </div>
        <SwitchRow label="Keep the pitch" help={keepPitch ? 'Time-stretch: same key, new tempo.' : 'Like speeding up a record: the pitch moves with the tempo (nightcore / slowed).'} checked={keepPitch} onChange={setKeepPitch} />
      </div>
    </Dialog>
  )
}

export function FadeDialog({ open, song, onClose, kind }: ActionDialogProps & { kind: 'fade-in' | 'fade-out' }): React.JSX.Element {
  const secs = songSeconds(song)
  const audio = useSongAudio(open ? song.assetId : undefined, secs)
  const [len, setLen] = useState(kind === 'fade-in' ? 3 : 6)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) setLen(kind === 'fade-in' ? 3 : 6)
  }, [open, kind])
  const max = Math.max(1, Math.min(30, Math.floor(secs / 2)))
  const go = async (): Promise<void> => {
    if (!song.assetId) return
    setBusy(true)
    audio.pause()
    const ok = await editSong(song, { op: kind, assetId: song.assetId, seconds: len }, kind)
    setBusy(false)
    if (ok) onClose()
  }
  const inPart = kind === 'fade-in'
  const pct = Math.min(100, (len / Math.max(0.1, secs)) * 100)
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={inPart ? 'Fade In' : 'Fade Out'}
      width={600}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={inPart ? <TrendingUp className="size-3.5" /> : <TrendingDown className="size-3.5" />} loading={busy} onClick={() => void go()}>
            Fade {inPart ? 'in' : 'out'} over {len}s
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song}>
          <Button size="sm" variant="secondary" icon={audio.playing ? <Pause className="size-3.5 fill-current" /> : <Play className="size-3.5 fill-current" />} onClick={() => (audio.playing ? audio.pause() : audio.play(inPart ? 0 : Math.max(0, secs - len - 4)))}>
            {inPart ? 'Play the start' : 'Play the end'}
          </Button>
        </SongHeader>
        {song.assetId && (
          <div className="rounded-xl border border-line bg-white/[0.025] p-2">
            <Waveform assetId={song.assetId} duration={secs} time={audio.time} onSeek={audio.seek} height={88}>
              <div
                className={cn('pointer-events-none absolute inset-y-0', inPart ? 'left-0' : 'right-0')}
                style={{
                  width: `${pct}%`,
                  background: `linear-gradient(to ${inPart ? 'right' : 'left'}, rgb(0 0 0 / 0.72), color-mix(in oklab, var(--accent) 10%, transparent))`
                }}
              >
                <div className={cn('absolute inset-y-0 w-px bg-[color-mix(in_oklab,var(--accent)_80%,transparent)]', inPart ? 'right-0' : 'left-0')} />
              </div>
            </Waveform>
          </div>
        )}
        <div className="flex items-center gap-3">
          <span className="w-16 text-[12.5px] font-medium">Length</span>
          <Slider value={len} min={0.5} max={max} step={0.5} onChange={setLen} />
          <span className="w-12 text-right text-[12.5px] font-semibold tabular-nums">{len}s</span>
        </div>
      </div>
    </Dialog>
  )
}

export function RemasterDialog({ open, song, onClose }: ActionDialogProps): React.JSX.Element {
  const [keep, setKeep] = useState(75)
  const [count, setCount] = useState(1)
  const [busy, setBusy] = useState(false)
  const go = async (): Promise<void> => {
    if (!song.assetId) return
    setBusy(true)
    const ok = await startRework(
      inputFrom(song, { maxMode: true, count, title: song.title, audio: { assetId: song.assetId, songId: song.id, use: 'remaster', strength: keep } }),
      { op: 'remaster', parentIds: [song.id], coverAssetId: song.coverAssetId, normalize: true },
      'Remaster'
    )
    setBusy(false)
    if (ok) onClose()
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Remaster"
      description="Re-renders the song at the highest quality, keeping it close to the original, then evens out the loudness."
      width={520}
      footer={
        <>
          <div className="mr-auto">
            <CountChoice value={count} onChange={setCount} />
          </div>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Sparkles className="size-3.5" />} loading={busy} onClick={() => void go()}>
            Remaster
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song} />
        {!anyCan('audioToAudio') && <p className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">Remastering needs {modelWith('audioToAudio')?.label} — get it from the model picker in Create.</p>}
        <div className="rounded-xl border border-line bg-black/15 p-3">
          <div className="mb-2 flex items-center justify-between text-[12.5px]">
            <span className="font-medium">Stay close to the original</span>
            <span className="font-semibold tabular-nums">{keep}%</span>
          </div>
          <Slider value={keep} min={50} max={95} step={5} onChange={setKeep} />
          <div className="mt-1.5 flex justify-between text-[10.5px] text-fg-3">
            <span>Freer — richer, may drift</span>
            <span>Faithful</span>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
