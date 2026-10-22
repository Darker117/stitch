// A plain description of a generated picture / clip / sound (`Asset.description`): what it is, who is in it, where it
// comes from (a character sheet's view, a story's scene, a Director shot), the model and what it was asked for. Main
// writes it when a render is saved (`comfy/jobs.ts finalize`); text models get it with the picture — chat attachments,
// tool results, prompt help — so they know what they're looking at even when they can't see it.
// `node scripts/test-asset-describe.mjs`

export interface DescribeInput {
  kind: string
  prompt?: string
  params?: Record<string, unknown>
  origin?: { type: string; id: string; sub?: string }
  characterIds?: string[]
  width?: number
  height?: number
  duration?: number
  recipeName?: string
}

/** Names of the things it points at, looked up by whoever describes it (main's store, the window's). */
export interface DescribeLookups {
  character?: (id: string) => string | undefined
  /** An adventure / scenario's title. */
  story?: (id: string) => string | undefined
  /** A production: its title, a reference sheet's name, a shot's number and action. */
  production?: (id: string) => { title?: string; ref?: (refId: string) => string | undefined; shot?: (shotId: string) => { n: number; action?: string } | undefined } | undefined
  timeline?: (id: string) => string | undefined
  song?: (id: string) => string | undefined
}

const KIND: Record<string, string> = { image: 'Picture', video: 'Video clip', audio: 'Sound', '3d': '3D model' }

/** Sheet panels and views by their keys ("three-quarter-left" → "three-quarter view from the left"). */
const VIEWS: Record<string, string> = {
  front: 'front view',
  'three-quarter-left': 'three-quarter view, turned to their left',
  'three-quarter-right': 'three-quarter view, turned to their right',
  'profile-left': 'side profile facing left',
  'profile-right': 'side profile facing right',
  back: 'seen from behind',
  'low-angle': 'low-angle view',
  'high-angle': 'high-angle view',
  'full-body': 'full body',
  fullbody: 'full body',
  portrait: 'portrait',
  face: 'face close-up',
  outfit: 'outfit',
  wide: 'wide view',
  reverse: 'reverse view',
  side: 'side view',
  high: 'from above',
  close: 'close view',
  night: 'at night',
  inside: 'inside',
  'inside-reverse': 'inside, reverse view',
  'inside-side': 'inside, side view',
  'inside-close': 'inside, close view'
}

const words = (key: string): string => VIEWS[key] ?? key.replace(/[-_]+/g, ' ')

const list = (names: string[]): string => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)

