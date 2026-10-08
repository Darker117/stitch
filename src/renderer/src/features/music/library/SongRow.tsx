// One song in a list (row) or a grid (card): cover, title + badges, style, like / dislike / pin / share,
// Publish, Remix and the ⋯ menu; a generating song shows its progress instead of the actions.
import { memo, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { AudioLines, Check, Globe, Layers, Minus, MoreHorizontal, Pin, Play, Repeat2, RotateCw, Share2, SlidersHorizontal, ThumbsDown, ThumbsUp, Trash2, Undo2, Upload } from 'lucide-react'
import type { Song } from '@shared/music'
import { cn, timeAgo } from '@/lib/utils'
import { errorText, invoke } from '@/lib/api'
import { db } from '@/stores/db'
import { toast } from '@/stores/toast'
import { runSongAction } from '../engine/actions'
import { spring, springSnappy } from '@/lib/motion'
import { ProgressBar } from '@/components/ui/misc'
import { Tooltip } from '@/components/ui/overlay'
import { useIsCurrent, useIsPlaying } from '../player/store'
import { Equalizer, SongCover, useSongProgress } from './Cover'
import { openLibraryDialog } from './dialogs'
import { patchSong, toggleDislike, toggleLike, togglePin, togglePublic, trashSongs } from './ops'
import { RemixMenu, ShareMenu, SongMenu } from './SongMenu'
import { songDrag } from './drag'
import { songBadges, type SongBadge } from './song-utils'

export interface RowProps {
  song: Song
  onPlay: () => void
  selecting: boolean
  selected: boolean
  onSelect: (e: React.MouseEvent) => void
  /** Trash list: Restore / Delete forever instead of the song actions. */
  trashed?: boolean
  /** Extra line under the style (History: when it was played). */
  meta?: ReactNode
}

function BadgeGlyph({ kind }: { kind: SongBadge['kind'] }): React.JSX.Element | null {
  const c = 'size-2.5'
  if (kind === 'sound') return <AudioLines className={c} />
  if (kind === 'upload') return <Upload className={c} />
  if (kind === 'stem') return <Layers className={c} />
  if (kind === 'studio') return <SlidersHorizontal className={c} />
  return null
}

export function SongBadges({ song, className }: { song: Song; className?: string }): React.JSX.Element {
  const badges = songBadges(song)
  return (
    <span className={cn('flex min-w-0 shrink-0 items-center gap-1.5', className)}>
      {badges.map((b) => (
        <span
          key={b.label}
          className={cn(
            'inline-flex items-center gap-1 font-mono text-[9.5px] font-medium tracking-[0.08em] whitespace-nowrap uppercase',
            b.tone === 'model' && 'text-accent',
            b.tone === 'kind' && 'text-fg-2',
            b.tone === 'op' && 'text-fg-3'
          )}
        >
          <BadgeGlyph kind={b.kind} />
          {b.label}
        </span>
      ))}
      {song.public && (
        <Tooltip content="Public">
          <Globe className="size-3 text-fg-3" />
        </Tooltip>
      )}
    </span>
  )
}

/** Round clay icon button of the row's action strip (latched = pressed in, icon lit). */
export function RowAction({ label, active, onClick, children, className }: { label: string; active?: boolean; onClick?: (e: React.MouseEvent) => void; children: ReactNode; className?: string }): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.86 }}
      transition={springSnappy}
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation()
        onClick?.(e)
      }}
      data-on={active ? 'true' : undefined}
      className={cn('clay-ghost grid size-7 shrink-0 place-items-center rounded-full [&>svg]:size-3.5', active ? 'glow-accent' : 'text-fg-3 hover:text-fg', className)}
    >
      {children}
    </motion.button>
  )
}

export function LikeButtons({ song }: { song: Song }): React.JSX.Element {
  return (
    <>
      <RowAction label={song.liked ? 'Unlike' : 'Like'} active={song.liked} onClick={() => void toggleLike(song)}>
        <ThumbsUp className={cn(song.liked && 'fill-current')} />
      </RowAction>
      <RowAction label={song.disliked ? 'Remove dislike' : 'Dislike'} active={song.disliked} onClick={() => void toggleDislike(song)}>
        <ThumbsDown className={cn(song.disliked && 'fill-current')} />
      </RowAction>
    </>
  )
}

/** The row's milled select box (a dash when only some of a stack is picked). */
export function RowCheckbox({ checked, partial, visible, onClick }: { checked: boolean; partial?: boolean; visible: boolean; onClick: (e: React.MouseEvent) => void }): React.JSX.Element {
  return (
    <button
      aria-label={checked ? 'Deselect' : 'Select'}
      onClick={(e) => {
        e.stopPropagation()
        onClick(e)
      }}
      className={cn(
        'milled grid size-4.5 shrink-0 place-items-center rounded-[5px] transition-[opacity,background-color] duration-200 hover:bg-[color:var(--milled-hover)]',
        visible || checked || partial ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 max-md:hidden'
      )}
    >
      {checked && <Check className="size-3 text-accent drop-shadow-[0_0_4px_var(--glow)]" strokeWidth={3} />}
      {partial && !checked && <Minus className="size-3 text-accent drop-shadow-[0_0_4px_var(--glow)]" strokeWidth={3} />}
    </button>
  )
}

