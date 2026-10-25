// Story memory, run — Hindsight's system (`@shared/hindsight`, MIT © 2025 Vectorize AI) for one story, with the
// story's own model. After a turn (`turn.ts upkeep` → `updateMemory`) and on Remember now (`rememberAll`), the
// passages played since are read into facts (retain), the facts are consolidated into observations, the standing
// answers (mental models) whose scope changed are rewritten, and new facts / observations are embedded for the
// meaning search when an embedding model is there (Settings → Stories → memory: automatic = the first local one,
// e.g. LM Studio's nomic-embed-text). A turn's context recalls from it (`recallInput` + `context.ts`); the side
// panel's Memory tab shows and edits it (`play/MemoryPanel.tsx`); Ask is reflect (`askMemory`). Each story's bank is
// its own document in the `storyMemory` collection (id = the adventure's). A new turn, or leaving the story, stops
// what runs (`turn.ts stopUpkeep`).
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { Adventure, ID } from '@shared/types'
import {
  applyConsolidation,
  applyModel,
  applyRetain,
  CONSOLIDATION_SYSTEM,
  consolidationCandidates,
  consolidationPrompt,
  dropStale,
  emptyBank,
  ensureModels,
  fromOldMemory,
  MODEL_SYSTEM,
  modelPrompt,
  modelsDue,
  nextRetain,
  packVec,
  passageSig,
  readConsolidation,
  readModel,
  readReflect,
  readRetain,
  recall,
  REFLECT_SYSTEM,
  reflectPrompt,
  RETAIN_SYSTEM,
  retainPrompt,
  syncPlayer,
  vecText,
  counts,
  type CardRef,
  type MemFact,
  type MemoryBank,
  type MemPassage
} from '@shared/hindsight'
import { errorText, invoke } from '@/lib/api'
import { withTextTurn } from '@/lib/flows'
import type { LlmChoice } from '@/lib/llm'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import type { HelperRun } from './ai'
import { completeJson, storyModel } from './llm'
import { contextLine, isAiAction } from './text'
import { helperEffort } from './thinking'

/** What the Memory tab shows while the story's memory is being written. */
export interface MemoryWork {
  /** `all` = the Memory tab's Remember now; `turn` = after a turn. */
  kind: 'all' | 'turn'
  stage: 'reading' | 'observing' | 'models' | 'embedding'
  /** The passages (action indices) being read now. */
  from?: number
  upTo?: number
  /** Stretches read so far, and passages still waiting. */
  done: number
  left: number
}

export const useMemoryWork = create<{ work: Record<string, MemoryWork | undefined>; error: Record<string, string | undefined> }>(() => ({ work: {}, error: {} }))

const setWork = (advId: string, w: MemoryWork | undefined): void => useMemoryWork.setState((s) => ({ work: { ...s.work, [advId]: w } }))
const setError = (advId: string, e: string | undefined): void => useMemoryWork.setState((s) => ({ error: { ...s.error, [advId]: e } }))

/** Remember now (the whole story) in progress per story: its stop. */
const all = new Map<string, AbortController>()
export const rememberingAll = (advId: string): boolean => all.has(advId)
export function stopRemembering(advId: string): void {
  all.get(advId)?.abort()
}

// ─── The bank ────────────────────────────────────────────────────────────────

/** The story's bank as the store has it (undefined until it's made — `loadBank`). */
export function bankOf(advId: ID): MemoryBank | undefined {
  return db.get('storyMemory', advId)
}

/** The story's bank: loaded, made the first time (from the story's old memory when it had one), its standing questions there. */
export async function loadBank(adv: Adventure): Promise<MemoryBank> {
  await loadCollection('storyMemory').catch(() => {})
  const have = bankOf(adv.id) ?? ((await invoke('db:get', 'storyMemory', adv.id).catch(() => null)) as MemoryBank | null) ?? undefined
  if (have) {
    const ready = syncPlayer(ensureModels(have, Date.now()), adv.player.name)
    if (ready !== have) await db.put('storyMemory', ready)
    return ready
  }
  const old = adv.memory
  const bank =
    old && (old.scenes.length || old.relationships.length || old.status?.text || old.goal?.text)
      ? fromOldMemory(old, adv.actions, adv.id, { playerName: adv.player.name, now: Date.now(), newId: () => nanoid(8) })
      : ensureModels(emptyBank(adv.id, Date.now()), Date.now())
  await db.put('storyMemory', bank)
  return bank
}

