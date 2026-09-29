// Shared bits of the Remix / Edit dialogs: the host state (which dialog is open, for which song), the song header,
// and lyrics / style fields with AI help.
import { useState } from 'react'
import { create } from 'zustand'
import { Sparkles } from 'lucide-react'
import type { MusicCreateInput, Song } from '@shared/music'
import type { ID } from '@shared/types'
import { errorText } from '@/lib/api'
import { useDefaultLlm } from '@/lib/llm'
import { formatDuration } from '@/lib/utils'
import { useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/misc'
import { Textarea } from '@/components/ui/input'
import type { SongAction } from '../../contract'
import { SongCover } from '../../create/inspo'
import { createSongs, type CreateOptions } from '../create'
import { writeLyrics } from '../llm'
import { songSeconds } from '../songs'

export interface Section {
  start: number
  end: number
}

export interface ActionOpen {
  action: SongAction
  songId: ID
  /** Preset from the song editor: a selection, or a point (Extend from here). */
  range?: Section
  at?: number
  /** Bumps on every open so a dialog resets. */
  key: number
}

export const useActionHost = create<{ open: ActionOpen | null; visible: boolean; editor: ID | null }>(() => ({ open: null, visible: false, editor: null }))

/** The song editor stays open under the dialogs it opens (crop, replace, fades…). */
export function openEditor(songId: ID | null): void {
  useActionHost.setState({ editor: songId })
}

let closeTimer: ReturnType<typeof setTimeout> | undefined
export function openAction(action: SongAction, songId: ID, extra: { range?: Section; at?: number } = {}): void {
  clearTimeout(closeTimer)
  useActionHost.setState({ open: { action, songId, ...extra, key: Date.now() }, visible: true })
}

export function closeAction(): void {
  useActionHost.setState({ visible: false })
  // Keep it mounted while the dialog animates out.
  clearTimeout(closeTimer)
  closeTimer = setTimeout(() => useActionHost.setState((s) => (s.visible ? s : { open: null })), 450)
}

export interface ActionDialogProps {
  open: boolean
  song: Song
  onClose: () => void
  range?: Section
  at?: number
}

const VOICE_STAGE: Record<NonNullable<Song['voiceStage']>, string> = { pending: 'waiting', running: 'applying', done: 'applied', error: 'failed' }

export function SongHeader({ song, children }: { song: Song; children?: React.ReactNode }): React.JSX.Element {
  const secs = songSeconds(song)
  const voice = useDoc('musicVoices', song.voiceId)
  return (
    <div className="flex items-center gap-3">
      <SongCover song={song} className="size-11 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 truncate text-[13.5px] font-semibold">
          <span className="truncate">{song.title}</span>
          {song.voiceId && (
            <Badge tone={song.voiceStage === 'error' ? 'danger' : song.voiceStage === 'done' ? 'accent' : 'default'} className="shrink-0">
              {voice?.name ?? 'Voice'}
              {song.voiceStage ? ` · ${VOICE_STAGE[song.voiceStage]}` : ''}
            </Badge>
          )}
        </div>
        <div className="truncate text-[11.5px] text-fg-3">{[formatDuration(secs), song.style].filter(Boolean).join(' · ')}</div>
      </div>
      {children}
    </div>
  )
}

export function useSong(id: ID | undefined): Song | undefined {
  return useDoc('songs', id)
}

/** Lyrics with ✨ write / continue. */
export function LyricsField({
  value,
  onChange,
  song,
  mode = 'new',
  placeholder,
  label = 'Lyrics',
  minRows = 6
}: {
  value: string
  onChange: (v: string) => void
  song: Song
  /** 'continue': ✨ writes what comes after the song's own lyrics. */
  mode?: 'new' | 'continue'
  placeholder?: string
  label?: string
  minRows?: number
}): React.JSX.Element {
  const llm = useDefaultLlm()
  const [busy, setBusy] = useState(false)
  const write = async (): Promise<void> => {
    setBusy(true)
    try {
      const text = await writeLyrics({ mode, existing: mode === 'continue' ? song.lyrics : value || undefined, style: song.style, title: song.title, idea: song.description })
      onChange(text)
    } catch (err) {
      toast.error('Couldn’t write lyrics', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <span className="label-caps">{label}</span>
        <Button size="xs" variant="ghost" icon={<Sparkles className="size-3 text-accent" />} loading={busy} disabled={!llm} onClick={() => void write()} title={llm ? undefined : 'Add a text model under Connectors'}>
          {mode === 'continue' ? 'Write the next part' : value.trim() ? 'Write new' : 'Write with AI'}
        </Button>
      </div>
      <Textarea value={value} onChange={(e) => onChange(e.target.value)} minRows={minRows} maxRows={14} placeholder={placeholder} className="font-serif text-[13.5px] leading-[1.7]" disabled={busy} />
    </div>
  )
}

export function StyleField({ value, onChange, label = 'Style', placeholder }: { value: string; onChange: (v: string) => void; label?: string; placeholder?: string }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="label-caps">{label}</span>
      <Textarea value={value} onChange={(e) => onChange(e.target.value)} minRows={2} maxRows={5} placeholder={placeholder ?? 'genre, mood, instruments, vocals…'} />
    </div>
  )
}

/** "2 variations" etc. for dialog footers. */
export function CountChoice({ value, onChange }: { value: number; onChange: (n: number) => void }): React.JSX.Element {
  return (
    <div className="flex items-center gap-1 text-[11.5px] text-fg-3">
      Takes
      {[1, 2, 3].map((n) => (
        <button key={n} onClick={() => onChange(n)} className={`grid size-6.5 place-items-center rounded-md font-semibold transition-colors ${value === n ? 'bg-white/[0.1] text-fg' : 'hover:text-fg-2'}`}>
          {n}
        </button>
      ))}
    </div>
  )
}

/** The Create form for reworking a song (its words, style and settings; Auto picks the model that can). */
export function inputFrom(song: Song, patch: Partial<MusicCreateInput> = {}): MusicCreateInput {
  const i = song.input ?? {}
  return {
    mode: 'advanced',
    model: 'auto',
    title: song.title,
    style: song.style,
    lyrics: song.instrumental ? '' : (song.lyrics ?? ''),
    instrumental: song.instrumental,
    excludeStyles: song.excludeStyles,
    vocalGender: i.vocalGender,
    language: i.language,
    bpm: song.bpm ?? i.bpm,
    key: song.key ?? i.key,
    timeSignature: i.timeSignature,
    weirdness: i.weirdness,
    styleInfluence: i.styleInfluence,
    variety: i.variety,
    voiceId: song.voiceId,
    workspaceId: song.workspaceId,
    count: 2,
    coverArt: false,
    ...patch
  }
}

/** Start an AI rework (createSongs) with toasts; true when songs are on the way. */
export async function startRework(input: MusicCreateInput, opts: CreateOptions, what: string): Promise<boolean> {
  try {
    const songs = await createSongs(input, opts)
    if (songs.length) toast.success(`${what} on the way`, songs[0].title)
    return songs.length > 0
  } catch (err) {
    toast.error(`Couldn’t start: ${what.toLowerCase()}`, errorText(err))
    return false
  }
}
