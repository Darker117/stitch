// `npm test`: every scripts/test-*.mjs one after another (each with a time limit), then a summary — what passed, what
// failed and the lines that say why. node scripts/test-all.mjs [filter] [--timeout <s>]; STITCH_TEST_COMFY=<url> also
// checks every recipe's graph against that ComfyUI (test-recipes.mjs, GET only).
import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(process.argv.includes('--root') ? process.argv[process.argv.indexOf('--root') + 1] : process.cwd())
const filter = process.argv.slice(2).find((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--timeout' && all[i - 1] !== '--root')
const limit = Number(process.argv.includes('--timeout') ? process.argv[process.argv.indexOf('--timeout') + 1] : 300) * 1000
const tests = readdirSync(join(root, 'scripts')).filter((f) => /^test-.*\.mjs$/.test(f) && f !== 'test-all.mjs' && (!filter || f.includes(filter))).sort()

const run = (file) =>
  new Promise((done) => {
    const t0 = Date.now()
    const p = spawn(process.execPath, [join('scripts', file)], { cwd: root, env: { ...process.env, STITCH_STRATA_NO_DEFAULT_PORT: '1', STITCH_DISCOVERY_OFF: '1', FORCE_COLOR: '0' }, windowsHide: true })
    let out = ''
    const keep = (d) => (out = (out + d).slice(-20000))
    p.stdout.on('data', keep)
    p.stderr.on('data', keep)
    const timer = setTimeout(() => p.kill('SIGKILL'), limit)
    p.on('close', (code, signal) => {
      clearTimeout(timer)
      done({ file, code, signal, ms: Date.now() - t0, out })
    })
  })

const results = []
for (const f of tests) {
  const r = await run(f)
  const ok = r.code === 0
  results.push(r)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${f.padEnd(32)} ${(r.ms / 1000).toFixed(1)}s${r.signal ? ` (killed: ${r.signal})` : ok ? '' : ` (exit ${r.code})`}`)
}
const failed = results.filter((r) => r.code !== 0)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
for (const r of failed) {
  const tail = r.out.split(/\r?\n/).filter((l) => /FAIL|Error|error|✗|not ok|assert|expected|Cannot|undefined/i.test(l)).slice(-12)
  console.log(`\n── ${r.file}\n${(tail.length ? tail : r.out.split(/\r?\n/).slice(-12)).join('\n')}`)
}
process.exit(failed.length ? 1 : 0)
