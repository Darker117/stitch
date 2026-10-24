// Hugging Face GGUF browser (Models → Text models), LM Studio-style: search GGUF repos or a live
// "staff picks" feed (lmstudio-community plus well-known quantizers), repo details with the model
// card, capabilities (vision / tool use / reasoning), content tags (abliterated, uncensored, coder,
// MoE…), the GGUF files grouped by quantization (split parts summed, vision projectors listed
// apart), a fit estimate per quant against the GPUs the llama.cpp engine can use (this PC's and
// linked PCs') plus system RAM, and downloads through the shared downloads manager — into LM
// Studio's models folder (`<models>/<publisher>/<repo>/`, which the llama.cpp engine scans too) or
// Stitch's own `<userData>/models/llm/<publisher>__<repo>/`. Files already on disk are never
// overwritten. The Hugging Face token (if any) only ever goes to the Hub itself.
import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { freemem, homedir, totalmem } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import type {
  GgufBudget,
  GgufCapabilities,
  GgufContentTag,
  GgufDestination,
  GgufDestinationId,
  GgufDownloadRequest,
  GgufFilePart,
  GgufFit,
  GgufProjector,
  GgufQuant,
  GgufRepoDetail,
  GgufRepoSummary,
  GgufSearchPage,
  GgufSearchQuery,
  GgufSort
} from '@shared/gguf'
import type { DownloadState } from '@shared/types'
import { llamaStrategy } from '@shared/llama'
import { handle } from '../../ipc'
import { getSettings } from '../../settings'
import { listGguf, llamaDevices, llmDir } from '../llama'
import { startHubFile } from './downloads'
import { HF_ORIGIN, hfToken } from './hf'

const UA = 'Stitch (+desktop)'
const GiB = 1024 ** 3
const PAGE = 30

// ─── Hub requests ────────────────────────────────────────────────────────────

function hubHost(u: URL): boolean {
  return u.host === 'huggingface.co' || u.host === 'hf.co' || u.host === new URL(HF_ORIGIN).host
}

/** GET from the Hub, following redirects by hand so the token never leaves huggingface.co. */
async function hubFetch(path: string, accept: string, timeout = 20_000): Promise<Response> {
  let url = `${HF_ORIGIN}${path}`
  const token = hfToken()
  const signal = AbortSignal.timeout(timeout)
  for (let hop = 0; hop < 6; hop++) {
    const u = new URL(url)
    const headers: Record<string, string> = { 'User-Agent': UA, Accept: accept }
    if (token && hubHost(u)) headers.Authorization = `Bearer ${token}`
    const res = await fetch(url, { headers, redirect: 'manual', signal })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      await res.body?.cancel().catch(() => {})
      if (!loc) throw new Error('Hugging Face redirected without a destination.')
      url = new URL(loc, url).toString()
      continue
    }
    return res
  }
  throw new Error('Too many redirects from Hugging Face.')
}

async function hubError(res: Response, what: string): Promise<Error> {
  await res.body?.cancel().catch(() => {})
  if (res.status === 401 || res.status === 403) return new Error(`${what} is private or gated — accept its licence on huggingface.co and add a Hugging Face token (Settings → Models & storage).`)
  if (res.status === 404) return new Error(`Hugging Face has no ${what}.`)
  if (res.status === 429) return new Error('Hugging Face is rate-limiting requests. Try again in a minute (a Hugging Face token raises the limit).')
  return new Error(`Hugging Face answered ${res.status}.`)
}

async function hubJson<T>(path: string, what: string): Promise<{ data: T; link: string | null }> {
  const res = await hubFetch(path, 'application/json')
  if (!res.ok) throw await hubError(res, what)
  return { data: (await res.json()) as T, link: res.headers.get('link') }
}

const cache = new Map<string, { at: number; value: unknown }>()

async function cached<T>(key: string, ttl: number, load: () => Promise<T>, refresh = false): Promise<T> {
  const hit = cache.get(key)
  if (!refresh && hit && Date.now() - hit.at < ttl) return hit.value as T
  const value = await load()
  cache.set(key, { at: Date.now(), value })
  if (cache.size > 400) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 100)
    for (const [k] of oldest) cache.delete(k)
  }
  return value
}

function cleanRepo(raw: string): string {
  const repo = String(raw ?? '')
    .trim()
    .replace(/^https?:\/\/(www\.)?(huggingface\.co|hf\.co)\//, '')
    .replace(/\/(tree|blob|resolve)\/.*$/, '')
    .replace(/\/+$/, '')
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.split('/').some((s) => s === '.' || s === '..')) throw new Error('Not a Hugging Face repo id (owner/name).')
  return repo
}

const encRepo = (repo: string): string => repo.split('/').map(encodeURIComponent).join('/')

// ─── Raw API shapes ──────────────────────────────────────────────────────────

interface RawSibling {
  rfilename: string
  size?: number
  lfs?: { sha256?: string; size?: number }
}

interface RawModel {
  id: string
  author?: string
  downloads?: number
  likes?: number
  trendingScore?: number
  lastModified?: string
  createdAt?: string
  tags?: string[]
  pipeline_tag?: string
  private?: boolean
  disabled?: boolean
  gated?: boolean | string
  sha?: string
  cardData?: { base_model?: string | string[]; license?: string; license_name?: string; pipeline_tag?: string; tags?: string[] }
  gguf?: { total?: number; architecture?: string; context_length?: number; chat_template?: string }
  siblings?: RawSibling[]
}

