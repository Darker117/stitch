// Right side panel: ADVENTURE (plot / cards / scripts / details), MEMORY
// (the story's memory: `MemoryPanel.tsx`) and GAMEPLAY (AI models / appearance).
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { useInspectLlm } from '@/lib/inspect'
import { AnimatePresence, motion, useDragControls } from 'motion/react'
import {
  Accessibility,
  Film,
  Clapperboard,
  FlaskConical,
  ImageIcon,
  Mic,
  Puzzle,
  MousePointerClick,
  ScanSearch,
  ShieldCheck,
  X
} from 'lucide-react'
import type { Adventure, AdventureSettings, Character, GenKind, LoraRef, Scenario } from '@shared/types'
import { LoraStack, ModelFilePicker } from '@/components/model-library'
import { ImageSettings, ImageSettingsButton } from '@/components/image-settings'
import { StylePicker } from '@/components/image-styles'
import type { ImageStylePreset } from '@shared/image-styles'
import { storyStylePatch } from '@/lib/image-styles'
import { keptOnModelChange, mergeImageParams, type ImageParams } from '@/lib/image-settings'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, SliderField, SwitchRow, Tabs } from '@/components/ui/controls'
import { LipSyncNote, VideoQualityField } from '@/components/video-quality'
import { Input } from '@/components/ui/input'
import { Badge, Field, StatusDot } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'
import { VoicePicker } from '@/components/voice-picker'
import { pickEditRecipe, refRecipeId, takesImages } from '@/lib/characters'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import type { LlmChoice } from '@/lib/llm'
import { useGen, useHasRecipeKind } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { SAFETY_TEXT } from '../engine/defaults'
import { pageModeOf } from '../engine/manga-page'
import { MAX_PANELS } from '@shared/manga'
import type { StoryInfo } from '../engine/ai'
import { storyText } from '../engine/text'
import { adventureBackupJson, saveFile } from '../engine/io'
import { activeScriptIds } from '../engine/scripts/library'
import { StoryCardsBoard } from '../components/cards'
import { CastList, StoryCharactersPanel } from '../components/cast'
import { LocationSheetsPanel } from '../components/locations'
import { PlotComponentsEditor, PlotCard } from '../components/plot'
import { StoryDetails } from '../components/details'
import { GameEditor } from '../components/game'
import { gameOf, trackLatest } from '../engine/game'
import { AdventureScripts } from '../components/scripts/AdventureScripts'
import { StorySkillsPanel } from '@/features/skills/StorySkills'
import type { StoryChange } from '../hooks'
import { TEXT_STYLES, THEMES, type ThemeDef } from '../themes'
import { Accordion } from './bits'
import { InfoPanelRow, StoryModelSettings } from './ModelSettings'
import { MemoryPanel } from './MemoryPanel'
import { PlayerChoice } from './PlayerChoice'
import { InstallMissingButton } from '../../models/install'
import { pickedFiles, runHint, RunWhere } from '@/components/run-where'
import { AspectPicker } from '../../generate/params'
import { ChubCardsMenu, ChubShareSection } from '../../chub/Share'

type Change = (p: Partial<Adventure> | ((cur: Adventure) => Partial<Adventure>)) => void

/** Adding cast members while playing (with the opt-in "joins the story" line). */
type CastProps = { onAdd: (characters: Character[], announce: boolean) => void; busy: boolean }

// ─── Adventure tab ───────────────────────────────────────────────────────────

