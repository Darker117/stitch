// Settings → Computers → Devices: a Raspberry Pi, a Linux box, a Mac, a phone or tablet (in Termux), a Windows PC
// without Stitch — each runs the Stitch Worker and lends its memory to the text engine (only when this PC can't hold a
// model) and runs whole jobs on its own models. Pairing = a 6-digit code + one command on the device (services/pool).
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Battery, BatteryCharging, Check, Cloud, CloudOff, Copy, Cpu, Laptop, Layers, Microchip, Monitor, Plus, Server, SlidersHorizontal, Smartphone, Tablet, Thermometer, Trash2, Wifi } from 'lucide-react'
import { poolRam, poolSummary, type PhoneLendStatus, type PoolDevice, type PoolKind, type PoolPairing, type PoolPolicy } from '@shared/pool'
import { errorText, invoke, on } from '@/lib/api'
import { cn, formatBytes, timeAgo } from '@/lib/utils'
import { ease, spring, stagger, rise } from '@/lib/motion'
import { isPhone, useCompact } from '@/lib/platform'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, SliderField, Switch, SwitchRow } from '@/components/ui/controls'
import { Badge, SectionTitle, Spinner, StatusDot } from '@/components/ui/misc'
import { Dialog, Tooltip } from '@/components/ui/overlay'
import { usePoolDevices } from '@/stores/pool'
import { toast } from '@/stores/toast'
import { Countdown } from './hardware'

const KIND_ICON: Record<PoolKind, typeof Cpu> = { pi: Microchip, linux: Server, mac: Laptop, windows: Monitor, phone: Smartphone, tablet: Tablet, other: Cpu }

// ─── Pairing ─────────────────────────────────────────────────────────────────

const HOW: { label: string; short: string; note: string }[] = [
  { label: 'Raspberry Pi, Linux or Mac', short: 'Pi · Linux · Mac', note: 'Open a terminal on it and paste this. It needs Python 3 (Raspberry Pi OS and macOS have it) and starts with the device from then on.' },
  { label: 'Android phone or tablet (in Termux)', short: 'Android', note: 'Install Termux (from F-Droid), open it and paste this. Keep it plugged in — it lends only while charging.' },
  { label: 'Windows (PowerShell)', short: 'Windows', note: 'Paste this in PowerShell. It needs Python 3 from python.org.' },
  { label: 'Already has the worker', short: 'Has the worker', note: 'A device that was paired before, or has stitch_worker.py already.' }
]

