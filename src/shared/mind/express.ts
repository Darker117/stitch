// How its feelings colour its voice. For a voice that performs audio tags (ElevenLabs v3 / v4: "[laughs]", "[soft
// chuckle]", "[voice breaking]", free descriptions in brackets), the felt sense of a spoken reply gets one line on how
// it would sound right now — laughing easily, a catch in the voice, close to tears, nervous, an edge, flat with
// tiredness — so laughs, sighs and tears come from what it feels, not from habit. And how it reacts while someone
// talks (`@shared/voice-react`) reads its mood from here. Pure.

import type { MindState } from './types'
import { liveEmotions } from './affect'
import { sleepiness } from './body'
import { userBond } from './social'
import type { ReactMind } from '../voice-react'

/** Its state for reacting while they talk. */
export function reactMind(s: MindState): ReactMind {
  const bond = userBond(s)
  return { valence: s.affect.valence, arousal: s.affect.arousal, extraversion: s.self.traits.extraversion, closeness: bond?.closeness ?? 0.2 }
}

/** How its voice would sound right now, as a note for a voice that performs tags (or nothing when it's even). */
export function voiceColor(s: MindState, now: number): string | undefined {
  const by = new Map<string, number>()
  for (const { e, now: i } of liveEmotions(s, now, 0.2)) by.set(e.name, Math.max(by.get(e.name) ?? 0, i))
  const v = (...names: string[]): number => Math.max(0, ...names.map((n) => by.get(n) ?? 0))
  const lines: { w: number; text: string }[] = []
  const sad = v('sadness', 'loneliness', 'hurt', 'disappointment', 'grief', 'heartbreak')
  if (sad >= 0.7) lines.push({ w: sad + 0.2, text: 'you are close to tears — your voice may break ([voice breaking], [tearfully]); if it comes, [crying] is real, not a performance' })
  else if (sad >= 0.4) lines.push({ w: sad, text: 'there is a catch in your voice ([quietly], [a little shaky], a [sigh])' })
  const fun = v('amusement')
  const glad = v('joy', 'excitement', 'delight')
  if (fun >= 0.3 || (glad >= 0.5 && s.affect.arousal > 0.5)) lines.push({ w: Math.max(fun, glad), text: `you'd laugh easily right now (${fun > 0.6 || s.affect.arousal > 0.7 ? '[laughs], [laughing]' : '[soft chuckle], [chuckles]'}) when something's funny` })
  if (glad >= 0.5 && s.affect.arousal > 0.65) lines.push({ w: glad * 0.9, text: 'you are lit up — [excited], words tumbling out, [gradually building energy]' })
  const scared = v('anxiety', 'fear', 'dread')
  if (scared >= 0.4) lines.push({ w: scared, text: 'you are uneasy — [nervous], a shaky breath ([exhales shakily]), hesitations…' })
  const angry = v('anger', 'irritation', 'frustration')
  if (angry >= 0.45) lines.push({ w: angry, text: 'there is an edge in your voice ([tense], [clipped])' })
  const warm = v('affection', 'gratitude', 'tenderness')
  if (warm >= 0.45) lines.push({ w: warm * 0.8, text: 'warmth comes through ([warmly], [softly])' })
  const relief = v('relief')
  if (relief >= 0.45) lines.push({ w: relief * 0.8, text: 'you are relieved ([relieved sigh])' })
  const shame = v('embarrassment', 'shame')
  if (shame >= 0.45) lines.push({ w: shame * 0.8, text: 'you are a bit embarrassed ([sheepishly], [awkward laugh])' })
  if (sleepiness(s.body, now, s.clock.tz) > 0.72) lines.push({ w: 0.5, text: 'you are tired — slower, [tired], a [yawns] would not be out of place' })
  if (v('boredom') >= 0.5) lines.push({ w: 0.4, text: 'you are a bit flat ([flatly])' })
  if (!lines.length) return undefined
  const top = lines.sort((a, b) => b.w - a.w).slice(0, 2).map((x) => x.text)
  return `[How your voice would sound right now: ${top.join('; ')}. Show it with audio tags only where the feeling is real — never perform what you don't feel.]`
}
