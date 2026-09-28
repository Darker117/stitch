// Story scripts during play: the Input, Context and Output hooks for an
// adventure, persisting what scripts change (state, story cards) and the
// per-adventure script console shown in the play panel (kept across sessions).
import { useEffect } from 'react'
import { create } from 'zustand'
import type { ActionType, Adventure, StoryAction } from '@shared/types'
import { db } from '@/stores/db'
import { toast } from '@/stores/toast'
import { aidContext, fromAidContext, type ContextResult, type ScriptedInput } from '../context'
import { builtin } from './builtin'
import { replyPrefill, type ReplyPrefill } from './format'
import { brainAgent, configPlayer, firstName, INNER_SELF_ID, isInnerSelfConfig, minds, seededConfigCard, storyCharacterNames, withPlayer } from './innerself'
import { activeScriptIds, activeScripts, hasActiveScripts } from './library'
import { aidInputText, applyCardChanges, describeCardChanges, diffCards, envFor, fromAidInput, HOOK_LABEL, runHook, type HookOutcome } from './runtime'
import { prewarmSandbox } from './sandbox'
import type { AidEnv, HookName, LogLevel, ScriptLogEntry } from './types'

// ─── Console ─────────────────────────────────────────────────────────────────

const LOG_LIMIT = 200
/** Entries kept per adventure between sessions. */
const LOG_KEEP = 120
const logKey = (advId: string): string => `stitch.scriptLog.${advId}`

function loadLog(advId: string): ScriptLogEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(logKey(advId)) ?? '[]') as unknown
    return Array.isArray(v) ? (v as ScriptLogEntry[]) : []
  } catch {
    return []
  }
}

function saveLog(advId: string, list: ScriptLogEntry[]): void {
  try {
    if (!list.length) localStorage.removeItem(logKey(advId))
    else localStorage.setItem(logKey(advId), JSON.stringify(list.slice(-LOG_KEEP).map((l) => (l.message.length > 4000 ? { ...l, message: `${l.message.slice(0, 4000)}…` } : l))))
  } catch {
    /* storage full or unavailable: the console still works for this session */
  }
}

interface LogState {
  byAdventure: Record<string, ScriptLogEntry[]>
  push: (advId: string, entries: ScriptLogEntry[]) => void
  clear: (advId: string) => void
  hydrate: (advId: string) => void
}

export const useScriptLogStore = create<LogState>((set, get) => ({
  byAdventure: {},
  push: (advId, entries) =>
    set((s) => {
      if (!entries.length) return s
      const next = [...(s.byAdventure[advId] ?? loadLog(advId)), ...entries].slice(-LOG_LIMIT)
      saveLog(advId, next)
      return { byAdventure: { ...s.byAdventure, [advId]: next } }
    }),
  clear: (advId) => {
    saveLog(advId, [])
    set((s) => ({ byAdventure: { ...s.byAdventure, [advId]: [] } }))
  },
  hydrate: (advId) => {
    if (!get().byAdventure[advId]) set((s) => ({ byAdventure: { ...s.byAdventure, [advId]: loadLog(advId) } }))
  }
}))

const NONE: ScriptLogEntry[] = []
export function useScriptLog(advId: string | undefined): ScriptLogEntry[] {
  const list = useScriptLogStore((s) => (advId ? s.byAdventure[advId] : undefined))
  useEffect(() => {
    if (advId) useScriptLogStore.getState().hydrate(advId)
  }, [advId])
  return list ?? NONE
}

let seq = 0
function line(hook: HookName | 'library', level: LogLevel, message: string, script = 'Stitch', kind?: ScriptLogEntry['kind']): ScriptLogEntry {
  return { id: `${Date.now()}-${seq++}`, at: Date.now(), script, hook, level, message, kind }
}

function pushLog(advId: string, entries: ScriptLogEntry[]): void {
  useScriptLogStore.getState().push(advId, entries)
}

