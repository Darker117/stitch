// App tools: video — clips with native sound (MiniMax H3): from a prompt, from a first frame, with saved characters
// (their reference pictures and voices; a keyframe first when the reference model isn't there), and a picture or the
// end of a clip brought to life. The other video models (LTX-2 with its own sound, Wan 2.2, HunyuanVideo 1.5,
// Kandinsky 5, LTX-Video) when asked for by id, or on a PC without H3 (`autoVideo`). Renders run as automations
// (`lib/flows.ts`).
import { Clapperboard, Film, Play, WandSparkles } from 'lucide-react'
import type { Character, GenJob, GenRequest, ID, RecipeInfo } from '@shared/types'
import { clockOf, joinedSeconds, planSegments, sceneStatusText, type LongScene } from '@shared/long-scene'
import { EDIT_KINDS, editKindOf, VIDEO_EDIT_RECIPE } from '@shared/video-edit'
import { continueScene, nextModel, startLongScene } from '@/lib/long-scene'
import { invoke } from '@/lib/api'
import { animateScene, autoVideo, characterRefs, clipPath, hasRefModel, isRefRecipe, refRecipeId } from '@/lib/characters'
import { fitSpan, lipSyncAudio, lipSyncLine, lipSyncPass, needsLipSyncPass, sentences, spanSeconds, stemSplitter, vocalsStemOf, withLipSync, SPAN_MAX, type LipSyncMode } from '@/lib/lip-sync'
import { db } from '@/stores/db'
import { promptFormat } from '@/lib/prompt-format'
import { hasVoice } from '@/lib/voice-refs'
import type { FlowRun } from '@/lib/flows'
import { useGen } from '@/stores/gen'
import { nearestAspect } from '@/features/generate/extend'
import { asset, fail, findCharacters, lookup, num, ok, originOf, renderResult, shouldWait, str, toolFlow, WAIT_PARAM } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { need, notReady, recipesNow, renderInFlow } from './media-util'
import { findTimeline } from './studio'

const VIDEO_ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4']
/** Video models besides H3 an agent can ask for by id (`services/comfy/video-models.ts`, `any-models.ts`). */
const OTHER_VIDEO = ['ltx2-video', 'any-wan', 'hunyuan-video-15', 'kandinsky5-video', 'any-ltxv']
const hasParam = (r: RecipeInfo, key: string): boolean => r.params.some((p) => p.key === key)

/** The other video model a call runs on: the one asked for, else Automatic's on a PC without H3; `error` when it can't. */
function otherVideo(asked: string, recipes: RecipeInfo[]): { recipe?: RecipeInfo; error?: string } {
  if (OTHER_VIDEO.includes(asked)) {
    const r = recipes.find((x) => x.id === asked)
    return r?.available ? { recipe: r } : { error: r ? notReady(r) : `${asked} isn’t installed — install it under Models (or leave model out).` }
  }
  return asked ? {} : { recipe: autoVideo() }
}

export function guide(): string {
  return `- Video prompts (MiniMax H3): ${promptFormat('h3-fast').guide} Only a clip that is meant to cut numbers its shots ("[Shot 1] … [Shot 2] At 00:02.5 the camera cuts to …"); otherwise it is one continuous take. When nobody speaks, say every mouth stays closed (H3 makes up speech otherwise). Animating a picture of people, a last frame (last_frame_asset_id) made from it by the image editor keeps them on-model. Durations 4–8 s work best.\n- To animate a picture you made, pass its asset id as first_frame_asset_id (or use animate_image).
- A song or recording the user gives (attached audio, or a song by title): pass it as audio with the part to use (audio_start / audio_end, up to 15 s) and the characters — the clip follows it from the first frame and their lips move with it (lip_sync sung / spoken), or music = it just plays under the shot. Sung clips lip-sync to the song's vocals alone (split out with the stem splitter, then cut at the same part) and get the whole song back as their sound.
- Longer than 15 s (up to 3 minutes) in one go: long_scene — consecutive clips joined into one video, each later clip on a reference model (FastH3 Omni, else H3 Reference) carrying the one before on (its last frame + the clip as a reference, the characters' sheets and voices). Pass the whole scene as the prompt (or beats, one per 15 s) and the characters; it runs in the background.
- A whole music video from a full song the user uploads: use the Director (production kind music-video with the song, then finish_production) — it splits the vocals out, cuts them per shot and renders each lip-synced shot on a reference model (FastH3 Omni, else H3 Reference) with the characters' sheets.`
}

/**
 * A clip through `animateScene` (keyframe then FastH3, or a reference model with the characters): waits for it, or returns
 * once its first render is queued and lets the rest run (the plan is released when it ends).
 */
