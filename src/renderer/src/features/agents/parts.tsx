// Shared bits for agents: their icons and badges, engine / model lines, and the actions every surface uses
// (start a chat with an agent, switch a chat's agent, duplicate / delete an agent, remove a workspace).
import type { ReactNode } from 'react'
import {
  AlertTriangle,
  Bot,
  BookOpen,
  Brain,
  Clapperboard,
  Code,
  Compass,
  FlaskConical,
  Globe,
  Image as ImageIcon,
  Lightbulb,
  Music,
  Palette,
  PenTool,
  Rocket,
  ScanFace,
  Search,
  Sparkles,
  SquareTerminal,
  Wand2,
  Wrench,
  Workflow
} from 'lucide-react'
import { nanoid } from 'nanoid'
import type { AgentDef, AppToolGroup, ChatAgent, Workspace } from '@shared/agents'
import { APP_TOOL_GROUPS } from '@shared/agents'
import type { Chat, ID } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { defaultLlm } from '@/lib/llm'
import { cn } from '@/lib/utils'
import { agentById, agentModelLabel, ENGINE_LABEL, useAgents, useEngineOf } from '@/stores/agents'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast, useToasts } from '@/stores/toast'

// ─── Icons ──────────────────────────────────────────────────────────

/** The icon picker's choices (lucide names; stored as `AgentDef.icon`). */
export const AGENT_ICONS: { name: string; icon: ReactNode }[] = [
  { name: 'Sparkles', icon: <Sparkles /> },
  { name: 'Bot', icon: <Bot /> },
  { name: 'Code', icon: <Code /> },
  { name: 'SquareTerminal', icon: <SquareTerminal /> },
  { name: 'Brain', icon: <Brain /> },
  { name: 'Wand2', icon: <Wand2 /> },
  { name: 'Search', icon: <Search /> },
  { name: 'Globe', icon: <Globe /> },
  { name: 'BookOpen', icon: <BookOpen /> },
  { name: 'PenTool', icon: <PenTool /> },
  { name: 'Image', icon: <ImageIcon /> },
  { name: 'Clapperboard', icon: <Clapperboard /> },
  { name: 'Music', icon: <Music /> },
  { name: 'ScanFace', icon: <ScanFace /> },
  { name: 'Palette', icon: <Palette /> },
  { name: 'FlaskConical', icon: <FlaskConical /> },
  { name: 'Lightbulb', icon: <Lightbulb /> },
  { name: 'Compass', icon: <Compass /> },
  { name: 'Rocket', icon: <Rocket /> },
  { name: 'Wrench', icon: <Wrench /> },
  { name: 'Workflow', icon: <Workflow /> }
]

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const ICON_BY_NAME = new Map(AGENT_ICONS.map((i) => [norm(i.name), i.icon]))
// Common spellings of the same icons ("code-2", "terminal", "wand").
for (const [alias, name] of [
  ['code2', 'Code'],
  ['codexml', 'Code'],
  ['terminal', 'SquareTerminal'],
  ['wand', 'Wand2'],
  ['wandsparkles', 'Wand2'],
  ['imageicon', 'Image'],
  ['book', 'BookOpen']
] as const)
  ICON_BY_NAME.set(alias, ICON_BY_NAME.get(norm(name)))

/** An agent's icon from its lucide name ("Sparkles", "code-2"); unknown names get the robot. */
export function agentIcon(name: string | undefined): ReactNode {
  return (name && ICON_BY_NAME.get(norm(name))) || <Bot />
}

/** An agent's badge: a clay tile with its icon lit in the theme's accent (like the dock's buttons); in chips and
 *  menus (`xs`) just the lit icon. */
export function AgentGlyph({ agent, size = 'md', className }: { agent: Pick<AgentDef, 'icon'>; size?: 'xs' | 'sm' | 'md' | 'lg'; className?: string }): React.JSX.Element {
  return (
    <span
      className={cn(
        'glow-accent grid shrink-0 place-items-center',
        size !== 'xs' && 'clay',
        size === 'xs' && 'size-4 [&>svg]:size-3.5',
        size === 'sm' && 'size-7 rounded-lg [&>svg]:size-3.5',
        size === 'md' && 'size-10 rounded-xl [&>svg]:size-4.5',
        size === 'lg' && 'size-12 rounded-2xl [&>svg]:size-5',
        className
      )}
    >
      {agentIcon(agent.icon)}
    </span>
  )
}

/** "All app tools" / "Images, Video +2" / "No app tools". */
export function toolsSummary(tools: AgentDef['appTools']): string {
  if (tools === 'all') return 'All app tools'
  if (tools === 'none' || !tools.length) return 'No app tools'
  const labels = tools.map((g) => APP_TOOL_GROUPS.find((x) => x.id === g)?.label ?? g)
  return labels.length <= 3 ? labels.join(', ') : `${labels.slice(0, 2).join(', ')} +${labels.length - 2}`
}

export function groupsOf(tools: AgentDef['appTools']): AppToolGroup[] {
  if (tools === 'all') return APP_TOOL_GROUPS.map((g) => g.id)
  if (tools === 'none') return []
  return tools
}

// ─── Engine line ─────────────────────────────────────────────────────────────

