// Suno's song menus — Remix ▸ (Cover, Reuse Prompt, Mashup, Sample, Use as Inspiration, Voice) and Edit ▸ (Extend,
// Crop, Remove Section, Reverse, Adjust Speed, Fades, Add Vocal / Instrumental, Replace Section, Stems / MIDI,
// Remaster, Open in Studio / Editor) plus Cover art. The library builds its menus from SONG_ACTIONS and calls
// runSongAction; SongActionHost (mounted once in the studio) hosts the dialogs. Every result is a new song in the
// same workspace (op + parentIds); quick edits finish at once, AI ones render like Create.
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import {
  AudioWaveform,
  Blend,
  Crop,
  Disc3,
  FastForward,
  Gauge,
  ImagePlus,
  KeyboardMusic,
  Layers,
  Lightbulb,
  Mic,
  MicVocal,
  Piano,
  Replace,
  Rewind,
  RotateCcw,
  RotateCw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  TrendingDown,
  TrendingUp,
  UserRound,
  type LucideIcon
} from 'lucide-react'
import type { Song } from '@shared/music'
import { isOffline, NEEDS_PC } from '@/lib/offline'
import { toast } from '@/stores/toast'
import type { SongAction, SongActionInfo } from '../contract'
import { useCreateDraft } from '../create/draft'
import { anyCan, modelWith, type CapKey } from './models'
import { editSong, inputOf } from './songs'
import { vocalsStem } from './tools'
import { DEFAULT_STRENGTH, retrySong } from './create'
import { errorText } from '@/lib/api'
import { closeAction, openAction, openEditor, useActionHost, useSong } from './dialogs/common'
import { RangeDialog } from './dialogs/range'
import { ExtendDialog } from './dialogs/extend'
import { FadeDialog, RemasterDialog, SpeedDialog } from './dialogs/simple'
import { AddInstrumentalDialog, AddVocalDialog, MakeVoiceDialog, SingInVoiceDialog } from './dialogs/vocals'
import { MashupDialog } from './dialogs/mashup'
import { StemsDialog } from './dialogs/stems'
import { CoverArtDialog } from './dialogs/cover-art'
import { SongEditor } from './dialogs/editor'
import { openInStudio, setNavigate } from './dialogs/nav'

export const SONG_ACTIONS: SongActionInfo[] = [
  // Remix ▸
  { id: 'cover', label: 'Cover', group: 'remix', icon: 'Disc3', hint: 'Re-perform it: a new style, new words or another voice' },
  { id: 'reuse-prompt', label: 'Reuse Prompt', group: 'remix', icon: 'RotateCcw', hint: 'Put its lyrics, style and settings back in Create' },
  { id: 'mashup', label: 'Mashup', group: 'remix', icon: 'Blend', hint: 'Blend it with another of your songs' },
  { id: 'sample', label: 'Sample this song', group: 'remix', icon: 'AudioWaveform', hint: 'Build a new song around a part of it' },
  { id: 'use-as-inspiration', label: 'Use as Inspiration', group: 'remix', icon: 'Lightbulb', hint: 'Let its sound shape your next song' },
  { id: 'make-voice', label: 'Voice', group: 'remix', icon: 'Mic', hint: 'Make a singing voice from its vocals' },
  { id: 'sing-in-voice', label: 'Sing in a voice…', group: 'remix', icon: 'UserRound', hint: 'Its vocals sung again in one of your voices (the music stays)' },
  // Edit ▸
  { id: 'extend', label: 'Extend', group: 'edit', icon: 'FastForward', hint: 'Continue it from any point' },
  { id: 'crop', label: 'Crop', group: 'edit', icon: 'Crop', hint: 'Keep just a part of it' },
  { id: 'remove-section', label: 'Remove Section', group: 'edit', icon: 'Scissors', hint: 'Cut a part out' },
  { id: 'reverse', label: 'Reverse', group: 'edit', icon: 'Rewind', hint: 'Play it backwards' },
  { id: 'adjust-speed', label: 'Adjust Speed', group: 'edit', icon: 'Gauge', hint: 'Faster or slower, with or without the pitch' },
  { id: 'fade-in', label: 'Fade In', group: 'edit', icon: 'TrendingUp', hint: 'Fade the start in' },
  { id: 'fade-out', label: 'Fade Out', group: 'edit', icon: 'TrendingDown', hint: 'Fade the end out' },
  { id: 'add-vocal', label: 'Add Vocal', group: 'edit', icon: 'MicVocal', hint: 'Lyrics sung over an instrumental' },
  { id: 'add-instrumental', label: 'Add Instrumental', group: 'edit', icon: 'Piano', hint: 'A new backing under its vocals' },
  { id: 'replace-section', label: 'Replace Section', group: 'edit', icon: 'Replace', hint: 'Regenerate a part with new words' },
  { id: 'get-stems', label: 'Get Stems', group: 'edit', icon: 'Layers', hint: 'Split it into vocals, drums, bass and more' },
  { id: 'get-midi', label: 'Get MIDI', group: 'edit', icon: 'KeyboardMusic', hint: 'Transcribe its notes to a MIDI file' },
  { id: 'remaster', label: 'Remaster', group: 'edit', icon: 'Sparkles', hint: 'A cleaner, fuller render at the same length' },
  { id: 'open-in-studio', label: 'Open in Studio', group: 'edit', icon: 'SlidersHorizontal', hint: 'Edit it in the multitrack studio' },
  { id: 'open-in-editor', label: 'Open in Editor', group: 'edit', icon: 'SquarePen', hint: 'Waveform editor: crop, fade, replace, extend' },
  // Manage ▸
  { id: 'cover-art', label: 'Artwork', group: 'manage', icon: 'ImagePlus', hint: 'Paint, pick or upload its artwork' },
  { id: 'try-again', label: 'Try again', group: 'manage', icon: 'RotateCw', hint: 'Make it again with the same settings' }
]

