// Small shared pieces for app tools: argument coercion, results, characters by name, render waiting.
import { autoApproves, type ActionRisk, type ApprovalMode } from '@shared/approvals'
import type { FlowNeeds } from '@shared/flows'
import type { AppToolResult } from '@shared/agents'
import type { Asset, Character, GenJob, ID } from '@shared/types'
import { PROFILE_CHARACTER_ID } from '@shared/profile'
import { errorText } from '@/lib/api'
import { passthroughRun, startFlow, type FlowRun } from '@/lib/flows'
import { defaultLlm } from '@/lib/llm'
import { db } from '@/stores/db'
import { waitForChain } from '@/stores/gen'
import { assetDescription } from '@/lib/asset-describe'
import type { AppToolContext } from './types'

// ─── arguments ───────────────────────────────────────────────────────────────

export const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v))
export const num = (v: unknown, min: number, max: number, dflt: number): number => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt
}
export const bool = (v: unknown, dflt = false): boolean => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : dflt)
export const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : typeof v === 'string' && v.trim() ? v.split(',').map((s) => s.trim()).filter(Boolean) : [])

/**
 * May a yes-first action go ahead? The user said yes (`confirm: true`), or the chat's approval mode lets an action
 * of this risk through (`@shared/approvals`: "Approve for me" = routine ones, "Full access" = all).
 */
export function confirmed(args: Record<string, unknown>, ctx: { approvals?: ApprovalMode }, risk: ActionRisk = 'unsafe'): boolean {
  return args.confirm === true || autoApproves(ctx.approvals, risk)
}

// ─── results ─────────────────────────────────────────────────────────────────

/** A successful result: the model reads `data` as JSON. */
export function ok(data: Record<string, unknown>, extra: Omit<AppToolResult, 'text'> = {}): AppToolResult {
  return { text: JSON.stringify({ ok: true, ...data }), ...extra }
}

/** A failed call the model can recover from (explain what's missing / what to do instead). */
export function fail(error: string, extra: Record<string, unknown> = {}): AppToolResult {
  return { text: JSON.stringify({ ok: false, error, ...extra }), isError: true }
}

export function failed(err: unknown): AppToolResult {
  return fail(errorText(err))
}

/** A short line about a library item, for results. */
export function assetInfo(id: ID): Record<string, unknown> {
  const a = db.get('assets', id)
  if (!a) return { id }
  const description = assetDescription(a)
  return {
    id,
    kind: a.kind,
    name: a.name || undefined,
    ...(a.width ? { size: `${a.width}×${a.height}` } : {}),
    ...(a.duration ? { seconds: Math.round(a.duration * 10) / 10 } : {}),
    // what it shows, who is in it, what it's from — for models that can't see it
    ...(description ? { description } : {})
  }
}

// ─── lookups ─────────────────────────────────────────────────────────────────

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A record by its id exactly as given (ids are mixed case), else by name: the same name, a name that contains what was
 * given, then a name of 3+ letters that appears as whole words in it ("Nova's cousin" → Nova) — never a short name
 * found inside an id or another word.
 */
