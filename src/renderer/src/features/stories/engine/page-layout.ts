// A story moment as one picture laid out like a page (`@shared/layout` boxes): panels in reading order — manga right to
// left, manhwa / webtoon one strip top to bottom, a comic left to right — each panel its own shot, speech / thought
// bubbles as text boxes by their speaker with the story's exact words (the model letters them: MOSS-Image / Ideogram 4
// in their boxes, Qwen Image / Klein from the same boxes put in words), and the people as character boxes where they
// stand, so the same person keeps their place panel to panel. One still with lines on a lettering model is a page of
// one panel. Pure; `media.ts planStill` uses it, `node scripts/test-story-page.mjs`.
import type { LayoutBox } from '@shared/layout'
import type { ShotLine, StoryShot } from '@shared/types'
import type { PanelPlan } from './page-planner'

import type { PageStyle } from '@shared/manga'
export type { PageStyle }

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const MARGIN = 0.03
const GUTTER = 0.025

/** Manga for anime / manga looks, manhwa for webtoon / manhwa ones, else a comic page (the story can say). */
export function pageStyleFor(look: string, chosen?: PageStyle): PageStyle {
  if (chosen) return chosen
  if (/manhwa|manhua|webtoon|manwha/i.test(look)) return 'manhwa'
  if (/manga|anime|illustrious|noob|anima(?![tl])/i.test(look)) return 'manga'
  return 'comic'
}

/** The page's shape: one panel keeps the story's still shape; a webtoon strip is tall; a page is 2:3. */
export function pageAspect(style: PageStyle, panels: number, still: string): string {
  if (panels <= 1) return still
  return style === 'manhwa' ? '9:16' : '2:3'
}

/**
 * Panel rectangles (fractions of the page) in reading order. Manhwa: full-width rows top to bottom. Manga / comic:
 * a wide establishing panel across the top, the rest side by side below it — manga reads the lower row right to left.
 */
