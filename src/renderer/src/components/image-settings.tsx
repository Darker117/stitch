// An image model's settings panel, the same everywhere a picture is made (story stills, covers, portraits, character
// sheets, the profile avatar, chats, the Studio, Character Studio…): the model (or Automatic), its checkpoint, the
// LoRA stack and every section the Generate page has — Sampling, Size, Hires. fix, Refiner, Advanced. What gets saved
// and how a render takes it: `lib/image-settings.ts`.
import { useMemo, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { RotateCcw, SlidersHorizontal } from 'lucide-react'
import type { ImageUse, LoraRef, ParamSpec, RecipeInfo } from '@shared/types'
import { autoRecipe, IMAGE_USES, isSetting, keptOnModelChange, kindRecipes, mergeImageParams, saveImageChoice, useImageChoice, type ImageParams } from '@/lib/image-settings'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Dialog, Select, Tooltip } from '@/components/ui/overlay'
import { Field, StatusDot } from '@/components/ui/misc'
import { Button, IconButton } from '@/components/ui/button'
import { chosenFiles, RunMissingContext, runHint, runMissing, RunWhere, useRunAvailability } from '@/components/run-where'
import { InstallMissingButton } from '@/features/models/install'
import { ParamControl } from '@/features/generate/params'
import { ParamSections } from '@/features/generate/sections'
import { autoSize, groupOf, resolved, sections, summary, visible } from '@/features/generate/spec'
import { pickEditRecipe, takesImages } from '@/lib/characters'
import { useGen } from '@/stores/gen'

/** One line for a closed settings button: "Krea 2 Turbo · 2 LoRAs · Hires. fix 2× · Euler a · 30 steps". */
export function imageSettingsSummary(recipe: RecipeInfo | undefined, params: ImageParams | undefined, omit: readonly string[] = []): string {
  const p = params ?? {}
  const loras = Array.isArray(p.loras) ? (p.loras as LoraRef[]).filter((l) => l?.name && l.strength !== 0).length : 0
  const file = typeof p.model === 'string' && p.model ? p.model.split(/[\\/]/).pop()!.replace(/\.(safetensors|gguf|ckpt)$/i, '') : ''
  const parts = [recipe?.name ?? 'Automatic', file, loras ? `${loras} LoRA${loras === 1 ? '' : 's'}` : '']
  const r = recipe ?? autoRecipe(useGen.getState().recipes)
  if (r) {
    const values = resolved(r, p)
    for (const sec of sections(shown(r, omit), values)) {
      // Only sections that differ from the model's defaults.
      const set = (s: ParamSpec): boolean => (s.type === 'size' ? (s.keys ?? []).some((k) => Number(p[k]) > 0) : p[s.key] !== undefined)
      if (!sec.specs.some(set) && !(sec.toggle && p[sec.toggle.key] === true)) continue
      const line = summary(r, sec.id, values)
      if (line && line !== 'Off') parts.push(sec.id === 'hires' ? `Hires. fix ${line.split(' · ')[0]}` : line)
    }
  }
  return parts.filter(Boolean).join(' · ')
}

/** A recipe with only the params the panel offers. Its negative prompt starts empty: what's written is added to the one each feature writes. */
function shown(recipe: RecipeInfo, omit: readonly string[]): RecipeInfo {
  return {
    ...recipe,
    params: recipe.params
      .filter((s) => isSetting(s, omit))
      .map((s) => (s.key === 'negative' ? { ...s, default: '', help: 'Added to the negative prompt Stitch writes for each picture (the model’s own otherwise).' } : s))
  }
}

