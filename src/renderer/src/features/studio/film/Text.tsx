// The Text panel, as in Premiere: Transcript (FilmCraft's own speech-to-text over the sequence or clips, with search,
// Remove Pauses / Fillers and Create Captions) and Captions (every caption of the track, editable in place: text,
// speaker, times; split / merge / delete; the track's style — font, size, colour, background, outline, position).
import { useEffect, useMemo, useState } from 'react'
import { Captions, Merge, Plus, Scissors, Search, Sparkles, Trash2 } from 'lucide-react'
import { toTicks, type FilmCaptionTrack } from '@shared/craft'
import { cn } from '@/lib/utils'
import { invoke } from '@/lib/api'
import { Segmented, Switch } from '@/components/ui/controls'
import { Select } from '@/components/ui/overlay'
import { Button, IconButton } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/misc'
import { Loader } from '@/components/ui/loader'
import { toast } from '@/stores/toast'
import { clock } from '../clock'
import { timecode } from '../model'
import { ColorSwatch, SliderRow } from './controls'
import { Group } from './Lumetri'
import { film, useFilm } from './store'

export function TextPanel(): React.JSX.Element {
  const [tab, setTab] = useState<'transcript' | 'captions'>('captions')
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 justify-center border-b border-line px-2 py-1.5">
        <Segmented
          size="sm"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'transcript', label: 'Transcript' },
            { value: 'captions', label: 'Captions' }
          ]}
        />
      </div>
      {tab === 'captions' ? <CaptionsList /> : <Transcript />}
    </div>
  )
}

function CaptionsList(): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const sel = useFilm((s) => s.captionSel)
  const [trackId, setTrackId] = useState<number | null>(null)
  const [q, setQ] = useState('')
  const track: FilmCaptionTrack | undefined = doc?.captions.find((t) => t.id === trackId) ?? doc?.captions[0]
  const fps = Math.round(doc?.sequence.fps ?? 24)
  if (!doc) return <div className="flex-1" />
  if (!track)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
        <EmptyState icon={<Captions />} title="No captions yet" body="Add a caption track, or create captions from a transcript." />
        <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" />} onClick={() => void film.run([{ id: 'captions.newTrack', params: { format: 'Subtitle', name: 'Subtitles' } }])}>
          New caption track
        </Button>
      </div>
    )
  const shown = track.captions.filter((c) => !q || c.text.toLowerCase().includes(q.toLowerCase()))
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 p-2">
        {doc.captions.length > 1 && (
          <Select size="sm" value={String(track.id)} onChange={(v) => setTrackId(Number(v))} options={doc.captions.map((t) => ({ value: String(t.id), label: `${t.label} · ${t.name}` }))} className="w-[110px]" />
        )}
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-fg-3" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search captions" aria-label="Search captions" className="milled-field h-7.5 w-full rounded-lg pr-2 pl-7 text-[12px]" />
        </div>
        <IconButton size="sm" label="Add caption at playhead" onClick={() => void film.run([{ id: 'captions.add', params: { track: track.id, seconds: clock.time, durationSeconds: 3, text: 'New caption' } }], { quiet: true })}>
          <Plus className="size-3.5" />
        </IconButton>
        <IconButton size="sm" label="Split caption" disabled={sel.length !== 1} onClick={() => void film.run([{ id: 'captions.split', params: { caption: sel[0], time: toTicks(clock.time) } }])}>
          <Scissors className="size-3.5" />
        </IconButton>
        <IconButton size="sm" label="Merge captions" disabled={sel.length < 2} onClick={() => void film.run([{ id: 'captions.merge', params: { captions: sel } }])}>
          <Merge className="size-3.5" />
        </IconButton>
        <IconButton size="sm" label="Delete captions" disabled={!sel.length} onClick={() => void film.run([{ id: 'captions.delete', params: { captions: sel } }])}>
          <Trash2 className="size-3.5" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {shown.map((c) => {
          const on = sel.includes(c.id)
          return (
            <div
              key={c.id}
              className={cn('mb-1 rounded-xl p-2 transition-colors', on ? 'glass ring-1 ring-[color-mix(in_oklab,var(--accent)_45%,transparent)]' : 'hover:bg-white/[0.03]')}
              onPointerDown={(e) => {
                useFilm.setState({ captionSel: e.shiftKey ? [...new Set([...sel, c.id])] : [c.id] })
                clock.pause()
                clock.seek(c.start)
              }}
            >
              <div className="flex items-center gap-2 pb-1 font-mono text-[10.5px] text-fg-3 tabular-nums">
                <span>{timecode(c.start, fps)}</span>
                <span>→</span>
                <span>{timecode(c.end, fps)}</span>
                {c.speaker && <span className="ml-auto truncate font-sans text-[11px] font-semibold text-accent">{c.speaker}</span>}
              </div>
              <textarea
                key={`${c.id}:${c.text}`}
                aria-label="Caption text"
                defaultValue={c.text}
                rows={Math.min(3, Math.max(1, Math.ceil(c.text.length / 38)))}
                onBlur={(e) => e.target.value !== c.text && void film.run([{ id: 'captions.setText', params: { caption: c.id, text: e.target.value } }], { quiet: true })}
                onKeyDown={(e) => e.stopPropagation()}
                className="w-full resize-none bg-transparent text-[12.5px] leading-snug text-fg outline-none"
              />
            </div>
          )
        })}
      </div>
      <CaptionStyle track={track} />
    </div>
  )
}