const EXPAND = ['author', 'downloads', 'likes', 'lastModified', 'createdAt', 'trendingScore', 'tags', 'pipeline_tag', 'cardData', 'gated', 'gguf', 'siblings']

// ─── Classification ──────────────────────────────────────────────────────────

const NON_TEXT_PIPELINES = new Set([
  'text-to-image',
  'image-to-image',
  'text-to-video',
  'image-to-video',
  'image-text-to-video',
  'video-to-video',
  'text-to-speech',
  'text-to-audio',
  'audio-to-audio',
  'automatic-speech-recognition',
  'voice-activity-detection',
  'audio-classification',
  'image-classification',
  'object-detection',
  'image-segmentation',
  'depth-estimation',
  'unconditional-image-generation',
  'mask-generation',
  'image-to-3d',
  'text-to-3d',
  'zero-shot-image-classification',
  'keypoint-detection',
  'video-classification'
])
const VISION_PIPELINES = new Set(['image-text-to-text', 'any-to-any', 'visual-question-answering', 'video-text-to-text'])
const EMBED_PIPELINES = new Set(['feature-extraction', 'sentence-similarity', 'text-ranking'])
/** GGUF architectures of diffusion / audio models (ComfyUI-GGUF and friends) — not for llama.cpp chat. */
const NON_TEXT_ARCH = /^(flux|sd\d?|sdxl|sd3|qwen_?image|wan|hunyuan|hyvid|ltxv?|chroma|aura|lumina|hidream|cosmos|mochi|kandinsky|pixart|omnigen|cogvideo|z_?image|unet|vae|t5(encoder)?|umt5|sortformer|whisper|bark|kokoro|outetts|wavtokenizer|lens)/i
const NON_TEXT_NAME = /text[-_]?encoder|(^|[-_.])(umt5|t5xxl|vae|flux|sdxl|sd3(\.5)?|wan2(\.\d)?|hunyuan(video)?|ltx(v|-video)?|qwen[-_]image|z[-_]image|whisper|tts|kokoro)([-_.]|$)/i
const TRUSTED = new Set([
  'lmstudio-community',
  'ggml-org',
  'unsloth',
  'bartowski',
  'mradermacher',
  'qwen',
  'google',
  'meta-llama',
  'mistralai',
  'microsoft',
  'nvidia',
  'openai',
  'ibm-granite',
  'deepseek-ai',
  'huggingfacetb',
  'allenai',
  'liquidai',
  'zai-org',
  'moonshotai',
  'minimaxai',
  'openbmb',
  'coherelabs',
  'nousresearch',
  'tiiuae'
])

/** Publishers whose repos are quantizations of someone else's model. */
const QUANTIZERS = new Set(['lmstudio-community', 'ggml-org', 'unsloth', 'bartowski', 'mradermacher', 'quantfactory', 'second-state', 'gaianet', 'thebloke', 'maziyarpanahi', 'noctrex'])

const SPLIT = /-(\d{5})-of-(\d{5})\.gguf$/i
const QUANT = /(?:^|[-_.])((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|TQ\d_\d|PTQ\d_\d|B?F16|F32|MXFP4(?:_MOE)?|NVFP4|FP8))$/i

const isProjector = (p: string): boolean => /mmproj|[-_.]projector/i.test(p.split('/').pop() ?? p)
/** Draft/MTP heads and importance matrices shipped next to the model. */
const isExtra = (p: string): boolean => /(^|\/)(mtp|draft)[-_/]/i.test(p) || /imatrix/i.test(p.split('/').pop() ?? p)

function repoName(id: string): string {
  return (id.split('/')[1] ?? id).replace(/[-_.]gguf$/i, '')
}

const NAME_SIZE = /(?:^|[-_.\s])(?:(\d+)x)?(\d+(?:\.\d+)?)([BM])(?=$|[-_.\s])/i

function paramsFromName(name: string): number | undefined {
  const m = NAME_SIZE.exec(name)
  if (!m) return undefined
  const n = Number(m[2]) * (m[1] ? Number(m[1]) : 1) * (m[3].toUpperCase() === 'B' ? 1e9 : 1e6)
  return n > 0 ? n : undefined
}

/** "30B", "8x7B", "135M" as the name has it. */
function paramsLabelFromName(name: string): string | undefined {
  const m = NAME_SIZE.exec(name)
  return m ? `${m[1] ? `${m[1]}x` : ''}${m[2]}${m[3].toUpperCase()}` : undefined
}

function pipelineOf(m: RawModel): string | undefined {
  return m.pipeline_tag ?? m.cardData?.pipeline_tag
}

/** GGUF header facts, unless the Hub read them from a projector file. */
function ggufOf(m: RawModel): RawModel['gguf'] {
  const g = m.gguf
  if (!g || /^clip/i.test(g.architecture ?? '')) return undefined
  return g
}

function isTextRepo(m: RawModel): boolean {
  if (m.private || m.disabled) return false
  const pipeline = pipelineOf(m)
  if (pipeline && NON_TEXT_PIPELINES.has(pipeline)) return false
  if (NON_TEXT_NAME.test(repoName(m.id))) return false
  const arch = m.gguf?.architecture
  if (!pipeline && arch && NON_TEXT_ARCH.test(arch)) return false
  // Diffusion GGUFs carry neither a context length nor a chat template.
  if (!pipeline && m.gguf && !m.gguf.context_length && !m.gguf.chat_template && !/^clip/i.test(arch ?? '')) return false
  return true
}