export function panelRects(n: number, style: PageStyle): Rect[] {
  if (n <= 1) return [{ x: 0, y: 0, w: 1, h: 1 }]
  const inner = 1 - 2 * MARGIN
  if (style === 'manhwa' || n === 2) {
    const h = (inner - GUTTER * (n - 1)) / n
    return Array.from({ length: n }, (_, i) => ({ x: MARGIN, y: MARGIN + i * (h + GUTTER), w: inner, h }))
  }
  const topH = inner * 0.42
  const top = { x: MARGIN, y: MARGIN, w: inner, h: topH }
  const below = n - 1
  const w = (inner - GUTTER * (below - 1)) / below
  const row = Array.from({ length: below }, (_, i) => ({ x: MARGIN + i * (w + GUTTER), y: MARGIN + topH + GUTTER, w, h: inner - topH - GUTTER }))
  return [top, ...(style === 'manga' ? row.reverse() : row)]
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/**
 * Bubble boxes for a panel's lines, sized by their words: each as near the top of the panel above its speaker as
 * fits, never over another bubble, in reading order (each later line to the reading side or lower), off the other
 * people's heads (`heads` = where they stand across the panel, 0..1). A line nobody in the panel says goes along the
 * top in reading order; the player's own voice (POV) speaks from the bottom edge.
 */
export function bubbleBoxes(lines: ShotLine[], panel: Rect, style: PageStyle, heads: number[] = [], taken: Rect[] = []): Rect[] {
  const out: Rect[] = []
  const rtl = style === 'manga'
  const unseen = lines.filter((l) => l.x === undefined && !l.player)
  lines.forEach((l, i) => {
    const chars = [...l.text].length
    // about 14 characters a row in a bubble a third of the panel wide, at most 4 rows
    const w = clamp((0.18 + Math.min(chars, 60) * 0.0065) * panel.w, 0.16 * panel.w, 0.5 * panel.w)
    const rows = clamp(Math.ceil(chars / 16), 1, 4)
    const h = clamp((0.07 + rows * 0.045) * panel.h, 0.1 * panel.h, 0.32 * panel.h)
    const k = unseen.indexOf(l)
    const t = k < 0 ? 0.5 : (k + 0.5) / unseen.length
    // Where it wants to be, as a share of the panel (its centre).
    const want = l.x !== undefined ? { x: l.x, y: 0.12 } : l.player ? { x: 0.5, y: 0.9 } : { x: rtl ? 1 - t : t, y: 0.14 }
    const gap = 0.02 * Math.min(panel.w, panel.h)
    let best: Rect | undefined
    let cost = Infinity
    for (let ry = 0; ry <= 1.0001; ry += 0.05) {
      for (let rx = 0; rx <= 1.0001; rx += 0.04) {
        const box = { x: panel.x + 0.02 * panel.w + rx * (panel.w * 0.96 - w), y: panel.y + 0.03 * panel.h + ry * (panel.h * 0.94 - h), w, h }
        if ([...taken, ...out].some((o) => o.x < box.x + box.w + gap && box.x < o.x + o.w + gap && o.y < box.y + box.h + gap && box.y < o.y + o.h + gap)) continue
        const cx = (box.x + w / 2 - panel.x) / panel.w
        const cy = (box.y + h / 2 - panel.y) / panel.h
        let c = Math.abs(cx - want.x) * 1.2 + Math.abs(cy - want.y)
        // reading order: a later line never sits before an earlier one on the same row, nor above it
        const prev = out[out.length - 1]
        if (prev) {
          const px = (prev.x + prev.w / 2 - panel.x) / panel.w
          const py = (prev.y + prev.h / 2 - panel.y) / panel.h
          const sameRow = Math.abs(cy - py) < (h / panel.h) * 0.6
          if (sameRow && (rtl ? cx > px : cx < px)) c += 0.6
          if (!sameRow && cy < py) c += 0.6
        }
        // off other people's heads (the top of the frame above where they stand)
        for (const hx of heads) if (hx !== l.x && Math.abs(cx - hx) < 0.13 && cy > 0.14 && cy < 0.5) c += 0.7
        if (c < cost) [cost, best] = [c, box]
      }
    }
    // no room left without touching another bubble: below the last one
    out.push(best ?? { x: panel.x + (panel.w - w) / 2, y: Math.min(panel.y + panel.h - h, (out[out.length - 1]?.y ?? panel.y) + h * 0.6), w, h })
  })
  return out
}

/** How much of the panel a person fills, by the camera. */
function figure(shot: StoryShot['camera']['shot'], n: number): { w: number; h: number } {
  const close = /close|extreme close/.test(shot)
  const medium = /medium|cowboy/.test(shot)
  const h = close ? 0.85 : medium ? 0.78 : 0.62
  const w = clamp((close ? 0.6 : medium ? 0.42 : 0.26) * (n > 2 ? 0.75 : 1), 0.16, 0.7)
  return { w, h }
}

const X = { left: 0.26, center: 0.5, right: 0.74 } as const

/** Character boxes for the people in a panel: where they stand across it, as big as the camera makes them. */
export function characterBoxes(shot: StoryShot, panel: Rect): { name: string; box: Rect }[] {
  const n = shot.subjects.length
  const f = figure(shot.camera.shot, n)
  return shot.subjects.map((s) => {
    const w = f.w * panel.w
    const h = f.h * panel.h
    const cx = clamp(panel.x + X[s.position] * panel.w, panel.x + w / 2, panel.x + panel.w - w / 2)
    return { name: s.name, box: { x: cx - w / 2, y: panel.y + panel.h - h - 0.01 * panel.h, w, h } }
  })
}

export interface PagePanel {
  shot: StoryShot
  lines: ShotLine[]
  /** What the panel shows, in words (its own prompt). */
  desc: string
  /** The storyboard's camera, movement and effects for it (`page-planner.ts`); else the shot's own camera. */
  plan?: PanelPlan
}

/** A panel's camera in words, first thing in its box: "low-angle close-up, 85mm lens". */
export function panelCamera(p: Pick<PagePanel, 'shot' | 'plan'>): string {
  const shot = p.plan?.shot ?? p.shot.camera.shot
  const angle = p.plan?.angle ?? p.shot.camera.angle
  const lens = p.plan?.lens ?? p.shot.camera.lens
  const view = p.shot.camera.view === 'pov' && !p.plan ? 'pov' : p.shot.camera.view === 'over-the-shoulder' && !p.plan ? 'over-the-shoulder' : undefined
  const size = /shot|insert/i.test(shot) ? shot : `${shot} shot`
  const a = !angle || /eye/i.test(angle) ? 'eye-level' : /over-the-shoulder|pov/i.test(angle) ? '' : angle.replace(/ angle$/, '-angle')
  const head = [a, size, /over-the-shoulder/i.test(angle ?? '') || view === 'over-the-shoulder' ? 'over the shoulder' : /pov/i.test(angle ?? '') || view === 'pov' ? "from the player's eyes" : ''].filter(Boolean).join(' ')
  return [head, lens ? (/lens/i.test(lens) ? lens : `${lens} lens`) : ''].filter(Boolean).join(', ')
}

/** How movement is drawn in a still panel, read from what moves (the storyboard's own words win). */
const MARKS: [RegExp, string, string][] = [
  [/\b(run|runs|running|sprint|dash|charg|rush|flee|chas)/i, 'speed lines streaking behind them', 'motion blur trailing behind them'],
  [/\b(jump|leap|lung|dive|fall|tumbl)/i, 'motion lines tracing the leap', 'a soft motion trail through the leap'],
  [/\b(punch|strike|hit|slash|swing|stab|kick|clash|slam|smash|blow)/i, 'an impact burst where the blow lands', 'a bright impact flash where the blow lands'],
  [/\b(spin|whirl|twirl|whip)/i, 'curved motion lines around the turn', 'a curved motion blur around the turn'],
  [/\b(shout|scream|yell|roar|bellow)/i, 'focus lines radiating from the speaker', 'a dramatic glow behind the speaker'],
  [/\b(gasp|shock|startl|stunned|freez)/i, 'focus lines and a stark highlight on the face', 'a sudden light and shadow on the face'],
  [/\b(push.?in|dolly.?in|zoom.?in|move.?in)/i, 'focus lines converging on the subject', 'a slight radial blur toward the subject'],
  [/\b(whip.?pan|pan|track)/i, 'horizontal motion blur across the background', 'horizontal motion blur across the background'],
  [/\b(crane|descend|tilt.?down)/i, 'a steep look down into the scene', 'a steep look down into the scene']
]

/** Movement marks for a panel: what its people and its camera do, as speed lines / blur / bursts (manhwa: softer). */
export function motionMarks(words: string, style: PageStyle): string[] {
  const out: string[] = []
  for (const [re, ink, soft] of MARKS) if (re.test(words)) out.push(style === 'manhwa' ? soft : ink)
  return [...new Set(out)].slice(0, 2)
}

/** What a panel's box says: its camera first, then who and what it frames, then how movement and effects are drawn. */
export function panelDesc(p: PagePanel, i: number, style: PageStyle): string {
  const what = p.plan ? [p.plan.frames, p.plan.action, p.plan.expression].filter(Boolean).join(', ') : ''
  const moving = [p.shot.camera.motion, ...p.shot.subjects.flatMap((s) => [s.action, s.motion, s.pose])].filter(Boolean).join('. ')
  const marks = p.plan?.movement ? [p.plan.movement] : motionMarks(moving, style)
  const effects = p.plan?.effects ?? []
  return [`Comic panel ${i + 1} with a thin black border — ${panelCamera(p)}`, what, p.desc, marks.length ? `Movement: ${marks.join('; ')}` : '', effects.length ? `Drawn effects (no lettering in them): ${effects.join(', ')}` : ''].filter(Boolean).join('. ').replace(/\.\./g, '.')
}

export interface StoryPage {
  boxes: LayoutBox[]
  /** The lines with the box each is lettered in (fractions of the page) — for the check and Stitch's fallback bubbles. */
  lines: ShotLine[]
  panels: Rect[]
  style: PageStyle
}

const STYLE_WORDS: Record<PageStyle, string> = {
  manga: 'a manga page read right to left',
  manhwa: 'a full-colour manhwa / webtoon strip read top to bottom',
  comic: 'a comic book page read left to right'
}

/** How each kind of page is drawn (its conventions, added to the caption; the story's own look decides the rest). */
const STYLE_CRAFT: Record<PageStyle, string> = {
  manga: 'Manga paneling: a different camera in every panel, crisp ink line art, screentone shading, speed lines and focus lines where things move or hit',
  manhwa: 'Webtoon paneling: cinematic panels with generous space between them, soft cel shading, dramatic close-ups for emotion, soft motion blur and glow for movement',
  comic: 'Comic paneling: a different camera in every panel, bold inks, dynamic angles, motion lines and impact bursts'
}

/** The page's caption: what kind of page, how many panels, who is in it (the same people in every panel). */
export function pageCaption(style: PageStyle, panels: PagePanel[], look: string): string {
  // each person once, with how they look where they have no picture (the first look the story gave them)
  const seen = new Map<string, string | undefined>()
  for (const s of panels.flatMap((p) => p.shot.subjects)) if (!seen.has(s.name) || (!seen.get(s.name) && s.look)) seen.set(s.name, s.look)
  const people = [...seen].map(([name, look]) => (look ? `${name} (${look})` : name))
  const kind = panels.length > 1 ? `${STYLE_WORDS[style].replace(/^a /, `A `)} with ${panels.length} panels, thin black borders and white gutters` : 'A single comic panel'
  return [kind, panels.length > 1 ? STYLE_CRAFT[style] : '', look.trim(), people.length ? `The same ${people.length === 1 ? 'character' : 'characters'} throughout: ${people.join(', ')}, each looking exactly the same in every panel.` : '', 'Speech bubbles hold the exact words given, cleanly lettered; no other text, captions or sound-effect words anywhere.'].filter(Boolean).join('. ').replace(/\.\./g, '.')
}

/** Every box of the page: each panel, the people in it, and each line's bubble with its words. */
export function storyPage(panels: PagePanel[], style: PageStyle): StoryPage {
  const rects = panelRects(panels.length, style)
  const boxes: LayoutBox[] = []
  const lines: ShotLine[] = []
  panels.forEach((p, i) => {
    const r = rects[i]
    if (panels.length > 1) boxes.push({ id: `panel${i + 1}`, kind: 'object', ...r, desc: panelDesc(p, i, style) })
    for (const c of characterBoxes(p.shot, r)) {
      const s = p.shot.subjects.find((x) => x.name === c.name)
      boxes.push({ id: `p${i + 1}-${c.name}`, kind: 'character', ...c.box, desc: [c.name, s?.look, s?.pose, s?.action, s?.expression].filter(Boolean).join(', ') })
    }
    const bubbles = bubbleBoxes(p.lines, r, style, p.shot.subjects.map((x) => X[x.position]))
    p.lines.forEach((l, k) => {
      const b = bubbles[k]
      const thought = l.kind === 'thought'
      boxes.push({
        id: `line${lines.length + 1}`,
        kind: 'text',
        ...b,
        desc: `${thought ? 'a white cloud-shaped thought bubble with a trail of small circles' : 'a white oval speech bubble with a black outline and a tail'}${l.speaker && l.x !== undefined ? ` pointing at ${l.speaker}` : ''}, black hand-lettered comic text${thought ? ' in italics' : ''}`,
        text: l.text.replace(/[,;]\s*$/, '')
      })
      lines.push({ ...l, box: b })
    })
  })
  return { boxes, lines, panels: rects, style }
}