export function lookup<T extends { id: string }>(all: T[], ref: unknown, nameOf: (x: T) => string): T | undefined {
  const raw = str(ref).trim()
  if (!raw) return undefined
  const byId = all.find((x) => x.id === raw)
  if (byId) return byId
  const n = raw.toLowerCase()
  const named = all.map((x) => ({ x, name: nameOf(x).toLowerCase().trim() })).filter((e) => e.name)
  return (
    named.find((e) => e.name === n)?.x ??
    named.find((e) => e.name.includes(n))?.x ??
    named.find((e) => e.name.length >= 3 && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(e.name)}($|[^\\p{L}\\p{N}])`, 'u').test(n))?.x
  )
}

/** Words for the user themself: their profile character (`@shared/profile`). */
const ME = /^(me|myself|i|the user|user|my profile|profile|persona|my character|yourself)$/i

/** Saved characters by (fuzzy) name or id — "me" / "myself" / "the user" = the user's own profile character. */
export function findCharacters(names: unknown): Character[] {
  const all = db.all('characters')
  const me = all.find((c) => c.id === PROFILE_CHARACTER_ID)
  return list(names)
    .map((n) => (me && ME.test(str(n).trim()) ? me : lookup(all, n, (c) => c.name)))
    .filter((c, i, arr): c is Character => !!c && arr.indexOf(c) === i)
}

export function findCharacter(name: unknown): Character | undefined {
  return findCharacters([name])[0]
}

export function asset(id: unknown): Asset | undefined {
  return typeof id === 'string' && id ? db.get('assets', id) : undefined
}

// ─── renders ─────────────────────────────────────────────────────────────────

/** Where this call's renders attach. */
export function originOf(ctx: AppToolContext): Asset['origin'] | undefined {
  return ctx.origin ?? (ctx.chatId ? { type: 'chat', id: ctx.chatId } : undefined)
}

/**
 * The automation plan for a render from a tool (`lib/flows.ts`): the model goes where it fits next to the
 * conversation's own text model, which stays loaded. No dialogs; falls through when there's no plan.
 */
export function toolFlow(ctx: AppToolContext, needs: FlowNeeds, prompt: string, label = 'Agent'): Promise<FlowRun> {
  const llm = ctx.llm ?? defaultLlm()
  return startFlow(
    { kind: 'chat-tool', label, prompt, needs: { ...(llm ? { text: { purpose: 'creative' as const, llm, keep: true, optional: true } } : {}), ...needs } },
    { background: true }
  ).catch(() => passthroughRun())
}

/** Renders a call started: report them for the tool card, then (unless `wait` is false) wait for the results. */
export async function followJobs(jobs: GenJob[], ctx: AppToolContext, opts: { wait: boolean; started?: ID[] }): Promise<{ jobIds: ID[]; assets: ID[]; errors: string[]; waiting: boolean }> {
  const jobIds = [...(opts.started ?? []), ...jobs.map((j) => j.id)]
  ctx.onJobs?.(jobIds)
  if (!opts.wait) return { jobIds, assets: [], errors: [], waiting: true }
  const done = await Promise.all(jobs.map((j) => waitForChain(j.id)))
  return {
    jobIds,
    assets: done.flatMap((d) => (d.status === 'done' ? d.outputs : [])),
    errors: done.filter((d) => d.status === 'error' || d.status === 'canceled').map((d) => d.error ?? d.status),
    waiting: false
  }
}

/** Whether a render tool should wait for its results: asked explicitly, else not in spoken conversations. */
export function shouldWait(args: Record<string, unknown>, ctx: AppToolContext): boolean {
  return bool(args.wait, !ctx.voice)
}

/** The standard result of a render tool. */
export function renderResult(r: { jobIds: ID[]; assets: ID[]; errors: string[]; waiting: boolean }, extra: Record<string, unknown> = {}): AppToolResult {
  if (r.waiting) return ok({ status: 'rendering', jobs: r.jobIds, note: 'Started. It shows up in the chat when it’s done; call wait_for_jobs with these ids if you need the result.', ...extra }, { jobIds: r.jobIds })
  if (!r.assets.length) return { ...fail(r.errors[0] ?? 'Nothing was made', { jobs: r.jobIds }), jobIds: r.jobIds }
  return ok({ assets: r.assets.map(assetInfo), errors: r.errors.length ? r.errors : undefined, ...extra }, { jobIds: r.jobIds, assets: r.assets })
}

/** The wait-parameter schema every render tool shares. */
export const WAIT_PARAM = {
  wait: { type: 'boolean', description: 'Wait for the result before answering (default: yes in text chats, no in voice chats). Waiting is needed to reuse the result in a next step.' }
} as const
