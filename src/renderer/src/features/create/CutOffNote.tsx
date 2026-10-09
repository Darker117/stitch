// A reply that stopped at its token limit (`ChatMessage.cutOff`, written by the agent loop): one line under it saying
// why — the reply cap, all of the room spent thinking, or a full context window — and, on the latest reply, what to do
// about it: Continue (asks the agent to carry on where it stopped), Raise limit (the model's longest reply, the next
// size up within what the model can write) and, when it only thought, Lower effort.
import { useState } from 'react'
import { motion } from 'motion/react'
import { ArrowDownRight, ChevronsUp, Play, Scissors } from 'lucide-react'
import { sizeLabel } from '@shared/context'
import { effortLabel } from '@shared/llm-params'
import type { ChatMessage, ID } from '@shared/types'
import { ease } from '@/lib/motion'
import { defaultLlm } from '@/lib/llm'
import { effortOf, replyChoices, replyTokens, requestEffort, setChatTokens } from '@/lib/agent/context'
import { Button } from '@/components/ui/button'
import { db, useDoc } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { agentFor, engineFor, usesChatModel } from '@/stores/agents'

/** What the agent is told when the user asks it to carry on. */
export const CONTINUE_PROMPT = 'Continue exactly where you stopped.'

export function CutOffNote({ cut, chatId, voice, actions }: { cut: NonNullable<ChatMessage['cutOff']>; chatId?: ID; voice?: boolean; actions: boolean }): React.JSX.Element {
  const chat = useDoc('chats', chatId)
  const [busy, setBusy] = useState(false)
  // The reply limits (re-read when they change: Raise limit offers the next size up).
  useSettings((s) => s.settings?.chatModels)
  // A harness agent with a model of its own keeps its own limits; else the chat's model (also through the bridge).
  const llm = chat && (engineFor(chat) === 'stitch' || usesChatModel(agentFor(chat))) ? (chat.llm ?? defaultLlm()) : undefined
  const now = llm ? replyTokens(llm, voice) : cut.limit
  const raise = llm ? replyChoices(llm).find((c) => c.value > Math.max(now, cut.limit)) : undefined
  const sup = llm ? effortOf(llm) : undefined
  const runs = chat && llm ? requestEffort(chat, llm, voice) : undefined
  const lower = sup && runs ? sup.levels[sup.levels.indexOf(runs) - 1] : undefined
  const text =
    cut.reason === 'context'
      ? 'The reply stopped — the conversation filled the model’s context window. It compacts before the next reply.'
      : cut.whileThinking
        ? `It used its whole room thinking (${sizeLabel(cut.limit)} reply${cut.thinking ? ` + ${sizeLabel(cut.thinking)} thinking` : ''}) and wrote no answer.`
        : `The reply hit its ${sizeLabel(cut.limit)}-token limit.`
  const act = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }
  return (
    <motion.div initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease }} className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      <span role="status" className="flex min-w-0 items-center gap-1.5 text-[12px] leading-snug text-fg-3">
        <Scissors className="size-3.5 shrink-0 text-warning" />
        {text}
      </span>
      {actions && chatId && (
        <span className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            icon={<Play />}
            disabled={busy}
            aria-label="Continue the reply where it stopped"
            onClick={() =>
              void act(async () => {
                const { send } = await import('./runtime')
                await send(chatId, CONTINUE_PROMPT, [])
              })
            }
          >
            Continue
          </Button>
          {llm && raise && cut.reason !== 'context' && (
            <Button
              size="sm"
              variant="ghost"
              icon={<ChevronsUp />}
              disabled={busy}
              aria-label={`Raise the ${voice ? 'spoken ' : ''}reply limit to ${sizeLabel(raise.value)}`}
              onClick={() => void act(() => setChatTokens(llm, voice ? { voiceMaxTokens: raise.value } : { maxTokens: raise.value }))}
            >
              Raise limit to {sizeLabel(raise.value)}
            </Button>
          )}
          {cut.whileThinking && lower && chat && (
            <Button
              size="sm"
              variant="ghost"
              icon={<ArrowDownRight />}
              disabled={busy}
              aria-label={`Lower the thinking effort to ${effortLabel(lower)}`}
              onClick={() =>
                void act(async () => {
                  const { voicePatch } = await import('@/lib/voice-chat/conversation')
                  if (!voicePatch(chat.id, (c) => ({ ...c, effort: lower }))) await db.patch('chats', chat.id, { effort: lower })
                })
              }
            >
              Lower effort to {effortLabel(lower)}
            </Button>
          )}
        </span>
      )}
    </motion.div>
  )
}
