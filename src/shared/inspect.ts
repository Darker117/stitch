// Picture checks: before anything is built on a picture or a clip, a model that can see looks at it the way a strict
// art director would — every hand's fingers, every face, every outfit piece against the character's sheet, who is in
// it and who shouldn't be, the place, inside or outside, the text, the art style, the framing — and clips frame by
// frame for cuts, morphing, drifting faces, moving lips in a silent shot and motion that never happens. A picture that
// fails is repaired (a targeted edit that changes only what's wrong) or made again with what went wrong spelled out;
// only pictures that pass go on to video. Pure: the prompts, reading the verdict, deciding what to do about it, and the
// words for repairs, redos and first-frame / last-frame takes (`lib/inspect.ts` runs it; the Director's
// `director/qa.ts` uses it). Tests: `node scripts/test-inspect.mjs`.

export type InspectKind = 'keyframe' | 'endframe' | 'clip' | 'sheet' | 'place' | 'prop' | 'picture'

export type ProblemKind =
  | 'anatomy'
  | 'face'
  | 'morph'
  | 'identity'
  | 'missing'
  | 'extra'
  | 'count'
  | 'setting'
  | 'text'
  | 'style'
  | 'framing'
  | 'continuity'
  | 'cut'
  | 'mouth'
  | 'motion'
  | 'artifact'

export type Severity = 'blocker' | 'major' | 'minor'

export interface InspectProblem {
  kind: ProblemKind
  severity: Severity
  /** What is wrong, concretely ("Ren's right hand on the crystal has six fused fingers"). */
  what: string
  /** Where in the picture ("lower left", "the woman on the right"; clips: "from 2.5 s"). */
  where?: string
  /** What it should be instead. */
  fix?: string
}

export interface InspectVerdict {
  pass: boolean
  /** 0–10: 10 = flawless. Picks the best take when none pass. */
  score: number
  problems: InspectProblem[]
  /** What the checker saw, in a sentence or two (shown to the user, and the take planner's start). */
  sees?: string
  /** The model that checked it. */
  model?: string
  /** Problems first reported that a second look found aren't there. */
  dropped?: InspectProblem[]
  at: number
}

export interface InspectPerson {
  name: string
  /** Their look, word for word (the production's bible for them, else their appearance). */
  look?: string
  /** Where they should be and how ("on the left of the frame, facing screen-right, sitting at the desk"). */
  where?: string
  /** Their face is always hidden (a mask, a helmet, a visor): a visible face is wrong. */
  faceHidden?: boolean
  /** Labels of their reference pictures in the request ("Picture 3"). */
  pictures?: string[]
}

export interface InspectSpec {
  kind: InspectKind
  /** What it must show, in words (the shot, the prompt it was made from). */
  brief: string
  /** The framing asked for. */
  camera?: string
  people?: InspectPerson[]
  /** Exactly this many people (in the frame / in the foreground); unset = not counted. */
  count?: { n: number; scope: 'frame' | 'foreground' }
  props?: { name: string; look?: string; count?: number; pictures?: string[] }[]
  place?: { name: string; look?: string; setting?: 'interior' | 'exterior'; empty?: boolean; pictures?: string[] }
  /** Lettering: the exact words it must carry, or none at all. */
  text?: { exact?: string[]; none?: boolean }
  /** The look every picture shares (the production's). */
  style?: string
  /** Clips. */
  clip?: { seconds: number; silent?: boolean; lipSync?: boolean; motion?: string; endsOnLast?: boolean }
  /** End frames: the only thing that may differ from the take's first frame. */
  change?: string
}

/** One picture in a request, as the checker is told about it. */
export interface InspectPicture {
  /** "Picture 1". */
  label: string
  /** What it is ("the picture to check, whole", "its top-left quarter at full resolution", "Ren's reference — face"). */
  what: string
}

// ─── Words shared by prompts ─────────────────────────────────────────────────

export const ANATOMY =
  'Anatomy must be correct and clean: every person has exactly one head, two arms and two legs, all clearly attached and readable; every visible hand has exactly five fingers (a thumb and four fingers) of normal length, with knuckles and fingertips drawn cleanly; gloves are hand-sized; no fused, melted, stretched, duplicated or extra limbs, fingers, weapons or objects; faces are symmetrical and on-model; clothing folds follow the body; nothing floats unattached.'

export const SILENT =
  'SILENT SHOT: nobody speaks, sings, shouts or gasps — every character keeps their mouth closed and completely still for the entire shot; lips never move. Audio is only quiet ambient sound effects. Any smoke, mist, dust or energy is thin, wispy and drawn in the same style — never puffy cartoon clouds.'

const DRAWN = /\b(anime|manga|cartoon|cel[- ]?shad|2d|hand[- ]drawn|illustrat|comic|ghibli|line ?art|lineart|toon|painterly|watercolou?r|sketch|ink)\b/i
const PHOTO = /\b(photo|photoreal|realistic|live[- ]action|cinematic still|35 ?mm film|film still|dslr)\b/i

/** Keeps a picture in its medium: a drawn look stays drawn (never drifts into 3D CG), a photographic one stays a photo. */
export function styleGuard(look: string | undefined): string {
  const l = look ?? ''
  if (DRAWN.test(l) && !/\b3d\b|cgi|render/i.test(l)) return 'It is a 2D hand-drawn frame: crisp clean lineart, flat cel shading with hard-edged shadows, the same line weight and colouring everywhere. Not 3D, not CGI, not a render, not photorealistic.'
  if (PHOTO.test(l)) return 'It is a photograph: natural skin texture, real materials and light, true-to-life proportions. Not a painting, not an illustration, not CGI.'
  return ''
}

