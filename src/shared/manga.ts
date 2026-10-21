// Manga / manhwa / comic pages for story pictures: the page's panels ("koma") as slanted quads in reading order, the
// coloured layout an image editor fills in (one flat colour per panel, black borders, white gutters — the editor is told
// what to draw in "the red panel", "the green panel"…), the vocabulary a storyboard artist plans a page with, and the
// storyboard's reply read back strictly (every line of dialogue in one panel, word for word; narration only in the
// passage's own words). Pure: the story engine plans with it, main draws the layout and puts panel-by-panel pages
// together (`services/comfy/page-jobs.ts`). `node scripts/test-manga.mjs`.

export type PageStyle = 'manga' | 'manhwa' | 'comic'
export type PanelSize = 'splash' | 'large' | 'medium' | 'small'

export interface Pt {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** One panel of a page, in reading order (fractions of the page). */
export interface Koma {
  index: number
  /** Corners clockwise from the top left. */
  points: Pt[]
  /** Bounding box. */
  box: Rect
  /** The largest upright rectangle safely inside (bubbles and captions go in it). */
  inner: Rect
  color: string
  colorName: string
  /** "top right", "middle left"… */
  where: string
  size: PanelSize
}

export interface KomaLayout {
  style: PageStyle
  /** The page's aspect ratio ("2:3"). */
  aspect: string
  /** Pixel size the page is drawn at. */
  width: number
  height: number
  panels: Koma[]
}

/** Flat colours an editor tells apart and a person can name. */
export const KOMA_COLORS: [string, string][] = [
  ['#ff0000', 'red'],
  ['#00ff00', 'green'],
  ['#0000ff', 'blue'],
  ['#ff00ff', 'magenta'],
  ['#ffff00', 'yellow'],
  ['#00ffff', 'cyan'],
  ['#ff8000', 'orange'],
  ['#8000ff', 'purple'],
  ['#006400', 'dark green'],
  ['#000080', 'navy'],
  ['#8b4513', 'brown'],
  ['#ff69b4', 'pink']
]

/** How many panels a page of each kind holds at most. */
export const MAX_PANELS: Record<PageStyle, number> = { manga: 7, comic: 6, manhwa: 5 }

const PAGE: Record<PageStyle, { aspect: string; width: number; height: number }> = {
  manga: { aspect: '2:3', width: 1024, height: 1536 },
  comic: { aspect: '2:3', width: 1024, height: 1536 },
  manhwa: { aspect: '9:16', width: 864, height: 1536 }
}

const WIDTH: Record<PanelSize, number> = { splash: 4, large: 2, medium: 1, small: 0.6 }
const HEIGHT: Record<PanelSize, number> = { splash: 3, large: 1.6, medium: 1, small: 0.8 }

/** A seeded random stream (the same turn gets the same page). */
function rng(seed: string): () => number {
  let h = 1779033703 ^ seed.length
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353)
    h = (h << 13) | (h >>> 19)
  }
  let a = h >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Panels grouped into tiers (rows), in reading order: a splash alone, a large one alone on a busy page, smaller ones share. */
export function tiersFor(sizes: PanelSize[]): number[][] {
  const pack = (cap: number): number[][] => {
    const tiers: number[][] = []
    let cur: number[] = []
    let used = 0
    sizes.forEach((s, i) => {
      const w = WIDTH[s]
      if (cur.length && (used + w > cap || s === 'splash' || sizes[cur[0]] === 'splash')) {
        tiers.push(cur)
        cur = []
        used = 0
      }
      cur.push(i)
      used += w
    })
    if (cur.length) tiers.push(cur)
    return tiers
  }
  // two to four tiers on a full page: more room per tier when the panels are many
  let tiers = pack(2.2)
  if (tiers.length > 4) tiers = pack(3.2)
  if (tiers.length > 4) tiers = pack(5)
  return tiers
}

interface Line {
  /** y = a + b·x (a tier's top or bottom edge) */
  a: number
  b: number
}
interface VLine {
  /** x = c + d·y (a panel's left or right edge) */
  c: number
  d: number
}

