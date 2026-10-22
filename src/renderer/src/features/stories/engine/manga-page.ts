// A story moment as a manga / manhwa / comic page (`AdventureSettings.imageGen.layout`): the storyboard
// (`page-planner.ts planPage`) decides how many panels and what each shows; the panels are laid out as slanted koma
// (`@shared/manga komaLayout`); each panel gets its own shot (who it frames, its camera in the storyboard's words, the
// moment in it) and its lettering — every line of dialogue and thought word for word, narration captions — with a box
// on the page for each balloon. How the page is drawn (`media.ts planStill`): a model that reads layout boxes from the
// boxes; the image editor filling in the coloured layout; or panel by panel, put together by main
// (`services/comfy/page-jobs.ts`). Pure (no model calls): `node scripts/test-manga.mjs`.
import type { LayoutBox } from '@shared/layout'
import { angleFraming, energyWords, facingView, komaLayout, komaShape, MAX_PANELS, panelEnergy, settlePanels, shotFraming, viewAngle, viewWords, type Koma, type KomaLayout, type PagePanelPlan, type PageStyle, type PanelPerson, type Rect } from '@shared/manga'
import type { Adventure, ShotLine, ShotSubject, StoryShot } from '@shared/types'
import { bubbleBoxes, characterBoxes } from './page-layout'

const X: Record<ShotSubject['position'], number> = { left: 0.26, center: 0.5, right: 0.74 }

/**
 * The page a See makes, if any: the kind the story chose (Pictures → Layout), else — on Auto — a manga page when the
 * story's image style is Manga, a manhwa strip when its look says manhwa / webtoon. `look` = the story's own look
 * words (its style's trigger words, the stills' trigger).
 */
export function pageModeOf(adv: Pick<Adventure, 'settings'>, look: string): PageStyle | undefined {
  const g = adv.settings.imageGen
  const l = g?.layout
  if (l === 'single') return undefined
  if (l === 'manga' || l === 'manhwa' || l === 'comic') return l
  if (/manhwa|manhua|webtoon|manwha/i.test(look)) return 'manhwa'
  if (g?.style === 'manga' || /\bmanga\b/i.test(look)) return 'manga'
  return undefined
}

/** Panels a page of this kind may have: at least enough for its lines (four balloons a panel), at most the story's cap. */
export function panelRange(style: PageStyle, lines: number, cap?: number): { min: number; max: number } {
  const max = Math.max(1, Math.min(MAX_PANELS[style], cap && cap > 0 ? cap : MAX_PANELS[style]))
  return { min: Math.min(max, Math.max(1, Math.ceil(lines / 4))), max }
}

const SHOT_OF: Record<string, string> = { knee: 'cowboy', bust: 'medium close-up' }

/**
 * A page planned without the storyboard (no text model, or its reply was unusable): one panel per two or three lines,
 * the first wide on everyone, then closer on whoever speaks, a reaction close-up after a line that ends on "!" or "?".
 */
