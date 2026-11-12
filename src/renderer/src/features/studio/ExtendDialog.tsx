// Extend a clip: the frame it continues from (its last one, or an earlier one — the rest is then
// replaced), what happens next, and optional characters, spoken lines, music, reference pictures and
// sounds, the clip itself as <Video 1>, and the H3 model / LoRAs / quality. The work is in `extend.ts`.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, AudioLines, ChevronDown, ChevronLeft, ChevronRight, Crosshair, Film, ImageIcon, MessageSquareQuote, Mic, Music, Plus, Sparkles, Undo2, UserRound, UsersRound, Wand2, X } from 'lucide-react'
import type { Character, ID } from '@shared/types'
import { H3_OMNI_FILE, H3_REF2VA_FILE } from '@shared/video-quality'
import { errorText, fileUrl, invoke, thumbUrl } from '@/lib/api'
import { isFlowCanceled } from '@/lib/flows'
import { enhancePrompt, NoTextModelError } from '@/lib/enhance-prompt'
import { characterRefs } from '@/lib/characters'
import { cn, formatEta } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { AssetPicker, MediaList, MediaSlot } from '@/components/media'
import { LoraStack } from '@/components/model-library'
import { Button, IconButton } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Segmented, Slider, Switch } from '@/components/ui/controls'
import { Badge, GlowRing, Spinner, StatusDot } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, Select } from '@/components/ui/overlay'
import { InstallMissingButton } from '../models/install'
import { pickedFiles, RunWhere } from '@/components/run-where'
import { clock } from './clock'
import { frameAt as stripFrame, useFrames } from './media-cache'
import { shortDuration, timecode } from './model'
import { editor, useEditor, type ExtendTarget } from './store'
import {
  MAX_SECONDS,
  MIN_SECONDS,
  availablePaths,
  clampSeconds,
  defaultSettings,
  hasVoice,
  linesSeconds,
  extendRefRecipe,
  optionsOf,
  pickPath,
  refClipFits,
  submitExtend,
  type ExtendEngine,
  type ExtendLine,
  type ExtendSettings
} from './extend'
import { NsfwCharacterImg } from '@/components/nsfw'
import { ImageSettingsButton } from '@/components/image-settings'
import { mergeImageParams, type ImageParams } from '@/lib/image-settings'

export function ExtendDialog(): React.JSX.Element | null {
  const target = useEditor((s) => s.extend)
  // Keep the last target while the dialog animates out; each opening starts fresh.
  const [kept, setKept] = useState<{ target: ExtendTarget; n: number } | null>(target ? { target, n: 0 } : null)
  if (target && target !== kept?.target) setKept({ target, n: (kept?.n ?? 0) + 1 })
  if (!kept) return null
  return <ExtendDialogBody key={kept.n} target={kept.target} open={!!target} />
}

function Section({ icon, title, hint, children, action }: { icon: ReactNode; title: string; hint?: ReactNode; children?: ReactNode; action?: ReactNode }): React.JSX.Element {
  return (
    <section className="flex flex-col gap-2.5 border-t border-line pt-3.5">
      <div className="flex items-center gap-2">
        <span className="text-fg-3 [&>svg]:size-3.5">{icon}</span>
        <span className="label-caps">{title}</span>
        <div className="flex-1" />
        {action}
      </div>
      {hint && <div className="-mt-1 text-[11.5px] leading-snug text-fg-3">{hint}</div>}
      {children}
    </section>
  )
}

/** A character's face (their reference picture), round. */
export function Face({ c, className }: { c: Character; className?: string }): React.JSX.Element {
  const ref = useDoc('assets', characterRefs(c, 1)[0])
  return (
    <span className={cn('relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-grad ring-1 ring-white/20', className)}>
      {ref ? <NsfwCharacterImg id={c.id} src={thumbUrl(ref.path, 96)} className="absolute inset-0 size-full object-cover" /> : <UserRound className="size-[60%] text-white" />}
    </span>
  )
}

