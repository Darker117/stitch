// Phone link sessions (`src/main/remote/sessions.ts`): numbered events kept for a resume, what a returning phone
// missed, a buffer that overflowed while it was away (no resume → full catch-up), and calls answered once by request
// id — re-sent after it finished (answered from the record), re-sent while it runs (joined), oversized answers re-run.
// Run: node scripts/test-remote-sessions.mjs
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
const dir = mkdtempSync(join(root, 'node_modules', '.cache', 'sessions-'))
const out = join(dir, 'sessions.mjs')
await build({ entryPoints: [join(root, 'src/main/remote/sessions.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' })
const { Session, RESUME_MS } = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}
const ev = (n) => JSON.stringify({ ev: 'test', p: { n } })

console.log('Events')
{
  const s = new Session('abcdef12', 'dev1')
  const t1 = s.push(ev(1))
  check('an event is numbered and kept', JSON.parse(t1).s === 1 && JSON.parse(t1).t === 'ev' && JSON.parse(t1).p.n === 1, t1)
  for (let i = 2; i <= 10; i++) s.push(ev(i))
  check('a phone that saw everything is covered', s.covers(10) && s.missed(10).length === 0)
  check('a phone that saw up to 6 gets 7..10 in order', s.covers(6) && s.missed(6).map((t) => JSON.parse(t).p.n).join() === '7,8,9,10')
  check('a phone ahead of the session (another PC run) is not covered', !s.covers(11))
  check('a fresh phone (0) is covered while nothing was dropped', s.covers(0))
}
{
  const s = new Session('abcdef12', 'dev1')
  for (let i = 1; i <= 2600; i++) s.push(ev(i))
  check('the buffer keeps the newest 2000', s.events.length === 2000 && s.events[0].s === 601, `${s.events.length} from ${s.events[0]?.s}`)
  check('a phone that missed dropped events is not covered (→ full catch-up)', !s.covers(100))
  check('one that missed only kept ones is', s.covers(700) && s.missed(700).length === 1900)
  s.restart()
  check('restart: numbering goes on, nothing kept', s.seq === 2600 && s.events.length === 0 && s.covers(2600))
}
{
  const s = new Session('abcdef12', 'dev1')
  const big = JSON.stringify({ ev: 'big', p: 'x'.repeat(3 * 1024 * 1024) })
  for (let i = 0; i < 4; i++) s.push(big)
  check('the buffer stays under its byte limit', s.bytes <= 8 * 1024 * 1024 + 4 * 1024 * 1024 && s.events.length < 4, `${s.events.length} events, ${s.bytes} bytes`)
}

console.log('\nCalls answered once')
{
  const s = new Session('abcdef12', 'dev1')
  const sent = []
  const reply = (client, id, body) => sent.push({ client, id, body })
  check('first time: run it', s.claim('r1', 'sockA', 1, reply) === true)
  check('re-sent while it runs (new socket): joined, not run', s.claim('r1', 'sockB', 7, reply) === false && sent.length === 0)
  s.finish('r1', JSON.stringify({ ok: true, v: 42 }), reply)
  check('its answer goes to both sockets that asked', sent.length === 2 && sent.map((x) => `${x.client}:${x.id}`).join() === 'sockA:1,sockB:7', JSON.stringify(sent))
  sent.length = 0
  check('re-sent after it finished: answered from the record', s.claim('r1', 'sockC', 9, reply) === false && sent.length === 1 && sent[0].id === 9 && JSON.parse(sent[0].body).v === 42)
  const huge = JSON.stringify({ ok: true, v: 'y'.repeat(5 * 1024 * 1024) })
  s.claim('r2', 'sockA', 2, reply)
  s.finish('r2', huge, reply)
  check('an oversized answer is delivered but not kept: a re-send runs again', s.claim('r2', 'sockA', 3, reply) === true)
}
{
  const s = new Session('abcdef12', 'dev1')
  const reply = () => {}
  s.claim('old', 'a', 1, reply)
  s.finish('old', '{"ok":true}', reply)
  s.calls.get('old').at = Date.now() - 6 * 60_000
  s.sweep(Date.now())
  check('finished calls are forgotten after their TTL', !s.calls.has('old'))
  s.client = null
  s.goneAt = Date.now() - RESUME_MS - 1000
  check('a session whose phone didn\'t come back in time goes', s.sweep(Date.now()) === true)
  s.client = 'sock'
  check('a connected one stays', s.sweep(Date.now()) === false)
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