export interface ImageSettingsProps {
  /** The chosen image recipe; unset = Automatic. */
  recipeId: string | undefined
  onRecipe: (id: string | undefined) => void
  /** The saved settings (model, loras, sampler, hires…). */
  params: ImageParams | undefined
  /** A changed setting, or several at once (undefined clears one). */
  onParams: (patch: ImageParams) => void
  /** Which recipe modes to list ('text', 'reference', 'image-edit'); all image recipes by default. */
  modes?: readonly string[]
  /** What Automatic does here; `false` = a model must be chosen. */
  automatic?: ReactNode | false
  /** Settings the feature fills in itself (e.g. 'aspect' when it has its own picker). */
  omit?: readonly string[]
  /** Values the feature sets (aspect, quality…), so "Auto" sizes read right. */
  context?: ImageParams
  /** LoRA activation words the user wants in the prompt. */
  onInsertWords?: (words: string[]) => void
  /** Label of the model picker. */
  label?: string
  /** A line under the picker about how the chosen model is used here. */
  note?: ReactNode
  /** Extra controls between the model and the settings sections (the feature's own aspect picker…). */
  children?: ReactNode
  className?: string
  /** What the model makes (image by default): a video, music or 3D model's settings use the same panel. */
  kind?: RecipeInfo['kind']
  /** The feature decides the model (`recipeId`): no picker, only its settings. */
  fixed?: boolean
}

const KIND_LABEL: Record<string, string> = { image: 'Image model', video: 'Video model', audio: 'Music / sound model', '3d': '3D model' }