const ICONS: Record<string, LucideIcon> = {
  Disc3, RotateCcw, RotateCw, Blend, AudioWaveform, Lightbulb, Mic, UserRound, FastForward, Crop, Scissors, Rewind, Gauge, TrendingUp, TrendingDown, MicVocal, Piano, Replace, Layers, KeyboardMusic, Sparkles, SlidersHorizontal, SquarePen, ImagePlus
}

/** The icon of an action (menus can render `<SongActionIcon id=… />` instead of mapping names). */
export function SongActionIcon({ id, className = 'size-3.5' }: { id: SongAction; className?: string }): React.JSX.Element | null {
  const name = SONG_ACTIONS.find((a) => a.id === id)?.icon
  const I = name ? ICONS[name] : undefined
  return I ? <I className={className} /> : null
}

/** What each AI action needs from a music model. */
const NEEDS: Partial<Record<SongAction, CapKey>> = {
  cover: 'audioToAudio',
  mashup: 'audioToAudio',
  sample: 'repaint',
  extend: 'repaint',
  'replace-section': 'repaint',
  'add-vocal': 'audioToAudio',
  'add-instrumental': 'audioToAudio',
  remaster: 'audioToAudio'
}

/** Runs in main (ffmpeg, the tools, renders): not while the phone is offline. */
const LOCAL_OK = new Set<SongAction>(['reuse-prompt', 'use-as-inspiration'])

/** Whether an action can run on this song (e.g. no stems for a sound), and why not. */
export function songActionState(action: SongAction, song: Song): { enabled: boolean; reason?: string } {
  const no = (reason: string): { enabled: false; reason: string } => ({ enabled: false, reason })
  if (song.trashedAt && action !== 'reuse-prompt') return no('It’s in the trash')
  if (!LOCAL_OK.has(action) && isOffline()) return no(NEEDS_PC)
  const has = song.status === 'done' && !!song.assetId
  if (action === 'reuse-prompt') return song.input || song.style || song.lyrics || song.description ? { enabled: true } : no('Nothing to reuse — it was uploaded')
  if (action === 'cover-art') return { enabled: true }
  if (action === 'try-again') return song.status === 'error' ? (song.params || song.input ? { enabled: true } : no('There’s nothing to make it from')) : no('Only for songs that didn’t render')
  if (!has) return no(song.status === 'error' ? 'It didn’t render — nothing to work with' : 'Still rendering')
  const sound = song.kind === 'sound'
  const vocals = !song.instrumental && (song.kind === 'song' || song.kind === 'upload' || song.kind === 'recording' || song.kind === 'studio' || (song.kind === 'stem' && /vocal/i.test(song.title)))
  switch (action) {
    case 'cover':
    case 'mashup':
    case 'replace-section':
    case 'add-instrumental':
      if (sound) return no('Not for sounds')
      if (action === 'add-instrumental' && song.instrumental) return no('It’s instrumental — use Add Vocal')
      break
    case 'extend':
      if (sound && song.sound?.type === 'one-shot') return no('Not for one-shots')
      break
    case 'make-voice':
    case 'sing-in-voice':
      if (sound) return no('Not for sounds')
      if (song.instrumental) return no(action === 'make-voice' ? 'It’s instrumental — no voice to take' : 'It’s instrumental — no vocals to sing')
      if (action === 'sing-in-voice' && (song.voiceStage === 'pending' || song.voiceStage === 'running')) return no('A voice is being put on it right now')
      break
    case 'add-vocal':
      if (vocals && song.kind === 'song') return no('It already has vocals — try Replace Section or Cover')
      break
    case 'get-stems':
      if (song.kind === 'stem') return no('It’s a stem already')
      break
  }
  const cap = NEEDS[action]
  if (cap && !anyCan(cap)) return { enabled: true, reason: `Needs ${modelWith(cap)?.label ?? 'a music model'} — get it in Create’s model picker` }
  if (action === 'add-instrumental' && !vocalsStem(song)) return { enabled: true, reason: 'Splits out the vocals first' }
  return { enabled: true }
}

