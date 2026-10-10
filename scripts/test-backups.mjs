// Checks for which restore points are kept (src/main/services/backups.ts pointsToDrop): every agent point of the last
// 6 hours and the newest 30 stay, older ones one a day for `keepDays`; points made by hand and pinned ones always stay;
// points before a restore go after 30 days, daily ones after 14. Pure — Electron is stubbed, nothing is written.
// Run: node scripts/test-backups.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'backups-'))
const stub = join(dir, 'electron.mjs')
writeFileSync(stub, 'export const app = { getPath: () => "", getVersion: () => "0.0.0" }; export const shell = {}; export const ipcMain = { handle() {} }; export const BrowserWindow = { getAllWindows: () => [] }; export const safeStorage = {};')
const out = join(dir, 'bundle.mjs')
await build({ entryPoints: [join(root, 'src/main/services/backups.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, alias: { '@shared': join(root, 'src/shared'), electron: stub }, external: ['nanoid'], logLevel: 'error' })
const { pointsToDrop } = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`)
  else {
    failures++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const HOUR = 3600_000
const DAY = 24 * HOUR
const now = Date.UTC(2026, 9, 20, 12)
let n = 0
const pt = (kind, ago, extra = {}) => ({ id: `p${++n}`, at: now - ago, kind, who: 'agent', reason: '', appVersion: '1', bytes: 0, counts: {}, ...extra })

const recent = Array.from({ length: 40 }, (_, i) => pt('auto', i * 5 * 60_000))
check('every agent point of the last 6 hours stays', pointsToDrop(recent, now, 7).size === 0)

const many = Array.from({ length: 80 }, (_, i) => pt('auto', 7 * HOUR + i * 2 * HOUR))
const dropped = pointsToDrop(many, now, 7)
const kept = many.filter((p) => !dropped.has(p.id))
check('the newest 30 stay', many.slice(0, 30).every((p) => !dropped.has(p.id)))
const olderKept = kept.slice(30)
const days = new Set(olderKept.map((p) => new Date(p.at).toDateString()))
check('older ones: one a day', olderKept.length === days.size, `${olderKept.length} kept over ${days.size} days`)
check('none older than keepDays (after the newest 30)', olderKept.every((p) => now - p.at < 7 * DAY))

const mixed = [pt('manual', 200 * DAY), pt('auto', 100 * DAY, { pinned: true }), pt('before-restore', 31 * DAY), pt('before-restore', 5 * DAY), pt('daily', 15 * DAY), pt('daily', 3 * DAY)]
const d2 = pointsToDrop(mixed, now, 7)
check('points made by hand stay', !d2.has(mixed[0].id))
check('pinned ones stay', !d2.has(mixed[1].id))
check('points before a restore go after 30 days', d2.has(mixed[2].id) && !d2.has(mixed[3].id))
check('daily points go after 14 days', d2.has(mixed[4].id) && !d2.has(mixed[5].id))

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)