/** Their face is always hidden (a mask, a helmet, a visor). */
export function faceHidden(look: string | undefined): boolean {
  if (!look) return false
  return /\b(face|faces)\b[^.]{0,40}\b(hidden|covered|concealed|obscured)\b|\b(mask|masked|helmet|visor|faceplate|face ?plate|balaclava|veil)\b(?![^.]{0,30}\b(off|removed|lifted|in (his|her|their) hand))|\bfaceless\b/i.test(look)
}

// ─── The checker's prompt ────────────────────────────────────────────────────

const CHECKS_PICTURE = [
  'ANATOMY — count the fingers on every visible hand, one hand at a time (a thumb and four fingers; a closed fist or a gloved hand still has the right shape); look for fused, melted, stretched, extra, missing or bent-wrong fingers, a hand with no clear shape, extra or missing arms and legs, limbs that merge into bodies or clothes, joints that bend the wrong way, two heads, broken necks. Faces: both eyes the same size and looking the same way, pupils round, a mouth and nose that make sense, teeth that are not a smear, no melted or doubled features.',
  'MORPHING AND STRUCTURE — melted, fused or warped objects; two people merged into one; weapons or props that bend, break, multiply or pass through bodies; anything doubled that should be single (two moons, a second sword, a repeated building); parts floating unattached. Then look at every structure one by one and ask: could this really be built and used? Where does each staircase lead — does it reach a floor, a door or a landing, or climb into a wall, a fence or nothing? What does each rail, pipe and beam attach to at both ends — does it run through a fence or a wall? Is each object really the thing it should be (a water tank, not a cooking pot; a radio mast, not a lighthouse)? Do doors, windows and steps have sensible sizes? Bent buildings, tilting floors, melting windows and fences that pass through each other are morphing.',
  'IDENTITY — compare every named person with their reference pictures and description: hair (length, style, colour, which side the bangs fall), eyes, face, build, every piece of their outfit and which side it is on (their own left / right), its colours and patterns, accessories, weapons and how many. A pattern, armour piece or colour that belongs to one person must not appear on another. Someone whose face is always hidden (a mask, a helmet) must show it — a visible face is a blocker.',
  'WHO AND WHAT IS THERE — the exact number of people asked for; nobody missing; no extra people, figures, faces or silhouettes anywhere (background, windows, reflections); every prop that should be there, in the right number; nothing important added that wasn’t asked for.',
  'THE PLACE — it is the place described (and the place in its reference picture): the same architecture, layout, landmarks, materials and colours; inside when it should be inside, outside when outside; the time of day and the light asked for.',
  'TEXT — any lettering, signs, labels or captions: garbled letters, misspelled or melted words, gibberish where clean text should be. When exact text is asked for it must read exactly that, cleanly. When no text is wanted, any prominent lettering is a problem (tiny background signage that reads as texture is minor).',
  'STYLE — the whole picture is in the look asked for, consistently: a drawn style stays drawn (no 3D CG, plastic shading or photoreal faces creeping in, especially in steep angles or on one character), a photographic one stays photographic; no part painted in another style; no washed-out or oversaturated patches.',
  'FRAMING — the shot size, angle and composition asked for; each person on the side of the frame and facing the way asked; nothing important cut off by the edge unless asked.',
  'ARTIFACTS — smears, blur where it should be sharp, noise, seams, tiling, double outlines, JPEG blocks, watermarks, signatures, borders.'
]

const CHECKS_CLIP = [
  'ONE CONTINUOUS TAKE — the clip must be a single unbroken shot: any hard cut, scene change, flash to another image, new camera position out of nowhere or a different place appearing is a blocker.',
  'MORPHING OVER TIME — faces, outfits, hair, hands, props and the place must stay the same from frame to frame: look for faces that change shape or turn into someone else, outfits that change, bodies that melt, merge or stretch, limbs that appear or vanish, objects that grow, shrink, multiply or melt, the background warping or breathing.',
  'PEOPLE — the same people as in the first frame for the whole clip: nobody new walks in or appears, nobody vanishes, nobody turns into somebody else.',
  'MOUTHS — in a silent shot every mouth stays closed and still (talking, singing or chewing movements are a blocker); in a lip-sync shot the speaker’s lips do move.',
  'MOTION — the motion asked for happens (a clip that stays frozen or barely moves is a problem), in the direction asked; the camera does what it was asked to do.',
  'FIRST AND LAST FRAME — the clip starts on the first frame it was given and, when a last frame was given, ends on it, with natural in-between motion — never a dissolve, cross-fade or morph from one to the other.',
  'STYLE OVER TIME — the art style does not drift (into 3D, into washed-out colour, into a different look) as the clip goes on.'
]

/** The checker's standing instructions. */
export function inspectorSystem(kind: InspectKind): string {
  const clip = kind === 'clip'
  return [
    `You are the strictest quality checker on a professional ${clip ? 'animation and film' : 'illustration, animation and film'} production. You look at ${clip ? 'frames of a video clip' : 'a picture'} that was just generated, before anything is built on it, and you catch EVERY defect — down to a single extra finger, a melted buckle, a smeared letter or one strap on the wrong shoulder. A defect you miss ends up in the final video, so be exhaustive and literal: check, don't assume.`,
    'You get the picture to check whole, and its quarters at full resolution so small details are readable — inspect every quarter closely. Reference pictures (characters, places, props) show what things must look like; they are not part of the picture being checked.',
    'Go through every check in order:',
    ...(clip ? [...CHECKS_CLIP, ...CHECKS_PICTURE.slice(0, 3)] : CHECKS_PICTURE).map((c, i) => `${i + 1}. ${c}`),
    'Sides: a person’s own LEFT and RIGHT — when they face the camera, their right side is on the viewer’s left; work it out before reporting a side, and say "their left / right".',
    'Severity: "blocker" = unusable (wrong, missing or extra person; a hidden face shown; a hard cut; a hand with the wrong number of fingers or a fused hand that is clearly visible; a limb missing or extra; heavy morphing; required text wrong; the wrong place; the wrong medium, like 3D in a drawn production). "major" = a defect a viewer would notice (a warped object, an outfit piece wrong or on the wrong side, a smaller hand or face flaw, a doubled detail). "minor" = hard to notice and harmless (a slightly soft background, tiny texture glyphs on a far sign).',
    'Then decide: pass is true only when there is no blocker and no major problem. Score 10 = flawless, 8–9 = only minor nits, 5–7 = a major problem, 0–4 = a blocker.',
    'Reply with ONE JSON object and nothing else:',
    '{"sees":"what the picture actually shows, in one or two sentences: who is where, doing what, the place, the framing","problems":[{"kind":"anatomy|face|morph|identity|missing|extra|count|setting|text|style|framing|continuity|cut|mouth|motion|artifact","severity":"blocker|major|minor","what":"exactly what is wrong","where":"where in the picture (or when, in a clip)","fix":"what it should be instead"}],"score":0,"pass":false}',
    'List only real problems you can see; an empty list is right for a flawless picture. Never invent a problem to look thorough, and never pass a picture with a visible defect to be kind.'
  ].join('\n')
}

