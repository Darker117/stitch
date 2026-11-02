// The ChatGPT plan connector: the real `runLlm` and `services/llm/codex.ts` (bundled with stubs for Electron-only modules)
// against `scripts/mock-codex.mjs`, a stand-in `codex app-server`. No account, no network. What Codex is told (its own
// abilities and the user's MCP servers off, ephemeral threads, the conversation as history + input), replies, thinking,
// usage, the plan's limits, tools handed back to Stitch's loop, stop strings, the reply cap, Stop, refused requests, a used-up
// plan, a crash, signing in; plus the pure helpers in `@shared/codex` and the effort levels.
// Run: node scripts/test-codex-plan.mjs
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
const dir = mkdtempSync(join(root, 'node_modules', '.cache', 'codex-plan-'))
const box = mkdtempSync(join(tmpdir(), 'stitch-codex-plan-'))
const LOG = join(box, 'mock.log')
const shim = join(box, 'codex.cmd')
writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${join(root, 'scripts', 'mock-codex.mjs')}" %*\r\n`)
process.env.STITCH_CODEX_PATH = shim
process.env.MOCK_CODEX_LOG = LOG

const out = join(dir, 'llm.mjs')
const STUBS = {
  store: `export const db = (name) => ({ get: (id) => (globalThis.__db[name] ?? {})[id], list: () => Object.values(globalThis.__db[name] ?? {}), put: (d) => d, patch: () => {}, delete: () => {} })`,
  settings: `export const getSecret = () => undefined; export const getSettings = () => ({})`,
  ipc: `export const emit = (c, v) => { (globalThis.__events ??= []).push([c, v]) }; export const handle = () => {}`,
  llama: `export const ggufLoaded = async () => {}; export const llamaModels = () => []; export const llamaModelInfo = () => undefined; export const llamaReady = async () => {}; export const llamaState = () => ({}); export const llamaContinue = async () => null; export const onLlamaStatus = () => {}`,
  electron: `export const app = { isPackaged: false, getPath: () => globalThis.__tmp, getAppPath: () => globalThis.__tmp, getVersion: () => '0.0.0' }; export const shell = { openExternal: async (u) => { globalThis.__opened = u } }`
}
await build({
  stdin: {
    contents: [`export { runLlm } from './src/main/services/llm/index.ts'`, `export * as codex from './src/main/services/llm/codex.ts'`, `export * as shared from './src/shared/codex.ts'`, `export { effortSupport, effectiveEffort } from './src/shared/llm-params.ts'`].join('\n'),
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
const { runLlm, codex, shared, effortSupport, effectiveEffort } = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
globalThis.__tmp = box
globalThis.__db = { connectors: { plan: { id: 'plan', name: 'OpenAI · ChatGPT plan', category: 'llm', kind: 'codex', baseUrl: '', hasKey: false, enabled: true, createdAt: 1, models: [{ id: 'gpt-6-astra', reasoning: { options: ['low', 'medium', 'high'], xhigh: true } }, { id: 'gpt-older', reasoning: { options: ['low', 'medium', 'high'], xhigh: true } }] } } }

let failed = 0
const check = (name, ok, more) => {
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${name}${!ok && more !== undefined ? ` — ${typeof more === 'string' ? more : JSON.stringify(more)}` : ''}`)
}
const lines = () => readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const sent = (method) => lines().filter((l) => l.method === method).map((l) => l.params)
const clear = () => writeFileSync(LOG, '')
const ask = async (o, signal = new AbortController().signal) => {
  let text = ''
  let reasoning = ''
  const res = await runLlm({ connectorId: 'plan', model: 'gpt-6-astra', ...o }, { text: (t) => (text += t), reasoning: (t) => (reasoning += t), reset: (a, b) => ((text = a), (reasoning = b)) }, signal)
  return { res, text, reasoning }
}
const user = (content, extra = {}) => ({ role: 'user', content, ...extra })

console.log('\nWhat Codex is told')
const a = await ask({ system: 'You narrate a story.', messages: [user('earlier'), { role: 'assistant', content: 'an answer' }, user('hello there')], effort: 'high', maxTokens: 2000 })
const first = lines()[0]
check('it runs as an app-server', first.argv?.[0] === 'app-server', first)
const args = first.argv.join(' ')
for (const f of ['shell_tool', 'unified_exec', 'apps', 'computer_use', 'browser_use', 'plugins', 'memories']) check(`its ${f} is off`, args.includes(`features.${f}=false`), args)
check('no web search or project instructions', args.includes('web_search=disabled') && args.includes('project_doc_max_bytes=0'), args)
check('no argument needs a shell’s quoting', !/["\s]/.test(first.argv.join('')), first.argv)
const thread = sent('thread/start')[0]
check('ephemeral: nothing lands in the user’s Codex history', thread.ephemeral === true)
check('Stitch’s instructions replace Codex’s', thread.baseInstructions === 'You narrate a story.')
check('it can’t change anything and asks nothing', thread.sandbox === 'read-only' && thread.approvalPolicy === 'never')
check('no helpers of its own', thread.multiAgentMode === 'none')
check('the user’s MCP servers are off for the thread', thread.config?.mcp_servers?.node_repl?.enabled === false && thread.config?.mcp_servers?.['comfy-mcp']?.enabled === false, thread.config)
check('none of them started', !lines().some((l) => l.mcpStarted))
check('nothing of their config is kept but the names', !JSON.stringify(thread).includes('never-kept'))
check('earlier messages go in as history', JSON.stringify(sent('thread/inject_items')[0]?.items) === JSON.stringify([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier' }] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'an answer' }] }]), sent('thread/inject_items')[0])
const turn = sent('turn/start')[0]
check('the last message is the input', turn.input[0].text === 'hello there' && turn.input.length === 1, turn.input)
check('the effort goes as asked', turn.effort === 'high', turn.effort)
check('the thread is let go after', sent('thread/unsubscribe').length === 1)
check('the client names itself honestly', sent('initialize')[0].clientInfo.name === 'stitch')

console.log('\nReplies')
check('the reply comes through', a.text === 'Hello STOP not this', a.text)
check('real usage', a.res.usage?.input === 5000 && a.res.usage?.output === 100 && a.res.usage?.cached === 4000 && a.res.usage?.reasoning === 30 && a.res.usage?.reported === true, a.res.usage)
check('the plan’s limits come with it, only the windows it has', a.res.rateLimits?.plan?.windows?.length === 1 && a.res.rateLimits.plan.windows[0].label === 'Weekly' && a.res.rateLimits.plan.windows[0].usedPercent === 13, a.res.rateLimits)
check('stops normally', a.res.stopReason === 'stop', a.res.stopReason)
const st = await ask({ messages: [user('hello')], stop: ['STOP'] })
check('a stop string cuts the text', st.text === 'Hello ', st.text)
const th = await ask({ messages: [user('think about it')], effort: 'medium' })
check('thinking arrives apart, parts as paragraphs', th.reasoning === 'First part.\n\nSecond part.' && th.text.startsWith('Hello'), th.reasoning)
const cap = await ask({ messages: [user('a long reply')], maxTokens: 50 })
check('the reply stops at its limit', cap.text.length <= 300 && cap.res.cutOff === 'length', cap.text.length)
clear()
const rn = await ask({ messages: [user('a retry note then a reply')] })
check('a “reconnecting” note is not an error', rn.text.startsWith('Hello'), rn.text)

console.log('\nThe conversation’s shapes')
clear()
const png = 'data:image/png;base64,iVBORw0KGgo='
await ask({ messages: [user('look at this', { images: [png] })] })
check('a picture in the last message goes as input', sent('turn/start')[0].input[1]?.url === png, sent('turn/start')[0].input)
check('nothing to inject: no injection', sent('thread/inject_items').length === 0)
clear()
await ask({ messages: [user('old picture', { images: [png] }), { role: 'assistant', content: 'ok' }, user('and now')] })
check('a picture further back goes as history', JSON.stringify(sent('thread/inject_items')[0].items[0]).includes('input_image'))
clear()
await ask({ messages: [user('weather?'), { role: 'assistant', content: '', toolCalls: [{ id: 'exec-1', name: 'get_weather', args: { city: 'Oslo' } }] }, { role: 'tool', toolCallId: 'exec-1', content: 'Snow.' }] })
const tl = sent('thread/inject_items')[0].items
check('tool results go as history, the input empty', tl.some((i) => i.type === 'function_call' && i.call_id === 'exec-1') && tl.some((i) => i.type === 'function_call_output' && i.output === 'Snow.') && sent('turn/start')[0].input.length === 0, tl)

console.log('\nTools of Stitch’s')
clear()
const tools = [{ name: 'get_weather', description: 'w', parameters: { type: 'object', properties: { city: { type: 'string' } } } }, { name: 'get_time', description: 't', parameters: { type: 'object' } }]
const t1 = await ask({ messages: [user('use a tool please')], tools })
check('they’re the thread’s dynamic tools', sent('thread/start')[0].dynamicTools?.[0]?.name === 'get_weather' && !!sent('thread/start')[0].dynamicTools[0].inputSchema, sent('thread/start')[0].dynamicTools)
check('a call comes back to Stitch’s loop', t1.res.toolCalls?.length === 1 && t1.res.toolCalls[0].name === 'get_weather' && t1.res.toolCalls[0].args.city === 'Oslo' && t1.res.toolCalls[0].id === 'exec-1', t1.res.toolCalls)
check('stop reason says tools', t1.res.stopReason === 'tool_calls', t1.res.stopReason)
check('the turn was stopped there', sent('turn/interrupt').length === 1)
check('Codex isn’t left waiting for the answer', lines().some((l) => l.afterInterrupt === 0), lines().filter((l) => l.afterInterrupt !== undefined))
check('what it said first is kept', t1.text === 'Checking. ', t1.text)
clear()
const t2 = await ask({ messages: [user('two tools please')], tools })
check('two calls together are one step', t2.res.toolCalls?.length === 2 && t2.res.toolCalls[1].name === 'get_time', t2.res.toolCalls)
clear()
const refused = await ask({ messages: [user('it asks approval')] })
const answered = lines().find((l) => l.id === 0 && l.error)
check('anything else Codex asks for is refused', !!answered || lines().some((l) => l.error?.message?.includes('requestApproval')), lines().filter((l) => l.error))
check('and the turn carries on', refused.text === 'carried on', refused.text)

console.log('\nJSON')
clear()
const schema = { type: 'object', properties: { a: { type: 'integer' } } }
const sh = await ask({ messages: [user('a good one')], jsonSchema: schema })
check('a schema goes as the turn’s output schema', JSON.stringify(sent('turn/start')[0].outputSchema) === JSON.stringify(schema) && sh.text.startsWith('Hello'))
clear()
const bad = await ask({ messages: [user('a bad shape')], jsonSchema: schema })
check('a schema the API refuses: once more without', sent('turn/start').length === 2 && !sent('turn/start')[1].outputSchema && bad.text.startsWith('Hello'), sent('turn/start').length)

console.log('\nEffort')
clear()
await ask({ messages: [user('hello')], effort: 'max' })
check('no model list read yet: Max = max', sent('turn/start')[0].effort === 'max', sent('turn/start')[0].effort)
const models = await codex.listCodexModels()
check('the plan’s models', models.map((m) => m.id).join() === 'gpt-6-astra,gpt-older' && models[0].name === 'GPT-6-Astra', models)
check('pictures where the model takes them', models[0].vision === true && models[1].vision === false)
check('the window Codex reported', models[0].contextLength === 300000, models[0].contextLength)
clear()
await ask({ model: 'gpt-older', messages: [user('hello')], effort: 'max' })
check('a model without max gets its highest', sent('turn/start')[0].effort === 'xhigh', sent('turn/start')[0].effort)
const sup = effortSupport('codex', models[0])
check('the slider’s stops', sup.levels.join() === 'low,medium,high,max' && sup.how === 'native', sup)
check('Off lands on Low (it can’t be switched off)', effectiveEffort(sup, 'off') === 'low', effectiveEffort(sup, 'off'))
check('Ultra thinks at Max', effectiveEffort(sup, 'ultra') === 'max')
check('before its list is read: all four stops', effortSupport('codex', undefined).levels.join() === 'low,medium,high,max')

console.log('\nStop, a used-up plan, a crash')
clear()
const ctrl = new AbortController()
setTimeout(() => ctrl.abort(), 150)
let stopped = ''
await ask({ messages: [user('hang')] }, ctrl.signal).catch((e) => (stopped = e.message))
check('Stop ends the turn', stopped === 'Stopped' && sent('turn/interrupt').length === 1, stopped)
let out1 = ''
await ask({ messages: [user('the plan is out')] }).catch((e) => (out1 = e.message))
check('a used-up plan says which limit and until when', /weekly limit is used up/i.test(out1), out1)
check('and the reset time', /until /.test(out1), out1)
let crash = ''
await ask({ messages: [user('crash now')] }).catch((e) => (crash = e.message))
check('Codex going away ends the reply with a reason', /Codex stopped/.test(crash), crash)
await new Promise((r) => setTimeout(r, 200))
const again = await ask({ messages: [user('hello')] })
check('the next request starts it again', again.text.startsWith('Hello'), again.text)

console.log('\nStatus')
const s = codex.codexStatus()
check('signed in, on the plan', s.installed && s.signedIn && s.plan === 'Pro Lite' && s.running, s)
check('its limits', s.limits?.windows?.length === 1, s.limits)
check('status went out as events', (globalThis.__events ?? []).some(([c]) => c === 'codex:status'))
const fresh = await codex.refreshCodex()
check('a refresh reads the limits again', fresh.limits?.windows?.[0]?.usedPercent === 12, fresh.limits)
await codex.signInCodex()
check('signing in opens the browser at Codex’s address', globalThis.__opened === 'https://auth.openai.example/start', globalThis.__opened)
await new Promise((r) => setTimeout(r, 120))
check('it finishes when Codex says so', !codex.codexStatus().signingIn)
const src = readFileSync(join(root, 'src/main/services/llm/codex.ts'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
check('Stitch has no code that opens Codex’s token file', !/readFile[^\n]*auth|auth\.json['"`]|\bauthJson\b/.test(src))

console.log('\nThe plan’s words')
check('plan names', shared.planName('prolite') === 'Pro Lite' && shared.planName('plus') === 'Plus' && shared.planName('self_serve_business_usage_based') === 'Business' && shared.planName('enterprise_cbp_automation') === 'Enterprise' && shared.planName('edu_pro') === 'Edu' && shared.planName('unknown') === undefined && shared.planName(null) === undefined)
check('a new plan keeps its own words', shared.planName('hyper_max') === 'Hyper max', shared.planName('hyper_max'))
check('window labels', shared.windowLabel(300) === '5-hour' && shared.windowLabel(10080) === 'Weekly' && shared.windowLabel(1440) === 'Daily' && shared.windowLabel(90) === '90-minute' && shared.windowLabel(null) === 'Usage')
const l = shared.limitsOf({ primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 2000 }, secondary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1000 }, planType: 'plus', credits: { hasCredits: true, balance: '12', unlimited: false } }, 1)
check('a plan with two windows (Plus’s 5 hours): the shortest first', l.windows[0].label === '5-hour' && l.windows[1].label === 'Weekly', l.windows)
check('credits and plan', l.plan === 'Plus' && l.credits.balance === '12', l)
check('one window is fine', shared.limitsOf({ primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 9 }, secondary: null }, 1).windows.length === 1)
check('nothing readable: nothing', shared.limitsOf(null) === undefined && shared.limitsOf({ primary: null, secondary: null }).windows.length === 0)
const now = 1_000_000_000_000
check('resets soon', shared.resetWords(now / 1000 + 600, now) === 'resets in 10 min', shared.resetWords(now / 1000 + 600, now))
check('resets in hours', shared.resetWords(now / 1000 + 7200, now) === 'resets in 2 h')
check('already reset', shared.resetWords(now / 1000 - 5, now) === 'resets now')
check('one line', /^5-hour 5% used, resets .* · Weekly 40% used, resets /.test(shared.limitsLine(shared.limitsOf({ primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: now / 1000 + 600 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: now / 1000 + 7200 } }), now)))
check('effort words', shared.codexEffort('max', ['low', 'high', 'max']) === 'max' && shared.codexEffort('ultra', ['low', 'high', 'xhigh']) === 'xhigh' && shared.codexEffort('off', ['low', 'high']) === 'low' && shared.codexEffort('off', ['none', 'low']) === 'none' && shared.codexEffort(undefined, []) === undefined)

codex.shutdownCodex()
await new Promise((r) => setTimeout(r, 200))
// (Windows lets go of the stand-in's working folder a moment after its process tree is ended.)
try {
  await rm(box, { recursive: true, force: true, maxRetries: 30, retryDelay: 250 })
} catch (err) {
  console.log(`(couldn't clear ${box}: ${err.message})`)
}
console.log(failed ? `\n✗ ${failed} failed` : '\n✓ all passed')
process.exit(failed ? 1 : 0)
