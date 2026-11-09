import { useMemo, useState, type ReactNode } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import {
  BookOpen,
  Blocks,
  Bot,
  Boxes,
  ChevronDown,
  Clapperboard,
  FolderOpen,
  Layers,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RotateCw,
  ScanFace,
  Search,
  Settings,
  Shapes,
  Sparkles,
  SquarePen,
  Trash2,
  Workflow,
  Zap
} from 'lucide-react'
import { fileUrl } from '@/lib/api'
import { cn, timeAgo } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { db, useCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { useAppSettings } from '@/stores/settings'
import { useUpdate } from '@/stores/update'
import { WorkspaceSection } from '@/features/agents/WorkspaceList'
import { IconButton } from '../ui/button'
import { Avatar, StatusDot } from '../ui/misc'
import { Tooltip } from '../ui/overlay'
import { LogoMark, Wordmark } from './logo'

export interface NavDef {
  to: string
  label: string
  icon: ReactNode
  match?: (path: string) => boolean
}

/** Main destinations (the desktop dock and the phone drawer share these lists). */
export const NAV: NavDef[] = [
  { to: '/', label: 'New chat', icon: <Plus />, match: (p) => p === '/' },
  { to: '/stories', label: 'Stories', icon: <BookOpen />, match: (p) => p.startsWith('/stories') },
  { to: '/characters', label: 'Characters', icon: <ScanFace />, match: (p) => p.startsWith('/characters') },
  { to: '/canvas', label: 'Canvas', icon: <Shapes />, match: (p) => p.startsWith('/canvas') },
  { to: '/generate/audio', label: 'Generate', icon: <Sparkles />, match: (p) => p.startsWith('/generate') },
  { to: '/studio', label: 'Studio', icon: <Clapperboard />, match: (p) => p.startsWith('/studio') },
  { to: '/assets', label: 'Assets', icon: <FolderOpen />, match: (p) => p.startsWith('/assets') }
]

export const NAV_MORE: NavDef[] = [
  { to: '/projects', label: 'Projects', icon: <Layers />, match: (p) => p.startsWith('/projects') },
  { to: '/agents', label: 'Agents', icon: <Bot />, match: (p) => p.startsWith('/agents') },
  { to: '/comfyui', label: 'ComfyUI', icon: <Workflow />, match: (p) => p.startsWith('/comfyui') },
  { to: '/models', label: 'Models', icon: <Boxes />, match: (p) => p.startsWith('/models') },
  { to: '/skills', label: 'Skills', icon: <Zap />, match: (p) => p.startsWith('/skills') },
  { to: '/connectors', label: 'Connectors', icon: <Blocks />, match: (p) => p.startsWith('/connectors') }
]

export function isNavActive(item: NavDef, pathname: string): boolean {
  return item.match ? item.match(pathname) : pathname === item.to
}

/** ComfyUI at a glance: dot state + a short label ("RTX 4090", "ComfyUI offline"). */
export function useComfyStatus(): { state: 'online' | 'warn' | 'offline'; label: string } {
  const comfy = useGen((s) => s.comfy)
  const online = comfy.filter((c) => c.online)
  const label = useMemo(() => {
    if (!comfy.length) return 'No ComfyUI'
    if (!online.length) return 'ComfyUI offline'
    return online.length > 1 ? `${online.length} GPUs ready` : (online[0].gpu ?? 'ComfyUI ready').replace(/NVIDIA GeForce /i, '')
  }, [comfy.length, online])
  return { state: online.length ? 'online' : comfy.length ? 'warn' : 'offline', label }
}

/** A downloaded update the user put off ("Later"): one click restarts into it. */
export function useUpdateReady(): { show: boolean; version?: string; install: () => Promise<void> } {
  const state = useUpdate((s) => s.state)
  const install = useUpdate((s) => s.install)
  return { show: state?.status === 'downloaded' && !!state.deferred, version: state?.version, install }
}

/**
 * The chats list: workspaces with their sessions first (`WorkspaceSection`), then the other recent chats — open,
 * delete, and (where there's room for it) rename in place.
 */
/**
 * Every chat in one list, like ChatGPT's sidebar: Workspaces first (each folds open to its sessions), then Recents =
 * the chats outside a workspace. The chat page's side panel and the phone's chats drawer. `heading` / `trailing` =
 * a panel of its own (the drawer: the title as a heading, its close button).
 */
export function ChatList({ max = 40, renamable, onOpen, heading, trailing }: { max?: number; renamable?: boolean; onOpen?: () => void; heading?: boolean; trailing?: ReactNode }): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <>
      <WorkspaceSection size="compact" onOpen={onOpen} heading={heading} trailing={trailing} className="mb-3" />
      <section aria-label="Recents" className="flex flex-col gap-0.5">
        <div className="flex h-8 items-center gap-2 pr-1 pl-2">
          <span className="label-caps flex-1">Recents</span>
          <IconButton
            label="New chat"
            size="xs"
            variant="ghost"
            onClick={() => {
              onOpen?.()
              navigate('/')
            }}
          >
            <SquarePen className="size-3.5" />
          </IconButton>
        </div>
        <RecentChats max={max} renamable={renamable} onOpen={onOpen} />
      </section>
    </>
  )
}

