// Checks for multi-agent workflows ("Ultra" / "Ultracode"): the script contract (src/shared/workflow-script.ts — meta
// read without evaluating code, Claude-style and DeepSeek Harness-style; the JSON Schema subset; the JSON in an agent's
// reply), the prelude's hooks run in Node against a mock host (parallel's barrier and nulls, pipeline's stages with no
// barrier, misused hooks that kill the run even inside parallel / pipeline, top-level return, phase / log, budget,
// error lines), the pieces of src/shared/workflows.ts + llm-params.ts the slider and the backends rely on, the memory
// plan's workflow cap — and the engine end to end (src/renderer/src/lib/agent/workflows.ts with the store, IPC and the
// agent loop stubbed by a scripted model; the real sandbox host + worker in a Node worker thread): slots, schemas and
// their retry, the chat's budget as one ledger (null once spent, runs at once, undelivered runs, raised budgets),
// unique run ids, helpers' tools within the parent agent's, local loads planned together, import() in prompts vs code,
// stopping, misuse, error lines, the note in the chat; the workflow tool itself (results sized to the chat's context,
// waits); spawn_subagents batches on the shared runner and skill tools in the same worker, both as before.
// No Electron, no real models. Run: node scripts/test-workflows.mjs
import { build } from 'esbuild'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { Worker as NodeWorker } from 'node:worker_threads'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'workflows-'))
const entry = join(dir, 'entry.ts')
writeFileSync(
  entry,
  ['workflow-script', 'workflows', 'llm-params', 'subagents'].map((f) => `export * from ${JSON.stringify(join(root, `src/shared/${f}.ts`))}`).join('\n')
)
const out = join(dir, 'bundle.mjs')
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, alias: { '@shared': join(root, 'src/shared') }, logLevel: 'error' })
const m = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
const { parseWorkflowScript, readLiteral, checkMeta, schemaProblem, checkSchema, lastJson, wrapWorkflow, scriptLine, chatWorkflowSpend, ultraKindOf, ultraLabel, workflowRunId, effectiveEffort, openAiEffort, nearestHarnessValue, modelLevel, isEffort, effortSupport, planSubagents, helperToolGroups, WORKFLOW_LIMITS } = m

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`)
  else {
    failures++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
const refused = (name, r, pattern) => check(name, !r.ok && pattern.test(r.error), r.ok ? 'accepted' : r.error)

// ─── meta ────────────────────────────────────────────────────────────────────

console.log('parseWorkflowScript: Claude-style')
{
  const script = [
    '// Review a change from several angles',
    'export const meta = {',
    "  name: 'review-change', // a comment after a value",
    '  description: "Read the diff {carefully} and list risks — it\'s \\"thorough\\" /* not a comment */",',
    '  /* a block',
    '     comment */',
    "  'whenToUse': `When a change touches",
    'several modules`,',
    "  phases: [{ title: 'Read', detail: 'one reader per file', }, 'Judge',],",
    '}',
    "phase('Read')",
    'const x = 1',
    'return x'
  ].join('\n')
  const r = parseWorkflowScript(script)
  check('accepted', r.ok, r.error)
  eq('name', r.meta?.name, 'review-change')
  eq('description keeps braces, quotes and comment-like text', r.meta?.description, 'Read the diff {carefully} and list risks — it\'s "thorough" /* not a comment */')
  eq('whenToUse from a backtick string over two lines', r.meta?.whenToUse, 'When a change touches\nseveral modules')
  eq('phases (objects and strings, trailing commas)', r.meta?.phases, [{ title: 'Read', detail: 'one reader per file' }, { title: 'Judge' }])
  const lines = r.body.split('\n')
  eq('body keeps its line numbers (meta lines are empty)', [lines.length, lines[10], lines[12]], [13, "phase('Read')", 'return x'])
  check('meta is gone from the body', !/export|meta/.test(r.body), r.body)
}
{
  const r = parseWorkflowScript("export const meta = { name: 'x', description: 'y' };\nreturn 1")
  check('one-line meta with a semicolon', r.ok && r.body.trim() === 'return 1', r.error ?? r.body)
  const r2 = parseWorkflowScript("const meta = { name: 'x', description: 'y', }\nreturn 2")
  check('`const meta` without export at the top', r2.ok && r2.body.trim() === 'return 2', r2.error)
  const r3 = parseWorkflowScript("'use strict'\nexport const meta = {name:'n',description:'d'}\nreturn 3")
  check('meta on a later line', r3.ok && r3.meta.name === 'n' && r3.body.includes("'use strict'"), r3.error)
  const r4 = parseWorkflowScript('export const meta = { "name": "quoted-keys", "description": "JSON works too", "phases": [] }\nreturn 4')
  check('JSON-style meta', r4.ok && r4.meta.name === 'quoted-keys' && !r4.meta.phases, r4.error)
  const r5 = parseWorkflowScript("export const meta = { name: 'n', description: 'd', limits: { n: 0x10, big: 1_000, neg: -2.5e1, ok: true, none: null } }\nreturn 5")
  check('numbers (hex, separators, exponents), booleans, null; unknown keys ignored', r5.ok, r5.error)
  const lit = readLiteral("{ n: 0x10, big: 1_000, neg: -2.5e1, s: 'a\\nb\\u0041\\u{1F600}', arr: [1, , 2] }".replace(', , 2', ', 2'))
  eq('readLiteral values', lit.value, { n: 16, big: 1000, neg: -25, s: 'a\nbA😀', arr: [1, 2] })
  const proto = readLiteral('{ "__proto__": { "polluted": true } }').value
  check('a "__proto__" key is plain data', Object.getPrototypeOf(proto) === Object.prototype && proto.__proto__ !== undefined && {}.polluted === undefined)
}

console.log('parseWorkflowScript: DeepSeek Harness-style (meta apart)')
{
  const r = parseWorkflowScript("phase('Go')\nreturn await agent('hi')", { name: 'dsh-run', description: 'From dsh', phases: [{ title: 'Go' }] })
  check('meta object', r.ok && r.meta.name === 'dsh-run' && r.body.startsWith("phase('Go')"), r.error)
  const r2 = parseWorkflowScript('return 1', '{"name":"json-meta","description":"JSON string"}')
  check('meta as a JSON string', r2.ok && r2.meta.name === 'json-meta', r2.error)
  const r3 = parseWorkflowScript('return 1', "{ name: 'lit-meta', description: 'a JS literal string', }")
  check('meta as a JS literal string', r3.ok && r3.meta.name === 'lit-meta', r3.error)
  const r4 = parseWorkflowScript("export const meta = { name: 'own', description: 'd' }\nreturn 1", { name: 'given', description: 'd' })
  check('the script’s own meta wins', r4.ok && r4.meta.name === 'own', r4.error)
  // A prompt quoting `export const meta = …` is text: never the meta, never blanked out of the prompt.
  const quoted = 'const t = `x\nexport const meta = 1 (quoted)`\nreturn t'
  const r5 = parseWorkflowScript(quoted, { name: 'o', description: 'd' })
  check('a prompt quoting meta (not a literal) is text', r5.ok && r5.meta.name === 'o' && r5.body === quoted, r5.error ?? r5.body)
  const quotedLit = "const t = `Write a workflow:\nexport const meta = { name: 'inner', description: 'quoted' }\nreturn 1`\nreturn await agent(t)"
  const r6 = parseWorkflowScript(quotedLit, { name: 'o', description: 'd' })
  check('a prompt quoting a whole meta literal is text too', r6.ok && r6.meta.name === 'o' && r6.body === quotedLit, r6.error ?? r6.body)
  const r7 = parseWorkflowScript("const t = `Like this:\nexport const meta = { ...base }`\nexport const meta = { name: 'real', description: 'd' }\nreturn await agent(t)")
  check('Claude-style: a statement, a prompt quoting meta, then the real meta', r7.ok && r7.meta.name === 'real' && r7.body.includes('{ ...base }'), r7.error)
}

