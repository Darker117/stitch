// A busy moment's page storyboarded by the story model (`page-layout.ts` lays it out): one panel per group of lines,
// each with a camera a manga / manhwa artist would pick — shot size, angle, lens, who or what it frames, what they do
// and how they look, how movement is drawn (speed lines, motion blur, impact bursts, focus lines), other effects and
// the cut from the panel before. One JSON call, a text step of the story's plan; a reply that doesn't fit (wrong
// count, a camera it doesn't know) is repaired or dropped, and the panels fall back to the plan's own shots.
import { MANGA_ANGLES, MANGA_COMPOSITION, MANGA_EFFECTS, MANGA_EXPRESSIONS, MANGA_SFX, MANGA_SHOTS, MANGA_TRANSITIONS, MANHWA_CRAFT, PERSON_VIEWS, readPagePlan, type PagePanelPlan } from '@shared/manga'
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

// ─── A whole page (story pages: `manga-page.ts`) ─────────────────────────────

const PAGE_HINT: Record<PageStyle, string> = {
  manga: 'a manga page read right to left, tier by tier',
  manhwa: `a manhwa / webtoon strip read top to bottom — ${MANHWA_CRAFT}`,
  comic: 'a comic book page read left to right, tier by tier'
}

/**
 * A whole page storyboarded by the story model like a mangaka would: how many panels the moment needs (within
 * `min`..`max`), each panel's size, shot, angle, lens, composition, who it frames, what they do, their faces, the
 * background, how movement and effects are drawn, the cut from the panel before — and which of the passage's numbered
 * lines each panel letters (every one, in order, word for word), plus narration captions in the passage's own words.
 * Undefined when the reply can't be used (the caller lays the page out from the lines alone).
 */