/** The model picker and every setting of the chosen model, in the Generate page's sections. */
export function ImageSettings({ recipeId, onRecipe, params, onParams, modes, automatic, omit = [], context, onInsertWords, label, note, children, className, kind = 'image', fixed }: ImageSettingsProps): React.JSX.Element {
  const all = useGen((s) => s.recipes)
  const list = useMemo(() => kindRecipes(all, kind, modes), [all, kind, modes])
  const chosen = recipeId ? all.find((r) => r.id === recipeId) : undefined
  // Automatic's settings for any model (LoRAs, hires fix) are an image thing; other kinds pick a model to tune it.
  const auto = useMemo(() => (chosen || kind !== 'image' ? undefined : autoRecipe(all)), [chosen, all, kind])
  const recipe = chosen ?? auto
  const p = useMemo(() => params ?? {}, [params])
  const view = useMemo(() => (recipe ? shown(recipe, omit) : undefined), [recipe, omit])
  const values = useMemo(() => resolved(recipe, { ...context, ...p }), [recipe, context, p])
  const picked = useMemo(() => (chosen ? chosenFiles(chosen, values) : []), [chosen, values])
  const avail = useRunAvailability(chosen?.id, picked)
  const missing = useMemo(() => runMissing(avail), [avail])
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const allowAuto = automatic !== false

  const set = (key: string, v: unknown): void => {
    const next: ImageParams = { [key]: v }
    if (key === 'quality') Object.assign(next, { width: undefined, height: undefined })
    if (key === 'hiresScale') Object.assign(next, { hiresWidth: undefined, hiresHeight: undefined })
    onParams(next)
  }
  const patch = (next: ImageParams): void => onParams(Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v === 0 && /^(width|height|hiresWidth|hiresHeight)$/.test(k) ? undefined : v])))
  // "Reset" keeps the checkpoint and LoRAs.
  const tuned = !!view && view.params.some((s) => s.type !== 'model' && s.type !== 'loras' && (s.type === 'size' ? (s.keys ?? []).some((k) => Number(p[k]) > 0) : p[s.key] !== undefined))
  const reset = (): void => {
    if (!view) return
    const clear: ImageParams = {}
    for (const s of view.params) {
      if (s.type === 'model' && s.key === 'model') continue
      if (s.type === 'loras') continue
      for (const k of s.type === 'size' ? (s.keys ?? []) : [s.key]) clear[k] = undefined
    }
    onParams(clear)
  }

  const control = (spec: ParamSpec): React.JSX.Element => (
    <ParamControl
      key={`${recipe?.id}-${spec.key}`}
      spec={spec}
      value={p[spec.key]}
      onChange={(v) => set(spec.key, v)}
      baseModelMatch={chosen?.baseModelMatch}
      onInsertWords={onInsertWords}
      values={values}
      onPatch={patch}
      auto={spec.type === 'size' ? autoSize(recipe, spec, values) : undefined}
    />
  )
  // The checkpoint and LoRAs first, then the rest (quality…).
  const rank = (s: ParamSpec): number => (s.type === 'model' ? 0 : s.type === 'loras' ? 1 : 2)
  const main = (view?.params.filter((s) => !groupOf(s) && visible(s, values)) ?? []).sort((a, b) => rank(a) - rank(b))

  return (
    <RunMissingContext.Provider value={missing}>
      <div className={cn('flex flex-col gap-4', className)}>
        {fixed && chosen ? (
          <p className="text-[12px] text-fg-2">
            Settings of <span className="font-semibold text-fg">{chosen.name}</span>
          </p>
        ) : (
        <Field label={label ?? KIND_LABEL[kind] ?? 'Model'}>
          <Select
            value={recipeId ?? '__auto'}
            onChange={(v) => onRecipe(v === '__auto' ? undefined : v)}
            options={[
              ...(allowAuto ? [{ value: '__auto', label: 'Automatic', icon: <StatusDot state="online" /> }] : []),
              ...list.map((r) => ({ value: r.id, label: r.name, hint: r.available ? r.family : (runHint(r) ?? 'Missing models'), icon: <StatusDot state={r.available ? 'online' : 'offline'} /> }))
            ]}
            placeholder="Choose a model"
          />
        </Field>
        )}
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={recipe?.id ?? 'none'} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2, ease }} className="flex flex-col gap-4">
            {!chosen && allowAuto && automatic && <p className="-mt-2 text-[12px] leading-relaxed text-fg-3">{automatic}</p>}
            {chosen && note && <p className="-mt-2 text-[12px] leading-relaxed text-fg-3">{note}</p>}
            {chosen && !chosen.available && !chosen.runs && <InstallMissingButton recipe={chosen} size="sm" className="-mt-2 self-start" />}
            {chosen?.runs && <RunWhere className="-mt-2" recipeId={chosen.id} files={picked} label={chosen.name} availability={avail} compact />}
            {main.map(control)}
            {children}
            {!view && !chosen && kind !== 'image' && <p className="text-[11px] leading-snug text-fg-3">Pick a model to set its steps, sampler, LoRAs and every other setting.</p>}
            {view && (
              <div className="space-y-2">
                <div className="flex h-5 items-center justify-between">
                  <span className="label-caps">{chosen ? 'Settings' : 'For any model'}</span>
                  <AnimatePresence initial={false}>
                    {tuned && (
                      <motion.button
                        initial={{ opacity: 0, x: 6 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 6 }}
                        transition={{ duration: 0.2, ease }}
                        onClick={reset}
                        className="flex items-center gap-1 text-[11px] font-semibold tracking-wide text-accent uppercase transition hover:brightness-125"
                      >
                        <RotateCcw className="size-3" /> Reset to defaults
                      </motion.button>
                    )}
                  </AnimatePresence>
                </div>
                <ParamSections recipe={view} values={values} open={open} onOpen={(id, o) => setOpen((s) => ({ ...s, [id]: o }))} onToggle={(key, on) => set(key, on)} render={control} />
                {!chosen && <p className="text-[11px] leading-snug text-fg-3">Pick a model to choose its checkpoint, sampling, size and every other setting.</p>}
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </RunMissingContext.Provider>
  )
}

/**
 * A compact "Model & settings" button for places without room for the whole panel (dialogs, node cards, toolbars):
 * shows what's chosen in one line and opens `ImageSettings` in a dialog (a bottom sheet on phones).
 */
