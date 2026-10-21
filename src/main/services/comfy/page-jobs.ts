// Story pages (`@shared/manga`): the coloured layout an image editor fills in, drawn here when its render is handed
// to a ComfyUI (`komaFile` — `<userData>/render-inputs`, never the library), and pages made panel by panel put together
// once every panel is in, even with the story closed: each panel's render (origin `adventure`, sub `page:<turn>`,
// `params.storyPageCompose`) is cut to its panel's shape, the borders inked over, and the page goes to its turn like
// any still; the panels stay as hidden assets the page holds (`storyPagePanels`). A panel whose render fails is tried
// once more; one that fails again is left white. A page drawn in one render (`params.storyKoma`) is checked against its
// layout (`page-check.ts`): split or moved panels → drawn again once with another seed, then made panel by panel from
// the requests it carries (`storyPageFallback`).
import { app } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OverlayOptions } from 'sharp'
import { komaBorders, komaMask, komaSvg, type KomaLayout } from '@shared/manga'
import type { Asset, GenJob, GenRequest, ID, ShotLine } from '@shared/types'
import { db, onPut } from '../../store'
import { saveBytes } from '../assets'
import { describeRender } from '../describe'
import { komaKept, loadSharp } from './page-check'

/** What every panel render of a page made panel by panel carries. */
export interface PageCompose {
  pageId: string
  index: number
  count: number
  /** The turn the page goes to. */
  actionId: ID
  layout: KomaLayout
  /** Every bubble and caption of the page, with its box on the page — Stitch letters them over it. */
  lines: ShotLine[]
}

const inputs = (): string => join(app.getPath('userData'), 'render-inputs')

/** The page's coloured layout as a PNG an editor takes as its first picture (the same layout = the same file). */
export async function komaFile(layout: KomaLayout): Promise<string> {
  const svg = komaSvg(layout)
  const file = join(inputs(), `koma-${createHash('sha1').update(svg).digest('hex').slice(0, 16)}.png`)
  if (existsSync(file)) return file
  mkdirSync(inputs(), { recursive: true })
  const sharp = await loadSharp()
  writeFileSync(file, await sharp(Buffer.from(svg)).png().toBuffer())
  return file
}

const composeOf = (p: Record<string, unknown> | undefined): PageCompose | undefined => {
  const c = p?.storyPageCompose as PageCompose | undefined
  return c && typeof c.pageId === 'string' && Number.isInteger(c.index) && c.layout?.panels?.length ? c : undefined
}

/** Pages being put together right now (two panels finishing together compose once). */
const composing = new Set<string>()

type Resubmit = (job: GenJob) => void
let resubmit: Resubmit | undefined
/** How a panel is tried again (`jobs.ts` hands its submit over — no import cycle). */
export function setPageResubmit(fn: Resubmit): void {
  resubmit = fn
}

let submitReq: ((req: GenRequest) => void) | undefined
/** How a page's panel-by-panel fallback is queued (`jobs.ts` hands its submit over). */
export function setPageSubmit(fn: (req: GenRequest) => void): void {
  submitReq = fn
}

type Attach = (advId: ID, actionId: ID, assets: Asset[]) => void
let attach: Attach | undefined
let allJobs: () => GenJob[] = () => []
/** How a finished page reaches its turn, and where the queue's jobs are read (`jobs.ts` hands both over). */
export function setPageHooks(o: { attach: Attach; jobs: () => GenJob[] }): void {
  attach = o.attach
  allJobs = o.jobs
}

/** A panel's render is in (its chain's last step): put the page together once every panel is in. */
export function pageJobDone(job: GenJob, assets: Asset[]): void {
  const c = composeOf(job.params)
  const advId = job.origin?.id
  const pic = assets.find((a) => a.kind === 'image')
  if (!c || !advId || !pic) return
  // the panel itself stays out of the library: the page holds it
  db('assets').patch(pic.id, { hidden: true })
  void settle(c.pageId, advId)
}

/**
 * A page drawn in one render is in: kept to its turn when it kept its layout; else drawn again once (another seed),
 * then made panel by panel; a page with neither left goes to its turn as it is.
 */
