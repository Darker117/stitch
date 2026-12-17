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
writeFileSync(entry, `export * from ${JSON.stringify(join(root, 'src/shared/serve.ts'))}\nexport * from ${JSON.stringify(join(root, 'src/shared/serve-images.ts'))}\nexport * from ${JSON.stringify(join(root, 'src/shared/llama.ts'))}\nexport * from ${JSON.stringify(join(root, 'src/shared/model-tips.ts'))}\nexport { planLoad } from ${JSON.stringify(join(root, 'src/main/services/llama/plan.ts'))}\n`)
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 's.mjs'), logLevel: 'error', alias: { '@shared': join(root, 'src/shared') } })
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

console.log('\npicture requests from other apps')
// A phone app that takes one endpoint URL and POSTs straight to it, the way the user's did (it got a 404 for POST /v1).
const phone = { prompt: 'a lighthouse at dusk', negative_prompt: 'bad anatomy, bad hands, extra fingers', width: 512, height: 512, steps: 20, cfg: 7, scheduler: 'DPM++ 2M Karras', seed: 42 }
ok(S.whatBodyAsks(phone) === 'image', 'a body with a prompt POSTed to the base address is a picture')
const pa = S.readPictureAsk(phone)
ok(pa.kind === 'paint' && pa.prompt === 'a lighthouse at dusk' && pa.negative === 'bad anatomy, bad hands, extra fingers', 'its prompt and negative are read')
ok(pa.width === 512 && pa.height === 512 && pa.steps === 20 && pa.cfg === 7 && pa.seed === 42 && pa.count === 1, '…its size, steps, CFG, seed')
ok(pa.sampler === 'DPM++ 2M' && pa.scheduler === 'Karras', 'a "Scheduler" that is really A1111’s sampler + schedule is split into the two')
ok(S.whatBodyAsks({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }) === 'chat', 'messages = a chat')
ok(S.whatBodyAsks({ input: 'hello', voice: 'alloy' }) === 'speech' && S.whatBodyAsks({ input: ['a', 'b'] }) === 'embeddings', 'input + voice = speech, input alone = embeddings')
ok(S.whatBodyAsks({ model: 'gpt-3.5-turbo-instruct', prompt: 'Once upon', max_tokens: 20 }) === undefined, 'an old text completion isn’t taken for a picture')
ok(S.whatBodyAsks({ input: { prompt: 'a cat', aspect_ratio: '16:9' } }) === 'image', 'Replicate’s { input: { prompt } } is a picture too')
const rep = S.readPictureAsk({ input: { prompt: 'a cat', aspect_ratio: '16:9', num_outputs: 3 } })
ok(rep.prompt === 'a cat' && rep.aspect === '16:9' && rep.width === undefined && rep.count === 3, '…with its aspect ratio and count')
const a1 = S.readPictureAsk({ prompt: 'x', sampler_name: 'Euler a', scheduler: 'Automatic', batch_size: 2, n_iter: 2, seed: -1, override_settings: { sd_model_checkpoint: 'Qwen Image 2.1 [a1b2c3d4e5]' } }, 'paint')
ok(a1.sampler === 'Euler a' && a1.scheduler === 'Automatic' && a1.count === 4 && a1.seed === undefined, 'A1111: sampler, batch × iterations, seed −1 = random')
ok(a1.model === 'Qwen Image 2.1', '…the checkpoint from override_settings, its hash left off')
const i2i = S.readPictureAsk({ prompt: 'x', init_images: ['AAAA'], denoising_strength: 1.4, mask: 'MMMM' })
ok(i2i.kind === 'img2img' && i2i.pictures.length === 1 && i2i.denoise === 1 && i2i.mask === 'MMMM', 'init_images + denoising strength = img2img (strength kept within 0–1, the mask with it)')
const ed = S.readPictureAsk({ prompt: 'make it blue', image: 'data:image/png;base64,AAAA', images: ['data:image/png;base64,BBBB'] })
ok(ed.kind === 'edit' && ed.pictures.length === 2 && ed.mask === undefined, 'pictures without a strength = an edit (OpenAI’s image / images)')
ok(S.readPictureAsk({ prompt: 'x' }, 'img2img').kind === 'paint', 'img2img with no picture paints')
ok(S.readPictureAsk({ prompt: 'x', size: '1024x1536' }).height === 1536 && S.readPictureAsk({ prompt: 'x', image_size: 'landscape_16_9' }).width === 1024, 'OpenAI’s size and fal’s named sizes')
ok(S.readPictureAsk({ prompt: 'x', width: 100000, height: 10 }).width === 8192 && S.readPictureAsk({ prompt: 'x', width: 100000, height: 10 }).height === 64, 'sizes are kept within 64–8192')
const samplers = [{ value: 'dpmpp_2m', label: 'DPM++ 2M' }, { value: 'euler_ancestral', label: 'Euler a' }, { value: 'dpmpp_2m_sde', label: 'DPM++ 2M SDE' }]
ok(S.pickOption(samplers, 'DPM++ 2M') === 'dpmpp_2m' && S.pickOption(samplers, 'dpmpp_2m_sde') === 'dpmpp_2m_sde' && S.pickOption(samplers, 'euler ancestral') === 'euler_ancestral', 'a sampler is found by its label, its value or a spelling between')
ok(S.pickOption(samplers, 'Heun') === undefined && S.pickOption([{ value: 'karras', label: 'Karras' }], 'Automatic') === undefined, '…and none for one the model hasn’t, or "Automatic"')
ok(JSON.stringify(S.splitSampler('DPM++ 2M SDE Heun')) === '{"sampler":"DPM++ 2M SDE Heun"}' && S.splitSampler('DPM++ SDE Karras').scheduler === 'Karras' && S.splitSampler('Euler a SGM Uniform').scheduler === 'SGM Uniform', 'only a schedule word at the end is split off')
ok(S.bareBase64('data:image/png;base64,QUJD') === 'QUJD', 'previews go to A1111 apps as bare base64')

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

