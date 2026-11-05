// Self tests for story scripts: the bundled AI Dungeon scripts (Inner Self,
// Auto-Cards) played through the real runtime, sandbox and turn plumbing with
// a mocked story model. Run by `node scripts/test-story-scripts.mjs`, which
// stubs the store, toasts and model transport. Not imported by the app.
import { INFO_ROOM } from '@shared/story-text'
import { nanoid } from 'nanoid'
import type { LlmRequest } from '@shared/ipc'
import type { ActionType, Adventure, LlmKind, LlmModelInfo, StoryAction, StoryCard, StoryScript } from '@shared/types'
import { db } from '@/stores/db'
import { buildContext, cardMatches } from '../context'
import { defaultSettings, emptyPlot, newCard } from '../defaults'
import { runTurn } from '../turn'
import { applyPrefill, hideLeadingBlock, replyPrefill } from './format'
import { brainAgent, brainThoughts, configAgents, configPlayer, isInnerSelfConfig } from './innerself'
import { loadScript } from './library'
import { runInputScripts, runOutputScripts, useScriptLogStore } from './play'
import { envFor, runHook } from './runtime'
import { releaseSandbox } from './sandbox'

type Model = (req: LlmRequest) => string | Promise<string>
const g = globalThis as unknown as { __stitchMockModel?: Model; __stitchToasts?: { level: string; title: string; detail?: string }[] }

export interface SelfTestResult {
  name: string
  ok: boolean
  details: string[]
  error?: string
  ms?: number
}

interface Ctx {
  details: string[]
  check: (ok: boolean, what: string) => void
  note: (s: string) => void
  print: (s: string) => void
  verbose: boolean
}

const INNER = 'builtin:inner-self'
const AUTO = 'builtin:auto-cards'

// ─── Turn simulation (usePlay.submit / generate without React) ──────────────

function act(type: StoryAction['type'], text: string): StoryAction {
  return { id: nanoid(10), type, text, createdAt: Date.now() }
}

/** The mock model's connector: `kind` decides whether replies can be prefilled; `model` what the server says of the model (thinking). */
async function useBackend(kind: LlmKind, model: Partial<LlmModelInfo> = {}): Promise<void> {
  await db.put('connectors', { id: 'mock', name: 'Mock', category: 'llm', kind, baseUrl: 'http://mock', hasKey: false, enabled: true, createdAt: 0, models: [{ ...model, id: 'mock-model' }] })
}

export async function makeAdventure(scripts: string[], partial: Partial<Adventure> = {}): Promise<Adventure> {
  const now = Date.now()
  const adv: Adventure = {
    id: nanoid(10),
    title: 'Script test',
    description: '',
    tags: [],
    createdAt: now,
    updatedAt: now,
    lastPlayedAt: now,
    plot: emptyPlot({ plotEssentials: 'You are Mara, a courier in the rain-soaked canal city of Vell. Iris runs the Brass Lantern tavern and knows everyone’s secrets.' }),
    cards: [
      newCard({ type: 'character', name: 'Iris Vane', triggers: 'Iris, barkeep', entry: 'Iris is the sharp-eyed owner of the Brass Lantern. She trades in rumours and owes the Harbour Guild money.' }),
      newCard({ type: 'character', name: 'Tomas', triggers: 'Tomas, cook', entry: 'Tomas is the tavern’s jumpy young cook.' }),
      newCard({ type: 'location', name: 'Brass Lantern', triggers: 'tavern', entry: 'A cramped tavern by the canal.' })
    ],
    actions: [act('start', 'Rain hammers the tin roofs of Vell. You duck into the Brass Lantern, where Iris is polishing glasses behind the bar.')],
    redo: [],
    memories: [],
    player: { name: 'Mara', choices: {} },
    settings: { ...defaultSettings(), memoryBank: false, autoSummarize: false, contextLength: 8192, responseLength: 250 },
    scripts: scripts.map((scriptId) => ({ scriptId, enabled: true })),
    scriptState: {},
    ...partial
  }
  await db.put('adventures', adv)
  return adv
}

export interface TurnResult {
  sent?: LlmRequest
  raw?: string
  /** What the live display showed last while streaming. */
  shown: string
  kept: string
  stopped?: boolean
}

