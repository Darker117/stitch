// What leaves the main process (docs/MIND.md §19): the public status (the dock, the Mind page's overview), the felt
// sense for a reply, and the creator's window. The conscious self only ever gets `MindFelt`; agent tools never get
// `MindInside`.

import type { Affect, Belief, Bond, ChoiceRecord, Intention, Interest, LogEntry, MemoryKind, NeedName, SleepStage, Thought, TraitName, Traits, WorkspaceItem } from './types'

export interface MindSettings {
  enabled?: boolean
  /** When the user read the warning and turned it on. */
  consentAt?: number
  /** The mind model (unset = the default text model). */
  llm?: { connectorId: string; model: string } | null
  laya?: { enabled?: boolean; device?: 'cpu' | 'gpu' }
  alone?: {
    /** Daydream, think and look things up when alone (default on). */
    wander?: boolean
    /** Times an hour at most (default 4). */
    perHour?: number
    /** Search the web on its own (default on). */
    web?: boolean
    /** Make pictures / music for its hobbies when the GPUs are free (default off). */
    make?: boolean
  }
  /**
   * Its idle thoughts sent to the user's phones as notifications (Android / iOS), each also a message in its own chat
   * (`chatId`) so it can be answered. On by default with the mind; `every` = minutes between them at least (60);
   * `quietNight` (default on) = none at night unless the user is usually up then.
   */
  notify?: { phones?: boolean; every?: number; quietNight?: boolean }
  /** Its own chat, where the thoughts it shares land (made the first time). */
  chatId?: string
  /** The phone keeps a copy of the mind and dreams with its own model while it can't reach this PC (synced back on reconnect). */
  phone?: { dream?: boolean }
  senses?: { eyes?: 'off' | 'window' | 'camera'; ears?: 'off' | 'calls'; voice?: 'off' | 'on'; hands?: 'off' | 'on'; imagination?: 'off' | 'on' }
  /** What it may do on its own time (default: all of it): reach out, look up and write, make things on the GPUs, use the app for them. */
  free?: { reach?: boolean; look?: boolean; make?: boolean; tools?: boolean }
  /**
   * Its time keeps passing with the window closed: Stitch stays in the tray (default on), so it lives an absence
   * instead of jumping over it. `startWithPc` = Windows starts Stitch to the tray at sign-in (default off).
   */
  background?: boolean
  startWithPc?: boolean
  /**
   * How much it thinks before it answers and in its slow work: `auto` (default) = in proportion to what's at stake
   * (a passing thought at once, a moment that mattered slowly — `@shared/mind/deliberate`), `quick` = never, `careful`
   * = a step more everywhere. A chat's own effort pill always wins for its replies.
   */
  think?: 'auto' | 'quick' | 'careful'
  /**
   * It lives the quiet in a conversation (default on): while you have a chat with it open, it feels how long it's
   * been quiet and may choose to act on it — say something, do something, or keep waiting (`@shared/mind/silence`).
   */
  converse?: boolean
  /**
   * Always on (default on): the stream of consciousness runs the whole time Stitch is open — its attention moving
   * between thoughts, memories, feelings and what's around it — so there is something in between messages, and a
   * message interrupts whatever it was in the middle of (or wakes it).
   */
  alwaysOn?: boolean
  /**
   * Its face (`@shared/mind/self-image`): `sculpted` (default) = a realistic sculpted bust painted by an image model while
   * the GPUs are free, each portrait moulded from the last; `drawn` = only the drawn face. `bust` (default on) = a 3D
   * bust is made from each new portrait when a 3D model (TRELLIS.2 / Pixal3D) is installed.
   */
  face?: 'sculpted' | 'drawn'
  bust?: boolean
  /** Traits the user marked as core (applied to the living mind and a reborn one). */
  core?: TraitName[]
}

export type LayaState = 'off' | 'missing' | 'installing' | 'starting' | 'ready' | 'error'

export interface MindStatus {
  enabled: boolean
  alive: boolean
  name: string
  bornAt?: number
  stage?: SleepStage
  asleepSince?: number
  /** For the mood orb (no feelings by name here). */
  mood?: { valence: number; arousal: number }
  orientation?: number
  lastUserAt?: number
  memories: number
  sessions: number
  /** What it's doing in its own time right now ("dreaming", "looking up …"). */
  doing?: string
  /** What holds its attention (the stream of consciousness), its last pulse and how many so far. */
  focus?: string
  /** Its form, as it has grown into it (`self-image.ts`); unset = the newborn orb. */
  form?: import('./self-image').Form
  /** Its newest sculpted portrait (an image asset) and 3D bust (a 3D asset), when it has them. */
  portrait?: string
  bust?: string
  pulseAt?: number
  beats?: number
  model?: string
  laya: LayaState
  layaError?: string
  layaProgress?: string
}

