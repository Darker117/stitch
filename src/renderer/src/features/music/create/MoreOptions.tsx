// More Options (Advanced): exclude styles, vocal gender, duration, Max Mode, weirdness, style influence, variety,
// "My Taste", plus tempo / key / time signature / language / variations / cover art. Options the chosen model
// can't honour are greyed out with the reason.
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Ban, RotateCcw } from 'lucide-react'
import type { MusicCreateInput } from '@shared/music'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { useCollection } from '@/stores/db'
import { Slider } from '@/components/ui/controls'
import { Select } from '@/components/ui/overlay'
import { ImageSettingsButton, ImageUseButton } from '@/components/image-settings'
import { mergeImageParams, type ImageParams } from '@/lib/image-settings'
import { MUSIC_MODELS } from '@shared/music'
import { useCreateDraft } from './draft'
import { Card, Choice, OptionRow, TickSlider, ToolButton } from './parts'
import { fmtTime } from '../components/Waveform'
import { offeredCaps, resolveModel, useMusicRecipes } from '../engine/models'
import { LANGUAGE_OPTIONS } from '../engine/llm'
import { KEYS, tasteWords } from '../engine/styles'

const OPTION_KEYS: (keyof MusicCreateInput)[] = ['excludeStyles', 'vocalGender', 'duration', 'maxMode', 'weirdness', 'styleInfluence', 'variety', 'personalize', 'bpm', 'key', 'timeSignature', 'language']

const varietyLabel = (v: number): string => (v < 35 ? 'Low' : v > 65 ? 'High' : 'Normal')

