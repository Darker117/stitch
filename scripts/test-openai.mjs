// The OpenAI connector and the shared HTTP layer, end to end at the HTTP level: the real `runLlm` (bundled with stubs for
// the Electron-only modules) against a mock OpenAI that speaks the Responses API — reasoning summaries, tool calls,
// organizations that may not stream or see summaries, client-side stop strings — plus connections that drop before
// answering, rate limits, a server that isn't running, and the in-use registry that keeps models loaded while they
// answer. No network beyond 127.0.0.1.
// Run: node scripts/test-openai.mjs
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
const dir = mkdtempSync(join(root, 'node_modules', '.cache', 'openai-'))
const out = join(dir, 'llm.mjs')
const STUBS = {
  store: `export const db = (name) => ({ get: (id) => (globalThis.__db[name] ?? {})[id], list: () => Object.values(globalThis.__db[name] ?? {}), put: () => {}, patch: () => {} })`,
  settings: `export const getSecret = () => 'sk-test'; export const getSettings = () => ({})`,
  ipc: `export const emit = () => {}; export const handle = () => {}`,
  llama: `export const ggufLoaded = async () => {}; export const llamaModels = () => []; export const llamaModelInfo = () => undefined; export const llamaReady = async () => {}; export const llamaState = () => ({ state: 'stopped' }); export const llamaMayServe = () => true; export const NOT_LOADED = 'not loaded'`,
  electron: `export const app = { getPath: () => globalThis.__tmp }; export const shell = {}`
}
await build({
  stdin: {
    contents: [`export { runLlm } from './src/main/services/llm/index.ts'`, `export { modelUses, whenFree } from './src/main/services/llm/inuse.ts'`, `export { installHttpAgent, netError } from './src/main/net.ts'`].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  alias: { '@shared': join(root, 'src/shared') },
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
const { runLlm, modelUses, whenFree, installHttpAgent } = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
globalThis.__tmp = tmpdir()
installHttpAgent()

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}

const seen = []
let dropNext = 0
let busyNext = 0
let usesDuring = -1
const sse = (res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-ratelimit-limit-requests': '500', 'x-ratelimit-remaining-requests': '499' })
  return (ev) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
}
const bad = (res, status, message, code) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message, type: 'invalid_request_error', ...(code ? { code } : {}) } }))
}

function responses(body, res) {
  // Organizations that aren't verified: no streaming for this model, no reasoning summaries for that one.
  if (body.model === 'o3-locked' && body.stream) return bad(res, 400, 'Your organization must be verified to stream this model. Please go to: https://platform.openai.com/settings/organization/general and click on Verify Organization.', 'unsupported_value')
  if (body.model === 'gpt-5-nosummary' && body.reasoning?.summary) return bad(res, 400, 'Your organization must be verified to generate reasoning summaries. Please go to: https://platform.openai.com/settings/organization/general and click on Verify Organization.', 'unsupported_value')
  if (body.model === 'missing-model') return bad(res, 404, 'The model `missing-model` does not exist or you do not have access to it.', 'model_not_found')
  const wantsTool = (body.tools ?? []).length && !(body.input ?? []).some((i) => i.type === 'function_call_output')
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(
      JSON.stringify({
        status: 'completed',
        output: [
          { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Thought it over.' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Whole answer, not streamed.' }] }
        ],
        usage: { input_tokens: 50, output_tokens: 20, output_tokens_details: { reasoning_tokens: 8 } }
      })
    )
  }
  const send = sse(res)
  usesDuring = modelUses({ connectorId: 'oa', model: body.model }, true)
  send({ type: 'response.created', response: { status: 'in_progress' } })
  if (body.reasoning?.summary) {
    send({ type: 'response.reasoning_summary_text.delta', delta: 'Considering ' })
    send({ type: 'response.reasoning_summary_text.delta', delta: 'the question.' })
    send({ type: 'response.reasoning_summary_part.done' })
  }
  if (wantsTool) {
    send({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_abc', name: 'lookup', arguments: '' } })
    send({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"q":' })
    send({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '"cats"}' })
    send({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"cats"}' } })
  } else if (body.model === 'stopper') {
    for (const t of ['One. ', 'Two. ', 'END', ' Three.']) send({ type: 'response.output_text.delta', delta: t })
  } else {
    for (const t of ['Hello', ' from', ' Responses.']) send({ type: 'response.output_text.delta', delta: t })
  }
  const incomplete = body.model === 'short-cap'
  send({
    type: incomplete ? 'response.incomplete' : 'response.completed',
    response: { status: incomplete ? 'incomplete' : 'completed', ...(incomplete ? { incomplete_details: { reason: 'max_output_tokens' } } : {}), usage: { input_tokens: 120, output_tokens: 30, output_tokens_details: { reasoning_tokens: 12 }, input_tokens_details: { cached_tokens: 64 } } }
  })
  res.end()
}

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {}
    seen.push({ url: req.url, body })
    // A connection that drops before any answer (a keep-alive socket the server just closed).
    if (dropNext > 0) {
      dropNext--
      return req.socket.destroy()
    }
    if (busyNext > 0) {
      busyNext--
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
      return res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }))
    }
    if (req.url === '/v1/responses') return responses(body, res)
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'gpt-5.5' }, { id: 'gpt-4.1' }, { id: 'text-embedding-3-small' }, { id: 'gpt-image-1' }, { id: 'o3-pro' }] }))
    }
    res.writeHead(404).end()
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
// A port nothing listens on.
const dead = await new Promise((r) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => r(p))
  })
})