const KIND_WORDS: Record<InspectKind, string> = {
  keyframe: 'the first frame of a shot (a clip will be animated from it)',
  endframe: 'the LAST frame of a shot — the clip will move from the take’s first frame to this one, so it must be the same take a moment later: the same art, place, people and outfits, with only the described change',
  clip: 'a video clip (frames from across it, in order)',
  sheet: 'a panel of a character reference sheet (everything later is drawn from it)',
  place: 'a view of a location reference sheet — an empty place with nobody in it',
  prop: 'a view of a prop / creature reference sheet — the object alone on a plain background',
  picture: 'a picture'
}

/** The request: what the picture should be, and what each picture in it is. */
export function inspectorPrompt(spec: InspectSpec, pictures: InspectPicture[]): string {
  const out: string[] = []
  out.push(`This is ${KIND_WORDS[spec.kind]}.`)
  out.push(`The pictures attached, in order: ${pictures.map((p) => `${p.label} = ${p.what}`).join('; ')}.`)
  out.push(`WHAT IT MUST SHOW: ${spec.brief.trim()}`)
  if (spec.camera) out.push(`FRAMING: ${spec.camera}`)
  if (spec.change) out.push(`THE ONLY CHANGE ALLOWED FROM THE FIRST FRAME: ${spec.change}`)
  if (spec.people?.length) {
    out.push('PEOPLE (each must look exactly like this):')
    for (const x of spec.people) {
      const bits = [x.where ? `where: ${x.where}` : '', x.pictures?.length ? `reference: ${x.pictures.join(', ')}` : '', x.faceHidden ? 'their face is ALWAYS hidden — any visible face, skin, eyes, nose or mouth where it should be is a blocker' : '', x.look ? `look: ${x.look}` : '']
      out.push(`- ${x.name}${bits.filter(Boolean).length ? ` — ${bits.filter(Boolean).join('; ')}` : ''}`)
    }
  }
  if (spec.count) out.push(`COUNT: exactly ${spec.count.n === 0 ? 'no people' : `${spec.count.n} ${spec.count.n === 1 ? 'person' : 'people'}`} ${spec.count.scope === 'frame' ? 'in the whole frame' : 'in the foreground'}${spec.count.n === 0 ? ' — no figures, silhouettes, faces or hands anywhere' : ''}.`)
  else if (spec.kind === 'place' || spec.place?.empty) out.push('COUNT: nobody at all — no people, figures, silhouettes, faces or hands anywhere.')
  if (spec.props?.length) out.push(`PROPS: ${spec.props.map((p) => `${p.name}${p.count ? ` (exactly ${p.count})` : ''}${p.pictures?.length ? ` — reference: ${p.pictures.join(', ')}` : ''}${p.look ? ` — ${p.look}` : ''}`).join('; ')}.`)
  if (spec.place) out.push(`PLACE: ${spec.place.name}${spec.place.setting ? ` (${spec.place.setting === 'interior' ? 'INSIDE' : 'OUTSIDE'})` : ''}${spec.place.pictures?.length ? ` — reference: ${spec.place.pictures.join(', ')}` : ''}${spec.place.look ? ` — ${spec.place.look}` : ''}.`)
  if (spec.text?.exact?.length) out.push(`TEXT: it must read exactly ${spec.text.exact.map((t) => `"${t}"`).join(' and ')}, in clean legible letters.`)
  else if (spec.text?.none) out.push('TEXT: none wanted — no captions, labels, logos or prominent lettering.')
  if (spec.style) out.push(`STYLE: ${spec.style}${styleGuard(spec.style) ? ` ${styleGuard(spec.style)}` : ''}`)
  if (spec.clip) {
    const c = spec.clip
    out.push(`CLIP: ${c.seconds} s.${c.motion ? ` The motion asked for: ${c.motion}` : ''}${c.silent ? ' It is a SILENT shot: every mouth stays closed and still.' : ''}${c.lipSync ? ' It is a lip-sync shot: the speaker’s lips must move with the words.' : ''}${c.endsOnLast ? ' It must end on the given last frame.' : ''}`)
  }
  out.push(auditLine(spec))
  out.push('Check everything, then answer with the JSON object.')
  return out.join('\n')
}

/**
 * What the checker writes down in "sees" before judging (a small model that has to say it notices it): each person's
 * face and hands, every structure and what it connects to, the text it can read — clips: what changes over the frames.
 */
function auditLine(spec: InspectSpec): string {
  if (spec.kind === 'clip') return 'In "sees", first say frame by frame what changes: who is there, their faces and outfits, mouths open or closed, the camera, and whether any frame jumps to a different shot or place.'
  const parts: string[] = []
  if (spec.kind !== 'place' && spec.kind !== 'prop') parts.push('every person: their face (shown, or hidden behind a mask) and each visible hand with how many fingers you count')
  if (spec.kind !== 'sheet' && spec.kind !== 'prop') parts.push('every structure (buildings, stairs, rails, fences, tanks, towers, furniture) and what each one stands on and connects to at both ends')
  if (spec.kind === 'prop') parts.push('the object’s parts and what each attaches to')
  parts.push('any text you can read')
  return `In "sees", first write down ${parts.join('; ')} — then judge from what you wrote.`
}