export function panelsFromLines(shot: StoryShot, lines: ShotLine[], style: PageStyle, cap?: number): PagePanelPlan[] {
  const { min, max } = panelRange(style, lines.length, cap)
  const want = Math.max(min, Math.min(max, Math.ceil(lines.length / 2.5) + (lines.length ? 1 : 0)))
  const per = Math.max(1, Math.ceil(lines.length / Math.max(1, want - 1)))
  const plans: PagePanelPlan[] = [{ size: want === 1 ? 'splash' : 'large', shot: 'wide', angle: 'eye level', frames: shot.subjects.map((s) => s.name), action: shot.moment, transition: 'establishing', balloons: [] }]
  for (let i = 0; i < lines.length; i += per) {
    const group = lines.slice(i, i + per)
    const speakers = [...new Set(group.filter((l) => l.speaker && l.x !== undefined).map((l) => l.speaker!))]
    const loud = /[!?]["”]?$/.test(group[group.length - 1]?.text ?? '')
    if (plans.length >= want) {
      plans[plans.length - 1].balloons.push(...group.map((_, k) => ({ line: i + k + 1 })))
      continue
    }
    plans.push({ size: speakers.length > 1 ? 'medium' : loud ? 'medium' : 'small', shot: speakers.length === 1 ? (loud ? 'close-up' : 'bust') : 'medium', angle: plans.length % 2 ? 'eye level' : 'over-the-shoulder', frames: speakers.length ? speakers : shot.subjects.map((s) => s.name), transition: speakers.length ? 'subject to subject' : 'reaction', balloons: group.map((_, k) => ({ line: i + k + 1 })) })
  }
  // the wide first panel takes the first lines when there's room for no more panels
  if (plans.length === 1 && lines.length) plans[0].balloons = lines.map((_, k) => ({ line: k + 1 }))
  return plans
}

/** One panel of the page: its place on the page, the storyboard's plan, its own shot and its lettering. */
export interface MangaPanel {
  koma: Koma
  plan: PagePanelPlan
  shot: StoryShot
  lines: ShotLine[]
}

export interface MangaPage {
  style: PageStyle
  layout: KomaLayout
  panels: MangaPanel[]
  /** Every balloon of the page with its box (fractions of the page), in reading order. */
  lines: ShotLine[]
}

/** A panel's shot: the moment's place and light, the people the storyboard framed (each turned, placed and looking as `settlePanels` settled), its camera. */
function panelShot(shot: StoryShot, plan: PagePanelPlan, lines: ShotLine[], i: number): StoryShot {
  const placed = new Map((plan.people ?? []).map((p) => [p.name.toLowerCase(), p]))
  // a close framing shows a face: the moment's whole-body action ("slamming his tankard down") would pull the camera
  // back, so the panel's own action stands in for it
  const close = /close|bust/.test(plan.shot)
  let subjects = shot.subjects
    .filter((s) => placed.has(s.name.toLowerCase()))
    .map((s): ShotSubject => {
      const p = placed.get(s.name.toLowerCase())!
      const own = placed.size === 1 && plan.action ? plan.action : close ? undefined : s.action
      const body = close ? { pose: undefined, motion: undefined, hands: undefined, holding: undefined, poseTags: undefined } : {}
      return { ...s, ...body, action: own, position: p.side, ...viewAngle(p.view), ...(p.gaze ? { gaze: p.gaze } : {}) }
    })
  // nobody framed by name but someone in it speaks: them
  if (!subjects.length && !/insert/.test(plan.shot)) {
    const speaking = new Set(lines.filter((l) => l.speaker && l.kind !== 'narration').map((l) => l.speaker!.toLowerCase()))
    subjects = shot.subjects.filter((s) => speaking.has(s.name.toLowerCase()))
  }
  // the storyboard's faces: on the one person framed, else said in the panel's words
  if (plan.expression && subjects.length === 1) subjects = [{ ...subjects[0], expression: plan.expression }]
  const view: StoryShot['camera']['view'] = /pov/.test(plan.angle) ? 'pov' : /over-the-shoulder/.test(plan.angle) ? 'over-the-shoulder' : 'third-person'
  const spot = new Map(subjects.map((s) => [s.name.toLowerCase(), X[s.position]]))
  return {
    ...shot,
    change: i === 0 ? shot.change : 'same',
    continuous: i > 0 || shot.continuous,
    camera: { ...shot.camera, shot: SHOT_OF[plan.shot] ?? plan.shot, angle: /pov|over-the-shoulder/.test(plan.angle) ? 'eye level' : plan.angle, ...(plan.lens ? { lens: plan.lens } : {}), view, motion: plan.movement || undefined },
    // a close framing or an insert: the storyboard's background, not the whole place (its description pulls the camera back)
    ...(close || /insert/.test(plan.shot) ? { location: { ...shot.location, description: plan.background ?? '' } } : {}),
    subjects,
    moment: plan.action ? (plan.frames.length ? `${plan.frames.join(' and ')}: ${plan.action}` : plan.action) : i === 0 ? shot.moment : undefined,
    momentTags: i === 0 ? shot.momentTags : undefined,
    lines: lines.map((l) => (l.kind === 'narration' ? l : { ...l, x: l.speaker ? spot.get(l.speaker.toLowerCase()) : undefined })),
    // each panel's prompt is built from its own plan
    prompt: undefined
  }
}

/** A caption box at the panel's reading start (top right on a manga page, top left otherwise), sized by its words. */
function captionBox(text: string, inner: Rect, style: PageStyle, below = 0): Rect {
  const chars = [...text].length
  const w = Math.min(inner.w * 0.7, Math.max(inner.w * 0.32, inner.w * (0.3 + Math.min(chars, 90) * 0.005)))
  // about 60 characters a row across a whole page's width
  const rows = Math.min(5, Math.max(1, Math.ceil(chars / Math.max(8, w * 60))))
  const h = Math.min(inner.h * 0.35, 0.016 + rows * 0.018)
  const x = style === 'manga' ? inner.x + inner.w - w : inner.x
  return { x, y: inner.y + below, w, h }
}

/** Where a sound effect goes in its panel: by the action (an insert's middle, else low in the panel), off the balloons. */
function sfxBox(text: string, inner: Rect, plan: PagePanelPlan, taken: Rect[]): Rect {
  // an action panel's sound effect is huge
  const big = panelEnergy(plan) === 'action' ? 1.35 : 1
  const w = Math.min(0.8, (0.16 + [...text].length * 0.045) * big) * inner.w
  const h = Math.min(0.36, Math.max(0.16, (inner.w / Math.max(0.05, inner.h)) * 0.12) * big) * inner.h
  const at = (fx: number, fy: number): Rect => ({ x: inner.x + (inner.w - w) * fx, y: inner.y + (inner.h - h) * fy, w, h })
  const spots = /insert/.test(plan.shot) ? [at(0.5, 0.82), at(0.15, 0.7), at(0.85, 0.7), at(0.5, 0.15)] : [at(0.08, 0.86), at(0.92, 0.86), at(0.08, 0.5), at(0.92, 0.5), at(0.5, 0.92)]
  const hits = (r: Rect): boolean => taken.some((b) => r.x < b.x + b.w && b.x < r.x + r.w && r.y < b.y + b.h && b.y < r.y + r.h)
  return spots.find((r) => !hits(r)) ?? spots[0]
}

const strip = (l: ShotLine & { drawn?: Rect }): ShotLine => {
  const { drawn: _d, ...rest } = l
  return rest
}

/** A drawn box grown (around its centre) to hold its words, inside the panel. */
function fitText(b: Rect, l: ShotLine, inner: Rect): Rect {
  const chars = [...l.text].length
  const minW = Math.min(inner.w * 0.9, (l.kind === 'sfx' ? 0.14 : 0.16 + Math.min(chars, 60) * 0.005) * inner.w)
  const minH = Math.min(inner.h * 0.5, (0.08 + Math.min(4, Math.ceil(chars / 16)) * 0.04) * inner.h)
  const w = Math.max(b.w, minW)
  const h = Math.max(b.h, minH)
  const cx = b.x + b.w / 2
  const cy = b.y + b.h / 2
  return { x: Math.min(inner.x + inner.w - w, Math.max(inner.x, cx - w / 2)), y: Math.min(inner.y + inner.h - h, Math.max(inner.y, cy - h / 2)), w, h }
}

const hit = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** The box where it is, else the nearest spot in the panel that touches none of `taken` (undefined: no room). */
function keepApart(b: Rect, taken: Rect[], inner: Rect): Rect | undefined {
  if (!taken.some((t) => hit(b, t))) return b
  let best: Rect | undefined
  let cost = Infinity
  for (let ry = 0; ry <= 1.0001; ry += 0.1) {
    for (let rx = 0; rx <= 1.0001; rx += 0.1) {
      const c = { x: inner.x + rx * (inner.w - b.w), y: inner.y + ry * (inner.h - b.h), w: b.w, h: b.h }
      if (taken.some((t) => hit(c, t))) continue
      const d = Math.hypot(c.x - b.x, c.y - b.y)
      if (d < cost) [cost, best] = [d, c]
    }
  }
  return best
}

/** Does a panel lean (any edge off the upright)? */
const slanted = (k: Koma): boolean => Math.abs(k.points[0].y - k.points[1].y) > 0.008 || Math.abs(k.points[3].y - k.points[2].y) > 0.008 || Math.abs(k.points[0].x - k.points[3].x) > 0.008 || Math.abs(k.points[1].x - k.points[2].x) > 0.008

/**
 * The page laid out: the panels in reading order, each with its shot, and every balloon with its box on the page —
 * narration captions in the panel's reading corner first, then speech and thought bubbles above their speakers.
 */
export function mangaPage(shot: StoryShot, lines: ShotLine[], given: PagePanelPlan[], style: PageStyle, seed: string): MangaPage {
  // every panel's people turned, placed and looking where they should (the 180° line, eyelines across the cuts)
  const plans = settlePanels(given, shot.subjects.map((s) => ({ name: s.name, side: s.position, view: facingView(s.facing) })))
  const layout = komaLayout(plans.map((p) => p.size), style, seed)
  const panels: MangaPanel[] = []
  const all: ShotLine[] = []
  plans.forEach((plan, i) => {
    const koma = layout.panels[i]
    const inner = koma.inner
    // the storyboard's own box for each balloon, on the page
    const drawn = plan.balloons.map((b) => (b.box ? { x: inner.x + b.box.x * inner.w, y: inner.y + b.box.y * inner.h, w: b.box.w * inner.w, h: b.box.h * inner.h } : undefined))
    const own: (ShotLine & { drawn?: Rect })[] = plan.balloons.map((b, k) =>
      'line' in b ? { ...lines[b.line - 1], ...(b.tone ? { tone: b.tone } : {}), drawn: drawn[k] } : { kind: 'narration' as const, text: b.narration, ...(b.memory ? { tone: 'memory' as const } : {}), drawn: drawn[k] }
    )
    const ps = panelShot(shot, plan, own.filter((l) => l?.text), i)
    const placed: ShotLine[] = []
    const taken: Rect[] = []
    // drawn boxes first: grown to hold their words, kept inside the panel, nudged off ones already placed
    const fits = ps.lines.map((l) => {
      const d = (l as ShotLine & { drawn?: Rect }).drawn
      if (!d) return undefined
      const box = keepApart(fitText(d, l, inner), taken, inner)
      if (box) taken.push(box)
      return box
    })
    let below = 0
    ps.lines.forEach((l, k) => {
      if (l.kind !== 'narration' || !fits[k]) return
      placed.push({ ...strip(l), box: fits[k], panel: inner, planned: true })
    })
    for (const l of ps.lines.filter((x, k) => x.kind === 'narration' && !fits[k])) {
      const box = keepApart(captionBox(l.text, inner, style, below), taken, inner) ?? captionBox(l.text, inner, style, below)
      below += box.h + 0.01
      taken.push(box)
      placed.push({ ...strip(l), box, panel: inner })
    }
    const talk = ps.lines.map((l, k) => ({ l, k })).filter(({ l }) => l.kind !== 'narration')
    // undrawn bubbles below the captions, off the heads of everyone in the panel and the drawn ones
    const free = talk.filter(({ k }) => !fits[k]).map(({ l }) => l)
    const room: Rect = { x: inner.x, y: inner.y + below, w: inner.w, h: Math.max(0.05, inner.h - below) }
    const boxes = bubbleBoxes(free, room, style, ps.subjects.map((s) => X[s.position]), taken)
    // the speaker's place across the page (their tail points there), not across the panel
    let f = 0
    for (const { l, k } of talk) {
      const box = fits[k] ?? boxes[f++]
      placed.push({ ...strip(l), box, panel: inner, ...(fits[k] ? { planned: true } : {}), x: l.x !== undefined ? inner.x + l.x * inner.w : undefined })
    }
    // onomatopoeia where the action is, clear of the balloons
    for (const text of plan.sfx ?? []) placed.push({ kind: 'sfx', text, box: sfxBox(text, inner, plan, placed.flatMap((x) => (x.box ? [x.box] : []))) })
    // reading order inside the panel: captions, then the bubbles as the lines come
    panels.push({ koma, plan, shot: { ...ps, lines: placed }, lines: placed })
    all.push(...placed)
  })
  return { style, layout, panels, lines: all }
}

/** "a white oval speech balloon …" — how a balloon is drawn, for the model that letters it. */
export function balloonWords(l: ShotLine): string {
  if (l.kind === 'sfx') return 'big, bold, jagged hand-drawn Japanese manga sound-effect lettering in katakana, slightly tilted, part of the art — no balloon'
  if (l.kind === 'narration') return l.tone === 'memory' ? 'a dark flashback caption box: white lettering on black, recounting the past' : 'a rectangular narration caption box with a thin black border, black lettering on white'
  if (l.kind === 'thought') return 'a cloud-shaped thought balloon with a trail of small bubbles, italic lettering'
  if (l.tone === 'shout') return `a spiky burst balloon for a shout${l.speaker ? ` pointing at ${l.speaker}` : ''}, bold lettering`
  if (l.tone === 'whisper') return `a speech balloon with a dashed outline for a whisper${l.speaker ? ` pointing at ${l.speaker}` : ''}, small lettering`
  return `a white oval speech balloon with a black outline and a tail${l.speaker && l.x !== undefined ? ` pointing at ${l.speaker}` : ''}, black hand-lettered comic text`
}

/** Who says a balloon, for a prompt: "Kael says", "Mira thinks", "Narration". */
export function balloonLead(l: ShotLine): string {
  if (l.kind === 'sfx') return 'Sound effect'
  if (l.kind === 'narration') return 'Narration'
  const who = l.player ? 'The player' : (l.speaker ?? 'Someone off panel')
  return `${who} ${l.kind === 'thought' ? 'thinks' : l.tone === 'shout' ? 'shouts' : l.tone === 'whisper' ? 'whispers' : 'says'}`
}

/**
 * Who a panel shows, each placed, turned and looking as planned: "Kael on the left, in three-quarter view, face turned
 * toward the right edge of the panel, looking at Mira (leaning over the table, furious)".
 */
export function panelWho(p: MangaPanel): string {
  const subs = p.shot.subjects
  if (!subs.length) return p.plan.shot === 'insert' ? 'A close detail, no faces' : 'Nobody in it'
  const people = new Map((p.plan.people ?? []).map((x) => [x.name, x]))
  const one = (s: ShotSubject): string => {
    const planned: PanelPerson | undefined = people.get(s.name)
    const how = [s.pose, s.expression].filter(Boolean).join(', ')
    const at = subs.length === 1 && s.position === 'center' ? '' : s.position === 'center' ? ' in the middle' : ` on the ${s.position}${subs.length === 1 ? ' third' : ''}`
    const depth = planned?.depth === 'foreground' ? ', in the near foreground' : planned?.depth === 'background' ? ', in the background' : ''
    const view = planned ? `, ${viewWords(planned.view)}` : ''
    const gaze = planned?.gaze && planned.view !== 'back' ? `, looking ${planned.gaze}` : ''
    return `${s.name}${at}${depth}${view}${gaze}${how ? ` (${how})` : ''}`
  }
  return subs.map(one).join('; ')
}

/** The panel's camera as framing an image model follows: shot size, angle (over whose shoulder, at whom), lens. */
export function panelCamera(p: MangaPanel): string {
  const plan = p.plan
  const toward = (plan.people ?? []).filter((x) => x.name !== plan.over).map((x) => x.name)
  const lens = plan.lens ? (/lens/i.test(plan.lens) ? plan.lens : `${plan.lens} lens`) : ''
  return [shotFraming(plan.shot), angleFraming(plan.angle, plan.over, toward.join(' and ') || undefined), lens].filter(Boolean).join('; ')
}

/** The page's place, time and light, said once: "Interior of The Gilded Stag — a smoky tavern…; night, warm firelight". */
export function pageSetting(shot: StoryShot): string {
  const side = shot.setting === 'interior' ? 'Interior of ' : shot.setting === 'exterior' ? 'Outside ' : ''
  const light = [shot.time, shot.lighting, shot.weather].filter(Boolean).join(', ')
  return `${side}${shot.location.name}${shot.location.description ? ` — ${shot.location.description}` : ''}${light ? `; ${light}` : ''}`
}

/** A panel's camera and craft: "close-up — the face fills the panel…; low angle — the camera low…; 85mm lens; rule of thirds; …". */
export function panelCraft(p: MangaPanel, layout?: Pick<KomaLayout, 'width' | 'height' | 'style'>): string {
  const plan = p.plan
  return [
    `${layout ? `${komaShape(p.koma, layout)}: ` : ''}${panelCamera(p)}`,
    plan.composition,
    plan.action,
    plan.expression ? `faces: ${plan.expression}` : '',
    plan.background ? `background: ${plan.background}` : '',
    plan.movement ? `movement: ${plan.movement}` : '',
    plan.effects?.length ? `drawn effects: ${plan.effects.join(', ')}` : '',
    energyWords(panelEnergy(plan), layout?.style ?? 'manga'),
    plan.flashback ? 'a flashback: softer lines, faded tones, a gentle vignette around the edges' : ''
  ]
    .filter(Boolean)
    .join('; ')
}

/** The page's balloons as layout text boxes (a model that reads boxes letters each in its box). */
export function balloonBoxes(page: MangaPage): LayoutBox[] {
  return page.lines.filter((l) => l.box).map((l, i) => ({ id: `line${i + 1}`, kind: 'text', ...l.box!, desc: balloonWords(l), text: l.text.replace(/[,;]\s*$/, '') }))
}

/** The page's boxes for a model that reads them: each panel (its craft), the people in it, every balloon. */
export function pageBoxes(page: MangaPage, words: (p: MangaPanel) => string): LayoutBox[] {
  const boxes: LayoutBox[] = []
  page.panels.forEach((p, i) => {
    boxes.push({ id: `panel${i + 1}`, kind: 'object', ...p.koma.box, desc: `Panel ${i + 1} (${p.koma.where}${slanted(p.koma) ? ', a slanted panel' : ''}) with a thin black border — ${panelCraft(p, page.layout)}. ${words(p)}` })
    const people = new Map((p.plan.people ?? []).map((x) => [x.name, x]))
    for (const c of characterBoxes(p.shot, p.koma.inner)) {
      const s = p.shot.subjects.find((x) => x.name === c.name)
      const planned = people.get(c.name)
      boxes.push({ id: `p${i + 1}-${c.name}`, kind: 'character', ...c.box, desc: [c.name, planned ? viewWords(planned.view) : '', planned?.gaze ? `looking ${planned.gaze}` : '', s?.look, s?.pose, s?.action, s?.expression].filter(Boolean).join(', ') })
    }
  })
  return [...boxes, ...balloonBoxes(page)]
}
