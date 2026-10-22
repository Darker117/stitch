// Music studio — main-process audio tools (@shared/music): ffmpeg edits, waveform peaks, song videos,
// exports, stem separation / audio → MIDI / singing voice conversion in the voice engine's Python env, MIDI
// parsing and .stitchsong project files. Everything here works with the UI closed (stems/MIDI patch their song docs themselves).
import type { ID } from '@shared/types'
import { handle } from '../../ipc'
import { db } from '../../store'
import { removeAssetsNow } from '../assets'
import { cancelWhere } from '../comfy/jobs'
import { registerSoft } from '../trash'
import { convertAsset, writeRendered } from './convert'
import { editAudio } from './edit'
import { readMidiFile } from './midi'
import { assetPeaks } from './peaks'
import { exportProject, importProject } from './project'
import { cancelTool, initTools, installTools, shutdownTools, startMidi, startStems, toolRuns, toolsStatus } from './tools'
import { songVideo } from './video'
import { applyVoice, initVoice } from './voice'

/**
 * A song deleted for good (from the Trash, or when its time there ran out) — as music's own Delete forever does:
 * playlists forget it, nothing more is made for it, and its audio / artwork go unless another song shares them.
 */
function purgeSong(id: ID): void {
  const song = db('songs').get(id)
  if (!song) return
  for (const p of db('playlists').list()) {
    if (p.songIds.includes(id)) db('playlists').patch(p.id, { songIds: p.songIds.filter((x) => x !== id), updatedAt: Date.now() })
  }
  void cancelWhere({ type: 'music', id })
  for (const r of toolRuns()) if (r.songId === id && !r.finishedAt) cancelTool(r.id)
  db('songs').delete(id)
  const files = new Set([song.assetId, song.coverAssetId, song.originalAssetId].filter((x): x is ID => !!x))
  for (const s of db('songs').list()) for (const x of [s.assetId, s.coverAssetId, s.originalAssetId]) if (x) files.delete(x)
  if (files.size) removeAssetsNow([...files], true)
}

export function registerMusic(): void {
  initTools()
  initVoice()
  // Songs in music's trash are in the Trash too (marked `trashedAt`, still in their collection).
  registerSoft('songs', {
    marks: true,
    isTrashed: (d) => !!d.trashedAt,
    restore: (id) => {
      db('songs').patch(id, { trashedAt: undefined, updatedAt: Date.now() })
    },
    purge: (id) => {
      purgeSong(id)
      return 'gone'
    }
  })
  handle('music:edit', (req, meta) => editAudio(req, meta))
  handle('music:peaks', (assetId, points) => assetPeaks(assetId, points))
  handle('music:video', (songId) => songVideo(songId))
  handle('music:convert', (assetId, format, dest) => convertAsset(assetId, format, dest))
  handle('music:writeFile', (dest, bytes) => writeRendered(dest, bytes))
  handle('music:toolsStatus', () => toolsStatus())
  handle('music:installTools', (tools) => installTools((tools ?? []).filter((t) => t === 'stems' || t === 'midi' || t === 'voice')))
  handle('music:stems', (assetId, opts) => startStems(assetId, opts))
  handle('music:midi', (assetId, opts) => startMidi(assetId, opts))
  handle('music:applyVoice', (songId, opts) => applyVoice(songId, opts))
  handle('music:toolRuns', () => toolRuns())
  handle('music:cancelTool', (id) => cancelTool(id))
  handle('music:stop', async (songIds) => {
    for (const id of songIds) {
      await cancelWhere({ type: 'music', id })
      for (const r of toolRuns()) if (r.songId === id && !r.finishedAt) cancelTool(r.id)
    }
  })
  handle('music:readMidi', (path) => readMidiFile(path))
  handle('music:exportProject', (projectId, dest) => exportProject(projectId, dest))
  handle('music:importProject', (path) => importProject(path))
}

export function shutdownMusic(): void {
  shutdownTools()
}
