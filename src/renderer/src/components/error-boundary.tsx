// Error boundaries: a component that throws while rendering took the whole window down (React unmounts the tree, the
// router showed its developer page). A page now shows a card with Try again / Reload instead, and the dock, the job
// tray and everything else keep working; floating parts (tray, Now Playing, the voice capsule…) just step aside.
// Every error caught here, and the window's own uncaught errors, go to main's log (`<userData>/logs/main.log`).
import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react'
import { useLocation, useNavigate, useRouteError } from 'react-router'
import { RefreshCw, RotateCcw, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'

const sent: { at: number; key: string }[] = []

/** Tell main's log about an error (at most 30 a minute; the same message once per 15 s). */
export function reportError(area: string, err: unknown, detail?: string): void {
  try {
    const e = err instanceof Error ? err : new Error(typeof err === 'string' ? err : JSON.stringify(err))
    const key = `${area}|${e.message}`
    const now = Date.now()
    while (sent.length && now - sent[0].at > 60_000) sent.shift()
    if (sent.length >= 30 || sent.some((s) => s.key === key && now - s.at < 15_000)) return
    sent.push({ at: now, key })
    const where = typeof location !== 'undefined' ? location.hash.slice(0, 80) : ''
    const text = `${e.message}${where ? ` (at ${where})` : ''}\n${(e.stack ?? '').split('\n').slice(1, 12).join('\n')}${detail ? `\n  component:${detail.split('\n').slice(0, 10).join('\n')}` : ''}`
    void invoke('app:log', 'error', isPhone ? 'phone' : 'renderer', text).catch(() => {})
  } catch {
    /* reporting must never throw */
  }
}

/** Noise that isn't a bug: aborted requests, ResizeObserver's loop notice, media play() interrupted. */
const BENIGN = /ResizeObserver loop|^Stopped$|aborted|AbortError|The play\(\) request was interrupted|NotAllowedError: play\(\)/i

let installed = false

/** The window's uncaught errors and rejections into the log. */
export function installErrorReporting(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  window.addEventListener('error', (e) => {
    const msg = e.error instanceof Error ? e.error.message : e.message
    if (!msg || BENIGN.test(msg)) return
    reportError('uncaught', e.error ?? msg)
  })
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason
    const msg = r instanceof Error ? `${r.name}: ${r.message}` : String(r)
    if (BENIGN.test(msg)) return
    reportError('unhandled rejection', r)
  })
}

/** A page's code that couldn't load (Stitch was updated under it, or the dev server restarted). */
const isChunkError = (e: Error): boolean => /dynamically imported module|Importing a module script failed|error loading dynamically imported|Failed to fetch/i.test(e.message)

interface BoundaryProps {
  area: string
  /** A change resets the boundary (the page's path). */
  resetKey?: unknown
  children: ReactNode
  fallback: (error: Error, reset: () => void) => ReactNode
}

class Boundary extends Component<BoundaryProps, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
  componentDidCatch(error: unknown, info: ErrorInfo): void {
    reportError(this.props.area, error, info.componentStack ?? undefined)
  }
  componentDidUpdate(prev: BoundaryProps): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }
  reset = (): void => this.setState({ error: null })
  render(): ReactNode {
    return this.state.error ? this.props.fallback(this.state.error, this.reset) : this.props.children
  }
}

function Problem({ error, onRetry, onHome, full }: { error: Error; onRetry?: () => void; onHome?: () => void; full?: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const chunk = isChunkError(error)
  return (
    <div className={full ? 'grid h-full w-full place-items-center p-6' : 'grid h-full min-h-[320px] w-full place-items-center p-6'}>
      <div className="glass-strong hairline flex w-full max-w-[440px] flex-col items-center gap-3 rounded-[20px] px-6 py-7 text-center">
        <div className="clay grid size-12 place-items-center rounded-2xl text-warning">
          <TriangleAlert className="size-5" />
        </div>
        <div className="display text-[16px] font-semibold tracking-tight">{chunk ? 'This page needs a reload' : 'This page ran into a problem'}</div>
        <p className="max-w-sm text-[12.5px] text-fg-3">
          {chunk
            ? 'Stitch was updated while it was open, so this page’s code changed. Reloading picks up the new version — your work is saved.'
            : 'Nothing was lost: your work is saved. Try again, or reload Stitch if it keeps happening.'}
        </p>
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          {!chunk && onRetry && (
            <Button size="sm" variant="primary" icon={<RotateCcw className="size-3.5" />} onClick={onRetry}>
              Try again
            </Button>
          )}
          <Button size="sm" variant={chunk ? 'primary' : 'secondary'} icon={<RefreshCw className="size-3.5" />} onClick={() => location.reload()}>
            Reload Stitch
          </Button>
          {onHome && (
            <Button size="sm" variant="ghost" onClick={onHome}>
              Go home
            </Button>
          )}
        </div>
        {!chunk && (
          <button type="button" className="text-[11px] text-fg-3 underline-offset-2 hover:text-fg-2 hover:underline" onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide details' : 'Details'}
          </button>
        )}
        {open && <pre className="milled max-h-40 w-full overflow-auto rounded-xl p-3 text-left font-mono text-[10.5px] whitespace-pre-wrap text-fg-3 select-text">{error.message}</pre>}
      </div>
    </div>
  )
}

/** Around a page: a card in its place, reset when the page changes. */
export function PageBoundary({ children }: { children: ReactNode }): React.JSX.Element {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  return (
    <Boundary area={`page ${pathname}`} resetKey={pathname} fallback={(error, reset) => <Problem error={error} onRetry={reset} onHome={pathname === '/' ? undefined : () => navigate('/')} />}>
      {(import.meta.env.DEV || import.meta.env.MODE === 'development') && <DevThrow />}
      {children}
    </Boundary>
  )
}

/** Dev builds: `window.dispatchEvent(new Event('stitch:devthrow'))` makes the page throw once (to see the card). */
function DevThrow(): null {
  const [boom, setBoom] = useState(false)
  useEffect(() => {
    const on = (): void => setBoom(true)
    window.addEventListener('stitch:devthrow', on)
    return () => window.removeEventListener('stitch:devthrow', on)
  }, [])
  // "Try again" mounts it afresh (boom false again).
  if (boom) throw new Error('A test error (stitch:devthrow)')
  return null
}

/** Around something floating (tray, pop-outs, windows): on an error it hides and tries again a little later (≤ 3×). */
export function QuietBoundary({ area, children }: { area: string; children: ReactNode }): React.JSX.Element {
  const [round, setRound] = useState(0)
  return (
    <Boundary area={area} resetKey={round} fallback={() => <Retry round={round} onRetry={() => setRound((r) => r + 1)} />}>
      {children}
    </Boundary>
  )
}

function Retry({ round, onRetry }: { round: number; onRetry: () => void }): null {
  useEffect(() => {
    if (round >= 3) return
    const t = setTimeout(onRetry, 8000)
    return () => clearTimeout(t)
  }, [round, onRetry])
  return null
}

/** The whole window (outside the router). */
export function RootBoundary({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <Boundary area="app" fallback={(error, reset) => <Problem full error={error} onRetry={reset} />}>
      {children}
    </Boundary>
  )
}

/** A route's `errorElement`: what the router caught (a layout's own error) in the same card. */
export function RouteError(): React.JSX.Element {
  const error = useRouteError()
  const e = error instanceof Error ? error : new Error(typeof error === 'object' && error && 'statusText' in error ? String((error as { statusText: unknown }).statusText) : String(error))
  useEffect(() => reportError('route', e), [e])
  return <Problem full error={e} onHome={() => (location.hash = '#/')} />
}
