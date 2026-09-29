// Extend: keep the song up to a point (drag the cut on the waveform) and continue it — with words for the new part
// (✨ writes what comes next) and how much longer, in the song's style.
import { useEffect, useState } from 'react'
import { FastForward } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/overlay'
import { Slider } from '@/components/ui/controls'
import { SectionPicker } from '../../components/SectionPicker'
import { audibleEnd, fmtTime } from '../../components/Waveform'
import { Choice } from '../../create/parts'
import { songSeconds } from '../songs'
import { anyCan, modelWith } from '../models'
import { CountChoice, inputFrom, LyricsField, SongHeader, startRework, StyleField, type ActionDialogProps } from './common'

export function ExtendDialog({ open, song, onClose, at }: ActionDialogProps): React.JSX.Element {
  const secs = songSeconds(song)
  const [cut, setCut] = useState({ start: at ?? secs, end: secs })
  const [lyrics, setLyrics] = useState('')
  const [style, setStyle] = useState(song.style)
  const [length, setLength] = useState<number | undefined>(undefined)
  const [count, setCount] = useState(2)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    setCut({ start: Math.round((at ?? secs) * 10) / 10, end: secs })
    setLyrics('')
    setStyle(song.style)
    // From where the music ends, not after the render's trailing silence.
    if (at === undefined && song.assetId) void audibleEnd(song.assetId, secs).then((t) => setCut({ start: t, end: secs }))
  }, [open, song.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const go = async (): Promise<void> => {
    if (!song.assetId) return
    setBusy(true)
    const instrumental = !lyrics.trim()
    const ok = await startRework(
      inputFrom(song, { lyrics, style, instrumental, duration: length, count, audio: { assetId: song.assetId, songId: song.id, use: 'extend', start: cut.start } }),
      { op: 'extend', parentIds: [song.id], coverAssetId: song.coverAssetId },
      'Extension'
    )
    setBusy(false)
    if (ok) onClose()
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Extend"
      description="Drag the marker to where the new part starts. Everything after it is written fresh."
      width={720}
      footer={
        <>
          <div className="mr-auto">
            <CountChoice value={count} onChange={setCount} />
          </div>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<FastForward className="size-3.5" />} loading={busy} disabled={!song.assetId} onClick={() => void go()}>
            Extend from {fmtTime(cut.start)}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song} />
        {song.assetId && <SectionPicker assetId={song.assetId} duration={secs} mode="point" value={cut} onChange={setCut} height={88} />}
        {!anyCan('repaint') && <p className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">Extending needs {modelWith('repaint')?.label} — get it from the model picker in Create.</p>}
        <div className="grid grid-cols-[1.4fr_1fr] gap-3 max-md:grid-cols-1">
          <LyricsField value={lyrics} onChange={setLyrics} song={song} mode="continue" label="Lyrics for the new part" placeholder={'[Verse 3]\n…\n\nLeave empty for an instrumental part'} minRows={7} />
          <div className="flex flex-col gap-3">
            <StyleField value={style} onChange={setStyle} />
            <div className="flex flex-col gap-2 rounded-xl border border-line bg-black/15 p-3">
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-medium">New part</span>
                <Choice size="sm" value={length === undefined ? 'auto' : 'custom'} onChange={(v) => setLength(v === 'custom' ? 30 : undefined)} options={[{ value: 'custom', label: 'Custom' }, { value: 'auto', label: 'Auto' }]} />
              </div>
              {length !== undefined ? (
                <div className="flex items-center gap-3">
                  <Slider value={length} min={10} max={240} step={5} onChange={setLength} />
                  <span className="w-10 text-right text-[12px] font-semibold tabular-nums">{fmtTime(length)}</span>
                </div>
              ) : (
                <p className="text-[11px] text-fg-3">As long as its lyrics need (about 30 s without words).</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
