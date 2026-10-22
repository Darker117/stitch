// Character voices for video models. H3 Reference takes clips of a voice as <Audio> references, so a character
// in a clip sounds like themselves: their own sample, or — for a voice that has none (a preset or provider
// voice) — a short line spoken in it, made once and reused. FastH3 takes no references, so there the quoted
// lines of a prompt are spoken in the cast's voices and anchored as the clip's audio guide.
import type { Asset, Character, CharacterVoice, ID, VoiceConnector, VoiceKind } from '@shared/types'
import { encodeWav } from '@/components/audio'
import { db } from '@/stores/db'
import { fileUrl, invoke } from './api'

export function hasVoice(v: CharacterVoice | undefined): v is CharacterVoice {
  return !!v && !!(v.voiceId || v.sampleAssetId || v.design)
}

/** Engines that clone a voice from its sample. */
const CLONES = new Set<VoiceKind>(['local-qwen', 'local-pocket'])

export interface VoiceRoute {
  /** The engine to send it to (undefined = let main pick, as for a voice that names none). */
  connectorId?: ID
  /** Why the voice can't be spoken here (then nothing here speaks it). */
  problem?: string
}

/**
 * Which engine speaks a voice as it is: its own when that's on; else one that makes the same voice — a sample is
 * cloned by Qwen3-TTS or Pocket TTS, a design needs Qwen3-TTS, a provider's preset needs that kind of engine. A
 * voice sent to an engine that can't make it comes out as some other voice (Kokoro "used a preset voice"), so that
 * never happens silently: `problem` says why instead. `fallback` = the engine to prefer (the narrator's).
 */
export function voiceRoute(v: CharacterVoice, fallback?: ID): VoiceRoute {
  const all = db.all('connectors').filter((c): c is VoiceConnector => c.category === 'voice')
  const on = all.filter((c) => c.enabled)
  const own = v.connectorId ? all.find((c) => c.id === v.connectorId) : undefined
  const sample = !!v.sampleAssetId || !!v.voiceId?.startsWith('clone:')
  const preset = !!v.voiceId && !v.voiceId.startsWith('clone:')
  const design = !sample && !preset && !!v.design?.trim()
  // A preset that names no engine: the narrator's, as always (only a voice's own kind of engine knows its ids).
  if (preset && !sample && !v.connectorId) return { connectorId: fallback }
  const can = (c: VoiceConnector): boolean => (preset && !!own && c.kind === own.kind) || (sample && CLONES.has(c.kind)) || (design && c.kind === 'local-qwen')
  if (own?.enabled && can(own)) return { connectorId: own.id }
  const fb = fallback ? on.find((c) => c.id === fallback) : undefined
  const alt = (own ? on.find((c) => c.kind === own.kind && can(c)) : undefined) ?? (fb && can(fb) ? fb : undefined) ?? on.find((c) => c.kind === 'local-qwen' && can(c)) ?? on.find(can)
  if (alt) return { connectorId: alt.id }
  const problem = own
    ? own.enabled
      ? `${own.name} can't make this voice`
      : `${own.name} is turned off`
    : v.connectorId
      ? 'its voice engine was removed'
      : sample
        ? 'cloning it from its sample needs Qwen3-TTS or Pocket TTS'
        : 'a designed voice needs Stitch Voice (Qwen3-TTS)'
  return { problem }
}

// Long enough for a model to take the timbre from (≈7 s), with a question and a statement for some range.
const REF_LINE = "Well, here I am. I wasn't sure I would make it in time — so tell me, what did I miss? Go on, I'm listening."

/** A clip of the character's voice: their sample, else a line spoken in their voice (kept as a preview clip, made once). */
export async function voiceReference(c: Character): Promise<ID | undefined> {
  const v = c.voice
  if (!hasVoice(v)) return undefined
  if (v.sampleAssetId && db.get('assets', v.sampleAssetId)) return v.sampleAssetId
  if (!v.voiceId && !v.design) return undefined
  // Spoken by an engine that really makes this voice (a reference in some other voice would teach the clip the wrong one).
  const route = voiceRoute(v)
  if (route.problem) {
    console.warn(`[voices] no voice reference for ${c.name}: ${route.problem}`)
    return undefined
  }
  try {
    const a = await invoke('voice:speak', { connectorId: route.connectorId ?? v.connectorId, text: REF_LINE, voice: v, name: `${c.name} · voice reference`, characterIds: [c.id], preview: true })
    return a.id
  } catch (err) {
    console.warn(`[voices] no voice reference for ${c.name}`, err)
    return undefined
  }
}

