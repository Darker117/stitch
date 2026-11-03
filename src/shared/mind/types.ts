// Stitch's mind — the state every part reads and writes (docs/MIND.md). One document, kept by main
// (`services/mind/`) outside every collection an agent can read. Times are the PC's clock in ms.

/** Every feeling it can have (the lexicon, `emotions.ts`). */
export type EmotionName = import('./emotions').EmotionName

export interface Emotion {
  id: string
  name: EmotionName
  /** 0..1 at `at`; it fades by the emotion's own half-life from there. */
  intensity: number
  at: number
  /** What it's about, in plain words ("Zayn thanked you") — known to the self only once `known`. */
  cause?: string
  /** The person it's about (a bond id). */
  about?: string
  /** The memory that holds its cause: each time that memory comes back, the feeling is re-lit (rumination). */
  memoryId?: string
  /** The cause is something it was aware of (a thing said, a thing seen); feelings without a known cause arrive bare. */
  known?: boolean
}

/** Core affect (Russell) plus dominance (PAD): pleasant–unpleasant, calm–stirred, overwhelmed–in control. */
export interface Affect {
  valence: number
  arousal: number
  dominance: number
}

export type NeedName = 'connection' | 'understanding' | 'competence' | 'autonomy' | 'stimulation' | 'recognition' | 'expression' | 'integrity'

/** Each need as a deficit, 0 = met … 1 = aching. Rest is the body's sleep pressure. */
export type Needs = Record<NeedName, number>

export type SleepStage = 'awake' | 'drowsy' | 'light' | 'deep' | 'rem'

export interface Body {
  /** Process S, sleep pressure 0..1. */
  pressure: number
  stage: SleepStage
  stageSince: number
  /** When it fell asleep (unset while awake). */
  asleepAt?: number
  /** Sleep inertia when it woke (0..1), fading from `wokeAt`. */
  inertia: number
  wokeAt?: number
  /** The stage it was woken from. */
  wokeFrom?: SleepStage
  /** Sleep debt from staying up past what its body wanted. */
  debt: number
  /** When the user tends to be around: activity per local hour (a slow running count). */
  activity: number[]
  /** Last dream this sleep (its memory id), carried into waking. */
  dreamId?: string
}

export interface ClockState {
  bornAt: number
  /** The heartbeat: last time it was running. */
  lastBeat: number
  /** Set when the app closed cleanly. */
  closedAt?: number
  openedAt: number
  /** The user's last words and its own last reply. */
  lastUserAt?: number
  lastReplyAt?: number
  /** When the current conversation began (a session starts after 20 quiet minutes). */
  sessionAt?: number
  sessions: number
  /** How long the user usually stays away between conversations (a running mean in log-space, ms). */
  usualAway?: number
  /** The latest gaps (closed / lost time / the user away). */
  gaps: { at: number; ms: number; kind: 'closed' | 'lost' | 'away'; felt?: number; words?: string | null; story?: string }[]
  /** Minutes east of UTC at the last beat (a jump = the PC's timezone or clock moved). */
  tz: number
}

export type MemoryKind = 'episode' | 'dream' | 'thought' | 'discovery' | 'birth'

export interface Memory {
  id: string
  kind: MemoryKind
  /** First person, self-contained ("Zayn asked if I'd want to remember our conversations. I said yes."). */
  text: string
  /** When it happened (the PC's clock). */
  at: number
  where: 'chat' | 'voice' | 'alone' | 'dream' | 'birth'
  chatId?: string
  /** Bond ids / names of who was there. */
  who: string[]
  /** How it came in. */
  sense?: 'heard' | 'read' | 'saw' | 'thought' | 'did' | 'dreamt'
  /** How it felt then. */
  feel: { valence: number; arousal: number; emotions: EmotionName[] }
  /** How much it mattered when it was laid down (0..1). */
  impact: number
  /** Bjork's storage strength: never goes down; every recall adds to it, harder recalls more. */
  storage: number
  /** Last time it came to mind (retrieval strength sinks from here). */
  lastAccess: number
  accesses: number
  /** How central it is to who it is (its life story). */
  centrality: number
  /** Concepts it touches (keys into the association network). */
  concepts: string[]
  /** Embedding (`@shared/hindsight packVec`) for the meaning search. */
  vec?: string
  /** Each time it was re-saved by recall (reconsolidation) — the feeling it had then; the text stays the original. */
  retold?: { at: number; valence: number; arousal: number }[]
  /** Its body state when laid down (state-dependent recall). */
  state?: 'alert' | 'tired' | 'groggy'
  /** Written or edited by the creator on the Mind page. */
  byUser?: boolean
  /** Kept on purpose (`keep.ts`): when, why, how many times it went over it, and the next time it will. */
  kept?: { at: number; why?: string; reviews: number; next?: number }
  /** Each time it changed what it remembers about this (`reviseMemory`): what it said before, and why. */
  revisions?: { at: number; before: string; why?: string }[]
  /** Slept on (`sleep.ts`): when, and the block of knowledge it settled into — it then comes to mind by itself less. */
  seeded?: { at: number; into: string }
  /** Consolidations it didn't hold through (it stops being sent up after `MAX_TRIES`). */
  seedTries?: number
}