function AdventureTab({
  adv,
  change,
  flush,
  scenario,
  info,
  onStudio,
  studioBusy,
  cast,
  openGame
}: {
  adv: Adventure
  change: Change
  /** Writes the screen's pending edits (before a Chub import adds cards, so it can't overwrite them). */
  flush?: () => Promise<void>
  scenario?: Scenario
  info: StoryInfo
  onStudio: () => void
  studioBusy: boolean
  cast?: CastProps
  /** Bumped to show the Game section (the turn bar's "Make your own commands…"). */
  openGame?: number
}): React.JSX.Element {
  const [sub, setSub] = useState<'plot' | 'cards' | 'game' | 'scripts' | 'details'>(openGame ? 'game' : 'plot')
  useEffect(() => {
    if (openGame) setSub('game')
  }, [openGame])
  const scripts = activeScriptIds(adv, scenario).length
  const mediaCount = adv.actions.reduce((n, a) => n + (a.media?.length ?? 0), 0)
  return (
    <div className="flex flex-col gap-4">
      <Segmented
        caps
        size="sm"
        className="w-full [&>button]:flex-auto [&>button]:justify-center [&>button]:px-2 [&>button]:whitespace-nowrap"
        value={sub}
        onChange={setSub}
        items={[
          { value: 'plot', label: 'Plot' },
          { value: 'cards', label: 'Cards', count: adv.cards.length },
          { value: 'game', label: 'Game' },
          { value: 'scripts', label: 'Scripts', count: scripts || undefined },
          { value: 'details', label: 'Details' }
        ]}
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={sub} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.22, ease }}>
          {sub === 'plot' && (
            <div className="flex flex-col gap-3">
              <PlotComponentsEditor plot={adv.plot} onChange={(plot) => change({ plot })} always presets scenarioInstructions={scenario?.plot.aiInstructions} responseLength={adv.settings.responseLength} />
            </div>
          )}
          {sub === 'scripts' && <AdventureScripts adv={adv} scenario={scenario} change={change} />}
          {sub === 'game' && (
            <div className="flex flex-col gap-3">
              {/* Whether the box shows at all (Storytelling has the same switch). */}
              <div className="rounded-2xl border border-line p-3.5">
                <InfoPanelRow adv={adv} set={(p) => change((cur) => ({ settings: { ...cur.settings, ...p } }))} />
              </div>
              <GameEditor
                game={adv.game}
                adv={adv}
                info={info}
                onChange={(game) => {
                  const had = !!gameOf(adv)
                  change({ game })
                  // A game just switched on reads the latest passage, so the box shows from now on.
                  if (!had && gameOf({ game })) setTimeout(() => void flush?.().then(() => trackLatest({ ...adv, game })), 0)
                }}
              />
            </div>
          )}
          {sub === 'cards' && (
            <div className="flex flex-col gap-5">
              <CastList cards={adv.cards} onChange={(fn) => change((cur) => ({ cards: fn(cur.cards) }))} onAdd={cast?.onAdd} join={cast ? { busy: cast.busy } : undefined} />
              <StoryCharactersPanel story={{ kind: 'adventures', id: adv.id }} doc={adv} onSettings={(storyCast) => change((cur) => ({ settings: { ...cur.settings, storyCast } }))} />
              <LocationSheetsPanel story={{ kind: 'adventures', id: adv.id }} doc={adv} onSettings={(storyCast) => change((cur) => ({ settings: { ...cur.settings, storyCast } }))} />
              <div className="h-px bg-line" />
              <StoryCardsBoard
                columns={2}
                story={{ kind: 'adventures', id: adv.id }}
                cards={adv.cards}
                onChange={(next) => change((cur) => ({ cards: typeof next === 'function' ? next(cur.cards) : next }))}
                info={info}
                toolbarExtra={<ChubCardsMenu story={{ kind: 'adventure', id: adv.id, title: adv.title }} cards={adv.cards} beforeWrite={flush} />}
              />
            </div>
          )}
          {sub === 'details' && (
            <StoryDetails
              doc={adv}
              change={change as unknown as StoryChange}
              collection="adventures"
              template={scenario?.template}
              info={info}
              onExportBackup={() => void adventureBackupJson(adv).then((json) => saveFile(adv.title || 'adventure', json, 'json'))}
              onExportText={() => void saveFile(adv.title || 'adventure', `${adv.title}\n\n${storyText(adv.actions)}\n`, 'txt')}
              extra={
                <>
                  <Field label="You play as" help="Yourself (your profile), one of your characters or the story’s own hero. Switch any time — the next turn, scenes and voices follow.">
                    <PlayerChoice adv={adv} onPlayer={(p) => change((cur) => ({ player: { ...cur.player, ...p } }))} onCards={(fn) => change((cur) => ({ cards: fn(cur.cards) }))} />
                  </Field>
                  <div className="flex items-center gap-3 rounded-2xl border border-line bg-grad-soft p-4">
                    <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-white/10 text-fg">
                      <Clapperboard className="size-4.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-semibold">Send to Studio</div>
                      <div className="text-[11.5px] leading-snug text-fg-2">{mediaCount ? `Build a timeline from ${mediaCount} image${mediaCount === 1 ? '' : 's'}, clips and narration.` : 'See, Animate or Narrate some turns first.'}</div>
                    </div>
                    <Button size="sm" variant="primary" disabled={!mediaCount} loading={studioBusy} onClick={onStudio}>
                      Send
                    </Button>
                  </div>
                  <ChubShareSection source={{ adventureId: adv.id }} />
                </>
              }
            />
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

// ─── Gameplay: AI models ─────────────────────────────────────────────────────

type SceneMode = 'off' | 'images' | 'video' | 'both'

const SCENE_HELP: Record<SceneMode, string> = {
  off: 'Nothing renders on its own — use See and Animate on any passage whenever you want.',
  images: 'A still is rendered for every new AI passage.',
  video: 'Every new AI passage becomes a short clip with native sound.',
  both: 'Each passage gets a still first, then a clip animated from that still so they match.'
}

type GenPrefs = { model?: string; loras?: LoraRef[]; trigger?: string; duration?: number }

/** Recipe, checkpoint, LoRA stack and trigger words for one media kind. LoRAs work on Automatic too. */
function SceneModel({ kind, recipeId, prefs, onRecipe, onPrefs }: { kind: GenKind; recipeId?: string; prefs: GenPrefs; onRecipe: (id: string | undefined) => void; onPrefs: (p: GenPrefs) => void }): React.JSX.Element {
  const all = useGen((st) => st.recipes)
  const recipes = useMemo(() => all.filter((r) => r.kind === kind && r.mode !== 'image-edit'), [all, kind])
  const recipe = recipes.find((r) => r.id === recipeId)
  const modelSpec = recipe?.params.find((p) => p.type === 'model')
  // Automatic: every video recipe is MiniMax H3, so video LoRAs are filtered to it; image LoRAs made for
  // another family than the model Automatic picks are skipped at render time.
  const hasLoras = recipe ? recipe.params.some((p) => p.type === 'loras') : true
  const loraMatch = recipe?.baseModelMatch ?? (kind === 'video' ? recipes.find((r) => r.baseModelMatch)?.baseModelMatch : undefined)
  const [trigger, setTrigger] = useState(prefs.trigger ?? '')
  useEffect(() => setTrigger(prefs.trigger ?? ''), [prefs.trigger])
  const auto =
    kind === 'image'
      ? 'Best installed model. With characters (or a place seen before) it uses an edit model with their references for the angle each is seen from — your avatar for you. LoRAs made for another model paint the scene first, then the edit model puts the characters in.'
      : 'FastH3 Omni (else H3 Reference) when characters are locked and one is installed, otherwise FastH3 from a keyframe — or from the previous clip’s last frame. LoRAs apply to either.'
  return (
    <div className="flex flex-col gap-4">
      <Field label={kind === 'image' ? 'Image model' : 'Video model'}>
        <Select
          value={recipeId ?? '__auto'}
          onChange={(v) => onRecipe(v === '__auto' ? undefined : v)}
          options={[
            { value: '__auto', label: 'Automatic', icon: <StatusDot state="online" /> },
            ...recipes.map((r) => ({ value: r.id, label: r.name, hint: r.available ? r.family : (runHint(r) ?? 'Missing models'), icon: <StatusDot state={r.available ? 'online' : 'offline'} /> }))
          ]}
        />
      </Field>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={recipe?.id ?? 'auto'} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2, ease }} className="flex flex-col gap-4">
          {!recipe && <p className="-mt-2 text-[12px] leading-relaxed text-fg-3">{auto} Pick a specific model to choose its checkpoint.</p>}
          {recipe && !recipe.available && !recipe.runs && (
            <div className="-mt-2 space-y-2">
              <p className="text-[12px] text-warning">Missing: {recipe.missing?.join(', ') || 'model files'} — grab them from the Models page.</p>
              <InstallMissingButton recipe={recipe} size="sm" />
            </div>
          )}
          {recipe?.runs && <RunWhere className="-mt-2" recipeId={recipe.id} files={pickedFiles(recipe, prefs.model, prefs.loras)} label={recipe.name} compact />}
          {modelSpec && (
            <Field label={modelSpec.label === 'Model' ? 'Checkpoint' : modelSpec.label} help={recipe?.baseModelMatch ? 'Only files from this model family are listed.' : undefined}>
              <ModelFilePicker folder={modelSpec.folder ?? 'diffusion_models'} value={prefs.model} onChange={(model) => onPrefs({ model })} baseModelMatch={recipe?.baseModelMatch} />
            </Field>
          )}
          {hasLoras && (
            <Field label="LoRAs" help={recipe ? 'Stack as many as you like — each has its own strength.' : 'Applied to whichever model runs, when they were made for it.'}>
              <LoraStack
                value={prefs.loras ?? []}
                onChange={(loras) => onPrefs({ loras })}
                baseModelMatch={loraMatch}
                onInsertWords={(words) => {
                  const have = trigger.split(',').map((w) => w.trim().toLowerCase())
                  const next = [trigger.trim(), ...words.filter((w) => !have.includes(w.trim().toLowerCase()))].filter(Boolean).join(', ')
                  setTrigger(next)
                  onPrefs({ trigger: next || undefined })
                }}
              />
            </Field>
          )}
          {hasLoras && (
            <Field label="Always add to the prompt" help="LoRA activation words or style tags, appended to every scene.">
              <Input value={trigger} placeholder="e.g. ghibli style, film grain" onChange={(e) => setTrigger(e.target.value)} onBlur={() => onPrefs({ trigger: trigger.trim() || undefined })} />
            </Field>
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

const STILL_AUTO =
  'Best installed model. With characters (or a place seen before) it uses an edit model with their references for the angle each is seen from — your avatar for you. LoRAs made for another model paint the scene first, then the edit model puts the characters in.'

/** The stills' model with every one of its settings (sampling, size, hires fix…), the LoRA stack and trigger words. */
function StillModel({ s, set }: { s: AdventureSettings; set: (p: Partial<AdventureSettings>) => void }): React.JSX.Element {
  const g = s.imageGen ?? {}
  const [trigger, setTrigger] = useState(g.trigger ?? '')
  useEffect(() => setTrigger(g.trigger ?? ''), [g.trigger])
  const params = useMemo(() => ({ ...g.params, model: g.model, loras: g.loras }), [g.params, g.model, g.loras])
  const onParams = (patch: ImageParams): void => {
    const { model, loras, ...rest } = patch
    const next = { ...s.imageGen }
    if ('model' in patch) next.model = model as string | undefined
    if ('loras' in patch) next.loras = loras as LoraRef[] | undefined
    if (Object.keys(rest).length) next.params = mergeImageParams(g.params, rest)
    set({ imageGen: next })
  }
  const addWords = (words: string[]): void => {
    const have = trigger.split(',').map((w) => w.trim().toLowerCase())
    const next = [trigger.trim(), ...words.filter((w) => !have.includes(w.trim().toLowerCase()))].filter(Boolean).join(', ')
    setTrigger(next)
    set({ imageGen: { ...s.imageGen, trigger: next || undefined } })
  }
  // A style sets the model, checkpoint, LoRAs, settings and words in one go; picking another model by hand leaves it.
  const applyStyle = async (style: ImageStylePreset, optional: string[]): Promise<void> => {
    const { patch, resolved } = await storyStylePatch(s, style, optional)
    set(patch)
    toast.success(`Stills now use ${style.name}`, resolved.notes[0] ?? (resolved.missing.length ? `Not installed yet: ${resolved.missing.join(', ')}` : undefined))
  }
  return (
    <>
    <Field label="Style" help="A look with its exact models, LoRAs and settings. Your characters still come from their sheets.">
      <StylePicker value={g.style} extras={g.styleExtras} onApply={applyStyle} applyLabel="Use for this story" />
    </Field>
    <ImageSettings
      recipeId={s.imageRecipeId}
      onRecipe={(imageRecipeId) => set({ imageRecipeId, imageGen: { ...s.imageGen, model: undefined, params: keptOnModelChange(g.params), style: undefined, styleExtras: undefined } })}
      params={params}
      onParams={onParams}
      modes={STILL_MODES}
      automatic={STILL_AUTO}
      omit={STILL_OMIT}
      context={{ aspect: g.aspect ?? '16:9' }}
      onInsertWords={addWords}
    >
      <Field label="Always add to the prompt" help="LoRA activation words or style tags, appended to every scene.">
        <Input value={trigger} placeholder="e.g. ghibli style, film grain" onChange={(e) => setTrigger(e.target.value)} onBlur={() => set({ imageGen: { ...s.imageGen, trigger: trigger.trim() || undefined } })} />
      </Field>
    </ImageSettings>
    </>
  )
}

const STILL_MODES = ['text', 'reference']
/** Clip settings the Clips tab sets itself (checkpoint, LoRAs, quality, aspect, length). */
const CLIP_OMIT = ['model', 'loras', 'videoQuality', 'aspect', 'duration']
/** The stills' aspect has its own picker below. */
const STILL_OMIT = ['aspect']

/** How stills stay consistent: carrying on from the last still, and characters repainted from their references. */
function StillConsistency({ s, set }: { s: AdventureSettings; set: (p: Partial<AdventureSettings>) => void }): React.JSX.Element {
  const recipes = useGen((st) => st.recipes)
  const edit = useMemo(() => pickEditRecipe(recipes), [recipes])
  const chosen = recipes.find((r) => r.id === s.imageRecipeId)
  const textOnly = !!chosen && !takesImages(chosen)
  const img = (p: Partial<NonNullable<AdventureSettings['imageGen']>>): void => set({ imageGen: { ...s.imageGen, ...p } })
  return (
    <>
      <SwitchRow
        label="Carry on from the last still"
        help="In the same place, the next still grows from the one before — image to image, or the previous moment as a reference for edit models — so the room, the light and everyone’s clothes carry on. A new place starts fresh."
        checked={s.imageGen?.continuity !== false}
        onChange={(continuity) => img({ continuity })}
      />
      <SwitchRow
        label="Keep characters on-model"
        help={
          !edit
            ? 'Needs an edit model (Qwen Image Edit or Flux 2 Klein) — get one on the Models page. Until then a close shot of one person starts from their picture.'
            : textOnly
              ? `${chosen!.name} can’t take reference pictures, so it paints each still first and ${edit.name} then repaints every character from their references — you from your avatar. About twice as long.`
              : `When the image model can’t take reference pictures, ${edit.name} repaints every character from their references afterwards — you from your avatar.`
        }
        checked={s.imageGen?.faces !== false && !!edit}
        disabled={!edit}
        onChange={(faces) => img({ faces })}
      />
      <SwitchRow
        label="Write the picture’s prompt from the turn"
        help="The story model rewrites the turn into one prompt the way the image model reads best — tags for anime models, flowing prose for Krea, Qwen and Flux — keeping everyone, where they stand and what they do, and naming the camera exactly (shot, angle, lens, how movement shows). A page is storyboarded panel by panel like a manga or manhwa: each panel its own shot and angle, speed lines, focus lines and impact bursts where things move. Off: the prompt is put together from the planned shot as it is."
        checked={s.imageGen?.writePrompt !== false}
        onChange={(writePrompt) => img({ writePrompt })}
      />
    </>
  )
}

const BUBBLE_HELP: Record<NonNullable<AdventureSettings['bubbles']>, string> = {
  off: 'No bubbles. The lines are still spoken in clips.',
  auto: 'Speech and thought bubbles with the story’s exact words on anime and comic styles (model, LoRAs, style words or story tags).',
  always: 'Speech and thought bubbles on every still and clip that has dialogue.'
}

const PAGE_STYLES = [
  { value: 'auto', label: 'Auto' },
  { value: 'manga', label: 'Manga' },
  { value: 'manhwa', label: 'Manhwa' },
  { value: 'comic', label: 'Comic' }
] as const

const PAGE_HELP: Record<(typeof PAGE_STYLES)[number]['value'], string> = {
  auto: 'Manga for anime and manga looks, a manhwa strip for webtoon ones, else a comic page.',
  manga: 'Panels read right to left, a wide one across the top.',
  manhwa: 'One tall strip of panels read top to bottom, like a webtoon.',
  comic: 'Panels read left to right, a wide one across the top.'
}

const LAYOUTS = [
  { value: 'auto', label: 'Automatic' },
  { value: 'single', label: 'One picture' },
  { value: 'manga', label: 'Manga page' },
  { value: 'manhwa', label: 'Manhwa strip' },
  { value: 'comic', label: 'Comic page' }
] as const

const LAYOUT_HELP: Record<(typeof LAYOUTS)[number]['value'], string> = {
  auto: 'A manga page when the story’s image style is Manga, a manhwa strip when its look says manhwa or webtoon, else one picture a See.',
  single: 'One picture a See, its bubbles fitted in (a busy moment can still be a small page — below).',
  manga: 'Every See is a manga page read right to left: the story model storyboards it like a mangaka — how many panels, each one’s shot, angle, framing, faces and effects — and every line, thought and narration caption is lettered word for word.',
  manhwa: 'Every See is a manhwa strip read top to bottom: wide cinematic panels with room between beats, storyboarded by the story model, every line lettered word for word.',
  comic: 'Every See is a comic page read left to right, storyboarded by the story model, every line lettered word for word.'
}

const PAGE_METHODS = [
  { value: 'auto', label: 'Automatic' },
  { value: 'layout', label: 'One render with the image editor' },
  { value: 'boxes', label: 'One render from layout boxes' },
  { value: 'panels', label: 'Panel by panel' }
] as const

const METHOD_HELP: Record<(typeof PAGE_METHODS)[number]['value'], string> = {
  auto: 'Panel by panel: every panel keeps its exact shape, camera and staging, in the stills’ own look; Stitch puts the page together and letters it. The one-render ways are faster but the model may re-lay the page out (it’s checked, and made panel by panel when it does).',
  layout: 'The image editor (Settings → Images → Image edits) fills in the page’s coloured layout in one render — every panel in one coherent drawing, the characters from their sheets, the balloons lettered by the model.',
  boxes: 'A model that reads layout boxes (MOSS-Image, Ideogram 4 — chosen as the stills’ model) draws the page from a box for every panel, person and balloon, in its own look and with its LoRAs (a speech-bubble LoRA helps here); the image editor then puts the characters in from their sheets. Any other stills model draws the page another way.',
  panels: 'The stills’ own model paints each panel on its own, in its own look (its checkpoint, LoRAs and settings); Stitch puts the page together and letters every balloon. Takes as long as one picture a panel.'
}

/** Whether a See is a manga / manhwa / comic page, how many panels, how it's drawn and who letters it. */
function PageLayout({ s, set }: { s: AdventureSettings; set: (p: Partial<AdventureSettings>) => void }): React.JSX.Element {
  const img = (p: Partial<NonNullable<AdventureSettings['imageGen']>>): void => set({ imageGen: { ...s.imageGen, ...p } })
  const layout = s.imageGen?.layout ?? 'auto'
  const mode = pageModeOf({ settings: s }, [s.imageGen?.trigger, s.imageGen?.style].filter(Boolean).join(' '))
  const method = s.imageGen?.pageMethod ?? 'auto'
  const color = s.imageGen?.pageColor ?? 'auto'
  const canCheck = !!useInspectLlm()
  return (
    <div className="flex flex-col gap-2">
      <div className="label-caps">Pictures as</div>
      <Select value={layout} onChange={(v) => img({ layout: v === 'auto' ? undefined : (v as NonNullable<NonNullable<AdventureSettings['imageGen']>['layout']>) })} options={LAYOUTS.map((l) => ({ value: l.value, label: l.label }))} />
      <p className="text-[12px] text-fg-2">
        {LAYOUT_HELP[layout]}
        {layout === 'auto' ? (mode ? ` This story’s look: every See is a ${mode === 'manhwa' ? 'manhwa strip' : `${mode} page`}.` : ' This story: one picture a See.') : ''}
      </p>
      <AnimatePresence initial={false}>
        {mode && (
          <motion.div key="page" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22, ease }} className="flex flex-col gap-2 overflow-hidden">
            <div className="label-caps mt-1">Panels a page</div>
            <Select
              value={String(s.imageGen?.pagePanels ?? 'auto')}
              onChange={(v) => img({ pagePanels: v === 'auto' ? undefined : Number(v) })}
              options={[{ value: 'auto', label: `As the moment needs (up to ${MAX_PANELS[mode]})` }, ...Array.from({ length: MAX_PANELS[mode] }, (_, i) => ({ value: String(i + 1), label: i === 0 ? 'One panel' : `Up to ${i + 1} panels` }))]}
            />
            <div className="label-caps mt-1">Colour</div>
            <Segmented
              caps
              className="w-full [&>button]:flex-1 [&>button]:justify-center"
              value={color}
              onChange={(v) => img({ pageColor: v === 'auto' ? undefined : v })}
              items={[
                { value: 'auto', label: 'Automatic' },
                { value: 'color', label: 'Full colour' },
                { value: 'bw', label: 'Black & white' }
              ]}
            />
            <p className="text-[12px] text-fg-2">
              {color === 'auto' ? `${mode === 'manga' ? 'Black and white with screentone, like printed manga.' : 'Full colour.'} Pick one to choose for yourself.` : color === 'bw' ? 'Ink and screentone shading, no colour anywhere — the storyboard plans light and mood in shadow and tone.' : 'Every panel in colour, its colours from the scene and its light.'}
            </p>
            <SwitchRow
              label="Check every panel"
              help={canCheck ? 'A model that can see looks at each panel before the page is put together — melted or extra limbs, wrong fingers, a face off its reference, the wrong camera — and has it repaired or drawn again (panel-by-panel pages).' : 'Needs a model that can see pictures (Settings → Images → Picture checks). Until then panels go in as painted.'}
              checked={canCheck && s.imageGen?.panelChecks !== false}
              disabled={!canCheck}
              onChange={(on) => img({ panelChecks: on ? undefined : false })}
            />
            <div className="label-caps mt-1">How the page is drawn</div>
            <Select value={method} onChange={(v) => img({ pageMethod: v === 'auto' ? undefined : (v as NonNullable<NonNullable<AdventureSettings['imageGen']>['pageMethod']>) })} options={PAGE_METHODS.map((m) => ({ value: m.value, label: m.label }))} />
            <p className="text-[12px] text-fg-2">{METHOD_HELP[method]}</p>
            <div className="label-caps mt-1">Who letters the balloons</div>
            <Segmented
              caps
              className="w-full [&>button]:flex-1 [&>button]:justify-center"
              value={s.imageGen?.lettering ?? 'model'}
              onChange={(v) => img({ lettering: v === 'model' ? undefined : v })}
              items={[
                { value: 'model', label: 'The model' },
                { value: 'stitch', label: 'Stitch' }
              ]}
            />
            <p className="text-[12px] text-fg-2">
              {(s.imageGen?.lettering ?? 'model') === 'model'
                ? 'A page drawn in one render letters its speech, thought and narration balloons itself; Stitch reads them back and covers any line that came out wrong. Pages made panel by panel are lettered by Stitch.'
                : 'Stitch letters every balloon itself over the page, on any model.'}
            </p>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/** Busy moments as one page of panels, and who letters the bubbles: the image model (checked by the text reader) or Stitch. */
function BubbleLettering({ s, set }: { s: AdventureSettings; set: (p: Partial<AdventureSettings>) => void }): React.JSX.Element {
  const img = (p: Partial<NonNullable<AdventureSettings['imageGen']>>): void => set({ imageGen: { ...s.imageGen, ...p } })
  const page = s.imageGen?.panels !== false
  const style = s.imageGen?.pageStyle ?? 'auto'
  return (
    <>
      <SwitchRow
        label="Lay a busy moment out as a page"
        help="A See always makes one picture. When a moment has more lines than one shot has room for, that picture is a page of up to three panels — each its own shot, closer on whoever speaks — with the bubbles in their own spots. Off: one shot, its bubbles fitted in."
        checked={page}
        onChange={(panels) => img({ panels })}
      />
      {page && (
        <div className="flex flex-col gap-1.5">
          <div className="label-caps">Page style</div>
          <Segmented caps className="w-full [&>button]:flex-1 [&>button]:justify-center" value={style} onChange={(v) => img({ pageStyle: v === 'auto' ? undefined : v })} items={[...PAGE_STYLES]} />
          <p className="text-[12px] text-fg-2">{PAGE_HELP[style]}</p>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <div className="label-caps">Who letters the bubbles</div>
        <Segmented
          caps
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
          value={s.imageGen?.lettering ?? 'model'}
          onChange={(v) => img({ lettering: v === 'model' ? undefined : v })}
          items={[
            { value: 'model', label: 'The model' },
            { value: 'stitch', label: 'Stitch' }
          ]}
        />
        <p className="text-[12px] text-fg-2">
          {(s.imageGen?.lettering ?? 'model') === 'model'
            ? 'Models that letter well — MOSS-Image, Ideogram 4, Qwen Image 2.1, Flux.2 Klein — draw the exact words into the picture; Stitch reads them back and puts its own bubble over any line that came out wrong. Other models: Stitch letters them.'
            : 'Stitch letters every bubble itself over the picture, on any model.'}
        </p>
      </div>
    </>
  )
}

function ScenesSection({ s, set }: { s: AdventureSettings; set: (p: Partial<AdventureSettings>) => void }): React.JSX.Element {
  // No video recipe listed at all (the phone app offline): only stills are offered; the saved clip settings stay as they are.
  const clips = useHasRecipeKind('video')
  const mode: SceneMode = s.autoSee && s.autoAnimate && clips ? 'both' : s.autoSee ? 'images' : s.autoAnimate && clips ? 'video' : 'off'
  const [chosenTab, setTab] = useState<'image' | 'video'>(mode === 'video' ? 'video' : 'image')
  const tab = clips ? chosenTab : 'image'
  const recipes = useGen((st) => st.recipes)
  const models = useGen((st) => st.models.diffusion_models)
  // The reference model a clip would take (FastH3 Omni, else H3 Reference): it can watch the previous shot.
  const refModel = useMemo(() => (models ? recipes.find((r) => r.id === refRecipeId(s.videoRecipeId)) : undefined), [recipes, models, s.videoRecipeId])
  const bubbles = s.bubbles ?? 'auto'
  // Every See a page: its balloons are part of it (the bubbles below are for single pictures and clips).
  const paged = !!pageModeOf({ settings: s }, [s.imageGen?.trigger, s.imageGen?.style].filter(Boolean).join(' '))
  const v = s.videoGen ?? {}
  const video = (p: Partial<NonNullable<AdventureSettings['videoGen']>>): void => set({ videoGen: { ...s.videoGen, ...p } })
  return (
    <>
      <div className="flex flex-col gap-2">
        <div className="label-caps">Generate after each turn</div>
        <Segmented
          caps
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
          value={mode}
          onChange={(m) => {
            // Without clips, the clip half of the saved choice is kept for when they're back.
            set(clips ? { autoSee: m === 'images' || m === 'both', autoAnimate: m === 'video' || m === 'both' } : { autoSee: m === 'images' })
            if (m === 'video') setTab('video')
            else if (m === 'images') setTab('image')
          }}
          items={[
            { value: 'off', label: 'Off' },
            { value: 'images', label: 'Images' },
            ...(clips
              ? [
                  { value: 'video' as const, label: 'Video' },
                  { value: 'both' as const, label: 'Both' }
                ]
              : [])
          ]}
        />
        <AnimatePresence mode="wait" initial={false}>
          <motion.p key={mode} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2 }} className="text-[12px] text-fg-2">
            {clips ? SCENE_HELP[mode] : mode === 'images' ? SCENE_HELP.images : 'Nothing renders on its own — use See on any passage whenever you want.'}
          </motion.p>
        </AnimatePresence>
      </div>
      <div className="h-px bg-line" />
      {clips && (
        <Segmented
          size="sm"
          className="self-start"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'image', label: 'Stills', icon: <ImageIcon className="size-3.5" /> },
            { value: 'video', label: 'Clips', icon: <Film className="size-3.5" /> }
          ]}
        />
      )}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={tab} initial={{ opacity: 0, x: tab === 'video' ? 12 : -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: tab === 'video' ? -12 : 12 }} transition={{ duration: 0.22, ease }}>
          {tab === 'image' ? (
            <div className="flex flex-col gap-4">
              <StillModel s={s} set={set} />
              <Field label="Aspect ratio" help={clips ? 'Clips follow it unless you give them their own.' : undefined}>
                <AspectPicker value={s.imageGen?.aspect ?? '16:9'} onChange={(aspect) => set({ imageGen: { ...s.imageGen, aspect } })} />
              </Field>
              <StillConsistency s={s} set={set} />
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <SceneModel kind="video" recipeId={s.videoRecipeId} prefs={v} onRecipe={(videoRecipeId) => set({ videoRecipeId, videoGen: { ...s.videoGen, model: undefined, params: undefined } })} onPrefs={(p) => video(p)} />
              {s.videoRecipeId && (
                // every other setting of the chosen video model: steps, sampler, shift, guidance, seed…
                <ImageSettingsButton
                  kind="video"
                  title="Clip model settings"
                  recipeId={s.videoRecipeId}
                  onRecipe={(videoRecipeId) => videoRecipeId && set({ videoRecipeId, videoGen: { ...s.videoGen, model: undefined, params: undefined } })}
                  params={(v.params ?? {}) as ImageParams}
                  onParams={(patch) => video({ params: mergeImageParams(v.params as ImageParams | undefined, patch) })}
                  automatic={false}
                  omit={CLIP_OMIT}
                  className="-mt-2"
                />
              )}
              <VideoQualityField value={v.quality} onChange={(quality) => video({ quality })} />
              <LipSyncNote recipe={recipes.find((r) => r.id === s.videoRecipeId)} />
              <SwitchRow label="Same aspect as stills" help={`Clips are ${s.imageGen?.aspect ?? '16:9'} like the stills, so a turn’s still can start its clip.`} checked={!v.aspect} onChange={(same) => video({ aspect: same ? undefined : (s.imageGen?.aspect ?? '16:9') })} />
              <AnimatePresence initial={false}>
                {v.aspect && (
                  <motion.div key="aspect" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22, ease }} className="-mt-1 overflow-hidden">
                    <AspectPicker value={v.aspect} onChange={(aspect) => video({ aspect })} />
                  </motion.div>
                )}
              </AnimatePresence>
              <SwitchRow label="Characters speak their lines" help="The shot’s dialogue, word for word, in each character’s voice (the narrator’s for anyone without one), lip-synced from the first frame. The clip lasts as long as the lines." checked={v.voices !== false} onChange={(voices) => video({ voices })} />
              <SwitchRow label="Continuous shots" help="In the same place, a clip starts on the last frame of the one before, so they play on without a jump. A new place starts fresh." checked={v.continuity !== false} onChange={(continuity) => video({ continuity })} />
              <SwitchRow
                label="Previous clip as reference"
                help={refModel ? `${refModel.name} also watches the previous shot (<Video 1>) for motion and sound. Slower.` : 'Needs a reference model (FastH3 Omni or H3 Reference).'}
                checked={!!v.refClip && !!refModel}
                disabled={!refModel}
                onChange={(refClip) => video({ refClip })}
              />
              <SliderField
                label="Clip length"
                help="For shots without dialogue — with lines, a clip lasts as long as they take (up to 15 s). Longer clips take proportionally longer to render."
                value={v.duration ?? 5}
                onChange={(duration) => video({ duration })}
                min={2}
                max={15}
                step={0.5}
                defaultValue={5}
                format={(x) => `${x} s`}
              />
            </div>
          )}
        </motion.div>
      </AnimatePresence>
      <div className="h-px bg-line" />
      <PageLayout s={s} set={set} />
      <div className="h-px bg-line" />
      <div className="flex flex-col gap-2">
        <div className="label-caps">Speech bubbles{paged ? ' on single pictures' : ''}</div>
        <Segmented
          caps
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
          value={bubbles}
          onChange={(b) => set({ bubbles: b })}
          items={[
            { value: 'off', label: 'Off' },
            { value: 'auto', label: 'Auto' },
            { value: 'always', label: 'Always' }
          ]}
        />
        <AnimatePresence mode="wait" initial={false}>
          <motion.p key={bubbles} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2 }} className="text-[12px] text-fg-2">
            {BUBBLE_HELP[bubbles]}
          </motion.p>
        </AnimatePresence>
        <AnimatePresence initial={false}>
          {bubbles !== 'off' && !paged && (
            <motion.div key="panels" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.22, ease }} className="flex flex-col gap-2 overflow-hidden">
              <BubbleLettering s={s} set={set} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  )
}

