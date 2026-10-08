// "+ Voice": a song sung in one of the user's voices (`music:applyVoice`, and automatically after a render of a
// song with `voiceId`). ComfyUI's music models can't copy a voice, so after the render: split the vocals (the
// stems tool's vocal model) → convert them to the MusicVoice's sample with Seed-VC's 44.1 kHz f0-conditioned
// singing model → mix them back over the instrumental (vocal level matched to the original vocals, the whole
// song matched to the render's loudness, a gentle limiter). The song's audio becomes the new asset;
// `originalAssetId` keeps the render, which stays playable if anything fails (`voiceStage` 'error').
//
// Seed-VC (https://github.com/Plachtaa/seed-vc, GPL-3.0) is never bundled: its code is downloaded at a pinned
// commit into `<voice-engine>/seed-vc/src` and its weights (≈2.4 GB, Hugging Face) into `seed-vc/checkpoints` when
// the user installs the voice tool; `music_tools.py voice` runs its unmodified inference.py.
import { shell } from 'electron'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MusicToolRun, Song } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { db } from '../../store'
import { newAssetPath, registerAsset } from '../assets'
import { engineDir } from '../voice/engine'
import { atempoChain, editAudio, measureLoudness } from './edit'
import { ffmpeg, hasFilter, needFfmpeg, num } from './ffmpeg'
import { modelsDir, progressInto, registerToolHooks, runScript, startJob, toolEnv, toolInstalled, update, workRoot, type Job, type ProcHolder } from './tools'

const MB = 1024 * 1024

/** The Seed-VC commit Stitch runs (bump deliberately: its inference.py is called with these flags). */
export const SEEDVC = { repo: 'Plachtaa/seed-vc', sha: '51383efd921027683c89e5348211d93ff12ac2a8' }
/** DiT singing model 783 MB + Whisper small 922 + BigVGAN 466 + RMVPE 173 + CAM++ 27 (+ configs). */
const WEIGHT_BYTES = 2375 * MB
const DIFFUSION_STEPS = 40

export const INSTALL_HINT = 'Install the singing voice tool (music studio → Library → Voices → Install voice tool) to sing songs in your voices. The song keeps its original vocals.'

const home = (): string => join(engineDir(), 'seed-vc')
const srcDir = (): string => join(home(), 'src')
const pinFile = (): string => join(srcDir(), '.stitch-pin')
const refCache = (): string => join(engineDir(), 'music-voice-refs')

function sourceReady(): boolean {
  try {
    return existsSync(join(srcDir(), 'inference.py')) && readFileSync(pinFile(), 'utf8').trim() === SEEDVC.sha
  } catch {
    return false
  }
}

const weightsReady = (): boolean => existsSync(join(home(), 'weights.json'))

// ─── Install ─────────────────────────────────────────────────────────────────

/** The files of the pinned commit Stitch needs: inference.py, its helpers, modules/ and configs/. */
const wanted = (p: string): boolean => p === 'inference.py' || p === 'hf_utils.py' || p === 'LICENSE' || p.startsWith('modules/') || p.startsWith('configs/')

async function fetchSource(onStep: (label: string) => void, holder: ProcHolder): Promise<void> {
  if (sourceReady()) return
  onStep('Downloading Seed-VC (GPL-3.0) from GitHub')
  const headers = { 'User-Agent': 'Stitch', Accept: 'application/vnd.github+json' }
  const res = await fetch(`https://api.github.com/repos/${SEEDVC.repo}/git/trees/${SEEDVC.sha}?recursive=1`, { headers, signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`Couldn't list Seed-VC's files on GitHub (HTTP ${res.status})`)
  const tree = (await res.json()) as { tree?: { path: string; type: string; size?: number }[]; truncated?: boolean }
  const files = (tree.tree ?? []).filter((e) => e.type === 'blob' && wanted(e.path) && (e.size ?? 0) < 8 * MB)
  if (!files.some((f) => f.path === 'inference.py')) throw new Error('Seed-VC’s inference.py is missing from that commit')
  const tmp = `${srcDir()}.part`
  rmSync(tmp, { recursive: true, force: true })
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      if (holder.canceled) throw new Error('Install canceled')
      const f = files[next++]
      const r = await fetch(`https://raw.githubusercontent.com/${SEEDVC.repo}/${SEEDVC.sha}/${f.path}`, { headers: { 'User-Agent': 'Stitch' }, signal: AbortSignal.timeout(60_000) })
      if (!r.ok) throw new Error(`Couldn't download Seed-VC's ${f.path} (HTTP ${r.status})`)
      const buf = Buffer.from(await r.arrayBuffer())
      if (f.size !== undefined && buf.length !== f.size) throw new Error(`Seed-VC's ${f.path} came down incomplete`)
      const dest = join(tmp, ...f.path.split('/'))
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, buf)
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker))
  writeFileSync(join(tmp, '.stitch-pin'), SEEDVC.sha)
  rmSync(srcDir(), { recursive: true, force: true })
  renameSync(tmp, srcDir())
}

