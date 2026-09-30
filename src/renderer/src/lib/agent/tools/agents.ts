// App tools: agents — hand work to another agent (a coding agent in a workspace, or any agent the user made), make
// agents and workspaces. A handed-off task is an ordinary chat run by that agent: the user can open it any time.
import { nanoid } from 'nanoid'
import { FolderPlus, Folders, Send, UserPlus, Users } from 'lucide-react'
import { APP_TOOL_GROUPS, HARNESS_NAME, type AgentDef, type AgentEngine, type AppToolGroup, type Workspace } from '@shared/agents'
import type { Chat } from '@shared/types'
import { invoke } from '@/lib/api'
import { defaultLlm } from '@/lib/llm'
import { db, loadCollection } from '@/stores/db'
import { navigateApp } from '../app-nav'
import { bool, fail, list, ok, str } from '../helpers'
import type { AppTool } from '../types'

function findAgent(name: unknown): AgentDef | undefined {
  const n = str(name).toLowerCase().trim()
  if (!n) return undefined
  const all = db.all('agents')
  return all.find((a) => a.id === n || a.name.toLowerCase() === n) ?? all.find((a) => a.name.toLowerCase().includes(n))
}

function findWorkspace(name: unknown): Workspace | undefined {
  const n = str(name).toLowerCase().trim()
  if (!n) return undefined
  const all = db.all('workspaces')
  return all.find((w) => w.id === n || w.name.toLowerCase() === n || w.path.toLowerCase() === n) ?? all.find((w) => w.name.toLowerCase().includes(n))
}

const engineName = (e: AgentEngine): string => (e === 'stitch' ? 'Stitch' : HARNESS_NAME[e])

