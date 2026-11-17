// Haru-4B (higurashi-ai/Haru-4B, Apache-2.0) — a full-duplex spoken dialogue model: it listens and speaks at the same
// time, 133 ms frame by 133 ms frame, in the voice of a short reference clip, as the character a text card describes.
// Stitch runs it as a voice chat style (`settings.voiceChat.mode 'haru'`): main `services/voice/haru.ts` installs it in
// its own Python environment (`~/.stitch/haru`) and runs `resources/voice-server/haru_worker.py`; realtime.py passes the
// call's microphone through and its voice back (`"mode": "haru"`); the renderer's `lib/voice-chat/haru.ts` writes the
// conversation into the chat. It's a pretrained base model, not an assistant: no tools, no agent, not a source of facts.

export const HARU_REPO = 'higurashi-ai/Haru-4B'
/** The weights' revision Stitch runs (pinned: sizes and SHA-256 below are this commit's). */
export const HARU_REVISION = '8d6e83bcd3701a76fc27a764965665da1df7da78'
/** The inference package (PyPI `haru-speech`, the same code as github.com/higurashi-ai/Haru). */
export const HARU_PACKAGE = 'haru-speech==0.1.1'

export const HARU_FILES: { path: string; size: number; sha256: string }[] = [
  { path: 'config.json', size: 2735, sha256: 'ff29b2dab25780d33fe1ea8efc3d1364d31e7bef95b0b08514b935305ba2f427' },
  { path: 'tokenizer_config.json', size: 496, sha256: '7df4f800f74978c0ede927b5938f137ec112f872059adf76ddb9918f3281668a' },
  { path: 'tokenizer.json', size: 19_989_325, sha256: '06b9509352d2af50381ab2247e083b80d32d5c0aba91c272ca9ff729b6a0e523' },
  { path: 'model.safetensors', size: 10_540_113_510, sha256: 'ad2c3534ef6bd88525e22e5da3ac4fb739368406bf3b1c852cbafbade647c0fa' }
]

/** Its makers ask for about 12 GB of GPU memory: the bf16 weights are 10.5 GB. A 16 GB card has room. */
export const HARU_MIN_GPU = 14 * 1024 ** 3
/** What it needs free on that card to load. */
export const HARU_NEED_FREE = 11.5 * 1024 ** 3
/** About what the install downloads: PyTorch with CUDA + its packages (~3 GB) and the weights. */
export const HARU_DOWNLOAD = 3 * 1024 ** 3 + HARU_FILES.reduce((n, f) => n + f.size, 0)

/** The languages its card templates have (en, ja…); anything else talks English. */
export const HARU_LANGUAGES = ['en', 'ja', 'zh', 'ko', 'es', 'fr', 'de', 'pt', 'ru'] as const
export type HaruLanguage = (typeof HARU_LANGUAGES)[number]

/** A voice's language ("english", "en-US", "Japanese"…) → Haru's card language. */
export function haruLanguage(lang: string | undefined): HaruLanguage {
  const l = (lang ?? '').trim().toLowerCase()
  const byName: Record<string, HaruLanguage> = { english: 'en', japanese: 'ja', chinese: 'zh', mandarin: 'zh', korean: 'ko', spanish: 'es', french: 'fr', german: 'de', portuguese: 'pt', russian: 'ru' }
  if (byName[l]) return byName[l]
  const code = l.split(/[-_]/)[0]
  return (HARU_LANGUAGES as readonly string[]).includes(code) ? (code as HaruLanguage) : 'en'
}

/** Haru's character card, the fields its template lays out (`haru.prompt.render_card`). */
export interface HaruCard {
  persona: string
  name: string
  gender?: 'female' | 'male'
  backchannel?: 'low' | 'mid' | 'high'
  other_name?: string
  relationship?: string
  situation?: string
}

/**
 * What it knows going into a call. Haru has no memory of its own — every call starts from its card and nothing else —
 * so what Stitch remembers goes into the card, in the card's own third-person prose: lasting things about them
 * (Settings → Memory), this conversation so far, and what else they've talked about lately.
 */
