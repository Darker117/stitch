// Controls for recipe parameters.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeftRight, Check, Dice5, Lock, Plus, Recycle, Shuffle, UserRound } from 'lucide-react'
import type { Character, LoraRef, ParamSpec } from '@shared/types'
import { snapSide } from '@shared/gen-size'
import { LoraStack, ModelFilePicker } from '@/components/model-library'
import { RunMissingNote } from '@/components/run-where'
import { fileUrl } from '@/lib/api'
import { characterRefs } from '@/lib/characters'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { MediaList, MediaSlot } from '@/components/media'
import { Input, Textarea } from '@/components/ui/input'
import { Select, Tooltip } from '@/components/ui/overlay'
import { Segmented, Slider, Switch } from '@/components/ui/controls'
import { Field } from '@/components/ui/misc'
import { db, useCollection } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { MaskField } from './mask'
import { LayoutField } from '@/components/layout-editor'
import { NsfwCharacterImg } from '@/components/nsfw'

const RATIOS: Record<string, [number, number]> = {
  '1:1': [1, 1],
  '16:9': [16, 9],
  '9:16': [9, 16],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '3:2': [3, 2],
  '2:3': [2, 3],
  '21:9': [21, 9]
}

export function AspectPicker({ value, onChange, options }: { value: string; onChange: (v: string) => void; options?: string[] }): React.JSX.Element {
  const list = options ?? Object.keys(RATIOS)
  return (
    <div className="grid grid-cols-4 gap-1.5">
      {list.map((r) => {
        const [w, h] = RATIOS[r] ?? [1, 1]
        const scale = 18 / Math.max(w, h)
        const active = value === r
        return (
          <button
            key={r}
            onClick={() => onChange(r)}
            className={cn('relative flex h-14 flex-col items-center justify-center gap-1.5 rounded-xl border text-[11px] font-medium transition-colors', active ? 'border-transparent text-fg' : 'border-line bg-white/[0.02] text-fg-3 hover:bg-white/[0.05] hover:text-fg-2')}
          >
            {active && <motion.span layoutId="aspect-active" className="absolute inset-0 rounded-xl border border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,transparent)]" transition={spring} />}
            <span className={cn('relative rounded-[3px] border-[1.5px]', active ? 'border-accent' : 'border-current')} style={{ width: w * scale, height: h * scale }} />
            <span className="relative">{r}</span>
          </button>
        )
      })}
    </div>
  )
}

/** Choose saved characters to keep on-model. */
export function CastPicker({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }): React.JSX.Element {
  const characters = useCollection('characters')
  if (!characters.length) {
    return <div className="rounded-xl border border-dashed border-line px-3 py-2.5 text-[12px] text-fg-3">No characters yet — lock one in Characters to keep them consistent.</div>
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {characters.map((c: Character) => {
        const active = value.includes(c.id)
        const ref = characterRefs(c, 1)[0]
        const refAsset = ref ? db.get('assets', ref) : undefined
        return (
          <motion.button
            key={c.id}
            whileTap={{ scale: 0.95 }}
            onClick={() => onChange(active ? value.filter((x) => x !== c.id) : [...value, c.id])}
            className={cn('flex h-8 items-center gap-1.5 rounded-full border py-0.5 pr-3 pl-0.5 text-[12px] font-medium transition-colors max-md:h-9 max-md:pr-3.5', active ? 'border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] text-fg' : 'border-line bg-white/[0.03] text-fg-2 hover:text-fg')}
          >
            <span className="relative size-7 overflow-hidden rounded-full bg-white/10 max-md:size-8">
              {refAsset ? <NsfwCharacterImg id={c.id} src={fileUrl(refAsset.path)} className="size-full object-cover" /> : <UserRound className="m-auto mt-1.5 size-4 text-fg-3" />}
              {active && (
                <span className="absolute inset-0 grid place-items-center bg-black/45">
                  <Check className="size-3.5 text-white" strokeWidth={3} />
                </span>
              )}
            </span>
            {c.name}
          </motion.button>
        )
      })}
    </div>
  )
}

