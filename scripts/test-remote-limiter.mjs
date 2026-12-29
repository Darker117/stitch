// The phone server's lockout for wrong guesses and who a request is counted against (`src/main/remote/limiter.ts`):
// 20 failed tries in 10 minutes refuse an address's guesses for 10 minutes, and only a tunnel on this PC is believed
// about who it forwards for (anyone else could name a paired phone's address and have it locked out).
// Run: node scripts/test-remote-limiter.mjs
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
const dir = mkdtempSync(join(root, 'node_modules', '.cache', 'limiter-'))
const out = join(dir, 'limiter.mjs')
await build({ entryPoints: [join(root, 'src/main/remote/limiter.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' })
const { Limiter, clientIp } = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}

console.log('Lockout')
{
  const realNow = Date.now
  let now = 1_800_000_000_000
  Date.now = () => now
  const l = new Limiter()
  const said = []
  for (let i = 0; i < 19; i++) said.push(l.fail('192.168.1.94'))
  check('19 wrong tries: not locked out', !l.blocked('192.168.1.94') && said.every((x) => x === false))
  check('the 20th locks it out, and says so once', l.fail('192.168.1.94') === true && l.blocked('192.168.1.94'))
  check('more tries don’t say it again', l.fail('192.168.1.94') === false)
  check('other addresses are untouched', !l.blocked('192.168.1.95'))
  now += 9 * 60_000
  check('still locked out 9 minutes on', l.blocked('192.168.1.94'))
  now += 2 * 60_000
  check('let in again after 10 minutes without a try', !l.blocked('192.168.1.94'))
  for (let i = 0; i < 19; i++) l.fail('10.0.0.7')
  now += 11 * 60_000
  check('old tries don’t count towards a new lockout', l.fail('10.0.0.7') === false && !l.blocked('10.0.0.7'))
  Date.now = realNow
}

console.log('\nWho a request is from')
{
  const req = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers })
  check('a device on the network is itself', clientIp(req('192.168.1.94')) === '192.168.1.94')
  check('IPv4 written as IPv6 is read plain', clientIp(req('::ffff:192.168.1.94')) === '192.168.1.94')
  check('a tunnel on this PC is believed about who it forwards for', clientIp(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.9, 127.0.0.1' })) === '203.0.113.9')
  check('Cloudflare’s header too', clientIp(req('::1', { 'cf-connecting-ip': '203.0.113.10' })) === '203.0.113.10')
  check('this PC itself without a header is itself', clientIp(req('127.0.0.1')) === '127.0.0.1')
  check('a device on the network is not believed (it could name a phone’s address to lock it out)', clientIp(req('192.168.1.50', { 'x-forwarded-for': '192.168.1.94' })) === '192.168.1.50')
  check('nor with Cloudflare’s header', clientIp(req('192.168.1.50', { 'cf-connecting-ip': '192.168.1.94' })) === '192.168.1.50')
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