export const tools: AppTool[] = [
  {
    spec: {
      name: 'list_agents',
      group: 'agents',
      description: 'The agents the user has (name, what they do, engine) and their workspaces (project folders agents code in).',
      parameters: { type: 'object', properties: {} }
    },
    ui: { running: 'Checking agents', done: 'Checked agents', icon: Users },
    async run() {
      await Promise.all([loadCollection('agents'), loadCollection('workspaces')])
      return ok({
        agents: db.all('agents').map((a) => ({ id: a.id, name: a.name, does: a.description, engine: engineName(a.engine), workspace: a.workspaceId ? db.get('workspaces', a.workspaceId)?.name : undefined })),
        workspaces: db.all('workspaces').map((w) => ({ id: w.id, name: w.name, path: w.path }))
      })
    }
  },
  {
    spec: {
      name: 'delegate_task',
      group: 'agents',
      core: true,
      description:
        'Hand a task to another agent — e.g. the Coder to build or fix something in a workspace (it can write files and run commands), or any agent the user made. It works in its own chat in the background; the result shows up there. Use for coding, long research, multi-step jobs outside your own tools.',
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent name or id (default: Coder).' },
          task: { type: 'string', description: 'What to do, with everything it needs to know.' },
          workspace: { type: 'string', description: 'Workspace name or id to work in. Omit to use the agent’s own; new_workspace makes one.' },
          new_workspace: { type: 'string', description: 'Make a new workspace folder with this name and work there.' },
          wait: { type: 'boolean', description: 'Wait up to ~45 s for its first answer (default no).' },
          open: { type: 'boolean', description: 'Show its chat to the user.' }
        },
        required: ['task']
      }
    },
    ui: { running: 'Handing it over', done: 'Handed it over', icon: Send, detail: 'task' },
    async run(args, ctx) {
      await Promise.all([loadCollection('agents'), loadCollection('workspaces')])
      const agent = findAgent(args.agent ?? 'coder') ?? db.get('agents', 'coder')
      if (!agent) return fail(`No agent called ${str(args.agent)}. Call list_agents.`)
      if (agent.id === (ctx.agentId ?? 'stitch') && !args.agent) return fail('That is you — pick another agent.')
      const task = str(args.task).trim()
      if (!task) return fail('Say what the task is.')
      let ws = findWorkspace(args.workspace) ?? (agent.workspaceId ? db.get('workspaces', agent.workspaceId) : undefined)
      if (str(args.new_workspace).trim()) ws = await invoke('agents:newWorkspace', { name: str(args.new_workspace).trim(), agentId: agent.id })
      if (args.workspace && !ws) return fail(`No workspace called ${str(args.workspace)}. Call list_agents, or pass new_workspace.`)
      const now = Date.now()
      const messageId = nanoid(10)
      const chat: Chat = {
        id: nanoid(10),
        title: task.replace(/\s+/g, ' ').slice(0, 48),
        projectId: ctx.projectId,
        createdAt: now,
        updatedAt: now,
        askBeforeGenerating: false,
        llm: ctx.llm ?? defaultLlm(),
        agent: { agentId: agent.id, workspaceId: ws?.id },
        messages: [{ id: messageId, role: 'user', content: task, createdAt: now }]
      }
      await db.put('chats', chat)
      if (agent.engine === 'stitch') return fail(`${agent.name} runs on Stitch’s own engine; open its chat to continue.`, { chat: chat.id })
      await invoke('agents:send', { chatId: chat.id, messageId })
      if (bool(args.open)) navigateApp(`/chat/${chat.id}`)
      if (!bool(args.wait)) return ok({ status: 'working', agent: agent.name, chat: chat.id, workspace: ws?.name, note: 'It works in its own chat; tell the user they can open it.' })
      const r = await invoke('agents:wait', chat.id, 45_000)
      return ok({ status: r.done ? 'answered' : 'still working', agent: agent.name, chat: chat.id, reply: r.text?.slice(0, ctx.voice ? 400 : 4000), error: r.error })
    }
  },
  {
    spec: {
      name: 'create_agent',
      group: 'agents',
      description: 'Make a new agent the user can chat with or hand tasks to: a name, what it does, standing instructions, and which Stitch tool areas it may use.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string', description: 'One line: what it does.' },
          instructions: { type: 'string', description: 'Who it is and how it works (its standing instructions).' },
          engine: { type: 'string', enum: ['dsh', 'hermes', 'stitch'], description: 'dsh = DeepSeek Harness (default; can code and use a workspace), hermes = Hermes Agent (if installed), stitch = Stitch’s fast built-in loop.' },
          tools: { type: 'array', items: { type: 'string', enum: [...APP_TOOL_GROUPS.map((g) => g.id), 'all', 'none'] }, description: 'Stitch tool areas (default all).' },
          workspace: { type: 'string', description: 'Default workspace name or id.' }
        },
        required: ['name', 'instructions']
      }
    },
    ui: { running: 'Making an agent', done: 'Made an agent', icon: UserPlus, detail: 'name' },
    async run(args) {
      await loadCollection('workspaces')
      const groups = list(args.tools)
      const appTools: AgentDef['appTools'] = !groups.length || groups.includes('all') ? 'all' : groups.includes('none') ? 'none' : (groups.filter((g) => APP_TOOL_GROUPS.some((x) => x.id === g)) as AppToolGroup[])
      const engine = (['dsh', 'hermes', 'stitch'].includes(str(args.engine)) ? str(args.engine) : 'dsh') as AgentEngine
      const now = Date.now()
      const a: AgentDef = {
        id: nanoid(10),
        name: str(args.name).trim() || 'Agent',
        description: str(args.description).trim(),
        icon: 'Bot',
        engine,
        instructions: str(args.instructions).trim(),
        appTools,
        approvals: 'ask',
        workspaceId: findWorkspace(args.workspace)?.id,
        createdAt: now,
        updatedAt: now
      }
      await db.put('agents', a)
      return ok({ id: a.id, name: a.name, engine: engineName(engine) })
    }
  },
  {
    spec: {
      name: 'create_workspace',
      group: 'agents',
      description: 'Make a workspace: a new project folder (under Documents\\Stitch Workspaces) agents can work in.',
      parameters: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, agent: { type: 'string', description: 'Agent that works there by default.' } }, required: ['name'] }
    },
    ui: { running: 'Making a workspace', done: 'Made a workspace', icon: FolderPlus, detail: 'name' },
    async run(args) {
      const w = await invoke('agents:newWorkspace', { name: str(args.name), description: str(args.description) || undefined, agentId: findAgent(args.agent)?.id })
      return ok({ id: w.id, name: w.name, path: w.path })
    }
  },
  {
    spec: {
      name: 'open_agents',
      group: 'agents',
      description: 'Show the Agents page, an agent’s chat, or a workspace.',
      parameters: { type: 'object', properties: { workspace: { type: 'string' }, chat: { type: 'string', description: 'Chat id (e.g. from delegate_task).' } } }
    },
    ui: { running: 'Opening agents', done: 'Opened agents', icon: Folders },
    async run(args) {
      await loadCollection('workspaces')
      const ws = findWorkspace(args.workspace)
      const to = str(args.chat) ? `/chat/${str(args.chat)}` : ws ? `/agents/workspace/${ws.id}` : '/agents'
      return navigateApp(to) ? ok({ opened: to }) : fail('The app window isn’t showing a page right now.')
    }
  }
]

export function guide(): string {
  return '- For coding, building apps or sites, or long multi-step jobs, hand the task to an agent with delegate_task (the Coder by default) — it works in its own chat and workspace while you keep talking.'
}
