// Copy an approved release from this source repo (Darker117/stitch) to the public
// releases-only repos in package.json `build.publish` (Darker117/stitch-releases — the update
// feed installed apps and the phone app read). Run it only after the user has approved the
// release on the source repo; until then installed copies keep the previous version.
//
//   npm run publish:public            # the package.json version
//   npm run publish:public -- v0.12.0 # a given tag
//   npm run publish:public -- --dry-run  # say what would be released, change nothing
//   npm run publish:public -- --notes all-changes.md  # public notes of their own (e.g. everything since the last public release)
//
// Copies the title, notes and every asset (installer, blockmap, latest.yml, APK) exactly as
// published on the source repo, tags each releases-only repo's main and marks it latest.
// Needs the GitHub CLI signed in (`gh auth login`).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const GH = process.env.GH_PATH ?? (existsSync('C:\\Program Files\\GitHub CLI\\gh.exe') ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : 'gh')
const out = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' })
const tryOut = (cmd, args) => {
  try {
    return out(cmd, args)
  } catch {
    return ''
  }
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const tag = process.argv.slice(2).find((a) => /^v\d+\.\d+\.\d+/.test(a)) ?? `v${pkg.version}`
const source = out('git', ['remote', 'get-url', 'origin'])
  .replace(/^.*github\.com[:/]/, '')
  .replace(/\.git$/, '')
const targets = [pkg.build.publish]
  .flat()
  .filter((p) => p.provider === 'github')
  .map((p) => `${p.owner}/${p.repo}`)
  .filter((r) => r.toLowerCase() !== source.toLowerCase())
if (!targets.length) throw new Error('package.json build.publish lists no releases-only GitHub repo')

const raw = tryOut(GH, ['release', 'view', tag, '--repo', source, '--json', 'isDraft,name,body,assets'])
if (!raw) throw new Error(`${tag} isn't released on ${source} yet. Publish it there first: npm run publish:local`)
const rel = JSON.parse(raw)
if (rel.isDraft) throw new Error(`${tag} is still a draft on ${source}. Publish it there first.`)
const names = rel.assets.map((a) => a.name)
for (const need of ['latest.yml', '.exe', '.blockmap']) {
  if (!names.some((n) => n.endsWith(need))) throw new Error(`${tag} on ${source} has no ${need} asset — rebuild it with npm run publish:local`)
}
if (!names.some((n) => n.endsWith('.apk'))) console.warn(`! ${tag} on ${source} has no APK — the phone app won't find one.`)
if (process.argv.includes('--dry-run')) {
  for (const repo of targets) {
    const there = tryOut(GH, ['release', 'view', tag, '--repo', repo, '--json', 'isDraft'])
    console.log(`${repo}: ${there ? (JSON.parse(there).isDraft ? 'draft exists — would fill and publish it' : 'already published — would skip') : 'would create'} "${rel.name}" with ${names.join(', ')}`)
  }
  process.exit(0)
}

const dir = mkdtempSync(join(tmpdir(), `stitch-${tag}-`))
try {
  console.log(`\n▸ Downloading ${tag} from ${source}: ${names.join(', ')}`)
  run(GH, ['release', 'download', tag, '--repo', source, '--dir', dir])
  const files = readdirSync(dir).map((f) => join(dir, f))
  const notes = join(dir, '..', `stitch-notes-${tag}.md`)
  const own = process.argv.indexOf('--notes')
  writeFileSync(notes, own > 0 && process.argv[own + 1] ? readFileSync(process.argv[own + 1], 'utf8') : rel.body || `Stitch ${tag}`)
  try {
    for (const repo of targets) {
      const there = tryOut(GH, ['release', 'view', tag, '--repo', repo, '--json', 'isDraft'])
      if (there && !JSON.parse(there).isDraft) {
        console.log(`\n• ${tag} is already published in ${repo} — skipped`)
        continue
      }
      console.log(`\n▸ Releasing ${tag} in ${repo}`)
      if (there) run(GH, ['release', 'edit', tag, '--repo', repo, '--title', rel.name, '--notes-file', notes])
      else run(GH, ['release', 'create', tag, '--repo', repo, '--draft', '--target', 'main', '--title', rel.name, '--notes-file', notes])
      run(GH, ['release', 'upload', tag, ...files, '--repo', repo, '--clobber'])
      run(GH, ['release', 'edit', tag, '--repo', repo, '--draft=false', '--latest'])
    }
  } finally {
    rmSync(notes, { force: true })
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
console.log(`\n✓ ${tag} is live in ${targets.join(', ')} — installed copies and the phone app will offer it on their next check.`)
