// Workspaces as a list, the way a coding app lists its projects: a "Workspaces" header (search · sort / filter /
// view · new or add a folder) over each workspace — its folder row, a "New session" row and its sessions, newest
// first, each one line with its age. The Agents page shows it in full (or as cards); the chats flyout and the phone's
// chats drawer show it compact above the other chats. Also the workspace menu and its rename / Recycle Bin dialogs
// every surface shares.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { create } from 'zustand'
import { Check, ChevronRight, Code2, Folder, FolderOpen, FolderPlus, LayoutGrid, List, MoreHorizontal, Pencil, Plus, Search, SlidersHorizontal, Star, StarOff, Trash2, Undo2 } from 'lucide-react'
import type { Workspace } from '@shared/agents'
import type { Chat, ID } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { ease, springSnappy } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { Input, SearchField } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { Dialog, Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { useAgent, useAgents } from '@/stores/agents'
import { db, useCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { NewWorkspaceDialog } from './NewWorkspace'
import { openWorkspace, removeWorkspace } from './parts'

// ─── preferences (per PC, shared by every list) ──────────────────────────────

export type WorkspaceSort = 'recent' | 'name' | 'added'
export type WorkspaceSessions = 'recent' | 'all' | 'none'

interface Prefs {
  sort: WorkspaceSort
  /** How many sessions each workspace shows: the 5 newest (+ "Show more"), all, or none (folders only). */
  sessions: WorkspaceSessions
  /** Only workspaces that have sessions. */
  activeOnly: boolean
  /** The Agents page: list or cards. */
  view: 'list' | 'cards'
  /** Folded workspaces. */
  folded: Record<ID, true>
}

const PREFS_KEY = 'stitch.workspaces.list'
const DEFAULTS: Prefs = {
  sort: 'recent',
  sessions: 'recent',
  activeOnly: false,
  view: 'list',
  folded: {}
}

function loadPrefs(): Prefs {
  try {
    return {
      ...DEFAULTS,
      ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>)
    }
  } catch {
    return DEFAULTS
  }
}

const usePrefs = create<Prefs & { set: (p: Partial<Prefs>) => void }>((set, get) => ({
  ...loadPrefs(),
  set: (p) => {
    set(p)
    try {
      const { sort, sessions, activeOnly, view, folded } = { ...get(), ...p }
      localStorage.setItem(PREFS_KEY, JSON.stringify({ sort, sessions, activeOnly, view, folded }))
    } catch {
      /* private window: the choice lasts this session */
    }
  }
}))

const SHOW_RECENT = 5

// ─── helpers ─────────────────────────────────────────────────────────────────

/** "now", "12m", "5h", "8d", "3w", "4mo", "2y". */
export function shortAge(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000)
  if (s < 60) return 'now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 14) return `${d}d`
  if (d < 60) return `${Math.floor(d / 7)}w`
  if (d < 365) return `${Math.floor(d / 30)}mo`
  return `${Math.floor(d / 365)}y`
}

/** When it was last worked in: opened, or a session's last message (else when it was added). */
const lastUsed = (w: Workspace, sessions: Chat[]): number => Math.max(w.openedAt ?? w.createdAt, sessions[0]?.updatedAt ?? 0)

export interface WorkspaceGroup {
  w: Workspace
  /** Its sessions (newest first), already narrowed by the search. */
  sessions: Chat[]
  /** All of its sessions. */
  total: number
  used: number
}

/** Workspaces with their sessions, sorted and filtered by the list's preferences and a search. */
export function useWorkspaceGroups(query = ''): WorkspaceGroup[] {
  const workspaces = useCollection('workspaces')
  const chats = useCollection('chats')
  const { sort, activeOnly } = usePrefs()
  return useMemo(() => {
    const q = query.trim().toLowerCase()
    const by = new Map<ID, Chat[]>()
    for (const c of chats) {
      const id = c.agent?.workspaceId
      if (id) by.set(id, [...(by.get(id) ?? []), c])
    }
    const groups: WorkspaceGroup[] = []
    for (const w of workspaces) {
      const all = (by.get(w.id) ?? []).sort((a, b) => b.updatedAt - a.updatedAt)
      if (activeOnly && !all.length) continue
      const hit = !q || w.name.toLowerCase().includes(q) || w.path.toLowerCase().includes(q)
      const sessions = hit ? all : all.filter((c) => c.title.toLowerCase().includes(q))
      if (q && !hit && !sessions.length) continue
      groups.push({ w, sessions, total: all.length, used: lastUsed(w, all) })
    }
    return groups.sort((a, b) => (sort === 'name' ? a.w.name.localeCompare(b.w.name) : sort === 'added' ? b.w.createdAt - a.w.createdAt : b.used - a.used))
  }, [workspaces, chats, query, sort, activeOnly])
}