/** Voice references for a cast, in order, at most `max`: character id → audio asset. */
export async function voiceReferences(cast: Character[], max = 3): Promise<Record<ID, ID>> {
  const out: Record<ID, ID> = {}
  for (const c of cast) {
    if (Object.keys(out).length >= max) break
    if (out[c.id] || !hasVoice(c.voice)) continue
    const id = await voiceReference(c)
    if (id && !Object.values(out).includes(id)) out[c.id] = id
  }
  return out
}

// ─── Joining spoken pieces ───────────────────────────────────────────────────

export interface JoinedAudio {
  bytes: Uint8Array
  duration: number
  /** Where each piece starts and ends, seconds. */
  spans: { start: number; end: number }[]
}

/**
 * Decode clips and lay them end to end as one mono WAV: `lead` seconds of silence first, `gap` between pieces,
 * `tail` after the last; an entry that is a number is a silent beat of that many seconds. `at[i]` = the earliest second
 * piece i may start (a line timed to its shot) — it waits in silence until then, or follows on when the one before ran long.
 */
export async function joinAudio(pieces: (Pick<Asset, 'path' | 'name'> | number)[], o: { lead?: number; gap?: number; tail?: number; max?: number; at?: (number | undefined)[] } = {}): Promise<JoinedAudio> {
  const lead = o.lead ?? 0
  const gap = o.gap ?? 0.16
  const tail = o.tail ?? 0
  const decoder = new OfflineAudioContext(1, 1, 44100)
  const buffers: (AudioBuffer | number)[] = []
  for (const p of pieces) {
    if (typeof p === 'number') {
      buffers.push(p)
      continue
    }
    const res = await fetch(fileUrl(p.path))
    if (!res.ok) throw new Error(`Could not read ${p.name}`)
    buffers.push(await decoder.decodeAudioData(await res.arrayBuffer()))
  }
  const real = buffers.filter((b): b is AudioBuffer => typeof b !== 'number')
  const rate = Math.min(44100, Math.max(16000, ...real.map((b) => b.sampleRate)))
  const spans: JoinedAudio['spans'] = []
  let t = lead
  for (const [i, b] of buffers.entries()) {
    const d = typeof b === 'number' ? b : b.duration
    const from = o.at?.[i]
    if (from !== undefined && from > t) t = from
    if (o.max && spans.length && t + d + tail > o.max) break
    spans.push({ start: t, end: t + d })
    t += d + gap
  }
  const total = Math.max(0.05, t - gap + tail)
  const ctx = new OfflineAudioContext(1, Math.max(1, Math.ceil(total * rate)), rate)
  spans.forEach((s, i) => {
    const b = buffers[i]
    if (typeof b === 'number') return
    const src = ctx.createBufferSource()
    src.buffer = b
    src.connect(ctx.destination)
    src.start(s.start)
  })
  const data = (await ctx.startRendering()).getChannelData(0)
  return { bytes: encodeWav(data, rate), duration: data.length / rate, spans }
}

// ─── Quoted lines in a prompt, spoken by the cast ────────────────────────────

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export interface QuotedLine {
  text: string
  speaker: Character
  /** When the line starts in the clip, seconds — from the shot's own timing ("[Shot 2] At 00:02.5 …"); unset = right after the line before. */
  at?: number
}

const SPEECH = 'says|said|asks|asked|replies|replied|answers|answered|whispers|whispered|shouts|shouted|yells|yelled|adds|added|tells|told|murmurs|murmured|mutters|muttered|calls|called|cries|cried|sings|sang|exclaims|exclaimed|continues|continued|responds|responded|snaps|snapped|sighs|sighed|laughs|laughed|begins|starts|speaks|spoke|talks|explains|admits|insists|pleads|warns|announces|declares|jokes|teases|growls|hisses|screams|sobs|breathes|agrees|protests|interrupts|cuts in|chimes in'
/** "At 00:02.5" / "at 0:04" — a shot's own start time. */
const TIMING = /\bat\s+(\d{1,2}):(\d{2}(?:\.\d+)?)\b/gi

/**
 * Who says each quoted line of a prompt (and when, in a prompt with timed shots), when every line clearly belongs to
 * someone in `cast` (else undefined). The speaker is the one doing the saying, not merely the nearest name: "Ren turns
 * and looks at Hana, and says “…”" is Ren's line — a name right before the speech verb ("Hana says"), else the first
 * name of the clause the line ends, else a name right after it ("“…” says Mira"), else the nearest name before it.
 */