function AiModelsTab({ adv, set, model, onModel, onInspect }: { adv: Adventure; set: (p: Partial<AdventureSettings>) => void; model?: LlmChoice; onModel: (c: LlmChoice) => void; onInspect: () => void }): React.JSX.Element {
  const s = adv.settings
  const clips = useHasRecipeKind('video')
  const auto = { see: s.autoSee, clips: !!s.autoAnimate && clips }
  return (
    <div className="flex flex-col gap-3">
      {/* Story generator, Memory system (context + LM Studio load state) and Model settings (every sampler). */}
      <StoryModelSettings adv={adv} set={set} model={model} onModel={onModel} />

      <Accordion title="Safety" icon={<ShieldCheck />} aside={<Badge>{SAFETY_TEXT[s.safety].label}</Badge>}>
        <Segmented
          caps
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
          value={s.safety}
          onChange={(v) => set({ safety: v })}
          items={(['safe', 'moderate', 'mature'] as const).map((k) => ({ value: k, label: SAFETY_TEXT[k].label }))}
        />
        <AnimatePresence mode="wait" initial={false}>
          <motion.p key={s.safety} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2 }} className="-mt-2 text-[12px] text-fg-2">
            {SAFETY_TEXT[s.safety].description}
          </motion.p>
        </AnimatePresence>
      </Accordion>

      <Accordion title="Scenes while playing" icon={<ImageIcon />} aside={auto.see || auto.clips ? <Badge tone="accent">{auto.see && auto.clips ? 'Stills + clips' : auto.see ? 'Stills' : 'Clips'}</Badge> : undefined}>
        <ScenesSection s={s} set={set} />
      </Accordion>

      <Accordion title="Story skills" icon={<Puzzle />}>
        <StorySkillsPanel adventureId={adv.id} />
      </Accordion>

      <Accordion title="Narration" icon={<Mic />}>
        <VoicePicker value={s.narrator} onChange={(v) => set({ narrator: v })} previewText={adv.actions[adv.actions.length - 1]?.text.slice(0, 220) || 'The story begins.'} name={`${adv.title} narrator`} lab={false} />
        <SwitchRow label="Auto Narrate" help="Read every new AI passage aloud." checked={s.autoNarrate} onChange={(v) => set({ autoNarrate: v })} />
        <SwitchRow
          label="A voice for everyone"
          help="Characters always say their lines in their own voice while the narrator reads the rest. With this on, a character who has no voice yet gets one that stays theirs for this story."
          checked={s.castVoices !== false}
          onChange={(v) => set({ castVoices: v })}
        />
      </Accordion>

      <Accordion title="Testing & feedback" icon={<FlaskConical />}>
        <SwitchRow label="Raw model output" help="Show exactly what the model wrote — no trimming to full sentences." checked={s.rawOutput} onChange={(v) => set({ rawOutput: v })} />
        <SwitchRow label="Context warning" help="Show ⚠ when triggered story cards didn't fit in the context." checked={s.contextWarning} onChange={(v) => set({ contextWarning: v })} />
        <Button icon={<ScanSearch className="size-3.5" />} onClick={onInspect} className="self-start tracking-wide uppercase">
          Inspect input
        </Button>
      </Accordion>
    </div>
  )
}

