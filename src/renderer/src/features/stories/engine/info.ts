// The INFO box at play time (`@shared/story-text`): the narrator opens every reply with it while the story's switch is
// on (`AdventureSettings.infoPanel`, unset = on). Stitch counts the turn and asks for the box last in the context;
// the narrator keeps the values itself, carrying over the box before (read back to it on the latest passages); the
// reply's box is taken off the passage (`StoryAction.info`) so the story's other systems read only the story.
import type { Adventure, StoryAction } from '@shared/types'
import { infoNote, NO_INFO, splitInfo, turnAt, withInfo } from '@shared/story-text'
import { isAiAction } from './text'

/** The INFO box is on for this story (unset = on). */
export function infoOn(adv: Pick<Adventure, 'settings'> | undefined): boolean {
  return adv?.settings.infoPanel !== false
}

/** The narrator's note for the passage after `history`: the box, with the turn it's for — or none at all. */
export function infoNoteFor(adv: Pick<Adventure, 'settings'>, history: StoryAction[]): string {
  return infoOn(adv) ? infoNote(turnAt(history) + 1, adv.settings.infoFormat) : NO_INFO
}

/** How many of the latest passages carry their box back to the narrator (its last values, and the format kept). */
const READ_BACK = 2

/**
 * The passages as the narrator reads them: the latest ones with the box they opened with (it carries the values over
 * from there) while the box is on; otherwise without any box (an older passage that has one in its words too).
 */
export function narratorHistory(adv: Pick<Adventure, 'settings'>, history: StoryAction[]): StoryAction[] {
  const on = infoOn(adv)
  let back = on ? READ_BACK : 0
  const out = [...history]
  for (let i = out.length - 1; i >= 0; i--) {
    const a = out[i]
    if (!isAiAction(a) || !a.text.trim()) continue
    const { info, prose } = boxOf(a)
    if (back > 0 && info) {
      out[i] = { ...a, text: withInfo(info, prose) }
      back--
    } else if (prose !== a.text) out[i] = { ...a, text: prose }
  }
  return out
}

/** A passage's box and its words: the box kept with it, or (an older passage) one still written into its text. */
export function boxOf(a: Pick<StoryAction, 'info' | 'text'>): { info?: string; prose: string } {
  if (a.info) return { info: a.info, prose: a.text }
  return a.text.includes('```') ? splitInfo(a.text) : { prose: a.text }
}