export function quotedLines(prompt: string, cast: Character[]): QuotedLine[] | undefined {
  const names = cast.flatMap((c) => {
    const full = c.name.trim()
    const first = full.split(/\s+/)[0]
    return [...new Set([full, first])].filter((n) => n.length > 1).map((n) => ({ c, src: esc(n), re: new RegExp(`(?<![\\p{L}\\p{N}_])${esc(n)}(?![\\p{L}\\p{N}_])`, 'giu') }))
  })
  const timings = [...prompt.matchAll(TIMING)].map((m) => ({ index: m.index ?? 0, seconds: Number(m[1]) * 60 + Number(m[2]) }))
  const out: QuotedLine[] = []
  let prevEnd = 0
  for (const m of prompt.matchAll(/["“]([^"“”\n]{2,400})["”]/g)) {
    const at = m.index ?? 0
    const end = at + m[0].length
    const before = prompt.slice(Math.max(prevEnd, at - 240), at)
    // the clause the line ends: after the last sentence end, shot marker or semicolon (not a decimal point in "00:02.5")
    const cut = Math.max(...[...before.matchAll(/[.!?]["”]?\s+(?=["“\p{Lu}[])|\]\s*|;\s*/gu)].map((b) => (b.index ?? 0) + b[0].length), 0)
    const clause = before.slice(cut)
    const after = prompt.slice(end, end + 48).split(/["“.!?\n]/)[0] ?? ''
    let speaker: Character | undefined
    // 1. "Hana says", "Hana quietly says" — the one closest to the line ("looks at Hana and says" is not Hana's)
    let said = -1
    for (const n of names) {
      const hit = new RegExp(`(?<![\\p{L}\\p{N}_])${n.src}(?:\\s+(?:\\p{L}+ly|then|now|finally|also|just|again))*\\s+(?:${SPEECH})\\b[^"“]*$`, 'iu').exec(clause)
      if (hit && hit.index > said) (said = hit.index), (speaker = n.c)
    }
    // 2. the clause's subject: its first name
    if (!speaker) {
      let first: { c: Character; at: number } | undefined
      for (const n of names) for (const hit of clause.matchAll(n.re)) if (!first || (hit.index ?? 0) < first.at) first = { c: n.c, at: hit.index ?? 0 }
      speaker = first?.c
    }
    // 3. "“…” says Mira" / "“…,” Mira says"
    if (!speaker) for (const n of names) if (after.search(n.re) >= 0) speaker = n.c
    // 4. the nearest name before it since the line before
    if (!speaker) {
      let best: { c: Character; at: number } | undefined
      for (const n of names) for (const hit of before.matchAll(n.re)) if (!best || (hit.index ?? 0) > best.at) best = { c: n.c, at: hit.index ?? 0 }
      speaker = best?.c
    }
    if (!speaker) return undefined
    // the shot it's in starts at the last timing since the line before
    const timing = timings.filter((t) => t.index >= prevEnd && t.index < at).pop()
    out.push({ text: m[1].trim(), speaker, ...(timing ? { at: timing.seconds } : {}) })
    prevEnd = end
  }
  return out.length ? out : undefined
}

export interface SpokenGuide {
  asset: Asset
  duration: number
}

/**
 * The quoted lines of a clip's prompt, each spoken in its character's voice and joined into one track (a short
 * lead-in, a breath between lines): the clip's audio guide, so they say exactly that in their own voices.
 * undefined when the lines can't all be given to voiced characters. Delete the asset once the clip is made.
 */
export async function spokenGuide(prompt: string, cast: Character[], o: { projectId?: ID; max?: number } = {}): Promise<SpokenGuide | undefined> {
  const voiced = cast.filter((c) => hasVoice(c.voice))
  const lines = voiced.length ? quotedLines(prompt, cast) : undefined
  if (!lines || lines.some((l) => !hasVoice(l.speaker.voice))) return undefined
  const made: Asset[] = []
  try {
    for (const l of lines) {
      const v = l.speaker.voice!
      made.push(await invoke('voice:speak', { connectorId: v.connectorId, text: l.text, voice: v, name: `${l.speaker.name} · line`, projectId: o.projectId, characterIds: [l.speaker.id] }))
    }
    // a line timed to its shot starts just after the cut ("[Shot 2] At 00:02.5 … says “…”")
    const joined = await joinAudio(made, { lead: 0.35, gap: 0.3, tail: 0.7, max: o.max ?? 15, at: lines.map((l) => (l.at !== undefined ? l.at + 0.25 : undefined)) })
    const asset = await invoke('assets:saveBytes', joined.bytes, 'audio', 'wav', {
      source: 'voice',
      name: 'Clip dialogue',
      prompt: lines.map((l) => `${l.speaker.name}: ${l.text}`).join('\n'),
      projectId: o.projectId,
      duration: joined.duration,
      tags: ['story-dialogue']
    })
    return { asset, duration: joined.duration }
  } catch (err) {
    console.warn('[voices] could not speak the clip’s lines, they stay in the prompt', err)
    return undefined
  } finally {
    for (const a of made) void invoke('assets:delete', a.id, true).catch(() => {})
  }
}
