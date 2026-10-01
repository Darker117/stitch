// The effects rack (bottom panel while "Plugins" is on) and the "Add a track plugin" browser.
// A rack is a track's (or the Main bus's) chain in order: a MIDI track's instrument first, then each effect
// as a card with power, drag-to-reorder, collapse, a menu, its live visual and knobs.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, Reorder, useDragControls, type DragControls } from 'motion/react'
import { AudioWaveform, BookOpen, ChevronsLeftRight, ChevronsRightLeft, Copy, FolderOpen, GripVertical, MoreHorizontal, Pencil, Play, Plus, Power, RotateCcw, Search, Sparkles, Trash2, X } from 'lucide-react'
import type { DawEffect, DawInstrument, DawPlugin, DawTrack } from '@shared/music'
import { cn } from '@/lib/utils'
import { LiquidGroup } from '@/components/ui/liquid'
import { pop, spring, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { db, useCollection, useDoc } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { Button, IconButton } from '@/components/ui/button'
import { Dialog, Menu, MenuItem, MenuSeparator, Popover } from '@/components/ui/overlay'
import { SearchField } from '@/components/ui/input'
import { EmptyState } from '@/components/ui/misc'
import { AssetPicker } from '@/components/media'
import type { FxDef, FxParamSpec, FxTarget } from '../contract'
import { dawEngine } from '../engine'
import { useDaw } from '../store'
import { defaultsOf, num, str, type FxInstanceX, type FxParams, type FxValue } from './dsp'
import { EQ_BANDS } from './effects/tone'
import { GM_DRUMS } from './instruments'
import { CreatePluginDialog } from './CreatePlugin'
import { pluginDef } from './plugins'
import { BUILTIN_FX, fxRegistry, instruments } from './registry'
import { Knob, MiniSelect, Pills, Toggle, FxCanvas, colors, curve, grid, alpha } from './ui'
import { FxVisual, PluginGraph } from './visuals'

// ─── Helpers ─────────────────────────────────────────────────────────────────

function effectsOf(target: FxTarget | undefined): DawEffect[] | undefined {
  const p = useDaw.getState().project
  if (!p || !target) return undefined
  return target === 'master' ? p.master.effects : p.tracks.find((t) => t.id === target)?.effects
}

/** The live instance of an effect (re-read as the engine rebuilds it). */
function useInstance(target: FxTarget, id: string): FxInstanceX | undefined {
  const read = (): FxInstanceX | undefined => {
    try {
      return dawEngine().effect(target, id) as FxInstanceX | undefined
    } catch {
      return undefined
    }
  }
  const [inst, setInst] = useState(read)
  useEffect(() => {
    const t = setInterval(() => setInst((prev) => (read() === prev ? prev : read())), 400)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, id])
  return inst
}

const COLLAPSED_KEY = 'stitch.daw.rack.collapsed'
function readCollapsed(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '{}') as Record<string, boolean>
  } catch {
    return {}
  }
}
function useCollapsed(id: string): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(() => !!readCollapsed()[id])
  return [
    v,
    (next) => {
      setV(next)
      try {
        const all = readCollapsed()
        if (next) all[id] = true
        else delete all[id]
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(all))
      } catch {
        /* per-machine nicety only */
      }
    }
  ]
}

/** Which params a card shows as knobs / small controls right now (some depend on others). */
function visibleParams(def: FxDef, p: FxParams, band: number): { knobs: FxParamSpec[]; controls: FxParamSpec[] } {
  let specs = def.params
  switch (def.id) {
    case 'eq':
      specs = specs.filter((s) => s.key === 'output' || (s.key.startsWith(`b${band}`) && s.key !== `b${band}on`))
      break
    case 'delay':
      specs = specs.filter((s) => !(s.key === 'time' && p.mode === 'tempo') && !(s.key === 'division' && p.mode !== 'tempo'))
      break
    case 'filter':
      specs = specs.filter((s) => !(s.key === 'lfoRate' && str(p.lfoSync, 'off') !== 'off'))
      break
    case 'flanger':
    case 'phaser':
    case 'tremolo':
      specs = specs.filter((s) => !(s.key === 'rate' && str(p.sync, 'off') !== 'off'))
      break
    case 'convolution':
      specs = specs.filter((s) => s.key !== 'ir')
      break
  }
  return { knobs: specs.filter((s) => s.type === 'number'), controls: specs.filter((s) => s.type !== 'number') }
}

function cardWidth(type: string, compact: boolean): number {
  if (compact) return type === 'eq' ? 330 : 296
  if (type === 'eq') return 440
  if (type === 'compressor' || type === 'filter' || type === 'delay') return 376
  return 336
}