// ─── Persisting effects ──────────────────────────────────────────────────────

/** Save the state and story cards the scripts left behind. */
async function commit(advId: string, env: AidEnv, out: HookOutcome): Promise<void> {
  const cur = db.get('adventures', advId)
  if (!cur) return
  const stateChanged = JSON.stringify(out.state) !== JSON.stringify(env.state)
  const cards = applyCardChanges(cur.cards, env.storyCards, out.storyCards)
  if (!stateChanged && !cards) return
  await db.update('adventures', advId, (a) => ({
    ...a,
    ...(stateChanged ? { scriptState: out.state } : {}),
    ...(cards ? { cards: applyCardChanges(a.cards, env.storyCards, out.storyCards) ?? a.cards } : {}),
    updatedAt: Date.now()
  }))
}

const toasted = new Map<string, number>()

/**
 * Log the run — the scripts' own output, what they did to the story cards
 * (brains show their new thoughts), slow hooks — surface errors (the same one
 * at most once a minute), and show `state.message` like AI Dungeon does.
 */
function report(advId: string, hook: HookName, env: AidEnv, out: HookOutcome): void {
  const who = out.ran.join(', ') || 'Scripts'
  const entries = [...out.logs]
  for (const msg of describeCardChanges(diffCards(env.storyCards, out.storyCards))) entries.push(line(hook, 'info', msg, who, 'change'))
  if (out.ms > 1500) entries.push(line(hook, 'warn', `The ${HOOK_LABEL[hook]} hook took ${(out.ms / 1000).toFixed(1)} s.`, who))
  if (out.message) entries.push(line(hook, 'info', `Message: ${out.message}`, who))
  pushLog(advId, entries)
  const first = out.logs.find((l) => l.level === 'error')
  if (first) {
    const key = `${advId}|${hook}|${first.script}|${first.message}`
    if (Date.now() - (toasted.get(key) ?? 0) > 60_000) {
      toasted.set(key, Date.now())
      toast.error(`Script error · ${HOOK_LABEL[hook]}`, `${first.script}: ${first.message}`)
    }
  }
  if (out.message) toast.info(out.message)
}

/** How the last context was sent, per adventure (logged only when it changes). */
const lastMode = new Map<string, ScriptedInput['mode']>()

/** `state.memory` overrides (context / authorsNote / frontMemory) while scripts are on. */
export function scriptMemory(adv: Pick<Adventure, 'scripts' | 'scenarioId' | 'scriptState'>): { context?: string; authorsNote?: string; frontMemory?: string } | undefined {
  const m = adv.scriptState?.memory
  if (!m || typeof m !== 'object' || !hasActiveScripts(adv)) return undefined
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)
  const r = m as Record<string, unknown>
  return { context: str(r.context), authorsNote: str(r.authorsNote), frontMemory: str(r.frontMemory) }
}

async function scriptsWith(adv: Adventure, hook: HookName) {
  if (!hasActiveScripts(adv)) return []
  prewarmSandbox()
  return (await activeScripts(adv)).filter((s) => s[hook].trim())
}

/** Does a running script have code for `hook`? Synchronous, for the live display. */
export function hasScriptHook(adv: Pick<Adventure, 'scripts' | 'scenarioId'>, hook: HookName): boolean {
  return activeScriptIds(adv).some((id) => {
    const b = builtin(id)
    if (b) return b.hooks.includes(hook)
    return !!db.get('scripts', id)?.[hook]?.trim()
  })
}

/** Warm the sandbox when an adventure with scripts opens. */
export function prepareScripts(adv: Adventure | undefined): void {
  if (adv && hasActiveScripts(adv)) prewarmSandbox()
}

// ─── Inner Self ──────────────────────────────────────────────────────────────

/** Adventures already told (this session) that Inner Self has nobody to simulate. */
const idleHinted = new Set<string>()

