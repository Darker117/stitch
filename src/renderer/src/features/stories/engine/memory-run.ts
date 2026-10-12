// Writing a story's memory with its model (the rules are in `memory.ts`): a few stretches of passages after each turn
// (`updateMemory`, from `turn.ts upkeep`), or the whole story at once from the Memory tab (`rememberAll`, with its
// progress in `useMemoryWork`). A new turn, or leaving the story, stops either (`turn.ts stopUpkeep`).
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { Adventure, StoryMemory } from '@shared/types'
import { withTextTurn } from '@/lib/flows'
import type { LlmChoice } from '@/lib/llm'
import { errorText } from '@/lib/api'
import { db } from '@/stores/db'
import type { HelperRun } from './ai'
import { completeJson, storyModel } from './llm'
import { actionsSig, isStale, memoryOf, nextChunk, passagesOf, readAnswer, unremembered, withWritten, WRITER_SYSTEM, writerPrompt } from './memory'
import { helperEffort } from './thinking'

/** What the Memory tab shows while the story's memory is being written. */
export interface MemoryWork {
  /** `all` = the Memory tab's Remember now; `turn` = after a turn. */
  kind: 'all' | 'turn'
  /** The passages (action indices) being remembered now. */
  from?: number
  upTo?: number
  /** Stretches written so far, and passages still waiting. */
  done: number
  left: number
}

export const useMemoryWork = create<{ work: Record<string, MemoryWork | undefined>; error: Record<string, string | undefined> }>(() => ({ work: {}, error: {} }))

function setWork(advId: string, w: MemoryWork | undefined): void {
  useMemoryWork.setState((s) => ({ work: { ...s.work, [advId]: w } }))
}

function setError(advId: string, e: string | undefined): void {
  useMemoryWork.setState((s) => ({ error: { ...s.error, [advId]: e } }))
}

/** Remember now (the whole story) in progress per story: its stop. */
const all = new Map<string, AbortController>()

export function rememberingAll(advId: string): boolean {
  return all.has(advId)
}

export function stopRemembering(advId: string): void {
  all.get(advId)?.abort()
}

/** Change a story's memory on its latest copy (never through an editor's pending changes, which a background write would race). */
export function editMemory(advId: string, fn: (m: StoryMemory, cur: Adventure) => StoryMemory): Promise<Adventure | undefined> {
  return db.update('adventures', advId, (cur) => ({ ...cur, memory: fn(memoryOf(cur), cur) }))
}

/** Forget what the story model wrote (the user's own scenes, people and goal stay) and remember the whole story again. */
export async function rebuildMemory(advId: string): Promise<void> {
  if (all.has(advId)) return
  await editMemory(advId, (m) => ({
    scenes: m.scenes.filter((s) => s.manual || s.byUser),
    relationships: m.relationships.filter((r) => r.byUser),
    ...(m.goal?.byUser ? { goal: m.goal } : {})
  }))
  await rememberAll(advId)
}

/** Scenes whose passages changed (a retry, an edit, an undo) go, so they're written again. */
async function dropStale(advId: string): Promise<void> {
  const adv = db.get('adventures', advId)
  if (!adv || !memoryOf(adv).scenes.some((s) => isStale(s, adv.actions))) return
  await db.update('adventures', advId, (cur) => ({ ...cur, memory: { ...memoryOf(cur), scenes: memoryOf(cur).scenes.filter((s) => !isStale(s, cur.actions)) } }))
}

/**
 * Write the next stretch. 'wrote' (or the passages changed while it was written: try again), 'none' = nothing to
 * write yet, 'failed' = the model gave nothing usable.
 */
async function writeOne(advId: string, firstInContext: number, llm: LlmChoice, run: HelperRun, kind: MemoryWork['kind'], done: number): Promise<'wrote' | 'none' | 'failed'> {
  await dropStale(advId)
  const adv = db.get('adventures', advId)
  if (!adv) return 'none'
  const mem = memoryOf(adv)
  const chunk = nextChunk(adv.actions, mem.scenes, firstInContext)
  if (!chunk) return 'none'
  const passages = passagesOf(adv.actions, chunk.from, chunk.upTo)
  const sig = actionsSig(adv.actions, chunk.from, chunk.upTo)
  setWork(advId, { kind, from: chunk.from, upTo: chunk.upTo, done, left: unremembered(adv.actions, mem.scenes) })
  const brief = { title: adv.title, player: adv.player.name, essentials: adv.plot.plotEssentials, memory: mem }
  const raw = await withTextTurn(llm, () => completeJson({ system: WRITER_SYSTEM, prompt: writerPrompt(brief, passages), temperature: 0.3, maxTokens: 1400, llm, ...run }), run.signal)
  const answer = readAnswer(raw)
  if (!answer) return 'failed'
  await db.update('adventures', advId, (cur) => {
    const next = withWritten(memoryOf(cur), cur.actions, chunk, sig, answer, passages, Date.now(), () => nanoid(8))
    return next ? { ...cur, memory: next } : cur
  })
  return 'wrote'
}

/**
 * After a turn: write up to `rounds` stretches. `firstInContext` = the oldest action the turn's context had
 * (passages before it are remembered right away). Never throws; 'failed' = the model gave nothing usable.
 */
export async function updateMemory(advId: string, firstInContext: number, llm: LlmChoice, run: HelperRun, rounds = 3): Promise<'wrote' | 'none' | 'failed'> {
  if (all.has(advId)) return 'none'
  let result: 'wrote' | 'none' | 'failed' = 'none'
  try {
    for (let k = 0; k < rounds && !run.signal?.aborted; k++) {
      const r = await writeOne(advId, firstInContext, llm, run, 'turn', k)
      if (r === 'none') break
      result = r
      if (r === 'failed') break
    }
  } catch (err) {
    if (!run.signal?.aborted) {
      console.warn('[stories] memory failed', err)
      result = 'failed'
    }
  } finally {
    if (useMemoryWork.getState().work[advId]?.kind === 'turn') setWork(advId, undefined)
  }
  return result
}

/** The Memory tab's Remember now: every passage not remembered yet, until done or stopped. */
export async function rememberAll(advId: string): Promise<void> {
  if (all.has(advId)) return
  const adv = db.get('adventures', advId)
  const llm = adv && storyModel(adv)
  if (!adv || !llm) {
    setError(advId, 'No story model is set up.')
    return
  }
  const stop = new AbortController()
  all.set(advId, stop)
  setError(advId, undefined)
  const run: HelperRun = { effort: helperEffort(adv.settings, 'upkeep'), signal: stop.signal }
  let done = 0
  let failed = 0
  try {
    while (!stop.signal.aborted && done < 1000) {
      const r = await writeOne(advId, Infinity, llm, run, 'all', done)
      if (r === 'none') break
      if (r === 'failed') {
        // One more go, then give up (the model may be too small for the JSON).
        if (++failed >= 2) {
          setError(advId, 'The story model didn’t give a usable memory. Try again, or a bigger model.')
          break
        }
        continue
      }
      failed = 0
      done++
    }
  } catch (err) {
    if (!stop.signal.aborted) setError(advId, errorText(err))
  } finally {
    all.delete(advId)
    setWork(advId, undefined)
  }
}