const meet = (h: Line, v: VLine): Pt => {
  const x = (v.c + v.d * h.a) / (1 - v.d * h.b)
  return { x, y: h.a + h.b * x }
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

function boxOf(points: Pt[]): Rect {
  const xs = points.map((p) => p.x)
  const ys = points.map((p) => p.y)
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

/** The upright rectangle inside a quad (corners clockwise from the top left), a little in from its edges. */
export function innerRect(points: Pt[]): Rect {
  const [tl, tr, br, bl] = points
  const x0 = Math.max(tl.x, bl.x)
  const x1 = Math.min(tr.x, br.x)
  const y0 = Math.max(tl.y, tr.y)
  const y1 = Math.min(bl.y, br.y)
  const pad = 0.01
  return { x: x0 + pad, y: y0 + pad, w: Math.max(0.02, x1 - x0 - 2 * pad), h: Math.max(0.02, y1 - y0 - 2 * pad) }
}

function whereOf(b: Rect): string {
  const cx = b.x + b.w / 2
  const cy = b.y + b.h / 2
  const v = cy < 0.36 ? 'top' : cy > 0.64 ? 'bottom' : 'middle'
  const h = b.w > 0.7 ? '' : cx < 0.4 ? 'left' : cx > 0.6 ? 'right' : 'centre'
  return h ? `${v} ${h}` : v === 'middle' ? 'middle, across the page' : `${v}, across the page`
}

/**
 * The page's panels in reading order. Manga and comic pages stack tiers whose edges slant (manga more), each tier split
 * into panels whose edges lean too — manga reads each tier right to left; a manhwa strip stacks wide panels with
 * generous space between them. `sizes` = each panel's weight, from the storyboard; `seed` keeps a turn's page the same.
 */
export function komaLayout(sizes: PanelSize[], style: PageStyle, seed = ''): KomaLayout {
  const page = PAGE[style]
  const n = Math.max(1, sizes.length)
  const list = sizes.length ? sizes : (['splash'] as PanelSize[])
  const rand = rng(`${seed}|${style}|${list.join(',')}`)
  const lean = (amount: number): number => (rand() * 2 - 1) * amount
  const M = 0.04
  const quads: { points: Pt[]; size: PanelSize }[] = []
  if (style === 'manhwa') {
    // full-width panels down a strip, wide gaps between beats; an action panel may cut on a slant
    const gap = n > 1 ? Math.min(0.06, 0.24 / (n - 1)) : 0
    const room = 1 - 2 * M - gap * (n - 1)
    const total = list.reduce((s, x) => s + HEIGHT[x], 0)
    let y = M
    const edges: Line[] = [{ a: M, b: 0 }]
    list.forEach((s, i) => {
      y += (HEIGHT[s] / total) * room
      if (i < n - 1) {
        const slant = s === 'large' || list[i + 1] === 'large' ? lean(0.03) : 0
        edges.push({ a: y + gap / 2 - slant / 2, b: slant })
        y += gap
      }
    })
    edges.push({ a: 1 - M, b: 0 })
    for (let i = 0; i < n; i++) {
      const top = i === 0 ? edges[0] : { a: edges[i].a + gap / 2, b: edges[i].b }
      const bottom = i === n - 1 ? edges[n] : { a: edges[i + 1].a - gap / 2, b: edges[i + 1].b }
      const left: VLine = { c: M + 0.02, d: 0 }
      const right: VLine = { c: 1 - M - 0.02, d: 0 }
      quads.push({ points: [meet(top, left), meet(top, right), meet(bottom, right), meet(bottom, left)], size: list[i] })
    }
  } else {
    const tiers = tiersFor(list)
    const gy = 0.022
    const gx = 0.02
    const slantY = style === 'manga' ? 0.045 : 0.015
    const slantX = style === 'manga' ? 0.035 : 0.012
    const heights = tiers.map((t) => Math.max(...t.map((i) => HEIGHT[list[i]])))
    const sum = heights.reduce((s, h) => s + h, 0)
    const room = 1 - 2 * M - gy * (tiers.length - 1)
    // the boundaries between tiers: their middle line, leaning one way or the other
    const mids: Line[] = []
    let y = M
    heights.forEach((h, k) => {
      y += (h / sum) * room
      if (k < tiers.length - 1) {
        const mid = y + gy / 2
        const s = lean(slantY)
        // y at x = 0.5 stays on `mid`: a = mid − s/2, b = s
        mids.push({ a: mid - s / 2, b: s })
        y += gy
      }
    })
    tiers.forEach((tier, k) => {
      const top: Line = k === 0 ? { a: M, b: 0 } : { a: mids[k - 1].a + gy / 2, b: mids[k - 1].b }
      const bottom: Line = k === tiers.length - 1 ? { a: 1 - M, b: 0 } : { a: mids[k].a - gy / 2, b: mids[k].b }
      const yTop = top.a + top.b * 0.5
      const yBottom = bottom.a + bottom.b * 0.5
      const weights = tier.map((i) => WIDTH[list[i]])
      const wsum = weights.reduce((s, w) => s + w, 0)
      const width = 1 - 2 * M - gx * (tier.length - 1)
      // the column boundaries, each leaning a little (x at the tier's top vs its bottom)
      const cols: VLine[] = []
      let x = M
      weights.slice(0, -1).forEach((w) => {
        x += (w / wsum) * width
        const mid = x + gx / 2
        const d = yBottom - yTop > 0 ? lean(slantX) / (yBottom - yTop) : 0
        // x = c + d·y passes through `mid` halfway down the tier
        cols.push({ c: mid - d * ((yTop + yBottom) / 2), d })
        x += gx
      })
      // slots left to right; manga fills them right to left
      const slots = tier.map((_, j) => {
        const left: VLine = j === 0 ? { c: M, d: 0 } : { c: cols[j - 1].c + gx / 2, d: cols[j - 1].d }
        const right: VLine = j === tier.length - 1 ? { c: 1 - M, d: 0 } : { c: cols[j].c - gx / 2, d: cols[j].d }
        return [meet(top, left), meet(top, right), meet(bottom, right), meet(bottom, left)]
      })
      const order = style === 'manga' ? [...slots].reverse() : slots
      tier.forEach((i, j) => quads.push({ points: order[j], size: list[i] }))
    })
  }
  const panels: Koma[] = quads.map((q, index) => {
    const points = q.points.map((p) => ({ x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) }))
    const box = boxOf(points)
    const [color, colorName] = KOMA_COLORS[index % KOMA_COLORS.length]
    return { index, points, box, inner: innerRect(points), color, colorName, where: whereOf(box), size: q.size }
  })
  return { style, ...page, panels }
}

/** The coloured layout as SVG (white page, each panel its flat colour with a black border) — main draws it to a PNG. */
export function komaSvg(layout: KomaLayout, border = 5): string {
  const { width: W, height: H } = layout
  const polys = layout.panels
    .map((k) => `<polygon points="${k.points.map((p) => `${(p.x * W).toFixed(1)},${(p.y * H).toFixed(1)}`).join(' ')}" fill="${k.color}" stroke="#000" stroke-width="${border}" stroke-linejoin="miter"/>`)
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#fff"/>${polys}</svg>`
}

/** Borders alone (the page's ink lines over panels put together one by one). */
export function komaBorders(layout: KomaLayout, border = 5): string {
  const { width: W, height: H } = layout
  const polys = layout.panels.map((k) => `<polygon points="${k.points.map((p) => `${(p.x * W).toFixed(1)},${(p.y * H).toFixed(1)}`).join(' ')}" fill="none" stroke="#000" stroke-width="${border}" stroke-linejoin="miter"/>`).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${polys}</svg>`
}

/** A panel's shape as a mask (white inside) at its bounding box, for putting a render into it. */
export function komaMask(k: Koma, W: number, H: number): { svg: string; left: number; top: number; width: number; height: number } {
  const left = Math.floor(k.box.x * W)
  const top = Math.floor(k.box.y * H)
  const width = Math.max(8, Math.ceil(k.box.w * W))
  const height = Math.max(8, Math.ceil(k.box.h * H))
  const pts = k.points.map((p) => `${(p.x * W - left).toFixed(1)},${(p.y * H - top).toFixed(1)}`).join(' ')
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><polygon points="${pts}" fill="#fff"/></svg>`, left, top, width, height }
}