async function animateInFlow(run: FlowRun, opts: Omit<Parameters<typeof animateScene>[0], 'pin' | 'step' | 'onStage'>, ctx: AppToolContext, wait: boolean): Promise<{ jobIds: ID[]; assets: ID[]; errors: string[]; waiting: boolean }> {
  const jobIds: ID[] = []
  let started: (id: ID) => void = () => {}
  const first = new Promise<ID>((resolve) => (started = resolve))
  const final = animateScene({
    ...opts,
    pin: run.pin,
    step: run.step,
    onStage: (_stage, job: GenJob) => {
      jobIds.push(job.id)
      ctx.onJobs?.([...jobIds])
      started(job.id)
    }
  }).finally(() => run.done())
  if (!wait) {
    final.catch(() => {})
    await Promise.race([first, final])
    return { jobIds: [...jobIds], assets: [], errors: [], waiting: true }
  }
  const done = await final
  return { jobIds, assets: done.status === 'done' ? done.outputs : [], errors: done.status === 'done' ? [] : [done.error ?? done.status], waiting: false }
}

/** An audio file by id or name, or a song's audio by its id or title. */
function audioOf(v: unknown): import('@shared/types').Asset | undefined {
  const ref = str(v).trim()
  if (!ref) return undefined
  const a = db.get('assets', ref)
  if (a?.kind === 'audio') return a
  const songs = db.all('songs').filter((s) => !s.trashedAt && s.assetId)
  const q = ref.toLowerCase()
  const song = db.get('songs', ref) ?? songs.find((s) => s.title?.toLowerCase() === q) ?? songs.find((s) => s.title?.toLowerCase().includes(q))
  const fromSong = song?.assetId ? db.get('assets', song.assetId) : undefined
  if (fromSong) return fromSong
  const bare = (n: string): string => n.toLowerCase().replace(/\.[a-z0-9]{2,5}$/, '')
  return db.all('assets').find((x) => x.kind === 'audio' && !!x.name && (x.name.toLowerCase() === q || bare(x.name) === bare(q)))
}

