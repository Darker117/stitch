// Gen Space: a compact generator inside the editor. Jobs are tagged with the
// timeline as origin; finished media lands in the Assets panel. MiniMax H3 video also takes characters (their sheets)
// and a part of a song / recording the clip follows from its first frame, lips and all (`GenCastSound`). Its prompt
// tags characters (`@Ren Kuroe says “…”`: they join the clip and that line is spoken in their voice); video and image
// models with LoRAs show them right under the prompt.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, AudioLines, Check, Film, ImageIcon, Plus, RotateCcw, Sparkles, Undo2, Wand2, X } from 'lucide-react'
import type { Asset, Character, GenJob, LoraRef, ParamSpec, RecipeInfo } from '@shared/types'
import { resolvePersonTags } from '@shared/ref-tags'
import { errorText, fileUrl } from '@/lib/api'
import { isFlowCanceled } from '@/lib/flows'
import { enhancePrompt, NoTextModelError } from '@/lib/enhance-prompt'
import { cn, formatEta } from '@/lib/utils'
import { isTouch, useCompact } from '@/lib/platform'
import { ease, spring } from '@/lib/motion'
import { db, useCollection, useDoc } from '@/stores/db'
import { isActive, retryJob, useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { MediaList, MediaSlot } from '@/components/media'
import { NsfwJobImg, NsfwVeil, useAssetNsfw } from '@/components/nsfw'
import { Button } from '@/components/ui/button'
import { PromptField, type PromptPerson } from '@/components/ref-tags'
import { LoraStack } from '@/components/model-library'
import { LayoutField } from '@/components/layout-editor'
import { Segmented, Slider } from '@/components/ui/controls'
import { Select } from '@/components/ui/overlay'
import { Badge, GlowRing, ProgressBar, Spinner, StatusDot } from '@/components/ui/misc'
import { InstallMissingButton } from '../models/install'
import { ImageSettingsButton } from '@/components/image-settings'
import { mergeImageParams } from '@/lib/image-settings'
import { chosenFiles, runHint, RunWhere } from '@/components/run-where'
import { animateScene, characterRefs, isRefRecipe } from '@/lib/characters'
import { lipSyncAudio, lipSyncLine, sentences, spanSeconds, stemSplitter, vocalsStemOf } from '@/lib/lip-sync'
import { hasVoice, quotedLines } from '@/lib/voice-refs'
import { endAssetDrag, startAssetDrag } from './helpers'
import { castActive, GenCastSound, NO_CAST, singersOf, type CastSound } from './GenCastSound'
import { appendAsset } from './actions'
import { Face } from './ExtendDialog'
import { LongSceneForm, NO_SCENE, SceneCards, type LongSceneDraft } from './LongScene'
import { startLongScene } from '@/lib/long-scene'
import { clockOf, joinedSeconds, planSegments } from '@shared/long-scene'
import { editor, useEditor } from './store'

type GenKindUi = 'video' | 'image' | 'audio'

const NO_REFS: [] = []

function defaultsOf(r: RecipeInfo): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const p of r.params) if (p.default !== undefined) out[p.key] = p.default
  return out
}

