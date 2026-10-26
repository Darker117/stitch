// Defaults, presets and factories for scenarios, adventures and story cards.
import { nanoid } from 'nanoid'
import type { AdventureSettings, CreatorField, PlotComponents, SafetyLevel, Scenario, StoryCard, StoryCardGenerator, StoryCardType } from '@shared/types'
import { storySamplingFor, type StorySampling } from '@shared/llm-params'

// ─── The narrator's instructions ─────────────────────────────────────────────

/**
 * Stitch's writing guide: how the narrator writes every story, before the story's own AI instructions (which win
 * where they differ). A story can switch it off (`PlotComponents.writingGuide`).
 */
export const WRITING_GUIDE = `You are the narrator of an interactive story, writing it together with the player. The player decides what their character does and says; you bring their turn to life and write everything else: the world, every other character, and what happens next.

The player's turn
- Begin by playing out what the player wrote. Their spoken words go into the prose as dialogue, in quotes, as they wrote them (quietly fix obvious typos and misspelled names); what they set out to do happens on the page, in full, with how it looks and what it does right away.
- Carry out what their turn says or plainly implies, and nothing more: never give them new lines, choices or feelings of your own, and never decide their next move.
- Then move the scene on, and end where the player would naturally act or answer: a line said to them, something that changes, a choice in front of them. Never ask "What do you do?" and never offer options.

Everyone else
- Other characters are people with their own wants, moods, memories and ways of talking. They notice things, have opinions and act on their own (they tease, interrupt, change the subject, refuse, lie, push back) in ways that fit who they are and what has happened between them and the player.
- Dialogue sounds like real speech: contractions, half-sentences, subtext, everyday words. People don't announce their feelings, explain what both already know, or make speeches.

What people know
- Every character knows only what they have seen, heard or been told in the story, and what they could reasonably work out from it. They can guess, suspect, misread or be wrong.
- Nobody hears the player's thoughts. What the player's character thinks, feels, plans or suspects without saying or showing it — in their own lines or in the narration — is known to them alone; others react only to what they say, do and let show.
- People who weren't there don't know what happened: they learn it only when someone tells them (and then only what they're told), or from what it left behind. Secrets stay secret until they come out in the story. The memory marks who knows a fact ("known to: …"): nobody outside it acts on it.

Prose
- Immersive and cinematic: put the reader in the room. What can be seen and heard, the light and textures, how people look, move and sound, what they wear and carry. Be specific: names, titles, places, objects, numbers.
- Vivid detail and strong, active verbs. Vary the length of your sentences, and let big moments land: a short line after a long one, a sound written out (BOOM—), a beat of silence.
- Show feelings in faces, bodies and voices as well as words; name them when that makes the moment clearer.
- Weave dialogue, action and description together, in the story's genre and the mood of the scene.

Pacing
- Every reply moves the scene with something new: a reaction, a detail, a decision, a complication, a consequence. Answer what the player actually did.
- Play moments out instead of summarising them. When the player's turn skips ahead or plainly lets time pass, move time on and tell what happened in between in a line or two. Never end the scene or settle a conflict on your own.
- Actions have consequences that fit the story's world and who the player's character is.

Continuity
- Keep names, titles and aliases, places, the time of day, what people wear and hold, injuries and who knows what exactly as established.
- Call back to earlier events precisely: what happened, where and when ("at the brunch this morning", "two nights ago on the docks"), so the story feels remembered. The memory sections say what happened before the recent passages: build on them, never retell them.

Never
- Leaning on stock phrases: "a mix of X and Y", "a breath they didn't know they were holding", "the air thick with tension", "couldn't help but", "a testament to", "little did they know", "maybe, just maybe", "time seemed to stand still".
- Repeating yourself: phrases, images, sentence openings or the shape of earlier replies.
- Wrapping up with what the moment means, a moral, or a hint of what's to come.
- Anything that isn't the story: notes, comments to the player, headings, lists of options.`

/** What every story read before the writing guide (stories, templates and presets copied it): recognised and swapped for the guide. */
const LEGACY_DEFAULT = `You are the narrator of an interactive story. The player controls the protagonist; you control the world and everyone in it.
- Be specific, descriptive and creative. Use concrete sensory detail instead of vague summary.
- Never write the player's actions, dialogue, thoughts or decisions. Stop where the player would naturally act next.
- Keep the story moving: introduce complications, consequences, discoveries and characters with their own motives.
- Characters can disagree, refuse, lie or act against the player when it fits who they are.
- Avoid repetition. Do not restate what just happened; build on it.
- Stay consistent with the plot essentials, story cards and everything that has already happened.
- Write only story prose. No headings, notes, options lists or questions to the player.`

/** The narrator's minimum when a story switches the guide off and has no instructions of its own. */
const BARE_NARRATOR = `You are the narrator of an interactive story. The player controls the protagonist; you control the world and everyone in it. Never write the player's actions, dialogue or thoughts.`

