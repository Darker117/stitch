// The composer's context ring: how full the chat's context is at its last request (accent; warning past 75%, danger
// past 90%), "Context 683.8k / 1M (68%)" on hover, and a popover with a bar that fills with what's used (split into
// instructions, tools, summary, messages, tool results, attachments, thinking, reply — legend under it; full = it
// compacts), how far it is from compacting itself, Compact session, the model's token limits in chat and voice chat
// (context length for local models, the longest typed and spoken reply — `settings.chatModels` — with what one reply may
// take, thinking included, at the chat's effort) and rate limits when the provider reports them. Numbers: `Chat.usage`
// + the live window (`lib/agent/context.ts`). The reply limit is also in the effort popover (`ReplyLimitRow`).
import { Fragment, forwardRef, useState } from 'react'
import { motion } from 'motion/react'
import { Minimize2 } from 'lucide-react'
import { CHAT_REPLY, CONTEXT_CHOICES, CONTEXT_PARTS, contextLine, formatTokens, sizeLabel, untilCompact, usedTokens, VOICE_REPLY, type ContextPart } from '@shared/context'
import type { ThinkingEffort } from '@shared/llm-params'
import type { ChatUsage } from '@shared/types'
import { cn } from '@/lib/utils'
import { springSnappy } from '@/lib/motion'
import type { LlmChoice } from '@/lib/llm'
import { autoCompactAt, chatReplyRoom, chatTokens, contextLimit, contextLoads, modelMaxContext, modelMaxOutput, replyChoices, replyLine, replyTokens, requestEffort, setChatTokens } from '@/lib/agent/context'
import { useSettings } from '@/stores/settings'
import { Button } from '@/components/ui/button'
import { Popover, Select, Tooltip } from '@/components/ui/overlay'
import { PlanLimits } from '@/components/plan-limits'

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

/** The longest typed (or spoken) reply on this model: Auto, the usual sizes up to what it can write, its most. */
function ReplySelect({ llm, voice }: { llm: LlmChoice; voice?: boolean }): React.JSX.Element {
  const t = chatTokens(llm)
  const set = (voice ? t?.voiceMaxTokens : t?.maxTokens) || undefined
  const most = modelMaxOutput(llm)
  const auto = Math.min(voice ? VOICE_REPLY : CHAT_REPLY, most ?? Infinity)
  const options = [{ value: 'auto', label: `Auto · ${sizeLabel(auto)}${voice ? ' spoken' : ''}` }, ...replyChoices(llm).map((c) => ({ value: String(c.value), label: c.most ? `${sizeLabel(c.value)} (the model’s most)` : sizeLabel(c.value) }))]
  // A size set elsewhere (the chat_context tool takes any number) is listed too.
  if (set && !options.some((o) => o.value === String(set))) options.push({ value: String(set), label: sizeLabel(set) })
  return (
    <Select
      size="sm"
      align="end"
      className="w-[170px]"
      value={set ? String(set) : 'auto'}
      onChange={(v) => {
        const n = v === 'auto' ? null : Number(v)
        void setChatTokens(llm, voice ? { voiceMaxTokens: n } : { maxTokens: n })
      }}
      options={options}
    />
  )
}

const REPLY_HELP = 'The most one reply may have — thinking comes on top. Applies in every chat on this model.'
const SPOKEN_HELP = 'The most one spoken reply (voice chat) may have — thinking comes on top. Applies in every voice chat on this model.'

/**
 * The longest reply in the effort popover (the same setting as the context popover's): typed, or spoken in voice
 * chat, and what one reply may take at this effort — thinking comes on top of it.
 */
export function ReplyLimitRow({ llm, voice, effort }: { llm: LlmChoice; voice?: boolean; effort?: ThinkingEffort }): React.JSX.Element {
  useSettings((s) => s.settings?.chatModels)
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 text-[11.5px] text-fg-2" title={voice ? SPOKEN_HELP : REPLY_HELP}>
          {voice ? 'Longest spoken reply' : 'Longest reply'}
        </span>
        <ReplySelect llm={llm} voice={voice} />
      </div>
      <span className="text-[10.5px] leading-snug text-fg-3">Up to {replyLine(llm, voice, effort)} — for {llm.model} in every {voice ? 'voice chat' : 'chat'}.</span>
    </div>
  )
}

/**
 * Context length (local models) and the longest replies, typed and spoken (the current mode's first), per model — for
 * chat and voice chat alike; what one reply may take at the chat's effort, and warnings when the window is too small.
 */
