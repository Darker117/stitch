// The composer's context ring: how full the chat's context is at its last request (accent; warning past 75%, danger
// past 90%), "Context 683.8k / 1M (68%)" on hover, and a popover with a bar that fills with what's used (split into
// instructions, tools, summary, messages, tool results, attachments, thinking, reply — legend under it; full = it
// compacts), how far it is from compacting itself, Compact session, the model's token limits in chat and voice chat
// (context length for local models, longest reply — `settings.chatModels`) and rate limits when the provider reports
// them. Numbers: `Chat.usage` + the live window (`lib/agent/context.ts`).
import { forwardRef, useState } from 'react'
import { motion } from 'motion/react'
import { Minimize2 } from 'lucide-react'
import { CHAT_REPLY, CONTEXT_CHOICES, CONTEXT_PARTS, contextLine, formatTokens, replyRoom, REPLY_CHOICES, sizeLabel, untilCompact, usedTokens, type ContextPart } from '@shared/context'
import type { ChatUsage } from '@shared/types'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import type { LlmChoice } from '@/lib/llm'
import { autoCompactAt, chatTokens, contextLimit, contextLoads, modelMaxContext, replyTokens, setChatTokens } from '@/lib/agent/context'
import { useSettings } from '@/stores/settings'
import { Button } from '@/components/ui/button'
import { Popover, Select, Tooltip } from '@/components/ui/overlay'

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

/** The usage with the window as it is now (the context length may have changed since the last request). */
function liveUsage(usage: ChatUsage | undefined, llm: LlmChoice | undefined, harness?: boolean): { input: number; output: number; limit?: number } {
  const base = usage ?? { input: 0, output: 0 }
  // A harness reports its own window (its model may not be one of Stitch's).
  const limit = (harness ? usage?.limit : undefined) ?? contextLimit(llm) ?? usage?.limit
  return { input: base.input, output: base.output, limit }
}

/** The fill: each part's share of the window, what isn't split into parts as one plain stretch; full = it compacts. */
function UsageBar({ usage, used, limit, compactShare }: { usage?: ChatUsage; used: number; limit?: number; compactShare?: number }): React.JSX.Element {
  // Unknown window: the parts across the whole bar.
  const scale = limit ?? Math.max(1, used)
  const fill = Math.min(1, used / scale)
  const parts = CONTEXT_PARTS.map((p) => ({ ...p, n: usage?.parts?.[p.id] ?? 0 })).filter((p) => p.n > 0)
  const known = parts.reduce((n, p) => n + p.n, 0)
  // What the harness / provider counted beyond the split (DeepSeek Harness reports only the total).
  const rest = Math.max(0, used - known)
  const share = (n: number): string => `${Math.min(100, (n / scale) * 100)}%`
  return (
    <div className="milled relative h-2.5 w-full overflow-hidden rounded-full">
      {/* Each part's share of the window, revealed from the left up to what's used (a clip, so it glides as it grows). */}
      <motion.div
        className="absolute inset-0 flex"
        initial={{ clipPath: 'inset(0 100% 0 0 round 999px)' }}
        animate={{ clipPath: `inset(0 ${((1 - fill) * 100).toFixed(2)}% 0 0 round 999px)` }}
        transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
      >
        {parts.map((p) => (
          <Tooltip key={p.id} content={`${p.label} · ${formatTokens(p.n)}`}>
            <span className="h-full shrink-0" style={{ width: share(p.n), background: PART_COLOR[p.id], minWidth: 2 }} />
          </Tooltip>
        ))}
        {rest > 0 && (
          <Tooltip content={`${parts.length ? 'Other' : 'In use'} · ${formatTokens(rest)}`}>
            <span className="h-full shrink-0" style={{ width: share(rest), background: parts.length ? 'color-mix(in oklab, var(--fg-3) 55%, transparent)' : 'linear-gradient(90deg, var(--accent-2), var(--accent))', minWidth: 2 }} />
          </Tooltip>
        )}
      </motion.div>
      {/* Where it compacts when that's before full. */}
      {compactShare !== undefined && compactShare < 0.995 && <span className="absolute inset-y-0 w-px bg-[color-mix(in_oklab,var(--fg)_55%,transparent)]" style={{ left: `${compactShare * 100}%` }} />}
    </div>
  )
}

