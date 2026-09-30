// One workspace: its sessions (chats that work in it) with "New session", and its files.
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, Check, Code2, FolderOpen, MessageSquare, MoreHorizontal, Plus, Settings2, Trash2 } from 'lucide-react'
import type { Workspace } from '@shared/agents'
import { isPhone, useCompact } from '@/lib/platform'
import { cn, timeAgo } from '@/lib/utils'
import { ease, rise, stagger } from '@/lib/motion'
import { Page } from '@/components/shell/page'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { EmptyState } from '@/components/ui/misc'
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { useAgentList, useAgent, useAgents } from '@/stores/agents'
import { db, useCollection, useDoc } from '@/stores/db'
import { FileBrowser } from './FileBrowser'
import { AgentGlyph, newAgentChat, openWorkspace, removeWorkspace, sessionsOf } from './parts'

function NewSessionButton({ w, className }: { w: Workspace; className?: string }): React.JSX.Element {
  const navigate = useNavigate()
  const agents = useAgentList()
  const start = async (agentId: string): Promise<void> => navigate(`/chat/${await newAgentChat(agentId, { workspaceId: w.id, title: 'New session' })}`)
  return (
    <Menu
      align="end"
      trigger={
        <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} className={className}>
          New session
        </Button>
      }
    >
      <MenuLabel>Start with</MenuLabel>
      {agents.map((a) => (
        <MenuItem key={a.id} icon={<AgentGlyph agent={a} size="xs" />} description={a.description} onSelect={() => void start(a.id)} hint={a.id === (w.agentId ?? 'coder') ? 'default' : undefined}>
          {a.name}
        </MenuItem>
      ))}
    </Menu>
  )
}

function Sessions({ w }: { w: Workspace }): React.JSX.Element {
  const navigate = useNavigate()
  const chats = useCollection('chats')
  const sessions = sessionsOf(chats, w.id)
  const runs = useAgents((s) => s.runs)
  if (!sessions.length)
    return (
      <EmptyState
        className="py-10"
        icon={<MessageSquare />}
        title="No sessions yet"
        body="A session is a chat with an agent working in this folder."
        action={<NewSessionButton w={w} />}
      />
    )
  return (
    <motion.div variants={stagger(0.03, 0.04)} initial="initial" animate="animate" className="flex flex-col gap-1">
      {sessions.map((c) => (
        <SessionRow key={c.id} title={c.title} agentId={c.agent?.agentId} updatedAt={c.updatedAt} running={!!runs[c.id]?.running} count={c.messages.filter((m) => m.role === 'user').length} onOpen={() => navigate(`/chat/${c.id}`)} />
      ))}
    </motion.div>
  )
}

function SessionRow({ title, agentId, updatedAt, running, count, onOpen }: { title: string; agentId?: string; updatedAt: number; running: boolean; count: number; onOpen: () => void }): React.JSX.Element {
  const agent = useAgent(agentId)
  return (
    <motion.button variants={rise} onClick={onOpen} className="clay-ghost group flex items-center gap-3 rounded-xl px-2.5 py-2 text-left max-md:py-2.5">
      <AgentGlyph agent={agent} size="sm" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium text-fg">{title}</span>
        <span className="block truncate text-[11px] text-fg-3">
          {agent.name} · {count === 1 ? '1 message' : `${count} messages`}
        </span>
      </span>
      {running ? <span className="glow-accent shrink-0 text-[11px] font-medium">Working…</span> : <span className="shrink-0 text-[11px] text-fg-3">{timeAgo(updatedAt)}</span>}
    </motion.button>
  )
}

/** Menu rows: which agent new sessions start with. */
function DefaultAgentItems({ w }: { w: Workspace }): React.JSX.Element {
  const agents = useAgentList()
  const current = w.agentId ?? 'coder'
  return (
    <>
      <MenuLabel>New sessions start with</MenuLabel>
      {agents.map((a) => (
        <MenuItem
          key={a.id}
          icon={<AgentGlyph agent={a} size="xs" />}
          right={a.id === current ? <Check className="size-3.5 text-accent drop-shadow-[0_0_4px_var(--glow)]" /> : undefined}
          onSelect={() => void db.patch('workspaces', w.id, { agentId: a.id, updatedAt: Date.now() })}
        >
          {a.name}
        </MenuItem>
      ))}
    </>
  )
}