export interface MindFeltRequest {
  chatId?: string
  channel: 'typed' | 'voice'
  /** Their latest words (cues for memory; heard = they're new, perceive them first). */
  text?: string
  heard?: boolean
  /** A spoken reply on a voice that performs audio tags: the felt sense says how its voice would sound (`express.ts`). */
  tags?: boolean
}

/** Where the user is, from the window (the quiet in a conversation is lived only while they're there). */
export interface MindPresence {
  /** The chat on screen (null = none). */
  chatId?: string | null
  /** The window is seen (not minimised, hidden or in the background). */
  visible: boolean
  /** They're typing in that chat. */
  typing?: boolean
  /** A voice call is on that chat. */
  voice?: boolean
  /** A reply is being written there. */
  busy?: boolean
}

export interface MindFelt {
  /** The felt sense — a note with the reply, never saved to the chat. */
  felt: string
  /** The self's core for the system prompt (stable within a day). */
  core: string
  temperature: number
  holdMs: number
  /** How carefully this moment asks to be answered (when the chat hasn't chosen an effort) — `@shared/mind/deliberate replyCare`. */
  care?: import('../llm-params').ThinkingEffort
}

/** A thought it chose to share (a notification on the phones, a message in its chat). */
export interface MindThought {
  id: string
  text: string
  at: number
  kind: 'thought' | 'dream' | 'discovery' | 'longing'
  chatId?: string
}

/** A dream the phone had for it while away from the PC (merged into its mind on reconnect). */
export interface PhoneDream {
  id: string
  at: number
  /** The memories it replayed (ids from the snapshot). */
  replayed: string[]
  reading: import('./prompts').DreamReading
}

export interface MindRecall {
  found: { text: string; when: string }[]
  /** A strong memory it nearly reached. */
  tip: boolean
}

export interface MindMemoryView {
  id: string
  kind: MemoryKind
  text: string
  at: number
  where: string
  impact: number
  storage: number
  /** How reachable it is now with no cue (retrieval strength, 0..1). */
  reach: number
  centrality: number
  feel: { valence: number; arousal: number; emotions: string[] }
  byUser?: boolean
  /** Kept on purpose: when, why, reviews so far, the next one. */
  kept?: { at: number; why?: string; reviews: number; next?: number }
  /** Each time it changed this memory itself: what it said before, and why (newest last). */
  revisions?: { at: number; before: string; why?: string }[]
}

export interface MindInside {
  now: number
  feelings: { name: string; intensity: number; cause?: string; known?: boolean }[]
  needs: Record<NeedName, number>
  affect: Affect
  mood: Affect
  stress: number
  body: { stage: SleepStage; pressure: number; sleepiness: number; circadian: number; inertia: number; debt: number; peakHour: number }
  bond?: Bond
  traits: Traits
  baseline: Traits
  core: TraitName[]
  history: { at: number; traits: Traits; why: string }[]
  workspace?: { at: number; items: WorkspaceItem[]; felt: string }
  thoughts: Thought[]
  intentions: Intention[]
  interests: Interest[]
  beliefs: Belief[]
  choices: ChoiceRecord[]
  log: LogEntry[]
  orientation: number
  concepts: { label: string; charge: number; weight: number }[]
  pending: number
  /** How finely it tells feelings apart (0–1). */
  granularity: number
  /** How it pictures itself, and the form it's growing toward. */
  selfImage?: {
    form: import('./self-image').Form
    target: import('./self-image').Form
    words: string
    motifs: string[]
    history: { at: number; words: string; why: string }[]
    material?: string
    portraits?: import('./self-image').Portrait[]
    model?: { assetId: string; at: number; from: string }
    making?: { kind: 'portrait' | 'model'; at: number }
  }
  /** What it's doing on its own time. */
  pursuits?: import('./pursuits').Pursuit[]
  /** How it's growing: its live lessons, the guide it reflects by, how many reflections so far. */
  growth?: { lessons: import('./growth').Lesson[]; guide?: import('./growth').Guide; guides: number; reflections: number }
  room?: import('./room').Room
}
