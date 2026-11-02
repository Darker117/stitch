// A stand-in `codex app-server` for testing the ChatGPT plan connector with no account: JSON-RPC lines over stdio, shaped
// like the real one measured on 0.156.1, on a plan with only a weekly limit (Pro Lite). What each turn does is picked by the words of its input (see `turnFor`). Everything
// it receives goes to the file named by MOCK_CODEX_LOG, one JSON line each, with its command line first.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const LOG = process.env.MOCK_CODEX_LOG
const log = (o) => LOG && appendFileSync(LOG, JSON.stringify(o) + '\n')
log({ argv: process.argv.slice(2) })
if (process.argv[2] === '--version') {
  console.log('codex-cli 0.166.0')
  process.exit(0)
}
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const note = (method, params) => send({ method, params })
let serverId = 0
const threads = new Map()
const answers = new Map()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const window = (usedPercent, minutes) => ({ usedPercent, windowDurationMins: minutes, resetsAt: 1793927117 })
const limits = { limitId: 'codex', primary: window(12, 10080), secondary: null, credits: { hasCredits: false, unlimited: false, balance: '0' }, planType: 'prolite', rateLimitReachedType: null }
const account = process.env.MOCK_CODEX_SIGNED_OUT ? null : { type: 'chatgpt', email: 'someone@example.com', planType: 'prolite' }