const generateVideo: AppTool = {
  spec: {
    name: 'generate_video',
    group: 'video',
    core: true,
    generative: true,
    description:
      'Make a short clip WITH native audio (dialogue, sound effects, music) using MiniMax H3. Write the prompt as shots with camera moves and the soundscape; put spoken lines in quotes and say who speaks. Optionally start on a picture (first_frame_asset_id) and/or include saved characters (kept on-model, speaking in their voices). Give it a song or recording (audio, with the part it covers: audio_start / audio_end) and the clip follows it from the first frame — the characters sing it or say it, lips exactly on it (lip_sync), or it plays under the shot.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        duration: { type: 'number', minimum: 2, maximum: 15, description: 'Seconds (default 5).' },
        aspect: { type: 'string', enum: VIDEO_ASPECTS },
        first_frame_asset_id: { type: 'string', description: 'A picture to start on.' },
        last_frame_asset_id: { type: 'string', description: 'A picture to end on (FastH3).' },
        characters: { type: 'array', items: { type: 'string' }, description: 'Saved characters in the clip.' },
        model: { type: 'string', enum: ['h3-fast', 'h3-reference', 'h3-ref2va', ...OTHER_VIDEO], description: 'h3-reference = FastH3 Omni, h3-ref2va = H3 Reference (MiniMax’s own reference model, slower): both reference the characters’ pictures and voices. Default: a reference model (FastH3 Omni first) when characters have pictures and one is installed, else FastH3 from a keyframe. Others: ltx2-video = LTX-2 (its own sound, lips to the audio; GGUF builds for smaller GPUs), any-wan = Wan 2.1 / 2.2 (no sound), hunyuan-video-15 = HunyuanVideo 1.5, kandinsky5-video = Kandinsky 5, any-ltxv = LTX-Video (fast, no sound) — characters get a keyframe painted from their sheets first. A PC without H3 uses the first of these it has.' },
        audio: { type: 'string', description: 'A song or recording the clip follows from its first frame (an audio file’s id — one attached in the chat works — or a song’s id / title). The clip is as long as the part used.' },
        audio_start: { type: 'number', description: 'Seconds into the audio where the clip starts (default 0).' },
        audio_end: { type: 'number', description: `Seconds into the audio where it ends (default start + duration; at most ${SPAN_MAX} s after the start).` },
        lip_sync: { type: 'string', enum: ['sung', 'spoken', 'music'], description: 'sung = the characters sing the audio (default for songs), spoken = they say its words, music = it just plays under the shot.' },
        singers: { type: 'array', items: { type: 'string' }, description: 'Who sings / speaks it (default: the first character).' },
        vocals: { type: 'boolean', description: 'sung: lips on the song’s vocals alone, split out first (default true); false = the whole mix.' },
        install_tools: { type: 'boolean', description: 'Splitting the vocals needs the stem splitter: install it if it isn’t there (only after the user said yes).' },
        ...WAIT_PARAM
      },
      required: ['prompt']
    }
  },
  ui: { running: 'Making a video', done: 'Made a video', icon: Clapperboard, detail: 'prompt' },
  async run(args, ctx) {
    const prompt = str(args.prompt).trim()
    if (!prompt) return fail('Write a prompt.')
    await need('characters', 'assets')
    const recipes = await recipesNow()
    const chars = findCharacters(args.characters)
    const firstAsset = asset(args.first_frame_asset_id)
    if (args.first_frame_asset_id && !firstAsset) return fail(`No library item ${str(args.first_frame_asset_id)}.`)
    if (firstAsset && firstAsset.kind !== 'image') return fail('first_frame_asset_id must be a picture. To continue a clip, use animate_image with the clip — it starts on its last frame.')
    const last = asset(args.last_frame_asset_id)
    // The audio the clip follows: its part becomes the guide anchored from frame 0, and sets the length.
    const sound = audioOf(args.audio)
    if (args.audio && !sound) return fail(`No audio file or song “${str(args.audio)}” — pass an audio file’s id (one attached in the chat works) or a song’s id or title.`)
    const span = sound ? fitSpan({ assetId: sound.id, start: typeof args.audio_start === 'number' ? args.audio_start : 0, end: typeof args.audio_end === 'number' ? args.audio_end : (typeof args.audio_start === 'number' ? args.audio_start : 0) + num(args.duration, 2, 15, sound.duration && sound.duration < 8 ? sound.duration : 8) }) : undefined
    const duration = span ? spanSeconds(span) : num(args.duration, 2, 15, 5)
    const mode: LipSyncMode = ['sung', 'spoken', 'music'].includes(str(args.lip_sync)) ? (str(args.lip_sync) as LipSyncMode) : sound && (sound.duration ?? 0) <= 30 && sound.origin?.type !== 'music' ? 'spoken' : 'sung'
    const aspect = VIDEO_ASPECTS.includes(str(args.aspect)) ? str(args.aspect) : '16:9'
    const model = isRefRecipe(str(args.model)) || str(args.model) === 'h3-fast' ? str(args.model) : undefined
    const fast = recipes.find((r) => r.id === 'h3-fast')
    const path = isRefRecipe(model) || (!model && chars.length && clipPath({ characters: chars }) === 'reference') ? 'reference' : 'fast'
    // The reference model: the one asked for, else the one installed (FastH3 Omni, then H3 Reference).
    const refId = (isRefRecipe(model) ? model : refRecipeId()) ?? 'h3-reference'
    const ref = recipes.find((r) => r.id === refId)
    // another video model: asked for by id, or Automatic's on a PC without H3
    const otherPick = otherVideo(str(args.model), recipes)
    if (otherPick.error) return fail(otherPick.error)
    const other = otherPick.recipe
    if (other) {
      // (its own checks below)
    } else if (path === 'reference') {
      if (!ref?.available || refRecipeId(refId) !== refId) return fail(ref && !ref.available ? notReady(ref) : `${ref?.name ?? refId} isn’t installed — use h3-fast, or install FastH3 Omni or H3 Reference under Models.`)
      if (!chars.length) return fail(`${ref.name} works from saved characters — name them in \`characters\`.`)
    } else if (!fast?.available) return fail(fast ? notReady(fast) : 'No video model is available.')
    const dialogue = /"[^"]{2,}"/.test(prompt)
    // Their voices: references on the reference model, the quoted lines spoken as FastH3's audio guide.
    const voiced = chars.some((c) => hasVoice(c.voice)) && (path === 'reference' || dialogue)
    const run = await toolFlow(ctx, { video: { dialogue, refs: !other && path === 'reference', recipeId: other?.id ?? model }, ...(chars.length && !firstAsset && (other || path === 'fast') ? { image: {} } : {}), ...(voiced && !span ? { voice: {} } : {}) }, prompt)
    const wait = shouldWait(args, ctx)
    // Sung: the lips follow the vocals alone (split out first) and the clip gets the whole mix back as its sound.
    const vocals = !!span && mode === 'sung' && args.vocals !== false
    if (vocals && span && !vocalsStemOf(span.assetId) && args.install_tools !== true) {
      const tool = await stemSplitter()
      if (!tool.ready) {
        run.done()
        return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `Lip sync to a song works best on its vocals alone, and splitting them out needs the stem splitter, which isn’t installed (${tool.download ?? 'a one-time download'}). Ask the user; if they say yes, call again with install_tools: true — or with vocals: false to sync to the whole mix.` }) }
      }
    }
    const audio = span ? await lipSyncAudio(span, mode, { vocals, install: args.install_tools === true, origin: originOf(ctx), projectId: ctx.projectId }) : undefined
    const guide = audio?.guide
    const soundtrack = audio?.soundtrack ? { soundtrack: audio.soundtrack } : {}
    // Who sings / speaks the audio (named, else the first character).
    const named = Array.isArray(args.singers) ? args.singers.map(str).map((n) => n.trim()).filter(Boolean) : []
    const singers = mode === 'music' ? [] : (named.length ? chars.filter((c) => named.some((n) => c.id === n || c.name.toLowerCase().includes(n.toLowerCase()))) : []).map((c) => c.name)
    const line = span ? lipSyncLine(mode, singers.length ? singers : chars.slice(0, 1).map((c) => c.name)) : ''
    const words = (tags = ''): string => sentences(tags, prompt, line)
    const extra = {
      model: other ? other.name : path === 'reference' ? (ref?.name ?? 'FastH3 Omni') : 'FastH3',
      ...(chars.length ? { characters: chars.map((c) => c.name) } : {}),
      ...(span && sound ? { audio: `${sound.name} ${span.start}–${span.end} s`, lip_sync: mode, duration, ...(audio?.vocals ? { lips_on: 'the vocals alone; the clip keeps the whole song as its sound' } : {}) } : {})
    }
    if (other) {
      // only the settings it has; a guide it can't follow itself gets the lip-sync pass after it (when installed)
      const lastFrame = last?.kind === 'image' && hasParam(other, 'lastFrame') ? { lastFrame: last.id } : {}
      const r =
        !chars.length && !firstAsset
          ? await renderInFlow(
              run,
              'video',
              () => {
                const req: GenRequest = run.pin({
                  recipeId: other.id,
                  params: { prompt: words(), ...(hasParam(other, 'duration') ? { duration } : {}), ...(hasParam(other, 'aspect') ? { aspect } : {}), ...lastFrame, ...(guide && hasParam(other, 'voiceGuide') ? { voiceGuide: guide } : {}), ...soundtrack },
                  label: 'Video',
                  origin: originOf(ctx),
                  projectId: ctx.projectId
                })
                return useGen.getState().submit(guide && !hasParam(other, 'voiceGuide') && needsLipSyncPass(other) && lipSyncPass() ? withLipSync(req, guide) : req)
              },
              ctx,
              wait
            )
          : await animateInFlow(
              run,
              {
                prompt,
                characters: chars,
                duration,
                aspect,
                keyframeAssetId: firstAsset?.id,
                origin: originOf(ctx),
                projectId: ctx.projectId,
                videoRecipeId: other.id,
                videoParams: Object.keys(lastFrame).length ? lastFrame : undefined,
                ...(guide ? { voiceGuide: guide, autoVoices: false, voiceIds: mode === 'music' ? undefined : [], meta: soundtrack, promptFor: (_path: 'reference' | 'fast', tags: string) => words(tags) } : {})
              },
              ctx,
              wait
            )
      return renderResult(r, extra)
    }
    if (!chars.length && !firstAsset) {
      const r = await renderInFlow(
        run,
        'video',
        () =>
          useGen.getState().submit(
            run.pin({
              recipeId: 'h3-fast',
              params: { prompt: words(), duration, aspect, sizeFrom: 'aspect', ...(last?.kind === 'image' ? { lastFrame: last.id } : {}), ...(guide ? { voiceGuide: guide } : {}), ...soundtrack },
              label: 'Video',
              origin: originOf(ctx),
              projectId: ctx.projectId
            })
          ),
        ctx,
        wait
      )
      return renderResult(r, extra)
    }
    const r = await animateInFlow(
      run,
      {
        prompt,
        characters: chars,
        duration,
        aspect,
        keyframeAssetId: firstAsset?.id,
        origin: originOf(ctx),
        projectId: ctx.projectId,
        videoRecipeId: path === 'reference' ? refId : last?.kind === 'image' ? 'h3-fast' : model,
        videoParams: path === 'fast' && last?.kind === 'image' ? { lastFrame: last.id } : undefined,
        // The audio drives the lips: their own voices only when it's just music under the shot.
        ...(guide ? { voiceGuide: guide, autoVoices: false, voiceIds: mode === 'music' ? undefined : [], meta: soundtrack, promptFor: (_path: 'reference' | 'fast', tags: string) => words(tags) } : {})
      },
      ctx,
      wait
    )
    return renderResult(r, extra)
  }
}