/** A spoken line in quotes ("…" / “…”). */
const QUOTE = /["“][^"“”\n]{2,}["”]/

/** What the text model is told about the people in a clip, so Enhance tags them and gets them right ("his", "her"). */
function castContext(people: Character[]): string {
  if (!people.length) return ''
  const who = people.map((c) => `@${c.name.trim()}${(c.appearance || c.description).trim() ? ` — ${(c.appearance || c.description).trim().replace(/\s+/g, ' ').slice(0, 180)}` : ''}`)
  return `People in the clip (tag each one exactly like this wherever they act, and write their lines as @Name says "…"):\n${who.join('\n')}\n\nIdea:`
}

function aspectFor(w: number, h: number, options: string[]): string | undefined {
  const target = w / h
  let best: string | undefined
  let bestD = Infinity
  for (const o of options) {
    const [a, b] = o.split(':').map(Number)
    if (!a || !b) continue
    const d = Math.abs(Math.log(a / b / target))
    if (d < bestD) {
      bestD = d
      best = o
    }
  }
  return best
}

export function GenSpace(): React.JSX.Element {
  const recipes = useGen((s) => s.recipes)
  const jobs = useGen((s) => s.jobs)
  const comfy = useGen((s) => s.comfy)
  const submit = useGen((s) => s.submit)
  const tl = useEditor((s) => s.tl)!
  const [kind, setKind] = useState<GenKindUi>('video')
  const [recipeId, setRecipeId] = useState<Record<GenKindUi, string | undefined>>({ video: undefined, image: undefined, audio: undefined })
  const [prompt, setPrompt] = useState('')
  const [params, setParams] = useState<Record<string, unknown>>({})
  const [batch, setBatch] = useState(1)
  const [busy, setBusy] = useState(false)
  const [cast, setCast] = useState<CastSound>(NO_CAST)
  const [enhancing, setEnhancing] = useState(false)
  /** H3: one clip, or a long scene of up to 3 minutes (consecutive clips, joined). */
  const [long, setLong] = useState(false)
  const [scene, setScene] = useState<LongSceneDraft>(NO_SCENE)
  /** What a long scene's start is doing (planning, voices). */
  const [stage, setStage] = useState('')
  /** The words before the last Enhance (Undo), until the prompt is edited by hand. */
  const [before, setBefore] = useState<string | null>(null)

  const list = useMemo(() => recipes.filter((r) => r.kind === kind), [recipes, kind])
  const recipe = list.find((r) => r.id === recipeId[kind]) ?? list.find((r) => r.available !== false) ?? list[0]
  const online = comfy.some((c) => c.online)

  // reset params when the recipe changes; aspect follows the timeline frame
  useEffect(() => {
    if (!recipe) return
    const d = defaultsOf(recipe)
    const aspect = recipe.params.find((p) => p.type === 'aspect')
    if (aspect?.options) {
      const a = aspectFor(tl.width, tl.height, aspect.options.map((o) => o.value))
      if (a) d[aspect.key] = a
    }
    setParams(d)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recipe?.id])

  // MiniMax H3 (FastH3, FastH3 Omni): characters and the audio the clip follows.
  const h3 = kind === 'video' && !!recipe?.params.some((p) => p.key === 'voiceGuide')
  // Characters the prompt can tag (`@Ren Kuroe`): the clip's first, then everyone else's of the user's.
  const characters = useCollection('characters')
  const taggable = useMemo<PromptPerson[]>(() => {
    if (!h3) return []
    const inClip = (c: Character): boolean => cast.characterIds.includes(c.id)
    return characters
      .filter((c) => !c.fromStory || inClip(c))
      .sort((a, b) => Number(inClip(b)) - Number(inClip(a)) || b.updatedAt - a.updatedAt)
      .map((c) => ({
        id: c.id,
        name: c.name,
        face: (className: string) => <Face c={c} className={className} />,
        hint: [inClip(c) ? 'in the clip' : '', hasVoice(c.voice) ? '' : 'no voice yet'].filter(Boolean).join(' · ') || undefined
      }))
  }, [h3, characters, cast.characterIds])
  const tagged = useMemo(() => resolvePersonTags(prompt, taggable), [prompt, taggable])
  const castIds = useMemo(() => [...new Set([...cast.characterIds, ...tagged.ids])], [cast.characterIds, tagged.ids])
  const castOn = h3 && (castActive(cast) || tagged.ids.length > 0)
  const pictured = castIds.some((id) => {
    const c = db.get('characters', id)
    return !!c && characterRefs(c, 1).length > 0
  })

  const keyParams = useMemo<ParamSpec[]>(() => {
    if (!recipe) return []
    // The audio's part sets the clip's length.
    return recipe.params.filter((p) => !p.advanced && p.type !== 'prompt' && ['aspect', 'number', 'int', 'select', 'image', 'images', 'audio'].includes(p.type) && !(h3 && cast.span && p.key === 'duration')).slice(0, 5)
  }, [recipe, h3, cast.span])

  const mine = useMemo(
    () =>
      Object.values(jobs)
        .filter((j) => j.origin?.type === 'timeline' && j.origin.id === tl.id)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 12),
    [jobs, tl.id]
  )

  // What differs from the model's defaults (what the settings button shows as chosen).
  const overrides = useMemo(() => {
    if (!recipe) return {}
    const d = defaultsOf(recipe)
    return Object.fromEntries(Object.entries(params).filter(([k, v]) => v !== undefined && JSON.stringify(v) !== JSON.stringify(d[k])))
  }, [recipe, params])

  // FastH3 Omni's pictures can come from the characters' sheets.
  const missingRequired = recipe?.params.find(
    (p) => p.required && p.type !== 'prompt' && !(castOn && pictured && p.key === 'images') && (params[p.key] === undefined || (Array.isArray(params[p.key]) && !(params[p.key] as unknown[]).length))
  )

  /** H3 with characters and / or audio: the span becomes the clip's guide, the characters come from their sheets. */
  const goCast = async (): Promise<void> => {
    if (!recipe) return
    const origin = { type: 'timeline' as const, id: tl.id }
    // Tagged characters join the clip (and stay in its list).
    if (castIds.length > cast.characterIds.length) setCast({ ...cast, characterIds: castIds })
    const people = castIds.map((id) => db.get('characters', id)).filter((c) => !!c)
    // Sung: the lips follow the song's vocals alone (split first), and the clip gets the whole mix back as its sound.
    const vocals = cast.mode === 'sung' && !!cast.span && (cast.vocals ?? (!!vocalsStemOf(cast.span.assetId) || (await stemSplitter()).ready))
    if (vocals && cast.span && !vocalsStemOf(cast.span.assetId)) toast.info('Splitting out the vocals first', 'The clip starts as soon as they’re ready.')
    const audio = cast.span ? await lipSyncAudio(cast.span, cast.mode, { vocals, install: cast.vocals === true, origin, projectId: tl.projectId }) : undefined
    const guide = audio?.guide
    const soundtrack = audio?.soundtrack ? { soundtrack: audio.soundtrack } : {}
    const duration = cast.span ? spanSeconds(cast.span) : typeof params.duration === 'number' ? params.duration : 5
    const line = cast.span ? lipSyncLine(cast.mode, singersOf({ ...cast, characterIds: castIds })) : ''
    // the model reads names, not tags
    const body = tagged.text.trim()
    // Their own voices: every quoted line needs a speaker, and the speaker a voice — else the clip makes voices up.
    if (!guide && QUOTE.test(body) && people.some((c) => hasVoice(c.voice))) {
      const lines = quotedLines(body, people)
      const silent = [...new Set((lines ?? []).filter((l) => !hasVoice(l.speaker.voice)).map((l) => l.speaker.name))]
      if (!lines) toast.info('Who says each line?', `Tag the speaker before each line — @${people[0].name.trim()} says “…” — so it’s spoken in their own voice.`)
      else if (silent.length) toast.info(`${silent.join(' and ')} ${silent.length > 1 ? 'have' : 'has'} no voice yet`, 'The clip makes the voices up this time — give them a voice on the Characters page so every line is theirs.')
    }
    const words = (tags = ''): string => sentences(tags, body, line)
    // The rest of the model's settings ride along (quality, model, LoRAs, steps, seed…); what the cast sets doesn't.
    const own = Object.fromEntries(Object.entries(params).filter(([k]) => !['prompt', 'images', 'audios', 'duration', 'firstFrame', 'voiceGuide', 'aspect'].includes(k)))
    const aspect = typeof params.aspect === 'string' ? params.aspect : '16:9'
    const firstFrame = typeof params.firstFrame === 'string' ? params.firstFrame : undefined
    const userImages = Array.isArray(params.images) ? (params.images as string[]) : []
    const label = body.slice(0, 48)
    for (let i = 0; i < batch; i++) {
      if (!people.length || (isRefRecipe(recipe.id) && !pictured)) {
        // Nobody to keep on-model: the clip straight from the words (and the user's own pictures), on the audio.
        await submit({
          recipeId: recipe.id,
          params: { ...params, prompt: words(), duration, ...(guide ? { voiceGuide: guide } : {}), ...soundtrack },
          label,
          origin,
          projectId: tl.projectId
        })
        continue
      }
      void animateScene({
        prompt: body,
        characters: people,
        duration,
        aspect,
        firstFrame,
        images: userImages,
        origin,
        projectId: tl.projectId,
        videoRecipeId: recipe.id,
        videoParams: own,
        voiceGuide: guide,
        // Their own voices only when nothing else drives the lips.
        autoVoices: !guide,
        voiceIds: guide && cast.mode !== 'music' ? [] : undefined,
        meta: soundtrack,
        promptFor: (_path, tags) => words(tags),
        // Keyframe → clip as one chain in the queue: it's finished even if this window closes meanwhile.
        chain: true
      }).catch((err) => toast.error('Couldn’t make the clip', errorText(err)))
    }
    const who = people.map((c) => c.name).join(', ')
    toast.success(
      batch > 1 ? `${batch} clips started` : 'Clip started',
      [who && (recipe.id === 'h3-fast' && !firstFrame && pictured ? `A first frame of ${who} is painted from the sheet, then animated.` : `With ${who}.`), cast.span ? `${duration} s on the audio.` : ''].filter(Boolean).join(' ') || 'Results land in Assets as they finish.'
    )
  }

  /** A long scene: planned, written and started here; main carries it on and joins the clips. */
  const goLong = async (): Promise<void> => {
    if (!recipe) return
    const people = castIds.map((id) => db.get('characters', id)).filter((c) => !!c)
    if (castIds.length > cast.characterIds.length) setCast({ ...cast, characterIds: castIds })
    const own = Object.fromEntries(Object.entries(params).filter(([k]) => !['prompt', 'images', 'audios', 'duration', 'firstFrame', 'voiceGuide', 'aspect'].includes(k)))
    const s = await startLongScene({
      prompt: tagged.text.trim(),
      seconds: scene.seconds,
      beats: scene.beats,
      characters: people,
      firstRecipeId: recipe.id,
      aspect: typeof params.aspect === 'string' ? params.aspect : '16:9',
      params: own,
      images: Array.isArray(params.images) ? (params.images as string[]) : undefined,
      firstFrame: typeof params.firstFrame === 'string' ? params.firstFrame : undefined,
      timelineId: tl.id,
      projectId: tl.projectId,
      onStage: (what) => setStage(what)
    }).finally(() => setStage(''))
    toast.success('Scene started', `${s.segments.length} clips — ${clockOf(joinedSeconds(s.segments.map((x) => x.seconds)))}. They’re joined and put on the timeline when the last one is in; Stitch can be closed meanwhile.`)
  }

  const go = async (): Promise<void> => {
    if (!recipe || !prompt.trim()) return
    setBusy(true)
    try {
      if (h3 && long) return await goLong()
      if (castOn) return await goCast()
      const promptKey = recipe.params.find((p) => p.type === 'prompt')?.key ?? 'prompt'
      await submit({
        recipeId: recipe.id,
        params: { ...params, [promptKey]: prompt.trim() },
        label: prompt.trim().slice(0, 48),
        origin: { type: 'timeline', id: tl.id },
        projectId: tl.projectId,
        batch
      })
      toast.success(batch > 1 ? `${batch} jobs queued` : 'Generation queued', 'Results land in Assets as they finish.')
    } catch (err) {
      toast.error('Could not queue', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 pt-3 pb-3">
        <div className="flex flex-col gap-2">
          <Segmented
            size="sm"
            className="w-full [&>button]:flex-1 [&>button]:justify-center"
            value={kind}
            onChange={setKind}
            items={[
              { value: 'video', label: 'Video', icon: <Film /> },
              { value: 'image', label: 'Image', icon: <ImageIcon /> },
              { value: 'audio', label: 'Audio', icon: <AudioLines /> }
            ]}
          />
          <div className="min-w-0">
            <Select
              size="sm"
              value={recipe?.id}
              onChange={(v) => setRecipeId((r) => ({ ...r, [kind]: v }))}
              placeholder="No recipes"
              options={list.map((r) => ({ value: r.id, label: r.name, hint: r.available === false ? (runHint(r) ?? `Missing ${r.missing?.length ?? ''} model file(s)`) : r.family }))}
            />
          </div>
          {h3 && (
            <Segmented
              size="sm"
              className="w-full [&>button]:flex-1 [&>button]:justify-center"
              value={long ? 'long' : 'one'}
              onChange={(v) => setLong(v === 'long')}
              items={[
                { value: 'one', label: 'One clip' },
                { value: 'long', label: 'Long scene · up to 3 min' }
              ]}
            />
          )}
        </div>

        {!online && (
          <div className="mt-2.5 flex items-center gap-2 rounded-lg border border-warning/20 bg-warning/[0.06] px-2.5 py-1.5 text-[11px] text-fg-2">
            <StatusDot state="warn" />
            ComfyUI is offline — jobs wait in the queue until it's up.
          </div>
        )}
        {recipe?.runs && <RunWhere className="mt-2.5" recipeId={recipe.id} files={chosenFiles(recipe, params)} label={recipe.name} compact />}
        {recipe?.available === false && !recipe.runs && (
          <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-danger/20 bg-danger/[0.06] px-2.5 py-1.5 text-[11px] text-fg-2">
            <AlertTriangle className="mt-0.5 size-3 shrink-0 text-danger" />
            <span className="min-w-0 flex-1">Missing: {recipe.missing?.slice(0, 2).join(', ')}</span>
            <InstallMissingButton recipe={recipe} className="-my-0.5 shrink-0" />
          </div>
        )}

        <div className="mt-2.5 flex items-center justify-end">
          {before !== null && !enhancing ? (
            <button onClick={() => (setPrompt(before), setBefore(null))} className="flex items-center gap-1 text-[11.5px] font-semibold text-accent transition hover:brightness-125">
              <Undo2 className="size-3" /> Undo
            </button>
          ) : (
            <button
              disabled={enhancing || !prompt.trim()}
              className="flex items-center gap-1 text-[11.5px] font-semibold text-accent transition hover:brightness-125 disabled:opacity-40"
              onClick={async () => {
                const original = prompt
                setEnhancing(true)
                try {
                  const people = h3 ? castIds.map((id) => db.get('characters', id)).filter((c) => !!c) : []
                  // a long scene's Enhance writes the whole scene (Plan the clips cuts it up); a clip's follows its length
                  const longOne = h3 && long
                  const seconds = longOne ? joinedSeconds(planSegments(scene.seconds)) : cast.span ? spanSeconds(cast.span) : typeof params.duration === 'number' ? params.duration : undefined
                  const text = await enhancePrompt({ text: original, kind: longOne ? 'scene' : kind, recipeId: recipe?.id, context: castContext(people), seconds, clips: longOne ? planSegments(scene.seconds).length : undefined, onText: setPrompt })
                  setPrompt(text)
                  setBefore(original)
                } catch (err) {
                  setPrompt(original)
                  if (err instanceof NoTextModelError) toast.error('No text model', err.message)
                  else if (!isFlowCanceled(err)) toast.error('Enhance failed', errorText(err))
                } finally {
                  setEnhancing(false)
                }
              }}
            >
              {enhancing ? <Spinner className="size-3" /> : <Wand2 className="size-3" />} Enhance
            </button>
          )}
        </div>
        <div className="glow-border mt-1.5 rounded-xl border border-line bg-white/[0.03] p-2.5 transition-colors focus-within:bg-white/[0.045]" data-active={enhancing || undefined}>
          <GlowRing />
          <PromptField
            bare
            minRows={3}
            maxRows={7}
            value={prompt}
            refs={NO_REFS}
            people={taggable}
            onPerson={(id) => !cast.characterIds.includes(id) && setCast({ ...cast, characterIds: [...cast.characterIds, id] })}
            readOnly={enhancing}
            onChange={(v) => (setPrompt(v), setBefore(null))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void go()
            }}
            placeholder={
              kind === 'video'
                ? h3 && taggable.length
                  ? `A lantern-lit alley in the rain, @${taggable[0].name.trim()} turns and says “we’re late”…`
                  : 'A lantern-lit alley in the rain, the courier turns and says “we’re late”…'
                : kind === 'audio'
                  ? 'Slow cinematic synth pads, distant thunder, 80 BPM'
                  : 'Wide shot of a desert caravan at golden hour…'
            }
            className="text-[12.5px] leading-relaxed"
          />
          {recipe?.description && <div className="mt-1 line-clamp-1 text-[10.5px] text-fg-3">{recipe.description}</div>}
        </div>

        {h3 && recipe && <GenCastSound value={cast} onChange={setCast} recipeId={recipe.id} hasFirstFrame={typeof params.firstFrame === 'string'} audio={!long} />}
        {h3 && recipe && long && <LongSceneForm value={scene} onChange={setScene} recipe={recipe} prompt={tagged.text} people={castIds.map((id) => db.get('characters', id)).filter((c) => !!c)} quality={typeof params.videoQuality === 'string' ? params.videoQuality : undefined} />}

        {recipe &&
          recipe.params
            .filter((p) => p.type === 'layout')
            .map((p) => (
              // Models that read where things go (MOSS-Image, Ideogram 4) and editors that change only boxed parts.
              <div key={p.key} className="mt-2.5">
                <LayoutField value={params[p.key]} onChange={(v) => setParams((s) => ({ ...s, [p.key]: v }))} mode={p.layout ?? 'moss'} values={params} sourceKey={p.source} label={p.layout === 'edit' ? 'Change only parts of it' : 'Where things go'} help={p.help} />
              </div>
            ))}

        {recipe && kind !== 'audio' && recipe.params.some((p) => p.type === 'loras') && (
          // LoRAs for the model that runs (only the ones made for it are offered first); their words go into the prompt.
          <div className="mt-2.5">
            <div className="mb-1 truncate text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">LoRAs</div>
            <LoraStack
              value={Array.isArray(params.loras) ? (params.loras as LoraRef[]) : []}
              onChange={(v) => setParams((s) => ({ ...s, loras: v }))}
              baseModelMatch={recipe.baseModelMatch}
              onInsertWords={(words) =>
                setPrompt((cur) => {
                  const add = words.filter((w) => w && !cur.toLowerCase().includes(w.toLowerCase()))
                  if (!add.length) return cur
                  // a clip's prompt ends on its soundscape: its words go first
                  return kind === 'video' ? [add.join(', '), cur.trim()].filter(Boolean).join('. ') : [cur.trim(), add.join(', ')].filter(Boolean).join(', ')
                })
              }
            />
          </div>
        )}

        {keyParams.length > 0 && (
          <div className="mt-2.5 grid grid-cols-2 gap-2">
            {keyParams.filter((p) => !(long && h3 && p.key === 'duration')).map((p) => (
              <ParamControl key={p.key} spec={p} value={params[p.key]} onChange={(v) => setParams((s) => ({ ...s, [p.key]: v }))} />
            ))}
          </div>
        )}
        {recipe && (
          // Every other setting of the model: checkpoint, LoRAs, sampling, size, hires fix… (a clip's steps, shift,
          // quality and seed; a sound's sampler and guidance)
          <ImageSettingsButton
            className="mt-2.5"
            kind={kind}
            recipeId={recipe.id}
            onRecipe={(id) => id && setRecipeId((r) => ({ ...r, [kind]: id }))}
            params={overrides}
            onParams={(patch) => setParams((s) => ({ ...defaultsOf(recipe), ...mergeImageParams(s, patch) }))}
            automatic={false}
            omit={[...keyParams.map((p) => p.key), 'loras']}
            context={params}
          />
        )}

        <div className="mt-3 flex items-center gap-2">
          <div className={cn('flex items-center rounded-lg border border-line bg-white/[0.03] p-0.5', long && h3 && 'hidden')}>
            {[1, 2, 4].map((n) => (
              <button
                key={n}
                onClick={() => setBatch(n)}
                className={cn('relative h-6.5 w-7 rounded-md text-[11px] font-semibold transition-colors max-md:h-8 max-md:w-9', batch === n ? 'text-fg' : 'text-fg-3 hover:text-fg-2')}
              >
                {batch === n && <motion.span layoutId="gen-batch" className="absolute inset-0 rounded-md bg-white/[0.1]" transition={spring} />}
                <span className="relative">×{n}</span>
              </button>
            ))}
          </div>
          <div className="flex-1 text-[10.5px] text-fg-3">{long && h3 ? (stage ? `${stage}…` : '') : recipe?.estSeconds ? `${formatEta(recipe.estSeconds * batch)}` : ''}</div>
          <Button variant="primary" size="sm" className="max-md:h-9 max-md:px-3.5" icon={<Sparkles className="size-3.5" />} loading={busy} disabled={!recipe || !prompt.trim() || (!!missingRequired && !(long && h3 && missingRequired.key === 'images' && (castIds.length > 0 || typeof params.firstFrame === 'string')))} onClick={() => void go()}>
            {long && h3 ? `Make the scene · ${clockOf(joinedSeconds(planSegments(scene.seconds)))}` : 'Generate'}
          </Button>
        </div>
        {missingRequired && <div className="mt-1.5 text-right text-[10.5px] text-fg-3">Add {missingRequired.label.toLowerCase()} first</div>}

        <SceneCards timelineId={tl.id} />

        <div className="mt-4 flex items-center justify-between">
          <span className="label-caps">From this timeline</span>
          {mine.length > 0 && <span className="text-[10.5px] text-fg-3">{mine.filter(isActive).length} running</span>}
        </div>
        {mine.length === 0 ? (
          <div className="mt-2 rounded-xl border border-dashed border-line px-3 py-5 text-center text-[11.5px] text-fg-3">Generations started here show up live, then drop into Assets.</div>
        ) : (
          <div className="mt-2 grid grid-cols-2 gap-2">
            <AnimatePresence initial={false}>
              {mine.map((j) => (
                <JobCard key={j.id} job={j} />
              ))}
            </AnimatePresence>
          </div>
        )}
      </div>
    </div>
  )
}

function ParamControl({ spec, value, onChange }: { spec: ParamSpec; value: unknown; onChange: (v: unknown) => void }): React.JSX.Element {
  // Phones can't drag files in: the slot is tap-to-add there.
  const tapToAdd = useCompact() || isTouch
  const label = <div className="mb-1 truncate text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">{spec.label}</div>
  if (spec.type === 'image' || spec.type === 'audio') {
    return (
      <div className="col-span-1">
        {label}
        <MediaSlot kind={spec.type} value={typeof value === 'string' ? value : undefined} onChange={onChange} label={spec.type === 'image' ? (tapToAdd ? 'Add an image' : 'Drop an image') : tapToAdd ? 'Add audio' : 'Drop audio'} aspect="aspect-[16/10]" />
      </div>
    )
  }
  if (spec.type === 'images') {
    return (
      <div className="col-span-2">
        {label}
        <MediaList kind="image" value={Array.isArray(value) ? (value as string[]) : []} onChange={onChange} max={spec.maxItems ?? 4} />
      </div>
    )
  }
  if (spec.type === 'number' || spec.type === 'int') {
    const v = typeof value === 'number' ? value : Number(spec.default ?? spec.min ?? 0)
    return (
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="truncate text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">{spec.label}</span>
          <span className="font-mono text-[11px] text-fg tabular-nums">{v}</span>
        </div>
        <Slider value={v} min={spec.min ?? 0} max={spec.max ?? 100} step={spec.step ?? (spec.type === 'int' ? 1 : 0.5)} onChange={onChange} className="h-7" />
      </div>
    )
  }
  const options = spec.options ?? []
  return (
    <div>
      {label}
      <Select size="sm" value={value === undefined ? undefined : String(value)} onChange={onChange} options={options.map((o) => ({ value: o.value, label: o.label }))} />
    </div>
  )
}

function JobCard({ job }: { job: GenJob }): React.JSX.Element {
  const output = useDoc('assets', job.outputs[0] ?? null)
  const cancel = useGen((s) => s.cancel)
  const p = job.progress ? job.progress.value / Math.max(1, job.progress.max) : undefined
  return (
    <motion.div layout initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.92 }} transition={spring}>
      {output ? <DoneTile asset={output} /> : (
        <div className={cn('group relative aspect-video overflow-hidden rounded-[10px] bg-black/40 ring-1', job.status === 'error' ? 'ring-danger/40' : 'ring-line')} title={String(job.params.prompt ?? '')}>
          {job.preview ? <NsfwJobImg job={job} src={job.preview} className="size-full object-cover" pill={false} /> : isActive(job) ? <div className="shimmer size-full" /> : null}
          <div className="absolute inset-x-0 bottom-0 flex flex-col gap-1 bg-gradient-to-t from-black/80 to-transparent px-2 pt-4 pb-1.5">
            <div className="flex items-center gap-1 text-[10px] font-medium text-white/90">
              {job.status === 'error' ? <AlertTriangle className="size-2.5 text-danger" /> : job.status === 'canceled' ? <X className="size-2.5" /> : null}
              <span className="truncate">{job.status === 'error' ? (job.error ?? 'Failed') : job.status === 'queued' ? 'Queued' : job.status === 'canceled' ? 'Canceled' : `${job.progress?.node ?? 'Rendering'}…`}</span>
            </div>
            {isActive(job) && <ProgressBar value={job.status === 'queued' ? undefined : p} />}
          </div>
          {isActive(job) && (
            <button onClick={() => void cancel(job.id)} className="absolute top-1 right-1 grid size-5 place-items-center rounded-md bg-black/55 text-white opacity-0 transition group-hover:opacity-100 max-md:size-7 max-md:rounded-lg max-md:opacity-100" title="Cancel" aria-label="Cancel">
              <X className="size-3" />
            </button>
          )}
          {job.status === 'error' && (
            <button
              onClick={() => void retryJob(job)}
              className="absolute top-1 right-1 grid size-5 place-items-center rounded-md bg-black/55 text-white max-md:size-7 max-md:rounded-lg"
              title="Retry"
              aria-label="Retry"
            >
              <RotateCcw className="size-3" />
            </button>
          )}
        </div>
      )}
    </motion.div>
  )
}

