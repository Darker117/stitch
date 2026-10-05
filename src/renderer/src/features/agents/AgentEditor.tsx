// Make or change an agent: who it is (name, icon, hue, description, instructions), what runs it (engine, model,
// reasoning effort), what it may touch in Stitch (app tool groups), how harness permission prompts are handled and
// where it works (default workspace).
import { useEffect, useState } from 'react'
import { motion } from 'motion/react'
import { AlertTriangle, Braces, Check, Cpu, Gem, Play, ShieldAlert, ShieldCheck, ShieldQuestion, Sparkles, TerminalSquare } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { AgentDef, AgentEngine, AppToolGroup, HarnessId } from '@shared/agents'
import { APP_TOOL_GROUPS } from '@shared/agents'
import { APPROVAL_MODES } from '@shared/approvals'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import { useOffline } from '@/lib/offline'
import { ModelPicker } from '@/components/model-picker'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { Input, Textarea } from '@/components/ui/input'
import { Field, Spinner } from '@/components/ui/misc'
import { Dialog, Popover, Select } from '@/components/ui/overlay'
import { startHarness, useAgents, useAgentsStatus } from '@/stores/agents'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { AGENT_ICONS, AgentGlyph, groupsOf } from './parts'

export function blankAgent(engine: AgentEngine = 'dsh'): AgentDef {
  const now = Date.now()
  return { id: nanoid(10), name: '', description: '', icon: 'Bot', engine, instructions: '', appTools: 'all', approvals: 'ask', createdAt: now, updatedAt: now }
}

const ENGINES: { id: AgentEngine; title: string; body: string; icon: React.ReactNode }[] = [
  { id: 'dsh', title: 'DeepSeek Harness', body: 'Bundled. Its own shell, file and web tools plus Stitch’s.', icon: <TerminalSquare /> },
  { id: 'hermes', title: 'Hermes Agent', body: 'Optional. Your Hermes setup, skills and memory.', icon: <Cpu /> },
  { id: 'codex', title: 'Codex', body: 'Your ChatGPT plan’s limits, through your own Codex. Its tools plus Stitch’s.', icon: <Braces /> },
  { id: 'gemini', title: 'Gemini CLI', body: 'Your Google account’s Gemini limits. Its tools plus Stitch’s.', icon: <Gem /> },
  { id: 'stitch', title: 'Stitch', body: 'Stitch’s own fast loop on one of your text models.', icon: <Sparkles /> }
]

/** Icon picker behind the agent's badge (its colours are the theme's). */
function LookPicker({ agent, onChange }: { agent: AgentDef; onChange: (patch: Partial<AgentDef>) => void }): React.JSX.Element {
  return (
    <Popover
      align="start"
      className="w-[292px] p-3"
      trigger={
        <button className="group relative shrink-0 rounded-2xl outline-none" aria-label="Icon" title="Icon">
          <AgentGlyph agent={agent} size="lg" className="transition-transform duration-200 group-hover:scale-[1.04] group-active:scale-95" />
        </button>
      }
    >
      <div className="label-caps px-0.5 pb-2">Icon</div>
      <div className="grid grid-cols-5 gap-1.5">
        {AGENT_ICONS.map((i) => {
          const on = (agent.icon ?? 'Bot') === i.name
          return (
            <motion.button
              key={i.name}
              whileTap={{ scale: 0.9 }}
              transition={springSnappy}
              data-on={on ? 'true' : undefined}
              onClick={() => onChange({ icon: i.name })}
              title={i.name}
              className={cn('clay-btn grid h-10 place-items-center rounded-xl [&>svg]:size-4', on ? 'glow-accent' : 'text-fg-2 hover:text-fg')}
            >
              {i.icon}
            </motion.button>
          )
        })}
      </div>
    </Popover>
  )
}

