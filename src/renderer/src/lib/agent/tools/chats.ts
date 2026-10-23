// App tools: chats — the user's conversations: list them, start a new one (with an agent, in a project or a workspace
// folder), rename, hand one to another agent, stop a reply that's running, delete (asks first), switch "Ask before
// generating" on, set how the agent's actions are approved (raising it needs the user's yes), switch skills on or off
// for one chat, and set how much its model thinks — up to Ultra / Ultracode (multi-agent workflows, `@shared/workflows`)
// with its budget (turning Ultra on and raising the budget need the user's yes). Switching "Ask before generating"
// off — and answering approval cards — stays with the user.
import { nanoid } from 'nanoid'
import { Gauge, History, MessagesSquare } from 'lucide-react'
import { contextLine, formatTokens, sizeLabel, untilCompact, usedTokens } from '@shared/context'
import { EFFORT_LEVELS, effectiveEffort, effortLabel, isEffort, type ThinkingEffort } from '@shared/llm-params'
import { autoCompactAt, chatReplyRoom, chatTokens, contextLimit, contextLoads, effortOf, modelMaxContext, modelMaxOutput, replyLine, replyTokens, requestEffort, setChatTokens } from '../context'
import { compactChat } from '../compact'
import { useWorkflows } from '../workflows'
import { APPROVAL_MODES, approvalModeOf, isApprovalMode } from '@shared/approvals'
import { HARNESS_NAME } from '@shared/agents'
import { budgetLabel, chatLedgerSpend, isUltra, ultraHelp, ultraKindOf, ultraLabel } from '@shared/workflows'
import type { Chat } from '@shared/types'
import { invoke } from '@/lib/api'
import { defaultLlm } from '@/lib/llm'
import { agentFor, engineFor, harnessEffortOf, usesChatModel } from '@/stores/agents'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, lookup, num, ok, str } from '../helpers'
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
  return lookup(db.all('agents'), ref, (a) => a.name)?.id
}

const ask = (error: string): ReturnType<typeof ok> => ({ text: JSON.stringify({ ok: false, needsConfirmation: true, error }) })

/**
 * The Ultra budget from a tool argument: output tokens (500000, "500k", "1.5M") — null = no limit ("none"), undefined =
 * not readable.
 */
function budgetOf(v: unknown): number | null | undefined {
  const s = str(v).trim().toLowerCase()
  if (/^(none|no limit|unlimited|off|null|default|auto)$/.test(s)) return null
  const m = /^([\d.]+)\s*([km])?(?:\s*tokens?)?$/.exec(s.replace(/[,_](?=\d)/g, ''))
  const n = m ? Math.round(Number(m[1]) * (m[2] === 'k' ? 1000 : m[2] === 'm' ? 1_000_000 : 1)) : NaN
  return Number.isFinite(n) && n > 0 ? Math.min(50_000_000, Math.max(10_000, n)) : undefined
}

/** Where Ultra's workflows run for a chat's engine. */
function ultraRuns(engine: ReturnType<typeof engineFor>): string {
  if (engine === 'stitch') return 'Stitch’s workflow tool: helper agents on Stitch’s own loop, as many at once as memory allows'
  if (engine === 'dsh') return 'DeepSeek Harness’s own workflow tool (its helpers can also edit files), asked for in every prompt — the Ultra budget doesn’t cap those runs'
  return `Stitch’s workflow tool over MCP — ${HARNESS_NAME[engine]} makes file changes itself`
}

/** Raising an approval mode: the user says yes first (no mode lets an agent widen its own permissions). */
function raise(mode: 'auto' | 'full', where: string): ReturnType<typeof ok> {
  const m = APPROVAL_MODES.find((x) => x.id === mode)!
  return ask(
    `Switching ${where} to “${m.label}” (${m.description.toLowerCase()}) gives the agent more room${mode === 'full' ? ' — it can change any file on this PC and use the internet without asking' : ''}. Ask the user in plain words; call again with confirm: true only after a clear yes.`
  )
}

