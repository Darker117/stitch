// Gen Space → Long scene: up to 3 minutes as consecutive 15 s clips (`@shared/long-scene`, `lib/long-scene.ts`) — the
// length, the clips' beats (written by the text model, or by hand), what runs where, and the cards of this timeline's
// scenes: each clip as it comes in, Stop / Continue, and the joined video (drag it onto the timeline, or it's put there).
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Check, Clapperboard, Film, Play, RotateCcw, Square, Wand2, X } from 'lucide-react'
import type { Character, RecipeInfo } from '@shared/types'
import { clockOf, joinedSeconds, planSegments, sceneStatusText, SCENE_MAX, SEGMENT_MAX, type LongScene } from '@shared/long-scene'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { etaWords, finishWords, jobSeconds } from '@/lib/render-eta'
import { resolveQuality, type VideoQuality } from '@shared/video-quality'
import { useRenderShared, useRenderVram } from '@/components/video-quality'
import { ease, spring } from '@/lib/motion'
import { continueScene, nextModel, planBeats } from '@/lib/long-scene'
import { db, useCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { Button, IconButton } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Slider } from '@/components/ui/controls'
import { ProgressBar, Spinner } from '@/components/ui/misc'
import { NsfwVeil, useAssetNsfw } from '@/components/nsfw'
import { MeshArt } from '@/components/art'
import { InstallMissingButton } from '../models/install'
import { endAssetDrag, startAssetDrag } from './helpers'
import { appendAsset } from './actions'

export interface LongSceneDraft {
  seconds: number
  /** The clips' beats as planned / edited (stale when the length changed). */
  beats: string[]
}

export const NO_SCENE: LongSceneDraft = { seconds: 60, beats: [] }

