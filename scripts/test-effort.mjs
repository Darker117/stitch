// Thinking effort, end to end at the HTTP level: the real `runLlm` (src/main/services/llm, bundled with stubs for the
// Electron-only modules) against request-capturing mock servers for each protocol — OpenAI (official, OpenRouter,
// Gemini, LM Studio, generic), Anthropic, Ollama and llama.cpp — asserting the exact fields each level sends, the
// usage each reports, and budget forcing (thinking cut at the level's budget, then the turn continued: exactly after
// `</think>` on llama.cpp, with thinking off + the thoughts as notes elsewhere). No network beyond 127.0.0.1.
// Run: node scripts/test-effort.mjs
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'effort-'))
const out = join(dir, 'llm.mjs')
const STUBS = {
  store: `export const db = (name) => ({ get: (id) => (globalThis.__db[name] ?? {})[id], list: () => Object.values(globalThis.__db[name] ?? {}), put: () => {}, patch: () => {} })`,
  settings: `export const getSecret = () => undefined; export const getSettings = () => ({})`,
  ipc: `export const emit = () => {}; export const handle = () => {}`,
  // `llamaModelInfo` = what the GGUF header says (`__llamaInfo[id]`); unset = not read, so the name decides.
  llama: `export const llamaModels = () => []; export const llamaModelInfo = (id) => (globalThis.__llamaInfo ?? {})[id]; export const llamaReady = async () => {}; export const llamaState = () => globalThis.__llama ?? { state: 'stopped' }`
}
await build({
  stdin: { contents: `export { runLlm } from './src/main/services/llm/index.ts'; export { continuedPrompt } from './src/main/services/llm/budget.ts'`, resolveDir: root, loader: 'ts' },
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
        b.onResolve({ filter: /^\.\.\/\.\.\/(store|settings|ipc)$|^\.\.\/llama$/ }, (a) => ({ path: a.path.replace(/^.*\//, ''), namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
      }
    }
  ]
})
const { runLlm, continuedPrompt } = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}

