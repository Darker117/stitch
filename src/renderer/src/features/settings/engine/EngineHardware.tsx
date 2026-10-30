// Settings → Text engine → Hardware: this PC's CPU / RAM, every GPU the engine may use (this PC's
// and linked PCs') with ON/OFF and drag-to-reorder priority, the placement strategy and GPU
// options, and a live resource monitor.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, Reorder, useDragControls } from 'motion/react'
import { Activity, Cpu, Eraser, GripVertical, Layers, MemoryStick, Monitor, RotateCcw, Server, SlidersHorizontal } from 'lucide-react'
import type { LlamaDevice } from '@shared/ipc'
import { LLAMA_STRATEGIES, llamaModelSig, llamaOrder, llamaStrategy } from '@shared/llama'
import type { AppSettings } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { freeAllGpuMemory } from '@/lib/gpu-memory'
import { cn, formatBytes } from '@/lib/utils'
import { ease, springSoft } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Badge, SectionTitle } from '@/components/ui/misc'
import { Segmented, SliderField, Switch, SwitchRow } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/overlay'
import { useLlama } from '@/stores/cluster'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { Meter } from '../computers/hardware'
import { gb, useLlamaHardware } from './common'

type Cfg = AppSettings['llama']

function useDevices(): LlamaDevice[] {
  const [devices, setDevices] = useState<LlamaDevice[]>([])
  useEffect(() => {
    const load = (): void => void invoke('llama:devices').then(setDevices).catch(() => {})
    load()
    const t = setInterval(load, 4000)
    return () => clearInterval(t)
  }, [])
  return devices
}

function Stat({ icon, label, value, sub, meter }: { icon: React.ReactNode; label: string; value: React.ReactNode; sub?: React.ReactNode; meter?: number }): React.JSX.Element {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-fg-3 [&>svg]:size-3.5">
        {icon}
        <span className="label-caps">{label}</span>
      </div>
      <div className="mt-1 truncate text-[13px] font-medium tabular-nums">{value}</div>
      {sub && <div className="truncate text-[11px] text-fg-3 tabular-nums">{sub}</div>}
      {meter !== undefined && <Meter value={meter} className="mt-2" />}
    </div>
  )
}

function GpuRow({ d, on, inUse, onToggle, weight, onWeight, onDragEnd }: { d: LlamaDevice; on: boolean; inUse?: number; onToggle: (v: boolean) => void; weight?: number | null; onWeight?: (v: number) => void; onDragEnd: () => void }): React.JSX.Element {
  const controls = useDragControls()
  const used = d.memTotal ? (d.memTotal - d.memFree) / d.memTotal : 0
  return (
    <Reorder.Item
      as="div"
      value={d.key}
      dragListener={false}
      dragControls={controls}
      onDragEnd={onDragEnd}
      transition={springSoft}
      whileDrag={{ scale: 1.015, boxShadow: '0 18px 40px -18px rgb(0 0 0 / 0.8)' }}
      className={cn('relative rounded-xl border bg-[color-mix(in_oklab,var(--panel-solid)_70%,transparent)] transition-[border-color] duration-300', on ? 'border-line' : 'border-line opacity-60', inUse && 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)]')}
    >
      <div className="flex items-center gap-3 px-3 py-2.5 max-md:flex-wrap max-md:gap-y-2">
        <span onPointerDown={(e) => controls.start(e)} className="-ml-1 grid h-8 w-4 shrink-0 cursor-grab touch-none place-items-center text-fg-3 hover:text-fg active:cursor-grabbing max-md:h-10 max-md:w-6" title="Drag to set priority">
          <GripVertical className="size-4" />
        </span>
        <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg border border-line [&>svg]:size-4', d.node ? 'bg-white/[0.04] text-fg-2' : 'bg-grad text-white')}>{d.node ? <Server /> : <Monitor />}</span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-medium">{d.label}</span>
            <AnimatePresence>
              {inUse !== undefined && inUse > 0 && (
                <motion.span initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={springSoft}>
                  <Badge tone="accent">In use · {gb(inUse)}</Badge>
                </motion.span>
              )}
            </AnimatePresence>
            {!d.online && <Badge tone="outline">Offline</Badge>}
          </div>
          <div className="mt-1 flex items-center gap-2">
            <Meter value={used} className="max-w-[220px] flex-1" />
            <span className="shrink-0 text-[11px] text-fg-3 tabular-nums">
              {d.pc} · {formatBytes(d.memFree)} free of {formatBytes(d.memTotal)}
            </span>
          </div>
        </div>
        {onWeight && on && (
          <label className="flex items-center gap-1.5 text-[11px] text-fg-3 max-md:order-last max-md:ml-11">
            Weight
            <Input
              type="number"
              min={0}
              max={100}
              value={weight || ''}
              placeholder="auto"
              onChange={(e) => onWeight(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
              className="h-7.5 w-16 text-right font-mono text-[12px] max-md:h-9"
            />
          </label>
        )}
        <Switch checked={on} onChange={onToggle} />
      </div>
    </Reorder.Item>
  )
}

/** 'auto' | 'all' | a number, as a segmented control with a number field for "Custom". */
function LayersControl({ value, onChange, max }: { value: Cfg['gpuLayers']; onChange: (v: Cfg['gpuLayers']) => void; max?: number }): React.JSX.Element {
  const mode = value === 'all' ? 'all' : typeof value === 'number' ? 'custom' : 'auto'
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Segmented
        value={mode}
        onChange={(m) => onChange(m === 'custom' ? Math.min(max ?? 32, 32) : m)}
        items={[
          { value: 'auto', label: 'Auto' },
          { value: 'all', label: 'All' },
          { value: 'custom', label: 'Custom' }
        ]}
        size="sm"
      />
      {typeof value === 'number' && (
        <Input type="number" min={0} max={max ?? 999} value={value} onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0))} className="h-7.5 w-20 text-right font-mono text-[12px] max-md:h-9" suffix={max ? `/ ${max}` : undefined} />
      )}
    </div>
  )
}