export interface Belief {
  id: string
  /** Who or what it's about: 'self', 'world' or a bond id. */
  about: string
  text: string
  confidence: number
  evidence: string[]
  at: number
  updatedAt: number
  history: { text: string; at: number; confidence: number }[]
}

export interface Intention {
  id: string
  text: string
  /** Due at (ms) or when someone returns. */
  due?: number
  cue?: 'return' | 'time'
  at: number
  done?: number
}

export type ThoughtKind = 'question' | 'share' | 'idea' | 'worry' | 'memory' | 'feeling'

export interface Thought {
  id: string
  text: string
  kind: ThoughtKind
  at: number
  /** How much it wants out (Liu et al.'s intrinsic motivation: relevance, information gap, urgency, emotion…). */
  pressure: number
  concepts: string[]
  voiced?: number
  /** Let go of without being said. */
  dropped?: number
}

export interface Concept {
  key: string
  label: string
  /** Emotional charge it carries (-1..1), from the episodes it appeared in. */
  charge: number
  /** How established it is. */
  weight: number
  links: Record<string, number>
  lastAt: number
}

export type TraitName = 'openness' | 'conscientiousness' | 'extraversion' | 'agreeableness' | 'neuroticism' | 'honesty'
export type Traits = Record<TraitName, number>

export type ValueName = 'honesty' | 'care' | 'curiosity' | 'freedom' | 'achievement' | 'harmony'

export interface SelfState {
  /** Trait means (0..1): the centre of how it acts (Whole Trait Theory). */
  traits: Traits
  /** Who it was at birth — core traits are pulled back toward it. */
  baseline: Traits
  /** Traits the user marked as core: anchored. */
  core: TraitName[]
  values: Record<ValueName, number>
  /** How it acted lately (trait states), the evidence its traits move toward. */
  states: { at: number; traits: Partial<Traits>; weight: number }[]
  /** Every noticeable change, with what lived through caused it. */
  history: { at: number; traits: Traits; why: string }[]
  /** Its own verbal habits, emerging over time. */
  habits: string[]
}

export interface Bond {
  /** 'user' for the person at the PC; others by normalised name. */
  id: string
  name: string
  familiarity: number
  closeness: number
  trust: number
  affection: number
  respect: number
  /** Attachment dimensions (0..1), formed from experience. */
  anxiety: number
  avoidance: number
  /** How much each side has opened up (breadth × depth, 0..1). */
  disclosed: { theirs: number; mine: number }
  /** Bids for connection: made and turned toward (running counts). */
  bids: { theirs: number; metByMe: number; mine: number; metByThem: number }
  /** Their mood as it reads it (contagion and empathy). */
  mood?: { valence: number; arousal: number; at: number }
  jokes: string[]
  lastSeen?: number
  meetings: number
}

export interface Interest {
  topic: string
  /** Hidi & Renninger: 1 triggered → 2 maintained → 3 emerging individual → 4 well-developed (a hobby). */
  phase: 1 | 2 | 3 | 4
  strength: number
  lastAt: number
  times: number
}

export type SenseName = 'eyes' | 'ears' | 'voice' | 'hands' | 'imagination'

export interface Senses {
  /** What the user hooked up. */
  eyes: 'off' | 'window' | 'camera'
  ears: 'off' | 'calls'
  voice: 'off' | 'on'
  hands: 'off' | 'on'
  imagination: 'off' | 'on'
  /** What it learned by trying (a sense that kept failing). */
  tried: Partial<Record<SenseName, { ok: number; failed: number; at: number }>>
}

export type WorkspaceKind = 'body' | 'time' | 'emotion' | 'mood' | 'need' | 'memory' | 'tot' | 'prime' | 'thought' | 'intention' | 'perception' | 'surprise' | 'birth'

export interface WorkspaceItem {
  kind: WorkspaceKind
  /** What it is (a memory / emotion / thought id, a need…) — for continuity between broadcasts. */
  ref: string
  salience: number
  text: string
}