const animateImage: AppTool = {
  spec: {
    name: 'animate_image',
    group: 'video',
    generative: true,
    description: 'Bring a picture to life as a clip with sound (FastH3; on a PC without H3, the video model it has — LTX-2 also makes sound), starting exactly on it. Given a clip, it continues from the clip’s last frame.',
    parameters: {
      type: 'object',
      properties: {
        asset_id: { type: 'string', description: 'The picture (or clip) to start from.' },
        prompt: { type: 'string', description: 'What happens: motion, camera, sound, quoted lines.' },
        duration: { type: 'number', minimum: 2, maximum: 15, description: 'Seconds (default 5).' },
        ...WAIT_PARAM
      },
      required: ['asset_id', 'prompt']
    }
  },
  ui: { running: 'Animating', done: 'Animated', icon: Play, detail: 'prompt' },
  async run(args, ctx) {
    await need('assets')
    const a = asset(args.asset_id)
    if (!a) return fail(`No library item ${str(args.asset_id)}.`)
    if (a.kind === 'audio') return fail('That’s a sound — pick a picture or a clip.')
    const prompt = str(args.prompt).trim()
    if (!prompt) return fail('Say what happens.')
    const recipes = await recipesNow()
    const fast = recipes.find((r) => r.id === 'h3-fast')
    // without FastH3: Automatic's other video model, when it starts on a picture
    const alt = fast?.available ? undefined : autoVideo()
    const other = alt && hasParam(alt, 'firstFrame') ? alt : undefined
    if (!fast?.available && !other) return fail(fast ? notReady(fast) : 'No video model is available.')
    const recipeId = other?.id ?? 'h3-fast'
    // A clip: its exact last frame (a PNG in the library's frame cache) becomes the first frame.
    const firstFrame = a.kind === 'video' ? await invoke('editor:lastFrame', a.id) : a.id
    const run = await toolFlow(ctx, { video: { dialogue: /"[^"]{2,}"/.test(prompt), recipeId } }, prompt)
    const r = await renderInFlow(
      run,
      'video',
      () =>
        useGen.getState().submit(
          run.pin({
            recipeId,
            params: { prompt, firstFrame, duration: num(args.duration, 2, 15, 5), ...(a.kind === 'video' ? { chainedFrom: a.id } : {}) },
            label: a.kind === 'video' ? 'Continued clip' : 'Animated picture',
            origin: originOf(ctx),
            projectId: ctx.projectId,
            characterIds: a.characterIds
          })
        ),
      ctx,
      shouldWait(args, ctx)
    )
    return renderResult(r, { from: a.id })
  }
}

const listVideoModels: AppTool = {
  spec: {
    name: 'list_video_models',
    group: 'video',
    description: 'The video models (FastH3, FastH3 Omni, H3 Reference…): installed or not, and which path clips with saved characters take.',
    parameters: { type: 'object', properties: {} }
  },
  ui: { running: 'Checking video models', done: 'Checked video models', icon: Film },
  async run() {
    const recipes = (await recipesNow()).filter((r) => r.kind === 'video')
    const ref = hasRefModel() ? recipes.find((r) => r.id === refRecipeId()) : undefined
    return ok({
      models: recipes.map((r) => ({ id: r.id, name: r.name, installed: !!r.available, ...(r.available ? {} : { missing: r.missing?.slice(0, 3) }), about: r.description })),
      characters: ref
        ? `Clips with saved characters use ${ref.name} (their pictures and voice samples are referenced directly).`
        : 'Clips with saved characters render a keyframe with an image model first, then animate it with FastH3.'
    })
  }
}

const SCENE_ACTIONS = ['start', 'status', 'list', 'stop', 'continue'] as const

/** A long scene by id or title, else the newest. */
function sceneOf(ref: unknown): LongScene | undefined {
  const all = db.all('longScenes').sort((a, b) => b.createdAt - a.createdAt)
  return str(ref).trim() ? lookup(all, ref, (s) => s.title) : all[0]
}

function sceneReport(s: LongScene): Record<string, unknown> {
  return {
    id: s.id,
    title: s.title,
    status: s.status,
    where: sceneStatusText(s),
    ...(s.error ? { error: s.error } : {}),
    length: clockOf(joinedSeconds(s.segments.map((x) => x.seconds))),
    clips: s.segments.map((x) => ({ clip: x.index + 1, seconds: x.seconds, status: x.status, beat: x.beat.slice(0, 160), ...(x.jobId ? { job: x.jobId } : {}), ...(x.clipId ? { asset: x.clipId } : {}), ...(x.error ? { error: x.error } : {}) })),
    ...(s.joinedId ? { joined_asset: s.joinedId } : {}),
    ...(s.timelineId ? { timeline: s.timelineId, placed: !!s.placed } : {})
  }
}

const longSceneTool: AppTool = {
  spec: {
    name: 'long_scene',
    group: 'video',
    generative: true,
    description:
      'A long video scene of up to 3 minutes, made as consecutive clips of up to 15 s and joined into one video: the first clip with FastH3, FastH3 Omni or H3 Reference, every later one with a reference model starting on the exact last frame of the clip before and taking it as a reference (<Video 1>), with the characters’ sheet pictures and voices — so people, place and voices carry on. The text model plans what happens in each clip unless beats are given. Runs in the background (Stitch can be closed); the joined video lands on a Studio timeline. Actions: start, status, list, stop, continue (a scene that waits after a clip failed twice).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...SCENE_ACTIONS], description: 'Default start.' },
        prompt: { type: 'string', description: 'start: the whole scene in order — what happens, the camera, spoken lines in double quotes right after who says them.' },
        seconds: { type: 'number', minimum: 15, maximum: 180, description: 'start: how long (default 60; 15 s a clip).' },
        characters: { type: 'array', items: { type: 'string' }, description: 'start: saved characters in it (names or ids).' },
        first_model: { type: 'string', enum: ['h3-fast', 'h3-reference', 'h3-ref2va'], description: 'start: the first clip’s model (default h3-fast; every later clip is a reference model — the first one’s when it is one, else FastH3 Omni, else H3 Reference).' },
        beats: { type: 'array', items: { type: 'string' }, description: 'start: what happens in each clip, in order, one per clip (unset = planned by the text model).' },
        aspect: { type: 'string', enum: VIDEO_ASPECTS, description: 'start: default 16:9.' },
        images: { type: 'array', items: { type: 'string' }, description: 'start: your own pictures (asset ids) for the first clip and as references.' },
        timeline: { type: 'string', description: 'start: the Studio timeline to put it on (id or name; default the one open in the editor; "none" = the library only).' },
        scene: { type: 'string', description: 'status / stop / continue: the scene (id or title; default the newest).' }
      }
    }
  },
  generativeCall: (a) => /^(start|continue)$/.test(str(a.action).trim() || 'start'),
  ui: { running: 'Working on the long scene', done: 'Long scene', icon: Clapperboard, detail: 'prompt' },
  async run(args, ctx) {
    await need('longScenes', 'characters', 'assets', 'timelines')
    const action = (str(args.action).trim() || 'start') as (typeof SCENE_ACTIONS)[number]
    if (!SCENE_ACTIONS.includes(action)) return fail(`Unknown action ${action} — ${SCENE_ACTIONS.join(', ')}.`)
    if (action === 'list') return ok({ scenes: db.all('longScenes').sort((a, b) => b.createdAt - a.createdAt).slice(0, 20).map((s) => ({ id: s.id, title: s.title, where: sceneStatusText(s), clips: s.segments.length })) })
    if (action !== 'start') {
      const s = sceneOf(args.scene)
      if (!s) return fail(str(args.scene) ? `No long scene ${str(args.scene)}.` : 'There’s no long scene yet.')
      if (action === 'status') return ok(sceneReport(s))
      if (action === 'stop') {
        await invoke('scene:stop', s.id)
        return ok({ stopped: s.id, ...sceneReport(db.get('longScenes', s.id) ?? s) })
      }
      if (s.status === 'done') return ok({ note: 'It’s done already.', ...sceneReport(s) })
      await continueScene(s)
      return ok({ continued: s.id, ...sceneReport(db.get('longScenes', s.id) ?? s) })
    }
    const prompt = str(args.prompt).trim()
    if (!prompt) return fail('Say what happens in the scene.')
    const people = findCharacters(Array.isArray(args.characters) ? args.characters : [])
    const recipes = await recipesNow()
    const firstId = isRefRecipe(str(args.first_model)) ? str(args.first_model) : 'h3-fast'
    const first = recipes.find((r) => r.id === firstId)
    if (!first?.available) return fail(first ? notReady(first) : `${firstId} isn’t a model here.`)
    const seconds = num(args.seconds, 15, 180, 60)
    const next = recipes.find((r) => r.id === nextModel(firstId))
    if (planSegments(seconds).length > 1 && !next?.available) return fail(next ? `Every clip after the first is made with ${next.name} — ${notReady(next)}` : 'Every clip after the first is made with a reference model — install FastH3 Omni (or H3 Reference) from the Models page.')
    const tlRef = str(args.timeline).trim()
    const none = /^none$/i.test(tlRef)
    const tl = none ? undefined : await findTimeline(tlRef)
    if (tlRef && !none && !tl) return fail(`No Studio timeline ${tlRef}.`)
    const images = (Array.isArray(args.images) ? args.images : []).map((x) => str(x)).filter((id) => asset(id))
    const s = await startLongScene({
      prompt,
      seconds,
      beats: Array.isArray(args.beats) ? args.beats.map((b) => str(b)).filter(Boolean) : undefined,
      characters: people,
      firstRecipeId: firstId,
      aspect: VIDEO_ASPECTS.includes(str(args.aspect)) ? str(args.aspect) : '16:9',
      images: images.length ? images : undefined,
      timelineId: tl?.id,
      projectId: tl?.projectId ?? ctx.projectId,
      llm: ctx.llm
    })
    return ok({ started: s.id, note: `It runs in the background — ${s.segments.length} clips; the joined video ${tl ? `goes on “${tl.name}”` : 'goes into the library'} when the last one is in. Check with status.`, ...sceneReport(s) })
  }
}

