// Unit checks for thinking in stories (src/renderer/src/features/stories/engine/thinking.ts) and the context budget it
// keeps free (context.ts buildContext): the older on / off switch read as a level, defaults (the story's, Settings',
// the app's), helper levels, the nearest level on models that always think / don't think, a script's prefill turning
// a turn Off, budgets capped by the context, the reserve only on servers that load the model with the story's
// context, keeping thinking on the last few passages, the thinking timer and the patch the UI / app tools write.
// Pure — the document store and Settings are stubbed. Run: node scripts/test-story-thinking.mjs
import { build } from 'esbuild'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const renderer = join(root, 'src/renderer/src')
const engine = join(renderer, 'features/stories/engine')
const dir = mkdtempSync(join(tmpdir(), 'story-thinking-'))
const out = join(dir, 'thinking.mjs')

const STUBS = {
  '@/stores/db': `
    export const db = { get: () => undefined, all: () => [], async put() {}, async patch() {}, async update() {}, async remove() {} }
    export async function loadCollection() {}`,
  '@/stores/settings': `
    const state = { settings: null }
    export const useSettings = Object.assign(() => state, { getState: () => state, setState: (p) => Object.assign(state, p) })`
}

function resolveTs(base) {
  for (const p of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) if (existsSync(p) && statSync(p).isFile()) return p
  return base
}