let lineSeq = 0
const newLine = (patch: Partial<ExtendLine> = {}): ExtendLine => ({ id: `l${++lineSeq}`, text: '', ...patch })

function ExtendDialogBody({ target, open }: { target: ExtendTarget; open: boolean }): React.JSX.Element {
  const compact = useCompact()
  const asset = useDoc('assets', target.assetId)
  const clip = useEditor((s) => (target.clipId ? s.tl?.clips.find((c) => c.id === target.clipId) : undefined))
  const trackName = useEditor((s) => (clip ? s.tl?.tracks.find((t) => t.id === clip.trackId)?.name : undefined))
  const recipes = useGen((s) => s.recipes)
  const models = useGen((s) => s.models)
  const online = useGen((s) => s.comfy.some((c) => c.online))
  const characters = useCollection('characters')
  const [init] = useState(() => defaultSettings(asset, recipes))
  const [s, setS] = useState<ExtendSettings>(init)
  const set = (patch: Partial<ExtendSettings>): void => setS((cur) => ({ ...cur, ...patch }))
  const [busy, setBusy] = useState<string | null>(null)
  const [enhancing, setEnhancing] = useState(false)
  /** The words before the last Enhance (Undo), until the prompt is edited by hand. */
  const [before, setBefore] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [recorded, setRecorded] = useState(false)

  // ── the frame it starts from ──
  const lo = clip?.in ?? 0
  const hi = clip?.out ?? asset?.duration ?? 0
  const playhead = clip && clock.time > clip.start && clock.time < clip.start + (clip.out - clip.in) ? clip.in + (clock.time - clip.start) : undefined
  const [mode, setMode] = useState<'last' | 'earlier'>(target.from !== undefined ? 'earlier' : 'last')
  const [t, setT] = useState(() => Math.min(hi - 0.05, Math.max(lo, target.from ?? playhead ?? lo + (hi - lo) * 0.7)))
  const want = mode === 'last' ? (clip && asset?.duration && clip.out < asset.duration - 0.02 ? clip.out - 1e-3 : Infinity) : t
  const frames = useFrames(asset, open && mode === 'earlier')
  const [exact, setExact] = useState<{ key: string; path: string; time: number; fps: number } | null>(null)
  const key = `${target.assetId}|${want}`
  useEffect(() => {
    if (!open) return
    const timer = setTimeout(
      () =>
        void invoke('editor:frameAt', target.assetId, want)
          .then((r) => setExact({ key, ...r }))
          .catch(() => {}),
      mode === 'last' ? 0 : 160
    )
    return () => clearTimeout(timer)
  }, [key, open, mode, target.assetId, want])
  const fresh = exact?.key === key
  const preview = fresh ? fileUrl(exact.path) : mode === 'earlier' && frames ? (stripFrame(frames, t) ?? (exact ? fileUrl(exact.path) : '')) : exact ? fileUrl(exact.path) : asset?.thumbPath ? fileUrl(asset.thumbPath) : ''
  const fps = exact?.fps ?? 24
  const cutAt = mode === 'earlier' ? (Math.floor(t * fps + 1e-3) + 1) / fps : hi
  const replaced = Math.max(0, hi - cutAt)
  const aspect = asset?.width && asset.height ? asset.width / asset.height : 16 / 9

  // ── path, recipe, options ──
  const avail = availablePaths(recipes)
  const path = pickPath(s, asset, avail)
  const recipe = recipes.find((r) => r.id === (path === 'fast' ? 'h3-fast' : extendRefRecipe(s.model)))
  // The reference model by name: the one picked (its file), else the one installed (FastH3 Omni, else H3 Reference).
  const refName = recipes.find((r) => r.id === extendRefRecipe(s.model))?.name ?? 'FastH3 Omni'
  const autoRefName = recipes.find((r) => r.id === extendRefRecipe())?.name ?? 'FastH3 Omni'
  const qualities = optionsOf(recipes, 'quality')
  const aspects = optionsOf(recipes, 'aspect')
  const modelFiles = useMemo(() => (models.diffusion_models ?? []).filter((m) => /h3|minimax/i.test(m) && !/h3[_ -]?image/i.test(m) && (path === 'reference') === (H3_OMNI_FILE.test(m) || H3_REF2VA_FILE.test(m))), [models, path])
  const model = s.model && modelFiles.includes(s.model) ? s.model : undefined
  const need = linesSeconds(s.lines)
  const duration = clampSeconds(Math.max(s.duration, need))
  const voiced = characters.filter(hasVoice)
  const people = s.characterIds.map((id) => characters.find((c) => c.id === id)).filter((c): c is Character => !!c)
  const refClipOk = avail.reference && refClipFits(asset)
  /** References can be used: a reference model (FastH3 Omni or H3 Reference) is installed and FastH3 isn't forced. */
  const refsOn = avail.reference && s.engine !== 'fast'
  const refCount = path === 'reference' ? people.reduce((n, c) => n + Math.min(2, characterRefs(c, 2).length), 0) + s.images.length : 0
  const guided = s.lines.some((l) => l.text.trim() || l.assetId) || (!!s.music && s.musicMode === 'guide')
  const ready = !!asset && !!s.prompt.trim() && !busy

  const setLine = (id: string, patch: Partial<ExtendLine>): void => set({ lines: s.lines.map((l) => (l.id === id ? { ...l, ...patch } : l)) })
  const addSpeaker = (id: ID | undefined): void => {
    if (id && !s.characterIds.includes(id)) set({ characterIds: [...s.characterIds, id] })
  }

  const go = async (): Promise<void> => {
    if (!asset || !ready) return
    setBusy('Starting…')
    try {
      await submitExtend({ target, settings: { ...s, model, prompt: s.prompt.trim() }, from: mode === 'last' ? 'last' : t, onStage: setBusy })
      editor.closeExtend()
      toast.success('Extending the clip', 'It lands right after it on the timeline when it finishes.')
    } catch (err) {
      if (!isFlowCanceled(err)) toast.error('Could not extend', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const summary = path === 'fast' ? `FastH3 · start frame${guided ? ' + audio guide' : ''}` : `${refName} · ${refCount ? `${refCount} picture${refCount === 1 ? '' : 's'} + ` : ''}start frame${s.refClip && refClipOk ? ' + this clip' : ''}${guided ? ' + guide' : ''}`

  const framePanel = (
    <div className="flex flex-col gap-2.5">
      <div className="label-caps">Starts from</div>
      <div className="relative w-full overflow-hidden rounded-xl bg-black/50 ring-1 ring-line" style={{ aspectRatio: String(aspect) }}>
        <AnimatePresence initial={false}>
          {preview && (
            <motion.img
              key={fresh ? exact!.path : 'strip'}
              src={preview}
              alt=""
              draggable={false}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2, ease }}
              className="absolute inset-0 size-full object-cover"
            />
          )}
        </AnimatePresence>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end gap-1.5 bg-gradient-to-t from-black/75 to-transparent p-2 pt-8 text-[11px] font-medium text-white">
          <Crosshair className="size-3 shrink-0 text-accent" />
          <span className="truncate">{mode === 'last' ? 'Last frame' : `Frame at ${timecode(fresh ? exact!.time : t, Math.round(fps)).slice(3)}`}</span>
          {!fresh && <span className="ml-auto size-1.5 shrink-0 animate-pulse rounded-full bg-white/70" />}
        </div>
      </div>
      <Segmented
        size="sm"
        className="w-full [&>button]:flex-1 [&>button]:justify-center"
        value={mode}
        onChange={setMode}
        items={[
          { value: 'last', label: 'Last frame' },
          { value: 'earlier', label: 'Earlier frame' }
        ]}
      />
      <AnimatePresence initial={false}>
        {mode === 'earlier' && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.26, ease }} className="overflow-hidden">
            <div className="flex flex-col gap-1.5 pt-0.5">
              <div className="flex items-center gap-1">
                <IconButton label="Previous frame" size="xs" className="max-md:size-8" onClick={() => setT((v) => Math.max(lo, v - 1 / fps))}>
                  <ChevronLeft className="size-3.5" />
                </IconButton>
                <Slider className="flex-1" min={lo} max={Math.max(lo + 0.01, hi - 1 / fps)} step={1 / fps} value={t} onChange={setT} />
                <IconButton label="Next frame" size="xs" className="max-md:size-8" onClick={() => setT((v) => Math.min(hi - 1 / fps, v + 1 / fps))}>
                  <ChevronRight className="size-3.5" />
                </IconButton>
              </div>
              <div className="flex items-center gap-2 text-[11px] text-fg-3">
                <span className="min-w-0 flex-1">
                  Cuts the clip here, replacing its last <b className="font-semibold text-fg-2 tabular-nums">{shortDuration(replaced)}</b>
                </span>
                {playhead !== undefined && (
                  <button onClick={() => setT(playhead)} className="shrink-0 rounded-md px-1.5 py-0.5 font-medium text-accent transition hover:bg-white/[0.06] max-md:py-1.5">
                    Playhead
                  </button>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="flex items-start gap-2 rounded-lg border border-line bg-white/[0.025] px-2.5 py-2 text-[11px] leading-snug text-fg-3">
        <Film className="mt-px size-3 shrink-0 text-fg-2" />
        <span className="min-w-0">
          <span className="block truncate font-medium text-fg-2">{asset?.name ?? 'Clip'}</span>
          {clip ? `Lands right after it on ${trackName ?? 'its track'} · later clips move along` : 'Goes at the end of the timeline, then its extension right after it'}
        </span>
      </div>
    </div>
  )

  // Enhance: the text model writes it out as an H3 prompt that carries the shot on (no cuts; the lines below stay its own)
  const enhance = async (): Promise<void> => {
    const original = s.prompt.trim()
    if (!original || enhancing) return
    setEnhancing(true)
    try {
      const who = people.map((c) => c.name).join(', ')
      const text = await enhancePrompt({ text: original, kind: 'extend', recipeId: path === 'fast' ? 'h3-fast' : extendRefRecipe(s.model), context: who ? `In the shot: ${who}.` : undefined, seconds: duration, onText: (full) => set({ prompt: full }) })
      set({ prompt: text })
      setBefore(original)
    } catch (err) {
      set({ prompt: original })
      if (err instanceof NoTextModelError) toast.error('No text model', err.message)
      else if (!isFlowCanceled(err)) toast.error('Enhance failed', errorText(err))
    } finally {
      setEnhancing(false)
    }
  }

  const form = (
    <div className="flex min-w-0 flex-col gap-3.5">
      <div>
        <div className="mb-1.5 flex items-center gap-2">
          <span className="label-caps">What happens next</span>
          <div className="flex-1" />
          {init.droppedLines && <span className="text-[10.5px] text-fg-3">Its spoken lines were left out</span>}
          {before !== null && !enhancing ? (
            <button onClick={() => (set({ prompt: before }), setBefore(null))} className="flex items-center gap-1 text-[11.5px] font-semibold text-accent transition hover:brightness-125">
              <Undo2 className="size-3" /> Undo
            </button>
          ) : (
            <button onClick={() => void enhance()} disabled={enhancing || !s.prompt.trim()} className="flex items-center gap-1 text-[11.5px] font-semibold text-accent transition hover:brightness-125 disabled:opacity-40">
              {enhancing ? <Spinner className="size-3" /> : <Wand2 className="size-3" />} Enhance
            </button>
          )}
        </div>
        <div className="glow-border rounded-xl border border-line bg-white/[0.03] p-2.5 transition-colors focus-within:bg-white/[0.045]" data-active={enhancing || undefined}>
          <GlowRing />
          <Textarea
            bare
            minRows={compact ? 3 : 4}
            maxRows={9}
            value={s.prompt}
            readOnly={enhancing}
            onChange={(e) => (set({ prompt: e.target.value }), setBefore(null))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void go()
            }}
            placeholder="One continuous take: slow push-in as she turns toward the door… Ambient sound: rain on the window."
            className="text-[12.5px] leading-relaxed"
          />
          <div className="mt-1 text-[10.5px] text-fg-3">Camera, action and setting like a director; lines below are added word for word.</div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2 max-md:grid-cols-2">
        <div className="max-md:col-span-2">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">Duration</span>
            <span className="font-mono text-[11px] text-fg tabular-nums">{duration}s</span>
          </div>
          <Slider value={s.duration} min={MIN_SECONDS} max={MAX_SECONDS} step={0.5} onChange={(v) => set({ duration: v })} className="h-7" />
        </div>
        <div>
          <div className="mb-1 truncate text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">Quality</div>
          <Select size="sm" value={s.quality} onChange={(v) => set({ quality: v })} options={qualities} />
        </div>
        <div>
          <div className="mb-1 truncate text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">Aspect</div>
          <Select size="sm" value={s.aspect} onChange={(v) => set({ aspect: v })} options={aspects} />
        </div>
      </div>
      {need > s.duration && <div className="-mt-2 text-[11px] text-fg-3">The lines need about {Math.ceil(need)}s, so the clip runs {duration}s.</div>}
      {recipe && (
        // every other setting of the clip's model: steps, sampler, shift, guidance, seed…
        <ImageSettingsButton
          kind="video"
          fixed
          title="Clip settings"
          recipeId={recipe.id}
          onRecipe={() => undefined}
          params={(s.settings ?? {}) as ImageParams}
          onParams={(patch) => set({ settings: mergeImageParams(s.settings as ImageParams | undefined, patch) })}
          automatic={false}
          omit={['model', 'loras', 'quality', 'videoQuality', 'aspect', 'duration']}
          className="-mt-1"
        />
      )}

      <Section
        icon={<UsersRound />}
        title="Characters"
        hint={path === 'reference' ? 'Their sheet pictures and voices are referenced so they stay themselves.' : 'They are already in the frame; their voices speak your lines.'}
        action={
          <Menu
            align="end"
            className="max-h-[320px] overflow-y-auto"
            trigger={
              <Button size="xs" variant="ghost" icon={<Plus className="size-3" />} className="max-md:h-8" disabled={!characters.some((c) => !s.characterIds.includes(c.id))}>
                Add
              </Button>
            }
          >
            {characters
              .filter((c) => !s.characterIds.includes(c.id))
              .map((c) => (
                <MenuItem key={c.id} icon={<Face c={c} className="size-4" />} hint={hasVoice(c) ? <Mic className="size-3" /> : undefined} onSelect={() => addSpeaker(c.id)}>
                  {c.name}
                </MenuItem>
              ))}
          </Menu>
        }
      >
        {people.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            <AnimatePresence initial={false}>
              {people.map((c) => (
                <motion.span
                  key={c.id}
                  layout
                  initial={{ opacity: 0, scale: 0.85 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.85 }}
                  transition={spring}
                  className="flex h-8 items-center gap-1.5 rounded-full border border-[color-mix(in_oklab,var(--accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] pr-1 pl-1 text-[12px] font-medium max-md:h-9"
                >
                  <Face c={c} className="size-6" />
                  <span className="max-w-[140px] truncate">{c.name}</span>
                  {hasVoice(c) && <Mic className="size-3 text-fg-3" />}
                  <button onClick={() => set({ characterIds: s.characterIds.filter((x) => x !== c.id) })} className="grid size-6 place-items-center rounded-full text-fg-3 transition hover:bg-white/10 hover:text-fg" aria-label={`Remove ${c.name}`}>
                    <X className="size-3" />
                  </button>
                </motion.span>
              ))}
            </AnimatePresence>
          </div>
        ) : (
          <div className="text-[11.5px] text-fg-3">{characters.length ? 'None picked.' : 'No characters yet — make some on the Characters page.'}</div>
        )}
      </Section>

      <Section
        icon={<MessageSquareQuote />}
        title="Dialogue"
        hint="Spoken in each character’s voice and anchored from the first frame, so the words come out exactly."
        action={
          <div className="flex items-center gap-1">
            <Button size="xs" variant="ghost" icon={<AudioLines className="size-3" />} className="max-md:h-8" onClick={() => setRecorded(true)}>
              Recorded
            </Button>
            <Button size="xs" variant="ghost" icon={<Plus className="size-3" />} className="max-md:h-8" disabled={!voiced.length} onClick={() => set({ lines: [...s.lines, newLine({ characterId: people.find(hasVoice)?.id ?? voiced[0]?.id })] })}>
              Line
            </Button>
          </div>
        }
      >
        {!voiced.length && !s.lines.length && <div className="text-[11.5px] text-fg-3">Give a character a voice to write lines for them — or add a recorded voice line.</div>}
        <AnimatePresence initial={false}>
          {s.lines.map((l) => (
            <LineRow key={l.id} line={l} voiced={voiced} onChange={(p) => setLine(l.id, p)} onSpeaker={addSpeaker} onRemove={() => set({ lines: s.lines.filter((x) => x.id !== l.id) })} />
          ))}
        </AnimatePresence>
      </Section>

      <Section icon={<Music />} title="Music & sound" hint={s.musicMode === 'guide' || !refsOn ? 'Mixed into the soundtrack from the first frame (under the lines).' : 'Referenced as a sound for the model to follow.'}>
        <div className="grid grid-cols-[1fr_auto] items-start gap-2 max-md:grid-cols-1">
          <MediaSlot kind="audio" value={s.music} onChange={(id) => set({ music: id })} label={compact ? 'Add music' : 'Drop or pick music'} />
          {refsOn && (
            <Segmented
              size="sm"
              value={s.musicMode}
              onChange={(v) => set({ musicMode: v })}
              items={[
                { value: 'guide', label: 'Mix in' },
                { value: 'reference', label: 'Reference' }
              ]}
            />
          )}
        </div>
      </Section>

      <Section
        icon={<ImageIcon />}
        title="References"
        hint={
          !avail.reference
            ? 'Install FastH3 Omni (or H3 Reference) to reference pictures, voices and this clip — FastH3 animates the start frame.'
            : refsOn
              ? 'Pictures and sounds the new shot should follow.'
              : 'FastH3 animates the start frame — switch Model to Auto or Reference to add references.'
        }
      >
        {refsOn && (
          <>
            <label className={cn('flex items-center gap-3 rounded-lg border border-line bg-white/[0.025] px-3 py-2', !refClipOk && 'opacity-50')}>
              <span className="min-w-0 flex-1">
                <span className="block text-[12px] font-medium">Continue this clip’s motion</span>
                <span className="block text-[11px] text-fg-3">{refClipOk ? 'References it as <Video 1> (with its sound)' : 'Only clips of 2–15 s can be referenced'}</span>
              </span>
              <Switch size="sm" checked={s.refClip && refClipOk} disabled={!refClipOk} onChange={(v) => set({ refClip: v })} />
            </label>
            <div className="grid grid-cols-[1fr] gap-2">
              <div className="text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">Pictures</div>
              <MediaList kind="image" value={s.images} onChange={(v) => set({ images: v })} max={8} />
              <div className="mt-1 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">Voices & sounds</div>
              <MediaList kind="audio" value={s.audios} onChange={(v) => set({ audios: v })} max={3} />
            </div>
          </>
        )}
      </Section>

      <section className="border-t border-line pt-2.5">
        <button onClick={() => setMore((m) => !m)} className="flex h-8 w-full items-center gap-2 text-left max-md:h-10">
          <Sparkles className="size-3.5 text-fg-3" />
          <span className="label-caps">Model</span>
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg-3">
            {s.engine === 'auto' ? 'Automatic' : s.engine === 'fast' ? 'FastH3' : refName}
            {model ? ` · ${model}` : ''}
            {s.loras.length ? ` · ${s.loras.length} LoRA${s.loras.length === 1 ? '' : 's'}` : ''}
          </span>
          <ChevronDown className={cn('size-3.5 text-fg-3 transition-transform duration-300', more && 'rotate-180')} />
        </button>
        <AnimatePresence initial={false}>
          {more && (
            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
              <div className="flex flex-col gap-2.5 pt-1.5 pb-1">
                <Segmented
                  size="sm"
                  className="w-full [&>button]:flex-1 [&>button]:justify-center"
                  value={s.engine}
                  onChange={(v: ExtendEngine) => set({ engine: v })}
                  items={[
                    { value: 'auto', label: 'Auto' },
                    ...(avail.fast ? [{ value: 'fast' as const, label: 'FastH3' }] : []),
                    ...(avail.reference ? [{ value: 'reference' as const, label: 'Reference' }] : [])
                  ]}
                />
                <Select
                  size="sm"
                  value={model ?? ''}
                  onChange={(v) => set({ model: v || undefined })}
                  options={[{ value: '', label: 'Automatic', hint: path === 'fast' ? 'FastH3 8-step' : autoRefName }, ...modelFiles.map((m) => ({ value: m, label: m.split(/[\\/]/).pop() ?? m }))]}
                />
                <LoraStack value={s.loras} onChange={(v) => set({ loras: v })} baseModelMatch="h3|minimax" />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </section>
    </div>
  )

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(o) => !o && !busy && editor.closeExtend()}
        title="Extend clip"
        description={compact ? undefined : 'Continue it from a frame — keep the characters, voices and music going.'}
        width={800}
        footer={
          <>
            <div className="mr-auto flex min-w-0 flex-col gap-0.5 max-md:hidden">
              <span className="flex items-center gap-1.5 truncate text-[11.5px] font-medium text-fg-2">
                <Badge className="shrink-0">{path === 'fast' ? 'FastH3' : 'Reference'}</Badge>
                <span className="truncate">{summary}</span>
              </span>
              <span className="text-[10.5px] text-fg-3">{recipe?.estSeconds ? `About ${formatEta(recipe.estSeconds * (duration / 5))}` : ''}</span>
            </div>
            <Button variant="ghost" disabled={!!busy} onClick={() => editor.closeExtend()} className="max-md:h-10">
              Cancel
            </Button>
            <Button variant="primary" icon={<Sparkles className="size-3.5" />} loading={!!busy} disabled={!ready} onClick={() => void go()} className="max-md:h-10 max-md:flex-1">
              {busy ?? 'Extend'}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 px-5 pt-4 pb-5 max-md:px-4">
          {recipe?.runs && <RunWhere recipeId={recipe.id} files={pickedFiles(recipe, model, s.loras)} label={recipe.name} compact />}
          {(!online || (recipe?.available === false && !recipe.runs)) && (
            <div className="flex flex-col gap-1.5">
              {!online && (
                <div className="flex items-center gap-2 rounded-lg border border-warning/20 bg-warning/[0.06] px-2.5 py-1.5 text-[11.5px] text-fg-2">
                  <StatusDot state="warn" />
                  ComfyUI is offline — the extension waits in the queue until it’s up.
                </div>
              )}
              {recipe?.available === false && (
                <div className="flex items-center gap-2 rounded-lg border border-danger/20 bg-danger/[0.06] px-2.5 py-1.5 text-[11.5px] text-fg-2">
                  <AlertTriangle className="size-3.5 shrink-0 text-danger" />
                  <span className="min-w-0 flex-1 truncate">{recipe.name} is missing {recipe.missing?.slice(0, 2).join(', ')}</span>
                  <InstallMissingButton recipe={recipe} className="-my-0.5 shrink-0" />
                </div>
              )}
            </div>
          )}
          <div className="grid grid-cols-[248px_minmax(0,1fr)] gap-5 max-md:grid-cols-1 max-md:gap-4">
            {framePanel}
            {form}
          </div>
          <div className="md:hidden flex items-center gap-1.5 text-[11px] text-fg-3">
            <Badge className="shrink-0">{path === 'fast' ? 'FastH3' : 'Reference'}</Badge>
            <span className="truncate">{summary}</span>
          </div>
        </div>
      </Dialog>
      <AssetPicker
        open={recorded}
        onClose={() => setRecorded(false)}
        kinds={['audio']}
        multiple
        title="Recorded voice lines"
        onPick={(picked) => {
          const lines = picked.map((a) => newLine({ assetId: a.id, text: a.prompt ?? '', characterId: a.characterIds?.find((id) => characters.some((c) => c.id === id)) }))
          setS((cur) => ({ ...cur, lines: [...cur.lines, ...lines], characterIds: [...new Set([...cur.characterIds, ...lines.map((l) => l.characterId).filter((x): x is ID => !!x)])] }))
        }}
      />
    </>
  )
}

function LineRow({
  line,
  voiced,
  onChange,
  onSpeaker,
  onRemove
}: {
  line: ExtendLine
  voiced: Character[]
  onChange: (patch: Partial<ExtendLine>) => void
  onSpeaker: (id: ID | undefined) => void
  onRemove: () => void
}): React.JSX.Element {
  const rec = useDoc('assets', line.assetId)
  const characters = useCollection('characters')
  const speakers = line.assetId ? characters : voiced
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!line.assetId && !line.text) inputRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.22, ease }}
      className="grid grid-cols-[150px_minmax(0,1fr)_auto] items-center gap-1.5 max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-y-1"
    >
      <div className="max-md:col-span-1">
        <Select
          size="sm"
          value={line.characterId ?? ''}
          placeholder={line.assetId ? 'Who speaks?' : 'Speaker'}
          onChange={(v) => {
            onChange({ characterId: v || undefined })
            onSpeaker(v || undefined)
          }}
          options={[...(line.assetId ? [{ value: '', label: 'Someone' }] : []), ...speakers.map((c) => ({ value: c.id, label: c.name }))]}
        />
      </div>
      <div className="min-w-0 max-md:col-span-2 max-md:row-start-2" title={rec?.name}>
        <Input
          ref={inputRef}
          value={line.text}
          onChange={(e) => onChange({ text: e.target.value })}
          placeholder={line.assetId ? 'Words spoken in the recording' : 'What they say, word for word'}
          icon={line.assetId ? <AudioLines className="size-3.5 text-accent" /> : <MessageSquareQuote className="size-3.5" />}
          suffix={rec ? <span className="pointer-events-none rounded bg-white/[0.08] px-1 font-mono text-[9.5px] text-fg-3">{rec.duration ? shortDuration(rec.duration) : 'rec'}</span> : undefined}
          className="[&_input]:h-7.5 [&_input]:text-[12px] max-md:[&_input]:h-9"
        />
      </div>
      <IconButton label="Remove line" size="sm" className="max-md:col-start-2 max-md:row-start-1 max-md:size-9" onClick={onRemove}>
        <X className="size-3.5" />
      </IconButton>
    </motion.div>
  )
}

