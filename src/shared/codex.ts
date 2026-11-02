// A ChatGPT plan as a text connector (`LlmKind 'codex'`, `services/llm/codex.ts`): the user's own Codex answers, through its
// documented app-server, so replies count against the plan's limits instead of an API key's bill. Codex does the sign-in
// and keeps the tokens; Stitch never reads them.

/** One limit window of the plan: how much of it is used and when it starts again. */
export interface CodexWindow {
  /** "Weekly"; a plan with a shorter window too (Plus's 5 hours) reports that as well. */
  label: string
  usedPercent: number
  minutes?: number
  /** Unix seconds. */
  resetsAt?: number
}

export interface CodexLimits {
  /** "Pro Lite". */
  plan?: string
  windows: CodexWindow[]
  /** Credits bought on top of the plan. */
  credits?: { balance?: string; unlimited?: boolean }
  /** The plan's limit is used up (Codex's word for which). */
  reached?: string
  at: number
}

export interface CodexStatus {
  /** Codex is on this PC (the Codex app's CLI, or one on PATH). */
  installed: boolean
  version?: string
  /** Its app-server is running for Stitch right now. */
  running: boolean
  signedIn: boolean
  /** The account's email, shown only here so people can tell which account it is. */
  email?: string
  /** "Pro Lite". */
  plan?: string
  limits?: CodexLimits
  /** A sign-in waiting in the browser. */
  signingIn?: boolean
  error?: string
}

export const CODEX_GET_URL = 'https://developers.openai.com/codex'

/** A model's context window until Codex has reported its own (`thread/tokenUsage/updated`). */
export const CODEX_CONTEXT = 258_400

const PLANS: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu'
}

/** "prolite" → "Pro Lite"; a plan this build doesn't know keeps its own words, capitalised. */
export function planName(plan: string | null | undefined): string | undefined {
  if (!plan || plan === 'unknown') return undefined
  const known = PLANS[plan] ?? (/enterprise/.test(plan) ? 'Enterprise' : /business/.test(plan) ? 'Business' : /^edu/.test(plan) ? 'Edu' : undefined)
  return known ?? plan.charAt(0).toUpperCase() + plan.slice(1).replace(/[_-]+/g, ' ')
}

/** 300 → "5-hour", 10080 → "Weekly", 1440 → "Daily". */
export function windowLabel(minutes: number | null | undefined): string {
  if (!minutes) return 'Usage'
  if (minutes === 10_080) return 'Weekly'
  if (minutes === 1440) return 'Daily'
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`
  if (minutes % 60 === 0) return `${minutes / 60}-hour`
  return `${minutes}-minute`
}

interface RawWindow {
  usedPercent?: number
  windowDurationMins?: number | null
  resetsAt?: number | null
}

/** Codex's `RateLimitSnapshot`: the shortest window first. */
export function limitsOf(raw: unknown, at = Date.now()): CodexLimits | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as { primary?: RawWindow | null; secondary?: RawWindow | null; planType?: string | null; credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null; rateLimitReachedType?: string | null }
  const windows = [r.primary, r.secondary]
    .filter((w): w is RawWindow => !!w && typeof w.usedPercent === 'number')
    .map((w) => ({ label: windowLabel(w.windowDurationMins), usedPercent: w.usedPercent as number, ...(w.windowDurationMins ? { minutes: w.windowDurationMins } : {}), ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) }))
    .sort((a, b) => (a.minutes ?? 0) - (b.minutes ?? 0))
  const c = r.credits
  return {
    plan: planName(r.planType),
    windows,
    ...(c && (c.hasCredits || c.unlimited) ? { credits: { ...(c.balance ? { balance: c.balance } : {}), ...(c.unlimited ? { unlimited: true } : {}) } } : {}),
    ...(r.rateLimitReachedType ? { reached: r.rateLimitReachedType } : {}),
    at
  }
}

/** "resets in 3 h" / "resets Wed 9:45 PM". */
export function resetWords(resetsAt: number | undefined, now = Date.now()): string {
  if (!resetsAt) return ''
  const ms = resetsAt * 1000 - now
  if (ms <= 0) return 'resets now'
  const min = Math.round(ms / 60_000)
  if (min < 60) return `resets in ${min} min`
  if (min < 24 * 60) return `resets in ${Math.round(min / 60)} h`
  return `resets ${new Date(resetsAt * 1000).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
}

/** "Weekly 3% used, resets Wed 9:45 PM" for one line of text. */
export function limitsLine(l: CodexLimits | undefined, now = Date.now()): string {
  if (!l?.windows.length) return ''
  return l.windows.map((w) => [`${w.label} ${w.usedPercent}% used`, resetWords(w.resetsAt, now)].filter(Boolean).join(', ')).join(' · ')
}

/**
 * The effort a model is told: Stitch's stops as Codex names them. Its list runs low … max (some add ultra), with no
 * "off"; Stitch's Max is its "max", else the highest it has.
 */
export function codexEffort(effort: string | undefined, listed: string[] | undefined): string | undefined {
  if (!effort) return undefined
  const has = (e: string): boolean => !listed?.length || listed.includes(e)
  if (effort === 'off') return has('none') && listed?.length ? 'none' : has('minimal') && listed?.length ? 'minimal' : 'low'
  if (effort === 'max' || effort === 'ultra') return ['max', 'xhigh', 'high'].find(has) ?? 'high'
  return has(effort) ? effort : (listed?.[listed.length - 1] ?? effort)
}