function OptionRow({ label, help, children }: { label: React.ReactNode; help?: React.ReactNode; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-start justify-between gap-4 max-md:flex-col max-md:gap-2">
      <div className="min-w-0">
        <div className="label-caps">{label}</div>
        {help && <div className="mt-1 text-[12px] leading-snug font-medium text-fg-2">{help}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

export function EngineHardware({ layers }: { layers?: number }): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const cfg = settings.llama
  const llama = useLlama()
  const devices = useDevices()
  const hw = useLlamaHardware(true)
  const strategy = llamaStrategy(cfg)
  const off = cfg.off ?? []
  const [freeing, setFreeing] = useState(false)
  const freeGpu = async (): Promise<void> => {
    setFreeing(true)
    await freeAllGpuMemory()
    setFreeing(false)
  }

  // Priority order, kept locally while dragging and saved when the drag ends.
  const ordered = useMemo(() => llamaOrder(devices, cfg.order), [devices, cfg.order])
  const [order, setOrder] = useState<string[]>(ordered.map((d) => d.key))
  const orderRef = useRef(order)
  orderRef.current = order
  const orderKey = ordered.map((d) => d.key).join('|')
  useEffect(() => setOrder(orderKey ? orderKey.split('|') : []), [orderKey])
  // After the last onReorder of a drag has landed.
  const saveOrder = (): void => {
    setTimeout(() => {
      const next = orderRef.current
      if (next.join('|') !== orderKey) void update({ llama: { order: next } })
    }, 0)
  }
  const byKey = new Map(devices.map((d) => [d.key, d]))
  const shown = order.map((k) => byKey.get(k)).filter((d): d is LlamaDevice => !!d)

  const toggle = (key: string, on: boolean): void => void update({ llama: { off: on ? off.filter((k) => k !== key) : [...new Set([...off, key])] } })
  const inUse = (key: string): number | undefined => (llama?.state === 'running' ? llama.plan?.devices.find((d) => d.key === key)?.bytes : undefined)

  const local = hw?.gpus ?? []
  const vramTotal = local.reduce((n, g) => n + g.memTotal, 0)
  const vramUsed = local.reduce((n, g) => n + g.memUsed, 0)
  const nodeVram = (hw?.nodes ?? []).filter((n) => n.online).reduce((n, x) => n + (x.hardware?.gpus ?? []).filter((g) => g.shared !== false).reduce((a, g) => a + g.memTotal, 0), 0)
  const current = LLAMA_STRATEGIES.find((s) => s.value === strategy)!
  const [reloading, setReloading] = useState(false)
  const reload = async (): Promise<void> => {
    setReloading(true)
    try {
      await invoke('llama:load', { model: llama?.model, ctx: llama?.ctx })
    } catch (err) {
      toast.error('Text engine', errorText(err))
    } finally {
      setReloading(false)
    }
  }

  return (
    <div className="space-y-7">
      <div className="space-y-3">
        <SectionTitle
          icon={<Cpu />}
          action={
            <Button size="sm" variant="secondary" icon={<Eraser className="size-3.5" />} loading={freeing} disabled={freeing} onClick={() => void freeGpu()}>
              Free GPU memory
            </Button>
          }
        >
          This PC
        </SectionTitle>
        <div className="glass hairline rounded-2xl p-4 max-md:p-3.5">
          <div className="flex items-start gap-3">
            <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-grad text-white">
              <Cpu className="size-4.5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13.5px] font-semibold">{hw?.cpu.model ?? '…'}</div>
              <div className="mt-0.5 text-[11.5px] text-fg-3">
                {hw ? `${hw.cpu.arch === 'x64' ? 'x86-64' : hw.cpu.arch} · ${hw.cpu.threads} threads` : ' '}
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {(hw?.cpu.flags ?? []).map((f) => (
                  <Badge key={f} tone={/AVX/.test(f) ? 'accent' : 'outline'}>
                    {f}
                  </Badge>
                ))}
                {hw && !hw.cpu.flags.length && <span className="text-[11.5px] text-fg-3">Instruction sets unknown</span>}
              </div>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-4 gap-2 max-md:grid-cols-2">
            <Stat icon={<MemoryStick />} label="RAM" value={hw ? gb(hw.ram.total) : '…'} sub={hw ? `${gb(hw.ram.total - hw.ram.free)} in use` : undefined} meter={hw ? (hw.ram.total - hw.ram.free) / hw.ram.total : undefined} />
            <Stat icon={<Layers />} label="VRAM" value={hw ? gb(vramTotal) : '…'} sub={hw ? `${gb(vramUsed)} in use${nodeVram ? ` · +${gb(nodeVram)} linked` : ''}` : undefined} meter={vramTotal ? vramUsed / vramTotal : undefined} />
            <Stat icon={<Activity />} label="CPU" value={hw?.cpu.load !== undefined ? `${hw.cpu.load}%` : '…'} sub="all cores" meter={hw?.cpu.load !== undefined ? hw.cpu.load / 100 : undefined} />
            <Stat
              icon={<Server />}
              label="llama.cpp"
              value={llama?.state === 'running' ? (hw?.engine?.memory ? gb(hw.engine.memory) : 'Running') : 'Not loaded'}
              sub={llama?.state === 'running' ? (llama.tokensPerSecond ? `${llama.tokensPerSecond.toFixed(1)} tok/s last reply` : 'Working set, incl. the mapped model file') : 'Uses nothing while unloaded'}
            />
          </div>
        </div>
      </div>

      <div className="space-y-3">
        <SectionTitle icon={<Layers />}>GPUs</SectionTitle>
        <p className="-mt-1 text-[12.5px] text-fg-3">Drag to set priority; turn a GPU off to keep the text engine away from it. Linked PCs’ GPUs join through Stitch’s authenticated link.</p>
        {shown.length ? (
          <Reorder.Group as="div" axis="y" values={order} onReorder={setOrder} className="flex flex-col gap-2">
            {shown.map((d) => (
              <GpuRow
                key={d.key}
                d={d}
                on={!off.includes(d.key)}
                inUse={inUse(d.key)}
                onToggle={(v) => toggle(d.key, v)}
                onDragEnd={saveOrder}
                weight={strategy === 'manual' ? (cfg.split?.[d.key] ?? null) : undefined}
                onWeight={strategy === 'manual' ? (v) => void update({ llama: { split: { [d.key]: v } } }) : undefined}
              />
            ))}
          </Reorder.Group>
        ) : (
          <div className="rounded-xl border border-dashed border-line px-4 py-5 text-center text-[12.5px] text-fg-3">No GPUs found — models run on the CPU.</div>
        )}
      </div>

      <div className="space-y-3">
        <SectionTitle icon={<SlidersHorizontal />}>Placement</SectionTitle>
        <div className="glass hairline space-y-5 rounded-2xl p-4 max-md:p-3.5">
          <OptionRow label="Strategy" help={current.help}>
            <Select value={strategy} onChange={(v) => void update({ llama: { strategy: v as Cfg['strategy'] } })} options={LLAMA_STRATEGIES.map((s) => ({ value: s.value, label: s.label }))} className="w-52 max-md:w-full" />
          </OptionRow>
          <OptionRow label="GPU layers" help="Auto lets llama.cpp measure what fits and run the rest from RAM instead of failing to load.">
            <LayersControl value={cfg.gpuLayers ?? 'auto'} onChange={(gpuLayers) => void update({ llama: { gpuLayers } })} max={layers} />
          </OptionRow>
          <SwitchRow
            label="Limit model offload to dedicated GPU memory"
            help="Keeps a margin free on every GPU. Off: all layers go to the GPUs and whatever doesn’t fit spills into shared GPU memory (much slower, this PC only)."
            checked={cfg.dedicatedOnly !== false}
            onChange={(dedicatedOnly) => void update({ llama: { dedicatedOnly } })}
          />
          <AnimatePresence initial={false}>
            {cfg.dedicatedOnly !== false && (
              <motion.div key="margin" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
                <SliderField label="Free margin per GPU" value={cfg.fitMargin ?? 1024} onChange={(fitMargin) => void update({ llama: { fitMargin } })} min={256} max={4096} step={128} defaultValue={1024} format={(v) => `${(v / 1024).toFixed(v % 1024 ? 2 : 0)} GB`} />
              </motion.div>
            )}
          </AnimatePresence>
          <SwitchRow label="Offload KV cache to GPU memory" help="Off keeps the context in RAM: more room for layers, slower replies." checked={cfg.kvOffload !== false} onChange={(kvOffload) => void update({ llama: { kvOffload } })} />
          <OptionRow label="Flash attention" help="Faster and leaner on most GPUs; needed for a quantised V cache.">
            <Segmented value={cfg.flashAttn ?? 'auto'} onChange={(flashAttn) => void update({ llama: { flashAttn } })} items={[{ value: 'auto', label: 'Auto' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }]} size="sm" />
          </OptionRow>
          <OptionRow label="KV cache type" help="Q8 halves the context’s memory with little loss; Q4 quarters it.">
            <Segmented value={cfg.kvType ?? 'f16'} onChange={(kvType) => void update({ llama: { kvType } })} items={[{ value: 'f16', label: 'F16' }, { value: 'q8_0', label: 'Q8' }, { value: 'q4_0', label: 'Q4' }]} size="sm" />
          </OptionRow>
          <OptionRow label="MoE experts on CPU" help="Mixture-of-experts models: keep expert weights in RAM so more layers fit on the GPUs. Auto lets llama.cpp decide.">
            <div className="flex items-center gap-2">
              <Segmented
                value={(cfg.moeCpu ?? 0) === 0 ? 'auto' : cfg.moeCpu === -1 ? 'all' : 'custom'}
                onChange={(m) => void update({ llama: { moeCpu: m === 'auto' ? 0 : m === 'all' ? -1 : 8 } })}
                items={[
                  { value: 'auto', label: 'Auto' },
                  { value: 'all', label: 'All' },
                  { value: 'custom', label: 'First N' }
                ]}
                size="sm"
              />
              {(cfg.moeCpu ?? 0) > 0 && <Input type="number" min={1} max={200} value={cfg.moeCpu} onChange={(e) => void update({ llama: { moeCpu: Math.max(1, Number(e.target.value) || 1) } })} className="h-7.5 w-16 text-right font-mono text-[12px] max-md:h-9" />}
            </div>
          </OptionRow>
          <SwitchRow label="Keep model in RAM" help="Locks the model’s RAM so Windows never pages it out. Needs that RAM free up front." checked={!!cfg.mlock} onChange={(mlock) => void update({ llama: { mlock } })} />
          <AnimatePresence initial={false}>
            {llama?.state === 'running' && llama.sig && llama.sig !== llamaModelSig(cfg, llama.modelId) && (
              <motion.div key="reload" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
                <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-white/[0.03] px-3 py-2.5">
                  <span className="min-w-0 flex-1 text-[12px] text-fg-2">{llama.modelId} is still loaded the old way — the new settings apply on its next load.</span>
                  <Button size="sm" variant="secondary" loading={reloading} icon={<RotateCcw className="size-3.5" />} onClick={() => void reload()} className="max-md:h-9">
                    Reload now
                  </Button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  )
}
