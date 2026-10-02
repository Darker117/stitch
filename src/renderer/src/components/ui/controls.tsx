// Switch, slider, tabs, segmented controls, radio cards and checkboxes — the
// Deep Carbon look: milled wells, clay handles, accent that glows when lit.
import { useId, useRef, type InputHTMLAttributes, type ReactNode } from 'react'
import { motion } from 'motion/react'
import { Slider as RS, Switch as RSw } from 'radix-ui'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { LiquidPill, LiquidUnderline, useLiquidEdges } from './liquid'

/** The handle's travel: a quick glide with a touch of overshoot (the reference's cubic-bezier). */
const HANDLE = { duration: 0.3, ease: [0.175, 0.885, 0.32, 1.15] as const }

const holes = new Map<string, string>()

/** A switch track's mask: opaque, with a knob-shaped hole in its middle third (slid along with the knob). */
function holeOf(w: number, h: number): string {
  const key = `${w}x${h}`
  let url = holes.get(key)
  if (!url) {
    const r = h / 2
    const d = `M0 0H${w * 3}V${h}H0Z M${w + r} 0H${2 * w - r}A${r} ${r} 0 0 1 ${2 * w - r} ${h}H${w + r}A${r} ${r} 0 0 1 ${w + r} 0Z`
    url = `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${w * 3}' height='${h}'><path fill-rule='evenodd' d='${d}'/></svg>`)}")`
    holes.set(key, url)
  }
  return url
}

/**
 * On / off switch (the user's Uiverse "happy-warthog" reference): the knob is a pill as wide as the track with half of
 * it showing; pressing slides it to the middle so it fills the track, and letting go lands it on the other side. The
 * knob is dark clay like the buttons and see-through by the same rule (`--clay-alpha`), so the track — a milled well, or
 * while on the logo's holographic foil (`.holo-foil`) with the accent glow — is painted over it with a knob-shaped hole
 * that travels with it (`.sw-track`): what shows through the knob is what's behind the switch, never the foil. A
 * shadow-only twin of the knob on top casts its shadow onto the track.
 */
export function Switch({ checked, onChange, disabled, size = 'md' }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; size?: 'sm' | 'md' }): React.JSX.Element {
  const w = size === 'md' ? 44 : 34
  const h = size === 'md' ? 24 : 19
  const off = w / 2
  return (
    <RSw.Root
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      className={cn(
        'group relative flex shrink-0 items-center overflow-hidden rounded-full transition-shadow duration-300 active:[--sw-x:0px] disabled:opacity-40',
        checked
          ? 'shadow-[0_0_14px_-3px_var(--glow),0_0_4px_-1px_var(--glow)] [--sw-x:var(--sw-off)]'
          : 'shadow-[0_1px_0_rgb(255_255_255/0.05)] [--sw-x:calc(var(--sw-off)*-1)]'
      )}
      style={{ width: w, height: h, ['--sw-off' as string]: `${off}px`, ['--sw-w' as string]: `${w}px`, ['--sw-hole' as string]: holeOf(w, h) }}
    >
      {/* clip-path, not just overflow: Chromium clips a backdrop filter (the see-through knob's frost) to the box, not its rounding */}
      <span className="absolute inset-0 rounded-full [clip-path:inset(0_round_9999px)]">
        <RSw.Thumb className="clay block size-full rounded-full transition-transform duration-300 ease-[ease] [transform:translateX(var(--sw-x))]" />
      </span>
      <span aria-hidden className="sw-track pointer-events-none absolute inset-0 rounded-full bg-[var(--milled)] shadow-[inset_0_0_10px_rgb(0_0_0/0.45),inset_0_1px_2px_rgb(0_0_0/0.35)]" />
      <span
        aria-hidden
        className={cn(
          'sw-track holo-foil pointer-events-none absolute inset-0 rounded-full shadow-[inset_0_0_8px_rgb(0_0_0/0.3)]',
          checked ? 'opacity-100' : 'opacity-0 [animation-play-state:paused]'
        )}
      />
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 rounded-full shadow-[0_3px_7px_-1px_rgb(0_0_0/0.5),0_1px_1.5px_rgb(0_0_0/0.32)] transition-transform duration-300 ease-[ease] [transform:translateX(var(--sw-x))]"
      />
    </RSw.Root>
  )
}

