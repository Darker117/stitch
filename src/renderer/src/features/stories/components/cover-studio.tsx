// Cover studio: design a story's cover with any installed image model (recipe, checkpoint, LoRAs), the
// story's characters on it if you like (kept on-model from their sheets), a prompt prefilled from the story
// in that model's own format, the cover's aspect and a few variations — then pick one as the story's face.
// Renders run in the job queue (`engine/cover-studio.ts`), so they finish and stay with the story even if
// this closes; reopening shows every option painted for it so far.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, LayoutGroup, motion } from 'motion/react'
import { Check, RotateCcw, ScanFace, Sparkles, Users, WandSparkles } from 'lucide-react'
import type { Asset, Character, GenJob, ID, LoraRef } from '@shared/types'
import { LoraStack, ModelFilePicker } from '@/components/model-library'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { Textarea } from '@/components/ui/input'
import { Avatar, Badge, Field, ProgressRing, StatusDot } from '@/components/ui/misc'
import { Dialog, Select } from '@/components/ui/overlay'
import { errorText, thumbUrl } from '@/lib/api'
import { characterRefs, loraInfo, takesImages, type LoraInfo } from '@/lib/characters'
import { isFlowCanceled } from '@/lib/flows'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCollection, useDoc } from '@/stores/db'
import { isActive, useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { AspectPicker } from '../../generate/params'
import { InstallMissingButton } from '../../models/install'
import { pickedFiles, runHint, RunWhere } from '@/components/run-where'
import { setCover, storyInfoOf, type CoverTarget } from '../engine/cover'
import { withStoryRun } from '../engine/story-characters'
import {
  charactersOf,
  COVER_DRAFT,
  coverKey,
  coverLlm,
  coverOptions,
  coverRecipes,
  initialDesign,
  isCoverRender,
  markCoversSeen,
  paintCovers,
  planCover,
  planSummary,
  rememberDesign,
  storyCharacterIds,
  templatePrompt,
  useCoverSeen,
  writeCoverPrompt
} from '../engine/cover-studio'
import { faceAssetId, useCharacters } from '../hooks'
import { CoverArt } from './art'
import { useCanPaint } from './cover'
import { initialsName } from './cast'

const ASPECTS = ['16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16', '21:9']

/** The studio as a dialog (a bottom sheet on phones). */
export function CoverStudio({ open, onClose, target }: { open: boolean; onClose: () => void; target: CoverTarget }): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title="Design a cover" description="Any image model, your characters on it if you like — then pick the one that becomes the story’s face." width={980}>
      <Studio key={`${target.collection}:${target.id}`} target={target} onClose={onClose} />
    </Dialog>
  )
}

// ─── Pieces ──────────────────────────────────────────────────────────────────

function CharacterChip({ c, active, onToggle }: { c: Character; active: boolean; onToggle: () => void }): React.JSX.Element {
  const face = useDoc('assets', faceAssetId(c))
  const pictured = characterRefs(c, 1).length > 0
  return (
    <motion.button
      layout="position"
      whileTap={{ scale: 0.95 }}
      onClick={onToggle}
      aria-pressed={active}
      title={pictured ? `${c.name} — kept on-model from their pictures` : `${c.name} — described in words (no reference picture)`}
      className={cn(
        'flex h-8 max-w-full items-center gap-1.5 rounded-full border py-0.5 pr-3 pl-0.5 text-[12px] font-medium transition-colors max-md:h-9 max-md:pr-3.5',
        active ? 'border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] text-fg' : 'border-line bg-white/[0.03] text-fg-2 hover:text-fg'
      )}
    >
      <span className="relative shrink-0">
        <Avatar src={face ? thumbUrl(face.path, 96) : undefined} name={initialsName(c.name)} size={27} />
        <AnimatePresence>
          {active && (
            <motion.span initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.6 }} transition={spring} className="absolute inset-0 grid place-items-center rounded-full bg-black/50">
              <Check className="size-3.5 text-white" strokeWidth={3} />
            </motion.span>
          )}
        </AnimatePresence>
      </span>
      <span className="min-w-0 truncate">{c.name || 'Unnamed'}</span>
      {pictured && <ScanFace className="size-3 shrink-0 text-accent" />}
    </motion.button>
  )
}

