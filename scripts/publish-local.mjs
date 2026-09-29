// Publish the current package.json version as a GitHub Release from this PC, in
// every GitHub repo listed in package.json `build.publish`. The first entry is the
// update feed built into the app — Darker117/stitch-releases (public, releases
// only, no source). This source repo always goes first: its commits and tag must
// already be pushed, and its release is drafted and published before any other.
// Needs the GitHub CLI signed in (`gh auth login`).
import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const { version } = pkg
const tag = `v${version}`
// owner/repo of this checkout, and of every GitHub publish target.
const origin = out('git', ['remote', 'get-url', 'origin'])
  .replace(/^.*github\.com[:/]/, '')
  .replace(/\.git$/, '')
  .toLowerCase()
const repos = [pkg.build.publish]
  .flat()
  .filter((p) => p.provider === 'github')
  .map((p) => `${p.owner}/${p.repo}`)
  // This source repo first, then the releases-only repos.
  .sort((a, b) => Number(b.toLowerCase() === origin) - Number(a.toLowerCase() === origin))
if (!repos.length) throw new Error('package.json build.publish lists no GitHub repo')

if (!tryOut('git', ['rev-parse', '--verify', `refs/tags/${tag}`])) throw new Error(`Tag ${tag} doesn't exist. Run "npm run release" first.`)
if (!tryOut('git', ['ls-remote', '--tags', 'origin', tag])) throw new Error(`Tag ${tag} isn't on GitHub yet. Push it: git push origin ${tag}`)
if (out('git', ['rev-parse', 'HEAD']) !== out('git', ['rev-parse', `${tag}^{commit}`])) throw new Error(`HEAD isn't at ${tag}. Check it out before publishing.`)
// Everything is pushed to this repo before anything is published anywhere.
run('git', ['fetch', 'origin', '--quiet'])
try {
  execFileSync('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'], { stdio: 'ignore' })
} catch {
  throw new Error(`${tag} isn't on ${origin}'s main yet. Push first: git push --follow-tags`)
}

// Release notes from the commits since the previous tag.
const prev = tryOut('git', ['describe', '--tags', '--abbrev=0', `${tag}^`])
const log = tryOut('git', ['log', '--no-merges', '--pretty=- %s', prev ? `${prev}..${tag}` : tag])
const notes = log
  .split('\n')
  .filter((l) => l && !/^- (Release )?v?\d+\.\d+\.\d+$/.test(l))
  .join('\n') || '- Maintenance release'
const notesFile = join(tmpdir(), `stitch-notes-${version}.md`)
writeFileSync(notesFile, notes + '\n')

// A draft in every repo: this repo's release uses the pushed tag, the releases-only repos tag their main branch.
for (const repo of repos) {
  console.log(`\n▸ Drafting ${tag} in ${repo}`)
  const at = repo.toLowerCase() === origin ? ['--verify-tag'] : ['--target', 'main']
  if (tryOut(GH, ['release', 'view', tag, '--repo', repo, '--json', 'tagName'])) run(GH, ['release', 'edit', tag, '--repo', repo, '--draft=true', '--title', `Stitch ${version}`, '--notes-file', notesFile])
  else run(GH, ['release', 'create', tag, '--repo', repo, '--draft', ...at, '--title', `Stitch ${version}`, '--notes-file', notesFile])
}
rmSync(notesFile, { force: true })

console.log('\n▸ Building the installer and uploading it to the drafts')
execSync('npm run dist:publish', { stdio: 'inherit', env: { ...process.env, GH_TOKEN: out(GH, ['auth', 'token']) } })

for (const repo of repos) {
  console.log(`\n▸ Publishing ${tag} in ${repo}`)
  run(GH, ['release', 'edit', tag, '--repo', repo, '--draft=false', '--latest'])
}
console.log(`\n✓ Stitch ${version} is live in ${repos.join(', ')} — installed copies will offer it on their next check.`)
