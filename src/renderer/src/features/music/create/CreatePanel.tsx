// The Create panel (Suno's left column): Simple | Advanced | Sounds | Radio and the model pill on top; + Audio /
// + Voice / + Image (Simple) or + Inspo (Advanced); the song description, or Lyrics / Styles / More Options / title /
// Save to; clear and Create at the bottom. Create runs `engine/create.ts createSongs` — two variations by default.
// Radio (`RadioForm.tsx`) starts an AI station instead: new songs made one ahead of what's playing.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Dices, ImageIcon, ListMusic, Music2, PenLine, Plus, Sparkles, Trash2, AudioLines } from 'lucide-react'
import { musicModel, type MusicCreateInput } from '@shared/music'
import { errorText, thumbUrl } from '@/lib/api'
import { useDefaultLlm } from '@/lib/llm'
import { useOffline } from '@/lib/offline'
import { cn, formatDuration, pluralize } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { Segmented } from '@/components/ui/controls'
import { Textarea } from '@/components/ui/input'
import { Menu, MenuItem, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { AssetPicker } from '@/components/media'
import { NeedsPc } from '@/components/offline'
import { EMPTY_DRAFT, useCreateDraft } from './draft'
import { AddBar, Attachment } from './parts'
import { GetModelButton, ModelPicker, SmartSwitch } from './ModelPicker'
import { LyricsCard } from './Lyrics'
import { StylesCard } from './Styles'
import { MoreOptionsCard } from './MoreOptions'
import { SoundsForm } from './Sounds'
import { TitleAndSaveTo } from './SaveTo'
import { AudioDialog } from './audio'
import { VoiceArt, VoicePicker } from './voices'
import { InspoPicker } from './inspo'
import { fmtTime } from '../components/Waveform'
import { checkCreate, createSongs, USE_LABEL } from '../engine/create'
import { coverModeOf, resolveModel, useMusicRecipes, type CapKey } from '../engine/models'
import { SONG_IDEAS } from '../engine/styles'
import { RadioFooter, RadioForm, runRadio, useRadioTab } from './RadioForm'
import { GlowRing } from '@/components/ui/misc'

type Mode = MusicCreateInput['mode']

export function CreatePanel(): React.JSX.Element {
  const mode = useCreateDraft((s) => s.draft.mode)
  const model = useCreateDraft((s) => s.draft.model)
  const set = useCreateDraft((s) => s.set)
  const focusTick = useCreateDraft((s) => s.focusTick)
  const offline = useOffline((s) => s.offline)
  const scroller = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  // A Remix / Edit action prefilled the form: bring it into view and glow.
  useEffect(() => {
    if (!focusTick) return
    // A prefilled form is what to look at, not the radio.
    useRadioTab.getState().set({ on: false })
    scroller.current?.scrollTo({ top: 0, behavior: 'smooth' })
    root.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [focusTick])
  const draft = useCreateDraft((s) => s.draft)
  const radio = useRadioTab((s) => s.on)
  const setRadio = useRadioTab((s) => s.set)
  const tab: Mode | 'radio' = radio ? 'radio' : mode
  return (
    <div
      ref={root}
      className="flex h-full min-h-0 flex-col"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault()
          void (radio ? runRadio() : runCreate())
        }
      }}
    >
      {/* The row is a container: in the 400–440 px column the four tabs, the switch and the pill didn't fit, and
          the pill slid under the songs' "Workspaces" button (which then took its clicks). Below 480 px the switch
          lives only in the model menu; below 420 px the tabs tighten and a long model name truncates. */}
      <header className="@container/create flex min-w-0 items-center gap-2 border-b border-line px-3 py-2.5 max-md:px-3">
        <Segmented<Mode | 'radio'>
          className="shrink-0 @max-[26rem]/create:[&>button]:px-2"
          value={tab}
          onChange={(m) => {
            if (m === 'radio') {
              setRadio({ on: true })
              if (musicModel(model)?.caps.songs === false) set({ model: 'auto' })
              return
            }
            setRadio({ on: false })
            const soundModel = musicModel(model)?.caps.songs === false
            set({ mode: m, model: m === 'sounds' ? (soundModel ? model : 'auto') : soundModel ? 'auto' : model })
          }}
          items={[
            { value: 'simple', label: 'Simple' },
            { value: 'advanced', label: 'Advanced' },
            { value: 'sounds', label: 'Sounds' },
            { value: 'radio', label: 'Radio' }
          ]}
        />
        <div className="min-w-0 flex-1" />
        <SmartSwitch className="@max-[30rem]/create:hidden" />
        <ModelPicker draft={draft} onChange={(m) => set({ model: m })} />
      </header>
      {offline ? (
        <NeedsPc className="flex-1" title="Music needs your PC" body="Songs render on your PC’s GPUs — reconnect to make music. Your library keeps playing on this phone." />
      ) : (
        <>
          <div ref={scroller} data-create-scroll className="min-h-0 flex-1 overflow-y-auto px-3 py-3 max-md:px-3">
            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={tab} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.22, ease }} className="space-y-3">
                {tab === 'simple' && <SimpleForm flash={focusTick} />}
                {tab === 'advanced' && <AdvancedForm flash={focusTick} />}
                {tab === 'sounds' && <SoundsForm flash={focusTick} />}
                {tab === 'radio' && <RadioForm />}
              </motion.div>
            </AnimatePresence>
          </div>
          {radio ? <RadioFooter /> : <CreateFooter />}
        </>
      )}
    </div>
  )
}