/** The length, the beats and what runs where. */
export function LongSceneForm({ value, onChange, recipe, prompt, people, quality }: { value: LongSceneDraft; onChange: (v: LongSceneDraft) => void; recipe: RecipeInfo; prompt: string; people: Character[]; quality?: string }): React.JSX.Element {
  const recipes = useGen((s) => s.recipes)
  const jobs = useGen((s) => s.jobs)
  const vram = useRenderVram()
  const shared = useRenderShared()
  const next = recipes.find((r) => r.id === nextModel(recipe.id))
  const [planning, setPlanning] = useState(false)
  const seconds = useMemo(() => planSegments(value.seconds), [value.seconds])
  const fresh = value.beats.length === seconds.length
  // this PC's own render times at the quality chosen (FastH3 Omni, like FastH3, renders in 8 steps)
  const q = (quality ?? 'auto') as VideoQuality
  const preset = resolveQuality(q, vram, shared)
  const est = useMemo(() => {
    const list = Object.values(jobs)
    return seconds.reduce((t, s, i) => t + jobSeconds(i === 0 ? recipe : next, { videoQuality: q, duration: s }, list, vram, shared), 0)
  }, [jobs, seconds, recipe, next, q, vram])
  const plan = async (): Promise<void> => {
    if (!prompt.trim()) return void toast.info('Describe the scene first', 'The prompt says what happens; the text model splits it into the clips.')
    setPlanning(true)
    try {
      onChange({ ...value, beats: await planBeats(prompt, seconds, people) })
    } catch (err) {
      toast.error('Couldn’t plan the clips', errorText(err))
    } finally {
      setPlanning(false)
    }
  }
  let at = 0
  return (
    <div className="mt-2.5 flex flex-col gap-2.5 rounded-xl border border-line bg-white/[0.02] p-2.5">
      <div className="flex items-center gap-1.5">
        <Clapperboard className="size-3.5 text-fg-3" />
        <span className="label-caps flex-1">Long scene</span>
        <span className="font-mono text-[11px] text-fg tabular-nums">
          {clockOf(joinedSeconds(seconds))} · {seconds.length} {seconds.length === 1 ? 'clip' : 'clips'}
        </span>
      </div>
      <Slider value={value.seconds} min={SEGMENT_MAX} max={SCENE_MAX} step={SEGMENT_MAX} onChange={(v) => onChange({ seconds: v, beats: value.beats })} className="h-7" aria-label="Scene length" />
      <div className="text-[10.5px] leading-snug text-fg-3">
        Clip 1 with {recipe.name}
        {seconds.length > 1 ? `; clips 2–${seconds.length} with ${next?.name ?? 'FastH3 Omni'}, each starting on the clip before’s last frame with it as a reference — people, place and voices carry on.` : '.'} Then they’re joined into one video.
      </div>
      <div className="text-[10.5px] leading-snug text-fg-3">
        <span className="text-fg-2">
          {etaWords(est).replace(/^about/, 'About')} on this PC{preset ? ` at ${preset[0].toUpperCase()}${preset.slice(1)}` : ''}
        </span>{' '}
        — done {finishWords(est)}.{preset === 'best' && seconds.length > 1 && est > 2 * 3600 ? ' Balanced quality renders the clips several times faster.' : ''}
      </div>
      {seconds.length > 1 && next && !next.available && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/25 bg-warning/[0.06] px-2.5 py-1.5 text-[11px] text-fg-2">
          <AlertTriangle className="mt-0.5 size-3 shrink-0 text-warning" />
          <span className="min-w-0 flex-1">The clips after the first need FastH3 Omni (or H3 Reference).</span>
          <InstallMissingButton recipe={next} className="-my-0.5 shrink-0" />
        </div>
      )}
      <div className="flex items-center justify-between">
        <span className="text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">What happens in each clip</span>
        <button onClick={() => void plan()} disabled={planning} className="flex items-center gap-1 text-[11.5px] font-semibold text-accent transition hover:brightness-125 disabled:opacity-40">
          {planning ? <Spinner className="size-3" /> : <Wand2 className="size-3" />} {fresh ? 'Plan again' : 'Plan the clips'}
        </button>
      </div>
      {fresh ? (
        <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-1">
          {value.beats.map((b, i) => {
            const from = at
            at += seconds[i]
            return (
              <div key={i} className="flex flex-col gap-1">
                <span className="font-mono text-[10px] text-fg-3 tabular-nums">
                  {i + 1} · {clockOf(from)}–{clockOf(at)}
                </span>
                <Textarea value={b} onChange={(e) => onChange({ ...value, beats: value.beats.map((x, j) => (j === i ? e.target.value : x)) })} minRows={2} maxRows={6} className="text-[12px]" aria-label={`Clip ${i + 1}`} />
              </div>
            )
          })}
        </div>
      ) : (
        <p className="text-[11px] leading-snug text-fg-3">{seconds.length > 1 ? 'Plan the clips to read and change them first — or Make the scene and your text model plans them as it starts.' : 'One clip: the prompt is what happens.'}</p>
      )}
    </div>
  )
}

function SegmentStrip({ scene }: { scene: LongScene }): React.JSX.Element {
  const jobs = useGen((s) => s.jobs)
  return (
    <div className="flex gap-0.5">
      {scene.segments.map((s) => {
        const job = s.jobId ? jobs[s.jobId] : undefined
        const p = job?.progress ? job.progress.value / Math.max(1, job.progress.max) : undefined
        return (
          <span key={s.index} title={`Clip ${s.index + 1}${s.error ? ` — ${s.error}` : ''}`} className={cn('relative h-2 flex-1 overflow-hidden rounded-full', s.status === 'done' ? 'bg-grad' : s.status === 'failed' ? 'bg-danger/70' : 'milled')}>
            {s.status === 'rendering' && <motion.span className="absolute inset-y-0 left-0 bg-[color-mix(in_oklab,var(--accent)_60%,transparent)]" animate={{ width: `${Math.round((p ?? 0.15) * 100)}%` }} transition={{ duration: 0.4, ease }} />}
          </span>
        )
      })}
    </div>
  )
}