/** Change a story's bank on its latest copy (background writes and the panel's edits never race each other). */
export async function editBank(advId: ID, fn: (b: MemoryBank) => MemoryBank): Promise<MemoryBank | undefined> {
  if (!bankOf(advId)) {
    const adv = db.get('adventures', advId)
    if (!adv) return undefined
    await loadBank(adv)
  }
  return db.update('storyMemory', advId, (b) => ({ ...fn(b), updatedAt: Date.now() }))
}

const cardsOf = (adv: Adventure): CardRef[] => adv.cards.map((c) => ({ id: c.id, title: c.name, keys: (c.triggers ?? '').split(',').map((k) => k.trim()).filter(Boolean), type: c.customType || c.type }))

function passagesOf(adv: Adventure, from: number, upTo: number): MemPassage[] {
  const out: MemPassage[] = []
  for (let i = from; i <= upTo; i++) {
    const a = adv.actions[i]
    if (!a || !counts(a)) continue
    const t = isAiAction(a) ? a.text.trim() : contextLine(a)
    out.push({ index: i, actionId: a.id, sig: passageSig(a), text: t.length > 2600 ? `${t.slice(0, 2600)}…` : t, ...(isAiAction(a) ? {} : { player: true }) })
  }
  return out
}

// ─── Embeddings ──────────────────────────────────────────────────────────────

let embedCache: { at: number; pick: { connectorId: string; model: string } | null } | null = null

/** The embedding model the meaning search uses now: the one picked in Settings, else the first local one (null = none / off). */
export async function embedChoice(): Promise<{ connectorId: string; model: string } | null> {
  const s = useSettings.getState().settings?.stories?.memoryEmbed
  if (s === null) return null
  if (s) return s
  if (embedCache && Date.now() - embedCache.at < 10 * 60_000) return embedCache.pick
  const list = await invoke('llm:embedModels').catch(() => [])
  const local = list.find((m) => m.local)
  const pick = local ? { connectorId: local.connectorId, model: local.model } : null
  embedCache = { at: Date.now(), pick }
  return pick
}

async function embed(pick: { connectorId: string; model: string }, texts: string[], signal?: AbortSignal): Promise<number[][] | null> {
  const out: number[][] = []
  for (let i = 0; i < texts.length; i += 32) {
    if (signal?.aborted) return null
    const r = await invoke('llm:embed', { ...pick, input: texts.slice(i, i + 32).map((t) => t.slice(0, 2000)) })
    out.push(...r.vectors)
  }
  return out
}

/** Embed what has no vector yet (or everything, when the model changed) — facts and observations. Never throws. */
async function embedMissing(advId: ID, signal?: AbortSignal): Promise<void> {
  try {
    const pick = await embedChoice()
    if (!pick) return
    const bank = bankOf(advId)
    if (!bank) return
    const same = bank.embed && bank.embed.connectorId === pick.connectorId && bank.embed.model === pick.model
    const facts = bank.facts.filter((f) => !same || !f.vec)
    const obs = bank.observations.filter((o) => !same || !o.vec)
    if (!facts.length && !obs.length) return
    const vecs = await embed(pick, [...facts.map(vecText), ...obs.map(vecText)], signal)
    if (!vecs || signal?.aborted) return
    const dims = vecs[0]?.length ?? 0
    const fv = new Map(facts.map((f, i) => [f.id, packVec(vecs[i])]))
    const ov = new Map(obs.map((o, i) => [o.id, packVec(vecs[facts.length + i])]))
    await editBank(advId, (b) => {
      // A model change: every old vector is dropped (vectors only compare within one model).
      const fresh = b.embed && b.embed.connectorId === pick.connectorId && b.embed.model === pick.model
      return {
        ...b,
        embed: { ...pick, dims },
        facts: b.facts.map((f) => (fv.has(f.id) ? { ...f, vec: fv.get(f.id) } : fresh ? f : { ...f, vec: undefined })),
        observations: b.observations.map((o) => (ov.has(o.id) ? { ...o, vec: ov.get(o.id) } : fresh ? o : { ...o, vec: undefined }))
      }
    })
  } catch (err) {
    console.warn('[memory] embedding failed', errorText(err))
  }
}