export function Slider({
  value,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  className,
  disabled
}: {
  value: number
  onChange: (v: number) => void
  min?: number
  max?: number
  step?: number
  className?: string
  disabled?: boolean
}): React.JSX.Element {
  return (
    <RS.Root
      value={[value]}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onValueChange={(v) => onChange(v[0])}
      className={cn('group/slider relative flex h-5 w-full touch-none items-center select-none data-[disabled]:opacity-45', className)}
    >
      {/* milled track, liquid accent fill that glows */}
      <RS.Track className="milled relative h-1.5 grow rounded-full">
        <RS.Range className="absolute h-full rounded-full bg-[image:var(--liquid)] shadow-[0_0_10px_-1px_var(--glow)]" />
      </RS.Track>
      {/* clay fader cap with a grip line that lights up while you handle it */}
      <RS.Thumb className="clay-btn grid h-[18px] w-3.5 place-items-center rounded-[5px] outline-none">
        <span className="h-2 w-[2px] rounded-full bg-black/55 shadow-[1px_0_0_rgb(255_255_255/0.09)] transition-[background-color,box-shadow] duration-200 group-focus-within/slider:bg-accent group-focus-within/slider:shadow-[0_0_6px_var(--glow)] group-hover/slider:bg-accent group-hover/slider:shadow-[0_0_6px_var(--glow)]" />
      </RS.Thumb>
    </RS.Root>
  )
}

/** Labelled slider row with value readout and reset, like AI Dungeon's settings. */
export function SliderField({
  label,
  help,
  value,
  onChange,
  min,
  max,
  step,
  defaultValue,
  format
}: {
  label: ReactNode
  help?: ReactNode
  value: number
  onChange: (v: number) => void
  min: number
  max: number
  step?: number
  defaultValue?: number
  format?: (v: number) => string
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2">
      <div>
        <div className="label-caps">{label}</div>
        {help && <div className="mt-1 text-[12px] font-medium text-fg-2">{help}</div>}
      </div>
      <div className="flex items-center justify-between text-[12.5px]">
        <span className="font-semibold tabular-nums">{format ? format(value) : value}</span>
        {defaultValue !== undefined && value !== defaultValue && (
          <button className="text-[11px] font-semibold tracking-wide text-accent uppercase hover:brightness-125" onClick={() => onChange(defaultValue)}>
            Reset ({format ? format(defaultValue) : defaultValue})
          </button>
        )}
      </div>
      <Slider value={value} onChange={onChange} min={min} max={max} step={step} />
    </div>
  )
}

export function SwitchRow({ label, help, checked, onChange, disabled }: { label: ReactNode; help?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }): React.JSX.Element {
  return (
    <label className={cn('flex cursor-default items-start justify-between gap-4', disabled && 'opacity-50')}>
      <div className="min-w-0">
        <div className="label-caps">{label}</div>
        {help && <div className="mt-1 text-[12px] leading-snug font-medium text-fg-2">{help}</div>}
      </div>
      <Switch checked={checked} onChange={onChange} disabled={disabled} />
    </label>
  )
}

export interface TabItem<T extends string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  count?: number
}

/**
 * Underlined tabs (Explore / My skills). The baseline swells into a lit mound under the active tab, which slides
 * along it like liquid (`./liquid`).
 */