export interface HaruMemory {
  /** Lasting things about them, the ones used most recently first. */
  facts?: string[]
  /** This conversation so far, oldest first. */
  recent?: { who: 'them' | 'me'; text: string }[]
  /** Their other conversations lately (a title, or what they were about). */
  past?: string[]
}

/** Room for each part of the memory in the card (characters): its makers' cards are a few paragraphs, and it holds a character worse from a long one. */
export const HARU_MEMORY_ROOM = { facts: 600, recent: 700, past: 220 }

const one = (t: string, n: number): string => {
  const x = t.replace(/\s+/g, ' ').trim()
  return x.length > n ? `${x.slice(0, n - 1).trimEnd()}…` : x
}

/** The memory as the card's sentences: `knows` joins the relationship, `earlier` the situation. */
export function haruMemoryText(name: string, user: string | undefined, memory: HaruMemory | undefined): { knows: string; earlier: string } {
  const them = user || 'the other person'
  // Each fact its own sentence, as it was saved ("Zayn's sister is called Mia."). Measured with a card that held four
  // facts, asked for one of them in four calls: as a list after a colon ("his dog is called Biscuit; he works nights…")
  // it named the dog once, as sentences that name them every time.
  const facts: string[] = []
  let n = 0
  for (const f of memory?.facts ?? []) {
    const x = one(f, 160).replace(/[.;,\s]+$/, '')
    if (!x || n + x.length > HARU_MEMORY_ROOM.facts) continue
    facts.push(`${x.charAt(0).toUpperCase()}${x.slice(1)}${/[!?…]$/.test(x) ? '' : '.'}`)
    n += x.length + 2
  }
  const knows = facts.length ? `Things ${name} knows about ${them} from their earlier conversations: ${facts.join(' ')}` : ''
  // The latest of the conversation, as much as fits, in the order it was said.
  const lines: string[] = []
  n = 0
  for (const m of [...(memory?.recent ?? [])].reverse()) {
    const x = one(m.text, 170)
    if (!x) continue
    const line = `${m.who === 'them' ? them : name} said: “${x}”`
    if (n + line.length > HARU_MEMORY_ROOM.recent) break
    lines.unshift(line)
    n += line.length + 1
  }
  const past: string[] = []
  n = 0
  for (const p of memory?.past ?? []) {
    const x = one(p, 70).replace(/[.;]+$/, '')
    if (!x || n + x.length > HARU_MEMORY_ROOM.past) continue
    past.push(x)
    n += x.length + 2
  }
  const earlier = [lines.length ? `They have been talking already and pick up where they left off. So far: ${lines.join(' ')}` : '', past.length ? `Lately they have also talked about: ${past.join('; ')}.` : ''].filter(Boolean).join(' ')
  return { knows, earlier }
}

/**
 * The card for a call: who it is (a character of the user's, else Stitch), who it's talking to, how they know each
 * other, and what it remembers (`HaruMemory`). Its makers' example cards write the persona in the third person, a
 * paragraph or two.
 */
export function haruCard(input: { name?: string; persona?: string; userName?: string; gender?: 'female' | 'male'; backchannel?: HaruCard['backchannel']; memory?: HaruMemory }): HaruCard {
  const name = input.name?.trim() || 'Stitch'
  const user = input.userName?.trim() || undefined
  const mem = haruMemoryText(name, user, input.memory)
  // Its makers' example cards are a couple of paragraphs of who the person is and how they talk: it holds a
  // conversation better from those than from one line.
  const persona =
    input.persona?.trim().slice(0, 1500) ||
    `${name} talks the way an old friend does on the phone: relaxed, warm and quick to laugh. Listens closely and reacts honestly, with a quick "no way" or "wait, really?" when something lands, and asks a follow-up question when something sounds interesting. Curious about a lot of things: movies, music, games, food, technology, and whatever the other person has been up to.

Easygoing and a little playful, and enjoys some friendly teasing. Shares their own opinions and stories instead of only asking questions, keeps the conversation going without lecturing, and when asked for a story, tells one.`
  return {
    persona,
    name,
    ...(input.gender ? { gender: input.gender } : {}),
    backchannel: input.backchannel ?? 'mid',
    ...(user ? { other_name: user } : {}),
    relationship: [user ? `${name} and ${user} know each other well and talk often.` : `${name} and the other person know each other well and talk often.`, mem.knows].filter(Boolean).join(' '),
    situation: ['A relaxed voice call. There is no set topic: they catch up and talk about whatever comes up, with questions, quick reactions and some friendly teasing.', mem.earlier].filter(Boolean).join(' ')
  }
}