function capabilitiesOf(m: RawModel, files: string[], domain: GgufRepoSummary['domain']): GgufCapabilities {
  if (domain === 'embedding') return { vision: false, tools: false, reasoning: false }
  const tpl = ggufOf(m)?.chat_template ?? ''
  const pipeline = pipelineOf(m) ?? ''
  const name = repoName(m.id)
  const tags = (m.tags ?? []).join(' ')
  return {
    vision: files.some(isProjector) || VISION_PIPELINES.has(pipeline),
    tools: /\btools\b|tool_calls?|<tool_call>|function[_ ]call/i.test(tpl),
    reasoning: /<think>|enable_thinking|reasoning_content|reasoning_effort|thinking/i.test(tpl) || /(^|[-_.])(r1|thinking|thinker|reasoning|reasoner|qwq)([-_.]|$)/i.test(name) || /\breasoning\b/i.test(tags)
  }
}

function contentTagsOf(m: RawModel, arch: string | undefined, domain: GgufRepoSummary['domain']): GgufContentTag[] {
  const name = repoName(m.id).toLowerCase()
  const hay = `${m.id} ${(m.tags ?? []).filter((t) => !t.startsWith('base_model:')).join(' ')}`.toLowerCase()
  const out: GgufContentTag[] = []
  const add = (t: GgufContentTag, on: boolean): void => {
    if (on && !out.includes(t)) out.push(t)
  }
  add('abliterated', /abliterat/.test(hay))
  add('uncensored', /uncensor|heretic|unfiltered|unaligned|\bnsfw\b/.test(hay))
  add('embedding', domain === 'embedding')
  add('coder', /coder|codestral|devstral|starcoder|(^|[-_.])code([-_.]|$)/.test(name))
  add('moe', /moe$/.test(arch ?? '') || /\d+(\.\d+)?b-a\d+(\.\d+)?b|(^|[-_.\s])moe([-_.\s]|$)|mixtral|\d+x\d+(\.\d+)?b/.test(hay))
  add('instruct', /instruct|(^|[-_.])(it|chat)([-_.]|$)/.test(name))
  add('base', /(^|[-_.])base([-_.]|$)/.test(name))
  add('distill', /distil/.test(hay))
  add('roleplay', /roleplay|(^|[-_.])rp([-_.]|$)|storytell|creative[-_]writ/.test(hay))
  add('math', /(^|[-_.])math/.test(name))
  add('qat', /(^|[-_.])qat([-_.]|$)/.test(name))
  return out
}

function baseModelOf(m: RawModel): string | undefined {
  const b = m.cardData?.base_model
  const first = Array.isArray(b) ? b[0] : b
  return typeof first === 'string' && first !== m.id && /^[\w.-]+\/[\w.-]+$/.test(first) ? first : undefined
}

function paramsOf(m: RawModel): number | undefined {
  const fromName = paramsFromName(repoName(m.id))
  const fromHeader = ggufOf(m)?.total
  if (fromHeader && fromName && (fromHeader / fromName > 2.2 || fromName / fromHeader > 2.2)) return fromName
  return fromHeader || fromName
}

/** Quant groups: one per model file (split parts together), projectors and extras left out. */
function groupFiles(siblings: RawSibling[]): { groups: Map<string, GgufFilePart[]>; projectors: GgufFilePart[] } {
  const groups = new Map<string, GgufFilePart[]>()
  const projectors: GgufFilePart[] = []
  for (const s of siblings) {
    const p = s.rfilename
    if (!/\.gguf$/i.test(p)) continue
    const part: GgufFilePart = { path: p, size: s.lfs?.size ?? s.size ?? 0, sha256: s.lfs?.sha256 && /^[0-9a-f]{64}$/i.test(s.lfs.sha256) ? s.lfs.sha256.toLowerCase() : undefined }
    if (isProjector(p)) {
      projectors.push(part)
      continue
    }
    if (isExtra(p)) continue
    const split = SPLIT.exec(p)
    const key = split ? p.slice(0, split.index) : p.replace(/\.gguf$/i, '')
    groups.set(key, [...(groups.get(key) ?? []), part])
  }
  for (const parts of groups.values()) parts.sort((a, b) => a.path.localeCompare(b.path))
  return { groups, projectors }
}

function quantLabel(key: string): string {
  const file = key.split('/').pop() ?? key
  const m = QUANT.exec(file) ?? QUANT.exec(key.split('/').slice(-2, -1)[0] ?? '')
  return m ? m[1].toUpperCase() : file
}