/**
 * Inner Self only simulates characters listed in its config card and asks the
 * player's name there. Before it first runs, list the story's characters and
 * the player the way a scenario creator pre-fills them on AI Dungeon; later,
 * fill in the player's name while the card still says "Example".
 */
async function prepareInnerSelf(advId: string, adv: Adventure): Promise<Adventure> {
  if (!activeScriptIds(adv).includes(INNER_SELF_ID)) return adv
  const player = firstName(adv.player.name ?? '')
  const config = adv.cards.find(isInnerSelfConfig)
  if (config && (configPlayer(config) || !player)) return adv
  const seeded = config ? null : storyCharacterNames(adv)
  const next = await db.update('adventures', advId, (a) => {
    const cur = a.cards.find(isInnerSelfConfig)
    if (!cur) return { ...a, cards: [...a.cards, seededConfigCard(a, seeded ?? storyCharacterNames(a))], updatedAt: Date.now() }
    if (configPlayer(cur) || !player) return a
    return { ...a, cards: a.cards.map((c) => (c.id === cur.id ? { ...withPlayer(c, player), updatedAt: Date.now() } : c)), updatedAt: Date.now() }
  })
  if (seeded) {
    pushLog(advId, [
      line(
        'context',
        'info',
        seeded.length
          ? `Inner Self will give ${seeded.join(', ')} a mind (your story's characters). Change who under Scripts → Inner Self.`
          : 'Inner Self is on, but this story has no character cards yet. Add who should have a mind under Scripts → Inner Self.',
        'Inner Self',
        'hint'
      )
    ])
    idleHinted.add(advId)
  }
  return next ?? adv
}

/** After the Context hook: say so when Inner Self runs with nobody to simulate (it then does nothing, silently). */
function hintIdleInnerSelf(advId: string): void {
  const adv = db.get('adventures', advId)
  if (!adv || !activeScriptIds(adv).includes(INNER_SELF_ID) || idleHinted.has(advId)) return
  if (minds(adv.cards).length) return
  idleHinted.add(advId)
  pushLog(advId, [line('context', 'warn', 'Inner Self has no characters to give a mind, so it does nothing yet. Add them under Scripts → Inner Self (or at the bottom of the “Configure Inner Self” card’s notes).', 'Inner Self', 'hint')])
}

/** A reply format a script asked for this turn, checked when the reply comes back. */
const pendingFormat = new Map<string, { agent?: string }>()

// ─── Hooks ───────────────────────────────────────────────────────────────────

export class ScriptStopError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScriptStopError'
  }
}

export interface InputResult {
  type: ActionType
  text: string
  stop: boolean
  /** A script showed a message (state.message) this turn. */
  messaged: boolean
}

/** Input hook: runs on the player's action before it is added. Null when no script has one. */
export async function runInputScripts(advId: string, type: ActionType, text: string): Promise<InputResult | null> {
  const adv = db.get('adventures', advId)
  if (!adv) return null
  const scripts = await scriptsWith(adv, 'input')
  if (!scripts.length) return null
  const env = envFor(adv, adv.actions, aidInputText(type, text))
  const out = await runHook('input', scripts, env)
  await commit(advId, env, out)
  report(advId, 'input', env, out)
  if (out.stop) return { type, text, stop: true, messaged: !!out.message }
  return { ...fromAidInput(type, text, out.text), stop: false, messaged: !!out.message }
}

/** Model input built by the Context hook, plus the start of the reply a script asked for. */
export interface ScriptedTurn extends ScriptedInput {
  prefill?: ReplyPrefill
}

/**
 * Context hook: scripts get the context as AI Dungeon text and may rewrite
 * it. Returns the model input to send, or null when no script has a context
 * hook. Throws ScriptStopError when a script sets `stop`.
 */
