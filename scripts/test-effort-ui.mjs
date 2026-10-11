// The chat's effort and token-limit maths, without a window: the effort slider (which level a pointer picks — the
// nearest stop centre — the level the pill shows: the one a request runs at — and what a chat keeps for the stop picked:
// Standard clears it), harness reasoning values on Stitch's
// scale, and `lib/agent/context.ts` (reply caps, thinking room, the context a local model is loaded with, when a chat
// compacts) bundled with stubs for the settings / db stores.
// Run: node scripts/test-effort-ui.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'effort-ui-'))
const out = join(dir, 'effort-ui.mjs')
const STUBS = {
  '@/lib/api': `export const invoke = async () => null`,
  '@/stores/db': `export const db = { get: (name, id) => (globalThis.__db[name] ?? {})[id] }`,
  '@/stores/settings': `export const useSettings = { getState: () => ({ settings: globalThis.__settings, update: async (patch) => { const m = (globalThis.__settings.chatModels ??= {}); for (const [k, v] of Object.entries(patch.chatModels ?? {})) m[k] = { ...m[k], ...v } } }) }`
}
await build({
  stdin: {
    contents: [
      `export * from './src/renderer/src/features/create/effort-math.ts'`,
      `export { effortSupport, nearestHarnessValue, harnessEffortSupport, thinkingRoom, EFFORT_BUDGET } from './src/shared/llm-params.ts'`,
      `export { sizeLabel, CHAT_REPLY, VOICE_REPLY } from './src/shared/context.ts'`,
      `export * as ctx from './src/renderer/src/lib/agent/context.ts'`
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  alias: { '@shared': join(root, 'src/shared') },
  logLevel: 'error',
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^@\/(lib\/api|stores\/db|stores\/settings)$/ }, (a) => ({ path: a.path, namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
      }
    }
  ]
})
const m = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
const { KNOB, stopLeft, pickIndex, displayLevel, effortStops, levelName, isStandard, storedEffort, effortSupport, nearestHarnessValue, harnessEffortSupport, sizeLabel, ctx } = m

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}

// ─── the slider: a pointer picks the stop whose centre is nearest ────────────
for (const width of [312, 200, 340]) {
  for (const count of [3, 4, 5]) {
    const rect = { left: 40, width }
    const centre = (i) => rect.left + stopLeft(i, count, width) + KNOB / 2
    const picks = []
    for (let i = 0; i < count; i++) picks.push(pickIndex(centre(i), rect, count) === i)
    check(`${count} stops on ${width}px: each stop centre picks its stop`, picks.every(Boolean), JSON.stringify(picks))
    const sides = []
    for (let i = 0; i < count - 1; i++) {
      const mid = (centre(i) + centre(i + 1)) / 2
      sides.push([pickIndex(mid - 0.5, rect, count), pickIndex(mid + 0.5, rect, count)])
    }
    check(`${count} stops on ${width}px: just left of each midpoint picks the lower stop, just right the upper`, sides.every(([a, b], i) => a === i && b === i + 1), JSON.stringify(sides))
    check(`${count} stops on ${width}px: past the ends picks the end stops`, pickIndex(rect.left - 30, rect, count) === 0 && pickIndex(rect.left + width + 30, rect, count) === count - 1)
  }
}
// The old mapping (over the whole width) picked Low ~9 px left of the Off–Low midpoint on a 312 px, 5-stop track.
{
  const rect = { left: 0, width: 312 }
  const mid = (stopLeft(0, 5, 312) + stopLeft(1, 5, 312)) / 2 + KNOB / 2
  check('5 stops on 312px: 5 px left of the Off–Low midpoint is still Off', pickIndex(mid - 5, rect, 5) === 0, `${mid}`)
}
check('one stop: always it', pickIndex(999, { left: 0, width: 100 }, 1) === 0)

// ─── the level the pill shows = the level a request runs at ──────────────────
const gpt5 = effortSupport('openai', { id: 'gpt-5' })
const o3 = effortSupport('openai', { id: 'o3' })
check('Max on gpt-5 (no Max) shows and runs High', displayLevel(gpt5, 'max') === 'high', JSON.stringify(gpt5))
check('Off on o3 (always thinks) shows and runs Low', displayLevel(o3, 'off') === 'low', JSON.stringify(o3))
check('unset shows the recommended level', displayLevel(gpt5, undefined) === gpt5.recommended)
check('a level the model has shows as it is', displayLevel(gpt5, 'low') === 'low')