function CaptionStyle({ track }: { track: FilmCaptionTrack }): React.JSX.Element {
  const st = track.style
  const set = (p: Record<string, unknown>): void => void film.run([{ id: 'captions.setStyle', params: { track: track.id, ...p } }], { quiet: true })
  return (
    <div className="max-h-[45%] shrink-0 overflow-y-auto border-t border-line">
      <Group title="Track Style">
        <SliderRow label="Size" value={st.size ?? 54} min={10} max={200} step={1} decimals={0} onChange={() => undefined} onCommit={(v) => set({ size: v })} />
        <div className="flex items-center justify-between py-1.5">
          <span className="text-[11.5px] text-fg-2">Text colour</span>
          <ColorSwatch label="Caption text colour" value={(st.color ?? '#ffffff').slice(0, 7)} onChange={(c) => set({ color: c })} />
        </div>
        <div className="flex items-center justify-between py-1.5">
          <label className="flex items-center gap-2 text-[11.5px] text-fg-2">
            <Switch size="sm" checked={!!st.background} onChange={(v) => set({ background: v })} />
            Background
          </label>
          <ColorSwatch label="Caption background" value={(st.backgroundColor ?? '#000000').slice(0, 7)} onChange={(c) => set({ backgroundColor: `${c}bf` })} />
        </div>
        <SliderRow label="Outline" value={st.outline ?? 0} min={0} max={20} step={0.5} onChange={() => undefined} onCommit={(v) => set({ outline: v })} />
        <div className="flex items-center gap-2 py-1.5">
          <span className="flex-1 text-[11.5px] text-fg-2">Position</span>
          <Select
            size="sm"
            value={st.anchor ?? 'bottom'}
            onChange={(v) => set({ anchor: v })}
            options={[
              { value: 'top', label: 'Top' },
              { value: 'middle', label: 'Middle' },
              { value: 'bottom', label: 'Bottom' }
            ]}
            className="w-[96px]"
          />
          <Select
            size="sm"
            value={st.align ?? 'center'}
            onChange={(v) => set({ align: v })}
            options={[
              { value: 'left', label: 'Left' },
              { value: 'center', label: 'Center' },
              { value: 'right', label: 'Right' }
            ]}
            className="w-[96px]"
          />
        </div>
      </Group>
    </div>
  )
}

interface TranscriptWord {
  text: string
  start: number
  end: number
  speaker?: number
}

function Transcript(): React.JSX.Element {
  const timelineId = useFilm((s) => s.timelineId)
  const rev = useFilm((s) => s.doc?.rev ?? 0)
  const [data, setData] = useState<{ paragraphs?: { speaker?: string; start: number; words: TranscriptWord[] }[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [q, setQ] = useState('')
  useEffect(() => {
    if (!timelineId) return
    let live = true
    void invoke('film:run', timelineId, [{ id: 'transcript.inspect', params: {} }]).then((r) => live && !r.errors.length && setData((r.results[0] as typeof data) ?? null))
    return () => {
      live = false
    }
  }, [timelineId, rev])
  const paragraphs = data?.paragraphs ?? []
  const words = useMemo(() => paragraphs.flatMap((p) => p.words), [paragraphs])
  const transcribe = async (): Promise<void> => {
    setBusy(true)
    const r = await film.run([{ id: 'sequence.transcribe', params: { track: 'mix', language: 'auto' } }])
    setBusy(false)
    if (r && !r.errors.length) toast.success('Transcribed')
  }
  if (!words.length)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
        <EmptyState icon={<Sparkles />} title="No transcript" body="Transcribe the sequence's sound to edit by text and make captions from it." />
        <Button size="sm" variant="primary" loading={busy} onClick={() => void transcribe()}>
          Transcribe sequence
        </Button>
        {busy && (
          <span className="flex items-center gap-2 text-[11.5px] text-fg-3">
            <Loader size={14} /> Listening…
          </span>
        )}
      </div>
    )
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 p-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search transcript" aria-label="Search transcript" className="milled-field h-7.5 min-w-0 flex-1 rounded-lg px-2.5 text-[12px]" />
      </div>
      <div className="flex flex-wrap gap-1.5 px-2 pb-2">
        <Button size="sm" variant="secondary" onClick={() => void film.run([{ id: 'transcript.createCaptions', params: { maxChars: 42, lines: 2 } }])}>
          Create captions
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void film.run([{ id: 'transcript.removePauses', params: { minSeconds: 0.6, keepSeconds: 0.15 } }])}>
          Remove pauses
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void film.run([{ id: 'transcript.removeFillers', params: {} }])}>
          Remove fillers
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4 font-serif text-[13.5px] leading-relaxed">
        {paragraphs.map((p, i) => (
          <p key={i} className="mb-3">
            {p.speaker && <span className="label-caps mb-0.5 block text-accent">{p.speaker}</span>}
            {p.words.map((w, j) => {
              const hit = q && w.text.toLowerCase().includes(q.toLowerCase())
              return (
                <button key={j} onClick={() => (clock.pause(), clock.seek(w.start))} className={cn('rounded px-[1px] hover:bg-white/[0.08]', hit && 'bg-[color-mix(in_oklab,var(--accent)_35%,transparent)] text-fg')}>
                  {w.text}{' '}
                </button>
              )
            })}
          </p>
        ))}
      </div>
    </div>
  )
}