/** What a turn's context recalls with: the bank, and the moment's embedding when there's an embedding model. */
export async function recallInput(adv: Adventure, query: string): Promise<{ bank?: MemoryBank; vector?: number[] }> {
  if (!adv.settings.memoryBank) return {}
  const stored = bankOf(adv.id) ?? (await loadBank(adv).catch(() => undefined))
  // Never what it read from passages since undone, retried or edited, and the player by the name they have now (the
  // stored bank catches up at the next upkeep).
  const bank = stored && syncPlayer(dropStale(stored, adv.actions), adv.player.name)
  if (!bank || (!bank.facts.length && !bank.models.some((m) => m.answer))) return { bank }
  try {
    const pick = await embedChoice()
    if (!pick || !bank.embed || bank.embed.model !== pick.model || bank.embed.connectorId !== pick.connectorId) return { bank }
    const v = await embed(pick, [query.slice(-2000)])
    return { bank, vector: v?.[0] }
  } catch {
    return { bank }
  }
}

// ─── Retain → consolidate → models ───────────────────────────────────────────

/** Read the next stretch into facts. 'wrote', 'none' = nothing to read yet, 'failed' = the model gave nothing usable. */
async function retainOne(advId: ID, firstInContext: number, llm: LlmChoice, run: HelperRun, kind: MemoryWork['kind'], done: number): Promise<'wrote' | 'none' | 'failed'> {
  const adv = db.get('adventures', advId)
  if (!adv) return 'none'
  let bank = bankOf(advId) ?? (await loadBank(adv))
  const fresh = dropStale(bank, adv.actions)
  if (fresh !== bank) bank = (await editBank(advId, (b) => dropStale(b, adv.actions))) ?? fresh
  const chunk = nextRetain(bank, adv.actions, firstInContext)
  if (!chunk) return 'none'
  const passages = passagesOf(adv, chunk.from, chunk.upTo)
  if (!passages.length) return 'none'
  const left = adv.actions.filter((a, i) => counts(a) && i < adv.actions.length - 3 && bank.retained[a.id] !== passageSig(a)).length
  setWork(advId, { kind, stage: 'reading', from: chunk.from, upTo: chunk.upTo, done, left })
  const known = bank.entities.map((e) => e.name)
  const lastWhen = [...bank.facts].reverse().find((f) => f.when)?.when
  const brief = { title: adv.title, player: adv.player.name, premise: adv.plot.plotEssentials, mission: bank.mission, known, lastWhen }
  const raw = await withTextTurn(llm, () => completeJson({ system: RETAIN_SYSTEM, prompt: retainPrompt(brief, passages), temperature: 0.2, maxTokens: 2200, llm, ...run }), run.signal)
  const facts = readRetain(raw)
  if (!facts) return 'failed'
  const cur = db.get('adventures', advId)
  // The passages changed while they were read (a retry): read them again next time.
  if (!cur || passages.some((p) => passageSig(cur.actions[p.index] ?? { id: '', text: '' }) !== p.sig)) return 'wrote'
  await editBank(advId, (b) => applyRetain(b, passages, facts, { playerName: cur.player.name, cards: cardsOf(cur), now: Date.now(), newId: () => nanoid(8) }).bank)
  return 'wrote'
}