/** A panel's shape on the page in words ("a tall, narrow panel"), so its framing is composed for it. */
export function komaShape(k: Koma, layout: Pick<KomaLayout, 'width' | 'height'>): string {
  const r = (k.box.w * layout.width) / Math.max(1, k.box.h * layout.height)
  return r > 2.2 ? 'a very wide, short panel' : r > 1.35 ? 'a wide panel' : r < 0.5 ? 'a very tall, narrow panel' : r < 0.78 ? 'a tall panel' : 'a squarish panel'
}

/** A panel's own picture size for rendering it alone: its shape at about a megapixel, sides a multiple of 64. */
export function komaRenderSize(k: Koma, layout: Pick<KomaLayout, 'width' | 'height'>, megapixels = 1): { width: number; height: number; aspect: string } {
  const ar = (k.box.w * layout.width) / Math.max(1, k.box.h * layout.height)
  const total = megapixels * 1024 * 1024
  const r = (v: number): number => Math.max(384, Math.min(2048, Math.round(v / 64) * 64))
  const width = r(Math.sqrt(total * ar))
  const height = r(width / ar)
  const aspects: [string, number][] = [['21:9', 21 / 9], ['16:9', 16 / 9], ['3:2', 1.5], ['4:3', 4 / 3], ['1:1', 1], ['3:4', 0.75], ['2:3', 2 / 3], ['9:16', 9 / 16]]
  const aspect = aspects.reduce((best, a) => (Math.abs(Math.log(a[1] / ar)) < Math.abs(Math.log(best[1] / ar)) ? a : best))[0]
  return { width, height, aspect }
}

// ─── The storyboard artist's vocabulary ──────────────────────────────────────

/** Shot sizes, with the names manga artists use. */
export const MANGA_SHOTS: [string, string][] = [
  ['extreme wide', 'establishing shot (hiki): the whole place, people small in it'],
  ['wide', 'long shot: people head to toe with room around them'],
  ['full', 'full shot (zenshin): one body head to toe filling the panel'],
  ['knee', 'knee shot / cowboy shot: from the knees up'],
  ['medium', 'medium / waist shot: from the waist up'],
  ['bust', 'bust shot: head and shoulders'],
  ['close-up', 'close-up (appu): the face filling the panel'],
  ['extreme close-up', 'extreme close-up (dai-appu): only the eyes, a mouth, a trembling hand'],
  ['insert', 'insert: a detail — an object, a hand, a letter, a weapon']
]

/** Camera angles, with the names manga artists use. */
export const MANGA_ANGLES: [string, string][] = [
  ['eye level', 'straight on, calm and neutral'],
  ['high angle', 'fukan — looking down on them: small, vulnerable, overwhelmed'],
  ['low angle', 'aori — looking up at them: power, menace, heroism'],
  ["bird's-eye", 'straight down from above: maps a place, isolates someone'],
  ["worm's-eye", 'from the ground looking up: towering, monumental'],
  ['dutch angle', 'tilted horizon: unease, chaos, madness'],
  ['over-the-shoulder', 'from behind one person toward the other: a conversation'],
  ['pov', "through the player's own eyes"]
]

/** Ways to frame a panel. */
export const MANGA_COMPOSITION = [
  'rule of thirds (subject on a third, looking into the space)',
  'centred symmetry (confrontation, stillness)',
  'frame within a frame (a doorway, a window, a gap in the crowd)',
  'foreground occlusion (a shoulder, a blade or a railing blurred in front)',
  'silhouette against light',
  'negative space (a small figure in emptiness)',
  'depth staging (foreground, middle ground and background each holding something)',
  'leading lines (a corridor, a road, a sword pointing at the subject)'
]

/** Faces as manga draws them. */
export const MANGA_EXPRESSIONS = [
  'wide eyes with shrunken pupils (shock)',
  'a sweat drop on the temple (awkward, nervous)',
  'blush lines across the cheeks (embarrassed, flustered)',
  'eyes shadowed under the bangs (menace, cold anger)',
  'a cross-popping vein mark (irritation)',
  'sparkling star-filled eyes (admiration, delight)',
  'teary eyes with a trembling mouth (about to cry)',
  'gritted teeth and furrowed brows (fury, effort)',
  'half-lidded smug smirk',
  'deadpan blank stare with dot eyes (comedy)',
  'wavy flustered mouth',
  'a soft closed-eye smile',
  'determined narrowed eyes with a set jaw',
  'hollow pupil-less eyes (despair, trance)'
]

/** Drawn effects (never lettering). */
export const MANGA_EFFECTS = [
  'concentration lines (shuchusen) radiating toward the subject',
  'speed lines (kokasen) streaking behind a moving body',
  'an impact burst / white flash where a blow lands',
  'screentone gradient shading',
  'cross-hatching (kakeami) for shadow and dread',
  'a dark aura of rough strokes',
  'sparkles and flowers in the background (a tender or dreamy beat)',
  'motion blur on the swing of an arm or blade',
  'flying debris and dust',
  'wind lines through hair and clothes',
  'a white-on-black inverted panel for a shock',
  'chibi exaggeration for a comic beat'
]

/** Panel cuts (Scott McCloud's transitions). */
export const MANGA_TRANSITIONS = ['establishing', 'moment to moment', 'action to action', 'subject to subject', 'reverse angle', 'reaction', 'insert', 'aspect to aspect', 'scene to scene']

/** Onomatopoeia in Japanese as manga letters it (giongo = sounds, gitaigo = states and moods), drawn into the art. */
export const MANGA_SFX: [string, string][] = [
  ['ドン / バン / ドンッ', 'don / ban — an impact, a fist on a table, a door slammed, a dramatic entrance'],
  ['ガシャン / バリン', 'gashan / barin — something breaking or shattering'],
  ['バキッ / ドゴッ', 'baki / dogo — a punch or a blow landing'],
  ['シュッ / ヒュン', 'shu / hyun — fast movement, a blade drawn, someone darting past'],
  ['ドゴォォン / ズドーン', 'dogoon / zudoon — an explosion, something huge falling'],
  ['ザーッ', 'zaa — pouring rain'],
  ['ドクン ドクン', 'dokun — a heartbeat, dread or love'],
  ['ゴゴゴゴ', 'gogogo — menace, an overwhelming presence'],
  ['ドドドド', 'dododo — someone advancing unstoppably'],
  ['シーン', 'shiin — dead silence after something shocking'],
  ['ガーン', 'gaan — shock, a crushing realisation'],
  ['ゴクッ / ビクッ', 'goku / biku — nervous swallowing, a startled flinch'],
  ['ギィ / ポタ / コツコツ', 'gii / pota / kotsu — a door creaking, a drip, footsteps'],
  ['ギリッ', 'giri — teeth grinding, rage held back'],
  ['キラッ', 'kira — a glint, a sparkle']
]