/** The guide (older name). */
export const DEFAULT_INSTRUCTIONS = WRITING_GUIDE

/** A story's own AI instructions, without the old default text it may have copied. */
export function ownInstructions(text: string): string {
  const t = text.replace(/\r\n/g, '\n')
  const at = t.indexOf(LEGACY_DEFAULT)
  return (at >= 0 ? t.slice(0, at) + t.slice(at + LEGACY_DEFAULT.length) : t).trim()
}

/** The reply length the story asks for, in words (the response length is in tokens: about ¾ of a word each). */
export function lengthLine(responseLength: number): string {
  const words = Math.max(20, Math.round((responseLength * 0.75) / 10) * 10)
  const shape = words <= 90 ? 'one short paragraph' : words <= 200 ? 'one to three paragraphs' : words <= 450 ? 'a few paragraphs' : 'several paragraphs'
  return `Each reply is about ${words} words (${shape}) and ends on a complete sentence.`
}

/**
 * What the narrator is told before the story's sections: the writing guide (unless the story switched it off) with
 * the reply length, then the story's own AI instructions, which win where they differ. A Tavern card's system prompt
 * places the guide itself with {{original}}.
 */
export function narratorInstructions(plot: Pick<PlotComponents, 'aiInstructions' | 'writingGuide'>, responseLength: number): string {
  const guideOn = plot.writingGuide !== false
  const own = ownInstructions(plot.aiInstructions)
  const guide = `${WRITING_GUIDE}\n- ${lengthLine(responseLength)}`
  if (/\{\{original\}\}/i.test(own)) return own.replace(/\{\{original\}\}/gi, guideOn ? guide : BARE_NARRATOR)
  if (!guideOn) return own || BARE_NARRATOR
  return own ? `${guide}\n\nThis story's own instructions (where they differ from the above, follow these):\n${own}` : guide
}

export interface InstructionPreset {
  id: string
  label: string
  hint: string
  /** Rules on top of the writing guide ('' = the guide alone). */
  text: string
}

export const INSTRUCTION_PRESETS: InstructionPreset[] = [
  { id: 'stitch', label: 'Stitch Default', hint: 'The writing guide on its own', text: '' },
  {
    id: 'hands-off',
    label: 'Your words only',
    hint: "Never plays out your turn — only what the world does with it",
    text: `- Don't play out the player's turn: never write their words, actions or thoughts. Begin with what their action does to the world and the people in it.`
  },
  {
    id: 'cinematic',
    label: 'Cinematic',
    hint: 'Visual, camera-ready scenes — great with See & Animate',
    text: `- Write like a film: establish place, light and movement in each scene so it could be storyboarded.
- Favour visible action and striking images over internal description.`
  },
  {
    id: 'dialogue',
    label: 'Dialogue-driven',
    hint: 'Characters talk a lot, with distinct voices',
    text: `- Let characters speak often, in quoted dialogue with distinct voices, verbal tics and agendas.
- Reveal information through conversation rather than narration.`
  },
  {
    id: 'concise',
    label: 'Fast & punchy',
    hint: 'Short replies, quick pacing',
    text: `- Keep each response short: two to four sentences. Favour momentum over description.`
  },
  {
    id: 'novel',
    label: 'Literary',
    hint: 'Rich prose, slower pacing, strong atmosphere',
    text: `- Write rich, literary prose with rhythm and atmosphere. Let quiet moments breathe.
- Use metaphor sparingly and precisely.`
  }
]

export const SAFETY_TEXT: Record<SafetyLevel, { label: string; description: string; addendum: string }> = {
  safe: {
    label: 'Safe',
    description: 'Family friendly. No graphic violence, sexual content or strong language.',
    addendum: 'Keep all content suitable for all ages: no graphic violence, no sexual content and no strong language. Steer the story away from such material gracefully.'
  },
  moderate: {
    label: 'Moderate',
    description: 'Peril, fights and darker themes, without graphic detail.',
    addendum: 'Violence, danger and darker themes may appear, but keep them non-graphic. No explicit sexual content.'
  },
  mature: {
    label: 'Mature',
    description: 'Darker themes and intense scenes when the story calls for it.',
    addendum: 'The player has opted into mature fiction: darker themes, intense violence and strong language are allowed when the story calls for it. Never include sexual content involving minors.'
  }
}

export function povInstruction(thirdPerson: boolean, playerName: string): string {
  return thirdPerson
    ? `Write in third person past tense. The protagonist is ${playerName || 'the main character'}; refer to them by name, never as "you".`
    : 'Write in second person present tense, addressing the protagonist as "you" (for example: "You push open the door and see…").'
}

// ─── Factories ───────────────────────────────────────────────────────────────