/** Selects, switches — small controls above the knobs. */
function Controls({ specs, params, set }: { specs: FxParamSpec[]; params: FxParams; set: (k: string, v: FxValue) => void }): React.JSX.Element | null {
  if (!specs.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {specs.map((s) => {
        if (s.type === 'bool') return <Toggle key={s.key} label={s.label} value={params[s.key] === true} onChange={(v) => set(s.key, v)} />
        const opts = s.options ?? []
        const long = opts.length > 6 || opts.reduce((n, o) => n + o.label.length, 0) > 34
        return long ? (
          <MiniSelect key={s.key} label={s.label} value={String(params[s.key] ?? s.default)} options={opts} onChange={(v) => set(s.key, v)} />
        ) : (
          <Pills key={s.key} value={String(params[s.key] ?? s.default)} options={opts} onChange={(v) => set(s.key, v)} />
        )
      })}
    </div>
  )
}

function KnobGrid({ specs, params, set, size = 32 }: { specs: FxParamSpec[]; params: FxParams; set: (k: string, v: FxValue) => void; size?: number }): React.JSX.Element {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(54px,1fr))] gap-x-1 gap-y-2">
      {specs.map((s) => (
        <Knob key={s.key} spec={s} value={num(params[s.key], num(s.default, 0))} onChange={(v) => set(s.key, v)} size={size} />
      ))}
    </div>
  )
}

/** Gain reduction readout for dynamics cards. */
function GrReadout({ inst }: { inst?: FxInstanceX }): React.JSX.Element | null {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!inst?.meter) return
    let raf = 0
    const tick = (): void => {
      const gr = inst.meter?.() ?? 0
      if (ref.current) ref.current.textContent = gr < -0.05 ? `${gr.toFixed(1)} dB` : '0.0 dB'
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [inst])
  if (!inst?.meter) return null
  return <span ref={ref} title="Gain reduction" className="rounded-md bg-white/[0.05] px-1.5 font-mono text-[9.5px] text-fg-3 tabular-nums" />
}

// ─── Effect card ─────────────────────────────────────────────────────────────