const KANA: Record<string, string> = {
  a: 'ア', i: 'イ', u: 'ウ', e: 'エ', o: 'オ',
  ka: 'カ', ki: 'キ', ku: 'ク', ke: 'ケ', ko: 'コ', ga: 'ガ', gi: 'ギ', gu: 'グ', ge: 'ゲ', go: 'ゴ',
  sa: 'サ', shi: 'シ', si: 'シ', su: 'ス', se: 'セ', so: 'ソ', za: 'ザ', ji: 'ジ', zi: 'ジ', zu: 'ズ', ze: 'ゼ', zo: 'ゾ',
  ta: 'タ', chi: 'チ', ti: 'チ', tsu: 'ツ', tu: 'ツ', te: 'テ', to: 'ト', da: 'ダ', di: 'ヂ', du: 'ヅ', de: 'デ', do: 'ド',
  na: 'ナ', ni: 'ニ', nu: 'ヌ', ne: 'ネ', no: 'ノ', ha: 'ハ', hi: 'ヒ', fu: 'フ', hu: 'フ', he: 'ヘ', ho: 'ホ',
  ba: 'バ', bi: 'ビ', bu: 'ブ', be: 'ベ', bo: 'ボ', pa: 'パ', pi: 'ピ', pu: 'プ', pe: 'ペ', po: 'ポ',
  ma: 'マ', mi: 'ミ', mu: 'ム', me: 'メ', mo: 'モ', ya: 'ヤ', yu: 'ユ', yo: 'ヨ',
  ra: 'ラ', ri: 'リ', ru: 'ル', re: 'レ', ro: 'ロ', wa: 'ワ', wo: 'ヲ',
  kya: 'キャ', kyu: 'キュ', kyo: 'キョ', gya: 'ギャ', gyu: 'ギュ', gyo: 'ギョ', sha: 'シャ', shu: 'シュ', sho: 'ショ', she: 'シェ',
  ja: 'ジャ', ju: 'ジュ', jo: 'ジョ', je: 'ジェ', cha: 'チャ', chu: 'チュ', cho: 'チョ', che: 'チェ',
  nya: 'ニャ', nyu: 'ニュ', nyo: 'ニョ', hya: 'ヒャ', hyu: 'ヒュ', hyo: 'ヒョ', bya: 'ビャ', byu: 'ビュ', byo: 'ビョ',
  pya: 'ピャ', pyu: 'ピュ', pyo: 'ピョ', mya: 'ミャ', myu: 'ミュ', myo: 'ミョ', rya: 'リャ', ryu: 'リュ', ryo: 'リョ',
  fa: 'ファ', fi: 'フィ', fe: 'フェ', fo: 'フォ', va: 'ヴァ', vi: 'ヴィ', vu: 'ヴ', ve: 'ヴェ', vo: 'ヴォ'
}

/** English sound words a model may still write, as the Japanese sound manga uses for them. */
const ENGLISH_SFX: [RegExp, string][] = [
  [/^(bam|bang|slam|wham)\b/, 'バン'], [/^(thud|thump|thunk)\b/, 'ドスッ'], [/^(crash|smash|shatter)\b/, 'ガシャン'], [/^(crack|krak|snap)\b/, 'バキッ'],
  [/^(boom|kaboom|blam)\b/, 'ドーン'], [/^(thwack|punch|pow|whack|smack)\b/, 'バキッ'], [/^(swish|whoosh|fwip|swoosh|zip)\b/, 'シュッ'],
  [/^(creak|squeak)\b/, 'ギィ'], [/^(drip|plip)\b/, 'ポタ'], [/^(gulp)\b/, 'ゴクッ'], [/^(ba-?dump|thump-thump|heartbeat)\b/, 'ドクン'],
  [/^(splash|splosh)\b/, 'バシャッ'], [/^(clang|clank|klang)\b/, 'ガキン'], [/^(zap|bzzt)\b/, 'バチッ'], [/^(rumble|grrr*)\b/, 'ゴゴゴ'],
  [/^(tap|step|clack)\b/, 'コツ'], [/^(silence)\b/, 'シーン'], [/^(sparkle|shine|glint|ting)\b/, 'キラッ']
]

function romajiToKatakana(word: string): string | undefined {
  const s = word.toLowerCase().replace(/[^a-z!?~-]/g, '')
  let out = ''
  let last = ''
  for (let i = 0; i < s.length; ) {
    const c = s[i]
    if (c === '!' || c === '?') {
      out += c === '!' ? '！' : '？'
      i++
      continue
    }
    if (c === '-' || c === '~') {
      out += 'ー'
      i++
      continue
    }
    // a drawn-out vowel
    if ('aiueo'.includes(c) && out && last === c) {
      out += 'ー'
      i++
      continue
    }
    // a doubled consonant = a small tsu
    if (i + 1 < s.length && c === s[i + 1] && !'aiueon'.includes(c)) {
      out += 'ッ'
      i++
      continue
    }
    if (c === 'n' && (i + 1 >= s.length || !'aiueoy'.includes(s[i + 1]))) {
      out += 'ン'
      last = ''
      i++
      continue
    }
    const hit = [3, 2, 1].map((n) => s.slice(i, i + n)).find((k) => KANA[k])
    if (!hit) {
      // a clipped ending (DOGOT → ドゴッ)
      if (i === s.length - 1 && 'ktpcs'.includes(c)) {
        out += 'ッ'
        i++
        continue
      }
      return undefined
    }
    out += KANA[hit]
    last = hit[hit.length - 1]
    i += hit.length
  }
  return out || undefined
}

/**
 * A sound effect in Japanese, as manga letters it: kana / kanji kept, romaji written in katakana (ZAAA → ザーー,
 * SHIIN → シーン, DOKUN → ドクン), common English sound words as their Japanese sound (BAM → バン); anything else none.
 */
