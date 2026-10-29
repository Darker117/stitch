// The Rabbit R1: Stitch as an r1 "creation" — a web page rabbitOS opens full screen (240 × 282), with the side
// button, the scroll wheel, the motion sensor, its microphone and speaker. Stitch serves the page from the phone
// remote server (`src/main/remote/r1.ts`, page `src/renderer/r1.html`), pairs it like a phone and answers it.
import type { ID } from './types'

/** rabbitOS installs a creation from a QR code holding this JSON (rabbit-hmi-oss/creations-sdk `qr`). */
export interface R1Creation {
  title: string
  url: string
  description: string
  iconUrl: string
  themeColor: string
}

/** Settings → Phone → Add a Rabbit R1 (`remote:r1Pair`). */
export interface R1Pairing {
  /** The QR to scan with the R1 (dark on white — rabbitOS's scanner wants it that way round). */
  qrSvg: string
  creation: R1Creation
  expiresAt: number
  /** Where the R1 will reach this PC: on the Wi-Fi (http — the R1's own speech-to-text), or the public https address. */
  via: 'lan' | 'anywhere'
}

/** Who's asking, set by the remote server from the pairing (never what the device says). */
export interface R1Caller {
  deviceId: string
  name: string
}

/** How a turn the R1 asked for is going: its reply so far (`done` once the turn is over). */
export interface R1Live {
  chatId: ID
  text: string
  /** The reply so far is still being written. */
  writing: boolean
  done?: boolean
  error?: string
  /** Pictures / clips / sounds the turn made (asset ids). */
  assets?: ID[]
  /** Renders still going (job ids). */
  jobs?: ID[]
}

/** A library item, small enough for the R1's link. */
export interface R1Item {
  id: ID
  kind: 'image' | 'video' | 'audio'
  path: string
  name: string
  prompt?: string
  createdAt: number
  duration?: number
}

/** A song from the library for the R1's music. */
export interface R1Song {
  id: ID
  title: string
  path: string
  cover?: string
  duration?: number
  style?: string
}

/** A story to play on the R1. */
export interface R1Story {
  id: ID
  title: string
  cover?: string
  updatedAt: number
  /** The latest passage. */
  last?: string
}

/** The app tools the R1 may run (in the PC's window): stories, pictures, songs. */
export const R1_TOOLS = ['list_stories', 'get_story', 'start_story', 'story_turn', 'generate_image', 'list_songs', 'get_song'] as const
export type R1Tool = (typeof R1_TOOLS)[number]

/** The events an R1 subscribes to (it never gets the rest — its link and its hardware are small). */
export const R1_EVENTS = ['r1:reply', 'gen:job', 'mind:thought', 'remote:changed'] as const

/** The creation's card colour on the R1 (Stitch's sunset accent). */
export const R1_THEME = '#ea6b89'