export async function planPage(o: { passage: string; shot: StoryShot; lines: ShotLine[]; style: PageStyle; min: number; max: number; llm: LlmChoice; color?: 'color' | 'bw'; signal?: AbortSignal }): Promise<PagePanelPlan[] | undefined> {
  const names = o.shot.subjects.map((s) => s.name)
  const people = o.shot.subjects.map((s) => `- ${s.name}${s.look ? ` (${s.look})` : ''}: ${s.position === 'center' ? 'in the centre' : `on the ${s.position}`}, facing ${s.facing}${s.pose ? `, ${s.pose}` : ''}${s.action ? `, ${s.action}` : ''}${s.expression ? `, ${s.expression}` : ''}`).join('\n')
  const lines = o.lines.map((l, i) => `${i + 1}. ${l.player ? 'The player' : (l.speaker ?? 'Someone unseen')}${l.kind === 'thought' ? ' (thinks)' : ''}: "${l.text}"`).join('\n')
  const list = (xs: string[]): string => xs.map((x) => `  · ${x}`).join('\n')
  const system = [
    `You are a professional mangaka storyboarding ${PAGE_HINT[o.style]}, in ${o.color === 'bw' ? 'black and white (ink and screentone — plan light and mood with shadow, screentone and hatching)' : 'full colour (plan light and mood with colour too)'}. Turn one moment of an interactive story into a page of panels (koma).`,
    `Decide how many panels the moment needs — between ${o.min} and ${o.max}: one panel per beat (an establishing view, an action, a line and its reaction, an insert on an important object); a quiet single beat can be one large panel.`,
    'For every panel choose:',
    `- size: splash | large | medium | small (a splash fills the page; large = a key beat or an establishing view; small = a quick reaction or an insert)`,
    `- shot — the panel's framing:\n${list(MANGA_SHOTS.map(([k, v]) => `${k} — ${v}`))}`,
    `- angle:\n${list(MANGA_ANGLES.map(([k, v]) => `${k} — ${v}`))}`,
    '- lens: e.g. "24mm wide", "50mm", "85mm portrait", "135mm telephoto"',
    `- composition, e.g.:\n${list(MANGA_COMPOSITION)}`,
    '- frames: the names of the people in the panel (an insert or an empty place can have none)',
    `- people: for everyone in frames, {"name", "view", "side", "depth", "gaze"} — view is how they are turned, in screen terms (left / right = the panel's edges):\n${list(PERSON_VIEWS.map(([k, v]) => `${k} — ${v}`))}\n  side: left | center | right; depth: foreground | middle | background; gaze: where they look ("at Mira", "down at the cup", "at the reader")`,
    '- over: for an over-the-shoulder panel, whose shoulder is in the near foreground (a name, or "player"); they are seen from behind',
    '- action: what they are doing in this panel, specifically (a hand tightening on a hilt, turning away mid-step)',
    `- expression: their faces in manga terms, e.g.:\n${list(MANGA_EXPRESSIONS)}`,
    '- background: what is behind them (the place in detail, or a mood background: focus lines, screentone, a gradient, white)',
    '- movement: how motion shows in this still frame ("" when nothing moves)',
    `- effects: up to 4 drawn effects, e.g.:\n${list(MANGA_EFFECTS)}`,
    '- energy: calm | tense | action — how hard the panel hits; an action panel (a blow, a lunge, a crash, a chase) is drawn with extreme line work: thick, bold, sweeping strokes, heavy speed and impact lines, dramatic foreshortening, exaggerated faces',
    `- sfx: onomatopoeia in Japanese, written in katakana exactly as a mangaka letters it into the art (giongo for sounds, gitaigo for states and moods) — 0 to 2 a panel, only where the moment makes a sound or carries a strong mood (an impact, something breaking, rain, a heartbeat, menace, a shocked silence), e.g.:\n${list(MANGA_SFX.map(([k, v]) => `${k} (${v})`))}\n  Japanese only (katakana), short; [] on a quiet panel. Never dialogue: spoken words are numbered lines.`,
    `- transition: the cut from the panel before — ${MANGA_TRANSITIONS.join(' | ')}`,
    '- balloons: what is lettered in the panel, in reading order — {"line": n} for one of the numbered lines (add "tone": "shout" or "whisper" when the line is yelled or whispered), or {"narration": "…"} for a caption box in the narrator\'s voice, copied word for word from the moment (at most one a panel, only where it helps: a time or place, a thought the player has that isn\'t in a numbered line, or backstory the moment recounts — a memory, what happened before — then add "memory": true and it is drawn as a flashback caption).',
    '- every balloon also gets "box": [x, y, w, h] — where you draw it, as fractions of its panel (0–1 from the panel\'s top-left corner). Draw it like a letterer: in the open space beside the speaker\'s head on their side of the panel (a thought beside the thinker, an unseen voice from the edge it comes from), never over a face, hands or the main action; the panel\'s first balloon at its reading start (top right on a manga page, top left otherwise), each next one after the one before in reading order; big enough for its words (about 0.25–0.5 of the panel wide, more for a long line; a shout bigger); a caption box tucked into a corner. Balloons in a panel never overlap.',
    '- flashback: true for a panel that shows a memory or the past (drawn softer and faded)',
    'Every numbered line goes in exactly one panel, in order, never reworded: a panel shows whoever speaks its lines (an unseen voice can speak over another shot). At most four balloons a panel.',
    'One panel = one camera and one beat, and its action must be visible in its framing: a close-up or bust shows a face (and at most a hand raised to it) — a hand slamming a mug on the table needs a medium shot or an insert panel of its own; an insert shows only the object or hand, no faces; never describe two moments or two framings in one panel.',
    'Use visual grammar: open on where we are when the place is new, cut closer as emotion rises, reverse angles for an exchange, a reaction shot after a striking line, low angle for power or menace, high angle for vulnerability, a dutch angle for unease, an insert for an important object. Vary the shots — never the same shot size and angle twice in a row.',
    'Be bold and inventive like a professional mangaka — the rules below are for continuity; inside them, surprise: a dramatic angle nobody expects, a big panel for the hit, an extreme close-up on eyes at the turning point, a silent beat before an explosion, a giant sound effect across an impact. Exaggerate faces at emotional peaks (shock, fury, terror, glee) the way manga does. Fights and chases get explosive action panels; quiet talk stays quiet. No two pages alike.',
    'Stage it like a film: keep the 180° line — whoever stands on the left of the moment stays on the left in every panel, so two people talking face each other across the panel (the one on the left turned right, the one on the right turned left); in a close-up of one person, their eyes look toward where the other person is (eyelines match across the cut) with room in front of their face; over-the-shoulder panels alternate shoulders for an exchange. Use profiles for confrontation or a cold beat, three-quarter views to keep faces readable, a back view only when someone turns away or for an over-the-shoulder shoulder.',
    'Keep the people, their places and their looks as given; add nobody. The player is the camera unless they are named among the people.',
    'Reply with JSON only: {"panels": [{"size": "", "shot": "", "angle": "", "lens": "", "composition": "", "frames": [], "people": [{"name": "", "view": "", "side": "", "depth": "", "gaze": ""}], "over": "", "action": "", "expression": "", "background": "", "movement": "", "effects": [], "sfx": [], "energy": "", "flashback": false, "transition": "", "balloons": [{"line": 1, "box": [0.55, 0.04, 0.4, 0.22]}]}]}'
  ].join('\n')
  const prompt = [
    `THE MOMENT:\n"""\n${o.passage.slice(0, 2400)}\n"""`,
    `THE PLACE: ${o.shot.location.name}${o.shot.setting ? ` (${o.shot.setting})` : ''} — ${o.shot.location.description}. ${[o.shot.time, o.shot.lighting, o.shot.weather].filter(Boolean).join(', ')}`,
    people ? `THE PEOPLE (left to right):\n${people}` : 'THE PEOPLE: none in view.',
    lines ? `THE NUMBERED LINES (letter every one, word for word):\n${lines}` : 'THE NUMBERED LINES: none — the page can still carry a narration caption.'
  ].join('\n\n')
  try {
    const raw = await completeJson({ system, prompt, temperature: 0.8, maxTokens: 2600, llm: o.llm, effort: 'off', signal: o.signal })
    const plans = readPagePlan(raw, { lines: o.lines.length, max: o.max, passage: o.passage, names })
    if (!plans) console.warn('[stories] the page storyboard reply was not usable — laying the page out from its lines')
    // too few panels for the lines it has (more than four balloons a panel): not usable either
    if (plans && plans.length < o.min) return undefined
    return plans
  } catch (err) {
    console.warn('[stories] couldn’t storyboard the page:', err instanceof Error ? err.message : err)
    return undefined
  }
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
