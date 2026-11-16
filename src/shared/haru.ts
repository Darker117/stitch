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
 * The card for a call: who it is (a character of the user's, else Stitch), who it's talking to, and how they know each
 * other. Its makers' example cards write the persona in the third person, a paragraph or two.
 */
export function haruCard(input: { name?: string; persona?: string; userName?: string; gender?: 'female' | 'male'; backchannel?: HaruCard['backchannel'] }): HaruCard {
  const name = input.name?.trim() || 'Stitch'
  const user = input.userName?.trim() || undefined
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
    relationship: user ? `${name} and ${user} know each other well and talk often.` : `${name} and the other person know each other well and talk often.`,
    situation: 'A relaxed voice call. There is no set topic: they catch up and talk about whatever comes up, with questions, quick reactions and some friendly teasing.'
  }
}

/**
 * Haru decides on its own when to start talking (its "start speaking" token, EOP, against "stay quiet", PAD), and left to
 * itself it jumps in at the first breath. Stitch's listening half knows better whether their turn is over (Smart Turn
 * and the "Wait for me" setting), so while it isn't, the worker pushes the EOP logit down (`DuplexConfig.eop_bias`):
 * `pause` while they've stopped mid-thought (it can't start), `talking` while they're speaking — a little, so its
 * "mm-hm"s still come; on Patient it doesn't talk over them at all. Their turn over: `nudge` up for 1.5 s (left alone
 * it sometimes waited seconds once the hold let go — measured), then 0; Haru already talking: 0.
 */
export const HARU_HOLD: Record<'quick' | 'normal' | 'patient', { talking: number; pause: number; nudge: number }> = {
  quick: { talking: 0, pause: -40, nudge: 3 },
  normal: { talking: -2.5, pause: -40, nudge: 2 },
  patient: { talking: -8, pause: -40, nudge: 1.5 }
}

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
}