export function ImageSettingsButton({ title, className, icon, ...props }: ImageSettingsProps & { title?: string; icon?: boolean }): React.JSX.Element {
  title ??= `${KIND_LABEL[props.kind ?? 'image'] ?? 'Model'} & settings`
  const [open, setOpen] = useState(false)
  const recipe = useGen((s) => (props.recipeId ? s.recipes.find((r) => r.id === props.recipeId) : undefined))
  const line = imageSettingsSummary(recipe, props.params, props.omit)
  return (
    <>
      {icon ? (
        <Tooltip content={<span className="block max-w-[260px] leading-snug"><b className="font-semibold">{title}</b><br />{line}</span>}>
          <IconButton label={title} size="sm" variant="secondary" onClick={() => setOpen(true)} className={className}>
            <SlidersHorizontal className="size-3.5" />
          </IconButton>
        </Tooltip>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={title}
          className={cn('clay-btn flex h-10 w-full min-w-0 items-center gap-2.5 rounded-[10px] pr-3 pl-2.5 text-left max-md:h-11', className)}
        >
          <SlidersHorizontal className="size-3.5 shrink-0 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg">{line}</span>
          <span className="shrink-0 text-[11px] font-semibold text-fg-3">Change</span>
        </button>
      )}
      <Dialog open={open} onOpenChange={setOpen} title={title} width={480} footer={<Button variant="primary" onClick={() => setOpen(false)}>Done</Button>}>
        <ImageSettings {...props} className="p-5 max-md:p-4" />
      </Dialog>
    </>
  )
}

/** The panel's props for one kind of picture (`AppSettings.imageGen[use]`, Settings → Images). */
function useImageUseProps(use: ImageUse): ImageSettingsProps {
  const choice = useImageChoice(use)
  const meta = IMAGE_USES[use]
  const recipes = useGen((s) => s.recipes)
  const chosen = choice.recipeId ? recipes.find((r) => r.id === choice.recipeId) : undefined
  // Sheets on a model that paints from words: it paints, the image editor makes each panel the character.
  const note = meta.painted && chosen && !takesImages(chosen) ? meta.painted(chosen.name, pickEditRecipe(recipes)?.name ?? 'the image editor') : undefined
  return {
    recipeId: choice.recipeId,
    onRecipe: (recipeId) => saveImageChoice(use, { recipeId, params: keptOnModelChange(choice.params) }),
    params: choice.params,
    onParams: (patch) => saveImageChoice(use, { ...choice, params: mergeImageParams(choice.params, patch) }),
    modes: meta.modes,
    automatic: meta.automatic,
    omit: meta.omit,
    note
  }
}

/** One kind of picture's model + settings as a button that opens the panel. */
export function ImageUseButton({ use, className, title, icon }: { use: ImageUse; className?: string; title?: string; icon?: boolean }): React.JSX.Element {
  const props = useImageUseProps(use)
  return <ImageSettingsButton {...props} title={title ?? IMAGE_USES[use].label} className={className} icon={icon} />
}

/** One kind of picture's model + settings in a dialog opened by the caller's own control. */
export function ImageUseDialog({ use, open, onOpenChange, title }: { use: ImageUse; open: boolean; onOpenChange: (open: boolean) => void; title?: string }): React.JSX.Element {
  const props = useImageUseProps(use)
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title ?? IMAGE_USES[use].label} description={IMAGE_USES[use].help} width={480} footer={<Button variant="primary" onClick={() => onOpenChange(false)}>Done</Button>}>
      <ImageSettings {...props} className="p-5 max-md:p-4" />
    </Dialog>
  )
}

/** One line of what a kind of picture is made with ("Krea 2 Turbo · 2 LoRAs · Hires. fix 2×"). */
export function useImageUseSummary(use: ImageUse): string {
  const choice = useImageChoice(use)
  const recipe = useGen((s) => (choice.recipeId ? s.recipes.find((r) => r.id === choice.recipeId) : undefined))
  return imageSettingsSummary(recipe, choice.params, IMAGE_USES[use].omit)
}