export function ParamControl({
  spec,
  value,
  onChange,
  baseModelMatch,
  onInsertWords,
  values,
  onPatch,
  lastSeed,
  auto,
  onRefRemoved,
  action
}: {
  /** A control beside a text field's label (Generate's AI negative prompt). */
  action?: React.ReactNode
  /** A picture / sound left the request (its kind, 1-based place): the prompt's tags move along. */
  onRefRemoved?: (kind: 'image' | 'audio', n: number) => void
  spec: ParamSpec
  value: unknown
  onChange: (v: unknown) => void
  /** Regex source to filter model/LoRA pickers to compatible files. */
  baseModelMatch?: string
  /** Called with LoRA activation words the user wants in the prompt. */
  onInsertWords?: (words: string[]) => void
  /** Every param's current value (defaults included) — for controls that read or write several (size, mask). */
  values?: Record<string, unknown>
  /** Write several params at once. */
  onPatch?: (patch: Record<string, unknown>) => void
  /** Seeds: the seed of the latest result, for "reuse". */
  lastSeed?: number
  /** Sizes: what Auto works out to here (undefined = the picture decides). */
  auto?: { width: number; height: number }
}): React.JSX.Element | null {
  const models = useGen((s) => s.models)
  const folderOptions = useMemo(() => (spec.folder ? models[spec.folder] ?? [] : []), [models, spec.folder])
  const v = value ?? spec.default

  switch (spec.type) {
    case 'prompt':
    case 'text':
      if (spec.key === 'lyrics') return <LyricsField label={spec.label} help={spec.help} value={String(v ?? '')} onChange={onChange} />
      return (
        <Field label={spec.label} help={spec.help} action={action}>
          <Textarea value={String(v ?? '')} onChange={(e) => onChange(e.target.value)} minRows={spec.type === 'prompt' ? 4 : 2} maxRows={10} />
        </Field>
      )
    case 'number':
    case 'int':
      if (spec.min !== undefined && spec.max !== undefined && spec.max - spec.min <= 300) {
        // Nothing set: the setting's default (showing its minimum read as "CFG 0", and touching the slider saved it).
        const n = Number(v ?? spec.default ?? spec.min)
        const step = spec.step ?? (spec.type === 'int' ? 1 : 0.1)
        const shown = n === 0 && spec.zeroLabel ? spec.zeroLabel : step < 0.1 ? n.toFixed(2) : step < 1 ? String(Math.round(n * 10) / 10) : String(n)
        return (
          <Field label={spec.label} help={spec.help} action={<span className={cn('text-[12px] font-semibold tabular-nums', n === 0 && spec.zeroLabel && 'font-medium text-fg-3')}>{shown}</span>}>
            <Slider value={n} min={spec.min} max={spec.max} step={step} onChange={onChange} />
          </Field>
        )
      }
      return (
        <Field label={spec.label} help={spec.help}>
          <Input type="number" value={String(v ?? '')} min={spec.min} max={spec.max} step={spec.step} onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))} />
        </Field>
      )
    case 'seed':
      return (
        <Field label={spec.label} help={spec.help}>
          <SeedInput value={typeof v === 'number' ? v : Number(v ?? -1)} onChange={onChange} lastSeed={lastSeed} />
        </Field>
      )
    case 'size':
      return <SizeField spec={spec} values={values ?? {}} onPatch={onPatch ?? (() => {})} auto={auto} />
    case 'upscaler':
      return (
        <Field label={spec.label} help={spec.help}>
          <Select value={String(v ?? '')} onChange={onChange} options={upscalerOptions(spec, folderOptions, v)} />
          <RunMissingNote folder={spec.folder ?? 'upscale_models'} names={typeof v === 'string' ? [v] : []} />
        </Field>
      )
    case 'mask':
      return (
        <Field label={spec.label} help={spec.help}>
          <MaskField imageId={spec.source ? (values?.[spec.source] as string | undefined) : undefined} value={v as string | undefined} onChange={onChange} />
        </Field>
      )
    case 'layout':
      return (
        <Field label={spec.label}>
          <LayoutField value={v} onChange={onChange} mode={spec.layout ?? 'moss'} values={values} sourceKey={spec.source} label={spec.layout === 'edit' ? 'Change only parts of it' : 'Where things go'} help={spec.help} />
        </Field>
      )
    case 'select':
      return (
        <Field label={spec.label} help={spec.help}>
          <Select value={String(v ?? '')} onChange={onChange} options={spec.options ?? []} />
        </Field>
      )
    case 'aspect':
      return (
        <Field label={spec.label}>
          <AspectPicker value={String(v ?? '1:1')} onChange={onChange} options={spec.options?.map((o) => o.value)} />
        </Field>
      )
    case 'bool':
      return (
        <label className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="label-caps">{spec.label}</span>
            {spec.help && <div className="mt-1 text-[11px] leading-snug text-fg-3">{spec.help}</div>}
          </div>
          <Switch checked={v === true} onChange={onChange} />
        </label>
      )
    case 'model':
      return (
        <Field label={spec.label} help={spec.help}>
          <ModelFilePicker
            folder={spec.folder ?? 'diffusion_models'}
            folders={spec.folders}
            arch={spec.arch}
            value={typeof v === 'string' ? v : undefined}
            onChange={onChange}
            // Family filters fit the main model; VAEs and upscalers aren't tagged with a base.
            baseModelMatch={spec.folder === 'vae' ? undefined : baseModelMatch}
            placeholder={spec.placeholder}
          />
          <RunMissingNote folder={spec.folder ?? 'diffusion_models'} names={typeof v === 'string' ? [v] : []} />
        </Field>
      )
    case 'lora':
      return (
        <Field label={spec.label} help={spec.help}>
          <Select
            value={String(v ?? '')}
            onChange={(x) => onChange(x === '__none' ? undefined : x)}
            options={[{ value: '__none', label: 'None' }, ...folderOptions.map((m) => ({ value: m, label: m.replace(/\.(safetensors|gguf|ckpt)$/i, '') }))]}
          />
          <RunMissingNote folder={spec.folder ?? 'loras'} names={typeof v === 'string' ? [v] : []} />
        </Field>
      )
    case 'loras':
      return (
        <Field label={spec.label} help={spec.help}>
          <LoraStack value={Array.isArray(v) ? (v as LoraRef[]) : []} onChange={onChange} baseModelMatch={baseModelMatch} onInsertWords={onInsertWords} />
          <RunMissingNote folder="loras" names={Array.isArray(v) ? (v as LoraRef[]).map((l) => l.name) : []} />
        </Field>
      )
    case 'image':
      return (
        <Field label={spec.label} help={spec.help}>
          <MediaSlot kind="image" value={v as string | undefined} onChange={onChange} label="Add image" />
        </Field>
      )
    case 'audio':
      return (
        <Field label={spec.label} help={spec.help}>
          <MediaSlot kind="audio" value={v as string | undefined} onChange={onChange} label="Add audio" />
        </Field>
      )
    case 'video':
      return (
        <Field label={spec.label} help={spec.help}>
          <MediaSlot kind="video" value={v as string | undefined} onChange={onChange} label="Add a clip" />
        </Field>
      )
    case 'images':
    case 'audios':
      return (
        <Field label={spec.label} help={spec.help}>
          <MediaList
            kind={spec.type === 'images' ? 'image' : 'audio'}
            value={(v as string[] | undefined) ?? []}
            onChange={onChange}
            max={spec.maxItems ?? 9}
            tags={spec.key === 'images' ? 'image' : spec.key === 'audios' ? 'audio' : undefined}
            onRemoved={onRefRemoved && (spec.key === 'images' || spec.key === 'audios') ? (n) => onRefRemoved(spec.key === 'images' ? 'image' : 'audio', n) : undefined}
          />
        </Field>
      )
    default:
      return null
  }
}