console.log('\nwhere a model goes')
const GB = 2 ** 30
const big = { key: 'local:1', label: 'RTX 4080', pc: 'This PC', memTotal: 16 * GB, memFree: 15.7 * GB, online: true, index: 1 }
const full = { key: 'local:0', label: 'RTX 5060 Ti', pc: 'This PC', memTotal: 16 * GB, memFree: 0.3 * GB, online: true, index: 0 }
const model = { path: 'D:/m.gguf', id: 'm', name: 'm', size: 15.6 * GB, meta: null }
const planOf = (cfg, devices = [big, full]) => S.planLoad({ cfg: { ctx: 32768, devices: [], guardrail: 'balanced', fitMargin: 1024, ...cfg }, devices, model, ctx: 32768, ram: { total: 64 * GB, free: 30 * GB } })
for (const strategy of ['auto', 'priority', 'even', 'tensor']) {
  const r = planOf({ strategy, order: ['local:1', 'local:0'] })
  ok(r.use.devices.length === 1 && r.use.devices[0].key === 'local:1', `${strategy}: a GPU with next to nothing free isn't given to llama.cpp (it allocates on every device it's given)`)
  ok(r.plan.skipped.some((s) => s.key === 'local:0' && /^Almost full/.test(s.reason)), `${strategy}: …and the plan says why`)
}
ok(planOf({ strategy: 'manual', split: { 'local:0': 1, 'local:1': 1 } }).use.devices.length === 2, 'a manual split stays as the user set it')
const roomy = { ...full, memFree: 15 * GB }
ok(planOf({ strategy: 'priority', order: ['local:1', 'local:0'] }, [big, roomy]).use.devices.length >= 1, 'with room on both, priority still fills in order')

