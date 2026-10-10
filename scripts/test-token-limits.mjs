// Chat token limits and thinking room, the pure maths both the renderer and main use: `@shared/context` (sizes in
// words, known output caps and windows, how much reply fits, when a chat is full) and `@shared/llm-params` (what each
// model does with the effort scale, the thinking room main adds on top of a reply, harness effort values). Bundled with
// esbuild, no Electron, no network.
// Run: node scripts/test-token-limits.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'tokens-'))
const out = join(dir, 'shared.mjs')
await build({
  stdin: { contents: `export * from './src/shared/context.ts'; export * from './src/shared/llm-params.ts'`, resolveDir: root, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error'
})
const m = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)

// ─── sizes in words ──────────────────────────────────────────────────────────
for (const [n, want] of [
  [128000, '128k'],
  [131072, '128k'],
  [256000, '256k'],
  [4096, '4k'],
  [16384, '16k'],
  [8000, '8k'],
  [1_000_000, '1M'],
  [1_048_576, '1M'],
  [2_000_000, '2M'],
  [1500, '1.5k'],
  [200_000, '200k']
])
  eq(`sizeLabel(${n}) = ${want}`, m.sizeLabel(n), want)
eq('formatTokens(131072) = 131.1k', m.formatTokens(131072), '131.1k')
eq('contextLine shows the window as it is set: "12k / 128k (9%)"', m.contextLine({ input: 12000, output: 0, limit: 131072 }), '12k / 128k (9%)')

// ─── known output caps and windows ───────────────────────────────────────────
for (const [id, want] of [
  ['gpt-4o', 16384],
  ['gpt-4o-mini', 16384],
  ['gpt-4.1-mini', 32768],
  ['gpt-5', 128000],
  ['gpt-5-chat-latest', 16384],
  ['o3', 100000],
  ['openai/gpt-4o', 16384],
  ['claude-3-5-haiku-20241022', 8192],
  ['claude-opus-4-20250514', 32000],
  ['claude-opus-4-1', 32000],
  ['claude-opus-4-5', 64000],
  ['claude-sonnet-4-5-20250929', 64000],
  ['anthropic/claude-sonnet-4.5', 64000],
  ['claude-haiku-4-5', 64000],
  ['claude-opus-4-6', 128000],
  ['claude-haiku-5-5', 128000],
  ['claude-opus-5-5', 128000],
  ['gemini-2.0-flash', 8192],
  ['gemini-2.5-pro', 65536],
  ['google/gemini-2.5-flash', 65536],
  ['deepseek-chat', 8192],
  ['deepseek/deepseek-r1', 65536],
  ['qwen3-8b', undefined]
])
  eq(`knownOutput(${id}) = ${want}`, m.knownOutput(id), want)
eq('modelOutput: what the server lists wins', m.modelOutput('anthropic', 'claude-haiku-4-5', 9000), 9000)
eq('modelOutput: local models have none (the context bounds them)', m.modelOutput('lmstudio', 'gpt-oss-20b'), undefined)
eq('modelOutput: a hosted one without a listed cap → the known one', m.modelOutput('openrouter', 'openai/gpt-4o'), 16384)
eq('modelWindow: listed wins', m.modelWindow('openai', 'gpt-5', 272000), 272000)
eq('modelWindow: gpt-5 unlisted → 400k (as the renderer)', m.modelWindow('openai', 'gpt-5'), 400000)
eq('modelWindow: Ollama unlisted → 32k', m.modelWindow('ollama', 'qwen3:8b'), 32768)
eq('knownWindow: OpenRouter dotted Claude 4.5 → 200k', m.knownWindow('anthropic/claude-sonnet-4.5'), 200000)

// ─── how much reply fits ─────────────────────────────────────────────────────
eq('fitReply: the model’s cap — Sonnet 4.5 off asked 64k (65536) → 64000', m.fitReply(65536, { prompt: 1000, maxOutput: m.knownOutput('claude-sonnet-4-5') }), 64000)
{
  const sup = m.effortSupport('openrouter', { id: 'some/model', reasoning: { options: ['off', 'on'] } })
  const thinking = m.thinkingRoom('openrouter', sup, 'medium')
  const reply = m.fitReply(m.CHAT_REPLY, { window: 131072, prompt: 120000, thinking })
  check('fitReply: OpenRouter 128k window, 120k prompt, Medium → reply + thinking fit the window', reply + thinking <= 131072 - 120000, JSON.stringify({ reply, thinking }))
}
eq('fitReply: never under the floor (256)', m.fitReply(8192, { window: 10000, prompt: 9900 }), 256)
eq('fitReply: room enough → the cap as asked', m.fitReply(4096, { window: 131072, prompt: 2000, thinking: 4096 }), 4096)
eq('replyRoom: reply + thinking', m.replyRoom(131072, 8192, 12288), 20480)
eq('replyRoom: at most half the window', m.replyRoom(16384, 8192, 12288), 8192)
eq('replyRoom: defaults to CHAT_REPLY (8k) without thinking', m.replyRoom(131072), 8192)
{
  // LM Studio Qwen3 at High, 20k prompt on Auto: the load holds prompt + reply + the 12288 budget.
  const sup = m.effortSupport('lmstudio', { id: 'qwen3-8b', reasoning: { options: ['off', 'on'] } })
  const thinking = m.thinkingRoom('lmstudio', sup, 'high')
  const ctx = m.loadContext(131072, 20000 + m.CHAT_REPLY + thinking, undefined)
  check('LM Studio Qwen3 High, 20k prompt → context ≥ prompt + reply + 12288', thinking === 12288 && ctx >= 20000 + m.CHAT_REPLY + 12288, JSON.stringify({ thinking, ctx }))
  check('…and a chat at 119k of a 128k window is due to compact (reply + thinking won’t fit)', m.compactDue({ input: 119000, output: 0, limit: 131072 }, 1, m.replyRoom(131072, m.CHAT_REPLY, thinking)) === true)
}
eq('CHAT_REPLY (Auto, typed) = 8k', m.CHAT_REPLY, 8192)