// ─── Create ──────────────────────────────────────────────────────────────────

async function runCreate(): Promise<void> {
  const st = useCreateDraft.getState()
  if (st.busy.create) return
  const check = checkCreate(st.draft)
  if (!check.ok) {
    if (check.reason) toast.info(check.reason)
    return
  }
  st.setBusy('create', true)
  try {
    const songs = await createSongs(st.draft)
    if (songs.length) {
      const sounds = st.draft.mode === 'sounds'
      toast.success(`${pluralize(songs.length, sounds ? 'sound' : 'song')} on the way`, songs[0].title && songs[0].title !== 'Untitled' ? songs[0].title : undefined)
    }
  } catch (err) {
    toast.error('Couldn’t create', errorText(err))
  } finally {
    useCreateDraft.getState().setBusy('create', false)
  }
}

function CreateFooter(): React.JSX.Element {
  const draft = useCreateDraft((s) => s.draft)
  const busy = useCreateDraft((s) => !!s.busy.create)
  const reset = useCreateDraft((s) => s.reset)
  const recipes = useMusicRecipes()
  useDefaultLlm()
  const runHere = useGen((s) => s.runHere)
  const check = useMemo(() => checkCreate(draft, recipes), [draft, recipes, runHere])
  const dirty = JSON.stringify({ ...draft, mode: undefined, model: undefined, workspaceId: undefined }) !== JSON.stringify({ ...EMPTY_DRAFT, mode: undefined, model: undefined, workspaceId: undefined })
  return (
    <div className="border-t border-line px-3 pt-2.5 pb-3 max-md:pb-[calc(var(--sab,0px)+12px)]">
      <AnimatePresence initial={false}>
        {check.notes.length > 0 && (
          <motion.p key="note" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden pb-2 text-[11.5px] leading-snug text-fg-3">
            {check.notes[0]}
          </motion.p>
        )}
      </AnimatePresence>
      <div className="flex items-center gap-2.5">
        <Tooltip content="Clear the form">
          <motion.button
            whileTap={{ scale: 0.9 }}
            transition={spring}
            aria-label="Clear the form"
            disabled={!dirty || busy}
            onClick={reset}
            className="clay-btn grid size-12 shrink-0 place-items-center rounded-full text-fg-2 hover:text-fg disabled:opacity-40"
          >
            <Trash2 className="size-4" />
          </motion.button>
        </Tooltip>
        {check.install ? (
          <GetModelButton model={check.resolved.model} />
        ) : (
          <Tooltip content={!check.ok ? check.reason : check.resolved.auto ? `${check.resolved.model.label} · Ctrl+Enter` : 'Ctrl+Enter'}>
            <motion.button
              whileTap={check.ok && !busy ? { scale: 0.975 } : undefined}
              transition={spring}
              disabled={!check.ok || busy}
              onClick={() => void runCreate()}
              className={cn(
                'relative flex h-12 flex-1 items-center justify-center gap-2 overflow-hidden rounded-full text-[14px] font-semibold',
                check.ok ? 'clay-accent bg-grad text-white' : 'clay text-fg-3'
              )}
            >
              {busy && <span className="shimmer absolute inset-0" />}
              <Music2 className="relative size-4" />
              <span className="relative">{busy ? (draft.mode === 'simple' ? 'Writing…' : 'Starting…') : 'Create'}</span>
            </motion.button>
          </Tooltip>
        )}
      </div>
    </div>
  )
}

// ─── Simple ──────────────────────────────────────────────────────────────────