await build({
  stdin: {
    contents: `export * from './thinking'\nexport { buildContext } from './context'\nexport { defaultSettings, emptyPlot } from './defaults'\nexport { useSettings } from '@/stores/settings'`,
    resolveDir: engine,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [
    {
      name: 'stitch',
      setup(b) {
        b.onResolve({ filter: /^@\// }, (a) => (a.path in STUBS ? { path: a.path, namespace: 'stub' } : { path: resolveTs(join(renderer, a.path.slice(2))) }))
        b.onResolve({ filter: /^@shared\// }, (a) => ({ path: resolveTs(join(root, 'src/shared', a.path.slice(8))) }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
      }
    }
  ]
})
const t = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}
const j = (v) => JSON.stringify(v)

const base = t.defaultSettings()
const story = (extra = {}) => ({ ...base, contextLength: 8192, responseLength: 200, ...extra })
const qwen3 = { id: 'qwen3-8b', reasoning: { options: ['off', 'on'] } }
const qwq = { id: 'qwq-32b' }
const llama = { id: 'llama-3.1-8b-instruct', thinks: false }
const gptOss = { id: 'openai/gpt-oss-20b', reasoning: { options: ['low', 'medium', 'high'] } }
const plan = (s, kind, info, extra = {}) => t.narratorThink(s, kind, info, { contextLength: Math.min(s.contextLength, extra.window ?? Infinity), ...extra })

console.log('defaults and the older switch')
check('a new story thinks at Low (stories favour quick turns)', t.storyThinking(story(), undefined).effort === 'low')
check('the older "On" reads as Medium', t.storyThinking(story({ reasoning: 'on' }), undefined).effort === 'medium')
check('the older "Off" reads as Off', t.storyThinking(story({ reasoning: 'off' }), undefined).effort === 'off')
check('a level set now wins over the older switch', t.storyThinking(story({ reasoning: 'on', thinking: { effort: 'high' } }), undefined).effort === 'high')
check('helpers are Off, show folded, keep the last few, scripts first', j(t.storyThinking(story(), undefined)) === j({ effort: 'low', helpers: 'off', helper: {}, show: 'collapsed', keep: 'last', scripts: 'format' }), j(t.storyThinking(story(), undefined)))
const app = { effort: 'medium', budget: 2048, helpers: 'low', show: 'open' }
const fromApp = t.storyThinking(story(), app)
check('Settings’ default applies to stories without their own', fromApp.effort === 'medium' && fromApp.budget === 2048 && fromApp.helpers === 'low' && fromApp.show === 'open', j(fromApp))
check('a story’s own level drops Settings’ budget (it belongs to that level)', t.storyThinking(story({ thinking: { effort: 'high' } }), app).budget === undefined)
check('…and the older switch counts as the story’s own level', t.storyThinking(story({ reasoning: 'off' }), app).effort === 'off')
t.useSettings.setState({ settings: { stories: { thinking: { helpers: 'medium' } } } })
check('Settings’ default is read from the store', t.helperEffort(story(), 'director') === 'medium')
t.useSettings.setState({ settings: null })

console.log('helpers')
check('helpers default to Off', t.helperEffort(story(), 'director') === 'off' && t.helperEffort(undefined, 'upkeep') === 'off')
check('every helper at once', t.helperEffort(story({ thinking: { helpers: 'low' } }), 'speakers') === 'low')
check('one helper of its own', t.helperEffort(story({ thinking: { helpers: 'low', helper: { director: 'high' } } }), 'director') === 'high' && t.helperEffort(story({ thinking: { helpers: 'low', helper: { director: 'high' } } }), 'upkeep') === 'low')
check('"Same" thinks like the narrator', t.helperEffort(story({ thinking: { effort: 'medium', helpers: 'story' } }), 'characters') === 'medium')

console.log('levels per model')
const q = plan(story(), 'lmstudio', qwen3)
check('Qwen3 on LM Studio: Low, budget-forced', q.runs === 'low' && q.support.how === 'budget' && q.takesBudget, j(q))
check('…the slider marks Low as recommended for stories', q.support.recommended === 'low')
const always = plan(story({ thinking: { effort: 'off' } }), 'openai-compatible', qwq)
check('Off on a model that always thinks runs at its lowest level', always.effort === 'off' && always.runs === 'low', j(always))
const none = plan(story({ thinking: { effort: 'high' } }), 'llamacpp', llama)
check('a model that doesn’t think: no level runs, nothing reserved', none.runs === undefined && none.reserve === 0 && none.room === 0 && none.support.levels.length === 0, j(none))
check('…but the chosen level is still sent (main may know the model better)', none.effort === 'high')
const pro = plan(story({ thinking: { effort: 'off' } }), 'gemini', { id: 'gemini-2.5-pro' })
check('Gemini Pro has no Off: runs at Low', pro.runs === 'low', j(pro))
const oss = plan(story({ thinking: { effort: 'max' } }), 'llamacpp', gptOss)
check('gpt-oss has no Max: runs at High', oss.runs === 'high' && oss.support.how === 'native')

console.log('a script’s reply prefill')
const pre = plan(story({ thinking: { effort: 'high' } }), 'lmstudio', qwen3, { prefill: true })
check('a model that can stop thinking runs that turn at Off, prefilled', pre.prefill && pre.effort === 'off' && pre.runs === 'off', j(pre))
const preAlways = plan(story(), 'openai-compatible', qwq, { prefill: true })
check('a model that always thinks keeps thinking and skips the prefill', !preAlways.prefill && preAlways.runs === 'low', j(preAlways))
const preThink = plan(story({ thinking: { scripts: 'think' } }), 'lmstudio', qwen3, { prefill: true })
check('"thinking wins": no prefill, the level stays', !preThink.prefill && preThink.runs === 'low')
const preNone = plan(story(), 'llamacpp', llama, { prefill: true })
check('a model that doesn’t think is prefilled with an explicit Off', preNone.prefill && preNone.effort === 'off')

console.log('budgets and the context')
check('the level’s own budget isn’t sent when it fits (main uses it)', q.budget === undefined && q.levelBudget === 1024 && q.capped === undefined, j(q))
check('Low on a budget model keeps its budget free in a loaded context', q.reserve === 1024, q.reserve)
check('…and adds it on top of the reply', q.room === 1024, q.room)
const own = plan(story({ thinking: { effort: 'low', budget: 3000 } }), 'llamacpp', { id: 'qwen3-14b' })
check('a budget of the story’s own is sent', own.budget === 3000 && own.reserve === 3000, j(own))
const big = plan(story({ thinking: { effort: 'low', budget: 32768 } }), 'lmstudio', qwen3)
check('a budget past half the context is capped there', big.budget === 3996 && big.capped === 3996 && big.reserve === 3996, j(big))
const small = plan(story({ contextLength: 4096, thinking: { effort: 'high' } }), 'ollama', { id: 'qwen3:8b', reasoning: { options: ['off', 'on'] } })
check('High (12k) in a 4k context: capped to half and sent', small.capped === 1948 && small.budget === 1948 && small.reserve === 1948, j(small))
const maxed = plan(story({ thinking: { effort: 'max' } }), 'lmstudio', qwen3)
check('Max (no limit) on a loaded context is capped too', maxed.budget === 3996 && maxed.capped === 3996, j(maxed))
const hosted = plan(story({ thinking: { effort: 'max', budget: 32768 } }), 'openrouter', { id: 'deepseek/deepseek-r1', reasoning: { options: ['on'] } })
check('a hosted model isn’t capped by the story’s context and reserves nothing', hosted.budget === 32768 && hosted.capped === undefined && hosted.reserve === 0, j(hosted))
const claude = plan(story({ thinking: { effort: 'medium' } }), 'anthropic', { id: 'claude-sonnet-4-5' })
check('Claude budget models start from their own budget', claude.takesBudget && claude.levelBudget === 8192 && claude.reserve === 0, j(claude))
const native = plan(story({ contextLength: 16384, thinking: { effort: 'medium' } }), 'llamacpp', gptOss)
check('levels on a loaded model reserve what that level uses, not its whole headroom', native.reserve === 4096 && !native.takesBudget, j(native))
const nativeHigh = plan(story({ thinking: { effort: 'high' } }), 'llamacpp', gptOss)
check('…capped at half the context', nativeHigh.reserve === 3996, nativeHigh.reserve)
check('Off reserves nothing on a model with levels', plan(story({ thinking: { effort: 'off' } }), 'lmstudio', { id: 'qwen3-8b', reasoning: { options: ['off', 'low', 'medium', 'high'] } }).reserve === 0)
check('Off on a budget-forced model keeps its small cut-off budget free', plan(story({ thinking: { effort: 'off' } }), 'lmstudio', qwen3).reserve === 256)
check('the model’s window wins over the story’s context', plan(story({ contextLength: 32768, thinking: { budget: 32768 } }), 'lmstudio', qwen3, { window: 8192 }).capped === 3996)

console.log('buildContext keeps the reserve free')
const long = Array.from({ length: 300 }, (_, i) => ({ id: `a${i}`, type: i % 2 ? 'continue' : 'do', text: `Passage ${i}: ${'The rain falls on the old city and the lanterns sway. '.repeat(6)}`, createdAt: i }))
const input = (reserve) => ({ plot: t.emptyPlot(), cards: [], memories: [], actions: long, settings: story(), player: { name: 'Mara', choices: {} }, reserve })
const plain = t.buildContext(input(0))
const kept = t.buildContext(input(q.reserve))
check('no reserve: the prompt fills context − reply', plain.budget === 8192 - 200, plain.budget)
check('the reserve comes off the prompt’s budget', kept.budget === 8192 - 200 - 1024, kept.budget)
check('…and fewer passages fit', kept.droppedActions > plain.droppedActions && kept.tokens <= kept.budget + 50, `${kept.droppedActions} vs ${plain.droppedActions}`)
check('a reserve is never more than half', t.buildContext(input(100000)).budget === 8192 - 200 - 3996)
check('a tiny context still gets 512 tokens of story', t.buildContext({ ...input(5000), settings: story({ contextLength: 600 }) }).budget === 512)

console.log('keeping thinking')
const passage = (i, extra = {}) => ({ id: `p${i}`, type: 'continue', text: `Passage ${i}.`, createdAt: i, reasoning: `thought ${i}`, thinkingMs: 1000 + i, ...extra })
const acts = [passage(0, { type: 'start' }), { id: 'x', type: 'do', text: 'wave', createdAt: 1 }, passage(1), passage(2), passage(3), passage(4, { thinkingForced: true })]
const last = t.keepThinking(acts, 'last')
check('"last few": the newest 3 passages keep their thinking', last.filter((a) => a.reasoning).map((a) => a.id).join() === 'p2,p3,p4', last.filter((a) => a.reasoning).map((a) => a.id).join())
check('…older ones let it go (time too), player turns untouched', !('reasoning' in last[0]) && !('thinkingMs' in last[2]) && last[1] === acts[1])
check('"all" keeps everything (same array)', t.keepThinking(acts, 'all') === acts)
check('"none" keeps nothing', t.keepThinking(acts, 'none').every((a) => !a.reasoning && a.thinkingForced === undefined))
check('nothing to drop → the same array', t.keepThinking(last, 'last') === last)
check('a new passage saves its thinking', j(t.passageThinking('last', { text: 'hm', ms: 1200, forced: true })) === j({ reasoning: 'hm', thinkingMs: 1200, thinkingForced: true }))
check('…unless the story keeps none', t.passageThinking('none', { text: 'hm', ms: 1 }).reasoning === undefined)

console.log('the thinking timer')
const timer = new t.ThinkTimer()
timer.reasoning('Let me', 1000)
check('counts while thinking', timer.thinking && timer.ms(1500) === 500)
timer.text('', false, 1200)
timer.text('The door', false, 4000)
check('stops when the passage starts', !timer.thinking && timer.ms(9000) === 3000, timer.ms(9000))
timer.text('The door creaks open.', false, 6000)
check('prose doesn’t count', timer.ms(20000) === 3000)
const tpl = new t.ThinkTimer()
tpl.text('Okay, the player', false, 2000)
tpl.text('', true, 5000)
tpl.reasoning('Okay, the player wants…', 5000)
check('a template that opens the thinking itself: counted from its first words', tpl.thinking && tpl.ms(6000) === 4000, tpl.ms(6000))
tpl.text('Rain', false, 7000)
check('…until the passage starts', tpl.ms(10000) === 5000)
const quiet = new t.ThinkTimer()
quiet.text('Just prose.', false, 100)
check('no thinking: no time', quiet.ms(5000) === undefined)

console.log('patches')
const p1 = t.thinkingPatch({ reasoning: 'on', thinking: { budget: 3000, show: 'open' } }, { effort: 'high' })
check('a new level drops the old budget and the older switch', j(p1) === j({ thinking: { show: 'open', effort: 'high' }, reasoning: undefined }), j(p1))
const p2 = t.thinkingPatch({ thinking: { helper: { director: 'high' } } }, { helper: { director: undefined } })
check('clearing the last setting leaves no thinking object', p2.thinking === undefined, j(p2))
const p3 = t.thinkingPatch({ reasoning: 'off' }, { keep: 'all' })
check('other changes keep the older switch', p3.reasoning === 'off' && p3.thinking.keep === 'all')
check('Inspect input’s line', t.describeThinking({ effort: 'low', budget: 1024, reserve: 1024 }) === 'Thinking: Low · budget 1,024 · 1,024 tokens kept free', t.describeThinking({ effort: 'low', budget: 1024, reserve: 1024 }))

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