export function japaneseSfx(raw: string): string | undefined {
  const t = raw.trim().replace(/^["“”'「]+|["“”'」]+$/g, '')
  if (!t) return undefined
  if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(t)) return t.replace(/[a-zA-Z]/g, '').trim() || undefined
  const words = t.toLowerCase().split(/\s+/)
  const out: string[] = []
  for (const w of words) {
    const en = ENGLISH_SFX.find(([re]) => re.test(w))?.[1]
    const ja = en ?? romajiToKatakana(w)
    if (!ja) return undefined
    out.push(ja)
  }
  return out.join(' ')
}

/** What a manhwa / webtoon strip does differently. */
export const MANHWA_CRAFT = 'vertical scroll pacing: full-width panels read top to bottom, generous white space between beats, cinematic wide establishing panels, big emotional close-ups, full colour with soft cel shading and glowing light, soft motion blur instead of hard speed lines'

// ─── The storyboard's reply ──────────────────────────────────────────────────

/** A balloon in a panel: one of the passage's numbered lines, or a narration caption in the passage's own words. */
export type PlannedBalloon = ({ line: number; tone?: 'shout' | 'whisper' } | { narration: string; memory?: boolean }) & {
  /** Where the storyboard drew it, as fractions of its panel. */
  box?: Rect
}

/** One panel as the storyboard plans it. */
export interface PagePanelPlan {
  size: PanelSize
  shot: string
  angle: string
  lens?: string
  composition?: string
  /** Who is in the panel, by name (nobody = a place or an object). */
  frames: string[]
  action?: string
  expression?: string
  background?: string
  movement?: string
  effects?: string[]
  transition?: string
  balloons: PlannedBalloon[]
  /** How each person in it is turned, where they stand and where they look (filled in by `settlePanels`). */
  people?: PanelPerson[]
  /** An over-the-shoulder panel: whose shoulder is in the near foreground ('player' = the player's own). */
  over?: string
  /** Onomatopoeia drawn into this panel's art ("BAM!", "ZAAA"). */
  sfx?: string[]
  /** How hard the panel hits: its line work follows (`panelEnergy`, `energyWords`). */
  energy?: PanelEnergy
  /** A memory / the past: drawn as a flashback. */
  flashback?: boolean
}

/** A balloon box the storyboard drew ([x, y, w, h] or { x, y, w, h }, fractions of the panel), kept inside it; none = unusable. */
export function readBox(v: unknown): Rect | undefined {
  const a = Array.isArray(v) ? v : v && typeof v === 'object' ? [(v as Rect).x, (v as Rect).y, (v as Rect).w, (v as Rect).h] : undefined
  if (!a || a.length < 4) return undefined
  let [x, y, w, h] = a.map((n) => Number(n))
  if (![x, y, w, h].every(Number.isFinite)) return undefined
  // percentages / 0–1000 given as numbers above 1
  const scale = Math.max(x, y, w, h) > 100 ? 1000 : Math.max(x, y, w, h) > 1.5 ? 100 : 1
  ;[x, y, w, h] = [x / scale, y / scale, w / scale, h / scale]
  if (w <= 0.02 || h <= 0.02) return undefined
  w = Math.min(1, w)
  h = Math.min(1, h)
  x = Math.min(Math.max(0, x), 1 - w)
  y = Math.min(Math.max(0, y), 1 - h)
  return { x, y, w, h }
}

export type PanelEnergy = 'calm' | 'tense' | 'action'

const ACTION = /speed line|impact|kokasen|motion blur|debris|swing|punch|kick|slash|strike|lunge|leap|crash|explo|slam|charg|dodge|clash|fight|blow|smash|hurl|throw/i
const TENSE = /shadow|menace|glare|vein|gritted|fury|rage|shock|aura|dread|shrunken|tremb|sweat|furious|cold/i

/** A panel's energy: the storyboard's, else read from its effects, sounds, action and faces. */
export function panelEnergy(p: PagePanelPlan): PanelEnergy {
  if (p.energy) return p.energy
  const told = [p.action, p.movement, ...(p.effects ?? []), ...(p.sfx ?? [])].join(' ')
  if (ACTION.test(told) || p.angle === 'dutch angle' || p.angle === "worm's-eye") return 'action'
  if (TENSE.test(`${told} ${p.expression ?? ''}`) || p.angle === 'low angle') return 'tense'
  return 'calm'
}

/** The line work a panel of this energy is drawn with — a fight scene's thick, sweeping ink and exaggerated faces. */
export function energyWords(e: PanelEnergy, style: PageStyle): string {
  const soft = style === 'manhwa'
  if (e === 'action')
    return soft
      ? 'explosive action: bold, sweeping strokes, strong motion blur and smears, dramatic foreshortening and perspective, light streaks, debris, a fierce exaggerated expression'
      : 'extreme action line work: thick, bold, sweeping brush-ink strokes, heavy speed lines and impact lines, dramatic foreshortening and perspective, motion smears, flying debris, a fierce exaggerated expression'
  if (e === 'tense') return soft ? 'tense: sharp contrast, deep shadows, intense eyes' : 'tense line work: heavy, sharp inks, deep black shadows and hatching, stark contrast, an intense exaggerated expression'
  return soft ? 'clean, soft line work' : 'clean, controlled line work with fine detail'
}

/** How a person is turned in a panel, in screen terms: where their face points on the page. */
export type PersonView = 'front' | 'three-quarter left' | 'three-quarter right' | 'profile left' | 'profile right' | 'back'

/** One person in a panel. */
export interface PanelPerson {
  name: string
  view: PersonView
  side: 'left' | 'center' | 'right'
  depth?: 'foreground' | 'middle' | 'background'
  /** Where they look: "at Mira", "down at the cup", "at the reader". */
  gaze?: string
}

/** The ways a person can be turned, for the storyboard (screen terms — left / right = the panel's edges). */
export const PERSON_VIEWS: [PersonView, string][] = [
  ['front', 'facing the reader'],
  ['three-quarter left', 'face turned partly toward the left edge of the panel (both eyes still visible)'],
  ['three-quarter right', 'face turned partly toward the right edge of the panel (both eyes still visible)'],
  ['profile left', 'strict side profile, nose pointing at the left edge (one eye visible)'],
  ['profile right', 'strict side profile, nose pointing at the right edge (one eye visible)'],
  ['back', 'seen from behind, back to the reader']
]

/** A view in words an image model follows. */
export function viewWords(v: PersonView): string {
  return {
    front: 'facing the reader',
    'three-quarter left': 'in three-quarter view, face turned toward the left edge of the panel',
    'three-quarter right': 'in three-quarter view, face turned toward the right edge of the panel',
    'profile left': 'in strict side profile, facing the left edge of the panel',
    'profile right': 'in strict side profile, facing the right edge of the panel',
    back: 'seen from behind, back to the reader, face not visible'
  }[v]
}

/** A view as the story engine's subject fields: the sheet angle whose reference fits, and the screen facing. */
export function viewAngle(v: PersonView): { angle: 'front' | 'three-quarter-left' | 'three-quarter-right' | 'profile-left' | 'profile-right' | 'back'; facing: string } {
  if (v === 'front') return { angle: 'front', facing: 'camera' }
  if (v === 'back') return { angle: 'back', facing: 'away' }
  if (v === 'profile left') return { angle: 'profile-left', facing: 'left' }
  if (v === 'profile right') return { angle: 'profile-right', facing: 'right' }
  return v === 'three-quarter left' ? { angle: 'three-quarter-left', facing: 'three-quarter-left' } : { angle: 'three-quarter-right', facing: 'three-quarter-right' }
}

/** A screen facing (the director's words: camera, away, left, three-quarter-right…) as a view. */
export function facingView(facing: string | undefined): PersonView | undefined {
  return readView(facing)
}

/** Shot sizes as framing an image model follows (where the frame cuts the body). */
export function shotFraming(shot: string): string {
  return (
    {
      'extreme wide': 'extreme wide shot — the whole place, the people tiny in it',
      wide: 'wide shot — everyone head to toe, small, with the place around them',
      full: 'full shot — one whole body head to toe filling the panel’s height',
      knee: 'cowboy shot — framed from mid-thigh up',
      medium: 'medium shot — framed from the waist up',
      bust: 'bust shot — head and shoulders only',
      'close-up': 'close-up — the face fills the panel, cropped at the chin and the top of the hair',
      'extreme close-up': 'extreme close-up — only the eyes (or one small detail) fill the panel',
      insert: 'insert — one object or a hand filling the panel, no faces'
    }[shot] ?? `${shot} shot`
  )
}

/** A camera angle as framing an image model follows; `over` / `toward` name who an over-the-shoulder shot is from / at. */
export function angleFraming(angle: string, over?: string, toward?: string): string {
  const at = toward ? ` at ${toward}` : ''
  if (angle === 'over-the-shoulder') {
    const from = !over || over === 'player' ? 'the player' : over
    return from === 'the player'
      ? `over-the-shoulder shot from behind the player: a dark, out-of-focus shoulder (no face) in the near foreground, looking across${at}`
      : `over-the-shoulder shot from behind ${from}: ${from}’s shoulder and the back of the head large and dark in the near foreground, looking across${at}`
  }
  return (
    {
      'eye level': 'camera at eye level, straight on',
      'high angle': 'high angle — the camera above them, looking down',
      'low angle': 'low angle — the camera low, looking up at them',
      "bird's-eye": 'bird’s-eye view — straight down from overhead: the tops of heads and the floor',
      "worm's-eye": 'worm’s-eye view — from the ground looking steeply up',
      'dutch angle': 'dutch angle — the whole frame tilted, the horizon slanted',
      pov: 'the player’s own point of view — what they see, at most their own hands, never their face'
    }[angle] ?? angle
  )
}

const VIEW_WORDS: [RegExp, PersonView][] = [
  [/back|behind|away|rear/i, 'back'],
  [/(profile|side)\W*(view\W*)?(facing\W*)?left|left\W*profile|facing\W*left\b(?!.*quarter)/i, 'profile left'],
  [/(profile|side)\W*(view\W*)?(facing\W*)?right|right\W*profile|facing\W*right\b(?!.*quarter)/i, 'profile right'],
  [/(three|3\/4|quarter).*left|left.*(three|3\/4|quarter)/i, 'three-quarter left'],
  [/(three|3\/4|quarter).*right|right.*(three|3\/4|quarter)/i, 'three-quarter right'],
  [/front|camera|reader|viewer|straight|toward us|forward/i, 'front'],
  [/\bleft\b/i, 'three-quarter left'],
  [/\bright\b/i, 'three-quarter right']
]
function readView(v: unknown): PersonView | undefined {
  return typeof v === 'string' ? VIEW_WORDS.find(([re]) => re.test(v))?.[1] : undefined
}
const SIDE_X = { left: 0.26, center: 0.5, right: 0.74 } as const
const AWAY = /\baway\b|turn(s|ing|ed)? (his|her|their)? ?back|avert|over (his|her|their) shoulder|walk(s|ing)? off|leav(es|ing)/i

/**
 * Every panel's people settled like a mangaka would: each framed person gets a view, a side and a gaze; people in a
 * panel keep the moment's left-to-right order (the 180° line: whoever stood left stays left); someone alone looks
 * toward where the others are (eyelines match across the cut) with room in front of them; a two-shot faces each other
 * unless the panel turns someone away; an over-the-shoulder panel puts its shoulder in the near foreground from behind.
 * `moment` = the moment's people as they stand ({ name, side, view? } — the director's facing as a view).
 */
export function settlePanels(plans: PagePanelPlan[], moment: { name: string; side: 'left' | 'center' | 'right'; view?: PersonView }[]): PagePanelPlan[] {
  const order = new Map(moment.map((m, i) => [m.name, SIDE_X[m.side] + i * 1e-3]))
  return plans.map((plan) => {
    const given = new Map((plan.people ?? []).map((p) => [p.name, p]))
    const overName = plan.angle === 'over-the-shoulder' && plan.over && plan.over !== 'player' ? plan.over : undefined
    const names = [...new Set([...plan.frames, ...(overName ? [overName] : [])])].filter((n) => order.has(n))
    if (!names.length) return { ...plan, people: [] }
    const sorted = [...names].sort((a, b) => order.get(a)! - order.get(b)!)
    const sides: PanelPerson['side'][] = sorted.length === 1 ? ['center'] : sorted.length === 2 ? ['left', 'right'] : sorted.map((_, i) => (i === 0 ? 'left' : i === sorted.length - 1 ? 'right' : 'center'))
    const turnsAway = AWAY.test(`${plan.action ?? ''} ${(plan.people ?? []).map((p) => p.gaze ?? '').join(' ')}`)
    const people: PanelPerson[] = sorted.map((name, i) => {
      const g = given.get(name)
      const others = sorted.filter((n) => n !== name)
      // where the people they'd look at are: in the panel, else (alone) where they stand in the moment
      const rest = others.length ? others : moment.map((m) => m.name).filter((n) => n !== name)
      const mine = order.get(name)!
      const right = rest.filter((n) => order.get(n)! > mine).length
      const left = rest.filter((n) => order.get(n)! < mine).length
      const toward: 'left' | 'right' | undefined = right > left ? 'right' : left > right ? 'left' : undefined
      let side = sides[i]
      let view = g?.view
      if (name === overName) {
        view = 'back'
        return { name, view, side: side === 'center' ? (toward === 'left' ? 'right' : 'left') : side, depth: 'foreground', gaze: others[0] ? `at ${others[0]}` : g?.gaze }
      }
      // a view pointing away from everyone they'd face, with nothing in the panel turning them away: turned toward them
      const pointsAway = (v: PersonView | undefined): boolean => !!v && !!toward && ((toward === 'right' && /left/.test(v)) || (toward === 'left' && /right/.test(v)))
      if (pointsAway(view) && !turnsAway) view = view!.startsWith('profile') ? (toward === 'right' ? 'profile right' : 'profile left') : toward === 'right' ? 'three-quarter right' : 'three-quarter left'
      if (view === 'back' && !turnsAway && others.length && plan.angle !== 'over-the-shoulder') view = undefined
      // unsaid: three-quarter toward whoever they'd look at (the face stays readable), else straight at the reader
      if (!view) view = toward === 'right' ? 'three-quarter right' : toward === 'left' ? 'three-quarter left' : 'front'
      // alone: looking room — on the third away from where they look (a front-on close-up stays centred)
      if (sorted.length === 1 && view !== 'front' && view !== 'back' && !/extreme close/.test(plan.shot)) side = /right/.test(view) ? 'left' : 'right'
      const gaze = g?.gaze ?? (toward && !others.length && rest.length ? `toward ${rest[0]}, off panel to the ${toward}` : others.length && toward ? `at ${others.find((n) => (toward === 'right' ? order.get(n)! > mine : order.get(n)! < mine)) ?? others[0]}` : undefined)
      return { name, view, side, ...(g?.depth ? { depth: g.depth } : {}), ...(gaze ? { gaze } : {}) }
    })
    return { ...plan, frames: sorted, people }
  })
}

const SHOT_WORDS: [RegExp, string][] = [
  [/extreme\s*close|dai.?appu|ecu|macro/i, 'extreme close-up'],
  [/insert|detail/i, 'insert'],
  [/bust|head.and.shoulders|medium\s*close|mcu/i, 'bust'],
  [/close|appu/i, 'close-up'],
  [/knee|cowboy|american/i, 'knee'],
  [/extreme\s*wide|establishing|hiki|panoram|ews/i, 'extreme wide'],
  [/full|zenshin|head.to.toe/i, 'full'],
  [/wide|long/i, 'wide'],
  [/medium|waist|mid/i, 'medium']
]
const ANGLE_WORDS: [RegExp, string][] = [
  [/worm|ground level/i, "worm's-eye"],
  [/bird|overhead|top.down|aerial/i, "bird's-eye"],
  [/dutch|tilt|canted/i, 'dutch angle'],
  [/over.the.shoulder|ots/i, 'over-the-shoulder'],
  [/\bpov\b|first.person|point of view/i, 'pov'],
  [/low|aori/i, 'low angle'],
  [/high|fukan/i, 'high angle'],
  [/eye|straight|level|neutral/i, 'eye level']
]
const nearest = (words: [RegExp, string][], v: unknown): string | undefined => (typeof v === 'string' ? words.find(([re]) => re.test(v))?.[1] : undefined)
const text = (v: unknown, max = 200): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, max) : undefined)
const SIZES: PanelSize[] = ['splash', 'large', 'medium', 'small']

