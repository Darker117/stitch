// The song menus: ⋯ (Remix ▸, Edit ▸, Publish, Share ▸, Download ▸, Manage ▸, queue, playlists, radio,
// trash), the Remix button's menu and the Share button's menu. Remix / Edit come from SONG_ACTIONS.
import type { ReactNode } from 'react'
import { useNavigate } from 'react-router'
import {
  ArrowRightFromLine,
  AudioWaveform,
  Clapperboard,
  Combine,
  Copy,
  Crop,
  Disc3,
  Download,
  FileAudio,
  FileMusic,
  FilePen,
  FolderInput,
  Gauge,
  Globe,
  GlobeLock,
  Guitar,
  ImagePlus,
  Info,
  Layers,
  Library,
  Lightbulb,
  ListEnd,
  ListMusic,
  ListPlus,
  ListStart,
  ExternalLink,
  Star,
  ThumbsDown,
  ThumbsUp,
  MicVocal,
  Mic,
  Music4,
  PenLine,
  Pencil,
  Piano,
  Plus,
  Radio,
  Repeat2,
  Replace,
  RotateCcw,
  Scissors,
  Settings2,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  TrendingDown,
  TrendingUp,
  Undo2,
  Video,
  Wand2,
  RotateCw,
  UserRound
} from 'lucide-react'
import type { ID } from '@shared/types'
import type { Song } from '@shared/music'
import { errorText, invoke } from '@/lib/api'
import { useOffline } from '@/lib/offline'
import { useCollection } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { pickAndImport, RevealIcon, REVEAL_LABEL } from '@/components/media'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import type { SongAction, SongActionInfo } from '../contract'
import { runSongAction, SONG_ACTIONS, songActionState } from '../engine/actions'
import { usePlayer } from '../player/store'
import { radioFromSong } from '../engine/radio'
import { artistStation, downloadWebSong, startFreeStation, toggleSavedStation } from '../radio/free'
import { openLibraryDialog } from './dialogs'
import { MenuNote, MenuSub } from './menu'
import { addToPlaylist, copySongText, downloadSong, moveSongs, patchSong, revealSong, sendToTimeline, shareAsVideo, toggleDislike, toggleLike, togglePublic, trashSongs } from './ops'
import { useMusicUi } from './store'

const ACTION_ICON: Record<SongAction, ReactNode> = {
  cover: <Disc3 />,
  'reuse-prompt': <RotateCcw />,
  mashup: <Combine />,
  sample: <AudioWaveform />,
  'use-as-inspiration': <Lightbulb />,
  'make-voice': <Mic />,
  'sing-in-voice': <UserRound />,
  extend: <ArrowRightFromLine />,
  crop: <Crop />,
  'remove-section': <Scissors />,
  reverse: <Undo2 />,
  'adjust-speed': <Gauge />,
  'fade-in': <TrendingUp />,
  'fade-out': <TrendingDown />,
  'add-vocal': <MicVocal />,
  'add-instrumental': <Guitar />,
  'replace-section': <Replace />,
  'get-stems': <Layers />,
  'get-midi': <Piano />,
  remaster: <Sparkles />,
  'open-in-studio': <SlidersHorizontal />,
  'open-in-editor': <PenLine />,
  'cover-art': <ImagePlus />,
  'try-again': <RotateCw />
}

