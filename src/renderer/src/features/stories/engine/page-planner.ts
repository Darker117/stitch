// A busy moment's page storyboarded by the story model (`page-layout.ts` lays it out): one panel per group of lines,
// each with a camera a manga / manhwa artist would pick — shot size, angle, lens, who or what it frames, what they do
// and how they look, how movement is drawn (speed lines, motion blur, impact bursts, focus lines), other effects and
// the cut from the panel before. One JSON call, a text step of the story's plan; a reply that doesn't fit (wrong
// count, a camera it doesn't know) is repaired or dropped, and the panels fall back to the plan's own shots.
import type { ShotLine, StoryShot } from '@shared/types'
import type { LlmChoice } from '@/lib/llm'
import { completeJson } from './llm'
import type { PageStyle } from './page-layout'

/** One panel as the storyboard plans it (all words, ready for the prompt). */
export interface PanelPlan {
  shot: string
  angle: string
  lens?: string
  /** Who or what the panel frames. */
  frames?: string
  action?: string
  expression?: string
  /** How movement shows in the still: speed lines behind the runner, motion blur on the sweep of the sword… */
  movement?: string
  /** Comic effects: focus lines, impact burst, sweat drop, sparkles, a dark aura, screentone gradient… */
  effects?: string[]
  /** The cut from the panel before: establishing, action to action, subject to subject, reaction, close-up insert… */
  transition?: string
}

/** Shot sizes the storyboard may use (anything else is read to the nearest). */
export const PANEL_SHOTS = ['extreme wide', 'wide', 'full', 'cowboy', 'medium', 'medium close-up', 'close-up', 'extreme close-up', 'insert'] as const
export const PANEL_ANGLES = ["eye level", 'low angle', 'high angle', "bird's-eye", "worm's-eye", 'dutch angle', 'over-the-shoulder', 'pov'] as const

const SHOT_WORDS: [RegExp, (typeof PANEL_SHOTS)[number]][] = [
  [/extreme\s*close|ecu|macro/i, 'extreme close-up'],
  [/insert|detail/i, 'insert'],
  [/medium\s*close|mcu|bust/i, 'medium close-up'],
  [/close/i, 'close-up'],
  [/cowboy|american|knee/i, 'cowboy'],
  [/extreme\s*wide|establishing|ews|panoram/i, 'extreme wide'],
  [/full|long shot|head.to.toe/i, 'full'],
  [/wide|long/i, 'wide'],
  [/medium|waist|mid/i, 'medium']
]
const ANGLE_WORDS: [RegExp, (typeof PANEL_ANGLES)[number]][] = [
  [/worm|ground level|from below the feet/i, "worm's-eye"],
  [/bird|overhead|top.down|aerial/i, "bird's-eye"],
  [/dutch|tilt|canted/i, 'dutch angle'],
  [/over.the.shoulder|ots/i, 'over-the-shoulder'],
  [/\bpov\b|first.person|point of view/i, 'pov'],
  [/low/i, 'low angle'],
  [/high/i, 'high angle'],
  [/eye|straight|level|neutral/i, 'eye level']
]

const nearest = <T extends string>(words: [RegExp, T][], v: unknown): T | undefined => {
  const s = typeof v === 'string' ? v : ''
  return words.find(([re]) => re.test(s))?.[1]
}
const text = (v: unknown, max = 160): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, max) : undefined)

/** The storyboard's reply, repaired: exactly `n` panels or nothing (the plan's own shots are used then). */
export function readPanelPlans(raw: unknown, n: number): PanelPlan[] | undefined {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { panels?: unknown }).panels) ? (raw as { panels: unknown[] }).panels : undefined
  if (!list || list.length < n) return undefined
  const out: PanelPlan[] = []
  for (const p of list.slice(0, n)) {
    if (!p || typeof p !== 'object') return undefined
    const o = p as Record<string, unknown>
    const shot = nearest(SHOT_WORDS, o.shot ?? o.size ?? o.shot_size)
    const angle = nearest(ANGLE_WORDS, o.angle ?? o.camera_angle) ?? 'eye level'
    if (!shot) return undefined
    const effects = (Array.isArray(o.effects) ? o.effects : typeof o.effects === 'string' ? o.effects.split(/[,;]/) : []).map((e) => text(e, 60)).filter((e): e is string => !!e).slice(0, 4)
    out.push({
      shot,
      angle,
      ...(text(o.lens, 40) ? { lens: text(o.lens, 40) } : {}),
      ...(text(o.frames ?? o.subject ?? o.focus) ? { frames: text(o.frames ?? o.subject ?? o.focus) } : {}),
      ...(text(o.action) ? { action: text(o.action) } : {}),
      ...(text(o.expression, 80) ? { expression: text(o.expression, 80) } : {}),
      ...(text(o.movement ?? o.motion) ? { movement: text(o.movement ?? o.motion) } : {}),
      ...(effects.length ? { effects } : {}),
      ...(text(o.transition, 60) ? { transition: text(o.transition, 60) } : {})
    })
  }
  return out
}

