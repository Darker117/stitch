// The clip editor (bottom panel while "Clip editor" is on): the piano roll for a MIDI clip, the audio editor
// (waveform, gain, fades, reverse, warp) for an audio clip.
import { useMemo } from 'react'
import { AudioWaveform } from 'lucide-react'
import { EmptyState } from '@/components/ui/misc'
import { useDaw } from '../store'
import { AudioClipEditor } from './AudioEditor'
import { PianoRoll } from './PianoRoll'

/** Edits the selected clip: MIDI notes, or audio gain/fades/warp. */
export function ClipEditor(): React.JSX.Element {
  const clipId = useDaw((s) => s.selection.clipIds[0])
  const tracks = useDaw((s) => s.project?.tracks)
  const found = useMemo(() => {
    if (!clipId || !tracks) return undefined
    for (const track of tracks) {
      const clip = track.clips.find((c) => c.id === clipId)
      if (clip) return { track, clip }
    }
    return undefined
  }, [clipId, tracks])
  if (!found)
    return <EmptyState className="h-full py-6" icon={<AudioWaveform />} title="Select a clip to edit it" body="Double-click a clip on the timeline: notes for MIDI, warp and fades for audio." />
  if (found.clip.notes || found.track.kind === 'midi') return <PianoRoll key={found.clip.id} track={found.track} clip={found.clip} />
  return <AudioClipEditor key={found.clip.id} track={found.track} clip={found.clip} />
}