const conn = (id, kind, baseUrl) => ({ id, category: 'llm', kind, name: id === 'down' ? 'LM Studio' : 'OpenAI', enabled: true, baseUrl, hasKey: true, models: [] })
globalThis.__db = { connectors: { oa: conn('oa', 'openai', `${base}/v1`), down: conn('down', 'lmstudio', `http://127.0.0.1:${dead}/v1`) } }

async function run(model, extra = {}, connectorId = 'oa') {
  seen.length = 0
  const s = { text: '', reasoning: '' }
  const sink = { text: (t) => (s.text += t), reasoning: (t) => (s.reasoning += t), reset: (c, r) => ((s.text = c), (s.reasoning = r)) }
  const res = await runLlm({ connectorId, model, system: 'Be brief.', messages: [{ role: 'user', content: 'Hi' }], maxTokens: 800, temperature: 0.7, topP: 0.9, ...extra }, sink, new AbortController().signal)
  return { res, s, reqs: seen.map((x) => x) }
}
const bodyOf = (r) => r.reqs.find((x) => x.url === '/v1/responses')?.body ?? {}

// ─── Responses API ───────────────────────────────────────────────────────────
{
  const r = await run('gpt-5.5', { effort: 'high' })
  const b = bodyOf(r)
  check('OpenAI goes to /v1/responses', r.reqs.some((x) => x.url === '/v1/responses') && !r.reqs.some((x) => x.url.endsWith('/chat/completions')))
  check('instructions = the system prompt, input = the messages', b.instructions === 'Be brief.' && b.input?.[0]?.role === 'user' && b.input[0].content[0].type === 'input_text')
  check('reasoning model: effort + summary, no temperature / top_p, store false', b.reasoning?.effort === 'high' && b.reasoning?.summary === 'auto' && !('temperature' in b) && !('top_p' in b) && b.store === false, JSON.stringify(b))
  check('max_output_tokens = reply + thinking room', b.max_output_tokens > 800, String(b.max_output_tokens))
  check('streamed text', r.res.text === 'Hello from Responses.', r.res.text)
  check('reasoning summary → thinking', /Considering the question\./.test(r.s.reasoning), r.s.reasoning)
  check('usage incl. reasoning + cached tokens', r.res.usage?.input === 120 && r.res.usage?.output === 30 && r.res.usage?.reasoning === 12 && r.res.usage?.cached === 64, JSON.stringify(r.res.usage))
  check('rate-limit headers read', r.res.rateLimits?.requests?.remaining === 499)
  check('the model counts as in use while it streams', usesDuring === 1, String(usesDuring))
  check('…and not after', modelUses({ connectorId: 'oa', model: 'gpt-5.5' }) === 0)
}
{
  const r = await run('gpt-4.1', { json: true })
  const b = bodyOf(r)
  check('non-reasoning model: temperature + top_p kept, no reasoning field', b.temperature === 0.7 && b.top_p === 0.9 && !('reasoning' in b), JSON.stringify(b))
  check('JSON mode → text.format json_object', b.text?.format?.type === 'json_object')
}
{
  const tools = [{ name: 'lookup', description: 'Look something up', parameters: { type: 'object', properties: { q: { type: 'string' } } } }]
  const r = await run('gpt-5.5', { tools })
  check('tools sent as Responses functions', bodyOf(r).tools?.[0]?.type === 'function' && bodyOf(r).tools[0].name === 'lookup')
  check('a streamed function call comes back as a tool call', r.res.toolCalls?.[0]?.name === 'lookup' && r.res.toolCalls[0].id === 'call_abc' && r.res.toolCalls[0].args.q === 'cats' && r.res.stopReason === 'tool_calls', JSON.stringify(r.res))
  const loop = await run('gpt-5.5', {
    tools,
    messages: [
      { role: 'user', content: 'Find cats' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_abc', name: 'lookup', args: { q: 'cats' } }] },
      { role: 'tool', toolCallId: 'call_abc', content: '3 cats' }
    ]
  })
  const input = bodyOf(loop).input ?? []
  check('a tool loop passes function_call + function_call_output back', input.some((i) => i.type === 'function_call' && i.call_id === 'call_abc') && input.some((i) => i.type === 'function_call_output' && i.output === '3 cats'), JSON.stringify(input))
  check('…and the answer after it', loop.res.text === 'Hello from Responses.')
}
{
  const r = await run('o3-locked', { effort: 'medium' })
  check('organization not verified to stream → asked again without streaming, answer in one piece', r.res.text === 'Whole answer, not streamed.' && r.reqs.filter((x) => x.url === '/v1/responses').length === 2 && r.reqs[1].body.stream === false, JSON.stringify(r.reqs.map((x) => x.body.stream)))
  check('…its thinking summary too', r.s.reasoning.includes('Thought it over.'))
  const again = await run('o3-locked', { effort: 'medium' })
  check('…and remembered (no failed stream the next time)', again.reqs.length === 1 && again.reqs[0].body.stream === false)
}
{
  const r = await run('gpt-5-nosummary', { effort: 'low' })
  const bodies = r.reqs.filter((x) => x.url === '/v1/responses').map((x) => x.body)
  check('reasoning summaries refused → asked again without, effort kept', bodies.length === 2 && !bodies[1].reasoning?.summary && bodies[1].reasoning?.effort === 'low' && r.res.text === 'Hello from Responses.', JSON.stringify(bodies.map((b) => b.reasoning)))
}
{
  const r = await run('stopper', { stop: ['END'] })
  check('stop strings work client-side (Responses has none)', r.res.text === 'One. Two.' && r.s.text === 'One. Two. ', JSON.stringify(r.res.text))
}
{
  const r = await run('short-cap')
  check('incomplete (max_output_tokens) → stopReason length, cutOff length', r.res.stopReason === 'length' && r.res.cutOff === 'length', JSON.stringify(r.res))
}
{
  let err
  try {
    await run('missing-model')
  } catch (e) {
    err = e
  }
  check('an unknown model is the model’s error (not "no Responses API")', /does not exist/.test(err?.message ?? '') && !seen.some((x) => x.url.endsWith('/chat/completions')), err?.message)
}

// ─── Connections ─────────────────────────────────────────────────────────────
{
  dropNext = 1
  const r = await run('gpt-5.5')
  check('a connection that drops before answering is tried again', r.res.text === 'Hello from Responses.' && r.reqs.length === 2, String(r.reqs.length))
}
{
  busyNext = 1
  const t = Date.now()
  const r = await run('gpt-5.5')
  check('429 with Retry-After: waits and tries again', r.res.text === 'Hello from Responses.' && Date.now() - t >= 900, `${Date.now() - t} ms`)
}
{
  let err
  try {
    await run('qwen3-8b', {}, 'down')
  } catch (e) {
    err = e
  }
  check('a server that isn’t running: a readable error instead of "fetch failed"', /LM Studio isn’t answering at 127\.0\.0\.1:\d+ — is it running\?/.test(err?.message ?? ''), err?.message)
}
{
  // whenFree resolves the moment the last request using it ends.
  const p = run('gpt-5.5')
  await new Promise((r) => setTimeout(r, 1))
  const waited = whenFree({ connectorId: 'oa', model: 'gpt-5.5' }, 5000)
  await p
  check('whenFree resolves once the model is done', (await waited) === true)
}

server.close()
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