/** Chats outside a workspace (a workspace's sessions are listed under it). */
function RecentChats({ max = 40, renamable, onOpen }: { max?: number; renamable?: boolean; onOpen?: () => void }): React.JSX.Element {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const all = useCollection('chats')
  const workspaces = useCollection('workspaces')
  const chats = useMemo(() => {
    const ids = new Set(workspaces.map((w) => w.id))
    return all.filter((c) => !c.agent?.workspaceId || !ids.has(c.agent.workspaceId))
  }, [all, workspaces])
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const commit = (id: string): void => {
    const title = draft.trim()
    if (title && title !== chats.find((c) => c.id === id)?.title) void db.patch('chats', id, { title })
    setEditing(null)
  }
  if (chats.length === 0)
    return (
      <div className="flex flex-col items-center gap-2 px-3 py-6 text-center">
        <div className="relative">
          <div className="size-10 rotate-6 rounded-xl border border-line bg-white/[0.04]" />
          <div className="absolute inset-0 -rotate-6 rounded-xl border border-line bg-white/[0.06]" />
          <MessageSquare className="absolute inset-0 m-auto size-4 text-fg-3" />
        </div>
        <div className="text-[12px] font-medium text-fg-2">No chats yet</div>
        <div className="text-[11px] text-fg-3">Create one to get started</div>
      </div>
    )
  return (
    <>
      {chats.slice(0, max).map((c) => {
        const active = pathname === `/chat/${c.id}`
        if (editing === c.id)
          return (
            <div key={c.id} className="flex h-8 items-center rounded-lg bg-white/[0.07] px-1">
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={() => commit(c.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commit(c.id)
                  if (e.key === 'Escape') {
                    e.stopPropagation()
                    setEditing(null)
                  }
                }}
                aria-label="Chat name"
                className="h-6 min-w-0 flex-1 rounded-md bg-transparent px-1 text-[12.5px] text-fg outline-none"
              />
            </div>
          )
        return (
          <NavLink
            key={c.id}
            to={`/chat/${c.id}`}
            onClick={(e) => {
              // The row's own buttons (rename, delete) cancel the navigation; only a real open counts.
              if (!e.defaultPrevented) onOpen?.()
            }}
            className={cn('group flex h-8 items-center gap-2 rounded-lg px-2 text-[12.5px] transition-colors', active ? 'bg-white/[0.07] text-fg' : 'text-fg-2 hover:bg-white/[0.04] hover:text-fg')}
          >
            <span className="min-w-0 flex-1 truncate">{c.title}</span>
            <span className={cn('text-[10.5px] text-fg-3 group-hover:hidden', renamable && 'group-focus-within:hidden')}>{timeAgo(c.updatedAt)}</span>
            {renamable && (
              <button
                onClick={(e) => {
                  e.preventDefault()
                  setDraft(c.title)
                  setEditing(c.id)
                }}
                title="Rename"
                className="hidden size-5 place-items-center rounded text-fg-3 group-focus-within:grid group-hover:grid hover:text-fg"
              >
                <Pencil className="size-3" />
              </button>
            )}
            <button
              onClick={(e) => {
                e.preventDefault()
                // Its reply and anything it set going (the Director's runs, their renders) stop with it.
                void import('@/features/create/runtime').then((m) => m.deleteChat(c.id))
                if (active) navigate('/')
              }}
              title="Delete"
              className={cn('hidden size-5 place-items-center rounded text-fg-3 group-hover:grid hover:text-danger', renamable && 'group-focus-within:grid')}
            >
              <Trash2 className="size-3" />
            </button>
          </NavLink>
        )
      })}
    </>
  )
}