async function fetchWeights(onStep: (label: string) => void, holder: ProcHolder): Promise<void> {
  if (weightsReady()) return
  onStep('Downloading the singing voice models (≈2.4 GB)')
  mkdirSync(home(), { recursive: true })
  const env = await toolEnv(await needFfmpeg())
  await runScript(holder, ['voice-fetch', '--home', home()], env, (l) => {
    if (l.activity) onStep(l.activity)
  })
  if (!weightsReady()) throw new Error('The singing voice models did not finish downloading')
}

// ─── Songs ───────────────────────────────────────────────────────────────────

/** The render a voice is applied to: the song's audio, or the render it was converted from. */
function renderOf(song: Song): Asset | null {
  const cur = song.assetId ? db('assets').get(song.assetId) : null
  const from = typeof cur?.params?.voiceOf === 'string' ? db('assets').get(cur.params.voiceOf) : null
  const render = from ?? cur ?? (song.originalAssetId ? db('assets').get(song.originalAssetId) : null)
  return render && existsSync(render.path) ? render : null
}

function patchSong(id: ID, patch: Partial<Song>): void {
  if (db('songs').get(id)) db('songs').patch(id, { ...patch, updatedAt: Date.now() })
}

export function applyVoice(songId: ID, opts?: { voiceId?: ID; semitones?: number }): MusicToolRun {
  const song = db('songs').get(songId)
  if (!song) throw new Error('That song is gone')
  const voiceId = opts?.voiceId ?? song.voiceId
  if (!voiceId) throw new Error('Pick a voice to sing it in')
  const voice = db('musicVoices').get(voiceId)
  const sample = voice ? db('assets').get(voice.sampleAssetId) : null
  if (!voice || !sample || !existsSync(sample.path)) throw new Error('That voice (or its sample) is gone')
  const render = renderOf(song)
  if (!render) throw new Error('This song has no audio yet')
  if (!toolInstalled('voice')) {
    patchSong(songId, { voiceId, voiceStage: 'error', voiceError: INSTALL_HINT })
    throw new Error(INSTALL_HINT)
  }
  const semitones = typeof opts?.semitones === 'number' && Number.isFinite(opts.semitones) ? Math.max(-24, Math.min(24, Math.round(opts.semitones))) : undefined
  patchSong(songId, { voiceId, voiceStage: 'pending', voiceError: undefined })
  return startJob('voice', render.id, songId, { voiceId, semitones })
}

/**
 * A song's render is in (services/comfy/music-jobs.ts): sing it in its voice. Runs for a first render and for a
 * new render ("Try again") of a song that was converted before; never twice for the same render.
 */
export function voiceAfterRender(songId: ID): void {
  const song = db('songs').get(songId)
  if (!song?.voiceId || song.instrumental || song.trashedAt || song.status !== 'done' || song.voiceStage === 'pending' || song.voiceStage === 'running') return
  const render = song.assetId ? db('assets').get(song.assetId) : null
  if (!render || render.params?.voiceOf) return
  if (song.voiceStage && song.originalAssetId === render.id) return
  if (!toolInstalled('voice')) return patchSong(songId, { voiceStage: 'error', voiceError: INSTALL_HINT })
  try {
    applyVoice(songId)
  } catch (err) {
    patchSong(songId, { voiceStage: 'error', voiceError: err instanceof Error ? err.message : String(err) })
  }
}

