// DeepSeek Harness's home kept sound (`freshProfiles`), apart from dsh.ts so it can be tested without Electron.
import { existsSync, lstatSync, readdirSync, realpathSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * dsh links the packages it runs into its home (`profiles/node_modules`, junctions to the install). A home that a dsh
 * from somewhere else once ran in — this PC's had 95 links into an npx copy next to the bundle's 145 — keeps those, so
 * two installs mix, and after an update dsh can die on a module it can't find (ERR_MODULE_NOT_FOUND at start). Such a
 * profile folder is moved aside — never deleted: deleting through junctions can reach what they point at — and dsh
 * makes a fresh one when it starts. `force` = move it aside whatever it links to.
 */
export function freshProfiles(home: string, modules: string, force = false): boolean {
  const dir = join(home, 'profiles')
  const links = join(dir, 'node_modules')
  if (!existsSync(links)) return false
  let foreign = force
  if (!foreign) {
    const root = resolve(modules).toLowerCase()
    try {
      outer: for (const e of readdirSync(links)) {
        const entry = join(links, e)
        const items = e.startsWith('@') ? readdirSync(entry).map((n) => join(entry, n)) : [entry]
        for (const p of items) {
          if (!lstatSync(p).isSymbolicLink()) continue
          let target = ''
          try {
            target = realpathSync(p)
          } catch {
            foreign = true // a link to nothing
            break outer
          }
          if (!target.toLowerCase().startsWith(root)) {
            foreign = true
            break outer
          }
        }
      }
    } catch {
      return false
    }
  }
  if (!foreign) return false
  const aside = join(home, `profiles.stale-${Date.now()}`)
  try {
    renameSync(dir, aside)
    console.warn(`[agents] DeepSeek Harness: its home linked packages of another dsh install — moved its profiles aside (${aside}); it makes fresh ones`)
    return true
  } catch (err) {
    console.warn('[agents] DeepSeek Harness: couldn’t move its profiles aside', err)
    return false
  }
}
