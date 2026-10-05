// Agents: the agents (built-in Stitch and Coder plus the user's own), the workspaces they work in, and the engines
// that run them (DeepSeek Harness, bundled; Hermes Agent, optional; the MCP endpoint harnesses reach Stitch through).
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import {
  AlertTriangle,
  Bot,
  Braces,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  Gem,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Play,
  Plug,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Star,
  TerminalSquare,
  Trash2,
  Wrench
} from 'lucide-react'
import type { AgentDef, HarnessId, HarnessStatus, Workspace } from '@shared/agents'
import { HARNESS_NAME } from '@shared/agents'
import { errorText, invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { cn, timeAgo } from '@/lib/utils'
import { rise, stagger } from '@/lib/motion'
import { Page, PageHeader } from '@/components/shell/page'
import { Button, IconButton } from '@/components/ui/button'
import { Badge, ProgressBar, SectionTitle, Skeleton, StatusDot } from '@/components/ui/misc'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { harnessUsable, loadAgentsStatus, startHarness, useAgent, useAgentList, useAgents, useAgentsStatus } from '@/stores/agents'
import { useCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { AgentEditor, blankAgent } from './AgentEditor'
import { NewWorkspaceDialog } from './NewWorkspace'
import { AgentGlyph, deleteAgent, duplicateAgent, EngineLine, newAgentChat, sessionsOf, toolsSummary } from './parts'
import { newSessionPath, useWorkspaceActions, WorkspaceSection } from './WorkspaceList'

// ─── Agents ──────────────────────────────────────────────────────────────────

function AgentCard({ agent, sessions, onEdit }: { agent: AgentDef; sessions: number; onEdit: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const workspace = useCollection('workspaces').find((w) => w.id === agent.workspaceId)
  const chat = async (): Promise<void> => navigate(`/chat/${await newAgentChat(agent.id)}`)
  return (
    <motion.div variants={rise} className="glass hairline flex flex-col rounded-2xl p-4 max-md:p-3.5">
      <div className="flex items-start gap-3">
        <AgentGlyph agent={agent} />
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="flex items-center gap-2">
            <span className="truncate text-[14px] font-semibold tracking-tight">{agent.name}</span>
            {agent.builtin && <Badge>Built-in</Badge>}
          </div>
          <EngineLine agent={agent} className="mt-0.5" />
        </div>
        <Menu
          align="end"
          trigger={
            <IconButton label="Agent options" size="sm" className="-mt-0.5 -mr-1 max-md:size-9">
              <MoreHorizontal className="size-4" />
            </IconButton>
          }
        >
          <MenuItem icon={<Pencil />} onSelect={onEdit}>
            Edit
          </MenuItem>
          <MenuItem
            icon={<Copy />}
            onSelect={async () => {
              const copy = await duplicateAgent(agent)
              toast.success(`Made ${copy.name}`)
            }}
          >
            Duplicate
          </MenuItem>
          {!agent.builtin && (
            <>
              <MenuSeparator />
              <MenuItem danger icon={<Trash2 />} onSelect={() => void deleteAgent(agent)}>
                Delete
              </MenuItem>
            </>
          )}
        </Menu>
      </div>
      <p className="mt-3 line-clamp-2 min-h-[2lh] text-[12.5px] leading-snug text-fg-2">{agent.description || <span className="text-fg-3">No description.</span>}</p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Badge className="[&>svg]:size-2.5">
          <Wrench /> {toolsSummary(agent.appTools)}
        </Badge>
        {workspace && (
          <Badge className="max-w-full min-w-0 [&>svg]:size-2.5 [&>svg]:shrink-0">
            <Folder /> <span className="truncate">{workspace.name}</span>
          </Badge>
        )}
        {agent.approvals === 'full' ? (
          <Badge tone="danger" className="[&>svg]:size-2.5">
            <ShieldAlert /> Full access
          </Badge>
        ) : (
          agent.approvals === 'auto' && (
            <Badge className="[&>svg]:size-2.5">
              <ShieldCheck /> Approves routine actions
            </Badge>
          )
        )}
      </div>
      <div className="mt-4 flex items-center gap-2 max-md:mt-3.5">
        <Button size="sm" variant="primary" icon={<MessageSquare className="size-3.5" />} onClick={() => void chat()} className="max-md:h-9 max-md:flex-1">
          Chat
        </Button>
        <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" />} onClick={onEdit} className="max-md:h-9">
          Edit
        </Button>
        <span className="flex-1 max-md:hidden" />
        {sessions > 0 && <span className="text-[11px] text-fg-3 tabular-nums max-md:hidden">{sessions === 1 ? '1 chat' : `${sessions} chats`}</span>}
      </div>
    </motion.div>
  )
}

// ─── Workspaces ──────────────────────────────────────────────────────────────

function WorkspaceCard({ w }: { w: Workspace }): React.JSX.Element {
  const navigate = useNavigate()
  const chats = useCollection('chats')
  const agent = useAgent(w.agentId ?? 'coder')
  const sessions = sessionsOf(chats, w.id)
  const newSession = (): void => void navigate(newSessionPath(w))
  const actions = useWorkspaceActions()
  const isDefault = useSettings((s) => s.settings?.agents?.workspace === w.id)
  return (
    <motion.div variants={rise} className="glass hairline flex flex-col rounded-2xl p-4 max-md:p-3.5">
      <div className="flex items-start gap-3">
        <button onClick={() => navigate(`/agents/workspace/${w.id}`)} className="clay-btn grid size-10 shrink-0 place-items-center rounded-xl text-fg-2 hover:text-fg [&>svg]:size-4.5" aria-label={`Open ${w.name}`}>
          <FolderOpen />
        </button>
        <button onClick={() => navigate(`/agents/workspace/${w.id}`)} className="min-w-0 flex-1 pt-0.5 text-left">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold tracking-tight">{w.name}</span>
            {isDefault && <Badge tone="accent">Default</Badge>}
          </div>
          <div className="mt-0.5 truncate font-mono text-[11px] text-fg-3" title={w.path}>
            {w.path}
          </div>
        </button>
        <Menu
          align="end"
          trigger={
            <IconButton label="Workspace options" size="sm" className="-mt-0.5 -mr-1 max-md:size-9">
              <MoreHorizontal className="size-4" />
            </IconButton>
          }
        >
          {actions.items(w)}
        </Menu>
        {actions.dialogs}
      </div>
      {w.description && <p className="mt-2.5 line-clamp-2 text-[12px] leading-snug text-fg-2">{w.description}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11.5px] text-fg-3">
        <span className="inline-flex items-center gap-1.5">
          <AgentGlyph agent={agent} size="xs" /> {agent.name}
        </span>
        <span>{w.openedAt ? `Opened ${timeAgo(w.openedAt)}` : `Added ${timeAgo(w.createdAt)}`}</span>
        <span>{sessions.length === 1 ? '1 session' : `${sessions.length} sessions`}</span>
      </div>
      {sessions.length > 0 && (
        <div className="mt-3 -mx-1.5 flex flex-col">
          {sessions.slice(0, 3).map((c) => (
            <button key={c.id} onClick={() => navigate(`/chat/${c.id}`)} className="clay-ghost group/row flex h-8 items-center gap-2 rounded-lg px-1.5 text-left max-md:h-10">
              <MessageSquare className="size-3.5 shrink-0 text-fg-3 transition-[color,filter] duration-200 group-hover/row:text-accent group-hover/row:drop-shadow-[0_0_5px_var(--glow-soft)]" />
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg-2 transition-colors duration-200 group-hover/row:text-fg">{c.title}</span>
              <span className="shrink-0 text-[11px] text-fg-3">{timeAgo(c.updatedAt)}</span>
            </button>
          ))}
        </div>
      )}
      <div className="mt-auto flex items-center gap-2 pt-4 max-md:pt-3.5">
        <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" />} onClick={newSession} className="max-md:h-9 max-md:flex-1">
          New session
        </Button>
        <Button size="sm" variant="ghost" icon={<FolderOpen className="size-3.5" />} onClick={() => navigate(`/agents/workspace/${w.id}`)} className="max-md:h-9 max-md:flex-1">
          Files
        </Button>
      </div>
    </motion.div>
  )
}

// ─── Engines ─────────────────────────────────────────────────────────────────

function HarnessCard({ id, h }: { id: HarnessId; h?: HarnessStatus }): React.JSX.Element {
  const starting = useAgents((s) => !!s.starting[id])
  const startError = useAgents((s) => s.startError[id])
  const error = startError ?? h?.error
  const name = h?.name ?? HARNESS_NAME[id]
  const available = !!h?.available
  const subscription = id === 'codex' || id === 'gemini'
  const [installing, setInstalling] = useState(false)
  const inst = h?.install
  const signIn = h?.signIn
  const state = error || signIn ? 'warn' : h?.running ? 'online' : 'offline'
  const stateText = !h
    ? 'Unknown'
    : inst?.busy
      ? (inst.phase ?? 'Installing…')
      : !available
        ? id === 'hermes'
          ? 'Not installed · optional'
          : subscription
            ? 'Not set up · optional'
            : 'Not available'
        : signIn
          ? `Sign in to use it${signIn.busy ? ' · waiting for the browser…' : ''}`
          : h.running
            ? 'Running'
            : error
              ? 'Stopped with an error'
              : 'Idle · starts with the first chat'
  const install = async (): Promise<void> => {
    setInstalling(true)
    try {
      const next = await invoke('agents:install', id)
      if (next.install?.error) toast.error(`Couldn’t set up ${name}`, next.install.error)
      else if (next.available) toast.success(`${name} is ready`, id === 'gemini' ? 'Sign in with your Google account when it asks.' : 'Start it, then pick it for an agent.')
      await loadAgentsStatus(true)
    } catch (err) {
      toast.error(`Couldn’t set up ${name}`, errorText(err))
    } finally {
      setInstalling(false)
    }
  }
  const signInWith = (methodId: string): void => {
    void invoke('agents:signIn', id, methodId)
      .then((next) => {
        if (next.signIn?.error) toast.error('Sign-in didn’t finish', next.signIn.error)
        else if (!next.signIn) toast.success(`Signed in to ${name}`)
        return loadAgentsStatus(true)
      })
      .catch((err) => toast.error('Sign-in didn’t finish', errorText(err)))
  }
  const models = h?.models ?? []
  // Where it lives: the user's own setup it reads (DeepSeek Harness imports `~/.dsh`), the home Stitch runs it with, the launcher.
  const folders = [
    h?.imported && { label: 'Your setup', path: h.imported, open: true },
    h?.home && h.home !== h.imported && { label: h.imported ? 'Sessions' : 'Home', path: h.home, open: true },
    !h?.imported && !h?.home && h?.path && { label: 'Program', path: h.path, open: false }
  ].filter((f): f is { label: string; path: string; open: boolean } => !!f)
  return (
    <motion.div variants={rise} className="glass hairline flex flex-col rounded-2xl p-4 max-md:p-3.5">
      <div className="flex items-start gap-3">
        <span className={cn('clay grid size-10 shrink-0 place-items-center rounded-xl [&>svg]:size-4.5', available ? 'glow-accent' : 'text-fg-3')}>
          {id === 'dsh' ? <TerminalSquare /> : id === 'codex' ? <Braces /> : id === 'gemini' ? <Gem /> : <Cpu />}
        </span>
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[14px] font-semibold tracking-tight">{name}</span>
            {h?.bundled && <Badge tone="accent">Bundled</Badge>}
            {h?.version && <span className="font-mono text-[11px] text-fg-3">{h.version.replace(/^v?/, 'v')}</span>}
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-fg-3">
            <StatusDot state={state} /> {stateText}
          </div>
        </div>
        {available ? (
          <Button size="sm" variant="secondary" loading={starting} icon={error ? <RefreshCw className="size-3.5" /> : <Play className="size-3.5" />} onClick={() => void startHarness(id)} disabled={h?.running && !error}>
            {error ? 'Retry' : h?.running ? 'Running' : 'Start'}
          </Button>
        ) : h?.needs?.installable && !isPhone ? (
          <Button size="sm" variant="secondary" loading={installing || !!inst?.busy} icon={<Download className="size-3.5" />} onClick={() => void install()}>
            Install
          </Button>
        ) : h?.needs?.url && !isPhone ? (
          <Button size="sm" variant="ghost" icon={<ExternalLink className="size-3.5" />} onClick={() => void invoke('sys:openExternal', h.needs!.url!)}>
            Get it
          </Button>
        ) : (
          (id === 'hermes' || subscription) && (
            <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} onClick={() => void loadAgentsStatus(true)}>
              Check again
            </Button>
          )
        )}
      </div>
      <p className="mt-3 text-[12px] leading-snug text-fg-2">
        {id === 'dsh'
          ? 'Uses your DeepSeek Harness settings and models — its providers, keys, default model and skills.'
          : id === 'codex'
            ? available
              ? 'Runs your own Codex, signed in with your ChatGPT account: agents on it use your plan’s limits, with Codex’s tools plus Stitch’s.'
              : (h?.needs?.what ?? 'Use your ChatGPT plan’s limits in Stitch: install OpenAI Codex and sign in there, and any agent can run on it.')
            : id === 'gemini'
              ? available
                ? 'Runs Gemini CLI with your Google account: agents on it use your free or Google AI plan’s limits, with its tools plus Stitch’s.'
                : (h?.needs?.what ?? 'Use your Google account’s Gemini limits in Stitch.')
              : available
                ? 'Uses your Hermes Agent settings, models, skills and memory.'
                : 'An optional engine. When Hermes Agent is installed on this PC, Stitch finds it and any agent can run on it with your Hermes setup.'}
        {!available && h?.needs?.size ? <span className="text-fg-3"> ({h.needs.size})</span> : null}
      </p>
      {inst?.busy && (
        <div className="mt-3 flex flex-col gap-1.5">
          <ProgressBar value={inst.progress} />
          <span className="text-[11px] text-fg-3">{inst.phase ?? 'Installing…'}</span>
        </div>
      )}
      {!inst?.busy && inst?.error && <div className="mt-2 text-[11.5px] leading-snug text-danger">{inst.error}</div>}
      {signIn && (
        // Signing in is the user's: agents operating the screen never press these.
        <div data-agent-block="credentials" className="milled mt-3 flex flex-col gap-2 rounded-xl p-3">
          <span className="text-[11.5px] leading-snug text-fg-2">
            {id === 'codex' ? 'Codex needs your ChatGPT sign-in.' : id === 'gemini' ? 'Gemini CLI needs your Google sign-in.' : `${name} needs signing in.`} It opens in your browser; Stitch never sees it.
          </span>
          {!isPhone && (
            <div className="flex flex-wrap gap-1.5">
              {(signIn.methods.length ? signIn.methods : [{ id: '', name: 'Sign in' }])
                .filter((m) => m.id && !/api.?key|vertex|gateway/i.test(`${m.id} ${m.name}`))
                .map((m) => (
                  <Button key={m.id} size="sm" variant="secondary" loading={signIn.busy} onClick={() => signInWith(m.id)}>
                    {m.name}
                  </Button>
                ))}
            </div>
          )}
          {signIn.error && <span className="text-[11px] text-danger">{signIn.error}</span>}
        </div>
      )}
      {folders.length > 0 && (
        <div className="milled mt-3 flex flex-col rounded-xl py-1">
          {folders.map((f) => (
            <div key={f.label} className="flex min-h-8 items-center gap-2 pr-1 pl-3">
              <span className="w-[76px] shrink-0 text-[10.5px] font-medium text-fg-3 max-md:w-[64px]">{f.label}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-2" title={f.path}>
                {f.path}
              </span>
              {!isPhone && f.open && (
                <IconButton label={`Open ${f.label.toLowerCase()} folder`} size="sm" onClick={() => void invoke('sys:openPath', f.path).catch((err) => toast.error('Couldn’t open the folder', errorText(err)))}>
                  <ExternalLink className="size-3.5" />
                </IconButton>
              )}
            </div>
          ))}
        </div>
      )}
      {available && (
        <div className="mt-3">
          <div className="label-caps pb-1.5">Models</div>
          {models.length ? (
            <div className="flex flex-wrap gap-1.5">
              {models.slice(0, 12).map((m) => (
                <span key={m.value} title={[m.group, m.description].filter(Boolean).join(' · ') || m.value} className="inline-flex">
                  <Badge tone={m.value === h?.defaultModel ? 'accent' : 'default'} className="h-6 px-2 text-[11px] font-medium tracking-normal">
                    {m.value === h?.defaultModel && <Star className="size-3 fill-current" />}
                    {m.label}
                  </Badge>
                </span>
              ))}
              {models.length > 12 && <span className="inline-flex h-6 items-center px-1 text-[11px] text-fg-3">+{models.length - 12} more</span>}
            </div>
          ) : (
            <div className="text-[12px] text-fg-3">{h?.defaultModel ? `Default: ${h.defaultModel}. ` : ''}Start it to see every model it offers.</div>
          )}
          {!!h?.reasoning?.length && <div className="mt-2 text-[11.5px] text-fg-3">Reasoning effort: {h.reasoning.map((r) => r.label).join(' · ')}</div>}
        </div>
      )}
      {error && (
        <div className="mt-3 flex items-start gap-2 rounded-xl border border-[color-mix(in_oklab,var(--danger)_30%,transparent)] bg-[color-mix(in_oklab,var(--danger)_8%,transparent)] px-3 py-2 text-[11.5px] leading-snug text-danger">
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          <span className="selectable min-w-0 break-words">{error}</span>
        </div>
      )}
    </motion.div>
  )
}

function Engines(): React.JSX.Element {
  const { status, error, loading } = useAgentsStatus()
  if (!status && loading)
    return (
      <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
        <Skeleton className="h-[210px] rounded-2xl" />
        <Skeleton className="h-[210px] rounded-2xl" />
      </div>
    )
  if (!status)
    return (
      <div className="glass hairline flex items-center gap-3 rounded-2xl p-4 max-md:flex-col max-md:items-start">
        <AlertTriangle className="size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium">Couldn’t read the agent engines</div>
          <div className="selectable mt-0.5 text-[12px] break-words text-fg-3">{error ?? 'No answer from Stitch.'}</div>
        </div>
        <Button size="sm" variant="secondary" icon={<RefreshCw className="size-3.5" />} onClick={() => void loadAgentsStatus(true)}>
          Try again
        </Button>
      </div>
    )
  const by = (id: HarnessId): HarnessStatus | undefined => status.harnesses.find((h) => h.id === id)
  return (
    <motion.div variants={stagger(0.05, 0.05)} initial="initial" animate="animate" className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
        <HarnessCard id="dsh" h={by('dsh')} />
        <HarnessCard id="hermes" h={by('hermes')} />
        <HarnessCard id="codex" h={by('codex')} />
        <HarnessCard id="gemini" h={by('gemini')} />
      </div>
      <motion.div variants={rise} className="glass hairline flex items-center gap-3 rounded-2xl px-4 py-3 max-md:flex-wrap max-md:p-3.5">
        <span className="clay grid size-9 shrink-0 place-items-center rounded-xl text-fg-2 [&>svg]:size-4">
          <Plug />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium">Stitch tools for harnesses</div>
          <div className="text-[11.5px] text-fg-3">Harness sessions reach Stitch’s app tools through a local MCP endpoint (this PC only).</div>
        </div>
        {status.mcp ? (
          <div className="flex min-w-0 items-center gap-2 max-md:w-full">
            <span className="milled min-w-0 truncate rounded-lg px-2.5 py-1 font-mono text-[11px] text-fg-2 max-md:flex-1" title={status.mcp.url}>
              {status.mcp.url}
            </span>
            <Badge tone="accent">{status.mcp.tools} tools</Badge>
          </div>
        ) : (
          <span className="text-[11.5px] text-fg-3">Starts with the first harness session.</span>
        )}
      </motion.div>
    </motion.div>
  )
}

// ─── Page ────────────────────────────────────────────────────────────────────

export function AgentsPage(): React.JSX.Element {
  const navigate = useNavigate()
  const agents = useAgentList()
  const chats = useCollection('chats')
  const [editing, setEditing] = useState<AgentDef | null>(null)
  const [newWs, setNewWs] = useState(false)
  const count = (id: string): number => chats.filter((c) => (c.agent?.agentId ?? 'stitch') === id).length

  return (
    <Page>
      <PageHeader
        icon={<Bot />}
        title="Agents"
        subtitle="Agents run Stitch for you, write code in your workspaces and take on long tasks — on DeepSeek Harness, Hermes Agent or Stitch’s own loop."
        actions={
          <>
            <Button variant="secondary" icon={<FolderPlus className="size-3.5" />} onClick={() => setNewWs(true)} className="max-md:h-10 max-md:flex-1">
              New workspace
            </Button>
            <Button variant="primary" icon={<Plus className="size-3.5" />} onClick={() => setEditing(blankAgent(harnessUsable('dsh') ? 'dsh' : 'stitch'))} className="max-md:h-10 max-md:flex-1">
              New agent
            </Button>
          </>
        }
      />
      <div className="flex flex-col gap-10 px-8 pb-14 max-md:gap-8 max-md:px-4 max-md:pb-8">
        <section className="flex flex-col gap-3.5">
          <SectionTitle icon={<Bot />} action={<span className="text-[11.5px] text-fg-3">{agents.length} agents</span>}>
            Agents
          </SectionTitle>
          <motion.div variants={stagger(0.04, 0.04)} initial="initial" animate="animate" className="grid grid-cols-3 gap-3 max-xl:grid-cols-2 max-md:grid-cols-1 max-md:gap-2.5">
            {agents.map((a) => (
              <AgentCard key={a.id} agent={a} sessions={count(a.id)} onEdit={() => setEditing(a)} />
            ))}
            <motion.button
              variants={rise}
              whileTap={{ scale: 0.98 }}
              onClick={() => setEditing(blankAgent(harnessUsable('dsh') ? 'dsh' : 'stitch'))}
              className="clay-ghost group/new flex min-h-[196px] flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-line-strong text-fg-3 hover:border-transparent hover:text-fg-2 max-md:min-h-[72px] max-md:flex-row"
            >
              <span className="clay grid size-9 place-items-center rounded-xl transition-[color,filter] duration-200 group-hover/new:glow-accent [&>svg]:size-4">
                <Plus />
              </span>
              <span className="text-[12.5px] font-medium">New agent</span>
            </motion.button>
          </motion.div>
        </section>

        <WorkspaceSection
          cards={(list) => (
            <motion.div variants={stagger(0.04, 0.08)} initial="initial" animate="animate" className="grid grid-cols-3 gap-3 max-xl:grid-cols-2 max-md:grid-cols-1 max-md:gap-2.5">
              {list.map((w) => (
                <WorkspaceCard key={w.id} w={w} />
              ))}
            </motion.div>
          )}
        />

        <section className="flex flex-col gap-3.5">
          <SectionTitle icon={<Cpu />}>Engines</SectionTitle>
          <Engines />
        </section>
      </div>
      <AgentEditor agent={editing} open={!!editing} onClose={() => setEditing(null)} />
      <NewWorkspaceDialog open={newWs} onClose={() => setNewWs(false)} onCreated={(w) => navigate(`/agents/workspace/${w.id}`)} />
    </Page>
  )
}
