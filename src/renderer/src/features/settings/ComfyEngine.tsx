// Settings → GPUs → ComfyUI: Stitch's own ComfyUI (`@shared/comfy-engine`) — set it up, which ComfyUI runs, start with
// Stitch, updates (by hand or by themselves, back to the version before), and an address other apps can use.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUpCircle, Check, Copy, ExternalLink, FolderOpen, HardDrive, MoreHorizontal, RotateCcw, ScrollText, Share2, Trash2, Workflow } from 'lucide-react'
import { COMFY_ENGINE_GB, COMFY_EXPOSE_PORT, hasFastKernels, torchLabel, type ComfyEnginePlace, type ComfyEngineStatus } from '@shared/comfy-engine'
import { errorText, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { isPhone } from '@/lib/platform'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, Switch, SwitchRow } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { Badge, Field, ProgressBar, SectionTitle, Spinner } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuSeparator, Select } from '@/components/ui/overlay'
import { useComfyEngine } from '@/stores/comfy-engine'
import { useGen } from '@/stores/gen'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

const run = (label: string, fn: () => Promise<unknown>): void => {
  void fn().catch((err) => {
    if (!/canceled/i.test(errorText(err))) toast.error(label, errorText(err))
  })
}

/** Where it goes: drives with their free space (the suggested one first picked). */
export function EnginePlacePicker({ value, onChange, needGb }: { value?: string; onChange: (dir: string) => void; needGb: number }): React.JSX.Element {
  const [places, setPlaces] = useState<ComfyEnginePlace[]>([])
  useEffect(() => {
    void invoke('comfyEngine:places')
      .then((p) => {
        setPlaces(p)
        const pick = p.find((x) => x.suggested) ?? p[0]
        if (!value && pick) onChange(pick.dir)
      })
      .catch(() => setPlaces([]))
  }, [])
  return (
    <Select
      value={value}
      onChange={onChange}
      triggerIcon={<HardDrive className="size-3.5" />}
      options={places.map((p) => ({
        value: p.dir,
        label: p.dir,
        hint: `${p.drive} · ${p.freeGb} GB free${p.exists ? ' · already there' : p.freeGb < needGb + 5 ? ' · too little room' : ''}`,
        disabled: !p.exists && p.freeGb < needGb + 2
      }))}
    />
  )
}

/** The install as it goes: steps, the current one's progress, the last lines of its log. */
export function EngineProgress({ status, onCancel }: { status: ComfyEngineStatus; onCancel?: () => void }): React.JSX.Element | null {
  const a = status.activity
  if (!status.busy) return null
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2.5 text-[12.5px]">
        <Spinner className="size-4" />
        <span className="min-w-0 flex-1 truncate font-medium">{a?.label ?? 'Working…'}</span>
        {a && (
          <span className="shrink-0 text-[11.5px] text-fg-3 tabular-nums">
            Step {a.step} of {a.steps}
          </span>
        )}
        {onCancel && (
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
      <ProgressBar value={a ? (a.step - 1 + (a.progress ?? 0.35)) / a.steps : undefined} />
      {a && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-fg-3">
          {a.stepNames.map((n, i) => (
            <span key={n} className={cn('flex items-center gap-1', i + 1 < a.step && 'text-fg-2', i + 1 === a.step && 'text-fg')}>
              {i + 1 < a.step ? <Check className="size-3 text-accent" strokeWidth={3} /> : <span className={cn('size-1.5 rounded-full', i + 1 === a.step ? 'bg-accent' : 'bg-white/15')} />}
              {n}
            </span>
          ))}
        </div>
      )}
      <pre className="selectable milled max-h-28 overflow-auto rounded-lg p-2.5 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-fg-3">{status.log.slice(-6).join('\n') || ' '}</pre>
    </div>
  )
}

/**
 * A model needs a newer ComfyUI than the one running (MOSS-Image: 0.42+): Stitch's own ComfyUI is the way — set it
 * up, switch to it, or update it — never another app.
 */