// ─── Running ─────────────────────────────────────────────────────────────────

const loud = async (ff: string, path: string): Promise<number | undefined> => {
  const m = await measureLoudness(ff, path, -14).catch(() => null)
  const v = Number(m?.input_i)
  return Number.isFinite(v) ? v : undefined
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/**
 * Converted vocals over the instrumental: vocals at the original vocals' loudness, the instrumental as it was
 * (pitch-shifted along when the voice was moved by a non-octave interval), the result at the render's loudness.
 */
async function mixBack(ff: string, o: { converted: string; vocals: string; instrumental: string; render: string; shift: number; work: string; out: string }): Promise<void> {
  const [lv, lc] = await Promise.all([loud(ff, o.vocals), loud(ff, o.converted)])
  const vocalGain = lv !== undefined && lc !== undefined ? clamp(lv - lc, -12, 12) : 0
  let inst = 'anull'
  if (o.shift % 12 !== 0) {
    const f = Math.pow(2, o.shift / 12)
    inst = (await hasFilter('rubberband')) ? `rubberband=pitch=${num(f)}:pitchq=quality:channels=together` : ['asetrate=44100*' + num(f), 'aresample=44100', ...atempoChain(1 / f)].join(',')
  }
  const fmt = 'aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo'
  const mix = join(o.work, 'mix.wav')
  await ffmpeg(ff, [
    '-i', o.converted, '-i', o.instrumental,
    '-filter_complex', `[0:a]${fmt},volume=${num(vocalGain)}dB[v];[1:a]${fmt},${inst}[i];[v][i]amix=inputs=2:normalize=0:duration=longest:dropout_transition=0[out]`,
    '-map', '[out]', '-c:a', 'pcm_f32le', mix
  ])
  const [lr, lm] = await Promise.all([loud(ff, o.render), loud(ff, mix)])
  const glue = lr !== undefined && lm !== undefined ? clamp(lr - lm, -6, 6) : 0
  await ffmpeg(ff, ['-i', mix, '-af', `volume=${num(glue)}dB,alimiter=limit=0.97:level=disabled:attack=5:release=80`, '-c:a', 'flac', '-sample_fmt', 's16', '-map_metadata', '-1', o.out])
}

/** Vocals + instrumental of the render: the song's own 2-stem split of this render when it has one, else a new split. */
async function splitRender(job: Job, song: Song, render: Asset, env: NodeJS.ProcessEnv, ff: string, work: string): Promise<{ vocals: string; instrumental: string }> {
  const stem = (label: string): string | undefined => {
    const s = song.stems?.find((x) => x.label === label)
    const a = s ? db('assets').get(s.assetId) : null
    return a && a.params?.stemOf === render.id && existsSync(a.path) ? a.path : undefined
  }
  const [v, i] = [stem('Vocals'), stem('Instrumental')]
  if (v && i) return { vocals: v, instrumental: i }
  // Trying several voices on one song splits it once.
  const key = join(refCache(), `split-${render.id}-${Math.round(statSync(render.path).mtimeMs)}`)
  const cached = { vocals: `${key}-vocals.flac`, instrumental: `${key}-instrumental.flac` }
  if (existsSync(cached.vocals) && existsSync(cached.instrumental)) return cached
  update(job, { activity: 'Separating the vocals' })
  const input = join(work, 'song.wav')
  await ffmpeg(ff, ['-i', render.path, '-map', '0:a:0', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_f32le', input])
  const res = await runScript(job, ['stems', '--input', input, '--out', join(work, 'song'), '--split', '2', '--models', modelsDir()], env, progressInto(job, 0.02, 0.3))
  const vocals = res.stems?.find((s) => s.label === 'Vocals')?.path
  const instrumental = res.stems?.find((s) => s.label === 'Instrumental')?.path
  if (!vocals || !instrumental) throw new Error('The vocal split wrote no stems')
  mkdirSync(refCache(), { recursive: true })
  copyFileSync(vocals, cached.vocals)
  copyFileSync(instrumental, cached.instrumental)
  return cached
}

/** The voice sample's vocals only (music or noise under a sample would colour the voice), cached per sample file. */
async function referenceVocals(job: Job, sample: Asset, env: NodeJS.ProcessEnv, ff: string, work: string): Promise<string> {
  const cached = join(refCache(), `${sample.id}-${Math.round(statSync(sample.path).mtimeMs)}.flac`)
  if (existsSync(cached)) return cached
  update(job, { activity: 'Cleaning up the voice sample' })
  const input = join(work, 'voice.wav')
  await ffmpeg(ff, ['-i', sample.path, '-map', '0:a:0', '-ac', '2', '-ar', '44100', '-t', '120', '-c:a', 'pcm_f32le', input])
  const res = await runScript(job, ['stems', '--input', input, '--out', join(work, 'voice'), '--split', '2', '--models', modelsDir()], env, progressInto(job, 0.3, 0.38))
  const vocals = res.stems?.find((s) => s.label === 'Vocals')?.path
  if (!vocals) throw new Error('Could not read a voice from that sample')
  mkdirSync(refCache(), { recursive: true })
  copyFileSync(vocals, cached)
  return cached
}

async function runVoice(job: Job): Promise<void> {
  const songId = job.run.songId
  try {
    if (!songId) throw new Error('Voice conversion needs a song')
    if (!toolInstalled('voice')) throw new Error(INSTALL_HINT)
    const song = db('songs').get(songId)
    const render = db('assets').get(job.run.assetId)
    const voice = job.opts.voiceId ? db('musicVoices').get(job.opts.voiceId) : null
    const sample = voice ? db('assets').get(voice.sampleAssetId) : null
    if (!song) throw new Error('That song is gone')
    if (!render || !existsSync(render.path)) throw new Error('The song’s audio is gone')
    if (!voice || !sample || !existsSync(sample.path)) throw new Error('That voice (or its sample) is gone')
    update(job, { state: 'running', progress: 0, activity: 'Preparing the audio' }, true)
    patchSong(songId, { voiceStage: 'running', voiceError: undefined })
    const ff = await needFfmpeg()
    const env = await toolEnv(ff)
    const work = join(workRoot(), job.run.id)
    mkdirSync(work, { recursive: true })
    try {
      const { vocals, instrumental } = await splitRender(job, song, render, env, ff, work)
      if (job.canceled) throw new Error('canceled')
      const ref = await referenceVocals(job, sample, env, ff, work)
      if (job.canceled) throw new Error('canceled')
      const converted = join(work, 'converted.wav')
      const res = await runScript(
        job,
        ['voice', '--source', vocals, '--target', ref, '--out', converted, '--work', join(work, 'vc'), '--repo', srcDir(), '--home', home(), '--semitones', job.opts.semitones !== undefined ? String(job.opts.semitones) : 'auto', '--steps', String(DIFFUSION_STEPS)],
        { ...env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', MPLBACKEND: 'Agg' },
        progressInto(job, 0.38, 0.93)
      )
      const shift = res.shift ?? job.opts.semitones ?? 0
      update(job, { activity: 'Mixing the new vocals in', progress: 0.94 })
      const title = song.title || render.name
      const { id, path } = newAssetPath('audio', '.flac', `${title} ${voice.name}`)
      await mixBack(ff, { converted, vocals, instrumental, render: render.path, shift, work, out: path })
      const asset = await registerAsset(id, path, 'audio', {
        name: `${title} (${voice.name})`,
        source: 'edited',
        prompt: render.prompt,
        origin: { type: 'music', id: songId },
        params: { voiceOf: render.id, voiceId: voice.id, semitones: shift, steps: DIFFUSION_STEPS, sourceF0: res.sourceF0 ?? null, targetF0: res.targetF0 ?? null, seedVc: SEEDVC.sha }
      })
      let result = asset
      if (!newerRender(songId, render.id, song.assetId)) {
        const fresh = db('songs').get(songId)
        const now = fresh?.assetId ? db('assets').get(fresh.assetId) : null
        // The render was evened out (Remaster / Add Instrumental) while it was converted: so is the voiced song, and
        // only that version is kept.
        if (now && now.id !== render.id && sameRender(now, render.id)) {
          update(job, { activity: 'Evening out the loudness', progress: 0.97 })
          const lufs = (now.params as { edit?: { lufs?: number } } | undefined)?.edit?.lufs ?? -14
          const even = await editAudio({ op: 'normalize', assetId: asset.id, lufs }, { name: asset.name, songId })
          result = db('assets').put({ ...even, params: { ...even.params, voiceOf: render.id, voiceId: voice.id, semitones: shift } })
          db('assets').delete(asset.id)
          void shell.trashItem(asset.path).catch(() => {})
        }
        patchSong(songId, { assetId: result.id, originalAssetId: now && sameRender(now, render.id) ? now.id : render.id, voiceId: voice.id, voiceStage: 'done', voiceError: undefined, duration: result.duration ?? fresh?.duration })
      }
      update(job, { state: 'done', progress: 1, activity: undefined, resultAssetId: result.id, finishedAt: Date.now() }, true)
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (songId && !newerRender(songId, job.run.assetId)) patchSong(songId, { voiceStage: 'error', voiceError: job.canceled || /cancel/i.test(msg) ? 'Canceled' : msg })
    throw err
  }
}

/**
 * A new render ("Try again") landed while this one was being converted: this result stays in the library, the
 * song keeps the new render and its own conversion starts. True when that happened.
 */
function newerRender(songId: ID, renderId: ID, startedWith?: ID): boolean {
  const fresh = db('songs').get(songId)
  const cur = fresh?.assetId ? db('assets').get(fresh.assetId) : null
  if (!fresh || !cur || sameRender(cur, renderId) || sameRender(cur, startedWith) || cur.params?.voiceOf) return false
  patchSong(songId, { voiceStage: undefined, voiceError: undefined })
  voiceAfterRender(songId)
  return true
}

/** `a` is the render itself, or its loudness-normalized copy (Remaster / Add Instrumental even out a fresh render). */
function sameRender(a: Asset | null | undefined, renderId: ID | undefined): boolean {
  if (!a || !renderId) return false
  if (a.id === renderId) return true
  const p = a.params as { edit?: { op?: string }; editedFrom?: ID[] } | undefined
  return p?.edit?.op === 'normalize' && !!p.editedFrom?.includes(renderId)
}

/** Songs left mid-conversion by a quit; cached splits and voice prompts nobody used for two weeks. */
function settleStale(): void {
  for (const s of db('songs').list()) {
    if (s.voiceStage === 'pending' || s.voiceStage === 'running') patchSong(s.id, { voiceStage: 'error', voiceError: 'Stitch closed before the voice was done — try again.' })
    // Half made when Stitch (or the phone that started it) closed: still being written, queued or rendering with no
    // render behind it any more (a quick edit has none; a render interrupted at startup is closed out silently).
    if (s.status === 'writing' || s.status === 'queued' || s.status === 'rendering') {
      const job = s.jobId ? db('jobs').get(s.jobId) : null
      const live = !!job && (job.status === 'queued' || job.status === 'running')
      if (!live && job?.status !== 'done') patchSong(s.id, { status: 'error', error: 'Stitch closed before it was done — try again.' })
    }
  }
  try {
    for (const f of readdirSync(refCache())) {
      const p = join(refCache(), f)
      if (Date.now() - statSync(p).atimeMs > 14 * 86_400_000) rmSync(p, { force: true })
    }
  } catch {
    /* no cache yet */
  }
}

export function initVoice(): void {
  registerToolHooks('voice', {
    requires: ['stems'],
    afterInstall: async (onStep, holder) => {
      await fetchSource(onStep, holder)
      await fetchWeights(onStep, holder)
    },
    ready: () => sourceReady() && weightsReady(),
    missingBytes: () => (weightsReady() ? 0 : WEIGHT_BYTES) + (sourceReady() ? 0 : 1 * MB),
    run: runVoice
  })
  setTimeout(settleStale, 5_000)
}
