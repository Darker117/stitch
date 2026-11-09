// The Canvas Agent's panel (Loova's, on the canvas's right): its conversations on this canvas (switch, start a new one,
// close), the greeting with four suggestions when it's new, the conversation — Stitch's own transcript (its thinking,
// each tool step, renders, questions with options) — and the box with attachments, the text model and its effort.
// The agent is the built-in `canvas` agent on Stitch's loop; each step it's told this canvas and what's selected.
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, MessageSquare, MessageSquarePlus, Plus, X } from 'lucide-react'
import { approvalModeOf } from '@shared/approvals'
import { CANVAS_AGENT_STARTS } from '@shared/canvas-agent'
import type { ID } from '@shared/types'
import type { ThinkingEffort } from '@shared/llm-params'
import { MeshArt } from '@/components/art'
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { areaLlm, type LlmChoice } from '@/lib/llm'
import { cn } from '@/lib/utils'
import { db, useDoc, useDocs } from '@/stores/db'
import { useAgent } from '@/stores/agents'
import { Composer, type ComposerHandle } from '@/features/create/Composer'
import { RunProgress } from '@/features/create/ComposerTools'
import { Messages } from '@/features/create/Messages'
import { resolveApproval, send, startChat, stop, useChatRunning, useRuntime } from '@/features/create/runtime'
import { ModelStrip } from '@/features/system/SystemWindow'
import { setAgentChat, setPanel, useCanvas } from '../store'