// ─── Seed ────────────────────────────────────────────────────────────────────

const iconBtn = 'grid size-7 shrink-0 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg disabled:pointer-events-none disabled:opacity-35 max-md:size-9 max-md:active:bg-white/10'

/** A seed: random each time (-1) or locked to a number; reuse the last result's seed or roll a new one. */
function SeedInput({ value, onChange, lastSeed }: { value: number; onChange: (v: number) => void; lastSeed?: number }): React.JSX.Element {
  const locked = Number.isFinite(value) && value >= 0
  const roll = (): number => Math.floor(Math.random() * 2 ** 32)
  return (
    <div className="flex h-9 items-center gap-0.5 rounded-[10px] border border-line bg-white/[0.035] pr-1 pl-1 transition-[border-color] focus-within:border-[color-mix(in_oklab,var(--accent)_55%,transparent)] hover:border-line-strong max-md:h-11">
      <Tooltip content={locked ? 'Locked — click for a random seed each time' : 'Random each time — click to lock one'}>
        <button onClick={() => onChange(locked ? -1 : (lastSeed ?? roll()))} className={cn(iconBtn, locked && 'text-accent')} aria-label={locked ? 'Unlock seed' : 'Lock seed'}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.span key={locked ? 'lock' : 'shuffle'} initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.6 }} transition={spring}>
              {locked ? <Lock className="size-3.5" /> : <Shuffle className="size-3.5" />}
            </motion.span>
          </AnimatePresence>
        </button>
      </Tooltip>
      <input
        value={locked ? String(value) : ''}
        placeholder="Random"
        inputMode="numeric"
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, '')
          onChange(digits ? Number(digits.slice(0, 15)) : -1)
        }}
        className="h-full min-w-0 flex-1 bg-transparent px-1 text-[13px] text-fg tabular-nums outline-none placeholder:text-fg-3"
      />
      <Tooltip content={lastSeed !== undefined ? `Reuse the last seed (${lastSeed})` : 'No result to reuse a seed from yet'}>
        <button onClick={() => lastSeed !== undefined && onChange(lastSeed)} disabled={lastSeed === undefined} className={iconBtn} aria-label="Reuse last seed">
          <Recycle className="size-3.5" />
        </button>
      </Tooltip>
      <Tooltip content="New random seed">
        <button onClick={() => onChange(roll())} className={iconBtn} aria-label="New random seed">
          <Dice5 className="size-3.5" />
        </button>
      </Tooltip>
    </div>
  )
}

