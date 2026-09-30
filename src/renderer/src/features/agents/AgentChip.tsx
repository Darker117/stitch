// The agent picker in the chat header and on the start page: the agent's badge and name (plus its model when it has
// one of its own), a menu of agents, "Manage agents…". Stitch's model picker stays beside it while the agent runs on
// the chat's model (Stitch's loop, or DeepSeek Harness without a model of its own).
import type { ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { AlertTriangle, Check, ChevronDown, Settings2 } from 'lucide-react'
import type { AgentDef } from '@shared/agents'
import type { Chat, ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { ProgressRing } from '@/components/ui/misc'
import { Menu, MenuItem, MenuLabel, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { agentModelLabel, ENGINE_LABEL, useAgent, useAgentList, useAgents, useEngineOf, useAgentsStatus, usesChatModel } from '@/stores/agents'
import { AgentGlyph, setChatAgent } from './parts'

function AgentRow({ agent, current, onPick }: { agent: AgentDef; current: boolean; onPick: () => void }): React.JSX.Element {
  const engine = useEngineOf(agent)
  const status = useAgents((s) => s.status)
  const fallback = agent.engine !== 'stitch' && engine === 'stitch'
  return (
    <MenuItem
      icon={<AgentGlyph agent={agent} size="xs" />}
      description={fallback ? `${ENGINE_LABEL[agent.engine]} isn’t available — runs on Stitch meanwhile` : `${ENGINE_LABEL[agent.engine]} · ${agentModelLabel(agent, status)}`}
      right={current ? <Check className="mt-0.5 size-3.5 shrink-0 text-accent drop-shadow-[0_0_4px_var(--glow)]" /> : undefined}
      onSelect={onPick}
    >
      {agent.name}
    </MenuItem>
  )
}

/** Agent picker. `children` (the model picker) shows while the agent runs on the chat's model; `compact` = badge only then. */
export function AgentChip({ agentId, onChange, compact, className, children }: { agentId?: ID; onChange: (id: ID) => void; compact?: boolean; className?: string; children?: ReactNode }): React.JSX.Element {
  const navigate = useNavigate()
  useAgentsStatus()
  const agents = useAgentList()
  const agent = useAgent(agentId)
  const engine = useEngineOf(agent)
  const status = useAgents((s) => s.status)
  const fallback = agent.engine !== 'stitch' && engine === 'stitch'
  const harness = engine !== 'stitch'
  const chatModel = !harness || usesChatModel(agent)
  // Phones: just the badge while the model picker sits beside it; otherwise there's room for the name and model.
  const small = compact && chatModel
  return (
    <>
      <Menu
        align="start"
        className="w-[300px]"
        trigger={
          <button
            title={fallback ? `${ENGINE_LABEL[agent.engine]} isn’t available here — this chat runs on Stitch’s own loop meanwhile.` : `${agent.name} · ${ENGINE_LABEL[engine]}`}
            className={cn(
              'clay-btn group no-drag inline-flex h-7.5 max-w-[300px] min-w-0 shrink-0 items-center gap-1.5 rounded-lg pr-2 pl-1.5 text-[12px] font-medium text-fg-2 hover:text-fg data-[state=open]:text-fg',
              className
            )}
          >
            <AgentGlyph agent={agent} size="xs" />
            {!small && <span className="truncate">{agent.name}</span>}
            {!small && !chatModel && <span className="truncate font-normal text-fg-3">· {agentModelLabel(agent, status)}</span>}
            {fallback && <AlertTriangle className="size-3 shrink-0 text-warning" />}
            <ChevronDown className="size-3 shrink-0 text-fg-3 transition-[transform,color] duration-300 group-data-[state=open]:rotate-180 group-data-[state=open]:text-accent" />
          </button>
        }
      >
        <MenuLabel>Agent</MenuLabel>
        {agents.map((a) => (
          <AgentRow key={a.id} agent={a} current={a.id === agent.id} onPick={() => onChange(a.id)} />
        ))}
        <MenuSeparator />
        <MenuItem icon={<Settings2 />} onSelect={() => navigate('/agents')}>
          Manage agents…
        </MenuItem>
      </Menu>
      {chatModel && children}
    </>
  )
}

/** How much of the harness session's context the chat has used (from the live turn's usage reports). */
export function ContextMeter({ chatId }: { chatId: ID }): React.JSX.Element | null {
  const usage = useAgents((s) => s.runs[chatId]?.usage)
  if (!usage?.used || !usage.size) return null
  const k = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n))
  return (
    <Tooltip content={`Context used: ${k(usage.used)} of ${k(usage.size)} tokens`}>
      <span className="flex h-7 shrink-0 items-center gap-1.5 px-1 text-[11px] text-fg-3 tabular-nums">
        <ProgressRing value={Math.min(1, usage.used / usage.size)} size={14} stroke={2} />
        <span className="max-md:hidden">{Math.round((usage.used / usage.size) * 100)}%</span>
      </span>
    </Tooltip>
  )
}

/** The chat header's agent chip (switching hands the chat to that agent) + the model picker for Stitch's loop. */
export function ChatAgentBar({ chat, compact, children }: { chat: Chat; compact?: boolean; children?: ReactNode }): React.JSX.Element {
  return (
    <>
      <AgentChip agentId={chat.agent?.agentId} onChange={(id) => void setChatAgent(chat, id)} compact={compact}>
        {children}
      </AgentChip>
      <ContextMeter chatId={chat.id} />
    </>
  )
}
