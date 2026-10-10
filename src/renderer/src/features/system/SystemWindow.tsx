// The System Director's floating window (`components/floating-window`: drag it by its header, resize it from any edge,
// snap it to a side or a corner — remembered on this device): a chat with the built-in `system` agent, which knows
// every page, button and setting and changes anything you ask, told each step where you are (the page under the
// window). A restore point is made before each reply's first change; "Undo" takes the last reply's changes back.
// Mounted in the desktop shell, the story player and the tablet shell; opened with Ctrl+J, the command palette or
// `open_system_director`. Agents operating the screen don't see inside it (`data-agent-ignore`).
import { useEffect, useRef, useState } from 'react'
import { AnimatePresence } from 'motion/react'
import { ChevronDown, Compass, History, MessageSquare, Plus, Undo2, X } from 'lucide-react'
import { approvalModeOf } from '@shared/approvals'
import type { Chat, ID } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { defaultLlm } from '@/lib/llm'
import { navigateApp, useAppLocation } from '@/lib/agent/app-nav'
import { useOffline } from '@/lib/offline'
import { MeshArt } from '@/components/art'
import { ModelPicker } from '@/components/model-picker'
import { FloatingWindow } from '@/components/floating-window'
import { useDockGutter } from '@/components/shell/dock'
import { IconButton } from '@/components/ui/button'
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { db, useCollection, useDoc } from '@/stores/db'
import { useAgent } from '@/stores/agents'
import { toast } from '@/stores/toast'
import { Composer, type ComposerHandle } from '@/features/create/Composer'
import { RunProgress } from '@/features/create/ComposerTools'
import { ContextRing } from '@/features/create/ContextMeter'
import { Messages } from '@/features/create/Messages'
import { resolveApproval, send, startChat, stop, useChatRunning, useRuntime } from '@/features/create/runtime'
import { closeSystemDirector, useSystemDirector } from './store'

export function SystemHost(): React.JSX.Element {
  useEffect(() => {
    useSystemDirector.setState({ hosted: true })
    return () => useSystemDirector.setState({ hosted: false })
  }, [])
  // Ctrl+J opens and closes it from anywhere.
  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        const s = useSystemDirector.getState()
        s.set({ open: !s.open })
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
  const open = useSystemDirector((s) => s.open)
  const offline = useOffline((s) => s.offline)
  return <AnimatePresence>{open && !offline && <SystemWindow key="system" />}</AnimatePresence>
}

function SystemWindow(): React.JSX.Element {
  const { chatId, place, set } = useSystemDirector()
  const chat = useDoc('chats', chatId)
  const gutter = useDockGutter()
  return (
    <FloatingWindow
      label="System Director"
      agentIgnore
      insetLeft={gutter}
      place={place}
      onPlace={(p) => set({ place: p })}
      header={
        <header className="flex h-12 items-center gap-2 border-b border-line pr-2 pl-3">
          <span className="clay glow-accent grid size-7 shrink-0 place-items-center rounded-lg">
            <Compass className="size-3.5" />
          </span>
          <ChatMenu chat={chat} />
          <div className="flex-1" />
          <IconButton label="Restore points" size="sm" onClick={() => navigateApp('/settings?tab=backups')}>
            <History className="size-4" />
          </IconButton>
          <IconButton label="Close the System Director" size="sm" onClick={closeSystemDirector}>
            <X className="size-4" />
          </IconButton>
        </header>
      }
    >
      <div className="relative flex min-h-0 flex-1 flex-col">
        <ChatPane chat={chat} />
      </div>
    </FloatingWindow>
  )
}

/** Which conversation the window shows, and a new one. */
function ChatMenu({ chat }: { chat?: Chat }): React.JSX.Element {
  const chats = useCollection('chats')
  const mine = chats
    .filter((c) => c.agent?.agentId === 'system')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 12)
  return (
    <Menu
      align="start"
      trigger={
        <button type="button" className="flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 text-left hover:bg-white/[0.05]">
          <span className="min-w-0">
            <span className="block text-[12.5px] leading-tight font-semibold text-fg">System Director</span>
            <span className="block max-w-[170px] truncate text-[11px] leading-tight text-fg-3">{chat ? chat.title : 'New conversation'}</span>
          </span>
          <ChevronDown className="size-3 shrink-0 text-fg-3" />
        </button>
      }
    >
      <MenuItem icon={<Plus />} onSelect={() => useSystemDirector.getState().set({ chatId: undefined })}>
        New conversation
      </MenuItem>
      {mine.length > 0 && <MenuSeparator />}
      {mine.length > 0 && <MenuLabel>Recent</MenuLabel>}
      {mine.map((c) => (
        <MenuItem key={c.id} icon={<MessageSquare />} onSelect={() => useSystemDirector.getState().set({ chatId: c.id })}>
          <span className="block max-w-[220px] truncate">{c.title}</span>
        </MenuItem>
      ))}
    </Menu>
  )
}

const STARTS = ['Make my story pictures anime', 'Why is my GPU memory full?', 'Turn on web search', 'Undo what you just did']

/** Where the user is, in words (the page under the window). */
function useLookingAt(): string {
  const { path, search } = useAppLocation()
  const [label, setLabel] = useState('')
  useEffect(() => {
    let live = true
    void import('@/lib/agent/tools/app-util')
      .then((m) => m.describePage(path, search))
      .then((d) => live && setLabel(d.page))
      .catch(() => live && setLabel(path))
    return () => {
      live = false
    }
  }, [path, search])
  return label
}

