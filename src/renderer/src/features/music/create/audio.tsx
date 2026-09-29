// + Audio: bring a song in — one of yours, or any song from outside (drop or upload a file, or record one) — and
// say what to do with it. Cover re-performs it: keep its melody (YuE2 transcribes the tune and sings the words to
// it) or its arrangement with a new sound (ACE-Step audio to audio), in a new style, with the same or new lyrics and
// optionally in one of your voices (+ Voice). Remix reimagines it, Extend continues it from a point, Sample builds a
// new song that grows out of a part of it.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, AudioLines, Check, Disc3, FastForward, Mic, Music2, Scissors, Shuffle, Square, Upload } from 'lucide-react'
import { musicModel, type MusicCreateInput, type Song } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { cn, formatDuration } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCollection, useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { SearchField, Textarea } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { Slider } from '@/components/ui/controls'
import { Badge, EmptyState } from '@/components/ui/misc'
import { DropZone, pickAndImport } from '@/components/media'
import { LiveWave, useRecorder } from '@/components/audio'
import { SectionPicker } from '../components/SectionPicker'
import { audibleEnd } from '../components/Waveform'
import { DEFAULT_STRENGTH, USE_LABEL } from '../engine/create'
import { anyCan, isInstalled, modelWith, useMusicRecipes, type CapKey } from '../engine/models'
import { songFromAsset, songSeconds } from '../engine/songs'
import { SongCover } from './inspo'

type AudioInput = NonNullable<MusicCreateInput['audio']>
type PickUse = 'cover' | 'remix' | 'extend' | 'sample'

const USES: { value: PickUse; icon: React.ReactNode; blurb: string; cap: CapKey }[] = [
  { value: 'cover', icon: <Disc3 />, blurb: 'Re-perform it: a new style, the same or new words, another voice.', cap: 'audioToAudio' },
  { value: 'remix', icon: <Shuffle />, blurb: 'Reimagine it — a new arrangement with the same feel.', cap: 'audioToAudio' },
  { value: 'extend', icon: <FastForward />, blurb: 'Keep it up to a point and continue from there.', cap: 'repaint' },
  { value: 'sample', icon: <Scissors />, blurb: 'A new song that opens with a part of it and grows from there.', cap: 'repaint' }
]

const isUse = (u: string | undefined): u is PickUse => u === 'cover' || u === 'remix' || u === 'extend' || u === 'sample'

/** What the + Audio dialog hands back: the audio, the song it is, and words pasted for an outside song. */
export type AudioPick = (v: AudioInput | undefined, song?: Song, lyrics?: string) => void