// ─── Size ────────────────────────────────────────────────────────────────────

/** A side length field that commits (snapped to the model's grid) on blur or Enter. */
function SideInput({ value, placeholder, onCommit, label }: { value: number; placeholder: string; onCommit: (raw: string) => void; label: string }): React.JSX.Element {
  const [text, setText] = useState(value > 0 ? String(value) : '')
  useEffect(() => setText(value > 0 ? String(value) : ''), [value])
  return (
    <label className="relative flex h-9 min-w-0 flex-1 items-center rounded-[10px] border border-line bg-white/[0.035] transition-[border-color] focus-within:border-[color-mix(in_oklab,var(--accent)_55%,transparent)] hover:border-line-strong max-md:h-11">
      <span className="pointer-events-none pl-2.5 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">{label}</span>
      <input
        value={text}
        placeholder={placeholder}
        inputMode="numeric"
        onChange={(e) => setText(e.target.value.replace(/\D/g, '').slice(0, 5))}
        onBlur={() => onCommit(text)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
        className="h-full min-w-0 flex-1 bg-transparent px-2 text-right text-[13px] text-fg tabular-nums outline-none placeholder:text-fg-3"
      />
      <span className="pointer-events-none pr-2.5 text-[11px] text-fg-3">px</span>
    </label>
  )
}

const SWAP_ASPECT: Record<string, string> = { '16:9': '9:16', '9:16': '16:9', '4:3': '3:4', '3:4': '4:3', '3:2': '2:3', '2:3': '3:2' }

/**
 * Exact width × height, snapped to the model's grid. Auto = aspect × quality (or, for the hires size, the
 * first pass × "Upscale by"); typing a side switches to an exact size, swap flips it (or the aspect ratio).
 */
function SizeField({ spec, values, onPatch, auto }: { spec: ParamSpec; values: Record<string, unknown>; onPatch: (p: Record<string, unknown>) => void; auto?: { width: number; height: number } }): React.JSX.Element {
  const [wk, hk] = spec.keys ?? ['width', 'height']
  const m = spec.multiple ?? 8
  const w = Math.max(0, Number(values[wk]) || 0)
  const h = Math.max(0, Number(values[hk]) || 0)
  const hires = !!spec.scaleKey
  // The base size needs both sides; the hires size may give one and keep the aspect ratio.
  const custom = hires ? w > 0 || h > 0 : w > 0 && h > 0
  const set = (nw: number, nh: number): void => onPatch({ [wk]: nw, [hk]: nh })
  const commit = (side: 'w' | 'h', raw: string): void => {
    const n = Number(raw)
    if (!raw || !Number.isFinite(n) || n <= 0) {
      if (hires) side === 'w' ? set(0, h) : set(w, 0)
      else set(0, 0)
      return
    }
    const s = snapSide(n, m)
    if (hires) return side === 'w' ? set(s, h) : set(w, s)
    const other = side === 'w' ? h || auto?.height || s : w || auto?.width || s
    return side === 'w' ? set(s, snapSide(other, m)) : set(snapSide(other, m), s)
  }
  const swap = (): void => {
    if (custom) return set(h, w)
    const aspect = typeof values.aspect === 'string' ? values.aspect : undefined
    if (!hires && aspect && SWAP_ASPECT[aspect]) return onPatch({ aspect: SWAP_ASPECT[aspect] })
    if (auto) set(auto.height, auto.width)
  }
  // What will actually render.
  const eff = custom ? (hires && auto ? { width: w || Math.round((h * auto.width) / auto.height), height: h || Math.round((w * auto.height) / auto.width) } : { width: w, height: h }) : auto
  const effMp = eff ? ((eff.width * eff.height) / 1024 / 1024).toFixed(2) : undefined
  return (
    <Field
      label={spec.label}
      action={
        custom ? (
          <button onClick={() => set(0, 0)} className="text-[11px] font-semibold tracking-wide text-accent uppercase transition hover:brightness-125">
            Use auto
          </button>
        ) : (
          <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">Auto</span>
        )
      }
      help={eff ? `${eff.width} × ${eff.height} · ${effMp} MP · multiples of ${m}${custom ? '' : ` — ${spec.help ?? 'type a size to set it exactly'}`}` : spec.help}
    >
      <div className="flex items-center gap-1.5">
        <SideInput label="W" value={w} placeholder={auto ? String(auto.width) : 'Auto'} onCommit={(raw) => commit('w', raw)} />
        <Tooltip content="Swap width and height">
          <motion.button whileTap={{ rotate: 180, scale: 0.9 }} transition={spring} onClick={swap} className={cn(iconBtn, 'size-8 max-md:size-10')} aria-label="Swap width and height">
            <ArrowLeftRight className="size-3.5" />
          </motion.button>
        </Tooltip>
        <SideInput label="H" value={h} placeholder={auto ? String(auto.height) : 'Auto'} onCommit={(raw) => commit('h', raw)} />
      </div>
    </Field>
  )
}

// ─── Upscaler ────────────────────────────────────────────────────────────────

const modelLabel = (f: string): string => f.split(/[\\/]/).pop()!.replace(/\.(safetensors|pth|pt|ckpt|bin)$/i, '')

/** Latent/pixel modes, then every upscale model in the folder (ESRGAN, SwinIR…). */
function upscalerOptions(spec: ParamSpec, files: string[], value: unknown): { value: string; label: string; hint?: string; disabled?: boolean }[] {
  const out: { value: string; label: string; hint?: string; disabled?: boolean }[] = [...(spec.options ?? [])]
  for (const f of files) out.push({ value: f, label: modelLabel(f), hint: 'upscale model' })
  if (!files.length) out.push({ value: '__add', label: 'Upscale models (ESRGAN, SwinIR…)', hint: 'add them to the upscale_models folder', disabled: true })
  if (typeof value === 'string' && value && !out.some((o) => o.value === value)) out.push({ value, label: modelLabel(value), hint: 'not found on this PC' })
  return out
}

// ─── Music ───────────────────────────────────────────────────────────────────

const STYLE_TAGS: Record<string, string[]> = {
  Genre: ['pop', 'rock', 'hip-hop', 'R&B', 'electronic', 'synthwave', 'lo-fi', 'jazz', 'folk', 'country', 'metal', 'orchestral', 'cinematic', 'ambient', 'k-pop'],
  Mood: ['uplifting', 'melancholic', 'dark', 'epic', 'dreamy', 'energetic', 'romantic', 'tense', 'playful', 'nostalgic'],
  Vocals: ['female vocals', 'male vocals', 'duet', 'choir', 'whispered vocals', 'raspy vocals', 'instrumental'],
  Sound: ['piano', 'acoustic guitar', 'electric guitar', 'strings', 'brass', '808 bass', 'synth pads', 'war drums', 'polished production'],
  Tempo: ['70 BPM', '90 BPM', '110 BPM', '128 BPM', '150 BPM']
}

const tokens = (text: string): string[] =>
  text
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)