export async function runContextScripts(advId: string, history: StoryAction[], ctx: ContextResult): Promise<ScriptedTurn | null> {
  let adv = db.get('adventures', advId)
  if (!adv) return null
  const scripts = await scriptsWith(adv, 'context')
  pendingFormat.delete(advId)
  if (!scripts.length) return null
  adv = await prepareInnerSelf(advId, adv)
  const aid = aidContext(ctx)
  const env = envFor(adv, history, aid.text, { maxChars: aid.maxChars, memoryLength: aid.memoryLength, contextTokens: ctx.budget })
  const out = await runHook('context', scripts, env)
  await commit(advId, env, out)
  report(advId, 'context', env, out)
  hintIdleInnerSelf(advId)
  if (out.stop) throw new ScriptStopError(out.message || 'Sorry, the AI is stumped. Edit or retry your previous action, or write something to help it along.')
  const input = fromAidContext(ctx, aid, out.text)
  if (lastMode.get(advId) !== input.mode) {
    const message = { native: 'Context unchanged — sent in the normal chat layout.', header: 'World info rewritten above Recent Story — the chat layout is kept.', raw: 'Context rewritten — sent as one AI Dungeon-style prompt.' }[input.mode]
    if (lastMode.has(advId) || input.mode !== 'native') pushLog(advId, [line('context', 'info', message, out.ran.join(', '))])
    lastMode.set(advId, input.mode)
  }
  const prefill = input.mode === 'raw' ? replyPrefill(out.text) : undefined
  if (prefill) {
    const agent = (out.state.InnerSelf as { agent?: unknown } | undefined)?.agent
    pendingFormat.set(advId, { agent: typeof agent === 'string' && agent.trim() ? agent.trim() : undefined })
  }
  return { ...input, prefill }
}

/** Output hook: runs on the model's reply before it is saved. Returns the text to keep ('' = add no passage). */
export async function runOutputScripts(advId: string, history: StoryAction[], text: string): Promise<string> {
  const asked = pendingFormat.get(advId)
  pendingFormat.delete(advId)
  const adv = db.get('adventures', advId)
  if (!adv) return text
  const scripts = await scriptsWith(adv, 'output')
  if (!scripts.length) return text
  const env = envFor(adv, history, text)
  const out = await runHook('output', scripts, env)
  await commit(advId, env, out)
  report(advId, 'output', env, out)
  const who = out.ran.join(', ')
  if (out.stop) pushLog(advId, [line('output', 'warn', 'stop is ignored in the Output hook; the reply was kept.', who)])
  if (asked && !out.errors) {
    const d = diffCards(env.storyCards, out.storyCards)
    const answered = [...d.added, ...d.changed.map((c) => c.after)].some((c) => brainAgent(c.keys))
    if (!answered) {
      const what = asked.agent ? `Inner Self asked the story model for a thought from ${asked.agent}` : 'A script asked the story model to reply in a set format'
      const used = /^[\s​-‍]*[([{]/.test(text)
      const why = used
        ? 'the thought in the reply was a repeat or a placeholder, so it was skipped'
        : 'the reply didn’t start with the requested “(key = `thought`)” block, so nothing was saved this turn. Small models often miss it — Retry, or use a larger model'
      pushLog(advId, [line('output', 'warn', `${what}, but ${why}.`, who || 'Inner Self', 'hint')])
    }
  }
  // Scripts return a zero-width space for "nothing" (AI Dungeon rejects empty output): add no passage.
  if (!out.text.replace(/[\s​-‍﻿]+/g, '')) {
    pushLog(advId, [line('output', 'info', 'The reply was replaced with nothing, so no passage was added.', who)])
    return ''
  }
  return out.text
}

/** Forget the adventure's script `state` (scripts start fresh next turn). */
export async function resetScriptState(advId: string): Promise<void> {
  await db.update('adventures', advId, (a) => ({ ...a, scriptState: {}, updatedAt: Date.now() }))
  pendingFormat.delete(advId)
  pushLog(advId, [line('library', 'info', 'Script state was reset.')])
}