/** Until engine/actions lists its actions, the menus still show what's coming (disabled). */
const PLANNED: SongActionInfo[] = [
  { id: 'cover', label: 'Cover', group: 'remix', icon: '', hint: '' },
  { id: 'reuse-prompt', label: 'Reuse Prompt', group: 'remix', icon: '', hint: '' },
  { id: 'mashup', label: 'Mashup', group: 'remix', icon: '', hint: '' },
  { id: 'sample', label: 'Sample this song', group: 'remix', icon: '', hint: '' },
  { id: 'use-as-inspiration', label: 'Use as Inspiration', group: 'remix', icon: '', hint: '' },
  { id: 'make-voice', label: 'Voice', group: 'remix', icon: '', hint: '' },
  { id: 'extend', label: 'Extend', group: 'edit', icon: '', hint: '' },
  { id: 'crop', label: 'Crop', group: 'edit', icon: '', hint: '' },
  { id: 'remove-section', label: 'Remove Section', group: 'edit', icon: '', hint: '' },
  { id: 'reverse', label: 'Reverse', group: 'edit', icon: '', hint: '' },
  { id: 'adjust-speed', label: 'Adjust Speed', group: 'edit', icon: '', hint: '' },
  { id: 'fade-in', label: 'Fade In', group: 'edit', icon: '', hint: '' },
  { id: 'fade-out', label: 'Fade Out', group: 'edit', icon: '', hint: '' },
  { id: 'add-vocal', label: 'Add Vocal', group: 'edit', icon: '', hint: '' },
  { id: 'add-instrumental', label: 'Add Instrumental', group: 'edit', icon: '', hint: '' },
  { id: 'replace-section', label: 'Replace Section', group: 'edit', icon: '', hint: '' },
  { id: 'get-stems', label: 'Get Stems', group: 'edit', icon: '', hint: '' },
  { id: 'get-midi', label: 'Get MIDI', group: 'edit', icon: '', hint: '' },
  { id: 'remaster', label: 'Remaster', group: 'edit', icon: '', hint: '' },
  { id: 'open-in-studio', label: 'Open in Studio', group: 'edit', icon: '', hint: '' },
  { id: 'open-in-editor', label: 'Open in Editor', group: 'edit', icon: '', hint: '' },
  { id: 'cover-art', label: 'Artwork', group: 'manage', icon: '', hint: '' }
]

function actionsIn(group: SongActionInfo['group']): SongActionInfo[] {
  const list = SONG_ACTIONS.length ? SONG_ACTIONS : PLANNED
  return list.filter((a) => a.group === group)
}

export function runAction(action: SongAction, song: Song): void {
  runSongAction(action, song).catch((err) => toast.error('Could not start that', errorText(err)))
}

/** Remix or Edit actions as menu items. */
export function ActionItems({ song, group }: { song: Song; group: SongActionInfo['group'] }): React.JSX.Element {
  const offline = useOffline((s) => s.offline)
  const items = actionsIn(group)
  if (!items.length) return <MenuNote>Nothing here yet.</MenuNote>
  return (
    <>
      {items.map((a) => {
        const st = songActionState(a.id, song)
        const off = offline && a.id !== 'reuse-prompt'
        return (
          <MenuItem key={a.id} icon={ACTION_ICON[a.id] ?? <Wand2 />} disabled={!st.enabled || off} description={off ? 'Needs your PC' : !st.enabled ? st.reason : undefined} onSelect={() => runAction(a.id, song)}>
            {a.label}
          </MenuItem>
        )
      })}
    </>
  )
}

/** Share ▸ contents (also the row's share button). */
export function ShareItems({ song }: { song: Song }): React.JSX.Element {
  const navigate = useNavigate()
  const ready = !!song.assetId && song.status === 'done'
  const toStudio = async (timelineId?: ID): Promise<void> => {
    const tl = await sendToTimeline(song, timelineId)
    if (tl) useToasts.getState().push({ title: `Added to ${tl.name}`, body: 'On its audio track, after what’s there.', tone: 'success', action: { label: 'Open', run: () => navigate(`/studio/${tl.id}`) } })
  }
  return (
    <>
      <MenuItem icon={<Copy />} onSelect={() => void copySongText(song, 'info')}>
        Copy title, style & lyrics
      </MenuItem>
      <MenuItem icon={<FilePen />} disabled={!song.lyrics?.trim()} onSelect={() => void copySongText(song, 'lyrics')}>
        Copy lyrics
      </MenuItem>
      <MenuItem icon={<Music4 />} disabled={!song.style.trim()} onSelect={() => void copySongText(song, 'style')}>
        Copy style
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<RevealIcon />} disabled={!ready} onSelect={() => void revealSong(song)}>
        {REVEAL_LABEL === 'Share' ? 'Share file' : 'Show in folder'}
      </MenuItem>
      <MenuSub icon={<Clapperboard />} label="Send to video Studio" disabled={!ready}>
        <TimelineItems onPick={(id) => void toStudio(id)} />
      </MenuSub>
      <MenuItem icon={<Video />} disabled={!ready} description="Artwork, waveform and title" onSelect={() => void shareAsVideo(song)}>
        Share as video
      </MenuItem>
    </>
  )
}

