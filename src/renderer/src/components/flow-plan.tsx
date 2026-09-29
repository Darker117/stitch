// Automation plans (lib/flows.ts): what a "create with AI" run uses and where. `FlowPlanView` draws a
// plan (also in Settings → Automations → Try it); `askFlowPlan` shows it before running (Settings →
// Automations → Show the plan) or asks before unloading models the user loaded; `showFlowPlan` opens it
// from the plan toast. The dialog lives in its own small root, mounted on first use, so any feature can
// start a flow without a host in its tree.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, ArrowLeftRight, ChevronDown, Clapperboard, Eraser, ImageIcon, MessageSquareText, Mic2, Music, Server, Wand2 } from 'lucide-react'
import { create } from 'zustand'
import type { FlowAction, FlowImagePlan, FlowPlan } from '@shared/flows'
import { cn, formatBytes } from '@/lib/utils'
import { rise, spring, stagger } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'

const PHASE: Record<FlowAction['phase'], string> = { start: 'Now', text: 'Before the text steps', images: 'Before the images', video: 'Before the clips', voice: 'Before the voice', audio: 'Before the music' }

function Row({ icon, title, name, where, reason, badges }: { icon: React.ReactNode; title: string; name: string; where?: string; reason?: string; badges?: React.ReactNode }): React.JSX.Element {
  return (
    <motion.div variants={rise} className="flex items-start gap-3 border-b border-line px-3.5 py-3 last:border-b-0">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-white/[0.04] text-fg-2 [&>svg]:size-4">{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="label-caps">{title}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[13px] font-medium">
          <span className="min-w-0 break-words">{name}</span>
          {where && (
            <Badge tone="accent" className="max-w-full truncate">
              {where}
            </Badge>
          )}
          {badges}
        </div>
        {reason && <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">{reason}</div>}
      </div>
    </motion.div>
  )
}

function imageRow(title: string, icon: React.ReactNode, p: FlowImagePlan): React.JSX.Element {
  return (
    <Row
      key={title}
      icon={icon}
      title={title}
      name={p.model ? `${p.recipeName} · ${p.model.replace(/^.*[\\/]/, '').replace(/\.safetensors$/i, '')}` : p.recipeName}
      where={p.where}
      reason={p.reason}
      badges={p.loaded ? <Badge tone="success">Loaded</Badge> : p.bytes ? <Badge>~{formatBytes(p.bytes)}</Badge> : undefined}
    />
  )
}

/** A plan: what runs where and why, the steps that make room, and warnings. */
export function FlowPlanView({ plan, className }: { plan: FlowPlan; className?: string }): React.JSX.Element {
  const [gpus, setGpus] = useState(false)
  const steps = plan.actions.filter((a) => a.kind !== 'llama-pin' || !/^Keep /.test(a.label))
  return (
    <div className={cn('space-y-3', className)}>
      <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="overflow-hidden rounded-2xl border border-line bg-white/[0.02]">
        {plan.text && (
          <Row
            icon={<MessageSquareText />}
            title="Text"
            name={plan.text.name}
            where={plan.text.where}
            reason={plan.text.reason}
            badges={
              <>
                {plan.text.loaded && <Badge tone="success">Loaded</Badge>}
                {plan.text.via && <Badge>via llama.cpp</Badge>}
                {plan.text.slow && <Badge tone="warning">Slow</Badge>}
              </>
            }
          />
        )}
        {plan.image && imageRow('Images', <ImageIcon />, plan.image)}
        {plan.edit && plan.edit.recipeId !== plan.image?.recipeId && imageRow(plan.image ? 'Edits & sheets' : 'Images', <Wand2 />, plan.edit)}
        {plan.video && imageRow('Clips', <Clapperboard />, plan.video)}
        {plan.audio && imageRow('Music', <Music />, plan.audio)}
        {plan.voice && <Row icon={<Mic2 />} title="Voice" name="Stitch Voice" where={plan.voice.where} reason={plan.voice.reason} />}
        {!plan.text && !plan.image && !plan.edit && !plan.video && !plan.voice && !plan.audio && <div className="px-3.5 py-3 text-[12.5px] text-fg-3">Nothing to load for this.</div>}
      </motion.div>

      {plan.sequence && (
        <div className="flex items-start gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-[12px] text-fg-2">
          <ArrowLeftRight className="mt-0.5 size-3.5 shrink-0 text-accent" />
          <span>
            Takes turns: {plan.sequence.map((p) => (p === 'images' ? 'images' : p === 'video' ? 'clips' : p === 'audio' ? 'music' : p)).join(' ↔ ')} share a GPU, so one waits for the other’s steps to finish.
          </span>
        </div>
      )}

      {steps.length > 0 && (
        <div className="rounded-2xl border border-line bg-white/[0.02] p-3">
          <div className="label-caps flex items-center gap-1.5">
            <Eraser className="size-3" /> Steps
          </div>
          <ul className="mt-2 space-y-1.5">
            {steps.map((a) => (
              <li key={a.id} className="flex items-start justify-between gap-3 text-[12px]">
                <span className="min-w-0 text-fg-2">
                  {a.label}
                  {a.bytes ? <span className="text-fg-3"> · {formatBytes(a.bytes)}</span> : null}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {a.ask && <Badge tone="warning">Asks you</Badge>}
                  <span className="text-[11px] whitespace-nowrap text-fg-3">{PHASE[a.phase]}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {plan.notes.length > 0 && (
        <div className="space-y-1.5 rounded-2xl border border-warning/25 bg-warning/[0.06] p-3">
          {plan.notes.map((n) => (
            <div key={n} className="flex items-start gap-2 text-[12px] leading-snug text-fg-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
              <span>{n}</span>
            </div>
          ))}
        </div>
      )}

      {plan.devices.length > 0 && (
        <div>
          <button onClick={() => setGpus((g) => !g)} className="flex items-center gap-1.5 rounded-md px-1 py-1 text-[12px] text-fg-3 transition-colors hover:text-fg-2">
            <motion.span animate={{ rotate: gpus ? 0 : -90 }} transition={spring}>
              <ChevronDown className="size-3.5" />
            </motion.span>
            GPUs right now
          </button>
          <AnimatePresence initial={false}>
            {gpus && (
              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25 }} className="overflow-hidden">
                <div className="mt-1 grid grid-cols-2 gap-2 max-md:grid-cols-1">
                  {plan.devices.map((d) => {
                    const pct = d.total ? d.used / d.total : 0
                    return (
                      <div key={d.key} className={cn('rounded-xl border border-line bg-white/[0.02] px-3 py-2.5', !d.online && 'opacity-50')}>
                        <div className="flex items-baseline justify-between gap-2 text-[12px]">
                          <span className="flex min-w-0 items-center gap-1 truncate font-medium">
                            {d.pc !== 'This PC' && <Server className="size-3 shrink-0 text-fg-3" />}
                            {d.label}
                            {d.pc !== 'This PC' && <span className="font-normal text-fg-3">· {d.pc}</span>}
                          </span>
                          <span className="shrink-0 text-fg-3 tabular-nums">{formatBytes(d.free)} free</span>
                        </div>
                        <div className="relative mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.08]">
                          <motion.div className={cn('h-full rounded-full', pct > 0.9 ? 'bg-danger' : 'bg-grad')} initial={false} animate={{ width: `${Math.max(1.5, pct * 100)}%` }} transition={spring} />
                        </div>
                        {d.holders.length > 0 && <div className="mt-1.5 truncate text-[11px] text-fg-3">{d.holders.map((h) => `${h.label}${h.bytes ? ` ${formatBytes(h.bytes)}` : ''}`).join(' · ')}</div>}
                      </div>
                    )
                  })}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
    </div>
  )
}

// ─── Dialog host ─────────────────────────────────────────────────────────────

export type FlowAnswer = 'run' | 'keep' | 'cancel'
type Mode = 'plan' | 'consent' | 'view'

interface DialogState {
  plan?: FlowPlan
  mode?: Mode
  open: boolean
  resolve?: (a: FlowAnswer) => void
}

const useFlowDialog = create<DialogState>(() => ({ open: false }))

function answer(a: FlowAnswer): void {
  const s = useFlowDialog.getState()
  s.resolve?.(a)
  useFlowDialog.setState({ open: false, resolve: undefined })
}

function FlowDialogHost(): React.JSX.Element {
  const { plan, mode, open } = useFlowDialog()
  const asks = plan?.actions.filter((a) => a.ask) ?? []
  const title = mode === 'consent' ? 'Make room for this?' : mode === 'plan' ? `Before ${plan?.label ? `“${plan.label}”` : 'it'} runs` : 'Automation plan'
  const description =
    mode === 'consent'
      ? 'It needs memory that models you loaded are using. Unload them for this run, or keep them and run with what fits.'
      : mode === 'plan'
        ? 'Which models it uses and where they run.'
        : plan?.label
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && answer('cancel')}
      title={title}
      description={description}
      width={560}
      footer={
        mode === 'view' ? (
          <Button onClick={() => answer('cancel')}>Close</Button>
        ) : (
          <>
            <Button variant="ghost" onClick={() => answer('cancel')}>
              Cancel
            </Button>
            {asks.length > 0 && <Button onClick={() => answer('keep')}>Keep them loaded</Button>}
            <Button variant="primary" onClick={() => answer('run')}>
              {asks.length ? 'Unload and run' : 'Run'}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-3 p-5 max-md:p-4">
        {mode === 'consent' && asks.length > 0 && (
          <ul className="space-y-1.5 rounded-2xl border border-warning/25 bg-warning/[0.06] p-3">
            {asks.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-3 text-[12.5px]">
                <span className="min-w-0 font-medium">{a.label}</span>
                {a.bytes ? <span className="shrink-0 text-fg-3 tabular-nums">{formatBytes(a.bytes)}</span> : null}
              </li>
            ))}
          </ul>
        )}
        {plan && <FlowPlanView plan={plan} />}
      </div>
    </Dialog>
  )
}

let mounted = false

function ensureHost(): void {
  if (mounted || typeof document === 'undefined') return
  mounted = true
  const el = document.createElement('div')
  el.id = 'stitch-flow-plan'
  document.body.appendChild(el)
  createRoot(el).render(<FlowDialogHost />)
}

/** Show a plan and wait: 'run', 'keep' (run without unloading the user's models) or 'cancel'. */
export function askFlowPlan(plan: FlowPlan, mode: 'plan' | 'consent'): Promise<FlowAnswer> {
  ensureHost()
  return new Promise((resolve) => {
    useFlowDialog.getState().resolve?.('cancel')
    useFlowDialog.setState({ plan, mode, open: true, resolve })
  })
}

/** Open a plan's details (from the plan toast). */
export function showFlowPlan(plan: FlowPlan): void {
  ensureHost()
  useFlowDialog.getState().resolve?.('cancel')
  useFlowDialog.setState({ plan, mode: 'view', open: true, resolve: undefined })
}