export function AgentPanel(): React.JSX.Element {
  const chatId = useCanvas((s) => s.agentChat)
  const chats = useCanvas((s) => s.agentChats)
  const chat = useDoc('chats', chatId)
  const id = chat?.id ?? ''
  const live = useRuntime((s) => (id ? s.live[id] : undefined))
  const running = useChatRunning(id)
  const approval = useRuntime((s) => (id ? s.approvals[id] : undefined))
  const shown = live ?? chat
  const agent = useAgent('canvas')
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const composer = useRef<ComposerHandle>(null)
  const [newLlm, setNewLlm] = useState<LlmChoice>()
  const [newEffort, setNewEffort] = useState<ThinkingEffort>()
  const [askFirst, setAskFirst] = useState(false)
  const selected = useCanvas((s) => s.nodes.filter((n) => n.selected).length)
  const lastContent = shown?.messages[shown.messages.length - 1]?.content.length ?? 0
  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTo({ top: el.scrollHeight, behavior: running ? 'auto' : 'smooth' })
  }, [shown?.messages.length, lastContent, running, approval])

  const begin = async (text: string, attachments: ID[]): Promise<void> => {
    const nid = await startChat(text, attachments, { askBeforeGenerating: askFirst, agent: { agentId: 'canvas' }, llm: newLlm ?? areaLlm('canvas'), ...(newEffort ? { effort: newEffort } : {}) })
    setAgentChat(nid)
  }
  const empty = !shown || !shown.messages.length
  return (
    <div className="flex h-full flex-col [background:color-mix(in_oklab,var(--panel-solid)_82%,transparent)] backdrop-blur-xl">
      <div className="flex h-[60px] shrink-0 items-center gap-1 px-4">
        <Conversations chats={chats} current={chatId} />
        <span className="flex-1" />
        <button type="button" aria-label="New conversation" onClick={() => setAgentChat(undefined)} className="flex size-8 items-center justify-center rounded-full text-fg-2 transition hover:bg-white/[0.07] hover:text-fg">
          <MessageSquarePlus className="size-4" />
        </button>
        <button type="button" aria-label="Close Canvas Agent" onClick={() => setPanel('agent', false)} className="flex size-8 items-center justify-center rounded-full text-fg-2 transition hover:bg-white/[0.07] hover:text-fg">
          <X className="size-4" />
        </button>
      </div>
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120
        }}
      >
        {empty ? (
          <div className="flex flex-col gap-4 px-6 pt-[18vh] pb-6">
            <div>
              <p className="text-[18px] font-semibold text-fg">👋 Hi, Creator</p>
              <p className="mt-1.5 text-[13px] text-fg-3">Tell me an idea and I’ll build it on the canvas — scripts, characters, keyframes, clips and sound.</p>
            </div>
            <div className="flex flex-col gap-3">
              {CANVAS_AGENT_STARTS.map((s) => (
                <button key={s.title} type="button" onClick={() => composer.current?.setText(s.prompt)} className="clay-btn flex h-16 items-center gap-3 rounded-2xl px-3 text-left">
                  <span className="relative size-10 shrink-0 overflow-hidden rounded-xl">
                    <MeshArt seed={s.seed} className="absolute inset-0" />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[13.5px] font-semibold text-fg">{s.title}</span>
                    <span className="block truncate text-[12px] text-fg-3">{s.description}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <Messages compact chatId={id} messages={shown.messages} running={running} approvalFor={approval?.call.id} onApprove={(ok) => resolveApproval(id, ok)} />
        )}
      </div>
      <div className="shrink-0 px-4 pb-4">
        {shown && <RunProgress chat={shown} onStop={() => stop(id)} />}
        {selected > 0 && (
          <div className="flex items-center gap-1.5 px-1 pb-1.5 text-[11px] text-fg-3">
            <span className="size-1.5 rounded-full bg-[var(--accent)] shadow-[0_0_6px_var(--glow)]" />
            {selected} node{selected === 1 ? '' : 's'} selected — the agent sees {selected === 1 ? 'it' : 'them'}
          </div>
        )}
        <Composer
          ref={composer}
          docked
          slim
          agentName="the Canvas Agent"
          approvals={shown ? approvalModeOf(shown, agent) : undefined}
          onApprovals={shown ? (m) => void db.patch('chats', id, { approvals: m }) : undefined}
          running={running}
          onStop={() => stop(id)}
          askFirst={shown?.askBeforeGenerating ?? askFirst}
          onAskFirst={(v) => (id ? void db.patch('chats', id, { askBeforeGenerating: v }) : setAskFirst(v))}
          placeholder="Describe what you’d like to create…"
          onSend={(text, attachments) => {
            stick.current = true
            if (id) void send(id, text, attachments)
            else void begin(text, attachments)
          }}
          footer={<ModelStrip chat={chat} llm={newLlm} onLlm={setNewLlm} effort={newEffort} onEffort={setNewEffort} area="canvas" />}
        />
      </div>
    </div>
  )
}

/** "New conversation ▾": this canvas's conversations, newest first. */
function Conversations({ chats, current }: { chats: ID[]; current?: ID }): React.JSX.Element {
  const docs = useDocs('chats', chats)
  const cur = docs.find((c) => c?.id === current)
  return (
    <Menu
      align="start"
      trigger={
        <button type="button" className="flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 text-left hover:bg-white/[0.05]">
          <span className="max-w-[260px] truncate text-[14px] text-fg">{cur?.title || (current ? 'Unnamed conversation' : 'New conversation')}</span>
          <ChevronDown className="size-3.5 shrink-0 text-fg-3" />
        </button>
      }
    >
      <MenuItem icon={<Plus />} onSelect={() => setAgentChat(undefined)}>
        New conversation
      </MenuItem>
      {docs.some(Boolean) && <MenuSeparator />}
      {docs.some(Boolean) ? <MenuLabel>On this canvas</MenuLabel> : <MenuLabel>No conversations yet</MenuLabel>}
      {docs.map((c) =>
        c ? (
          <MenuItem key={c.id} icon={<MessageSquare />} onSelect={() => setAgentChat(c.id)} right={c.id === current ? <span className={cn('size-1.5 rounded-full bg-[var(--accent)]')} /> : undefined}>
            {c.title || 'Unnamed conversation'}
          </MenuItem>
        ) : null
      )}
    </Menu>
  )
}