function toSummary(m: RawModel, force = false): GgufRepoSummary | null {
  if (!force && !isTextRepo(m)) return null
  const pipeline = pipelineOf(m)
  const name = repoName(m.id)
  const g = ggufOf(m)
  const arch = g?.architecture
  const domain: GgufRepoSummary['domain'] = (pipeline && EMBED_PIPELINES.has(pipeline)) || /(^|[-_.])(embed|embedding|reranker)/i.test(name) || /bert$/i.test(arch ?? '') ? 'embedding' : 'llm'
  const files = (m.siblings ?? []).map((s) => s.rfilename)
  const quantCount = files.length ? groupFiles(m.siblings ?? []).groups.size : 0
  const author = m.author ?? m.id.split('/')[0]
  const time = (s?: string): number | undefined => (s && Number.isFinite(Date.parse(s)) ? Date.parse(s) : undefined)
  return {
    id: m.id,
    author,
    name,
    downloads: m.downloads ?? 0,
    likes: m.likes ?? 0,
    trending: m.trendingScore,
    lastModified: time(m.lastModified),
    createdAt: time(m.createdAt),
    params: paramsOf(m),
    paramsLabel: paramsLabelFromName(name),
    arch,
    contextLength: g?.context_length,
    domain,
    pipeline,
    capabilities: capabilitiesOf(m, files, domain),
    tags: contentTagsOf(m, arch, domain),
    baseModel: baseModelOf(m),
    license: m.cardData?.license === 'other' ? (m.cardData.license_name ?? 'other') : m.cardData?.license,
    gated: !!m.gated,
    quantCount,
    trusted: TRUSTED.has(author.toLowerCase())
  }
}

// ─── Search & staff picks ────────────────────────────────────────────────────

const SORT_PARAM: Record<Exclude<GgufSort, 'best'>, string> = { downloads: 'downloads', likes: 'likes', updated: 'lastModified', trending: 'trendingScore' }

async function listModels(q: { search?: string; author?: string; sort: string; limit: number; cursor?: string }): Promise<{ models: RawModel[]; next?: string }> {
  const p = new URLSearchParams()
  p.set('filter', 'gguf')
  if (q.search) p.set('search', q.search)
  if (q.author) p.set('author', q.author)
  p.set('sort', q.sort)
  p.set('limit', String(q.limit))
  for (const e of EXPAND) p.append('expand[]', e)
  if (q.cursor) p.set('cursor', q.cursor)
  const { data, link } = await hubJson<RawModel[]>(`/api/models?${p}`, q.author ? `publisher called ${q.author}` : 'model list for this search')
  const m = /[?&]cursor=([^&>]+)[^>]*>;\s*rel="next"/.exec(link ?? '')
  return { models: Array.isArray(data) ? data : [], next: m ? decodeURIComponent(m[1]) : undefined }
}

const norm = (s: string): string => s.toLowerCase().replace(/[\s_-]+/g, ' ').trim()

/** "Best match": popularity, nudged by how well the name matches and who published it. */
function bestScore(s: GgufRepoSummary, query: string): number {
  const q = norm(query)
  const name = norm(s.name)
  const terms = q.split(' ').filter(Boolean)
  let score = Math.log10(s.downloads + 10) + Math.log10((s.trending ?? 0) + 1) * 1.5 + Math.log10(s.likes + 1) * 0.5
  if (name === q) score += 3
  else if (name.startsWith(q)) score += 1.5
  if (terms.every((t) => name.includes(t))) score += 1
  if (s.trusted) score += 0.6
  return score
}

function sortItems(items: GgufRepoSummary[], sort: GgufSort, query?: string): GgufRepoSummary[] {
  const by = (f: (s: GgufRepoSummary) => number): GgufRepoSummary[] => [...items].sort((a, b) => f(b) - f(a))
  switch (sort) {
    case 'downloads':
      return by((s) => s.downloads)
    case 'likes':
      return by((s) => s.likes)
    case 'updated':
      return by((s) => s.lastModified ?? 0)
    case 'trending':
      return by((s) => s.trending ?? 0)
    default:
      return query ? by((s) => bestScore(s, query)) : by((s) => (s.trending ?? 0) * (PICK_WEIGHT[s.author.toLowerCase()] ?? 1) + Math.log10(s.downloads + 10) * 0.2)
  }
}

/** Live staff-picks feed: LM Studio's own community uploads first, then well-known quantizers. */
const PICK_SOURCES: { author: string; limit: number }[] = [
  { author: 'lmstudio-community', limit: 40 },
  { author: 'unsloth', limit: 30 },
  { author: 'ggml-org', limit: 20 },
  { author: 'bartowski', limit: 25 }
]
const PICK_WEIGHT: Record<string, number> = { 'lmstudio-community': 1.6, unsloth: 1.2, 'ggml-org': 1.3, bartowski: 1 }

/** Same model from different publishers: `bartowski/Qwen_Qwen3-8B-GGUF` ≈ `unsloth/Qwen3-8B-GGUF`. */
function modelKey(s: GgufRepoSummary): string {
  const n = s.author.toLowerCase() === 'bartowski' ? s.name.replace(/^[^_]+_/, '') : s.name
  return n.toLowerCase().replace(/[-_.]gguf$/, '')
}