// ─── Ultra / Ultracode: the top stop where agents work ───────────────────────
const none = effortSupport('openai', { id: 'gpt-4o' })
check('without Ultra the stops are the model’s levels', JSON.stringify(effortStops(gpt5)) === JSON.stringify(gpt5.levels))
check('with Ultra it sits above the model’s levels', JSON.stringify(effortStops(gpt5, true)) === JSON.stringify([...gpt5.levels, 'ultra']))
check('a model that doesn’t think: Standard and Ultra', none.levels.length === 0 && JSON.stringify(effortStops(none, true)) === '["off","ultra"]', JSON.stringify(none))
check('Ultra shows as itself where it’s offered', displayLevel(gpt5, 'ultra', true) === 'ultra')
check('Ultra where it isn’t offered (stories) shows the level it runs at', displayLevel(gpt5, 'ultra') === 'high')
check('Ultra and Ultracode name the top stop', levelName('ultra', 'ultra', true) === 'Ultra' && levelName('ultra', 'ultracode', true) === 'Ultracode')
check('Off on a model that doesn’t think reads Standard next to Ultra', levelName('off', 'ultra', false) === 'Standard' && levelName('off', undefined, false) === 'Off')
check('the other levels keep their names', levelName('max', 'ultracode', true) === 'Max')

// ─── Standard: not a level — picking it clears the chat's effort ─────────────
{
  const stops = effortStops(none, true)
  const shown = displayLevel(none, undefined, true)
  check('unset on a model that doesn’t think shows Standard, selected', stops.indexOf(shown) === 0 && levelName(shown, 'ultra', false) === 'Standard', JSON.stringify({ stops, shown }))
  check('…and so does an Off kept from before', displayLevel(none, 'off', true) === 'off')
  check('…and a level the model doesn’t have (a chat moved from a thinking model)', displayLevel(none, 'high', true) === 'off')
  check('Standard is the lowest stop of a model that doesn’t think, only where Ultra is offered', isStandard(none, 'off', true) && !isStandard(none, 'off', false) && !isStandard(gpt5, 'off', true) && !isStandard(none, 'ultra', true))
  check('picking Standard clears the choice (unset)', storedEffort(none, 'off', true) === undefined)
  check('…so a model that thinks later runs at its recommended level, not Off', displayLevel(gpt5, storedEffort(none, 'off', true), true) === gpt5.recommended && gpt5.recommended !== 'off')
  check('Ultra on a model that doesn’t think is kept', storedEffort(none, 'ultra', true) === 'ultra')
  check('a thinking model’s Off is a level and is kept', storedEffort(gpt5, 'off', true) === 'off' && storedEffort(gpt5, 'off') === 'off')
  check('other levels are kept as picked', storedEffort(gpt5, 'high', true) === 'high' && storedEffort(gpt5, 'max') === 'max')
}

// ─── harness reasoning values on Stitch's scale ──────────────────────────────
check('Medium on [off, low, high, max] → high', nearestHarnessValue('medium', ['off', 'low', 'high', 'max']) === 'high')
check('Off on [low, medium, high] → low', nearestHarnessValue('off', ['low', 'medium', 'high']) === 'low')
check('Max on [low, medium, high] → high', nearestHarnessValue('max', ['low', 'medium', 'high']) === 'high')
check('a harness without values offers no levels (no pill)', harnessEffortSupport([], undefined).levels.length === 0)
{
  const s = harnessEffortSupport(['off', 'low', 'high', 'max'], 'high')
  check('DeepSeek Harness levels: off / low / high / max, its current value recommended', JSON.stringify(s.levels) === '["off","low","high","max"]' && s.recommended === 'high', JSON.stringify(s))
  check('Medium chosen on those runs at High (the pill says so)', displayLevel(s, 'medium') === 'high')
}

// ─── lib/agent/context.ts: reply caps, thinking room, loads, compaction ──────
const conn = (id, kind, models) => ({ id, category: 'llm', kind, models })
globalThis.__db = {
  connectors: {
    lms: conn('lms', 'lmstudio', [{ id: 'qwen/qwen3-8b', contextLength: 131072, reasoning: { options: ['off', 'on'] } }]),
    ant: conn('ant', 'anthropic', [{ id: 'claude-sonnet-4-5' }]),
    oai: conn('oai', 'openai', [{ id: 'gpt-4o' }, { id: 'gpt-5' }]),
    or: conn('or', 'openrouter', [{ id: 'some/model', contextLength: 131072, reasoning: { options: ['off', 'on'] } }])
  }
}
globalThis.__settings = { chatModels: {}, agents: {} }
const qwen = { connectorId: 'lms', model: 'qwen/qwen3-8b' }
const sonnet = { connectorId: 'ant', model: 'claude-sonnet-4-5' }
const gpt4o = { connectorId: 'oai', model: 'gpt-4o' }
const routed = { connectorId: 'or', model: 'some/model' }