function AddDevice({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const [pairing, setPairing] = useState<PoolPairing | null>(null)
  const [how, setHow] = useState('0')
  const [done, setDone] = useState<PoolDevice | null>(null)
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState(false)
  const compact = useCompact()

  useEffect(() => {
    if (!open) return
    setDone(null)
    setError(undefined)
    setPairing(null)
    void invoke('pool:pair')
      .then(setPairing)
      .catch((err) => setError(errorText(err)))
    const off = on('pool:paired', (d) => setDone(d))
    return () => {
      off()
    }
  }, [open])

  const close = (): void => {
    if (!done) void invoke('pool:pairCancel').catch(() => {})
    onClose()
  }

  const cmd = pairing?.commands[Number(how)]
  const copy = async (): Promise<void> => {
    if (!cmd) return
    await navigator.clipboard.writeText(cmd.command)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()} title={done ? undefined : 'Add a device'} width={600}>
      <div className="p-5 max-md:px-4">
        <AnimatePresence mode="wait" initial={false}>
          {done ? (
            <motion.div key="done" initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.35, ease }} className="flex flex-col items-center gap-3 py-4 text-center">
              <motion.div initial={{ scale: 0.4, rotate: -20 }} animate={{ scale: 1, rotate: 0 }} transition={{ ...spring, delay: 0.05 }} className="grid size-14 place-items-center rounded-full bg-grad text-white shadow-[0_12px_40px_-10px_var(--accent)]">
                <Check className="size-7" strokeWidth={2.5} />
              </motion.div>
              <div className="text-[16px] font-semibold">{done.name} is paired</div>
              <p className="max-w-sm text-[12.5px] text-fg-2">{poolSummary(done.info)}. The text engine uses it when a model doesn’t fit this PC, and its own models show up in the model pickers.</p>
              <Button className="mt-1" onClick={onClose}>
                Done
              </Button>
            </motion.div>
          ) : (
            // data-agent-block: the pairing code and its commands are the user's to run, never an agent's (ui_act).
            <motion.div key="pair" data-agent-block="credentials" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="space-y-4">
              <p className="text-[12.5px] leading-relaxed text-fg-2">
                Anything with Python 3 can lend its memory and cores: a Raspberry Pi, a Mac, an old laptop, a phone. Run one command on it — it fetches the Stitch Worker from this PC and pairs with this code.
              </p>
              {error && <div className="rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2.5 text-[12px] text-danger">{error}</div>}
              {!pairing && !error && (
                <div className="flex items-center gap-2 text-[12.5px] text-fg-3">
                  <Spinner className="size-3.5" /> Opening a pairing window…
                </div>
              )}
              {pairing && (
                <>
                  <div className="flex items-center gap-4 rounded-2xl glass px-4 py-3 max-md:flex-col max-md:items-start max-md:gap-1">
                    <div className="font-mono text-[28px] font-semibold tracking-[0.35em] text-grad">{pairing.code}</div>
                    <div className="text-[12px] text-fg-3">
                      Works for <Countdown until={pairing.expiresAt} /> · local network or Tailscale only
                    </div>
                  </div>
                  <Segmented value={how} onChange={setHow} size="sm" items={HOW.map((h, i) => ({ value: String(i), label: compact ? h.short : h.short }))} className="max-md:flex max-md:w-full [&>button]:max-md:flex-1" />
                  <div className="space-y-2">
                    <div className="label-caps">{HOW[Number(how)].label}</div>
                    <div className="milled flex items-start gap-2 rounded-xl px-3 py-2.5">
                      <code className="min-w-0 flex-1 font-mono text-[11.5px] leading-relaxed [overflow-wrap:anywhere] text-fg select-all">{cmd?.command}</code>
                      <IconButton label={copied ? 'Copied' : 'Copy the command'} size="sm" onClick={() => void copy()}>
                        {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
                      </IconButton>
                    </div>
                    <p className="text-[12px] leading-snug text-fg-3">{HOW[Number(how)].note}</p>
                  </div>
                  <div className="flex items-center gap-2 text-[12.5px] text-fg-2">
                    <Spinner className="size-3.5" /> Waiting for the device…
                  </div>
                </>
              )}
              <div className="flex justify-end">
                <Button variant="ghost" onClick={close}>
                  Cancel
                </Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Dialog>
  )
}

// ─── A device ────────────────────────────────────────────────────────────────

/** An old worker (before it could update itself): the one command that brings it up to date. */
function WorkerUpdate({ u, windows }: { u: NonNullable<PoolDevice['update']>; windows: boolean }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const command = windows ? u.windows : u.command
  return (
    <div className="mt-3 space-y-1.5 rounded-xl border border-line bg-white/[0.02] p-3">
      <div className="text-[12px] text-fg-2">
        Its Stitch Worker is {u.from}. Run this on it once to get {u.to} — it works without internet and keeps itself up to date from then on:
      </div>
      <div className="milled flex items-start gap-2 rounded-xl px-3 py-2">
        <code className="min-w-0 flex-1 font-mono text-[11.5px] leading-relaxed [overflow-wrap:anywhere] text-fg select-all">{command}</code>
        <IconButton
          label={copied ? 'Copied' : 'Copy the command'}
          size="sm"
          onClick={async () => {
            await navigator.clipboard.writeText(command)
            setCopied(true)
            setTimeout(() => setCopied(false), 1600)
          }}
        >
          {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
        </IconButton>
      </div>
    </div>
  )
}

/** Whether it keeps working with no internet (its llama.cpp build is on it or kept on this PC) and with no router (it
 *  remembers this PC's own Wi-Fi). Shared with the linked PCs' rows. */
export function OfflineBadges({ offline, wifi }: { offline?: 'ready' | 'needs-internet'; wifi?: string }): React.JSX.Element | null {
  const joins = wifi === 'known' || wifi === 'Remembered' || wifi === 'Already known'
  if (!offline && !wifi) return null
  return (
    <>
      {offline && (
        <Tooltip content={offline === 'ready' ? 'Its llama.cpp build is ready — it keeps lending when the internet is down.' : 'It needs the internet once to get this PC’s llama.cpp build. This PC fetches it for it while it can.'}>
          <span>
            <Badge tone={offline === 'ready' ? 'outline' : 'warning'}>
              {offline === 'ready' ? <CloudOff className="mr-1 inline size-3" /> : <Cloud className="mr-1 inline size-3" />}
              {offline === 'ready' ? 'Works without internet' : 'Needs internet once'}
            </Badge>
          </span>
        </Tooltip>
      )}
      {wifi && (
        <Tooltip content={joins ? 'It remembers this PC’s own Wi-Fi and joins it by itself when there’s no router.' : `It can’t join this PC’s own Wi-Fi by itself: ${wifi}`}>
          <span>
            <Badge tone="outline">
              <Wifi className="mr-1 inline size-3" />
              {joins ? 'Joins this PC’s Wi-Fi' : 'Own Wi-Fi: join by hand'}
            </Badge>
          </span>
        </Tooltip>
      )}
    </>
  )
}

function statusLine(d: PoolDevice): { text: string; tone: 'fg' | 'warn' | 'accent' } {
  if (!d.online) return { text: `Offline${d.lastSeen ? ` · seen ${timeAgo(d.lastSeen)}` : ''}`, tone: 'fg' }
  if (d.rpc?.state === 'installing') return { text: `Getting llama.cpp ${d.rpc.tag ?? ''} ready${d.rpc.progress !== undefined ? ` · ${Math.round(d.rpc.progress * 100)}%` : ''}`, tone: 'accent' }
  if (d.rpc?.state === 'error' && d.rpc.error) return { text: d.rpc.error, tone: 'warn' }
  if (!d.available) return { text: d.why ?? 'Can’t lend right now', tone: 'warn' }
  if (d.lending) return { text: 'Holding part of the text model', tone: 'accent' }
  if (d.llm?.state === 'running') return { text: 'Running a model of its own', tone: 'accent' }
  return { text: 'Ready to lend', tone: 'fg' }
}

function DeviceCard({ d }: { d: PoolDevice }): React.JSX.Element {
  const [limits, setLimits] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  const Icon = KIND_ICON[d.kind] ?? Cpu
  const i = d.info
  const gpu = i?.gpus?.[0]
  const st = statusLine(d)
  const set = (policy: Partial<PoolPolicy>): void => void invoke('pool:set', d.id, { policy }).catch((err) => toast.error(d.name, errorText(err)))
  const remove = async (): Promise<void> => {
    setBusy(true)
    try {
      await invoke('pool:remove', d.id)
      toast.success(`${d.name} removed`, 'It forgot this PC too.')
    } catch (err) {
      toast.error('Remove device', errorText(err))
    } finally {
      setBusy(false)
      setRemoving(false)
    }
  }

  return (
    <motion.div variants={rise} layout className="rounded-2xl border border-line glass p-4 max-md:p-3.5">
      <div className="flex items-start gap-3">
        <div className={cn('clay grid size-10 shrink-0 place-items-center rounded-xl', d.online && 'text-accent glow-accent')}>
          <Icon className="size-[18px]" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <StatusDot state={!d.online ? 'offline' : !d.available ? 'warn' : d.lending ? 'busy' : 'online'} />
            <div className="truncate text-[13.5px] font-semibold">{d.name}</div>
          </div>
          <div className="mt-0.5 truncate text-[11.5px] text-fg-3">
            {poolSummary(i)}
            {d.address && ` · ${d.address}`}
          </div>
          <div className={cn('mt-1 text-[12px]', st.tone === 'warn' ? 'text-warning' : st.tone === 'accent' ? 'text-accent' : 'text-fg-2')}>{st.text}</div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton label="Limits" size="sm" variant={limits ? 'glass' : 'ghost'} onClick={() => setLimits((v) => !v)}>
            <SlidersHorizontal className="size-3.5" />
          </IconButton>
          {!isPhone && (
            <IconButton label={`Remove ${d.name}`} size="sm" onClick={() => setRemoving(true)}>
              <Trash2 className="size-3.5" />
            </IconButton>
          )}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap gap-1.5">
        {i && <Badge tone="outline">Can lend {formatBytes(poolRam(d))}</Badge>}
        {i?.battery && (
          <Badge tone={i.battery.charging ? 'outline' : 'warning'}>
            {i.battery.charging ? <BatteryCharging className="mr-1 inline size-3" /> : <Battery className="mr-1 inline size-3" />}
            {Math.round(i.battery.level * 100)}%
          </Badge>
        )}
        {i?.tempC !== undefined && (
          <Badge tone={i.tempC >= d.policy.maxTempC - 5 ? 'warning' : 'outline'}>
            <Thermometer className="mr-1 inline size-3" />
            {Math.round(i.tempC)} °C
          </Badge>
        )}
        {!!i?.models?.length && (
          <Badge tone="outline">
            <Layers className="mr-1 inline size-3" />
            {i.models.length} model{i.models.length === 1 ? '' : 's'}
          </Badge>
        )}
        <OfflineBadges offline={d.offline} wifi={i?.wifi} />
      </div>
      {d.update && <WorkerUpdate u={d.update} windows={i?.platform === 'win32'} />}

      <div className="mt-3.5 grid gap-3.5 md:grid-cols-2">
        <SwitchRow
          label="Lend memory to the text engine"
          help={gpu ? `Its ${gpu.name} holds layers when this PC’s GPUs aren’t enough.` : 'Only when a model is too big for this PC’s GPUs and RAM — layers on it run much slower.'}
          checked={d.policy.rpc}
          onChange={(rpc) => set({ rpc })}
        />
        <SwitchRow
          label="Run whole jobs on its models"
          help={i?.models?.length ? `Its models answer as “${d.name}” in the model pickers.` : 'GGUF models in ~/.stitch-worker/models on it show up in the model pickers.'}
          checked={d.policy.jobs}
          onChange={(jobs) => set({ jobs })}
        />
      </div>

      <AnimatePresence initial={false}>
        {limits && (
          <motion.div key="limits" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
            <div className="mt-4 grid gap-4 border-t border-line pt-4 md:grid-cols-2">
              <SwitchRow label="Only while charging" help={i?.battery ? 'On battery it steps back.' : 'It has no battery.'} checked={d.policy.onlyCharging} disabled={!i?.battery} onChange={(onlyCharging) => set({ onlyCharging })} />
              <SliderField label="Keeps for itself" help="Memory it never lends." value={d.policy.keepGb} min={0} max={8} step={0.5} defaultValue={1.5} format={(v) => `${v} GB`} onChange={(keepGb) => set({ keepGb })} />
              <SliderField label="Steps back above" help={i?.tempC !== undefined ? 'Its CPU temperature.' : 'It doesn’t report a temperature.'} value={d.policy.maxTempC} min={50} max={90} step={1} defaultValue={75} format={(v) => `${v} °C`} onChange={(maxTempC) => set({ maxTempC })} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <Dialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${d.name}?`}
        width={420}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(false)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} icon={<Trash2 className="size-3.5" />} onClick={() => void remove()}>
              Remove
            </Button>
          </>
        }
      >
        <p className="px-5 pb-2 text-[12.5px] leading-relaxed text-fg-2">It stops lending at once and forgets this PC. To use it again, pair it with a new code.</p>
      </Dialog>
    </motion.div>
  )
}

// ─── This phone (the Stitch app on Android) ──────────────────────────────────

function usePhoneLend(): PhoneLendStatus | null {
  const lend = window.stitch.phone?.lend
  const [s, setS] = useState<PhoneLendStatus | null>(null)
  useEffect(() => {
    if (!lend) return
    void lend.status().then(setS).catch(() => {})
    return lend.onChange(setS)
  }, [lend])
  return s
}

function ThisPhone({ device }: { device?: PoolDevice }): React.JSX.Element | null {
  const lend = window.stitch.phone?.lend
  const s = usePhoneLend()
  const [busy, setBusy] = useState(false)
  if (!lend || !s) return null
  const pc = s.pcName ?? 'your PC'
  const toggle = async (on: boolean): Promise<void> => {
    setBusy(true)
    try {
      await lend.setEnabled(on)
    } catch (err) {
      toast.error('Lend this phone', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const line = !s.supported
    ? 'This phone’s processor can’t run the lending build.'
    : !s.enabled
      ? s.state === 'unpaired'
        ? 'Your PC no longer knew this phone — switch it on again to lend.'
        : `Lend its memory to ${pc}’s text model — only when a model doesn’t fit the PC, and only while it’s charging. A notification shows while it’s on.`
      : s.state === 'linked'
        ? device?.lending
          ? `Holding part of ${pc}’s text model`
          : `Linked to ${pc} · ready to lend`
        : s.state === 'waiting'
          ? `Can’t reach ${pc} on this network yet — lending works over Wi-Fi or Tailscale. It keeps trying.`
          : 'Starting…'
  return (
    <motion.div variants={rise} className="rounded-2xl border border-line glass p-4 max-md:p-3.5">
      <div className="flex items-start gap-3">
        <div className={cn('clay grid size-10 shrink-0 place-items-center rounded-xl', s.enabled && 'text-accent glow-accent')}>
          <Smartphone className="size-[18px]" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold">This phone</div>
          <div className={cn('mt-0.5 text-[12px] leading-snug', s.enabled && s.state === 'waiting' ? 'text-warning' : 'text-fg-2')}>{line}</div>
          {s.enabled && <div className="mt-1 text-[11px] text-fg-3">Lends with llama.cpp {s.build} · Limits are on its card below</div>}
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          {busy && <Spinner className="size-3.5" />}
          <Switch checked={s.enabled} disabled={!s.supported || busy} onChange={(on) => void toggle(on)} />
        </div>
      </div>
    </motion.div>
  )
}

// ─── The section ─────────────────────────────────────────────────────────────

export function PoolDevices(): React.JSX.Element {
  const devices = usePoolDevices()
  const [adding, setAdding] = useState(false)
  const phoneLend = usePhoneLend()
  return (
    <div className="space-y-3">
      <SectionTitle
        icon={<Microchip />}
        action={
          !isPhone && (
            <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setAdding(true)} className="max-md:h-9">
              Add a device
            </Button>
          )
        }
      >
        Devices lending their hardware
      </SectionTitle>
      <ThisPhone device={devices?.find((d) => d.id === phoneLend?.id)} />
      {!devices?.length ? (
        <div className="rounded-xl border border-dashed border-line px-4 py-5 text-[12.5px] leading-relaxed text-fg-3">
          A Raspberry Pi, a Mac, an old laptop or a phone can lend its memory and cores — no Stitch needed on it, just Python. The text engine uses them when a model doesn’t fit this PC, and their own models run whole jobs.
        </div>
      ) : (
        <motion.div variants={stagger(0.05)} initial="initial" animate="animate" className="space-y-3">
          {devices.map((d) => (
            <DeviceCard key={d.id} d={d} />
          ))}
        </motion.div>
      )}
      <AddDevice open={adding} onClose={() => setAdding(false)} />
    </div>
  )
}