async function staffPicks(refresh = false): Promise<GgufRepoSummary[]> {
  return cached(
    'picks',
    15 * 60_000,
    async () => {
      const lists = await Promise.allSettled(PICK_SOURCES.map((s) => listModels({ author: s.author, sort: 'trendingScore', limit: s.limit })))
      const ok = lists.filter((l): l is PromiseFulfilledResult<{ models: RawModel[] }> => l.status === 'fulfilled')
      if (!ok.length) throw (lists[0] as PromiseRejectedResult).reason
      const recent = Date.now() - 150 * 86_400_000
      const byKey = new Map<string, GgufRepoSummary[]>()
      for (const l of ok) {
        for (const raw of l.value.models) {
          const s = toSummary(raw)
          if (!s || s.domain !== 'llm' || !s.quantCount) continue
          if ((s.trending ?? 0) < 1 && (s.lastModified ?? 0) < recent) continue
          const k = modelKey(s)
          byKey.set(k, [...(byKey.get(k) ?? []), s])
        }
      }
      const picks: GgufRepoSummary[] = []
      for (const list of byKey.values()) {
        // PICK_SOURCES order decides who represents the model; the rest become alternates.
        const [first, ...rest] = list
        picks.push({ ...first, staffPick: true, trending: Math.max(...list.map((x) => x.trending ?? 0)), alternates: rest.map((r) => r.id) })
        for (const r of rest) altIndex.set(r.id, { ...r, staffPick: true, alternates: [first.id, ...rest.filter((x) => x.id !== r.id).map((x) => x.id)] })
      }
      for (const p of picks) altIndex.set(p.id, p)
      return picks.slice(0, 80)
    },
    refresh
  )
}

/** Staff-pick flags and alternates by repo id (filled with the feed). */
const altIndex = new Map<string, GgufRepoSummary>()

async function search(q: GgufSearchQuery): Promise<GgufSearchPage> {
  const sort: GgufSort = (['best', 'downloads', 'likes', 'updated', 'trending'] as const).includes(q.sort) ? q.sort : 'best'
  const query = String(q.query ?? '').trim().slice(0, 120)
  if (!query) return { items: sortItems(await staffPicks(!!q.refresh), sort) }
  let cursor = q.cursor && /^[\w\-=%+/]{1,4096}$/.test(q.cursor) ? q.cursor : undefined
  const items: GgufRepoSummary[] = []
  // Image/video/audio GGUFs are dropped, so a page can come back thin: read on a little.
  for (let pages = 0; pages < 4; pages++) {
    const at = cursor
    const page = await cached(`search:${sort}:${query}:${at ?? ''}`, 5 * 60_000, () =>
      listModels({ search: query, sort: sort === 'best' ? 'downloads' : SORT_PARAM[sort], limit: sort === 'best' ? 40 : PAGE, cursor: at })
    )
    items.push(...page.models.map((m) => toSummary(m)).filter((s): s is GgufRepoSummary => !!s))
    cursor = page.next
    if (!cursor || items.length >= 12) break
  }
  for (const s of items) {
    const pick = altIndex.get(s.id)
    if (pick) Object.assign(s, { staffPick: true, alternates: pick.alternates })
  }
  return { items: sort === 'best' ? sortItems(items, 'best', query) : items, next: cursor }
}

// ─── Model cards ─────────────────────────────────────────────────────────────

const BLOCK_TAGS = 'div|p|center|table|thead|tbody|tr|details|summary|section|picture|ul|ol|h[1-6]|blockquote|figure|header|footer'
/** An HTML tag (not a markdown autolink like <https://\u2026> or <me@x.org>). */
const TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi

/** Model-card markdown without front matter or raw HTML (tags become markdown or plain text). */
function cleanCard(md: string, max = 60_000): string {
  let s = md.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  s = s.replace(/^---\n[\s\S]*?\n---\n?/, '')
  s = s.replace(/<!--[\s\S]*?-->/g, '')
  // GitHub-style alerts ("> [!NOTE]") read as a bold label.
  s = s.replace(/^(\s*>\s*)\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/gim, (_m, q: string, kind: string) => `${q}**${kind[0]}${kind.slice(1).toLowerCase()}**`)
  const parts = s.split(/(^```[\s\S]*?^```[^\n]*$|^~~~[\s\S]*?^~~~[^\n]*$)/m)
  const out = parts.map((chunk, i) => {
    if (i % 2 === 1) return chunk // fenced code stays as is
    // Inline code (`<think>`, `<|im_start|>`) is text, not markup: park it while tags go.
    const spans: string[] = []
    let t = chunk.replace(/`[^`\n]+`/g, (m) => `\u0000${spans.push(m) - 1}\u0000`)
    t = t.replace(/<(script|style|iframe|video|audio|object|svg|noscript)\b[\s\S]*?<\/\1\s*>/gi, '')
    // One tag per line, even when it was wrapped across lines.
    t = t.replace(TAG, (tag) => tag.replace(/\s+/g, ' '))
    let depth = 0
    const lines = t.split('\n').map((line) => {
      const hadTag = new RegExp(TAG.source, 'i').test(line)
      const inBlock = depth > 0
      const opens = (line.match(new RegExp(`<(${BLOCK_TAGS})\\b[^>]*?(?<!/)>`, 'gi')) ?? []).length
      const closes = (line.match(new RegExp(`</(${BLOCK_TAGS})\\s*>`, 'gi')) ?? []).length
      depth = Math.max(0, depth + opens - closes)
      let l = line
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<img\b[^>]*>/gi, (tag) => {
          const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]
          const alt = (/\balt\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] ?? '').replace(/[[\]]/g, '')
          return src ? `![${alt}](${src.replace(/\s/g, '%20')})` : ''
        })
        .replace(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, text: string) => {
          const inner = text.replace(TAG, '').trim()
          return inner ? `[${inner}](${href.replace(/\s/g, '%20')})` : ''
        })
        .replace(/<h([1-6])\b[^>]*>/gi, (_m, n: string) => `\n${'#'.repeat(Number(n))} `)
        .replace(/<li\b[^>]*>/gi, '\n- ')
        .replace(/<\/?(td|th)\b[^>]*>/gi, ' ')
        .replace(/<\/?(p|div|center|tr|table|thead|tbody|details|summary|section|figure|blockquote|ul|ol|h[1-6]|header|footer|picture)\b[^>]*>/gi, '\n')
        .replace(TAG, '')
      if (hadTag || inBlock) l = l.replace(/^[ \t]+/gm, '')
      return l
    })
    // Entities (&amp;, &lt;…) stay: markdown decodes them as text.
    return lines.join('\n').replace(/\u0000(\d+)\u0000/g, (_m, n: string) => spans[Number(n)] ?? '')
  })
  let text = out.join('').replace(/\n{3,}/g, '\n\n').trim()
  if (text.length > max) {
    const cut = text.lastIndexOf('\n\n', max)
    text = `${text.slice(0, cut > max * 0.6 ? cut : max)}\n\n…`
    // An unclosed code fence would swallow the note.
    if ((text.match(/^```/gm) ?? []).length % 2) text += '\n```'
  }
  return text
}