/** The second look's instructions (`verifyPrompt`). */
export const VERIFY_SYSTEM =
  'You double-check another quality checker’s reports about a generated picture or clip. For each reported problem, look at the place it names and say whether it is really there. Reply with ONE JSON object only: {"checks":[{"n":1,"real":true,"why":"…"}]} — nothing else.'

// ─── Reading the verdict ─────────────────────────────────────────────────────

const KIND_ALIASES: [RegExp, ProblemKind][] = [
  // Things passing through each other are morphing even when an arm is involved.
  [/pass(?:es|ing)? through|clip(?:s|ping)? (?:into|through)|intersect|goes through/, 'morph'],
  [/finger|hand|limb|\barm|\bleg|anatom|body|pose|joint/, 'anatomy'],
  [/face|eye|mouth|teeth|expression/, 'face'],
  [/morph|melt|fus|warp|distort|struct|geometr|architect|deform|merge|doubl|duplic/, 'morph'],
  [/identity|off.?model|outfit|costume|cloth|hair|design|consisten|wrong (char|person)/, 'identity'],
  [/missing|absent|lack/, 'missing'],
  [/extra|additional|added|stray|unwanted|intrud/, 'extra'],
  [/count|number/, 'count'],
  [/setting|place|location|background|interior|exterior|scene/, 'setting'],
  [/text|letter|sign|word|spell|typo|caption|logo|glyph/, 'text'],
  [/style|3d|cgi|render|realis|medium|art/, 'style'],
  [/fram|composit|camera|crop|angle/, 'framing'],
  [/continu/, 'continuity'],
  [/cut|scene change|transition|jump/, 'cut'],
  [/lip|speak|talk|sing|mouth mov/, 'mouth'],
  [/motion|move|static|frozen|still/, 'motion'],
  [/artifact|artefact|blur|noise|smear|seam|watermark|signature|jpeg|compress/, 'artifact']
]

function kindOf(v: unknown, what: string): ProblemKind {
  const k = String(v ?? '').toLowerCase().trim()
  const all: ProblemKind[] = ['anatomy', 'face', 'morph', 'identity', 'missing', 'extra', 'count', 'setting', 'text', 'style', 'framing', 'continuity', 'cut', 'mouth', 'motion', 'artifact']
  if ((all as string[]).includes(k)) return k as ProblemKind
  const text = `${k} ${what.toLowerCase()}`
  return KIND_ALIASES.find(([re]) => re.test(text))?.[1] ?? 'artifact'
}

function severityOf(v: unknown): Severity {
  const s = String(v ?? '').toLowerCase()
  if (/block|critical|fatal|severe|unusable|high/.test(s)) return 'blocker'
  if (/minor|low|trivial|small|nit|cosmetic/.test(s)) return 'minor'
  return 'major'
}

const truthy = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : typeof v === 'string' ? (/^(true|yes|pass|ok|passed|y)$/i.test(v.trim()) ? true : /^(false|no|fail|failed|n)$/i.test(v.trim()) ? false : undefined) : undefined)

/** The first JSON object in a reply (code fences and prose around it are fine; a cut-off one is closed). */
export function jsonIn(text: string): Record<string, unknown> | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const body = (fenced ? fenced[1] : text).trim()
  const start = body.indexOf('{')
  if (start < 0) return undefined
  const end = body.lastIndexOf('}')
  const tries = end > start ? [body.slice(start, end + 1)] : []
  tries.push(closeJson(body.slice(start)))
  for (const t of tries) {
    try {
      const v = JSON.parse(t)
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
    } catch {
      /* the next try */
    }
  }
  return undefined
}

/** Close a JSON text that stopped part way (a reply cut off at its token limit). */
function closeJson(s: string): string {
  const stack: string[] = []
  let inStr = false
  let esc = false
  let last = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']')
    else if (ch === '}' || ch === ']') stack.pop()
    if (!inStr && (ch === ',' || ch === '}' || ch === ']')) last = i
  }
  let out = inStr ? s.slice(0, last) : s
  out = out.replace(/[,:\s]+$/, '')
  // Re-count after the trim.
  const st: string[] = []
  let q = false
  let e = false
  for (const ch of out) {
    if (q) {
      if (e) e = false
      else if (ch === '\\') e = true
      else if (ch === '"') q = false
      continue
    }
    if (ch === '"') q = true
    else if (ch === '{' || ch === '[') st.push(ch === '{' ? '}' : ']')
    else if (ch === '}' || ch === ']') st.pop()
  }
  return out + st.reverse().join('')
}

/**
 * The checker's reply as a verdict (lenient: small models write "yes", "high", missing fields). A verdict that says pass
 * while listing a blocker or a major problem is a fail; one that says fail with nothing listed keeps its word only when
 * its score is low. Undefined = nothing readable came back.
 */