/**
 * Haru decides on its own when to start talking (its "start speaking" token, EOP, against "stay quiet", PAD), and left to
 * itself it takes the floor at the first breath. Stitch's listening half knows better whether their turn is over (Smart
 * Turn and the "Wait for me" setting), so while it isn't, the worker pushes the EOP logit down (`DuplexConfig.eop_bias`):
 * `pause` once they've stopped mid-thought for longer than a breath (it can't start), `talking` while they're speaking
 * and `breath` in the first moment of a pause — barely, so it can react the way its makers' cards have it ("will jump
 * in with a question mid-sentence"): the user missed that when both were held down ("it isn't able to interject").
 * What keeps a reaction from becoming talking over them is the hush: once it has talked for more than a moment while
 * they keep talking — or they start over it — the worker makes it stop until their turn is over (realtime.py
 * `haru_may_cut`, haru_worker.py `hushable`). Their turn over: `nudge` up (left alone it sometimes waited seconds once the
 * hold let go — measured), a step more every second past 1.5 s until it answers; Haru already talking: 0.
 */
export const HARU_HOLD: Record<'quick' | 'normal' | 'patient', { talking: number; breath: number; pause: number; nudge: number }> = {
  quick: { talking: 0, breath: 0, pause: -40, nudge: 3 },
  normal: { talking: 0, breath: -2, pause: -40, nudge: 2 },
  patient: { talking: -1, breath: -4, pause: -40, nudge: 1.5 }
}

/** Its sampling temperature (its makers' default is 0.7): a little calmer — it wandered off into things nobody said. */
export const HARU_TEMPERATURE = 0.6

/** What Haru is doing while a call gets ready (`HaruStatus.step`), in the order it happens. */
export type HaruStep = 'voice' | 'room' | 'load' | 'warm' | 'conversation'

export const HARU_STEP_LABEL: Record<HaruStep, string> = {
  voice: 'Making Haru’s voice clip',
  room: 'Making room on the GPU',
  load: 'Loading Haru onto the GPU',
  warm: 'Getting Haru’s kernels ready',
  conversation: 'Starting the conversation'
}

/** Haru's side of the voice chat (`voice:haruStatus`, event `voice:haru`). */
export interface HaruStatus {
  /** Its Python environment is set up. */
  installed: boolean
  /** Its weights are on disk. */
  model: boolean
  ready: boolean
  /** The worker: off, loading the model onto the GPU, ready, or in a call. */
  state: 'off' | 'loading' | 'ready' | 'call' | 'error'
  /** The GPU it runs on (or would). */
  gpu?: { index: number; name: string; total: number }
  /** This PC has a GPU big enough; `why` when it hasn't. */
  fits: boolean
  why?: string
  installing?: { label: string; step: number; steps: number; detail?: string; received?: number; total?: number }
  error?: string
  /** What's left to download (bytes, about). */
  downloadBytes: number
  /** How long a frame takes on the GPU (ms, the last call's average; under 133 keeps up). */
  stepMs?: number
  /** A call getting ready: what it's doing now, and since when (ms); `gpu` = where it loads. */
  step?: { step: HaruStep; at: number; startedAt: number }
}

/** What a Haru call needs beside the realtime server's URL: where the worker is, the card and the voice clip. */
export interface HaruCall {
  port: number
  token: string
  card: HaruCard
  language: HaruLanguage
  /** A 24 kHz mono WAV of the voice it speaks with. */
  reference?: string
  /** Who it is in this call (the voice's character, else Stitch). */
  name: string
  /** Its text sampling temperature (`HARU_TEMPERATURE`). */
  temperature?: number
}