function TimelineItems({ onPick }: { onPick: (id?: ID) => void }): React.JSX.Element {
  const timelines = useCollection('timelines')
  return (
    <>
      <MenuItem icon={<Plus />} onSelect={() => onPick()}>
        New timeline
      </MenuItem>
      {timelines.length > 0 && <MenuSeparator />}
      {timelines.slice(0, 12).map((t) => (
        <MenuItem key={t.id} icon={<Clapperboard />} onSelect={() => onPick(t.id)}>
          <span className="block truncate">{t.name}</span>
        </MenuItem>
      ))}
    </>
  )
}

export function DownloadItems({ song }: { song: Song }): React.JSX.Element {
  const ready = !!song.assetId && song.status === 'done'
  return (
    <>
      <MenuItem icon={<FileAudio />} disabled={!ready} hint="Small" onSelect={() => void downloadSong(song, 'mp3')}>
        MP3 audio
      </MenuItem>
      <MenuItem icon={<FileMusic />} disabled={!ready} hint="Lossless" onSelect={() => void downloadSong(song, 'wav')}>
        WAV audio
      </MenuItem>
      <MenuItem icon={<FileMusic />} disabled={!ready} hint="Lossless" onSelect={() => void downloadSong(song, 'flac')}>
        FLAC audio
      </MenuItem>
      <MenuItem icon={<Video />} disabled={!ready} hint="MP4" onSelect={() => void downloadSong(song, 'video')}>
        Video
      </MenuItem>
    </>
  )
}

/** Every workspace + New workspace…, for moving songs (`current` greyed out). */
export function WorkspaceItems({ songIds, current }: { songIds: ID[]; current?: ID }): React.JSX.Element {
  const spaces = useCollection('musicSpaces')
  return (
    <>
      {[...spaces]
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((w) => (
          <MenuItem key={w.id} icon={<FolderInput />} disabled={current === w.id} onSelect={() => void moveSongs(songIds, w.id)}>
            <span className="block truncate">{w.name}</span>
          </MenuItem>
        ))}
      {spaces.length > 0 && <MenuSeparator />}
      <MenuItem icon={<Plus />} onSelect={() => openLibraryDialog({ kind: 'new-workspace', songIds })}>
        New workspace…
      </MenuItem>
    </>
  )
}

export function PlaylistItems({ songIds }: { songIds: ID[] }): React.JSX.Element {
  const playlists = useCollection('playlists')
  return (
    <>
      <MenuItem icon={<Plus />} onSelect={() => openLibraryDialog({ kind: 'new-playlist', songIds })}>
        New playlist…
      </MenuItem>
      {playlists.length > 0 && <MenuSeparator />}
      {playlists.map((p) => (
        <MenuItem key={p.id} icon={<ListMusic />} hint={String(p.songIds.length)} onSelect={() => void addToPlaylist(p.id, songIds)}>
          <span className="block truncate">{p.name}</span>
        </MenuItem>
      ))}
    </>
  )
}

async function uploadCover(song: Song): Promise<void> {
  const [img] = await pickAndImport('image', false, { origin: { type: 'music', id: song.id, sub: 'cover-art' } })
  if (img) await patchSong(song.id, { coverAssetId: img.id })
}

