// An agent's question (`ask_user`): the question, why it matters, its options as chips (several when `multiple`) and a
// field for an answer of one's own. Answering sends it as the user's next message; once answered the card shows the
// answer and stays put.
import { useState } from 'react'
import { motion } from 'motion/react'
import { Check, MessageCircleQuestion, Send } from 'lucide-react'
import type { ChatToolCall, ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { send, useChatRunning } from './runtime'

const words = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 6) : [])

export function QuestionCard({ call, chatId, answer }: { call: ChatToolCall; chatId?: ID; answer?: string }): React.JSX.Element {
  const question = String(call.args.question ?? '').trim()
  const why = String(call.args.why ?? '').trim()
  const options = words(call.args.options)
  const multiple = call.args.multiple === true
  const running = useChatRunning(chatId ?? '')
  const [picked, setPicked] = useState<string[]>([])
  const [own, setOwn] = useState('')
  const answered = answer !== undefined
  const waiting = !answered && running
  const reply = (text: string): void => {
    const t = text.trim()
    if (!t || !chatId || answered || running) return
    void send(chatId, t, [])
  }
  const chosen = (o: string): boolean => (answered ? !!answer && answer.toLowerCase().includes(o.toLowerCase()) : picked.includes(o))
  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline overflow-hidden rounded-2xl">
      <div className="flex items-start gap-2.5 px-3.5 pt-3 max-md:px-3">
        <span className="clay glow-accent grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5">
          <MessageCircleQuestion />
        </span>
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="text-[13px] leading-snug font-medium text-fg">{question}</div>
          {why && <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">{why}</div>}
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5 px-3.5 pt-2.5 pb-3 max-md:px-3">
        {options.map((o) => (
          <button
            key={o}
            type="button"
            disabled={answered || waiting}
            data-on={chosen(o) || undefined}
            aria-pressed={chosen(o)}
            onClick={() => (multiple ? setPicked((cur) => (cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o])) : reply(o))}
            className={cn(
              'flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] transition max-md:h-9',
              chosen(o) ? 'clay-accent text-white' : 'clay-btn text-fg-2 hover:text-fg',
              (answered || waiting) && !chosen(o) && 'opacity-50'
            )}
          >
            {chosen(o) && <Check className="size-3" />}
            {o}
          </button>
        ))}
        {multiple && !answered && (
          <Button size="sm" variant="primary" disabled={!picked.length || waiting} onClick={() => reply(picked.join(', '))} className="max-md:h-9">
            Send
          </Button>
        )}
      </div>
      {!answered && (
        <form
          className="flex items-center gap-2 border-t border-line px-3.5 py-2 max-md:px-3"
          onSubmit={(e) => {
            e.preventDefault()
            reply(own)
          }}
        >
          <input value={own} onChange={(e) => setOwn(e.target.value)} disabled={waiting} placeholder={waiting ? 'Answer once it’s done…' : 'Or answer in your own words…'} aria-label="Your answer" className="h-8 min-w-0 flex-1 bg-transparent text-[12.5px] text-fg outline-none placeholder:text-fg-3" />
          <IconButton label="Send answer" size="sm" type="submit" disabled={!own.trim() || waiting}>
            <Send className="size-3.5" />
          </IconButton>
        </form>
      )}
      {answered && answer && !options.some(chosen) && <div className="border-t border-line px-3.5 py-2 text-[12px] text-fg-2 max-md:px-3">{answer}</div>}
    </motion.div>
  )
}
