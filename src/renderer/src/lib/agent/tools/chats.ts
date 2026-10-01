// App tools: chats — the user's conversations: list them, start a new one (with an agent, in a project or a workspace
// folder), rename, hand one to another agent, stop a reply that's running, delete (asks first), switch "Ask before
// generating" on, set how the agent's actions are approved (raising it needs the user's yes) and switch skills on or off
// for one chat. Switching "Ask before generating" off — and answering approval cards — stays with the user.
import { nanoid } from 'nanoid'
import { MessagesSquare } from 'lucide-react'
import { APPROVAL_MODES, approvalModeOf, isApprovalMode } from '@shared/approvals'
import type { Chat } from '@shared/types'
import { invoke } from '@/lib/api'
import { defaultLlm } from '@/lib/llm'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { ago } from './media-util'

function findChat(ref: unknown, current?: string): Chat | undefined {
  const r = str(ref).trim()
  if (!r || r === 'this' || r === 'current') return current ? db.get('chats', current) : undefined
  const all = db.all('chats')
  const n = r.toLowerCase()
  return db.get('chats', r) ?? all.find((c) => c.title.toLowerCase() === n) ?? all.find((c) => c.title.toLowerCase().includes(n))
}

function findAgentId(ref: unknown): string | undefined {
  const n = str(ref).toLowerCase().trim()
  if (!n) return undefined
  const all = db.all('agents')
  return (all.find((a) => a.id === n || a.name.toLowerCase() === n) ?? all.find((a) => a.name.toLowerCase().includes(n)))?.id
}

const ask = (error: string): ReturnType<typeof ok> => ({ text: JSON.stringify({ ok: false, needsConfirmation: true, error }) })

/** Raising an approval mode: the user says yes first (no mode lets an agent widen its own permissions). */
function raise(mode: 'auto' | 'full', where: string): ReturnType<typeof ok> {
  const m = APPROVAL_MODES.find((x) => x.id === mode)!
  return ask(
    `Switching ${where} to “${m.label}” (${m.description.toLowerCase()}) gives the agent more room${mode === 'full' ? ' — it can change any file on this PC and use the internet without asking' : ''}. Ask the user in plain words; call again with confirm: true only after a clear yes.`
  )
}