/** "DeepSeek Harness · DeepSeek V3.2", or why it runs on Stitch's own loop instead. */
export function EngineLine({ agent, className }: { agent: AgentDef; className?: string }): React.JSX.Element {
  const engine = useEngineOf(agent)
  const status = useAgents((s) => s.status)
  const fallback = agent.engine !== 'stitch' && engine === 'stitch'
  return (
    <div className={cn('flex min-w-0 items-center gap-1.5 text-[11.5px] text-fg-3', className)}>
      {fallback && <AlertTriangle className="size-3 shrink-0 text-warning" />}
      <span className="truncate" title={fallback ? `${ENGINE_LABEL[agent.engine]} isn’t available here — its chats run on Stitch’s own loop meanwhile.` : undefined}>
        {ENGINE_LABEL[agent.engine]}
        <span className="px-1 text-fg-3/60">·</span>
        {fallback ? 'not available' : agentModelLabel(agent, status)}
      </span>
    </div>
  )
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/** A new, empty chat run by an agent (in a workspace when given, else the agent's own). Returns its id. */
export async function newAgentChat(agentId: ID, opts: { workspaceId?: ID; title?: string } = {}): Promise<ID> {
  const agent = agentById(agentId)
  const now = Date.now()
  const workspaceId = opts.workspaceId ?? agent.workspaceId
  const chat: Chat = {
    id: nanoid(10),
    title: opts.title ?? 'New chat',
    createdAt: now,
    updatedAt: now,
    messages: [],
    askBeforeGenerating: false,
    llm: agent.model?.kind === 'stitch' ? { connectorId: agent.model.connectorId, model: agent.model.model } : defaultLlm(),
    agent: { agentId: agent.id, ...(workspaceId ? { workspaceId } : {}) }
  }
  await db.put('chats', chat)
  if (workspaceId) void db.patch('workspaces', workspaceId, { openedAt: now })
  return chat.id
}

/** `Chat.agent` for a new chat with an agent (unset for Stitch without a workspace — chats default to it). */
export function chatAgentFor(agentId: ID): ChatAgent | undefined {
  const agent = agentById(agentId)
  if (agent.id === 'stitch' && !agent.workspaceId) return undefined
  return { agentId: agent.id, ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}) }
}

/** Hand a chat to another agent. Its harness session (if any) is let go; the next message starts a fresh one. */
export async function setChatAgent(chat: Chat, agentId: ID): Promise<void> {
  if (agentId === (chat.agent?.agentId ?? 'stitch')) return
  if (chat.agent?.sessionId) await invoke('agents:reset', chat.id).catch(() => {})
  const agent = agentById(agentId)
  const workspaceId = chat.agent?.workspaceId ?? agent.workspaceId
  const patch: Partial<Chat> = { agent: { agentId, ...(workspaceId ? { workspaceId } : {}) } }
  if (agent.model?.kind === 'stitch') patch.llm = { connectorId: agent.model.connectorId, model: agent.model.model }
  await db.patch('chats', chat.id, patch)
}

export async function duplicateAgent(agent: AgentDef): Promise<AgentDef> {
  const now = Date.now()
  const copy: AgentDef = { ...structuredClone(agent), id: nanoid(10), name: `${agent.name} copy`, builtin: undefined, createdAt: now, updatedAt: now }
  delete copy.builtin
  await db.put('agents', copy)
  return copy
}

/** Delete a user's agent; chats that used it go back to Stitch (Undo on the toast puts both back). */
export async function deleteAgent(agent: AgentDef): Promise<void> {
  if (agent.builtin) return
  const chats = db.all('chats').filter((c) => c.agent?.agentId === agent.id)
  // A restore from the Trash points these chats at it again.
  await db.remove('agents', agent.id, { meta: { chatAgents: chats.map((c) => ({ id: c.id, agent: c.agent })) } })
  for (const c of chats) {
    void db.patch('chats', c.id, { agent: { agentId: 'stitch', ...(c.agent?.workspaceId ? { workspaceId: c.agent.workspaceId } : {}) } })
  }
  useToasts.getState().push({
    title: `${agent.name} deleted`,
    tone: 'success',
    ms: 8000,
    action: {
      label: 'Undo',
      run: () => {
        void db.put('agents', agent)
        for (const c of chats) void db.patch('chats', c.id, { agent: c.agent })
      }
    }
  })
}

/** Take a workspace out of Stitch — the folder and its files stay where they are. */
export async function removeWorkspace(w: Workspace): Promise<void> {
  const agents = db.all('agents').filter((a) => a.workspaceId === w.id)
  const wasDefault = useSettings.getState().settings?.agents?.workspace === w.id
  // A restore from the Trash points its agents (and new chats) at it again.
  await db.remove('workspaces', w.id, { meta: { workspaceAgents: agents.map((a) => a.id), defaultWorkspace: wasDefault } })
  for (const a of agents) void db.patch('agents', a.id, { workspaceId: undefined })
  if (wasDefault) void useSettings.getState().update({ agents: { workspace: '' } })
  toast.success(`${w.name} removed from Stitch`, 'The folder is still on your PC.')
}

export async function openWorkspace(w: Workspace, app: 'explorer' | 'code', rel?: string): Promise<void> {
  try {
    await invoke('agents:open', w.id, rel, app)
  } catch (err) {
    toast.error(app === 'code' ? 'Couldn’t open VS Code' : 'Couldn’t open the folder', errorText(err))
  }
}

/** Chats (sessions) that work in a workspace, newest first. */
export function sessionsOf(chats: Chat[], workspaceId: ID): Chat[] {
  return chats.filter((c) => c.agent?.workspaceId === workspaceId)
}

/** "C:\Users\me\Documents\Stitch Workspaces\Site" → "…\Stitch Workspaces\Site" for tight spots. */
export function shortPath(path: string, keep = 2): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  if (parts.length <= keep + 1) return path
  const sep = path.includes('\\') ? '\\' : '/'
  return `…${sep}${parts.slice(-keep).join(sep)}`
}