function TokenLimits({ llm, voice, used, effort, usage }: { llm: LlmChoice; voice?: boolean; used: number; effort?: ThinkingEffort; usage?: ChatUsage }): React.JSX.Element {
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
  // A size set elsewhere (the chat_context tool takes any number) is listed too.
  if (t?.contextLength && !ctxOptions.some((o) => o.value === String(t.contextLength))) ctxOptions.push({ value: String(t.contextLength), label: sizeLabel(t.contextLength) })
  // The agent's instructions and tools alone (as the last request had them): a window that can't hold them and a reply
  // can't hold the chat.
  const fixed = (usage?.parts?.system ?? 0) + (usage?.parts?.tools ?? 0)
  const tooSmall = !!window && fixed > 0 && fixed + (chatReplyRoom(llm, voice, effort, window) ?? 0) > window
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
      {(voice ? [true, false] : [false, true]).map((spoken) => (
        <Fragment key={spoken ? 'spoken' : 'typed'}>
          <span className="min-w-0 text-[11.5px] text-fg-2" title={spoken ? SPOKEN_HELP : REPLY_HELP}>
            {spoken ? 'Longest spoken reply' : 'Longest reply'}
          </span>
          <ReplySelect llm={llm} voice={spoken} />
        </Fragment>
      ))}
      <span className="col-span-2 text-[10.5px] leading-snug text-fg-2">Up to {replyLine(llm, voice, effort)}.</span>
      {loads && t?.contextLength && used > t.contextLength * 0.9 && (
        <span className="col-span-2 text-[10.5px] leading-snug text-warning">This chat already holds {formatTokens(used)} — that barely fits or doesn’t: it compacts first, and an agent’s instructions and tools alone can outgrow a small context.</span>
      )}
      {tooSmall && (
        <span className="col-span-2 text-[10.5px] leading-snug text-warning">
          {sizeLabel(window)} can’t hold the agent’s instructions and tools ({formatTokens(fixed)}) and a reply — {loads ? 'choose a longer context length' : 'pick a model with a bigger window'}, or an agent with fewer tools.
        </span>
      )}
      <span className="col-span-2 text-[10.5px] leading-snug text-fg-3">For {llm.model} in every chat and voice chat.</span>
    </div>
  )
}

/**
 * The ring's popover. `effort` = the chat's choice (unset = the model's recommended; voice: off unless set) — its
 * thinking room counts in when the chat is full.
 */
export function ContextPanel({ usage, llm, voice, onCompact, harness, effort }: { usage?: ChatUsage; llm?: LlmChoice; voice?: boolean; onCompact?: () => Promise<void> | void; harness?: boolean; effort?: ThinkingEffort }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  useSettings((s) => s.settings?.chatModels)
  const live = liveUsage(usage, llm, harness)
  const used = usedTokens(live)
  const runs = llm ? requestEffort({ effort }, llm, voice) : undefined
  // Where it compacts itself: the harness says, else Stitch's threshold (Settings → Agents; default: when it's full —
  // the next reply and its thinking wouldn't fit, as the loop counts it).
  const at = autoCompactAt()
  const left = usage?.autoCompactAt !== undefined ? usage.autoCompactAt - used : untilCompact(live, at, chatReplyRoom(llm, voice, runs, live.limit))
  const compactShare = live.limit ? (usage?.autoCompactAt !== undefined ? usage.autoCompactAt / live.limit : at < 1 ? at : undefined) : undefined
  const parts = CONTEXT_PARTS.map((p) => ({ ...p, n: usage?.parts?.[p.id] ?? 0 })).filter((p) => p.n > 0)
  const limits = usage?.rateLimits
  return (
    <div className="w-[340px] max-w-full p-2.5 max-md:w-[calc(100vw-40px)]">
      <div className="flex items-baseline gap-2 pb-2.5">
        <span className="text-[13px] font-semibold">Context window</span>
        <span className="flex-1" />
        <span className="text-[12px] text-fg-2 tabular-nums">{usage ? contextLine(live) : live.limit ? `0 / ${sizeLabel(live.limit)}` : '—'}</span>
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
      {llm && <TokenLimits llm={llm} voice={voice} used={used} effort={runs} usage={usage} />}
      {limits?.plan && <PlanLimits limits={limits.plan} className="mt-2.5 border-t border-line pt-2.5" />}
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

/**
 * The ring and its popover (shown once there's a model; empty until the chat's first request). Hover: "Context 12k /
 * 128k (9%) · replies up to 8k". `effort` = the chat's choice (see `ContextPanel`).
 */
export function ContextRing({
  usage,
  llm,
  voice,
  onCompact,
  harness,
  effort,
  className
}: {
  usage?: ChatUsage
  llm?: LlmChoice
  voice?: boolean
  onCompact?: () => Promise<void> | void
  harness?: boolean
  effort?: ThinkingEffort
  className?: string
}): React.JSX.Element | null {
  useSettings((s) => s.settings?.chatModels)
  if (!usage && !llm) return null
  const live = liveUsage(usage, llm, harness)
  const used = usedTokens(live)
  const fraction = live.limit ? used / live.limit : 0
  const replies = llm ? ` · ${voice ? 'spoken replies' : 'replies'} up to ${sizeLabel(replyTokens(llm, voice))}` : ''
  const line = `${usage ? `Context ${contextLine(live)}` : `Context ${live.limit ? `0 / ${sizeLabel(live.limit)}` : 'window'}`}${replies}`
  return (
    <Popover side="top" align="end" tooltip={line} trigger={<Ring fraction={fraction} label={line} className={className} />}>
      <ContextPanel usage={usage} llm={llm} voice={voice} onCompact={onCompact} harness={harness} effort={effort} />
    </Popover>
  )
}