export async function layoutPageDone(job: GenJob, assets: Asset[]): Promise<void> {
  const advId = job.origin?.id
  const actionId = job.origin?.sub
  if (!advId || !actionId) return
  const layout = job.params.storyKoma as KomaLayout | undefined
  const fallback = Array.isArray(job.params.storyPageFallback) ? (job.params.storyPageFallback as GenRequest[]) : undefined
  // the fallback requests are done with once the page is settled: they don't stay on the library item
  const settled = (list: Asset[]): Asset[] =>
    list.map((a) => {
      if (!a.params || !('storyPageFallback' in a.params)) return a
      const { storyPageFallback: _f, storyKomaTry: _t, ...params } = a.params
      return db('assets').put({ ...a, params })
    })
  const pic = assets.find((a) => a.kind === 'image')
  if (!pic || !layout?.panels?.length) return attach?.(advId, actionId, settled(assets))
  const kept = await komaKept(pic.path, layout).catch(() => ({ ok: true, why: undefined }))
  if (kept.ok) return attach?.(advId, actionId, settled(assets))
  const tries = Number(job.params.storyKomaTry ?? 1)
  const again = tries < 2 && !!resubmit
  const panels = !again && !!fallback?.length && !!submitReq
  console.warn(`[stories] a page came out off its layout — ${kept.why}; ${again ? 'drawing it again' : panels ? 'making it panel by panel' : 'keeping it'}`)
  if (!again && !panels) return attach?.(advId, actionId, settled(assets))
  db('assets').patch(pic.id, { hidden: true })
  if (again) {
    // the chain from its first step, with another seed
    let first = job
    for (let i = 0; i < 4 && first.prev; i++) first = allJobs().find((j) => j.id === first.prev) ?? first
    const seed = Math.floor(Math.random() * 2 ** 31)
    const stamp = (p: Record<string, unknown>): Record<string, unknown> => ({ ...p, seed, storyKomaTry: tries + 1 })
    resubmit!({ ...first, params: stamp(first.params), ...(first.then ? { then: { ...first.then, request: { ...first.then.request, params: { ...first.then.request.params, storyKomaTry: tries + 1 } } } } : {}) })
    return
  }
  // a regenerated page still takes the old one's place when it's made panel by panel
  const replaces = typeof job.params.storyReplaces === 'string' ? job.params.storyReplaces : undefined
  const marked = (r: GenRequest): GenRequest => (replaces ? { ...r, params: { ...r.params, storyReplaces: replaces }, ...(r.then ? { then: { ...r.then, request: marked(r.then.request) } } : {}) } : r)
  for (const r of fallback!) submitReq!(marked(r))
}

// A panel approved (or the take kept) by the window's checks: the page may be complete now.
onPut('assets', (doc) => {
  if (!doc.params?.storyPanelOk) return
  const c = composeOf(doc.params)
  if (c && doc.origin?.type === 'adventure') void settle(c.pageId, doc.origin.id)
})

/** A panel's render failed or was stopped: once more by itself, else the page goes on without it (white). */
export function pageJobChanged(job: GenJob): void {
  if ((job.status !== 'error' && job.status !== 'canceled') || job.next) return
  const c = composeOf(job.params)
  const advId = job.origin?.id
  if (!c || !advId) return
  const tries = Number(job.params.storyPageTry ?? 1)
  if (job.status === 'error' && tries < 2 && resubmit) {
    // the first step of its chain again (a repaint that failed already handed its painting over)
    const first = job.prev ? (allJobs().find((j) => j.id === job.prev) ?? job) : job
    resubmit({ ...first, params: { ...first.params, storyPageTry: tries + 1 } })
    return
  }
  void settle(c.pageId, advId)
}

/**
 * Every panel of the page: its picture, failed for good, or still coming. Checked panels (`storyPanelQa`, the window's
 * `stories/engine/panel-checks.ts`): the approved take (`storyPanelOk`) wins, a turned-down one never counts.
 */