/** Consolidate pending facts into observations, a batch at a time. */
async function consolidate(advId: ID, llm: LlmChoice, run: HelperRun, kind: MemoryWork['kind']): Promise<void> {
  for (let round = 0; round < 8 && !run.signal?.aborted; round++) {
    const bank = bankOf(advId)
    if (!bank?.pending.length) return
    const batchIds = bank.pending.slice(0, 12)
    const batch = batchIds.map((id) => bank.facts.find((f) => f.id === id)).filter((f): f is MemFact => !!f)
    if (!batch.length) {
      await editBank(advId, (b) => ({ ...b, pending: b.pending.filter((id) => !batchIds.includes(id)) }))
      continue
    }
    setWork(advId, { ...(useMemoryWork.getState().work[advId] ?? { kind, done: 0, left: 0 }), stage: 'observing' })
    const existing = consolidationCandidates(bank, batch)
    const raw = await withTextTurn(llm, () => completeJson({ system: CONSOLIDATION_SYSTEM, prompt: consolidationPrompt(bank.mission, batch, existing, bank), temperature: 0.2, maxTokens: 2400, llm, ...run }), run.signal)
    if (run.signal?.aborted) return
    const result = readConsolidation(raw, new Set(batch.map((f) => f.id)), new Set(existing.map((o) => o.id)))
    // Nothing usable: these facts stay facts (recall still finds them) and the next batch goes on.
    await editBank(advId, (b) => (result ? applyConsolidation(b, result, batchIds, Date.now(), () => nanoid(8)) : { ...b, pending: b.pending.filter((id) => !batchIds.includes(id)) }))
  }
}

/** Rewrite the standing answers whose scope changed (each from what recall finds for its question + what's new). */
async function refreshModels(advId: ID, llm: LlmChoice, run: HelperRun, kind: MemoryWork['kind']): Promise<void> {
  const adv = db.get('adventures', advId)
  const bank = bankOf(advId)
  if (!adv || !bank) return
  for (const m of modelsDue(bank)) {
    if (run.signal?.aborted) return
    setWork(advId, { ...(useMemoryWork.getState().work[advId] ?? { kind, done: 0, left: 0 }), stage: 'models' })
    const latest = bankOf(advId) ?? bank
    const found = recall(latest, { text: `${m.question} ${m.answer}`, now: adv.actions.length, budget: 1400, playerName: adv.player.name })
    const raw = await withTextTurn(llm, () => completeJson({ system: MODEL_SYSTEM, prompt: modelPrompt(m, latest, { player: adv.player.name, title: adv.title }, found), temperature: 0.3, maxTokens: m.builtin === 'world' || m.builtin === 'people' ? 1100 : 600, llm, ...run }), run.signal)
    if (run.signal?.aborted) return
    const r = readModel(raw)
    if (!r) continue
    await editBank(advId, (b) => applyModel(b, m.id, r.changed ? r.answer : null, found.map((x) => x.id), Date.now()))
  }
}

/**
 * After a turn: read up to `rounds` stretches, consolidate what's new, rewrite the standing answers that are due and
 * embed the new things. `firstInContext` = the oldest passage the turn's context had. Never throws.
 */