const STYLE_HINT: Record<PageStyle, string> = {
  manga: 'a manga page read right to left: dynamic, varied panel shots, speed lines and focus lines for movement and emphasis, impact frames for hits, screentone for mood, close-ups on eyes and hands for emotion',
  manhwa: 'a manhwa / webtoon strip read top to bottom: cinematic, mostly wide and medium panels with big dramatic close-ups for emotion, soft motion blur and glow for movement, generous space between panels',
  comic: 'a comic book page read left to right: bold dynamic angles, motion lines for movement, impact bursts for hits, clear staging'
}

/**
 * The page's panels storyboarded by the story model — `groups` = each panel's lines, `shot` = the moment as planned
 * (place, people and where they stand). Undefined when the model gives nothing usable.
 */
export async function planPanels(o: { passage: string; shot: StoryShot; groups: ShotLine[][]; style: PageStyle; llm: LlmChoice; signal?: AbortSignal }): Promise<PanelPlan[] | undefined> {
  const people = o.shot.subjects.map((s) => `- ${s.name}: ${s.position === 'center' ? 'in the centre' : `on the ${s.position}`}, facing ${s.facing}${s.pose ? `, ${s.pose}` : ''}${s.action ? `, ${s.action}` : ''}`).join('\n')
  const panels = o.groups.map((g, i) => `Panel ${i + 1}: ${g.map((l) => `${l.speaker ?? 'someone unseen'}${l.kind === 'thought' ? ' (thinks)' : ''}: "${l.text}"`).join(' / ') || '(no lines)'}`).join('\n')
  const system = [
    `You are a storyboard artist laying out ${STYLE_HINT[o.style]}.`,
    'Plan each panel like a film director and a manga artist would. For every panel choose:',
    `- shot: ${PANEL_SHOTS.join(' | ')} (insert = a close-up of an object or a hand)`,
    `- angle: ${PANEL_ANGLES.join(' | ')}`,
    '- lens: e.g. "24mm wide", "50mm", "85mm long", "135mm telephoto"',
    '- frames: who or what the panel shows; action: what they are doing in it; expression: their face',
    '- movement: how motion shows in this still frame (speed lines behind someone running, a motion-blurred arm mid-swing, a whip of hair, debris flying) — "" when nothing moves',
    '- effects: up to 4 drawn effects (focus lines, impact burst, sweat drop, sparkles, dark aura, screentone gradient, emotion marks) — drawn only, never words: the speech bubbles are the only text on the page; [] when none',
    '- transition: the cut from the panel before (establishing, action to action, subject to subject, reverse angle, reaction, insert)',
    'Use visual grammar: open on where we are when the place is new, cut closer as emotion rises, reverse angles for an exchange, a reaction shot after a striking line, low angle for power or menace, high angle for vulnerability, dutch angle for unease, an insert for an important object. Vary the shots — never the same shot size and angle twice in a row.',
    'Each panel shows whoever speaks its lines (unless it is an unseen voice). Keep the people, their places and their looks as planned; add nobody.',
    'Reply with JSON only: {"panels": [{"shot": "", "angle": "", "lens": "", "frames": "", "action": "", "expression": "", "movement": "", "effects": [], "transition": ""}]} — exactly one entry per panel.'
  ].join('\n')
  const prompt = [
    `THE MOMENT:\n"""\n${o.passage.slice(0, 2000)}\n"""`,
    `THE PLACE: ${o.shot.location.name}${o.shot.setting ? ` (${o.shot.setting})` : ''} — ${o.shot.location.description}. ${[o.shot.time, o.shot.lighting].filter(Boolean).join(', ')}`,
    people ? `THE PEOPLE (left to right):\n${people}` : 'THE PEOPLE: none in view.',
    `THE PANELS (${o.groups.length}) AND THEIR LINES:\n${panels}`
  ].join('\n\n')
  try {
    const raw = await completeJson({ system, prompt, temperature: 0.5, maxTokens: 900, llm: o.llm, effort: 'off', signal: o.signal })
    const plans = readPanelPlans(raw, o.groups.length)
    if (!plans) console.warn('[stories] the storyboard reply did not fit the page — using the planned shots')
    return plans
  } catch (err) {
    console.warn('[stories] couldn’t storyboard the page:', err instanceof Error ? err.message : err)
    return undefined
  }
}