function Generating({ song }: { song: Song }): React.JSX.Element | null {
  const p = useSongProgress(song)
  if (!p) return null
  return (
    <div className="mt-2 flex max-w-[360px] items-center gap-2.5">
      <ProgressBar value={p.value} className="h-[3px] flex-1" />
      <span className="shrink-0 text-[11px] text-fg-3 tabular-nums">{p.text}</span>
    </div>
  )
}

export const SongRow = memo(function SongRow({ song, onPlay, selecting, selected, onSelect, trashed, meta }: RowProps): React.JSX.Element {
  const navigate = useNavigate()
  const current = useIsCurrent(song.id)
  const playing = useIsPlaying(song.id)
  const done = song.status === 'done'
  const failed = song.status === 'error'
  // + Voice: the conversion running after the render, or why it didn't work.
  const voicing = !failed && (song.voiceStage === 'pending' || song.voiceStage === 'running')
  const voiceFailed = !failed && song.voiceStage === 'error'
  const voiceName = song.voiceId ? db.get('musicVoices', song.voiceId)?.name : undefined
  const open = (): void => {
    void navigate(`/studio/music/song/${song.id}`)
  }
  return (
    <div
      onClick={(e) => (selecting ? onSelect(e) : done && song.assetId ? onPlay() : undefined)}
      onDoubleClick={() => !selecting && open()}
      {...songDrag(song)}
      className={cn(
        'group relative flex items-center gap-3 rounded-2xl py-2 pr-2 pl-1 transition-colors duration-200 max-md:gap-3 max-md:pl-0',
        selected ? 'bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]' : current ? 'bg-[color-mix(in_oklab,var(--accent)_6%,transparent)]' : 'hover:bg-white/[0.035]'
      )}
    >
      <div className="flex w-5 shrink-0 justify-center max-md:hidden">
        <RowCheckbox checked={selected} visible={selecting} onClick={onSelect} />
      </div>
      <SongCover song={song} onPlay={onPlay} className="size-[72px] rounded-xl shadow-[0_10px_24px_-12px_rgb(0_0_0/0.9)] ring-1 ring-white/10 max-md:size-[60px]" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          {playing && <Equalizer className="h-3 shrink-0 text-accent" />}
          <button
            onClick={(e) => {
              e.stopPropagation()
              if (selecting) onSelect(e)
              else open()
            }}
            className={cn('min-w-0 truncate text-left text-[13.5px] font-semibold tracking-tight hover:underline', current ? 'text-accent' : 'text-fg')}
          >
            {song.title || 'Untitled'}
          </button>
          <SongBadges song={song} className="max-md:hidden" />
        </div>
        <div className={cn('mt-0.5 truncate text-[12px]', failed || voiceFailed ? 'text-danger' : 'text-fg-3')}>
          {failed
            ? (song.error ?? 'It didn’t render.')
            : voicing
              ? `Singing it in ${voiceName ?? 'your voice'}…`
              : voiceFailed
                ? `+ Voice: ${song.voiceError ?? 'it didn’t work'}`
                : song.style || song.description || (song.kind === 'upload' ? 'Uploaded audio' : 'No style')}
        </div>
        {meta && <div className="mt-0.5 truncate text-[11px] text-fg-3">{meta}</div>}
        {song.status !== 'done' && !failed ? (
          <Generating song={song} />
        ) : trashed ? (
          <div className="mt-1.5 flex items-center gap-1.5">
            <span className="text-[11px] text-fg-3">Trashed {timeAgo(song.trashedAt ?? song.updatedAt)}</span>
          </div>
        ) : (
          <div className="mt-1.5 flex items-center gap-1.5">
            {!!song.plays && (
              <span className="mr-0.5 flex h-7 items-center gap-1 rounded-full px-1.5 text-[11px] font-medium text-fg-3 tabular-nums max-md:hidden" title={`${song.plays} plays`}>
                <Play className="size-2.5 fill-current" />
                {song.plays}
              </span>
            )}
            <LikeButtons song={song} />
            <RowAction label={song.pinned ? 'Unpin' : 'Pin to the top'} active={song.pinned} onClick={() => void togglePin(song)} className="max-md:hidden">
              <Pin className={cn(song.pinned && 'fill-current')} />
            </RowAction>
            <span onClick={(e) => e.stopPropagation()} className="contents">
              <ShareMenu
                song={song}
                trigger={
                  <motion.button whileTap={{ scale: 0.86 }} aria-label="Share" title="Share" className="clay-ghost grid size-7 shrink-0 place-items-center rounded-full text-fg-3 hover:text-fg data-[state=open]:text-fg">
                    <Share2 className="size-3.5" />
                  </motion.button>
                }
              />
            </span>
            {done && (
              <motion.button
                whileTap={{ scale: 0.94 }}
                onClick={(e) => {
                  e.stopPropagation()
                  void togglePublic(song)
                }}
                className={cn('clay-btn ml-1 h-7 rounded-full px-3 text-[11.5px] font-semibold opacity-0 group-hover:opacity-100 max-md:hidden', song.public ? 'text-fg-2' : 'text-fg')}
              >
                {song.public ? 'Unpublish' : 'Publish'}
              </motion.button>
            )}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
        {trashed ? (
          <>
            <RowAction label="Restore" onClick={() => void patchSong(song.id, { trashedAt: undefined })} className="size-8.5">
              <Undo2 />
            </RowAction>
            <RowAction label="Delete forever" onClick={() => openLibraryDialog({ kind: 'delete-forever', songIds: [song.id] })} className="size-8.5 hover:text-danger">
              <Trash2 />
            </RowAction>
          </>
        ) : (
          <>
            {done && (
              <RemixMenu
                song={song}
                trigger={
                  <motion.button
                    whileTap={{ scale: 0.9 }}
                    transition={spring}
                    aria-label="Remix"
                    title="Remix"
                    className="clay-btn grid size-9 place-items-center rounded-full text-fg-2 opacity-0 group-hover:opacity-100 hover:text-fg data-[state=open]:opacity-100 max-md:hidden"
                  >
                    <Repeat2 className="size-4" />
                  </motion.button>
                }
              />
            )}
            {failed && (song.params || song.input) && (
              <RowAction label="Try again" onClick={() => void runSongAction('try-again', song)} className="size-9">
                <RotateCw />
              </RowAction>
            )}
            {voiceFailed && song.voiceId && (
              <RowAction
                label="Try the voice again"
                onClick={() =>
                  void invoke('music:applyVoice', song.id, { voiceId: song.voiceId })
                    .then(() => toast.info('Trying the voice again', song.title))
                    .catch((err) => toast.error('Couldn’t put the voice on', errorText(err)))
                }
                className="size-9"
              >
                <RotateCw />
              </RowAction>
            )}
            {failed && (
              <RowAction label="Move to trash" onClick={() => void trashSongs([song.id])} className="size-9">
                <Trash2 />
              </RowAction>
            )}
            <SongMenu
              song={song}
              trigger={
                <motion.button
                  whileTap={{ scale: 0.9 }}
                  aria-label="More"
                  title="More"
                  className="clay-ghost grid size-9 place-items-center rounded-full text-fg-3 hover:text-fg data-[state=open]:text-fg"
                >
                  <MoreHorizontal className="size-4.5" />
                </motion.button>
              }
            />
          </>
        )}
      </div>
    </div>
  )
})

/** Grid card: big cover with the title on generated gradients, title, style, likes and ⋯. */
export const SongCard = memo(function SongCard({ song, onPlay, selecting, selected, onSelect, trashed }: RowProps): React.JSX.Element {
  const navigate = useNavigate()
  const current = useIsCurrent(song.id)
  return (
    <div
      onClick={(e) => (selecting ? onSelect(e) : undefined)}
      {...songDrag(song)}
      className={cn('group relative flex min-w-0 flex-col gap-2 rounded-2xl p-1.5 transition-colors duration-200', selected ? 'bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]' : 'hover:bg-white/[0.035]')}
    >
      <div className="relative">
        <SongCover song={song} big onPlay={selecting ? undefined : onPlay} className={cn('aspect-square w-full rounded-xl shadow-[0_14px_30px_-14px_rgb(0_0_0/0.9)] ring-1 ring-white/10', current && 'ring-[color-mix(in_oklab,var(--accent)_55%,transparent)]')} />
        <div className="absolute top-2 left-2">
          <RowCheckbox checked={selected} visible={selecting} onClick={onSelect} />
        </div>
      </div>
      <div className="flex min-w-0 items-start gap-1 px-0.5">
        <div className="min-w-0 flex-1">
          <button
            onClick={(e) => {
              e.stopPropagation()
              if (selecting) onSelect(e)
              else navigate(`/studio/music/song/${song.id}`)
            }}
            className={cn('block max-w-full truncate text-left text-[13px] font-semibold tracking-tight hover:underline', current && 'text-accent')}
          >
            {song.title || 'Untitled'}
          </button>
          <div className="truncate text-[11.5px] text-fg-3">{song.style || (song.kind === 'upload' ? 'Uploaded audio' : '—')}</div>
          <SongBadges song={song} className="mt-1" />
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <SongMenu
            song={song}
            trashed={trashed}
            trigger={
              <button aria-label="More" className="clay-ghost grid size-7 place-items-center rounded-full text-fg-3 hover:text-fg data-[state=open]:text-fg">
                <MoreHorizontal className="size-4" />
              </button>
            }
          />
        </div>
      </div>
    </div>
  )
})
