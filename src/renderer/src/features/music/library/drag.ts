// Songs and stems dragged out of the music lists (onto the DAW's timeline or library panel, the video editor…):
// the DAW's data types (daw/model.ts) plus the audio asset id.
import type { Song, SongStem } from '@shared/music'
import { db } from '@/stores/db'
import { ASSET_DRAG, SONG_DRAG, STEM_DRAG } from '../daw/model'

export interface DragProps {
  draggable?: boolean
  onDragStart?: (e: React.DragEvent) => void
}

/** A song row / card: song id + asset id (+ the stem line when the song is a stem of another). */
export function songDrag(song: Song): DragProps {
  if (!song.assetId || song.status !== 'done' || song.trashedAt) return {}
  const assetId = song.assetId
  return {
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.effectAllowed = 'copy'
      e.dataTransfer.setData(SONG_DRAG, song.id)
      e.dataTransfer.setData(ASSET_DRAG, assetId)
      const parent = song.kind === 'stem' && song.parentIds?.[0] ? db.get('songs', song.parentIds[0]) : undefined
      if (parent) {
        const label = parent.stems?.find((x) => x.songId === song.id || x.assetId === assetId)?.label ?? song.title
        e.dataTransfer.setData(STEM_DRAG, `${parent.id}|${assetId}|${label}|${parent.title}`)
      }
      e.dataTransfer.setData('text/plain', song.title)
    }
  }
}

/** One stem of a song (the details panel / song page). */
export function stemDrag(song: Song, stem: SongStem): DragProps {
  return {
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.effectAllowed = 'copy'
      e.dataTransfer.setData(STEM_DRAG, `${song.id}|${stem.assetId}|${stem.label}|${song.title}`)
      e.dataTransfer.setData(ASSET_DRAG, stem.assetId)
      e.dataTransfer.setData('text/plain', `${song.title} (${stem.label})`)
    }
  }
}

/** A drag that started from a song list (not files from the desktop). */
export const isSongDrag = (e: React.DragEvent): boolean => e.dataTransfer.types.includes(SONG_DRAG) || e.dataTransfer.types.includes(STEM_DRAG)