/** Run a Remix / Edit action: opens its dialog or the Create panel pre-filled, or starts the edit. */
export async function runSongAction(action: SongAction, song: Song): Promise<void> {
  const state = songActionState(action, song)
  if (!state.enabled) {
    toast.info(state.reason ?? 'Not available for this song')
    return
  }
  const draft = useCreateDraft.getState()
  switch (action) {
    case 'cover':
      draft.prefill({
        mode: 'advanced',
        model: 'auto',
        title: song.title,
        lyrics: song.instrumental ? '' : (song.lyrics ?? ''),
        instrumental: song.instrumental,
        style: song.style,
        excludeStyles: song.excludeStyles,
        workspaceId: song.workspaceId,
        audio: { assetId: song.assetId!, songId: song.id, use: 'cover', coverMode: 'full', strength: DEFAULT_STRENGTH.cover }
      })
      toast.info('Cover', 'Pick a new style — new words or a voice too, if you like — then Create.')
      return
    case 'reuse-prompt':
      draft.prefill({ ...inputOf(song), audio: song.input?.audio })
      return
    case 'use-as-inspiration': {
      const cur = draft.draft.inspo
      const ids = [...new Set([...(cur?.songIds ?? []), song.id])]
      draft.prefill({ ...draft.draft, mode: 'advanced', inspo: { playlistId: cur?.playlistId, songIds: ids } })
      toast.info('Added to Inspo', `${song.title} will shape your next song.`)
      return
    }
    case 'reverse':
      await editSong(song, { op: 'reverse', assetId: song.assetId! }, 'reverse')
      return
    case 'open-in-studio':
      await openInStudio(song.id)
      return
    case 'open-in-editor':
      openEditor(song.id)
      return
    case 'try-again':
      await retrySong(song.id)
        .then(() => toast.info('Trying again', `${song.title} is on its way.`))
        .catch((err) => toast.error('Couldn’t try again', errorText(err)))
      return
    default:
      openAction(action, song.id)
  }
}

/** Mount once inside the music studio: hosts the action dialogs (section pickers, speed, stems…). */
export function SongActionHost(): React.JSX.Element | null {
  const { open, visible, editor } = useActionHost()
  const song = useSong(open?.songId)
  // The editor keeps its song while it animates out.
  const [lastEditor, setLastEditor] = useState(editor)
  useEffect(() => {
    if (editor) setLastEditor(editor)
  }, [editor])
  const editorSong = useSong(editor ?? lastEditor ?? undefined)
  const navigate = useNavigate()
  useEffect(() => {
    setNavigate(navigate)
    return () => setNavigate(null)
  }, [navigate])
  const props = song && open ? { open: visible, song, onClose: closeAction, range: open.range, at: open.at } : undefined
  return (
    <>
      {editorSong && <SongEditor open={!!editor} song={editorSong} onClose={() => openEditor(null)} />}
      {props && open && (
        <ActionDialog key={open.key} action={open.action} {...props} />
      )}
    </>
  )
}

function ActionDialog({ action, ...p }: { action: SongAction } & React.ComponentProps<typeof ExtendDialog>): React.JSX.Element | null {
  switch (action) {
    case 'crop':
    case 'remove-section':
    case 'replace-section':
    case 'sample':
      return <RangeDialog {...p} action={action} />
    case 'extend':
      return <ExtendDialog {...p} />
    case 'adjust-speed':
      return <SpeedDialog {...p} />
    case 'fade-in':
    case 'fade-out':
      return <FadeDialog {...p} kind={action} />
    case 'remaster':
      return <RemasterDialog {...p} />
    case 'add-vocal':
      return <AddVocalDialog {...p} />
    case 'add-instrumental':
      return <AddInstrumentalDialog {...p} />
    case 'make-voice':
      return <MakeVoiceDialog {...p} />
    case 'sing-in-voice':
      return <SingInVoiceDialog {...p} />
    case 'mashup':
      return <MashupDialog {...p} />
    case 'get-stems':
      return <StemsDialog {...p} tool="stems" />
    case 'get-midi':
      return <StemsDialog {...p} tool="midi" />
    case 'cover-art':
      return <CoverArtDialog {...p} />
    default:
      return null
  }
}

// Dev: capture scripts open actions (STITCH_DEBUG_JS).
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__musicActions = { run: runSongAction, open: openAction, editor: openEditor, state: songActionState }