export function MoreOptionsCard(): React.JSX.Element {
  const draft = useCreateDraft((s) => s.draft)
  const set = useCreateDraft((s) => s.set)
  const recipes = useMusicRecipes()
  const songs = useCollection('songs')
  const [open, setOpen] = useState(true)
  const caps = draft.model === 'auto' ? offeredCaps('auto', recipes) : resolveModel(draft, recipes).model.caps
  const modelName = draft.model === 'auto' ? 'No installed model' : resolveModel(draft, recipes).model.label
  const no = (what: string): string => `${modelName} can’t ${what}.`
  const instrumental = !!draft.instrumental || (draft.mode === 'advanced' && !draft.lyrics?.trim())
  const liked = songs.some((s) => s.liked)
  const taste = liked ? tasteWords(songs, 3) : []
  const custom = draft.duration !== undefined
  const maxS = caps.maxSeconds || 240
  const changed = OPTION_KEYS.some((k) => draft[k] !== undefined)

  return (
    <Card
      title="More Options"
      open={open}
      onOpen={setOpen}
      actions={
        <ToolButton label="Reset options" disabled={!changed} onClick={() => set(Object.fromEntries(OPTION_KEYS.map((k) => [k, undefined])) as Partial<MusicCreateInput>)}>
          <RotateCcw />
        </ToolButton>
      }
    >
      <div className="space-y-2">
        <OptionRow
          label={<Ban className="size-3.5 text-fg-3" />}
          info="Styles to keep out. ACE-Step honours it with Max Mode on an SFT / base model (its turbo model ignores it); Stable Audio uses it for sounds."
          disabled={!caps.negative}
          reason={no('exclude styles')}
          className="[&>div:first-child]:gap-2"
        >
          <input
            value={draft.excludeStyles ?? ''}
            onChange={(e) => set({ excludeStyles: e.target.value || undefined })}
            placeholder="Exclude styles"
            className="h-8 w-full min-w-0 bg-transparent text-[12.5px] text-fg outline-none placeholder:text-fg-3"
          />
        </OptionRow>
        <OptionRow label="Vocal Gender" info="Who sings. Leave both off to let the style decide." disabled={instrumental || !caps.vocals} reason={instrumental ? 'Instrumental — no vocals.' : no('sing')}>
          <Choice value={draft.vocalGender} onChange={(v) => set({ vocalGender: v })} clearable options={[{ value: 'male', label: 'Male' }, { value: 'female', label: 'Female' }]} />
        </OptionRow>
        <OptionRow
          label="Duration"
          info={`Auto lets the lyrics decide the length. Up to ${fmtTime(maxS)} with this model.`}
          below={
            <AnimatePresence initial={false}>
              {custom && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
                  <div className="flex items-center gap-3 px-3 pb-3">
                    <Slider value={Math.min(draft.duration ?? 120, maxS)} min={10} max={maxS} step={5} onChange={(v) => set({ duration: v })} />
                    <span className="w-11 text-right text-[12px] font-semibold tabular-nums">{fmtTime(Math.min(draft.duration ?? 120, maxS))}</span>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          }
        >
          <Choice value={custom ? 'custom' : 'auto'} onChange={(v) => set({ duration: v === 'custom' ? Math.min(120, maxS) : undefined })} options={[{ value: 'custom', label: 'Custom' }, { value: 'auto', label: 'Auto' }]} />
        </OptionRow>
        <OptionRow label="Max Mode" info="Renders with more steps and the larger model where there is one: slower, cleaner and richer.">
          <Choice value={draft.maxMode ? 'on' : 'off'} onChange={(v) => set({ maxMode: v === 'on' || undefined })} options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} />
        </OptionRow>
        <OptionRow label="Weirdness" info="How far the model strays from the safe, expected take (sampling temperature).">
          <TickSlider label="Weirdness" value={draft.weirdness ?? 50} onChange={(v) => set({ weirdness: v })} />
        </OptionRow>
        <OptionRow label="Style Influence" info="How strictly it follows your style line (guidance).">
          <TickSlider label="Style Influence" value={draft.styleInfluence ?? 50} onChange={(v) => set({ styleInfluence: v })} />
        </OptionRow>
        <OptionRow label="Variety" info="How different the takes can be from each other (sampling breadth).">
          <TickSlider label="Variety" value={draft.variety ?? 50} onChange={(v) => set({ variety: v })} format={varietyLabel} />
        </OptionRow>
        <OptionRow
          label={
            <span className="flex items-center gap-1.5">
              Personalize <span className="font-normal text-fg-3">My Taste</span>
            </span>
          }
          info={taste.length ? `Leans on the styles of songs you liked: ${taste.join(', ')}.` : 'Leans on the styles of songs you liked.'}
          disabled={!liked}
          reason="Like a few songs first — then it knows your taste."
        >
          <Choice value={draft.personalize ? 'on' : 'off'} onChange={(v) => set({ personalize: v === 'on' || undefined })} options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} />
        </OptionRow>

        <div className="label-caps px-1 pt-2">Music</div>
        <div className="grid grid-cols-2 gap-2 max-md:grid-cols-1">
          <OptionRow label="BPM" disabled={!caps.bpm} reason={no('set the tempo')}>
            <BpmField value={draft.bpm} onChange={(bpm) => set({ bpm })} />
          </OptionRow>
          <OptionRow label="Key" disabled={!caps.key} reason={no('set the key')}>
            <Select size="sm" className="w-[118px]" align="end" value={draft.key ?? 'any'} onChange={(v) => set({ key: v === 'any' ? undefined : v })} options={[{ value: 'any', label: 'Any' }, ...KEYS.map((k) => ({ value: k, label: k }))]} />
          </OptionRow>
          <OptionRow label="Time" info="Time signature (beats per bar)." disabled={!caps.timeSignature} reason={no('set the time signature')}>
            <Choice
              size="sm"
              value={draft.timeSignature}
              clearable
              onChange={(v) => set({ timeSignature: v })}
              options={[
                { value: '3', label: '3/4' },
                { value: '4', label: '4/4' },
                { value: '6', label: '6/8' }
              ]}
            />
          </OptionRow>
          <OptionRow label="Language" disabled={!caps.language} reason={no('pick the language')}>
            <Select size="sm" className="w-[118px]" align="end" value={draft.language ?? 'auto'} onChange={(v) => set({ language: v === 'auto' ? undefined : v })} options={[{ value: 'auto', label: 'Auto' }, ...LANGUAGE_OPTIONS]} />
          </OptionRow>
        </div>
        <div className="space-y-2">
          {draft.model !== 'auto' && (
            <OptionRow label="Model settings" info="Every other setting of the model you picked: steps, guidance, sampler, shift, seed…">
              <ModelSettings draft={draft} set={set} />
            </OptionRow>
          )}
          <OptionRow label="Variations" info="Songs per Create — each with its own seed.">
            <Choice value={String(draft.count ?? 2) as '1' | '2' | '3' | '4'} onChange={(v) => set({ count: Number(v ?? 2) })} options={(['1', '2', '3', '4'] as const).map((n) => ({ value: n, label: n }))} />
          </OptionRow>
          <OptionRow label="Artwork" info="Paint artwork for each song with your image model.">
            <div className="flex items-center gap-1.5">
              {draft.coverArt !== false && <ImageUseButton use="artwork" title="Artwork model & settings" icon />}
              <Choice value={draft.coverArt === false ? 'off' : 'on'} onChange={(v) => set({ coverArt: v !== 'off' })} options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} />
            </div>
          </OptionRow>
        </div>
      </div>
    </Card>
  )
}

