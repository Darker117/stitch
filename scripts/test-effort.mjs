// Thinking effort, end to end at the HTTP level: the real `runLlm` (src/main/services/llm, bundled with stubs for the
// Electron-only modules) against request-capturing mock servers for each protocol — OpenAI (official, OpenRouter,
// Gemini, LM Studio, generic), Anthropic, Ollama and llama.cpp — asserting the exact fields each level sends, the
// usage each reports, and budget forcing (thinking cut at the level's budget, then the turn continued: exactly after
// `</think>` on llama.cpp, with thinking off + the thoughts as notes elsewhere). No network beyond 127.0.0.1.
// Run: node scripts/test-effort.mjs
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Inside the repo so the bundle finds what stays external (undici) in node_modules.
mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
const dir = mkdtempSync(join(root, 'node_modules', '.cache', 'effort-'))
const out = join(dir, 'llm.mjs')
const STUBS = {
  store: `export const db = (name) => ({ get: (id) => (globalThis.__db[name] ?? {})[id], list: () => Object.values(globalThis.__db[name] ?? {}), put: () => {}, patch: () => {} })`,
  settings: `export const getSecret = () => undefined; export const getSettings = () => globalThis.__settings ?? {}`,
  ipc: `export const emit = () => {}; export const handle = () => {}`,
  // `llamaModelInfo` = what the GGUF header says (`__llamaInfo[id]`); unset = not read, so the name decides.
  llama: `export const ggufLoaded = async () => {}; export const llamaModels = () => []; export const llamaModelInfo = (id) => (globalThis.__llamaInfo ?? {})[id]; export const llamaReady = async () => {}; export const llamaState = () => globalThis.__llama ?? { state: 'stopped' }; export const llamaMayServe = () => true; export const NOT_LOADED = 'not loaded'`,
  electron: `export const app = { getPath: () => globalThis.__tmp }; export const shell = {}`
}
await build({
  stdin: {
    contents: [
      `export { runLlm } from './src/main/services/llm/index.ts'`,
      `export { continuedPrompt } from './src/main/services/llm/budget.ts'`,
      `export { ThinkSplitter } from './src/main/services/llm/think.ts'`,
      `export { capFromError, roomFromError } from './src/main/services/llm/common.ts'`,
      `export { sized, bridgeModels } from './src/main/services/agents/model-bridge.ts'`,
      `export { listOpenAiModels } from './src/main/services/llm/openai.ts'`,
      `export { effortSupport } from './src/shared/llm-params.ts'`
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  alias: { '@shared': join(root, 'src/shared') },
  // CommonJS that an ESM bundle can't inline (dynamic requires): Node loads it from node_modules.
  external: ['undici'],
  logLevel: 'error',
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^\.\.\/\.\.\/(store|settings|ipc)$|^\.\.\/llama$|^electron$/ }, (a) => ({ path: a.path.replace(/^.*\//, ''), namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
      }
    }
  ]
})
const { runLlm, continuedPrompt, ThinkSplitter, capFromError, roomFromError, sized, bridgeModels, listOpenAiModels, effortSupport } = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
globalThis.__tmp = tmpdir()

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

/** The text of a message (string, or OpenAI content parts). */
const textOf = (m) => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((p) => p.text ?? '').join('') : '')
/** A continuation carries the thinking so far as notes after the last message. */
const continuingOf = (messages) => textOf((messages ?? [])[(messages ?? []).length - 1]).includes('<thinking>')

