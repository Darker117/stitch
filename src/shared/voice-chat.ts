// Voice chat — realtime, full-duplex conversations with the chat's text model (`services/voice/realtime.ts` +
// `resources/voice-server/realtime.py` in main, `lib/voice-chat/` in the renderer): natural turns (Smart Turn decides when
// you're done, tuned by `VoicePatience`; you can cut in any time) or the experimental micro-turn loop (`@shared/duplex`).

import type { VoicePatience } from './types'

/**
 * How patient turn-taking is (realtime.py turn mode, `{ type: 'turn' }`): `pauseMs` = the pause after which Smart Turn v3
 * is asked whether they're done, `threshold` = how sure it has to be, `maxPauseMs` = the longest an unfinished thought
 * may pause, `hardPauseMs` = the pause that always ends a turn, `mergeMs` = speaking again this soon carries the turn on
 * (the early reply is dropped). Quick is how voice chat used to be. Smart Turn is sure a sentence's end is a turn's end
 * (0.97 for "I'm cleaning the bathroom right now." with "and I got some bleach…" still to come — measured), so what
 * really makes it wait is `pauseMs`: people pause 0.3–0.6 s between sentences of one thought.
 */
export const VOICE_PATIENCE: Record<VoicePatience, { pauseMs: number; maxPauseMs: number; hardPauseMs: number; threshold: number; mergeMs: number }> = {
  quick: { pauseMs: 250, maxPauseMs: 1300, hardPauseMs: 2600, threshold: 0.5, mergeMs: 1200 },
  normal: { pauseMs: 680, maxPauseMs: 2200, hardPauseMs: 3800, threshold: 0.6, mergeMs: 1800 },
  patient: { pauseMs: 1100, maxPauseMs: 3500, hardPauseMs: 6000, threshold: 0.7, mergeMs: 2500 }
}

/**
 * The reply is thought of as soon as a turn ends, but its voice starts only once they've been quiet this long (ms after
 * their last word) — so a reply that comes fast never talks into a pause they were going to fill; picking up again
 * meanwhile drops it unheard. Quick: as soon as it's ready.
 */
export const SPEAK_AFTER: Record<VoicePatience, number> = { quick: 0, normal: 1150, patient: 1900 }

/**
 * A turn that ends on a statement often isn't the whole thought ("I'm cleaning the bathroom right now." … "and I got
 * some bleach — what do you think?"): its reply waits this much longer than after a question or a request. Measured on
 * the test recording: 1.15 s of quiet spoke "Got it." into the user's 1.3 s pause between the two.
 */
export const STATEMENT_EXTRA: Record<VoicePatience, number> = { quick: 250, normal: 650, patient: 900 }
/** Each reply that started too early (they carried on right after it began) makes the call this much more patient… */
export const LEARN_STEP = 450
/** …up to this much; every exchange that went well takes some of it back. */
export const LEARN_MAX = 1800
export const LEARN_EASE = 150

