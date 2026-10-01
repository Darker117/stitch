// The composer's context ring: how full the chat's context is at its last request (accent; warning past 75%, danger
// past 90%), "Context 683.8k / 1M (68%)" on hover, and a popover with the parts (a segmented bar: instructions, tools,
// summary, messages, tool results, attachments, thinking, reply — legend under it), how far it is from compacting
// itself, Compact session, and rate limits when the provider reports them. Numbers: `Chat.usage` (`lib/agent/context.ts`).
import { forwardRef, useState } from 'react'
import { motion } from 'motion/react'
import { Minimize2 } from 'lucide-react'
import { CONTEXT_PARTS, contextLine, formatTokens, usedTokens, type ContextPart } from '@shared/context'
import type { ChatUsage } from '@shared/types'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import { autoCompactAt } from '@/lib/agent/context'
import { Button } from '@/components/ui/button'
import { Popover, Tooltip } from '@/components/ui/overlay'

/** A colour per part (theme accents first, then the sunset palette). */
export const PART_COLOR: Record<ContextPart, string> = {
  system: 'var(--accent)',
  tools: 'var(--accent-2)',
  summary: 'color-mix(in oklab, var(--accent) 50%, var(--accent-2))',
  messages: 'var(--sunset-3)',
  results: 'var(--sunset-4)',
  files: 'var(--sunset-1)',
  reasoning: 'var(--sunset-2)',
  reply: 'color-mix(in oklab, var(--fg-3) 70%, transparent)'
}

const tone = (f: number): string => (f >= 0.9 ? 'var(--danger)' : f >= 0.75 ? 'var(--warning)' : 'var(--accent)')

const Ring = forwardRef<HTMLButtonElement, { fraction: number; label: string; className?: string }>(function Ring({ fraction, label, className, ...rest }, ref) {
  const R = 7
  const C = 2 * Math.PI * R
  const f = Math.min(1, Math.max(0, fraction))
  return (
    <motion.button ref={ref} type="button" whileTap={{ scale: 0.9 }} transition={springSnappy} aria-label={label} className={cn('clay-ghost relative grid size-7 shrink-0 place-items-center rounded-lg max-md:size-8', className)} {...rest}>
      <svg width="18" height="18" viewBox="0 0 18 18" className="-rotate-90">
        <circle cx="9" cy="9" r={R} fill="none" stroke="color-mix(in oklab, var(--fg-3) 30%, transparent)" strokeWidth="2.2" />
        <motion.circle
          cx="9"
          cy="9"
          r={R}
          fill="none"
          stroke={tone(f)}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeDasharray={C}
          initial={false}
          animate={{ strokeDashoffset: C * (1 - f) }}
          transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
          style={{ filter: 'drop-shadow(0 0 3px color-mix(in oklab, var(--accent) 45%, transparent))' }}
        />
      </svg>
    </motion.button>
  )
})

export function ContextPanel({ usage, onCompact, harness }: { usage: ChatUsage; onCompact?: () => Promise<void> | void; harness?: boolean }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const used = usedTokens(usage)
  const total = usage.limit ?? used
  const parts = CONTEXT_PARTS.map((p) => ({ ...p, n: usage.parts?.[p.id] ?? 0 })).filter((p) => p.n > 0)
  // Where it compacts itself: the harness says (DeepSeek Harness: 80%), else Stitch's threshold (Settings → Agents).
  const threshold = autoCompactAt()
  const compactAt = usage.autoCompactAt ?? (usage.limit && threshold ? Math.round(usage.limit * threshold) : undefined)
  const left = compactAt !== undefined ? compactAt - used : undefined
  const limits = usage.rateLimits
  return (
    <div className="w-[340px] max-w-full p-2.5 max-md:w-[calc(100vw-40px)]">
      <div className="flex items-baseline gap-2 pb-2.5">
        <span className="text-[13px] font-semibold">Context window</span>
        <span className="flex-1" />
        <span className="text-[12px] text-fg-2 tabular-nums">{contextLine(usage)}</span>
      </div>
      {/* Segmented bar: each part's share of the window (what's left stays empty). */}
      <div className="milled flex h-2.5 w-full overflow-hidden rounded-full">
        {parts.map((p) => (
          <Tooltip key={p.id} content={`${p.label} · ${formatTokens(p.n)}`}>
            <span className="h-full first:rounded-l-full" style={{ width: `${(p.n / Math.max(1, total)) * 100}%`, background: PART_COLOR[p.id], minWidth: 2 }} />
          </Tooltip>
        ))}
      </div>
      {parts.length > 0 && (
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-2.5">
          {parts.map((p) => (
            <div key={p.id} className="flex min-w-0 items-center gap-1.5 text-[11px]" title={p.help}>
              <span className="size-2 shrink-0 rounded-full" style={{ background: PART_COLOR[p.id] }} />
              <span className="min-w-0 flex-1 truncate text-fg-2">{p.label}</span>
              <span className="shrink-0 text-fg-3 tabular-nums">{formatTokens(p.n)}</span>
            </div>
          ))}
        </div>
      )}
      <div className="mt-2.5 flex items-center gap-2 border-t border-line pt-2.5">
        <span className="min-w-0 flex-1 text-[11.5px] leading-snug text-fg-3">
          {left === undefined
            ? 'Auto-compact is off.'
            : left > 0
              ? `${formatTokens(left)} until ${harness ? 'the agent compacts itself' : 'auto-compact'}`
              : harness
                ? 'The agent compacts itself before its next step.'
                : 'Compacts before the next reply.'}
          {!usage.reported && <span className="block">Estimated — this server doesn’t report its token use.</span>}
          {usage.exact && <span className="block">Counted with the model’s own tokenizer.</span>}
        </span>
        {onCompact && (
          <Button
            size="sm"
            variant="secondary"
            loading={busy}
            icon={<Minimize2 className="size-3.5" />}
            onClick={async () => {
              setBusy(true)
              try {
                await onCompact()
              } finally {
                setBusy(false)
              }
            }}
          >
            Compact session
          </Button>
        )}
      </div>
      {limits && (limits.requests || limits.tokens) && (
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-fg-3">
          {limits.requests?.remaining !== undefined && (
            <span>
              Requests: {limits.requests.remaining.toLocaleString()}
              {limits.requests.limit ? ` / ${limits.requests.limit.toLocaleString()}` : ''} left
            </span>
          )}
          {limits.tokens?.remaining !== undefined && (
            <span>
              Tokens: {formatTokens(limits.tokens.remaining)}
              {limits.tokens.limit ? ` / ${formatTokens(limits.tokens.limit)}` : ''} left
            </span>
          )}
        </div>
      )}
    </div>
  )
}

/** The ring (nothing until the chat has made a request). */
export function ContextRing({ usage, onCompact, harness, className }: { usage?: ChatUsage; onCompact?: () => Promise<void> | void; harness?: boolean; className?: string }): React.JSX.Element | null {
  if (!usage) return null
  const used = usedTokens(usage)
  const fraction = usage.limit ? used / usage.limit : 0
  const line = `Context ${contextLine(usage)}`
  return (
    <Popover side="top" align="end" tooltip={line} trigger={<Ring fraction={fraction} label={line} className={className} />}>
      <ContextPanel usage={usage} onCompact={onCompact} harness={harness} />
    </Popover>
  )
}