async function readme(repo: string): Promise<string> {
  return cached(`card:${repo}`, 30 * 60_000, async () => {
    const res = await hubFetch(`/${encRepo(repo)}/raw/main/README.md`, 'text/plain, text/markdown')
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return ''
    }
    const raw = await res.text()
    return cleanCard(raw.slice(0, 400_000))
  })
}

/** Words in a card once images, links and markup are gone — decides whether it's only a stub. */
const cardWords = (s: string): number => s.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\]\([^)]*\)/g, ']').replace(/[#>*_`|[\]-]/g, ' ').split(/\s+/).filter(Boolean).length

// ─── Budget & fit ────────────────────────────────────────────────────────────

let budgetCache: { at: number; value: GgufBudget } | null = null

async function budget(): Promise<GgufBudget> {
  if (budgetCache && Date.now() - budgetCache.at < 5000) return budgetCache.value
  const cfg = getSettings().llama
  let devices: Awaited<ReturnType<typeof llamaDevices>> = []
  try {
    // What fits says what runs well: devices lending their CPU over the network (services/pool) don't count.
    devices = (await llamaDevices()).filter((d) => !d.slow)
  } catch {
    devices = []
  }
  // The GPUs the text engine may use: everything not switched off (settings from before 0.5 in
  // 'manual' keep their old device list until the user turns GPUs on/off).
  const legacy = !cfg?.off && cfg && llamaStrategy(cfg) === 'manual' && cfg.devices.length ? cfg.devices : null
  const use = devices.filter((d) => d.online && (legacy ? legacy.includes(d.key) : !cfg?.off?.includes(d.key)))
  const RESERVE = 0.3 * GiB
  const value: GgufBudget = {
    vram: use.reduce((n, d) => n + Math.max(0, d.memFree - RESERVE), 0),
    vramTotal: use.reduce((n, d) => n + d.memTotal, 0),
    ram: Math.max(0, freemem() - 1.5 * GiB),
    ramTotal: totalmem(),
    gpus: use.map((d) => ({ label: d.label, pc: d.pc, free: d.memFree, total: d.memTotal })),
    ctx: cfg?.ctx || 8192
  }
  budgetCache = { at: Date.now(), value }
  return value
}

/**
 * Memory to run a quant: the weights, the KV cache for the engine's context (scaled from a
 * typical GQA model: ≈0.38 GB × √(billions of params) per 8k tokens) and compute buffers.
 */
function estimateNeed(size: number, params: number | undefined, ctx: number): number {
  const billions = (params ?? (size * 8) / 4.8) / 1e9
  const kv = 0.38 * GiB * Math.sqrt(Math.max(billions, 0.05)) * (ctx / 8192)
  return size + kv + 0.35 * GiB + size * 0.03
}

function fitOf(need: number, b: GgufBudget): GgufFit {
  if (!b.gpus.length && !b.ram) return 'unknown'
  if (b.gpus.length && need <= b.vram) return 'full'
  if (need <= b.vram + b.ram) return 'partial'
  return 'none'
}

/**
 * The highest quality that fully fits on the GPUs (8-bit at most, and not below ~3.3 bits per
 * weight, where quality falls off), else Q4_K_M or the nearest to it that runs with RAM's help,
 * else the best of whatever squeezes onto the GPUs.
 */
function recommend(quants: GgufQuant[]): void {
  const lossy = quants.filter((q) => (q.bpw ? q.bpw <= 9.5 : !/^(B?F16|F32)$/i.test(q.label)))
  const pool = lossy.length ? lossy : quants
  const largest = (list: GgufQuant[]): GgufQuant | undefined => [...list].sort((a, b) => b.size - a.size)[0]
  const toQ4 = (q: GgufQuant): number => Math.abs((q.bpw ?? 4.85) - 4.85)
  const partial = pool.filter((q) => q.fit === 'partial')
  const pick =
    largest(pool.filter((q) => q.fit === 'full' && (q.bpw ?? 4) >= 3.3)) ??
    partial.find((q) => /(^|-)Q4_K_M$/i.test(q.label)) ??
    [...partial].sort((a, b) => toQ4(a) - toQ4(b))[0] ??
    largest(pool.filter((q) => q.fit === 'full'))
  if (pick) pick.recommended = true
}

// ─── Destinations & local state ──────────────────────────────────────────────

function lmStudioModels(): { dir: string; installed: boolean; scanned: boolean } {
  const dev = !app.isPackaged ? process.env.STITCH_LMSTUDIO_HOME : undefined
  const home = dev || join(homedir(), '.lmstudio')
  const legacy = join(homedir(), '.cache', 'lm-studio')
  if (!dev && !existsSync(home) && existsSync(legacy)) return { dir: join(legacy, 'models'), installed: true, scanned: true }
  let dir = join(home, 'models')
  try {
    const s = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')) as { downloadsFolder?: unknown }
    if (typeof s.downloadsFolder === 'string' && s.downloadsFolder.trim()) dir = s.downloadsFolder.trim()
  } catch {
    /* default folder */
  }
  const scanned = [join(homedir(), '.lmstudio', 'models'), join(legacy, 'models')].some((d) => resolve(d).toLowerCase() === resolve(dir).toLowerCase())
  return { dir, installed: existsSync(home), scanned }
}

function destinations(repo: string): GgufDestination[] {
  const [author, name] = repo.split('/')
  const lm = lmStudioModels()
  return [
    {
      id: 'lmstudio',
      label: 'LM Studio',
      dir: join(lm.dir, author, name),
      available: lm.installed,
      note: !lm.installed ? 'LM Studio isn’t installed on this PC.' : !lm.scanned ? 'LM Studio uses a custom models folder; “Use in Stitch” points the text engine straight at the file.' : undefined
    },
    { id: 'stitch', label: 'Stitch', dir: join(llmDir(), `${author}__${name}`), available: true }
  ]
}

const safeSegment = (s: string): string => s.replace(/[<>:"\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') || '_'

/** Where a repo file lands inside a destination: flat by file name unless two files share one. */
function localPath(dir: string, path: string, flat: boolean): string {
  const segs = (flat ? [path.split('/').pop() ?? path] : path.split('/')).filter((s) => s && s !== '.' && s !== '..').map(safeSegment)
  const full = join(dir, ...segs)
  if (!resolve(full).startsWith(resolve(dir) + sep)) throw new Error(`Refusing to write outside the models folder: ${path}`)
  return full
}

// ─── Details ─────────────────────────────────────────────────────────────────

async function rawRepo(repo: string, refresh = false): Promise<RawModel> {
  return cached(`repo:${repo}`, 10 * 60_000, async () => (await hubJson<RawModel>(`/api/models/${encRepo(repo)}?blobs=true`, `repo called ${repo}`)).data, refresh)
}

const HIDDEN_TAGS = /^(gguf|endpoints_compatible|autotrain_compatible|text-generation-inference|transformers|safetensors|region:|base_model:|arxiv:|license:|dataset:|doi:|deploy:|template:)/i

async function repoDetail(id: string, refresh = false): Promise<GgufRepoDetail> {
  const repo = cleanRepo(id)
  if (refresh) cache.delete(`card:${repo}`)
  const raw = await rawRepo(repo, refresh)
  const summary = toSummary(raw, true)!
  const pick = altIndex.get(raw.id)
  if (pick) Object.assign(summary, { staffPick: true, alternates: pick.alternates })
  const [card, b, base] = await Promise.all([readme(repo).catch(() => ''), budget(), summary.baseModel ? readme(summary.baseModel).catch(() => '') : Promise.resolve('')])
  const baseCard: GgufRepoDetail['baseCard'] = summary.baseModel && cardWords(base) > 20 ? { repo: summary.baseModel, text: base } : undefined
  // Quantizers' cards are mostly boilerplate (or a stub): lead with the original model's card.
  const preferBase = !!baseCard && (QUANTIZERS.has(summary.author.toLowerCase()) || cardWords(card) < 90)

  const dests = destinations(raw.id)
  const { groups, projectors: projFiles } = groupFiles(raw.siblings ?? [])
  const names = [...groups.values()].flat().concat(projFiles).map((p) => (p.path.split('/').pop() ?? p.path).toLowerCase())
  const flat = new Set(names).size === names.length
  const ctx = Math.min(b.ctx, summary.contextLength || b.ctx)
  const local = listGguf()
  // Elsewhere on disk (models home, LM Studio, a chosen folder): same file name and size — other
  // publishers often use the same names for their own quants.
  const onDisk = (part: GgufFilePart): { path: string; where: string } | undefined => {
    const file = (part.path.split('/').pop() ?? '').toLowerCase()
    const hit = local.find((f) => basename(f.path).toLowerCase() === file && (!part.size || f.size === part.size))
    return hit ? { path: hit.path, where: hit.where } : undefined
  }

  const quants: GgufQuant[] = [...groups.entries()].map(([key, parts]) => {
    const size = parts.reduce((n, p) => n + p.size, 0)
    const targets: GgufQuant['targets'] = {}
    for (const d of dests) targets[d.id] = parts.map((p) => localPath(d.dir, p.path, flat))
    const need = estimateNeed(size, summary.params, ctx)
    const bpw = summary.params && size ? (size * 8) / summary.params : undefined
    const complete = dests.find((d) => targets[d.id]!.every((t) => existsSync(t)))
    return {
      key,
      label: quantLabel(key),
      file: key.split('/').pop() ?? key,
      parts,
      size,
      bpw: bpw && bpw > 0.8 && bpw < 40 ? Math.round(bpw * 100) / 100 : undefined,
      fit: fitOf(need, b),
      need,
      downloaded: complete ? { path: targets[complete.id]![0], where: complete.label } : onDisk(parts[0]),
      targets
    }
  })
  quants.sort((a, c) => a.size - c.size)
  recommend(quants)

  const rank = (p: string): number => (/(^|[-_.])f16\b/i.test(p) && !/bf16/i.test(p) ? 0 : /bf16/i.test(p) ? 1 : /q8/i.test(p) ? 2 : /f32/i.test(p) ? 4 : 3)
  const projectors: GgufProjector[] = projFiles
    .map((p) => {
      const targets: GgufProjector['targets'] = {}
      for (const d of dests) targets[d.id] = localPath(d.dir, p.path, flat)
      const file = p.path.split('/').pop() ?? p.path
      return { ...p, label: (QUANT.exec(file.replace(/\.gguf$/i, ''))?.[1] ?? file.replace(/\.gguf$/i, '')).toUpperCase(), targets, downloaded: Object.values(targets).some((t) => !!t && existsSync(t)) }
    })
    .sort((a, c) => rank(a.path) - rank(c.path) || a.size - c.size)
  if (projectors[0]) projectors[0].preferred = true

  return {
    ...summary,
    sha: raw.sha,
    card,
    baseCard,
    preferBase,
    quants,
    projectors,
    budget: { ...b, ctx },
    destinations: dests,
    hfTags: (raw.tags ?? []).filter((t) => !HIDDEN_TAGS.test(t)).slice(0, 16)
  }
}

// ─── Downloads ───────────────────────────────────────────────────────────────

function afterDownload(): void {
  try {
    listGguf(true)
  } catch (err) {
    console.warn('[gguf] rescanning GGUF folders failed:', err)
  }
}

async function download(req: GgufDownloadRequest): Promise<DownloadState[]> {
  const repo = cleanRepo(req.repo)
  const d = await repoDetail(repo)
  const q = d.quants.find((x) => x.key === req.quant)
  if (!q) throw new Error(`${req.quant} isn’t in ${repo} any more — refresh and pick again.`)
  const dest = d.destinations.find((x) => x.id === req.dest)
  if (!dest?.available) throw new Error(dest?.note ?? 'Pick where the model should go.')
  if (d.gated && !hfToken()) throw new Error(`${repo} is gated on Hugging Face. Accept its licence at huggingface.co/${repo}, then add a Hugging Face token (Settings → Models & storage).`)

  const group = `gguf:${repo}:${q.key}:${Date.now().toString(36)}`
  const files: { path: string; size: number; sha256?: string; dest: string; label: string }[] = []
  const targets = q.targets[dest.id] ?? []
  q.parts.forEach((p, i) => files.push({ ...p, dest: targets[i], label: `${d.name} · ${q.label}${q.parts.length > 1 ? ` (${i + 1}/${q.parts.length})` : ''}` }))
  const proj = d.projectors.find((p) => p.preferred)
  if (proj && (req.projector ?? d.capabilities.vision)) files.push({ path: proj.path, size: proj.size, sha256: proj.sha256, dest: proj.targets[dest.id]!, label: `${d.name} · vision projector` })

  // Never overwrite: files already there are skipped (a model already on disk isn't fetched again).
  const todo = files.filter((f) => !existsSync(f.dest))
  if (!todo.length) throw new Error(`${d.name} ${q.label} is already in ${dest.label}’s folder.`)
  const started = todo.map((f) => startHubFile({ repo, path: f.path, size: f.size || undefined, sha256: f.sha256, dest: f.dest, folder: 'llm', label: f.label, group }, afterDownload))
  return started
}

// ─── Avatars ─────────────────────────────────────────────────────────────────

const avatars = new Map<string, string | null>()

async function avatarOf(name: string): Promise<string | null> {
  if (avatars.has(name)) return avatars.get(name)!
  let url: string | null = null
  for (const kind of ['organizations', 'users']) {
    try {
      const res = await hubFetch(`/api/${kind}/${encodeURIComponent(name)}/avatar`, 'application/json', 8000)
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        if (res.status === 429) return null // try again another time
        continue
      }
      const j = (await res.json()) as { avatarUrl?: string }
      if (j.avatarUrl && /^https:\/\//.test(j.avatarUrl)) url = j.avatarUrl
      break
    } catch {
      return null
    }
  }
  avatars.set(name, url)
  return url
}

async function avatarMap(names: string[]): Promise<Record<string, string | null>> {
  const list = [...new Set((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && /^[\w.-]{1,96}$/.test(n)))].slice(0, 80)
  const out: Record<string, string | null> = {}
  let i = 0
  const worker = async (): Promise<void> => {
    while (i < list.length) {
      const n = list[i++]
      out[n] = await avatarOf(n)
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker))
  return out
}

// ─── Registration ────────────────────────────────────────────────────────────

export function registerGgufHub(): void {
  handle('gguf:search', (q) => search(q ?? { sort: 'best' }))
  handle('gguf:repo', (repo, refresh) => repoDetail(repo, !!refresh))
  handle('gguf:download', (req) => download(req))
  handle('gguf:avatars', (names) => avatarMap(names))
}