export function AudioDialog({ open, onClose, value, onPick, initialUse }: { open: boolean; onClose: () => void; value?: AudioInput; onPick: AudioPick; initialUse?: PickUse }): React.JSX.Element {
  const recipes = useMusicRecipes()
  const [song, setSong] = useState<Song | undefined>()
  const [use, setUse] = useState<PickUse>('cover')
  const [strength, setStrength] = useState(DEFAULT_STRENGTH.cover ?? 45)
  const [coverMode, setCoverMode] = useState<'full' | 'melody'>('full')
  const [range, setRange] = useState({ start: 0, end: 20 })
  const [pasted, setPasted] = useState('')
  const valueSong = useDoc('songs', value?.songId)
  useEffect(() => {
    if (!open) return
    setPasted('')
    if (value && valueSong) {
      setSong(valueSong)
      setUse(isUse(value.use) ? value.use : 'cover')
      setStrength(value.strength ?? DEFAULT_STRENGTH[value.use] ?? 45)
      setCoverMode(value.coverMode ?? 'full')
      setRange({ start: value.start ?? 0, end: value.end ?? Math.min(20, songSeconds(valueSong) || 20) })
    } else {
      setSong(undefined)
      setUse(initialUse ?? 'cover')
      setCoverMode('full')
      setStrength(DEFAULT_STRENGTH[initialUse ?? 'cover'] ?? 45)
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  const seconds = songSeconds(song)
  const knownLyrics = !!song?.lyrics?.trim() && !song.instrumental
  const choose = (s: Song): void => {
    setSong(s)
    const d = songSeconds(s)
    setRange(use === 'extend' ? { start: d ? Math.round(d * 10) / 10 : 0, end: d } : { start: 0, end: Math.min(20, d || 20) })
  }
  const pickUse = (u: PickUse): void => {
    setUse(u)
    setStrength(DEFAULT_STRENGTH[u] ?? 45)
    if (u === 'extend') {
      setRange({ start: seconds ? Math.round(seconds * 10) / 10 : 0, end: seconds })
      if (song?.assetId) void audibleEnd(song.assetId, seconds).then((t) => setRange({ start: t, end: seconds }))
    }
    else if (u === 'sample') setRange((r) => (r.end - r.start > 0.5 && r.end <= seconds ? r : { start: 0, end: Math.min(20, seconds || 20) }))
  }
  const confirm = (): void => {
    if (!song?.assetId) return
    const v: AudioInput = { assetId: song.assetId, songId: song.id, use }
    if (use === 'cover') {
      v.coverMode = coverMode
      if (coverMode === 'full') v.strength = strength
    }
    if (use === 'remix') v.strength = strength
    if (use === 'extend') v.start = range.start
    if (use === 'sample') Object.assign(v, { start: range.start, end: range.end })
    onPick(v, song, pasted.trim() || undefined)
    onClose()
  }
  const current = USES.find((u) => u.value === use)!
  const cap: CapKey = use === 'cover' && coverMode === 'melody' ? 'melodyCover' : current.cap
  const missing = !anyCan(cap)
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={song ? 'What should it do?' : 'Add audio'}
      description={song ? undefined : 'Cover, remix, extend or sample any song — yours, or one you bring in.'}
      width={640}
      footer={
        song ? (
          <>
            <Button variant="ghost" icon={<ArrowLeft className="size-3.5" />} className="mr-auto" onClick={() => setSong(undefined)}>
              Other audio
            </Button>
            {value && (
              <Button
                variant="ghost"
                onClick={() => {
                  onPick(undefined)
                  onClose()
                }}
              >
                Remove
              </Button>
            )}
            <Button variant="primary" onClick={confirm} disabled={use === 'cover' && coverMode === 'melody' && !knownLyrics && !pasted.trim()}>
              Use for {USE_LABEL[use]}
            </Button>
          </>
        ) : undefined
      }
    >
      <AnimatePresence mode="wait" initial={false}>
        {song ? (
          <motion.div key="use" initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 16 }} transition={{ duration: 0.25, ease }} className="flex flex-col gap-4 p-5 max-md:p-4">
            <div className="flex items-center gap-3">
              <SongCover song={song} className="size-11 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 truncate text-[13.5px] font-semibold">
                  {song.title}
                  {(song.kind === 'upload' || song.kind === 'recording') && <Badge className="uppercase">{song.kind}</Badge>}
                </div>
                <div className="truncate text-[11.5px] text-fg-3">{[formatDuration(seconds), song.style].filter(Boolean).join(' · ')}</div>
              </div>
            </div>
            <div className="grid grid-cols-4 gap-1.5 max-md:grid-cols-2">
              {USES.map((u) => {
                const on = use === u.value
                return (
                  <motion.button
                    key={u.value}
                    whileTap={{ scale: 0.97 }}
                    transition={spring}
                    onClick={() => pickUse(u.value)}
                    className={cn(
                      'relative flex flex-col items-center gap-1.5 rounded-xl border px-2 py-3 text-[12px] font-semibold transition-colors max-md:flex-row max-md:justify-center',
                      on ? 'border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] text-fg' : 'border-line bg-white/[0.03] text-fg-2 hover:bg-white/[0.06] hover:text-fg'
                    )}
                  >
                    <span className={cn('[&>svg]:size-4.5', on && 'text-accent')}>{u.icon}</span>
                    {USE_LABEL[u.value]}
                    {!anyCan(u.cap) && <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-warning" title={`Needs ${modelWith(u.cap)?.label ?? 'a model'}`} />}
                  </motion.button>
                )
              })}
            </div>
            <p className="-mt-1 text-[12px] text-fg-2">
              {current.blurb}
              {missing && <span className="text-warning"> Needs {modelWith(cap)?.label} — get it from the model picker.</span>}
            </p>
            {use === 'cover' && (
              <>
                <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
                  <CoverType
                    on={coverMode === 'full'}
                    onClick={() => setCoverMode('full')}
                    title="New sound, same arrangement"
                    body="Keeps its structure, timing and feel; the instruments, voice and style change."
                    model={musicModel('ace-step')!.label}
                    ready={isInstalled(musicModel('ace-step')!, recipes)}
                  />
                  <CoverType
                    on={coverMode === 'melody'}
                    onClick={() => setCoverMode('melody')}
                    title="Keep the melody"
                    body="Transcribes the tune and sings the words to it in a new style and arrangement."
                    model={musicModel('yue2')!.label}
                    ready={isInstalled(musicModel('yue2')!, recipes)}
                  />
                </div>
                {coverMode === 'full' && <Influence value={strength} onChange={setStrength} />}
                {knownLyrics ? (
                  <p className="rounded-xl border border-line bg-white/[0.03] px-3 py-2 text-[12px] leading-snug text-fg-2">Its lyrics go into the Lyrics box — keep them, or change them for new words. Add + Voice to have it sung by one of your voices.</p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    <span className="label-caps">Lyrics {coverMode === 'melody' ? '(needed to keep the melody)' : '(optional)'}</span>
                    <Textarea value={pasted} onChange={(e) => setPasted(e.target.value)} minRows={4} maxRows={10} placeholder={'Paste the song’s words to keep them — or write new ones.\nStitch can’t transcribe songs yet; leave empty for an instrumental cover.'} className="font-serif text-[13px] leading-[1.7]" />
                  </div>
                )}
              </>
            )}
            {use === 'remix' && <Influence value={strength} onChange={setStrength} />}
            {(use === 'extend' || use === 'sample') && song.assetId && seconds > 0 && (
              <SectionPicker assetId={song.assetId} duration={seconds} mode={use === 'extend' ? 'point' : 'range'} value={range} onChange={setRange} height={84} />
            )}
          </motion.div>
        ) : (
          <motion.div key="pick" initial={{ opacity: 0, x: -16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -16 }} transition={{ duration: 0.25, ease }}>
            <PickAudio onSong={choose} />
          </motion.div>
        )}
      </AnimatePresence>
    </Dialog>
  )
}

function CoverType({ on, onClick, title, body, model, ready }: { on: boolean; onClick: () => void; title: string; body: string; model: string; ready: boolean }): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.98 }}
      transition={spring}
      onClick={onClick}
      className={cn('flex flex-col items-start gap-1 rounded-xl border px-3 py-2.5 text-left transition-colors', on ? 'border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]' : 'border-line bg-white/[0.03] hover:bg-white/[0.06]')}
    >
      <span className="flex w-full items-center justify-between gap-2 text-[12.5px] font-semibold text-fg">
        {title}
        {on && <Check className="size-3.5 shrink-0 text-accent" />}
      </span>
      <span className="text-[11.5px] leading-snug text-fg-3">{body}</span>
      <span className={cn('mt-0.5 text-[10.5px] font-semibold tracking-wide uppercase', ready ? 'text-fg-3' : 'text-warning')}>{ready ? model : `${model} · not installed`}</span>
    </motion.button>
  )
}

