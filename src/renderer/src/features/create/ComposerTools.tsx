// The composer's agent controls: the approval pill (how the chat's agent actions are approved, `@shared/approvals`),
// the tray under the box — Choose project (the workspace folder the agent works in + the Stitch project), Files
// (attach any file; the agent reads them) and Plugins (skills on / off for this chat), and on its right the model's
// effort (up to Ultra — Ultracode in code chats — with the chat's workflow budget) — and the progress strip of a
// long harness turn (steps, elapsed, the plan, Stop).
import { forwardRef, useEffect, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ChevronDown, CircleOff, Files, Folder, FolderOpen, FolderPlus, ImageIcon, Layers, Puzzle, Settings2, ShieldAlert, ShieldCheck, ShieldQuestion, Square } from 'lucide-react'
import { APPROVAL_MODES, type ApprovalMode } from '@shared/approvals'
import type { Workspace } from '@shared/agents'
import { autopilotActive, autopilotLabel } from '@shared/production'
import type { Chat, ChatUsage, ID, SkillDoc } from '@shared/types'
import type { EffortSupport, ThinkingEffort } from '@shared/llm-params'
import type { LlmChoice } from '@/lib/llm'
import { EffortPill, useUltra } from './EffortControl'
import { ContextRing } from './ContextMeter'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import { appliesTo } from '@/lib/skills'
import { Loader } from '@/components/ui/loader'
import { Menu, MenuCheck, MenuItem, MenuLabel, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { ImageUseDialog, useImageUseSummary } from '@/components/image-settings'
import { useImageChoice } from '@/lib/image-settings'
import { useCollection } from '@/stores/db'
import { NewWorkspaceDialog } from '@/features/agents/NewWorkspace'

const MODE_ICON: Record<ApprovalMode, ReactNode> = { ask: <ShieldQuestion />, auto: <ShieldCheck />, full: <ShieldAlert /> }

/** A quiet composer pill that can be a menu trigger (Radix needs the ref). */
const PillButton = forwardRef<HTMLButtonElement, { icon: ReactNode; children?: ReactNode; tone?: 'default' | 'lit' | 'danger'; className?: string; label?: string; onClick?: () => void }>(function PillButton(
  { icon, children, tone = 'default', className, label, onClick, ...rest },
  ref
) {
  return (
    <motion.button
      ref={ref}
      type="button"
      whileTap={{ scale: 0.95 }}
      transition={springSnappy}
      aria-label={label}
      onClick={onClick}
      className={cn(
        'clay-btn inline-flex h-7 max-w-[220px] min-w-0 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium [&>svg]:size-3.5 [&>svg]:shrink-0',
        tone === 'lit' ? 'glow-accent' : tone === 'danger' ? 'clay-danger text-danger' : 'text-fg-3 hover:text-fg-2',
        className
      )}
      {...rest}
    >
      {icon}
      {children}
    </motion.button>
  )
})

// ─── approvals ───────────────────────────────────────────────────────────────

export function ApprovalPill({ value, onChange, agentName, className }: { value: ApprovalMode; onChange: (m: ApprovalMode) => void; agentName: string; className?: string }): React.JSX.Element {
  const mode = APPROVAL_MODES.find((m) => m.id === value) ?? APPROVAL_MODES[0]
  return (
    <Menu
      align="start"
      side="top"
      className="w-[300px]"
      trigger={
        <PillButton icon={MODE_ICON[mode.id]} tone={mode.danger ? 'danger' : value === 'auto' ? 'lit' : 'default'} label={`Approvals: ${mode.label}`} className={className}>
          <span className="truncate">{mode.label}</span>
          <ChevronDown className="size-3! opacity-60" />
        </PillButton>
      }
    >
      <MenuLabel>
        <span className="block normal-case tracking-normal text-[12px] font-medium text-fg-2">How should {agentName} actions be approved?</span>
      </MenuLabel>
      {APPROVAL_MODES.map((m) => (
        <MenuItem key={m.id} icon={MODE_ICON[m.id]} danger={m.danger} description={m.description} onSelect={() => onChange(m.id)} right={m.id === value ? <Check className="mt-0.5 size-3.5 shrink-0 text-accent" /> : undefined}>
          {m.label}
        </MenuItem>
      ))}
    </Menu>
  )
}

// ─── the tray under the box ──────────────────────────────────────────────────

const TrayButton = forwardRef<HTMLButtonElement, { icon: ReactNode; children: ReactNode; active?: boolean; onClick?: () => void; label?: string }>(function TrayButton({ icon, children, active, onClick, label, ...rest }, ref) {
  return (
    <motion.button
      ref={ref}
      type="button"
      whileTap={{ scale: 0.96 }}
      transition={springSnappy}
      onClick={onClick}
      aria-label={label}
      className={cn(
        'clay-ghost inline-flex h-7 max-w-[240px] min-w-0 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[12px] font-medium transition-colors max-md:h-8 [&>svg]:size-3.5 [&>svg]:shrink-0',
        active ? 'text-fg glow-accent' : 'text-fg-3 hover:text-fg-2'
      )}
      {...rest}
    >
      {icon}
      {children}
    </motion.button>
  )
})

/** Skills that can work in chat, and whether each is on for this chat (its own switch, else the skill's). */
export function chatSkillStates(skills: SkillDoc[], own: Record<ID, boolean> | undefined): { skill: SkillDoc; on: boolean }[] {
  return skills
    .filter((s) => !s.native && appliesTo(s, 'chat'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({ skill: s, on: own?.[s.id] ?? (s.enabled && !s.areaOff?.includes('chat')) }))
}

export interface TrayProps {
  workspaceId?: ID
  onWorkspace: (id: ID | undefined) => void
  projectId?: ID
  onProject?: (id: ID | undefined) => void
  /** Attach files (the composer opens the picker). */
  onFiles: () => void
  fileCount?: number
  skills?: Record<ID, boolean>
  onSkills: (next: Record<ID, boolean>) => void
  /** The model (its name on the right), its thinking effort (+ the longest reply) and the context ring (+ its token limits). */
  modelLabel?: string
  llm?: LlmChoice
  effort?: ThinkingEffort
  effortSupport?: EffortSupport
  /** undefined = Standard (the choice cleared — before there's a chat; a chat clears its own: `useUltra`). */
  onEffort?: (e: ThinkingEffort | undefined) => void
  usage?: ChatUsage
  onCompact?: () => Promise<void> | void
  /** The chat runs on a harness (it compacts itself). */
  harness?: boolean
  /** The chat (Ultra's budget and what its workflow runs spent; Ultracode when it's a code chat). */
  chat?: Chat
  /** Before there's a chat: the agent picked for it (the coder makes the top stop Ultracode). */
  agentId?: string
}

export function ComposerTray({ workspaceId, onWorkspace, projectId, onProject, onFiles, fileCount, skills, onSkills, modelLabel, llm, effort, effortSupport, onEffort, usage, onCompact, harness, chat, agentId }: TrayProps): React.JSX.Element {
  const navigate = useNavigate()
  const workspaces = useCollection('workspaces')
  const projects = useCollection('projects')
  const skillDocs = useCollection('skills')
  const [dialog, setDialog] = useState<'new' | 'existing' | null>(null)
  const recent = [...workspaces].sort((a, b) => (b.openedAt ?? b.updatedAt) - (a.openedAt ?? a.updatedAt))
  const ws = workspaces.find((w) => w.id === workspaceId)
  const project = projects.find((p) => p.id === projectId)
  const states = chatSkillStates(skillDocs, skills)
  const on = states.filter((s) => s.on).length
  // The pictures this chat makes when the agent names no model (Settings → Images → Chats & agents).
  const [images, setImages] = useState(false)
  const picture = useImageChoice('chat')
  const pictureLine = useImageUseSummary('chat')
  const tuned = !!picture.recipeId || !!picture.params
  // The effort slider's top stop: Ultra, or Ultracode for a chat in a workspace folder / with the coder. Standard clears
  // the chat's effort — or, before there's a chat, the one the chat-to-be will get.
  const chatUltra = useUltra(chat, undefined, { agentId, workspaceId })
  const ultra = chatUltra.onStandard || !onEffort ? chatUltra : { ...chatUltra, onStandard: () => onEffort(undefined) }

  return (
    // PC: everything fits (the model's name gives way first) — no scrolling; phones scroll it sideways, without a bar.
    <div className="flex items-center gap-1 px-2 pt-1 pb-1 max-md:overflow-x-auto max-md:px-1.5 max-md:[scrollbar-width:none]! max-md:[&::-webkit-scrollbar]:hidden">
      <Menu
        align="start"
        side="top"
        className="w-[320px] max-h-[min(520px,70vh)] overflow-y-auto"
        trigger={
          <TrayButton icon={ws ? <Folder /> : project ? <Layers /> : <FolderOpen />} active={!!ws || !!project} label="Choose project">
            <span className="truncate">{ws?.name ?? project?.name ?? 'Choose project'}</span>
          </TrayButton>
        }
      >
        <MenuLabel>Folder the agent works in</MenuLabel>
        {recent.slice(0, 8).map((w: Workspace) => (
          <MenuItem key={w.id} icon={<Folder />} description={w.path} onSelect={() => onWorkspace(w.id)} right={w.id === workspaceId ? <Check className="mt-0.5 size-3.5 shrink-0 text-accent" /> : undefined}>
            <span className="block truncate">{w.name}</span>
          </MenuItem>
        ))}
        <MenuItem icon={<CircleOff />} description="Stitch’s own scratch folder" onSelect={() => onWorkspace(undefined)} right={!workspaceId ? <Check className="mt-0.5 size-3.5 shrink-0 text-accent" /> : undefined}>
          No folder
        </MenuItem>
        <MenuItem icon={<FolderPlus />} onSelect={() => setDialog('new')}>
          New folder…
        </MenuItem>
        <MenuItem icon={<FolderOpen />} onSelect={() => setDialog('existing')}>
          Add a folder you have…
        </MenuItem>
        <MenuItem icon={<Settings2 />} onSelect={() => navigate('/agents')}>
          Manage workspaces
        </MenuItem>
        {onProject && (
          <>
            <MenuSeparator />
            <MenuLabel>Stitch project</MenuLabel>
            <MenuItem icon={<CircleOff />} onSelect={() => onProject(undefined)} right={!projectId ? <Check className="size-3.5 text-accent" /> : undefined}>
              No project
            </MenuItem>
            {projects.map((p) => (
              <MenuItem key={p.id} icon={<Layers />} description={p.style || undefined} onSelect={() => onProject(p.id)} right={p.id === projectId ? <Check className="mt-0.5 size-3.5 shrink-0 text-accent" /> : undefined}>
                <span className="block truncate">{p.name}</span>
              </MenuItem>
            ))}
          </>
        )}
      </Menu>
      <TrayButton icon={<Files />} onClick={onFiles} active={!!fileCount} label="Attach files">
        Files{fileCount ? ` · ${fileCount}` : ''}
      </TrayButton>
      <Tooltip content={<span className="block max-w-[260px] leading-snug"><b className="font-semibold">Pictures in chats</b><br />{pictureLine}</span>}>
        <TrayButton icon={<ImageIcon />} onClick={() => setImages(true)} active={tuned} label="Image model and settings for chats">
          Images
        </TrayButton>
      </Tooltip>
      <ImageUseDialog use="chat" open={images} onOpenChange={setImages} />
      <Menu
        align="start"
        side="top"
        className="w-[300px] max-h-[min(460px,65vh)] overflow-y-auto"
        trigger={
          <TrayButton icon={<Puzzle />} active={on > 0} label="Plugins">
            Plugins{on ? ` · ${on}` : ''}
          </TrayButton>
        }
      >
        <MenuLabel>Skills in this chat</MenuLabel>
        {states.length ? (
          states.map(({ skill, on: isOn }) => (
            <MenuCheck key={skill.id} checked={isOn} onChange={(v) => onSkills({ ...(skills ?? {}), [skill.id]: v })}>
              <span className="min-w-0 flex-1 truncate">{skill.name}</span>
            </MenuCheck>
          ))
        ) : (
          <div className="px-2.5 py-2 text-[12px] text-fg-3">No skills for chat yet.</div>
        )}
        <MenuSeparator />
        <MenuItem icon={<Puzzle />} onSelect={() => navigate('/skills')}>
          Manage skills
        </MenuItem>
      </Menu>
      <span className="min-w-2 flex-1" />
      {modelLabel && <span className="max-w-[160px] min-w-0 shrink truncate px-1 text-[11.5px] text-fg-3 max-md:hidden" title={modelLabel}>{modelLabel}</span>}
      {effortSupport && onEffort && <EffortPill value={effort} support={effortSupport} onChange={onEffort} llm={llm} ultra={ultra} />}
      <ContextRing usage={usage} llm={llm} onCompact={onCompact} harness={harness} effort={effort} />
      <NewWorkspaceDialog open={!!dialog} mode={dialog ?? 'new'} onClose={() => setDialog(null)} onCreated={(w) => onWorkspace(w.id)} />
    </div>
  )
}

// ─── long harness turns ──────────────────────────────────────────────────────

function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}

/**
 * The Director's runs going on for this chat (the ones it started, and its production's) — they render in the
 * background long after the reply — each with Stop (its renders still going are canceled too).
 */
export function ProductionRuns({ chatId, productionId }: { chatId: ID; productionId?: ID }): React.JSX.Element {
  const productions = useCollection('productions')
  const runs = productions.filter((p) => autopilotActive(p) && (p.autopilot?.chatId === chatId || (!!productionId && p.id === productionId)))
  const [stopping, setStopping] = useState<Record<ID, boolean>>({})
  const stopRun = async (id: ID): Promise<void> => {
    setStopping((s) => ({ ...s, [id]: true }))
    try {
      const { stopAutopilot } = await import('@/features/studio/director/autopilot')
      await stopAutopilot(id, { cancel: true, why: 'stopped — its renders still going were canceled (finished shots stay). Say “carry on” to pick it up again.' })
    } finally {
      setStopping((s) => ({ ...s, [id]: false }))
    }
  }
  return (
    <AnimatePresence initial={false}>
      {runs.map((p) => (
        <motion.div
          key={p.id}
          initial={{ opacity: 0, y: 6, height: 0 }}
          animate={{ opacity: 1, y: 0, height: 'auto' }}
          exit={{ opacity: 0, y: 4, height: 0 }}
          transition={springSnappy}
          className="overflow-hidden"
        >
          <div role="status" aria-label={`Director run: ${p.title}`} className="glass hairline mb-2 flex items-center gap-2.5 rounded-xl px-3 py-2 text-[12px] text-fg-2">
            <Loader size={14} />
            <span className="min-w-0 flex-1 truncate">
              <span className="font-medium text-fg">Director · {p.title}</span>
              <span className="text-fg-3"> — {autopilotLabel(p)}</span>
            </span>
            <button
              type="button"
              aria-label={`Stop the Director’s run of ${p.title}`}
              disabled={!!stopping[p.id]}
              onClick={() => void stopRun(p.id)}
              className="clay-btn inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium text-fg-2 hover:text-fg disabled:opacity-50"
            >
              {stopping[p.id] ? <Loader size={10} /> : <Square className="size-2.5 fill-current" />} Stop
            </button>
          </div>
        </motion.div>
      ))}
    </AnimatePresence>
  )
}

/**
 * A harness turn's progress under the transcript (`ChatAgent.run`, written by main): steps done, time so far, the
 * plan's progress — it keeps going when the chat or Stitch's window closes — and Stop.
 */
export function RunProgress({ chat, onStop }: { chat: Chat; onStop: () => void }): React.JSX.Element {
  const run = chat.agent?.run
  const [, tick] = useState(0)
  useEffect(() => {
    if (!run) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [run])
  const plan = [...chat.messages].reverse().find((m) => m.plan?.length)?.plan
  const done = plan?.filter((p) => p.status === 'completed').length ?? 0
  const now = plan?.find((p) => p.status === 'in_progress')
  return (
    <AnimatePresence initial={false}>
      {run && (
        <motion.div
          key="run"
          initial={{ opacity: 0, y: 6, height: 0 }}
          animate={{ opacity: 1, y: 0, height: 'auto' }}
          exit={{ opacity: 0, y: 4, height: 0 }}
          transition={springSnappy}
          className="overflow-hidden"
        >
          <div className="glass hairline mb-2 flex items-center gap-2.5 rounded-xl px-3 py-2 text-[12px] text-fg-2">
            <Loader size={14} />
            <span className="min-w-0 flex-1 truncate">
              <span className="font-medium text-fg">{run.turn.startsWith('bg-') ? 'Working on its own' : 'Working'}</span>
              {` · ${run.steps} ${run.steps === 1 ? 'step' : 'steps'} · ${elapsed(Date.now() - run.startedAt)}`}
              {plan?.length ? ` · plan ${done}/${plan.length}` : ''}
              {now ? <span className="text-fg-3"> — {now.content}</span> : null}
            </span>
            <button type="button" onClick={onStop} className="clay-btn inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[11.5px] font-medium text-fg-2 hover:text-fg">
              <Square className="size-2.5 fill-current" /> Stop
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