{
  const r = ctx.requestTokens(qwen, 20000, false, 'high')
  check('LM Studio Qwen3 at High: thinking room is the High budget', r.thinking === 12288, JSON.stringify(r))
  check('…the Auto load holds prompt + reply + thinking', r.contextLength >= 20000 + 8192 + 12288 && r.contextAuto === true, JSON.stringify(r))
  check('…the reply cap is Auto (8k)', r.maxTokens === 8192, JSON.stringify(r))
  const off = ctx.requestTokens(qwen, 20000, false, undefined)
  check('…without thinking it loads less', off.contextLength < r.contextLength && off.thinking === 0, JSON.stringify(off))
}
{
  globalThis.__settings.chatModels['lms::qwen/qwen3-8b'] = { maxTokens: 32768 }
  const r = ctx.requestTokens(qwen, 10000, false, 'medium')
  check('a chosen 32k reply is reserved whole (not quietly cut to 16k)', r.maxTokens === 32768 && r.contextLength >= 10000 + 32768 + r.thinking, JSON.stringify(r))
  check('a typed limit leaves the spoken one on Auto (1.5k)', ctx.replyTokens(qwen, true) === 1500)
  globalThis.__settings.chatModels['lms::qwen/qwen3-8b'] = { voiceMaxTokens: 3000 }
  check('the spoken limit is its own', ctx.replyTokens(qwen, true) === 3000 && ctx.replyTokens(qwen, false) === 8192)
  globalThis.__settings.chatModels['lms::qwen/qwen3-8b'] = { contextLength: 32768 }
  const fixed = ctx.requestTokens(qwen, 20000, false, 'high')
  check('a chosen context length is loaded as it is (not Auto) and the reply fits in what it leaves', fixed.contextLength === 32768 && !fixed.contextAuto && fixed.maxTokens <= 32768 - 20000 - 12288, JSON.stringify(fixed))
  delete globalThis.__settings.chatModels['lms::qwen/qwen3-8b']
}
{
  globalThis.__settings.chatModels['ant::claude-sonnet-4-5'] = { maxTokens: 65536 }
  const r = ctx.requestTokens(sonnet, 5000, false, undefined)
  check('Claude Sonnet 4.5 with a 64k limit: the reply cap stays within its 64000 output', r.maxTokens <= 64000 && ctx.replyTokens(sonnet) === 64000, JSON.stringify(r))
  const choices = ctx.replyChoices(sonnet)
  check('…its reply choices stop at 32k and add 64000 as the model’s most', choices.at(-1).value === 64000 && choices.at(-1).most && choices.at(-2).value === 32768, JSON.stringify(choices))
  delete globalThis.__settings.chatModels['ant::claude-sonnet-4-5']
}
check('gpt-4o lists reply sizes up to its 16k output, no more', ctx.replyChoices(gpt4o).at(-1).value === 16384 && !ctx.replyChoices(gpt4o).some((c) => c.value > 16384))
{
  const r = ctx.requestTokens(routed, 120000, false, 'medium')
  check('OpenRouter, 128k window, a 120k prompt at Medium: reply + thinking fit what the window has left', r.maxTokens + r.thinking <= 131072 - 120000 && r.contextLength === undefined, JSON.stringify(r))
}
{
  const usage = (used) => ({ input: used - 1000, output: 1000, limit: 131072 })
  check('Qwen3 at High compacts at 119k of 128k (the reply and its thinking no longer fit)', ctx.needsCompaction(usage(119000), qwen, false, 'high'))
  check('…not at 100k', !ctx.needsCompaction(usage(100000), qwen, false, 'high'))
  check('…without thinking it can go further (119k doesn’t compact yet)', !ctx.needsCompaction(usage(119000), qwen, false, undefined))
  check('the popover counts with the same room as the loop', ctx.chatReplyRoom(qwen, false, 'high') === 8192 + 12288)
}
check('replyLine: “8k reply + up to 12k thinking at High”', ctx.replyLine(qwen, false, 'high') === '8k reply + up to 12k thinking at High', ctx.replyLine(qwen, false, 'high'))
check('replyLine at Off: the reply only', ctx.replyLine(qwen, false, 'off') === '8k reply', ctx.replyLine(qwen, false, 'off'))
check('sizeLabel: 128000 and 131072 both read 128k', sizeLabel(128000) === '128k' && sizeLabel(131072) === '128k')

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed')
process.exit(failed ? 1 : 0)
