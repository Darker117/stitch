// The model server's pure parts: a text model's inference defaults fill only what a call leaves open
// (`@shared/serve withInference`), and a model's own load options go over the engine's settings and count in the load's
// signature (`@shared/llama withModelLoad` / `llamaLoadSig` / `cleanModelLoad`).
// Run: node scripts/test-model-server.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'serve-'))
const entry = join(dir, 'entry.ts')
writeFileSync(entry, `export * from ${JSON.stringify(join(root, 'src/shared/serve.ts'))}\nexport * from ${JSON.stringify(join(root, 'src/shared/llama.ts'))}\n`)
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 's.mjs'), logLevel: 'error' })
const S = await import(pathToFileURL(join(dir, 's.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}

console.log('\ninference defaults')
const inf = { system: 'Only answer in rhymes', temperature: 0.3, maxTokens: 512, topK: 20, minP: 0.05, stop: ['</end>'], thinking: 'off', json: true }
const filled = S.withInference({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, inf)
ok(filled.messages[0].role === 'system' && filled.messages[0].content === 'Only answer in rhymes' && filled.messages.length === 2, 'its system prompt goes first when the call has none')
ok(filled.temperature === 0.3 && filled.max_completion_tokens === 512 && filled.top_k === 20 && filled.min_p === 0.05, 'samplers and the reply length fill what the call left open')
ok(filled.reasoning_effort === 'none' && filled.response_format?.type === 'json_object' && filled.stop?.[0] === '</end>', 'thinking off, JSON and stop strings too')
const own = S.withInference({ model: 'm', temperature: 1.1, max_tokens: 64, messages: [{ role: 'system', content: 'mine' }, { role: 'user', content: 'hi' }] }, inf)
ok(own.temperature === 1.1 && own.max_completion_tokens === undefined && own.max_tokens === 64, 'what the call sets itself wins')
ok(own.messages.length === 2 && own.messages[0].content === 'mine', 'a call with its own system prompt keeps it alone')
ok(S.withInference({ a: 1 }, undefined).a === 1, 'no defaults, no change')

console.log('\nload options per model')
const cfg = { ctx: 8192, devices: [], port: 8091, autoStart: false, gpuLayers: 'auto', kvType: 'f16', flashAttn: 'auto', idleUnload: 30 }
const merged = S.withModelLoad(cfg, { ctx: 32768, gpuLayers: 20, kvType: 'q8_0', idleUnload: 5, threads: 8 })
ok(merged.ctx === 32768 && merged.gpuLayers === 20 && merged.kvType === 'q8_0' && merged.idleUnload === 5, 'a model’s own options go over the engine’s settings')
ok(merged.port === 8091 && merged.flashAttn === 'auto', '…and the rest stays the engine’s')
ok(S.withModelLoad(cfg, undefined) === cfg, 'no options, the settings as they are')
ok(S.llamaLoadSig(cfg) !== S.llamaLoadSig(cfg, { threads: 8 }), 'options only llama-server takes change the load’s signature')
ok(S.llamaLoadSig(cfg, { ctx: 4096, idleUnload: 3 }) === S.llamaLoadSig(cfg), '…but its context and idle time don’t (the loaded context is compared on its own)')
ok(S.llamaLoadSig(cfg, { batch: 512, threads: 8 }) === S.llamaLoadSig(cfg, { threads: 8, batch: 512 }), 'the same options in another order are the same load')
ok(JSON.stringify(S.cleanModelLoad({ ctx: 4096, threads: undefined, seed: Number.NaN, batch: '' })) === '{"ctx":4096}', 'cleaning keeps only what’s set')
ok(S.cleanModelLoad({}) === undefined, 'nothing set = no options')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
if (failed) process.exitCode = 1