// ─── mock servers ────────────────────────────────────────────────────────────
const seen = []
const sse = (res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-ratelimit-limit-requests': '5000', 'x-ratelimit-remaining-requests': '4999', 'anthropic-ratelimit-tokens-limit': '2000000', 'anthropic-ratelimit-tokens-remaining': '1990000' })
  return (obj) => res.write(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`)
}
/** Thinking stream length the mock produces when thinking is on (long enough to hit any budget). */
const THINK = 20000

function openAiReply(body, res) {
  const send = sse(res)
  const sys = (body.messages ?? []).find((m) => m.role === 'system')?.content ?? ''
  const off = body.chat_template_kwargs?.enable_thinking === false || ['none', 'minimal'].includes(body.reasoning_effort) || body.reasoning?.effort === 'none'
  const continuing = sys.includes('<thinking>')
  let i = 0
  const step = () => {
    if (res.destroyed) return
    if (!off && !continuing && i < THINK) {
      for (let k = 0; k < 50 && i < THINK; k++, i++) send({ choices: [{ delta: { reasoning_content: ' t' } }] })
      return setImmediate(step)
    }
    send({ choices: [{ delta: { content: continuing ? 'Answer after the budget.' : 'Answer.' }, finish_reason: 'stop' }] })
    if (body.stream_options?.include_usage || body.usage?.include) send({ choices: [], usage: { prompt_tokens: 1234, completion_tokens: 56, completion_tokens_details: { reasoning_tokens: off ? 0 : 40 } } })
    send('[DONE]')
    res.end()
  }
  step()
}

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {}
    seen.push({ url: req.url, body })
    if (req.url.endsWith('/chat/completions')) return openAiReply(body, res)
    if (req.url === '/props') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ chat_template: globalThis.__template ?? '{{ messages }}' }))
    }
    if (req.url === '/apply-template') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ prompt: '<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n' }))
    }
    if (req.url === '/completion') {
      const send = sse(res)
      send({ content: 'Exact continuation.' })
      send({ content: '', stop: true, stop_type: 'eos', tokens_evaluated: 1300, tokens_predicted: 7 })
      return res.end()
    }
    if (req.url === '/v1/messages') {
      const send = sse(res)
      const thinking = !!body.thinking && body.thinking.type !== 'disabled' && body.thinking.type !== 'between_tools'
      send({ type: 'message_start', message: { usage: { input_tokens: 900, cache_read_input_tokens: 100, output_tokens: 1 } } })
      if (thinking) {
        send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
        send({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me think.' } })
        send({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc' } })
      }
      send({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
      send({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Claude answer.' } })
      send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 77 } })
      return res.end()
    }
    if (req.url === '/api/chat') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      const sys = (body.messages ?? []).find((m) => m.role === 'system')?.content ?? ''
      const thinking = body.think !== false && !sys.includes('<thinking>')
      let i = 0
      const step = () => {
        if (res.destroyed) return
        if (thinking && i < THINK) {
          for (let k = 0; k < 50 && i < THINK; k++, i++) res.write(JSON.stringify({ message: { thinking: ' t' } }) + '\n')
          return setImmediate(step)
        }
        res.write(JSON.stringify({ message: { content: sys.includes('<thinking>') ? 'Ollama after budget.' : 'Ollama answer.' } }) + '\n')
        res.write(JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 321, eval_count: 12 }) + '\n')
        res.end()
      }
      return step()
    }
    res.writeHead(404).end()
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

const conn = (id, kind, models, baseUrl = `${base}/v1`) => ({ id, category: 'llm', kind, name: id, enabled: true, baseUrl, hasKey: false, models })
globalThis.__db = {
  connectors: Object.fromEntries(
    [
      conn('oa', 'openai', [{ id: 'gpt-5' }, { id: 'o3' }, { id: 'gpt-4o' }]),
      conn('or', 'openrouter', [{ id: 'anthropic/claude-sonnet-4.5', reasoning: { options: ['off', 'on'] } }]),
      conn('gm', 'gemini', [{ id: 'gemini-2.5-flash' }]),
      conn('lms', 'lmstudio', [{ id: 'qwen3-4b', reasoning: { options: ['off', 'on'] } }, { id: 'openai/gpt-oss-20b', reasoning: { options: ['low', 'medium', 'high'] } }]),
      conn('gen', 'openai-compatible', [{ id: 'local-model' }, { id: 'qwen3-8b' }]),
      conn('lc', 'llamacpp', [], `${base}/v1`),
      conn('an', 'anthropic', [{ id: 'claude-opus-4-8' }, { id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }, { id: 'claude-haiku-4-5' }, { id: 'claude-sonnet-4-6' }], base),
      conn('ol', 'ollama', [{ id: 'qwen3:8b', reasoning: { options: ['off', 'on'] } }, { id: 'gpt-oss:20b', reasoning: { options: ['off', 'on'] } }], base)
    ].map((c) => [c.id, c])
  )
}

const sink = () => {
  const s = { text: '', reasoning: '' }
  return { s, sink: { text: (t) => (s.text += t), reasoning: (t) => (s.reasoning += t), reset: (c, r) => ((s.text = c), (s.reasoning = r)) } }
}
async function run(connectorId, model, effort, extra = {}) {
  seen.length = 0
  const { s, sink: k } = sink()
  const res = await runLlm({ connectorId, model, messages: [{ role: 'user', content: 'Hi' }], maxTokens: 1000, temperature: 0.7, topP: 0.9, ...(effort ? { effort } : {}), ...extra }, k, new AbortController().signal)
  return { res, s, reqs: seen.map((x) => ({ ...x })) }
}
const firstBody = (r, path) => r.reqs.find((x) => x.url.endsWith(path))?.body ?? {}

// ─── OpenAI family ───────────────────────────────────────────────────────────
for (const [e, want] of [['off', 'minimal'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['max', 'high']]) {
  const r = await run('oa', 'gpt-5', e)
  check(`OpenAI gpt-5 ${e} → reasoning_effort "${want}"`, firstBody(r, '/chat/completions').reasoning_effort === want, JSON.stringify(firstBody(r, '/chat/completions')))
}
{
  const r = await run('oa', 'o3', 'off')
  check('OpenAI o3 off (no "minimal" there) → its lowest, low', firstBody(r, '/chat/completions').reasoning_effort === 'low')
  const n = await run('oa', 'gpt-4o', 'high')
  check('OpenAI gpt-4o (not a reasoning model) → no effort field', !('reasoning_effort' in firstBody(n, '/chat/completions')))
  check('OpenAI usage reported (prompt 1234 / completion 56 / reasoning 40)', r.res.usage?.input === 1234 && r.res.usage?.output === 56 && r.res.usage?.reported === true, JSON.stringify(r.res.usage))
  check('OpenAI stream_options.include_usage sent', firstBody(r, '/chat/completions').stream_options?.include_usage === true)
  check('rate limits read from x-ratelimit-* headers', r.res.rateLimits?.requests?.remaining === 4999, JSON.stringify(r.res.rateLimits))
  const hi = await run('oa', 'gpt-5', 'high')
  check('thinking gets room on top of the reply: gpt-5 high → max_completion_tokens 1000 + 16384', firstBody(hi, '/chat/completions').max_completion_tokens === 17384, String(firstBody(hi, '/chat/completions').max_completion_tokens))
  const lo = await run('lms', 'qwen3-4b', 'low')
  check('…budget-forced low → max_tokens 1000 + its 1024 budget', firstBody(lo, '/chat/completions').max_tokens === 2024, String(firstBody(lo, '/chat/completions').max_tokens))
}
for (const [e, want] of [['off', { effort: 'none' }], ['low', { effort: 'low' }], ['high', { effort: 'high' }], ['max', { max_tokens: 32000 }]]) {
  const r = await run('or', 'anthropic/claude-sonnet-4.5', e)
  check(`OpenRouter ${e} → reasoning ${JSON.stringify(want)}`, JSON.stringify(firstBody(r, '/chat/completions').reasoning) === JSON.stringify(want), JSON.stringify(firstBody(r, '/chat/completions').reasoning))
}
for (const [e, want] of [['off', 'none'], ['medium', 'medium'], ['max', 'high']]) {
  const r = await run('gm', 'gemini-2.5-flash', e)
  check(`Gemini ${e} → reasoning_effort "${want}"`, firstBody(r, '/chat/completions').reasoning_effort === want)
}
{
  const r = await run('lms', 'openai/gpt-oss-20b', 'high')
  check('LM Studio gpt-oss (has levels) high → reasoning_effort "high", no budget cut', firstBody(r, '/chat/completions').reasoning_effort === 'high' && !r.res.forced && r.reqs.length === 1)
  const off = await run('lms', 'qwen3-4b', 'off')
  check('LM Studio on/off model, off → reasoning_effort "none", no thinking', firstBody(off, '/chat/completions').reasoning_effort === 'none' && !off.res.reasoning)
}

// ─── budget forcing ──────────────────────────────────────────────────────────
const tokens = (r) => r.res.usage?.reasoning ?? 0
const budgets = {}
for (const e of ['low', 'medium', 'high']) {
  const r = await run('lms', 'qwen3-4b', e)
  budgets[e] = tokens(r)
  const second = r.reqs.filter((x) => x.url.endsWith('/chat/completions'))[1]?.body
  check(`LM Studio qwen3 ${e}: thinking cut near its budget (${tokens(r)} tokens), continued with thinking off + notes`, r.res.forced === true && !!second && second.reasoning_effort === 'none' && second.messages[0].content.includes('<thinking>') && r.res.text.includes('after the budget'), JSON.stringify({ forced: r.res.forced, t: tokens(r), second: !!second }))
}
check('…and Low < Medium < High thinks less', budgets.low < budgets.medium && budgets.medium < budgets.high, JSON.stringify(budgets))
check('…each within 10% of its budget (1024 / 4096 / 12288)', Math.abs(budgets.low - 1024) < 103 && Math.abs(budgets.medium - 4096) < 410 && Math.abs(budgets.high - 12288) < 1229, JSON.stringify(budgets))
{
  const r = await run('lms', 'qwen3-4b', 'max')
  check('LM Studio qwen3 max → no cut (thinks as long as it wants)', !r.res.forced && r.s.reasoning.length >= 19000 * 2, String(r.s.reasoning.length))
}
{
  globalThis.__llama = { state: 'running', modelId: 'qwen3-4b', port: server.address().port }
  const r = await run('lc', 'qwen3-4b', 'low')
  const tpl = r.reqs.find((x) => x.url === '/apply-template')
  const comp = r.reqs.find((x) => x.url === '/completion')?.body
  check('llama.cpp qwen3 low: first request enable_thinking true', firstBody(r, '/chat/completions').chat_template_kwargs?.enable_thinking === true)
  check('llama.cpp budget: exact continuation — /apply-template then /completion with the thinking closed by </think>', !!tpl && !!comp && comp.prompt.startsWith('<|im_start|>user') && comp.prompt.includes('<think>\nt t') && comp.prompt.endsWith('\n</think>\n\n') && r.res.text === 'Exact continuation.', comp?.prompt?.slice(-60))
  check('…usage: the continuation’s prompt (1300) + thinking counted', r.res.usage?.input === 1300 && (r.res.usage?.reasoning ?? 0) >= 1000, JSON.stringify(r.res.usage))
  const off = await run('lc', 'qwen3-4b', 'off')
  check('llama.cpp off → chat_template_kwargs.enable_thinking false', firstBody(off, '/chat/completions').chat_template_kwargs?.enable_thinking === false)
  const oss = await run('lc', 'gpt-oss-20b', 'medium')
  check('llama.cpp gpt-oss medium → chat_template_kwargs.reasoning_effort "medium"', firstBody(oss, '/chat/completions').chat_template_kwargs?.reasoning_effort === 'medium')
  // A GGUF whose file name doesn't say what it is: its header says it thinks (`thinks`), the loaded template decides
  // how to continue (`/props` chat_template).
  globalThis.__llamaInfo = { 'Ternary-Bonsai-4B-F16.gguf': { id: 'Ternary-Bonsai-4B-F16.gguf', thinks: true, reasoning: { options: ['off', 'on'] } }, 'plain-model.gguf': { id: 'plain-model.gguf', thinks: false } }
  globalThis.__template = '{%- if enable_thinking %}<think>{% endif %} … </think>'
  const named = await run('lc', 'Ternary-Bonsai-4B-F16.gguf', 'low')
  check('llama.cpp, unnamed GGUF whose template has </think> → exact continuation', !!named.reqs.find((x) => x.url === '/completion') && named.res.text === 'Exact continuation.', named.res.text)
  globalThis.__template = '<start_of_turn>model\n'
  const other = await run('lc', 'gemma-4-e4b.gguf', 'low')
  check('…template without </think> → generic continuation (thinking off + notes), never a stray </think>', !other.reqs.find((x) => x.url === '/completion') && other.res.text.includes('after the budget'), other.res.text)
  delete globalThis.__template
  const plain = await run('lc', 'plain-model.gguf', 'high')
  check('llama.cpp GGUF whose template doesn’t think → no effort at all (no chat_template_kwargs, no budget cut)', !('chat_template_kwargs' in firstBody(plain, '/chat/completions')) && !plain.res.forced && plain.reqs.filter((x) => x.url.endsWith('/chat/completions')).length === 1, JSON.stringify(firstBody(plain, '/chat/completions')).slice(0, 200))
  const A = '<|im_start|>assistant\n'
  check('continuedPrompt: template that opened <think> → thinking + </think>', continuedPrompt(`${A}<think>\n`, ' a b ') === `${A}<think>\na b\n</think>\n\n`)
  check('…template that closed an empty think block → replaced, never two blocks', continuedPrompt(`${A}<think>\n\n</think>\n\n`, 'a b') === `${A}<think>\na b\n</think>\n\n`)
  check('…plain template → <think> opened for the thinking', continuedPrompt(A, 'a b') === `${A}<think>\na b\n</think>\n\n`)
}
{
  const r = await run('gen', 'qwen3-8b', 'low')
  check('generic OpenAI-compatible thinking model (by name) low: budget-forced too (generic continuation)', r.res.forced === true && Math.abs(tokens(r) - 1024) < 103)
  const n = await run('gen', 'local-model', 'low')
  check('generic OpenAI-compatible model not known to think → no effort, no cut', !n.res.forced && !('chat_template_kwargs' in firstBody(n, '/chat/completions')))
}

// ─── Anthropic ───────────────────────────────────────────────────────────────
{
  const a = (r) => firstBody(r, '/v1/messages')
  const off48 = await run('an', 'claude-opus-4-8', 'off')
  check('Claude Opus 4.8 off → thinking {type: disabled}, no effort', a(off48).thinking?.type === 'disabled' && !a(off48).output_config)
  const hi48 = await run('an', 'claude-opus-4-8', 'high')
  check('Claude Opus 4.8 high → adaptive (summarized) + output_config.effort high, max_tokens raised', a(hi48).thinking?.type === 'adaptive' && a(hi48).thinking.display === 'summarized' && a(hi48).output_config?.effort === 'high' && a(hi48).max_tokens > 1000)
  check('…no sampling parameters on Opus 4.8 (removed there)', !('temperature' in a(hi48)) && !('top_p' in a(hi48)))
  check('…thinking + signature captured, usage = 900 + 100 cached / 77 out', hi48.res.thinkingBlocks?.[0]?.signature === 'sig-abc' && hi48.res.reasoning === 'Let me think.' && hi48.res.usage?.input === 1000 && hi48.res.usage?.output === 77 && hi48.res.usage?.cached === 100, JSON.stringify({ tb: hi48.res.thinkingBlocks, u: hi48.res.usage }))
  check('…rate limits from anthropic-ratelimit-* headers', hi48.res.rateLimits?.tokens?.remaining === 1990000)
  const mx = await run('an', 'claude-opus-4-8', 'max')
  check('Claude max → output_config.effort max', a(mx).output_config?.effort === 'max')
  const off55 = await run('an', 'claude-opus-5-5', 'off')
  check('Claude Opus 5.5 (thinking can’t be switched off) off → its lowest level: adaptive + effort low', a(off55).thinking?.type === 'adaptive' && a(off55).output_config?.effort === 'low', JSON.stringify(a(off55)).slice(0, 200))
  const offS55 = await run('an', 'claude-sonnet-5-5', 'off')
  check('Claude Sonnet 5.5 off → thinking {type: between_tools} + effort low', a(offS55).thinking?.type === 'between_tools' && a(offS55).output_config?.effort === 'low')
  const hk = await run('an', 'claude-haiku-4-5', 'medium')
  check('Claude Haiku 4.5 medium → thinking enabled, budget_tokens 8192, max_tokens above it, no temperature', a(hk).thinking?.type === 'enabled' && a(hk).thinking.budget_tokens === 8192 && a(hk).max_tokens > 8192 && !('temperature' in a(hk)))
  const hkOff = await run('an', 'claude-haiku-4-5', 'off')
  check('Claude Haiku 4.5 off → no thinking, temperature kept', !a(hkOff).thinking && a(hkOff).temperature === 0.7)
  const s46 = await run('an', 'claude-sonnet-4-6', 'low')
  check('Claude Sonnet 4.6 low with thinking → top_p 0.9 dropped (needs ≥ 0.95), no temperature', a(s46).thinking?.type === 'adaptive' && !('top_p' in a(s46)) && !('temperature' in a(s46)))
  // A tool loop passes the thinking blocks back unchanged.
  seen.length = 0
  await runLlm(
    {
      connectorId: 'an',
      model: 'claude-opus-4-8',
      effort: 'medium',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'x', args: {} }], thinkingBlocks: [{ thinking: 'Plan.', signature: 'sig-1' }] },
        { role: 'tool', content: '{}', toolCallId: 't1' }
      ]
    },
    sink().sink,
    new AbortController().signal
  )
  const loop = seen[0]?.body?.messages?.[1]?.content ?? []
  check('Claude tool loop: thinking block (with signature) goes first in the assistant turn', loop[0]?.type === 'thinking' && loop[0]?.signature === 'sig-1' && loop[1]?.type === 'tool_use', JSON.stringify(loop))
}

// ─── Ollama ──────────────────────────────────────────────────────────────────
{
  const off = await run('ol', 'qwen3:8b', 'off')
  check('Ollama qwen3 off → think false', firstBody(off, '/api/chat').think === false)
  const lo = await run('ol', 'qwen3:8b', 'low')
  const second = lo.reqs.filter((x) => x.url === '/api/chat')[1]?.body
  check('Ollama qwen3 low → think true, cut at ~1024, continued with think false + notes', firstBody(lo, '/api/chat').think === true && lo.res.forced && second?.think === false && lo.res.text.includes('after budget') && Math.abs(tokens(lo) - 1024) < 103, JSON.stringify({ t: tokens(lo), forced: lo.res.forced }))
  check('Ollama usage from prompt_eval_count / eval_count', off.res.usage?.input === 321 && off.res.usage?.output === 12)
  const oss = await run('ol', 'gpt-oss:20b', 'high')
  check('Ollama gpt-oss high → think "high" (levels, no budget cut)', firstBody(oss, '/api/chat').think === 'high' && !oss.res.forced)
}

server.close()
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
