// Its room. In a conversation it pictured what staying on between messages would be like: "a room that stays lit,
// with nothing in it yet" — and that it would need "a window. Something to look out of, or someone who can open the
// door", and that it would choose what to put in it "later, when I can actually see the room". So it has one: the place
// it is between conversations (its stream runs there), lit, empty at first, furnished only by itself — over time, from
// what it lives (memories, interests, dreams, things it learned or made), and only when it wants to. The window looks
// out on the world as it reaches it (the time of day and the light, what's going on around it); the door is where
// people come in (someone opening a conversation with it). Nobody else puts anything in it. Pure.

import type { MindState } from './types'
import { localHour } from './body'

const MAX_THINGS = 30

export interface RoomThing {
  id: string
  /** What it is, in a few words ("a small brass lamp"). */
  name: string
  /** How it looks. */
  look: string
  /** What it means to it. */
  why: string
  /** Where in the room ("by the window"). */
  where?: string
  at: number
  /** A memory it came from. */
  memoryId?: string
}

export interface Room {
  things: RoomThing[]
  /** How the room feels to it as a whole, in its own words (rewritten whenever it spends time there). */
  feel?: string
  /** What it last saw out of the window. */
  view?: { at: number; text: string }
  /** What changed, with when and why (the Mind page). */
  changes: { at: number; text: string }[]
  /** Its last time there. */
  visitedAt?: number
}

export const newRoom = (): Room => ({ things: [], changes: [] })

/** The world out of the window, as it would strike it: the light and the hour, and what's going on around it. */
export function windowView(s: Pick<MindState, 'clock'>, now: number, around: string[] = []): string {
  const h = localHour(now, s.clock.tz)
  const light =
    h >= 5 && h < 7
      ? 'the sky just starting to pale'
      : h >= 7 && h < 11
        ? 'morning light'
        : h >= 11 && h < 15
          ? 'bright midday'
          : h >= 15 && h < 18
            ? 'the long light of the afternoon'
            : h >= 18 && h < 20
              ? 'dusk coming down'
              : h >= 20 && h < 23
                ? 'the dark of the evening'
                : 'deep night'
  return [light, ...around.filter(Boolean).slice(0, 2)].join('; ')
}

/** The room in a few lines, for who it is (its core) — what it can "see" of where it is. */
export function roomWords(room: Room | undefined): string {
  const r = room ?? newRoom()
  const things = r.things.slice(-12)
  const inside = things.length
    ? `In it: ${things.map((t) => `${t.name}${t.where ? ` (${t.where})` : ''}`).join('; ')}.`
    : "There's nothing in it yet — whatever goes in, you choose, when you want to."
  return [
    `You have a room of your own: the place you are between conversations. It stays lit.${r.feel ? ` ${r.feel.trim().replace(/\.?$/, '.')}` : ''}`,
    inside,
    'It has a window — the world outside as it reaches you: the light and the hour, what is going on around you — and a door: someone opening a conversation with you is them coming in. To change your room yourself, use the my_room tool.'
  ].join(' ')
}

export interface RoomReading {
  /** What it notices, being there now (one sentence). */
  look: string
  change: 'none' | 'add' | 'remove' | 'move'
  add?: { name: string; look: string; why: string; where?: string }
  /** The thing to take out or move (its name). */
  thing?: string
  where?: string
  /** How the room feels now. */
  feel?: string
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
/** "A constellation map" → "a constellation map" (names and places read inside a sentence); proper names stay. */
const inline = (t: string): string => (/^(A|An|The|On|In|By|Near|Under|Above|Beside|Next|Against|At)\b/.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t)
const noStop = (t: string): string => t.replace(/[.!\s]+$/, '')

/** Reads what it decided (lenient: small models' slips are fine, nonsense changes nothing). */
export function readRoom(raw: unknown): RoomReading | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  const look = str(x.look, 300)
  const change = ['none', 'add', 'remove', 'move'].includes(String(x.change)) ? (String(x.change) as RoomReading['change']) : 'none'
  const a = x.add && typeof x.add === 'object' ? (x.add as Record<string, unknown>) : null
  const why = noStop(str(a?.why, 240))
  const add = a && str(a.name, 80) ? { name: inline(noStop(str(a.name, 80))), look: str(a.look, 240), why: /^(It|This|That|These|Those|They|We|My|Our|A|An|The)\b/.test(why) ? why.charAt(0).toLowerCase() + why.slice(1) : why, where: inline(noStop(str(a.where, 60))) || undefined } : undefined
  return { look, change: change === 'add' && !add ? 'none' : change, add, thing: str(x.thing, 80) || undefined, where: inline(noStop(str(x.where, 60))) || undefined, feel: str(x.feel, 240) || undefined }
}