function Influence({ value, onChange }: { value: number; onChange: (v: number) => void }): React.JSX.Element {
  return (
    <div className="rounded-xl border border-line bg-black/15 p-3">
      <div className="mb-2 flex items-center justify-between text-[12.5px]">
        <span className="font-medium">Audio influence</span>
        <span className="font-semibold tabular-nums">{value}%</span>
      </div>
      <Slider value={value} onChange={onChange} min={10} max={90} step={5} />
      <div className="mt-1.5 flex justify-between text-[10.5px] text-fg-3">
        <span>Freer — mostly your new style</span>
        <span>Closer to the original</span>
      </div>
    </div>
  )
}

function PickAudio({ onSong }: { onSong: (s: Song) => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState(false)
  const take = async (assets: Asset[]): Promise<void> => {
    const a = assets[0]
    if (!a) return
    setBusy(true)
    try {
      onSong(await songFromAsset(a))
    } catch (err) {
      toast.error('Couldn’t add that audio', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-3 p-4 max-md:p-3">
      <AnimatePresence mode="wait" initial={false}>
        {recording ? (
          <motion.div key="rec" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2, ease }}>
            <RecordAudio onSong={onSong} onCancel={() => setRecording(false)} />
          </motion.div>
        ) : (
          <motion.div key="drop" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2, ease }}>
            <DropZone kinds={['audio']} onAssets={(a) => void take(a)} className="rounded-2xl">
              <div className="flex items-center gap-3 rounded-2xl border border-dashed border-[color-mix(in_oklab,var(--accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--accent)_6%,transparent)] px-4 py-3.5 max-md:flex-wrap">
                <span className="grid size-10 shrink-0 place-items-center rounded-full bg-grad text-white shadow-[0_10px_30px_-10px_var(--accent)]">
                  <Upload className="size-4.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-semibold">Bring any song</div>
                  <div className="text-[11.5px] text-fg-3">
                    <span className="max-md:hidden">Drop an audio file here — </span>MP3, WAV, FLAC, OGG, M4A
                  </div>
                </div>
                <Button size="sm" variant="primary" loading={busy} icon={<Upload className="size-3.5" />} onClick={async () => void take(await pickAndImport('audio'))}>
                  Upload
                </Button>
                <Button size="sm" variant="secondary" icon={<Mic className="size-3.5" />} onClick={() => setRecording(true)}>
                  Record
                </Button>
              </div>
            </DropZone>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="label-caps flex items-center gap-1.5 px-1 pt-1">
        <Music2 className="size-3" /> Your songs
      </div>
      <SongList onSong={onSong} />
    </div>
  )
}

function SongList({ onSong }: { onSong: (s: Song) => void }): React.JSX.Element {
  const songs = useCollection('songs')
  const [q, setQ] = useState('')
  const t = q.trim().toLowerCase()
  const list = useMemo(() => songs.filter((s) => s.assetId && s.status === 'done' && !s.trashedAt && (!t || s.title.toLowerCase().includes(t) || s.style.toLowerCase().includes(t))), [songs, t])
  return (
    <>
      <SearchField value={q} onChange={setQ} placeholder="Search your songs" />
      <div className="max-h-[42vh] min-h-[200px] overflow-y-auto">
        {list.length ? (
          list.map((s) => (
            <button key={s.id} onClick={() => onSong(s)} className="flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-white/[0.06]">
              <SongCover song={s} className="size-10 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 truncate text-[12.5px] font-semibold text-fg">
                  {s.title}
                  {s.kind !== 'song' && <Badge className="uppercase">{s.kind}</Badge>}
                </span>
                <span className="block truncate text-[11px] text-fg-3">{[formatDuration(songSeconds(s)), s.style].filter(Boolean).join(' · ')}</span>
              </span>
            </button>
          ))
        ) : (
          <EmptyState className="py-8" icon={<AudioLines />} title={t ? 'Nothing matches' : 'No finished songs yet'} body={t ? undefined : 'Upload a song or record one above.'} />
        )}
      </div>
    </>
  )
}

function RecordAudio({ onSong, onCancel }: { onSong: (s: Song) => void; onCancel: () => void }): React.JSX.Element {
  const rec = useRecorder(240)
  const recording = rec.state !== 'idle'
  const stop = async (): Promise<void> => {
    const out = await rec.stop()
    if (!out) return
    if (out.duration < 2) return toast.error('That was very short', 'Record at least a few seconds.')
    try {
      const a = await invoke('assets:saveBytes', out.bytes, 'audio', 'wav', { source: 'imported', name: 'Recording', tags: ['music-recording'], duration: out.duration })
      onSong(await songFromAsset(a, { kind: 'recording', title: `Recording ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` }))
    } catch (err) {
      toast.error('Couldn’t save the recording', errorText(err))
    }
  }
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-line bg-white/[0.02] p-5 text-center">
      {recording ? (
        <>
          <LiveWave analyser={rec.analyser} bars={52} height={44} className="w-full max-w-md" />
          <div className="font-mono text-[14px] tabular-nums">{formatDuration(rec.elapsed)}</div>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => rec.cancel()}>
              Cancel
            </Button>
            <Button variant="primary" icon={<Square className="size-3 fill-current" />} loading={rec.state === 'processing'} onClick={() => void stop()}>
              Stop
            </Button>
          </div>
        </>
      ) : (
        <>
          <motion.button
            whileHover={{ scale: 1.05 }}
            whileTap={{ scale: 0.95 }}
            transition={spring}
            onClick={() => void rec.start()}
            className="grid size-14 place-items-center rounded-full bg-grad text-white shadow-[0_12px_36px_-10px_var(--accent)]"
            aria-label="Start recording"
          >
            <Mic className="size-5" />
          </motion.button>
          <div>
            <div className="text-[13.5px] font-semibold">Record a song or an idea</div>
            <div className="mt-0.5 max-w-sm text-[12px] text-fg-3">Sing it, hum a melody or play something — then cover, extend or sample it.</div>
          </div>
          {rec.error && <p className="text-[12px] text-danger">{rec.error}</p>}
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Back
          </Button>
        </>
      )}
    </div>
  )
}

/** Which song an attachment points to, for its line under the add bar. */
export function useAttachedSong(id: ID | undefined): Song | undefined {
  return useDoc('songs', id)
}