function SimpleForm({ flash }: { flash: number }): React.JSX.Element {
  const draft = useCreateDraft((s) => s.draft)
  const set = useCreateDraft((s) => s.set)
  const [idea, setIdea] = useState(() => SONG_IDEAS[Math.floor(Math.random() * SONG_IDEAS.length)])
  const [glow, setGlow] = useState(false)
  useEffect(() => {
    if (!flash) return
    setGlow(true)
    const t = setTimeout(() => setGlow(false), 1800)
    return () => clearTimeout(t)
  }, [flash])
  const nextIdea = (): string => {
    const n = SONG_IDEAS.filter((x) => x !== idea)[Math.floor(Math.random() * (SONG_IDEAS.length - 1))]
    setIdea(n)
    return n
  }
  return (
    <>
      <Attachments mode="simple" />
      <div className={cn('milled-field rounded-2xl p-3', glow && 'glow-border')} data-active={glow ? 'true' : undefined}>
        {glow && <GlowRing />}
        <Textarea
          bare
          value={draft.description ?? ''}
          onChange={(e) => set({ description: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Tab' && !draft.description) {
              e.preventDefault()
              set({ description: idea })
            }
          }}
          minRows={6}
          maxRows={14}
          maxLength={500}
          placeholder={idea}
          className="text-[14px] leading-relaxed"
        />
        <div className="mt-2 flex items-center gap-2">
          <Menu
            align="start"
            side="top"
            trigger={
              <motion.button whileTap={{ scale: 0.9 }} transition={spring} aria-label="More" className="clay-btn grid size-9 place-items-center rounded-full text-fg-2 hover:text-fg">
                <Plus className="size-4" />
              </motion.button>
            }
          >
            <MenuItem icon={<Sparkles />} onSelect={() => set({ description: nextIdea() })} description="Fill in a song idea to start from">
              Surprise me
            </MenuItem>
            <MenuItem icon={<AudioLines />} onSelect={() => set({ instrumental: !draft.instrumental })} description={draft.instrumental ? 'Back to a sung song' : 'No vocals, no lyrics'}>
              {draft.instrumental ? 'Sung song' : 'Instrumental'}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              icon={<PenLine />}
              onSelect={() => set({ mode: 'advanced', style: draft.style || undefined })}
              description="Write the lyrics and styles yourself"
            >
              Advanced
            </MenuItem>
          </Menu>
          <button
            onClick={() => set({ instrumental: !draft.instrumental })}
            data-on={draft.instrumental ? 'true' : undefined}
            aria-pressed={!!draft.instrumental}
            className={cn('clay-btn h-8 rounded-full px-3 text-[12px] font-semibold max-md:h-9', draft.instrumental ? 'glow-accent' : 'text-fg-3 hover:text-fg-2')}
          >
            Instrumental
          </button>
          <div className="flex-1" />
          <span className="text-[10.5px] text-fg-3 tabular-nums">{draft.description ? `${draft.description.length}/500` : 'Tab for this idea'}</span>
          <Tooltip content="Another idea">
            <motion.button whileTap={{ scale: 0.88, rotate: 90 }} transition={spring} onClick={() => (draft.description ? set({ description: nextIdea() }) : nextIdea())} aria-label="Another idea" className="clay-ghost grid size-8 place-items-center rounded-full text-fg-3 hover:text-fg">
              <Dices className="size-4" />
            </motion.button>
          </Tooltip>
        </div>
      </div>
    </>
  )
}

// ─── Advanced ────────────────────────────────────────────────────────────────

function AdvancedForm({ flash }: { flash: number }): React.JSX.Element {
  return (
    <>
      <Attachments mode="advanced" />
      <LyricsCard flash={flash} />
      <StylesCard flash={flash} />
      <MoreOptionsCard />
      <TitleAndSaveTo />
    </>
  )
}

// ─── + Audio / + Voice / + Image / + Inspo ───────────────────────────────────