console.log('\nsuggestions')
const plan = (o = {}) => ({ ctx: 131072, strategy: 'priority', need: { weights: 15 * GB, context: 6 * GB, compute: GB, total: 22 * GB }, devices: [{ key: 'local:1', label: 'RTX 4080', pc: 'This PC', free: 15 * GB, total: 16 * GB, bytes: 15 * GB }], cpu: 7 * GB, skipped: [], ram: { total: 64 * GB, free: 30 * GB }, fit: 'partial', warnings: [], summary: '', model: { path: 'p', id: 'm', name: 'm', size: 15 * GB, trainedCtx: 262144 }, ...o })
const tips = (o = {}) => S.modelTips({ name: 'Gemma', kind: 'llamacpp', plan: plan(), cfg: { ctx: 32768, flashAttn: 'on', kvType: 'f16' }, ...o })
const has = (list, id) => list.some((t) => t.id === id)
const spill = tips().find((t) => t.id === 'spill')
ok(!!spill && spill.apply.load.ctx === 65536 && /7\.0 GB/.test(spill.text), 'part of it in RAM: says how much, and offers half the context')
ok(!has(tips({ plan: plan({ fit: 'gpu', cpu: 0 }) }), 'spill'), '…not when it all fits on the GPU')
const thin = tips({ plan: plan({ ctx: 32768, need: { weights: 15 * GB, context: 0.5 * GB, compute: GB, total: 17 * GB }, cpu: 2.4 * GB }) }).find((t) => t.id === 'spill')
ok(!!thin && !thin.apply && /quantization/.test(thin.text), 'a context too small to matter isn’t what it offers to cut: a smaller quantization is')
ok(has(tips({ plan: plan({ skipped: [{ key: 'local:0', label: 'RTX 5060 Ti', pc: 'This PC', reason: 'Almost full (0.3 GB free)' }] }) }), 'full'), 'a GPU left out because it was full is named')
ok(tips().find((t) => t.id === 'kv').apply.load.kvType === 'q8_0', 'a long context on an f16 cache: Q8 is offered')
ok(!has(tips({ cfg: { kvType: 'q8_0', flashAttn: 'on' } }), 'kv'), '…and stops showing once it\u2019s applied')
ok(has(tips({ cfg: { flashAttn: 'off', kvType: 'q8_0' } }), 'flash') && !has(tips(), 'flash'), 'flash attention only when it\u2019s off')
ok(has(tips({ mtp: true }), 'mtp') && !has(tips({ mtp: true, own: { spec: 'draft-mtp' } }), 'mtp'), 'MTP drafting for a build that has the heads, until it\u2019s on')
ok(!has(tips({ mtp: true }), 'ngram') && has(tips(), 'ngram'), 'n-gram drafting otherwise')
ok(has(tips({ plan: plan({ fit: 'gpu', cpu: 0, devices: [{ key: 'local:1', label: 'x', pc: 'y', free: 15 * GB, total: 16 * GB, bytes: 9 * GB }] }) }), 'batch'), 'room to spare: a bigger batch')
ok(!has(tips({ plan: plan({ fit: 'gpu', cpu: 0, devices: [{ key: 'local:1', label: 'x', pc: 'y', free: 15 * GB, total: 16 * GB, bytes: 14 * GB }] }) }), 'batch'), '…not without the room')
ok(has(tips({ plan: plan({ ctx: 300000 }) }), 'trained') && !has(tips(), 'trained'), 'past what it was trained for')
ok(has(tips({ thinks: true }), 'think') && !has(tips({ thinks: true, inference: { thinking: 'off' } }), 'think') && !has(tips(), 'think'), 'thinking only for a model that thinks, until it\u2019s set')
ok(tips({ speed: { gen: 4.2 } }).find((t) => t.id === 'slow-gen')?.text.includes('4.2'), 'slow replies say how slow')
ok(!S.modelTips({ name: 'x', kind: 'openai' }).some((t) => t.about === 'load'), 'a hosted model gets nothing about loading')
ok(tips().every((t) => t.text && (t.about === 'load' || t.about === 'inference')), 'each says what it\u2019s about')
ok(S.shuffled([1, 2, 3, 4, 5], () => 0).join() !== '1,2,3,4,5' && S.shuffled([1, 2, 3], () => 0.5).length === 3, 'they take turns in a new order')

console.log('\nsmall words')
ok(S.shortTokens(24050) === '24.05K' && S.shortTokens(812) === '812', 'token counts read as LM Studio\u2019s')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
if (failed) process.exitCode = 1