// ─── what each model does with effort ────────────────────────────────────────
const levels = (kind, info) => m.effortSupport(kind, typeof info === 'string' ? { id: info } : info)
eq('Claude Haiku 5.5 thinks adaptively: every level, Medium recommended', levels('anthropic', 'claude-haiku-5-5'), { levels: ['off', 'low', 'medium', 'high', 'max'], recommended: 'medium', how: 'native' })
eq('a future claude-*-6 family thinks adaptively', levels('anthropic', 'claude-sonnet-6').how, 'native')
eq('Claude Haiku 4.5 takes a budget (budgetTokens)', levels('anthropic', 'claude-haiku-4-5').budgetTokens, true)
eq('Claude Opus 5.5 can’t switch thinking off', levels('anthropic', 'claude-opus-5-5').levels, ['low', 'medium', 'high', 'max'])
eq('gpt-5-chat-latest doesn’t take effort', levels('openai', 'gpt-5-chat-latest').levels, [])
eq('gpt-5.2 has Max (xhigh)', levels('openai', 'gpt-5.2').levels, ['off', 'low', 'medium', 'high', 'max'])
eq('Gemini 2.5 Pro has no Off', levels('gemini', 'gemini-2.5-pro').levels, ['low', 'medium', 'high'])
eq('gemini-flash-latest thinks', levels('gemini', 'gemini-flash-latest').levels, ['off', 'low', 'medium', 'high'])
eq('generic QwQ (by name, always thinks): budget-forced, no Off', levels('openai-compatible', 'qwq-32b'), { levels: ['low', 'medium', 'high', 'max'], recommended: 'medium', how: 'budget' })
eq('generic Qwen3-30B-A3B-Thinking-2507: no Off', levels('openai-compatible', 'Qwen3-30B-A3B-Thinking-2507').levels, ['low', 'medium', 'high', 'max'])
eq('generic Qwen3-8B hybrid: every level', levels('openai-compatible', 'qwen3-8b').levels, ['off', 'low', 'medium', 'high', 'max'])
eq('LM Studio R1 distill with no reasoning listed → budget by name, no Off', levels('lmstudio', 'deepseek-r1-distill-qwen-7b'), { levels: ['low', 'medium', 'high', 'max'], recommended: 'medium', how: 'budget' })
eq('LM Studio gpt-oss with no reasoning listed → its levels', levels('lmstudio', 'openai/gpt-oss-20b').how, 'native')
eq('Ollama qwen3 on an older Ollama (no capabilities) → budget by name', levels('ollama', 'qwen3:8b').how, 'budget')
eq('Ollama llama3 (not a thinker) → none', levels('ollama', 'llama3.1:8b').levels, [])
eq('OpenRouter R1 route: no Off, takes a token budget', levels('openrouter', { id: 'deepseek/deepseek-r1', reasoning: { options: ['off', 'on'] } }), { levels: ['low', 'medium', 'high', 'max'], recommended: 'medium', how: 'native', budgetTokens: true })
eq('llama.cpp GGUF whose header says it doesn’t think → none', levels('llamacpp', { id: 'qwen3-8b.gguf', thinks: false }).levels, [])
eq('reasoningOptions: llama.cpp no longer offers on/off for every GGUF', m.reasoningOptions('llamacpp', { id: 'x.gguf' }), [])