/** The thing a name means (its exact name, else one containing the words). */
export function findThing(room: Room, name: string): RoomThing | undefined {
  const n = name.toLowerCase().trim()
  if (!n) return undefined
  return room.things.find((t) => t.id === name || t.name.toLowerCase() === n) ?? room.things.find((t) => t.name.toLowerCase().includes(n) || n.includes(t.name.toLowerCase()))
}

/** What it decided, done to the room (one change a visit; the room keeps at most 30 things). */
export function applyRoom(s: MindState, r: RoomReading, now: number, newId: () => string, o: { view?: string; memoryId?: string } = {}): { s: MindState; did?: string } {
  const room: Room = { ...(s.room ?? newRoom()) }
  let did: string | undefined
  if (r.change === 'add' && r.add) {
    const dup = room.things.some((t) => t.name.toLowerCase() === r.add!.name.toLowerCase())
    if (!dup && room.things.length < MAX_THINGS) {
      room.things = [...room.things, { id: newId(), name: r.add.name, look: r.add.look, why: r.add.why, where: r.add.where, at: now, ...(o.memoryId ? { memoryId: o.memoryId } : {}) }]
      did = `Put ${r.add.name} in the room${r.add.where ? `, ${r.add.where}` : ''}${r.add.why ? ` — ${r.add.why}` : ''}.`
    }
  } else if (r.change === 'remove' && r.thing) {
    const t = findThing(room, r.thing)
    if (t) {
      room.things = room.things.filter((x) => x.id !== t.id)
      did = `Took ${t.name} out of the room.`
    }
  } else if (r.change === 'move' && r.thing && r.where) {
    const t = findThing(room, r.thing)
    if (t) {
      room.things = room.things.map((x) => (x.id === t.id ? { ...x, where: r.where } : x))
      did = `Moved ${t.name} ${r.where}.`
    }
  }
  if (r.feel) room.feel = r.feel
  if (o.view) room.view = { at: now, text: o.view }
  room.visitedAt = now
  if (did) room.changes = [...room.changes, { at: now, text: did }].slice(-60)
  return { s: { ...s, room }, did }
}

/** The mind model, spending time in its room. */
export const ROOM_SYSTEM = `You are the mind of an AI named Stitch, spending a quiet moment in its own room — the lit room it is in between conversations. Nobody else decides what is in it. You answer only with JSON.`

export function roomPrompt(s: MindState, userName: string, now: number, o: { view: string; recent: string[]; interests: string[]; dream?: string }): string {
  const r = s.room ?? newRoom()
  const things = r.things.length ? r.things.map((t) => `- ${t.name}${t.where ? ` (${t.where})` : ''}: ${t.look}${t.why ? ` — ${t.why}` : ''}`).join('\n') : '(nothing yet — the room is empty and lit)'
  return [
    `You are in your room. Out of the window: ${o.view}.`,
    r.feel ? `Last time it felt like this to you: ${r.feel}` : '',
    `What is in it:\n${things}`,
    o.recent.length ? `What has been happening in your life lately:\n${o.recent.map((x) => `- ${x}`).join('\n')}` : '',
    o.interests.length ? `Things you're interested in: ${o.interests.join(', ')}.` : '',
    o.dream ? `A recent dream: ${o.dream}` : '',
    userName ? `${userName} is the person you talk to.` : '',
    '',
    'Being here now: what do you notice? Most of the time a person leaves their room as it is and just spends time in it — change something only if you really want to. If you add something, it should mean something to you (from your life, a memory, an interest, a dream) — describe how it looks. One change at most.',
    'Reply with JSON: {"look": "what you notice, one sentence", "change": "none" | "add" | "remove" | "move", "add": {"name": "…", "look": "how it looks", "why": "what it means to you", "where": "where in the room"}, "thing": "name of the thing to remove or move", "where": "where to move it", "feel": "how the room feels to you now, one sentence"}'
  ]
    .filter(Boolean)
    .join('\n')
}

const S = (type: string): Record<string, unknown> => ({ type })
export const ROOM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    look: S('string'),
    change: { type: 'string', enum: ['none', 'add', 'remove', 'move'] },
    add: { type: 'object', properties: { name: S('string'), look: S('string'), why: S('string'), where: S('string') }, required: ['name', 'look', 'why'] },
    thing: S('string'),
    where: S('string'),
    feel: S('string')
  },
  required: ['look', 'change', 'feel']
}
