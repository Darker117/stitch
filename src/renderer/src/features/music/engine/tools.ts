// Stem separation and audio → MIDI from the renderer: tool status (what a first run downloads), live runs from
// `music:tool`, and helpers that wait for a run (Voice, Add Instrumental need the vocals stem).
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { MusicToolRun, MusicToolsStatus, Song, SongStem, StemOptions } from '@shared/music'
import type { ID } from '@shared/types'
import { invoke, on } from '@/lib/api'
import { db } from '@/stores/db'

const useRuns = create<{ runs: Record<string, MusicToolRun> }>(() => ({ runs: {} }))
let listening = false
function listen(): void {
  if (listening) return
  listening = true
  on('music:tool', (run) => useRuns.setState((s) => ({ runs: { ...s.runs, [run.id]: run } })))
  void invoke('music:toolRuns')
    .then((list) => useRuns.setState((s) => ({ runs: { ...Object.fromEntries(list.map((r) => [r.id, r])), ...s.runs } })))
    .catch(() => {})
}

export function useToolRun(id: string | undefined): MusicToolRun | undefined {
  useEffect(listen, [])
  return useRuns((s) => (id ? s.runs[id] : undefined))
}

/** The latest run of a tool for an asset (a dialog reopened while it runs picks it up). */
export function useLatestRun(tool: 'stems' | 'midi', assetId: ID | undefined): MusicToolRun | undefined {
  useEffect(listen, [])
  return useRuns((s) => {
    let best: MusicToolRun | undefined
    for (const r of Object.values(s.runs)) if (r.tool === tool && r.assetId === assetId && (!best || r.startedAt > best.startedAt)) best = r
    return best
  })
}

export function useToolsStatus(): { status: MusicToolsStatus | null; error?: string; refresh: () => void } {
  const [status, setStatus] = useState<MusicToolsStatus | null>(null)
  const [error, setError] = useState<string>()
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let alive = true
    invoke('music:toolsStatus')
      .then((s) => alive && setStatus(s))
      .catch((err) => alive && setError(err instanceof Error ? err.message : String(err)))
    return () => {
      alive = false
    }
  }, [tick])
  return { status, error, refresh: () => setTick((t) => t + 1) }
}

export const isFinished = (r: MusicToolRun | undefined): boolean => !!r && (r.state === 'done' || r.state === 'error' || r.state === 'canceled')

/** Wait for a run to finish (events, with a poll as a safety net). */
export function waitForRun(id: string): Promise<MusicToolRun> {
  listen()
  return new Promise((resolve, reject) => {
    const check = (r: MusicToolRun | undefined): boolean => {
      if (!r || !isFinished(r)) return false
      cleanup()
      if (r.state === 'done') resolve(r)
      else reject(new Error(r.error ?? (r.state === 'canceled' ? 'Canceled' : 'The tool failed')))
      return true
    }
    const unsub = useRuns.subscribe((s) => void check(s.runs[id]))
    const poll = setInterval(() => {
      void invoke('music:toolRuns')
        .then((list) => {
          const r = list.find((x) => x.id === id)
          if (r) useRuns.setState((s) => ({ runs: { ...s.runs, [r.id]: r } }))
        })
        .catch(() => {})
    }, 4000)
    const cleanup = (): void => {
      unsub()
      clearInterval(poll)
    }
    check(useRuns.getState().runs[id])
  })
}

/** The song's vocals stem, when it was split before. */
export function vocalsStem(song: Song | undefined): SongStem | undefined {
  const stems = song?.stems ?? []
  return stems.find((s) => /^vocals?$/i.test(s.label)) ?? stems.find((s) => /lead/i.test(s.label)) ?? stems.find((s) => /vocal/i.test(s.label) && !/backing/i.test(s.label))
}

/** Split a song (default: vocals + instrumental) and return its stems once done. */
export async function splitSong(song: Song, split: StemOptions['split'] = 2, onRun?: (run: MusicToolRun) => void): Promise<SongStem[]> {
  if (!song.assetId) throw new Error('The song has no audio yet')
  listen()
  const run = await invoke('music:stems', song.assetId, { split, songId: song.id })
  useRuns.setState((s) => ({ runs: { ...s.runs, [run.id]: run } }))
  onRun?.(run)
  const done = await waitForRun(run.id)
  return done.stems ?? db.get('songs', song.id)?.stems ?? []
}

/** The vocals of a song: its stem, or split it now (2 stems). */
export async function ensureVocals(song: Song, onRun?: (run: MusicToolRun) => void): Promise<SongStem> {
  const have = vocalsStem(song)
  if (have && db.get('assets', have.assetId)) return have
  const stems = await splitSong(song, 2, onRun)
  const v = vocalsStem({ ...song, stems })
  if (!v) throw new Error('No vocals came out of the split')
  return v
}

export const SPLITS: { value: StemOptions['split']; title: string; parts: string }[] = [
  { value: 2, title: '2 stems', parts: 'Vocals · Instrumental' },
  { value: 4, title: '4 stems', parts: 'Vocals · Drums · Bass · Other' },
  { value: 6, title: '6 stems', parts: 'Vocals · Drums · Bass · Guitar · Piano · Other' },
  { value: 'full', title: 'Full', parts: '6 stems + lead and backing vocals apart' }
]
