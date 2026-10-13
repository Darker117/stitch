// Voice chat — realtime, full-duplex (micro-turn, `@shared/duplex`) conversations with the chat's text model (`services/voice/realtime.ts` +
// `resources/voice-server/realtime.py` in main, `lib/voice-chat/` in the renderer).

/** What voice chat needs on this PC. */
export interface VoiceChatStatus {
  /** A local voice engine (Kokoro, Pocket TTS or Qwen3-TTS) is installed — replies are spoken with it. */
  engine: boolean
  /** The listening tools (websockets + onnx-asr) are in the voice engine's Python environment. */
  packages: boolean
  /** Silero VAD, Smart Turn v3 and Parakeet TDT 0.6B v3 are on disk. */
  models: boolean
  /** Everything is in place. */
  ready: boolean
  /** The voice server runs on another machine: voice chat needs it on this PC. */
  remote?: boolean
  installing?: { label: string; step: number; steps: number; detail?: string }
  error?: string
  /** What the install downloads (bytes, about). */
  downloadBytes: number
}

/** A started conversation: where the renderer connects and the voice it speaks with. */
export interface VoiceChatSession {
  /** ws://127.0.0.1:<port>/?token=… on the PC; a phone gets the PC's relay (`<endpoint>/api/voice`). */
  url: string
  /** Sent as the first message before anything else (the phone relay's sign-in). */
  hello?: Record<string, unknown>
  /** The voice server request (without text) every reply clause is spoken with. */
  tts: Record<string, unknown>
  voice: { engine: 'kokoro' | 'pocket' | 'qwen3'; name: string; note?: string }
}

/** One voice the voice chat window offers (`voice:chatVoices`). */
export interface VoiceChatVoiceOption {
  /** Stable key: `kokoro:<id>`, `pocket:<id>`, `qwen3:<id>`, `char:<characterId>`. */
  key: string
  name: string
  /** "American English · female", "Clone · Pocket TTS"… */
  detail?: string
  group: 'yours' | 'kokoro' | 'pocket' | 'qwen3'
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
  | { type: 'tick'; n: number; text: string; voice: boolean; open?: boolean; final?: boolean }
  | { type: 'audio_start'; id: string; seq: number; sampleRate: number }
  | { type: 'audio_end'; id: string; seq: number; samples: number }
  | { type: 'error'; message: string }
