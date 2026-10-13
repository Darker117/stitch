// Unit checks for the picture checks' rules (src/shared/inspect.ts): reading the checker's verdict (lenient, strict
// about fails), what to do about it (accept / repair / redo), the repair and redo words, the best take, first → last
// frame takes (where the camera ends, the planner's reply, the end frame's edit), the continuous-take clip words, and the
// checker's request. Pure — no Electron. Run: node scripts/test-inspect.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'inspect-'))
const out = join(dir, 'inspect.mjs')
await build({ entryPoints: [join(root, 'src/shared/inspect.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' })
const q = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}

console.log('reading verdicts')
const clean = q.parseVerdict('{"sees":"Ren at his desk","problems":[],"score":9.5,"pass":true}', 'Gemma')
check('a clean pass', clean.pass && clean.score === 9.5 && clean.sees === 'Ren at his desk' && clean.model === 'Gemma')
const fenced = q.parseVerdict('Here you go:\n```json\n{"problems":[{"kind":"anatomy","severity":"major","what":"six fingers on his right hand","where":"lower left","fix":"five fingers"}],"score":6,"pass":true}\n```')
check('a "pass" that lists a major problem fails', fenced && !fenced.pass && fenced.problems[0].kind === 'anatomy' && fenced.score <= 7, JSON.stringify(fenced))
const blocker = q.parseVerdict('{"problems":[{"type":"wrong person","severity":"critical","description":"the mask is missing — his face shows"}],"score":8,"pass":"no"}')
check('severity words and aliases: critical → blocker, score capped at 4', blocker && blocker.problems[0].severity === 'blocker' && blocker.score <= 4 && !blocker.pass, JSON.stringify(blocker))
check('kind guessed from the words ("mask… face shows" → identity/face)', ['identity', 'face'].includes(blocker.problems[0].kind), blocker.problems[0].kind)
const saidNo = q.parseVerdict('{"problems":[],"pass":false}')
check('the checker’s own fail stands with nothing listed', saidNo && !saidNo.pass && saidNo.score <= 5.5, JSON.stringify(saidNo))
const minorOnly = q.parseVerdict('{"problems":[{"kind":"text","severity":"minor","what":"tiny glyphs on a far sign"}],"score":9,"pass":true}')
check('only minor nits pass', minorOnly.pass && minorOnly.problems.length === 1)
const strings = q.parseVerdict('{"issues":["the sword passes through her arm"],"score":"5"}')
check('problems as plain strings ("issues") are major', strings && !strings.pass && strings.problems[0].severity === 'major' && strings.problems[0].kind === 'morph', JSON.stringify(strings))
const cut = q.parseVerdict('{"sees":"a city at night","problems":[{"kind":"cut","severity":"blocker","what":"hard cut to armoured figures at 1.2 s","where":"frame 3"}],"score":2,"pa')
check('a reply cut off mid-way is still read', cut && !cut.pass && cut.problems[0].kind === 'cut', JSON.stringify(cut))
check('nothing readable → undefined', q.parseVerdict('I think it looks great!') === undefined)
const pct = q.parseVerdict('{"problems":[],"score":92,"pass":true}')
check('a score out of 100 is brought to 10', pct.score === 9.2, pct.score)

console.log('deciding')
const v = (problems, score = 5) => ({ pass: false, score, problems, at: 0 })
const hand = { kind: 'anatomy', severity: 'major', what: 'Ren’s left hand has fused fingers', where: 'on the crystal' }
const extraPerson = { kind: 'extra', severity: 'blocker', what: 'a stranger stands behind them', where: 'background right' }
const style = { kind: 'style', severity: 'blocker', what: 'Hana is rendered as 3D CG in a drawn production' }
check('accept a pass', q.judge({ pass: true, score: 9, problems: [], at: 0 }, { kind: 'keyframe' }) === 'accept')
check('a fused hand is repaired', q.judge(v([hand]), { kind: 'keyframe' }) === 'repair')
check('an extra person is made again (an edit can’t remove someone cleanly enough)', q.judge(v([extraPerson], 3), { kind: 'keyframe' }) === 'redo')
check('3D drift is made again', q.judge(v([style]), { kind: 'keyframe' }) === 'redo')
check('a clip is always made again', q.judge(v([hand]), { kind: 'clip' }) === 'redo')
check('after two repairs it is made again', q.judge(v([hand]), { kind: 'keyframe', repairs: 2 }) === 'redo')
check('four local problems are too many to repair', q.judge(v([hand, hand, hand, hand]), { kind: 'keyframe' }) === 'redo')
check('a failing score of 2 is made again even when local', q.judge(v([hand], 2), { kind: 'keyframe' }) === 'redo')

console.log('repair + redo words')
const spec = { kind: 'keyframe', brief: 'Ren presses his palm on the crystal', style: '2D anime, cel shading', people: [{ name: 'Ren Kuroe', look: 'black hair, violet eyes', faceHidden: false }, { name: 'The Shadow Assassin', look: 'black obsidian galaxy mask', faceHidden: true }] }
const rep = q.repairInstruction(v([hand]), spec)
check('repair keeps everything and fixes only the listed', /Keep <image1> exactly/.test(rep) && /repair ONLY these defects: 1\) Ren’s left hand has fused fingers \(on the crystal\)/.test(rep) && /Change nothing else/.test(rep), rep)
check('repair of a hand says five fingers', /exactly five fingers/.test(rep))
check('repair names the look of the person involved', /Ren Kuroe looks exactly like this — black hair, violet eyes/.test(rep) && !/Shadow Assassin/.test(rep), rep)
check('repair keeps a drawn style drawn', /Not 3D/.test(rep))
const masked = q.repairInstruction(v([{ kind: 'face', severity: 'blocker', what: 'The Shadow Assassin shows a human face' }]), spec, 'image 1')
check('repair of a masked character keeps the face hidden; Klein labels', /face stays completely hidden/.test(masked) && /Keep image 1 exactly/.test(masked), masked)
const redo = q.redoNotes(v([hand, { kind: 'text', severity: 'minor', what: 'tiny glyphs' }]))
check('redo notes list serious problems only', /avoid exactly this: 1\) Ren’s left hand/.test(redo) && !/glyphs/.test(redo), redo)
check('no redo notes for a pass', q.redoNotes({ pass: true, score: 9, problems: [], at: 0 }) === '')