function NavItem({ item, active, collapsed }: { item: NavDef; active: boolean; collapsed: boolean }): React.JSX.Element {
  const body = (
    <NavLink
      to={item.to}
      className={cn('no-drag group relative flex h-9 items-center gap-2.5 rounded-[10px] px-1.5 text-[13px] font-medium transition-colors duration-200', active ? 'text-fg' : 'text-fg-2 hover:text-fg')}
    >
      {active && <motion.span layoutId="nav-active" className="absolute inset-0 rounded-[10px] border border-line bg-white/[0.07] hairline" transition={spring} />}
      {!active && <span className="absolute inset-0 rounded-[10px] bg-white/0 transition-colors duration-200 group-hover:bg-white/[0.04]" />}
      <span
        className={cn(
          'relative grid size-6.5 shrink-0 place-items-center rounded-lg border transition-all duration-300 [&>svg]:size-3.5',
          active ? 'border-transparent bg-grad text-white shadow-[0_4px_14px_-4px_color-mix(in_oklab,var(--accent)_80%,transparent)]' : 'border-line bg-white/[0.05] text-fg-2 group-hover:text-fg'
        )}
      >
        {item.icon}
      </span>
      <AnimatePresence initial={false}>
        {!collapsed && (
          <motion.span initial={{ opacity: 0, x: -4 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -4 }} transition={{ duration: 0.2, ease }} className="relative truncate">
            {item.label}
          </motion.span>
        )}
      </AnimatePresence>
    </NavLink>
  )
  return collapsed ? (
    <Tooltip content={item.label} side="right">
      {body}
    </Tooltip>
  ) : (
    body
  )
}