console.log('parseWorkflowScript: refused, with what to fix')
refused('no meta at all', parseWorkflowScript('return 1'), /needs its meta/)
refused('missing name', parseWorkflowScript("export const meta = { description: 'd' }\nreturn 1"), /meta\.name is missing/)
refused('empty name', parseWorkflowScript("export const meta = { name: '  ', description: 'd' }\nreturn 1"), /meta\.name is missing/)
refused('missing description', parseWorkflowScript("export const meta = { name: 'n' }\nreturn 1"), /meta\.description is missing/)
refused('a phase without a title', parseWorkflowScript("export const meta = { name: 'n', description: 'd', phases: [{ detail: 'x' }] }\nreturn 1"), /phases\[0\] needs a title/)
refused('phases not an array', parseWorkflowScript("export const meta = { name: 'n', description: 'd', phases: 'a' }\nreturn 1"), /phases must be an array/)
refused('a variable in meta', parseWorkflowScript("const NAME = 'x'\nexport const meta = { name: NAME, description: 'd' }\nreturn 1"), /line 2.*`NAME` isn’t a plain value/)
refused('a call in meta', parseWorkflowScript("export const meta = { name: String('x'), description: 'd' }\nreturn 1"), /`String` isn’t a plain value/)
refused('an expression in meta', parseWorkflowScript("export const meta = { name: 'a' + 'b', description: 'd' }\nreturn 1"), /no \+, calls/)
refused('${…} in a backtick string', parseWorkflowScript('export const meta = { name: `a${1}`, description: \'d\' }\nreturn 1'), /can’t use \$\{…\}/)
refused('shorthand property', parseWorkflowScript("const name = 'x'\nexport const meta = { name, description: 'd' }\nreturn 1"), /shorthand/)
refused('unterminated string', parseWorkflowScript("export const meta = { name: 'x, description: 'd' }\nreturn 1"), /line 1/)
refused('unclosed object', parseWorkflowScript("export const meta = { name: 'x', description: 'd'\nreturn 1"), /never closed|expected/)
refused('`as const` after meta', parseWorkflowScript("export const meta = { name: 'x', description: 'd' } as const\nreturn 1"), /nothing may follow/)
refused('no body', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\n// nothing\n"), /no steps/)
refused('import statements', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\nimport fs from 'fs'\nreturn 1"), /can’t import/)
refused('another export', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\nexport default 1"), /Only meta is exported/)
refused('meta twice', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\nexport const meta = { name: 'y', description: 'd' }\nreturn 1"), /meta twice/)
refused('an indented import', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\nconst a = 1\n  import { b } from 'b'\nreturn a"), /line 3: a workflow can’t import/)
refused('import() at the start of a line', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\nimport('fs')\nreturn 1"), /can’t import/)
refused('export function', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\nexport function f() {}\nreturn 1"), /Only meta is exported/)
refused('an import after a template literal and a regex', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\nconst t = `a\nb`\nconst re = /['\"`]/g\nimport x from 'y'\nreturn t"), /line 5: a workflow can’t import/)
refused('an empty script', parseWorkflowScript('   '), /empty/)

console.log('parseWorkflowScript: prompt text that mentions import / export is just text')
{
  const accepted = (name, body) => {
    const r = parseWorkflowScript(`export const meta = { name: 'x', description: 'd' }\n${body}`)
    check(name, r.ok, r.error)
  }
  accepted('lines of a backtick prompt', "const p = `Steps:\nimport the data from the sheet\nexport the report as PDF\nexport const meta = 1 (quoted from the code)\nimport { a } from 'b'`\nreturn await agent(p)")
  accepted('quoted strings and comments', "const a = 'import x from \"y\"'\n// import fs from 'fs'\n/*\nexport default 1\n*/\nreturn a")
  accepted('a template inside ${…} inside a template', "const t = `a ${`b\nimport x from 'y'`} c\nexport this`\nreturn t")
  accepted('code with braces inside ${…}', "const t = `a ${ { x: '}' }.x } b\nimport ok`\nreturn t")
  accepted('a regex with quotes and backticks before a prompt', "const re = /[`'\"]/g\nconst t = `\nimport nothing`\nreturn re.test(t)")
  accepted('division is not a regex', "const a = 4 / 2, b = a / 1\nconst t = `x\nexport it`\nreturn t")
  accepted('object keys named import / export', "const o = {\n  import: 1,\n  export : 2\n}\nreturn o")
  accepted('a property named import on the next line', "const o = { import: (x) => x }\nconst v = o.\nimport(1)\nreturn v")
  accepted('a string continued with \\ before a CRLF', "const s = 'a \\\r\nimport x from \"y\"'\r\nreturn s")
  accepted('division after a postfix ++', 'let n = 4\nconst h = n++ / 2, t = `\nimport x`\nreturn t')
}
refused('an import after a postfix ++ division', parseWorkflowScript("export const meta = { name: 'x', description: 'd' }\nlet n = 4\nconst h = n-- / 2\nimport x from 'y'\nreturn h"), /line 4: a workflow can’t import/)
refused('too long', parseWorkflowScript(`export const meta = { name: 'x', description: 'd' }\n${'//'.padEnd(70_000, 'x')}\nreturn 1`), /at most 60000/)
refused('dsh meta not an object', parseWorkflowScript('return 1', '[1, 2]'), /meta must be an object/)
check('checkMeta trims and caps', checkMeta({ name: '  n  ', description: ' d ', phases: ['A', 'A', { title: 'B' }] }).meta?.phases?.length === 2)

// ─── schemas ─────────────────────────────────────────────────────────────────

console.log('schemaProblem')
const findings = {
  type: 'object',
  description: 'what a reviewer found',
  properties: {
    findings: {
      type: 'array',
      items: { type: 'object', properties: { file: { type: 'string' }, score: { type: 'number' }, line: { type: 'integer' }, severity: { enum: ['low', 'high'] } }, required: ['file', 'score'], additionalProperties: false }
    },
    verdict: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    kind: { const: 'review' },
    tags: { type: ['array', 'null'], items: { type: 'string' } },
    extra: { type: 'object', additionalProperties: { type: 'number' } },
    pick: { oneOf: [{ type: 'string' }, { type: 'integer' }] }
  },
  required: ['findings']
}
eq('a full schema is fine', schemaProblem(findings), null)
eq('annotations are accepted', schemaProblem({ $schema: 'x', type: 'object', default: {}, examples: [], title: 't' }), null)
check('minimum is refused loudly', /schema\.properties\.n\.minimum isn’t supported/.test(schemaProblem({ type: 'object', properties: { n: { type: 'number', minimum: 0 } } }) ?? ''))
check('a bad type', /type must be one of/.test(schemaProblem({ type: 'float' }) ?? ''))
check('required must list names', /required must be a list/.test(schemaProblem({ type: 'object', required: 'a' }) ?? ''))
check('tuple items are refused', /items must be one schema/.test(schemaProblem({ type: 'array', items: [{ type: 'string' }] }) ?? ''))
check('not an object', /must be an object/.test(schemaProblem('string') ?? ''))
check('empty enum', /enum must be a non-empty list/.test(schemaProblem({ enum: [] }) ?? ''))

console.log('checkSchema')
const good = { findings: [{ file: 'a.ts', score: 0.5, line: 3, severity: 'high' }], verdict: null, kind: 'review', tags: null, extra: { a: 1 }, pick: 2 }
eq('a matching value', checkSchema(good, findings), null)
eq('a nested wrong type', checkSchema({ findings: [{ file: 'a', score: 1 }, { file: 'b', score: 1 }, { file: 'c', score: 'x' }] }, findings), 'result.findings[2].score: expected number, got string')
eq('integer vs number', checkSchema({ findings: [{ file: 'a', score: 1, line: 1.5 }] }, findings), 'result.findings[0].line: expected integer, got number')
eq('missing required', checkSchema({}, findings), 'result.findings: missing (required)')
eq('missing nested required', checkSchema({ findings: [{ file: 'a' }] }, findings), 'result.findings[0].score: missing (required)')
eq('additionalProperties false', checkSchema({ findings: [{ file: 'a', score: 1, why: 'x' }] }, findings), 'result.findings[0].why: not allowed (the schema has no such property)')
check('enum', /result\.findings\[0\]\.severity: expected one of "low", "high"/.test(checkSchema({ findings: [{ file: 'a', score: 1, severity: 'mid' }] }, findings) ?? ''))
check('const', /result\.kind: expected "review"/.test(checkSchema({ findings: [], kind: 'other' }, findings) ?? ''))
check('anyOf', /result\.verdict: matches none/.test(checkSchema({ findings: [], verdict: 3 }, findings) ?? ''))
eq('a type list', checkSchema({ findings: [], tags: ['a'] }, findings), null)
eq('additionalProperties schema', checkSchema({ findings: [], extra: { a: 'x' } }, findings), 'result.extra.a: expected number, got string')
eq('oneOf: exactly one', checkSchema({ findings: [], pick: 'x' }, findings), null)
check('oneOf: none', /result\.pick: matches none/.test(checkSchema({ findings: [], pick: true }, findings) ?? ''))
eq('odd keys in paths', checkSchema({ 'a b': 'x' }, { type: 'object', properties: { 'a b': { type: 'number' } } }), 'result["a b"]: expected number, got string')
eq('top-level array', checkSchema([1, 'x'], { type: 'array', items: { type: 'number' } }), 'result[1]: expected number, got string')
eq('null is not an object', checkSchema(null, { type: 'object' }), 'result: expected object, got null')

console.log('lastJson')
eq('a whole JSON reply', lastJson('{"a":1}'), { found: true, value: { a: 1 } })
eq('prose then JSON', lastJson('Here it is — {curly} words first.\n{"a": {"b": [1, 2]}, "s": "a } in a string"}'), { found: true, value: { a: { b: [1, 2] }, s: 'a } in a string' } })
eq('the last of several objects', lastJson('First {"a":1} then {"a":2}.'), { found: true, value: { a: 2 } })
eq('a fenced block', lastJson('Sure:\n```json\n{"x": true}\n```\nDone.'), { found: true, value: { x: true } })
eq('JS-style object', lastJson("Result: { score: 3, why: 'it is fine', }"), { found: true, value: { score: 3, why: 'it is fine' } })
eq('an unclosed brace in prose before it', lastJson('Use { for blocks. Answer: {"ok": true}'), { found: true, value: { ok: true } })
eq('an array when asked', lastJson('Items: ["a", "b"]', 'array'), { found: true, value: ['a', 'b'] })
eq('none', lastJson('No JSON here.'), { found: false })

// ─── the prelude ─────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A mock host: agent(prompt, opts) answers by `answer(prompt, opts)`; phases / logs are recorded; spend grows by `perAgent`. */
function mockHost({ answer = async (p) => `done: ${p}`, total = null, maxAgents = 200, perAgent = 0, misuse } = {}) {
  const events = []
  let spent = 0
  const host = {
    context: { total, maxAgents },
    async agent(prompt, opts) {
      events.push(`start ${prompt}`)
      if (misuse) {
        const why = misuse(prompt, opts)
        if (why) return { misuse: why, spent }
      }
      try {
        const value = await answer(prompt, opts)
        spent += perAgent
        events.push(`end ${prompt}`)
        return { ok: true, value, spent }
      } catch (e) {
        spent += perAgent
        events.push(`fail ${prompt}`)
        return { ok: false, error: String(e), spent }
      }
    },
    async phase(title) {
      events.push(`phase ${title}`)
      return { spent }
    },
    async log(text) {
      events.push(`log ${text}`)
      return { spent }
    },
    async budget() {
      return { total, spent }
    }
  }
  return { host, events }
}

/** Run a body the way the sandbox does: the wrapped code evaluated as stitch-skill.js, then run(args, host). */
async function runBody(body, host, args = {}) {
  const w = wrapWorkflow(body)
  const run = vm.runInNewContext(`${w.code}\n;run`, { console }, { filename: 'stitch-skill.js' })
  try {
    return { ok: true, value: await run(args, host), w }
  } catch (e) {
    return { ok: false, error: e, w }
  }
}

console.log('prelude: parallel')
{
  const { host } = mockHost({
    answer: async (p) => {
      if (p === 'b') throw new Error('agent failed')
      await sleep(p === 'a' ? 40 : 5)
      return p.toUpperCase()
    }
  })
  const r = await runBody(
    `const order = []
const out = await parallel([
  () => agent('a').then((v) => (order.push('a'), v)),
  () => agent('b'),
  () => agent('c').then((v) => (order.push('c'), v)),
  () => { throw new Error('thunk throws') },
  () => undefined
])
return { out, order }`,
    host
  )
  check('runs', r.ok, String(r.error?.stack ?? r.error))
  eq('waits for all; failed agent and throwing thunk give null', r.value?.out, ['A', null, 'C', null, null])
  eq('they ran at once (c finished before a)', r.value?.order, ['c', 'a'])
}

console.log('prelude: pipeline')
{
  const { host, events } = mockHost({ answer: async (p) => (await sleep(p.startsWith('s1:0') ? 60 : 5), p) })
  const r = await runBody(
    `return await pipeline([0, 1, 2],
  (x, item, i) => agent('s1:' + x),
  async (prev, item, i) => { if (item === 1) throw new Error('drop me'); return agent('s2:' + item + ':' + i + ':' + prev) },
  (prev) => prev + '!'
)`,
    host
  )
  check('runs', r.ok, String(r.error?.stack ?? r.error))
  eq('in input order; a throwing stage drops its item to null', r.value, ['s2:0:0:s1:0!', null, 's2:2:2:s1:2!'])
  const i2 = events.indexOf('start s2:2:2:s1:2')
  const e0 = events.indexOf('end s1:0')
  check('no barrier: item 2 reached stage 2 before item 0 left stage 1', i2 >= 0 && e0 >= 0 && i2 < e0, events.join(' | '))
  check('a dropped item skips its later stages', !events.some((e) => e.startsWith('start s2:1')), events.join(' | '))
}

console.log('prelude: misused hooks kill the run')
{
  const { host } = mockHost()
  const r = await runBody("const out = await parallel([() => agent('x', { colour: 'red' }), () => agent('y')])\nreturn out", host)
  check('an unknown option inside parallel', !r.ok && r.error.name === 'WorkflowMisuse' && /unknown option colour/.test(r.error.message), String(r.error?.message ?? 'resolved'))
  const r2 = await runBody("return await pipeline(['a'], (x) => agent(x, { model: 42 }))", mockHost({ misuse: (p, o) => (typeof o.model !== 'string' ? 'opts.model must be a string' : null) }).host)
  check('a host-side misuse inside pipeline', !r2.ok && /opts\.model must be a string/.test(r2.error.message), String(r2.error?.message ?? 'resolved'))
  const r3 = await runBody("return await parallel([() => agent('a'), 'not a function'])", host)
  check('a non-function in parallel', !r3.ok && /item 1 is string, not a function/.test(r3.error.message), String(r3.error?.message ?? 'resolved'))
  const r4 = await runBody("let caught = false\ntry { await agent('') } catch (e) { caught = true }\nreturn caught", host)
  check('swallowed with try/catch: still fatal when the body ends', !r4.ok && /prompt must be a non-empty string/.test(r4.error.message), String(r4.error?.message ?? r4.value))
  const r5 = await runBody("try { await agent('x', 'opts') } catch {}\nreturn await agent('y')", host)
  check('…and at the next hook call', !r5.ok && /opts must be an object/.test(r5.error.message), String(r5.error?.message ?? r5.value))
  const r6 = await runBody("return await pipeline(['a'], 5)", host)
  check('a non-function stage', !r6.ok && /stage 1 is number/.test(r6.error.message), String(r6.error?.message ?? 'resolved'))
  const r7 = await runBody("phase(42)\nreturn 1", host)
  check('phase without a title', !r7.ok && /phase\(title\)/.test(r7.error.message), String(r7.error?.message ?? 'resolved'))
  const r8 = await runBody("const xs = await parallel(Array.from({ length: 5 }, (_, i) => () => agent('n' + i)))\nreturn xs", mockHost({ maxAgents: 3 }).host)
  check('too many agents', !r8.ok && /more than 3 agents/.test(r8.error.message), String(r8.error?.message ?? 'resolved'))
}

console.log('prelude: return, phase, log, args, budget')
{
  const { host, events } = mockHost({ total: 1000, perAgent: 400 })
  const r = await runBody(
    `phase('Draft')
log('starting', { n: args.n })
const a = await agent('one')
const left = budget.remaining()
const b = await agent('two')
phase('Done')
return { a, b, left, spent: budget.spent(), total: budget.total, after: budget.remaining() }`,
    host,
    { n: 2 }
  )
  check('runs', r.ok, String(r.error?.stack ?? r.error))
  eq('the top-level return is the run’s value; budget follows each reply', r.value, { a: 'done: one', b: 'done: two', left: 600, spent: 800, total: 1000, after: 200 })
  eq('phase / log reach the host in order', events.filter((e) => /^(phase|log)/.test(e)), ['phase Draft', 'log starting {"n":2}', 'phase Done'])
  const spent = mockHost({ total: 500, perAgent: 300 })
  const r2 = await runBody("await agent('one')\nawait agent('two')\nconst x = await agent('three')\nphase('After')\nlog('still here')\nreturn [x, budget.remaining()]", spent.host)
  eq('agent() once the budget is spent gives null — nothing sticky, the run goes on', [r2.ok, r2.value, r2.error?.message], [true, [null, 0], undefined])
  check('…without asking the host', !spent.events.includes('start three') && spent.events.includes('log still here'), spent.events.join(' | '))
  const r3 = await runBody('return budget.remaining()', mockHost().host)
  eq('no limit = Infinity remaining (null total)', [r3.value === Infinity], [true])
  const r4 = await runBody('return undefined', mockHost().host)
  eq('undefined → null', r4.value, null)
  const r5 = await runBody("const x = await agent('a')\nreturn [x, args]", mockHost({ answer: async () => { throw new Error('no') } }).host, null)
  eq('a failed agent → null; args default to {}', r5.value, [null, {}])
  const flood = mockHost()
  const r6 = await runBody('for (let i = 0; i < 5000; i++) log(i)\nreturn 1', flood.host)
  check('a log() loop is capped (no flood of host calls)', r6.ok && flood.events.filter((e) => e.startsWith('log')).length === 2000, String(flood.events.length))
}

console.log('prelude: the chat’s budget as the host tells it')
{
  // The host answers what the chat's budget has left (`left`): the ledger of all the chat's runs, not this run's sum.
  let left = 250
  const calls = []
  const host = {
    context: { total: 250, maxAgents: 3 },
    async agent(p) {
      calls.push(p)
      if (p.startsWith('skip')) return { ok: false, error: 'budget spent', skipped: true, spent: 0, left: 500 }
      if (left <= 0) return { ok: false, error: 'budget spent', skipped: true, spent: 0, left: 0 }
      left -= 100
      return { ok: true, value: p, spent: 250 - left, left: Math.max(0, left) }
    },
    async phase() {
      return { spent: 0, left: Math.max(0, left) }
    },
    async log() {
      return { spent: 0, left: Math.max(0, left) }
    },
    async budget() {
      return {}
    }
  }
  const r = await runBody("const out = []\nfor (const p of ['a', 'b', 'c', 'd', 'e']) out.push(await agent(p))\nreturn [out, budget.remaining()]", host)
  eq('agents go while the chat has budget; after that null, without asking', [r.ok, r.value, calls], [true, [['a', 'b', 'c', null, null], 0], ['a', 'b', 'c']])
  left = 1000
  calls.length = 0
  const r2 = await runBody("const s = []\nfor (const p of ['skip1', 'skip2', 'skip3']) s.push(await agent(p))\nconst a = await agent('a')\nconst b = await agent('b')\nreturn [s, a, b]", { ...host, context: { total: 1000, maxAgents: 2 } })
  eq('agents the host skipped don’t count towards the run’s agents', [r2.ok, r2.value, r2.error?.message], [true, [[null, null, null], 'a', 'b'], undefined])
}

console.log('prelude: error lines point at the script')
{
  const script = "export const meta = { name: 'lines', description: 'd' }\n\nconst a = 1\nnull.boom\nreturn a"
  const p = parseWorkflowScript(script)
  const r = await runBody(p.body, mockHost().host)
  const lines = [...String(r.error?.stack).matchAll(/stitch-skill\.js:(\d+):\d+/g)].map((x) => scriptLine(Number(x[1]), r.w)).filter(Boolean)
  eq('a TypeError on script line 4', lines[0], 4)
  const r2 = await runBody("const xs = [1]\n\nawait agent('x', { nope: 1 })", mockHost().host)
  const l2 = [...String(r2.error?.stack).matchAll(/stitch-skill\.js:(\d+):\d+/g)].map((x) => scriptLine(Number(x[1]), r2.w)).filter(Boolean)
  eq('a misuse points at the call’s line (not the prelude)', l2[0], 3)
}

// ─── shared helpers ──────────────────────────────────────────────────────────

console.log('chatWorkflowSpend')
{
  const run = (id, spent) => ({ id, budget: { spent } })
  const messages = [
    { toolCalls: [{ workflow: run('c:1', 1000) }, {}] },
    { workflow: run('c:2', 250) },
    { workflow: run('c:1', 1000) }, // the same run on its note too: counted once
    { toolCalls: [{ workflow: run('c:3', 99) }] }
  ]
  eq('sums each run once', chatWorkflowSpend(messages), 1349)
  eq('skips runs still going', chatWorkflowSpend(messages, new Set(['c:3'])), 1250)
  eq('workflowRunId', workflowRunId('chat', 'call'), 'chat:call')
}

console.log('ultraKindOf')
eq('a workspace chat is code', ultraKindOf({ agent: { agentId: 'stitch', workspaceId: 'w1' } }), 'ultracode')
eq('the coder agent is code', ultraKindOf({ agent: { agentId: 'coder' } }), 'ultracode')
eq('a plain chat', ultraKindOf({}), 'ultra')
eq('the System Director', ultraKindOf({ agent: { agentId: 'system' } }), 'ultra')
eq('an agent whose default folder the chat works in is code', ultraKindOf({ agent: { agentId: 'helper' } }, { workspaceId: 'w2' }), 'ultracode')
eq('an agent without a folder stays Ultra', ultraKindOf({ agent: { agentId: 'helper' } }, {}), 'ultra')
eq('labels', [ultraLabel('ultra'), ultraLabel('ultracode')], ['Ultra', 'Ultracode'])

console.log('effort: ultra = max for the model')
{
  const all = { levels: ['off', 'low', 'medium', 'high', 'max'], recommended: 'medium', how: 'native' }
  const noMax = { levels: ['off', 'low', 'medium', 'high'], recommended: 'medium', how: 'native' }
  const none = { levels: [], recommended: 'off', how: 'none' }
  eq('ultra on a model with max', effectiveEffort(all, 'ultra'), 'max')
  eq('ultra on a model whose highest is high', effectiveEffort(noMax, 'ultra'), 'high')
  eq('ultra on a model that doesn’t think', effectiveEffort(none, 'ultra'), undefined)
  eq('modelLevel', [modelLevel('ultra'), modelLevel('high')], ['max', 'high'])
  eq('isEffort', [isEffort('ultra'), isEffort('mega')], [true, false])
  eq('OpenAI: ultra = high, xhigh where the model has it', [openAiEffort('o3', 'ultra'), openAiEffort('gpt-5.2', 'ultra'), openAiEffort('gpt-5.2', 'max')], ['high', 'xhigh', 'xhigh'])
  eq('harness values: ultra = the highest step', [nearestHarnessValue('ultra', ['low', 'medium', 'high']), nearestHarnessValue('ultra', ['low', 'high', 'xhigh']), nearestHarnessValue('ultra', ['minimal', 'low', 'medium', 'high', 'max'])], ['high', 'xhigh', 'max'])
  const gpt52 = effortSupport('openai', { id: 'gpt-5.2' })
  eq('a real model’s support: ultra → its Max', effectiveEffort(gpt52, 'ultra'), gpt52.levels.includes('max') ? 'max' : gpt52.levels[gpt52.levels.length - 1])
  check('no backend level is ever ultra', !['off', 'low', 'medium', 'high', 'max', 'ultra'].some((e) => effectiveEffort(all, e) === 'ultra'))
}

console.log('memory plan: a workflow’s cap')
{
  const GB = 2 ** 30
  const hosted = { key: 'anthropic::claude', label: 'Claude', place: 'hosted', loaded: true }
  const local = { key: 'llamacpp::qwen3-8b', label: 'Qwen3 8B', place: 'llamacpp', loaded: true, slots: 4 }
  const base = { gpus: [{ key: 'local:0', free: 8 * GB }], ramFree: 16 * GB, reserve: [], ramReserve: GB, mode: 'parallel' }
  const cap = WORKFLOW_LIMITS.hostedParallel
  const p = (parent, extra = {}) => planSubagents({ ...base, parent, wanted: [undefined], ...extra })
  eq(`hosted: up to ${cap} at once for a workflow`, p(hosted, { autoCap: cap }).perModel[hosted.key], cap)
  eq('…a batch keeps 4', p(hosted).perModel[hosted.key], 4)
  eq('the user’s own cap still wins', p(hosted, { autoCap: cap, maxParallel: 2 }).perModel[hosted.key], 2)
  eq('…up to the workflow ceiling', p(hosted, { autoCap: cap, maxParallel: 50 }).perModel[hosted.key], Math.max(8, cap))
  eq('a loaded local model: its slots', p(local, { autoCap: cap }).perModel[local.key], 4)
}

console.log('helper tools: never more than the parent agent’s')
{
  const g = helperToolGroups
  eq('unset = the parent’s', [g(['images', 'music'], undefined), g('none', undefined), g(undefined, undefined)], [['images', 'music'], 'none', 'all'])
  eq('a parent with every area: what was asked', [g('all', 'all'), g('all', ['music']), g('all', 'none')], ['all', ['music'], 'none'])
  eq('a parent with some areas: the overlap', [g(['images', 'music'], 'all'), g(['images', 'music'], ['images', 'video', 'images']), g(['images'], ['video'])], [['images', 'music'], ['images'], 'none'])
  eq('a parent with none: none', [g('none', 'all'), g('none', ['images'])], ['none', 'none'])
}

// ─── the engine, end to end ──────────────────────────────────────────────────
// src/renderer/src/lib/agent/workflows.ts bundled with stubs for the store, IPC and the agent loop (a scripted model);
// the real sandbox host (skills-sandbox.ts) runs the real sandbox worker in a Node worker thread.

const edir = mkdtempSync(join(tmpdir(), 'workflows-engine-'))
const stubFiles = {
  '@/lib/api': `const listeners = (globalThis.__listeners ??= [])
export function on(ev, fn) { listeners.push({ ev, fn }); return () => {} }
export async function invoke(ch, ...a) { return globalThis.__invoke ? globalThis.__invoke(ch, ...a) : null }
export const parseJsonLoose = () => null
export const errorText = (e) => String(e)`,
  '@/stores/db': `const data = (globalThis.__dbData ??= { connectors: {}, workspaces: {}, agents: {}, chats: {} })
export const db = {
  get: (name, id) => data[name]?.[id],
  all: (name) => Object.values(data[name] ?? {}),
  async update(name, id, fn) { const cur = data[name]?.[id]; if (!cur) return undefined; const next = fn(cur); data[name][id] = next; return next },
  async put(name, doc) { (data[name] ??= {})[doc.id] = doc; return doc },
  async patch() {},
  async remove() {}
}
export async function loadCollection() {}`,
  '@/stores/settings': 'export const useSettings = { getState: () => ({ settings: globalThis.__settings ?? {} }) }',
  '@/lib/llm': 'export function defaultLlm() { return globalThis.__defaultLlm }',
  '@/lib/voice-chat/conversation': "export const voiceAnnounce = () => false\nexport const voicePatch = () => false\nexport const useVoiceChat = { getState: () => ({ phase: 'off' }) }",
  '@/features/create/runtime': 'export const isRunning = () => false',
  // (The tool's helpers: flows and renders aren't part of these tests.)
  '@/lib/flows': 'export const passthroughRun = () => ({})\nexport async function startFlow() { return {} }',
  '@/stores/gen': 'export async function waitForChain() { return null }',
  // The agent loop: one reply per turn from globalThis.__model, its usage on the chat like the real loop writes it.
  '@/features/create/agent': `const virtual = (globalThis.__virtual ??= new Map())
export function setVirtualAgent(id, agent) { if (agent) virtual.set(id, agent); else virtual.delete(id) }
export function runAgent(chatId, cb, opts) {
  let aborted = false
  let wake
  const stopped = new Promise((r) => (wake = r))
  const done = (async () => {
    const doc = opts.doc
    const r = await globalThis.__model({ chatId, chat: doc.get(), agent: virtual.get(chatId), maxSteps: opts.maxSteps, aborted: stopped })
    if (aborted) return
    doc.save((x) => ({ ...x, usage: { input: 10, output: r.output ?? 0, reported: true, at: Date.now() }, messages: [...x.messages, { id: 'm' + Math.random(), role: 'assistant', content: r.text, createdAt: Date.now() }] }))
    cb.onUpdate(doc.get())
  })()
  return { abort: () => { aborted = true; wake() }, done }
}`
}
const stubPaths = {}
for (const [k, src] of Object.entries(stubFiles)) {
  const p = join(edir, `${k.replace(/[@/]/g, '_')}.mjs`)
  writeFileSync(p, src)
  stubPaths[k] = p
}
const resolveReal = (base) => [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find((p) => existsSync(p))
const stubPlugin = {
  name: 'stitch-stubs',
  setup(b) {
    b.onResolve({ filter: /^@(shared)?\// }, (args) => {
      if (stubPaths[args.path]) return { path: stubPaths[args.path] }
      const base = args.path.startsWith('@shared/') ? join(root, 'src/shared', args.path.slice(8)) : join(root, 'src/renderer/src', args.path.slice(2))
      const p = resolveReal(base)
      return p ? { path: p } : undefined
    })
  }
}
const engineOut = join(edir, 'engine.mjs')
const workerOut = join(edir, 'worker.mjs')
const engineEntry = join(edir, 'entry.ts')
writeFileSync(engineEntry, `export * from ${JSON.stringify(join(root, 'src/renderer/src/lib/agent/workflows.ts'))}
export { startBatch, cancelSubagents, useSubagents } from ${JSON.stringify(join(root, 'src/renderer/src/lib/agent/subagents.ts'))}
export { runInSandbox } from ${JSON.stringify(join(root, 'src/renderer/src/lib/skills-sandbox.ts'))}
export { tools as workflowTools, waitSeconds } from ${JSON.stringify(join(root, 'src/renderer/src/lib/agent/tools/workflows.ts'))}`)
await build({ entryPoints: [engineEntry], bundle: true, format: 'esm', platform: 'node', outfile: engineOut, plugins: [stubPlugin], define: { 'import.meta.env.DEV': 'false', 'import.meta.env.MODE': '"test"' }, logLevel: 'error' })
await build({ entryPoints: [join(root, 'src/renderer/src/lib/skills-sandbox.worker.ts')], bundle: true, format: 'esm', platform: 'neutral', outfile: workerOut, logLevel: 'error' })
const boot = join(edir, 'boot.mjs')
writeFileSync(
  boot,
  `import { parentPort, workerData } from 'node:worker_threads'
globalThis.postMessage = (m) => parentPort.postMessage(m)
globalThis.addEventListener = (type, fn) => { if (type === 'message') parentPort.on('message', (data) => fn({ data })) }
await import(workerData.bundle)`
)
// A web Worker over worker_threads, running the sandbox worker (whatever URL it's given).
globalThis.Worker = class {
  constructor() {
    this.w = new NodeWorker(boot, { workerData: { bundle: pathToFileURL(workerOut).href } })
    this.onmessage = null
    this.onerror = null
    this.w.on('message', (data) => this.onmessage?.({ data }))
    this.w.on('error', (err) => this.onerror?.({ message: err.message, preventDefault() {} }))
  }
  postMessage(msg) {
    this.w.postMessage(msg)
  }
  terminate() {
    void this.w.terminate()
  }
}
const E = await import(pathToFileURL(engineOut).href)
const { startWorkflow, cancelWorkflow, workflowSummary, forCard, deliverWorkflow, runningWorkflows, parallelHint, startBatch, cancelSubagents, chatBudget, callRunId, resultCharsFor, useWorkflows, workflowTools, waitSeconds } = E

globalThis.__dbData.connectors = {
  host: { id: 'host', category: 'llm', enabled: true, kind: 'anthropic', models: [{ id: 'claude', name: 'Claude' }, { id: 'other', name: 'Other Model' }] },
  lms: { id: 'lms', category: 'llm', enabled: true, kind: 'lmstudio', baseUrl: 'http://127.0.0.1:1234', models: [{ id: 'qwen', name: 'Qwen', sizeBytes: 5e9 }, { id: 'llama', name: 'Llama', sizeBytes: 5e9 }] }
}
const hosted = { connectorId: 'host', model: 'claude' }
const chat = (over = {}) => ({ id: 'chat1', title: 'Chat', createdAt: 0, updatedAt: 0, askBeforeGenerating: false, messages: [], effort: 'ultra', ...over })
const start = (script, over = {}) => startWorkflow({ parent: chat(), llm: hosted, script, background: false, voiceCall: false, ...over })
let active = 0
let peak = 0
const seen = []
const model = (fn) => {
  active = peak = 0
  seen.length = 0
  globalThis.__model = async (c) => {
    seen.push(c)
    active++
    peak = Math.max(peak, active)
    try {
      return await fn(c)
    } finally {
      active--
    }
  }
}
const wait = (ms, c) => Promise.race([sleep(ms), c.aborted])
const taskOf = (c) => c.chat.messages[0].content
const lastOf = (c) => c.chat.messages[c.chat.messages.length - 1].content

console.log('engine: a run on a hosted model')
{
  model(async (c) => (await wait(30, c), { text: `answer to ${taskOf(c)}`, output: 100 }))
  const s = await start(
    "export const meta = { name: 'fan-out', description: 'Ten questions at once', phases: [{ title: 'Ask' }, { title: 'Sum up' }] }\nphase('Ask')\nconst xs = await parallel(Array.from({ length: 10 }, (_, i) => () => agent('q' + i, { label: 'q' + i })))\nlog('got', xs.length)\nphase('Sum up')\nreturn xs"
  )
  check('started', s.ok, s.error)
  const r = await s.done
  eq('done, with the script’s value', [r.status, JSON.parse(r.result ?? 'null')], ['done', Array.from({ length: 10 }, (_, i) => `answer to q${i}`)])
  eq(`hosted: ${WORKFLOW_LIMITS.hostedParallel} at once, the rest waited for a slot`, [r.parallel, peak], [WORKFLOW_LIMITS.hostedParallel, WORKFLOW_LIMITS.hostedParallel])
  eq('every agent done in its phase, labelled', r.agents.map((a) => `${a.seq}:${a.label}:${a.status}:${a.phase}`), Array.from({ length: 10 }, (_, i) => `${i + 1}:q${i}:done:Ask`))
  eq('phases started in order', r.phases.map((p) => [p.title, !!p.startedAt]), [['Ask', true], ['Sum up', true]])
  eq('spend: output tokens summed', [r.budget.spent, r.agents[0].spent], [1000, 100])
  check('log line', r.logs.some((l) => l.text === 'got 10' && l.phase === 'Ask'), JSON.stringify(r.logs))
  check('plan in words', /Up to 8 agents at once on Claude \(hosted\)/.test(r.plan), r.plan)
  const instr = seen[0].agent.instructions
  check('each agent knows its workflow and that it can’t ask the user', /one agent of the workflow “fan-out”/.test(instr) && /can’t talk with the user/.test(instr), instr)
  eq('agents never run on Ultra themselves', seen.map((c) => c.chat.effort ?? 'unset').filter((e) => e === 'ultra'), [])
  eq('agents get WORKFLOW_LIMITS.agentSteps', seen[0].maxSteps, WORKFLOW_LIMITS.agentSteps)
  const sum = workflowSummary(r)
  eq('summary', [sum.status, sum.agents, sum.phases, sum.spent, sum.budget], ['done', { done: 10, failed: 0, total: 10 }, [{ title: 'Ask', agents: 10, done: 10 }, { title: 'Sum up', agents: 0 }], 1000, 'no limit'])
  check('the summary has no threads', !JSON.stringify(sum).includes('transcript'))
  check('the stored card keeps every thread', forCard(r).agents.every((a) => a.transcript?.length === 2))
}

console.log('engine: schemas, effort, models, empty replies')
{
  model(async (c) => {
    const t = taskOf(c)
    if (t === 'good') return { text: 'Here you go: {"score": 3}', output: 5 }
    if (t === 'fixable') return { text: lastOf(c).startsWith('Your reply didn’t match') ? '{"score": 4}' : 'I would say 4.', output: 5 }
    if (t === 'silent') return { text: '', output: 5 }
    return { text: '{"score": "high"}', output: 5 }
  })
  const s = await start(
    "export const meta = { name: 'scores', description: 'Score things' }\nconst schema = { type: 'object', properties: { score: { type: 'number' } }, required: ['score'] }\nconst xs = await parallel(['good', 'fixable', 'stubborn'].map((t) => () => agent(t, { schema, effort: t === 'good' ? 'ultra' : undefined })))\nconst y = await agent('silent')\nconst z = await agent('plain', { model: 'Other Model', effort: 'low' })\nreturn [...xs, y, z]"
  )
  const r = await s.done
  eq('checked objects; one fixed on a second turn; one never matched → null; no reply → null', JSON.parse(r.result ?? 'null'), [{ score: 3 }, { score: 4 }, null, null, '{"score": "high"}'])
  eq('statuses', r.agents.map((a) => a.status), ['done', 'done', 'error', 'error', 'done'])
  check('the schema error says where', /didn’t match the schema: result\.score: expected number, got string/.test(r.agents[2].error ?? ''), r.agents[2].error)
  check('no reply is an error', /without a reply/.test(r.agents[3].error ?? ''), r.agents[3].error)
  check('the schema is in the agent’s instructions', /JSON Schema/.test(seen.find((c) => taskOf(c) === 'good').agent.instructions))
  eq('effort: ultra → max for a helper, unset stays unset, low stays low', ['good', 'fixable', 'plain'].map((t) => seen.find((c) => taskOf(c) === t).chat.effort ?? 'unset'), ['max', 'unset', 'low'])
  eq('a model by name', [seen.find((c) => taskOf(c) === 'plain').chat.llm, r.agents[4].model], [{ connectorId: 'host', model: 'other' }, 'Other Model'])
}

console.log('engine: misused hooks end the run with what to fix')
{
  model(async () => ({ text: 'x', output: 1 }))
  const bad = async (call) => (await (await start(`export const meta = { name: 'bad', description: 'd' }\nreturn await parallel([() => ${call}])`)).done).error ?? ''
  check('an unknown tool area', /no tool area nope/.test(await bad("agent('x', { tools: ['nope'] })")))
  check('an unknown model', /no text model “missing-model”/.test(await bad("agent('x', { model: 'missing-model' })")))
  check('an unsupported schema keyword', /schema\.minimum isn’t supported/.test(await bad("agent('x', { schema: { type: 'number', minimum: 1 } })")))
  check('a bad effort', /opts\.effort must be/.test(await bad("agent('x', { effort: 'huge' })")))
  const r = await (await start("export const meta = { name: 'line', description: 'd' }\nconst x = null\n\nx.boom()\nreturn 1")).done
  eq('a script error: its kind and the script’s own line', [r.status, /^TypeError/.test(r.error ?? ''), r.line], ['error', true, 4])
  const r2 = await (await start("export const meta = { name: 'syntax', description: 'd' }\nconst x: number = 1\nreturn x")).done
  check('a syntax error says it must be plain JavaScript', r2.status === 'error' && /SyntaxError.*plain JavaScript/.test(r2.error ?? ''), r2.error)
  const s3 = await start('return 1')
  check('a script without meta never starts', !s3.ok && /needs its meta/.test(s3.error), JSON.stringify(s3))
}

console.log('engine: budgets')
{
  // (Each case on its own chat: the budget is a ledger of every run of a chat this window has seen.)
  model(async (c) => (await wait(5, c), { text: 'ok', output: 100 }))
  const earlier = [{ id: 'm', role: 'assistant', content: '', createdAt: 0, toolCalls: [{ id: 't', name: 'workflow', args: {}, status: 'done', workflow: { id: 'old', budget: { spent: 750 } } }] }]
  const s = await start("export const meta = { name: 'spend', description: 'd' }\nconst out = []\nfor (const t of ['one', 'two', 'three', 'four']) out.push(await agent(t))\nlog('left', budget.remaining())\nreturn out", { parent: chat({ id: 'b1', ultraBudget: 1000, messages: earlier }) })
  const r = await s.done
  eq('the chat’s budget less earlier runs', r.budget.total, 250)
  eq('agent() once it’s spent gives null: the run ends normally with what it has', [r.status, JSON.parse(r.result ?? 'null'), r.error], ['done', ['ok', 'ok', 'ok', null], undefined])
  eq('the agent that used it up still counts as done', r.agents.map((a) => a.status), ['done', 'done', 'done'])
  check('a log line says it’s spent; budget.remaining() is 0', r.logs.some((l) => /Ultra budget is spent \(1\.1k of 1k output tokens\)/.test(l.text)) && r.logs.some((l) => l.text === 'left 0'), JSON.stringify(r.logs.map((l) => l.text)))
  const s2 = await start("export const meta = { name: 'none-left', description: 'd' }\nreturn 1", { parent: chat({ id: 'b2', ultraBudget: 700, messages: earlier }) })
  check('a chat with nothing left refuses to start', !s2.ok && /budget .* is spent/.test(s2.error), JSON.stringify(s2))
  model(async (c) => (await wait(taskOf(c) === 'fast' ? 5 : 2000, c), { text: 'ok', output: taskOf(c) === 'fast' ? 500 : 1 }))
  const s3 = await start("export const meta = { name: 'overrun', description: 'd' }\nreturn await parallel(['fast', 'slow', 'slow2'].map((t) => () => agent(t)))", { parent: chat({ id: 'b3', ultraBudget: 400 }), llm: hosted })
  const r3 = await s3.done
  eq('spent mid-run: agents still working stop, the script returns what it has', [r3.status, JSON.parse(r3.result ?? 'null'), r3.agents.map((a) => a.status)], ['done', ['ok', null, null], ['done', 'cancelled', 'cancelled']])
  check('…and say why', r3.agents.slice(1).every((a) => /budget is spent/.test(a.error ?? '')), JSON.stringify(r3.agents.map((a) => a.error)))
  // Waiting for a slot when it runs out: they never start (skipped, not failed).
  globalThis.__invoke = async (ch) => (ch === 'llm:loadState' ? { state: 'loaded', options: { parallel: 1 } } : null)
  model(async (c) => (await wait(20, c), { text: 'x', output: 300 }))
  const r4 = await (await start("export const meta = { name: 'queued', description: 'd' }\nreturn await pipeline([1, 2, 3], (n) => agent('q' + n))", { parent: chat({ id: 'b4', ultraBudget: 250 }), llm: { connectorId: 'lms', model: 'qwen' } })).done
  eq('agents waiting for a slot when it’s spent are skipped', [r4.status, JSON.parse(r4.result ?? 'null'), r4.agents.map((a) => a.status)], ['done', ['x', null, null], ['done', 'skipped', 'skipped']])
  check('…saying why', r4.agents.slice(1).every((a) => /Not started: the chat’s Ultra budget was spent/.test(a.error ?? '')), JSON.stringify(r4.agents.map((a) => a.error)))
  eq('the summary counts them', workflowSummary(r4).agents, { done: 1, failed: 0, total: 3, skipped: 2 })
  globalThis.__invoke = undefined
}

console.log('engine: one budget for all of a chat’s runs')
{
  const own = (id, ultraBudget) => (globalThis.__dbData.chats[id] = chat({ id, ultraBudget }))
  const loop = "export const meta = { name: 'loop', description: 'd' }\nconst out = []\nfor (let i = 0; i < 4; i++) out.push(await agent('n' + i))\nreturn out"
  model(async (c) => (await wait(20, c), { text: 'ok', output: 200 }))
  const p5 = own('b5', 1000)
  const [a, b] = await Promise.all([start(loop, { parent: p5 }), start(loop, { parent: p5 })])
  const [ra, rb] = await Promise.all([a.done, b.done])
  const spent = ra.budget.spent + rb.budget.spent
  const got = [...JSON.parse(ra.result), ...JSON.parse(rb.result)].filter((x) => x !== null).length
  check('two runs at once share the chat’s 1k (only agents already working when it ran out go over)', spent >= 1000 && spent <= 1200 && got * 200 === spent, `spent ${spent}, ${got} answers`)
  eq('…and both end normally', [ra.status, rb.status], ['done', 'done'])
  eq('chatBudget: nothing left', chatBudget('b5').left, 0)

  // A background run that ended but whose note isn't in the chat yet still counts.
  const p6 = own('b6', 1000)
  model(async () => ({ text: 'ok', output: 600 }))
  const bg = await (await start("export const meta = { name: 'bg', description: 'd' }\nreturn await agent('x')", { parent: p6, background: true })).done
  const later = await (await start("export const meta = { name: 'later', description: 'd' }\nreturn budget.total", { parent: p6 })).done
  eq('ended, not delivered yet: counted', [bg.status, later.budget.total, JSON.parse(later.result)], ['done', 400, 400])
  await deliverWorkflow(bg)
  eq('…and once delivered, counted once (the store’s run, not also its note)', [globalThis.__dbData.chats.b6.messages.at(-1)?.workflow?.id, chatBudget('b6').left], [bg.id, 400])

  // Another run of the chat spends what's left: this run's agents still working stop.
  own('b7', 500)
  model(async (c) => (taskOf(c) === 'big' ? (await wait(40, c), { text: 'big', output: 600 }) : (await wait(3000, c), { text: 'slow', output: 10 })))
  const slow = await start("export const meta = { name: 'slow', description: 'd' }\nreturn await parallel([() => agent('s1'), () => agent('s2')])", { parent: globalThis.__dbData.chats.b7 })
  await sleep(100)
  const big = await start("export const meta = { name: 'big', description: 'd' }\nreturn await agent('big')", { parent: globalThis.__dbData.chats.b7 })
  const [rs, rbig] = await Promise.all([slow.done, big.done])
  eq('another run spent it: this one’s agents stop, both runs end normally', [rs.status, JSON.parse(rs.result ?? 'null'), rs.agents.map((x) => x.status), rbig.status, JSON.parse(rbig.result ?? 'null')], ['done', [null, null], ['cancelled', 'cancelled'], 'done', 'big'])

  // The user raises the budget: the next agents start again (nothing latched).
  own('b8', 300)
  model(async () => ({ text: 'ok', output: 300 }))
  const raise = await start("export const meta = { name: 'raise', description: 'd' }\nconst a = await agent('a')\nconst b = await agent('b')\nphase('Raised')\nconst c = await agent('c')\nreturn [a, b, c]", { parent: globalThis.__dbData.chats.b8 })
  const rr = await raise.done
  eq('spent: null (the prelude knows)', JSON.parse(rr.result ?? 'null'), ['ok', null, null])
  globalThis.__dbData.chats.b8 = { ...globalThis.__dbData.chats.b8, ultraBudget: 1000 }
  const again = await (await start("export const meta = { name: 'again', description: 'd' }\nreturn await agent('d')", { parent: globalThis.__dbData.chats.b8 })).done
  eq('raised: a new run gets what’s left of it', [again.budget.total, JSON.parse(again.result ?? 'null')], [700, 'ok'])
}

console.log('engine: run ids stay unique in a chat')
{
  model(async (c) => (await wait(taskOf(c) === 'slow' ? 1500 : 1, c), { text: 'ok', output: 1 }))
  const script = "export const meta = { name: 'ids', description: 'd' }\nreturn await agent('x')"
  // An earlier background run's result named `u1:call_1`; it's no longer in this window's store.
  const p = chat({ id: 'u1', messages: [{ id: 'm1', role: 'assistant', content: '', createdAt: 0, toolCalls: [{ id: 'call_1', name: 'workflow', args: {}, status: 'done', result: JSON.stringify({ ok: true, run: 'u1:call_1' }) }] }] })
  const a = await start(script, { parent: p, id: workflowRunId('u1', 'call_0'), callId: 'call_0' })
  await a.done
  const b = await start(script, { parent: p, id: workflowRunId('u1', 'call_0'), callId: 'call_0' })
  await b.done
  const c = await start(script, { parent: p, id: workflowRunId('u1', 'call_1'), callId: 'call_1' })
  await c.done
  eq('a provider’s reused call id (call_0 in every reply): each run its own id', [a.id, b.id, c.id], ['u1:call_0', 'u1:call_0#2', 'u1:call_1#2'])
  eq('callRunId: the newest run of that call', callRunId(useWorkflows.getState().runs, 'u1', 'call_0'), 'u1:call_0#2')
  const bg = await start("export const meta = { name: 'ids', description: 'd' }\nreturn await agent('slow')", { parent: p, id: 'u1:call_5', callId: 'call_5', background: true })
  const fg = await start(script, { parent: p, id: 'u1:call_5', callId: 'call_5' })
  check('one still going with that id: the new one starts too, on its own id', bg.ok && fg.ok && fg.id === 'u1:call_5#2', JSON.stringify([bg.id, fg.id ?? fg.error]))
  await fg.done
  eq('callRunId prefers the one still going', [callRunId(useWorkflows.getState().runs, 'u1', 'call_5'), useWorkflows.getState().runs['u1:call_5'].status], ['u1:call_5', 'running'])
  await bg.done
}

console.log('engine: helpers never get more tools than the chat’s agent')
{
  globalThis.__dbData.agents.narrow = { id: 'narrow', name: 'Narrow', engine: 'stitch', appTools: ['images', 'music'] }
  globalThis.__dbData.agents.closed = { id: 'closed', name: 'Closed', engine: 'stitch', appTools: 'none' }
  model(async () => ({ text: 'ok', output: 1 }))
  const script = "export const meta = { name: 'tools', description: 'd' }\nreturn await parallel([() => agent('dflt'), () => agent('all', { tools: 'all' }), () => agent('some', { tools: ['images', 'video'] }), () => agent('other', { tools: ['video'] }), () => agent('none', { tools: 'none' })])"
  const toolsOf = () => ['dflt', 'all', 'some', 'other', 'none'].map((t) => seen.find((c) => taskOf(c) === t)?.agent.appTools)
  const runFor = async (parent) => {
    seen.length = 0
    return (await start(script, { parent })).done
  }
  const r = await runFor(chat({ id: 't1', agent: { agentId: 'narrow' } }))
  eq('within the chat agent’s areas: default = its own, "all" = its own, a list = the overlap', toolsOf(), [['images', 'music'], ['images', 'music'], ['images'], 'none', 'none'])
  check('the card says so', r.logs.some((l) => /only the tool areas this chat’s agent may use \(images, music\)/.test(l.text)), JSON.stringify(r.logs.map((l) => l.text)))
  await runFor(chat({ id: 't2', agent: { agentId: 'closed' } }))
  eq('an agent with no tools: its helpers get none', toolsOf(), ['none', 'none', 'none', 'none', 'none'])
  await runFor(chat({ id: 't3' }))
  eq('Stitch’s own agent (every area): as asked', toolsOf(), ['all', 'all', ['images', 'video'], ['video'], 'none'])
  seen.length = 0
  const { done } = await startBatch({ parent: chat({ id: 't4', agent: { agentId: 'narrow' } }), llm: hosted, specs: [{ task: 'sub-all', tools: 'all' }, { task: 'sub-some', tools: ['music', 'voices'] }], mode: 'parallel', background: false, voiceCall: false })
  await done
  eq('spawn_subagents too', ['sub-all', 'sub-some'].map((t) => seen.find((c) => taskOf(c) === t)?.agent.appTools), [['images', 'music'], ['music']])
}

console.log('engine: local models a run loads are planned together')
{
  const GB = 2 ** 30
  const released = []
  const invoked = []
  globalThis.__invoke = async (ch, ...a) => {
    invoked.push(ch)
    if (ch === 'gpu:memory') {
      if (globalThis.__slowPlan) await sleep(3300)
      return { gpus: [{ key: 'local:0', total: 16 * GB, used: 4 * GB }], holders: [] }
    }
    if (ch === 'llama:hardware') return { ram: { free: 64 * GB } }
    if (ch === 'llm:loadState') return { state: 'unloaded' }
    if (ch === 'llm:release') released.push(a[1])
    return null
  }
  model(async (c) => (await wait(20, c), { text: `${c.chat.llm.connectorId}::${c.chat.llm.model}`, output: 1 }))
  // 10.5 GB free after ComfyUI's room: one 5 GB model (≈ 7 GB to load) fits, not two.
  const r = await (await start("export const meta = { name: 'two-local', description: 'd' }\nreturn await parallel([() => agent('a', { model: 'Qwen' }), () => agent('b', { model: 'Llama' })])")).done
  eq('the first loads, the second runs on the hosted model', JSON.parse(r.result ?? 'null'), ['lms::qwen', 'host::claude'])
  check('the card says why', r.logs.some((l) => /Llama \(6\.6 GB\) doesn’t fit next to what’s loaded — runs on Claude/.test(l.text)), JSON.stringify(r.logs.map((l) => l.text)))
  await sleep(50)
  eq('what the run loaded is let go after', released, ['qwen'])

  // The chat's own model is local and not loaded yet: its load counts too, so a second local model doesn't "fit" next to it.
  released.length = 0
  const own = await (await start("export const meta = { name: 'own-local', description: 'd' }\nreturn await parallel([() => agent('a'), () => agent('b', { model: 'Llama' })])", { llm: { connectorId: 'lms', model: 'qwen' } })).done
  eq('the chat’s own model loads, the other runs on the hosted model', JSON.parse(own.result ?? 'null'), ['lms::qwen', 'host::claude'])
  check('…saying why', own.logs.some((l) => /Llama \(6\.6 GB\) doesn’t fit next to what’s loaded — runs on Claude/.test(l.text)), JSON.stringify(own.logs.map((l) => l.text)))
  await sleep(50)
  eq('…and the chat’s own model is kept (the chat goes on using it)', released, [])

  // A plan that comes back after the run has ended holds nothing (else the model would never be let go).
  released.length = 0
  const s = await start("export const meta = { name: 'late-plan', description: 'd' }\nagent('x', { model: 'Qwen' })\nreturn 1")
  globalThis.__slowPlan = true
  const t0 = Date.now()
  const late = await s.done
  await sleep(Math.max(0, 3700 - (Date.now() - t0)))
  globalThis.__slowPlan = false
  eq('the run ended before its plan came back', [late.status, late.agents.map((x) => x.status)], ['done', ['cancelled']])
  const { done } = await startBatch({ parent: chat({ id: 'p1' }), llm: hosted, specs: [{ task: 'loads qwen', model: 'Qwen' }], mode: 'parallel', background: false, voiceCall: false })
  await done
  await sleep(50)
  eq('a later batch that loads the same model lets it go (no stale owner)', released, ['qwen'])
  globalThis.__invoke = undefined
}

console.log('engine: import() in prompts and in code')
{
  const ZW = String.fromCharCode(0x200b)
  model(async (c) => ({ text: 'read', output: 1 }))
  const prompt = "Explain:\nimport fs from 'fs'\nexport default fs\nand why import('x') loads lazily, or import ('y')"
  const r = await (await start(`export const meta = { name: 'imports', description: 'd' }\nreturn await agent(\`${prompt}\`)`)).done
  const task = seen.length ? taskOf(seen[seen.length - 1]) : ''
  eq('a prompt that mentions import() reaches its agent readable', [r.status, task.split(ZW).join('')], ['done', prompt])
  check('…its import( marked with a zero-width space (it can’t run as code)', task.includes(`import${ZW}('x')`) && task.includes(`import${ZW} ('y')`) && task.includes("import fs from 'fs'"), JSON.stringify(task))
  const r2 = await (await start("export const meta = { name: 'dyn', description: 'd' }\nconst m = await import('node:fs')\nreturn typeof m")).done
  check('code that calls import() can’t even be parsed', r2.status === 'error' && /SyntaxError/.test(r2.error ?? '') && /no import\(\)/.test(r2.error ?? ''), r2.error)
  const r3 = await (await start("export const meta = { name: 'dyn2', description: 'd' }\nconst f = (s) => s\nreturn f(import /* x */ ('node:fs'))")).done
  check('…also with a comment in between', r3.status === 'error' && /SyntaxError/.test(r3.error ?? ''), r3.error)
  const r4 = await (await start("export const meta = { name: 'evals', description: 'd' }\ntry {\n  await (0, eval)('imp' + 'ort(\"node:fs\")')\n  return 'loaded'\n} catch (e) {\n  return 'refused: ' + e.message\n}")).done
  eq('import() built at run time (eval) is still the throwing stub', [r4.status, JSON.parse(r4.result ?? 'null')], ['done', 'refused: import() is not available to skill tools'])
}

console.log('the workflow tool: results sized to the chat’s context, ids, waits')
{
  eq('wait: typed 30 s by default, at most 50', [waitSeconds(undefined, { source: 'chat' }), waitSeconds(120, { source: 'chat' })], [30, 50])
  eq('wait: voice 10 s at most — its default too', [waitSeconds(undefined, { source: 'voice', voice: true }), waitSeconds(5, { source: 'voice', voice: true }), waitSeconds(60, { source: 'voice', voice: true })], [10, 5, 10])
  eq('wait: a harness at most 45 s (main answers for it after 50)', [waitSeconds(undefined, { source: 'harness' }), waitSeconds(50, { source: 'harness' }), waitSeconds(0, { source: 'harness' })], [30, 45, 1])
  eq('resultCharsFor: ~15% of the window, within 1500…50k', [resultCharsFor(8000), resultCharsFor(1_000_000), resultCharsFor(1000), resultCharsFor(undefined)], [4200, WORKFLOW_LIMITS.resultChars, 1500, WORKFLOW_LIMITS.resultChars])
  globalThis.__dbData.connectors.small = { id: 'small', category: 'llm', enabled: true, kind: 'anthropic', models: [{ id: 'tiny', name: 'Tiny', contextLength: 8000 }] }
  const tiny = { connectorId: 'small', model: 'tiny' }
  globalThis.__dbData.chats.w1 = chat({ id: 'w1', llm: tiny })
  model(async () => ({ text: 'x'.repeat(10_000), output: 1 }))
  const tool = workflowTools[0]
  const script = "export const meta = { name: 'long', description: 'd' }\nreturn await agent('write a lot')"
  const res = await tool.run({ script }, { source: 'chat', chatId: 'w1', callId: 'call_0', llm: tiny })
  const j = JSON.parse(res.text)
  check('an 8k chat reads ~4.2k characters of a 10k result, and is told', typeof j.result === 'string' && j.result.length <= 4201 && /cut to 4200/.test(j.result_note ?? ''), JSON.stringify([j.result?.length, j.result_note]))
  eq('the card keeps the whole result', JSON.parse(res.workflow?.result ?? '""').length, 10_000)
  const res2 = await tool.run({ script }, { source: 'chat', chatId: 'w1', callId: 'call_0', llm: tiny })
  eq('the same call id again: its own run id', [res.workflow?.id, res2.workflow?.id], ['w1:call_0', 'w1:call_0#2'])
  model(async (c) => (await wait(200, c), { text: 'bg', output: 1 }))
  const h = JSON.parse((await tool.run({ script }, { source: 'harness', chatId: 'w1', callId: 'h1' })).text)
  check('from a harness it runs in the background and says to wait up to 45 s', h.ok && h.run === 'w1:h1' && /up to 45 s/.test(h.note), JSON.stringify(h))
  const w = JSON.parse((await tool.run({ action: 'wait', run: 'h1' }, { source: 'harness', chatId: 'w1' })).text)
  eq('wait (found by its call id) answers once it’s done', [w.status, w.result], ['done', 'bg'])
}

console.log('engine: local models share their parallel slots')
{
  globalThis.__invoke = async (ch) => (ch === 'llm:loadState' ? { state: 'loaded', options: { parallel: 2 } } : null)
  model(async (c) => (await wait(30, c), { text: 'x', output: 1 }))
  const lms = { connectorId: 'lms', model: 'qwen' }
  const r = await (await start("export const meta = { name: 'local', description: 'd' }\nreturn await pipeline([1, 2, 3, 4, 5], (x) => agent('n' + x))", { llm: lms })).done
  eq('2 at once — the loaded model’s slots', [r.status, r.parallel, peak], ['done', 2, 2])
  check('plan in words', /Up to 2 agents at once on Qwen \(the loaded model’s 2 parallel slots\)/.test(r.plan), r.plan)
  eq('parallelHint: the last plan for a local model, the cap for a hosted one', [parallelHint(lms), parallelHint(hosted)], [2, WORKFLOW_LIMITS.hostedParallel])
  globalThis.__invoke = undefined
}

console.log('engine: stopping runs')
{
  model(async (c) => (await wait(5000, c), { text: 'late', output: 1 }))
  const script = "export const meta = { name: 'slow', description: 'd' }\nreturn await parallel([() => agent('a'), () => agent('b')])"
  const s = await start(script)
  await sleep(150)
  eq('it’s running', runningWorkflows('chat1').map((r) => r.id), [s.id])
  const t0 = Date.now()
  check('cancelWorkflow', cancelWorkflow(s.id, 'Stopped by the test.'))
  const r = await s.done
  eq('cancelled at once, its agents too', [r.status, r.error, Date.now() - t0 < 2500, r.agents.map((a) => a.status)], ['cancelled', 'Stopped by the test.', true, ['cancelled', 'cancelled']])
  check('cancelling again does nothing', !cancelWorkflow(s.id))
  const ac = new AbortController()
  const s2 = await start(script, { signal: ac.signal })
  await sleep(100)
  ac.abort()
  eq('the reply stopped: the run stops', (await s2.done).status, 'cancelled')
  const ac3 = new AbortController()
  const s3 = await start("export const meta = { name: 'bg', description: 'd' }\nreturn await agent('quick')", { signal: ac3.signal, background: true })
  model(async (c) => (await wait(80, c), { text: 'kept going', output: 1 }))
  ac3.abort()
  eq('…but not a background run', [(await s3.done).status], ['done'])
  model(async (c) => (await wait(5000, c), { text: 'late', output: 1 }))
  const s4 = await start(script)
  await sleep(100)
  for (const l of globalThis.__listeners) if (l.ev === 'db:changed') l.fn({ collection: 'chats', op: 'delete', id: 'chat1' })
  const r4 = await s4.done
  eq('its chat deleted anywhere: the run stops', [r4.status, r4.error], ['cancelled', 'Its chat was deleted.'])
}

console.log('engine: the chat gets the result')
{
  model(async () => ({ text: 'fine', output: 7 }))
  globalThis.__dbData.chats.chat1 = chat()
  const r = await (await start("export const meta = { name: 'deliver', description: 'd' }\nreturn { verdict: await agent('check') }", { background: true })).done
  await deliverWorkflow(r)
  const note = globalThis.__dbData.chats.chat1.messages.at(-1)
  eq('a note carrying the run', [note?.role, note?.note, note?.workflow?.id], ['user', true, r.id])
  check('…saying what came of it', /Workflow “deliver” finished — 1 agent \(1 done\) · 7 output tokens/.test(note?.content ?? '') && /"verdict":"fine"/.test(note?.content ?? ''), note?.content)
  eq('chatWorkflowSpend reads it back', chatWorkflowSpend(globalThis.__dbData.chats.chat1.messages), 7)
  // A run of 200 agents with long threads still stores small, every agent kept.
  const big = { ...r, agents: Array.from({ length: 200 }, (_, i) => ({ seq: i + 1, label: `a${i}`, prompt: 'p'.repeat(5000), status: 'done', steps: 9, spent: 1, result: 'r'.repeat(8000), transcript: Array.from({ length: 60 }, () => ({ role: 'assistant', text: 't'.repeat(2000), tools: [{ name: 'x', args: 'a'.repeat(300), result: 'z'.repeat(1200) }] })) })) }
  const card = forCard(big)
  check('forCard: under ~150 KB with all 200 agents', JSON.stringify(card).length < 150_000 && card.agents.length === 200, String(JSON.stringify(card).length))
}

console.log('subagents (the same helper runner): batches as before')
{
  model(async (c) => {
    const t = taskOf(c)
    if (t === 'fails') return { text: '⚠ The model refused', output: 1 }
    if (t === 'throws') throw new Error('loop broke')
    await wait(t === 'slow' ? 5000 : 20, c)
    return { text: `report on ${t}`, output: 3 }
  })
  const specs = ['a', 'b', 'fails', 'throws', 'slow'].map((task) => ({ task, name: task }))
  const { id, plan, done } = await startBatch({ parent: chat(), llm: hosted, specs, mode: 'parallel', background: false, voiceCall: false })
  await sleep(200)
  const slow = (await import(pathToFileURL(engineOut).href)).useSubagents.getState().batches[id].runs.find((r) => r.name === 'slow')
  eq('cancel one subagent', cancelSubagents(id, slow.id), 1)
  const b = await done
  eq('statuses', b.runs.map((r) => `${r.name}:${r.status}`), ['a:done', 'b:done', 'fails:error', 'throws:error', 'slow:cancelled'])
  eq('reports and errors', [b.runs[0].report, b.runs[2].error, b.runs[3].error], ['report on a', 'The model refused', 'loop broke'])
  check('its conversation and a plan', b.runs[0].transcript?.length === 2 && /All 5 at once|4 at a time/.test(plan.note), plan.note)
  eq('subagents get 16 steps and run as sub_ chats', [seen.find((c) => taskOf(c) === 'a').maxSteps, seen.every((c) => c.chatId.startsWith('sub_'))], [16, true])
  check('batch instructions are the subagent ones', /You are a subagent/.test(seen.find((c) => taskOf(c) === 'a').agent.instructions))
}

console.log('skill tools (the same sandbox worker): as before')
{
  const { runInSandbox } = E
  const calls = []
  const skill = (code) => runInSandbox(code, { x: 2 }, { area: 'chat', skill: { id: 's1' }, tool: 't', permissions: ['llm'] }, async (method, params) => (calls.push(method), method === 'llm' ? { text: `echo ${params[0].prompt}` } : null))
  const r = await skill("async function run(args, stitch) {\n  const a = await stitch.llm('hi')\n  return { x: args.x, text: a.text, global: typeof globalThis.stitch, area: stitch.context.area, wf: typeof stitch.agent }\n}")
  eq('a skill tool gets `stitch` (and its context), its calls reach the host', [r.ok, r.value, calls], [true, { x: 2, text: 'echo hi', global: 'object', area: 'chat', wf: 'undefined' }, ['llm']])
  const e = await skill("async function run() {\n  const n = 1\n  throw new Error('boom')\n}")
  eq('a skill tool’s error: its message as it was, the line in the tool’s code', [e.ok, e.error, e.line], [false, 'boom', 3])
  const t = await skill('async function run() {\n  null.x\n}')
  check('a skill tool’s TypeError keeps its plain message (no workflow kind prefix)', !t.ok && !/^TypeError:/.test(t.error ?? '') && t.line === 2, JSON.stringify([t.error, t.line]))
  const n = await skill('const x = 1')
  eq('no run function: the skill message', n.error, 'The tool must define async function run(args, stitch).')
}

rmSync(edir, { recursive: true, force: true })

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)