/** Clickable genre / mood / vocal / tempo tags that add to (or remove from) a comma-separated style prompt. */
export function StyleTags({ value, onChange }: { value: string; onChange: (v: string) => void }): React.JSX.Element {
  const [group, setGroup] = useState('Genre')
  const current = tokens(value).map((t) => t.toLowerCase())
  const toggle = (tag: string): void => {
    const list = tokens(value)
    const i = list.findIndex((t) => t.toLowerCase() === tag.toLowerCase())
    if (i >= 0) list.splice(i, 1)
    else list.push(tag)
    onChange(list.join(', '))
  }
  return (
    <div className="space-y-2">
      <Segmented
        size="sm"
        value={group}
        onChange={setGroup}
        items={Object.keys(STYLE_TAGS).map((g) => ({ value: g, label: g }))}
        className="max-md:flex max-md:w-full max-md:[&>button]:h-8 max-md:[&>button]:flex-1 max-md:[&>button]:justify-center max-md:[&>button]:px-1"
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={group} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -2 }} transition={{ duration: 0.18 }} className="flex flex-wrap gap-1 max-md:gap-1.5">
          {STYLE_TAGS[group].map((t) => {
            const on = current.includes(t.toLowerCase())
            return (
              <motion.button
                key={t}
                whileTap={{ scale: 0.94 }}
                onClick={() => toggle(t)}
                className={cn(
                  'inline-flex h-6.5 items-center gap-1 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors max-md:h-8 max-md:px-3',
                  on ? 'border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] text-fg' : 'border-line bg-white/[0.03] text-fg-2 hover:text-fg'
                )}
              >
                {on ? <Check className="size-3" /> : <Plus className="size-3 text-fg-3" />}
                {t}
              </motion.button>
            )
          })}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

