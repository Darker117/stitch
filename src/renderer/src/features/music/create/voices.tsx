// + Voice: the singing voice a song is sung in (main converts the rendered vocals to it — `Song.voiceStage`). My Voices / Favorites, search, Create Voice
// (record with the mic or upload), and the user's Stitch characters that have a voice sample — picking one makes
// it a music voice. `CreateVoiceDialog` is also used by Library → Voices.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronRight, Download, Heart, Library, Mic, Play, Plus, Square, Upload, UserRound, ImagePlus, X } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { MusicVoice } from '@shared/music'
import type { Asset, Character, ID } from '@shared/types'
import { errorText, fileUrl, invoke, thumbUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { spring, stagger, rise } from '@/lib/motion'
import { db, useCollection, useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Input, SearchField } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { Segmented } from '@/components/ui/controls'
import { Badge, EmptyState } from '@/components/ui/misc'
import { AssetPicker, pickAndImport } from '@/components/media'
import { EqBars, LiveWave, playPreview, stopPreview, usePreviewKey, useRecorder, WavePlayer } from '@/components/audio'
import { formatBytes } from '@/lib/utils'
import { useToolsStatus } from '../engine/tools'

// A scalloped badge shape for voice art (mask).
const SCALLOP = (() => {
  const pts: string[] = []
  for (let i = 0; i <= 180; i++) {
    const t = (i / 180) * Math.PI * 2
    const r = 46 + 3.2 * Math.cos(t * 10)
    pts.push(`${(50 + r * Math.cos(t)).toFixed(2)},${(50 + r * Math.sin(t)).toFixed(2)}`)
  }
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><polygon points='${pts.join(' ')}' fill='black'/></svg>`
  return `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`
})()

/** The portrait of a character (for voice art). */
function portraitOf(c: Character): ID | undefined {
  return c.referenceAssetId ?? c.sheet.front ?? Object.values(c.sheet)[0]
}

export function VoiceArt({ voice, className }: { voice: Pick<MusicVoice, 'name' | 'imageAssetId' | 'id'>; className?: string }): React.JSX.Element {
  const img = useDoc('assets', voice.imageAssetId)
  const hue = [...voice.id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7)
  return (
    <div className={cn('relative aspect-square', className)} style={{ maskImage: SCALLOP, WebkitMaskImage: SCALLOP, maskSize: '100% 100%', WebkitMaskSize: '100% 100%' }}>
      {img ? (
        <img src={thumbUrl(img.path, 360)} alt="" className="size-full object-cover" draggable={false} />
      ) : (
        <div className="grid size-full place-items-center bg-grad" style={{ filter: `hue-rotate(${(hue % 80) - 40}deg)` }}>
          <span className="text-[22px] font-bold text-white/90">
            {voice.name
              .split(/\s+/)
              .map((w) => w[0])
              .join('')
              .slice(0, 2)
              .toUpperCase()}
          </span>
        </div>
      )}
    </div>
  )
}

function VoiceCard({ voice, selected, onPick }: { voice: MusicVoice; selected: boolean; onPick: () => void }): React.JSX.Element {
  const sample = useDoc('assets', voice.sampleAssetId)
  const playing = usePreviewKey() === `voice:${voice.id}`
  return (
    <motion.div variants={rise} className="group relative">
      <button onClick={onPick} className="flex w-full flex-col gap-2 rounded-2xl p-2 text-left transition-colors hover:bg-white/[0.05]">
        <div className="relative">
          <VoiceArt voice={voice} className={cn('w-full transition-transform duration-500 group-hover:scale-[1.03]', selected && 'scale-[0.96]')} />
          {selected && <motion.div layoutId="voice-sel" transition={spring} className="pointer-events-none absolute inset-[-4px] rounded-full ring-2 ring-[color-mix(in_oklab,var(--accent)_80%,transparent)]" />}
        </div>
        <div className="min-w-0 px-0.5">
          <div className="truncate text-[13px] font-semibold text-fg">{voice.name}</div>
          <div className="truncate text-[11.5px] text-fg-3">{voice.description || (voice.characterId ? 'Character voice' : voice.songId ? 'From a song' : 'Your voice')}</div>
        </div>
      </button>
      <div className="absolute top-3 right-3 flex flex-col gap-1.5 opacity-0 transition-opacity group-hover:opacity-100 max-md:opacity-100">
        <button
          aria-label={voice.favorite ? 'Unfavorite' : 'Favorite'}
          onClick={() => void db.patch('musicVoices', voice.id, { favorite: !voice.favorite, updatedAt: Date.now() })}
          className="grid size-8 place-items-center rounded-full bg-black/55 text-white backdrop-blur transition hover:bg-black/75"
        >
          <Heart className={cn('size-3.5', voice.favorite && 'fill-current text-accent')} />
        </button>
        {sample && (
          <button
            aria-label={playing ? 'Stop' : 'Play sample'}
            onClick={() => (playing ? stopPreview() : void playPreview(fileUrl(sample.path), `voice:${voice.id}`))}
            className="grid size-8 place-items-center rounded-full bg-black/55 text-white backdrop-blur transition hover:bg-black/75"
          >
            {playing ? <EqBars className="h-3" /> : <Play className="size-3.5 fill-current" />}
          </button>
        )}
      </div>
      {voice.favorite && <Heart className="pointer-events-none absolute top-4 left-4 size-3.5 fill-current text-accent drop-shadow group-hover:opacity-0" />}
    </motion.div>
  )
}

/** Turn a Stitch character with a voice sample into a music voice (reused when it exists). */
export async function voiceFromCharacter(c: Character): Promise<MusicVoice> {
  const existing = db.all('musicVoices').find((v) => v.characterId === c.id)
  if (existing) return existing
  const now = Date.now()
  const v: MusicVoice = { id: nanoid(10), name: c.name, description: c.voice?.design || 'Character voice', sampleAssetId: c.voice!.sampleAssetId!, imageAssetId: portraitOf(c), characterId: c.id, createdAt: now, updatedAt: now }
  await db.put('musicVoices', v)
  return v
}

export function VoicePicker({ open, onClose, value, onPick }: { open: boolean; onClose: () => void; value?: ID; onPick: (id: ID | undefined) => void }): React.JSX.Element {
  const voices = useCollection('musicVoices')
  const characters = useCollection('characters')
  const [tab, setTab] = useState<'mine' | 'fav'>('mine')
  const [q, setQ] = useState('')
  const [creating, setCreating] = useState(false)
  const t = q.trim().toLowerCase()
  const match = (s: string | undefined): boolean => !t || (s ?? '').toLowerCase().includes(t)
  const list = voices.filter((v) => (tab === 'fav' ? v.favorite : true) && (match(v.name) || match(v.description)))
  const linked = new Set(voices.map((v) => v.characterId).filter(Boolean))
  const cast = useMemo(() => characters.filter((c) => c.voice?.sampleAssetId && !linked.has(c.id) && match(c.name)), [characters, voices, t]) // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (id: ID | undefined): void => {
    onPick(id)
    onClose()
  }
  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && onClose()} title="Voice" width={540}>
        <div className="flex flex-col gap-3 p-4 max-md:p-3">
          <Segmented className="w-full [&>button]:flex-1 [&>button]:justify-center" value={tab} onChange={setTab} items={[{ value: 'mine', label: 'My Voices' }, { value: 'fav', label: 'Favorites' }]} />
          <SearchField value={q} onChange={setQ} placeholder="Search voices" />
          <p className="-mt-1 px-1 text-[11.5px] leading-snug text-fg-3">The song’s singing is turned into the voice you pick once it has rendered.</p>
          <VoiceToolCard />
          <motion.button
            whileHover={{ scale: 1.01 }}
            whileTap={{ scale: 0.99 }}
            transition={spring}
            onClick={() => setCreating(true)}
            className="group relative flex items-center gap-3 overflow-hidden rounded-2xl border border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[linear-gradient(100deg,color-mix(in_oklab,var(--accent-2)_24%,transparent),color-mix(in_oklab,var(--accent)_16%,transparent))] px-3.5 py-3 text-left shadow-[0_10px_30px_-18px_var(--accent)]"
          >
            <span className="grid size-10 shrink-0 place-items-center rounded-full border-2 border-white/80 text-white">
              <Plus className="size-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                Create Voice <Badge tone="accent">New</Badge>
              </span>
              <span className="block text-[12px] text-fg-2">Record or upload your voice</span>
            </span>
            <ChevronRight className="size-4 text-fg-2 transition-transform group-hover:translate-x-0.5" />
          </motion.button>
          <div className="max-h-[52vh] min-h-[200px] overflow-y-auto pr-1">
            {list.length ? (
              <motion.div variants={stagger()} initial="initial" animate="animate" className="grid grid-cols-2 gap-1 sm:grid-cols-3 max-md:grid-cols-2">
                {list.map((v) => (
                  <VoiceCard key={v.id} voice={v} selected={value === v.id} onPick={() => pick(v.id)} />
                ))}
              </motion.div>
            ) : (
              <EmptyState className="py-8" icon={<Mic />} title={tab === 'fav' ? 'No favorite voices' : t ? 'No voices match' : 'No voices yet'} body={tab === 'fav' ? 'Tap the heart on a voice to keep it here.' : 'Record yourself singing, upload a vocal, or use a character’s voice.'} />
            )}
            {tab === 'mine' && cast.length > 0 && (
              <div className="mt-3">
                <div className="label-caps mb-1.5 px-1">Your characters</div>
                <div className="grid grid-cols-2 gap-1.5 max-md:grid-cols-1">
                  {cast.map((c) => (
                    <CharacterVoiceRow
                      key={c.id}
                      character={c}
                      onPick={async () => {
                        try {
                          pick((await voiceFromCharacter(c)).id)
                        } catch (err) {
                          toast.error('Couldn’t use that voice', errorText(err))
                        }
                      }}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
          {value && (
            <Button variant="ghost" size="sm" className="self-start" icon={<X className="size-3.5" />} onClick={() => pick(undefined)}>
              No voice
            </Button>
          )}
        </div>
      </Dialog>
      <CreateVoiceDialog open={creating} onClose={() => setCreating(false)} onCreated={(v) => pick(v.id)} />
    </>
  )
}

function CharacterVoiceRow({ character, onPick }: { character: Character; onPick: () => void }): React.JSX.Element {
  const img = useDoc('assets', portraitOf(character))
  const sample = useDoc('assets', character.voice?.sampleAssetId)
  const playing = usePreviewKey() === `char:${character.id}`
  return (
    <div className="group flex items-center gap-2.5 rounded-xl border border-line bg-white/[0.03] p-1.5 pr-2 transition-colors hover:bg-white/[0.06]">
      <button onClick={onPick} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
        <span className="size-9 shrink-0 overflow-hidden rounded-full bg-grad-soft ring-1 ring-line">
          {img ? <img src={thumbUrl(img.path, 120)} alt="" className="size-full object-cover" /> : <UserRound className="m-2 size-5 text-fg-3" />}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[12.5px] font-semibold text-fg">{character.name}</span>
          <span className="block truncate text-[11px] text-fg-3">{character.voice?.design || 'Voice sample'}</span>
        </span>
      </button>
      {sample && (
        <button
          aria-label={playing ? 'Stop' : 'Play sample'}
          onClick={() => (playing ? stopPreview() : void playPreview(fileUrl(sample.path), `char:${character.id}`))}
          className="grid size-7 shrink-0 place-items-center rounded-full text-fg-2 transition hover:bg-white/10 hover:text-fg"
        >
          {playing ? <EqBars className="h-3" /> : <Play className="size-3 fill-current" />}
        </button>
      )}
    </div>
  )
}

/** Record or upload a singing voice → a MusicVoice (also Library → Voices). */
export function CreateVoiceDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated?: (voice: MusicVoice) => void }): React.JSX.Element {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [sample, setSample] = useState<Asset | undefined>()
  const [image, setImage] = useState<ID | undefined>()
  const [picker, setPicker] = useState<'audio' | 'image' | null>(null)
  const [saving, setSaving] = useState(false)
  const rec = useRecorder(90)
  const imageAsset = useDoc('assets', image)
  const recording = rec.state !== 'idle'
  const reset = (): void => {
    setName('')
    setDescription('')
    setSample(undefined)
    setImage(undefined)
    rec.cancel()
  }
  const close = (): void => {
    reset()
    onClose()
  }
  const stopRec = async (): Promise<void> => {
    const out = await rec.stop()
    if (!out) return
    if (out.duration < 3) return toast.error('That was very short', 'Sing or speak for at least 10 seconds.')
    try {
      const a = await invoke('assets:saveBytes', out.bytes, 'audio', 'wav', { source: 'imported', name: `${name.trim() || 'My voice'} (recording)`, tags: ['voice-sample', 'music-voice'], duration: out.duration })
      setSample(a)
    } catch (err) {
      toast.error('Couldn’t save the recording', errorText(err))
    }
  }
  const save = async (): Promise<void> => {
    if (!sample) return
    setSaving(true)
    try {
      const now = Date.now()
      const v: MusicVoice = { id: nanoid(10), name: name.trim() || 'My voice', description: description.trim() || undefined, sampleAssetId: sample.id, imageAssetId: image, createdAt: now, updatedAt: now }
      await db.put('musicVoices', v)
      toast.success('Voice created', v.name)
      onCreated?.(v)
      close()
    } catch (err) {
      toast.error('Couldn’t create the voice', errorText(err))
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(o) => !o && close()}
        title="Create Voice"
        description="Record or upload someone singing (or speaking) — 10–60 seconds, dry and clear works best."
        width={520}
        footer={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!sample || recording} loading={saving} onClick={() => void save()}>
              Create voice
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4 p-5 max-md:p-4">
          <div className="flex items-start gap-3.5">
            <button
              onClick={() => setPicker('image')}
              className="group relative size-20 shrink-0 overflow-hidden rounded-full border border-dashed border-line-strong bg-white/[0.03] text-fg-3 transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:text-fg-2"
              aria-label="Choose a picture"
            >
              {imageAsset ? <VoiceArt voice={{ id: 'new', name, imageAssetId: image }} className="size-full" /> : <ImagePlus className="m-auto size-5" />}
            </button>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Voice name" autoFocus />
              <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Describe it (optional) — warm alto, raspy, airy…" />
            </div>
          </div>
          <AnimatePresence mode="wait" initial={false}>
            {sample && !recording ? (
              <motion.div key="sample" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} className="rounded-2xl border border-line bg-white/[0.03] p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="label-caps">Sample</span>
                  <button onClick={() => setSample(undefined)} className="text-[11px] font-semibold tracking-wide text-accent uppercase hover:brightness-125">
                    Replace
                  </button>
                </div>
                <WavePlayer src={fileUrl(sample.path)} seed={sample.id} duration={sample.duration} bars={72} />
                {(sample.duration ?? 0) > 70 && <p className="mt-2 text-[11px] text-warning">Long samples are fine — the first minute or so is what counts most.</p>}
              </motion.div>
            ) : recording ? (
              <motion.div key="rec" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} className="flex flex-col items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--accent)_7%,transparent)] p-4">
                <LiveWave analyser={rec.analyser} bars={48} height={40} className="w-full" />
                <div className="font-mono text-[13px] text-fg tabular-nums">
                  0:{String(Math.floor(rec.elapsed)).padStart(2, '0')} <span className="text-fg-3">/ 1:30</span>
                </div>
                <p className="text-center text-[12px] text-fg-2">Sing a verse or a few lines you know — your natural voice, no music behind it.</p>
                <div className="flex gap-2">
                  <Button variant="ghost" size="sm" onClick={() => rec.cancel()}>
                    Cancel
                  </Button>
                  <Button variant="primary" size="sm" icon={<Square className="size-3 fill-current" />} loading={rec.state === 'processing'} onClick={() => void stopRec()}>
                    Stop
                  </Button>
                </div>
              </motion.div>
            ) : (
              <motion.div key="choose" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} className="grid grid-cols-3 gap-2 max-md:grid-cols-1">
                <SourceTile icon={<Mic />} title="Record" body="Sing into your mic" onClick={() => void rec.start()} primary />
                <SourceTile
                  icon={<Upload />}
                  title="Upload"
                  body="A vocal or a cappella"
                  onClick={async () => {
                    const [a] = await pickAndImport('audio', false, { tags: ['voice-sample', 'music-voice'] })
                    if (a) setSample(a)
                  }}
                />
                <SourceTile icon={<Library />} title="Library" body="Audio you have" onClick={() => setPicker('audio')} />
              </motion.div>
            )}
          </AnimatePresence>
          {rec.error && <p className="text-[12px] text-danger">{rec.error}</p>}
        </div>
      </Dialog>
      <AssetPicker
        open={!!picker}
        onClose={() => setPicker(null)}
        kinds={[picker === 'image' ? 'image' : 'audio']}
        title={picker === 'image' ? 'Choose a picture' : 'Choose a voice sample'}
        onPick={(list) => {
          const a = list[0]
          if (!a) return
          if (picker === 'image') setImage(a.id)
          else setSample(a)
        }}
      />
    </>
  )
}

function SourceTile({ icon, title, body, onClick, primary }: { icon: React.ReactNode; title: string; body: string; onClick: () => void; primary?: boolean }): React.JSX.Element {
  return (
    <motion.button
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.97 }}
      transition={spring}
      onClick={onClick}
      className={cn(
        'flex flex-col items-center gap-1.5 rounded-2xl border p-4 text-center transition-colors max-md:flex-row max-md:text-left',
        primary ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_9%,transparent)] hover:bg-[color-mix(in_oklab,var(--accent)_14%,transparent)]' : 'border-line bg-white/[0.03] hover:bg-white/[0.06]'
      )}
    >
      <span className={cn('grid size-10 place-items-center rounded-full [&>svg]:size-4.5', primary ? 'bg-grad text-white' : 'bg-white/[0.07] text-fg-2')}>{icon}</span>
      <span className="max-md:flex-1">
        <span className="block text-[13px] font-semibold text-fg">{title}</span>
        <span className="block text-[11.5px] text-fg-3">{body}</span>
      </span>
    </motion.button>
  )
}

/**
 * "Install voice tool": the singing voice conversion (Seed-VC) that sings songs in your voices after they render.
 * Shown until it's installed — in + Voice and Library → Voices (main's hint points here).
 */
export function VoiceToolCard({ className }: { className?: string }): React.JSX.Element | null {
  const { status, refresh } = useToolsStatus()
  const [busy, setBusy] = useState(false)
  if (!status || status.voice === 'ready') return null
  const installing = busy || status.voice === 'installing'
  const install = async (): Promise<void> => {
    setBusy(true)
    const poll = setInterval(refresh, 3000)
    try {
      await invoke('music:installTools', ['voice'])
      toast.success('Voice tool installed', 'New songs with + Voice are sung in your voices.')
    } catch (err) {
      toast.error('Couldn’t install the voice tool', errorText(err))
    } finally {
      clearInterval(poll)
      setBusy(false)
      refresh()
    }
  }
  return (
    <div className={cn('flex items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_7%,transparent)] p-3 max-md:flex-wrap', className)}>
      <Download className="size-4 shrink-0 text-accent" />
      <div className="min-w-0 flex-1 text-[12px] leading-snug text-fg-2">
        <div className="text-[12.5px] font-semibold text-fg">Singing voice tool</div>
        {installing ? 'Installing — you can keep working; it finishes in the background.' : `Sings songs in your voices after they render. One-time download${status.voiceBytes ? ` of about ${formatBytes(status.voiceBytes)}` : ''}; runs on your GPU.`}
      </div>
      <Button size="sm" variant="primary" loading={installing} icon={<Download className="size-3.5" />} onClick={() => void install()}>
        Install voice tool
      </Button>
    </div>
  )
}