export function parseVerdict(text: string, model?: string): InspectVerdict | undefined {
  const j = jsonIn(text)
  if (!j) return undefined
  const raw = Array.isArray(j.problems) ? j.problems : Array.isArray(j.issues) ? j.issues : Array.isArray(j.defects) ? j.defects : []
  const problems: InspectProblem[] = []
  for (const p of raw) {
    if (typeof p === 'string') {
      if (p.trim()) problems.push({ kind: kindOf(undefined, p), severity: 'major', what: p.trim() })
      continue
    }
    if (!p || typeof p !== 'object') continue
    const o = p as Record<string, unknown>
    const what = String(o.what ?? o.problem ?? o.issue ?? o.description ?? o.text ?? '').trim()
    if (!what) continue
    problems.push({
      kind: kindOf(o.kind ?? o.type ?? o.category, what),
      severity: severityOf(o.severity ?? o.level ?? o.importance),
      what,
      ...(o.where || o.location ? { where: String(o.where ?? o.location).trim() } : {}),
      ...(o.fix || o.should ? { fix: String(o.fix ?? o.should).trim() } : {})
    })
  }
  const scoreRaw = Number(j.score ?? j.rating ?? j.quality)
  const serious = problems.some((p) => p.severity !== 'minor')
  let score = Number.isFinite(scoreRaw) ? Math.max(0, Math.min(10, scoreRaw > 10 && scoreRaw <= 100 ? scoreRaw / 10 : scoreRaw)) : serious ? 5 : 9
  if (problems.some((p) => p.severity === 'blocker')) score = Math.min(score, 4)
  else if (serious) score = Math.min(score, 7)
  const said = truthy(j.pass ?? j.passed ?? j.ok ?? j.approved)
  // The checker's own "fail" stands even when it rated everything it listed as minor (or listed nothing).
  if (said === false) score = Math.min(score, 5.5)
  const pass = !serious && said !== false && score >= 6
  const sees = typeof j.sees === 'string' ? j.sees.trim() : typeof j.description === 'string' ? j.description.trim() : undefined
  return { pass, score: Math.round(score * 10) / 10, problems, ...(sees ? { sees } : {}), ...(model ? { model } : {}), at: Date.now() }
}

// ─── What to do about it ─────────────────────────────────────────────────────

/** An extra person (the picture is made again: an edit can't take someone out cleanly enough). */
const PERSON_WORDS = /\b(person|people|man|men|woman|women|figure|figures|character|someone|somebody|stranger|strangers|boy|girl|child|kid|guy|crowd|silhouette|face|faces|head)\b/i

/** A name's telling words ("The Shadow Assassin" → shadow, assassin). */
const nameWords = (name: string): string[] =>
  name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 3 && !['the', 'and', 'mr', 'mrs', 'miss', 'dr', 'sir', 'lady', 'lord'].includes(w))

/** Problems a targeted edit of the picture itself can fix (the rest need the picture made again). */
const LOCAL: ProblemKind[] = ['anatomy', 'face', 'morph', 'text', 'artifact', 'extra']

export type InspectAction = 'accept' | 'repair' | 'redo'

/**
 * Accept a passing picture; repair one whose problems are local and few (hands, a face, a melted object, garbled text,
 * a stray extra thing — a targeted edit keeps everything else); make it again when the problem is the picture itself
 * (who is in it, the place, the style, the framing) or there's too much wrong. Clips are always made again. A picture
 * repaired twice already is made again.
 */
export function judge(v: InspectVerdict, opts: { kind: InspectKind; repairs?: number } = { kind: 'picture' }): InspectAction {
  if (v.pass) return 'accept'
  if (opts.kind === 'clip') return 'redo'
  const serious = v.problems.filter((p) => p.severity !== 'minor')
  if (!serious.length) return 'redo'
  if ((opts.repairs ?? 0) >= 2) return 'redo'
  const local = serious.every((p) => LOCAL.includes(p.kind) && !(p.kind === 'extra' && PERSON_WORDS.test(p.what)))
  return local && serious.length <= 3 && v.score >= 3 ? 'repair' : 'redo'
}

const list = (ps: InspectProblem[]): string =>
  ps.map((p, i) => `${i + 1}) ${p.what}${p.where ? ` (${p.where})` : ''}${p.fix ? ` → ${p.fix}` : ''}`).join(' ')

/**
 * A targeted edit of the picture (as `<image1>`, or "image 1" for editors that number them so): keep everything, fix
 * only what the check found. `who` = the people involved with their looks (the references follow as later images).
 */
export function repairInstruction(v: InspectVerdict, spec: InspectSpec, label = '<image1>'): string {
  const serious = v.problems.filter((p) => p.severity !== 'minor')
  const fixes = serious.length ? serious : v.problems
  const hands = fixes.some((p) => p.kind === 'anatomy')
  const named = (x: InspectPerson): boolean =>
    fixes.some((p) => {
      const t = ` ${`${p.what} ${p.where ?? ''} ${p.fix ?? ''}`.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `
      return nameWords(x.name).some((w) => t.includes(` ${w} `) || t.includes(` ${w}s `))
    })
  // Who the repair is about: the one person in a single-person picture, anyone a problem names, and anyone masked when
  // a problem is about a face (a face where the mask should be rarely names whose).
  const faceTrouble = fixes.some((p) => p.kind === 'face' || /\b(face|mask|eyes|mouth|nose)\b/i.test(p.what))
  const people = spec.people ?? []
  const who = people
    .filter((x) => people.length === 1 || named(x) || (x.faceHidden && faceTrouble))
    .map((x) => [x.faceHidden ? `${x.name}'s face stays completely hidden behind their mask, exactly as in their reference.` : '', x.look ? `${x.name} looks exactly like this — ${x.look.replace(/[.\s]+$/, '')}.` : ''].filter(Boolean).join(' '))
    .filter(Boolean)
  return [
    `Keep ${label} exactly — the same composition, camera, framing, people, poses, expressions, place, lighting, colours and art style — and repair ONLY these defects: ${list(fixes)}.`,
    hands ? 'Every repaired hand has exactly five fingers (a thumb and four fingers) of normal length, cleanly drawn, in proportion to the body.' : '',
    ...who,
    styleGuard(spec.style),
    'Change nothing else. No text.'
  ]
    .filter(Boolean)
    .join(' ')
}

/** For a picture made again: what the last take got wrong, so the next one avoids it. */
export function redoNotes(v: InspectVerdict | undefined): string {
  if (!v) return ''
  const serious = v.problems.filter((p) => p.severity !== 'minor').slice(0, 5)
  if (!serious.length) return ''
  return `The last attempt was rejected — avoid exactly this: ${list(serious)}.`
}

