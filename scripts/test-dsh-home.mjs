// DeepSeek Harness's home kept sound (src/main/services/agents/dsh-home.ts freshProfiles): a profile folder whose
// package links point into another dsh install (an npx copy next to the bundle — this PC's home had 95 of those) or
// at nothing is moved aside, never deleted (deleting through junctions can reach what they point at); a home that
// only links the bundle is left alone. Real junctions in a temp folder.
// Run: node scripts/test-dsh-home.mjs
import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'dsh-home-'))
await build({ entryPoints: [join(root, 'src/main/services/agents/dsh-home.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'm.mjs'), logLevel: 'error' })
const M = await import(pathToFileURL(join(dir, 'm.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const quietly = (fn) => {
  const warn = console.warn
  console.warn = () => {}
  try {
    return fn()
  } finally {
    console.warn = warn
  }
}

// Two installs: the bundle and another dsh (an npx cache).
const pkg = (base, name) => {
  const d = join(base, 'node_modules', ...name.split('/'))
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version: '0.1.5' }))
  return d
}
const bundle = join(dir, 'bundle')
const other = join(dir, 'npx')
const b1 = pkg(bundle, '@deepseek-ai/dsh')
const b2 = pkg(bundle, '@deepseek-ai/cordis')
const o1 = pkg(other, '@deepseek-ai/dsh-agent-presets')
const home = (name, links) => {
  const h = join(dir, name)
  const nm = join(h, 'profiles', 'node_modules')
  for (const [rel, target] of links) {
    const p = join(nm, ...rel.split('/'))
    mkdirSync(dirname(p), { recursive: true })
    symlinkSync(target, p, 'junction')
  }
  mkdirSync(join(h, 'profiles', 'acp'), { recursive: true })
  return h
}
const modules = join(bundle, 'node_modules')

console.log('\na home that links only the bundle')
const clean = home('clean', [['@deepseek-ai/dsh', b1], ['@deepseek-ai/cordis', b2]])
ok(quietly(() => M.freshProfiles(clean, modules)) === false && existsSync(join(clean, 'profiles', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')), 'is left alone')

console.log('\na home mixing another install')
const mixed = home('mixed', [['@deepseek-ai/dsh', b1], ['@deepseek-ai/dsh-agent-presets', o1]])
ok(quietly(() => M.freshProfiles(mixed, modules)) === true && !existsSync(join(mixed, 'profiles')), 'its profiles are moved aside (dsh makes fresh ones)')
const aside = readdirSync(mixed).find((n) => n.startsWith('profiles.stale-'))
ok(!!aside && existsSync(join(mixed, aside, 'acp')), `kept as ${aside}`)
ok(existsSync(join(b1, 'package.json')) && existsSync(join(o1, 'package.json')), 'nothing the links pointed at was touched')

console.log('\na link to nothing')
const gone = pkg(join(dir, 'gone'), '@deepseek-ai/dsh-api-remotes')
const dangling = home('dangling', [['@deepseek-ai/dsh', b1], ['@deepseek-ai/dsh-api-remotes', gone]])
rmSync(join(dir, 'gone'), { recursive: true, force: true })
ok(quietly(() => M.freshProfiles(dangling, modules)) === true, 'is a reason to start fresh too')

console.log('\nafter dying on a missing module')
const forced = home('forced', [['@deepseek-ai/dsh', b1]])
ok(quietly(() => M.freshProfiles(forced, modules, true)) === true && !existsSync(join(forced, 'profiles')), 'its profiles are moved aside whatever they link to')
ok(quietly(() => M.freshProfiles(join(dir, 'nothing-here'), modules)) === false, 'a home with no profiles yet: nothing to do')
ok(existsSync(join(b1, 'package.json')) && existsSync(join(b2, 'package.json')), 'the bundle is untouched')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