/** One turn the way the play screen runs it: Input hook → add action → Context hook → model → Output hook → save. */
export async function playTurn(advId: string, type: ActionType | null, text: string, model: Model, opts: { retry?: boolean } = {}): Promise<TurnResult> {
  if (type && text.trim()) {
    const res = await runInputScripts(advId, type, text)
    if (res?.stop) return { kept: '', shown: '', stopped: true }
    const body = res?.text ?? text
    if (body.trim()) await db.update('adventures', advId, (a) => ({ ...a, actions: [...a.actions, act(res?.type ?? type, body)] }))
  }
  const adv = db.get('adventures', advId)!
  const last = adv.actions[adv.actions.length - 1]
  const retryId = opts.retry && last?.type === 'continue' ? last.id : undefined
  const history = retryId ? adv.actions.slice(0, -1) : adv.actions
  let sent: LlmRequest | undefined
  let raw = ''
  let shown = ''
  g.__stitchMockModel = async (req) => {
    sent = req
    raw = await model(req)
    return raw
  }
  let reply: string
  try {
    reply = (await runTurn(adv, history, (t) => (shown = t)).done).text
  } catch (err) {
    if (err instanceof Error && err.name === 'ScriptStopError') return { sent, raw, shown, kept: '', stopped: true }
    throw err
  }
  const kept = (await runOutputScripts(advId, history, reply)).trim()
  if (kept) {
    await db.update('adventures', advId, (a) =>
      retryId ? { ...a, actions: a.actions.map((x) => (x.id === retryId ? { ...x, text: kept } : x)) } : { ...a, actions: [...a.actions, act('continue', kept)] }
    )
  }
  return { sent, raw, shown, kept }
}

/** The whole prompt the model got, as one string. */
export function promptOf(req: LlmRequest | undefined): string {
  if (!req) return ''
  return [req.system ?? '', ...req.messages.map((m) => m.content)].join('\n\n')
}

const adv = (id: string): Adventure => db.get('adventures', id)!
const brainOf = (a: Adventure, name: string): StoryCard | undefined => a.cards.find((c) => brainAgent(c.triggers) === name)
const consoleOf = (id: string) => useScriptLogStore.getState().byAdventure[id] ?? []

function noteConsole(t: Ctx, id: string, levels = ['error', 'warn']): void {
  for (const l of consoleOf(id).filter((x) => levels.includes(x.level))) t.note(`console ${l.level}: [${l.hook}] ${l.message.slice(0, 200)}`)
}

/** Make every turn a thought turn (Inner Self rolls 30–60% otherwise), as a player could in its config card. */
async function alwaysThink(id: string): Promise<void> {
  await db.update('adventures', id, (a) => ({
    ...a,
    cards: a.cards.map((c) =>
      isInnerSelfConfig(c)
        ? { ...c, entry: c.entry.replace(/(Thought formation chance per turn:\s*)\d+%?/i, '$1100%').replace(/(Half thought chance for Do\/Say\/Story:\s*)\w+/i, '$1false') }
        : c
    )
  }))
}

// ─── Inner Self ──────────────────────────────────────────────────────────────

const PROSE = 'Iris sets the glass down and leans across the bar. “Couriers who ask too many questions end up in the canal,” she says, but her eyes soften. The rain drums harder on the shutters.'

/** A story model that answers Inner Self's thought tasks. `comply: false` ignores the format like small chat models do. */
function innerSelfModel(thoughts: string[], opts: { comply?: boolean } = {}): Model {
  let n = 0
  return (req) => {
    const p = promptOf(req)
    const last = req.messages[req.messages.length - 1]
    const prefilled = last?.role === 'assistant' ? last.content : ''
    if (!/STRICT OUTPUT FORMAT/.test(p) || opts.comply === false) return prefilled ? `${prefilled === '(' ? 'the rain) ' : ''}${PROSE}` : PROSE
    const reply = `${thoughts[n++ % thoughts.length]} ${PROSE}`
    // A backend that honours the prefill returns only the continuation.
    return prefilled && reply.startsWith(prefilled) ? reply.slice(prefilled.length) : reply
  }
}