function PendingTile({ job }: { job: GenJob }): React.JSX.Element {
  const value = job.progress?.max ? job.progress.value / job.progress.max : undefined
  const label = job.origin?.sub === COVER_DRAFT ? 'Painting the scene…' : job.params.coverStage === 'characters' ? 'Adding the characters…' : job.status === 'queued' ? 'Waiting in queue…' : 'Painting…'
  return (
    <motion.div layout initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.96 }} transition={spring} className="relative aspect-[16/10] overflow-hidden rounded-xl bg-white/[0.03] ring-1 ring-line">
      {job.preview && <img src={job.preview} className="absolute inset-0 size-full object-cover opacity-90 blur-[1px]" />}
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/40">
        <ProgressRing value={job.status === 'running' ? value : undefined} size={26} />
        <span className="text-[11px] font-medium text-white/85">{label}</span>
      </div>
    </motion.div>
  )
}

function OptionTile({ asset, current, onUse }: { asset: Asset; current: boolean; onUse: () => void }): React.JSX.Element {
  return (
    <motion.div layout initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.96 }} transition={spring} className="group relative">
      <button onClick={onUse} disabled={current} aria-label={current ? 'The current cover' : 'Use as cover'} className="block w-full overflow-hidden rounded-xl bg-white/[0.03] ring-1 ring-line transition-shadow hover:ring-line-strong">
        <img src={thumbUrl(asset.path, 640)} draggable={false} className="aspect-[16/10] w-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.03]" />
      </button>
      {current ? (
        <span className="pointer-events-none absolute inset-0 rounded-xl ring-2 ring-[color-mix(in_oklab,var(--accent)_75%,transparent)]">
          <Badge tone="accent" className="absolute top-2 left-2 gap-1 backdrop-blur">
            <Check className="size-3" strokeWidth={3} /> Cover
          </Badge>
        </span>
      ) : (
        <span className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center bg-[linear-gradient(to_top,rgb(0_0_0/0.65),transparent)] pt-6 pb-2 opacity-0 transition-opacity duration-200 group-hover:opacity-100 max-md:opacity-100">
          <span className="rounded-full bg-black/45 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-md">Use as cover</span>
        </span>
      )}
    </motion.div>
  )
}

// ─── Studio ──────────────────────────────────────────────────────────────────