export function ComfyTooOld({ needs, className }: { needs: string[]; className?: string }): React.JSX.Element {
  const status = useComfyEngine()
  const update = useSettings((s) => s.update)
  const go = (): void => {
    location.hash = '#/settings?tab=gpus'
  }
  const inst = status?.installed
  const what = needs.join(', ')
  if (inst && status.inUse)
    return (
      <div className={cn('space-y-2 text-[11.5px] leading-relaxed text-fg-3', className)}>
        <p>
          Needs {what} — Stitch’s ComfyUI is {inst.version}. {status.update.available ? `ComfyUI ${status.update.latest} is out.` : 'Check for a newer one.'}
        </p>
        <Button size="sm" variant="secondary" icon={<ArrowUpCircle className="size-3.5" />} onClick={status.update.available ? () => run('Couldn’t update ComfyUI', () => invoke('comfyEngine:update', status.update.latest ?? null)) : go}>
          {status.update.available ? `Update to ${status.update.latest}` : 'Updates in Settings → GPUs'}
        </Button>
      </div>
    )
  if (inst)
    return (
      <div className={cn('space-y-2 text-[11.5px] leading-relaxed text-fg-3', className)}>
        <p>
          Needs {what} — your ComfyUI is older. Stitch’s own is {inst.version}.
        </p>
        <Button size="sm" variant="secondary" onClick={() => void update({ comfyEngine: { use: 'bundled' } }).then(() => invoke('gpu:apply'))}>
          Use Stitch’s ComfyUI {inst.version}
        </Button>
      </div>
    )
  return (
    <div className={cn('space-y-2 text-[11.5px] leading-relaxed text-fg-3', className)}>
      <p>
        Needs {what} — your ComfyUI is older.{status?.bundled ? ` Stitch brings ComfyUI ${status.bundled}: set it up once and it runs this.` : ''}
      </p>
      <Button size="sm" variant="secondary" onClick={go}>
        Set up Stitch’s ComfyUI
      </Button>
    </div>
  )
}