// ─── the thinking room main adds ─────────────────────────────────────────────
{
  const budgetSup = levels('lmstudio', { id: 'qwen3-8b', reasoning: { options: ['off', 'on'] } })
  eq('thinkingRoom: budget-forced Low = its 1024 budget', m.thinkingRoom('lmstudio', budgetSup, 'low'), 1024)
  eq('thinkingRoom: budget-forced Max = the Max headroom (no budget)', m.thinkingRoom('lmstudio', budgetSup, 'max'), 32768)
  eq('thinkingRoom: budget-forced Off = OFF_BUDGET (servers that ignore Off are cut there)', m.thinkingRoom('lmstudio', budgetSup, 'off'), m.OFF_BUDGET)
  eq('thinkingRoom: an exact budget (thinkingBudget 3000)', m.thinkingRoom('lmstudio', budgetSup, 'medium', 3000), 3000)
  eq('thinkingRoom: an exact budget is kept inside THINK_BUDGET', m.thinkingRoom('lmstudio', budgetSup, 'medium', 100000), m.THINK_BUDGET.max)
  eq('thinkingRoom: no effort = no room', m.thinkingRoom('lmstudio', budgetSup, undefined), 0)
  const gpt5 = levels('openai', 'gpt-5')
  eq('thinkingRoom: native High = 16384 headroom', m.thinkingRoom('openai', gpt5, 'high'), 16384)
  eq('thinkingRoom: native Off = none', m.thinkingRoom('openai', gpt5, 'off'), 0)
  eq('thinkingRoom: native, a budget it can’t take is ignored', m.thinkingRoom('openai', gpt5, 'high', 2000), 16384)
  eq('thinkingRoom: a level the model lacks runs at its nearest (o3 Off → Low)', m.thinkingRoom('openai', levels('openai', 'o3'), 'off'), m.EFFORT_HEADROOM.low)
  eq('thinkingRoom: Claude adaptive Medium = 16000', m.thinkingRoom('anthropic', levels('anthropic', 'claude-opus-4-8'), 'medium'), 16000)
  eq('thinkingRoom: Claude budget model Medium = 8192 budget_tokens', m.thinkingRoom('anthropic', levels('anthropic', 'claude-haiku-4-5'), 'medium'), 8192)
  eq('thinkingRoom: Claude budget model, exact 512 → budget_tokens’ 1024 minimum', m.thinkingRoom('anthropic', levels('anthropic', 'claude-haiku-4-5'), 'low', 512), 1024)
  eq('thinkingRoom: OpenRouter exact 5000 → 5000', m.thinkingRoom('openrouter', levels('openrouter', { id: 'x/y', reasoning: { options: ['off', 'on'] } }), 'high', 5000), 5000)
  eq('thinkingRoom: a model that doesn’t think = 0', m.thinkingRoom('openai', levels('openai', 'gpt-4o'), 'high'), 0)
  check('takesBudget: budget-forced, Claude budget models and OpenRouter — not OpenAI', m.takesBudget('lmstudio', 'qwen3-8b', budgetSup) && m.takesBudget('anthropic', 'claude-haiku-4-5', levels('anthropic', 'claude-haiku-4-5')) && !m.takesBudget('openai', 'gpt-5', gpt5))
  eq('thinkReserve: only where the server loads a context', m.thinkReserve('openai', 'high', 'native'), 0)
  eq('thinkReserve: budget-forced Medium = 4096', m.thinkReserve('llamacpp', 'medium', 'budget'), 4096)
  eq('thinkReserve: budget-forced Max = 16k (expected use)', m.thinkReserve('lmstudio', 'max', 'budget'), 16384)
  eq('thinkReserve: an exact budget wins', m.thinkReserve('ollama', 'low', 'budget', 2048), 2048)
  eq('thinkReserve: Off = 0', m.thinkReserve('ollama', 'off', 'budget'), 0)
  check('thinksAlways: QwQ / R1 / *-Thinking yes, Qwen3 hybrids no', m.thinksAlways('qwq-32b') && m.thinksAlways('DeepSeek-R1-0528') && m.thinksAlways('Qwen3-4B-Thinking-2507') && !m.thinksAlways('qwen3-8b'))
  eq('STORY_EFFORT = low', m.STORY_EFFORT, 'low')
}

// ─── harness effort values ───────────────────────────────────────────────────
eq('nearestHarnessValue: Medium on off/low/high/max → high (the higher on a tie)', m.nearestHarnessValue('medium', ['off', 'low', 'high', 'max']), 'high')
eq('nearestHarnessValue: Off on low/medium/high → low', m.nearestHarnessValue('off', ['low', 'medium', 'high']), 'low')
eq('nearestHarnessValue: Max on low/medium/high → high', m.nearestHarnessValue('max', ['low', 'medium', 'high']), 'high')
eq('nearestHarnessValue: Off prefers none over minimal', m.nearestHarnessValue('off', ['minimal', 'none', 'low']), 'none')
eq('nearestHarnessValue: Max prefers max over xhigh', m.nearestHarnessValue('max', ['high', 'xhigh', 'max']), 'max')
eq('nearestHarnessValue: keeps the harness’s own spelling', m.nearestHarnessValue('high', ['Low', 'High']), 'High')
eq('nearestHarnessValue: no levels → undefined', m.nearestHarnessValue('high', ['auto']), undefined)
eq('harnessEffortSupport: DeepSeek’s off/low/high/max, running at high', m.harnessEffortSupport(['off', 'low', 'high', 'max'], 'high'), { levels: ['off', 'low', 'high', 'max'], recommended: 'high', how: 'native' })
eq('harnessEffortSupport: none/minimal/low/medium/high/xhigh → every level, Medium when nothing runs yet', m.harnessEffortSupport(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']), { levels: ['off', 'low', 'medium', 'high', 'max'], recommended: 'medium', how: 'native' })
eq('harnessEffortSupport: no values (Gemini CLI) → no pill', m.harnessEffortSupport([]).levels, [])

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
