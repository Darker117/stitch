// Unit checks for the Director's arithmetic (src/renderer/src/features/studio/director/cinema.ts): shot lengths from
// lines, camera moves, pace and the beat; model limits; video model / path picks; continuity checks (180° line, jump
// cuts, establishing shots, eyelines, lenses, runtime). Pure — no Electron. Run: node scripts/test-director.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'director-'))
const out = join(dir, 'cinema.mjs')
await build({
  entryPoints: [join(root, 'src/renderer/src/features/studio/director/cinema.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  alias: { '@shared': join(root, 'src/shared') },
  logLevel: 'error'
})
const c = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}

const cam = (size = 'ms', move = 'static', extra = {}) => ({ size, angle: 'eye', lens: 35, move, ...extra })
const shot = (id, extra = {}) => ({ id, sceneId: 's1', action: 'x', duration: 0, camera: cam(), people: [], status: 'planned', ...extra })

console.log('speech + timing')
const line = 'I told you we should never have come back to this town.'
check('speech ≈ words / 2.5 s', Math.abs(c.speechSeconds(line, 'movie') - 12 / 2.5) < 0.6, c.speechSeconds(line, 'movie'))
const t1 = c.timeShot(shot('a', { lines: [{ speaker: 'Mara', text: line }, { speaker: 'Jin', text: 'Then why did you?' }] }), { kind: 'movie' })
check('dialogue sets the length (lead + lines + gap + tail)', t1.duration > 6 && t1.duration < 8.5, t1.duration)
check('second line starts after the first', t1.lineAt[1] > t1.lineAt[0] + 4, JSON.stringify(t1.lineAt))
check('first line after the lead-in', Math.abs(t1.lineAt[0] - 0.35) < 0.01)
const t2 = c.timeShot(shot('b', { camera: cam('ms', 'orbit-left', { speed: 'slow' }) }), { kind: 'advert' })
check('a slow orbit needs ~5.6 s even in an advert', Math.abs(t2.duration - 5.6) < 0.05, t2.duration)
const t3 = c.timeShot(shot('c', { camera: cam('cu') }), { kind: 'music-video', beat: 60 / 120 })
check('music video on the beat (120 BPM → multiples of 0.5 s)', Math.abs(t3.duration / 0.5 - Math.round(t3.duration / 0.5)) < 1e-6, t3.duration)
check('music video close-up ~2 s', t3.duration >= 1.5 && t3.duration <= 2.5, t3.duration)
const t4 = c.timeShot(shot('d', { duration: 1.2, fixedDuration: true, lines: [{ speaker: 'A', text: line }] }), { kind: 'movie' })
check('a fixed length stays and warns about cut-off lines', t4.duration === 1.2 && t4.notes.some((n) => /cut off/.test(n)), JSON.stringify(t4))
const t5 = c.timeShot(shot('e', { lines: [{ speaker: 'A', text: line + ' ' + line + ' ' + line }] }), { kind: 'movie', limits: { min: 2, max: 15, step: 0.5 }, modelName: 'H3' })
check('longer than the model can make → split note', t5.notes.some((n) => /split/.test(n)), JSON.stringify(t5.notes))
check('snapToBeats picks musical lengths', c.snapToBeats(2.2, 0.5) === 2 && c.snapToBeats(3.4, 0.5) === 3 && c.snapToBeats(0.2, 0.5, 0.8) === 1)

console.log('words')
const words = c.cameraWords({ size: 'mcu', angle: 'low', lens: 35, move: 'push-in', speed: 'slow' })
check('camera words', words === 'Low-angle medium close-up (chest up) on a 35mm lens. The camera slowly pushes in.', words)
check('an ultra-wide lens', /on an ultra-wide 14mm lens/.test(c.cameraWords({ size: 'ews', angle: 'eye', lens: 14, move: 'drone' })))
check('camera short', c.cameraShort({ size: 'ws', angle: 'eye', lens: 24, move: 'static' }) === 'WS · 24mm')
check('night scene → night view', c.viewFor(shot('v'), { time: 'night' }) === 'night')
check('high angle → from above', c.viewFor(shot('v', { camera: cam('ms', 'static', { angle: 'high' }) }), { time: 'noon' }) === 'high')
check('close-up → closer view', c.viewFor(shot('v', { camera: cam('cu') }), { time: 'day' }) === 'close')
check('facing away → back sheet view', c.sheetAngleFor('away', 'eye') === 'back' && c.sheetAngleFor('left', 'eye') === 'profile-left' && c.sheetAngleFor('camera', 'low') === 'low-angle')

console.log('model picks')
const recipe = (id, params) => ({ id, name: id, kind: 'video', mode: 'x', available: true, params })
const fast = c.videoCaps(recipe('h3-fast', [{ key: 'firstFrame', type: 'image' }, { key: 'voiceGuide', type: 'audio' }, { key: 'duration', type: 'number', min: 2, max: 15, step: 0.5 }]))
const ref = c.videoCaps(recipe('h3-reference', [{ key: 'images', type: 'images', maxItems: 9 }, { key: 'audios', type: 'audios', maxItems: 3 }, { key: 'firstFrame', type: 'image' }, { key: 'voiceGuide', type: 'audio' }, { key: 'duration', type: 'number', min: 2, max: 15, step: 0.5 }]))
check('caps read from params', fast.firstFrame && fast.lipSync && fast.refs === 0 && ref.refs === 9 && ref.voices === 3 && ref.limits.max === 15)
const ctx = { models: [fast, ref], refs: true, place: true, prevClip: true, refModelReady: true, canPaint: true }
check('characters + place → keyframe on the first-frame model', c.pickModel(shot('m'), ctx)?.path === 'keyframe' && c.pickModel(shot('m'), ctx)?.recipeId === 'h3-fast')
check('an orbit around them → references', c.pickModel(shot('m', { camera: cam('ms', 'orbit-right') }), ctx)?.path === 'reference')
check('lip sync with characters → references (keyframe first)', c.pickModel(shot('m', { lipSync: true }), ctx)?.path === 'reference')
check('lip sync without ref2va → keyframe', c.pickModel(shot('m', { lipSync: true }), { ...ctx, refModelReady: false })?.path === 'keyframe')
check('continue → carry on from the last frame', c.pickModel(shot('m', { continuity: 'continue' }), ctx)?.path === 'continue')
check('a locked pick wins', c.pickModel(shot('m', { model: { recipeId: 'h3-reference', path: 'reference', reason: 'x', locked: true } }), ctx)?.recipeId === 'h3-reference')
check('nothing installed → none', c.pickModel(shot('m'), { ...ctx, models: [] }) === undefined)
// First frame → last frame (the production's checks): a model that ends on a last frame holds both ends of the take.
const fastFl = c.videoCaps(recipe('h3-fast', [{ key: 'firstFrame', type: 'image' }, { key: 'lastFrame', type: 'image' }, { key: 'voiceGuide', type: 'audio' }, { key: 'duration', type: 'number', min: 2, max: 15, step: 0.5 }]))
check('a last frame param is read', fastFl.lastFrame && !fast.lastFrame && !ref.lastFrame)
const fl = { ...ctx, models: [fastFl, ref], firstLast: true }
check('first → last: an orbit stays on the keyframe model', c.pickModel(shot('m', { camera: cam('ms', 'orbit-right') }), fl)?.path === 'keyframe' && c.pickModel(shot('m', { camera: cam('ms', 'orbit-right') }), fl)?.recipeId === 'h3-fast')
check('first → last: lip sync with characters stays on the keyframe model', c.pickModel(shot('m', { lipSync: true }), fl)?.path === 'keyframe')
check('first → last off: the orbit goes to references again', c.pickModel(shot('m', { camera: cam('ms', 'orbit-right') }), { ...fl, firstLast: false })?.path === 'reference')
check('first → last: a production that prefers H3 Reference keeps it', c.pickModel(shot('m', { camera: cam('ms', 'orbit-right') }), { ...fl, prefer: 'h3-reference' })?.recipeId === 'h3-reference')
check('first → last: continue still carries on', c.pickModel(shot('m', { continuity: 'continue' }), fl)?.path === 'continue')

console.log('continuity checks')
const prod = (shots, extra = {}) => ({ id: 'p', title: 'T', kind: 'movie', logline: '', look: '', aspect: '16:9', target: 0, refs: [], scenes: [{ id: 's1', title: 'Diner', time: 'night', lighting: '' }], shots, createdAt: 0, updatedAt: 0, ...extra })
const person = (name, side, facing = 'camera') => ({ name, side, facing })
let r = c.checkShots(prod([shot('1', { camera: cam('mcu') })]))
check('a movie scene opening on a medium close-up wants an establishing shot', (r.shots['1'] ?? []).some((n) => /establishing/.test(n)))
r = c.checkShots(prod([shot('1', { camera: cam('ws') }), shot('2', { camera: cam('ms'), people: [person('Mara', 'left'), person('Jin', 'right')] }), shot('3', { camera: cam('cu'), people: [person('Mara', 'right'), person('Jin', 'left')] })]))
check('swapping sides crosses the line', (r.shots['3'] ?? []).some((n) => /180/.test(n)), JSON.stringify(r.shots))
r = c.checkShots(prod([shot('1', { camera: cam('ws') }), shot('2', { camera: cam('ms'), people: [person('Mara', 'left')] }), shot('3', { camera: cam('ms'), people: [person('Mara', 'left')] })]))
check('same size, angle and people → jump cut', (r.shots['3'] ?? []).some((n) => /Jump cut/.test(n)))
r = c.checkShots(prod([shot('1', { camera: cam('ws'), people: [person('Mara', 'left'), person('Jin', 'right')] }), shot('2', { camera: cam('mcu'), people: [person('Mara', 'left', 'left')], lines: [{ speaker: 'Mara', text: 'Hi' }] })]))
check('a single facing away from who they talk to → eyeline note', (r.shots['2'] ?? []).some((n) => /eyeline/.test(n)), JSON.stringify(r.shots))
r = c.checkShots(prod([shot('1', { camera: cam('ws') }), shot('2', { camera: { size: 'cu', angle: 'eye', lens: 18, move: 'static' }, people: [person('Mara', 'center')] })]))
check('an 18mm close-up distorts the face', (r.shots['2'] ?? []).some((n) => /distorts/.test(n)))
r = c.checkShots(prod([shot('1', { camera: cam('ws'), duration: 20 })], { target: 60 }))
check('runtime far from the target', r.overall.some((n) => /target/.test(n)))
r = c.checkShots(prod([shot('1', { camera: cam('ws'), lipSync: true, lines: [{ speaker: 'Mara', text: 'Hey' }] })]), { voiced: () => false })
check('lip sync without a voice is flagged', (r.shots['1'] ?? []).some((n) => /no voice/.test(n)))

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