/** Context length (local models) and the longest reply, per model — for chat and voice chat alike. */
function TokenLimits({ llm, voice, used }: { llm: LlmChoice; voice?: boolean; used: number }): React.JSX.Element {
  // Re-render when the settings change (the helpers read the store).
  useSettings((s) => s.settings?.chatModels)
  const t = chatTokens(llm)
  const loads = contextLoads(llm)
  const max = modelMaxContext(llm)
  const window = contextLimit(llm)
  const ctxOptions = [
    { value: 'auto', label: `Auto · up to ${sizeLabel(window && !t?.contextLength ? window : Math.min(max ?? 131072, 131072))}` },
    ...CONTEXT_CHOICES.filter((n) => !max || n <= max).map((n) => ({ value: String(n), label: sizeLabel(n) })),
    ...(max && !CONTEXT_CHOICES.includes(max) ? [{ value: String(max), label: `${sizeLabel(max)} (the model’s most)` }] : [])
  ]
  const replyOptions = [{ value: 'auto', label: `Auto · ${voice ? '1.5k spoken' : sizeLabel(CHAT_REPLY)}` }, ...REPLY_CHOICES.map((n) => ({ value: String(n), label: sizeLabel(n) }))]
  // A size set elsewhere (the chat_context tool takes any number) is listed too.
  if (t?.contextLength && !ctxOptions.some((o) => o.value === String(t.contextLength))) ctxOptions.push({ value: String(t.contextLength), label: sizeLabel(t.contextLength) })
  if (t?.maxTokens && !REPLY_CHOICES.includes(t.maxTokens)) replyOptions.push({ value: String(t.maxTokens), label: sizeLabel(t.maxTokens) })
  return (
    <div className="mt-2.5 grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5 border-t border-line pt-2.5">
      <span className="min-w-0 text-[11.5px] text-fg-2" title="How much of the conversation the model can hold. Local models are loaded with it — Auto loads as much as the conversation needs, up to this. Bigger needs more memory.">
        Context length
      </span>
      {loads ? (
        <Select size="sm" align="end" className="w-[170px]" value={t?.contextLength ? String(t.contextLength) : 'auto'} onChange={(v) => void setChatTokens(llm, { contextLength: v === 'auto' ? null : Number(v) })} options={ctxOptions} />
      ) : (
        <span className="text-right text-[11.5px] text-fg-3 tabular-nums">{window ? `${sizeLabel(window)} · set by the provider` : 'set by the provider'}</span>
      )}
      <span className="min-w-0 text-[11.5px] text-fg-2" title="The most a reply may have (thinking comes on top). Applies in chat and voice chat on this model.">
        Longest reply
      </span>
      <Select size="sm" align="end" className="w-[170px]" value={t?.maxTokens ? String(t.maxTokens) : 'auto'} onChange={(v) => void setChatTokens(llm, { maxTokens: v === 'auto' ? null : Number(v) })} options={replyOptions} />
      {loads && t?.contextLength && used > t.contextLength * 0.9 && (
        <span className="col-span-2 text-[10.5px] leading-snug text-warning">This chat already holds {formatTokens(used)} — that barely fits or doesn’t: it compacts first, and an agent’s instructions and tools alone can outgrow a small context.</span>
      )}
      <span className="col-span-2 text-[10.5px] leading-snug text-fg-3">For {llm.model} in every chat and voice chat.</span>
    </div>
  )
}

export function ContextPanel({ usage, llm, voice, onCompact, harness }: { usage?: ChatUsage; llm?: LlmChoice; voice?: boolean; onCompact?: () => Promise<void> | void; harness?: boolean }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  useSettings((s) => s.settings?.chatModels)
  const live = liveUsage(usage, llm, harness)
  const used = usedTokens(live)
  // Where it compacts itself: the harness says, else Stitch's threshold (Settings → Agents; default: when it's full).
  const at = autoCompactAt()
  const left = usage?.autoCompactAt !== undefined ? usage.autoCompactAt - used : untilCompact(live, at, live.limit ? replyRoom(live.limit, replyTokens(llm, voice)) : undefined)
  const compactShare = live.limit ? (usage?.autoCompactAt !== undefined ? usage.autoCompactAt / live.limit : at < 1 ? at : undefined) : undefined
  const parts = CONTEXT_PARTS.map((p) => ({ ...p, n: usage?.parts?.[p.id] ?? 0 })).filter((p) => p.n > 0)
  const limits = usage?.rateLimits
  return (
    <div className="w-[340px] max-w-full p-2.5 max-md:w-[calc(100vw-40px)]">
      <div className="flex items-baseline gap-2 pb-2.5">
        <span className="text-[13px] font-semibold">Context window</span>
        <span className="flex-1" />
        <span className="text-[12px] text-fg-2 tabular-nums">{usage ? contextLine(live) : live.limit ? `0 / ${formatTokens(live.limit)}` : '—'}</span>
      </div>
      <UsageBar usage={usage} used={used} limit={live.limit} compactShare={compactShare} />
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
          {!usage
            ? 'Nothing sent yet — the bar fills as the conversation grows.'
            : left === undefined
              ? 'Auto-compact is off.'
              : left > 0
                ? `${formatTokens(left)} until ${harness ? 'the agent compacts itself' : at >= 1 && usage.autoCompactAt === undefined ? 'it’s full and compacts' : 'auto-compact'}`
                : harness
                  ? 'The agent compacts itself before its next step.'
                  : 'Full — compacts before the next reply.'}
          {usage && !usage.reported && <span className="block">Estimated — this server doesn’t report its token use.</span>}
          {usage?.exact && <span className="block">Counted with the model’s own tokenizer.</span>}
        </span>
        {onCompact && usage && (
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
      {llm && <TokenLimits llm={llm} voice={voice} used={used} />}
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

/** The ring and its popover (shown once there's a model; empty until the chat's first request). */
export function ContextRing({ usage, llm, voice, onCompact, harness, className }: { usage?: ChatUsage; llm?: LlmChoice; voice?: boolean; onCompact?: () => Promise<void> | void; harness?: boolean; className?: string }): React.JSX.Element | null {
  useSettings((s) => s.settings?.chatModels)
  if (!usage && !llm) return null
  const live = liveUsage(usage, llm, harness)
  const used = usedTokens(live)
  const fraction = live.limit ? used / live.limit : 0
  const line = usage ? `Context ${contextLine(live)}` : `Context ${live.limit ? `0 / ${formatTokens(live.limit)}` : 'window'}`
  return (
    <Popover side="top" align="end" tooltip={line} trigger={<Ring fraction={fraction} label={line} className={className} />}>
      <ContextPanel usage={usage} llm={llm} voice={voice} onCompact={onCompact} harness={harness} />
    </Popover>
  )
}