console.log('best take')
const takes = [{ verdict: v([hand], 6) }, { verdict: v([extraPerson], 4) }, { verdict: { pass: true, score: 8, problems: [], at: 0 } }]
check('a passing take wins', q.bestTake(takes) === takes[2])
check('else the highest score', q.bestTake(takes.slice(0, 2)) === takes[0])

console.log('faces + style')
check('a mask hides the face', q.faceHidden('a black horned hood and an obsidian galaxy mask with violet eye slits'))
check('a helmet with a visor hides the face', q.faceHidden('wears a full steel helmet with a narrow visor'))
check('a mask in her hand doesn’t', !q.faceHidden('she holds a white fox mask in her hand'))
check('a plain face doesn’t', !q.faceHidden('short black hair, violet eyes, a sharp jaw'))
check('anime look → 2D guard', /Not 3D/.test(q.styleGuard('modern fantasy anime TV series, cel shading')))
check('photoreal look → photo guard', /photograph/.test(q.styleGuard('photoreal cinematic still, 35mm film')))
check('a 3D-render look gets no 2D guard', q.styleGuard('Pixar-style 3D render') === '')

console.log('takes')
check('push-in ends tighter', /closer.*tighter/.test(q.cameraEnd('push-in', 'medium', 4)))
check('a slow short push-in is a smaller step than a fast long one', Number(/about (\d+)%/.exec(q.cameraEnd('push-in', 'slow', 2))[1]) < Number(/about (\d+)%/.exec(q.cameraEnd('push-in', 'fast', 8))[1]))
check('orbit left shifts the background right', /background behind them has shifted to the right/.test(q.cameraEnd('orbit-left', 'medium', 4)))
check('static holds the frame', /not moved/.test(q.cameraEnd('static', 'medium', 4)))
check('whip pans have no last frame', q.NO_END_FRAME.has('whip-pan'))
const rt = q.ruleTake({ move: 'dolly-in', speed: 'slow', seconds: 4, action: 'Ren raises his hand to the crystal', people: [{ name: 'Ren', motion: 'presses his palm flat on it' }] })
check('a rules take: camera end + each person’s motion, three beats', /closer/.test(rt.change) && /Ren has finished doing this: presses his palm/.test(rt.change) && rt.beats.length === 3 && /opens exactly on the first frame/.test(rt.beats[0]) && rt.by === 'rules', JSON.stringify(rt))
const plan = q.parseTakePlan('{"sees":"Ren seated left","change":"He has stood up","beats":["He sits","He rises slowly","He stands"]}')
check('the planner’s reply', plan && plan.change === 'He has stood up' && plan.beats[2] === 'He stands' && plan.by === 'vision')
const four = q.parseTakePlan('{"change":"x","beats":["a","b","c","d"]}')
check('four beats fold into three (first, middle joined, last)', four && four.beats[0] === 'a' && four.beats[1] === 'b c' && four.beats[2] === 'd', JSON.stringify(four))
check('no change → undefined (use the rules)', q.parseTakePlan('{"beats":["a","b","c"]}') === undefined)
const endIns = q.endFrameInstruction(rt, { people: spec.people, style: spec.style, count: 2 })
check('the end frame keeps the take and changes only the change', /LAST FRAME of the same continuous camera take that begins on <image1>/.test(endIns) && /THE CHANGE:/.test(endIns) && /Exactly the same number of people as in <image1> \(2\)/.test(endIns), endIns)
check('the end frame keeps a mask on', /The Shadow Assassin keeps the face completely hidden/.test(endIns), endIns)
check('the planner prompt opens on the first frame and asks for JSON', /approved FIRST FRAME/.test(q.takePlannerPrompt({ ...rt, move: 'dolly-in', seconds: 4, action: 'x', people: [], camera: 'MS', brief: 'b' })))