export function ComfyEnginePanel(): React.JSX.Element | null {
  const status = useComfyEngine()
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const comfy = useGen((s) => s.comfy)
  const [dir, setDir] = useState<string>()
  const [logOpen, setLogOpen] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [port, setPort] = useState('')
  const [cors, setCors] = useState('')
  const eng = settings.comfyEngine ?? {}
  const expose = eng.expose ?? {}
  useEffect(() => setPort(String(expose.port ?? COMFY_EXPOSE_PORT)), [expose.port])
  useEffect(() => setCors(expose.cors ?? ''), [expose.cors])
  if (!status || isPhone) return null

  const inst = status.installed
  const busy = !!status.busy
  const need = status.backend === 'rocm' ? COMFY_ENGINE_GB.rocm : status.gpu ? COMFY_ENGINE_GB.cuda : COMFY_ENGINE_GB.cpu
  const setExpose = (patch: typeof expose): void => void update({ comfyEngine: { expose: { ...expose, ...patch } } })
  const local = comfy.filter((c) => !c.node)

  return (
    <div>
      <SectionTitle
        icon={<Workflow />}
        action={
          inst && (
            <Menu
              align="end"
              trigger={
                <IconButton label="ComfyUI options" size="sm" variant="ghost">
                  <MoreHorizontal />
                </IconButton>
              }
            >
              <MenuItem icon={<FolderOpen />} onSelect={() => void invoke('comfyEngine:openFolder')}>
                Open its folder
              </MenuItem>
              <MenuItem icon={<ScrollText />} onSelect={() => setLogOpen(true)}>
                Setup and update log
              </MenuItem>
              {inst.previous && (
                <MenuItem icon={<RotateCcw />} disabled={busy} onSelect={() => run('Couldn’t go back', () => invoke('comfyEngine:rollback'))} description={`Back to ComfyUI ${inst.previous.version}`}>
                  Use the version before
                </MenuItem>
              )}
              {inst.torchBefore && (
                <MenuItem icon={<RotateCcw />} disabled={busy} onSelect={() => run('Couldn’t go back', () => invoke('comfyEngine:rollbackTorch'))} description={`Back to ${torchLabel(inst.torchBefore.torch)}`}>
                  Use the PyTorch before
                </MenuItem>
              )}
              <MenuSeparator />
              <MenuItem icon={<Trash2 />} danger disabled={busy} onSelect={() => setRemoveOpen(true)}>
                Remove Stitch’s ComfyUI…
              </MenuItem>
            </Menu>
          )
        }
      >
        ComfyUI
      </SectionTitle>
      <p className="mt-1 text-[12.5px] text-fg-3">Stitch brings its own ComfyUI for pictures, clips, music and 3D — nothing else to install. It runs one per GPU you pick below.</p>

      <div className="mt-4 space-y-4 rounded-2xl border border-line p-4">
        {!inst && !busy && (
          <div className="space-y-3">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-semibold">Set up ComfyUI {status.bundled ?? ''}</div>
                <div className="mt-0.5 text-[12px] text-fg-3">
                  Downloads Python and PyTorch {status.backend === 'rocm' ? 'for your AMD GPU (ROCm)' : status.gpu ? 'for your NVIDIA GPU' : 'for the CPU (no GPU it can use was found — slow)'} once — about {need} GB.
                  {status.external ? ` Until then Stitch uses your ComfyUI in ${status.external}.` : ''}
                </div>
              </div>
            </div>
            {status.bundled ? (
              <div className="flex items-end gap-2 max-md:flex-col max-md:items-stretch">
                <Field label="Where" className="min-w-0 flex-1">
                  <EnginePlacePicker value={dir} onChange={setDir} needGb={need} />
                </Field>
                <Button variant="primary" icon={<ArrowUpCircle className="size-3.5" />} onClick={() => run('Couldn’t set up ComfyUI', () => invoke('comfyEngine:install', dir ? { dir } : null))}>
                  Set up ComfyUI
                </Button>
              </div>
            ) : (
              <p className="text-[12px] text-warning">This copy of Stitch was built without ComfyUI (a dev checkout: run npm run comfyui).</p>
            )}
            {status.error && <p className="text-[12px] text-danger">{status.error}</p>}
          </div>
        )}

        <EngineProgress status={status} onCancel={status.busy === 'removing' ? undefined : () => void invoke('comfyEngine:cancel')} />

        {inst && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold">ComfyUI {inst.version}</span>
              <Badge tone={status.inUse ? 'accent' : 'outline'}>{status.inUse ? 'In use' : 'Not in use'}</Badge>
              <span className="text-[11.5px] text-fg-3">
                {torchLabel(inst.torch)} · Python {inst.python}
              </span>
            </div>
            <div className="truncate text-[11.5px] text-fg-3" title={status.root}>
              {status.root}
            </div>
            {status.external && (
              <Field label="Which ComfyUI Stitch runs" help={status.inUse ? 'Its custom nodes and workflows are its own; your models stay where they are.' : `Stitch runs your ComfyUI in ${status.external}.`}>
                <Segmented
                  value={status.inUse ? 'bundled' : 'external'}
                  onChange={(v) => void update({ comfyEngine: { use: v } }).then(() => invoke('gpu:apply'))}
                  items={[
                    { value: 'bundled', label: 'Stitch’s own' },
                    { value: 'external', label: 'My ComfyUI' }
                  ]}
                />
              </Field>
            )}
            {status.error && !busy && <p className="text-[12px] text-danger">{status.error}</p>}
          </>
        )}

        <SwitchRow
          label="Start with Stitch"
          help="ComfyUI starts when Stitch opens. Stopping it yourself keeps it stopped until something needs it."
          checked={eng.autoStart ?? (status.inUse ? true : settings.comfyAutoLaunch)}
          onChange={(v) => void update({ comfyEngine: { autoStart: v }, comfyAutoLaunch: v })}
        />
      </div>

      {inst && status.inUse && <UpdateCard status={status} />}

      {(inst || status.external) && (
        <div className="mt-4 space-y-4 rounded-2xl border border-line p-4">
          <SwitchRow
            label={
              <span className="flex items-center gap-1.5">
                <Share2 className="size-3" /> Let other apps use it
              </span>
            }
            help="Krita AI, SillyTavern, scripts or a browser reach Stitch’s ComfyUI at one address. It has no sign-in: on your network, anyone on it can run workflows and install custom nodes."
            checked={!!expose.on}
            onChange={(v) => setExpose({ on: v })}
          />
          <AnimatePresence initial={false}>
            {expose.on && (
              <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto', transitionEnd: { overflow: 'visible' } }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="space-y-3 overflow-hidden">
                <div className="grid grid-cols-[auto_120px] items-end gap-3 max-md:grid-cols-1">
                  <Field label="Reachable from">
                    <Segmented
                      value={expose.host === 'lan' ? 'lan' : 'local'}
                      onChange={(v) => setExpose({ host: v })}
                      items={[
                        { value: 'local', label: 'This PC' },
                        { value: 'lan', label: 'My network' }
                      ]}
                    />
                  </Field>
                  <Field label="Port">
                    <Input
                      value={port}
                      inputMode="numeric"
                      onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
                      onBlur={() => {
                        const n = Number(port)
                        if (n >= 1024 && n < 65536 && n !== expose.port) setExpose({ port: n })
                        else setPort(String(expose.port ?? COMFY_EXPOSE_PORT))
                      }}
                    />
                  </Field>
                </div>
                <Field label="Web pages allowed" help="Pages that may call it from a browser: * for any, or addresses separated by commas (https://example.com). Empty = apps only, and ComfyUI’s own page.">
                  <Input value={cors} placeholder="Apps only" onChange={(e) => setCors(e.target.value)} onBlur={() => cors !== (expose.cors ?? '') && setExpose({ cors: cors.trim() })} />
                </Field>
                {local.length > 1 && (
                  <Field label="Which ComfyUI answers">
                    <Select
                      value={expose.target ?? ''}
                      onChange={(v) => setExpose({ target: v || undefined })}
                      options={[{ value: '', label: 'The first one running' }, ...local.map((c) => ({ value: c.connectorId, label: c.name }))]}
                    />
                  </Field>
                )}
                {status.expose.error ? (
                  <p className="text-[12px] text-danger">{status.expose.error}</p>
                ) : (
                  <div className="space-y-1.5">
                    {status.expose.urls.map((u) => (
                      <div key={u} className="milled flex items-center gap-2 rounded-lg py-1 pr-1 pl-3">
                        <span className="selectable min-w-0 flex-1 truncate font-mono text-[12px]">{u}</span>
                        <IconButton
                          label="Copy address"
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            void navigator.clipboard.writeText(u).then(() => toast.success('Copied', u))
                          }}
                        >
                          <Copy />
                        </IconButton>
                      </div>
                    ))}
                    <p className="text-[11.5px] text-fg-3">{status.expose.target ? `Answering: ${status.expose.target.name}` : 'Answers once ComfyUI is running.'}</p>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      <Dialog open={logOpen} onOpenChange={setLogOpen} title="ComfyUI · setup and update log" width={820}>
        <pre className="selectable max-h-[60vh] overflow-auto p-5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2">{status.log.join('\n') || 'Nothing yet.'}</pre>
      </Dialog>
      <Dialog open={removeOpen} onOpenChange={setRemoveOpen} title="Remove Stitch’s ComfyUI?" width={460}>
        <div className="space-y-4 p-5">
          <p className="text-[12.5px] text-fg-2">Its code and Python ({need} GB or so) are deleted. Your models, pictures and clips stay. Stitch can set it up again any time.</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setRemoveOpen(false)}>
              Keep it
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setRemoveOpen(false)
                run('Couldn’t remove ComfyUI', () => invoke('comfyEngine:remove', { data: true }))
              }}
            >
              Remove with its custom nodes
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setRemoveOpen(false)
                run('Couldn’t remove ComfyUI', () => invoke('comfyEngine:remove', { data: false }))
              }}
            >
              Remove
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  )
}

