// Settings → Automations: where the "create with AI" buttons run their models (text, images, voice —
// Auto, a GPU of this PC or a linked PC, or the CPU), how they make room, and a dry run that shows the
// plan for a prompt without loading anything. The planner is `services/flows`, the runner `lib/flows.ts`.
import { useCallback, useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { useNavigate } from 'react-router'
import { Cpu, ImageIcon, MessageSquareText, Mic2, RefreshCw, Server, Sparkles, Wand2, Workflow } from 'lucide-react'
import type { AutomationSettings as Automation, FlowHardwareInfo, FlowPlan, FlowRequest } from '@shared/flows'
import { automationOf } from '@shared/flows'
import { errorText, invoke } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { pop } from '@/lib/motion'
import { Button, Chip, IconButton } from '@/components/ui/button'
import { SwitchRow } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { SectionTitle, Spinner } from '@/components/ui/misc'
import { FlowPlanView } from '@/components/flow-plan'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

type Role = 'text' | 'images' | 'voice'

const ROLES: { key: Role; label: string; hint: string; icon: React.ReactNode }[] = [
  { key: 'text', label: 'Text', hint: 'Reading, writing and planning steps', icon: <MessageSquareText /> },
  { key: 'images', label: 'Images', hint: 'Portraits, edits and character sheets', icon: <ImageIcon /> },
  { key: 'voice', label: 'Voice', hint: 'Voice design and cloning (this PC)', icon: <Mic2 /> }
]

function HardwareRow({ role, value, hw, onChange }: { role: (typeof ROLES)[number]; value: string; hw: FlowHardwareInfo | null; onChange: (v: string) => void }): React.JSX.Element {
  const devices = (hw?.devices ?? []).filter((d) => (role.key === 'voice' ? d.pc === 'This PC' : true))
  const comfyOn = new Set((hw?.comfy ?? []).filter((c) => c.device).map((c) => c.device!))
  const cpu = role.key !== 'images'
  const known = value === 'auto' || value === 'cpu' || devices.some((d) => d.key === value)
  let hint: React.ReactNode = null
  if (role.key === 'text' && hw && !hw.textEngine && value !== 'auto') hint = 'A GPU or the CPU for text needs Stitch’s llama.cpp engine (Settings → Text engine) — until then LM Studio or your server places it.'
  else if (role.key === 'text' && value !== 'auto') hint = 'Text goes through Stitch’s llama.cpp engine there — it loads the same GGUF file LM Studio uses, on the hardware you picked.'
  else if (role.key === 'images' && hw && !comfyOn.size) hint = 'Pick a GPU once Stitch runs ComfyUI per GPU (Settings → GPUs).'
  else if (role.key === 'voice' && value === 'cpu') hint = 'Voice design on the CPU is slow — fine for a few lines.'
  if (!known) hint = 'That GPU isn’t available right now — Auto is used meanwhile.'
  return (
    <div className="space-y-3 rounded-2xl border border-line bg-white/[0.02] p-3.5">
      <div className="flex items-center gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-white/[0.04] text-fg-2 [&>svg]:size-4">{role.icon}</span>
        <div className="min-w-0">
          <div className="text-[13px] font-medium">{role.label}</div>
          <div className="text-[11.5px] text-fg-3">{role.hint}</div>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Chip active={value === 'auto' || !known} onClick={() => onChange('auto')} className="h-9 max-md:h-10">
          Auto
        </Chip>
        {devices.map((d) => {
          const noComfy = role.key === 'images' && !comfyOn.has(d.key)
          return (
            <Chip
              key={d.key}
              active={value === d.key}
              disabled={noComfy || !d.online}
              title={noComfy ? 'No ComfyUI runs on this GPU' : undefined}
              onClick={() => onChange(d.key)}
              icon={d.pc !== 'This PC' ? <Server /> : undefined}
              className={cn('h-9 max-md:h-10', (noComfy || !d.online) && 'opacity-45')}
            >
              {d.label}
              {d.pc !== 'This PC' && <span className="text-fg-3">· {d.pc}</span>}
              <span className="text-[11px] text-fg-3 tabular-nums">{formatBytes(d.free)} free</span>
            </Chip>
          )
        })}
        {cpu && (
          <Chip active={value === 'cpu'} onClick={() => onChange('cpu')} icon={<Cpu />} className="h-9 max-md:h-10">
            CPU
          </Chip>
        )}
        {!hw && <Spinner className="size-3.5 self-center text-fg-3" />}
      </div>
      <AnimatePresence initial={false}>
        {hint && (
          <motion.p key={String(hint)} initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="text-[11.5px] leading-snug text-fg-3">
            {hint}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}

const EXAMPLE = 'anime swordswoman with silver hair in a rainy neon street'

function TryIt(): React.JSX.Element {
  const [prompt, setPrompt] = useState('')
  const [parts, setParts] = useState({ text: true, images: true, sheets: false, voice: false })
  const [plan, setPlan] = useState<FlowPlan | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (): Promise<void> => {
    setBusy(true)
    try {
      const intent = prompt.trim() || EXAMPLE
      const req: FlowRequest = {
        kind: 'settings-preview',
        label: 'Try it',
        prompt: intent,
        consent: 'ask',
        needs: {
          text: parts.text ? { purpose: 'extract', calls: 3 } : undefined,
          image: parts.images ? { intent } : undefined,
          edit: parts.sheets ? { intent } : undefined,
          voice: parts.voice ? { design: true } : undefined
        }
      }
      const p = await invoke('flow:plan', req)
      // Only a preview: nothing is loaded or unloaded.
      void invoke('flow:done', p.id)
      setPlan(p)
    } catch (err) {
      toast.error('Couldn’t plan it', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const toggle = (k: keyof typeof parts): void => setParts((p) => ({ ...p, [k]: !p[k] }))
  return (
    <div className="space-y-3 rounded-2xl border border-line bg-white/[0.02] p-3.5">
      <div className="text-[12.5px] text-fg-2">What would an automation use for this, right now? Only plans — nothing loads or unloads.</div>
      <div className="flex gap-2 max-md:flex-col">
        <Input value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={EXAMPLE} className="flex-1 max-md:h-10 max-md:flex-none" onKeyDown={(e) => e.key === 'Enter' && void run()} />
        <Button variant="primary" icon={<Sparkles className="size-3.5" />} loading={busy} onClick={() => void run()} className="max-md:h-10">
          Plan it
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        <Chip active={parts.text} onClick={() => toggle('text')} icon={<MessageSquareText />}>
          Text
        </Chip>
        <Chip active={parts.images} onClick={() => toggle('images')} icon={<ImageIcon />}>
          Images
        </Chip>
        <Chip active={parts.sheets} onClick={() => toggle('sheets')} icon={<Wand2 />}>
          Sheets
        </Chip>
        <Chip active={parts.voice} onClick={() => toggle('voice')} icon={<Mic2 />}>
          Voice
        </Chip>
      </div>
      <AnimatePresence mode="wait" initial={false}>
        {plan && (
          <motion.div key={plan.id} variants={pop} initial="initial" animate="animate" exit="exit">
            <div className="mb-2 text-[12px] text-fg-3">{plan.summary}</div>
            <FlowPlanView plan={plan} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

export function AutomationSettings(): React.JSX.Element {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const navigate = useNavigate()
  const cfg = automationOf(settings)
  const [hw, setHw] = useState<FlowHardwareInfo | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setHw(await invoke('flow:hardware'))
    } catch {
      /* keep the last reading */
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const set = (patch: Partial<Automation>): void => void update({ automation: { ...cfg, ...patch } })

  return (
    <div className="space-y-8">
      <div>
        <SectionTitle
          icon={<Workflow />}
          action={
            <IconButton label="Refresh" size="sm" onClick={() => void load()}>
              {loading ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
            </IconButton>
          }
        >
          Automations
        </SectionTitle>
        <p className="mt-1 text-[12.5px] leading-relaxed text-fg-3">
          The “create with AI” buttons — Character Studio, story characters, See / Animate / Narrate (and the automatic ones after each turn), covers, Generate scenario, Extend, Enhance, character sheets, the profile avatar, and the chat’s image, video and voice tools — plan before they start: which models fit what you asked for, which are loaded, and where each one runs, so a large text model never tries to load onto a GPU that’s full with an image model. Generating by hand, story turns and chatting aren’t affected. In a story, automations never unload the story’s own model and never stop to ask.
        </p>
      </div>

      <div>
        <SectionTitle>Hardware</SectionTitle>
        <p className="mt-1 text-[12.5px] text-fg-3">Auto places each part where there’s room, keeping text and images on different GPUs when it can. Linked PCs’ GPUs show here once they’re shared (Settings → Computers).</p>
        <div className="mt-4 space-y-2.5">
          {ROLES.map((r) => (
            <HardwareRow key={r.key} role={r} value={cfg[r.key]} hw={hw} onChange={(v) => set({ [r.key]: v } as Partial<Automation>)} />
          ))}
        </div>
        {hw && !hw.textEngine && (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-white/[0.02] px-3.5 py-2.5 text-[12px] text-fg-3">
            <span>Stitch’s llama.cpp engine isn’t set up — text then runs wherever LM Studio or Ollama puts it.</span>
            <Button size="sm" variant="ghost" onClick={() => navigate('/settings?tab=engine')}>
              Text engine
            </Button>
          </div>
        )}
      </div>

      <div>
        <SectionTitle>Making room</SectionTitle>
        <div className="mt-3 space-y-4 rounded-2xl border border-line p-4">
          <SwitchRow
            label="Make room automatically"
            help="Unload idle models — ComfyUI’s cache, Stitch’s own text and voice engines — when a step needs their memory, and let text and images take turns on a shared GPU. They load again when next used."
            checked={cfg.makeRoom}
            onChange={(makeRoom) => set({ makeRoom })}
          />
          <SwitchRow
            label="Unload models I loaded in LM Studio / Ollama"
            help={cfg.unloadUserModels ? 'Without asking.' : 'Off: Stitch asks first. Automatic mode (nobody clicked) never unloads them.'}
            checked={cfg.unloadUserModels}
            disabled={!cfg.makeRoom}
            onChange={(unloadUserModels) => set({ unloadUserModels })}
          />
          <SwitchRow
            label="Prefer models that are already loaded"
            help="Use a loaded model when it fits the job — no waiting for a load. A story’s characters keep one look either way."
            checked={cfg.preferLoaded}
            onChange={(preferLoaded) => set({ preferLoaded })}
          />
          <SwitchRow
            label="Show the plan before running"
            help={cfg.showPlan ? 'Each run waits for Run.' : 'Off: a short note says what runs where, with Details.'}
            checked={cfg.showPlan}
            onChange={(showPlan) => set({ showPlan })}
          />
        </div>
      </div>

      <div>
        <SectionTitle>Music studio</SectionTitle>
        <div className="mt-3 rounded-2xl border border-line p-4">
          <SwitchRow
            label="Smart model management"
            help={
              cfg.music
                ? 'Create and the Remix / Edit AI actions plan which models run where and make room on your GPUs before each song.'
                : 'Off: songs go straight to the queue with your default text model — no plan, nothing unloaded. The switch is also on the music studio’s Create panel.'
            }
            checked={cfg.music}
            onChange={(music) => set({ music })}
          />
        </div>
      </div>

      <div>
        <SectionTitle icon={<Sparkles />}>Try it</SectionTitle>
        <div className="mt-3">
          <TryIt />
        </div>
      </div>
    </div>
  )
}