export function Tabs<T extends string>({ value, onChange, items, className }: { value: T; onChange: (v: T) => void; items: TabItem<T>[]; className?: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const edges = useLiquidEdges(ref, value, 'x', [items.map((i) => `${i.value}:${i.count ?? ''}`).join()])
  return (
    <div ref={ref} role="tablist" className={cn('relative flex items-center gap-1', className)}>
      <LiquidUnderline edges={edges} />
      {items.map((it) => (
        <button
          key={it.value}
          role="tab"
          aria-selected={value === it.value}
          data-liquid={it.value}
          onClick={() => onChange(it.value)}
          className={cn('relative flex h-9 items-center gap-1.5 px-2.5 text-[13px] font-medium transition-colors duration-200', value === it.value ? 'text-fg' : 'text-fg-3 hover:text-fg-2')}
        >
          {it.icon && (
            <span className={cn('transition-[color,filter] duration-200 [&>svg]:size-3.5', value === it.value && 'text-accent drop-shadow-[0_0_5px_var(--glow-soft)]')}>{it.icon}</span>
          )}
          {it.label}
          {it.count !== undefined && <span className="text-[11px] text-fg-3 tabular-nums">{it.count}</span>}
        </button>
      ))}
    </div>
  )
}

/** Segmented control (PLOT / STORY CARDS / DETAILS): a milled rail with a raised clay segment whose label glows. */
export function Segmented<T extends string>({
  value,
  onChange,
  items,
  className,
  size = 'md',
  caps
}: {
  value: T
  onChange: (v: T) => void
  items: TabItem<T>[]
  className?: string
  size?: 'sm' | 'md'
  caps?: boolean
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const edges = useLiquidEdges(ref, value, 'x', [size, items.map((i) => `${i.value}:${i.count ?? ''}`).join()])
  return (
    <div ref={ref} role="tablist" className={cn('milled relative inline-flex items-center gap-1 rounded-xl p-1', className)}>
      {/* The raised segment travels like a drop between options (`./liquid`). */}
      <LiquidPill edges={edges} className="clay" round={8} lift />
      {items.map((it) => {
        const active = value === it.value
        return (
          <button
            key={it.value}
            role="tab"
            aria-selected={active}
            data-liquid={it.value}
            onClick={() => onChange(it.value)}
            className={cn(
              'relative flex items-center gap-1.5 rounded-lg font-semibold transition-[color,text-shadow] duration-200',
              size === 'md' ? 'h-7.5 px-3 text-[12px]' : 'h-6.5 px-2.5 text-[11.5px]',
              caps && 'tracking-wide uppercase',
              active ? 'glow-accent' : 'text-fg-3 hover:text-fg-2'
            )}
          >
            <span className="relative flex items-center gap-1.5 [&>svg]:size-3.5">
              {it.icon}
              {it.label}
              {it.count !== undefined && (
                <span className="ml-0.5 rounded-md bg-black/30 px-1.5 text-[10.5px] text-fg-2 tabular-nums shadow-[inset_0_1px_2px_rgb(0_0_0/0.45)] [text-shadow:none]">{it.count}</span>
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}

/** Radio-card list (Story / Multiple Choice / Character Creator). */
export function RadioCards<T extends string>({
  value,
  onChange,
  items
}: {
  value: T
  onChange: (v: T) => void
  items: { value: T; title: ReactNode; description?: ReactNode; icon?: ReactNode; group?: string }[]
}): React.JSX.Element {
  let lastGroup: string | undefined
  return (
    <div role="radiogroup" className="flex flex-col gap-2">
      {items.map((it) => {
        const header = it.group && it.group !== lastGroup ? it.group : null
        lastGroup = it.group
        const active = value === it.value
        return (
          <div key={it.value}>
            {header && <div className="label-caps mt-2 mb-2 first:mt-0">{header}</div>}
            <motion.button
              whileTap={{ scale: 0.99 }}
              onClick={() => onChange(it.value)}
              role="radio"
              aria-checked={active}
              data-on={active ? 'true' : undefined}
              className={cn(
                'clay-btn flex w-full items-center gap-4 rounded-xl px-4 py-3.5 text-left',
                active && 'outline-1 -outline-offset-1 outline-[color-mix(in_oklab,var(--accent)_42%,transparent)] outline-solid'
              )}
            >
              {it.icon && <span className={cn('transition-[color,filter] duration-200 [&>svg]:size-5', active ? 'text-accent drop-shadow-[0_0_6px_var(--glow-soft)]' : 'text-fg-2')}>{it.icon}</span>}
              <div className="min-w-0 flex-1">
                <div className="font-serif text-[16px] font-semibold">{it.title}</div>
                {it.description && <div className="mt-0.5 text-[12px] font-medium text-fg-2">{it.description}</div>}
              </div>
              <span className="milled grid size-5.5 shrink-0 place-items-center rounded-full">
                <motion.span
                  className="size-2 rounded-full bg-[image:var(--orb)] shadow-[0_0_8px_var(--glow)]"
                  initial={false}
                  animate={{ opacity: active ? 1 : 0, scale: active ? 1 : 0.3 }}
                  transition={HANDLE}
                />
              </span>
            </motion.button>
          </div>
        )
      })}
    </div>
  )
}

/** Clay checkbox: a milled cell with a glowing accent check (styles.css `clay-check`). */
export function Checkbox({
  checked,
  onChange,
  className,
  label,
  ...rest
}: { checked: boolean; onChange: (v: boolean) => void; className?: string; label?: string } & Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'checked' | 'onChange'>): React.JSX.Element {
  return <input type="checkbox" aria-label={label} className={cn('clay-check', className)} checked={checked} onChange={(e) => onChange(e.target.checked)} {...rest} />
}

/** Clay radio: a milled well with a glowing accent orb. */
export function Radio({
  checked,
  onChange,
  className,
  label,
  ...rest
}: { checked: boolean; onChange: () => void; className?: string; label?: string } & Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'checked' | 'onChange'>): React.JSX.Element {
  return <input type="radio" aria-label={label} className={cn('clay-check', className)} checked={checked} onChange={() => onChange()} {...rest} />
}