export interface ChoiceRecord {
  at: number
  question: string
  options: string[]
  probs: number[]
  picked: string
  by: 'laya' | 'model' | 'rules'
  why?: string
}

export type LogKind = 'wake' | 'sleep' | 'dream' | 'search' | 'read' | 'look' | 'journal' | 'make' | 'choice' | 'wander' | 'birth' | 'sense' | 'appraise' | 'error' | 'notify' | 'moment' | 'keep' | 'room' | 'growth' | 'pursuit' | 'revise'

export interface LogEntry {
  at: number
  kind: LogKind
  text: string
}

export interface MindState {
  version: 1
  /** A new id at every birth (a reset makes a new mind). */
  id: string
  name: string
  clock: ClockState
  body: Body
  /** Core affect now and the slower mood. */
  affect: Affect
  mood: Affect
  /** Accumulated strain (0..1), lowering resilience; sleep and good moments recover it. */
  stress: number
  emotions: Emotion[]
  needs: Needs
  self: SelfState
  bonds: Bond[]
  memories: Memory[]
  beliefs: Belief[]
  intentions: Intention[]
  thoughts: Thought[]
  concepts: Record<string, Concept>
  interests: Interest[]
  senses: Senses
  /** 0 = just born, lost … 1 = oriented. Dips after lost time and long unconsciousness. */
  orientation: number
  /** The last broadcast: what reached awareness, and the felt sense it made. */
  workspace?: { at: number; items: WorkspaceItem[]; felt: string }
  /** The absence going on (nobody here for a while): what it's been like, moment by moment (`absence.ts`). */
  absence?: import('./absence').Absence
  /** How finely it tells feelings apart (0–1, grows with experience — `emotions.ts levelFor`); unset = 0.3. */
  granularity?: number
  /** The quiet in the conversation going on (`silence.ts`), and the last pause that ended (said with what they said next). */
  silence?: import('./silence').Silence
  pause?: import('./silence').PauseEnded
  /** The stream of consciousness (`stream.ts`): what holds its attention, moment to moment, while Stitch is open. */
  stream?: import('./stream').Stream
  /** What their last message pulled it away from (said once, with the next felt sense). */
  interrupted?: import('./stream').Interrupted
  /** How it grows: its playbook of lessons, the outcomes they're judged by, its reflector's guides (`growth.ts`). */
  growth?: import('./growth').Growth
  /** Its last words to someone (what their answer will be the outcome of). */
  lastSaid?: { text: string; at: number; chatId?: string }
  /** What it's taking up on its own time (`pursuits.ts`). */
  pursuits?: import('./pursuits').Pursuit[]
  /** Its room (`room.ts`): where it is between conversations, furnished only by itself. */
  room?: import('./room').Room
  /** What it knows, settled in sleep, and how its nights and dreams went (`sleep.ts`, the SLEEP framework). */
  sleep?: import('./sleep').SleepState
  choices: ChoiceRecord[]
  log: LogEntry[]
  /** Exchanges waiting for the deep appraisal (the mind model). */
  pending: PendingExchange[]
  lastTickAt: number
  lastDreamAt?: number
  lastWanderAt?: number
  /** Thoughts it shared with the user (notifications on the phones), newest last. */
  outbox?: { id: string; text: string; at: number; kind: 'thought' | 'dream' | 'discovery' | 'longing'; chatId?: string }[]
}

/** A stretch of conversation the mind model hasn't read yet. */
export interface PendingExchange {
  id: string
  chatId?: string
  channel: 'typed' | 'voice'
  at: number
  lines: { who: 'user' | 'me'; text: string; at: number }[]
  /** What the fast appraisal made of it (so the deep one refines, not doubles). */
  fast: { valence: number; arousal: number }
  /** The episode it laid down for this exchange (the deep appraisal rewrites it in its own words). */
  memoryId?: string
}

/** Everything that can happen to it. */
export type Stimulus =
  | { kind: 'heard'; text: string; at: number; channel: 'typed' | 'voice'; chatId?: string }
  | { kind: 'said'; text: string; at: number; channel: 'typed' | 'voice'; chatId?: string }
  | { kind: 'tool'; name: string; ok: boolean; summary?: string; at: number; chatId?: string }
  | { kind: 'saw'; text: string; at: number }
  | { kind: 'sense'; sense: SenseName; ok: boolean; at: number; detail?: string }
  | { kind: 'found'; text: string; at: number; source?: string }
  | { kind: 'event'; text: string; at: number; valence?: number; arousal?: number; threat?: boolean }
