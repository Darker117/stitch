// OpenAI on a ChatGPT plan: the user's own Codex answers, so there's no key and replies count against the plan's limits
// (`services/llm/codex.ts`). Codex does the sign-in, in the browser; Stitch never holds the tokens.
import { useEffect, useState } from 'react'
import { ArrowUpCircle, LogIn } from 'lucide-react'
import { limitsLine, type CodexStatus } from '@shared/codex'
import { PlanLimits } from '@/components/plan-limits'
import { errorText, invoke, on } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { Button } from '@/components/ui/button'
import { ProgressBar, Spinner } from '@/components/ui/misc'
import { toast } from '@/stores/toast'

/** Where Codex stands; `refresh` asks it now (starting it), for what's on screen. */
export function useCodexStatus(refresh: boolean): CodexStatus | null {
  const [st, setSt] = useState<CodexStatus | null>(null)
  useEffect(() => {
    let live = true
    void invoke('codex:status', refresh)
      .then((s) => {
        if (live) setSt(s)
      })
      .catch(() => {})
    const off = on('codex:status', setSt)
    return () => {
      live = false
      off()
    }
  }, [refresh])
  return st
}

export function CodexPlan(): React.JSX.Element {
  const st = useCodexStatus(true)
  if (!st) {
    return (
      <div className="flex items-center gap-2 text-[12.5px] text-fg-3">
        <Spinner className="size-3.5" /> Asking Codex…
      </div>
    )
  }
  const updating = st.cli?.updating
  if (!st.installed) {
    return (
      <div className="space-y-3">
        <p className="text-[12.5px] text-fg-2">This runs Codex, OpenAI’s own program, and it isn’t on this PC yet. Stitch can install its own copy (about 500 MB) and keep it up to date.</p>
        {updating ? (
          <CliProgress updating={updating} />
        ) : isPhone ? (
          <p className="text-[12px] text-fg-3">Install it on your PC.</p>
        ) : (
          <Button size="sm" variant="primary" icon={<ArrowUpCircle className="size-3.5" />} onClick={() => void invoke('codex:updateCli').catch((err: unknown) => toast.error('Couldn’t install Codex', errorText(err)))}>
            Install Codex
          </Button>
        )}
        {st.cli?.error && <p className="text-[12px] text-danger">{st.cli.error}</p>}
      </div>
    )
  }
  return (
    <div className="space-y-3">
      {st.signedIn ? (
        <div className="milled space-y-3 rounded-xl p-3">
          <div className="flex flex-wrap items-baseline gap-x-2 text-[12.5px]">
            <span className="font-semibold">ChatGPT {st.plan ?? 'plan'}</span>
            {st.email && <span className="selectable truncate text-fg-3">{st.email}</span>}
          </div>
          {st.limits ? <PlanLimits limits={st.limits} /> : <p className="text-[11.5px] text-fg-3">Its limits show after the first reply.</p>}
        </div>
      ) : (
        <div className="space-y-2" data-agent-block="credentials">
          <p className="text-[12.5px] text-fg-2">Sign in with your ChatGPT account. It opens in your browser and Codex keeps the sign-in: Stitch never sees your password or tokens.</p>
          {isPhone ? (
            <p className="text-[12px] text-fg-3">Sign in on your PC.</p>
          ) : (
            <Button
              size="sm"
              variant="primary"
              loading={st.signingIn}
              icon={<LogIn className="size-3.5" />}
              onClick={() => {
                void invoke('codex:signIn').catch((err: unknown) => toast.error('Couldn’t start the sign-in', errorText(err)))
              }}
            >
              {st.signingIn ? 'Waiting for your browser…' : 'Sign in with ChatGPT'}
            </Button>
          )}
        </div>
      )}
      {st.error && <p className="text-[12px] text-danger">{st.error}</p>}
      {updating ? <CliProgress updating={updating} /> : st.cli?.version && <p className="text-[11.5px] text-fg-3">Codex {st.cli.version}, kept up to date by Stitch. New models show up here by themselves.</p>}
      {st.cli?.error && <p className="text-[12px] text-warning">{st.cli.error}</p>}
      <p className="text-[11.5px] leading-relaxed text-fg-3">Replies count against your plan’s limits, shared with the Codex app, and OpenAI’s usage rules apply to everything sent, stories included. Samplers don’t apply here: only the thinking effort does.</p>
    </div>
  )
}

function CliProgress({ updating }: { updating: NonNullable<NonNullable<CodexStatus['cli']>['updating']> }): React.JSX.Element {
  return (
    <div className="space-y-1.5">
      <p className="text-[11.5px] text-fg-2">{updating.phase}</p>
      <ProgressBar value={updating.progress} />
    </div>
  )
}

/** The connector's line under its name: the plan and how much of it is used. */
export function CodexPlanLine(): React.JSX.Element {
  const st = useCodexStatus(true)
  if (!st) return <>Asking Codex…</>
  if (!st.installed) return <>Codex isn’t on this PC</>
  if (!st.signedIn) return <>Not signed in</>
  return <>{[`ChatGPT ${st.plan ?? 'plan'}`, limitsLine(st.limits)].filter(Boolean).join(' · ')}</>
}
