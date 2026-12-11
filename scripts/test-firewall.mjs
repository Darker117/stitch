// Linked PCs without internet: Windows Firewall per network type (src/shared/firewall.ts), the read of this PC's real
// rules (src/main/firewall.ts, Windows only — read-only, nothing is changed), and which addresses PC discovery answers
// and broadcasts to (src/main/cluster/discovery.ts — a cable between two PCs gives each a 169.254 address).
// Run: node scripts/test-firewall.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'firewall-'))
// Main-process modules with Electron stood in for.
const stub = {
  name: 'electron-stub',
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const app = { isPackaged: true, getPath: () => "" }; export const ipcMain = { handle() {} }; export const BrowserWindow = { getAllWindows: () => [] }', loader: 'js' }))
  }
}
const alias = { '@shared': join(root, 'src/shared') }
const bundle = async (entry, out) => {
  await build({ entryPoints: [join(root, entry)], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, out), logLevel: 'error', plugins: [stub], alias })
  return import(pathToFileURL(join(dir, out)).href)
}
const F = await bundle('src/shared/firewall.ts', 'f.mjs')
const D = await bundle('src/main/cluster/discovery.ts', 'd.mjs')
const M = await bundle('src/main/firewall.ts', 'm.mjs')

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

console.log('\nnetwork types')
ok(same(F.parseProfiles('Any'), ['Domain', 'Private', 'Public']), '"Any" = every type')
ok(same(F.parseProfiles('Private, Public'), ['Private', 'Public']), '"Private, Public"')
ok(same(F.parseProfiles('Public'), ['Public']), '"Public"')
ok(same(F.parseProfiles('DomainAuthenticated'), ['Domain']), 'a domain network = Domain')
ok(same(F.parseProfiles('none'), []), 'nothing')

console.log('\nwhere Stitch is kept out')
const allow = (profiles, extra = {}) => ({ name: 'r', action: 'Allow', profiles, enabled: true, ...extra })
const block = (profiles) => ({ name: 'b', action: 'Block', profiles, enabled: true })
const all = ['Domain', 'Private', 'Public']
const home = [{ name: 'Home', category: 'Private' }]
ok(same(F.closedProfiles(all, [allow(['Private'])], home), ['Public']), 'allowed on private only: public is closed (no internet = public)')
ok(same(F.closedProfiles(all, [allow(['Public'])], home), ['Private']), 'allowed on public only: private is closed')
ok(same(F.closedProfiles(all, [allow(all)], home), []), 'allowed everywhere: nothing closed')
ok(same(F.closedProfiles(all, [allow(all), block(['Public'])], home), ['Public']), 'a block wins over an allow')
ok(same(F.closedProfiles(all, [allow(all, { enabled: false })], home), ['Private', 'Public']), 'a switched-off rule lets nothing in')
ok(same(F.closedProfiles(all, [], home), ['Private', 'Public']), 'no rule at all: both closed')
ok(same(F.closedProfiles(['Domain', 'Private'], [allow(['Private'])], home), []), 'the firewall off on public: public is open')
ok(same(F.closedProfiles(all, [allow(['Private', 'Public'])], [{ name: 'Office', category: 'Domain' }]), ['Domain']), 'domain counts while on a domain network')
ok(same(F.closedProfiles(all, [allow(['Private', 'Public'])], home), []), 'domain doesn’t count off one')

console.log('\nwhat the user reads')
const note = F.firewallNote({ supported: true, closed: ['Public'], networks: [{ name: 'Stitch-AB12', category: 'Public' }] })
ok(/public networks/.test(note) && /Stitch-AB12/.test(note) && /without internet/.test(note), `names the type, the network it's on and why: ${note}`)
ok(F.firewallNote({ supported: true, closed: [], networks: home }) === undefined, 'nothing closed: no note')
ok(F.firewallNote({ supported: false, closed: ['Public'], networks: [] }) === undefined, 'off Windows: no note')
ok(F.profileWords(['Private', 'Public']) === 'private and public networks', 'two types in words')
ok(F.FW_REMOTE.includes('169.254.0.0/16') && F.FW_REMOTE.includes('192.168.0.0/16') && F.FW_REMOTE.includes('100.64.0.0/10') && !F.FW_REMOTE.some((r) => r.startsWith('0.')), 'Stitch’s rule: nearby addresses only (LAN, a cable, Tailscale)')

console.log('\nPC discovery')
ok(D.rankAddress('192.168.1.124') === 0, 'a LAN address comes first')
ok(D.rankAddress('192.168.137.12') === 0, 'this PC’s own Wi-Fi is a LAN address')
ok(D.rankAddress('169.254.10.20') === 1, 'a cable between two PCs (link-local) is answered, after the LAN')
ok(D.rankAddress('::ffff:169.254.10.20') === 1, '… also written as IPv6')
ok(D.rankAddress('100.114.125.43') === 2, 'Tailscale after a cable')
ok(D.rankAddress('127.0.0.1') === 3, 'this PC last')
ok(D.rankAddress('8.8.8.8') === D.FOREIGN && D.rankAddress('203.0.113.5') === D.FOREIGN, 'public addresses are never answered')
const sorted = ['100.114.125.43', '169.254.3.4', '127.0.0.1', '10.0.0.2'].sort((a, b) => D.rankAddress(a) - D.rankAddress(b))
ok(same(sorted, ['10.0.0.2', '169.254.3.4', '100.114.125.43', '127.0.0.1']), `tried in that order: ${sorted.join(', ')}`)
const bc = D.broadcastAddresses()
ok(bc.includes('255.255.255.255') && bc.includes('127.0.0.1'), `broadcasts everywhere and to this PC: ${bc.join(', ')}`)

if (process.platform === 'win32') {
  console.log('\nthis PC’s Windows Firewall (read only)')
  const t0 = Date.now()
  const s = await M.firewallStatus(true)
  ok(s.supported && !s.error, `read in ${Date.now() - t0} ms${s.error ? ` — ${s.error}` : ''}`)
  ok(Array.isArray(s.on) && Array.isArray(s.rules) && Array.isArray(s.networks), `firewall on for ${s.on.join(', ') || 'nothing'}; ${s.rules.length} rule(s) for ${process.execPath.split(/[\\/]/).pop()}; on ${s.networks.map((n) => `${n.name} (${n.category})`).join(', ') || 'no network'}`)
  ok(same(s.closed, F.closedProfiles(s.on, s.rules, s.networks)), `kept out on: ${s.closed.join(', ') || 'nothing'}`)
  const again = await M.firewallStatus()
  ok(again === s, 'kept for a minute (no second read)')
}

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
