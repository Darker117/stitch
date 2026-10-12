// The Edit tab's dialogs, as in Premiere: Clip Speed / Duration, Audio Gain, and Export Settings (FilmCraft's own
// encoders: H.264 / HEVC / ProRes / GIF / WAV…, presets for the web, socials and masters, range, quality, captions
// burned in, loudness) with live progress and Stop. Exports land in the library from this timeline.
import { useEffect, useMemo, useState } from 'react'
import { Download, Square } from 'lucide-react'
import type { FilmExportOptions, FilmExportProgress } from '@shared/craft'
import { invoke, on } from '@/lib/api'
import { Dialog, Select } from '@/components/ui/overlay'
import { Button } from '@/components/ui/button'
import { Checkbox, Segmented, Switch } from '@/components/ui/controls'
import { Field, ProgressBar } from '@/components/ui/misc'
import { Input } from '@/components/ui/input'
import { toast } from '@/stores/toast'
import { etaWords } from '@/lib/render-eta'
import { timecode } from '../model'
import { useEngineList } from './catalog'
import { registerClipDialogs } from './Timeline'
import { film, findClip, useFilm } from './store'

export function FilmDialogs({ exportOpen, onExportClose }: { exportOpen: boolean; onExportClose: () => void }): React.JSX.Element {
  const [speed, setSpeed] = useState<number[] | null>(null)
  const [gain, setGain] = useState<number[] | null>(null)
  useEffect(() => registerClipDialogs(setSpeed, setGain), [])
  return (
    <>
      <SpeedDialog ids={speed} onClose={() => setSpeed(null)} />
      <GainDialog ids={gain} onClose={() => setGain(null)} />
      <ExportDialog open={exportOpen} onClose={onExportClose} />
    </>
  )
}

function SpeedDialog({ ids, onClose }: { ids: number[] | null; onClose: () => void }): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const first = ids?.length ? findClip(doc, ids[0])?.clip : undefined
  const [pct, setPct] = useState(100)
  const [reverse, setReverse] = useState(false)
  const [ripple, setRipple] = useState(false)
  const [interp, setInterp] = useState<'frameSampling' | 'frameBlending' | 'opticalFlow'>('frameSampling')
  useEffect(() => {
    if (!first) return
    setPct(Math.round(first.speed * 1000) / 10)
    setReverse(first.reverse)
  }, [first?.id])
  const fps = Math.round(doc?.sequence.fps ?? 24)
  const newDur = first ? ((first.sourceOut - first.sourceIn) / (pct / 100)) : 0
  return (
    <Dialog
      open={!!ids}
      onOpenChange={(o) => !o && onClose()}
      title="Clip Speed / Duration"
      width={420}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              void film.run([{ id: 'clip.speedDuration', params: { clips: ids, speed: pct, reverse, ripple, interpolation: interp } }])
              onClose()
            }}
          >
            OK
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <Field label="Speed">
          <Input type="number" min={1} max={10000} step={1} value={pct} onChange={(e) => setPct(Math.max(1, Number(e.target.value) || 100))} suffix="%" />
        </Field>
        {first && (
          <div className="text-[12px] text-fg-2">
            Duration <span className="font-mono text-fg tabular-nums">{timecode(newDur, fps)}</span>
          </div>
        )}
        <div className="flex flex-col gap-2.5">
          <Checkbox checked={reverse} onChange={setReverse} label="Reverse Speed" />
          <Checkbox checked={ripple} onChange={setRipple} label="Ripple Edit, Shifting Trailing Clips" />
        </div>
        <Field label="Time Interpolation">
          <Select
            value={interp}
            onChange={(v) => setInterp(v as typeof interp)}
            options={[
              { value: 'frameSampling', label: 'Frame Sampling' },
              { value: 'frameBlending', label: 'Frame Blending' },
              { value: 'opticalFlow', label: 'Optical Flow' }
            ]}
          />
        </Field>
      </div>
    </Dialog>
  )
}