/** The joined video (drag it onto the timeline) — or, while it's being made, the newest clip so far. */
function Thumb({ scene }: { scene: LongScene }): React.JSX.Element {
  const latest = [...scene.segments].reverse().find((s) => s.clipId)?.clipId
  const asset = useDoc('assets', scene.joinedId ?? latest)
  const nsfw = useAssetNsfw(asset ?? undefined)
  const joined = !!scene.joinedId && asset?.id === scene.joinedId
  return (
    <div
      draggable={joined}
      onDragStart={(e) => asset && startAssetDrag(e, asset)}
      onDragEnd={endAssetDrag}
      className={cn('relative aspect-video w-[92px] shrink-0 overflow-hidden rounded-lg bg-black/40 ring-1 ring-line', joined && 'cursor-grab active:cursor-grabbing')}
      title={joined ? `${asset?.name} — drag it onto the timeline` : undefined}
    >
      {asset?.thumbPath ? (
        <NsfwVeil state={nsfw} pill={false} className="absolute inset-0">
          <img src={fileUrl(asset.thumbPath)} alt="" draggable={false} className={cn('pointer-events-none size-full object-cover', !joined && 'opacity-60')} />
        </NsfwVeil>
      ) : (
        <MeshArt seed={scene.id} className="absolute inset-0" />
      )}
      {joined ? (
        <span className="absolute bottom-1 left-1 rounded-md bg-black/60 px-1 py-px font-mono text-[9.5px] text-white tabular-nums">{clockOf(asset?.duration ?? 0)}</span>
      ) : (
        <span className="absolute inset-0 grid place-items-center text-white/80">{scene.status === 'rendering' || scene.status === 'stitching' ? <Spinner className="size-4" /> : <Film className="size-4" />}</span>
      )}
    </div>
  )
}

function SceneCard({ scene }: { scene: LongScene }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const joinedAsset = useDoc('assets', scene.joinedId)
  const done = scene.segments.filter((s) => s.status === 'done').length
  const running = scene.status === 'rendering' || scene.status === 'stitching'
  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await fn()
    } catch (err) {
      toast.error('Couldn’t do that', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <motion.div layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.97 }} transition={spring} className="glass flex flex-col gap-2 rounded-xl p-2">
      <div className="flex items-start gap-2.5">
        <Thumb scene={scene} />
        <div className="min-w-0 flex-1 py-0.5">
          <div className="line-clamp-2 text-[12px] leading-snug font-semibold">{scene.title}</div>
          <div className={cn('mt-0.5 truncate text-[10.5px]', scene.status === 'paused' ? 'text-danger' : 'text-fg-3')} title={scene.error}>
            {sceneStatusText(scene)}
          </div>
          {joinedAsset && !scene.placed && (
            <button onClick={() => (appendAsset(joinedAsset), db.patch('longScenes', scene.id, { placed: true }))} className="mt-1 flex items-center gap-1 text-[11px] font-semibold text-accent transition hover:brightness-125">
              <Play className="size-2.5" /> Put on the timeline
            </button>
          )}
        </div>
        {running ? (
          <IconButton label="Stop the scene" size="xs" disabled={busy} onClick={() => void act(() => invoke('scene:stop', scene.id))}>
            <Square className="size-3" />
          </IconButton>
        ) : scene.status !== 'done' ? (
          <Button size="xs" variant="secondary" icon={<RotateCcw className="size-3" />} loading={busy} onClick={() => void act(() => continueScene(scene))}>
            Continue
          </Button>
        ) : (
          <Check className="size-4 text-success" />
        )}
        <IconButton label="Remove the scene" size="xs" onClick={() => db.remove('longScenes', scene.id)}>
          <X className="size-3" />
        </IconButton>
      </div>
      <SegmentStrip scene={scene} />
      {scene.status === 'stitching' && <ProgressBar value={undefined} />}
    </motion.div>
  )
}

/** This timeline's long scenes, newest first. */
export function SceneCards({ timelineId }: { timelineId: string }): React.JSX.Element | null {
  const scenes = useCollection('longScenes')
  const mine = useMemo(() => scenes.filter((s) => s.timelineId === timelineId).sort((a, b) => b.createdAt - a.createdAt), [scenes, timelineId])
  if (!mine.length) return null
  return (
    <>
      <div className="mt-4 flex items-center justify-between">
        <span className="label-caps">Long scenes</span>
        <span className="text-[10.5px] text-fg-3">{mine.filter((s) => s.status === 'rendering' || s.status === 'stitching').length} running</span>
      </div>
      <div className="mt-2 flex flex-col gap-2">
        <AnimatePresence initial={false}>
          {mine.map((s) => (
            <SceneCard key={s.id} scene={s} />
          ))}
        </AnimatePresence>
      </div>
    </>
  )
}
