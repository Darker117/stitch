// Unit checks for the subagent memory plan (src/shared/subagents.ts planSubagents) with fake snapshots.
// Pure — no Electron, no GPUs touched. Run: node scripts/test-subagent-planner.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'subagent-planner-'))
const out = join(dir, 'plan.mjs')
await build({ entryPoints: [join(root, 'src/shared/subagents.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' })
const { planSubagents, loadNeed } = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

const GB = 2 ** 30
let failed = 0
const check = (name, cond, detail) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}

// One 16 GB GPU: the voice engine (≈3 GB) and an 8B model in llama.cpp (≈6 GB with context) are loaded.
const llama8b = { key: 'llamacpp::qwen3-8b-q4', label: 'Qwen3 8B', place: 'llamacpp', loaded: true, slots: 4 }
const base = {
  parent: llama8b,
  gpus: [{ key: 'local:0', free: 16 * GB - 3 * GB - 6 * GB }],
  ramFree: 20 * GB,
  reserve: [{ gpu: 'local:0', bytes: 1.5 * GB }], // ComfyUI's working room
  ramReserve: 1 * GB, // realtime listening on the CPU
  mode: 'parallel'
}

{
  const p = planSubagents({ ...base, wanted: [undefined, undefined, undefined] })
  check('3 subagents share the loaded 8B model, nothing new loads', p.assign.every((a) => a.model.key === llama8b.key && !a.load), JSON.stringify(p.assign))
  check('…all 3 at once on its 4 slots', p.parallel === 3, `parallel ${p.parallel}`)
  console.log('     ' + p.note)
}
{
  const one = { ...llama8b, slots: 1 }
  const p = planSubagents({ ...base, parent: one, wanted: [undefined, undefined, undefined] })
  check('one slot → they queue (1 at a time)', p.parallel === 1 && p.perModel[one.key] === 1, `parallel ${p.parallel}`)
  console.log('     ' + p.note)
}
{
  const p = planSubagents({ ...base, wanted: Array(6).fill(undefined) })
  check('6 subagents on 4 slots → 4 at a time (auto cap 4)', p.parallel === 4, `parallel ${p.parallel}`)
}
{
  const p = planSubagents({ ...base, maxParallel: 2, wanted: Array(5).fill(undefined) })
  check('setting maxParallel 2 caps it', p.parallel === 2, `parallel ${p.parallel}`)
}
{
  const other = { key: 'llamacpp::llama-3.1-8b', label: 'Llama 3.1 8B', place: 'llamacpp', loaded: false, needBytes: loadNeed(4.9 * GB) }
  const p = planSubagents({ ...base, wanted: [other, undefined] })
  check('another GGUF in llama.cpp would replace the parent → runs on the parent', p.assign[0].model.key === llama8b.key && !p.assign[0].load && /replace/.test(p.assign[0].note ?? ''), JSON.stringify(p.assign[0]))
  console.log('     ' + p.note)
}
{
  const big = { key: 'lms::qwen3-14b', label: 'Qwen3 14B (LM Studio)', place: 'lmstudio', loaded: false, needBytes: loadNeed(9 * GB) }
  const p = planSubagents({ ...base, wanted: [big] })
  check('a 14B in LM Studio doesn’t fit next to voice + 8B + ComfyUI room → the parent’s model', p.assign[0].model.key === llama8b.key && !p.assign[0].load, JSON.stringify(p.assign[0]))
  const hosted = { key: 'openrouter::gpt-4.1-mini', label: 'GPT-4.1 mini', place: 'hosted', loaded: true }
  const q = planSubagents({ ...base, wanted: [big, undefined], hosted })
  check('…or a hosted model when the user has one', q.assign[0].model.key === hosted.key && q.assign[1].model.key === llama8b.key, JSON.stringify(q.assign))
  check('…and hosted + shared run side by side', q.parallel === 2, `parallel ${q.parallel}`)
  console.log('     ' + q.note)
}
{
  const small = { key: 'lms::qwen3-1.7b', label: 'Qwen3 1.7B (LM Studio)', place: 'lmstudio', loaded: false, needBytes: loadNeed(1.2 * GB), slots: 1 }
  const p = planSubagents({ ...base, wanted: [small, small, undefined] })
  check('a small LM Studio model fits → loaded once for the batch', p.assign[0].load && p.assign[1].load && p.assign[0].model.key === small.key, JSON.stringify(p.assign))
  check('…its two subagents take turns on its one slot, the third shares the 8B', p.perModel[small.key] === 1 && p.parallel === 2, `parallel ${p.parallel} perModel ${JSON.stringify(p.perModel)}`)
  const twoSmall = { ...small, key: 'lms::other-small', label: 'Other 1.5B' }
  const tight = planSubagents({ ...base, gpus: [{ key: 'local:0', free: 4.9 * GB }], wanted: [small, twoSmall] })
  check('room for one small model only → the second runs on the parent', tight.assign[0].load && !tight.assign[1].load && tight.assign[1].model.key === llama8b.key, JSON.stringify(tight.assign))
}
{
  const hostedParent = { key: 'anthropic::claude', label: 'Claude', place: 'hosted', loaded: true }
  const p = planSubagents({ ...base, parent: hostedParent, wanted: Array(3).fill(undefined) })
  check('hosted parent: all at once, no memory used', p.parallel === 3 && p.assign.every((a) => !a.load), p.note)
  const s = planSubagents({ ...base, parent: hostedParent, mode: 'sequence', wanted: Array(3).fill(undefined) })
  check('sequence → one at a time', s.parallel === 1, `parallel ${s.parallel}`)
}
{
  const cpuModel = { key: 'ollama::phi3', label: 'Phi-3 (CPU)', place: 'ollama', loaded: false, needBytes: loadNeed(2.3 * GB), cpu: true }
  const p = planSubagents({ ...base, ramFree: 3 * GB, wanted: [cpuModel] })
  check('a CPU model that doesn’t fit in free RAM (after listening’s reserve) isn’t loaded', !p.assign[0].load && p.assign[0].model.key === llama8b.key, JSON.stringify(p.assign[0]))
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