function UpdateCard({ status }: { status: ComfyEngineStatus }): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const [checking, setChecking] = useState(false)
  const u = status.update
  const busy = !!status.busy
  const check = (): void => {
    setChecking(true)
    void invoke('comfyEngine:checkUpdate').finally(() => setChecking(false))
  }
  // A check when the panel first shows, if the last one is old.
  useEffect(() => {
    if (!u.checkedAt || Date.now() - u.checkedAt > 6 * 3600_000) check()
  }, [])
  return (
    <div className="mt-4 space-y-4 rounded-2xl border border-line p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold">{u.available ? `ComfyUI ${u.latest} is out` : u.latest ? 'Up to date' : 'Updates'}</div>
          <div className="mt-0.5 text-[12px] text-fg-3">
            {u.available
              ? 'Stitch installs it next to the one you have, checks its own recipes against it and switches once your renders are done.'
              : u.error
                ? `Couldn’t check: ${u.error}`
                : u.checkedAt
                  ? `Checked ${new Date(u.checkedAt).toLocaleString()}`
                  : 'Not checked yet'}
          </div>
          {u.failed && u.failed.version === u.latest && <div className="mt-1 text-[12px] text-warning">{u.failed.version} didn’t pass: {u.failed.error}</div>}
        </div>
        {u.url && u.available && (
          <Button size="sm" variant="ghost" icon={<ExternalLink className="size-3.5" />} onClick={() => window.open(u.url, '_blank')}>
            What’s new
          </Button>
        )}
        {u.available ? (
          <Button size="sm" variant="primary" disabled={busy} icon={<ArrowUpCircle className="size-3.5" />} onClick={() => run('Couldn’t update ComfyUI', () => invoke('comfyEngine:update', u.latest ?? null))}>
            Update to {u.latest}
          </Button>
        ) : (
          <Button size="sm" variant="secondary" loading={checking} disabled={busy} onClick={check}>
            Check now
          </Button>
        )}
      </div>
      <label className="flex items-center justify-between gap-4">
        <span className="text-[12.5px] text-fg-2">Update by itself when a new ComfyUI is out</span>
        <Switch checked={!!settings.comfyEngine?.autoUpdate} onChange={(v) => void update({ comfyEngine: { autoUpdate: v } })} />
      </label>
      <TorchRow status={status} />
    </div>
  )
}