// ─── Gameplay: appearance ────────────────────────────────────────────────────

function ThemeTile({ t, active, onClick, dynamicVars }: { t: ThemeDef; active: boolean; onClick: () => void; dynamicVars: CSSProperties }): React.JSX.Element {
  const vars = (t.id === 'dynamic' ? { ...dynamicVars, ...t.vars } : t.vars) as CSSProperties
  return (
    <motion.button whileTap={{ scale: 0.98 }} onClick={onClick} className={cn('relative flex items-center gap-3 rounded-2xl border p-2 text-left transition-colors', active ? 'border-transparent' : 'border-line hover:border-line-strong')}>
      {active && <motion.span layoutId="theme-active" className="absolute inset-0 rounded-2xl ring-2 ring-[color-mix(in_oklab,var(--accent)_60%,transparent)]" transition={spring} />}
      <div style={{ ...vars, background: t.backdrop }} className="relative flex h-16 w-24 shrink-0 flex-col items-center justify-center gap-1.5 overflow-hidden rounded-xl ring-1 ring-black/20">
        <span className="font-serif text-[18px] leading-none font-semibold" style={{ color: 'var(--st-text)' }}>
          Aa
        </span>
        <span className="h-3 w-12" style={{ borderRadius: t.button.radius === '999px' ? 999 : 3, clipPath: t.button.clip ? 'polygon(4px 0,100% 0,100% calc(100% - 4px),calc(100% - 4px) 100%,0 100%,0 4px)' : undefined, background: 'var(--grad)', ...(t.id === 'dynamic' ? {} : { background: t.button.primary.background as string }) }} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold">{t.name}</div>
        <div className="text-[11.5px] text-fg-3">{t.tagline}</div>
      </div>
    </motion.button>
  )
}