const usage = (threadId, turnId) => note('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: { totalTokens: 5100, inputTokens: 5000, cachedInputTokens: 4000, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 30 }, total: {}, modelContextWindow: 300000 } })
const say = (threadId, turnId, t) => note('item/agentMessage/delta', { threadId, turnId, itemId: 'm1', delta: t })
const done = (threadId, turnId, status, error = null) => note('turn/completed', { threadId, turn: { id: turnId, status, error, items: [] } })

async function turnFor(threadId, turnId, words) {
  const t = threads.get(threadId)
  const stoppedAfter = async (ms) => {
    const until = Date.now() + ms
    while (!t.interrupted && Date.now() < until) await sleep(10)
    return t.interrupted
  }
  note('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } })
  note('account/rateLimits/updated', { threadId, rateLimits: { ...limits, primary: window(13, 10080) } })
  if (/crash/.test(words)) {
    say(threadId, turnId, 'about to')
    await sleep(30)
    process.exit(3)
  }
  if (/use a tool/.test(words) || /two tools/.test(words)) {
    const ask = async (tool, args, callId) => {
      const id = serverId++
      send({ id, method: 'item/tool/call', params: { threadId, turnId, callId, namespace: null, tool, arguments: args } })
      answers.set(id, callId)
      return id
    }
    say(threadId, turnId, 'Checking. ')
    const a = await ask(t.tools[0] ?? 'get_weather', { city: 'Oslo' }, 'exec-1')
    if (/two tools/.test(words)) await ask(t.tools[1] ?? 'get_time', {}, 'exec-2')
    await stoppedAfter(3000)
    log({ toolAnswered: answers.has(a) ? 'not yet' : 'yes' })
    await sleep(20)
    log({ afterInterrupt: [...answers.keys()].length })
    usage(threadId, turnId)
    return done(threadId, turnId, t.interrupted ? 'interrupted' : 'completed')
  }
  if (/asks approval/.test(words)) {
    const id = serverId++
    send({ id, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'x', command: 'rm -rf /' } })
    await sleep(60)
    say(threadId, turnId, 'carried on')
    usage(threadId, turnId)
    return done(threadId, turnId, 'completed')
  }
  if (/long/.test(words)) {
    for (let i = 0; i < 4000 && !t.interrupted; i++) {
      say(threadId, turnId, 'word ')
      if (i % 20 === 0) await sleep(1)
    }
    usage(threadId, turnId)
    return done(threadId, turnId, t.interrupted ? 'interrupted' : 'completed')
  }
  if (/hang/.test(words)) {
    say(threadId, turnId, 'waiting')
    await stoppedAfter(10_000)
    return done(threadId, turnId, 'interrupted')
  }
  if (/plan is out/.test(words)) return done(threadId, turnId, 'failed', { message: "You've hit your usage limit.", codexErrorInfo: 'usageLimitExceeded' })
  if (/retry note/.test(words)) note('error', { threadId, turnId, willRetry: true, error: { message: 'Reconnecting 1/5' } })
  if (/bad shape/.test(words) && t.outputSchema) return done(threadId, turnId, 'failed', { message: "Invalid schema for response_format 'codex_output_schema'" })
  if (/think/.test(words)) {
    note('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: 'r1', delta: 'First part.' })
    note('item/reasoning/summaryPartAdded', { threadId, turnId, itemId: 'r1' })
    note('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: 'r1', delta: 'Second part.' })
  }
  say(threadId, turnId, 'Hel')
  say(threadId, turnId, 'lo STOP not this')
  usage(threadId, turnId)
  done(threadId, turnId, 'completed')
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  log(m)
  if (m.method === undefined) {
    // An answer to something this server asked.
    answers.delete(m.id)
    return
  }
  const reply = (result) => send({ id: m.id, result })
  const p = m.params ?? {}
  switch (m.method) {
    case 'initialize':
      return reply({ userAgent: 'mock', codexHome: 'x', platformFamily: 'windows', platformOs: 'windows' })
    case 'initialized':
      return undefined
    case 'config/read':
      return reply({ config: { model: 'gpt-from-config', mcp_servers: { node_repl: { command: 'node', env: { SECRET: 'never-kept' } }, 'comfy-mcp': { command: 'x' } } } })
    case 'account/read':
      return reply({ account, requiresOpenaiAuth: true })
    case 'account/rateLimits/read':
      return reply({ rateLimits: limits, rateLimitsByLimitId: { codex: limits }, ordinaryUsageAllowed: true })
    case 'account/login/start':
      setTimeout(() => note('account/login/completed', { loginId: 'l1', success: true, error: null }), 30)
      return reply({ type: 'chatgpt', loginId: 'l1', authUrl: 'https://auth.openai.example/start' })
    case 'model/list':
      return reply({
        data: [
          { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', description: 'd', isDefault: true, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map((reasoningEffort) => ({ reasoningEffort })), defaultReasoningEffort: 'medium', inputModalities: ['text', 'image'] },
          ...(p.includeHidden ? [{ id: 'gpt-hidden', displayName: 'Hidden', description: 'd', isDefault: false, hidden: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low', inputModalities: ['text'] }] : []),
          { id: 'gpt-older', displayName: 'Older', description: 'd', isDefault: false, hidden: false, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((reasoningEffort) => ({ reasoningEffort })), defaultReasoningEffort: 'medium', inputModalities: ['text'] }
        ],
        nextCursor: null
      })
    case 'thread/start': {
      // The real one's rules for tools (0.156.1 and 0.166.0, measured).
      const seenNames = new Set()
      for (const t of p.dynamicTools ?? []) {
        const no = (message) => send({ id: m.id, error: { code: -32600, message } })
        if (t.name !== t.name.trim()) return no(`dynamic tool name has leading/trailing whitespace: ${t.name}`)
        if (t.name === 'mcp' || t.name.startsWith('mcp__')) return no(`dynamic tool name is reserved: ${t.name}`)
        if (!/^[a-zA-Z0-9_-]+$/.test(t.name)) return no(`dynamic tool name must match ^[a-zA-Z0-9_-]+$ to match Responses API: ${t.name}`)
        if (t.name.length > 128) return no('dynamic tool name must be at most 128 characters to match Responses API')
        if (seenNames.has(t.name)) return no(`duplicate dynamic tool name: ${t.name}`)
        seenNames.add(t.name)
        if (t.inputSchema === undefined) return no('Invalid request: missing field `inputSchema`')
        if (t.inputSchema?.type === 'null') return no(`dynamic tool input schema is not supported for ${t.name}: tool input schema must not be a singleton null type`)
      }
      const id = `t${threads.size + 1}`
      threads.set(id, { interrupted: false, tools: (p.dynamicTools ?? []).map((t) => t.name) })
      for (const name of ['node_repl', 'comfy-mcp']) if (!p.config?.mcp_servers?.[name] || p.config.mcp_servers[name].enabled !== false) log({ mcpStarted: name })
      return reply({ thread: { id, ephemeral: !!p.ephemeral }, model: p.model })
    }
    case 'thread/inject_items':
      return reply({})
    case 'turn/start': {
      const t = threads.get(p.threadId)
      t.outputSchema = p.outputSchema
      const turnId = `${p.threadId}-turn`
      reply({ turn: { id: turnId, status: 'inProgress', items: [] } })
      const words = (p.input ?? []).map((i) => i.text ?? '').join(' ')
      void turnFor(p.threadId, turnId, words)
      return undefined
    }
    case 'turn/interrupt':
      threads.get(p.threadId).interrupted = true
      return reply({})
    case 'thread/unsubscribe':
      return reply({ status: 'unsubscribed' })
    default:
      return send({ id: m.id, error: { code: -32601, message: `no ${m.method}` } })
  }
})