function EngineCards({ value, onChange }: { value: AgentEngine; onChange: (e: AgentEngine) => void }): React.JSX.Element {
  const status = useAgents((s) => s.status)
  const offline = useOffline((s) => s.offline)
  return (
    <div role="radiogroup" className="grid grid-cols-3 gap-2 max-md:grid-cols-1">
      {ENGINES.map((e) => {
        const h = e.id === 'stitch' ? undefined : status?.harnesses.find((x) => x.id === e.id)
        const missing = (e.id === 'hermes' || e.id === 'codex' || e.id === 'gemini') && !h?.available
        const on = value === e.id
        return (
          <motion.button
            key={e.id}
            role="radio"
            aria-checked={on}
            whileTap={missing ? undefined : { scale: 0.98 }}
            transition={springSnappy}
            disabled={missing && !on}
            data-on={on ? 'true' : undefined}
            onClick={() => onChange(e.id)}
            className={cn(
              'clay-btn flex min-h-[92px] flex-col items-start gap-1.5 rounded-xl p-3 text-left disabled:opacity-45 max-md:min-h-0 max-md:flex-row max-md:items-center max-md:gap-3',
              on && 'outline-1 -outline-offset-1 outline-[color-mix(in_oklab,var(--accent)_42%,transparent)] outline-solid'
            )}
          >
            <span className={cn('transition-[color,filter] duration-200 [&>svg]:size-4', on ? 'glow-accent' : 'text-fg-2')}>{e.icon}</span>
            <span className="min-w-0 max-md:flex-1">
              <span className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                {e.title}
                {e.id === 'dsh' && <span className="text-[10px] font-medium text-fg-3">default</span>}
              </span>
              <span className="mt-0.5 block text-[11px] leading-snug text-fg-3">
                {missing ? (e.id === 'hermes' ? 'Not installed on this PC.' : 'Not set up yet — Settings → Agents.') : e.id !== 'stitch' && offline ? 'Needs your PC — Stitch’s loop runs meanwhile.' : e.body}
              </span>
            </span>
          </motion.button>
        )
      })}
    </div>
  )
}

function HarnessModelField({ harness, agent, onChange }: { harness: HarnessId; agent: AgentDef; onChange: (patch: Partial<AgentDef>) => void }): React.JSX.Element {
  const h = useAgents((s) => s.status?.harnesses.find((x) => x.id === harness))
  const starting = useAgents((s) => !!s.starting[harness])
  const startError = useAgents((s) => s.startError[harness])
  const models = h?.models ?? []
  const value = agent.model?.kind === 'harness' ? agent.model.value : ''
  const defLabel = h?.defaultModel ? (models.find((m) => m.value === h.defaultModel)?.label ?? h.defaultModel) : undefined
  return (
    <div className="flex flex-col gap-3">
      <Field label="Model" help={models.length ? `From your ${h?.name ?? 'harness'} settings.` : undefined}>
        {models.length ? (
          <Select
            value={value}
            onChange={(v) => {
              const m = models.find((x) => x.value === v)
              onChange({ model: v ? { kind: 'harness', value: v, label: m?.label } : undefined })
            }}
            options={[
              { value: '', label: defLabel ? `Its default · ${defLabel}` : 'Its default model' },
              ...models.map((m) => ({ value: m.value, label: m.label, hint: [m.group, m.description].filter(Boolean).join(' · ') || undefined }))
            ]}
          />
        ) : (
          <div className="milled flex min-h-11 items-center gap-3 rounded-[10px] px-3 py-2 max-md:flex-wrap">
            <span className="min-w-0 flex-1 text-[12px] text-fg-3">
              {startError ? <span className="text-danger">{startError}</span> : `${h?.name ?? 'The harness'} lists its models once it has started. Until then the agent uses its default.`}
            </span>
            {h?.available && (
              <Button size="sm" variant="secondary" loading={starting} icon={<Play className="size-3.5" />} onClick={() => void startHarness(harness)}>
                {startError ? 'Try again' : 'Start'}
              </Button>
            )}
          </div>
        )}
      </Field>
      {!!h?.reasoning?.length && (
        <Field label="Reasoning effort">
          <Select
            value={agent.reasoning ?? ''}
            onChange={(v) => onChange({ reasoning: v || undefined })}
            options={[{ value: '', label: 'Its default' }, ...h.reasoning.map((r) => ({ value: r.value, label: r.label }))]}
          />
        </Field>
      )}
    </div>
  )
}

