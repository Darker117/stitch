// Library → Artwork: every song's artwork (the picture — not an audio cover). Paint new artwork
// (runSongAction 'cover-art'), use a picture instead, or paint the missing ones in one go.
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { ImagePlus, Paintbrush, Upload } from 'lucide-react'
import type { Song } from '@shared/music'
import { cn } from '@/lib/utils'
import { rise } from '@/lib/motion'
import { useOffline } from '@/lib/offline'
import { useCollection } from '@/stores/db'
import { pickAndImport } from '@/components/media'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { EmptyState, ProgressRing } from '@/components/ui/misc'
import { Tooltip } from '@/components/ui/overlay'
import { songActionState } from '../../engine/actions'
import { SongArt } from '../Cover'
import { patchSong } from '../ops'
import { runAction } from '../SongMenu'
import { CardGrid } from './common'

type Show = 'all' | 'with' | 'without'

async function pickCover(song: Song): Promise<void> {
  const [img] = await pickAndImport('image', false, { origin: { type: 'music', id: song.id, sub: 'cover-art' } })
  if (img) await patchSong(song.id, { coverAssetId: img.id })
}

export function ArtworkTab(): React.JSX.Element {
  const all = useCollection('songs')
  const offline = useOffline((s) => s.offline)
  const [show, setShow] = useState<Show>('all')
  const songs = useMemo(() => all.filter((s) => !s.trashedAt && s.kind !== 'stem').sort((a, b) => b.createdAt - a.createdAt), [all])
  const missing = songs.filter((s) => !s.coverAssetId && !s.coverJobId && s.status === 'done' && songActionState('cover-art', s).enabled)
  const list = show === 'with' ? songs.filter((s) => s.coverAssetId) : show === 'without' ? songs.filter((s) => !s.coverAssetId) : songs
  const paintMissing = async (): Promise<void> => {
    for (const s of missing.slice(0, 24)) {
      runAction('cover-art', s)
      await new Promise((r) => setTimeout(r, 120))
    }
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-6 pt-4 pb-3 max-md:px-3">
        <Segmented<Show>
          size="sm"
          value={show}
          onChange={setShow}
          items={[
            { value: 'all', label: 'All', count: songs.length },
            { value: 'with', label: 'With artwork', count: songs.filter((s) => s.coverAssetId).length },
            { value: 'without', label: 'Missing', count: songs.filter((s) => !s.coverAssetId).length }
          ]}
        />
        <div className="flex-1" />
        {missing.length > 0 && !offline && (
          <Button variant="primary" className="rounded-full" icon={<Paintbrush className="size-3.5" />} onClick={() => void paintMissing()}>
            Paint {Math.min(24, missing.length)} missing
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 max-md:px-3">
        {!list.length ? (
          <EmptyState icon={<ImagePlus />} title={show === 'with' ? 'No artwork yet' : show === 'without' ? 'Every song has artwork' : 'No songs yet'} body="Artwork is painted after each song — or pick one from your pictures." />
        ) : (
          <CardGrid min={150}>
            {list.map((s) => (
              <ArtworkTile key={s.id} song={s} offline={offline} />
            ))}
          </CardGrid>
        )}
      </div>
    </div>
  )
}

function ArtworkTile({ song, offline }: { song: Song; offline: boolean }): React.JSX.Element {
  const navigate = useNavigate()
  const st = songActionState('cover-art', song)
  return (
    <motion.div variants={rise} whileHover="hover" className="group flex min-w-0 flex-col gap-1.5">
      <div className="relative overflow-hidden rounded-xl shadow-[0_14px_30px_-16px_rgb(0_0_0/0.9)] ring-1 ring-white/10">
        <motion.div variants={{ hover: { scale: 1.04 } }} transition={{ duration: 0.6 }}>
          <SongArt song={song} title className="@container aspect-square w-full" />
        </motion.div>
        {song.coverJobId && (
          <div className="absolute inset-0 grid place-items-center bg-black/45 backdrop-blur-[2px]">
            <ProgressRing size={30} />
          </div>
        )}
        <div className="absolute inset-x-2 bottom-2 flex translate-y-1.5 gap-1.5 opacity-0 transition-[opacity,translate] duration-300 ease-[var(--ease-out)] group-hover:translate-y-0 group-hover:opacity-100 has-[:focus-visible]:translate-y-0 has-[:focus-visible]:opacity-100 max-md:translate-y-0 max-md:opacity-100">
          <Tooltip content={!st.enabled ? st.reason : song.coverAssetId ? 'Paint new artwork' : 'Paint artwork'}>
            <button
              disabled={!st.enabled || offline || !!song.coverJobId}
              onClick={() => runAction('cover-art', song)}
              className={cn('flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-black/60 text-[11.5px] font-semibold text-white backdrop-blur-md transition hover:bg-black/80 disabled:opacity-40')}
            >
              <Paintbrush className="size-3.5" /> {song.coverAssetId ? 'Repaint' : 'Paint'}
            </button>
          </Tooltip>
          <Tooltip content="Use a picture">
            <button onClick={() => void pickCover(song)} aria-label="Use a picture" className="grid size-8 place-items-center rounded-lg bg-black/60 text-white backdrop-blur-md transition hover:bg-black/80">
              <Upload className="size-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>
      <button onClick={() => navigate(`/studio/music/song/${song.id}`)} className="truncate px-0.5 text-left text-[12px] font-medium hover:underline">
        {song.title || 'Untitled'}
      </button>
    </motion.div>
  )
}