export async function updateMemory(advId: ID, firstInContext: number, llm: LlmChoice, run: HelperRun, rounds = 2): Promise<'wrote' | 'none' | 'failed'> {
  if (all.has(advId)) return 'none'
  let result: 'wrote' | 'none' | 'failed' = 'none'
  try {
    for (let k = 0; k < rounds && !run.signal?.aborted; k++) {
      const r = await retainOne(advId, firstInContext, llm, run, 'turn', k)
      if (r === 'none') break
      result = r
      if (r === 'failed') break
    }
    if (run.signal?.aborted) return result
    await consolidate(advId, llm, run, 'turn')
    if (run.signal?.aborted) return result
    await refreshModels(advId, llm, run, 'turn')
    if (run.signal?.aborted) return result
    setWork(advId, { ...(useMemoryWork.getState().work[advId] ?? { kind: 'turn', done: 0, left: 0 }), stage: 'embedding' })
    await embedMissing(advId, run.signal)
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

/** The Memory tab's Remember now: every passage not read yet, then observations, standing answers and vectors. */
export async function rememberAll(advId: ID): Promise<void> {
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
    await loadBank(adv)
    while (!stop.signal.aborted && done < 1000) {
      const r = await retainOne(advId, Infinity, llm, run, 'all', done)
      if (r === 'none') break
      if (r === 'failed') {
        if (++failed >= 2) {
          setError(advId, 'The story model didn’t give usable facts. Try again, or a bigger model.')
          break
        }
        continue
      }
      failed = 0
      done++
      // Consolidate as it goes, so observations grow with the story.
      if (done % 3 === 0) await consolidate(advId, llm, run, 'all')
    }
    if (!stop.signal.aborted) await consolidate(advId, llm, run, 'all')
    if (!stop.signal.aborted) await refreshModels(advId, llm, run, 'all')
    if (!stop.signal.aborted) {
      setWork(advId, { kind: 'all', stage: 'embedding', done, left: 0 })
      await embedMissing(advId, stop.signal)
    }
  } catch (err) {
    if (!stop.signal.aborted) setError(advId, errorText(err))
  } finally {
    all.delete(advId)
    setWork(advId, undefined)
  }
}

/** Forget what the story model wrote (the user's own facts, observations and answers stay) and read the whole story again. */
export async function rebuildMemory(advId: ID): Promise<void> {
  if (all.has(advId)) return
  await editBank(advId, (b) => {
    const facts = b.facts.filter((f) => f.byUser)
    const keep = new Set(facts.map((f) => f.id))
    return {
      ...b,
      facts,
      observations: b.observations.filter((o) => o.byUser).map((o) => ({ ...o, facts: o.facts.filter((id) => keep.has(id)) })),
      models: b.models.map((m) => (m.byUser ? m : { ...m, answer: '', sources: [], refreshedAt: 0, seen: 0 })),
      entities: b.entities.filter((e) => e.id === 'player' || facts.some((f) => f.entities.includes(e.id))),
      retained: {},
      pending: []
    }
  })
  await rememberAll(advId)
}

/** Rewrite one standing answer now (the Memory tab's "Rewrite from the memory now"). */
export async function refreshModel(advId: ID, modelId: string): Promise<void> {
  const adv = db.get('adventures', advId)
  const llm = adv && storyModel(adv)
  if (!adv || !llm) throw new Error('No story model is set up.')
  const bank = bankOf(advId) ?? (await loadBank(adv))
  const m = bank.models.find((x) => x.id === modelId)
  if (!m) return
  const found = recall(bank, { text: `${m.question} ${m.answer}`, now: adv.actions.length, budget: 1600, playerName: adv.player.name })
  const raw = await completeJson({ system: MODEL_SYSTEM, prompt: modelPrompt({ ...m, seen: 0 }, bank, { player: adv.player.name, title: adv.title }, found), temperature: 0.3, maxTokens: 1100, llm, effort: helperEffort(adv.settings, 'upkeep') })
  const r = readModel(raw)
  if (!r) throw new Error('The story model didn’t answer.')
  await editBank(advId, (b) => applyModel(b, modelId, r.changed ? r.answer : null, found.map((x) => x.id), Date.now()))
}

// ─── Reflect ─────────────────────────────────────────────────────────────────

/** Ask the memory a question: an answer from all of it (standing answers, observations, facts), with what it cites. */
export async function askMemory(advId: ID, question: string, signal?: AbortSignal): Promise<{ answer: string; cites: string[] }> {
  const adv = db.get('adventures', advId)
  const llm = adv && storyModel(adv)
  if (!adv || !llm) throw new Error('No story model is set up.')
  const bank = bankOf(advId) ?? (await loadBank(adv))
  let vector: number[] | undefined
  const pick = await embedChoice().catch(() => null)
  if (pick && bank.embed?.model === pick.model) vector = (await embed(pick, [question]).catch(() => null))?.[0]
  const found = recall(bank, { text: question, vector, now: adv.actions.length, budget: 2200, playerName: adv.player.name })
  const raw = await completeJson({ system: REFLECT_SYSTEM, prompt: reflectPrompt(question, bank, found, { player: adv.player.name, title: adv.title }), temperature: 0.3, maxTokens: 900, llm, effort: helperEffort(adv.settings, 'upkeep'), signal })
  const valid = new Set([...bank.facts.map((f) => f.id), ...bank.observations.map((o) => o.id), ...bank.models.map((m) => m.id)])
  const r = readReflect(raw, valid)
  if (!r) throw new Error('The story model didn’t answer.')
  return r
}