function GainDialog({ ids, onClose }: { ids: number[] | null; onClose: () => void }): React.JSX.Element {
  const [mode, setMode] = useState<'set' | 'adjust' | 'normalizeMax' | 'normalizeAll'>('adjust')
  const [db, setDb] = useState(0)
  return (
    <Dialog
      open={!!ids}
      onOpenChange={(o) => !o && onClose()}
      title="Audio Gain"
      width={420}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              void film.run([{ id: 'clip.audioGain', params: { clips: ids, mode, db } }])
              onClose()
            }}
          >
            OK
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <Segmented
          size="sm"
          value={mode}
          onChange={setMode}
          items={[
            { value: 'set', label: 'Set Gain to' },
            { value: 'adjust', label: 'Adjust Gain by' },
            { value: 'normalizeMax', label: 'Normalize Peak to' },
            { value: 'normalizeAll', label: 'Normalize All Peaks to' }
          ]}
        />
        <Field label="dB">
          <Input type="number" step={0.5} value={db} onChange={(e) => setDb(Number(e.target.value) || 0)} suffix="dB" />
        </Field>
      </div>
    </Dialog>
  )
}

// ─── Export ──────────────────────────────────────────────────────────────────

interface Preset {
  name: string
  category: string
  description?: string
  format: string
  formatLabel?: string
  extension?: string
  frameSize?: [number, number] | null
}

const FORMATS = [
  { value: 'h264', label: 'H.264' },
  { value: 'hevc', label: 'HEVC (H.265)' },
  { value: 'prores', label: 'Apple ProRes' },
  { value: 'dnxhr', label: 'DNxHR' },
  { value: 'gif', label: 'Animated GIF' },
  { value: 'png', label: 'PNG sequence' },
  { value: 'wav', label: 'Waveform Audio (WAV)' },
  { value: 'aac', label: 'AAC Audio' }
]