/** Start a new session in a workspace: the start page with that folder (and its agent) chosen in the tray. */
export function newSessionPath(w: Workspace): string {
  return `/?workspace=${encodeURIComponent(w.id)}`
}

// ─── the workspace menu + its dialogs ────────────────────────────────────────

/** The actions on a workspace every surface offers, plus the rename / Recycle Bin dialogs they open. */
export function useWorkspaceActions(): {
  items: (w: Workspace, opts?: { open?: boolean }) => ReactNode
  dialogs: ReactNode
} {
  const navigate = useNavigate()
  const defaultWs = useSettings((s) => s.settings?.agents?.workspace)
  const update = useSettings((s) => s.update)
  const [renaming, setRenaming] = useState<Workspace | null>(null)
  const [trashing, setTrashing] = useState<Workspace | null>(null)

  const items = (w: Workspace, opts: { open?: boolean } = {}): ReactNode => (
    <>
      {opts.open !== false && (
        <MenuItem icon={<FolderOpen />} onSelect={() => navigate(`/agents/workspace/${w.id}`)}>
          Open workspace
        </MenuItem>
      )}
      <MenuItem icon={<Plus />} onSelect={() => navigate(newSessionPath(w))}>
        New session
      </MenuItem>
      {!isPhone && (
        <>
          <MenuSeparator />
          <MenuItem icon={<FolderOpen />} onSelect={() => void openWorkspace(w, 'explorer')}>
            Show in Explorer
          </MenuItem>
          <MenuItem icon={<Code2 />} onSelect={() => void openWorkspace(w, 'code')}>
            Open in VS Code
          </MenuItem>
        </>
      )}
      <MenuSeparator />
      <MenuItem icon={<Pencil />} onSelect={() => setRenaming(w)}>
        Rename…
      </MenuItem>
      {defaultWs === w.id ? (
        <MenuItem icon={<StarOff />} description="New chats start without a folder again." onSelect={() => void update({ agents: { workspace: '' } })}>
          Stop using for new chats
        </MenuItem>
      ) : (
        <MenuItem icon={<Star />} description="New chats work in this folder unless you choose another." onSelect={() => void update({ agents: { workspace: w.id } })}>
          Use for new chats
        </MenuItem>
      )}
      <MenuSeparator />
      <MenuItem icon={<Undo2 />} description="The folder and its files stay on your PC." onSelect={() => void removeWorkspace(w)}>
        Remove from Stitch
      </MenuItem>
      <MenuItem danger icon={<Trash2 />} onSelect={() => setTrashing(w)}>
        Move folder to Recycle Bin…
      </MenuItem>
    </>
  )

  const dialogs = (
    <>
      <RenameWorkspaceDialog w={renaming} onClose={() => setRenaming(null)} />
      <TrashWorkspaceDialog w={trashing} onClose={() => setTrashing(null)} />
    </>
  )
  return { items, dialogs }
}

function RenameWorkspaceDialog({ w, onClose }: { w: Workspace | null; onClose: () => void }): React.JSX.Element {
  const [name, setName] = useState('')
  useEffect(() => setName(w?.name ?? ''), [w])
  const save = (): void => {
    const n = name.trim()
    if (w && n && n !== w.name) void db.patch('workspaces', w.id, { name: n, updatedAt: Date.now() })
    onClose()
  }
  return (
    <Dialog
      open={!!w}
      onOpenChange={(o) => !o && onClose()}
      title="Rename workspace"
      description="Only its name in Stitch changes — the folder keeps its own."
      width={420}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} className="max-md:h-11 max-md:flex-1">
            Cancel
          </Button>
          <Button variant="primary" onClick={save} disabled={!name.trim()} className="max-md:h-11 max-md:flex-[2]">
            Rename
          </Button>
        </>
      }
    >
      <div className="p-5 max-md:p-4">
        <Input autoFocus aria-label="Workspace name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
      </div>
    </Dialog>
  )
}