function DoneTile({ asset }: { asset: Asset }): React.JSX.Element {
  const poster = asset.kind === 'image' ? fileUrl(asset.path) : asset.thumbPath ? fileUrl(asset.thumbPath) : ''
  const nsfw = useAssetNsfw(asset)
  return (
    <div
      draggable
      onDragStart={(e) => startAssetDrag(e, asset)}
      onDragEnd={endAssetDrag}
      onClick={() => editor.setSource(asset.id)}
      onDoubleClick={() => appendAsset(asset)}
      className="group relative aspect-video cursor-grab overflow-hidden rounded-[10px] bg-black/40 ring-1 ring-line transition hover:ring-line-strong active:cursor-grabbing"
      title={asset.prompt ?? asset.name}
    >
      {poster ? (
        <NsfwVeil state={nsfw} pill={false} className="absolute inset-0">
          <motion.img initial={{ opacity: 0, scale: 1.06 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.6, ease }} src={poster} alt="" draggable={false} className="pointer-events-none size-full object-cover" />
        </NsfwVeil>
      ) : (
        <div className="grid size-full place-items-center bg-grad-soft text-fg-2">{asset.kind === 'audio' ? <AudioLines className="size-4" /> : <Film className="size-4" />}</div>
      )}
      <Badge tone="success" className="absolute top-1 left-1 h-4.5 gap-0.5 bg-black/55 px-1 text-[9.5px] backdrop-blur">
        <Check className="size-2.5" /> Ready
      </Badge>
      <button
        onClick={(e) => {
          e.stopPropagation()
          appendAsset(asset)
        }}
        className="absolute top-1 right-1 hidden size-7 place-items-center rounded-lg bg-black/55 text-white backdrop-blur transition active:scale-90 max-md:grid"
        aria-label="Append to timeline"
      >
        <Plus className="size-3.5" />
      </button>
    </div>
  )
}