/** PyTorch and CUDA (ROCm on AMD cards): kept at the newest for this PC by themselves; this says where they stand and does it now. */
function TorchRow({ status }: { status: ComfyEngineStatus }): React.JSX.Element | null {
  const inst = status.installed
  const t = status.torch
  const busy = !!status.busy
  if (!inst) return null
  const rocm = inst.variant === 'rocm'
  const slow = inst.variant !== 'cpu' && !rocm && !hasFastKernels(inst.cuda)
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold">{t.available && t.latest ? `${torchLabel(t.latest)} is out` : torchLabel(inst.torch)}</div>
        <div className="mt-0.5 text-[12px] text-fg-3">
          {t.available
            ? `Stitch downloads it (about ${rocm || /\+rocm/.test(t.latest ?? '') ? 4 : 3} GB), tests ComfyUI on it and switches once your renders are done.`
            : t.error
              ? `Couldn’t check: ${t.error}`
              : rocm
                ? 'Stitch keeps PyTorch and AMD’s ROCm at the newest for your GPU.'
                : 'Stitch keeps PyTorch and CUDA at the newest for your GPU and driver.'}
        </div>
        {inst.gpuSeen === false && (
          <div className="mt-1 text-[12px] text-warning">
            PyTorch doesn’t see your GPU, so ComfyUI runs on the processor. Updating the {rocm ? 'AMD graphics driver (AMD Software: Adrenalin Edition)' : 'NVIDIA driver'} usually fixes it — Stitch looks again each time it starts.
          </div>
        )}
        {slow && <div className="mt-1 text-[12px] text-warning">This build leaves ComfyUI’s fast GPU kernels off, so int8 models run several times slower.</div>}
        {t.failed && t.failed.version === t.latest && (
          <div className="mt-1 text-[12px] text-warning">
            {t.failed.version} didn’t pass: {t.failed.error}
          </div>
        )}
      </div>
      {t.available && (
        <Button size="sm" variant="primary" disabled={busy} icon={<ArrowUpCircle className="size-3.5" />} onClick={() => run('Couldn’t update PyTorch', () => invoke('comfyEngine:updateTorch'))}>
          Update now
        </Button>
      )}
    </div>
  )
}