function AppearanceTab({ s, set, dynamicVars }: { s: AdventureSettings; set: (p: Partial<AdventureSettings>) => void; dynamicVars: CSSProperties }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className="label-caps">Default</div>
        {THEMES.filter((t) => t.group === 'default').map((t) => (
          <ThemeTile key={t.id} t={t} active={s.theme === t.id} onClick={() => set({ theme: t.id })} dynamicVars={dynamicVars} />
        ))}
        <div className="label-caps mt-2">Styled</div>
        {THEMES.filter((t) => t.group === 'styled').map((t) => (
          <ThemeTile key={t.id} t={t} active={s.theme === t.id} onClick={() => set({ theme: t.id })} dynamicVars={dynamicVars} />
        ))}
      </div>
      <div className="flex flex-col gap-2">
        <div className="label-caps">Text style</div>
        <Segmented
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
          value={s.textStyle}
          onChange={(v) => set({ textStyle: v })}
          items={TEXT_STYLES.map((t) => ({ value: t.value, label: <span style={{ fontFamily: t.font }}>{t.label}</span> }))}
        />
      </div>
      <Accordion title="Accessibility" icon={<Accessibility />}>
        <SwitchRow label="Text animation" help="Fade new words in as the story is written." checked={s.textAnimation} onChange={(v) => set({ textAnimation: v })} />
        <SwitchRow label="Larger accessibility sizes" help="Bigger story text and controls." checked={s.largeText} onChange={(v) => set({ largeText: v })} />
      </Accordion>
      <Accordion title="Behavior" icon={<MousePointerClick />}>
        <SwitchRow label="Sticky turn input" help="Keep the input open after you take a turn. Otherwise the bar slides away while you scroll back through the story." checked={s.stickyInput} onChange={(v) => set({ stickyInput: v })} />
        <SwitchRow label="Compact buttons" help="Hide labels on the command buttons." checked={s.compactButtons} onChange={(v) => set({ compactButtons: v })} />
      </Accordion>
    </div>
  )
}