function TrashWorkspaceDialog({ w, onClose }: { w: Workspace | null; onClose: () => void }): React.JSX.Element {
  const chats = useCollection('chats')
  const [busy, setBusy] = useState(false)
  const sessions = w ? chats.filter((c) => c.agent?.workspaceId === w.id).length : 0
  const trash = async (): Promise<void> => {
    if (!w) return
    setBusy(true)
    try {
      const r = await invoke('agents:trashWorkspace', w.id)
      toast.success(`${w.name} moved to the Recycle Bin`, `${r.trashed} — restore it from the Recycle Bin if you need it back.`)
      onClose()
    } catch (err) {
      toast.error('Couldn’t move the folder', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={!!w}
      onOpenChange={(o) => !o && onClose()}
      title={`Move “${w?.name ?? ''}” to the Recycle Bin?`}
      width={460}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} className="max-md:h-11 max-md:flex-1">
            Cancel
          </Button>
          <Button variant="danger" loading={busy} icon={<Trash2 className="size-3.5" />} onClick={() => void trash()} className="max-md:h-11 max-md:flex-[2]">
            Move to Recycle Bin
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 p-5 text-[12.5px] leading-relaxed text-fg-2 max-md:p-4">
        <p>The folder and everything in it go to the Recycle Bin on this PC, and the workspace leaves Stitch.</p>
        <div className="milled truncate rounded-lg px-3 py-2 font-mono text-[11.5px] text-fg" title={w?.path}>
          {w?.path}
        </div>
        <p className="text-fg-3">
          {sessions ? `Its ${sessions === 1 ? 'session stays' : `${sessions} sessions stay`} in your chats, working without a folder. ` : ''}
          To keep the folder, choose Remove from Stitch instead.
        </p>
      </div>
    </Dialog>
  )
}

// ─── header ──────────────────────────────────────────────────────────────────

function OptionItem({ on, children, onSelect, icon }: { on: boolean; children: ReactNode; onSelect: () => void; icon?: ReactNode }): React.JSX.Element {
  return (
    <MenuItem icon={icon} onSelect={onSelect} right={on ? <Check className="size-3.5 shrink-0 text-accent drop-shadow-[0_0_4px_var(--glow)]" /> : undefined}>
      {children}
    </MenuItem>
  )
}

/** "Workspaces" with search, sort / filter / view and new-or-add buttons on the right. */
export function WorkspacesHeader({
  searching,
  onSearching,
  onNew,
  views,
  size = 'page',
  count,
  heading,
  trailing
}: {
  searching: boolean
  onSearching: (on: boolean) => void
  onNew: (mode: 'new' | 'existing') => void
  /** Offer list / cards (the Agents page). */
  views?: boolean
  size?: 'page' | 'compact'
  count?: number
  /** Compact lists that are a panel of their own (the phone drawer): the title as a heading. */
  heading?: boolean
  /** After the buttons (the drawer's close). */
  trailing?: ReactNode
}): React.JSX.Element {
  const p = usePrefs()
  const page = size === 'page'
  const btn = page ? 'sm' : 'xs'
  const icon = page ? 'size-4' : 'size-3.5'
  return (
    <div className={cn('flex items-center gap-2', page ? 'min-h-8' : heading ? 'h-13 pr-0 pl-3' : 'h-8 pr-1 pl-2')}>
      {page ? (
        <h2 className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-fg">
          <span className="text-accent drop-shadow-[0_0_6px_var(--glow-soft)] [&>svg]:size-4">
            <FolderOpen />
          </span>
          Workspaces
          {!!count && <span className="text-[11.5px] font-normal text-fg-3 tabular-nums">{count}</span>}
        </h2>
      ) : heading ? (
        <span className="text-[16px] font-semibold tracking-tight">Workspaces</span>
      ) : (
        <span className="label-caps">Workspaces</span>
      )}
      <span className="flex-1" />
      <IconButton label="Search workspaces" size={btn} active={searching} onClick={() => onSearching(!searching)} className="max-md:size-9">
        <Search className={icon} />
      </IconButton>
      <Menu
        align="end"
        className="w-[230px]"
        trigger={
          <IconButton label="Sort, filter and view" size={btn} className="max-md:size-9">
            <SlidersHorizontal className={icon} />
          </IconButton>
        }
      >
        <MenuLabel>Sort by</MenuLabel>
        <OptionItem on={p.sort === 'recent'} onSelect={() => p.set({ sort: 'recent' })}>
          Last used
        </OptionItem>
        <OptionItem on={p.sort === 'name'} onSelect={() => p.set({ sort: 'name' })}>
          Name
        </OptionItem>
        <OptionItem on={p.sort === 'added'} onSelect={() => p.set({ sort: 'added' })}>
          Date added
        </OptionItem>
        <MenuSeparator />
        <MenuLabel>Show</MenuLabel>
        <OptionItem on={!p.activeOnly} onSelect={() => p.set({ activeOnly: false })}>
          All workspaces
        </OptionItem>
        <OptionItem on={p.activeOnly} onSelect={() => p.set({ activeOnly: true })}>
          Only ones with sessions
        </OptionItem>
        <MenuSeparator />
        <MenuLabel>Sessions</MenuLabel>
        <OptionItem on={p.sessions === 'recent'} onSelect={() => p.set({ sessions: 'recent' })}>
          {`Newest ${SHOW_RECENT}`}
        </OptionItem>
        <OptionItem on={p.sessions === 'all'} onSelect={() => p.set({ sessions: 'all' })}>
          All
        </OptionItem>
        <OptionItem on={p.sessions === 'none'} onSelect={() => p.set({ sessions: 'none' })}>
          Folders only
        </OptionItem>
        {views && (
          <>
            <MenuSeparator />
            <MenuLabel>View</MenuLabel>
            <OptionItem icon={<List />} on={p.view === 'list'} onSelect={() => p.set({ view: 'list' })}>
              List
            </OptionItem>
            <OptionItem icon={<LayoutGrid />} on={p.view === 'cards'} onSelect={() => p.set({ view: 'cards' })}>
              Cards
            </OptionItem>
          </>
        )}
      </Menu>
      <Menu
        align="end"
        className="w-[250px]"
        trigger={
          <IconButton label="New workspace" size={btn} className="max-md:size-9">
            <FolderPlus className={icon} />
          </IconButton>
        }
      >
        <MenuItem icon={<FolderPlus />} description="Made under Documents\Stitch Workspaces" onSelect={() => onNew('new')}>
          New folder…
        </MenuItem>
        <MenuItem icon={<FolderOpen />} description="Agents work in it as it is" onSelect={() => onNew('existing')}>
          Add a folder you have…
        </MenuItem>
      </Menu>
      {trailing}
    </div>
  )
}

// ─── rows ────────────────────────────────────────────────────────────────────

function SessionRow({ chat, active, onOpen, page }: { chat: Chat; active: boolean; onOpen: () => void; page: boolean }): React.JSX.Element {
  const navigate = useNavigate()
  const running = useAgents((s) => !!s.runs[chat.id]?.running) || !!chat.agent?.run
  return (
    <button
      type="button"
      data-on={active ? 'true' : undefined}
      aria-current={active ? 'page' : undefined}
      onClick={() => {
        navigate(`/chat/${chat.id}`)
        onOpen()
      }}
      className={cn('clay-ghost group/s flex w-full items-center gap-2 rounded-lg pr-2 pl-7 text-left max-md:h-10', page ? 'h-8' : 'h-7.5', active ? 'text-fg' : 'text-fg-2 hover:text-fg')}
    >
      <span className="min-w-0 flex-1 truncate text-[12.5px]">{chat.title || 'New session'}</span>
      {running ? <Loader size={12} className="shrink-0" /> : <span className="shrink-0 text-[11px] text-fg-3 tabular-nums">{shortAge(chat.updatedAt)}</span>}
    </button>
  )
}

function WorkspaceRows({ g, page, onOpen, menu, searching }: { g: WorkspaceGroup; page: boolean; onOpen: () => void; menu: ReactNode; searching: boolean }): React.JSX.Element {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  const p = usePrefs()
  const defaultWs = useSettings((s) => s.settings?.agents?.workspace)
  const agent = useAgent(g.w.agentId ?? 'coder')
  const [more, setMore] = useState(false)
  const folded = !!p.folded[g.w.id] && !searching
  const limit = p.sessions === 'none' && !searching ? 0 : p.sessions === 'all' || more || searching ? Infinity : SHOW_RECENT
  const shown = g.sessions.slice(0, limit)
  const hidden = g.sessions.length - shown.length
  const newActive = pathname === '/' && new URLSearchParams(search).get('workspace') === g.w.id
  const toggle = (): void => {
    const next = { ...p.folded }
    if (folded) delete next[g.w.id]
    else next[g.w.id] = true
    p.set({ folded: next })
  }

  return (
    <div className="flex flex-col">
      <div className={cn('group/w flex items-center gap-1 rounded-lg', page ? 'h-9' : 'h-8', 'max-md:h-10')}>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!folded}
          title={g.w.path}
          className="clay-ghost flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pr-1.5 pl-1.5 text-left text-fg-2 hover:text-fg"
        >
          <span className="relative grid size-5 shrink-0 place-items-center text-fg-3 transition-[color,filter] duration-200 group-hover/w:text-accent group-hover/w:drop-shadow-[0_0_5px_var(--glow-soft)] [&>svg]:size-[15px]">
            {folded ? <Folder /> : <FolderOpen />}
          </span>
          <span className={cn('min-w-0 truncate font-medium text-fg', page ? 'text-[13px]' : 'text-[12.5px]')}>{g.w.name}</span>
          {defaultWs === g.w.id && <Star className="size-3 shrink-0 fill-current text-accent" aria-label="New chats work here" />}
          {page && <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-fg-3 max-md:hidden">{g.w.path}</span>}
          {!page && <span className="flex-1" />}
          <ChevronRight className={cn('size-3 shrink-0 text-fg-3 opacity-0 transition-[transform,opacity] duration-200 group-hover/w:opacity-100 max-md:opacity-100', !folded && 'rotate-90')} />
        </button>
        {page && (
          <span className="shrink-0 px-1 text-[11px] text-fg-3 tabular-nums max-md:hidden" title="Last used">
            {g.total === 1 ? '1 session' : `${g.total} sessions`} · {shortAge(g.used)}
          </span>
        )}
        <Menu
          align="end"
          trigger={
            <IconButton
              label={`${g.w.name} options`}
              size="xs"
              className="opacity-0 group-hover/w:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 max-md:size-9 max-md:opacity-100"
            >
              <MoreHorizontal className="size-3.5" />
            </IconButton>
          }
        >
          {menu}
        </Menu>
      </div>
      <AnimatePresence initial={false}>
        {!folded && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div className="flex flex-col gap-px pb-1">
              <button
                type="button"
                data-on={newActive ? 'true' : undefined}
                onClick={() => {
                  navigate(newSessionPath(g.w))
                  onOpen()
                }}
                title={`A new session with ${agent.name} in ${g.w.name}`}
                className={cn(
                  'clay-ghost group/n flex w-full items-center gap-2 rounded-lg pr-2 pl-7 text-left max-md:h-10',
                  page ? 'h-8' : 'h-7.5',
                  newActive ? 'text-fg' : 'text-fg-2 hover:text-fg'
                )}
              >
                <Plus
                  className={cn(
                    '-ml-0.5 size-3.5 shrink-0 transition-[color,filter] duration-200 group-hover/n:text-accent group-hover/n:drop-shadow-[0_0_5px_var(--glow-soft)]',
                    newActive ? 'text-accent' : 'text-fg-3'
                  )}
                />
                <span className="text-[12.5px] font-medium">New session</span>
              </button>
              {shown.map((c) => (
                <SessionRow key={c.id} chat={c} active={pathname === `/chat/${c.id}`} onOpen={onOpen} page={page} />
              ))}
              {hidden > 0 && (
                <button type="button" onClick={() => setMore(true)} className="clay-ghost flex h-7 w-full items-center rounded-lg pl-7 text-left text-[11.5px] text-fg-3 hover:text-fg-2 max-md:h-9">
                  Show {hidden} more
                </button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// ─── the section ─────────────────────────────────────────────────────────────

/**
 * The workspaces section. `page`: the Agents page (header with a count, paths and session counts on the rows, list or
 * `cards`). `compact`: the chats flyout / phone drawer.
 */
export function WorkspaceSection({
  size = 'page',
  onOpen = () => {},
  cards,
  className,
  heading,
  trailing
}: {
  size?: 'page' | 'compact'
  heading?: boolean
  trailing?: ReactNode
  /** A row was opened (the flyout closes). */
  onOpen?: () => void
  /** The Agents page's card grid for the cards view. */
  cards?: (list: Workspace[]) => ReactNode
  className?: string
}): React.JSX.Element {
  const navigate = useNavigate()
  const page = size === 'page'
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [dialog, setDialog] = useState<'new' | 'existing' | null>(null)
  const groups = useWorkspaceGroups(searching ? query : '')
  const total = useCollection('workspaces').length
  const view = usePrefs((s) => s.view)
  const actions = useWorkspaceActions()

  const body = !total ? (
    <button
      type="button"
      onClick={() => setDialog('new')}
      className={cn('clay-ghost flex w-full items-center gap-2.5 rounded-lg text-left text-fg-3 hover:text-fg-2', page ? 'glass hairline rounded-2xl px-4 py-4' : 'h-8 px-2')}
    >
      <FolderPlus className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block text-[12.5px] font-medium text-fg-2">No workspaces yet</span>
        {page && <span className="mt-0.5 block text-[12px]">A workspace is a folder agents work in — a website, a script, a folder of notes. Make a new one or add a folder you already have.</span>}
      </span>
    </button>
  ) : !groups.length ? (
    <div className={cn('text-[12px] text-fg-3', page ? 'px-1 py-3' : 'px-2 py-2')}>{searching && query.trim() ? `Nothing matches “${query.trim()}”.` : 'No workspaces with sessions yet.'}</div>
  ) : page && cards && view === 'cards' ? (
    cards(groups.map((g) => g.w))
  ) : (
    <div className={cn('flex flex-col', page && 'glass hairline gap-0.5 rounded-2xl p-1.5 max-md:p-1')}>
      {groups.map((g) => (
        <WorkspaceRows key={g.w.id} g={g} page={page} onOpen={onOpen} menu={actions.items(g.w)} searching={searching && !!query.trim()} />
      ))}
    </div>
  )

  return (
    <section className={cn('flex flex-col', page ? 'gap-3' : 'gap-0.5', className)} aria-label="Workspaces">
      <WorkspacesHeader size={size} searching={searching} onSearching={(on) => (setSearching(on), !on && setQuery(''))} onNew={setDialog} views={!!cards} count={page ? total : undefined} heading={heading} trailing={trailing} />
      <AnimatePresence initial={false}>
        {searching && (
          // Clipped only while it opens / closes: open, the field's focus glow shows whole.
          <motion.div
            initial={{ height: 0, opacity: 0, overflow: 'hidden' }}
            animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }}
            exit={{ height: 0, opacity: 0, overflow: 'hidden' }}
            transition={springSnappy}
          >
            <div className={cn(page ? 'max-w-[360px] pb-0.5' : 'px-1 pt-0.5 pb-1.5')}>
              <SearchField autoFocus value={query} onChange={setQuery} placeholder="Search workspaces and sessions" className={page ? undefined : '[&_input]:h-8 [&_input]:text-[12px]'} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {body}
      {actions.dialogs}
      <NewWorkspaceDialog
        open={!!dialog}
        mode={dialog ?? 'new'}
        onClose={() => setDialog(null)}
        onCreated={(w) => {
          onOpen()
          navigate(page ? `/agents/workspace/${w.id}` : newSessionPath(w))
        }}
      />
    </section>
  )
}
