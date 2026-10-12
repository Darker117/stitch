// Lumetri Color, as in Premiere: Basic Correction (white balance, tone, saturation), Creative (looks, intensity, faded
// film, sharpen, vibrance, tints), Curves (switch), Color Wheels & Match, HSL Secondary, Vignette — every control the
// engine's `lumetri` effect on the selected clip. The first change applies Lumetri to a clip that has none. Looks
// from FilmCraft's Lumetri presets apply in one click; "Apply Match" matches the clip to the frame at the playhead.
import { useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Palette, Wand2 } from 'lucide-react'
import { toTicks, type FilmClip, type FilmParam } from '@shared/craft'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Switch } from '@/components/ui/controls'
import { Select } from '@/components/ui/overlay'
import { EmptyState } from '@/components/ui/misc'
import { Button } from '@/components/ui/button'
import { clock } from '../clock'
import { paramInfo, useEffectInfo, useEngineList } from './catalog'
import { ColorSwatch, ColorWheel, SliderRow, Twirl, toHex } from './controls'
import { film, primaryClip, useFilm } from './store'

type Gesture = 'begin' | 'merge' | undefined

/** Set a parameter of an effect on a clip, applying the effect first when the clip doesn't have it. */
export function setEffectParam(clip: FilmClip, effect: string, param: string, value: FilmParam['value'], gesture?: Gesture): void {
  const has = clip.effects.some((e) => e.effect === effect)
  const animated = clip.effects.find((e) => e.effect === effect)?.params[param]?.keyframes
  void film.run(
    [
      ...(has ? [] : [{ id: 'effects.apply', params: { clips: [clip.id], effect } }]),
      { id: 'effects.setParam', params: { clip: clip.id, effect, param, value, ...(animated ? { time: toTicks(clock.time), keyframe: true } : {}), ...(gesture === 'begin' && has ? { begin: true } : gesture === 'merge' && has ? { merge: true } : {}) } }
    ],
    { quiet: true }
  )
}

export function LumetriPanel(): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const selection = useFilm((s) => s.selection)
  useEffectInfo('lumetri')
  const picked = primaryClip(doc, selection)
  const clip = picked?.track.kind === 'video' ? picked.clip : undefined
  if (!clip)
    return (
      <div className="grid flex-1 place-items-center p-4">
        <EmptyState icon={<Palette />} title="Select a clip to grade" body="Lumetri Color works on the selected picture clip." />
      </div>
    )
  return <LumetriFor clip={clip} />
}

