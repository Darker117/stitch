// Suggested replies (`@shared/story-direction` replies, `engine/direction.ts repliesFor`): up to three things the player
// could do or say next, as chips over the turn box. A tap sends it — a line in quotes as Say, anything else as Do —
// and Alt-click / the pencil on a long press puts it in the box to change first.
import { AnimatePresence, motion } from 'motion/react'
import { Footprints, MessageSquareQuote, Pencil } from 'lucide-react'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import type { TurnMode } from './usePlay'

/** "\"I'm not leaving.\"" → Say + the words; anything else → Do. */
export function replyTurn(reply: string): { mode: TurnMode; text: string } {
  const m = /^\s*["“](.+?)["”]\s*$/s.exec(reply)
  return m ? { mode: 'say', text: m[1].trim() } : { mode: 'do', text: reply.trim() }
}

export function SuggestedReplies({ replies, onSend, onEdit, className }: { replies: string[]; onSend: (mode: TurnMode, text: string) => void; onEdit: (mode: TurnMode, text: string) => void; className?: string }): React.JSX.Element {
  return (
    <AnimatePresence initial={false}>
      {replies.length > 0 && (
        <motion.div
          key={replies.join('|')}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 6, transition: { duration: 0.15 } }}
          transition={spring}
          role="group"
          aria-label="Suggested replies"
          className={cn('pointer-events-auto flex max-w-full flex-wrap justify-center gap-1.5 max-md:flex-nowrap max-md:justify-start max-md:overflow-x-auto max-md:px-0.5 max-md:pb-0.5', className)}
        >
          {replies.map((r, i) => {
            const t = replyTurn(r)
            return (
              <motion.div key={r} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ ...spring, delay: 0.04 * i }} className="group/reply relative flex max-w-[min(100%,360px)] shrink-0 items-center">
                <button
                  type="button"
                  title={`${t.mode === 'say' ? 'Say' : 'Do'}: ${t.text} (Alt-click to change it first)`}
                  onClick={(e) => (e.altKey ? onEdit(t.mode, t.text) : onSend(t.mode, t.text))}
                  className="glass-strong clay-ghost inline-flex min-w-0 items-center gap-1.5 rounded-full border border-line py-1.5 pr-8 pl-3 text-left text-[12.5px] text-fg-2 transition-colors hover:text-fg max-md:py-2"
                >
                  {t.mode === 'say' ? <MessageSquareQuote className="size-3.5 shrink-0 text-accent" /> : <Footprints className="size-3.5 shrink-0 text-accent" />}
                  <span className="truncate">{t.mode === 'say' ? `“${t.text}”` : t.text}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Change “${t.text}” before sending`}
                  onClick={() => onEdit(t.mode, t.text)}
                  className="absolute right-1 grid size-6 place-items-center rounded-full text-fg-3 opacity-0 transition-opacity group-hover/reply:opacity-100 hover:text-fg focus-visible:opacity-100 max-md:opacity-100"
                >
                  <Pencil className="size-3" />
                </button>
              </motion.div>
            )
          })}
        </motion.div>
      )}
    </AnimatePresence>
  )
}
