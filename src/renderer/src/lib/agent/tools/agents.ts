// App tools: agents — hand work to another agent (a coding agent in a workspace, or any agent the user made), make
// agents and workspaces. A handed-off task is an ordinary chat run by that agent: the user can open it any time.
import { nanoid } from 'nanoid'
import { FolderPlus, Folders, Send, UserPlus, Users } from 'lucide-react'
import { APP_TOOL_GROUPS, HARNESS_NAME, type AgentDef, type AgentEngine, type AppToolGroup, type HarnessId, type Workspace } from '@shared/agents'
import type { Chat } from '@shared/types'
import { invoke } from '@/lib/api'
import { defaultLlm } from '@/lib/llm'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, list, lookup, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { ago } from './media-util'

function findAgent(name: unknown): AgentDef | undefined {
  return lookup(db.all('agents'), name, (a) => a.name)
}

function findWorkspace(name: unknown): Workspace | undefined {
  const raw = str(name).trim()
  if (!raw) return undefined
  const all = db.all('workspaces')
  return all.find((w) => w.id === raw) ?? all.find((w) => w.path.toLowerCase() === raw.toLowerCase()) ?? lookup(all, raw, (w) => w.name)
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
      // An agent that was named but isn't found is an error — never quietly the Coder instead.
      const agent = str(args.agent).trim() ? findAgent(args.agent) : (db.get('agents', 'coder') ?? findAgent('coder'))
      if (!agent) return fail(`No agent called ${str(args.agent)}. Call list_agents.`)
      if (agent.id === (ctx.agentId ?? 'stitch') && !args.agent) return fail('That is you — pick another agent.')
      const task = str(args.task).trim()
      if (!task) return fail('Say what the task is.')
      // A workspace that was named but isn't found is an error too (not the agent's own one instead).
      let ws = str(args.workspace).trim() ? findWorkspace(args.workspace) : agent.workspaceId ? (db.get('workspaces', agent.workspaceId) ?? undefined) : undefined
      if (str(args.new_workspace).trim()) ws = await invoke('agents:newWorkspace', { name: str(args.new_workspace).trim(), agentId: agent.id })
      if (str(args.workspace).trim() && !ws) return fail(`No workspace called ${str(args.workspace)}. Call list_agents, or pass new_workspace.`)
      const now = Date.now()
      const chat: Chat = {
        id: nanoid(10),
        title: task.replace(/\s+/g, ' ').slice(0, 48),
        projectId: ctx.projectId,
        createdAt: now,
        updatedAt: now,
        askBeforeGenerating: false,
        llm: ctx.llm ?? defaultLlm(),
        agent: { agentId: agent.id, workspaceId: ws?.id },
        messages: []
      }
      await db.put('chats', chat)
      // Started the way a person starts it: on its harness when that's usable, else on Stitch's own loop (the
      // Director, an agent made for it, a harness that's switched off) — never a chat left unanswered.
      const { send, useRuntime } = await import('@/features/create/runtime')
      await send(chat.id, task, [])
      if (bool(args.open)) navigateApp(`/chat/${chat.id}`)
      if (!bool(args.wait)) return ok({ status: 'working', agent: agent.name, chat: chat.id, workspace: ws?.name, note: 'It works in its own chat; tell the user they can open it.' })
      // Its first answer, up to ~45 s (whichever engine runs it; the turn ends in the runtime either way).
      const until = Date.now() + 45_000
      while (Date.now() < until && useRuntime.getState().running[chat.id] && !ctx.signal?.aborted) await new Promise((r) => setTimeout(r, 400))
      const done = !useRuntime.getState().running[chat.id]
      const reply = [...(db.get('chats', chat.id)?.messages ?? [])].reverse().find((m) => m.role === 'assistant' && m.content.trim())
      const { useAgents } = await import('@/stores/agents')
      const error = useAgents.getState().runs[chat.id]?.error || undefined
      return ok({ status: done ? 'answered' : 'still working', agent: agent.name, chat: chat.id, reply: reply?.content.slice(0, ctx.voice ? 400 : 4000), ...(error ? { error } : {}) })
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
          engine: { type: 'string', enum: ['dsh', 'hermes', 'codex', 'gemini', 'stitch'], description: 'dsh = DeepSeek Harness (default; can code and use a workspace), hermes = Hermes Agent (if installed), codex = the user’s own Codex (their ChatGPT plan’s limits), gemini = Gemini CLI (their Google account’s limits) — both once set up and signed in on the Agents page, stitch = Stitch’s fast built-in loop.' },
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
      const engine = (['dsh', 'hermes', 'codex', 'gemini', 'stitch'].includes(str(args.engine)) ? str(args.engine) : 'dsh') as AgentEngine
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
      name: 'manage_agent',
      group: 'agents',
      description:
        'Change one of the user’s agents (name, what it does, instructions, engine, tool areas, default workspace, model), duplicate it, or delete it (asks first; built-in agents can be edited, not deleted; chats that used it go back to Stitch). Letting an agent skip permission prompts is the user’s own choice (Agents page).',
      parameters: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent name or id.' },
          action: { type: 'string', enum: ['update', 'duplicate', 'delete'] },
          name: { type: 'string' },
          description: { type: 'string' },
          instructions: { type: 'string' },
          engine: { type: 'string', enum: ['dsh', 'hermes', 'codex', 'gemini', 'stitch'] },
          tools: { type: 'array', items: { type: 'string', enum: [...APP_TOOL_GROUPS.map((g) => g.id), 'all', 'none'] } },
          workspace: { type: 'string', description: 'Default workspace name or id ("" = none).' },
          model: { type: 'string', description: 'Stitch engine: a text model "connectorId::model" or "" for the chat’s model.' },
          confirm: { type: 'boolean', description: 'delete: only after the user said yes.' }
        },
        required: ['agent', 'action']
      }
    },
    ui: { running: 'Changing an agent', done: 'Changed an agent', icon: UserPlus, detail: 'agent' },
    async run(args, ctx) {
      await Promise.all([loadCollection('agents'), loadCollection('workspaces'), loadCollection('chats')])
      const a = findAgent(args.agent)
      if (!a) return fail(`No agent "${str(args.agent)}". list_agents shows them.`)
      const action = str(args.action)
      const now = Date.now()
      if (action === 'duplicate') {
        const copy: AgentDef = { ...structuredClone(a), id: nanoid(10), name: str(args.name).trim() || `${a.name} copy`, createdAt: now, updatedAt: now }
        delete copy.builtin
        await db.put('agents', copy)
        return ok({ id: copy.id, name: copy.name })
      }
      if (action === 'delete') {
        if (a.builtin) return fail(`${a.name} is built in — it can be changed but not deleted.`)
        if (!confirmed(args, ctx, 'unsafe')) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `Deleting the agent ${a.name} moves it to the Trash (its chats go back to Stitch until it’s restored). Ask the user; call again with confirm: true only after a yes.` }) }
        const chats = db.all('chats').filter((c) => c.agent?.agentId === a.id)
        await db.remove('agents', a.id, { meta: { chatAgents: chats.map((c) => ({ id: c.id, agent: c.agent })) } })
        for (const c of chats) await db.patch('chats', c.id, { agent: { agentId: 'stitch', ...(c.agent?.workspaceId ? { workspaceId: c.agent.workspaceId } : {}) } })
        return ok({ deleted: a.name, chats_moved_to_stitch: chats.length })
      }
      if (action !== 'update') return fail('action is update, duplicate or delete.')
      const patch: Partial<AgentDef> = { updatedAt: now }
      if (args.name !== undefined) patch.name = str(args.name).trim() || a.name
      if (args.description !== undefined) patch.description = str(args.description).trim()
      if (args.instructions !== undefined) patch.instructions = str(args.instructions).trim()
      if (args.engine !== undefined && ['dsh', 'hermes', 'codex', 'gemini', 'stitch'].includes(str(args.engine))) patch.engine = str(args.engine) as AgentEngine
      if (args.tools !== undefined) {
        const groups = list(args.tools)
        patch.appTools = !groups.length || groups.includes('all') ? 'all' : groups.includes('none') ? 'none' : (groups.filter((g) => APP_TOOL_GROUPS.some((x) => x.id === g)) as AppToolGroup[])
      }
      if (args.workspace !== undefined) {
        if (!str(args.workspace)) patch.workspaceId = undefined
        else {
          const ws = findWorkspace(args.workspace)
          if (!ws) return fail(`No workspace "${str(args.workspace)}".`)
          patch.workspaceId = ws.id
        }
      }
      if (args.model !== undefined) {
        const m = str(args.model)
        if (!m) patch.model = undefined
        else {
          const [connectorId, ...rest] = m.split('::')
          if (!rest.length || !db.get('connectors', connectorId)) return fail('model is "connectorId::model" (list_text_models shows them) or "" for the chat’s model.')
          patch.model = { kind: 'stitch', connectorId, model: rest.join('::') }
        }
      }
      await db.patch('agents', a.id, patch)
      return ok({ agent: patch.name ?? a.name, changed: Object.keys(patch).filter((k) => k !== 'updatedAt') })
    }
  },
  {
    spec: {
      name: 'workspace',
      group: 'agents',
      description:
        'Agent workspaces (project folders): list them (recent first: path, last used, sessions, which one new chats use), a workspace’s sessions (its chats, newest first — continue one with chat {action:"open"}), new_session (the start page with that folder chosen, or with `message` a new chat whose agent starts on it), set_default (the folder new chats work in; "" workspace = none), list its files (one level, a sub-folder with `path`), read a text file, open it in Explorer or VS Code (PC only), rename it, add an existing folder as a new workspace (asks first — agents may then change files there), remove it from Stitch (asks first; the folder stays on disk) or trash_folder (moves the folder itself to the Recycle Bin — only when the user explicitly asked for that, and after their yes).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'sessions', 'new_session', 'set_default', 'list_files', 'read_file', 'open', 'rename', 'add_folder', 'remove', 'trash_folder'] },
          workspace: { type: 'string', description: 'Workspace name or id (not for list / add_folder).' },
          message: { type: 'string', description: 'new_session: the first message (the agent starts working on it at once).' },
          agent: { type: 'string', description: 'new_session: agent name or id (default: the workspace’s own).' },
          open: { type: 'boolean', description: 'new_session with message: show its chat.' },
          path: { type: 'string', description: 'list_files / read_file / open: a path inside the workspace; add_folder: the folder’s absolute path.' },
          app: { type: 'string', enum: ['explorer', 'code'], description: 'open: Explorer (default) or VS Code.' },
          name: { type: 'string', description: 'rename / add_folder: the name.' },
          confirm: { type: 'boolean', description: 'add_folder / remove / trash_folder: only after the user said yes.' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Working in a workspace', done: 'Worked in a workspace', icon: Folders, detail: 'action' },
    async run(args, ctx) {
      await Promise.all([loadCollection('workspaces'), loadCollection('agents'), loadCollection('chats')])
      const action = str(args.action)
      const chats = db.all('chats')
      const sessionsOf = (id: string): Chat[] => chats.filter((c) => c.agent?.workspaceId === id).sort((a, b) => b.updatedAt - a.updatedAt)
      const defaultWs = useSettings.getState().settings?.agents?.workspace
      if (action === 'list') {
        const rows = db
          .all('workspaces')
          .map((w) => {
            const ss = sessionsOf(w.id)
            const used = Math.max(w.openedAt ?? 0, w.updatedAt, ss[0]?.updatedAt ?? 0)
            return { w, ss, used }
          })
          .sort((a, b) => b.used - a.used)
        return ok({
          workspaces: rows.map(({ w, ss, used }) => ({
            id: w.id,
            name: w.name,
            path: w.path,
            last_used: ago(used),
            sessions: ss.length,
            agent: db.get('agents', w.agentId ?? 'coder')?.name,
            ...(defaultWs === w.id ? { new_chats_work_here: true } : {})
          })),
          ...(rows.length ? {} : { note: 'No workspaces yet — create_workspace makes one, add_folder adds a folder the user has.' })
        })
      }
      if (action === 'add_folder') {
        const path = str(args.path).trim()
        if (!/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(path)) return fail('path must be the folder’s absolute path.')
        if (!confirmed(args, ctx, 'unsafe')) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `Adding ${path} as a workspace lets agents read and change files there. Ask the user; call again with confirm: true after a yes.` }) }
        const w = await invoke('agents:newWorkspace', { name: str(args.name).trim() || path.split(/[\\/]/).filter(Boolean).pop() || 'Workspace', path })
        return ok({ id: w.id, name: w.name, path: w.path })
      }
      if (action === 'set_default' && !str(args.workspace).trim()) {
        await useSettings.getState().update({ agents: { workspace: '' } })
        return ok({ new_chats: 'start without a folder' })
      }
      const w = findWorkspace(args.workspace)
      if (!w) return fail(`No workspace "${str(args.workspace)}". workspace {action:"list"} lists them.`)
      const rel = str(args.path).trim().replace(/^[\\/]+/, '') || undefined
      switch (action) {
        case 'list_files': {
          const entries = await invoke('agents:files', w.id, rel)
          return ok({ workspace: w.name, path: rel ?? '.', entries: entries.slice(0, 200).map((e) => `${e.dir ? '[dir] ' : ''}${e.path}${e.size !== undefined && !e.dir ? ` (${e.size} B)` : ''}`), ...(entries.length > 200 ? { more: entries.length - 200 } : {}) })
        }
        case 'read_file': {
          if (!rel) return fail('read_file needs path.')
          const f = await invoke('agents:readFile', w.id, rel)
          if (f.binary) return ok({ path: f.path, binary: true, size: f.size })
          return ok({ path: f.path, text: f.text.slice(0, 12000), ...(f.truncated || f.text.length > 12000 ? { truncated: true } : {}) })
        }
        case 'open':
          await invoke('agents:open', w.id, rel, str(args.app) === 'code' ? 'code' : 'explorer')
          return ok({ opened: w.name })
        case 'rename': {
          const name = str(args.name).trim()
          if (!name) return fail('rename needs name.')
          await db.patch('workspaces', w.id, { name, updatedAt: Date.now() })
          return ok({ renamed: w.name, to: name })
        }
        case 'sessions': {
          const ss = sessionsOf(w.id)
          return ok({
            workspace: w.name,
            sessions: ss.slice(0, 40).map((c) => ({ id: c.id, title: c.title, agent: db.get('agents', c.agent?.agentId ?? 'stitch')?.name, used: ago(c.updatedAt), messages: c.messages.length, ...(c.agent?.run ? { working: true } : {}) })),
            ...(ss.length > 40 ? { more: ss.length - 40 } : {})
          })
        }
        case 'new_session': {
          const agent = findAgent(args.agent) ?? db.get('agents', w.agentId ?? 'coder')
          if (args.agent && !findAgent(args.agent)) return fail(`No agent "${str(args.agent)}". list_agents shows them.`)
          const text = str(args.message).trim()
          await db.patch('workspaces', w.id, { openedAt: Date.now() })
          if (!text) {
            navigateApp(`/?workspace=${encodeURIComponent(w.id)}${agent ? `&agent=${encodeURIComponent(agent.id)}` : ''}`)
            return ok({ opened: 'the start page', workspace: w.name, agent: agent?.name, note: 'The session starts with the user’s first message.' })
          }
          const now = Date.now()
          const chat: Chat = {
            id: nanoid(10),
            title: 'New session',
            createdAt: now,
            updatedAt: now,
            askBeforeGenerating: false,
            messages: [],
            llm: agent?.model?.kind === 'stitch' ? { connectorId: agent.model.connectorId, model: agent.model.model } : (ctx.llm ?? defaultLlm()),
            agent: { agentId: agent?.id ?? 'coder', workspaceId: w.id }
          }
          await db.put('chats', chat)
          const { send } = await import('@/features/create/runtime')
          await send(chat.id, text, [])
          if (bool(args.open)) navigateApp(`/chat/${chat.id}`)
          return ok({ chat: chat.id, workspace: w.name, agent: agent?.name, note: 'It works in that chat; the user can open it from the workspace’s sessions.' })
        }
        case 'set_default':
          await useSettings.getState().update({ agents: { workspace: w.id } })
          return ok({ new_chats_work_in: w.name, path: w.path })
        case 'trash_folder': {
          // Only ever on the user's explicit request: an explicit yes every time, whatever the approval mode.
          if (args.confirm !== true)
            return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `This moves the folder ${w.path} and everything in it to Stitch’s Trash (restorable from there) and removes ${w.name} from Stitch (${sessionsOf(w.id).length} sessions stay as chats). Only do it if the user asked to delete the folder itself; ask them to confirm, then call again with confirm: true.` }) }
          const r = await invoke('agents:trashWorkspace', w.id)
          return ok({ moved_to_trash: r.trashed, workspace_removed: w.name, restore: 'trash tool, action restore' })
        }
        case 'remove': {
          if (!confirmed(args, ctx, 'caution')) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `Removing ${w.name} takes it out of Stitch (the folder ${w.path} and its files stay). Ask the user; call again with confirm: true after a yes.` }) }
          const agents = db.all('agents').filter((x) => x.workspaceId === w.id)
          await db.remove('workspaces', w.id, { meta: { workspaceAgents: agents.map((x) => x.id), defaultWorkspace: defaultWs === w.id } })
          for (const a of agents) await db.patch('agents', a.id, { workspaceId: undefined })
          if (defaultWs === w.id) await useSettings.getState().update({ agents: { workspace: '' } })
          return ok({ removed: w.name, folder_kept: w.path })
        }
      }
      return fail('action is list, sessions, new_session, set_default, list_files, read_file, open, rename, add_folder, remove or trash_folder.')
    }
  },
  {
    spec: {
      name: 'agent_engine',
      group: 'agents',
      description: 'The agent engines (harnesses): DeepSeek Harness (dsh, bundled), Hermes Agent (if installed), Codex (the user’s ChatGPT plan) and Gemini CLI (their Google account) — status (incl. what each still needs: an install, or the user’s sign-in), start, or stop (asks first: it ends their running turns). Setting up Codex / Gemini CLI and signing in to them are the user’s, on the Agents page (navigate there and tell them). Switching them off for good is a setting (update_settings agents.*).',
      parameters: { type: 'object', properties: { harness: { type: 'string', enum: ['dsh', 'hermes', 'codex', 'gemini'] }, action: { type: 'string', enum: ['status', 'start', 'stop'] }, confirm: { type: 'boolean' } }, required: ['action'] }
    },
    ui: { running: 'Working on agent engines', done: 'Worked on agent engines', icon: Users, detail: 'action' },
    async run(args, ctx) {
      const action = str(args.action)
      const h = (['dsh', 'hermes', 'codex', 'gemini'].includes(str(args.harness)) ? str(args.harness) : 'dsh') as HarnessId
      const brief = (s: { name: string; available: boolean; running: boolean; version?: string; error?: string; disabled?: boolean; needs?: { what: string }; signIn?: unknown }): Record<string, unknown> => ({
        ...(s.needs ? { needs: `${s.needs.what} (the user sets it up on the Agents page)` } : {}),
        ...(s.signIn ? { sign_in: 'The user must sign in on the Agents page (it opens their browser).' } : {}), name: s.name, available: s.available, running: s.running, ...(s.version ? { version: s.version } : {}), ...(s.disabled ? { switched_off: true } : {}), ...(s.error ? { error: s.error } : {}) })
      if (action === 'status') return ok({ engines: (await invoke('agents:status')).harnesses.map(brief) })
      if (action === 'start') return ok(brief(await invoke('agents:start', h)))
      if (action === 'stop') {
        if (!confirmed(args, ctx, 'caution')) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `Stopping ${HARNESS_NAME[h]} ends any turn it’s working on (this conversation too, if it runs there). Ask the user first; call again with confirm: true.` }) }
        return ok(brief(await invoke('agents:stop', h)))
      }
      return fail('action is status, start or stop.')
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