export const tools: AppTool[] = [
  {
    spec: {
      name: 'list_chats',
      group: 'app',
      description: 'The user’s chats, newest first: id, title, which agent runs it, its project, how many messages, when it was last used. `search` matches titles and message text.',
      parameters: { type: 'object', properties: { search: { type: 'string' }, limit: { type: 'number', description: 'Default 20.' } } }
    },
    ui: { running: 'Listing chats', done: 'Listed chats', icon: MessagesSquare, detail: 'search' },
    async run(args, ctx) {
      await Promise.all([loadCollection('chats'), loadCollection('agents'), loadCollection('projects')])
      const q = str(args.search).toLowerCase().trim()
      const all = db
        .all('chats')
        .filter((c) => !q || c.title.toLowerCase().includes(q) || c.messages.some((m) => m.content?.toLowerCase().includes(q)))
        .sort((a, b) => b.updatedAt - a.updatedAt)
      const limit = Math.round(num(args.limit, 1, 100, 20))
      return ok({
        chats: all.slice(0, limit).map((c) => ({
          id: c.id,
          title: c.title,
          ...(c.id === ctx.chatId ? { this_chat: true } : {}),
          agent: (c.agent?.agentId && db.get('agents', c.agent.agentId)?.name) || 'Stitch',
          ...(c.projectId ? { project: db.get('projects', c.projectId)?.name } : {}),
          messages: c.messages.length,
          used: ago(c.updatedAt)
        })),
        ...(all.length > limit ? { more: all.length - limit } : {})
      })
    }
  },
  {
    spec: {
      name: 'chat',
      group: 'app',
      description:
        'Do something with a chat: new (an empty chat, optionally with an agent, a project, a workspace folder and a first message the agent then answers), rename, set_agent (hand it to another agent), stop (stop a reply running in another chat), ask_first (switch “Ask before generating” on), approvals (how its agent’s actions are approved: ask = ask for approval, auto = approve routine actions and ask only for unsafe ones, full = full access — raising it needs the user’s clear yes), skill (switch a skill on / off for that chat only), open, or delete (asks first). `chat` is an id or title ("this" = the current one).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['new', 'rename', 'set_agent', 'stop', 'ask_first', 'approvals', 'skill', 'open', 'delete'] },
          chat: { type: 'string', description: 'Chat id or title (not for new).' },
          title: { type: 'string', description: 'new / rename.' },
          agent: { type: 'string', description: 'new / set_agent: agent name or id.' },
          project: { type: 'string', description: 'new: project name or id.' },
          message: { type: 'string', description: 'new: a first message to send (the chat’s agent answers it).' },
          workspace: { type: 'string', description: 'new: workspace name or id the agent works in (default: the agent’s own, else the new-chat default).' },
          mode: { type: 'string', enum: ['ask', 'auto', 'full'], description: 'approvals (and new): the approval mode.' },
          skill: { type: 'string', description: 'skill: the skill’s name or id.' },
          on: { type: 'boolean', description: 'skill: on (true) or off (false) in that chat.' },
          open: { type: 'boolean', description: 'new: show it to the user.' },
          confirm: { type: 'boolean', description: 'delete, and approvals auto / full: only after the user said yes.' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on a chat', done: 'Worked on a chat', icon: MessagesSquare, detail: 'action' },
    async run(args, ctx) {
      await Promise.all([loadCollection('chats'), loadCollection('agents'), loadCollection('projects'), loadCollection('workspaces'), loadCollection('skills')])
      const action = str(args.action)
      if (action === 'new') {
        const agentId = args.agent ? findAgentId(args.agent) : undefined
        if (args.agent && !agentId) return fail(`No agent "${str(args.agent)}".`)
        const agent = agentId ? db.get('agents', agentId) : undefined
        const pn = str(args.project).toLowerCase().trim()
        const project = pn ? (db.get('projects', str(args.project)) ?? db.all('projects').find((p) => p.name.toLowerCase().includes(pn))) : undefined
        if (pn && !project) return fail(`No project "${str(args.project)}".`)
        const wn = str(args.workspace).toLowerCase().trim()
        const ws = wn ? (db.get('workspaces', str(args.workspace)) ?? db.all('workspaces').find((w) => w.name.toLowerCase() === wn) ?? db.all('workspaces').find((w) => w.name.toLowerCase().includes(wn))) : undefined
        if (wn && !ws) return fail(`No workspace "${str(args.workspace)}". workspace {action:"list"} shows them.`)
        const mode = isApprovalMode(args.mode) ? args.mode : undefined
        if (mode && mode !== 'ask' && args.confirm !== true) return raise(mode, 'the new chat')
        const fallbackWs = useSettings.getState().settings?.agents?.workspace
        const workspaceId = ws?.id ?? agent?.workspaceId ?? (fallbackWs && db.get('workspaces', fallbackWs) ? fallbackWs : undefined)
        const runBy = agent?.id ?? (workspaceId ? 'stitch' : undefined)
        const now = Date.now()
        const text = str(args.message).trim()
        const chat: Chat = {
          id: nanoid(10),
          title: str(args.title).trim() || 'New chat',
          ...(project ? { projectId: project.id } : {}),
          createdAt: now,
          updatedAt: now,
          askBeforeGenerating: false,
          messages: [],
          llm: agent?.model?.kind === 'stitch' ? { connectorId: agent.model.connectorId, model: agent.model.model } : defaultLlm(),
          ...(runBy && (runBy !== 'stitch' || workspaceId) ? { agent: { agentId: runBy, ...(workspaceId ? { workspaceId } : {}) } } : {}),
          ...(mode ? { approvals: mode } : {})
        }
        if (workspaceId) void db.patch('workspaces', workspaceId, { openedAt: now })
        await db.put('chats', chat)
        if (text) {
          // The chat's own runtime starts its agent (Stitch's loop or a harness), as if the user had typed it.
          const { send } = await import('@/features/create/runtime')
          await send(chat.id, text, [])
        }
        if (bool(args.open)) navigateApp(`/chat/${chat.id}`)
        return ok({ chat: chat.id, title: db.get('chats', chat.id)?.title ?? chat.title, note: text ? `${agent?.name ?? 'Stitch'} is answering in that chat.` : 'Empty chat — it starts when the user writes.' })
      }
      const c = findChat(args.chat, ctx.chatId)
      if (!c) return fail(`No chat "${str(args.chat)}". list_chats shows them.`)
      switch (action) {
        case 'open':
          return navigateApp(`/chat/${c.id}`) ? ok({ opened: c.title }) : fail('No Stitch window is showing pages.')
        case 'rename': {
          const title = str(args.title).trim()
          if (!title) return fail('rename needs title.')
          await db.patch('chats', c.id, { title })
          return ok({ renamed: c.title, to: title })
        }
        case 'set_agent': {
          const agentId = findAgentId(args.agent)
          const agent = agentId ? db.get('agents', agentId) : undefined
          if (!agent) return fail(`No agent "${str(args.agent)}". list_agents shows them.`)
          if (c.id === ctx.chatId) return fail('Hand over this chat from its header (the agent chip) — not while it’s answering.')
          if (c.agent?.sessionId) await invoke('agents:reset', c.id).catch(() => {})
          const workspaceId = c.agent?.workspaceId ?? agent.workspaceId
          await db.patch('chats', c.id, { agent: { agentId: agent.id, ...(workspaceId ? { workspaceId } : {}) }, ...(agent.model?.kind === 'stitch' ? { llm: { connectorId: agent.model.connectorId, model: agent.model.model } } : {}) })
          return ok({ chat: c.title, agent: agent.name })
        }
        case 'stop': {
          if (c.id === ctx.chatId) return fail('That’s this conversation — just stop here.')
          const { stop } = await import('@/features/create/runtime')
          stop(c.id)
          return ok({ stopped: c.title })
        }
        case 'ask_first':
          await db.patch('chats', c.id, { askBeforeGenerating: true })
          return ok({ chat: c.title, ask_before_generating: true, note: 'Only the user can switch it off again.' })
        case 'approvals': {
          const mode = args.mode
          if (!isApprovalMode(mode)) return fail('mode is ask, auto or full.')
          const agent = db.get('agents', c.agent?.agentId ?? 'stitch')
          const was = approvalModeOf(c, agent)
          const rank = { ask: 0, auto: 1, full: 2 } as const
          // Giving an agent more room is the user's call: an explicit yes every time, whatever the current mode.
          if (mode !== 'ask' && rank[mode] > rank[was] && args.confirm !== true) return raise(mode, c.id === ctx.chatId ? 'this chat' : `“${c.title}”`)
          await db.patch('chats', c.id, { approvals: mode })
          return ok({ chat: c.title, approvals: APPROVAL_MODES.find((m) => m.id === mode)?.label, was: APPROVAL_MODES.find((m) => m.id === was)?.label })
        }
        case 'skill': {
          const n = str(args.skill).toLowerCase().trim()
          const all = db.all('skills').filter((x) => !x.native)
          const sk = all.find((x) => x.id === n || x.slug === n || x.name.toLowerCase() === n) ?? all.find((x) => x.name.toLowerCase().includes(n) || x.slug.includes(n))
          if (!n || !sk) return fail(`No skill "${str(args.skill)}". list_skills shows them.`)
          const on = args.on !== false
          if (on && !sk.enabled && sk.capabilities.some((cap) => !sk.grants.includes(cap)))
            return fail(`${sk.name} needs permissions the user hasn’t approved yet — switching it on is set_skill_enabled (the user approves them).`)
          await db.patch('chats', c.id, { skills: { ...(c.skills ?? {}), [sk.id]: on } })
          return ok({ chat: c.title, skill: sk.name, on })
        }
        case 'delete': {
          if (c.id === ctx.chatId) return fail('Can’t delete the conversation we’re in.')
          if (!confirmed(args, ctx, 'unsafe')) return ask(`Deleting the chat “${c.title}” (${c.messages.length} messages) removes it for good. Ask the user; call again with confirm: true only after a yes.`)
          await db.remove('chats', c.id)
          return ok({ deleted: c.title })
        }
      }
      return fail('action is new, rename, set_agent, stop, ask_first, approvals, skill, open or delete.')
    }
  }
]
