// Crop, Remove Section, Replace Section and Sample this song: pick a part on the waveform. Crop / Remove finish at
// once (ffmpeg → a new song); Replace regenerates the part with the words you give it; Sample puts the part into
// Create as + Audio.
import { useEffect, useState } from 'react'
import { Crop, Replace, Scissors, AudioWaveform } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/overlay'
import { SectionPicker } from '../../components/SectionPicker'
import { fmtTime } from '../../components/Waveform'
import { useCreateDraft } from '../../create/draft'
import { editSong, songSeconds } from '../songs'
import { anyCan, modelWith } from '../models'
import { CountChoice, inputFrom, LyricsField, SongHeader, startRework, StyleField, type ActionDialogProps } from './common'

type RangeAction = 'crop' | 'remove-section' | 'replace-section' | 'sample'

const COPY: Record<RangeAction, { title: string; body: string; icon: React.ReactNode; go: string }> = {
  crop: { title: 'Crop', body: 'Keep just the selected part — a new song, the original stays.', icon: <Crop className="size-3.5" />, go: 'Crop' },
  'remove-section': { title: 'Remove Section', body: 'Cut the selected part out; the rest joins with a short crossfade.', icon: <Scissors className="size-3.5" />, go: 'Remove it' },
  'replace-section': { title: 'Replace Section', body: 'Regenerate the selected part. Change its words below — the rest of the song stays as it is.', icon: <Replace className="size-3.5" />, go: 'Replace' },
  sample: { title: 'Sample this song', body: 'Pick the part to build a new song around. It goes to Create as + Audio.', icon: <AudioWaveform className="size-3.5" />, go: 'Use in Create' }
}

export function RangeDialog({ open, song, onClose, range: preset, action }: ActionDialogProps & { action: RangeAction }): React.JSX.Element {
  const secs = songSeconds(song)
  const def = (): { start: number; end: number } => {
    if (preset && preset.end > preset.start) return preset
    if (action === 'crop') return { start: 0, end: Math.round(Math.min(secs * 0.6, 60) * 10) / 10 }
    if (action === 'sample') return { start: Math.round(secs * 0.25 * 10) / 10, end: Math.round(Math.min(secs, secs * 0.25 + 15) * 10) / 10 }
    return { start: Math.round(secs * 0.4 * 10) / 10, end: Math.round(Math.min(secs, secs * 0.4 + 12) * 10) / 10 }
  }
  const [range, setRange] = useState(def)
  const [lyrics, setLyrics] = useState(song.lyrics ?? '')
  const [style, setStyle] = useState(song.style)
  const [count, setCount] = useState(2)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) {
      setRange(def())
      setLyrics(song.lyrics ?? '')
      setStyle(song.style)
    }
  }, [open, song.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const c = COPY[action]
  const repaint = anyCan('repaint')
  const go = async (): Promise<void> => {
    if (!song.assetId) return
    setBusy(true)
    try {
      if (action === 'crop') {
        if (await editSong(song, { op: 'crop', assetId: song.assetId, start: range.start, end: range.end }, 'crop')) onClose()
      } else if (action === 'remove-section') {
        if (await editSong(song, { op: 'remove', assetId: song.assetId, start: range.start, end: range.end, crossfade: 0.08 }, 'remove-section')) onClose()
      } else if (action === 'sample') {
        useCreateDraft.getState().prefill({
          mode: 'advanced',
          model: 'auto',
          workspaceId: song.workspaceId,
          audio: { assetId: song.assetId, songId: song.id, use: 'sample', start: range.start, end: range.end }
        })
        onClose()
      } else {
        const ok = await startRework(
          inputFrom(song, { lyrics, style, instrumental: song.instrumental && !lyrics.trim(), count, audio: { assetId: song.assetId, songId: song.id, use: 'replace', start: range.start, end: range.end } }),
          { op: 'replace-section', parentIds: [song.id], coverAssetId: song.coverAssetId },
          'Replaced section'
        )
        if (ok) onClose()
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={c.title}
      description={c.body}
      width={action === 'replace-section' ? 720 : 660}
      footer={
        <>
          {action === 'replace-section' && (
            <div className="mr-auto">
              <CountChoice value={count} onChange={setCount} />
            </div>
          )}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={c.icon} loading={busy} disabled={!song.assetId || (action === 'crop' && range.end - range.start >= secs - 0.05)} onClick={() => void go()}>
            {c.go} {action !== 'sample' && action !== 'replace-section' ? fmtTime(range.end - range.start, true) : ''}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song} />
        {song.assetId && <SectionPicker assetId={song.assetId} duration={secs} value={range} onChange={setRange} height={action === 'replace-section' ? 80 : 104} />}
        {action === 'replace-section' && (
          <>
            {!repaint && <p className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">Replacing a part needs {modelWith('repaint')?.label} — get it from the model picker in Create.</p>}
            <div className="grid grid-cols-[1.4fr_1fr] gap-3 max-md:grid-cols-1">
              <LyricsField value={lyrics} onChange={setLyrics} song={song} label="Lyrics (edit the part you replace)" minRows={7} placeholder="Leave empty for an instrumental part" />
              <StyleField value={style} onChange={setStyle} />
            </div>
          </>
        )}
      </div>
    </Dialog>
  )
}