/** Free radio's tracks (and live stations): keep them, download them for offline, an artist's station, the source. */
function WebSongItems({ song }: { song: Song }): React.JSX.Element {
  const openDetails = useMusicUi((s) => s.openDetails)
  const w = song.web
  const kept = useCollection('songs').some((s) => s.id === song.id)
  if (!w)
    return (
      <>
        <MenuItem icon={<Star />} onSelect={() => song.live && void toggleSavedStation(song.live)}>
          Save / unsave this station
        </MenuItem>
        {song.live?.homepage && (
          <MenuItem icon={<ExternalLink />} onSelect={() => void invoke('sys:openExternal', song.live!.homepage!)}>
            The station’s website
          </MenuItem>
        )}
      </>
    )
  const station = artistStation(song)
  return (
    <>
      <MenuItem icon={<ThumbsUp />} onSelect={() => void toggleLike(song)} description="For you learns from what you like">
        {song.liked ? 'Unlike' : 'Like'}
      </MenuItem>
      <MenuItem icon={<ThumbsDown />} onSelect={() => void toggleDislike(song)}>
        {song.disliked ? 'Remove dislike' : 'Not for me'}
      </MenuItem>
      <MenuSub icon={<ListPlus />} label="Add to Playlist">
        <PlaylistItems songIds={[song.id]} />
      </MenuSub>
      <MenuItem
        icon={<Download />}
        disabled={!w.downloadable || !!song.assetId}
        onSelect={() => void downloadWebSong(song)}
        description={song.assetId ? 'It plays offline' : w.downloadable ? `Keep the file — ${w.license ?? 'as its artist shared it'}` : `${w.artist} hasn’t allowed downloads`}
      >
        {song.assetId ? 'Downloaded' : 'Download for offline'}
      </MenuItem>
      {song.assetId && (
        <MenuSub icon={<FileAudio />} label="Save a copy as…">
          <DownloadItems song={song} />
        </MenuSub>
      )}
      <MenuSeparator />
      <MenuItem icon={<ListStart />} onSelect={() => usePlayer.getState().enqueue([song.id], 'next')}>
        Play next
      </MenuItem>
      {station && (
        <MenuItem icon={<Radio />} onSelect={() => void startFreeStation(station).catch((err) => toast.error('Couldn’t tune in', errorText(err)))}>
          {w.artist} radio
        </MenuItem>
      )}
      {w.url && (
        <MenuItem icon={<ExternalLink />} onSelect={() => void invoke('sys:openExternal', w.url!)}>
          Open on Audius
        </MenuItem>
      )}
      <MenuItem icon={<Info />} onSelect={() => openDetails(song.id)}>
        Song details
      </MenuItem>
      {kept && (
        <>
          <MenuSeparator />
          <MenuItem icon={<Trash2 />} danger onSelect={() => void trashSongs([song.id])}>
            Remove from library
          </MenuItem>
        </>
      )}
    </>
  )
}