/** Is this turn a question or a request — clearly handing the turn over? */
export function asksSomething(text: string): boolean {
  const t = text.trim().toLowerCase()
  if (!t) return false
  if (/\?\s*["”')]*$/.test(t)) return true
  // The last sentence (the one that ends the turn).
  const last = t.split(/(?<=[.!?])\s+/).filter(Boolean).pop() ?? t
  if (/^(please |ok(ay)?,? |so,? |hey,? |and )?(what|why|how|when|where|who|whom|whose|which|can|could|would|will|should|shall|do|does|did|is|are|was|were|am|have|has|tell me|show me|give me|let me|let's|help|make|write|play|find|open|turn|set|stop|start|go|read|explain|describe|remind|add|create|generate|draw|paint|change|put|take|send|call|search|look)\b/.test(last)) return true
  // … or its last clause: a recognizer often writes a question tacked onto a statement with a comma and a full stop
  // ("I have never ridden in traffic before, is that scary."). Words that also start relative clauses ("which", "who",
  // "when", "where") don't count here.
  const clause = last.split(/,\s*/).pop() ?? ''
  return last.includes(',') && clause.split(/\s+/).length >= 3 && /^(and |but |so )?(what|why|how|can|could|would|will|should|do|does|did|is|are|was|were|am|have|has)\b/.test(clause)
}

/** Does this turn stop mid-thought (on "and", "um", "the"…)? The voice server waits for more after those too. */
export function trailsOff(text: string): boolean {
  const t = text.trim()
  if (!t || /\?\s*$/.test(t)) return false
  const w = t.toLowerCase().match(/[\p{L}\p{N}']+/gu)
  const last = w?.[w.length - 1]
  if (!last) return false
  if (/^(and|but|or|because|cause|plus|um|uh|er|erm|uhm)$/.test(last)) return true
  // (Keep in step with realtime.py's TRAILING_WEAK.)
  return /^(so|like|the|a|an|to|of|with|if|then|my|your|our|their|his|her|for|in|on|at|about|which|is|are|was|were|am|be|that|whether|than|from|by|into|as|i'm|it's|that's|there's|we're|they're|you're)$/.test(last) && !/[.!]\s*$/.test(t)
}

/**
 * How long after their last word a reply's voice may start (ms): the patience setting's wait — shorter after a clear
 * question or request, longer after a statement or a thought that trails off, plus what this call has learned
 * (`learned`: their pauses ran longer than it waited).
 */
export function speakAfter(patience: VoicePatience, text: string, opts: { prob?: number; learned?: number } = {}): number {
  const base = SPEAK_AFTER[patience]
  const sure = (opts.prob ?? 1) >= 0.8
  let quiet: number
  if (trailsOff(text)) quiet = base + STATEMENT_EXTRA[patience] + 600
  // A question hands the turn over by what it says: one Smart Turn wasn't sure of waits the plain wait, not a statement's
  // (it used to: "What would you get?" at 0.68 was answered 2.1 s after their last word).
  else if (asksSomething(text)) quiet = sure ? base * 0.7 : base
  else quiet = base + STATEMENT_EXTRA[patience] + (sure ? 0 : 300)
  return Math.round(quiet + Math.max(0, opts.learned ?? 0))
}

export const PATIENCE_LABEL: Record<VoicePatience, { label: string; hint: string }> = {
  quick: { label: 'Quick', hint: 'Answers as soon as you pause' },
  normal: { label: 'Normal', hint: 'Waits through short pauses' },
  patient: { label: 'Patient', hint: 'Lets you think out loud' }
}

/** What voice chat needs on this PC. */
export interface VoiceChatStatus {
  /** A local voice engine (Kokoro, Pocket TTS or Qwen3-TTS) is installed — the listening runs in its environment (and replies are spoken with it unless an ElevenLabs voice is picked). */
  engine: boolean
  /** The listening tools (websockets + onnx-asr) are in the voice engine's Python environment. */
  packages: boolean
  /** Silero VAD, Smart Turn v3 and Parakeet TDT 0.6B v3 are on disk. */
  models: boolean
  /** Everything is in place. */
  ready: boolean
  /** The voice server runs on another machine: voice chat needs it on this PC. */
  remote?: boolean
  /** The call runs on this phone (no PC): it needs a downloaded model that hears (LFM3-Omni). */
  phone?: boolean
  installing?: { label: string; step: number; steps: number; detail?: string }
  error?: string
  /** What the install downloads (bytes, about). */
  downloadBytes: number
  /**
   * Setting it up also installs Kokoro: no voice on this PC answers in real time yet (Kokoro and Pocket TTS do;
   * Qwen3-TTS makes each clause whole before a sound comes out). `runtime` = the voice engine's Python and PyTorch
   * come with it (nothing of the voice engine is here yet).
   */
  adds?: { voice: 'kokoro'; bytes: number; runtime?: number }
}

/** A local voice engine as voice chat's voice picker offers it when it isn't installed (`voice:chatAddVoice` installs it). */
export interface VoiceChatEngineOffer {
  id: 'kokoro' | 'pocket' | 'qwen3'
  name: string
  /** "Fastest · 54 voices in 9 languages". */
  hint: string
  installed: boolean
  /** About what installing it downloads (bytes). */
  downloadBytes: number
}

/** A started conversation: where the renderer connects and the voice it speaks with. */
export interface VoiceChatSession {
  /** ws://127.0.0.1:<port>/?token=… on the PC; a phone gets the PC's relay (`<endpoint>/api/voice`). */
  url: string
  /** Sent as the first message before anything else (the phone relay's sign-in). */
  hello?: Record<string, unknown>
  /** The voice server request (without text) every reply clause is spoken with (never an API key: main hands those to the voice server itself). */
  tts: Record<string, unknown>
  voice: VoiceChatVoice
  /** A Haru call (`voice:haruStart`): sent along in `start` with `mode: 'haru'`. */
  haru?: import('./haru').HaruCall
}

/** The voice a call speaks with: `tags` = it performs ElevenLabs audio tags ("[laughs]"), so the model may write them. */
export interface VoiceChatVoice {
  engine: 'kokoro' | 'pocket' | 'qwen3' | 'elevenlabs' | 'phone' | 'haru'
  name: string
  note?: string
  /** This voice is slow to answer and a real-time one isn't installed: the call offers to get it (`voice:chatAddVoice`). */
  offer?: { engine: 'kokoro'; bytes: number }
  tags?: boolean
  /** ElevenLabs: the model it speaks with. */
  model?: string
}

/** ElevenLabs models voice chat can speak with (the account's), and the one it uses. */
export interface VoiceChatElevenModels {
  models: { value: string; label: string; hint?: string }[]
  model: string
}

/** One voice the voice chat window offers (`voice:chatVoices`). */
export interface VoiceChatVoiceOption {
  /** Stable key: `kokoro:<id>`, `pocket:<id>`, `qwen3:<id>`, `eleven:<connectorId>:<voiceId>`, `char:<characterId>`. */
  key: string
  name: string
  /** "American English · female", "Clone · Pocket TTS"… */
  detail?: string
  group: 'yours' | 'kokoro' | 'pocket' | 'qwen3' | 'elevenlabs' | 'phone'
  pick: import('./types').VoiceChatPick
  /** Your characters: their picture. */
  avatarAssetId?: string
}

/** Realtime server messages (see realtime.py for the protocol). */
export type VoiceChatEvent =
  | { type: 'ready' }
  | { type: 'vad'; speaking: boolean; continues?: boolean; backchannel?: boolean }
  | { type: 'partial'; text: string }
  | { type: 'turn'; text: string; continues?: boolean; timing?: Record<string, number> }
  | { type: 'interrupt'; text: string }
  /** Duplex: what was heard in this moment ('' = no words); `voice`: speech in it; `open`: they're mid-utterance; `final`: they paused. */
  | { type: 'tick'; n: number; text: string; voice: boolean; open?: boolean; final?: boolean; /** Smart Turn's verdict on the pause that closed the stretch (0..1). */ done?: number }
  | { type: 'audio_start'; id: string; seq: number; sampleRate: number }
  | { type: 'audio_end'; id: string; seq: number; samples: number }
  /** Haru: the conversation is on (its first frame came) — `prompt_ms` = reading its card and voice clip. */
  | { type: 'haru_ready'; prompt_ms?: number; device?: string }
  /** Haru: its words as it says them (`at` = the frame, 133 ms each). */
  | { type: 'haru_text'; text: string; at: number }
  /** Haru: it started / stopped talking (its voice in the frames it sends). */
  | { type: 'haru_speaking'; speaking: boolean }
  /** Haru: how long a frame takes on the GPU (under 133 ms keeps up) and how far behind it is; since the last report: frames slower than a frame (`slow`, the slowest `worst_ms`), frames let go (`dropped`); memory free on its GPU. */
  | { type: 'haru_stats'; step_ms: number; behind: number; dropped?: number; slow?: number; worst_ms?: number; free_mb?: number | null }
  | { type: 'error'; message: string }
