// Timed lines as a caption track in a timeline's FilmCraft project (the Director's cut, an agent's subtitles): the
// track with that name is made the first time and its captions replaced after — so assembling a cut again never
// doubles them. FilmCraft burns them into exports by default and they stay editable in the Edit tab's Text panel.
import type { ID } from '@shared/types'
import { invoke } from '@/lib/api'

export interface CaptionLine {
  start: number
  end: number
  text: string
  speaker?: string
}

export async function putCaptions(timelineId: ID, lines: CaptionLine[], opts: { name?: string; style?: Record<string, unknown> } = {}): Promise<number> {
  const name = opts.name ?? 'Lines'
  let doc = await invoke('film:open', timelineId)
  let track = doc.captions.find((t) => t.name === name)
  if (!track) {
    const r = await invoke('film:run', timelineId, [{ id: 'captions.newTrack', params: { format: 'Subtitle', name } }])
    doc = r.doc
    track = doc.captions.find((t) => t.name === name) ?? doc.captions[doc.captions.length - 1]
  }
  if (!track) throw new Error('FilmCraft didn’t make the caption track.')
  const steps = [
    ...(track.captions.length ? [{ id: 'captions.delete', params: { captions: track.captions.map((c) => c.id) } }] : []),
    ...lines
      .filter((l) => l.text.trim() && l.end > l.start)
      .sort((a, b) => a.start - b.start)
      .map((l) => ({ id: 'captions.add', params: { track: track!.id, text: l.text.trim(), seconds: Math.round(l.start * 1000) / 1000, durationSeconds: Math.max(0.4, Math.round((l.end - l.start) * 1000) / 1000) } })),
    ...(opts.style ? [{ id: 'captions.setStyle', params: { track: track.id, ...opts.style } }] : [])
  ]
  const r = await invoke('film:run', timelineId, steps)
  if (r.errors.length) throw new Error(r.errors[0].error)
  return lines.length
}
