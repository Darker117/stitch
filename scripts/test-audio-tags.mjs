// Unit checks for ElevenLabs audio tags (src/shared/audio-tags.ts) and the performing helpers (src/renderer/src/lib/perform.ts):
// which models perform tags, stripping them for captions and other voices, delivery notes → tags, that a performed
// script kept every word, and performScript / performPieces against a scripted model. Pure — no Electron.
// Run: node scripts/test-audio-tags.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'tags-'))
const out = join(dir, 'tags.mjs')
const stub = (contents) => ({ contents, loader: 'js' })
await build({
  stdin: { contents: `export * from '${join(root, 'src/shared/audio-tags.ts').replace(/\\/g, '/')}'\nexport { performScript, performPieces } from '${join(root, 'src/renderer/src/lib/perform.ts').replace(/\\/g, '/')}'`, resolveDir: root, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  alias: { '@shared': join(root, 'src/shared') },
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        // The renderer modules perform.ts reaches for (only its pure parts run here).
        b.onResolve({ filter: /^@\/(lib\/api|lib\/llm|stores\/db)$/ }, (a) => ({ path: a.path, namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => (a.path === '@/lib/llm' ? stub('export const defaultLlm = () => undefined') : a.path === '@/stores/db' ? stub('export const db = { get: () => undefined }') : stub('export const invoke = async () => ({ text: "" })')))
      }
    }
  ]
})
const t = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}

console.log('models')
check('Eleven v4 performs tags', t.tagModel('eleven_v4'))
check('Eleven v4 Turbo performs tags', t.tagModel('eleven_v4_turbo'))
check('Eleven v3 + Conversational perform tags', t.tagModel('eleven_v3') && t.tagModel('eleven_v3_conversational'))
check('Multilingual v2 / Flash don’t', !t.tagModel('eleven_multilingual_v2') && !t.tagModel('eleven_flash_v2_5') && !t.tagModel(undefined))
check('only ElevenLabs voices take them', t.takesTags('elevenlabs', 'eleven_v4') && !t.takesTags('openai-tts', 'eleven_v4') && !t.takesTags('local-kokoro', undefined))
check('v4 takes long requests, v3 shorter', t.elevenChunkChars('eleven_v4') > t.elevenChunkChars('eleven_v3'))

console.log('stripping')
check('tags go', t.stripTags('[laughs] No way! [whispers] Come here.') === 'No way! Come here.', t.stripTags('[laughs] No way! [whispers] Come here.'))
check('descriptions go', t.stripTags('[low, gravelly voice] Keep the lantern covered.') === 'Keep the lantern covered.')
check('no space before punctuation', t.stripTags('Fine [sighs].') === 'Fine.', JSON.stringify(t.stripTags('Fine [sighs].')))
check('a bracket that isn’t a tag stays', t.stripTags('See [1] and [the docs](x)').includes('[1]'))
check('hasTags', t.hasTags('[whispers] hi') && !t.hasTags('no tags [1]'))

console.log('delivery notes')
check('whispering → [whispers]', t.deliveryTags('whispering, hushed') === '[whispers] ', JSON.stringify(t.deliveryTags('whispering, hushed')))
check('amused, laughing → [laughs]', t.deliveryTags('amused, laughing') === '[laughs] ')
check('tearful → [crying]', t.deliveryTags('tearful, voice breaking') === '[crying] ')
check('anything else → a description', t.deliveryTags('hushed and urgent, a little out of breath') === '[hushed and urgent, a little out of breath] ', JSON.stringify(t.deliveryTags('hushed and urgent, a little out of breath')))
check('nothing → nothing', t.deliveryTags('') === '' && t.deliveryTags(undefined) === '')

console.log('kept words')
const line = 'I never expected the key to fit, but the lock turned with a soft click.'
check('tags added only', t.keptWords(line, '[curious] I never expected the key to fit… [short pause] but the lock turned with a soft click.'))
check('a rewrite isn’t', !t.keptWords(line, 'Surprisingly, the key fit and the lock opened with a gentle click.'))
check('dropped words aren’t', !t.keptWords(line, '[curious] I never expected the key to fit.'))
check('CAPITALS for stress are fine', t.keptWords(line, 'I NEVER expected the key to fit, but the lock turned with a soft click.'))

console.log('performing')
const scripted = (reply) => async () => reply
let r = await t.performScript(line, scripted('[curious] I never expected the key to fit… but the lock turned with a soft click.'))
check('performScript takes a version with the same words', r.changed && r.text.startsWith('[curious]'), r.text)
r = await t.performScript(line, scripted('The key fit. The lock clicked.'))
check('…and refuses one that changed them', !r.changed && r.text === line)
r = await t.performScript(line, scripted('```\n"[sighs] I never expected the key to fit, but the lock turned with a soft click."\n```'))
check('…without the fences and quotes around it', r.changed && r.text.startsWith('[sighs] I never'), r.text)
const pieces = await t.performPieces(
  [
    { text: 'She leans in and says', who: 'Narrator' },
    { text: 'Keep the lantern covered.', who: 'Mara, whispering' }
  ],
  scripted('{"pieces": {"1": "She leans in and says", "2": "[Mara, whispering] [whispers] Keep the lantern covered."}}')
)
check('performPieces: each piece, who-reads-it echo removed', pieces[0] === 'She leans in and says' && pieces[1] === '[whispers] Keep the lantern covered.', JSON.stringify(pieces))
const bad = await t.performPieces([{ text: 'Run!', who: 'Kael' }], scripted('not json'))
check('performPieces: an unreadable reply keeps the text', bad[0] === 'Run!')

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