export function WorkspacePage(): React.JSX.Element {
  const { id } = useParams()
  const navigate = useNavigate()
  const w = useDoc('workspaces', id)
  const compact = useCompact()
  const [tab, setTab] = useState<'sessions' | 'files'>('sessions')
  const [name, setName] = useState(w?.name ?? '')
  useEffect(() => setName(w?.name ?? ''), [w?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (id && w) void db.patch('workspaces', id, { openedAt: Date.now() })
  }, [id, !!w]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!w)
    return (
      <Page className="grid place-items-center">
        <EmptyState
          icon={<FolderOpen />}
          title="Workspace not found"
          body="It may have been removed from Stitch."
          action={
            <Button variant="secondary" icon={<ArrowLeft className="size-3.5" />} onClick={() => navigate('/agents')}>
              Agents
            </Button>
          }
        />
      </Page>
    )

  const commitName = (): void => {
    const n = name.trim()
    if (n && n !== w.name) void db.patch('workspaces', w.id, { name: n, updatedAt: Date.now() })
    else setName(w.name)
  }

  const header = (
    <div className="flex shrink-0 items-center gap-3 px-6 pt-5 pb-4 max-md:gap-1.5 max-md:px-2 max-md:pt-3 max-md:pb-3">
      <IconButton label="Back to Agents" className="max-md:size-10" onClick={() => navigate('/agents')}>
        <ArrowLeft className="size-4" />
      </IconButton>
      <span className="clay glow-accent grid size-10 shrink-0 place-items-center rounded-xl max-md:hidden [&>svg]:size-4.5">
        <FolderOpen />
      </span>
      <div className="min-w-0 flex-1">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          className="display w-full min-w-0 bg-transparent text-[22px] leading-tight outline-none max-md:text-[19px]"
        />
        <div className="truncate font-mono text-[11px] text-fg-3" title={w.path}>
          {w.path}
        </div>
      </div>
      {!isPhone && !compact && (
        <>
          <Button size="sm" variant="ghost" icon={<FolderOpen className="size-3.5" />} onClick={() => void openWorkspace(w, 'explorer')}>
            Explorer
          </Button>
          <Button size="sm" variant="ghost" icon={<Code2 className="size-3.5" />} onClick={() => void openWorkspace(w, 'code')}>
            VS Code
          </Button>
        </>
      )}
      <Menu
        align="end"
        trigger={
          <IconButton label="Workspace options" className="max-md:size-10">
            <MoreHorizontal className="size-4" />
          </IconButton>
        }
      >
        <DefaultAgentItems w={w} />
        <MenuSeparator />
        {!isPhone && compact && (
          <>
            <MenuItem icon={<FolderOpen />} onSelect={() => void openWorkspace(w, 'explorer')}>
              Show in Explorer
            </MenuItem>
            <MenuItem icon={<Code2 />} onSelect={() => void openWorkspace(w, 'code')}>
              Open in VS Code
            </MenuItem>
            <MenuSeparator />
          </>
        )}
        <MenuItem icon={<Settings2 />} onSelect={() => navigate('/agents')}>
          Manage agents…
        </MenuItem>
        <MenuItem
          danger
          icon={<Trash2 />}
          description="The folder and its files stay on your PC."
          onSelect={async () => {
            await removeWorkspace(w)
            navigate('/agents')
          }}
        >
          Remove from Stitch
        </MenuItem>
      </Menu>
    </div>
  )

  if (compact)
    return (
      <Page>
        {header}
        {w.description && <p className="-mt-1 px-4 pb-3 text-[12.5px] leading-snug text-fg-2">{w.description}</p>}
        <div className="flex items-center gap-2 px-4 pb-3">
          <Segmented
            value={tab}
            onChange={setTab}
            className="flex-1 [&>button]:h-9 [&>button]:flex-1 [&>button]:justify-center"
            items={[
              { value: 'sessions', label: 'Sessions' },
              { value: 'files', label: 'Files' }
            ]}
          />
          <NewSessionButton w={w} className="h-10 rounded-xl" />
        </div>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={tab} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="px-3 pb-6">
            {tab === 'sessions' ? <Sessions w={w} /> : <FileBrowser w={w} className="h-[calc(100vh-260px)] min-h-[360px]" />}
          </motion.div>
        </AnimatePresence>
      </Page>
    )

  return (
    <Page scroll={false} className="flex flex-col">
      {header}
      <div className="flex min-h-0 flex-1 gap-3 px-6 pb-6">
        <div className="glass hairline flex w-[320px] shrink-0 flex-col overflow-hidden rounded-2xl max-lg:w-[270px]">
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-line pr-2 pl-4">
            <span className="label-caps">Sessions</span>
            <NewSessionButton w={w} />
          </div>
          {w.description && <p className={cn('border-b border-line px-4 py-3 text-[12px] leading-snug text-fg-2')}>{w.description}</p>}
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            <Sessions w={w} />
          </div>
        </div>
        <FileBrowser w={w} className="min-w-0 flex-1" />
      </div>
    </Page>
  )
}