// ─── Panel ───────────────────────────────────────────────────────────────────

export function SidePanel({
  open,
  onClose,
  adv,
  change,
  flush,
  scenario,
  model,
  onModel,
  onInspect,
  onStudio,
  studioBusy,
  dynamicVars,
  cast,
  openGame
}: {
  open: boolean
  onClose: () => void
  adv: Adventure
  change: Change
  flush?: () => Promise<void>
  scenario?: Scenario
  model?: LlmChoice
  onModel: (c: LlmChoice) => void
  onInspect: () => void
  onStudio: () => void
  studioBusy: boolean
  dynamicVars: CSSProperties
  cast?: CastProps
  /** Bumped to show Adventure → Game. */
  openGame?: number
}): React.JSX.Element {
  const [tab, setTab] = useState<'adventure' | 'memory' | 'gameplay'>('adventure')
  useEffect(() => {
    if (openGame) setTab('adventure')
  }, [openGame])
  const [sub, setSub] = useState<'models' | 'appearance'>('models')
  // Phones: a bottom sheet under the top bar — drag the grabber down (or tap the scrim) to close.
  const phone = useCompact()
  const drag = useDragControls()
  const set = (p: Partial<AdventureSettings>): void => change((cur) => ({ settings: { ...cur.settings, ...p } }))
  const info: StoryInfo = useMemo(
    () => ({ title: adv.title, description: adv.description, opening: adv.actions[0]?.text ?? '', plot: adv.plot, cards: adv.cards }),
    [adv.title, adv.description, adv.actions, adv.plot, adv.cards]
  )
  return (
    <AnimatePresence>
      {open && phone && (
        <motion.div
          key="scrim"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.25, ease }}
          onClick={onClose}
          className="absolute inset-0 z-40 bg-black/50 backdrop-blur-[3px]"
        />
      )}
      {open && (
        <motion.aside
          key="panel"
          initial={phone ? { y: '100%' } : { x: 440, opacity: 0.4 }}
          animate={phone ? { y: 0 } : { x: 0, opacity: 1 }}
          exit={phone ? { y: '100%' } : { x: 440, opacity: 0.4 }}
          transition={phone ? { type: 'spring', stiffness: 380, damping: 38, mass: 0.9 } : { type: 'spring', stiffness: 320, damping: 34 }}
          {...(phone
            ? {
                drag: 'y' as const,
                dragControls: drag,
                dragListener: false,
                dragConstraints: { top: 0, bottom: 0 },
                dragElastic: { top: 0, bottom: 0.7 },
                onDragEnd: (_: unknown, i: { offset: { y: number }; velocity: { y: number } }) => {
                  if (i.offset.y > 110 || i.velocity.y > 600) onClose()
                },
                // The Android back button closes open layers via Escape.
                role: 'dialog',
                'aria-label': 'Adventure settings',
                'data-state': 'open'
              }
            : {})}
          className="absolute top-[52px] right-2.5 bottom-2.5 z-40 flex w-[400px] flex-col overflow-hidden rounded-[20px] border border-line-strong bg-[var(--panel)] shadow-[0_30px_80px_-24px_rgb(0_0_0/0.75)] backdrop-blur-2xl max-md:top-[calc(var(--sat,0px)+58px)] max-md:right-0 max-md:bottom-0 max-md:left-0 max-md:w-auto max-md:rounded-t-[24px] max-md:rounded-b-none max-md:border-b-0 max-md:shadow-[0_-30px_80px_-20px_rgb(0_0_0/0.8)]"
        >
          {phone && (
            <div onPointerDown={(e) => drag.start(e)} className="flex h-5 shrink-0 cursor-grab touch-none items-end justify-center">
              <span className="h-1 w-10 rounded-full bg-white/20" />
            </div>
          )}
          <div onPointerDown={phone ? (e) => (e.target as HTMLElement).closest('button') || drag.start(e) : undefined} className="flex items-center gap-2 px-4 pt-2 max-md:touch-none max-md:pt-0">
            <Tabs
              className="flex-1 border-b-0"
              value={tab}
              onChange={setTab}
              items={[
                { value: 'adventure', label: <span className="tracking-[0.06em] uppercase">Adventure</span> },
                { value: 'memory', label: <span className="tracking-[0.06em] uppercase">Memory</span> },
                { value: 'gameplay', label: <span className="tracking-[0.06em] uppercase">Gameplay</span> }
              ]}
            />
            <IconButton label="Close panel" onClick={onClose}>
              <X className="size-4" />
            </IconButton>
          </div>
          <div className="h-px bg-line" />
          <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-6 max-md:pb-[calc(var(--sab,0px)+24px)]">
            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={tab} initial={{ opacity: 0, x: tab === 'adventure' ? -12 : 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: tab === 'adventure' ? -12 : 12 }} transition={{ duration: 0.22, ease }}>
                {tab === 'adventure' ? (
                  <AdventureTab adv={adv} change={change} flush={flush} scenario={scenario} info={info} onStudio={onStudio} studioBusy={studioBusy} cast={cast} openGame={openGame} />
                ) : tab === 'memory' ? (
                  <MemoryPanel adv={adv} onEnable={() => set({ memoryBank: true })} />
                ) : (
                  <div className="flex flex-col gap-4">
                    <Segmented
                      caps
                      size="sm"
                      className="self-start"
                      value={sub}
                      onChange={setSub}
                      items={[
                        { value: 'models', label: 'AI models' },
                        { value: 'appearance', label: 'Appearance' }
                      ]}
                    />
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.div key={sub} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.22, ease }}>
                        {sub === 'models' ? <AiModelsTab adv={adv} set={set} model={model} onModel={onModel} onInspect={onInspect} /> : <AppearanceTab s={adv.settings} set={set} dynamicVars={dynamicVars} />}
                      </motion.div>
                    </AnimatePresence>
                  </div>
                )}
              </motion.div>
            </AnimatePresence>
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  )
}
