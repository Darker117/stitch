// Memory in every chat (src/shared/user-memory.ts): a save that says the same again updates, the prompt block is
// bounded and newest-first, past chats read naturally.
// Run: node scripts/test-user-memory.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'umem-'))
await build({ entryPoints: [join(root, 'src/shared/user-memory.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'u.mjs'), logLevel: 'error' })
const U = await import(pathToFileURL(join(dir, 'u.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const mem = (id, text, at) => ({ id, text, by: 'assistant', createdAt: at, updatedAt: at })

console.log('\nmemory in every chat')
const all = [mem('a', "Zayn's sister is called Mia", 1000), mem('b', 'Prefers short answers without bullet points', 2000), mem('c', 'Works night shifts at the hospital', 3000)]
ok(U.sameAs(all, "Zayn's sister is called Mia now")?.id === 'a', 'saying the same again finds the one to update')
ok(U.sameAs(all, 'Has a dog named Rex') === undefined, 'something new is new')
ok(U.alike('likes jazz', 'loves pizza') < 0.3, 'unrelated facts are not alike')
const block = U.memoryBlock(all, 'Zayn')
ok(/## What you remember about Zayn/.test(block) && block.indexOf('night shifts') < block.indexOf('sister'), 'the block leads with the newest')
ok(/memory tool/.test(block) && /don’t recite/.test(block), 'it says how to use and keep them')
ok(U.memoryBlock([], 'Zayn') === '', 'no memories, no block')
const many = Array.from({ length: 400 }, (_, i) => mem(`m${i}`, `A fairly long remembered fact number ${i} about the user's life and preferences`, i))
ok(U.memoryBlock(many, 'Zayn').length < U.MEMORY_PROMPT_CHARS + 600, 'the block stays bounded however much is saved')
const past = U.pastChatsBlock([{ title: 'Song ideas', updatedAt: 0, lastUser: 'what about a bridge in minor?', lastReply: 'A minor bridge would lift the last chorus.' }], 3 * 3600_000, (ms) => `${Math.round(ms / 3600_000)} hours`)
ok(/“Song ideas” \(3 hours ago\): they said “what about a bridge in minor\?”; you said “A minor bridge/.test(past), past)

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