function ChatPane({ chat }: { chat?: Chat }): React.JSX.Element {
  const id = chat?.id ?? ''
  const live = useRuntime((s) => (id ? s.live[id] : undefined))
  const running = useChatRunning(id)
  const approval = useRuntime((s) => (id ? s.approvals[id] : undefined))
  const shown = live ?? chat
  const agent = useAgent('system')
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const composer = useRef<ComposerHandle>(null)
  const looking = useLookingAt()
  const [undoing, setUndoing] = useState(false)
  const [askFirst, setAskFirst] = useState(false)
  const [canUndo, setCanUndo] = useState(false)
  const lastContent = shown?.messages[shown.messages.length - 1]?.content.length ?? 0
  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTo({ top: el.scrollHeight, behavior: running ? 'auto' : 'smooth' })
  }, [shown?.messages.length, lastContent, running, approval])
  // Whether the last reply changed anything that can be taken back (asked again once a reply ends).
  useEffect(() => {
    if (!id || running) return setCanUndo(false)
    let live = true
    void invoke('backup:turnChanges', id)
      .then((c) => live && setCanUndo(!!c && (c.docs.length > 0 || c.settings.length > 0)))
      .catch(() => live && setCanUndo(false))
    return () => {
      live = false
    }
  }, [id, running, shown?.messages.length])

  const begin = async (text: string, attachments: ID[]): Promise<void> => {
    const chatId = await startChat(text, attachments, { askBeforeGenerating: askFirst, agent: { agentId: 'system' }, llm: defaultLlm() })
    useSystemDirector.getState().set({ chatId })
  }
  const undo = async (): Promise<void> => {
    if (!id) return
    setUndoing(true)
    try {
      const c = await invoke('backup:turnChanges', id)
      if (!c) return void toast.info('Nothing to undo', 'The last reply didn’t change anything.')
      const r = await invoke('backup:undoTurn', id)
      toast.success('Undone', [`${r.restored + r.removed} change${r.restored + r.removed === 1 ? '' : 's'} taken back${r.settings ? ' (settings too)' : ''}.`, ...r.warnings].join(' '))
      setCanUndo(false)
    } catch (err) {
      toast.error('Couldn’t undo', errorText(err))
    } finally {
      setUndoing(false)
    }
  }

  return (
    <>
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120
        }}
      >
        {shown && shown.messages.length ? (
          <Messages compact chatId={id} messages={shown.messages} running={running} approvalFor={approval?.call.id} onApprove={(ok) => resolveApproval(id, ok)} />
        ) : (
          <div className="flex flex-col gap-4 p-4">
            <div className="relative h-24 overflow-hidden rounded-2xl">
              <MeshArt seed="system-director" live icon={<Compass />} className="absolute inset-0" />
            </div>
            <div>
              <div className="text-[15px] font-semibold text-fg">What should I change?</div>
              <p className="mt-1 text-[12.5px] leading-relaxed text-fg-3">
                I know every page, button and setting in Stitch. Ask me to change anything, set something up, or explain how it works — I can see the page you’re on. Before I change anything I save a restore point, so “undo that” always works.
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {STARTS.map((s) => (
                <button key={s} type="button" onClick={() => composer.current?.setText(s)} className="clay-btn flex h-8 items-center rounded-full px-3 text-[12px] text-fg-2 hover:text-fg">
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      <div className="shrink-0 px-3 pb-3">
        {shown && <RunProgress chat={shown} onStop={() => stop(id)} />}
        <div className="flex items-center gap-2 px-1 pb-1.5 text-[11px] text-fg-3">
          <span className="min-w-0 flex-1 truncate">Looking at: {looking || '…'}</span>
          {canUndo && (
            <button type="button" disabled={undoing} onClick={() => void undo()} className="clay-ghost flex h-6 items-center gap-1 rounded-full px-2 text-[11px] text-fg-2 hover:text-fg disabled:opacity-50" data-agent-block="approval">
              <Undo2 className="size-3" /> Undo last reply
            </button>
          )}
        </div>
        <Composer
          ref={composer}
          docked
          slim
          agentName="the System Director"
          approvals={shown ? approvalModeOf(shown, agent) : undefined}
          onApprovals={shown ? (m) => void db.patch('chats', id, { approvals: m }) : undefined}
          running={running}
          onStop={() => stop(id)}
          askFirst={shown?.askBeforeGenerating ?? askFirst}
          onAskFirst={(v) => (id ? void db.patch('chats', id, { askBeforeGenerating: v }) : setAskFirst(v))}
          placeholder={shown?.messages.length ? 'Ask for another change…' : 'Ask me to change anything in Stitch…'}
          onSend={(text, attachments) => {
            stick.current = true
            if (id) void send(id, text, attachments)
            else void begin(text, attachments)
          }}
          footer={<ModelStrip chat={chat} />}
        />
      </div>
    </>
  )
}

/** Under the box: the conversation's text model and how full its context is. */
function ModelStrip({ chat }: { chat?: Chat }): React.JSX.Element {
  const llm = chat?.llm ?? defaultLlm()
  return (
    <div className="flex items-center gap-1 px-2 pt-1 pb-1">
      <ModelPicker value={llm} onChange={(c) => (chat ? void db.patch('chats', chat.id, { llm: c }) : undefined)} variant="ghost" className="h-7 max-w-[220px] min-w-0 px-1.5 text-[11.5px]" />
      <span className="min-w-2 flex-1" />
      <ContextRing usage={chat?.usage} llm={llm} effort={chat?.effort} />
    </div>
  )
}