/** One line under ~600 characters. */
export function describeAsset(a: DescribeInput, look: DescribeLookups = {}): string {
  const p = a.params ?? {}
  const people = [...new Set((a.characterIds ?? []).map((id) => look.character?.(id)).filter((n): n is string => !!n))]
  const storyPeople = Array.isArray(p.storyPeopleNames) ? (p.storyPeopleNames as unknown[]).filter((x): x is string => typeof x === 'string') : []
  const who = people.length ? people : storyPeople
  const kind = KIND[a.kind] ?? 'File'
  const secs = a.duration ? `, ${Math.round(a.duration * 10) / 10} s` : typeof p.duration === 'number' && a.kind === 'video' ? `, ${p.duration} s` : ''
  const parts: string[] = []
  let lead = `${kind}${secs}`
  const o = a.origin
  if (o?.type === 'character' && o.sub && people.length === 1) lead = `${kind} of ${people[0]} for their character sheet — ${words(o.sub)}`
  else if (who.length) lead += ` of ${list(who.slice(0, 6))}`
  parts.push(lead)

  // Where it comes from.
  if (o?.type === 'adventure' || o?.type === 'scenario') {
    const title = look.story?.(o.id)
    const place = typeof p.storyPlace === 'string' && p.storyPlace ? p.storyPlace : undefined
    const setting = p.storySetting === 'interior' ? 'inside' : p.storySetting === 'exterior' ? 'outside' : ''
    const scene = [title ? `a scene from the story “${title}”` : 'a scene from a story', place ? `${setting ? `${setting} ` : ''}at ${place}` : ''].filter(Boolean).join(' ')
    parts.push(o.sub === 'cover' || o.sub === 'cover-option' ? `the cover of “${title ?? 'a story'}”` : scene)
  } else if (o?.type === 'production') {
    const prod = look.production?.(o.id)
    const sub = o.sub ?? ''
    const ref = /^ref:([^:]+):(.+)$/.exec(sub)
    const shot = /^(?:key|clip|take):([^:]+)/.exec(sub)
    if (ref) parts.push(`reference sheet of ${prod?.ref?.(ref[1]) ?? 'a character or place'} — ${words(ref[2])}${prod?.title ? `, for “${prod.title}”` : ''}`)
    else if (shot) {
      const s = prod?.shot?.(shot[1])
      parts.push(`${sub.startsWith('key') ? 'the first frame of ' : ''}shot ${s?.n ?? ''} of “${prod?.title ?? 'a production'}”${s?.action ? `: ${s.action}` : ''}`.replace('shot  of', 'a shot of'))
    } else if (prod?.title) parts.push(`for “${prod.title}”`)
  } else if (o?.type === 'timeline') {
    const name = look.timeline?.(o.id)
    if (name) parts.push(`for the video “${name}”`)
  } else if (o?.type === 'music') {
    const song = look.song?.(o.id)
    parts.push(o.sub === 'cover-art' ? `artwork for the song “${song ?? 'a song'}”` : song ? `the song “${song}”` : 'a song')
  } else if (o?.type === 'three') parts.push(o.sub === 'picture' ? 'a picture to make a 3D model from' : 'from the 3D studio')
  else if (o?.type === 'scene') parts.push('part of a long scene')

  const stage = p.storyStage === 'faces' ? 'the characters painted in from their sheets' : p.storyPanel !== undefined ? `panel ${Number(p.storyPanel) + 1}` : ''
  if (stage) parts.push(stage)
  const made = [a.recipeName ? `made with ${a.recipeName}` : '', a.width && a.height ? `${a.width}×${a.height}` : ''].filter(Boolean).join(', ')
  let line = parts.filter(Boolean).join(' — ') + (made ? ` (${made})` : '') + '.'

  // What it was asked for: the person's own words when a feature wrapped them, else the prompt the model got.
  const asked = clean(typeof p.userPrompt === 'string' && p.userPrompt.trim() ? p.userPrompt : (a.prompt ?? (typeof p.prompt === 'string' ? p.prompt : '')))
  if (asked) line += ` Prompt: ${asked.length > 360 ? `${asked.slice(0, 357).replace(/\s+\S*$/, '')}…` : asked}`
  const lines = Array.isArray(p.storyLines) ? (p.storyLines as { text?: string; speaker?: string; kind?: string }[]).filter((l) => l?.text && l.kind !== 'sfx').slice(0, 3) : []
  if (lines.length) line += ` Lines: ${lines.map((l) => `${l.speaker ? `${l.speaker}: ` : ''}“${l.text}”`).join(' ')}`
  return line.length > 700 ? `${line.slice(0, 697)}…` : line
}

/** Prompts read as words: whitespace folded, no weights / BREAK / embedding syntax. */
function clean(s: string): string {
  return s
    .replace(/\bBREAK\b/g, ' ')
    .replace(/\(([^()]+):\d+(?:\.\d+)?\)/g, '$1')
    .replace(/<lora:[^>]+>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The note a text model gets with a picture it's handed: its id and what it is. */
export function assetNote(a: { id: string; kind: string; description?: string; name?: string }, label = 'Attached'): string {
  return `[${label} ${a.kind} asset id: ${a.id}${a.description ? ` — ${a.description}` : a.name ? ` — “${a.name}”` : ''}]`
}
