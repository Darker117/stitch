// Publish the current package.json version as a GitHub Release in THIS source repo only
// (Darker117/stitch), from this PC. The public releases-only repo that installed apps
// update from (Darker117/stitch-releases, the first `build.publish` entry, baked into the
// installer's update feed) gets the release later, once the user has approved it:
// `npm run publish:public` (scripts/publish-public.mjs) copies it there.
//
//   npm run publish:local [-- --notes notes.md] [-- --apk Stitch-Android-x.y.z.apk]
//
// The commits and tag must already be pushed. The installer is built with `--publish never`
// (electron-builder still writes latest.yml and bakes the feed) and uploaded with gh.
// Needs the GitHub CLI signed in (`gh auth login`).
import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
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
const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const { version } = pkg
const tag = `v${version}`
// owner/repo of this checkout.
const repo = out('git', ['remote', 'get-url', 'origin'])
  .replace(/^.*github\.com[:/]/, '')
  .replace(/\.git$/, '')

if (!tryOut('git', ['rev-parse', '--verify', `refs/tags/${tag}`])) throw new Error(`Tag ${tag} doesn't exist. Run "npm version minor|patch" first.`)
if (!tryOut('git', ['ls-remote', '--tags', 'origin', tag])) throw new Error(`Tag ${tag} isn't on GitHub yet. Push it: git push origin ${tag}`)
if (out('git', ['rev-parse', 'HEAD']) !== out('git', ['rev-parse', `${tag}^{commit}`])) throw new Error(`HEAD isn't at ${tag}. Check it out before publishing.`)
run('git', ['fetch', 'origin', '--quiet'])
try {
  execFileSync('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'], { stdio: 'ignore' })
} catch {
  throw new Error(`${tag} isn't on ${repo}'s main yet. Push first: git push --follow-tags`)
}
const apk = arg('--apk')
if (apk && !existsSync(apk)) throw new Error(`APK not found: ${apk}`)

// Release notes: the given file, else the commits since the previous tag.
let notesFile = arg('--notes')
let tempNotes = false
if (!notesFile) {
  const prev = tryOut('git', ['describe', '--tags', '--abbrev=0', `${tag}^`])
  const log = tryOut('git', ['log', '--no-merges', '--pretty=- %s', prev ? `${prev}..${tag}` : tag])
  const notes = log
    .split('\n')
    .filter((l) => l && !/^- (Release )?v?\d+\.\d+\.\d+$/.test(l))
    .join('\n') || '- Maintenance release'
  notesFile = join(tmpdir(), `stitch-notes-${version}.md`)
  writeFileSync(notesFile, notes + '\n')
  tempNotes = true
}

console.log(`\n▸ Drafting ${tag} in ${repo}`)
if (tryOut(GH, ['release', 'view', tag, '--repo', repo, '--json', 'tagName'])) run(GH, ['release', 'edit', tag, '--repo', repo, '--draft=true', '--title', `Stitch ${version}`, '--notes-file', notesFile])
else run(GH, ['release', 'create', tag, '--repo', repo, '--draft', '--verify-tag', '--title', `Stitch ${version}`, '--notes-file', notesFile])
if (tempNotes) rmSync(notesFile, { force: true })

console.log('\n▸ Building the installer')
execSync('npm run dist -- --publish never', { stdio: 'inherit' })
const files = [`Stitch-Setup-${version}.exe`, `Stitch-Setup-${version}.exe.blockmap`, 'latest.yml'].map((f) => join('dist', f))
for (const f of files) if (!existsSync(f)) throw new Error(`The build didn't produce ${f}`)
if (apk) files.push(apk)

console.log(`\n▸ Uploading ${files.map((f) => basename(f)).join(', ')}`)
run(GH, ['release', 'upload', tag, ...files, '--repo', repo, '--clobber'])

console.log(`\n▸ Publishing ${tag} in ${repo}`)
run(GH, ['release', 'edit', tag, '--repo', repo, '--draft=false', '--latest'])
console.log(`\n✓ Stitch ${version} is live in ${repo}. Installed copies don't see it yet — once it's approved: npm run publish:public`)