function LumetriFor({ clip }: { clip: FilmClip }): React.JSX.Element {
  const fx = clip.effects.find((e) => e.effect === 'lumetri')
  const get = (p: string): FilmParam['value'] => fx?.params[p]?.value ?? paramInfo('lumetri', p)?.default ?? 0
  const num = (p: string): number => Number(get(p)) || 0
  const set = (p: string, v: FilmParam['value'], g?: Gesture): void => setEffectParam(clip, 'lumetri', p, v, g)
  const looks = useEngineList<{ folders: string[]; presets: { name: string; folder: string; description?: string }[] }>('lumetri.presets')
  const slider = (p: string, label?: string, opts: { step?: number; decimals?: number } = {}): ReactNode => {
    const info = paramInfo('lumetri', p)
    const min = info?.min ?? -100
    const max = info?.max ?? 100
    return (
      <SliderRow
        key={p}
        label={label ?? info?.label ?? p}
        value={num(p)}
        min={min}
        max={max}
        step={opts.step ?? (max - min <= 10 ? 0.01 : 0.1)}
        decimals={opts.decimals ?? (max - min <= 10 ? 2 : 1)}
        defaultValue={typeof info?.default === 'number' ? info.default : 0}
        onChange={(v, first) => set(p, v, first ? 'begin' : 'merge')}
        onCommit={(v) => set(p, v)}
      />
    )
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-6">
      <div className="flex h-8 items-center gap-2 border-b border-line px-2.5 text-[11px]">
        <span className="text-fg-3">Lumetri ·</span>
        <span className="truncate font-medium text-fg-2">{clip.name}</span>
        <div className="flex-1" />
        {!fx && <span className="text-fg-3">Not applied yet</span>}
      </div>
      <Group title="Basic Correction" on={!!get('basic_on')} onToggle={(v) => set('basic_on', v)} defaultOpen>
        <SubLabel>White Balance</SubLabel>
        {slider('temperature')}
        {slider('tint')}
        <SubLabel>Tone</SubLabel>
        {slider('exposure', 'Exposure', { step: 0.01, decimals: 2 })}
        {slider('contrast')}
        {slider('highlights')}
        {slider('shadows')}
        {slider('whites')}
        {slider('blacks')}
        {slider('saturation')}
        <div className="flex gap-2 pt-1.5">
          <Button size="sm" variant="secondary" icon={<Wand2 className="size-3.5" />} onClick={() => void film.run([{ id: 'lumetri.applyMatch', params: { clip: clip.id, referenceTime: toTicks(clock.time) } }])}>
            Auto (match playhead)
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void film.run([...['temperature', 'tint', 'exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks'].map((p) => ({ id: 'effects.resetParam', params: { clip: clip.id, effect: 'lumetri', param: p } })), { id: 'effects.setParam', params: { clip: clip.id, effect: 'lumetri', param: 'saturation', value: 100 } }], { quiet: true })}>
            Reset
          </Button>
        </div>
      </Group>
      <Group title="Creative" on={!!get('creative_on')} onToggle={(v) => set('creative_on', v)}>
        <SubLabel>Look</SubLabel>
        <Select
          size="sm"
          value={looks?.presets.some((p) => p.name === get('look_lut')) ? String(get('look_lut')) : '__none'}
          onChange={(v) => (v === '__none' ? set('look_lut', '') : void film.run([{ id: 'lumetri.applyPreset', params: { name: v, clips: [clip.id] } }]))}
          options={[{ value: '__none', label: 'None' }, ...(looks?.presets ?? []).map((p) => ({ value: p.name, label: p.name, hint: p.folder }))]}
          className="mb-1 w-full"
        />
        {slider('look_intensity', 'Intensity')}
        <SubLabel>Adjustments</SubLabel>
        {slider('faded_film', 'Faded Film')}
        {slider('sharpen')}
        {slider('vibrance')}
        {slider('creative_sat', 'Saturation')}
        <div className="flex items-center justify-between py-1.5">
          <span className="text-[11.5px] text-fg-2">Shadow Tint</span>
          <ColorSwatch label="Shadow Tint" value={toHex(get('shadow_tint'))} onChange={(hex) => set('shadow_tint', hex)} />
        </div>
        <div className="flex items-center justify-between py-1.5">
          <span className="text-[11.5px] text-fg-2">Highlight Tint</span>
          <ColorSwatch label="Highlight Tint" value={toHex(get('highlight_tint'))} onChange={(hex) => set('highlight_tint', hex)} />
        </div>
      </Group>
      <Group title="Curves" on={!!get('curves_on')} onToggle={(v) => set('curves_on', v)}>
        <p className="py-1 text-[11.5px] leading-snug text-fg-3">RGB and Hue Saturation curves follow the look you choose; agents can set exact curve points.</p>
      </Group>
      <Group title="Color Wheels & Match" on={!!get('wheels_on')} onToggle={(v) => set('wheels_on', v)}>
        <div className="grid grid-cols-3 gap-1 py-2">
          {(['shadows', 'midtones', 'highlights'] as const).map((w) => (
            <div key={w} className="flex flex-col items-center gap-1">
              <ColorWheel
                size={78}
                label={w[0].toUpperCase() + w.slice(1)}
                value={Array.isArray(get(`wheel_${w}`)) ? (get(`wheel_${w}`) as number[]) : [0, 0]}
                onChange={(v, first) => set(`wheel_${w}`, v, first ? 'begin' : 'merge')}
                onCommit={(v) => set(`wheel_${w}`, v)}
              />
            </div>
          ))}
        </div>
        {slider('wheel_shadows_l', 'Shadows Lightness')}
        {slider('wheel_midtones_l', 'Midtones Lightness')}
        {slider('wheel_highlights_l', 'Highlights Lightness')}
      </Group>
      <Group title="HSL Secondary" on={!!get('hsl_on')} onToggle={(v) => set('hsl_on', v)}>
        <SubLabel>Key</SubLabel>
        {slider('hsl_hue', 'Hue', { step: 1, decimals: 0 })}
        {slider('hsl_hue_range', 'Hue Range', { step: 1, decimals: 0 })}
        {slider('hsl_sat_min', 'Saturation Min')}
        {slider('hsl_luma_min', 'Luma Min')}
        {slider('hsl_luma_max', 'Luma Max')}
        {slider('hsl_soft', 'Softness')}
        <SubLabel>Refine</SubLabel>
        {slider('hsl_denoise', 'Denoise')}
        {slider('hsl_blur', 'Blur')}
        <SubLabel>Correction</SubLabel>
        {slider('hsl_temp', 'Temperature')}
        {slider('hsl_tint', 'Tint')}
        {slider('hsl_sat', 'Saturation')}
        {slider('hsl_hue_shift', 'Hue Shift', { step: 1, decimals: 0 })}
      </Group>
      <Group title="Vignette" on={!!get('vignette_on')} onToggle={(v) => set('vignette_on', v)}>
        {slider('vignette_amount', 'Amount', { step: 0.01, decimals: 2 })}
        {slider('vignette_midpoint', 'Midpoint')}
        {slider('vignette_roundness', 'Roundness')}
        {slider('vignette_feather', 'Feather')}
      </Group>
    </div>
  )
}

const OPEN = new Map<string, boolean>()

export function Group({ title, on, onToggle, children, defaultOpen }: { title: string; on?: boolean; onToggle?: (v: boolean) => void; children: ReactNode; defaultOpen?: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(OPEN.get(title) ?? !!defaultOpen)
  return (
    <div className="border-b border-white/[0.05]">
      <Twirl
        open={open}
        onToggle={() => {
          OPEN.set(title, !open)
          setOpen(!open)
        }}
        right={onToggle && on !== undefined ? <Switch size="sm" checked={on} onChange={onToggle} /> : undefined}
      >
        <button className={cn('truncate text-[12px] font-semibold', on === false ? 'text-fg-3' : 'text-fg')} onClick={() => setOpen(!open)}>
          {title}
        </button>
      </Twirl>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }} className="overflow-hidden px-3 pb-2.5">
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

export function SubLabel({ children }: { children: ReactNode }): React.JSX.Element {
  return <div className="label-caps pt-2 pb-0.5 text-fg-3">{children}</div>
}
