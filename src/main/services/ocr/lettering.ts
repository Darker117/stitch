// After a render: what a lettering model drew, read back (`@shared/text-layout`). Story stills whose bubbles the model
// lettered (`params.storyLettering`, each line's `box`): a line read right — in its box or anywhere — becomes `native`
// (Stitch draws nothing over it), a wrong or missing one `fallback` (Stitch's own bubble covers that spot). Other
// renders on a lettering model with text boxes, or quoted words in the prompt: the result goes on the picture
// (`params.lettering` = { summary, checks, at }) for Generate's card, the picture editor and agents. Runs in the
// background, one picture at a time; the reader's models download once (~21 MB) the first time it's needed.
import type { Asset, GenJob, ShotLine } from '@shared/types'
import { normalizeBoxes, type LayoutBox } from '@shared/layout'
import { quotedText, textScore, textSkill, textSummary as textSummaryOf } from '@shared/text-layout'
import { db } from '../../store'
import { checkText } from './index'

/** The boxes a picture asks to be lettered: its story bubbles, else its text boxes, else its prompt's quoted words (anywhere). */
export function letteringOf(a: Asset, recipeId: string | undefined): { boxes: LayoutBox[]; story: boolean } {
  const p = a.params ?? {}
  const lines = Array.isArray(p.storyLines) ? (p.storyLines as ShotLine[]) : []
  if (p.storyLettering && lines.some((l) => l.box)) {
    // sound effects are drawn art (tilted, jagged): too stylised to read back, the model's stand
    return { story: true, boxes: lines.flatMap((l, i) => (l.box && l.kind !== 'sfx' ? [{ id: `line${i}`, kind: 'text' as const, ...l.box, desc: '', text: l.text.replace(/[,;]\s*$/, '') }] : [])) }
  }
  if (textSkill(recipeId) === 'none' && textSkill(typeof p.letteredBy === 'string' ? p.letteredBy : undefined) === 'none') return { story: false, boxes: [] }
  const text = normalizeBoxes(p.boxes).filter((b) => b.kind === 'text' && b.text?.trim())
  if (text.length) return { story: false, boxes: text }
  const words = String(p.userPrompt ?? a.prompt ?? p.prompt ?? '')
  return { story: false, boxes: quotedText(words).map((q, i) => ({ id: `q${i + 1}`, kind: 'text' as const, x: 0, y: 0, w: 1, h: 1, desc: '', text: q.text })) }
}

let chain: Promise<void> = Promise.resolve()

/** Read every finished picture that asked for words, and note how the lettering came out. */
export function checkRenderLettering(job: GenJob, assets: Asset[]): void {
  for (const a of assets) {
    if (a.kind !== 'image') continue
    const { boxes, story } = letteringOf(a, job.recipeId)
    if (!boxes.length) continue
    chain = chain.then(async () => {
      try {
        const r = await checkText({ file: a.path }, boxes)
        const checks = r.checks.map((c) => (c.status === 'moved' && (story || boxes.find((b) => b.id === c.id && b.w >= 0.99)) ? { ...c, status: 'ok' as const } : c))
        const cur = db('assets').get(a.id)
        if (!cur) return
        const params: Record<string, unknown> = { ...cur.params, lettering: { summary: textSummaryOf(checks), checks, at: Date.now() } }
        if (story && Array.isArray(cur.params?.storyLines)) {
          params.storyLines = (cur.params.storyLines as ShotLine[]).map((l, i) => {
            if (l.kind === 'sfx') return { ...l, lettered: 'native' as const }
            const c = checks.find((x) => x.id === `line${i}`)
            if (!c) return l
            // Lettered right — where it really is (a model may letter a line in another bubble). Unclear = lettering
            // like it is there, too stylised to read back: the model's stands.
            if (c.status === 'unclear') return { ...l, lettered: 'native' as const }
            if (c.status === 'ok') return { ...l, lettered: 'native' as const, ...(c.found ? { box: c.found } : {}) }
            // Wrong: Stitch's bubble covers its box when that holds this line misspelled or nothing; when the model
            // lettered other words there, the bubble finds a place of its own instead of covering them.
            const others = !!c.read && textScore(c.want, c.read) < 0.5
            // misspelled in its own balloon: just those words are lettered over, the balloon stays the model's
            if (c.status === 'misspelled' && c.found && !others) return { ...l, lettered: 'fallback' as const, patch: c.found }
            return { ...l, lettered: 'fallback' as const, ...(others ? { box: undefined } : {}) }
          })
        }
        db('assets').put({ ...cur, params })
      } catch (err) {
        console.warn('[ocr] couldn’t check the lettering of', a.name, err instanceof Error ? err.message : err)
      }
    })
  }
}
