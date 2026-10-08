// Music studio — main-process audio tools (@shared/music): ffmpeg edits, waveform peaks, song videos,
// exports, stem separation / audio → MIDI / singing voice conversion in the voice engine's Python env, MIDI
// parsing and .stitchsong project files. Everything here works with the UI closed (stems/MIDI patch their song docs themselves).
import { handle } from '../../ipc'
import { cancelWhere } from '../comfy/jobs'
import { convertAsset, writeRendered } from './convert'
import { editAudio } from './edit'
import { readMidiFile } from './midi'
import { assetPeaks } from './peaks'
import { exportProject, importProject } from './project'
import { cancelTool, initTools, installTools, shutdownTools, startMidi, startStems, toolRuns, toolsStatus } from './tools'
import { songVideo } from './video'
import { applyVoice, initVoice } from './voice'

export function registerMusic(): void {
  initTools()
  initVoice()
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