/** A chat's spoken / typed lines (no tool results, notes or failed replies), for looking back. */
function linesOf(c: Chat): { at: number; who: 'you' | 'them'; text: string }[] {
  return c.messages
    .filter((m) => (m.role === 'user' && !m.note) || (m.role === 'assistant' && !m.content.startsWith('⚠')))
    .filter((m) => m.content.trim())
    .map((m) => ({ at: m.createdAt, who: m.role === 'user' ? ('them' as const) : ('you' as const), text: m.content.replace(/\s+/g, ' ').trim() }))
}

const clip = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n - 1)}…` : t)

/** The part of a line around the first word that matched. */
function around(text: string, words: string[], n = 260): string {
  const low = text.toLowerCase()
  const i = Math.min(...words.map((w) => low.indexOf(w)).filter((x) => x >= 0))
  if (!Number.isFinite(i) || text.length <= n) return clip(text, n)
  const start = Math.max(0, i - Math.floor(n / 3))
  return `${start > 0 ? '…' : ''}${clip(text.slice(start), n)}`
}

export const tools: AppTool[] = [
  {
    spec: {
      name: 'chat_history',
      group: 'app',
      description:
        'Look back at your conversations — every chat and call, not only this one (you are one mind across all of them). search: lines (yours and theirs) matching `query` across all chats, best matches first, with the chat and when; read: a chat word for word (`chat` = id or title; the last `limit` lines, or the ones around `query`); recent: your latest other conversations and how each left off.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['search', 'read', 'recent'] },
          query: { type: 'string', description: 'search: words to find; read: the part to read around.' },
          chat: { type: 'string', description: 'read: chat id or title ("this" = the current one).' },
          limit: { type: 'number', description: 'How many lines / chats (default 12, read 20).' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Looking back', done: 'Looked back', icon: History, detail: 'query' },
    async run(args, ctx) {
      await loadCollection('chats')
      const action = str(args.action) || 'search'
      const mine = (c: Chat): boolean => !c.id.startsWith('sub_') && linesOf(c).length > 0
      if (action === 'recent') {
        const n = Math.round(num(args.limit, 1, 30, 8))
        const list = db
          .all('chats')
          .filter((c) => c.id !== ctx.chatId && mine(c))
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, n)
        return ok({
          conversations: list.map((c) => {
            const lines = linesOf(c)
            return { id: c.id, title: c.title, when: ago(c.updatedAt), lines: lines.length, left_off: lines.slice(-2).map((l) => `${l.who}: ${clip(l.text, 220)}`) }
          })
        })
      }
      if (action === 'read') {
        const c = findChat(args.chat || 'this', ctx.chatId)
        if (!c) return fail(`No chat called “${str(args.chat)}”. Use chat_history recent or search to find it.`)
        const lines = linesOf(c)
        const n = Math.round(num(args.limit, 2, 80, 20))
        const q = str(args.query).toLowerCase().trim()
        let from = Math.max(0, lines.length - n)
        if (q) {
          const words = q.split(/\s+/).filter((w) => w.length > 2)
          const hit = lines.findIndex((l) => words.some((w) => l.text.toLowerCase().includes(w)))
          if (hit >= 0) from = Math.max(0, hit - Math.floor(n / 3))
        }
        return ok({ chat: c.title, id: c.id, lines_total: lines.length, from: from + 1, lines: lines.slice(from, from + n).map((l) => ({ when: ago(l.at), who: l.who, text: clip(l.text, 900) })) })
      }
      const q = str(args.query).toLowerCase().trim()
      if (!q) return fail('Say what to look for (query).')
      const words = q.split(/\s+/).filter((w) => w.length > 1)
      const n = Math.round(num(args.limit, 1, 40, 12))
      const hits: { score: number; at: number; chat: Chat; who: string; text: string }[] = []
      for (const c of db.all('chats')) {
        if (!mine(c)) continue
        for (const l of linesOf(c)) {
          const low = l.text.toLowerCase()
          const matched = words.filter((w) => low.includes(w)).length
          if (!matched) continue
          // All the words beat some of them; a whole phrase beats scattered words; newer beats older.
          const score = matched / words.length + (low.includes(q) ? 0.5 : 0) + Math.max(0, 0.2 - (Date.now() - l.at) / (30 * 86_400_000) * 0.2)
          hits.push({ score, at: l.at, chat: c, who: l.who, text: l.text })
        }
      }
      hits.sort((a, b) => b.score - a.score || b.at - a.at)
      return ok({
        found: hits.slice(0, n).map((h) => ({ chat: h.chat.title, id: h.chat.id, ...(h.chat.id === ctx.chatId ? { this_chat: true } : {}), when: ago(h.at), who: h.who, text: around(h.text, words) })),
        ...(hits.length > n ? { more: hits.length - n } : {}),
        ...(hits.length ? {} : { note: 'Nothing matched — try other words, or chat_history recent.' })
      })
    }
  },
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
        'Do something with a chat: new (an empty chat, optionally with an agent, a project, a workspace folder and a first message the agent then answers), rename, set_agent (hand it to another agent), stop (stop a reply running in another chat), ask_first (switch “Ask before generating” on), approvals (how its agent’s actions are approved: ask = ask for approval, auto = approve routine actions and ask only for unsafe ones, full = full access — raising it needs the user’s clear yes), skill (switch a skill on / off for that chat only), effort (how much its model thinks: off / low / medium / high / max; "default" = the model’s recommended; a level the model doesn’t have runs at the nearest one it has — the answer says which; a model or engine without thinking levels has just Standard (off or default: one agent answers as usual — also how Ultra goes off there) and ultra; ultra = the top of the slider, called Ultracode in code chats: Max thinking and the agent runs every substantive task as a multi-agent workflow — much more thorough, and it uses the user’s limits far faster, so switching it on needs the user’s clear yes; `budget` caps what all of the chat’s workflow runs may spend in output tokens — lowering it is free, raising it or "none" needs the user’s yes), open, or delete (asks first). `chat` is an id or title ("this" = the current one).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['new', 'rename', 'set_agent', 'stop', 'ask_first', 'approvals', 'skill', 'effort', 'open', 'delete'] },
          level: { type: 'string', enum: [...EFFORT_LEVELS.map((l) => l.id), 'default'], description: 'effort: the thinking level (ultra = Ultra / Ultracode).' },
          budget: { type: ['number', 'string'], description: 'effort: the Ultra budget — output tokens all of the chat’s workflow runs may spend (500000, "500k", "1M"), or "none" for no limit. Can be given without level.' },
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
          confirm: { type: 'boolean', description: 'delete, approvals auto / full, effort ultra and raising the Ultra budget: only after the user said yes.' }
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
        case 'effort': {
          const level = str(args.level).trim().toLowerCase()
          const budgetGiven = args.budget !== undefined && args.budget !== null && str(args.budget).trim() !== ''
          if (!level && !budgetGiven) return fail('effort needs level (and / or budget for Ultra).')
          if (level && level !== 'default' && !isEffort(level)) return fail(`level is ${EFFORT_LEVELS.map((l) => l.id).join(', ')} or default.`)
          const budget = budgetGiven ? budgetOf(args.budget) : undefined
          if (budgetGiven && budget === undefined) return fail(`Couldn’t read budget "${str(args.budget)}" — give output tokens (500000, "500k", "1M") or "none".`)
          // A harness agent with a model of its own thinks at its harness's levels; else the chat's model.
          const agent = agentFor(c)
          const engine = engineFor(c)
          const own = engine !== 'stitch' && !usesChatModel(agent)
          const sup = own ? harnessEffortOf(agent) : effortOf(c.llm ?? defaultLlm())
          const ultra = isUltra(level as ThinkingEffort)
          const kind = ultraKindOf(c, agent)
          const name = ultraLabel(kind)
          // Without thinking levels the slider has Standard and Ultra: off / default = Standard, which clears the choice
          // (as the slider does) — that's also how Ultra goes off there. Ultra is workflows as well as thinking, so it
          // works on a model that doesn't think too (no extra thinking then).
          const standard = !sup.levels.length && (level === 'off' || level === 'default')
          if (level && !ultra && !standard && !sup.levels.length)
            return fail(`${own ? `${agent.name}’s engine offers no thinking levels for its model` : 'This chat’s model doesn’t think'} — its effort is Standard (level "off") or ${name} (level "ultra").`)
          // More spending is the user's call: Ultra on, a higher budget or none at all — an explicit yes every time.
          if (ultra && !isUltra(c.effort) && args.confirm !== true)
            return ask(`${name} makes the agent run every substantive task as a multi-agent workflow with Max thinking — the most thorough, and it uses the user’s limits far faster. Ask the user in plain words; call again with confirm: true only after a clear yes.`)
          const raises = budget !== undefined && c.ultraBudget !== undefined && (budget === null || budget > c.ultraBudget)
          if (raises && args.confirm !== true)
            return ask(`Raising this chat’s ${name} budget from ${budgetLabel(c.ultraBudget)} to ${budgetLabel(budget)} lets its workflow runs spend more of the user’s limits. Ask the user; call again with confirm: true only after a clear yes.`)
          const patch: Partial<Chat> = {
            ...(level ? { effort: level === 'default' || standard ? undefined : (level as ThinkingEffort) } : {}),
            ...(budget !== undefined ? { ultraBudget: budget ?? undefined } : {})
          }
          const { voicePatch } = await import('@/lib/voice-chat/conversation')
          if (!voicePatch(c.id, (x) => ({ ...x, ...patch }))) await db.patch('chats', c.id, patch)
          const effort = level ? patch.effort : c.effort
          const total = budget !== undefined ? budget : (c.ultraBudget ?? null)
          // What the budget's ledger counts: the chat's runs in this window (going, or not on a card yet) and its cards' others.
          const spend = { budget: budgetLabel(total), spent: chatLedgerSpend(c.id, c.messages, Object.values(useWorkflows.getState().runs)) }
          // Only the budget: what it caps.
          if (!level) return ok({ chat: c.title, ...spend, note: `Caps what all of this chat’s workflow runs spend in output tokens${isUltra(effort) ? '' : ` (it’s not on ${name} now — runs still count when the user asks for a workflow)`}.` })
          const ultraOff = isUltra(c.effort) && !ultra ? { ultra: `${name} is off now — no more workflows unless the user asks for one` } : {}
          if (standard) {
            return ok({
              chat: c.title,
              effort: 'Standard',
              note: `${own ? `${agent.name}’s engine offers no thinking levels for its model` : 'this model doesn’t think'}: one agent answers as usual`,
              ...ultraOff
            })
          }
          // The level it really runs at (the one the effort pill shows).
          const runs = sup.levels.length ? (effectiveEffort(sup, effort) ?? sup.recommended) : undefined
          if (ultra) {
            return ok({
              chat: c.title,
              effort: name,
              thinking: runs ? effortLabel(runs) : `none — this model doesn’t think, so ${name} means the workflows alone`,
              means: ultraHelp(kind),
              runs_on: ultraRuns(engine),
              ...spend
            })
          }
          return ok({
            chat: c.title,
            effort: effortLabel(runs!),
            ...(level === 'default' ? { note: `the model’s recommended level (${effortLabel(sup.recommended)})` } : runs !== level ? { note: `this model doesn’t have ${level}; it runs at ${runs}` } : {}),
            how: own ? 'the engine’s own thinking setting (the nearest value it has)' : sup.how === 'budget' ? 'Stitch caps the thinking at each level’s budget' : 'the model’s own thinking setting',
            ...ultraOff
          })
        }
        case 'skill': {
          const raw = str(args.skill).trim()
          const n = raw.toLowerCase()
          const all = db.all('skills').filter((x) => !x.native)
          const sk = all.find((x) => x.id === raw || x.slug === n || x.name.toLowerCase() === n) ?? all.find((x) => x.name.toLowerCase().includes(n) || x.slug.includes(n))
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
          const { deleteChat } = await import('@/features/create/runtime')
          await deleteChat(c.id)
          return ok({ deleted: c.title, note: 'Its reply in progress, its subagents and any Director run it started stopped with it.' })
        }
      }
      return fail('action is new, rename, set_agent, stop, ask_first, approvals, skill, effort, open or delete.')
    }
  },
  {
    spec: {
      name: 'chat_context',
      group: 'app',
      description:
        'A chat’s context window: how full it is (tokens used / the window, split into instructions, tools, messages, tool results, attachments, thinking), how far from compacting itself, the thinking effort it runs at — or compact it now (older turns folded into a summary written by its model; the recent turns stay) — or `limits`: read / set the token limits of the chat’s model in chat and voice chat (context_length = the context a local model — LM Studio, Ollama, llama.cpp — is loaded with; max_tokens = the longest typed reply, voice_max_tokens = the longest spoken one; thinking comes on top of a reply; "auto" = Stitch sizes it: as much context as the conversation needs up to 128k, 8k replies in chat, 1.5k spoken — never more than the model can write). `effective` says what one reply may take ("8k reply + up to 4k thinking at Medium"). Raise max_tokens when replies stop at their limit; raise the context when a local model fails with a context / token-limit error. `chat` is an id or title ("this" = the current one).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['usage', 'compact', 'limits'] },
          chat: { type: 'string', description: 'Chat id or title (default: this one).' },
          context_length: { type: ['number', 'string'], description: 'limits: context tokens (e.g. 32768, "64k") or "auto".' },
          max_tokens: { type: ['number', 'string'], description: 'limits: longest typed reply in tokens (e.g. 16384, "16k") or "auto".' },
          voice_max_tokens: { type: ['number', 'string'], description: 'limits: longest spoken reply in voice chat (e.g. 2048) or "auto".' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Checking the context', done: 'Checked the context', icon: Gauge, detail: 'action' },
    async run(args, ctx) {
      await loadCollection('chats')
      const c = findChat(args.chat ?? 'this', ctx.chatId)
      if (!c) return fail(`No chat "${str(args.chat)}".`)
      if (str(args.action) === 'compact') {
        const r = await compactChat(c.id)
        return r.ok ? ok({ chat: c.title, ...(r.folded ? { folded_messages: r.folded } : {}), ...(r.error ? { note: r.error } : {}) }) : fail(r.error ?? 'Couldn’t compact.')
      }
      const llm = c.llm ?? defaultLlm()
      const effort = requestEffort(c, llm, false)
      const limits = (): Record<string, unknown> => {
        const t = chatTokens(llm)
        const window = contextLimit(llm)
        const most = modelMaxOutput(llm)
        return {
          context_length: contextLoads(llm) ? (t?.contextLength ? sizeLabel(t.contextLength) : `auto (as needed, up to ${window ? sizeLabel(window) : '128k'})`) : `${window ? sizeLabel(window) : 'unknown'} (set by the provider)`,
          max_tokens: t?.maxTokens ? sizeLabel(replyTokens(llm)) : `auto (${sizeLabel(replyTokens(llm))})`,
          voice_max_tokens: t?.voiceMaxTokens ? sizeLabel(replyTokens(llm, true)) : `auto (${sizeLabel(replyTokens(llm, true))})`,
          ...(most ? { model_max_reply: sizeLabel(most) } : {}),
          effective: replyLine(llm, false, effort)
        }
      }
      if (str(args.action) === 'limits') {
        if (!llm) return fail('This chat has no text model.')
        const unread: string[] = []
        const tokens = (key: string, min: number, max: number): number | null | undefined => {
          const v = args[key]
          if (v === undefined || v === null || v === '') return undefined
          const s = String(v).trim()
          if (/^(auto|default|reset)$/i.test(s)) return null
          // "8k" = 8192, "1M" = 1048576 (as model sizes are counted); "16k tokens" too.
          const m = /^([\d.]+)\s*([km])?(?:\s*tokens?)?$/i.exec(s)
          const n = m ? Math.round(Number(m[1]) * (m[2]?.toLowerCase() === 'k' ? 1024 : m[2] ? 1_048_576 : 1)) : NaN
          if (!Number.isFinite(n) || n <= 0) {
            unread.push(`${key} "${s}"`)
            return undefined
          }
          return Math.min(max, Math.max(min, n))
        }
        const most = modelMaxOutput(llm)
        const contextLength = tokens('context_length', 2048, modelMaxContext(llm) ?? 1_048_576)
        const asked = { maxTokens: tokens('max_tokens', 256, 131_072), voiceMaxTokens: tokens('voice_max_tokens', 256, 131_072) }
        if (unread.length) return fail(`Couldn’t read ${unread.join(' and ')} — give a number of tokens (8192, "8k", "64k") or "auto".`)
        if (contextLength === undefined && asked.maxTokens === undefined && asked.voiceMaxTokens === undefined) return ok({ chat: c.title, model: llm.model, ...limits() })
        if (contextLength !== undefined && !contextLoads(llm)) return fail(`${llm.model}’s context window is set by its provider — only max_tokens and voice_max_tokens can change.`)
        // Never more than the model can write in one reply.
        const capped = most && [asked.maxTokens, asked.voiceMaxTokens].some((n) => n && n > most)
        const fit = (n: number | null | undefined): number | null | undefined => (n && most ? Math.min(n, most) : n)
        const maxTokens = fit(asked.maxTokens)
        const voiceMaxTokens = fit(asked.voiceMaxTokens)
        await setChatTokens(llm, { ...(contextLength !== undefined ? { contextLength } : {}), ...(maxTokens !== undefined ? { maxTokens } : {}), ...(voiceMaxTokens !== undefined ? { voiceMaxTokens } : {}) })
        return ok({
          chat: c.title,
          model: llm.model,
          ...limits(),
          note: `${capped ? `${llm.model} writes at most ${sizeLabel(most)} in one reply, so the limit is that. ` : ''}Applies to every chat and voice chat on this model from the next reply.`
        })
      }
      const u = c.usage
      if (!u) return ok({ chat: c.title, usage: 'none yet — the chat hasn’t made a request', ...limits(), ...(effort ? { effort: effortLabel(effort) } : {}) })
      const used = usedTokens(u)
      const live = { ...u, limit: contextLimit(llm) ?? u.limit }
      const left = u.autoCompactAt !== undefined ? u.autoCompactAt - used : untilCompact(live, autoCompactAt(), chatReplyRoom(llm, false, effort, live.limit))
      return ok({
        chat: c.title,
        context: contextLine(live),
        used,
        ...(live.limit ? { limit: live.limit } : {}),
        parts: Object.fromEntries(Object.entries(u.parts ?? {}).map(([k, v]) => [k, formatTokens(v ?? 0)])),
        ...(left !== undefined ? { until_auto_compact: formatTokens(Math.max(0, left)) } : { auto_compact: 'off' }),
        ...limits(),
        counted: u.exact ? 'exact (the model’s tokenizer)' : u.reported ? 'reported by the provider' : 'estimated',
        ...(effort ? { effort: effortLabel(effort) } : {}),
        ...(u.rateLimits ? { rate_limits: u.rateLimits } : {})
      })
    }
  }
]