function Attachments({ mode }: { mode: 'simple' | 'advanced' }): React.JSX.Element {
  const draft = useCreateDraft((s) => s.draft)
  const set = useCreateDraft((s) => s.set)
  const recipes = useMusicRecipes()
  const [dialog, setDialog] = useState<'audio' | 'voice' | 'image' | 'inspo' | null>(null)
  const song = useDoc('songs', draft.audio?.songId)
  const withSong = useDoc('songs', draft.audio?.withSongId)
  const voice = useDoc('musicVoices', draft.voiceId)
  const image = useDoc('assets', draft.imageAssetId)
  const playlist = useDoc('playlists', draft.inspo?.playlistId)
  useCollection('songs')
  const resolved = resolveModel(draft, recipes)
  const lacks = (cap: CapKey): string | undefined => (!resolved.auto && resolved.lacks.includes(cap) ? `${resolved.model.label} can’t do this — switch to Auto` : undefined)
  const a = draft.audio
  const instrumental = !!draft.instrumental || (mode === 'advanced' && !draft.lyrics?.trim())
  const audioDetail = a
    ? [
        USE_LABEL[a.use],
        a.use === 'cover' ? (coverModeOf(draft) === 'melody' ? 'keeps the melody' : 'new sound, same arrangement') : '',
        a.use === 'extend' && a.start !== undefined ? `from ${fmtTime(a.start)}` : '',
        (a.use === 'sample' || a.use === 'replace') && a.start !== undefined ? `${fmtTime(a.start)}–${fmtTime(a.end ?? 0)}` : '',
        a.strength !== undefined && ((a.use === 'cover' && coverModeOf(draft) === 'full') || a.use === 'remix' || a.use === 'mashup') ? `${a.strength}% influence` : '',
        withSong ? `with ${withSong.title}` : ''
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  const audioCap: CapKey | undefined = !a ? undefined : a.use === 'cover' ? (coverModeOf(draft) === 'melody' ? 'melodyCover' : 'audioToAudio') : a.use === 'extend' || a.use === 'replace' || a.use === 'sample' ? 'repaint' : a.use === 'reference' ? undefined : 'audioToAudio'
  const inspoCount = (playlist?.songIds.length ?? 0) + (draft.inspo?.songIds?.length ?? 0)
  const third = mode === 'simple' ? { key: 'image', label: 'Image', onClick: () => setDialog('image'), attached: image?.name } : { key: 'inspo', label: 'Inspo', onClick: () => setDialog('inspo'), attached: draft.inspo ? (playlist?.name ?? pluralize(inspoCount, 'song')) : undefined }
  return (
    <>
      <AddBar
        items={[
          { key: 'audio', label: 'Audio', onClick: () => setDialog('audio'), attached: song?.title },
          { key: 'voice', label: 'Voice', onClick: () => setDialog('voice'), attached: voice?.name },
          third
        ]}
      />
      <AnimatePresence initial={false}>
        {a && (
          <Attachment
            key="audio"
            icon={song?.coverAssetId ? <CoverThumb id={song.coverAssetId} /> : <AudioLines />}
            title={song?.title ?? 'Audio'}
            detail={`${audioDetail}${song?.duration ? ` · ${formatDuration(song.duration)}` : ''}`}
            warn={audioCap && lacks(audioCap)}
            onOpen={() => setDialog('audio')}
            onRemove={() => set({ audio: undefined })}
          />
        )}
        {voice && (
          <Attachment
            key="voice"
            icon={<VoiceArt voice={voice} className="size-9" />}
            title={voice.name}
            detail="Sings it — the voice is applied after the render"
            warn={instrumental ? 'Instrumental — add lyrics for the voice to sing' : undefined}
            onOpen={() => setDialog('voice')}
            onRemove={() => set({ voiceId: undefined })}
          />
        )}
        {mode === 'simple' && image && (
          <Attachment key="image" icon={<img src={thumbUrl(image.path, 120)} alt="" className="size-full object-cover" />} title={image.name} detail="The song is written from this picture" onOpen={() => setDialog('image')} onRemove={() => set({ imageAssetId: undefined })} />
        )}
        {mode === 'advanced' && draft.inspo && (
          <Attachment key="inspo" icon={<ListMusic />} title={playlist?.name ?? 'Inspiration'} detail={`${pluralize(inspoCount, 'song')} guide the style`} onOpen={() => setDialog('inspo')} onRemove={() => set({ inspo: undefined })} />
        )}
      </AnimatePresence>
      <AudioDialog
        open={dialog === 'audio'}
        onClose={() => setDialog(null)}
        value={draft.audio}
        onPick={(v, s, pasted) => {
          const d = useCreateDraft.getState().draft
          const patch: Partial<MusicCreateInput> = { audio: v }
          // A cover re-performs the song: its words (known or pasted) and its name come along; lyrics and style are
          // edited in Advanced. Extend continues it there too (the new part's words go in Lyrics).
          if (v && (v.use === 'cover' || v.use === 'extend') && d.mode === 'simple') patch.mode = 'advanced'
          if (v?.use === 'cover' && s) {
            const words = s.lyrics && !s.instrumental ? s.lyrics : pasted
            if (words && !d.lyrics?.trim()) {
              useCreateDraft.getState().setLyrics(words)
              patch.instrumental = false
            }
            if (!d.title?.trim()) patch.title = s.title
          }
          set(patch)
        }}
      />
      <VoicePicker open={dialog === 'voice'} onClose={() => setDialog(null)} value={draft.voiceId} onPick={(id) => set({ voiceId: id })} />
      <InspoPicker open={dialog === 'inspo'} onClose={() => setDialog(null)} value={draft.inspo} onPick={(v) => set({ inspo: v })} />
      <AssetPicker open={dialog === 'image'} onClose={() => setDialog(null)} kinds={['image']} title="Write a song from a picture" onPick={(list) => list[0] && set({ imageAssetId: list[0].id })} />
    </>
  )
}

function CoverThumb({ id }: { id: string }): React.JSX.Element {
  const a = useDoc('assets', id)
  return a ? <img src={thumbUrl(a.path, 120)} alt="" className="size-full object-cover" /> : <ImageIcon />
}