function panelsOf(pageId: string): { c: PageCompose; pics: (Asset | null | undefined)[]; qa: boolean; approved: Set<number> } | undefined {
  let c: PageCompose | undefined
  let qa = false
  const pics: (Asset | null | undefined)[] = []
  const ok = new Map<number, Asset>()
  for (const a of db('assets').list()) {
    const x = composeOf(a.params)
    if (!x || x.pageId !== pageId) continue
    c ??= x
    if (a.params?.storyPanelQa) qa = true
    if (a.params?.storyPanelReject) continue
    if (a.params?.storyPanelOk) {
      const had = ok.get(x.index)
      if (!had || had.createdAt < a.createdAt) ok.set(x.index, a)
    }
    const had = pics[x.index]
    if (!had || had.createdAt < a.createdAt) pics[x.index] = a
  }
  for (const [i, a] of ok) pics[i] = a
  for (const j of allJobs()) {
    const x = composeOf(j.params)
    if (!x || x.pageId !== pageId) continue
    c ??= x
    if (j.params.storyPanelQa) qa = true
    // failed for good: errored on its last try, or stopped
    const final = !j.next && (j.status === 'canceled' || (j.status === 'error' && Number(j.params.storyPageTry ?? 1) >= 2))
    if (final && pics[x.index] === undefined) pics[x.index] = null
  }
  return c ? { c, pics, qa, approved: new Set(ok.keys()) } : undefined
}

/** Checked pages put together anyway this long after every panel was in (the window that checks them went away). */
const CHECK_GRACE = 15 * 60_000
const graceTimers = new Map<string, NodeJS.Timeout>()

async function settle(pageId: string, advId: ID, force = false): Promise<void> {
  if (composing.has(pageId)) return
  // made already (a panel finishing late after a retry)
  if (db('assets').list().some((a) => a.params?.storyPageId === pageId && !a.trashedAt)) return
  const found = panelsOf(pageId)
  if (!found) return
  const { c, pics, qa, approved } = found
  for (let i = 0; i < c.count; i++) if (pics[i] === undefined) return
  if (!pics.some((p) => p)) return
  // checked panels: every one approved first (a failed one has nothing to approve)
  if (qa && !force && pics.some((p, i) => p && !approved.has(i))) {
    if (!graceTimers.has(pageId)) graceTimers.set(pageId, setTimeout(() => {
      graceTimers.delete(pageId)
      void settle(pageId, advId, true)
    }, CHECK_GRACE))
    return
  }
  const timer = graceTimers.get(pageId)
  if (timer) clearTimeout(timer)
  graceTimers.delete(pageId)
  composing.add(pageId)
  try {
    const page = await compose(c, pics)
    const first = pics.find((p): p is Asset => !!p)!
    const keep = Object.fromEntries(Object.entries(first.params ?? {}).filter(([k]) => /^story(TextSig|Location|Place|Setting|Bubbles|Format|PeopleNames|Replaces)$/.test(k)))
    const panels = pics.map((p) => p?.id ?? null)
    const saved = await saveBytes(page, 'image', '.png', {
      name: first.name ?? 'Story page',
      source: 'generated',
      prompt: `A ${c.layout.style} page of ${c.count} panels`,
      params: { ...keep, storyLines: c.lines, storyPage: c.count, storyPageStyle: c.layout.style, storyPageId: pageId, storyPagePanels: panels, storyBubbles: true },
      projectId: first.projectId,
      origin: { type: 'adventure', id: advId, sub: c.actionId },
      characterIds: [...new Set(pics.flatMap((p) => p?.characterIds ?? []))]
    })
    const description = describeRender(saved)
    const asset = description ? db('assets').put({ ...saved, description }) : saved
    attach?.(advId, c.actionId, [asset])
  } catch (err) {
    console.warn(`[stories] couldn’t put page ${pageId} together:`, err instanceof Error ? err.message : err)
  } finally {
    composing.delete(pageId)
  }
}

/** The page: each panel's picture cut to its panel's shape (filling it, cropped toward what matters), the borders inked over. */
export async function compose(c: Pick<PageCompose, 'layout'>, pics: (Pick<Asset, 'path'> | null | undefined)[]): Promise<Buffer> {
  const sharp = await loadSharp()
  const { width: W, height: H } = c.layout
  const layers: OverlayOptions[] = []
  for (const k of c.layout.panels) {
    const pic = pics[k.index]
    if (!pic?.path || !existsSync(pic.path)) continue
    const m = komaMask(k, W, H)
    const cut = await sharp(pic.path)
      .resize(m.width, m.height, { fit: 'cover', position: sharp.strategy.attention })
      .ensureAlpha()
      .composite([{ input: Buffer.from(m.svg), blend: 'dest-in' }])
      .png()
      .toBuffer()
    layers.push({ input: cut, left: m.left, top: m.top })
  }
  layers.push({ input: Buffer.from(komaBorders(c.layout)), left: 0, top: 0 })
  return sharp({ create: { width: W, height: H, channels: 3, background: '#ffffff' } }).composite(layers).png().toBuffer()
}