function EffectCard({ target, effect, index, controls, onEditPlugin }: { target: FxTarget; effect: DawEffect; index: number; controls: DragControls; onEditPlugin: (p: DawPlugin) => void }): React.JSX.Element {
  const compact = useCompact()
  const def = fxRegistry.get(effect.type)
  const plugin = useDoc('dawPlugins', effect.type.startsWith('plugin:') ? effect.type.slice(7) : undefined)
  const inst = useInstance(target, effect.id)
  const [collapsed, setCollapsed] = useCollapsed(effect.id)
  const [band, setBand] = useState(3)
  const [renaming, setRenaming] = useState(false)
  const [picker, setPicker] = useState(false)
  const params = useMemo(() => ({ ...(def ? defaultsOf(def.params) : {}), ...effect.params }), [def, effect.params])
  const set = (k: string, v: FxValue): void => useDaw.getState().setEffectParam(target, effect.id, k, v)
  const name = effect.name || def?.name || 'Effect'
  const width = cardWidth(effect.type, compact)
  const irId = str(params.ir, '').startsWith('asset:') ? str(params.ir, '').slice(6) : undefined
  const irAsset = useDoc('assets', irId)

  if (!def)
    return (
      <div className="glass hairline flex h-full w-[220px] shrink-0 flex-col items-center justify-center gap-2 rounded-2xl p-4 text-center text-[12px] text-fg-3">
        This effect isn’t available.
        <Button size="xs" variant="ghost" icon={<Trash2 className="size-3" />} onClick={() => useDaw.getState().removeEffect(target, effect.id)}>
          Remove
        </Button>
      </div>
    )

  const { knobs, controls: small } = visibleParams(def, params, band)
  return (
    <motion.div
      layout="position"
      transition={spring}
      className={cn('glass hairline flex h-full shrink-0 flex-col overflow-hidden rounded-2xl transition-opacity duration-300', !effect.on && 'opacity-55')}
      style={{ width: collapsed ? 44 : width }}
    >
      {collapsed ? (
        <div className="flex h-full flex-col items-center gap-2 py-2">
          <button onPointerDown={(e) => controls.start(e)} className="cursor-grab touch-none text-fg-3 hover:text-fg active:cursor-grabbing" aria-label="Drag to reorder">
            <GripVertical className="size-3.5" />
          </button>
          <PowerButton on={effect.on} onClick={() => useDaw.getState().setEffect(target, effect.id, { on: !effect.on })} />
          <button onClick={() => setCollapsed(false)} className="flex min-h-0 flex-1 items-center" title="Expand">
            <span className="text-[11.5px] font-semibold whitespace-nowrap text-fg-2 [writing-mode:vertical-rl] rotate-180">{name}</span>
          </button>
          <IconButton size="xs" label="Expand" onClick={() => setCollapsed(false)}>
            <ChevronsLeftRight className="size-3" />
          </IconButton>
        </div>
      ) : (
        <>
          <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line pr-1.5 pl-1">
            <button onPointerDown={(e) => controls.start(e)} className="grid h-7 w-4 cursor-grab touch-none place-items-center text-fg-3 hover:text-fg active:cursor-grabbing" aria-label="Drag to reorder">
              <GripVertical className="size-3.5" />
            </button>
            <PowerButton on={effect.on} onClick={() => useDaw.getState().setEffect(target, effect.id, { on: !effect.on })} />
            {renaming ? (
              <input
                autoFocus
                defaultValue={name}
                className="h-6 min-w-0 flex-1 rounded-md border border-line-strong bg-white/[0.05] px-1.5 text-[12px] font-semibold outline-none"
                onBlur={(e) => {
                  const v = e.target.value.trim()
                  useDaw.getState().setEffect(target, effect.id, { name: v && v !== def.name ? v : undefined })
                  setRenaming(false)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                  if (e.key === 'Escape') setRenaming(false)
                }}
              />
            ) : (
              <span data-learn={`fx:${effect.type}`} onDoubleClick={() => setRenaming(true)} className="min-w-0 flex-1 truncate text-[12.5px] font-semibold tracking-tight">
                {name}
                <span className="ml-1.5 text-[10px] font-medium text-fg-3">{index + 1}</span>
              </span>
            )}
            <GrReadout inst={inst} />
            <IconButton size="xs" label="Collapse" onClick={() => setCollapsed(true)}>
              <ChevronsRightLeft className="size-3" />
            </IconButton>
            <Menu
              align="end"
              trigger={
                <IconButton size="xs" label="More">
                  <MoreHorizontal className="size-3.5" />
                </IconButton>
              }
            >
              <MenuItem icon={<Pencil />} onSelect={() => setRenaming(true)}>
                Rename
              </MenuItem>
              {plugin && (
                <MenuItem icon={<Sparkles />} onSelect={() => onEditPlugin(plugin)}>
                  Edit plugin…
                </MenuItem>
              )}
              <MenuItem icon={<Copy />} onSelect={() => useDaw.getState().addEffect(target, effect.type, { ...effect.params }, index + 1)}>
                Duplicate
              </MenuItem>
              <MenuItem icon={<RotateCcw />} onSelect={() => useDaw.getState().setEffect(target, effect.id, { params: defaultsOf(def.params) })}>
                Reset to defaults
              </MenuItem>
              <MenuSeparator />
              <MenuItem icon={<Trash2 />} danger onSelect={() => useDaw.getState().removeEffect(target, effect.id)}>
                Remove
              </MenuItem>
            </Menu>
          </div>
          <div className="flex min-h-0 flex-1 gap-2.5 overflow-y-auto p-2.5 max-md:flex-col">
            <div className={cn('flex shrink-0 flex-col gap-1.5', effect.type === 'eq' ? 'w-[250px] max-md:w-full' : 'w-[150px] max-md:w-full')}>
              <FxVisual
                type={effect.type}
                params={params}
                instance={inst}
                plugin={plugin}
                onParam={set}
                band={band}
                onBand={setBand}
                className={cn('min-h-[92px] flex-1', effect.type === 'eq' && 'min-h-[118px]')}
              />
              {effect.type === 'eq' && (
                <div className="flex items-center gap-1">
                  {EQ_BANDS.map((b, i) => {
                    const n = i + 1
                    const on = params[`b${n}on`] === true
                    return (
                      <button
                        key={n}
                        onClick={() => setBand(n)}
                        onDoubleClick={() => set(`b${n}on`, !on)}
                        title={`Band ${n} — double-click to turn ${on ? 'off' : 'on'}`}
                        className={cn(
                          'relative grid h-5.5 flex-1 place-items-center rounded-md text-[10px] font-bold transition-colors',
                          band === n ? 'text-accent-fg' : on ? 'bg-white/[0.07] text-fg-2 hover:text-fg' : 'text-fg-3 hover:bg-white/[0.05]'
                        )}
                      >
                        {band === n && <motion.span layoutId={`eq-band-${effect.id}`} className="absolute inset-0 rounded-md bg-accent" transition={spring} />}
                        <span className="relative">{n}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              {effect.type === 'eq' && <Toggle label={`Band ${band} on`} value={params[`b${band}on`] === true} onChange={(v) => set(`b${band}on`, v)} />}
              {effect.type === 'convolution' && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Pills value={str(params.ir, 'hall').startsWith('asset:') ? '' : str(params.ir, 'hall')} options={def.params.find((p) => p.key === 'ir')?.options ?? []} onChange={(v) => set('ir', v)} />
                  {str(params.ir, '').startsWith('asset:') ? (
                    <span className="inline-flex h-5.5 max-w-[150px] items-center gap-1 rounded-md border border-[color-mix(in_oklab,var(--accent)_50%,transparent)] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] px-1.5 text-[10px] font-semibold">
                      <AudioWaveform className="size-3 shrink-0" />
                      <span className="truncate">{irAsset?.name ?? 'Custom IR'}</span>
                      <button onClick={() => set('ir', 'hall')} className="text-fg-3 hover:text-fg" aria-label="Back to a built-in space">
                        <X className="size-3" />
                      </button>
                    </span>
                  ) : (
                    <button onClick={() => setPicker(true)} className="inline-flex h-5.5 items-center gap-1 rounded-md border border-line px-1.5 text-[10px] font-semibold text-fg-2 hover:border-line-strong hover:text-fg">
                      <FolderOpen className="size-3" /> Load IR…
                    </button>
                  )}
                </div>
              )}
              <Controls specs={small} params={params} set={set} />
              <KnobGrid specs={knobs} params={params} set={set} />
            </div>
          </div>
        </>
      )}
      {effect.type === 'convolution' && (
        <AssetPicker open={picker} onClose={() => setPicker(false)} kinds={['audio']} title="Choose an impulse response" onPick={(a) => a[0] && set('ir', `asset:${a[0].id}`)} />
      )}
    </motion.div>
  )
}

function PowerButton({ on, onClick }: { on: boolean; onClick: () => void }): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.88 }}
      onClick={onClick}
      aria-label={on ? 'Turn off' : 'Turn on'}
      title={on ? 'On — click to bypass' : 'Off — click to turn on'}
      className={cn(
        'grid size-6 shrink-0 place-items-center rounded-full border transition-[background,border-color,color] duration-200',
        on ? 'border-transparent bg-grad text-white shadow-[0_0_12px_-2px_color-mix(in_oklab,var(--accent)_70%,transparent)]' : 'border-line-strong text-fg-3 hover:text-fg'
      )}
    >
      <Power className="size-3" strokeWidth={2.5} />
    </motion.button>
  )
}

function ReorderCard({ target, effect, index, onCommit, onEditPlugin }: { target: FxTarget; effect: DawEffect; index: number; onCommit: () => void; onEditPlugin: (p: DawPlugin) => void }): React.JSX.Element {
  const controls = useDragControls()
  return (
    <Reorder.Item value={effect.id} dragListener={false} dragControls={controls} onDragEnd={onCommit} className="h-full shrink-0" whileDrag={{ scale: 1.02, zIndex: 20 }} transition={spring}>
      <EffectCard target={target} effect={effect} index={index} controls={controls} onEditPlugin={onEditPlugin} />
    </Reorder.Item>
  )
}

// ─── Instrument card (MIDI tracks) ───────────────────────────────────────────

const PADS: [number, string][] = [
  [36, 'Kick'],
  [38, 'Snare'],
  [39, 'Clap'],
  [42, 'Hat'],
  [46, 'Open'],
  [45, 'Tom'],
  [49, 'Crash'],
  [51, 'Ride']
]

function InstrumentCard({ track }: { track: DawTrack }): React.JSX.Element {
  const compact = useCompact()
  const inst: DawInstrument = track.instrument ?? { type: 'synth', params: instruments.defaults('synth') }
  const def = instruments.get(inst.type) ?? instruments.list()[0]
  const params = { ...defaultsOf(def.params), ...inst.params }
  const [picker, setPicker] = useState(false)
  const sample = useDoc('assets', inst.sampleAssetId)
  const change = (fn: (i: DawInstrument) => DawInstrument, label?: string): void =>
    useDaw.getState().update((d) => {
      const t = d.tracks.find((x) => x.id === track.id)
      if (t) t.instrument = fn(t.instrument ?? inst)
    }, label)
  const set = (k: string, v: FxValue): void => change((i) => ({ ...i, params: { ...i.params, [k]: v } }), `inst:${track.id}:${k}`)
  const preview = (pitch: number): void => {
    try {
      dawEngine().previewNote(track.id, pitch, 0.85, 0.6)
    } catch {
      /* engine not ready */
    }
  }
  const knobs = def.params.filter((s) => s.type === 'number' && !(inst.type === 'sampler' && (s.key === 'loopStart' || s.key === 'loopEnd') && params.loop !== true))
  const small = def.params.filter((s) => s.type !== 'number')
  return (
    <div className="glass hairline flex h-full shrink-0 flex-col overflow-hidden rounded-2xl" style={{ width: compact ? 300 : 420 }} data-learn={`inst:${inst.type}`}>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-2.5">
        <span className="size-2 rounded-full" style={{ background: track.color }} />
        <span className="text-[12.5px] font-semibold tracking-tight">{def.name}</span>
        <span className="label-caps ml-auto">Instrument</span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
        <Pills
          value={inst.type}
          options={instruments.list().map((d) => ({ value: d.id, label: d.name }))}
          onChange={(type) => change(() => ({ type, params: instruments.defaults(type), sampleAssetId: inst.sampleAssetId }), 'Instrument')}
        />
        <div className="flex gap-2.5 max-md:flex-col">
          <div className="w-[150px] shrink-0 max-md:w-full">
            {inst.type === 'drums' ? (
              <div className="grid grid-cols-4 gap-1">
                {PADS.map(([pitch, label]) => (
                  <motion.button
                    key={pitch}
                    whileTap={{ scale: 0.9 }}
                    onPointerDown={() => preview(pitch)}
                    title={`${GM_DRUMS[pitch]} · note ${pitch}`}
                    className="grid h-8 place-items-center rounded-lg border border-line bg-white/[0.04] text-[9.5px] font-semibold text-fg-2 transition-colors hover:bg-[color-mix(in_oklab,var(--accent)_18%,transparent)] hover:text-fg"
                  >
                    {label}
                  </motion.button>
                ))}
              </div>
            ) : inst.type === 'sampler' ? (
              <div className="flex flex-col gap-1.5">
                <SampleWave assetId={inst.sampleAssetId} params={params} />
                <div className="flex items-center gap-1">
                  <button onClick={() => setPicker(true)} className="inline-flex h-6 min-w-0 flex-1 items-center gap-1 rounded-md border border-line px-1.5 text-[10.5px] font-semibold text-fg-2 hover:border-line-strong hover:text-fg">
                    <FolderOpen className="size-3 shrink-0" />
                    <span className="truncate">{sample?.name ?? 'Choose a sample…'}</span>
                  </button>
                  <IconButton size="xs" label="Play the root note" onClick={() => preview(num(params.root, 60))}>
                    <Play className="size-3" />
                  </IconButton>
                </div>
              </div>
            ) : (
              <EnvelopeView params={params} onPlay={() => preview(inst.type === 'bass' ? 36 : 60)} />
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Controls specs={small} params={params} set={set} />
            <KnobGrid specs={knobs} params={params} set={set} size={30} />
          </div>
        </div>
      </div>
      <AssetPicker
        open={picker}
        onClose={() => setPicker(false)}
        kinds={['audio']}
        title="Choose a sample"
        onPick={(a) => a[0] && change((i) => ({ ...i, sampleAssetId: a[0].id }), 'Sample')}
      />
    </div>
  )
}

function EnvelopeView({ params, onPlay }: { params: FxParams; onPlay: () => void }): React.JSX.Element {
  const a = num(params.attack, 5)
  const d = num(params.decay, 300)
  const s = num(params.sustain, 70) / 100
  const r = num(params.release, 250)
  const decayOnly = params.decay !== undefined && params.attack === undefined
  return (
    <FxCanvas
      className="h-[92px] cursor-pointer rounded-xl bg-black/25"
      deps={[a, d, s, r, decayOnly]}
      onPointerDown={onPlay}
      title="Click to play"
      draw={(g, w, h) => {
        grid(g, w, h, 4, 3)
        if (decayOnly || params.attack === undefined) {
          const dec = num(params.decay, 3.5)
          const pts: [number, number][] = []
          for (let i = 0; i <= 80; i++) pts.push([(i / 80) * w, 8 + (h - 16) * (1 - Math.exp((-i / 80) * (8 / Math.max(0.3, dec))))])
          curve(g, pts, w, h, { fill: true })
          return
        }
        const total = a + d + r + 400
        const X = (t: number): number => 4 + (t / total) * (w - 8)
        const top = 8
        const pts: [number, number][] = [
          [X(0), h - 4],
          [X(a), top],
          [X(a + d), top + (1 - s) * (h - top - 4)],
          [X(a + d + 400), top + (1 - s) * (h - top - 4)],
          [X(total), h - 4]
        ]
        curve(g, pts, w, h, { fill: true })
        g.fillStyle = alpha(colors().fg, 0.8)
        for (const [x, y] of pts.slice(1, 4)) {
          g.beginPath()
          g.arc(x, y, 2.5, 0, Math.PI * 2)
          g.fill()
        }
      }}
    />
  )
}

function SampleWave({ assetId, params }: { assetId?: string; params: FxParams }): React.JSX.Element {
  const [peaks, setPeaks] = useState<Float32Array | null>(null)
  useEffect(() => {
    setPeaks(null)
    if (!assetId) return
    let live = true
    dawEngine()
      .peaks(assetId, 120)
      .then((p) => live && setPeaks(p))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [assetId])
  return (
    <FxCanvas
      className="h-[68px] rounded-xl bg-black/25"
      deps={[peaks, params.start, params.loop, params.loopStart, params.loopEnd]}
      draw={(g, w, h) => {
        const c = colors()
        grid(g, w, h, 4, 2)
        if (!peaks?.length) {
          g.font = '600 10px Inter Variable, system-ui'
          g.fillStyle = c.fg3
          g.textAlign = 'center'
          g.fillText('No sample yet', w / 2, h / 2 + 3)
          return
        }
        const bw = w / peaks.length
        for (let i = 0; i < peaks.length; i++) {
          const v = peaks[i] * (h / 2 - 4)
          g.fillStyle = alpha(c.accent, 0.75)
          g.fillRect(i * bw, h / 2 - v, Math.max(1, bw - 0.6), v * 2)
        }
        const x = (num(params.start, 0) / 100) * w
        g.fillStyle = c.fg
        g.fillRect(x, 0, 1.5, h)
        if (params.loop === true) {
          g.fillStyle = alpha(c.accent2, 0.22)
          const a = (num(params.loopStart, 10) / 100) * w
          const b = (num(params.loopEnd, 90) / 100) * w
          g.fillRect(a, 0, b - a, h)
        }
      }}
    />
  )
}

// ─── The rack ────────────────────────────────────────────────────────────────

/** The effects rack of a track or the master (bottom panel while "Plugins" is on). */
export function EffectsRack({ target }: { target: FxTarget | undefined }): React.JSX.Element {
  const project = useDaw((s) => s.project)
  const track = target && target !== 'master' ? project?.tracks.find((t) => t.id === target) : undefined
  const effects = useMemo(() => (target === 'master' ? project?.master.effects : track?.effects) ?? [], [target, project?.master.effects, track?.effects])
  const [order, setOrder] = useState(() => effects.map((e) => e.id))
  const dragging = useRef(false)
  const [browser, setBrowser] = useState(false)
  const [editing, setEditing] = useState<DawPlugin | null>(null)
  useEffect(() => {
    if (!dragging.current) setOrder(effects.map((e) => e.id))
  }, [effects])

  if (!project || !target || (target !== 'master' && !track))
    return <EmptyState className="h-full py-6" icon={<AudioWaveform />} title="Pick a track" body="Select a track (or Main) to see its effects rack." />

  const commit = (): void => {
    dragging.current = false
    const now = effectsOf(target)?.map((e) => e.id) ?? []
    order.forEach((id, i) => {
      if (now[i] !== id) {
        useDaw.getState().moveEffect(target, id, i)
        now.splice(now.indexOf(id), 1)
        now.splice(i, 0, id)
      }
    })
  }
  const title = target === 'master' ? 'Main' : track!.name
  return (
    <div className="flex h-full min-h-0 gap-2.5 overflow-x-auto overflow-y-hidden p-2.5 max-md:gap-2 max-md:p-2" data-learn="plugins">
      <div className="flex w-[28px] shrink-0 flex-col items-center gap-2 pt-1 max-md:hidden">
        <span className="size-2 rounded-full" style={{ background: target === 'master' ? 'var(--fg)' : track!.color }} />
        <span className="text-[11px] font-semibold whitespace-nowrap text-fg-2 [writing-mode:vertical-rl] rotate-180">{title}</span>
      </div>
      {track?.kind === 'midi' && <InstrumentCard track={track} />}
      <Reorder.Group
        axis="x"
        values={order}
        onReorder={(next) => {
          dragging.current = true
          setOrder(next)
        }}
        className="flex h-full shrink-0 gap-2.5 max-md:gap-2"
      >
        <AnimatePresence initial={false}>
          {order.map((id, i) => {
            const e = effects.find((x) => x.id === id)
            return e ? <ReorderCard key={id} target={target} effect={e} index={i} onCommit={commit} onEditPlugin={setEditing} /> : null
          })}
        </AnimatePresence>
      </Reorder.Group>
      <motion.button
        layout
        transition={springSoft}
        whileTap={{ scale: 0.98 }}
        onClick={() => setBrowser(true)}
        data-learn="add-effect"
        className={cn(
          'clay-btn group flex h-full shrink-0 flex-col items-center justify-center gap-1.5 rounded-2xl text-fg-2 hover:text-fg',
          effects.length ? 'w-[120px]' : 'w-[min(520px,100%)] min-w-[220px] flex-1'
        )}
      >
        <Plus className="size-5 transition-transform duration-300 group-hover:rotate-90" />
        <span className="text-[12.5px] font-medium">Add effect</span>
        {!effects.length && <span className="max-w-[260px] text-center text-[11px] text-fg-3">Compressor, EQ, reverb, delay… or describe your own and Stitch builds it.</span>}
      </motion.button>
      <PluginBrowser open={browser} onClose={() => setBrowser(false)} target={target} />
      {editing && <CreatePluginDialog open onClose={() => setEditing(null)} target={target} edit={editing} />}
    </div>
  )
}

// ─── Plugin browser ──────────────────────────────────────────────────────────

const CATEGORIES: { value: string; label: string; match: FxDef['category'][] }[] = [
  { value: 'all', label: 'All', match: [] },
  { value: 'dynamics', label: 'Dynamics', match: ['dynamics'] },
  { value: 'eq', label: 'EQ & filter', match: ['eq'] },
  { value: 'space', label: 'Time & space', match: ['time', 'space'] },
  { value: 'distortion', label: 'Distortion', match: ['distortion'] },
  { value: 'modulation', label: 'Modulation', match: ['modulation'] },
  { value: 'utility', label: 'Utility', match: ['utility'] }
]

function LearnPopover({ def }: { def: FxDef }): React.JSX.Element {
  return (
    <Popover
      side="top"
      align="end"
      className="w-[300px] p-3.5"
      trigger={
        <button onClick={(e) => e.stopPropagation()} className="inline-flex h-6 items-center gap-1 rounded-full border border-line bg-white/[0.04] px-2 text-[10.5px] font-semibold text-fg-2 transition-colors hover:border-line-strong hover:text-fg">
          <BookOpen className="size-3" /> Learn
        </button>
      }
    >
      <div className="text-[13px] font-semibold">{def.name}</div>
      <p className="mt-1.5 text-[12px] leading-relaxed text-fg-2">{richText(def.learn ?? def.description)}</p>
    </Popover>
  )
}

/** `**bold**` → <b>. */
export function richText(s: string): React.ReactNode {
  return s.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') ? (
      <b key={i} className="font-semibold text-fg">
        {part.slice(2, -2)}
      </b>
    ) : (
      part
    )
  )
}

/** Browser cards show each effect doing something (a flat EQ says nothing). */
const PREVIEW: Record<string, FxParams> = {
  eq: { b1on: true, b1freq: 45, b2gain: 3, b3gain: -5, b3freq: 380, b3q: 1.6, b4gain: 6, b4freq: 2600, b5gain: 2.5 },
  filter: { cutoff: 1800, resonance: 55 },
  distortion: { drive: 55 },
  bitcrusher: { bits: 5, downsample: 6 },
  width: { width: 150 },
  tremolo: { depth: 80 },
  chorus: { depth: 60 },
  utility: { pan: 30, gain: -3 }
}
const MINIS: Record<string, string[]> = { eq: ['b3freq', 'b3gain', 'b3q', 'output'], delay: ['feedback', 'mix', 'tone'], filter: ['cutoff', 'resonance', 'lfoDepth', 'mix'] }

function BrowserCard({ def, onAdd, plugin, menu }: { def: FxDef; onAdd: () => void; plugin?: DawPlugin; menu?: React.ReactNode }): React.JSX.Element {
  const params = { ...defaultsOf(def.params), ...PREVIEW[def.id] }
  const minis = MINIS[def.id] ? def.params.filter((p) => MINIS[def.id].includes(p.key)) : def.params.filter((p) => p.type === 'number').slice(0, 4)
  return (
    <motion.div
      variants={pop}
      role="button"
      tabIndex={0}
      onClick={onAdd}
      onKeyDown={(e) => e.key === 'Enter' && onAdd()}
      whileHover={{ y: -2 }}
      transition={springSoft}
      className="group flex cursor-pointer flex-col gap-2.5 rounded-2xl border border-line bg-white/[0.03] p-3 text-left transition-colors hover:border-line-strong hover:bg-white/[0.055]"
    >
      <div className="flex h-[104px] gap-2 overflow-hidden rounded-xl bg-black/30 p-1.5">
        <div className="min-w-0 flex-1">{plugin ? <PluginGraph plugin={plugin} className="h-full rounded-lg bg-black/20" /> : <FxVisual type={def.id} params={params} still className="rounded-lg" />}</div>
        {minis.length > 0 && (
          <div className="pointer-events-none grid w-[74px] shrink-0 grid-cols-2 content-center gap-x-0.5 gap-y-1 max-md:hidden">
            {minis.map((s) => (
              <Knob key={s.key} spec={s} value={num(params[s.key], 0)} onChange={() => {}} size={22} className="[&>div:last-child]:hidden" />
            ))}
          </div>
        )}
      </div>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold tracking-tight">{def.name}</span>
        {menu ?? <LearnPopover def={def} />}
      </div>
      <p className="line-clamp-2 min-h-[34px] text-[11.5px] leading-snug text-fg-3">{def.description}</p>
    </motion.div>
  )
}

/** "Add a track plugin" browser (Add Track Effects / Add effect). Picking adds it to `target`. */
export function PluginBrowser({ open, onClose, target }: { open: boolean; onClose: () => void; target: FxTarget | undefined }): React.JSX.Element | null {
  const [q, setQ] = useState('')
  const [cat, setCat] = useState('all')
  const [create, setCreate] = useState<{ edit?: DawPlugin; prompt?: string } | null>(null)
  const plugins = useCollection('dawPlugins')
  const project = useDaw((s) => s.project)
  const wanted = q.trim()
  const targetName = target === 'master' ? 'Main' : project?.tracks.find((t) => t.id === target)?.name
  const match = (d: { name: string; description: string }): boolean => !q.trim() || `${d.name} ${d.description}`.toLowerCase().includes(q.trim().toLowerCase())
  const builtins = BUILTIN_FX.map((e) => e.def).filter((d) => match(d) && (cat === 'all' || CATEGORIES.find((c) => c.value === cat)?.match.includes(d.category)))
  const mine = plugins.filter(match)
  const add = (type: string): void => {
    if (!target) {
      toast.info('Pick a track first', 'Select a track (or Main) to add effects to it.')
      return
    }
    useDaw.getState().addEffect(target, type)
    useDaw.getState().setPanel('plugins')
    onClose()
  }
  const remove = (p: DawPlugin): void => {
    void db.remove('dawPlugins', p.id)
    useToasts.getState().push({ title: `Deleted “${p.name}”`, body: 'Tracks that use it now pass the sound through.', action: { label: 'Undo', run: () => void db.put('dawPlugins', p) } })
  }
  if (!open && !create) return null
  return (
    <>
      <Dialog
        open={open && !create}
        onOpenChange={(o) => !o && onClose()}
        width={860}
        title={
          <span className="flex items-center gap-2">
            Add a track plugin
            {targetName && <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium text-fg-2 max-md:hidden">to {targetName}</span>}
          </span>
        }
        headerAction={
          <div className="flex items-center gap-1.5">
            <SearchField value={q} onChange={setQ} placeholder="Search plugins" className="w-[220px] max-md:w-[132px]" />
            <Menu
              align="end"
              trigger={
                <IconButton label="More" variant="secondary" size="md">
                  <MoreHorizontal className="size-4" />
                </IconButton>
              }
            >
              <MenuItem icon={<Sparkles />} onSelect={() => setCreate({})}>
                Create a plugin…
              </MenuItem>
              <MenuItem icon={<Search />} onSelect={() => setQ('')}>
                Clear search
              </MenuItem>
            </Menu>
          </div>
        }
      >
        <div className="flex flex-col gap-5 p-5 max-md:p-3.5">
          <section>
            <div className="label-caps mb-2.5">My plugins</div>
            <motion.div initial="initial" animate="animate" variants={{ animate: { transition: { staggerChildren: 0.03 } } }} className="grid grid-cols-3 gap-3 max-md:grid-cols-1 min-[560px]:max-md:grid-cols-2">
              <motion.button
                variants={pop}
                whileHover={{ y: -2 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => setCreate(wanted ? { prompt: wanted } : {})}
                className="clay-btn group flex min-h-[176px] flex-col items-center justify-center gap-3 rounded-2xl text-fg-2 hover:text-fg max-md:min-h-[96px]"
              >
                <span className="clay-accent grid size-11 place-items-center rounded-2xl bg-grad text-white transition-transform duration-300 group-hover:scale-105">
                  <Sparkles className="size-5" />
                </span>
                <span className="max-w-[220px] truncate px-2 text-[13px] font-semibold">{wanted ? `Make “${wanted}”` : 'Create a plugin'}</span>
                <span className="max-w-[220px] text-center text-[11px] text-fg-3">{wanted ? 'Stitch builds it from scratch, tests it and gives it knobs.' : 'Say what it should do — Stitch builds it from scratch, tests it and gives it knobs.'}</span>
              </motion.button>
              {mine.map((p) => (
                <BrowserCard
                  key={p.id}
                  def={pluginDef(p)}
                  plugin={p}
                  onAdd={() => add(`plugin:${p.id}`)}
                  menu={
                    <div onClick={(e) => e.stopPropagation()}>
                      <Menu
                        align="end"
                        trigger={
                          <IconButton size="xs" label="Plugin menu">
                            <MoreHorizontal className="size-3.5" />
                          </IconButton>
                        }
                      >
                        <MenuItem icon={<Pencil />} onSelect={() => setCreate({ edit: p })}>
                          Edit
                        </MenuItem>
                        <MenuItem icon={<Trash2 />} danger onSelect={() => remove(p)}>
                          Delete
                        </MenuItem>
                      </Menu>
                    </div>
                  }
                />
              ))}
            </motion.div>
          </section>
          <section>
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="label-caps">Audio effects</div>
              <LiquidGroup active={cat} surface="bg-white/[0.08]" rim="stroke-line-strong" className="flex flex-wrap gap-1">
                {CATEGORIES.map((c) => (
                  <button
                    key={c.value}
                    data-liquid={c.value}
                    onClick={() => setCat(c.value)}
                    className={cn('relative h-6.5 rounded-full px-2.5 text-[11px] font-semibold transition-colors', cat === c.value ? 'text-fg' : 'text-fg-3 hover:text-fg-2')}
                  >
                    <span className="relative">{c.label}</span>
                  </button>
                ))}
              </LiquidGroup>
            </div>
            <motion.div key={cat + q} initial="initial" animate="animate" variants={{ animate: { transition: { staggerChildren: 0.025 } } }} className="grid grid-cols-3 gap-3 max-md:grid-cols-1 min-[560px]:max-md:grid-cols-2">
              {builtins.map((d) => (
                <BrowserCard key={d.id} def={d} onAdd={() => add(d.id)} />
              ))}
            </motion.div>
            {!builtins.length && !mine.length && (
              <div className="flex flex-col items-center gap-3 py-10 text-center">
                <span className="text-[12.5px] text-fg-3">Nothing called “{wanted}” yet.</span>
                <Button variant="primary" icon={<Sparkles className="size-3.5" />} onClick={() => setCreate({ prompt: wanted })}>
                  Have Stitch build it
                </Button>
              </div>
            )}
          </section>
        </div>
      </Dialog>
      {create && (
        <CreatePluginDialog
          open
          target={target}
          edit={create.edit}
          initialPrompt={create.prompt}
          onClose={(saved) => {
            setCreate(null)
            if (saved) onClose()
          }}
        />
      )}
    </>
  )
}