const SECTIONS = ['[Intro]', '[Verse]', '[Pre-Chorus]', '[Chorus]', '[Bridge]', '[Outro]']

/** Lyrics editor with one-click section markers. */
function LyricsField({ label, help, value, onChange }: { label: string; help?: string; value: string; onChange: (v: unknown) => void }): React.JSX.Element {
  const add = (tag: string): void => {
    const cur = value.replace(/\s+$/, '')
    onChange(cur ? `${cur}\n\n${tag}\n` : `${tag}\n`)
  }
  return (
    <Field label={label} help={help}>
      <Textarea value={value} onChange={(e) => onChange(e.target.value)} minRows={6} maxRows={18} placeholder={'[Verse]\nFirst line of your song…\n\n[Chorus]\n…'} className="leading-relaxed" />
      <div className="flex flex-wrap gap-1 max-md:gap-1.5">
        {SECTIONS.map((t) => (
          <button key={t} onClick={() => add(t)} className="h-6 rounded-md border border-line bg-white/[0.03] px-2 font-mono text-[10.5px] text-fg-3 transition-colors hover:border-line-strong hover:text-fg max-md:h-8 max-md:rounded-lg max-md:px-2.5 max-md:text-[11px]">
            {t}
          </button>
        ))}
      </div>
    </Field>
  )
}