/** The picked model's own settings (only when one is picked: Auto chooses per song). */
function ModelSettings({ draft, set }: { draft: MusicCreateInput; set: (p: Partial<MusicCreateInput>) => void }): React.JSX.Element | null {
  const info = MUSIC_MODELS.find((m) => m.id === draft.model)
  if (!info) return null
  const id = info.id
  return (
    <ImageSettingsButton
      icon
      fixed
      kind="audio"
      title={`${info.label} settings`}
      recipeId={info.recipeId}
      onRecipe={() => undefined}
      params={(draft.settings?.[id] ?? {}) as ImageParams}
      onParams={(patch) => set({ settings: { ...draft.settings, [id]: mergeImageParams(draft.settings?.[id] as ImageParams | undefined, patch) } })}
      automatic={false}
      omit={MUSIC_OWN}
    />
  )
}

/** What Create sets itself (the song, its words, length, tempo, key, the source audio). */
const MUSIC_OWN = ['prompt', 'tags', 'lyrics', 'duration', 'bpm', 'key', 'timeSignature', 'language', 'instrumental', 'vocalGender', 'sourceAudio', 'sourceStrength', 'coverMode', 'repaintStart', 'repaintEnd', 'extendFrom', 'quality', 'negative', 'weirdness', 'styleInfluence', 'variety', 'soundType', 'soundCategory', 'referenceAudio']

/** "Auto" or a tempo (40–220). */
export function BpmField({ value, onChange }: { value: number | undefined; onChange: (v: number | undefined) => void }): React.JSX.Element {
  const [text, setText] = useState<string | null>(null)
  const auto = value === undefined
  return (
    <div className="flex items-center gap-1">
      <input
        inputMode="numeric"
        value={text ?? (auto ? '' : String(value))}
        placeholder="Auto"
        onFocus={() => setText(auto ? '' : String(value))}
        onChange={(e) => setText(e.target.value.replace(/[^\d]/g, '').slice(0, 3))}
        onBlur={() => {
          const n = Number(text)
          onChange(text && Number.isFinite(n) && n > 0 ? Math.max(40, Math.min(220, Math.round(n))) : undefined)
          setText(null)
        }}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        className={cn(
          'h-7.5 w-[64px] rounded-lg border border-line bg-white/[0.05] text-center text-[12px] font-semibold tabular-nums outline-none transition focus:border-[color-mix(in_oklab,var(--accent)_55%,transparent)] max-md:h-9',
          auto ? 'text-fg-2 placeholder:text-fg-2' : 'text-fg'
        )}
      />
    </div>
  )
}