// ─── A second look at the problems ───────────────────────────────────────────

/**
 * A failed check is looked at again, problem by problem: each serious one the checker reported is checked at the place it
 * names, and the ones that aren't really there are dropped (small models invent mismatches — "the belts don't cross"
 * when they do). Only real defects make a picture be made again.
 */
export function verifyPrompt(problems: InspectProblem[]): string {
  return [
    'Another checker looked at these same pictures and reported the problems below. Some of those reports are mistakes. For EACH one, look closely at the exact place it names (use the full-resolution quarters and the references) and decide whether it is really there.',
    ...problems.map((p, i) => `${i + 1}. [${p.kind}, ${p.severity}] ${p.what}${p.where ? ` — where: ${p.where}` : ''}`),
    'Be strict both ways: confirm a real defect even when it is small; reject a report when the picture actually shows what was asked (the belts ARE crossed, the mask IS there, the hand DOES have five fingers), when it is too unclear to judge, or when it only disagrees with the written description where the reference picture shows the same thing.',
    'Reply with ONE JSON object only: {"checks":[{"n":1,"real":true,"why":"what you actually see there"}]}'
  ].join('\n')
}

/** The problems a second look confirmed (unreadable reply → undefined: keep them all). */
export function confirmedProblems(text: string, problems: InspectProblem[]): InspectProblem[] | undefined {
  const j = jsonIn(text)
  const raw = Array.isArray(j?.checks) ? j!.checks : Array.isArray(j?.results) ? j!.results : undefined
  if (!raw) return undefined
  const verdict = new Map<number, boolean>()
  raw.forEach((c, i) => {
    if (!c || typeof c !== 'object') return
    const o = c as Record<string, unknown>
    const n = Number(o.n ?? o.id ?? o.index ?? i + 1)
    const real = truthy(o.real ?? o.confirmed ?? o.valid ?? o.present)
    if (Number.isFinite(n) && real !== undefined) verdict.set(n, real)
  })
  if (!verdict.size) return undefined
  return problems.filter((_, i) => verdict.get(i + 1) !== false)
}

/** A verdict with only the problems a second look confirmed: none serious left = it passes. */
export function withConfirmed(v: InspectVerdict, confirmed: InspectProblem[], checked: InspectProblem[]): InspectVerdict {
  const dropped = checked.filter((p) => !confirmed.includes(p))
  if (!dropped.length) return v
  const problems = v.problems.filter((p) => !dropped.includes(p))
  const serious = problems.some((p) => p.severity !== 'minor')
  if (serious) return { ...v, problems, dropped: [...(v.dropped ?? []), ...dropped] }
  return { ...v, problems, pass: true, score: Math.max(v.score, 8), dropped: [...(v.dropped ?? []), ...dropped] }
}

/** The best of several takes: one that passed, else the highest score (fewest blockers on a tie). */
export function bestTake<T extends { verdict?: InspectVerdict }>(takes: T[]): T | undefined {
  const scored = takes.filter((t) => t.verdict)
  if (!scored.length) return takes[0]
  const blockers = (t: T): number => t.verdict!.problems.filter((p) => p.severity === 'blocker').length
  return [...scored].sort((a, b) => Number(b.verdict!.pass) - Number(a.verdict!.pass) || b.verdict!.score - a.verdict!.score || blockers(a) - blockers(b))[0]
}

/** A verdict in a line ("passed 9/10" / "2 problems: six fingers on Ren's right hand; …"). */
export function verdictLine(v: InspectVerdict | undefined): string {
  if (!v) return 'not checked'
  if (v.pass) return `passed ${v.score}/10${v.problems.length ? ` (${v.problems.length} minor)` : ''}`
  const serious = v.problems.filter((p) => p.severity !== 'minor')
  if (!serious.length) return `rejected ${v.score}/10${v.problems.length ? `: ${v.problems.map((p) => p.what).join('; ')}` : ' (no reason given)'}`
  return `${serious.length} problem${serious.length === 1 ? '' : 's'}: ${serious.map((p) => p.what).join('; ')}`
}

// ─── First frame → last frame takes ──────────────────────────────────────────

/** How a take moves from its first frame to its last (the end frame's edit, and the clip's beats). */
export interface TakePlan {
  /** What the approved first frame shows. */
  sees: string
  /** The last frame as a change from the first. */
  change: string
  /** Three beats, the first starting exactly on the first frame, the last ending on the last frame. */
  beats: [string, string, string]
  /** Who wrote it: the checker looking at the first frame, or the camera maths alone. */
  by: 'vision' | 'rules'
}

export interface TakeInput {
  move: string
  speed?: 'slow' | 'medium' | 'fast'
  seconds: number
  /** What happens (the shot's action). */
  action: string
  /** Each person's motion over the shot. */
  people: { name: string; motion?: string; action?: string }[]
}

/** Moves a last frame can't stand for (the frame is a blur, or the shot is about the move itself). */
export const NO_END_FRAME = new Set(['whip-pan'])

const pct = (speed: TakeInput['speed'], seconds: number, base: number): number => Math.round(Math.max(8, Math.min(40, base * (speed === 'fast' ? 1.4 : speed === 'slow' ? 0.7 : 1) * Math.min(2, Math.max(0.6, seconds / 4)))))