/**
 * Generate's Extend as a tool: a clip carried on from its last frame with its end (the last 5 s at ≤ 480p, with its sound)
 * as the reference clip, on a reference model (FastH3 Omni, else H3 Reference), with characters and pictures alongside;
 * FastH3 alone starts on the last frame. Main joins the result onto the clip (`extendOf`).
 */
const extendVideo: AppTool = {
  spec: {
    name: 'extend_video',
    group: 'video',
    generative: true,
    description: 'Extend a clip: the next shot starts on its last frame and takes its end (last 5 s, with sound) as a reference clip, so motion, people and voices carry on; characters and pictures can be added. The new clip is joined onto the original (a longer video) unless join is false.',
    parameters: {
      type: 'object',
      properties: {
        clip: { type: 'string', description: 'The clip to extend (a video asset id).' },
        prompt: { type: 'string', description: 'What happens next: action, camera, sound, quoted lines.' },
        duration: { type: 'number', minimum: 2, maximum: 15, description: 'Seconds to add (default 5).' },
        characters: { type: 'array', items: { type: 'string' }, description: 'Saved characters in it (default: the clip’s own) — their pictures and voices as references.' },
        images: { type: 'array', items: { type: 'string' }, description: 'More pictures to reference (asset ids).' },
        model: { type: 'string', enum: ['h3-reference', 'h3-ref2va', 'h3-fast'], description: 'Default: FastH3 Omni, else H3 Reference, else FastH3 (last frame only, no reference clip).' },
        join: { type: 'boolean', description: 'Join the new clip onto the original (default true).' },
        ...WAIT_PARAM
      },
      required: ['clip', 'prompt']
    }
  },
  ui: { running: 'Extending a clip', done: 'Extended a clip', icon: Play, detail: 'prompt' },
  async run(args, ctx) {
    await need('characters', 'assets')
    const clip = asset(args.clip)
    if (!clip || clip.kind !== 'video') return fail(clip ? 'That’s not a clip — extend_video takes a video.' : `No library item ${str(args.clip)}.`)
    const prompt = str(args.prompt).trim()
    if (!prompt) return fail('Say what happens next.')
    const recipes = await recipesNow()
    const asked = str(args.model)
    const refId = isRefRecipe(asked) ? refRecipeId(asked) : asked === 'h3-fast' ? undefined : refRecipeId()
    if (isRefRecipe(asked) && refId !== asked) return fail(`${recipes.find((r) => r.id === asked)?.name ?? asked} isn’t installed — leave model out to use what is.`)
    const recipe = recipes.find((r) => r.id === (refId ?? 'h3-fast'))
    if (!recipe?.available) return fail(recipe ? notReady(recipe) : 'Extending needs FastH3, FastH3 Omni or H3 Reference.')
    const named = Array.isArray(args.characters) ? findCharacters(args.characters) : (clip.characterIds ?? []).map((id) => db.get('characters', id)).filter((c): c is Character => !!c)
    const extra = (Array.isArray(args.images) ? args.images : []).map((x) => str(x)).filter((id) => asset(id)?.kind === 'image')
    const prep = await invoke('gen:extendPrep', clip.id)
    const duration = num(args.duration, 2, 15, 5)
    const aspect = nearestAspect(clip.width, clip.height, recipe.params.find((x) => x.key === 'aspect')?.options?.map((o) => String(o.value)) ?? [])
    const meta = args.join === false ? {} : { extendOf: clip.id }
    const run = await toolFlow(ctx, { video: { dialogue: /"[^"]{2,}"/.test(prompt), recipeId: recipe.id, refs: !!refId } }, prompt)
    const wait = shouldWait(args, ctx)
    const extraOut = { from: clip.id, model: recipe.name, ...(prep.ref ? { reference_clip: `its last ${prep.seconds} s` } : {}), joined: args.join !== false }
    if (refId && named.some((c) => characterRefs(c, 1).length)) {
      const r = await animateInFlow(run, { prompt, characters: named, duration, aspect, firstFrame: prep.frame, refVideo: prep.ref, images: extra, videoRecipeId: refId, meta, origin: originOf(ctx), projectId: ctx.projectId ?? clip.projectId }, ctx, wait)
      return renderResult(r, extraOut)
    }
    const tags = refId ? [...(prep.ref ? ['@video1 is the end of the previous shot: carry it on from there'] : []), '@image1 is its last frame, where this shot opens', ...extra.map((_, i) => `@image${i + 2} is a visual reference for the shot`)] : []
    const r = await renderInFlow(
      run,
      'video',
      () =>
        useGen.getState().submit(
          run.pin({
            recipeId: recipe.id,
            params: { prompt: tags.length ? `${tags.join('. ')}. ${prompt}` : prompt, firstFrame: prep.frame, duration, ...(aspect ? { aspect } : {}), ...(refId ? { images: [prep.frame, ...extra].slice(0, 9), ...(prep.ref ? { refVideo: prep.ref } : {}) } : { chainedFrom: clip.id }), ...meta },
            label: 'Extended clip',
            origin: originOf(ctx),
            projectId: ctx.projectId ?? clip.projectId,
            characterIds: clip.characterIds
          })
        ),
      ctx,
      wait
    )
    return renderResult(r, extraOut)
  }
}

/** Edit a clip with words (Ditto): rendered here, or set up on the canvas for the user. */
const editVideo: AppTool = {
  spec: {
    name: 'edit_video',
    group: 'video',
    generative: true,
    description:
      'Edit any clip with words (Ditto on Wan 2.1 VACE 14B): restyle it (anime, watercolor, claymation, LEGO…), change the scene (snow, night, on fire), add / remove / replace things or the background, or make a cartoon look real. Keeps its motion, frame rate, sound and length (up to max_seconds from its start); the result is a new clip. on_canvas: true sets it up on the Infinite Canvas instead (a Video Edit node wired from the clip) for the user to run.',
    parameters: {
      type: 'object',
      properties: {
        clip: { type: 'string', description: 'The clip to edit (a video asset id).' },
        instruction: { type: 'string', description: 'What to change, as an instruction: “Make it a Japanese anime style, cel shading video.”, “Change her jacket to red leather.”, “Make it snowy.”, “Remove the car.”' },
        kind: { type: 'string', enum: ['auto', ...EDIT_KINDS.map((k) => k.value)], description: `Which of Ditto’s models: ${EDIT_KINDS.map((k) => `${k.value} = ${k.label.toLowerCase()}`).join('; ')}. Default auto (read from the instruction).` },
        quality: { type: 'string', enum: ['480', '720'], description: '480 (Ditto’s own, default) or 720 (more memory, slower).' },
        max_seconds: { type: 'number', minimum: 1, maximum: 60, description: 'Edit at most this much from the start (default 20). Longer takes proportionally longer.' },
        speed: { type: 'string', enum: ['quick', 'ditto', 'full'], description: 'quick (default: one pass a step, ~2.5× faster than ditto), ditto (Ditto’s own CFG 1.2), full (30 steps, many times slower).' },
        frame_rate: { type: 'string', enum: ['16', 'own'], description: '16 (default: Wan’s own rate — a third fewer frames from a 24 fps clip, about twice as fast again; the edit comes out at 16 fps) or own (every frame up to 30 fps).' },
        on_canvas: { type: 'boolean', description: 'Set it up on the canvas instead of rendering now.' },
        ...WAIT_PARAM
      },
      required: ['clip', 'instruction']
    }
  },
  generativeCall: (a) => a.on_canvas !== true,
  ui: { running: 'Editing a clip', done: 'Edited a clip', icon: WandSparkles, detail: 'instruction' },
  async run(args, ctx) {
    await need('assets')
    const clip = asset(args.clip)
    if (!clip || clip.kind !== 'video') return fail(clip ? 'That’s not a clip — edit_video takes a video.' : `No library item ${str(args.clip)}.`)
    const instruction = str(args.instruction).trim()
    if (!instruction) return fail('Say what to change.')
    if (args.on_canvas === true) {
      const { editOnCanvas } = await import('@/features/canvas/entry')
      const node = await editOnCanvas(clip, instruction)
      return ok({ node, note: 'Set up on the Infinite Canvas: a Video Edit node wired from the clip, with the instruction. The user presses Generate (or canvas_run it).' })
    }
    const recipes = await recipesNow()
    const recipe = recipes.find((r) => r.id === VIDEO_EDIT_RECIPE)
    if (!recipe?.available) return fail(recipe ? notReady(recipe) : 'Editing clips needs Ditto — install it from the Models page (“Ditto — edit a clip with words”).')
    const asked = str(args.kind)
    const kind = EDIT_KINDS.some((k) => k.value === asked) ? asked : 'auto'
    const quality = str(args.quality) === '720' ? '720' : '480'
    const maxSeconds = num(args.max_seconds, 1, 60, 20)
    const speed = ['quick', 'ditto', 'full'].includes(str(args.speed)) ? str(args.speed) : undefined
    const editRate = ['16', 'own'].includes(str(args.frame_rate)) ? str(args.frame_rate) : undefined
    const run = await toolFlow(ctx, { video: { recipeId: recipe.id } }, instruction)
    const r = await renderInFlow(
      run,
      'video',
      () =>
        useGen.getState().submit(
          run.pin({
            recipeId: recipe.id,
            params: { prompt: instruction, sourceVideo: clip.id, editKind: kind, quality, maxSeconds, editOf: clip.id, ...(speed ? { speed } : {}), ...(editRate ? { editRate } : {}) },
            label: 'Edited clip',
            origin: originOf(ctx),
            projectId: ctx.projectId ?? clip.projectId,
            characterIds: clip.characterIds
          })
        ),
      ctx,
      shouldWait(args, ctx)
    )
    return renderResult(r, { from: clip.id, model: recipe.name, kind: kind === 'auto' ? `auto (${editKindOf(instruction)})` : kind })
  }
}

export const tools: AppTool[] = [generateVideo, animateImage, extendVideo, editVideo, listVideoModels, longSceneTool]