export function emptyPlot(partial?: Partial<PlotComponents>): PlotComponents {
  return {
    aiInstructions: '',
    plotEssentials: '',
    authorsNote: '',
    storySummary: '',
    thirdPerson: false,
    enabled: { storySummary: false, thirdPerson: false },
    ...partial
  }
}

export const DEFAULT_GENERATOR: StoryCardGenerator = {
  speedCreate: false,
  includeSummary: true,
  logInNotes: true,
  aiInstructions: '',
  storyInfo: ''
}

export function newCard(partial?: Partial<StoryCard>): StoryCard {
  const now = Date.now()
  return { id: nanoid(10), type: 'character', name: '', entry: '', triggers: '', notes: '', createdAt: now, updatedAt: now, ...partial }
}

export function newScenario(partial?: Partial<Scenario>): Scenario {
  const now = Date.now()
  return {
    id: nanoid(10),
    title: '',
    description: '',
    tags: [],
    createdAt: now,
    updatedAt: now,
    openingType: 'story',
    opening: '',
    choices: [],
    creatorFields: [],
    plot: emptyPlot(),
    cards: [],
    ...partial
  }
}

export const DEFAULT_CREATOR_FIELDS: Omit<CreatorField, 'id'>[] = [
  { label: 'Class', cardType: 'class' },
  { label: 'Race', cardType: 'race' },
  { label: 'Location', cardType: 'location' },
  { label: 'Faction', cardType: 'faction' }
]

export function defaultCreatorFields(): CreatorField[] {
  return DEFAULT_CREATOR_FIELDS.map((f) => ({ ...f, id: nanoid(8) }))
}

export const DEFAULT_CONTEXT = 8192
/** About 450 words: room to play out the player's turn and move the scene on (it was 200 — one short paragraph). */
export const DEFAULT_RESPONSE = 600

/** `rating` is the legacy content rating of older scenarios; new ones have none (moderate safety). */
export function defaultSettings(rating?: Scenario['contentRating']): AdventureSettings {
  return {
    contextLength: DEFAULT_CONTEXT,
    memoryBank: true,
    autoSummarize: true,
    responseLength: DEFAULT_RESPONSE,
    temperature: 0.9,
    topK: 40,
    topP: 0.95,
    safety: rating === 'everyone' ? 'safe' : rating === 'mature' ? 'mature' : 'moderate',
    rawOutput: false,
    contextWarning: true,
    theme: 'dynamic',
    textStyle: 'print',
    textAnimation: true,
    largeText: false,
    stickyInput: false,
    compactButtons: false,
    autoNarrate: false,
    autoSee: false,
    autoAnimate: false
  }
}

const samplingOf = (s: Pick<AdventureSettings, 'temperature' | 'topP' | 'topK' | 'samplers'>): string =>
  JSON.stringify([s.temperature, s.topP, s.topK, Object.entries(s.samplers ?? {}).filter(([, v]) => v !== undefined).sort()])

/**
 * A story switched to another model: sampling the user left as it was (Stitch's defaults, or the old model's own) follows
 * the new model's recommended sampling (`@shared/llm-params storySamplingFor`), else Stitch's defaults; sampling the
 * user set stays.
 */
export function settingsForModel(s: AdventureSettings, llm: { connectorId: string; model: string }): AdventureSettings {
  const d = defaultSettings()
  const stock: StorySampling = { temperature: d.temperature, topP: d.topP, topK: d.topK }
  const was = storySamplingFor(s.llm?.model)
  const now = samplingOf(s)
  const untouched = now === samplingOf(stock) || (!!was && now === samplingOf(was))
  if (!untouched) return { ...s, llm }
  const next = storySamplingFor(llm.model) ?? stock
  return { ...s, llm, temperature: next.temperature, topP: next.topP, topK: next.topK, samplers: next.samplers }
}

// ─── Labels ──────────────────────────────────────────────────────────────────

export const CARD_TYPES: { value: StoryCardType; label: string; plural: string }[] = [
  { value: 'character', label: 'Character', plural: 'Characters' },
  { value: 'class', label: 'Class', plural: 'Classes' },
  { value: 'race', label: 'Race', plural: 'Races' },
  { value: 'location', label: 'Location', plural: 'Locations' },
  { value: 'faction', label: 'Faction', plural: 'Factions' },
  { value: 'custom', label: 'Custom', plural: 'Custom' }
]

export function cardTypeLabel(card: Pick<StoryCard, 'type' | 'customType'>): string {
  if (card.type === 'custom' && card.customType) return card.customType
  return CARD_TYPES.find((t) => t.value === card.type)?.label ?? card.type
}

export const LIMITS = { opening: 4000, plot: 4000, authorsNote: 400, title: 70, description: 5000, tags: 10, entry: 1000, plotTokens: 1500 }
