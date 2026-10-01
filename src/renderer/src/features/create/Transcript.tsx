// A helper agent's conversation, revealed inline (subagent rows, DeepSeek Harness helper cards): the task, each reply
// (thinking behind its own toggle), the tools it called with what they answered. Scrollable; rendered only when open.
import { useState } from 'react'
import { ChevronRight, Wrench } from 'lucide-react'
import type { TranscriptItem } from '@shared/subagents'
import { cn } from '@/lib/utils'

function Thinking({ text }: { text: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div>
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex items-center gap-1 text-[11px] text-fg-3 hover:text-fg-2">
        <ChevronRight className={cn('size-3 transition-transform duration-200', open && 'rotate-90')} />
        Thinking
      </button>
      {open && <div className="mt-1 border-l-2 border-[color-mix(in_oklab,var(--accent)_35%,transparent)] pl-2.5 text-[11.5px] leading-relaxed whitespace-pre-wrap text-fg-3">{text}</div>}
    </div>
  )
}

function Tool({ t }: { t: NonNullable<TranscriptItem['tools']>[number] }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-lg bg-white/[0.025]">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full min-w-0 items-center gap-1.5 px-2 py-1 text-left">
        <Wrench className={cn('size-3 shrink-0', t.error ? 'text-danger' : 'text-fg-3')} />
        <span className="shrink-0 font-mono text-[11px] text-fg-2">{t.name}</span>
        {t.args && <span className="min-w-0 truncate font-mono text-[10.5px] text-fg-3">{t.args}</span>}
        <ChevronRight className={cn('ml-auto size-3 shrink-0 text-fg-3 transition-transform duration-200', open && 'rotate-90')} />
      </button>
      {open && (
        <div className="space-y-1 px-2 pb-1.5">
          {t.args && <pre className="text-[10.5px] whitespace-pre-wrap break-all text-fg-3">{t.args}</pre>}
          {t.result !== undefined && <pre className={cn('max-h-40 overflow-y-auto text-[10.5px] whitespace-pre-wrap break-words', t.error ? 'text-danger' : 'text-fg-2')}>{t.result || '(empty)'}</pre>}
        </div>
      )}
    </div>
  )
}

export function TranscriptView({ items, className }: { items: TranscriptItem[]; className?: string }): React.JSX.Element {
  if (!items.length) return <div className={cn('px-2.5 py-2 text-[11.5px] text-fg-3', className)}>Nothing yet.</div>
  return (
    <div className={cn('selectable max-h-[360px] space-y-2 overflow-y-auto rounded-xl p-2.5 max-md:max-h-[300px]', className)}>
      {items.map((it, i) => (
        <div key={i} className="space-y-1">
          <div className="label-caps">{it.role === 'user' ? (i === 0 ? 'Task' : 'Message') : it.role === 'tool' ? 'Tool' : 'Agent'}</div>
          {it.reasoning && <Thinking text={it.reasoning} />}
          {it.text && <div className={cn('text-[12px] leading-relaxed whitespace-pre-wrap', it.role === 'user' ? 'text-fg-2' : 'text-fg')}>{it.text}</div>}
          {it.tools?.map((t, k) => (
            <Tool key={k} t={t} />
          ))}
        </div>
      ))}
    </div>
  )
}