/** Everything in the ⋯ menu. */
export function SongMenuItems({ song, trashed }: { song: Song; trashed?: boolean }): React.JSX.Element {
  const openDetails = useMusicUi((s) => s.openDetails)
  const ready = !!song.assetId && song.status === 'done'
  if (trashed) return <TrashItems song={song} />
  if (song.web || song.live) return <WebSongItems song={song} />
  return (
    <>
      <MenuSub icon={<Repeat2 />} label="Remix">
        <ActionItems song={song} group="remix" />
      </MenuSub>
      <MenuSub icon={<Scissors />} label="Edit">
        <ActionItems song={song} group="edit" />
      </MenuSub>
      <MenuItem icon={song.public ? <GlobeLock /> : <Globe />} onSelect={() => void togglePublic(song)}>
        {song.public ? 'Unpublish' : 'Publish'}
      </MenuItem>
      <MenuSeparator />
      <MenuSub icon={<Share2 />} label="Share">
        <ShareItems song={song} />
      </MenuSub>
      <MenuSub icon={<Download />} label="Download" disabled={!ready}>
        <DownloadItems song={song} />
      </MenuSub>
      <MenuSub icon={<Settings2 />} label="Manage">
        <MenuItem icon={<Pencil />} onSelect={() => openLibraryDialog({ kind: 'rename', songId: song.id })}>
          Rename
        </MenuItem>
        <MenuItem icon={<FilePen />} onSelect={() => openLibraryDialog({ kind: 'details', songId: song.id })}>
          Edit details
        </MenuItem>
        <MenuSub icon={<FolderInput />} label="Move to workspace">
          <WorkspaceItems songIds={[song.id]} current={song.workspaceId} />
        </MenuSub>
        <MenuSeparator />
        {actionsIn('manage').map((a) => {
          const st = songActionState(a.id, song)
          return (
            <MenuItem key={a.id} icon={ACTION_ICON[a.id] ?? <ImagePlus />} disabled={!st.enabled} description={!st.enabled ? st.reason : a.id === 'cover-art' ? (song.coverAssetId ? 'Paint new artwork' : 'Paint artwork for this song') : undefined} onSelect={() => runAction(a.id, song)}>
              {a.id === 'cover-art' ? 'Artwork' : a.label}
            </MenuItem>
          )
        })}
        <MenuItem icon={<ImagePlus />} onSelect={() => void uploadCover(song)}>
          Use a picture as artwork
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<Info />} onSelect={() => openDetails(song.id)}>
          Song details
        </MenuItem>
      </MenuSub>
      <MenuSeparator />
      <MenuItem icon={<ListStart />} disabled={!ready} onSelect={() => usePlayer.getState().enqueue([song.id], 'next')}>
        Play next
      </MenuItem>
      <MenuItem icon={<ListEnd />} disabled={!ready} onSelect={() => usePlayer.getState().enqueue([song.id], 'end')}>
        Add to Queue
      </MenuItem>
      <MenuSub icon={<ListPlus />} label="Add to Playlist">
        <PlaylistItems songIds={[song.id]} />
      </MenuSub>
      <MenuSub icon={<Radio />} label="Start Radio" disabled={!ready}>
        <MenuItem icon={<Sparkles />} onSelect={() => radioFromSong(song.id)} description="Stitch makes new songs like it, the next while one plays">
          New songs like this
        </MenuItem>
        <MenuItem icon={<Library />} onSelect={() => usePlayer.getState().startRadio(song.id)} description="Songs like it that you already have">
          From your library
        </MenuItem>
      </MenuSub>
      <MenuSeparator />
      <MenuItem icon={<Trash2 />} danger onSelect={() => void trashSongs([song.id])}>
        Move to Trash
      </MenuItem>
    </>
  )
}

function TrashItems({ song }: { song: Song }): React.JSX.Element {
  return (
    <>
      <MenuItem icon={<Undo2 />} onSelect={() => void patchSong(song.id, { trashedAt: undefined })}>
        Restore
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<Trash2 />} danger onSelect={() => openLibraryDialog({ kind: 'delete-forever', songIds: [song.id] })}>
        Delete forever
      </MenuItem>
    </>
  )
}

export function SongMenu({ song, trigger, align = 'end', side, trashed }: { song: Song; trigger: ReactNode; align?: 'start' | 'end' | 'center'; side?: 'top' | 'bottom'; trashed?: boolean }): React.JSX.Element {
  return (
    <Menu trigger={trigger} align={align} side={side} className="min-w-[220px]">
      <SongMenuItems song={song} trashed={trashed} />
    </Menu>
  )
}

export function RemixMenu({ song, trigger, align = 'end' }: { song: Song; trigger: ReactNode; align?: 'start' | 'end' | 'center' }): React.JSX.Element {
  return (
    <Menu trigger={trigger} align={align} className="min-w-[220px]">
      <ActionItems song={song} group="remix" />
      <MenuSeparator />
      <MenuSub icon={<Scissors />} label="Edit">
        <ActionItems song={song} group="edit" />
      </MenuSub>
    </Menu>
  )
}

export function ShareMenu({ song, trigger, align = 'start', side }: { song: Song; trigger: ReactNode; align?: 'start' | 'end' | 'center'; side?: 'top' | 'bottom' }): React.JSX.Element {
  return (
    <Menu trigger={trigger} align={align} side={side} className="min-w-[220px]">
      <ShareItems song={song} />
    </Menu>
  )
}