// Mock models (by name): `stubborn` ignores Off, `always-thinks` thinks even when continued, `long-writer` writes 200
// words, `raw-think` writes Mistral's [THINK] block as text. Every model stops at its max tokens ('length').
function openAiReply(body, res) {
  const send = sse(res)
  const stubborn = /stubborn|always-thinks/.test(body.model)
  const thinks = !/plain-model|local-model|picky|cap-test|gpt-4o|gpt-5-chat/.test(body.model)
  const off = !thinks || (!stubborn && (body.chat_template_kwargs?.enable_thinking === false || ['none', 'minimal'].includes(body.reasoning_effort) || body.reasoning?.effort === 'none'))
  const continuing = continuingOf(body.messages) && !/always-thinks/.test(body.model)
  const cap = body.max_completion_tokens ?? body.max_tokens ?? Infinity
  const usage = (out) => (body.stream_options?.include_usage || body.usage?.include ? send({ choices: [], usage: { prompt_tokens: 1234, completion_tokens: out, completion_tokens_details: { reasoning_tokens: off ? 0 : 40 } } }) : undefined)
  if (body.model === 'long-writer') {
    for (let k = 0; k < 200 && !res.destroyed; k++) send({ choices: [{ delta: { content: ' word' } }] })
    send({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    send('[DONE]')
    return res.end()
  }
  // A local server whose context fills up: it stops ('length') after 100 tokens of thinking, well before its cap.
  if (body.model === 'ctx-full') {
    for (let k = 0; k < 100; k++) send({ choices: [{ delta: { reasoning_content: ' t' } }] })
    send({ choices: [{ delta: {}, finish_reason: 'length' }] })
    usage(100)
    send('[DONE]')
    return res.end()
  }
  if (body.model === 'raw-think') {
    for (const c of ['[THI', 'NK]plan it', '[/THI', 'NK]Answer.']) send({ choices: [{ delta: { content: c } }] })
    send({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    send('[DONE]')
    return res.end()
  }
  let i = 0
  const step = () => {
    if (res.destroyed) return
    if (!off && !continuing && i < THINK) {
      for (let k = 0; k < 50 && i < THINK && i < cap; k++, i++) send({ choices: [{ delta: { reasoning_content: ' t' } }] })
      if (i >= cap) {
        send({ choices: [{ delta: {}, finish_reason: 'length' }] })
        usage(cap)
        send('[DONE]')
        return res.end()
      }
      return setImmediate(step)
    }
    send({ choices: [{ delta: { content: continuing ? 'Answer after the budget.' : 'Answer.' }, finish_reason: 'stop' }] })
    usage(56)
    send('[DONE]')
    res.end()
  }
  step()
}

const fail = (res, message) => {
  res.writeHead(400, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message } }))
}

// Abliteration's Chat Completions schema (docs.abliteration.ai, `additionalProperties: false`): any other field is a
// 422 with FastAPI's detail list. Its /v1/models carries context, output cap, inputs, samplers and access.
const ABL_FIELDS = new Set(['model', 'messages', 'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'stop', 'seed', 'n', 'frequency_penalty', 'presence_penalty', 'logit_bias', 'logprobs', 'top_logprobs', 'prompt_logprobs', 'stream', 'stream_options', 'tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call', 'response_format', 'reasoning_effort', 'reasoning', 'include_reasoning', 'thinking', 'prompt_cache_key', 'prompt_cache_retention', 'policy_ids', 'web_search_options', 'modalities', 'verbosity', 'audio', 'prediction', 'metadata', 'store', 'service_tier', 'cache_salt', 'safety_identifier', 'user', 'structuredOutputs'])
const ABL_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode']
const ablModel = (id, name, ctx, out, inputs, extra = {}) => ({ id, object: 'model', owned_by: 'abliteration.ai', name, display_name: name, access: { required_checks: [], available: true, locked: false, missing_requirements: [] }, created: 1, input_modalities: inputs, output_modalities: ['text'], pricing: { prompt: '0', completion: '0', image: '0', request: '0', input_cache_read: '0' }, supported_sampling_parameters: ['temperature', 'top_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'seed'], supported_features: ['tools', 'reasoning'], is_ready: true, quantization: 'fp8', context_length: ctx, max_output_length: out, root: id, ...extra })
function ablReply(url, body, res) {
  const json = (status, obj) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(JSON.stringify(obj)))
  if (url === '/abl-down/v1/models') return json(503, { error: { code: 'unavailable', message: 'Down for maintenance', type: 'provider_error', request_id: 'r1' } })
  // What the real one answers without a key (checked against api.abliteration.ai).
  if (url === '/abl-nokey/v1/models') return json(401, { error: { code: 'missing_api_key', doc_url: null, message: 'Provide an API key using Authorization: Bearer <API key> or x-api-key: <API key>.', param: null, type: 'auth_error' } })
  if (url === '/abl/v1/models')
    return json(200, {
      object: 'list',
      data: [
        ablModel('abliterated-model-large-flash', 'Abliterated Large Flash', 1048576, 262144, ['text', 'image']),
        ablModel('abliterated-model-large-v2', 'Abliterated Large v2', 1000000, 999990, ['text']),
        ablModel('abliterated-model-preview', 'Abliterated Preview', 131072, 32768, ['text'], { access: { required_checks: ['tier'], available: false, locked: true, missing_requirements: ['Tier 2'] } })
      ]
    })
  const extra = Object.keys(body).filter((k) => !ABL_FIELDS.has(k))
  if (body.model === 'abl-no-seed' && 'seed' in body) extra.push('seed')
  if (extra.length) return json(422, { detail: extra.map((k) => ({ type: 'extra_forbidden', loc: ['body', k], msg: 'Extra inputs are not permitted', input: body[k] })) })
  if (body.reasoning_effort !== undefined && !ABL_EFFORTS.includes(body.reasoning_effort)) return json(422, { detail: [{ type: 'enum', loc: ['body', 'reasoning_effort'], msg: 'Input should be one of …' }] })
  if (body.model === 'abliterated-model' && body.reasoning_effort === 'max') return json(400, { error: { code: 'invalid_effort', message: 'abliterated-model accepts reasoning effort up to xhigh', type: 'validation_error', request_id: 'r2' } })
  return openAiReply(body, res)
}

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {}
    seen.push({ url: req.url, body })
    const asked = body.max_completion_tokens ?? body.max_tokens
    if (body.model === 'cap-test' && asked > 16384) return fail(res, `max_tokens is too large: ${asked}. This model supports at most 16384 completion tokens, whereas you provided ${asked}.`)
    if (body.model === 'picky' && 'temperature' in body) return fail(res, 'Unsupported parameter: temperature')
    if (body.model === 'claude-overflow' && body.max_tokens > 10000) return fail(res, 'input length and `max_tokens` exceed context limit: 188000 + 40000 > 200000, decrease input length or `max_tokens` and try again')
    if (req.url.startsWith('/abl')) return ablReply(req.url, body, res)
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
      const continuing = continuingOf(body.messages)
      const thinking = body.think !== false && !continuing
      let i = 0
      const step = () => {
        if (res.destroyed) return
        if (thinking && i < THINK) {
          for (let k = 0; k < 50 && i < THINK; k++, i++) res.write(JSON.stringify({ message: { thinking: ' t' } }) + '\n')
          return setImmediate(step)
        }
        res.write(JSON.stringify({ message: { content: continuing ? 'Ollama after budget.' : 'Ollama answer.' } }) + '\n')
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
      conn('oa', 'openai', [{ id: 'gpt-5' }, { id: 'o3' }, { id: 'gpt-4o' }, { id: 'gpt-5.1' }, { id: 'gpt-5.2' }, { id: 'gpt-5-chat-latest' }, { id: 'cap-test' }]),
      conn('or', 'openrouter', [{ id: 'anthropic/claude-sonnet-4.5', reasoning: { options: ['off', 'on'] } }, { id: 'deepseek/deepseek-r1', reasoning: { options: ['off', 'on'] }, maxOutput: 8000 }]),
      conn('gm', 'gemini', [{ id: 'gemini-2.5-flash' }, { id: 'gemini-2.5-pro' }]),
      conn('abl', 'abliteration', [{ id: 'abliterated-model-large-flash', thinks: true, maxOutput: 262144 }, { id: 'abliterated-model', thinks: true }, { id: 'abliterated-model-large-v2', thinks: true }, { id: 'abl-no-seed', thinks: true }], `${base}/abl/v1`),
      conn('abl-down', 'abliteration', [], `${base}/abl-down/v1`),
      conn('abl-nokey', 'abliteration', [], `${base}/abl-nokey/v1`),
      conn('lms', 'lmstudio', [
        { id: 'qwen3-4b', reasoning: { options: ['off', 'on'] }, contextLength: 131072 },
        { id: 'openai/gpt-oss-20b', reasoning: { options: ['low', 'medium', 'high'] } },
        { id: 'deepseek-r1-distill-qwen-7b' },
        { id: 'picky' },
        { id: 'ctx-full' }
      ]),
      conn('gen', 'openai-compatible', [{ id: 'local-model' }, { id: 'qwen3-8b' }, { id: 'qwq-32b' }, { id: 'qwen3-stubborn' }, { id: 'qwq-always-thinks' }, { id: 'long-writer' }, { id: 'raw-think' }]),
      conn('lc', 'llamacpp', [], `${base}/v1`),
      conn(
        'an',
        'anthropic',
        [{ id: 'claude-opus-4-8' }, { id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }, { id: 'claude-haiku-4-5' }, { id: 'claude-sonnet-4-6' }, { id: 'claude-haiku-5-5' }, { id: 'claude-sonnet-4-5' }, { id: 'claude-capped', maxOutput: 8192 }, { id: 'claude-overflow' }],
        base
      ),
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
  const r = await run('oa', 'o3', 'off', { maxTokens: 20000 })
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
{
  // A JSON schema constrains the reply where the server does it (the mind's slow work on small models).
  const schema = { type: 'object', properties: { feeling: { type: 'string' } }, required: ['feeling'] }
  const lm = await run('lms', 'qwen3-4b', 'low', { jsonSchema: schema })
  check('json schema → LM Studio response_format json_schema with it', JSON.stringify(firstBody(lm, '/chat/completions').response_format) === JSON.stringify({ type: 'json_schema', json_schema: { name: 'reply', schema } }), JSON.stringify(firstBody(lm, '/chat/completions').response_format))
  const gen = await run('gen', 'local-model', undefined, { jsonSchema: schema })
  check('…an OpenAI-compatible server too', firstBody(gen, '/chat/completions').response_format?.json_schema?.schema?.required?.[0] === 'feeling')
  const plain = await run('gen', 'local-model', undefined, { json: true })
  check('…plain JSON mode stays json_object', firstBody(plain, '/chat/completions').response_format?.type === 'json_object')
  const ol = await run('ol', 'qwen3:8b', 'off', { jsonSchema: schema })
  check('…Ollama gets it as format', JSON.stringify(firstBody(ol, '/api/chat').format) === JSON.stringify(schema), JSON.stringify(firstBody(ol, '/api/chat').format))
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
  const r = await run('lms', 'openai/gpt-oss-20b', 'high', { maxTokens: 4000 })
  check('LM Studio gpt-oss (has levels) high → reasoning_effort "high", no budget cut', firstBody(r, '/chat/completions').reasoning_effort === 'high' && !r.res.forced && r.reqs.length === 1, JSON.stringify({ f: r.res.forced, n: r.reqs.length }))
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
  check(`LM Studio qwen3 ${e}: thinking cut near its budget (${tokens(r)} tokens), continued with thinking off + notes`, r.res.forced === true && !!second && second.reasoning_effort === 'none' && continuingOf(second.messages) && r.res.text.includes('after the budget'), JSON.stringify({ forced: r.res.forced, t: tokens(r), second: !!second }))
  if (e === 'medium') {
    const msgs = second?.messages ?? []
    check('…the notes go after the last message (onto the user’s turn), never into the system prompt (the prompt cache holds)', msgs.length === 1 && msgs[0].role === 'user' && msgs[0].content.startsWith('Hi\n\n') && !msgs.some((m) => m.role === 'system'), JSON.stringify(msgs).slice(0, 200))
    check('…the continuation gets the reply’s own cap (1000), not the one with thinking room on top', second?.max_tokens === 1000, String(second?.max_tokens))
  }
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

// ─── levels per model ────────────────────────────────────────────────────────
{
  const g = await run('oa', 'gpt-5', 'high')
  check('OpenAI reasoning model: no temperature / top_p sent (they 400)', !('temperature' in firstBody(g, '/chat/completions')) && !('top_p' in firstBody(g, '/chat/completions')))
  const o51 = await run('oa', 'gpt-5.1', 'off')
  check('OpenAI gpt-5.1 off → reasoning_effort "none"', firstBody(o51, '/chat/completions').reasoning_effort === 'none', firstBody(o51, '/chat/completions').reasoning_effort)
  const o52 = await run('oa', 'gpt-5.2', 'max')
  check('OpenAI gpt-5.2 max → reasoning_effort "xhigh"', firstBody(o52, '/chat/completions').reasoning_effort === 'xhigh')
  const chat = await run('oa', 'gpt-5-chat-latest', 'high')
  check('OpenAI gpt-5-chat-latest → no effort field (it takes none), temperature kept', !('reasoning_effort' in firstBody(chat, '/chat/completions')) && firstBody(chat, '/chat/completions').temperature === 0.7)
  const pro = await run('gm', 'gemini-2.5-pro', 'off')
  check('Gemini 2.5 Pro off (it can’t stop thinking) → reasoning_effort "low", never "none"', firstBody(pro, '/chat/completions').reasoning_effort === 'low', firstBody(pro, '/chat/completions').reasoning_effort)
  const qwq = await run('gen', 'qwq-32b', 'off')
  check('generic QwQ (always thinks) off → its lowest level: budget-forced at ~1024', qwq.res.forced === true && Math.abs(tokens(qwq) - 1024) < 103, JSON.stringify({ t: tokens(qwq), f: qwq.res.forced }))
  const r1 = await run('lms', 'deepseek-r1-distill-qwen-7b', 'low')
  check('LM Studio R1 distill the server lists no reasoning for → budget-forced by name (~1024)', r1.res.forced === true && Math.abs(tokens(r1) - 1024) < 103 && firstBody(r1, '/chat/completions').max_tokens === 2024, JSON.stringify({ t: tokens(r1), max: firstBody(r1, '/chat/completions').max_tokens }))
  const stub = await run('gen', 'qwen3-stubborn', 'off')
  check('Off on a budget model whose server ignores it → cut at ~256 (OFF_BUDGET) and continued', firstBody(stub, '/chat/completions').chat_template_kwargs?.enable_thinking === false && stub.res.forced === true && Math.abs(tokens(stub) - 256) < 60 && stub.res.text.includes('after the budget'), JSON.stringify({ t: tokens(stub), text: stub.res.text }))
  const again = await run('gen', 'qwq-always-thinks', 'low')
  const reqs = again.reqs.filter((x) => x.url.endsWith('/chat/completions'))
  check('…a model that thinks in the continuation too is cut again at ~256, then thinks through once with room (an empty reply helps no one)', reqs.length === 3 && again.res.forced === true && !continuingOf(reqs[2].body.messages) && reqs[2].body.max_tokens === reqs[1].body.max_tokens + 3072 && again.s.reasoning.length >= (1024 + 256) * 2 - 100, JSON.stringify({ n: reqs.length, max: reqs.map((x) => x.body.max_tokens), chars: again.s.reasoning.length }))
  const told = await run('gen', 'qwen3-stubborn', 'off')
  check('…one that answers after the cut needs no third pass', told.reqs.filter((x) => x.url.endsWith('/chat/completions')).length === 2 && told.res.text.includes('after the budget'))
  const learned = await run('gen', 'qwq-always-thinks', 'off')
  const lr = learned.reqs.filter((x) => x.url.endsWith('/chat/completions'))
  const fresh = await run('gen', 'qwq-32b', 'off')
  const fr = fresh.reqs.filter((x) => x.url.endsWith('/chat/completions'))
  check('…and next time that model isn’t cut first: it thinks through with room from the first request (this mock never stops, so it’s still rescued after)', lr[0].body.max_tokens >= fr[0].body.max_tokens + 3072, JSON.stringify({ n: lr.length, max: lr[0]?.body.max_tokens, other: fr[0]?.body.max_tokens }))
}

// ─── exact thinking budgets ──────────────────────────────────────────────────
{
  const lms = await run('lms', 'qwen3-4b', 'medium', { thinkingBudget: 2000 })
  check('thinkingBudget 2000 on LM Studio (budget-forced): cut at ~2000, max_tokens 1000 + 2000', lms.res.forced && Math.abs(tokens(lms) - 2000) < 200 && firstBody(lms, '/chat/completions').max_tokens === 3000, JSON.stringify({ t: tokens(lms), max: firstBody(lms, '/chat/completions').max_tokens }))
  globalThis.__llama = { state: 'running', modelId: 'qwen3-4b', port: server.address().port }
  const lc = await run('lc', 'qwen3-4b', 'low', { thinkingBudget: 1536 })
  check('thinkingBudget 1536 on llama.cpp: cut at ~1536, exact continuation', lc.res.forced && Math.abs(tokens(lc) - 1536) < 154 && lc.res.text === 'Exact continuation.', JSON.stringify({ t: tokens(lc), text: lc.res.text }))
  const comp = lc.reqs.find((x) => x.url === '/completion')?.body
  check('…the exact continuation predicts the reply’s own cap (n_predict 1000)', comp?.n_predict === 1000, String(comp?.n_predict))
  const an = await run('an', 'claude-haiku-4-5', 'medium', { thinkingBudget: 3000 })
  check('thinkingBudget 3000 on Claude Haiku 4.5 → budget_tokens 3000, max_tokens 3000 + the reply', firstBody(an, '/v1/messages').thinking?.budget_tokens === 3000 && firstBody(an, '/v1/messages').max_tokens === 4000, JSON.stringify(firstBody(an, '/v1/messages').thinking))
  const or = await run('or', 'anthropic/claude-sonnet-4.5', 'medium', { thinkingBudget: 5000 })
  check('thinkingBudget 5000 on OpenRouter → reasoning.max_tokens 5000, max_tokens 1000 + 5000', JSON.stringify(firstBody(or, '/chat/completions').reasoning) === '{"max_tokens":5000}' && firstBody(or, '/chat/completions').max_tokens === 6000, JSON.stringify(firstBody(or, '/chat/completions')).slice(0, 200))
}

// ─── Claude: Haiku 5.5, output caps ──────────────────────────────────────────
{
  const a = (r) => firstBody(r, '/v1/messages')
  const h55 = await run('an', 'claude-haiku-5-5', 'medium')
  check('Claude Haiku 5.5 medium → adaptive + output_config.effort medium, no temperature, max_tokens 1000 + 16000', a(h55).thinking?.type === 'adaptive' && a(h55).output_config?.effort === 'medium' && !('temperature' in a(h55)) && a(h55).max_tokens === 17000, JSON.stringify(a(h55)).slice(0, 240))
  const capped = await run('an', 'claude-capped', undefined, { maxTokens: 32768 })
  check('Claude without effort, model lists maxOutput 8192, asked 32k → max_tokens 8192', a(capped).max_tokens === 8192, String(a(capped).max_tokens))
  const s45 = await run('an', 'claude-sonnet-4-5', 'off', { maxTokens: 65536 })
  check('Claude Sonnet 4.5 off, Longest reply 64k → max_tokens 64000 (its known cap)', a(s45).max_tokens === 64000, String(a(s45).max_tokens))
  const ov = await run('an', 'claude-overflow', undefined, { maxTokens: 40000 })
  const two = ov.reqs.filter((x) => x.url === '/v1/messages').map((x) => x.body.max_tokens)
  check('Claude 400 "188000 + 40000 > 200000" → retried once with 200000 − 188000 − margin', two.length === 2 && two[1] === 10000 && ov.res.text === 'Claude answer.', JSON.stringify(two))
  // A tool loop on adaptive Haiku passes its thinking blocks back.
  seen.length = 0
  await runLlm(
    {
      connectorId: 'an',
      model: 'claude-haiku-5-5',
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
  check('Claude Haiku 5.5 tool loop: thinking block kept first', seen[0]?.body?.messages?.[1]?.content?.[0]?.type === 'thinking')
}

// ─── reply limits, cut-offs, retries ─────────────────────────────────────────
{
  const capRun = await run('oa', 'cap-test', undefined, { maxTokens: 32768 })
  const sent = capRun.reqs.filter((x) => x.url.endsWith('/chat/completions')).map((x) => x.body.max_completion_tokens)
  check('OpenAI 400 "supports at most 16384 completion tokens" → retried once with 16384', JSON.stringify(sent) === '[32768,16384]' && capRun.res.text === 'Answer.', JSON.stringify(sent))
  const next = await run('oa', 'cap-test', undefined, { maxTokens: 32768 })
  check('…and remembered: the next request starts at 16384', firstBody(next, '/chat/completions').max_completion_tokens === 16384 && next.reqs.length === 1)
  const picky = await run('lms', 'picky', undefined, { maxTokens: 1000 })
  const pb = picky.reqs.filter((x) => x.url.endsWith('/chat/completions')).map((x) => x.body)
  check('a sampler 400 on LM Studio → retried without samplers, still max_tokens (not max_completion_tokens)', pb.length === 2 && pb[1].max_tokens === 1000 && !('max_completion_tokens' in pb[1]) && !('temperature' in pb[1]), JSON.stringify(pb[1]).slice(0, 200))
  const rescue = await run('gen', 'qwen3-8b', undefined, { maxTokens: 1000 })
  const rb = rescue.reqs.filter((x) => x.url.endsWith('/chat/completions')).map((x) => x.body)
  check('a reply that hits its cap while still thinking (no answer) → continued like a budget cut', rb.length === 2 && continuingOf(rb[1].messages) && rescue.res.text === 'Answer after the budget.' && rescue.res.forced === true, JSON.stringify({ n: rb.length, text: rescue.res.text }))
  const words = await run('gen', 'long-writer', undefined, { maxTokens: 4000, replyTokens: 50 })
  check('replyTokens 50: the reply text is cut there — stopReason length, cutOff length', words.res.stopReason === 'length' && words.res.cutOff === 'length' && words.res.text.split(/\s+/).length <= 52 && words.res.text.split(/\s+/).length >= 35, JSON.stringify({ n: words.res.text.split(/\s+/).length, stop: words.res.stopReason }))
  const raw = await run('gen', 'raw-think', undefined)
  check('[THINK]…[/THINK] split off as thinking, never in the reply', raw.res.text === 'Answer.' && raw.res.reasoning === 'plan it', JSON.stringify({ t: raw.res.text, r: raw.res.reasoning }))
  // Local context: High on a 16k load with a ~6k-token prompt — the reply and the budget fit what's loaded.
  const big = 'x'.repeat(6000 * 3.6)
  seen.length = 0
  const { sink: k } = sink()
  const fit = await runLlm({ connectorId: 'lms', model: 'qwen3-4b', system: big, messages: [{ role: 'user', content: 'Hi' }], maxTokens: 1000, effort: 'high', contextLength: 16384 }, k, new AbortController().signal)
  const fb = seen.find((x) => x.url.endsWith('/chat/completions'))?.body ?? {}
  check('High on a 16k context with a ~6k prompt: max_tokens ≤ 16384 − prompt, thinking cut before the context ends', fb.max_tokens <= 16384 - 6000 && fit.forced === true && (fit.usage?.reasoning ?? 0) < fb.max_tokens - 500, JSON.stringify({ max: fb.max_tokens, t: fit.usage?.reasoning }))
  const s2 = seen.filter((x) => x.url.endsWith('/chat/completions'))[1]?.body
  check('…the continuation keeps the system prompt as it was (notes after the last message)', s2?.messages?.[0]?.role === 'system' && s2.messages[0].content === big, String(s2?.messages?.[0]?.content?.length))
  // Out of room while thinking, and no room left to continue in: the caller hears why (raise the limit / compact).
  const tight = await run('lms', 'qwen3-4b', undefined, { system: 'x'.repeat(5400), contextLength: 2048 })
  check('cap reached while thinking, notes can’t fit the loaded context → no continuation, cutOff "length"', tight.res.cutOff === 'length' && tight.res.text === '' && tight.reqs.filter((x) => x.url.endsWith('/chat/completions')).length === 1, JSON.stringify({ cut: tight.res.cutOff, n: tight.reqs.length }))
  const full = await run('lms', 'ctx-full', undefined, { system: 'x'.repeat(6500), contextLength: 2048 })
  check('a local server that stopped well before the cap with the context full → cutOff "context" (compact, don’t retry bigger)', full.res.cutOff === 'context', JSON.stringify({ cut: full.res.cutOff }))
  // Ollama: an automatic context grows by the thinking room, and stays put (no reload) for smaller requests after it.
  const ol = async (extra) => {
    seen.length = 0
    await runLlm({ connectorId: 'ol', model: 'qwen3:8b', system: big, messages: [{ role: 'user', content: 'Hi' }], maxTokens: 1000, ...extra }, sink().sink, new AbortController().signal)
    return seen.find((x) => x.url === '/api/chat')?.body?.options ?? {}
  }
  const grow = await ol({ effort: 'high', contextLength: 16384, contextAuto: true })
  check('Ollama High, Auto 16k, ~6k prompt → num_ctx grown to 32k for the thinking room, num_predict 1000 + 12288', grow.num_ctx === 32768 && grow.num_predict === 13288, JSON.stringify(grow))
  const keep = await ol({ effort: 'off', contextLength: 16384, contextAuto: true })
  check('…the next Auto request that needs less keeps num_ctx 32k (no reload)', keep.num_ctx === 32768, JSON.stringify(keep))
  const side = await ol({})
  check('…a side request without a context length gets the loaded 32k too', side.num_ctx === 32768, JSON.stringify(side))
  const chosen = await ol({ contextLength: 8192 })
  check('…a length the user chose is sent as is', chosen.num_ctx === 8192, JSON.stringify(chosen))
}

// ─── errors and splitting ────────────────────────────────────────────────────
{
  check('capFromError: OpenAI "at most 16384 completion tokens"', capFromError('max_tokens is too large: 32768. This model supports at most 16384 completion tokens, whereas you provided 32768.') === 16384)
  check('capFromError: Anthropic "65536 > 64000, which is the maximum allowed number of output tokens"', capFromError('max_tokens: 65536 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-4-5') === 64000)
  check('capFromError: a context overflow is not an output cap', capFromError('input length and `max_tokens` exceed context limit: 188000 + 40000 > 200000') === undefined)
  check('roomFromError: "188000 + 40000 > 200000" → 200000 − 188000 − margin', roomFromError('input length and `max_tokens` exceed context limit: 188000 + 40000 > 200000') === 10000)
  check('roomFromError: OpenRouter "maximum context length is 131072 … 100000 of text input"', roomFromError("This endpoint's maximum context length is 131072 tokens. However, you requested about 140000 tokens (100000 of text input, 40000 in the output).") === 131072 - 100000 - 1311)
  const out = { text: '', reasoning: '' }
  const sp = new ThinkSplitter({ text: (t) => (out.text += t), reasoning: (t) => (out.reasoning += t), reset: (c, r) => ((out.text = c), (out.reasoning = r)) })
  for (const c of ['[THI', 'NK]x y', '[/THINK]', 'Done.']) sp.push(c)
  sp.end()
  check('ThinkSplitter: [THINK] split across chunks', out.text === 'Done.' && out.reasoning === 'x y', JSON.stringify(out))
}

// ─── Abliteration (a strict schema: anything it doesn't list is a 422) ───────
{
  const sup = effortSupport('abliteration', { id: 'abliterated-model-large-flash' })
  check('Abliteration Large Flash: its own levels (off, low, high, max), default high', sup.levels.join() === 'off,low,high,max' && sup.recommended === 'high', JSON.stringify(sup))
  check('…Large v2 can’t stop thinking (no Off)', !effortSupport('abliteration', { id: 'abliterated-model-large-v2' }).levels.includes('off'))
  for (const [e, want] of [['off', 'none'], ['low', 'low'], ['medium', 'high'], ['high', 'high'], ['max', 'max'], ['ultra', 'max']]) {
    const r = await run('abl', 'abliterated-model-large-flash', e)
    check(`Abliteration Large Flash ${e} → reasoning_effort "${want}"`, firstBody(r, '/chat/completions').reasoning_effort === want, JSON.stringify(firstBody(r, '/chat/completions').reasoning_effort))
  }
  const bm = await run('abl', 'abliterated-model', 'max')
  check('Abliteration base model Max → "xhigh" (it refuses max)', firstBody(bm, '/chat/completions').reasoning_effort === 'xhigh' && bm.reqs.length === 1, JSON.stringify(firstBody(bm, '/chat/completions').reasoning_effort))
  const v2 = await run('abl', 'abliterated-model-large-v2', 'off')
  check('…Large v2 Off → its lowest, "low"', firstBody(v2, '/chat/completions').reasoning_effort === 'low', JSON.stringify(firstBody(v2, '/chat/completions').reasoning_effort))

  const s = await run('abl', 'abliterated-model-large-flash', 'off', { topK: 40, minP: 0.05, repeatPenalty: 1.1, seed: 7 })
  const b = firstBody(s, '/chat/completions')
  check('Abliteration gets only the samplers its schema lists (temperature, top_p, seed — no top_k / min_p / repetition penalty / chat_template_kwargs)', b.temperature === 0.7 && b.top_p === 0.9 && b.seed === 7 && !['top_k', 'min_p', 'repeat_penalty', 'repetition_penalty', 'chat_template_kwargs'].some((k) => k in b), JSON.stringify(b))
  check('…one request, nothing refused', s.reqs.filter((x) => x.url.endsWith('/chat/completions')).length === 1, String(s.reqs.length))
  check('…usage asked for in the stream and reported', b.stream_options?.include_usage === true && s.res.usage?.input === 1234, JSON.stringify(s.res.usage))
  check('…and the reply came back', s.s.text === 'Answer.', s.s.text)

  const schema = { type: 'object', properties: { feeling: { type: 'string' } }, required: ['feeling'] }
  const js = await run('abl', 'abliterated-model-large-flash', 'off', { jsonSchema: schema })
  check('Abliteration json schema → response_format json_schema (its schema takes it)', JSON.stringify(firstBody(js, '/chat/completions').response_format) === JSON.stringify({ type: 'json_schema', json_schema: { name: 'reply', schema } }), JSON.stringify(firstBody(js, '/chat/completions').response_format))

  const strict = await run('abl', 'abl-no-seed', 'off', { seed: 7 })
  const tries = strict.reqs.filter((x) => x.url.endsWith('/chat/completions'))
  check('a 422 refusing a field ("Extra inputs are not permitted") → asked again without the samplers', tries.length === 2 && 'seed' in tries[0].body && !('seed' in tries[1].body) && strict.s.text === 'Answer.', JSON.stringify(tries.map((t) => Object.keys(t.body))))

  const listed = await listOpenAiModels(globalThis.__db.connectors.abl)
  const flash = listed.find((m) => m.id === 'abliterated-model-large-flash')
  check('model list: Large Flash — 1,048,576 context, 262,144 out, pictures, thinks, tools, its name', flash?.contextLength === 1048576 && flash.maxOutput === 262144 && flash.vision === true && flash.thinks === true && flash.toolUse === true && flash.name === 'Abliterated Large Flash', JSON.stringify(flash))
  check('…the samplers the model lists (top_k among them, never sent: the kind’s table leaves it out)', flash?.samplers?.join() === 'temperature,topP,topK,frequencyPenalty,presencePenalty,seed', JSON.stringify(flash?.samplers))
  check('…Large v2 text only', listed.find((m) => m.id === 'abliterated-model-large-v2')?.vision === false)
  check('…a model this key can’t use yet says what it needs', /Tier 2/.test(listed.find((m) => m.id === 'abliterated-model-preview')?.description ?? ''), JSON.stringify(listed.find((m) => m.id === 'abliterated-model-preview')))
  const down = await listOpenAiModels(globalThis.__db.connectors['abl-down'])
  check('model list down (503) → the known models still listed, Large Flash with its 1M context and pictures', down.some((m) => m.id === 'abliterated-model-large-flash' && m.contextLength === 1048576 && m.vision === true && m.thinks === true), JSON.stringify(down.map((m) => m.id)))
  const nokey = await listOpenAiModels(globalThis.__db.connectors['abl-nokey']).then(() => 'listed', (e) => String(e?.message ?? e))
  check('model list without a key it accepts (401) → the error, not the stand-in list', /401/.test(nokey) && /API key/.test(nokey), nokey)
}

// ─── the agents' model bridge ────────────────────────────────────────────────
{
  const req = { connectorId: 'lms', model: 'qwen3-4b', messages: [{ role: 'user', content: 'Hi' }], maxTokens: 16384 }
  globalThis.__settings = { chatModels: { 'lms::qwen3-4b': { maxTokens: 32768 } } }
  const s = sized(req)
  check('bridge: the user’s Longest reply 32k wins over what the harness asks (16k)', s.maxTokens === 32768, String(s.maxTokens))
  check('…and the context is loaded for all of it', s.contextLength >= 32768 && s.contextAuto === true, JSON.stringify({ ctx: s.contextLength, auto: s.contextAuto }))
  globalThis.__settings = {}
  const auto = sized({ ...req, maxTokens: 40000, effort: 'high' })
  check('bridge Auto: the harness’s ask up to 16k; the load has room for the thinking (12288)', auto.maxTokens === 16384 && auto.contextLength >= 16384 + 12288, JSON.stringify({ max: auto.maxTokens, ctx: auto.contextLength }))
  const gpt5 = bridgeModels().find((m) => m.id === 'oa::gpt-5')
  check('bridge: gpt-5 (no window listed) is told its known 400k window', gpt5?.contextLength === 400000, String(gpt5?.contextLength))
}

server.close()
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