export function Sidebar({
  collapsed,
  onToggle,
  onSearch,
  extraNav = []
}: {
  collapsed: boolean
  onToggle: () => void
  onSearch: () => void
  /** More sections (the phone app adds "This phone"). */
  extraNav?: NavDef[]
}): React.JSX.Element {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const settings = useAppSettings()
  const avatar = useDoc('assets', settings?.persona?.avatarAssetId)
  const [chatsOpen, setChatsOpen] = useState(true)
  const comfy = useComfyStatus()

  return (
    <motion.aside
      animate={{ width: collapsed ? 64 : 248 }}
      transition={spring}
      className="sidebar-scrim drag relative z-10 flex h-full shrink-0 flex-col overflow-hidden pt-2 pb-3"
    >
      {/* Brand row */}
      <div className={cn('flex h-10 items-center gap-2 px-3', collapsed && 'justify-center px-0')}>
        <button onClick={() => navigate('/')} className="no-drag flex min-w-0 items-center gap-2 rounded-xl px-1.5 py-1 transition hover:bg-white/[0.05]">
          <LogoMark size={28} className="-my-1" />
          {!collapsed && <Wordmark height={15} className="mt-0.5 text-fg" />}
        </button>
        {!collapsed && (
          <div className="no-drag ml-auto flex items-center">
            <button onClick={onSearch} className="grid size-7 place-items-center rounded-lg text-fg-3 transition hover:bg-white/[0.06] hover:text-fg" title="Search (Ctrl+K)">
              <Search className="size-3.5" />
            </button>
            <button onClick={onToggle} className="grid size-7 place-items-center rounded-lg text-fg-3 transition hover:bg-white/[0.06] hover:text-fg" title="Collapse sidebar">
              <PanelLeftClose className="size-3.5" />
            </button>
          </div>
        )}
      </div>
      {collapsed && (
        <button onClick={onToggle} className="no-drag mx-auto mt-1 grid size-7 place-items-center rounded-lg text-fg-3 transition hover:bg-white/[0.06] hover:text-fg" title="Expand sidebar">
          <PanelLeftOpen className="size-3.5" />
        </button>
      )}

      <nav className="no-drag mt-3 flex flex-col gap-0.5 px-2.5">
        {NAV.map((n) => (
          <NavItem key={n.to} item={n} active={isNavActive(n, pathname)} collapsed={collapsed} />
        ))}
        <div className="mx-2 my-2 h-px bg-line" />
        {[...NAV_MORE, ...extraNav].map((n) => (
          <NavItem key={n.to} item={n} active={isNavActive(n, pathname)} collapsed={collapsed} />
        ))}
      </nav>

      {/* Chats */}
      {!collapsed && (
        <div className="no-drag mt-4 flex min-h-0 flex-1 flex-col px-2.5">
          <button onClick={() => setChatsOpen((o) => !o)} className="flex items-center justify-between px-2 py-1 text-[11.5px] font-medium text-fg-3 hover:text-fg-2">
            Chats
            <ChevronDown className={cn('size-3 transition-transform duration-300', !chatsOpen && '-rotate-90')} />
          </button>
          <AnimatePresence initial={false}>
            {chatsOpen && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.3, ease }}
                className="scroll-fade min-h-0 flex-1 overflow-y-auto"
              >
                <ChatList />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
      {collapsed && <div className="flex-1" />}

      {/* Footer */}
      <div className="no-drag mt-2 flex flex-col gap-1.5 px-2.5">
        <UpdatePill collapsed={collapsed} />
        <NavLink
          to="/settings?tab=gpus"
          className={cn('flex h-9 items-center gap-2.5 rounded-[10px] border border-line bg-white/[0.03] px-2.5 text-[12px] font-medium text-fg-2 transition hover:bg-white/[0.06] hover:text-fg', collapsed && 'justify-center px-0')}
        >
          <StatusDot state={comfy.state} />
          {!collapsed && <span className="truncate">{comfy.label}</span>}
        </NavLink>
        <div className={cn('flex items-center gap-2 rounded-[10px] px-1.5 py-1', collapsed && 'flex-col')}>
          <Avatar src={avatar ? fileUrl(avatar.path) : undefined} name={settings?.userName} size={30} className="ring-2 ring-[color-mix(in_oklab,var(--accent)_45%,transparent)]" />
          {!collapsed && <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{settings?.userName}</span>}
          <NavLink to="/settings" className={({ isActive }) => cn('grid size-7 place-items-center rounded-lg text-fg-3 transition hover:bg-white/[0.06] hover:text-fg', isActive && 'text-fg')}>
            <Settings className="size-3.5" />
          </NavLink>
        </div>
      </div>
    </motion.aside>
  )
}

/** Shown after "Later": one click restarts into the downloaded update. */
function UpdatePill({ collapsed }: { collapsed: boolean }): React.JSX.Element {
  const { show, version, install } = useUpdateReady()
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.button
          key="update-pill"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 36 }}
          exit={{ opacity: 0, height: 0 }}
          transition={{ duration: 0.3, ease }}
          onClick={() => void install()}
          title={`Restart to update to Stitch ${version}`}
          className={cn(
            'relative flex shrink-0 items-center gap-2.5 overflow-hidden rounded-[10px] border border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,transparent)] px-2.5 text-[12px] font-medium text-fg transition hover:bg-[color-mix(in_oklab,var(--accent)_20%,transparent)]',
            collapsed && 'justify-center px-0'
          )}
        >
          <RotateCw className="size-3.5 text-accent" />
          {!collapsed && <span className="truncate">Restart to update · {version}</span>}
        </motion.button>
      )}
    </AnimatePresence>
  )
}
