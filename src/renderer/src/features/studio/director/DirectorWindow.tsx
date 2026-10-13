// The Director's floating window: a glass panel over the app (`components/floating-window`: drag it by its header,
// resize it from any edge, snap it to a side, a corner or the whole window — remembered on this PC) with the Director chat — type, attach pictures, or talk (the send button
// with an empty box starts voice chat with the Director, every app tool included; the strip under the box picks the
// Director's text model — this production's and new ones' — its thinking effort and shows the context) — and the Board (references, scenes
// and shots as they're planned and shot). Mounted once in the desktop shell and the phone app's tablet shell
// (`DirectorHost`; the PC's also lands finished shots on their timelines); opened from the Studio, the editor's top
// bar, the command palette or `open_director` — only where it's hosted (`useDirector().hosted`). Agents operating the screen don't see inside it (`data-agent-ignore`): they have its tools.
import { useEffect, useRef, useState } from 'react'
import { nanoid } from 'nanoid'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, Clapperboard, EyeOff, Film, Megaphone, Music2, Plus, Sparkles, Tv, X } from 'lucide-react'
import { approvalModeOf } from '@shared/approvals'
import type { ThinkingEffort } from '@shared/llm-params'
import type { Chat, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { effortOf } from '@/lib/agent/context'
import { compactChat } from '@/lib/agent/compact'
import { useOffline } from '@/lib/offline'
import { isPhone } from '@/lib/platform'
import { useVoiceChat } from '@/lib/voice-chat/conversation'
import { MeshArt } from '@/components/art'
import { ModelPicker } from '@/components/model-picker'
import { FloatingWindow } from '@/components/floating-window'
import { useDockGutter } from '@/components/shell/dock'
import { IconButton } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { Menu, MenuItem, MenuLabel, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { inspectModelName, modelSees, useInspectLlm } from '@/lib/inspect'
import { modelLabel } from '@/lib/llm'
import { db, useCollection, useDoc } from '@/stores/db'
import { useAgent } from '@/stores/agents'
import { toast } from '@/stores/toast'
import { Composer, type ComposerHandle } from '@/features/create/Composer'
import { ProductionRuns, RunProgress } from '@/features/create/ComposerTools'
import { ContextRing } from '@/features/create/ContextMeter'
import { EffortPill, useUltra } from '@/features/create/EffortControl'
import { Messages } from '@/features/create/Messages'
import { resolveApproval, send, startChat, stop, useChatRunning, useRuntime } from '@/features/create/runtime'
import { Board } from './Board'
import { useProductionLanding } from './landing'
import { useProductionRuns } from './autopilot'
import { directorLlm, setDirectorLlm, useDirectorLlm } from './llm'
import { closeDirector, useDirector, type DirectorTab } from './store'

/** The Director window, and on the PC the landing of finished shots (desktop shell, tablet shell). */
export function DirectorHost(): React.JSX.Element {
  useProductionLanding(!isPhone)
  useProductionRuns(!isPhone)
  useEffect(() => {
    useDirector.setState({ hosted: true })
    return () => useDirector.setState({ hosted: false })
  }, [])
  const open = useDirector((s) => s.open)
  const offline = useOffline((s) => s.offline)
  return <AnimatePresence>{open && !offline && <DirectorWindow key="director" />}</AnimatePresence>
}

function DirectorWindow(): React.JSX.Element {
  const { tab, chatId, place, set } = useDirector()
  const chat = useDoc('chats', chatId)
  const production = useDoc('productions', chat?.productionId)
  const gutter = useDockGutter()
  return (
    <FloatingWindow
      label="Director"
      agentIgnore
      insetLeft={gutter}
      place={place}
      onPlace={(p) => set({ place: p })}
      header={
        <header className="flex h-12 items-center gap-2 border-b border-line pr-2 pl-3">
          <span className="clay glow-accent grid size-7 shrink-0 place-items-center rounded-lg">
            <Clapperboard className="size-3.5" />
          </span>
          <ProductionMenu chat={chat} title={production?.title} />
          <div className="flex-1" />
          <Segmented<DirectorTab>
            size="sm"
            value={tab}
            onChange={(v) => set({ tab: v })}
            items={[
              { value: 'chat', label: 'Chat' },
              { value: 'board', label: 'Board' }
            ]}
          />
          <IconButton label="Close the Director" size="sm" onClick={closeDirector}>
            <X className="size-4" />
          </IconButton>
        </header>
      }
    >
      <div className="relative min-h-0 flex-1">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={tab} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.18, ease }} className="absolute inset-0 flex flex-col">
            {tab === 'chat' ? (
              <ChatPane chat={chat} />
            ) : production ? (
              <div className="min-h-0 flex-1 overflow-y-auto">
                <Board production={production} />
              </div>
            ) : (
              <div className="grid flex-1 place-items-center p-6 text-center text-[12.5px] leading-relaxed text-fg-3">The Board fills in once the Director sets up a production — tell it what you want to make.</div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </FloatingWindow>
  )
}

/** Which production (Director chat) the window shows, and a new one. */
function ProductionMenu({ chat, title }: { chat?: Chat; title?: string }): React.JSX.Element {
  const chats = useCollection('chats')
  const productions = useCollection('productions')
  const mine = chats
    .filter((c) => c.agent?.agentId === 'director')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 12)
  const label = title ?? (chat ? chat.title : 'New production')
  return (
    <Menu
      align="start"
      trigger={
        <button type="button" className="flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 text-left hover:bg-white/[0.05]">
          <span className="min-w-0">
            <span className="block text-[12.5px] leading-tight font-semibold text-fg">Director</span>
            <span className="block max-w-[150px] truncate text-[11px] leading-tight text-fg-3">{label}</span>
          </span>
          <ChevronDown className="size-3 shrink-0 text-fg-3" />
        </button>
      }
    >
      <MenuItem icon={<Plus />} onSelect={() => useDirector.getState().set({ chatId: undefined, tab: 'chat' })}>
        New production
      </MenuItem>
      {mine.length > 0 && <MenuSeparator />}
      {mine.length > 0 && <MenuLabel>Recent</MenuLabel>}
      {mine.map((c) => (
        <MenuItem key={c.id} icon={<Film />} onSelect={() => useDirector.getState().set({ chatId: c.id })}>
          <span className="block max-w-[220px] truncate">{productions.find((p) => p.id === c.productionId)?.title ?? c.title}</span>
        </MenuItem>
      ))}
    </Menu>
  )
}

const STARTS: { icon: React.ReactNode; label: string; text: string }[] = [
  { icon: <Music2 />, label: 'Music video', text: 'Let’s make a music video for one of my songs.' },
  { icon: <Megaphone />, label: 'Advert', text: 'I want a 30-second advert.' },
  { icon: <Sparkles />, label: 'Anime opening', text: 'Let’s make an anime opening sequence.' },
  { icon: <Tv />, label: 'Episode scene', text: 'Help me shoot a scene for a show episode.' },
  { icon: <Film />, label: 'Short film', text: 'I want to make a short film.' }
]

function ChatPane({ chat }: { chat?: Chat }): React.JSX.Element {
  const navigate = useNavigate()
  const id = chat?.id ?? ''
  const live = useRuntime((s) => (id ? s.live[id] : undefined))
  const running = useChatRunning(id)
  const approval = useRuntime((s) => (id ? s.approvals[id] : undefined))
  const shown = live ?? chat
  const agent = useAgent('director')
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const composer = useRef<ComposerHandle>(null)
  const [askFirst, setAskFirst] = useState(false)
  // Effort picked before the production's chat exists.
  const [effort, setEffort] = useState<ThinkingEffort>()
  const lastContent = shown?.messages[shown.messages.length - 1]?.content.length ?? 0
  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTo({ top: el.scrollHeight, behavior: running ? 'auto' : 'smooth' })
  }, [shown?.messages.length, lastContent, running, approval])

  const begin = async (text: string, attachments: ID[]): Promise<void> => {
    const chatId = await startChat(text, attachments, { askBeforeGenerating: askFirst, agent: { agentId: 'director' }, llm: directorLlm(), effort })
    useDirector.getState().set({ chatId })
  }
  // Talk to the Director: the call starts right here (the floating capsule) once voice chat is set up, else the
  // chat's full voice view walks through the setup.
  const talk = async (): Promise<void> => {
    let chatId = id
    if (!chatId) {
      const now = Date.now()
      const c: Chat = { id: nanoid(10), title: 'Director', createdAt: now, updatedAt: now, messages: [], askBeforeGenerating: askFirst, llm: directorLlm(), ...(effort ? { effort } : {}), agent: { agentId: 'director' } }
      await db.put('chats', c)
      chatId = c.id
      useDirector.getState().set({ chatId })
    }
    const status = await invoke('voice:chatStatus').catch(() => undefined)
    if (status?.ready) {
      const c = db.get('chats', chatId)
      await useVoiceChat
        .getState()
        .start(chatId, { llm: c?.llm ?? directorLlm() })
        .catch((err) => toast.error('Couldn’t start voice chat', String(err)))
    } else navigate(`/chat/${chatId}?voice=1`)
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
            <div className="relative h-28 overflow-hidden rounded-2xl">
              <MeshArt seed="director" live icon={<Clapperboard />} className="absolute inset-0" />
            </div>
            <div>
              <div className="text-[15px] font-semibold text-fg">What are we making?</div>
              <p className="mt-1 text-[12.5px] leading-relaxed text-fg-3">
                Music videos, movies, show episodes, anime and adverts. Tell me the idea, attach pictures of people, places or a look, or just talk to me. I’ll ask what I need, build the reference sheets, plan every shot — camera, angle, timing, lip sync — and shoot it with the right model.
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {STARTS.map((s) => (
                <button key={s.label} type="button" onClick={() => composer.current?.setText(s.text)} className="clay-btn flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] text-fg-2 hover:text-fg [&>svg]:size-3.5">
                  {s.icon}
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      <div className={cn('shrink-0 px-3 pb-3')}>
        {shown && <ProductionRuns chatId={id} productionId={shown.productionId} />}
        {shown && <RunProgress chat={shown} onStop={() => stop(id)} />}
        <Composer
          ref={composer}
          docked
          slim
          agentName="the Director"
          approvals={shown ? approvalModeOf(shown, agent) : undefined}
          onApprovals={shown ? (m) => void db.patch('chats', id, { approvals: m }) : undefined}
          running={running}
          onStop={() => stop(id)}
          askFirst={shown?.askBeforeGenerating ?? askFirst}
          onAskFirst={(v) => (id ? void db.patch('chats', id, { askBeforeGenerating: v }) : setAskFirst(v))}
          placeholder={shown?.messages.length ? 'Reply, or ask for changes…' : 'Describe what you want to make…'}
          onSend={(text, attachments) => {
            stick.current = true
            if (id) void send(id, text, attachments)
            else void begin(text, attachments)
          }}
          onVoice={running ? undefined : () => void talk()}
          footer={<ModelStrip chat={chat} effort={effort} onEffort={setEffort} />}
        />
      </div>
    </>
  )
}

/**
 * Under the message box: the Director's text model (picking one sets this production's chat and new productions —
 * Agents → Director shows the same choice), its effort (thinking, up to Ultra: multi-agent workflows, with the
 * production chat's budget), and how full the context is. Before the first message the effort is the chat-to-be's
 * (Standard clears it: `onEffort(undefined)`).
 */
function ModelStrip({ chat, effort, onEffort }: { chat?: Chat; effort?: ThinkingEffort; onEffort: (e: ThinkingEffort | undefined) => void }): React.JSX.Element {
  const fallback = useDirectorLlm()
  const llm = chat?.llm ?? fallback
  const support = effortOf(llm)
  // The Director works best on a model that can see (it looks at keyframes and clips itself); the picture checks run on
  // one either way when there is one.
  const sees = modelSees(llm)
  const checker = useInspectLlm(llm)
  const chatUltra = useUltra(chat, 'ultra')
  const ultra = chatUltra.onStandard ? chatUltra : { ...chatUltra, onStandard: () => onEffort(undefined) }
  const setEffort = async (e: ThinkingEffort): Promise<void> => {
    if (!chat) return onEffort(e)
    const { voicePatch } = await import('@/lib/voice-chat/conversation')
    if (!voicePatch(chat.id, (c) => ({ ...c, effort: e }))) await db.patch('chats', chat.id, { effort: e })
  }
  return (
    <div className="flex items-center gap-1 px-2 pt-1 pb-1">
      <ModelPicker value={llm} onChange={(c) => void setDirectorLlm(c, chat?.id)} variant="ghost" className="h-7 max-w-[220px] min-w-0 px-1.5 text-[11.5px]" />
      {sees === false && (
        <Tooltip content={`${modelLabel(llm)} can’t look at pictures. A model that can see gets the best results here: it looks at the keyframes and clips itself. ${checker ? `The picture checks still run with ${inspectModelName(checker)}.` : 'The picture checks need one too: Settings → Images → Picture checks.'}`}>
          <span className="flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10.5px] text-warning milled">
            <EyeOff className="size-2.5" />
            can’t see
          </span>
        </Tooltip>
      )}
      <span className="min-w-2 flex-1" />
      <EffortPill value={chat ? chat.effort : effort} support={support} onChange={(e) => void setEffort(e)} llm={llm} ultra={ultra} />
      <ContextRing
        usage={chat?.usage}
        llm={llm}
        effort={chat ? chat.effort : effort}
        onCompact={
          chat
            ? async () => {
                const r = await compactChat(chat.id)
                if (!r.ok) toast.error('Couldn’t compact', r.error)
                else if (r.error) toast.info(r.error)
                else toast.success('Session compacted', r.folded ? `${r.folded} messages folded into a summary` : undefined)
              }
            : undefined
        }
      />
    </div>
  )
}