/** The camera's end position in words, from its move (a dolly in of a 4 s shot ends about 20% tighter…). */
export function cameraEnd(move: string, speed: TakeInput['speed'], seconds: number): string {
  const n = (base: number): number => pct(speed, seconds, base)
  switch (move) {
    case 'push-in':
    case 'dolly-in':
    case 'zoom-in':
      return `The camera has moved closer: the same composition framed about ${n(20)}% tighter around the same centre, so everything is about ${n(20)}% larger and the outer edges are cropped off; the same perspective, lens look, lighting and sharpness, the enlarged area redrawn crisply.`
    case 'pull-out':
    case 'dolly-out':
    case 'zoom-out':
      return `The camera has moved back: the same centre framed about ${n(20)}% wider, so everything is smaller and more of the surroundings shows at every edge — the newly visible area continues the same place exactly.`
    case 'pan-left':
      return `The camera has panned to the left: what was at the left edge is now nearer the centre and new parts of the same place come into view on the left; the right edge has left the frame.`
    case 'pan-right':
      return `The camera has panned to the right: what was at the right edge is now nearer the centre and new parts of the same place come into view on the right; the left edge has left the frame.`
    case 'truck-left':
      return `The camera has moved sideways to the left: the subject is a little further right in the frame and the background has slid to the right; the same distance and height.`
    case 'truck-right':
      return `The camera has moved sideways to the right: the subject is a little further left in the frame and the background has slid to the left; the same distance and height.`
    case 'tilt-up':
      return `The camera has tilted up: the view has moved upward, so more of what is above shows at the top and the bottom edge has left the frame.`
    case 'tilt-down':
      return `The camera has tilted down: the view has moved downward, so more of what is below shows at the bottom and the top edge has left the frame.`
    case 'pedestal-up':
    case 'crane-up':
      return `The camera has risen a little: the subject is seen from slightly higher, the horizon sits a little lower and a little more of the ground shows.`
    case 'pedestal-down':
    case 'crane-down':
      return `The camera has lowered a little: the subject is seen from slightly lower, the horizon sits a little higher and a little more of the sky or ceiling shows.`
    case 'orbit-left':
      return `The camera has orbited a little to the left around the subject: the subject is seen a little more from their right-hand side, at the same size, and the background behind them has shifted to the right.`
    case 'orbit-right':
      return `The camera has orbited a little to the right around the subject: the subject is seen a little more from their left-hand side, at the same size, and the background behind them has shifted to the left.`
    case 'tracking':
    case 'steadicam':
      return `The camera has kept pace with the subject: they are the same size and in about the same place in the frame, and the place behind them has moved on by a few strides.`
    case 'handheld':
      return `A small handheld drift: the same framing shifted very slightly, as a camera operator would breathe.`
    case 'drone':
      return `The drone has moved on: the same place seen from a little further along its path, from the same height.`
    case 'rack-focus':
      return `The focus has moved: the same framing, with what was soft now sharp and what was sharp now soft.`
    default:
      return 'The camera has not moved: the framing is exactly the same.'
  }
}

/** A take worked out from the camera and the people's motion alone (when no model can look at the first frame). */
export function ruleTake(t: TakeInput): TakePlan {
  const moving = t.people.filter((p) => p.motion || p.action)
  const people = moving.map((p) => `${p.name} has finished ${p.motion ? `doing this: ${p.motion}` : `what they do: ${p.action}`}.`).join(' ')
  const camera = cameraEnd(t.move, t.speed, t.seconds)
  const change = [camera, people || (t.action ? `The moment has moved on a little: ${t.action}` : '')].filter(Boolean).join(' ')
  const beats: [string, string, string] = [
    `The take opens exactly on the first frame${t.action ? `: ${t.action}` : ''}.`,
    `${t.move === 'static' ? 'The camera holds still' : 'The camera moves smoothly as planned'}${moving.length ? `; ${moving.map((p) => `${p.name} ${p.motion ?? p.action}`).join('; ')}` : ''}.`,
    'The movement settles exactly into the last frame.'
  ]
  return { sees: '', change, beats, by: 'rules' }
}

/** The take planner's request: it looks at the approved first frame and writes the last frame and the beats. */
export function takePlannerPrompt(t: TakeInput & { camera: string; brief: string; seesFirst?: string }): string {
  return [
    'Picture 1 is the approved FIRST FRAME of one continuous camera take. Plan the take so a video model can animate it from this first frame to a matching last frame without anything morphing.',
    `THE SHOT: ${t.brief}`,
    `CAMERA: ${t.camera}`,
    t.people.length ? `WHAT EACH PERSON DOES OVER THE SHOT: ${t.people.map((p) => `${p.name}: ${[p.action, p.motion].filter(Boolean).join(', then ') || 'stays as they are'}`).join('; ')}` : 'Nobody is in this shot.',
    `LENGTH: ${t.seconds} seconds.`,
    `Where the camera ends, by the maths of its move: ${cameraEnd(t.move, t.speed, t.seconds)}`,
    'Write:',
    '1. "sees": exactly what the first frame shows — the framing, who is where (screen-left / centre / right), their poses, hands and expressions, what is in the foreground and background.',
    '2. "change": the LAST frame of the take, as a change from the first frame — where the camera has ended up, each person’s end pose (hands, feet, head, expression, mouth closed unless they speak), what has moved in the place (cloth, hair, smoke, light). Keep it achievable in the time: the same people, the same outfits, the same place, the same art. Name anything that must NOT change.',
    '3. "beats": three short beats for the take — the first begins EXACTLY on what the first frame shows (never "the camera starts on" something else), the third ends EXACTLY on the last frame — with the camera move and its speed, what each person does, and what moves around them.',
    'Reply with ONE JSON object only: {"sees":"…","change":"…","beats":["…","…","…"]}'
  ].join('\n')
}

/** The take planner's reply (else undefined: use `ruleTake`). */
export function parseTakePlan(text: string): TakePlan | undefined {
  const j = jsonIn(text)
  if (!j) return undefined
  const change = typeof j.change === 'string' ? j.change.trim() : typeof j.last === 'string' ? j.last.trim() : ''
  const raw = Array.isArray(j.beats) ? j.beats.map((b) => String(b ?? '').trim()).filter(Boolean) : []
  if (!change || raw.length < 2) return undefined
  const beats: [string, string, string] = raw.length >= 3 ? [raw[0], raw.slice(1, -1).join(' '), raw[raw.length - 1]] : [raw[0], raw[1], raw[1]]
  return { sees: typeof j.sees === 'string' ? j.sees.trim() : '', change, beats, by: 'vision' }
}

