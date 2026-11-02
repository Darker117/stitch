// A ChatGPT plan's limits (`@shared/codex`): one bar per window, how much is used and when it starts again. Connectors →
// OpenAI, and the composer's context popover for a chat on the plan.
import { resetWords, type CodexLimits } from '@shared/codex'
import { ProgressBar } from '@/components/ui/misc'
import { cn } from '@/lib/utils'

export function PlanLimits({ limits, className }: { limits: CodexLimits; className?: string }): React.JSX.Element | null {
  if (!limits.windows.length) return null
  return (
    <div className={cn('space-y-2', className)}>
      {limits.windows.map((w) => (
        <div key={w.label}>
          <div className="flex items-baseline gap-2 text-[11.5px]">
            <span className="font-medium text-fg-2">{w.label} limit</span>
            <span className={cn('tabular-nums', w.usedPercent >= 90 ? 'text-danger' : w.usedPercent >= 75 ? 'text-warning' : 'text-fg-3')}>{w.usedPercent}% used</span>
            <span className="flex-1" />
            <span className="text-fg-3">{resetWords(w.resetsAt)}</span>
          </div>
          <ProgressBar value={Math.min(100, Math.max(0, w.usedPercent)) / 100} className="mt-1" />
        </div>
      ))}
      {limits.credits && <p className="text-[11px] text-fg-3">{limits.credits.unlimited ? 'Unlimited credits on this plan' : `Credits left: ${limits.credits.balance ?? '0'}`}</p>}
    </div>
  )
}