function ExportDialog({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const timelineId = useFilm((s) => s.timelineId)
  const presets = useEngineList<{ default?: string; presets: Preset[] }>('export.presets.list')
  const [preset, setPreset] = useState<string>('')
  const [format, setFormat] = useState('h264')
  const [range, setRange] = useState<'entire' | 'inOut'>('entire')
  const [name, setName] = useState('')
  const [crf, setCrf] = useState(18)
  const [captions, setCaptions] = useState(true)
  const [loud, setLoud] = useState(false)
  const [lufs, setLufs] = useState(-14)
  const [prog, setProg] = useState<FilmExportProgress | null>(null)
  useEffect(() => {
    if (open) {
      setName(doc?.sequence.name ?? 'Export')
      setProg(null)
    }
  }, [open])
  useEffect(() => on('film:export', (p) => p.timelineId === timelineId && setProg(p)), [timelineId])
  useEffect(() => {
    if (presets?.default && !preset) setPreset(presets.default)
  }, [presets])
  const cur = presets?.presets.find((p) => p.name === preset)
  useEffect(() => {
    if (cur) setFormat(cur.format)
  }, [cur?.name])
  const cats = useMemo(() => [...new Set((presets?.presets ?? []).map((p) => p.category))], [presets])
  const running = prog?.state === 'running'
  const hasInOut = doc?.sequence.markIn !== undefined || doc?.sequence.markOut !== undefined
  const go = async (): Promise<void> => {
    if (!timelineId) return
    const opts: FilmExportOptions = {
      format,
      ...(cur && cur.format === format ? { preset: cur.name } : {}),
      ...(format === 'h264' || format === 'hevc' ? { crf } : {}),
      ...(range === 'inOut' && hasInOut ? { range: 'inOut' } : {}),
      burnCaptions: captions,
      ...(loud ? { loudnessLufs: lufs } : {}),
      name: name.trim() || doc?.sequence.name || 'Export'
    }
    setProg({ timelineId, state: 'running', done: 0, total: 0, message: 'Starting…' })
    try {
      await invoke('film:export', timelineId, opts)
      toast.success('Exported to your library', opts.name)
      onClose()
    } catch (err) {
      if (!/stopped/i.test(String(err))) toast.error('Export failed', String((err as Error)?.message ?? err))
    }
  }
  const pct = prog && prog.total > 0 ? prog.done / prog.total : undefined
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !running && onClose()}
      title="Export"
      description="FilmCraft renders the sequence exactly as the Program monitor shows it; the file lands in your library."
      width={600}
      footer={
        running ? (
          <Button variant="secondary" icon={<Square className="size-3.5" />} onClick={() => timelineId && void invoke('film:cancelExport', timelineId)}>
            Stop
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" icon={<Download className="size-3.5" />} onClick={() => void go()}>
              Export
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <Field label="File name">
          <Input value={name} onChange={(e) => setName(e.target.value)} disabled={running} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Preset">
            <Select
              value={preset}
              onChange={setPreset}
              options={cats.flatMap((c) => (presets?.presets ?? []).filter((p) => p.category === c).map((p) => ({ value: p.name, label: p.name, hint: c })))}
              placeholder="Custom"
            />
          </Field>
          <Field label="Format">
            <Select value={format} onChange={(v) => (setFormat(v), setPreset(''))} options={FORMATS} />
          </Field>
        </div>
        {cur?.description && <p className="-mt-2 text-[11.5px] text-fg-3">{cur.description}</p>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Range">
            <Segmented
              size="sm"
              value={range}
              onChange={setRange}
              items={[
                { value: 'entire', label: 'Entire Sequence' },
                { value: 'inOut', label: 'Sequence In/Out' }
              ]}
            />
          </Field>
          {(format === 'h264' || format === 'hevc') && (
            <Field label={`Quality (CRF ${crf})`}>
              <input type="range" aria-label="Quality" min={12} max={32} value={crf} onChange={(e) => setCrf(Number(e.target.value))} className="w-full accent-[var(--accent)]" />
              <div className="flex justify-between text-[10.5px] text-fg-3">
                <span>Best</span>
                <span>Smallest</span>
              </div>
            </Field>
          )}
        </div>
        <div className="flex flex-col gap-3">
          <label className="flex items-center justify-between gap-3 text-[12.5px]">
            <span className="text-fg-2">Burn captions into the picture</span>
            <Switch checked={captions} onChange={setCaptions} />
          </label>
          <label className="flex items-center justify-between gap-3 text-[12.5px]">
            <span className="text-fg-2">Loudness normalization</span>
            <span className="flex items-center gap-2">
              {loud && (
                <Select
                  size="sm"
                  value={String(lufs)}
                  onChange={(v) => setLufs(Number(v))}
                  options={[
                    { value: '-14', label: '−14 LUFS (streaming)' },
                    { value: '-16', label: '−16 LUFS (podcasts)' },
                    { value: '-23', label: '−23 LUFS (broadcast)' }
                  ]}
                  className="w-[170px]"
                />
              )}
              <Switch checked={loud} onChange={setLoud} />
            </span>
          </label>
        </div>
        {prog && prog.state !== 'done' && (
          <div className="glass flex flex-col gap-2 rounded-xl p-3">
            <div className="flex items-center justify-between text-[12px]">
              <span className="text-fg-2">{prog.state === 'error' ? 'Export failed' : prog.state === 'canceled' ? 'Export stopped' : (prog.message ?? 'Exporting…')}</span>
              <span className="font-mono text-[11px] text-fg-3 tabular-nums">
                {prog.total > 0 ? `${prog.done} / ${prog.total}` : ''}
                {prog.etaSeconds ? ` · ${etaWords(prog.etaSeconds)} left` : ''}
              </span>
            </div>
            {prog.state === 'running' && <ProgressBar value={pct} />}
            {prog.error && <span className="text-[11.5px] text-danger">{prog.error}</span>}
          </div>
        )}
      </div>
    </Dialog>
  )
}