/** The end frame: an edit of the approved first frame (`<image1>`; the others are identity references). */
export function endFrameInstruction(plan: TakePlan, opts: { people?: InspectPerson[]; style?: string; label?: string; count?: number }): string {
  const img = opts.label ?? '<image1>'
  const masked = (opts.people ?? []).filter((x) => x.faceHidden)
  return [
    `This is the LAST FRAME of the same continuous camera take that begins on ${img}: keep ${img}'s exact art style, line weight, shading, colour palette, lighting, place and character design — the same people, the same faces, the same outfits with every strap, buckle and seam in the same place, the same proportions and the same colours. Change ONLY what is described below; anything not mentioned stays exactly as it is in ${img}.`,
    `THE CHANGE: ${plan.change}`,
    ...(opts.people ?? []).filter((x) => x.look).map((x) => `${x.name} is ${x.look}`),
    masked.length ? `${masked.map((x) => x.name).join(' and ')} keep${masked.length === 1 ? 's' : ''} the face completely hidden behind the mask exactly as in ${img} — no human face, skin, nose or mouth visible.` : '',
    ANATOMY,
    styleGuard(opts.style),
    opts.count !== undefined ? `Exactly the same number of people as in ${img}${opts.count ? ` (${opts.count})` : ' (nobody)'}.` : `Exactly the same number of people as in ${img}.`,
    'No text.'
  ]
    .filter(Boolean)
    .join('\n')
}

// ─── Bibles ──────────────────────────────────────────────────────────────────

/** The request for a reference's word-for-word description from its approved pictures (quoted in every prompt after). */
export function biblePrompt(kind: 'character' | 'location' | 'prop', name: string, known?: string): string {
  if (kind === 'character')
    return [
      `The pictures are the approved reference sheet of ${name}. Write the description an artist could draw ${name} from in every shot without seeing these pictures — exhaustive, literal, and only what the pictures really show.`,
      'Cover, in this order: who they are at a glance (age, build, height relative to others); hair (length, style, colour, highlights, which side bangs fall); eyes (colour, shape, any glow); face and skin; then every piece of their outfit from top to bottom — what it is, its colour, material and pattern, and WHICH SIDE it is on (their own left / right) for anything one-sided; gloves, belts, straps (how many, colour), boots; accessories and weapons (how many, which hand); and finally what is NOT on them that a painter might wrongly add (a pattern that belongs only to one part, a colour that isn’t there).',
      'If their face is always covered (a mask, a helmet, a visor), say so plainly and describe the mask instead of a face.',
      known ? `What the production said about them (the pictures win where they differ): ${known}` : '',
      'Write one dense paragraph of 90–170 words, plain prose, no lists, no headings, no quotes. Start with their name.'
    ]
      .filter(Boolean)
      .join('\n')
  return [
    `The pictures are the approved reference views of ${kind === 'location' ? 'the place' : 'the object'} "${name}". Write the description an artist could draw it from in every shot without seeing these pictures — exhaustive, literal, only what the pictures show.`,
    kind === 'location'
      ? 'Cover: inside or outside; the overall layout and size; the main structures and where they stand; materials, colours and surfaces; landmarks that make it recognisable; the light and the time of day; and what is NOT there (it is empty of people).'
      : 'Cover: what it is and its size; its overall shape and silhouette; every part, its material, colour and markings; which side any one-sided detail is on; how many of it there are when it comes in a set; and what it must not look like.',
    known ? `What the production said about it (the pictures win where they differ): ${known}` : '',
    'Write one dense paragraph of 60–140 words, plain prose, no lists, no headings, no quotes.'
  ]
    .filter(Boolean)
    .join('\n')
}

/** A bible reply cleaned up (no code fences, quotes, "Here is…"). */
export function cleanBible(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*/g, ''))
    .replace(/^\s*(here(?:'s| is)[^:\n]*:|description:)\s*/i, '')
    .replace(/^["“]|["”]$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// ─── Clips ───────────────────────────────────────────────────────────────────

/**
 * The clip's opening words for a video model that reads a director's block (H3): one single continuous take — a
 * "[Shot 1]" tag with timed beats reads as a multi-shot script there, and the model cuts to invented shots.
 */
export const CONTINUOUS_TAKE =
  'ONE SINGLE CONTINUOUS TAKE: this whole clip is one unbroken camera shot that starts exactly on the first frame and stays in this same place with these same people for every frame — NO cuts, NO scene changes, NO new shots, NO close-ups of other things, NO flashes to other images.'

/** The take's beats over its length ("first (0.0–1.2 s), … Then (1.2–2.8 s), … Finally (2.8–4.0 s), …"). */
export function timedBeats(beats: [string, string, string], seconds: number): string {
  const cut = [0, seconds * 0.3, seconds * 0.7, seconds].map((t) => t.toFixed(1))
  const b = beats.map((x) => x.trim().replace(/[.\s]+$/, ''))
  return `HOW THE TAKE UNFOLDS over ${seconds} seconds (one continuous movement, not separate shots): first (${cut[0]}–${cut[1]} s), ${b[0]}. Then (${cut[1]}–${cut[2]} s), ${b[1]}. Finally (${cut[2]}–${cut[3]} s), ${b[2]}.`
}

export const ENDS_ON_LAST =
  'The take ENDS EXACTLY ON THE LAST FRAME given: every movement flows smoothly and continuously from the first frame into that last frame — the same people, the same place, the same art — with natural in-between motion, never a dissolve, cross-fade, morph or jump.'

export const STEADY =
  'Animation: smooth, consistent, deliberate motion; faces, outfits, colours and proportions stay identical to the first frame in every frame; nothing morphs, melts, flickers or changes shape.'