const words = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[’']/g, "'")
    .split(/[^a-z0-9']+/)
    .filter(Boolean)

/** A narration caption in the passage's own words (most of its words from the passage, short enough to letter). */
export function fromPassage(caption: string, passage: string): boolean {
  const w = words(caption)
  if (!w.length || w.length > 30) return false
  const have = new Set(words(passage))
  return w.filter((x) => have.has(x)).length / w.length >= 0.8
}

/**
 * The storyboard's reply read back: 1..`max` panels; every numbered line (1..`lines`) in exactly one panel and in
 * order (a line left out goes to the panel after the last line placed — never dropped, never twice), narration only
 * in the passage's own words (at most one caption a panel, three a page), a known shot and angle for every panel.
 * Undefined = the reply was unusable.
 */
export function readPagePlan(raw: unknown, o: { lines: number; max: number; passage: string; names: string[] }): PagePanelPlan[] | undefined {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { panels?: unknown }).panels) ? (raw as { panels: unknown[] }).panels : undefined
  if (!list?.length) return undefined
  const known = new Map(o.names.map((n) => [n.toLowerCase(), n]))
  const firstNames = new Map(o.names.map((n) => [n.split(/\s+/)[0].toLowerCase(), n]))
  const out: PagePanelPlan[] = []
  const used = new Set<number>()
  let captions = 0
  for (const p of list.slice(0, o.max)) {
    if (!p || typeof p !== 'object') continue
    const r = p as Record<string, unknown>
    const shot = nearest(SHOT_WORDS, r.shot ?? r.size_of_shot ?? r.shot_size)
    if (!shot) continue
    const angle = nearest(ANGLE_WORDS, r.angle ?? r.camera_angle) ?? 'eye level'
    const size = SIZES.find((s) => s === String(r.size ?? r.panel ?? '').toLowerCase().trim()) ?? 'medium'
    const frames = (Array.isArray(r.frames) ? r.frames : typeof r.frames === 'string' ? r.frames.split(/,| and /) : [])
      .map((x) => String(x).trim().toLowerCase())
      .map((x) => known.get(x) ?? firstNames.get(x.split(/\s+/)[0]))
      .filter((x): x is string => !!x)
    const balloons: PlannedBalloon[] = []
    const raws = Array.isArray(r.balloons) ? r.balloons : Array.isArray(r.lines) ? r.lines : []
    for (const b of raws) {
      const v = typeof b === 'number' ? { line: b } : b && typeof b === 'object' ? (b as Record<string, unknown>) : undefined
      if (!v) continue
      const n = Number(v.line ?? v.n)
      if (Number.isInteger(n) && n >= 1 && n <= o.lines && !used.has(n)) {
        used.add(n)
        const tone = v.tone === 'shout' || v.tone === 'whisper' ? v.tone : undefined
        const box = readBox(v.box ?? v.at)
        balloons.push({ line: n, ...(tone ? { tone } : {}), ...(box ? { box } : {}) })
        continue
      }
      const cap = text(v.narration ?? v.caption, 240)
      if (cap && captions < 3 && !balloons.some((x) => 'narration' in x) && fromPassage(cap, o.passage)) {
        captions++
        const box = readBox(v.box ?? v.at)
        const memory = v.memory === true || /memor|flashback|backstory|past/i.test(String(v.kind ?? v.tone ?? ''))
        balloons.push({ narration: cap, ...(memory ? { memory: true } : {}), ...(box ? { box } : {}) })
      }
    }
    const effects = (Array.isArray(r.effects) ? r.effects : typeof r.effects === 'string' ? r.effects.split(/[;,]/) : []).map((e) => text(e, 80)).filter((e): e is string => !!e).slice(0, 4)
    const nameOf = (x: unknown): string | undefined => {
      const s = String(x ?? '').trim().toLowerCase()
      return known.get(s) ?? firstNames.get(s.split(/\s+/)[0])
    }
    // each person's view, side, depth and gaze ({ name, view, … } or "Kael: profile right")
    const people: PanelPerson[] = []
    for (const v of Array.isArray(r.people) ? r.people : []) {
      const o2 = typeof v === 'string' ? { name: v.split(/[:(—-]/)[0], view: v } : v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
      const name = o2 && nameOf(o2.name)
      const view = o2 && readView(o2.view ?? o2.facing ?? o2.turned)
      if (!name || !view || people.some((p) => p.name === name)) continue
      const side = String(o2.side ?? o2.position ?? '').toLowerCase()
      const depth = String(o2.depth ?? '').toLowerCase()
      people.push({ name, view, side: /left/.test(side) ? 'left' : /right/.test(side) ? 'right' : 'center', ...(/fore|near|front/.test(depth) ? { depth: 'foreground' as const } : /back|far/.test(depth) ? { depth: 'background' as const } : /mid/.test(depth) ? { depth: 'middle' as const } : {}), ...(text(o2.gaze ?? o2.looking, 80) ? { gaze: text(o2.gaze ?? o2.looking, 80) } : {}) })
    }
    // onomatopoeia: short, a few words at most, two a panel, three a page
    const sfxRaw = Array.isArray(r.sfx) ? r.sfx : Array.isArray(r.sound_effects) ? r.sound_effects : Array.isArray(r.onomatopoeia) ? r.onomatopoeia : typeof r.sfx === 'string' ? [r.sfx] : []
    const sfx = [...new Set(sfxRaw.map((x) => text(x && typeof x === 'object' ? (x as Record<string, unknown>).text : x, 24)).filter((x): x is string => !!x && /\p{L}/u.test(x) && x.split(/\s+/).length <= 3).map(japaneseSfx).filter((x): x is string => !!x))].slice(0, 2)
    const sfxRoom = Math.max(0, 3 - out.reduce((n, p) => n + (p.sfx?.length ?? 0), 0))
    const energyRaw = String(r.energy ?? r.intensity ?? '').toLowerCase()
    const energy: PanelEnergy | undefined = /action|fight|explosive|high/.test(energyRaw) ? 'action' : /tense|tension|medium/.test(energyRaw) ? 'tense' : /calm|quiet|low|soft/.test(energyRaw) ? 'calm' : undefined
    const overRaw = text(r.over ?? r.over_shoulder ?? r.shoulder, 40)
    const over = angle === 'over-the-shoulder' && overRaw ? (/player|you\b|reader/i.test(overRaw) ? 'player' : nameOf(overRaw)) : undefined
    for (const p of people) if (!frames.includes(p.name)) frames.push(p.name)
    out.push({
      size,
      shot,
      angle,
      frames: [...new Set(frames)],
      balloons,
      ...(text(r.lens, 40) ? { lens: text(r.lens, 40) } : {}),
      ...(text(r.composition) ? { composition: text(r.composition) } : {}),
      ...(text(r.action) ? { action: text(r.action) } : {}),
      ...(text(r.expression, 120) ? { expression: text(r.expression, 120) } : {}),
      ...(text(r.background, 160) ? { background: text(r.background, 160) } : {}),
      ...(text(r.movement ?? r.motion) ? { movement: text(r.movement ?? r.motion) } : {}),
      ...(effects.length ? { effects } : {}),
      ...(text(r.transition, 60) ? { transition: text(r.transition, 60) } : {}),
      ...(people.length ? { people } : {}),
      ...(over ? { over } : {}),
      ...(sfx.length && sfxRoom ? { sfx: sfx.slice(0, sfxRoom) } : {}),
      ...(energy ? { energy } : {}),
      ...(r.flashback === true || balloons.some((b) => 'narration' in b && b.memory) ? { flashback: true } : {})
    })
  }
  if (!out.length) return undefined
  // Lines the reply left out: after the panel holding the line before them (else the first panel), in order.
  for (let n = 1; n <= o.lines; n++) {
    if (used.has(n)) continue
    let at = 0
    out.forEach((p, i) => {
      if (p.balloons.some((b) => 'line' in b && b.line < n)) at = i
    })
    const list2 = out[at].balloons
    const after = list2.findIndex((b) => 'line' in b && b.line > n)
    list2.splice(after < 0 ? list2.length : after, 0, { line: n })
    used.add(n)
  }
  // A splash only on a page of one or two panels; a page of one is a splash.
  if (out.length === 1) out[0].size = 'splash'
  else if (out.length > 2) for (const p of out) if (p.size === 'splash') p.size = 'large'
  return out
}
