// Add Vocal (words sung over an instrumental), Add Instrumental (a new backing under a song's vocals — split first
// when it has no stems) and Voice (the song's vocals become a singing voice for new songs).
import { useEffect, useRef, useState } from 'react'
import { Mic, MicVocal, Piano, UserRound } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { MusicToolRun, MusicVoice } from '@shared/music'
import { errorText, invoke } from '@/lib/api'
import { db, useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { Slider } from '@/components/ui/controls'
import { useCreateDraft } from '../../create/draft'
import { Choice } from '../../create/parts'
import { VoiceArt, VoicePicker } from '../../create/voices'
import { loadSongPeaks } from '../../components/Waveform'
import { ensureVocals, useToolRun, vocalsStem } from '../tools'
import { anyCan, modelWith } from '../models'
import { loadAsset } from '../songs'
import { CountChoice, inputFrom, LyricsField, SongHeader, startRework, StyleField, type ActionDialogProps } from './common'
import { ToolProgress } from './stems'

function Strength({ label, value, onChange, left, right }: { label: string; value: number; onChange: (v: number) => void; left: string; right: string }): React.JSX.Element {
  return (
    <div className="milled rounded-xl p-3">
      <div className="mb-2 flex items-center justify-between text-[12.5px]">
        <span className="font-medium">{label}</span>
        <span className="font-semibold tabular-nums">{value}%</span>
      </div>
      <Slider value={value} min={10} max={95} step={5} onChange={onChange} />
      <div className="mt-1.5 flex justify-between text-[10.5px] text-fg-3">
        <span>{left}</span>
        <span>{right}</span>
      </div>
    </div>
  )
}

function Needs({ cap }: { cap: 'audioToAudio' }): React.JSX.Element | null {
  if (anyCan(cap)) return null
  return <p className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">This needs {modelWith(cap)?.label} — get it from the model picker in Create.</p>
}

export function AddVocalDialog({ open, song, onClose }: ActionDialogProps): React.JSX.Element {
  const [lyrics, setLyrics] = useState('')
  const [style, setStyle] = useState(song.style)
  const [gender, setGender] = useState<'male' | 'female' | undefined>()
  const [voiceId, setVoiceId] = useState<string | undefined>()
  const [keep, setKeep] = useState(20)
  const [count, setCount] = useState(2)
  const [picker, setPicker] = useState(false)
  const [busy, setBusy] = useState(false)
  const voice = useDoc('musicVoices', voiceId)
  useEffect(() => {
    if (!open) return
    setLyrics('')
    setStyle(song.style.replace(/,?\s*instrumental\b/gi, '').trim())
  }, [open, song.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const go = async (): Promise<void> => {
    if (!song.assetId) return
    setBusy(true)
    const ok = await startRework(
      inputFrom(song, { title: song.title.replace(/\s*[([]\s*(instrumental|inst\.?)\s*[)\]]\s*$/i, '') || song.title, lyrics, style, instrumental: false, vocalGender: gender, voiceId, count, audio: { assetId: song.assetId, songId: song.id, use: 'add-vocal', strength: keep } }),
      { op: 'add-vocal', parentIds: [song.id], coverAssetId: song.coverAssetId },
      'Vocals'
    )
    setBusy(false)
    if (ok) onClose()
  }
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(o) => !o && onClose()}
        title="Add Vocal"
        description="A singer joins this instrumental: the music is re-performed around the vocals — keep more of it with the slider, at the cost of less singing."
        width={720}
        footer={
          <>
            <div className="mr-auto">
              <CountChoice value={count} onChange={setCount} />
            </div>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" icon={<MicVocal className="size-3.5" />} loading={busy} disabled={!lyrics.trim()} onClick={() => void go()}>
              Add vocals
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4 p-5 max-md:p-4">
          <SongHeader song={song} />
          <Needs cap="audioToAudio" />
          <div className="grid grid-cols-[1.4fr_1fr] gap-3 max-md:grid-cols-1">
            <LyricsField value={lyrics} onChange={setLyrics} song={song} placeholder={'[Verse]\n…\n\n[Chorus]\n…'} minRows={9} />
            <div className="flex flex-col gap-3">
              <StyleField value={style} onChange={setStyle} label="Style (add the vocal you want)" />
              <div className="flex items-center justify-between milled rounded-xl px-3 py-1.5">
                <span className="text-[12.5px] font-medium">Singer</span>
                <Choice value={gender} onChange={setGender} clearable options={[{ value: 'male', label: 'Male' }, { value: 'female', label: 'Female' }]} />
              </div>
              <button onClick={() => setPicker(true)} className="flex items-center gap-2.5 milled rounded-xl p-1.5 pr-3 text-left transition-colors hover:bg-white/[0.05]">
                {voice ? <VoiceArt voice={voice} className="size-9" /> : <span className="grid size-9 place-items-center milled rounded-full text-fg-3"><UserRound className="size-4" /></span>}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium">{voice?.name ?? 'Any voice'}</span>
                  <span className="block text-[11px] text-fg-3">{voice ? 'Sings in this voice' : 'Pick one of your voices (optional)'}</span>
                </span>
              </button>
              <Strength label="Keep the instrumental" value={keep} onChange={setKeep} left="Room for the singer" right="Backing untouched (little singing)" />
            </div>
          </div>
        </div>
      </Dialog>
      <VoicePicker open={picker} onClose={() => setPicker(false)} value={voiceId} onPick={setVoiceId} />
    </>
  )
}

/**
 * Work a dialog started that Cancel (or closing it) calls off: the vocal split it's waiting for stops, and nothing it
 * would have done after (renders, a saved voice) happens. `token()` when it starts, `alive(t)` after each wait.
 */
function useCallOff(runId: string | undefined): { token: () => number; alive: (t: number) => boolean; callOff: () => void } {
  const gen = useRef(0)
  return {
    token: () => gen.current,
    alive: (t) => t === gen.current,
    callOff: () => {
      gen.current++
      if (runId) void invoke('music:cancelTool', runId).catch(() => {})
    }
  }
}

export function AddInstrumentalDialog({ open, song, onClose }: ActionDialogProps): React.JSX.Element {
  const [style, setStyle] = useState('')
  const [keep, setKeep] = useState(30)
  const [count, setCount] = useState(2)
  const [busy, setBusy] = useState(false)
  const [runId, setRunId] = useState<string>()
  const run = useToolRun(runId)
  const stem = vocalsStem(song)
  const { token, alive, callOff } = useCallOff(run && !run.finishedAt ? runId : undefined)
  const cancel = (): void => {
    callOff()
    onClose()
  }
  useEffect(() => {
    if (!open) return
    setStyle('')
    setRunId(undefined)
  }, [open, song.id])
  const go = async (): Promise<void> => {
    const t = token()
    setBusy(true)
    try {
      const vocals = await ensureVocals(song, (r: MusicToolRun) => setRunId(r.id))
      if (!alive(t)) return
      const ok = await startRework(
        inputFrom(song, { style: style.trim() || song.style, lyrics: song.lyrics ?? '', instrumental: false, count, audio: { assetId: vocals.assetId, songId: song.id, use: 'add-instrumental', strength: keep } }),
        { op: 'add-instrumental', parentIds: [song.id], coverAssetId: song.coverAssetId, normalize: true },
        'New backing'
      )
      if (ok) onClose()
    } catch (err) {
      if (alive(t)) toast.error('Couldn’t get the vocals', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && cancel()}
      title="Add Instrumental"
      description="Keeps the singing and writes a new backing under it."
      width={600}
      footer={
        <>
          <div className="mr-auto">
            <CountChoice value={count} onChange={setCount} />
          </div>
          <Button variant="ghost" onClick={cancel}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Piano className="size-3.5" />} loading={busy} onClick={() => void go()}>
            {stem ? 'Make the backing' : 'Split vocals & make it'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song} />
        <Needs cap="audioToAudio" />
        {!stem && !run && <p className="milled rounded-xl px-3 py-2.5 text-[12px] leading-snug text-fg-2">First Stitch takes the vocals out of the song (2-stem split — installs the stem tool the first time), then renders the new music around them.</p>}
        {run && <ToolProgress run={run} />}
        <StyleField value={style} onChange={setStyle} label="New backing" placeholder={`e.g. acoustic guitar and soft strings — empty keeps “${song.style.slice(0, 60)}”`} />
        <Strength label="Follow the vocals" value={keep} onChange={setKeep} left="Loose" right="Tight" />
      </div>
    </Dialog>
  )
}

/** The loudest `len`-second window of an audio asset (by its peaks). */
async function bestWindow(assetId: string, total: number, len: number): Promise<{ start: number; end: number }> {
  if (total <= len + 1) return { start: 0, end: total }
  const points = 400
  const peaks = await loadSongPeaks(assetId, points).catch(() => null)
  if (!peaks) return { start: Math.max(0, total * 0.25), end: Math.min(total, total * 0.25 + len) }
  const w = Math.max(1, Math.round((len / total) * points))
  let sum = peaks.slice(0, w).reduce((a, b) => a + b, 0)
  let best = sum
  let at = 0
  for (let i = w; i < peaks.length; i++) {
    sum += peaks[i] - peaks[i - w]
    if (sum > best) [best, at] = [sum, i - w + 1]
  }
  const start = (at / points) * total
  return { start: Math.round(start * 10) / 10, end: Math.round(Math.min(total, start + len) * 10) / 10 }
}

/** Sing in a voice…: one of your voices sings the song's vocals (+ Voice after the fact; the music stays as it is). */
export function SingInVoiceDialog({ open, song, onClose }: ActionDialogProps): React.JSX.Element {
  return (
    <VoicePicker
      open={open}
      onClose={onClose}
      value={song.voiceId}
      onPick={(voiceId) => {
        onClose()
        if (!voiceId) return
        const voice = db.get('musicVoices', voiceId)
        invoke('music:applyVoice', song.id, { voiceId })
          .then(() => toast.success('Putting the voice on', `${song.title} is sung in ${voice?.name ?? 'that voice'} once its vocals are converted — the song changes over by itself.`))
          .catch((err) => toast.error('Couldn’t put the voice on', errorText(err)))
      }}
    />
  )
}

export function MakeVoiceDialog({ open, song, onClose }: ActionDialogProps): React.JSX.Element {
  const [name, setName] = useState(`${song.title} voice`)
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [runId, setRunId] = useState<string>()
  const run = useToolRun(runId)
  const stem = vocalsStem(song)
  useEffect(() => {
    if (!open) return
    setName(`${song.title} voice`)
    setDescription(/vocals?/i.test(song.style) ? (song.style.split(',').find((t) => /vocal/i.test(t))?.trim() ?? '') : '')
    setRunId(undefined)
  }, [open, song.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const { token, alive, callOff } = useCallOff(run && !run.finishedAt ? runId : undefined)
  const cancel = (): void => {
    callOff()
    onClose()
  }
  const go = async (use: boolean): Promise<void> => {
    const t = token()
    setBusy(true)
    try {
      const vocals = await ensureVocals(song, (r) => setRunId(r.id))
      if (!alive(t)) return
      const asset = await loadAsset(vocals.assetId)
      const total = asset?.duration ?? song.duration ?? 0
      const win = await bestWindow(vocals.assetId, total, 30)
      if (!alive(t)) return
      const clip = total > 32 ? await invoke('music:edit', { op: 'crop', assetId: vocals.assetId, start: win.start, end: win.end }, { name: `${song.title} — voice sample`, songId: song.id }) : asset
      if (!clip) throw new Error('The vocals are missing')
      if (!alive(t)) return
      const now = Date.now()
      const v: MusicVoice = { id: nanoid(10), name: name.trim() || `${song.title} voice`, description: description.trim() || undefined, sampleAssetId: clip.id, imageAssetId: song.coverAssetId, songId: song.id, createdAt: now, updatedAt: now }
      await db.put('musicVoices', v)
      if (use) useCreateDraft.getState().set({ voiceId: v.id, mode: useCreateDraft.getState().draft.mode === 'sounds' ? 'advanced' : useCreateDraft.getState().draft.mode })
      toast.success('Voice created', use ? `${v.name} — it’s on the Create form.` : v.name)
      onClose()
    } catch (err) {
      if (alive(t)) toast.error('Couldn’t make the voice', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && cancel()}
      title="Voice from this song"
      description="Takes the singing out of this song and keeps its clearest 30 seconds as a voice for new songs."
      width={520}
      footer={
        <>
          <Button variant="ghost" onClick={cancel}>
            Cancel
          </Button>
          <Button variant="secondary" loading={busy} onClick={() => void go(false)}>
            Save voice
          </Button>
          <Button variant="primary" icon={<Mic className="size-3.5" />} loading={busy} onClick={() => void go(true)}>
            Save & use it
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-4">
        <SongHeader song={song} />
        <div className="flex flex-col gap-2">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Voice name" />
          <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Describe it (optional) — breathy female vocals…" />
        </div>
        {!stem && !run && <p className="text-[12px] leading-snug text-fg-3">The song is split into vocals + instrumental first (installs the stem tool the first time).</p>}
        {run && <ToolProgress run={run} />}
      </div>
    </Dialog>
  )
}