console.log('clip words')
check('one continuous take, no cuts', /ONE SINGLE CONTINUOUS TAKE/.test(q.CONTINUOUS_TAKE) && /NO cuts/.test(q.CONTINUOUS_TAKE))
const tb = q.timedBeats(['opens on Ren.', 'he stands', 'he looks up'], 4)
check('timed beats over the clip', /first \(0\.0–1\.2 s\), opens on Ren\. Then \(1\.2–2\.8 s\), he stands\. Finally \(2\.8–4\.0 s\), he looks up\./.test(tb), tb)
check('silent shots keep mouths closed', /mouth closed/.test(q.SILENT))

console.log('the checker’s request')
const sys = q.inspectorSystem('keyframe')
check('the system lists every check and asks for JSON', /ANATOMY/.test(sys) && /MORPHING/.test(sys) && /IDENTITY/.test(sys) && /TEXT/.test(sys) && /STYLE/.test(sys) && /"problems"/.test(sys))
check('clips get the clip checks first', /ONE CONTINUOUS TAKE/.test(q.inspectorSystem('clip')) && /MOUTHS/.test(q.inspectorSystem('clip')))
const req = q.inspectorPrompt({ ...spec, count: { n: 2, scope: 'foreground' }, text: { none: true }, place: { name: 'The Awakening Hall', setting: 'interior', pictures: ['Picture 7'] } }, [{ label: 'Picture 1', what: 'the picture to check, whole' }])
check('the request names the pictures, the people (mask rule), count, place, text', /Picture 1 = the picture to check, whole/.test(req) && /The Shadow Assassin — .*ALWAYS hidden/.test(req) && /exactly 2 people in the foreground/.test(req) && /INSIDE/.test(req) && /TEXT: none wanted/.test(req), req)
const empty = q.inspectorPrompt({ kind: 'place', brief: 'An empty rooftop' }, [{ label: 'Picture 1', what: 'x' }])
check('a place view must be empty', /nobody at all/.test(empty))
check('verdict lines', q.verdictLine({ pass: true, score: 9, problems: [], at: 0 }) === 'passed 9/10' && /1 problem: Ren’s left hand/.test(q.verdictLine(v([hand]))) && /no reason given/.test(q.verdictLine(saidNo)))

console.log('bibles')
check('a character bible asks for sides and what is not on them', /WHICH SIDE/.test(q.biblePrompt('character', 'Ren')) && /NOT on them/.test(q.biblePrompt('character', 'Ren')))
check('a bible reply is cleaned', q.cleanBible('Here is the description: "Ren is a lean boy."') === 'Ren is a lean boy.', q.cleanBible('Here is the description: "Ren is a lean boy."'))

if (failed) {
  console.log(`\n${failed} failed`)
  process.exit(1)
}
console.log('\nall passed')