function StitchModelField({ agent, onChange }: { agent: AgentDef; onChange: (patch: Partial<AgentDef>) => void }): React.JSX.Element {
  const own = agent.model?.kind === 'stitch' ? agent.model : undefined
  return (
    <Field label="Model" help={own ? 'Chats with this agent start on this model.' : 'Uses whatever model the chat is set to.'}>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          value={own ? 'own' : 'chat'}
          onChange={(v) => onChange({ model: v === 'chat' ? undefined : { kind: 'stitch', connectorId: '', model: '' } })}
          items={[
            { value: 'chat', label: 'The chat’s model' },
            { value: 'own', label: 'Its own' }
          ]}
        />
        {own && <ModelPicker value={own.connectorId ? { connectorId: own.connectorId, model: own.model } : undefined} onChange={(c) => onChange({ model: { kind: 'stitch', ...c } })} className="h-9" />}
      </div>
    </Field>
  )
}

function ToolGroups({ value, onChange }: { value: AgentDef['appTools']; onChange: (v: AgentDef['appTools']) => void }): React.JSX.Element {
  const on = new Set(groupsOf(value))
  const all = value === 'all'
  const toggle = (g: AppToolGroup, v: boolean): void => {
    const next = APP_TOOL_GROUPS.map((x) => x.id).filter((id) => (id === g ? v : on.has(id)))
    onChange(next.length === APP_TOOL_GROUPS.length ? 'all' : next.length ? next : 'none')
  }
  return (
    <div className="rounded-xl border border-line p-1">
      <label className="clay-ghost flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2.5">
        <input type="checkbox" className="clay-check size-4 shrink-0 max-md:size-5" checked={all} onChange={(e) => onChange(e.target.checked ? 'all' : 'none')} />
        <span className="min-w-0 flex-1">
          <span className="block text-[12.5px] font-semibold">All of Stitch</span>
          <span className="block text-[11px] text-fg-3">Everything a person can do in the app, including tools added later.</span>
        </span>
      </label>
      <div className="mx-1.5 my-1 h-px bg-line" />
      <div className="grid grid-cols-2 gap-x-1 max-md:grid-cols-1">
        {APP_TOOL_GROUPS.map((g) => (
          <label key={g.id} className="clay-ghost flex cursor-pointer items-start gap-3 rounded-lg px-2.5 py-2 max-md:py-2.5">
            <input type="checkbox" className="clay-check mt-0.5 size-4 shrink-0 max-md:size-5" checked={on.has(g.id)} onChange={(e) => toggle(g.id, e.target.checked)} />
            <span className="min-w-0">
              <span className="block text-[12.5px] font-medium">{g.label}</span>
              <span className="block text-[11px] leading-snug text-fg-3">{g.description}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  )
}

/** The agent editor. `agent` = a copy to edit (a new one from `blankAgent`); saved with `db.put`. */
export function AgentEditor({ agent: initial, open, onClose }: { agent: AgentDef | null; open: boolean; onClose: () => void }): React.JSX.Element {
  const [a, setA] = useState<AgentDef | null>(initial)
  const workspaces = useCollection('workspaces')
  useAgentsStatus()
  useEffect(() => {
    if (open && initial) setA(structuredClone(initial))
  }, [open, initial])
  const patch = (p: Partial<AgentDef>): void => setA((cur) => (cur ? { ...cur, ...p } : cur))
  const isNew = !!initial && !db.get('agents', initial.id) && !initial.builtin

  const save = async (): Promise<void> => {
    if (!a) return
    const name = a.name.trim()
    if (!name) return toast.error('Give the agent a name')
    let model = a.model
    if (model?.kind === 'stitch' && !model.connectorId) model = undefined
    if (model?.kind === 'harness' && a.engine === 'stitch') model = undefined
    if (model?.kind === 'stitch' && a.engine !== 'stitch') model = undefined
    await db.put('agents', { ...a, name, description: a.description.trim(), model, reasoning: a.engine === 'stitch' ? undefined : a.reasoning, updatedAt: Date.now() })
    toast.success(isNew ? `${name} is ready` : `${name} saved`)
    onClose()
  }

  const harness = a && a.engine !== 'stitch' ? a.engine : undefined
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      width={640}
      title={isNew ? 'New agent' : `Edit ${initial?.name || 'agent'}`}
      description={initial?.builtin ? 'A built-in agent — change anything; it can’t be deleted.' : 'Who it is, what runs it and what it may do.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} className="max-md:h-11 max-md:flex-1">
            Cancel
          </Button>
          <Button variant="primary" icon={<Check className="size-3.5" />} onClick={() => void save()} className="max-md:h-11 max-md:flex-[2]">
            {isNew ? 'Create agent' : 'Save'}
          </Button>
        </>
      }
    >
      {a && (
        <div className="flex flex-col gap-5 p-5 max-md:gap-4 max-md:p-4">
          <div className="flex items-center gap-3.5">
            <LookPicker agent={a} onChange={patch} />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <Input value={a.name} autoFocus={isNew} onChange={(e) => patch({ name: e.target.value })} placeholder="Name — e.g. Researcher" className="h-10 text-[14px] font-medium" />
              <Input value={a.description} onChange={(e) => patch({ description: e.target.value })} placeholder="One line on what it’s for" className="h-8.5 text-[12.5px]" />
            </div>
          </div>

          <Field label="Engine">
            <EngineCards value={a.engine} onChange={(engine) => patch({ engine, model: undefined, reasoning: undefined })} />
          </Field>

          {harness ? <HarnessModelField harness={harness} agent={a} onChange={patch} /> : <StitchModelField agent={a} onChange={patch} />}

          <Field label="Instructions" help="Who it is and how it works — added to every conversation it has.">
            <Textarea value={a.instructions} onChange={(e) => patch({ instructions: e.target.value })} minRows={4} maxRows={12} placeholder="You are a meticulous researcher. Cite sources, keep notes in the workspace, and…" />
          </Field>

          <Field label="What it can do in Stitch">
            <ToolGroups value={a.appTools} onChange={(appTools) => patch({ appTools })} />
          </Field>

          <Field
            label="How its actions are approved"
            help={`${APPROVAL_MODES.find((m) => m.id === a.approvals)?.description ?? ''}. Each chat can change it from the composer.`}
          >
            <Segmented
              value={a.approvals}
              onChange={(approvals) => patch({ approvals })}
              className="max-md:self-stretch max-md:[&>button]:flex-1 max-md:[&>button]:justify-center"
              items={[
                { value: 'ask', label: 'Ask for approval', icon: <ShieldQuestion /> },
                { value: 'auto', label: 'Approve for me', icon: <ShieldCheck /> },
                { value: 'full', label: 'Full access', icon: <ShieldAlert /> }
              ]}
            />
            {a.approvals === 'full' && (
              <motion.div
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                className="flex items-start gap-2.5 rounded-xl border border-[color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color-mix(in_oklab,var(--danger)_8%,transparent)] px-3 py-2.5 text-[12px] leading-snug text-fg-2"
              >
                <AlertTriangle className="mt-px size-3.5 shrink-0 text-danger" />
                <span>
                  {harness ? 'It runs commands, uses the internet and changes or deletes files anywhere on this PC' : 'It changes and removes your things in Stitch'} <b className="font-semibold text-fg">without asking</b>. It still never types passwords or keys and never switches off “Ask before generating”.
                </span>
              </motion.div>
            )}
          </Field>

          <Field label="Works in" help="New chats with this agent start in this workspace. A chat started in a workspace keeps its own.">
            <Select
              value={a.workspaceId ?? ''}
              onChange={(v) => patch({ workspaceId: v || undefined })}
              options={[{ value: '', label: 'Stitch’s own scratch folder' }, ...workspaces.map((w) => ({ value: w.id, label: w.name, hint: w.path }))]}
            />
          </Field>
        </div>
      )}
      {!a && (
        <div className="grid place-items-center p-10">
          <Spinner className="size-6" />
        </div>
      )}
    </Dialog>
  )
}