function Studio({ target, onClose }: { target: CoverTarget; onClose: () => void }): React.JSX.Element {
  const doc = useDoc(target.collection, target.id)
  const all = useCharacters()
  const assets = useCollection('assets')
  const recipes = useGen((s) => s.recipes)
  const jobs = useGen((s) => s.jobs)
  const canPaint = useCanPaint()
  const init = useMemo(() => initialDesign(target), [target])

  const [recipeId, setRecipeId] = useState(init.recipeId)
  const [model, setModel] = useState(init.model)
  const [loras, setLoras] = useState<LoraRef[]>(init.loras ?? [])
  const [characterIds, setCharacterIds] = useState<ID[]>([])
  const [aspect, setAspect] = useState(init.aspect)
  const [count, setCount] = useState(init.count)
  const [prompt, setPrompt] = useState('')
  // The prompt follows the story template until it's edited or written by the AI; `writtenFor` = its format.
  const [own, setOwn] = useState(false)
  const [writtenFor, setWrittenFor] = useState<string>()
  const [writing, setWriting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [infos, setInfos] = useState<LoraInfo[]>([])

  useEffect(() => {
    let alive = true
    void loraInfo(loras).then((i) => alive && setInfos(i))
    return () => {
      alive = false
    }
  }, [loras])

  // Options that land while the studio is open aren't "new" on the cover afterwards.
  useEffect(() => {
    markCoversSeen(target)
    return () => markCoversSeen(target)
  }, [target])

  const recipe = recipes.find((r) => r.id === recipeId)
  const modelSpec = recipe?.params.find((p) => p.type === 'model')
  const hasLoras = recipe ? recipe.params.some((p) => p.type === 'loras') : true
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const plan = useMemo(() => planCover({ recipeId, model, characterIds }, infos), [recipeId, model, characterIds, infos, recipes, all])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const characters = useMemo(() => charactersOf(characterIds), [characterIds, all])
  const info = useMemo(() => (doc ? storyInfoOf(doc) : undefined), [doc])
  const template = useMemo(() => (info ? templatePrompt(info, plan, characters, init.trigger) : ''), [info, plan, characters, init.trigger])
  useEffect(() => {
    if (own) return
    setPrompt(template)
    setWrittenFor(plan.format.format)
  }, [template, own, plan.format.format])

  const inStory = useMemo(() => (doc ? storyCharacterIds(doc) : []), [doc, all]) // eslint-disable-line react-hooks/exhaustive-deps
  const story = useMemo(() => charactersOf(inStory), [inStory])
  const others = useMemo(() => all.filter((c) => !inStory.includes(c.id)).sort((a, b) => Number(!!a.fromStory) - Number(!!b.fromStory) || b.updatedAt - a.updatedAt), [all, inStory])
  const toggle = (id: ID): void => setCharacterIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))

  const options = useMemo(() => coverOptions(assets, target), [assets, target])
  const pending = useMemo(() => Object.values(jobs).filter((j) => isActive(j) && isCoverRender(j, target) && j.origin?.sub !== 'cover').sort((a, b) => b.createdAt - a.createdAt), [jobs, target])
  const llm = coverLlm(target)

  const write = async (): Promise<void> => {
    if (!info) return
    setWriting(true)
    try {
      // A text step of the story's automation plan (its text model, placed away from the image model).
      const text = await withStoryRun({ kind: target.collection, id: target.id }, false, (run) =>
        run.step('text', () => writeCoverPrompt({ info, plan, characters, direction: own ? prompt : undefined, trigger: init.trigger, llm: run.llm ?? llm }))
      )
      setPrompt(text)
      setOwn(true)
      setWrittenFor(plan.format.format)
    } catch (err) {
      if (!isFlowCanceled(err)) toast.error('Could not write a prompt', errorText(err))
    } finally {
      setWriting(false)
    }
  }

  const paint = async (): Promise<void> => {
    setBusy(true)
    try {
      rememberDesign({ recipeId, model, loras, aspect, count })
      await paintCovers(target, { recipeId, model, loras, characterIds, prompt, aspect, count }, infos)
    } catch (err) {
      if (!isFlowCanceled(err)) toast.error('Could not paint covers', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const use = (a: Asset): void => {
    void setCover(target, a.id)
    toast.success('Cover set', doc?.title ? `“${doc.title}” has a new face.` : undefined)
  }

  const stale = own && writtenFor && writtenFor !== plan.format.format
  const blocked = !canPaint ? 'Start ComfyUI (Connectors) to paint covers' : plan.problem ?? (!prompt.trim() ? 'Write a prompt first' : undefined)

  if (!doc) return <div className="p-10 text-center text-[13px] text-fg-3">This story no longer exists.</div>

  return (
    <div className="flex min-h-full flex-col">
      <div className="grid flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] gap-6 p-5 max-md:grid-cols-1 max-md:gap-5 max-md:p-4">
        {/* Setup */}
        <div className="flex min-w-0 flex-col gap-5">
          <Field label="Image model">
            <Select
              value={recipeId ?? '__auto'}
              onChange={(v) => {
                setRecipeId(v === '__auto' ? undefined : v)
                setModel(undefined)
              }}
              options={[
                { value: '__auto', label: 'Automatic', hint: 'The best installed model — an edit model when characters are on it', icon: <StatusDot state="online" /> },
                ...coverRecipes(recipes).map((r) => ({
                  value: r.id,
                  label: r.name,
                  hint: r.available ? `${r.family}${takesImages(r) ? ' · takes references' : ''}` : (runHint(r) ?? 'Missing models'),
                  icon: <StatusDot state={r.available ? 'online' : 'offline'} />
                }))
              ]}
            />
          </Field>
          <AnimatePresence initial={false}>
            {(modelSpec || hasLoras || (recipe && !recipe.available)) && (
              <motion.div key={recipe?.id ?? 'auto'} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2, ease }} className="-mt-1 flex flex-col gap-4">
                {recipe && !recipe.available && <InstallMissingButton recipe={recipe} size="sm" className="self-start" />}
                {recipe?.runs && <RunWhere recipeId={recipe.id} files={pickedFiles(recipe, model, loras)} label={recipe.name} compact />}
                {modelSpec && (
                  <Field label={modelSpec.label === 'Model' ? 'Checkpoint' : modelSpec.label} help={recipe?.baseModelMatch ? 'Only files from this model family are listed.' : undefined}>
                    <ModelFilePicker folder={modelSpec.folder ?? 'diffusion_models'} value={model} onChange={setModel} baseModelMatch={recipe?.baseModelMatch} />
                  </Field>
                )}
                {hasLoras && (
                  <Field label="LoRAs" help={recipe ? undefined : 'Applied to whichever model paints, when they were made for it.'}>
                    <LoraStack
                      value={loras}
                      onChange={setLoras}
                      baseModelMatch={recipe?.baseModelMatch}
                      onInsertWords={(words) => {
                        const have = prompt.toLowerCase()
                        const add = words.filter((w) => !have.includes(w.trim().toLowerCase()))
                        if (!add.length) return
                        setPrompt((p) => `${p.trim().replace(/[,.]?$/, ',')} ${add.join(', ')}`)
                        setOwn(true)
                      }}
                    />
                  </Field>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          <Field label="Characters on the cover" help={characterIds.length ? planSummary(plan) : 'Optional. Characters with a sheet keep their faces through an edit model.'}>
            {story.length + others.length ? (
              <div className="flex flex-col gap-2.5">
                {story.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    <div className="text-[11px] font-medium text-fg-3">In this story</div>
                    <div className="flex flex-wrap gap-1.5">
                      {story.map((c) => (
                        <CharacterChip key={c.id} c={c} active={characterIds.includes(c.id)} onToggle={() => toggle(c.id)} />
                      ))}
                    </div>
                  </div>
                )}
                {others.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    {story.length > 0 && <div className="text-[11px] font-medium text-fg-3">Your characters</div>}
                    <div className="flex max-h-[128px] flex-wrap gap-1.5 overflow-y-auto">
                      {others.map((c) => (
                        <CharacterChip key={c.id} c={c} active={characterIds.includes(c.id)} onToggle={() => toggle(c.id)} />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-2 rounded-xl border border-dashed border-line px-3 py-2.5 text-[12px] text-fg-3">
                <Users className="size-3.5" /> No characters yet — make one in Characters to put them on covers.
              </div>
            )}
          </Field>

          <Field
            label="Prompt"
            action={
              <span className="flex items-center gap-1">
                <Badge className="max-md:hidden">{plan.format.label}</Badge>
                {own && (
                  <button onClick={() => setOwn(false)} title="Back to the prompt made from the story" className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-fg-3 transition hover:bg-white/[0.06] hover:text-fg-2 max-md:h-8">
                    <RotateCcw className="size-3" /> Reset
                  </button>
                )}
              </span>
            }
            help={own ? 'Your prompt is sent as written.' : 'Made from the story’s premise and setting, in this model’s format. Edit it, or let the story model write one.'}
          >
            <Textarea value={prompt} onChange={(e) => (setPrompt(e.target.value), setOwn(true))} minRows={5} maxRows={12} placeholder="What the cover shows…" className="text-[12.5px] leading-relaxed" />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" icon={<Sparkles className="size-3.5" />} loading={writing} disabled={!llm} title={llm ? undefined : 'Add a text model under Connectors'} onClick={() => void write()} className="max-md:h-9">
                {own ? 'Polish with AI' : 'Write with AI'}
              </Button>
              <AnimatePresence>
                {stale && (
                  <motion.span initial={{ opacity: 0, x: -4 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }} className="text-[11.5px] text-warning">
                    This model reads {plan.format.label.toLowerCase()} — rewrite or reset the prompt.
                  </motion.span>
                )}
              </AnimatePresence>
            </div>
          </Field>

          <Field label="Aspect">
            <LayoutGroup id="cover-aspect">
              <AspectPicker value={aspect} onChange={setAspect} options={ASPECTS} />
            </LayoutGroup>
          </Field>
          <Field label="Variations">
            <Segmented className="self-start" value={String(count) as '1' | '2' | '3' | '4'} onChange={(v) => setCount(Number(v))} items={(['1', '2', '3', '4'] as const).map((v) => ({ value: v, label: v }))} />
          </Field>
        </div>

        {/* Results */}
        <div className={cn('flex min-w-0 flex-col gap-3 md:sticky md:top-0 md:self-start', (pending.length > 0 || options.length > 0) && 'max-md:order-first')}>
          <div className="label-caps">Current cover</div>
          <CoverArt coverAssetId={doc.coverAssetId} title={doc.title} className="aspect-[16/9] w-full rounded-2xl ring-1 ring-line">
            <div className="absolute inset-0 bg-[linear-gradient(to_top,rgb(0_0_0/0.6),transparent_55%)]" />
            <div className="absolute inset-x-0 bottom-0 truncate p-3 font-serif text-[16px] font-semibold text-white">{doc.title || 'Untitled story'}</div>
          </CoverArt>
          <div className="mt-2 flex items-center justify-between gap-2">
            <div className="label-caps">Options</div>
            {options.length > 0 && <span className="text-[11px] text-fg-3">Tap one to make it the cover</span>}
          </div>
          {pending.length || options.length ? (
            <div className="grid max-h-[46vh] grid-cols-2 gap-2.5 overflow-y-auto pb-1 max-md:max-h-none">
              <AnimatePresence initial={false} mode="popLayout">
                {pending.map((j) => (
                  <PendingTile key={j.id} job={j} />
                ))}
                {options.map((a) => (
                  <OptionTile key={a.id} asset={a} current={doc.coverAssetId === a.id} onUse={() => use(a)} />
                ))}
              </AnimatePresence>
            </div>
          ) : (
            <div className="grid aspect-[16/7] place-items-center rounded-2xl border border-dashed border-line px-6 text-center text-[12px] leading-relaxed text-fg-3">
              Painted covers appear here — they stay with the story, so you can come back and choose later.
            </div>
          )}
        </div>
      </div>

      {/* Footer (inside the scroll area so it can read the studio's state) */}
      <div className="sticky bottom-0 z-10 flex items-center gap-3 border-t border-line bg-[var(--panel-strong)] px-5 py-3.5 backdrop-blur-xl max-md:flex-wrap max-md:gap-2 max-md:px-4 max-md:pt-3 max-md:pb-[calc(var(--sab,0px)+12px)]">
        {/* Phones: only why it can't paint (the plan shows under the characters). */}
        <div className={cn('min-w-0 flex-1 truncate text-[11.5px] text-fg-3 max-md:basis-full max-md:text-center', !blocked && 'max-md:hidden')}>{blocked ?? planSummary(plan)}</div>
        <Button variant="ghost" onClick={onClose} className="max-md:hidden">
          Close
        </Button>
        <Button variant="primary" icon={<WandSparkles className="size-3.5" />} loading={busy} disabled={!!blocked} title={blocked} onClick={() => void paint()} className="max-md:h-11 max-md:flex-1 max-md:rounded-xl">
          {count > 1 ? `Paint ${count} covers` : 'Paint a cover'}
        </Button>
      </div>
    </div>
  )
}

/**
 * Studio renders for a story's cover: how many are running (options and drafts; the one-click cover
 * shows its own progress), and how many options landed since the studio was last open this session.
 */
export function useCoverStudioStatus(target: CoverTarget): { running: number; fresh: number } {
  const jobs = useGen((s) => s.jobs)
  const assets = useCollection('assets')
  const seen = useCoverSeen((s) => s.at[coverKey(target)] ?? Number.MAX_SAFE_INTEGER)
  const running = useMemo(() => Object.values(jobs).filter((j) => isActive(j) && isCoverRender(j, target) && j.origin?.sub !== 'cover').length, [jobs, target])
  const fresh = useMemo(() => coverOptions(assets, target).filter((a) => a.origin?.sub !== 'cover' && a.createdAt > seen).length, [assets, target, seen])
  return { running, fresh }
}