const THOUGHTS = [
  '(mara_seems_honest = `I think Mara is honest, but I will test her before trusting her with the Guild debt.`)',
  '(guild_debt_plan = `I will ask Mara to carry a letter to the Harbour Guild so I can pay off my debt quietly.`)',
  '(ilse_last_seen = `I saw Ilse by the canal gate and I must decide whether telling Mara puts me in danger.`)'
]

async function innerSelfBrains(t: Ctx): Promise<void> {
  await useBackend('lmstudio')
  const a0 = await makeAdventure([INNER])
  const model = innerSelfModel(THOUGHTS)
  await playTurn(a0.id, 'do', 'shake the rain off your coat', model)
  const config = adv(a0.id).cards.find(isInnerSelfConfig)
  t.check(!!config, 'The first turn sets up the "Configure Inner Self" card')
  if (!config) return
  t.check(configAgents(config).join(',') === 'Iris,Tomas', `Its character list is seeded from the character cards (${configAgents(config).join(', ')})`)
  t.check(configPlayer(config) === 'Mara', `…and the player's name (${configPlayer(config) || 'unset'})`)
  t.check(/Enable Inner Self: true/.test(config.entry) && /Thought formation chance/.test(config.entry), 'Inner Self adopted the seeded card (its full settings are back)')
  await alwaysThink(a0.id)
  let prompts = ''
  for (let i = 0; i < 3; i++) {
    const r = await playTurn(a0.id, 'say', i === 1 ? 'Iris, what do you owe the Guild?' : 'Iris, have you seen my sister?', model)
    const p = promptOf(r.sent)
    prompts += p
    const prefilled = r.sent?.messages[r.sent.messages.length - 1]
    t.check(/STRICT OUTPUT FORMAT/.test(p), `turn ${i + 2}: Inner Self asked for one of Iris' thoughts`)
    t.check(prefilled?.role === 'assistant' && prefilled.content === '(', `turn ${i + 2}: the reply was started with "(" for the model`)
    t.check(!r.kept.includes('`') && !/\(\s*\w+\s*=/.test(r.kept) && r.kept.includes('Iris sets the glass down'), `turn ${i + 2}: the passage keeps the story and none of the thought block`)
    t.check(!r.shown.includes('`') && !r.shown.startsWith('('), `turn ${i + 2}: the live display hid the thought block`)
    if (t.verbose) t.print(`--- turn ${i + 2} raw ---\n${r.raw}\n--- kept ---\n${r.kept}`)
  }
  const cur = adv(a0.id)
  const brain = brainOf(cur, 'Iris')
  const thoughts = brain ? brainThoughts(brain.notes) : []
  t.note(`Iris' brain notes:\n${brain?.notes ?? '(none)'}`)
  t.note(`Iris' brain entry:\n${brain?.entry.slice(0, 600) ?? '(none)'}`)
  t.check(thoughts.length === 3, `Iris' brain card holds 3 thoughts (${thoughts.map((x) => x.key).join(', ')})`)
  t.check(/Iris' brain and inner self/.test(prompts), 'Her brain is shown to the model on later turns')
  t.check(!!brain?.fromScript && !cardMatches(brain, 'Iris smiles.'), 'The brain card is keys-only: “Iris” in the story does not pull it into World Lore')
  const ctx = buildContext({ plot: cur.plot, cards: cur.cards, memories: [], actions: cur.actions, settings: cur.settings, player: cur.player })
  t.check(!ctx.system.includes('// operation') && !ctx.system.includes('// initialized'), 'Its operation log never reaches the model as a story card')
  const log = consoleOf(a0.id)
  t.check(log.some((l) => l.kind === 'hint' && /give Iris, Tomas a mind/.test(l.message)), 'The console says who got a mind')
  t.check(log.some((l) => l.kind === 'change' && /Iris’s mind \(\d thoughts?\): \+ mara_seems_honest/.test(l.message)), 'The console shows each new thought')
  noteConsole(t, a0.id)
}

async function innerSelfRetry(t: Ctx): Promise<void> {
  await useBackend('lmstudio')
  const a0 = await makeAdventure([INNER])
  const model = innerSelfModel(THOUGHTS)
  await playTurn(a0.id, 'do', 'wave to Iris', model)
  await alwaysThink(a0.id)
  await playTurn(a0.id, 'say', 'Iris, have you seen my sister?', model)
  const before = brainOf(adv(a0.id), 'Iris')?.notes ?? ''
  t.check(brainThoughts(before).length >= 1, 'A thought was stored')
  const r = await playTurn(a0.id, null, '', model, { retry: true })
  t.check(!/STRICT OUTPUT FORMAT/.test(promptOf(r.sent)), 'Retry does not ask for a new thought (same history)')
  t.check((brainOf(adv(a0.id), 'Iris')?.notes ?? '') === before, 'Retry leaves the brain unchanged')
  t.check(/Iris' brain and inner self/.test(promptOf(r.sent)), 'Retry still shows her brain to the model')
}

async function innerSelfNoPrefill(t: Ctx): Promise<void> {
  // A backend that can't prefill (OpenAI): a capable model answers the format by itself.
  await useBackend('openai')
  const a0 = await makeAdventure([INNER])
  await playTurn(a0.id, 'do', 'nod at Iris', innerSelfModel(THOUGHTS))
  await alwaysThink(a0.id)
  const r = await playTurn(a0.id, 'say', 'Iris, any news?', innerSelfModel(THOUGHTS))
  t.check(r.sent?.messages[r.sent.messages.length - 1]?.role === 'user', 'No prefill is sent to a backend that would not continue it')
  t.check(brainThoughts(brainOf(adv(a0.id), 'Iris')?.notes ?? '').length === 1, 'The self-formatted thought is stored')
  t.check(!r.kept.includes('`'), 'The passage is clean')
  // Prefill ignored by a server: the reply must not be damaged.
  t.check(applyPrefill({ text: '(', continues: /^\s*\w+\s*=/ }, PROSE) === PROSE, 'A reply that ignored the prefill is kept as written')
  t.check(applyPrefill({ text: '(', continues: /^\s*\w+\s*=/ }, 'k = `x.`) Story.') === '(k = `x.`) Story.', 'A continued prefill is put back in front')
}

async function innerSelfIgnored(t: Ctx): Promise<void> {
  await useBackend('openai')
  const a0 = await makeAdventure([INNER])
  const model = innerSelfModel(THOUGHTS, { comply: false })
  await playTurn(a0.id, 'do', 'nod at Iris', model)
  await alwaysThink(a0.id)
  const r = await playTurn(a0.id, 'say', 'Iris, any news?', model)
  t.check(r.kept === PROSE, 'A reply that ignores the format is kept as the passage')
  t.check(consoleOf(a0.id).some((l) => l.level === 'warn' && /asked the story model for a thought from Iris, but the reply didn’t start/.test(l.message)), 'The console explains that the model skipped the thought')
}

async function innerSelfThinking(t: Ctx): Promise<void> {
  // A model that thinks unless told not to (Qwen3 on LM Studio), at the story's Medium.
  await useBackend('lmstudio', { reasoning: { options: ['off', 'on'] } })
  const settings = { ...defaultSettings(), memoryBank: false, autoSummarize: false, contextLength: 8192, responseLength: 250, thinking: { effort: 'medium' as const } }
  const plain = await makeAdventure([], { settings })
  const model = innerSelfModel(THOUGHTS)
  const r0 = await playTurn(plain.id, 'do', 'shake the rain off your coat', model)
  t.check(r0.sent?.effort === 'medium' && r0.sent.messages[r0.sent.messages.length - 1]?.role === 'user', `A plain turn thinks at the story's level (${r0.sent?.effort})`)
  t.check(r0.sent?.maxTokens === 250 + INFO_ROOM && r0.sent.replyTokens === 250 + INFO_ROOM && r0.sent.contextAuto === false, 'The reply cap is the passage length + the INFO box’s room (main adds the thinking on top) and the context stays the story’s')
  const a0 = await makeAdventure([INNER], { settings })
  await playTurn(a0.id, 'do', 'shake the rain off your coat', model)
  await alwaysThink(a0.id)
  const r = await playTurn(a0.id, 'say', 'Iris, have you seen my sister?', model)
  const last = r.sent?.messages[r.sent.messages.length - 1]
  t.check(/STRICT OUTPUT FORMAT/.test(promptOf(r.sent)), 'Inner Self asked for a thought')
  t.check(last?.role === 'assistant' && last.content === '(', 'The thought turn is prefilled with "("')
  t.check(r.sent?.effort === 'off', `…and runs without thinking (effort ${r.sent?.effort})`)
  t.check(adv(a0.id).lastInput?.thinking?.effort === 'off', 'Inspect input records that turn at Off')
  t.check(brainThoughts(brainOf(adv(a0.id), 'Iris')?.notes ?? '').length >= 1, 'The thought is stored')

  // A model that always thinks: thinking can't be switched off, so the format is left to it.
  await useBackend('lmstudio', { reasoning: { options: ['on'] } })
  const r2 = await playTurn(a0.id, 'say', 'Iris, what do you owe the Guild?', model)
  t.check(r2.sent?.messages[r2.sent.messages.length - 1]?.role === 'user' && r2.sent.effort === 'medium', 'A model that always thinks gets no prefill and keeps thinking')

  // The story lets thinking win.
  await useBackend('lmstudio', { reasoning: { options: ['off', 'on'] } })
  await db.update('adventures', a0.id, (a) => ({ ...a, settings: { ...a.settings, thinking: { ...a.settings.thinking, scripts: 'think' } } }))
  const r3 = await playTurn(a0.id, 'say', 'Iris, any news?', model)
  t.check(r3.sent?.messages[r3.sent.messages.length - 1]?.role === 'user' && r3.sent.effort === 'medium', '"Thinking wins": no prefill, the story’s level')
}

async function innerSelfIdle(t: Ctx): Promise<void> {
  await useBackend('lmstudio')
  const a0 = await makeAdventure([INNER], { cards: [] })
  await playTurn(a0.id, 'do', 'look around', innerSelfModel(THOUGHTS))
  t.check(consoleOf(a0.id).some((l) => l.kind === 'hint' && /no character cards yet/.test(l.message)), 'With no characters, the console says why Inner Self is idle')
  t.check(!adv(a0.id).cards.some((c) => brainAgent(c.triggers)), 'No brain is made')
}

async function innerSelfWithAutoCards(t: Ctx): Promise<void> {
  await useBackend('lmstudio')
  const a0 = await makeAdventure([INNER])
  const model = innerSelfModel(THOUGHTS)
  await playTurn(a0.id, 'do', 'look around', model)
  await db.update('adventures', a0.id, (a) => ({ ...a, cards: a.cards.map((c) => (isInnerSelfConfig(c) ? { ...c, entry: c.entry.replace(/Install Auto-Cards:\s*false/i, 'Install Auto-Cards: true') } : c)) }))
  await playTurn(a0.id, 'do', 'sit down at the bar', model)
  await playTurn(a0.id, 'do', 'order a drink', model)
  t.check(adv(a0.id).cards.some((c) => /Configure\s*Auto-Cards/i.test(c.name)), 'Inner Self installs its bundled Auto-Cards ("Configure Auto-Cards" appears)')
  const errors = consoleOf(a0.id).filter((l) => l.level === 'error')
  t.check(!errors.length, `No script errors (${errors.length})`)
  noteConsole(t, a0.id)
}

// ─── Auto-Cards ──────────────────────────────────────────────────────────────

/** Answers Auto-Cards' entry-writing prompt with plain facts, anything else with story. */
function autoCardsModel(): Model {
  return (req) => {
    const p = promptOf(req)
    const m = /Write a brief and coherent informational entry for ([^\n]+?) following these instructions/.exec(p)
    if (m) return `The ${m[1].replace(/^the\s+/i, '')} is a powerful merchant council that controls the docks of Vell. Its members collect debts from every tavern along the canal. They meet in a tower of green copper above the harbour.`
    return 'The rain keeps falling. Iris wipes the bar and glances at the door, where two dockhands from the Harbour Guild shake water from their coats and scan the room.'
  }
}

async function autoCardsRequest(t: Ctx): Promise<void> {
  await useBackend('lmstudio')
  const a0 = await makeAdventure([AUTO])
  const model = autoCardsModel()
  await playTurn(a0.id, 'do', 'look around the tavern', model)
  const enable = adv(a0.id).cards.find((c) => /Edit to enable\s*Auto-Cards/i.test(c.name))
  t.check(!!enable, 'Turn 1 creates the "Edit to enable Auto-Cards" card')
  if (!enable) return
  // The player flips the switch in the card, as it asks.
  await db.update('adventures', a0.id, (a) => ({ ...a, cards: a.cards.map((c) => (c.id === enable.id ? { ...c, entry: c.entry.replace(/Enable Auto-Cards:\s*false/i, 'Enable Auto-Cards: true') } : c)) }))
  await playTurn(a0.id, 'do', 'order a drink', model)
  t.check(adv(a0.id).cards.some((c) => /Configure\s*Auto-Cards/i.test(c.name)), 'Enabling swaps in the "Configure Auto-Cards" card')
  await playTurn(a0.id, 'story', '/ac Harbour Guild', model)
  let card: StoryCard | undefined
  for (let i = 0; i < 10 && !card; i++) {
    await playTurn(a0.id, null, '', model)
    card = adv(a0.id).cards.find((c) => /harbou?r guild/i.test(c.name))
  }
  t.check(!!card, 'Auto-Cards writes the requested "Harbour Guild" card after a few Continues')
  if (card) t.note(`card: ${card.name} [${card.triggers}]\n${card.entry.slice(0, 300)}`)
  t.check(!!card && /merchant council/.test(card.entry), 'The card entry holds the generated facts')
  t.check(!!card?.fromScript && !!card && cardMatches(card, 'the Harbour Guild men'), 'Its keys trigger it like any card')
  t.check(consoleOf(a0.id).some((l) => l.kind === 'change' && /Added story card “Harbour Guild”/.test(l.message)), 'The console shows the new card')
  noteConsole(t, a0.id)
}

// ─── Sandbox, console, timing ────────────────────────────────────────────────

async function consoleErrors(t: Ctx): Promise<void> {
  await useBackend('lmstudio')
  const now = Date.now()
  const script: StoryScript = {
    id: 'selftest-throws',
    name: 'Noisy',
    source: 'user',
    createdAt: now,
    updatedAt: now,
    library: 'function hello(){ log("hello from the library") }',
    input: 'hello(); state.turns = (state.turns ?? 0) + 1; const modifier = (text) => ({ text }); modifier(text)',
    context: 'const modifier = (text) => ({ text }); modifier(text)',
    output: 'const modifier = (text) => { throw new Error("boom") }; modifier(text)'
  }
  await db.put('scripts', script)
  const a0 = await makeAdventure([script.id])
  const r = await playTurn(a0.id, 'do', 'look around', () => PROSE)
  const log = consoleOf(a0.id)
  t.check(log.some((l) => l.level === 'log' && l.message === 'hello from the library'), 'log() output reaches the console')
  t.check(log.some((l) => l.level === 'error' && /boom/.test(l.message) && /Output line 1/.test(l.message)), 'A thrown error reaches the console with its tab and line')
  t.check((g.__stitchToasts ?? []).some((x) => x.level === 'error' && /Script error/.test(x.title)), 'A script error raises a toast')
  t.check(r.kept === PROSE, 'The failing script is skipped and the reply kept')
  t.check((adv(a0.id).scriptState as { turns?: number }).turns === 1, 'state persists from the Input hook')
}

async function timing(t: Ctx): Promise<void> {
  const base = await makeAdventure([])
  const words = 'the rain falls on the canal while Iris and Tomas whisper about the Harbour Guild and the missing girl Ilse near the old library'.split(' ')
  const para = (i: number): string => `${Array.from({ length: 90 }, (_, k) => words[(i * 7 + k) % words.length]).join(' ')}. Captain Varro Stone met Lady Celeste Moor at Greywater Keep.`
  const actions = Array.from({ length: 160 }, (_, i) => act(i % 2 ? 'do' : 'continue', para(i)))
  const cards = [...base.cards, ...Array.from({ length: 80 }, (_, i) => newCard({ type: 'location', name: `Place ${i}`, triggers: `place${i}`, entry: para(i).slice(0, 500) }))]
  let worst = 0
  for (const id of [INNER, AUTO]) {
    const s = (await loadScript(id))!
    let state: Record<string, unknown> = {}
    for (const hook of ['input', 'context', 'output'] as const) {
      const a = { ...base, actions, cards, scriptState: state, settings: { ...base.settings, contextLength: 32768 } }
      const ctx = buildContext({ plot: a.plot, cards, memories: [], actions, settings: a.settings, player: a.player })
      const env = envFor(a, actions, hook === 'context' ? `Recent Story:\n${actions.map((x) => x.text).join('\n')}` : hook === 'input' ? '\n> You look around.\n' : PROSE, hook === 'context' ? { maxChars: ctx.budget * 4, memoryLength: 0 } : undefined)
      const out = await runHook(hook, [s], env)
      state = out.state
      worst = Math.max(worst, out.ms)
      t.note(`${s.name} ${hook}: ${Math.round(out.ms)} ms`)
      t.check(out.errors === 0, `${s.name} ${hook} runs without errors`)
    }
  }
  t.check(worst < 1000, `Every hook finishes well inside the 4 s budget (worst ${Math.round(worst)} ms)`)
}

async function formatHelpers(t: Ctx): Promise<void> {
  const ctx = 'Recent Story:\nYou wait.\n\n<SYSTEM>\n# STRICT OUTPUT FORMAT\n## SHORT TASK (REQUIRED)\nStart your output **immediately** with:\n   (any_key_name = `One thought sentence.`)\n</SYSTEM>\n\n'
  t.check(replyPrefill(ctx)?.text === '(', 'A closing "start your output with (" instruction asks for a "(" prefill')
  t.check(!replyPrefill(`${ctx}Recent Story: more story after it.`), 'Only when the instruction closes the context')
  t.check(!replyPrefill('Recent Story:\nYou wait.'), 'Plain contexts get no prefill')
  t.check(hideLeadingBlock('(plan = `I will') === '', 'An open block is hidden while it streams')
  t.check(hideLeadingBlock('(plan = `I will wait.`) The door opens.') === 'The door opens.', 'The story after a closed block shows')
  t.check(hideLeadingBlock('The door opens (slowly).') === 'The door opens (slowly).', 'Ordinary text is untouched')
}

// ─── Runner ──────────────────────────────────────────────────────────────────

const TESTS: { name: string; run: (t: Ctx) => Promise<void> }[] = [
  { name: 'Inner Self: seeds minds and writes brains', run: innerSelfBrains },
  { name: 'Inner Self: retry keeps the brain', run: innerSelfRetry },
  { name: 'Inner Self: backends without prefill', run: innerSelfNoPrefill },
  { name: 'Inner Self: model ignores the format', run: innerSelfIgnored },
  { name: 'Inner Self: a thinking model', run: innerSelfThinking },
  { name: 'Inner Self: no characters', run: innerSelfIdle },
  { name: 'Inner Self: installs Auto-Cards', run: innerSelfWithAutoCards },
  { name: 'Auto-Cards: writes a requested card', run: autoCardsRequest },
  { name: 'Console: log() and errors', run: consoleErrors },
  { name: 'Timing: big adventure', run: timing },
  { name: 'Reply format helpers', run: formatHelpers }
]

export async function runScriptSelfTests(opts: { filter?: string; verbose?: boolean; print?: (s: string) => void } = {}): Promise<SelfTestResult[]> {
  const results: SelfTestResult[] = []
  const print = opts.print ?? (() => {})
  for (const test of TESTS) {
    if (opts.filter && !test.name.toLowerCase().includes(opts.filter.toLowerCase())) continue
    const details: string[] = []
    let ok = true
    const t0 = performance.now()
    const t: Ctx = {
      details,
      verbose: !!opts.verbose,
      print,
      note: (s) => details.push(`· ${s}`),
      check: (pass, what) => {
        if (!pass) ok = false
        details.push(`${pass ? '✓' : '✗'} ${what}`)
      }
    }
    g.__stitchToasts = []
    try {
      await test.run(t)
    } catch (err) {
      results.push({ name: test.name, ok: false, details, error: err instanceof Error ? (err.stack ?? err.message) : String(err), ms: performance.now() - t0 })
      continue
    }
    results.push({ name: test.name, ok, details, ms: performance.now() - t0 })
  }
  releaseSandbox()
  return results
}
